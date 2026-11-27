import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createBackup } from "../io/importer.js";
import type { GachaStore } from "../storage/store.js";
import { parseSha256Text } from "./checker.js";
import { buildGitHubReleaseCandidates, fetchWithMirrorFallback } from "./mirrors.js";
import { expectedAssetNameForMode } from "./runtime.js";
import { stripLeadingV } from "./semver.js";
import type {
  InstallMode,
  RuntimeEnvInfo,
  StagedUpdateInfo,
  UpdateApplyResult,
  UpdateSettings,
} from "./types.js";
import { readZipEntries } from "./zip.js";

const UPDATES_DIR = "_updates";
const STAGED_META_FILE = "staged.json";
const MAX_PACKAGE_BYTES = 250 * 1024 * 1024;
const WINDOWS_TRAMPOLINE_LOG = "updater-trampoline.log";

function requireDiskDataDir(dataDir: string, what: string): string {
  if (!dataDir || dataDir === ":memory:") {
    throw new Error(`内存数据库模式不支持${what}，请使用磁盘数据目录`);
  }
  return path.resolve(dataDir);
}

function sanitizeTagSegment(tag: string): string {
  const clean = tag.trim().replace(/[^A-Za-z0-9._-]/g, "");
  if (!clean || clean.includes("..")) {
    throw new Error("非法的版本标签名称");
  }
  return clean;
}

function assertValidExecutableOrArchive(fileName: string, buf: Buffer, mode: InstallMode): void {
  if (fileName.endsWith(".exe")) {
    if (buf.length < 1024 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
      throw new Error("下载的 .exe 安装包格式无效（缺少 MZ 头，可能镜像返回了错误页）");
    }
    return;
  }

  if (fileName.endsWith(".zip")) {
    const entries = readZipEntries(buf, { maxEntries: 3000, maxTotalUncompressedBytes: MAX_PACKAGE_BYTES });
    const names = new Set(entries.map((e) => e.name));
    if (entries.some((e) => e.name.startsWith("data/") || e.name.startsWith("resources/data/"))) {
      throw new Error("安全校验拒绝：更新压缩包意外包含 data/ 运行目录");
    }
    if (mode === "tauri-portable") {
      if (
        !names.has("better-endfield-gacha.exe") ||
        !names.has("resources/dist/cli/index.js") ||
        !names.has("resources/dist-web/index.html")
      ) {
        throw new Error("桌面便携更新包结构不完整");
      }
    } else if (mode === "cli-portable") {
      if (!names.has("beg.cmd") || !names.has("app/dist/cli/index.js") || !names.has("app/dist-web/index.html")) {
        throw new Error("命令行便携更新包结构不完整");
      }
    }
  }
}

export async function downloadAndVerifyUpdate(opts: {
  version: string;
  tagName: string;
  targetMode?: InstallMode;
  runtime: RuntimeEnvInfo;
  settings: UpdateSettings;
  dataDir: string;
  fetch?: typeof globalThis.fetch;
  onProgress?: (msg: string) => void;
}): Promise<StagedUpdateInfo> {
  const dataRoot = requireDiskDataDir(opts.dataDir, "下载软件更新");
  const mode = opts.targetMode ?? opts.runtime.mode;
  const cleanVer = stripLeadingV(opts.version || opts.tagName);
  const tagSeg = sanitizeTagSegment(opts.tagName || `v${cleanVer}`);
  const assetName = expectedAssetNameForMode(cleanVer, mode);
  const assetRel = `releases/download/${encodeURIComponent(tagSeg)}/${encodeURIComponent(assetName)}`;
  const shaRel = `${assetRel}.sha256`;

  opts.onProgress?.(`正在获取校验文件：${assetName}.sha256`);
  const shaCandidates = buildGitHubReleaseCandidates(shaRel, opts.settings);
  const { candidate: shaCand, response: shaRes } = await fetchWithMirrorFallback(shaCandidates, {
    fetch: opts.fetch,
    timeoutMs: 12_000,
    accept: "text/plain, */*",
  });
  const shaText = await shaRes.text();
  const expectedSha = parseSha256Text(shaText, assetName);
  if (!expectedSha) {
    throw new Error(`未能从 ${shaCand.label} 解析出有效的 SHA256 校验值`);
  }
  opts.onProgress?.(`已获取预期 SHA256（${expectedSha.slice(0, 12)}…，来源：${shaCand.label}）`);

  const stageDir = path.join(dataRoot, UPDATES_DIR, tagSeg);
  fs.mkdirSync(stageDir, { recursive: true });
  const finalPath = path.join(stageDir, assetName);

  // 若本地已有相同版本文件且哈希匹配，直接复用无需重复下载
  if (fs.existsSync(finalPath)) {
    const existingBuf = fs.readFileSync(finalPath);
    const existingSha = createHash("sha256").update(existingBuf).digest("hex");
    if (existingSha === expectedSha) {
      assertValidExecutableOrArchive(assetName, existingBuf, mode);
      const info: StagedUpdateInfo = {
        version: cleanVer,
        tagName: tagSeg,
        assetName,
        filePath: finalPath,
        sha256: expectedSha,
        size: existingBuf.length,
        mode,
        mirrorUsed: "本地已校验缓存",
        stagedAt: Date.now(),
      };
      fs.writeFileSync(path.join(dataRoot, UPDATES_DIR, STAGED_META_FILE), JSON.stringify(info, null, 2) + "\n", "utf8");
      opts.onProgress?.("检测到本地已缓存并校验通过的更新包，跳过重复下载");
      return info;
    }
  }

  // 优先尝试在校验阶段命中的镜像，随后按设置序列回退
  const assetCandidates = buildGitHubReleaseCandidates(assetRel, opts.settings);
  assetCandidates.sort((a, b) => (a.mirrorId === shaCand.mirrorId ? -1 : b.mirrorId === shaCand.mirrorId ? 1 : 0));

  opts.onProgress?.(`开始下载更新包：${assetName}`);
  const { candidate: dlCand, response: dlRes } = await fetchWithMirrorFallback(assetCandidates, {
    fetch: opts.fetch,
    timeoutMs: 180_000,
    accept: "application/octet-stream, */*",
  });

  const totalHeader = Number(dlRes.headers.get("content-length") ?? 0);
  const chunks: Buffer[] = [];
  let received = 0;
  let lastReportedPct = -1;

  if (dlRes.body) {
    const reader = dlRes.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > MAX_PACKAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`更新包体积超出限制 (${Math.round(MAX_PACKAGE_BYTES / 1024 / 1024)} MB)`);
      }
      chunks.push(Buffer.from(value));
      if (totalHeader > 0) {
        const pct = Math.min(100, Math.floor((received / totalHeader) * 100));
        if (pct >= lastReportedPct + 20) {
          lastReportedPct = pct;
          opts.onProgress?.(`下载进度 ${pct}% (${(received / 1024 / 1024).toFixed(1)} MB)`);
        }
      }
    }
  } else {
    const ab = await dlRes.arrayBuffer();
    if (ab.byteLength > MAX_PACKAGE_BYTES) {
      throw new Error(`更新包体积超出限制 (${Math.round(MAX_PACKAGE_BYTES / 1024 / 1024)} MB)`);
    }
    received = ab.byteLength;
    chunks.push(Buffer.from(ab));
  }

  const fullBuf = Buffer.concat(chunks);
  const actualSha = createHash("sha256").update(fullBuf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`更新包 SHA256 校验失败（预期 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已拒绝保存`);
  }
  opts.onProgress?.(`SHA256 校验通过，正在验证安装包结构…`);
  assertValidExecutableOrArchive(assetName, fullBuf, mode);

  const partPath = `${finalPath}.${process.pid}.${Date.now()}.part`;
  fs.writeFileSync(partPath, fullBuf);
  fs.renameSync(partPath, finalPath);

  const info: StagedUpdateInfo = {
    version: cleanVer,
    tagName: tagSeg,
    assetName,
    filePath: finalPath,
    sha256: expectedSha,
    size: fullBuf.length,
    mode,
    mirrorUsed: dlCand.label,
    stagedAt: Date.now(),
  };
  fs.writeFileSync(path.join(dataRoot, UPDATES_DIR, STAGED_META_FILE), JSON.stringify(info, null, 2) + "\n", "utf8");
  opts.onProgress?.(`更新包已就绪：${assetName}`);
  return info;
}

export function readStagedUpdate(dataDir: string): StagedUpdateInfo | null {
  if (!dataDir || dataDir === ":memory:") return null;
  const metaPath = path.join(dataDir, UPDATES_DIR, STAGED_META_FILE);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as StagedUpdateInfo;
    if (!parsed || typeof parsed.filePath !== "string" || !fs.existsSync(parsed.filePath)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface TrampolineConfig {
  mode: "tauri-portable" | "cli-portable";
  installRoot: string;
  packageZip: string;
  relaunchExe: string;
  waitPids: number[];
  logPath: string;
  stageExtractDir: string;
}

/** 生成与参数彻底隔离的 Windows PowerShell 跳板更新脚本（严格保留 data/ 目录与覆盖文件）。 */
export function buildPortableTrampolineScript(): string {
  return [
    "param(",
    "  [Parameter(Mandatory = $true)]",
    "  [string]$ConfigPath",
    ")",
    "Set-StrictMode -Version Latest",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "",
    "$cfg = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json",
    "$logPath = [string]$cfg.logPath",
    "function Write-UpdateLog([string]$msg) {",
    "  $line = '[' + (Get-Date -Format 's') + '] ' + $msg",
    "  try { [System.IO.File]::AppendAllText($logPath, $line + \"`r`n\", [System.Text.UTF8Encoding]::new($false)) } catch {}",
    "}",
    "",
    "try {",
    "  Write-UpdateLog \"Updater trampoline started (mode=$($cfg.mode))\"",
    "  foreach ($pidVal in $cfg.waitPids) {",
    "    $targetPid = [int]$pidVal",
    "    if ($targetPid -le 0) { continue }",
    "    $deadline = (Get-Date).AddSeconds(35)",
    "    while ((Get-Date) -lt $deadline) {",
    "      $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue",
    "      if (-not $proc) { break }",
    "      Start-Sleep -Milliseconds 200",
    "    }",
    "  }",
    "  Start-Sleep -Milliseconds 400",
    "",
    "  $extractDir = [string]$cfg.stageExtractDir",
    "  if (Test-Path $extractDir) { Remove-Item -Path $extractDir -Recurse -Force }",
    "  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null",
    "  [System.IO.Compression.ZipFile]::ExtractToDirectory([string]$cfg.packageZip, $extractDir)",
    "",
    "  $installRoot = [string]$cfg.installRoot",
    "  if ($cfg.mode -eq 'tauri-portable') {",
    "    $reqExe = Join-Path $extractDir 'better-endfield-gacha.exe'",
    "    $reqCli = Join-Path $extractDir 'resources\\dist\\cli\\index.js'",
    "    if (-not (Test-Path $reqExe) -or -not (Test-Path $reqCli)) { throw 'Extracted desktop archive invalid' }",
    "    $destRes = Join-Path $installRoot 'resources'",
    "    New-Item -ItemType Directory -Path $destRes -Force | Out-Null",
    "    foreach ($dirName in @('node', 'dist', 'dist-web')) {",
    "      $oldResSub = Join-Path $destRes $dirName",
    "      if (Test-Path $oldResSub) { Remove-Item -Path $oldResSub -Recurse -Force }",
    "      $newResSub = Join-Path $extractDir \"resources\\$dirName\"",
    "      if (Test-Path $newResSub) { Copy-Item -Path $newResSub -Destination $destRes -Recurse -Force }",
    "    }",
    "    Copy-Item -Path $reqExe -Destination (Join-Path $installRoot 'better-endfield-gacha.exe') -Force",
    "    foreach ($doc in @('LICENSE', 'NOTICE.md', 'QUICKSTART.md', 'THIRD_PARTY.md')) {",
    "      $srcDoc = Join-Path $extractDir $doc",
    "      if (Test-Path $srcDoc) { Copy-Item -Path $srcDoc -Destination (Join-Path $installRoot $doc) -Force }",
    "    }",
    "  } elseif ($cfg.mode -eq 'cli-portable') {",
    "    $reqCmd = Join-Path $extractDir 'beg.cmd'",
    "    $reqCli = Join-Path $extractDir 'app\\dist\\cli\\index.js'",
    "    if (-not (Test-Path $reqCmd) -or -not (Test-Path $reqCli)) { throw 'Extracted CLI archive invalid' }",
    "    foreach ($dirName in @('app', 'node')) {",
    "      $oldSub = Join-Path $installRoot $dirName",
    "      if (Test-Path $oldSub) { Remove-Item -Path $oldSub -Recurse -Force }",
    "      $newSub = Join-Path $extractDir $dirName",
    "      if (Test-Path $newSub) { Copy-Item -Path $newSub -Destination $installRoot -Recurse -Force }",
    "    }",
    "    Copy-Item -Path $reqCmd -Destination (Join-Path $installRoot 'beg.cmd') -Force",
    "    foreach ($doc in @('LICENSE', 'NOTICE.md', 'QUICKSTART.md', 'THIRD_PARTY.md')) {",
    "      $srcDoc = Join-Path $extractDir $doc",
    "      if (Test-Path $srcDoc) { Copy-Item -Path $srcDoc -Destination (Join-Path $installRoot $doc) -Force }",
    "    }",
    "  } else {",
    "    throw \"Unsupported trampoline mode: $($cfg.mode)\"",
    "  }",
    "",
    "  Write-UpdateLog 'Files replaced successfully, relaunching application'",
    "  if (Test-Path ([string]$cfg.relaunchExe)) {",
    "    Start-Process -FilePath ([string]$cfg.relaunchExe) -WorkingDirectory $installRoot",
    "  }",
    "} catch {",
    "  Write-UpdateLog \"ERROR: $($_.Exception.Message)\"",
    "  throw",
    "} finally {",
    "  try { if (Test-Path ([string]$cfg.stageExtractDir)) { Remove-Item -Path ([string]$cfg.stageExtractDir) -Recurse -Force } } catch {}",
    "  try { if (Test-Path $ConfigPath) { Remove-Item -Path $ConfigPath -Force } } catch {}",
    "}",
    "",
  ].join("\r\n");
}

function defaultSpawnDetached(command: string, args: string[], cwd?: string): void {
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: command.toLowerCase().endsWith(".ps1") || command.toLowerCase().includes("powershell") || command.toLowerCase().includes("pwsh"),
  });
  child.on("error", () => {});
  child.unref();
}

export function applyStagedUpdate(opts: {
  staged: StagedUpdateInfo;
  runtime: RuntimeEnvInfo;
  store: GachaStore;
  dataDir: string;
  parentPid?: number;
  spawnDetached?: (command: string, args: string[], cwd?: string) => void;
  requestShutdown?: () => void;
}): UpdateApplyResult {
  const dataRoot = requireDiskDataDir(opts.dataDir, "应用更新");
  const { staged, runtime } = opts;

  if (!fs.existsSync(staged.filePath)) {
    throw new Error("未找到已校验的本地更新包，请先重新下载校验");
  }
  const buf = fs.readFileSync(staged.filePath);
  const actualSha = createHash("sha256").update(buf).digest("hex");
  if (actualSha !== staged.sha256) {
    throw new Error("本地缓存更新包校验和已变化，请重新下载");
  }

  if (!runtime.canApplyInPlace || !runtime.installRoot) {
    throw new Error("当前运行模式不支持应用内原地替换，请手动下载安装包或使用 git pull 更新源码");
  }

  // 更新前无条件先创建一份 SQLite 完整快照备份
  const backupPath = createBackup(opts.store, dataRoot);
  const backupFile = path.basename(backupPath);
  const launch = opts.spawnDetached ?? defaultSpawnDetached;

  if (runtime.mode === "tauri-nsis") {
    if (!staged.filePath.toLowerCase().endsWith(".exe")) {
      throw new Error("当前桌面安装版需要 .exe 安装程序");
    }
    launch(staged.filePath, [], path.dirname(staged.filePath));
    opts.requestShutdown?.();
    return {
      started: true,
      mode: runtime.mode,
      version: staged.version,
      backupFile,
      shuttingDown: true,
      message: `已启动 v${staged.version} 安装程序（更新前已自动备份：${backupFile}），正在安全关闭当前窗口以便安装覆盖。`,
    };
  }

  if (runtime.mode === "tauri-portable" || runtime.mode === "cli-portable") {
    if (!staged.filePath.toLowerCase().endsWith(".zip") || !runtime.exePath) {
      throw new Error("当前便携版需要经过校验的便携 .zip 更新包");
    }
    assertValidExecutableOrArchive(staged.assetName, buf, runtime.mode);

    const updatesRoot = path.join(dataRoot, UPDATES_DIR);
    fs.mkdirSync(updatesRoot, { recursive: true });
    const stamp = `${Date.now()}-${process.pid}`;
    const ps1Path = path.join(updatesRoot, `apply-update-${stamp}.ps1`);
    const cfgPath = path.join(updatesRoot, `apply-update-${stamp}.json`);
    const waitPids = [process.pid, ...(opts.parentPid && opts.parentPid > 0 ? [opts.parentPid] : [])];

    const config: TrampolineConfig = {
      mode: runtime.mode,
      installRoot: runtime.installRoot,
      packageZip: staged.filePath,
      relaunchExe: runtime.exePath,
      waitPids,
      logPath: path.join(updatesRoot, WINDOWS_TRAMPOLINE_LOG),
      stageExtractDir: path.join(updatesRoot, `extract-${stamp}`),
    };

    fs.writeFileSync(ps1Path, buildPortableTrampolineScript(), "utf8");
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), "utf8");

    const psArgs = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", ps1Path, "-ConfigPath", cfgPath];
    // 兼容无 pwsh 7 的普通 Windows 10/11：优先查 pwsh，缺失时直接使用内置 powershell.exe
    const useShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
    launch(useShell, psArgs, updatesRoot);
    opts.requestShutdown?.();

    return {
      started: true,
      mode: runtime.mode,
      version: staged.version,
      backupFile,
      shuttingDown: true,
      message: `已备份数据库（${backupFile}），正在退出并原地替换为 v${staged.version}（完整保留 data 目录），完成后将自动重启。`,
    };
  }

  throw new Error(`不支持的运行更新模式：${runtime.mode}`);
}

import fs from "node:fs";
import path from "node:path";
import { loadUpMapLayers } from "../analysis/up.js";
import {
  buildDeltaManifestDoc,
  cleanMediaStem as cleanStem,
  collectManifestAssetPaths,
  diffRemoteUpPools,
  extractMediaRelFromZipName,
  isValidWebpBytes,
  MAX_TOTAL_PACK_BYTES,
  MEDIA_MANIFEST_REL as MANIFEST_REL,
  MEDIA_OVERRIDE_DIR as OVERRIDE_DIR,
  mergeRawManifestDocs,
  normalizeRawManifestDoc,
  REMOTE_UP_REL,
  SAFE_CATEGORY_REL_RE,
  sanitizeRemoteUpMap,
  stripWebpExt as stripWebp,
  type RawAvatarItem,
  type RawManifestDoc,
} from "./media-pure.js";
import { buildRawRepoCandidates, DEFAULT_MEDIA_REF, fetchWithMirrorFallback } from "./mirrors.js";
import type { MediaCheckResult, MediaSyncResult, UpdateSettings } from "./types.js";
import { readZipEntries } from "./zip.js";

export * from "./media-pure.js";

export function mediaOverrideDir(dataDir: string): string {
  return path.join(dataDir, OVERRIDE_DIR);
}

export function isValidWebpBuffer(buf: Uint8Array): boolean {
  return isValidWebpBytes(buf);
}

export function readJsonIfExists(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function readMergedManifest(webDir: string, dataDir?: string): RawManifestDoc {
  const builtinPath = path.join(webDir, "media", MANIFEST_REL);
  const builtin = readJsonIfExists(builtinPath);
  if (!dataDir || dataDir === ":memory:") {
    return normalizeRawManifestDoc(builtin);
  }
  const overridePath = path.join(mediaOverrideDir(dataDir), MANIFEST_REL);
  const override = readJsonIfExists(overridePath);
  return override ? mergeRawManifestDocs(builtin, override) : normalizeRawManifestDoc(builtin);
}

export function hasLocalMediaAsset(webDir: string, dataDir: string | undefined, relPath: string): boolean {
  if (!SAFE_CATEGORY_REL_RE.test(relPath)) return false;
  const builtinFile = path.join(webDir, "media", relPath);
  if (fs.existsSync(builtinFile)) return true;
  if (!dataDir || dataDir === ":memory:") return false;
  const overrideFile = path.join(mediaOverrideDir(dataDir), relPath);
  return fs.existsSync(overrideFile);
}

function diffNewUpPools(remoteUp: Record<string, { up6Ids: string[] }>, dataDir?: string): string[] {
  const { userOverride, remoteOverride } = loadUpMapLayers(dataDir);
  return diffRemoteUpPools(remoteUp, userOverride, remoteOverride);
}

function writeAtomicUtf8(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, filePath);
}

function writeValidatedMediaFile(overrideRoot: string, relPath: string, buf: Buffer): void {
  const match = SAFE_CATEGORY_REL_RE.exec(relPath);
  if (!match) {
    throw new Error(`非法的媒体路径：${relPath}`);
  }
  if (!isValidWebpBuffer(buf)) {
    throw new Error(`无效的 WebP 图像文件（${relPath}）`);
  }
  const dest = path.resolve(overrideRoot, match[1]!, match[2]!);
  if (!dest.startsWith(path.resolve(overrideRoot) + path.sep)) {
    throw new Error(`拒绝越界媒体写入：${relPath}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
}

/** 根据已成功下载落盘的资源集合过滤增量 manifest，绝不写入缺失文件的幽灵条目。 */
function buildDeltaManifest(
  remoteDoc: RawManifestDoc,
  webDir: string,
  dataDir: string,
): RawManifestDoc {
  const builtinRaw = readJsonIfExists(path.join(webDir, "media", MANIFEST_REL));
  return buildDeltaManifestDoc(remoteDoc, builtinRaw, (rel) => hasLocalMediaAsset(webDir, dataDir, rel));
}

export async function checkMediaUpdates(opts: {
  dataDir: string;
  webDir: string;
  settings: Pick<UpdateSettings, "mirror" | "customMirror">;
  ref?: string;
  fetch?: typeof globalThis.fetch;
}): Promise<MediaCheckResult> {
  const ref = opts.ref?.trim() || DEFAULT_MEDIA_REF;
  const manifestCandidates = buildRawRepoCandidates("src/web/public/media/manifest.json", ref, opts.settings);
  const { candidate, response } = await fetchWithMirrorFallback(manifestCandidates, {
    fetch: opts.fetch,
    timeoutMs: 10_000,
    accept: "application/json, text/plain, */*",
  });

  const remoteRaw = (await response.json()) as unknown;
  const remoteDoc = normalizeRawManifestDoc(remoteRaw);
  const remoteAssets = collectManifestAssetPaths(remoteDoc);

  const localDoc = readMergedManifest(opts.webDir, opts.dataDir);
  const localAssets = collectManifestAssetPaths(localDoc).filter((rel) =>
    hasLocalMediaAsset(opts.webDir, opts.dataDir, rel),
  );

  const missingAssets = remoteAssets.filter((rel) => !hasLocalMediaAsset(opts.webDir, opts.dataDir, rel));

  // 顺带比对远端 up-map.json 是否有新增或修订卡池 UP
  let newUpPools: string[] = [];
  try {
    const upCandidates = buildRawRepoCandidates("src/core/data/up-map.json", ref, opts.settings);
    const { response: upRes } = await fetchWithMirrorFallback(upCandidates, {
      fetch: opts.fetch,
      timeoutMs: 8_000,
      accept: "application/json, */*",
    });
    const remoteUp = sanitizeRemoteUpMap(await upRes.json());
    newUpPools = diffNewUpPools(remoteUp, opts.dataDir);
  } catch {
    // 忽略次要 up-map 检测异常，不阻断媒体检测
  }

  return {
    mirrorUsed: candidate.label,
    remoteRef: ref,
    remoteManifestVersion: remoteDoc.version,
    remoteAssetCount: remoteAssets.length,
    localAssetCount: localAssets.length,
    missingAssets,
    newUpPools,
    upAlreadySynced: newUpPools.length === 0,
    alreadyUpToDate: missingAssets.length === 0 && newUpPools.length === 0,
    checkedAt: Date.now(),
  };
}

export async function syncMediaUpdates(opts: {
  dataDir: string;
  webDir: string;
  settings: Pick<UpdateSettings, "mirror" | "customMirror">;
  ref?: string;
  fetch?: typeof globalThis.fetch;
  onProgress?: (msg: string) => void;
}): Promise<MediaSyncResult> {
  if (!opts.dataDir || opts.dataDir === ":memory:") {
    throw new Error("内存数据库模式不支持同步增量资源包，请使用磁盘数据目录");
  }
  const ref = opts.ref?.trim() || DEFAULT_MEDIA_REF;
  const overrideRoot = mediaOverrideDir(opts.dataDir);

  opts.onProgress?.("正在获取远端图鉴清单 (manifest.json)…");
  const manifestCandidates = buildRawRepoCandidates("src/web/public/media/manifest.json", ref, opts.settings);
  const { candidate: manifestCand, response: manifestRes } = await fetchWithMirrorFallback(manifestCandidates, {
    fetch: opts.fetch,
    timeoutMs: 12_000,
    accept: "application/json, text/plain, */*",
  });
  const remoteDoc = normalizeRawManifestDoc(await manifestRes.json());
  const remoteAssets = collectManifestAssetPaths(remoteDoc);
  const missingAssets = remoteAssets.filter((rel) => !hasLocalMediaAsset(opts.webDir, opts.dataDir, rel));

  opts.onProgress?.(
    missingAssets.length === 0
      ? `本地图片已是最新（共 ${remoteAssets.length} 项，来源：${manifestCand.label}）`
      : `发现 ${missingAssets.length} 个缺失图片资源，开始增量拉取（优先源：${manifestCand.label}）`,
  );

  const addedAssets: string[] = [];
  const failed: Array<{ path: string; reason: string }> = [];
  let cursor = 0;
  const concurrency = 4;

  const worker = async () => {
    while (cursor < missingAssets.length) {
      const idx = cursor++;
      const rel = missingAssets[idx]!;
      try {
        const assetCandidates = buildRawRepoCandidates(`src/web/public/media/${rel}`, ref, {
          mirror: opts.settings.mirror === "auto" ? "auto" : opts.settings.mirror,
          customMirror: opts.settings.customMirror,
        });
        assetCandidates.sort((a, b) =>
          a.mirrorId === manifestCand.mirrorId ? -1 : b.mirrorId === manifestCand.mirrorId ? 1 : 0,
        );
        const { response: imgRes } = await fetchWithMirrorFallback(assetCandidates, {
          fetch: opts.fetch,
          timeoutMs: 15_000,
          accept: "image/webp, */*",
        });
        const buf = Buffer.from(await imgRes.arrayBuffer());
        writeValidatedMediaFile(overrideRoot, rel, buf);
        addedAssets.push(rel);
        if (addedAssets.length % 10 === 0 || addedAssets.length === missingAssets.length) {
          opts.onProgress?.(`已同步图片 ${addedAssets.length}/${missingAssets.length}`);
        }
      } catch (e) {
        failed.push({ path: rel, reason: e instanceof Error ? e.message : String(e) });
      }
    }
  };

  if (missingAssets.length > 0) {
    await Promise.all(Array.from({ length: Math.min(concurrency, missingAssets.length) }, () => worker()));
  }

  // 合并写入增量 manifest.json
  const existingOverride = readJsonIfExists(path.join(overrideRoot, MANIFEST_REL));
  const combinedRemoteAndPrev = mergeRawManifestDocs(existingOverride, remoteDoc);
  const cleanDelta = buildDeltaManifest(combinedRemoteAndPrev, opts.webDir, opts.dataDir);
  writeAtomicUtf8(path.join(overrideRoot, MANIFEST_REL), JSON.stringify(cleanDelta, null, 2) + "\n");

  // 同步卡池 UP 热补丁表至 <dataDir>/media-override/up-map.json（不动用户手动编辑的 up-map.override.json）
  let updatedUpPools: string[] = [];
  try {
    opts.onProgress?.("正在检查卡池 UP 规则表 (up-map.json)…");
    const upCandidates = buildRawRepoCandidates("src/core/data/up-map.json", ref, opts.settings);
    const { response: upRes } = await fetchWithMirrorFallback(upCandidates, {
      fetch: opts.fetch,
      timeoutMs: 10_000,
      accept: "application/json, */*",
    });
    const remoteUp = sanitizeRemoteUpMap(await upRes.json());
    updatedUpPools = diffNewUpPools(remoteUp, opts.dataDir);
    writeAtomicUtf8(
      path.join(overrideRoot, REMOTE_UP_REL),
      JSON.stringify(
        {
          _comment: "由 BEGT 媒体与卡池热补丁自动维护；请勿手动编辑（用户自定义覆盖请放在上级 data/up-map.override.json）",
          ...remoteUp,
        },
        null,
        2,
      ) + "\n",
    );
    if (updatedUpPools.length > 0) {
      opts.onProgress?.(`已更新 ${updatedUpPools.length} 个卡池 UP 规则`);
    }
  } catch (e) {
    opts.onProgress?.(`卡池 UP 规则跳过更新：${e instanceof Error ? e.message : String(e)}`);
  }

  const merged = readMergedManifest(opts.webDir, opts.dataDir);
  return {
    mirrorUsed: manifestCand.label,
    downloaded: addedAssets.length,
    skipped: remoteAssets.length - missingAssets.length,
    failed,
    addedAssets,
    updatedUpPools,
    manifestVersion: merged.version,
  };
}

/** 离线导入媒体与卡池补充压缩包 (.zip)，支持标准仓库路径或纯分类图片包。 */
export function importOfflineMediaPack(opts: {
  dataDir: string;
  webDir: string;
  zipBuffer: Buffer;
  onProgress?: (msg: string) => void;
}): MediaSyncResult {
  if (!opts.dataDir || opts.dataDir === ":memory:") {
    throw new Error("内存数据库模式不支持离线导入资源包");
  }
  const entries = readZipEntries(opts.zipBuffer, {
    maxEntries: 2000,
    maxTotalUncompressedBytes: MAX_TOTAL_PACK_BYTES,
  });

  const overrideRoot = mediaOverrideDir(opts.dataDir);
  const addedAssets: string[] = [];
  const failed: Array<{ path: string; reason: string }> = [];
  const inferredDoc = normalizeRawManifestDoc(null);
  let explicitManifest: RawManifestDoc | null = null;
  let updatedUpPools: string[] = [];

  for (const entry of entries) {
    const clean = entry.name.replace(/^\.?\//, "");
    if (clean === "manifest.json" || clean.endsWith("/media/manifest.json")) {
      try {
        explicitManifest = normalizeRawManifestDoc(JSON.parse(entry.data.toString("utf8").replace(/^\uFEFF/, "")));
      } catch (e) {
        failed.push({ path: clean, reason: `manifest.json 解析失败：${e instanceof Error ? e.message : String(e)}` });
      }
      continue;
    }
    if (clean === "up-map.json" || clean === "up-map.override.json" || clean.endsWith("/up-map.json")) {
      try {
        const parsedUp = sanitizeRemoteUpMap(JSON.parse(entry.data.toString("utf8").replace(/^\uFEFF/, "")));
        const existingRemote = readJsonIfExists(path.join(overrideRoot, REMOTE_UP_REL));
        const mergedUp = { ...sanitizeRemoteUpMap(existingRemote), ...parsedUp };
        updatedUpPools = diffNewUpPools(parsedUp, opts.dataDir);
        writeAtomicUtf8(
          path.join(overrideRoot, REMOTE_UP_REL),
          JSON.stringify({ _comment: "离线资源包导入的卡池 UP 规则", ...mergedUp }, null, 2) + "\n",
        );
      } catch (e) {
        failed.push({ path: clean, reason: `up-map.json 解析失败：${e instanceof Error ? e.message : String(e)}` });
      }
      continue;
    }

    const mediaRel = extractMediaRelFromZipName(clean);
    if (!mediaRel) continue;
    try {
      writeValidatedMediaFile(overrideRoot, mediaRel, entry.data);
      addedAssets.push(mediaRel);
      const [cat, fileName] = mediaRel.split("/") as [string, string];
      const stem = stripWebp(fileName);
      if (cat === "chars") inferredDoc.chars.push(stem);
      else if (cat === "weapons") inferredDoc.weapons.push(stem);
      else if (cat === "boxes") inferredDoc.boxes.push(stem);
      else if (cat === "currency") inferredDoc.currency.push(stem);
      else if (cat === "avatars") inferredDoc.avatars.push({ id: stem, file: stem });
      else if (cat === "banners") inferredDoc.banners[stem] = `${stem}.webp`;
    } catch (e) {
      failed.push({ path: mediaRel, reason: e instanceof Error ? e.message : String(e) });
    }
  }

  if (addedAssets.length === 0 && updatedUpPools.length === 0 && !explicitManifest) {
    throw new Error("压缩包中未发现可用的 .webp 图片、manifest.json 或 up-map.json");
  }

  const existingOverride = readJsonIfExists(path.join(overrideRoot, MANIFEST_REL));
  let mergedDoc = mergeRawManifestDocs(existingOverride, inferredDoc);
  if (explicitManifest) mergedDoc = mergeRawManifestDocs(mergedDoc, explicitManifest);

  const cleanDelta = buildDeltaManifest(mergedDoc, opts.webDir, opts.dataDir);
  writeAtomicUtf8(path.join(overrideRoot, MANIFEST_REL), JSON.stringify(cleanDelta, null, 2) + "\n");
  opts.onProgress?.(`已离线导入 ${addedAssets.length} 个媒体资源与 ${updatedUpPools.length} 条卡池 UP 规则`);

  const finalMerged = readMergedManifest(opts.webDir, opts.dataDir);
  return {
    mirrorUsed: "本地离线压缩包",
    downloaded: addedAssets.length,
    skipped: 0,
    failed,
    addedAssets,
    updatedUpPools,
    manifestVersion: finalMerged.version,
  };
}

import fs from "node:fs";
import path from "node:path";
import { stripLeadingV } from "./semver.js";
import type { InstallMode, RuntimeEnvInfo } from "./types.js";

export interface DetectRuntimeOptions {
  dataDir: string;
  webDir: string;
  entryScript?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
}

function tryExistingFile(p: string | undefined): string | undefined {
  if (!p) return undefined;
  try {
    return fs.statSync(p).isFile() ? path.resolve(p) : undefined;
  } catch {
    return undefined;
  }
}

export function detectRuntimeEnv(opts: DetectRuntimeOptions): RuntimeEnvInfo {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const entry = opts.entryScript ?? process.argv[1];
  const nodePath = tryExistingFile(opts.execPath ?? process.execPath);

  // 1) Tauri sidecar 注入（优先精确识别）
  const envTauriExe = env.BEG_TAURI_EXE?.trim();
  const envInstallRoot = env.BEG_INSTALL_ROOT?.trim();
  if (envTauriExe || envInstallRoot) {
    const installRoot = path.resolve(envInstallRoot || path.dirname(envTauriExe!));
    const exePath = envTauriExe ? path.resolve(envTauriExe) : path.join(installRoot, "better-endfield-gacha.exe");
    const hasUninstall =
      env.BEG_INSTALL_MODE?.trim() === "nsis" ||
      fs.existsSync(path.join(installRoot, "uninstall.exe"));
    const mode: InstallMode = hasUninstall ? "tauri-nsis" : "tauri-portable";
    return {
      mode,
      installRoot,
      exePath,
      nodePath,
      webDir: path.resolve(opts.webDir),
      dataDir: opts.dataDir === ":memory:" ? ":memory:" : path.resolve(opts.dataDir),
      platform,
      arch,
      canApplyInPlace: platform === "win32",
    };
  }

  // 2) 通过运行入口目录反推便携布局
  if (entry) {
    const entryAbs = path.resolve(entry);
    // resources/dist/cli/index.js -> installRoot = ../../..
    const tauriRoot = path.resolve(path.dirname(entryAbs), "../../..");
    const tauriExe = path.join(tauriRoot, "better-endfield-gacha.exe");
    if (
      fs.existsSync(tauriExe) &&
      fs.existsSync(path.join(tauriRoot, "resources", "dist", "cli", "index.js"))
    ) {
      const hasUninstall = fs.existsSync(path.join(tauriRoot, "uninstall.exe"));
      return {
        mode: hasUninstall ? "tauri-nsis" : "tauri-portable",
        installRoot: tauriRoot,
        exePath: tauriExe,
        nodePath,
        webDir: path.resolve(opts.webDir),
        dataDir: opts.dataDir === ":memory:" ? ":memory:" : path.resolve(opts.dataDir),
        platform,
        arch,
        canApplyInPlace: platform === "win32",
      };
    }

    // app/dist/cli/index.js -> installRoot = ../../.. with beg.cmd + node/node.exe
    const cliRoot = path.resolve(path.dirname(entryAbs), "../../..");
    const begCmd = path.join(cliRoot, "beg.cmd");
    if (fs.existsSync(begCmd) && fs.existsSync(path.join(cliRoot, "node", "node.exe"))) {
      return {
        mode: "cli-portable",
        installRoot: cliRoot,
        exePath: begCmd,
        nodePath: path.join(cliRoot, "node", "node.exe"),
        webDir: path.resolve(opts.webDir),
        dataDir: opts.dataDir === ":memory:" ? ":memory:" : path.resolve(opts.dataDir),
        platform,
        arch,
        canApplyInPlace: platform === "win32",
      };
    }
  }

  return {
    mode: "source",
    nodePath,
    webDir: path.resolve(opts.webDir),
    dataDir: opts.dataDir === ":memory:" ? ":memory:" : path.resolve(opts.dataDir),
    platform,
    arch,
    canApplyInPlace: false,
  };
}

export function runtimeModeLabel(mode: InstallMode): string {
  switch (mode) {
    case "tauri-nsis":
      return "Windows 桌面安装版";
    case "tauri-portable":
      return "Windows 桌面便携版";
    case "cli-portable":
      return "Windows 命令行便携版";
    case "source":
      return "源码开发模式";
  }
}

export function expectedAssetNameForMode(version: string, mode: InstallMode): string {
  const cleanVer = stripLeadingV(version);
  switch (mode) {
    case "tauri-portable":
      return `better-endfield-gacha-${cleanVer}-win-x64-desktop.zip`;
    case "cli-portable":
      return `better-endfield-gacha-${cleanVer}-win-x64.zip`;
    case "tauri-nsis":
    case "source":
      return `better-endfield-gacha-${cleanVer}-win-x64-setup.exe`;
  }
}

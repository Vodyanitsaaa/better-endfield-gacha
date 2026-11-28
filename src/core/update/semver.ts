import type { InstallMode } from "./types.js";

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const preRaw = m[4];
  const prerelease: Array<string | number> = preRaw
    ? preRaw.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease };
}

export function isPrereleaseVersion(raw: string): boolean {
  const parsed = parseSemver(raw);
  return parsed !== null && parsed.prerelease.length > 0;
}

export function stripLeadingV(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

function comparePrePart(a: string | number, b: string | number): number {
  const aNum = typeof a === "number";
  const bNum = typeof b === "number";
  if (aNum && bNum) return a === b ? 0 : a < b ? -1 : 1;
  if (aNum !== bNum) return aNum ? -1 : 1; // SemVer: numeric identifiers always have lower precedence
  const sa = String(a);
  const sb = String(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

/** 标准 SemVer 比较：a < b 返回 -1，a === b 返回 0，a > b 返回 1。 */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    const sa = stripLeadingV(aRaw);
    const sb = stripLeadingV(bRaw);
    return sa === sb ? 0 : sa < sb ? -1 : 1;
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const pa = aPre[i];
    const pb = bPre[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const cmp = comparePrePart(pa, pb);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function runtimeModeLabel(mode: InstallMode): string {
  switch (mode) {
    case "tauri-nsis":
      return "Windows 桌面安装版";
    case "tauri-portable":
      return "Windows 桌面便携版";
    case "cli-portable":
      return "Windows 命令行便携版";
    case "android-apk":
      return "Android 应用";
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
    case "android-apk":
      return `better-endfield-gacha-${cleanVer}-android.apk`;
    case "tauri-nsis":
    case "source":
      return `better-endfield-gacha-${cleanVer}-win-x64-setup.exe`;
  }
}

import { VERSION } from "../../version.js";
import {
  buildGitHubReleaseCandidates,
  fetchWithMirrorFallback,
  repoWebUrl,
  type RepoRef,
} from "./mirrors-pure.js";
import {
  compareSemver,
  expectedAssetNameForMode,
  isPrereleaseVersion,
  stripLeadingV,
} from "./semver.js";
import type {
  ReleaseAssetInfo,
  RuntimeEnvInfo,
  UpdateCheckResult,
  UpdateSettings,
} from "./types.js";

export interface ParsedReleaseEntry {
  tagName: string;
  version: string;
  title: string;
  publishedAt: string;
  releaseUrl: string;
  isPrerelease: boolean;
  notes: string;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ");
}

function htmlToNotes(rawContent: string): string {
  const decoded = decodeHtmlEntities(rawContent);
  const withBreaks = decoded
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(?:p|li|tr|h[1-6]|div|blockquote|ul|ol)\s*>/gi, "\n")
    .replace(/<\s*li\b[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "");
  const cleaned = withBreaks
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
  return cleaned.length > 1800 ? `${cleaned.slice(0, 1797)}…` : cleaned;
}

function extractTagContent(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  return m ? m[1]!.trim() : "";
}

function extractLinkHref(block: string): string {
  const m1 = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*>/i.exec(block);
  if (m1) return decodeHtmlEntities(m1[1]!.trim());
  const m2 = /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*>/i.exec(block);
  if (m2) return decodeHtmlEntities(m2[1]!.trim());
  return "";
}

/** 解析 GitHub releases.atom 订阅条目（支持镜像加速，无 API 速率限制）。 */
export function parseReleasesAtom(xml: string): ParsedReleaseEntry[] {
  const entries: ParsedReleaseEntry[] = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(xml)) !== null) {
    const block = match[1]!;
    const rawHref = extractLinkHref(block);
    const idRaw = extractTagContent(block, "id");
    const titleRaw = decodeHtmlEntities(extractTagContent(block, "title"));
    const updated = extractTagContent(block, "updated");
    const contentRaw = extractTagContent(block, "content");

    let tagName = "";
    const tagFromHref = /\/releases\/tag\/([^/?#]+)/i.exec(rawHref);
    if (tagFromHref?.[1]) {
      try {
        tagName = decodeURIComponent(tagFromHref[1].trim());
      } catch {
        tagName = tagFromHref[1].trim();
      }
    } else if (idRaw) {
      const lastSlash = idRaw.lastIndexOf("/");
      if (lastSlash >= 0) tagName = idRaw.slice(lastSlash + 1).trim();
    }
    if (!tagName) tagName = titleRaw;
    if (!tagName) continue;

    const version = stripLeadingV(tagName);
    const releaseUrl = rawHref.startsWith("https://")
      ? rawHref
      : `${repoWebUrl()}/releases/tag/${encodeURIComponent(tagName)}`;

    entries.push({
      tagName,
      version,
      title: titleRaw || tagName,
      publishedAt: updated,
      releaseUrl,
      isPrerelease: isPrereleaseVersion(tagName),
      notes: contentRaw ? htmlToNotes(contentRaw) : "",
    });
  }
  return entries;
}

/** 解析 GitHub `releases/expanded_assets/<tag>` 页面片段中的文件名清单（失败可回退确定性文件名）。 */
export function parseExpandedAssetsHtml(html: string): ReleaseAssetInfo[] {
  const assets = new Map<string, ReleaseAssetInfo>();
  const hrefRe = /\/releases\/download\/[^/"'\s]+\/([^/"'\s?#<>]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(html)) !== null) {
    let name = m[1]!;
    try {
      name = decodeURIComponent(name);
    } catch {
      // keep raw
    }
    if (!name || name.includes("..")) continue;
    if (!assets.has(name)) {
      assets.set(name, { name });
    }
  }
  return [...assets.values()];
}

export function parseSha256Text(text: string, expectedFileName?: string): string | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!m) continue;
    const hex = m[1]!.toLowerCase();
    const filePart = m[2]?.trim();
    if (expectedFileName && filePart) {
      const base = filePart.split(/[\\/]/).pop();
      if (base && base !== expectedFileName) continue;
    }
    return hex;
  }
  return null;
}

export async function checkAppUpdate(opts: {
  currentVersion?: string;
  settings: UpdateSettings;
  runtime: Pick<RuntimeEnvInfo, "mode" | "canApplyInPlace">;
  repo?: RepoRef;
  fetch?: typeof globalThis.fetch;
}): Promise<UpdateCheckResult> {
  const currentVersion = opts.currentVersion ?? VERSION;
  const isAndroid = opts.runtime.mode === "android-apk";
  const atomCandidates = buildGitHubReleaseCandidates("releases.atom", opts.settings, opts.repo);
  const { candidate: usedCandidate, response } = await fetchWithMirrorFallback(atomCandidates, {
    fetch: opts.fetch,
    timeoutMs: 10_000,
    accept: "application/atom+xml, application/xml, text/xml, */*",
  });
  const xml = await response.text();
  const parsed = parseReleasesAtom(xml)
    .filter((r) => (isAndroid ? r.tagName.startsWith("android-v") : !r.tagName.startsWith("android-")))
    .map((r) => {
      if (!isAndroid) return r;
      const version = stripLeadingV(r.tagName.slice("android-".length));
      return {
        ...r,
        version,
        isPrerelease: isPrereleaseVersion(version),
      };
    });

  const eligible = parsed.filter((r) => opts.settings.includePrerelease || !r.isPrerelease);
  if (eligible.length === 0) {
    const expectedAsset = expectedAssetNameForMode(currentVersion, opts.runtime.mode);
    return {
      currentVersion,
      latestVersion: currentVersion,
      tagName: isAndroid ? `android-v${stripLeadingV(currentVersion)}` : `v${stripLeadingV(currentVersion)}`,
      hasUpdate: false,
      isPrerelease: isPrereleaseVersion(currentVersion),
      publishedAt: "",
      notes: opts.settings.includePrerelease
        ? "暂无已发布的 Release 版本。"
        : "暂无正式版 Release；若需体验候选版请勾选“包含预览版（RC）”。",
      releaseUrl: `${repoWebUrl(opts.repo)}/releases`,
      mirrorUsed: usedCandidate.label,
      runtimeMode: opts.runtime.mode,
      canApplyInPlace: opts.runtime.canApplyInPlace,
      assetName: expectedAsset,
      sha256Url: "",
      assetUrl: "",
      checkedAt: Date.now(),
    };
  }

  eligible.sort((a, b) => compareSemver(b.version, a.version));
  const latest = eligible[0]!;
  const hasUpdate = compareSemver(latest.version, currentVersion) > 0;
  const assetName = expectedAssetNameForMode(latest.version, opts.runtime.mode);
  const assetRel = `releases/download/${encodeURIComponent(latest.tagName)}/${encodeURIComponent(assetName)}`;
  const shaRel = `${assetRel}.sha256`;

  // 用与当前查询相同的镜像或按配置排序生成展示用参考地址（真实下载时仍走镜像回退）
  const assetCandidates = buildGitHubReleaseCandidates(
    assetRel,
    {
      mirror: usedCandidate.mirrorId,
      customMirror: opts.settings.customMirror,
    },
    opts.repo,
  );
  const shaCandidates = buildGitHubReleaseCandidates(
    shaRel,
    {
      mirror: usedCandidate.mirrorId,
      customMirror: opts.settings.customMirror,
    },
    opts.repo,
  );

  return {
    currentVersion,
    latestVersion: latest.version,
    tagName: latest.tagName,
    hasUpdate,
    isPrerelease: latest.isPrerelease,
    publishedAt: latest.publishedAt,
    notes: latest.notes,
    releaseUrl: latest.releaseUrl,
    mirrorUsed: usedCandidate.label,
    runtimeMode: opts.runtime.mode,
    canApplyInPlace: opts.runtime.canApplyInPlace,
    assetName,
    sha256Url: shaCandidates[0]?.url ?? "",
    assetUrl: assetCandidates[0]?.url ?? "",
    checkedAt: Date.now(),
  };
}

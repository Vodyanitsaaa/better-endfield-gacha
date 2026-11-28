import { VERSION } from "../../version.js";
import { isPrereleaseVersion } from "./semver.js";
import type { MirrorId, MirrorOption, UpdateSettings } from "./types.js";

export interface RepoRef {
  owner: string;
  name: string;
}

export const REPO_OWNER = "moton16";
export const REPO_NAME = "better-endfield-gacha";
export const DEFAULT_REPO: RepoRef = { owner: REPO_OWNER, name: REPO_NAME };
export const GITHUB_REPO_WEB_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;
export const GITHUB_RELEASES_WEB_URL = `${GITHUB_REPO_WEB_URL}/releases`;
export const DEFAULT_MEDIA_REF = "main";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export function repoWebUrl(repo: RepoRef = DEFAULT_REPO): string {
  return `https://github.com/${repo.owner}/${repo.name}`;
}

export function parseRepoSlug(slug: string | undefined): RepoRef | null {
  if (!slug) return null;
  const parts = slug.trim().split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(name)) return null;
  return { owner, name };
}

export const MIRROR_OPTIONS: readonly MirrorOption[] = [
  {
    id: "auto",
    label: "自动择优（镜像优先 → 直连）",
    description: "依次尝试国内常用加速镜像与 GitHub 官方直连",
    supportsRelease: true,
    supportsRaw: true,
  },
  {
    id: "ghfast",
    label: "ghfast.top 镜像",
    description: "支持 Releases 安装包、更新清单与仓库新图同步",
    supportsRelease: true,
    supportsRaw: true,
  },
  {
    id: "ghproxy",
    label: "gh-proxy.com 镜像",
    description: "支持 Releases 安装包、更新清单与仓库新图同步",
    supportsRelease: true,
    supportsRaw: true,
  },
  {
    id: "ghproxy_org",
    label: "gh-proxy.org 镜像",
    description: "备用 GitHub 代理镜像",
    supportsRelease: true,
    supportsRaw: true,
  },
  {
    id: "jsdelivr",
    label: "jsDelivr CDN（仅新图/规则）",
    description: "仅用于仓库内静态新图与卡池表，检查软件版本时自动改用兼容源",
    supportsRelease: false,
    supportsRaw: true,
  },
  {
    id: "direct",
    label: "GitHub 官方直连",
    description: "直连 GitHub 官方节点（需要畅通国际网络或系统代理）",
    supportsRelease: true,
    supportsRaw: true,
  },
  {
    id: "custom",
    label: "自定义镜像前缀",
    description: "填写自建代理或兼容前缀（需 https:// 开头）",
    supportsRelease: true,
    supportsRaw: true,
  },
];

const PROXY_PREFIXES: Partial<Record<MirrorId, string>> = {
  ghfast: "https://ghfast.top/",
  ghproxy: "https://gh-proxy.com/",
  ghproxy_org: "https://gh-proxy.org/",
};

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** 校验并规范化自定义 GitHub 镜像前缀（仅放行公网 https://，阻断凭证与内网地址 SSRF）。 */
export function normalizeCustomMirrorUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/\s/.test(trimmed)) {
    throw new Error("自定义镜像地址不能包含空白字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("自定义镜像地址格式无效（示例：https://mirror.example.com/）");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("出于安全要求，自定义镜像必须使用 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new Error("自定义镜像地址不允许包含账号或口令");
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error("出于安全边界，自定义镜像不能指向本机或内网地址");
  }
  const s = parsed.toString();
  return s.endsWith("/") ? s : `${s}/`;
}

export function isMirrorId(v: unknown): v is MirrorId {
  return typeof v === "string" && MIRROR_OPTIONS.some((m) => m.id === v);
}

export function defaultUpdateSettings(currentVersion = VERSION): UpdateSettings {
  return {
    mirror: "auto",
    customMirror: "",
    includePrerelease: isPrereleaseVersion(currentVersion),
  };
}

export function parseUpdateSettingsObject(rawInput: unknown, currentVersion = VERSION): UpdateSettings {
  const defaults = defaultUpdateSettings(currentVersion);
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return defaults;
  const raw = rawInput as Record<string, unknown>;
  const mirror = isMirrorId(raw.mirror) ? raw.mirror : defaults.mirror;
  let customMirror = "";
  if (typeof raw.customMirror === "string" && raw.customMirror.trim()) {
    try {
      customMirror = normalizeCustomMirrorUrl(raw.customMirror);
    } catch {
      customMirror = "";
    }
  }
  const includePrerelease =
    typeof raw.includePrerelease === "boolean" ? raw.includePrerelease : defaults.includePrerelease;
  return { mirror, customMirror, includePrerelease };
}

export function mergeUpdateSettingsPatch(
  prev: UpdateSettings,
  patch: Partial<UpdateSettings>,
): UpdateSettings {
  const mirror = patch.mirror !== undefined ? (isMirrorId(patch.mirror) ? patch.mirror : prev.mirror) : prev.mirror;
  const customMirror =
    patch.customMirror !== undefined ? normalizeCustomMirrorUrl(String(patch.customMirror)) : prev.customMirror;
  const includePrerelease =
    typeof patch.includePrerelease === "boolean" ? patch.includePrerelease : prev.includePrerelease;
  const next: UpdateSettings = { mirror, customMirror, includePrerelease };
  if (next.mirror === "custom" && !next.customMirror) {
    throw new Error("选择“自定义镜像前缀”时请先填写有效的 https:// 镜像地址");
  }
  return next;
}

export interface MirrorCandidate {
  mirrorId: MirrorId;
  label: string;
  url: string;
}

function mirrorLabel(id: MirrorId): string {
  return MIRROR_OPTIONS.find((m) => m.id === id)?.label ?? id;
}

function buildProxiedUrl(id: MirrorId, githubUrl: string, customMirror: string): string | null {
  if (id === "direct") return githubUrl;
  if (id === "custom") {
    const clean = customMirror ? normalizeCustomMirrorUrl(customMirror) : "";
    return clean ? `${clean}${githubUrl}` : null;
  }
  const prefix = PROXY_PREFIXES[id];
  return prefix ? `${prefix}${githubUrl}` : null;
}

/** 校验只访问受信任的 GitHub 仓库官方路径（或经镜像改写的该固定路径）。 */
export function buildGitHubReleaseCandidates(
  githubRelPath: string,
  settings: Pick<UpdateSettings, "mirror" | "customMirror">,
  repo: RepoRef = DEFAULT_REPO,
): MirrorCandidate[] {
  const cleanPath = githubRelPath.replace(/^\/+/, "");
  const targetUrl = `${repoWebUrl(repo)}/${cleanPath}`;
  let order: MirrorId[];
  if (settings.mirror === "auto" || settings.mirror === "jsdelivr") {
    order = [...(settings.customMirror ? (["custom"] as MirrorId[]) : []), "ghfast", "ghproxy", "ghproxy_org", "direct"];
  } else if (settings.mirror === "custom") {
    order = ["custom"];
  } else {
    order = [settings.mirror];
  }

  const out: MirrorCandidate[] = [];
  for (const id of order) {
    const url = buildProxiedUrl(id, targetUrl, settings.customMirror);
    if (url) out.push({ mirrorId: id, label: mirrorLabel(id), url });
  }
  return out;
}

export function buildRawRepoCandidates(
  repoFilePath: string,
  ref = DEFAULT_MEDIA_REF,
  settings: Pick<UpdateSettings, "mirror" | "customMirror">,
  repo: RepoRef = DEFAULT_REPO,
): MirrorCandidate[] {
  const cleanFile = repoFilePath.replace(/^\/+/, "");
  const cleanRef = ref.trim().replace(/[^A-Za-z0-9._/-]/g, "") || DEFAULT_MEDIA_REF;
  const rawGithubUrl = `https://raw.githubusercontent.com/${repo.owner}/${repo.name}/${cleanRef}/${cleanFile}`;
  const jsdelivrUrl = `https://cdn.jsdelivr.net/gh/${repo.owner}/${repo.name}@${cleanRef}/${cleanFile}`;

  let order: MirrorId[];
  if (settings.mirror === "auto") {
    order = [
      ...(settings.customMirror ? (["custom"] as MirrorId[]) : []),
      "ghfast",
      "ghproxy",
      "ghproxy_org",
      "jsdelivr",
      "direct",
    ];
  } else {
    order = [settings.mirror];
  }

  const out: MirrorCandidate[] = [];
  for (const id of order) {
    if (id === "jsdelivr") {
      out.push({ mirrorId: "jsdelivr", label: mirrorLabel("jsdelivr"), url: jsdelivrUrl });
      continue;
    }
    const url = buildProxiedUrl(id, rawGithubUrl, settings.customMirror);
    if (url) out.push({ mirrorId: id, label: mirrorLabel(id), url });
  }
  return out;
}

export async function fetchWithMirrorFallback(
  candidates: MirrorCandidate[],
  opts: {
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
    accept?: string;
    validateResponse?: (res: Response) => string | null;
  } = {},
): Promise<{ candidate: MirrorCandidate; response: Response }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("当前运行环境不支持网络请求");
  }
  if (candidates.length === 0) {
    throw new Error("没有可用的下载镜像配置（请检查自定义镜像地址）");
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const errors: string[] = [];

  for (const c of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await fetchFn(c.url, {
          headers: {
            "User-Agent": `better-endfield-gacha/${VERSION}`,
            ...(opts.accept ? { Accept: opts.accept } : {}),
          },
          signal: controller.signal,
          redirect: "follow",
        });
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        errors.push(`${c.label}: HTTP ${res.status}`);
        continue;
      }
      if (opts.validateResponse) {
        const err = opts.validateResponse(res);
        if (err) {
          errors.push(`${c.label}: ${err}`);
          continue;
        }
      }
      return { candidate: c, response: res };
    } catch (e) {
      const msg =
        e instanceof Error && e.name === "AbortError"
          ? `超时 (${Math.round(timeoutMs / 1000)}s)`
          : e instanceof Error
            ? e.message
            : String(e);
      errors.push(`${c.label}: ${msg}`);
    }
  }

  throw new Error(`所有下载源均不可用：${errors.join("；")}`);
}

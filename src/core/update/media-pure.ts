import upMapBuiltin from "../data/up-map.json" with { type: "json" };

export const MEDIA_OVERRIDE_DIR = "media-override";
export const MEDIA_MANIFEST_REL = "manifest.json";
export const REMOTE_UP_REL = "up-map.json";
export const SAFE_CATEGORY_REL_RE = /^(chars|weapons|boxes|currency|avatars|banners)\/([A-Za-z0-9_.-]+\.webp)$/;
export const MAX_SINGLE_WEBP_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_PACK_BYTES = 64 * 1024 * 1024;

export interface RawAvatarItem {
  id: string;
  label?: string;
  file?: string;
  url?: string;
  mediaKey?: string;
}

export interface RawManifestDoc {
  version: number;
  chars: string[];
  weapons: string[];
  boxes: string[];
  currency: string[];
  avatars: RawAvatarItem[];
  banners: Record<string, string>;
  itemAlias: Record<string, string>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function stripWebpExt(s: string): string {
  return s.toLowerCase().endsWith(".webp") ? s.slice(0, -5) : s;
}

export function cleanMediaStem(raw: string, category: string): string | null {
  const s = raw.trim().replace(/^\.?\//, "").replace(/^media\//, "");
  const withoutCat = s.startsWith(`${category}/`) ? s.slice(category.length + 1) : s;
  const stem = stripWebpExt(withoutCat);
  if (!stem || stem.includes("..") || stem.includes("/") || stem.includes("\\") || !/^[A-Za-z0-9_.-]+$/.test(stem)) {
    return null;
  }
  return stem;
}

/** 校验 WebP 魔数 `RIFF....WEBP` 与单文件体积上限（不依赖 Node `Buffer`）。 */
export function isValidWebpBytes(buf: Uint8Array): boolean {
  if (buf.length < 12 || buf.length > MAX_SINGLE_WEBP_BYTES) return false;
  return (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  );
}

function normalizeIdList(raw: unknown, category: string): string[] {
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const cand = typeof item === "string" ? item : isPlainObject(item) && typeof item.id === "string" ? item.id : null;
      if (!cand) continue;
      const stem = cleanMediaStem(cand, category);
      if (stem) seen.add(stem);
    }
  } else if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (k.startsWith("_") || !v) continue;
      const stem = cleanMediaStem(k, category);
      if (stem) seen.add(stem);
    }
  }
  return [...seen];
}

function normalizeAvatarList(raw: unknown): RawAvatarItem[] {
  const byId = new Map<string, RawAvatarItem>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const stem = cleanMediaStem(item, "avatars");
        if (stem && !byId.has(stem)) byId.set(stem, { id: stem, file: stem });
      } else if (isPlainObject(item) && typeof item.id === "string") {
        const id = cleanMediaStem(item.id, "avatars");
        if (!id || byId.has(id)) continue;
        const rawFile =
          typeof item.file === "string"
            ? item.file
            : typeof item.mediaKey === "string"
              ? item.mediaKey
              : typeof item.url === "string"
                ? item.url
                : id;
        const fileStem = cleanMediaStem(rawFile, "avatars") ?? id;
        const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : undefined;
        byId.set(id, { id, ...(label ? { label } : {}), file: fileStem });
      }
    }
  } else if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (k.startsWith("_") || !v) continue;
      const id = cleanMediaStem(k, "avatars");
      if (!id || byId.has(id)) continue;
      if (isPlainObject(v)) {
        const rawFile = typeof v.file === "string" ? v.file : typeof v.mediaKey === "string" ? v.mediaKey : id;
        const fileStem = cleanMediaStem(rawFile, "avatars") ?? id;
        const label = typeof v.label === "string" && v.label.trim() ? v.label.trim() : undefined;
        byId.set(id, { id, ...(label ? { label } : {}), file: fileStem });
      } else if (typeof v === "string") {
        const looksPath = v.includes("/") || v.toLowerCase().endsWith(".webp") || v === id;
        byId.set(id, looksPath ? { id, file: cleanMediaStem(v, "avatars") ?? id } : { id, label: v.trim(), file: id });
      } else {
        byId.set(id, { id, file: id });
      }
    }
  }
  return [...byId.values()];
}

function normalizeBannerMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const stem = cleanMediaStem(item, "banners");
      if (stem) out[stem] = `${stem}.webp`;
    }
    return out;
  }
  if (isPlainObject(raw)) {
    for (const [poolRaw, v] of Object.entries(raw)) {
      const poolId = poolRaw.trim();
      if (!poolId || poolId.startsWith("_") || poolId.includes("..") || !v) continue;
      const stem =
        v === true ? cleanMediaStem(poolId, "banners") : typeof v === "string" ? cleanMediaStem(v, "banners") : null;
      if (stem) out[poolId] = `${stem}.webp`;
    }
  }
  return out;
}

function normalizeAliasMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(raw)) return out;
  for (const [kRaw, v] of Object.entries(raw)) {
    const k = kRaw.trim();
    if (!k || k.startsWith("_") || typeof v !== "string") continue;
    const cleaned = v.trim().replace(/^\.?\//, "").replace(/^media\//, "");
    if (!cleaned || cleaned.includes("..") || cleaned.includes("\\") || /^[a-z]+:/i.test(cleaned)) continue;
    out[k] = cleaned;
  }
  return out;
}

export function normalizeRawManifestDoc(raw: unknown): RawManifestDoc {
  if (!isPlainObject(raw)) {
    return { version: 1, chars: [], weapons: [], boxes: [], currency: [], avatars: [], banners: {}, itemAlias: {} };
  }
  const version =
    typeof raw.version === "number" && Number.isFinite(raw.version) && raw.version > 0 ? Math.floor(raw.version) : 1;
  return {
    version,
    chars: normalizeIdList(raw.chars, "chars"),
    weapons: normalizeIdList(raw.weapons, "weapons"),
    boxes: normalizeIdList(raw.boxes, "boxes"),
    currency: normalizeIdList(raw.currency, "currency"),
    avatars: normalizeAvatarList(raw.avatars),
    banners: normalizeBannerMap(raw.banners),
    itemAlias: normalizeAliasMap(raw.itemAlias),
  };
}

export function mergeRawManifestDocs(baseInput: unknown, overlayInput: unknown): RawManifestDoc {
  const base = normalizeRawManifestDoc(baseInput);
  const overlay = normalizeRawManifestDoc(overlayInput);

  const mergeList = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  const avatarMap = new Map<string, RawAvatarItem>();
  for (const a of base.avatars) avatarMap.set(a.id, a);
  for (const a of overlay.avatars) avatarMap.set(a.id, a);

  return {
    version: Math.max(base.version, overlay.version),
    chars: mergeList(base.chars, overlay.chars),
    weapons: mergeList(base.weapons, overlay.weapons),
    boxes: mergeList(base.boxes, overlay.boxes),
    currency: mergeList(base.currency, overlay.currency),
    avatars: [...avatarMap.values()],
    banners: { ...base.banners, ...overlay.banners },
    itemAlias: { ...base.itemAlias, ...overlay.itemAlias },
  };
}

/** 列出 manifest 中引用的所有规范相对资源路径（例：`chars/chr_0016_laevat.webp`）。 */
export function collectManifestAssetPaths(doc: RawManifestDoc): string[] {
  const files = new Set<string>();
  for (const s of doc.chars) files.add(`chars/${s}.webp`);
  for (const s of doc.weapons) files.add(`weapons/${s}.webp`);
  for (const s of doc.boxes) files.add(`boxes/${s}.webp`);
  for (const s of doc.currency) files.add(`currency/${s}.webp`);
  for (const av of doc.avatars) {
    const fileStem = av.file ? cleanMediaStem(av.file, "avatars") : null;
    files.add(`avatars/${fileStem ?? av.id}.webp`);
  }
  for (const b of Object.values(doc.banners)) {
    const stem = cleanMediaStem(b, "banners");
    if (stem) files.add(`banners/${stem}.webp`);
  }
  for (const target of Object.values(doc.itemAlias)) {
    const m = /^(chars|weapons|boxes|currency)\/([A-Za-z0-9_.-]+)$/.exec(target);
    if (m) {
      const stem = stripWebpExt(m[2]!);
      files.add(`${m[1]!}/${stem}.webp`);
    }
  }
  return [...files].filter((rel) => SAFE_CATEGORY_REL_RE.test(rel)).sort();
}

export function sanitizeRemoteUpMap(raw: unknown): Record<string, { up6Ids: string[] }> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, { up6Ids: string[] }> = {};
  for (const [k, entry] of Object.entries(raw)) {
    if (k.startsWith("_") || !isPlainObject(entry)) continue;
    const rawIds = entry.up6Ids;
    if (!Array.isArray(rawIds)) continue;
    const up6Ids = rawIds
      .filter((id): id is string => typeof id === "string")
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && /^[A-Za-z0-9_.-]+$/.test(id));
    if (up6Ids.length > 0) {
      out[k] = { up6Ids };
    }
  }
  return out;
}

export function diffRemoteUpPools(
  remoteUp: Record<string, { up6Ids: string[] }>,
  userOverride: Record<string, { up6Ids?: string[] }> = {},
  remoteOverride: Record<string, { up6Ids?: string[] }> = {},
): string[] {
  const builtin = sanitizeRemoteUpMap(upMapBuiltin);
  const diff: string[] = [];
  for (const [poolId, val] of Object.entries(remoteUp)) {
    if (Object.hasOwn(userOverride, poolId)) continue;
    const existing = remoteOverride[poolId]?.up6Ids ?? builtin[poolId]?.up6Ids;
    if (!existing || JSON.stringify(existing) !== JSON.stringify(val.up6Ids)) {
      diff.push(poolId);
    }
  }
  return diff;
}

/** 根据已成功落盘的资源集合过滤增量 manifest，绝不写入缺失文件的幽灵条目。 */
export function buildDeltaManifestDoc(
  remoteDoc: RawManifestDoc,
  builtinRaw: unknown,
  hasFile: (relPath: string) => boolean,
): RawManifestDoc {
  const builtin = normalizeRawManifestDoc(builtinRaw);
  const builtinSets = {
    chars: new Set(builtin.chars),
    weapons: new Set(builtin.weapons),
    boxes: new Set(builtin.boxes),
    currency: new Set(builtin.currency),
    avatars: new Set(builtin.avatars.map((a) => a.id)),
  };

  const chars = remoteDoc.chars.filter((id) => !builtinSets.chars.has(id) && hasFile(`chars/${id}.webp`));
  const weapons = remoteDoc.weapons.filter((id) => !builtinSets.weapons.has(id) && hasFile(`weapons/${id}.webp`));
  const boxes = remoteDoc.boxes.filter((id) => !builtinSets.boxes.has(id) && hasFile(`boxes/${id}.webp`));
  const currency = remoteDoc.currency.filter((id) => !builtinSets.currency.has(id) && hasFile(`currency/${id}.webp`));
  const avatars = remoteDoc.avatars.filter((a) => {
    const fileStem = a.file ? cleanMediaStem(a.file, "avatars") ?? a.id : a.id;
    return !builtinSets.avatars.has(a.id) && hasFile(`avatars/${fileStem}.webp`);
  });

  const banners: Record<string, string> = {};
  for (const [poolId, file] of Object.entries(remoteDoc.banners)) {
    const stem = cleanMediaStem(file, "banners");
    if (stem && hasFile(`banners/${stem}.webp`) && builtin.banners[poolId] !== file) {
      banners[poolId] = file;
    }
  }

  const itemAlias: Record<string, string> = {};
  for (const [itemId, target] of Object.entries(remoteDoc.itemAlias)) {
    if (builtin.itemAlias[itemId] !== target) {
      itemAlias[itemId] = target;
    }
  }

  return {
    version: remoteDoc.version,
    chars,
    weapons,
    boxes,
    currency,
    avatars,
    banners,
    itemAlias,
  };
}

export function extractMediaRelFromZipName(name: string): string | null {
  const clean = name.replace(/^\.?\//, "");
  for (const prefix of ["src/web/public/media/", "dist-web/media/", "dist-mobile/media/", "media/"]) {
    if (clean.startsWith(prefix)) {
      const rest = clean.slice(prefix.length);
      if (SAFE_CATEGORY_REL_RE.test(rest)) return rest;
    }
  }
  if (SAFE_CATEGORY_REL_RE.test(clean)) return clean;
  return null;
}

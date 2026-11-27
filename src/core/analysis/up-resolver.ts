import upMap from "../data/up-map.json" with { type: "json" };
import type { PoolInfo } from "../types.js";

export interface UpResolver {
  up6(poolId: string): { ids: string[]; known: boolean };
}

export interface UpResolverOptions {
  dataDir?: string;
  override?: Record<string, { up6Ids?: unknown }>;
}

export function sanitizeOverrideMap(raw: unknown): Record<string, { up6Ids?: string[] }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, { up6Ids?: string[] }> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (key.startsWith("_")) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawIds = (entry as { up6Ids?: unknown }).up6Ids;
    if (!Array.isArray(rawIds)) continue;
    const up6Ids = rawIds
      .filter((id): id is string => typeof id === "string")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    Object.defineProperty(out, key, {
      value: { up6Ids },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/** 纯内存 UP 映射解析（无文件系统依赖，可供 Node 与移动端共用）。 */
export function makeUpResolverFromOverride(
  pools: Map<string, PoolInfo>,
  overrideInput?: Record<string, { up6Ids?: unknown }>,
): UpResolver {
  const fallback = upMap as unknown as Record<string, { up6Ids?: string[] }>;
  const override = sanitizeOverrideMap(overrideInput);
  return {
    up6(poolId) {
      if (poolId.startsWith("_")) return { ids: [], known: false };
      const fromPool = pools.get(poolId)?.up6Ids ?? [];
      if (fromPool.length > 0) return { ids: fromPool, known: true };
      if (Object.hasOwn(override, poolId)) {
        const ov = override[poolId]?.up6Ids;
        if (Array.isArray(ov)) return { ids: ov, known: ov.length > 0 };
      }
      const fb = Object.hasOwn(fallback, poolId) ? (fallback[poolId]?.up6Ids ?? []) : [];
      return { ids: fb, known: fb.length > 0 };
    },
  };
}

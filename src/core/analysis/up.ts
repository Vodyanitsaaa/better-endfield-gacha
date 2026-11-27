import fs from "node:fs";
import path from "node:path";
import type { PoolInfo } from "../types.js";
import {
  makeUpResolverFromOverride,
  sanitizeOverrideMap,
  type UpResolver,
  type UpResolverOptions,
} from "./up-resolver.js";

export type { UpResolver, UpResolverOptions };

const OVERRIDE_FILE = "up-map.override.json";
const REMOTE_UP_FILE = path.join("media-override", "up-map.json");

function readUpMapFile(filePath: string): Record<string, { up6Ids?: string[] }> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return sanitizeOverrideMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function loadUpMapLayers(dataDir?: string): {
  userOverride: Record<string, { up6Ids?: string[] }>;
  remoteOverride: Record<string, { up6Ids?: string[] }>;
} {
  if (!dataDir || dataDir === ":memory:") {
    return { userOverride: {}, remoteOverride: {} };
  }
  return {
    remoteOverride: readUpMapFile(path.join(dataDir, REMOTE_UP_FILE)),
    userOverride: readUpMapFile(path.join(dataDir, OVERRIDE_FILE)),
  };
}

/**
 * 读取数据目录下的可选本地覆盖文件：
 * - `<dataDir>/media-override/up-map.json`（在线/离线同步的热更新卡池表）
 * - `<dataDir>/up-map.override.json`（用户手工自定义覆盖，优先级更高）
 * 缺失、`:memory:`、格式损坏或非对象时静默返回 `{}`。
 */
export function loadUpMapOverride(dataDir?: string): Record<string, { up6Ids?: string[] }> {
  const { remoteOverride, userOverride } = loadUpMapLayers(dataDir);
  return {
    ...remoteOverride,
    ...userOverride,
  };
}

/**
 * 解析卡池 UP 六星 ID：
 * 1) `_` 前缀保留键直接返回未知；
 * 2) 优先使用已同步入库的 pools 表（/api/content，且 up6Ids 非空）；
 * 3) 其次使用本地覆盖层（`<dataDir>/up-map.override.json` 与 `opts.override`）；
 * 4) 最后回退到内置 `src/core/data/up-map.json`。
 */
export function makeUpResolver(pools: Map<string, PoolInfo>, opts: UpResolverOptions = {}): UpResolver {
  return makeUpResolverFromOverride(pools, {
    ...loadUpMapOverride(opts.dataDir),
    ...sanitizeOverrideMap(opts.override),
  });
}

import type { GachaRecord, PoolInfo, RerunCount } from "../types.js";
import { analyzeAccountCore } from "./engine.js";
import type { AccountAnalysis } from "./types.js";
import { makeUpResolver } from "./up.js";

export * from "./config.js";
export * from "./types.js";
export { luck, tabOf, tone } from "./common.js";
export { analyzeAccountCore, type AnalyzeCoreInput } from "./engine.js";
export { badges, computeRating, globalSummaryFor, overviewFor } from "./summary.js";
export {
  loadUpMapOverride,
  makeUpResolver,
  type UpResolver,
  type UpResolverOptions,
} from "./up.js";
export { makeUpResolverFromOverride } from "./up-resolver.js";

export interface AnalyzeInput {
  accountKey: string;
  /** 时间正序（旧 → 新） */
  records: GachaRecord[];
  pools: PoolInfo[];
  rerunChar: RerunCount[];
  rerunWeapon: RerunCount[];
  /** 可选数据目录，用于读取 `<dataDir>/up-map.override.json` 本地 UP 覆盖 */
  dataDir?: string;
  /** 可选内存 UP 覆盖映射（优先于本地覆盖文件，低于 DB pools） */
  upOverride?: Record<string, { up6Ids?: string[] }>;
  /** 可选时间戳注入，便于测试纯函数幂等性 */
  now?: number;
}

export function analyzeAccount(i: AnalyzeInput): AccountAnalysis {
  const upResolver = makeUpResolver(new Map(i.pools.map((p) => [p.poolId, p])), {
    dataDir: i.dataDir,
    override: i.upOverride,
  });
  return analyzeAccountCore({ ...i, upResolver });
}

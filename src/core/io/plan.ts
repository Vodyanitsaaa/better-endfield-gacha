import type { GachaStoreLike } from "../storage/types.js";
import type { AccountRow, GachaRecord } from "../types.js";

export interface ImportPlan {
  accountKey: string;
  accountExists: boolean;
  total: number;
  newRecords: GachaRecord[];
  duplicates: number;
  truncatedMsDuplicates: number;
  conflicts: Array<{ feed: string; seqId: string }>;
  skipped: Array<{ index: number; reason: string }>;
}

export interface PlanImportOptions {
  /** 允许毫秒被截断为 000（如离愁轩导出）与本地精确时间戳按同一秒判重（保留本地精确记录）。 */
  allowTruncatedMs?: boolean;
}

function recordFingerprint(r: GachaRecord): string {
  return `${r.itemId}|${r.rarity}|${r.gachaTs}|${r.isFree ? 1 : 0}|${r.kind}`;
}

function splitFingerprint(fp: string): { prefix: string; gachaTs: string; suffix: string } | null {
  const kIdx = fp.lastIndexOf("|");
  if (kIdx < 0) return null;
  const fIdx = fp.lastIndexOf("|", kIdx - 1);
  if (fIdx < 0) return null;
  const tsIdx = fp.lastIndexOf("|", fIdx - 1);
  if (tsIdx < 0) return null;
  return {
    prefix: fp.slice(0, tsIdx),
    gachaTs: fp.slice(tsIdx + 1, fIdx),
    suffix: fp.slice(fIdx + 1),
  };
}

function toWholeSeconds(ts: string): string | null {
  if (!/^\d+$/.test(ts)) return null;
  if (ts.length >= 13) return ts.slice(0, ts.length - 3);
  if (ts.length >= 9 && ts.length <= 10) return ts;
  return null;
}

function isTruncatedMsTimestamp(ts: string): boolean {
  if (!/^\d+$/.test(ts)) return false;
  return (ts.length >= 13 && ts.endsWith("000")) || ts.length <= 10;
}

function isTruncatedMsMatch(localFp: string, incomingFp: string): boolean {
  const local = splitFingerprint(localFp);
  const incoming = splitFingerprint(incomingFp);
  if (!local || !incoming) return false;
  if (local.prefix !== incoming.prefix || local.suffix !== incoming.suffix) return false;
  if (!isTruncatedMsTimestamp(incoming.gachaTs)) return false;
  const localSec = toWholeSeconds(local.gachaTs);
  const inSec = toWholeSeconds(incoming.gachaTs);
  return localSec !== null && localSec === inSec;
}

/** 无文件系统依赖的纯导入干跑计划（Node 与移动端共用）。 */
export function planImport(
  store: GachaStoreLike,
  account: AccountRow,
  records: GachaRecord[],
  skipped: ImportPlan["skipped"] = [],
  opts: PlanImportOptions = {},
): ImportPlan {
  const have = store.getRecordFingerprints(account.accountKey);
  const batchSeen = new Map<string, string>();
  const newRecords: GachaRecord[] = [];
  const conflicts: ImportPlan["conflicts"] = [];
  let duplicates = 0;
  let truncatedMsDuplicates = 0;

  for (const r of records) {
    const key = `${r.feed}|${r.seqId}`;
    const myFp = recordFingerprint(r);
    const localFp = have.get(key);
    if (localFp !== undefined) {
      if (localFp === myFp) {
        duplicates++;
      } else if (opts.allowTruncatedMs && isTruncatedMsMatch(localFp, myFp)) {
        duplicates++;
        truncatedMsDuplicates++;
      } else {
        conflicts.push({ feed: r.feed, seqId: r.seqId }); // 保留本地，不覆盖
      }
      continue;
    }
    const batchFp = batchSeen.get(key);
    if (batchFp === undefined) {
      batchSeen.set(key, myFp);
      newRecords.push(r);
    } else if (batchFp === myFp) {
      duplicates++;
    } else {
      conflicts.push({ feed: r.feed, seqId: r.seqId });
    }
  }

  return {
    accountKey: account.accountKey,
    accountExists: store.getAccount(account.accountKey) !== null,
    total: records.length,
    newRecords,
    duplicates,
    truncatedMsDuplicates,
    conflicts,
    skipped,
  };
}

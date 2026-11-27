import type { AccountRow, GachaRecord, PoolInfo, RecordType, RerunCount } from "../types.js";

export interface RecordQuery {
  type?: RecordType;
  feed?: string;
}

/** 抽卡存储抽象接口：桌面端由 `GachaStore`（SQLite）实现，移动端由内存/快照存储实现。 */
export interface GachaStoreLike {
  upsertAccount(a: AccountRow): void;
  listAccounts(): AccountRow[];
  getAccount(accountKey: string): AccountRow | null;
  deleteAccount(accountKey: string): { deleted: boolean; records: number };
  maxSeqId(accountKey: string, feed: string): string | null;
  insertRecords(accountKey: string, records: GachaRecord[]): number;
  getRecords(accountKey: string, q?: RecordQuery): GachaRecord[];
  countRecords(accountKey: string): { total: number; draws: number; byFeed: Record<string, number> };
  countRecordsFiltered(accountKey: string, q?: RecordQuery): number;
  getRecordsPaged(
    accountKey: string,
    q?: RecordQuery & { limit?: number; offset?: number; order?: "asc" | "desc" },
  ): GachaRecord[];
  upsertPool(p: PoolInfo): void;
  getPool(poolId: string): PoolInfo | null;
  getAllPools(): PoolInfo[];
  replaceRerunCounts(accountKey: string, type: RecordType, counts: RerunCount[]): void;
  getRerunCounts(accountKey: string, type: RecordType): RerunCount[];
  getRecordFingerprints(accountKey: string): Map<string, string>;
  getAccountAvatar(accountKey: string): string;
  getAccountAvatars(): Map<string, string>;
  setAccountAvatar(accountKey: string, avatar: string): void;
}

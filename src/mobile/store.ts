import { compareSeqId } from "../core/api/normalize.js";
import type { GachaStoreLike, RecordQuery } from "../core/storage/types.js";
import type { AccountRow, GachaRecord, PoolInfo, RecordType, RerunCount } from "../core/types.js";

export interface MobileSnapshot {
  version: 1;
  accounts: AccountRow[];
  records: Array<GachaRecord & { accountKey: string }>;
  pools: PoolInfo[];
  rerunCounts: Array<{ accountKey: string; type: RecordType; counts: RerunCount[] }>;
  avatars: Array<{ accountKey: string; avatar: string }>;
}

function recordSort(a: GachaRecord, b: GachaRecord): number {
  const ta = Number(a.gachaTs) || 0;
  const tb = Number(b.gachaTs) || 0;
  if (ta !== tb) return ta - tb;
  return compareSeqId(a.seqId, b.seqId);
}

function cloneRecord(r: GachaRecord): GachaRecord {
  return { ...r };
}

/**
 * 移动端纯内存抽卡存储（实现 `GachaStoreLike`），支持序列化快照与异步落盘回调。
 * 保持与桌面 `GachaStore` 相同的去重主键与排序语义，不依赖 `node:sqlite`。
 */
export class MobileStore implements GachaStoreLike {
  private accounts = new Map<string, AccountRow>();
  private recordsByAccount = new Map<string, Map<string, GachaRecord>>();
  private pools = new Map<string, PoolInfo>();
  private rerunCounts = new Map<string, RerunCount[]>();
  private avatars = new Map<string, string>();

  constructor(private readonly onPersist?: (snap: MobileSnapshot) => Promise<void> | void) {}

  private rerunKey(accountKey: string, type: RecordType): string {
    return `${accountKey}\0${type}`;
  }

  private schedulePersist(): void {
    if (!this.onPersist) return;
    void Promise.resolve(this.onPersist(this.exportSnapshot())).catch(() => {
      // 持久化失败由外层注入钩子自行告警，不打断同步流程
    });
  }

  async flushPersist(): Promise<void> {
    if (this.onPersist) {
      await this.onPersist(this.exportSnapshot());
    }
  }

  exportSnapshot(): MobileSnapshot {
    const records: Array<GachaRecord & { accountKey: string }> = [];
    for (const [accountKey, map] of this.recordsByAccount) {
      for (const r of map.values()) {
        records.push({ ...r, accountKey });
      }
    }
    const rerunCounts: MobileSnapshot["rerunCounts"] = [];
    for (const [k, counts] of this.rerunCounts) {
      const idx = k.lastIndexOf("\0");
      const accountKey = k.slice(0, idx);
      const type = k.slice(idx + 1) as RecordType;
      rerunCounts.push({ accountKey, type, counts: counts.map((c) => ({ ...c })) });
    }
    return {
      version: 1,
      accounts: this.listAccounts(),
      records,
      pools: this.getAllPools(),
      rerunCounts,
      avatars: [...this.avatars.entries()].map(([accountKey, avatar]) => ({ accountKey, avatar })),
    };
  }

  loadSnapshot(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const snap = raw as Partial<MobileSnapshot>;
    if (snap.version !== 1) return;

    this.accounts.clear();
    this.recordsByAccount.clear();
    this.pools.clear();
    this.rerunCounts.clear();
    this.avatars.clear();

    for (const a of Array.isArray(snap.accounts) ? snap.accounts : []) {
      if (a && typeof a.accountKey === "string") {
        this.accounts.set(a.accountKey, { ...a });
      }
    }
    for (const r of Array.isArray(snap.records) ? snap.records : []) {
      if (!r || typeof r.accountKey !== "string") continue;
      const { accountKey, ...rec } = r;
      let map = this.recordsByAccount.get(accountKey);
      if (!map) {
        map = new Map();
        this.recordsByAccount.set(accountKey, map);
      }
      map.set(`${rec.feed}|${rec.seqId}`, cloneRecord(rec));
    }
    for (const p of Array.isArray(snap.pools) ? snap.pools : []) {
      if (p && typeof p.poolId === "string") {
        this.pools.set(p.poolId, { ...p, up6Ids: [...(p.up6Ids ?? [])] });
      }
    }
    for (const rc of Array.isArray(snap.rerunCounts) ? snap.rerunCounts : []) {
      if (rc && typeof rc.accountKey === "string" && (rc.type === "char" || rc.type === "weapon")) {
        this.rerunCounts.set(
          this.rerunKey(rc.accountKey, rc.type),
          (rc.counts ?? []).map((c) => ({ ...c })),
        );
      }
    }
    for (const av of Array.isArray(snap.avatars) ? snap.avatars : []) {
      if (av && typeof av.accountKey === "string" && typeof av.avatar === "string" && av.avatar) {
        this.avatars.set(av.accountKey, av.avatar);
      }
    }
  }

  upsertAccount(a: AccountRow): void {
    const prev = this.accounts.get(a.accountKey);
    if (!prev) {
      this.accounts.set(a.accountKey, { ...a });
    } else {
      this.accounts.set(a.accountKey, {
        ...a,
        nickname: a.nickname || prev.nickname,
        channelName: a.channelName || prev.channelName,
      });
    }
    this.schedulePersist();
  }

  listAccounts(): AccountRow[] {
    return [...this.accounts.values()]
      .map((a) => ({ ...a }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getAccount(accountKey: string): AccountRow | null {
    const found = this.accounts.get(accountKey);
    return found ? { ...found } : null;
  }

  deleteAccount(accountKey: string): { deleted: boolean; records: number } {
    const existed = this.accounts.delete(accountKey);
    const map = this.recordsByAccount.get(accountKey);
    const records = map ? map.size : 0;
    this.recordsByAccount.delete(accountKey);
    const rerunChar = this.rerunCounts.delete(this.rerunKey(accountKey, "char"));
    const rerunWeapon = this.rerunCounts.delete(this.rerunKey(accountKey, "weapon"));
    const avatarDeleted = this.avatars.delete(accountKey);
    if (existed || records > 0 || rerunChar || rerunWeapon || avatarDeleted) {
      this.schedulePersist();
    }
    return { deleted: existed, records };
  }

  maxSeqId(accountKey: string, feed: string): string | null {
    const map = this.recordsByAccount.get(accountKey);
    if (!map) return null;
    let best: string | null = null;
    for (const r of map.values()) {
      if (r.feed !== feed) continue;
      if (best === null || compareSeqId(r.seqId, best) > 0) {
        best = r.seqId;
      }
    }
    return best;
  }

  insertRecords(accountKey: string, records: GachaRecord[]): number {
    if (records.length === 0) return 0;
    let map = this.recordsByAccount.get(accountKey);
    if (!map) {
      map = new Map();
      this.recordsByAccount.set(accountKey, map);
    }
    let added = 0;
    for (const r of records) {
      const pk = `${r.feed}|${r.seqId}`;
      if (map.has(pk)) continue;
      map.set(pk, cloneRecord(r));
      added++;
    }
    if (added > 0) this.schedulePersist();
    return added;
  }

  getRecords(accountKey: string, q: RecordQuery = {}): GachaRecord[] {
    const map = this.recordsByAccount.get(accountKey);
    if (!map) return [];
    const out: GachaRecord[] = [];
    for (const r of map.values()) {
      if (q.type && r.type !== q.type) continue;
      if (q.feed && r.feed !== q.feed) continue;
      out.push(cloneRecord(r));
    }
    out.sort(recordSort);
    return out;
  }

  countRecords(accountKey: string): { total: number; draws: number; byFeed: Record<string, number> } {
    const map = this.recordsByAccount.get(accountKey);
    if (!map) return { total: 0, draws: 0, byFeed: {} };
    let total = 0;
    let draws = 0;
    const byFeed: Record<string, number> = {};
    for (const r of map.values()) {
      total++;
      if (r.kind === "draw") {
        draws++;
        byFeed[r.feed] = (byFeed[r.feed] ?? 0) + 1;
      }
    }
    return { total, draws, byFeed };
  }

  countRecordsFiltered(accountKey: string, q: RecordQuery = {}): number {
    const map = this.recordsByAccount.get(accountKey);
    if (!map) return 0;
    let n = 0;
    for (const r of map.values()) {
      if (q.type && r.type !== q.type) continue;
      if (q.feed && r.feed !== q.feed) continue;
      n++;
    }
    return n;
  }

  getRecordsPaged(
    accountKey: string,
    q: RecordQuery & { limit?: number; offset?: number; order?: "asc" | "desc" } = {},
  ): GachaRecord[] {
    const all = this.getRecords(accountKey, q);
    if (q.order === "desc") all.reverse();
    const limit = Math.max(0, Math.trunc(q.limit ?? 200));
    const offset = Math.max(0, Math.trunc(q.offset ?? 0));
    return all.slice(offset, offset + limit);
  }

  upsertPool(p: PoolInfo): void {
    this.pools.set(p.poolId, { ...p, up6Ids: [...p.up6Ids] });
    this.schedulePersist();
  }

  getPool(poolId: string): PoolInfo | null {
    const p = this.pools.get(poolId);
    return p ? { ...p, up6Ids: [...p.up6Ids] } : null;
  }

  getAllPools(): PoolInfo[] {
    return [...this.pools.values()].map((p) => ({ ...p, up6Ids: [...p.up6Ids] }));
  }

  replaceRerunCounts(accountKey: string, type: RecordType, counts: RerunCount[]): void {
    this.rerunCounts.set(
      this.rerunKey(accountKey, type),
      counts.map((c) => ({ ...c })),
    );
    this.schedulePersist();
  }

  getRerunCounts(accountKey: string, type: RecordType): RerunCount[] {
    return (this.rerunCounts.get(this.rerunKey(accountKey, type)) ?? []).map((c) => ({ ...c }));
  }

  getRecordFingerprints(accountKey: string): Map<string, string> {
    const out = new Map<string, string>();
    const map = this.recordsByAccount.get(accountKey);
    if (!map) return out;
    for (const r of map.values()) {
      out.set(`${r.feed}|${r.seqId}`, `${r.itemId}|${r.rarity}|${r.gachaTs}|${r.isFree ? 1 : 0}|${r.kind}`);
    }
    return out;
  }

  getAccountAvatar(accountKey: string): string {
    return this.avatars.get(accountKey) ?? "";
  }

  getAccountAvatars(): Map<string, string> {
    return new Map(this.avatars);
  }

  setAccountAvatar(accountKey: string, avatar: string): void {
    if (avatar === "") {
      this.avatars.delete(accountKey);
    } else {
      this.avatars.set(accountKey, avatar);
    }
    this.schedulePersist();
  }
}

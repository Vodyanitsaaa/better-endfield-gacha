import fs from "node:fs";
import path from "node:path";
import type { GachaStoreLike } from "../storage/types.js";
import type { AccountRow } from "../types.js";
import { planImport, type ImportPlan, type PlanImportOptions } from "./plan.js";

export { planImport, type ImportPlan, type PlanImportOptions };

export function makeBackupPath(dataDir: string, now = new Date()): string {
  const dir = path.join(dataDir, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const raw = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const stamp = `${raw.slice(0, 8)}-${raw.slice(8, 14)}`;
  const base = path.join(dir, `gacha-${stamp}.sqlite`);
  if (!fs.existsSync(base)) return base;
  for (let i = 1; i <= 9999; i++) {
    const candidate = path.join(dir, `gacha-${stamp}-${i}.sqlite`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `gacha-${stamp}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sqlite`);
}

export function createBackup(store: { backupTo(file: string): void }, dataDir: string, now = new Date()): string {
  const file = makeBackupPath(dataDir, now);
  store.backupTo(file);
  return file;
}

export function applyImport(
  store: GachaStoreLike & { backupTo(file: string): void },
  dataDir: string,
  account: AccountRow,
  plan: ImportPlan,
): { added: number; backup: string } {
  const backup = createBackup(store, dataDir); // 落库前先备份
  if (!plan.accountExists) store.upsertAccount(account);
  const added = store.insertRecords(account.accountKey, plan.newRecords);
  return { added, backup };
}

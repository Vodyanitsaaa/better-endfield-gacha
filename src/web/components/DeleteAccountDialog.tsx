import { useState } from "preact/hooks";
import { api } from "../api/client.js";
import type { AccountSummary, DeleteAccountResponse } from "../api/types.js";
import { formatAccountSource, maskName } from "../lib/bar.js";

export function DeleteAccountDialog({
  account,
  privacy,
  onClose,
  onDeleted,
  onToast,
  onAuthError,
}: {
  account: AccountSummary;
  privacy: boolean;
  onClose: () => void;
  onDeleted: (res: DeleteAccountResponse) => Promise<void> | void;
  onToast: (msg: string) => void;
  onAuthError: (err: unknown) => boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirmDelete() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<DeleteAccountResponse>(
        `/api/accounts/${encodeURIComponent(account.accountKey)}`,
        { method: "DELETE" },
      );
      await onDeleted(res);
      onToast(
        `已删除角色，移除 ${res.records} 条记录${res.backup ? `（已自动备份：${res.backup}）` : ""}`,
      );
      onClose();
    } catch (err) {
      if (onAuthError(err)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="delete-account-title">
        <div class="modal-head">
          <h2 id="delete-account-title">删除当前角色</h2>
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={onClose}
            aria-label="关闭删除确认弹窗"
          >
            取消
          </button>
        </div>

        <section class="info-box">
          <div>
            <strong>角色昵称：</strong>
            {maskName(account.nickname, !privacy)}
          </div>
          <div>
            <strong>渠道 / 来源：</strong>
            {account.channelName || "未知渠道"} · {formatAccountSource(account.source)}
          </div>
          <div>
            <strong>账号标识：</strong>
            {privacy ? account.maskedKey : account.accountKey}
          </div>
          <div>
            <strong>本地记录：</strong>
            {account.counts.draws} 抽（含非抽卡共 {account.counts.total} 条）
          </div>
        </section>

        <div class="warn-text" style={{ marginBottom: "12px", lineHeight: 1.55 }}>
          确定要删除该角色的本地数据吗？此操作会永久移除该角色的所有本地抽卡记录、保底/复刻计数与自定义头像。
          官方服务器仅保留近 90 天记录，超过 90 天的历史记录删除后无法通过同步重新拉取。
          （删除前会自动在 backups 文件夹创建整库备份，误删可通过「导入/导出 → 备份与恢复」找回。）
        </div>

        {error && (
          <div class="warn-text" role="alert" style={{ marginBottom: "10px" }}>
            {error}
          </div>
        )}

        <div class="row-inline" style={{ justifyContent: "flex-end" }}>
          <button type="button" class="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            class="btn danger"
            disabled={busy}
            onClick={() => void handleConfirmDelete()}
          >
            {busy ? "删除中…" : "确认删除"}
          </button>
        </div>
      </div>
    </div>
  );
}

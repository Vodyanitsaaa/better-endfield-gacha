import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api/client.js";
import { isMock } from "../api/mock.js";
import type {
  MediaCheckResponse,
  MediaSyncResponse,
  MirrorId,
  StagedUpdateInfo,
  SyncJob,
  UpdateApplyResponse,
  UpdateCheckResponse,
  UpdateInfoResponse,
} from "../api/types.js";

const MAX_PACK_ZIP_BYTES = 56 * 1024 * 1024;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取本地压缩包失败"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function fmtSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function UpdateDialog({
  onClose,
  onMediaUpdated,
  onToast,
  onAuthError,
}: {
  onClose: () => void;
  onMediaUpdated: () => Promise<void> | void;
  onToast: (msg: string) => void;
  onAuthError: (err: unknown) => boolean;
}) {
  const [info, setInfo] = useState<UpdateInfoResponse | null>(null);
  const [mirror, setMirror] = useState<MirrorId>("auto");
  const [customMirror, setCustomMirror] = useState("");
  const [includePrerelease, setIncludePrerelease] = useState(true);

  const [mediaCheck, setMediaCheck] = useState<MediaCheckResponse | null>(null);
  const [mediaResult, setMediaResult] = useState<MediaSyncResponse | null>(null);
  const [appCheck, setAppCheck] = useState<UpdateCheckResponse | null>(null);
  const [staged, setStaged] = useState<StagedUpdateInfo | null>(null);
  const [applyRes, setApplyRes] = useState<UpdateApplyResponse | null>(null);

  const [job, setJob] = useState<SyncJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmounted = useRef(false);

  useEffect(() => {
    unmounted.current = false;
    void loadInfo();
    return () => {
      unmounted.current = true;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  function handleErr(err: unknown) {
    if (onAuthError(err)) return;
    setError(err instanceof Error ? err.message : String(err));
  }

  async function loadInfo() {
    try {
      const res = await api<UpdateInfoResponse>("/api/update/info");
      if (unmounted.current) return;
      setInfo(res);
      setMirror(res.settings.mirror);
      setCustomMirror(res.settings.customMirror);
      setIncludePrerelease(res.settings.includePrerelease);
      setStaged(res.staged);
    } catch (err) {
      handleErr(err);
    }
  }

  async function persistSettings(
    nextMirror = mirror,
    nextCustom = customMirror,
    nextPre = includePrerelease,
  ): Promise<boolean> {
    setError(null);
    try {
      const res = await api<{ settings: UpdateInfoResponse["settings"] }>("/api/update/settings", {
        method: "PUT",
        body: { mirror: nextMirror, customMirror: nextCustom, includePrerelease: nextPre },
      });
      if (!unmounted.current) {
        setMirror(res.settings.mirror);
        setCustomMirror(res.settings.customMirror);
        setIncludePrerelease(res.settings.includePrerelease);
      }
      return true;
    } catch (err) {
      handleErr(err);
      return false;
    }
  }

  function pollJob(jobId: string): Promise<SyncJob> {
    return new Promise((resolve, reject) => {
      const tick = async () => {
        if (unmounted.current) return;
        try {
          const j = await api<SyncJob>(`/api/jobs/${jobId}`);
          if (unmounted.current) return;
          setJob(j);
          if (j.state === "running") {
            timerRef.current = setTimeout(() => void tick(), isMock() ? 100 : 400);
            return;
          }
          resolve(j);
        } catch (err) {
          reject(err);
        }
      };
      void tick();
    });
  }

  function mirrorPayload() {
    return { mirror, customMirror, includePrerelease };
  }

  async function handleCheckMedia() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<MediaCheckResponse>("/api/media/check", {
        method: "POST",
        body: mirrorPayload(),
      });
      if (!unmounted.current) {
        setMediaCheck(res);
        onToast(
          res.alreadyUpToDate
            ? "图鉴与卡池规则已是最新"
            : `发现 ${res.missingAssets.length} 张新图 · ${res.newUpPools.length} 条卡池更新`,
        );
      }
    } catch (err) {
      handleErr(err);
    } finally {
      if (!unmounted.current) setBusy(false);
    }
  }

  async function handleSyncMedia() {
    setBusy(true);
    setError(null);
    setMediaResult(null);
    try {
      const { jobId } = await api<{ jobId: string }>("/api/media/sync", {
        method: "POST",
        body: mirrorPayload(),
      });
      const done = await pollJob(jobId);
      if (unmounted.current) return;
      if (done.state === "error") {
        setError(done.error ?? "同步新图失败");
        return;
      }
      const res = done.result as unknown as MediaSyncResponse;
      setMediaResult(res);
      setMediaCheck(null);
      await onMediaUpdated();
      await loadInfo();
      onToast(
        res.downloaded === 0 && res.updatedUpPools.length === 0
          ? "本地图鉴与卡池表已是最新"
          : `已同步 ${res.downloaded} 张新图 · ${res.updatedUpPools.length} 条卡池规则`,
      );
    } catch (err) {
      handleErr(err);
    } finally {
      if (!unmounted.current) setBusy(false);
    }
  }

  async function handleOfflinePack(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > MAX_PACK_ZIP_BYTES) {
      setError("离线资源压缩包超过 56 MB 上限");
      return;
    }
    setBusy(true);
    setError(null);
    setMediaResult(null);
    try {
      const dataBase64 = await readFileAsBase64(file);
      const res = await api<MediaSyncResponse>("/api/media/import", {
        method: "POST",
        body: { fileName: file.name, dataBase64 },
      });
      if (unmounted.current) return;
      setMediaResult(res);
      await onMediaUpdated();
      await loadInfo();
      onToast(`已导入 ${res.downloaded} 个图片与 ${res.updatedUpPools.length} 条卡池规则`);
    } catch (err) {
      handleErr(err);
    } finally {
      if (!unmounted.current) setBusy(false);
    }
  }

  async function handleCheckAppUpdate() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<UpdateCheckResponse>("/api/update/check", {
        method: "POST",
        body: mirrorPayload(),
      });
      if (!unmounted.current) {
        setAppCheck(res);
        onToast(res.hasUpdate ? `发现新版本 v${res.latestVersion}` : `当前 v${res.currentVersion} 已是最新`);
      }
    } catch (err) {
      handleErr(err);
    } finally {
      if (!unmounted.current) setBusy(false);
    }
  }

  async function applyStagedPackage(targetVersion: string) {
    const res = await api<UpdateApplyResponse>("/api/update/apply", {
      method: "POST",
      body: { version: targetVersion },
    });
    if (!unmounted.current) {
      setApplyRes(res);
      onToast(res.message);
    }
  }

  async function handleQuickUpdate() {
    const targetVer = appCheck?.latestVersion;
    if (!targetVer) return;
    setBusy(true);
    setError(null);
    try {
      // 如果同版本包已经通过 SHA256 本地缓存且当前环境可原地应用，直接应用
      if (staged && staged.version === targetVer && info?.runtime.canApplyInPlace) {
        await applyStagedPackage(staged.version);
        return;
      }

      const { jobId } = await api<{ jobId: string }>("/api/update/download", {
        method: "POST",
        body: {
          version: appCheck.latestVersion,
          tagName: appCheck.tagName,
          ...mirrorPayload(),
        },
      });
      const done = await pollJob(jobId);
      if (unmounted.current) return;
      if (done.state === "error") {
        setError(done.error ?? "下载更新包失败");
        return;
      }
      const nextStaged = done.result as unknown as StagedUpdateInfo;
      setStaged(nextStaged);

      if (info?.runtime.canApplyInPlace) {
        await applyStagedPackage(nextStaged.version);
      } else {
        onToast(`已下载并校验：${nextStaged.assetName}`);
      }
    } catch (err) {
      handleErr(err);
    } finally {
      if (!unmounted.current) setBusy(false);
    }
  }

  async function handleApplyExisting() {
    if (!staged) return;
    setBusy(true);
    setError(null);
    try {
      await applyStagedPackage(staged.version);
    } catch (err) {
      handleErr(err);
    } finally {
      if (!unmounted.current) setBusy(false);
    }
  }

  async function handleOpenRelease() {
    setError(null);
    try {
      await api("/api/update/open-release", {
        method: "POST",
        body: { releaseUrl: appCheck?.releaseUrl || "" },
      });
    } catch (err) {
      handleErr(err);
    }
  }

  const mirrorOptions = info?.mirrors ?? [];

  return (
    <div class="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="update-dialog-title">
        <div class="modal-head">
          <h2 id="update-dialog-title">更新与新图补充</h2>
          <button type="button" class="btn" onClick={onClose} aria-label="关闭更新弹窗">
            关闭
          </button>
        </div>

        {error && <div class="warn-text">{error}</div>}

        <section class="info-box">
          <div class="row-inline" style={{ justifyContent: "space-between", marginBottom: "6px" }}>
            <strong>当前环境：{info ? `v${info.version}` : "加载中…"}</strong>
            {info && (
              <span class="muted">
                {info.runtime.modeLabel} · 图鉴 {info.mediaStats.builtinCount}
                {info.mediaStats.overrideCount > 0 ? `+${info.mediaStats.overrideCount}` : ""}
              </span>
            )}
          </div>

          <div class="field">
            <label htmlFor="update-mirror">下载源 / GitHub 镜像</label>
            <select
              id="update-mirror"
              class="select"
              value={mirror}
              onChange={(e) => {
                const next = (e.target as HTMLSelectElement).value as MirrorId;
                setMirror(next);
                if (next !== "custom" || customMirror.trim()) {
                  void persistSettings(next, customMirror, includePrerelease);
                }
              }}
            >
              {mirrorOptions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          {mirror === "custom" && (
            <div class="field">
              <label htmlFor="custom-mirror-input">自定义代理前缀（以 https: 开头）</label>
              <div class="row-inline">
                <input
                  id="custom-mirror-input"
                  class="input"
                  style={{ flex: 1 }}
                  value={customMirror}
                  placeholder="填写自建代理前缀（以 https: 开头）"
                  onInput={(e) => setCustomMirror((e.target as HTMLInputElement).value)}
                />
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => void persistSettings("custom", customMirror, includePrerelease)}
                >
                  保存
                </button>
              </div>
            </div>
          )}

          <label class="row-inline">
            <input
              type="checkbox"
              checked={includePrerelease}
              onChange={(e) => {
                const next = (e.target as HTMLInputElement).checked;
                setIncludePrerelease(next);
                void persistSettings(mirror, customMirror, next);
              }}
            />
            <span>检查更新时包含预览版（RC）</span>
          </label>
        </section>

        <section class="info-box">
          <strong>免更新补充新图与卡池 UP 规则</strong>
          <div class="muted" style={{ margin: "4px 0 8px" }}>
            直接从仓库增量获取新增角色立绘、武器图标、卡池横幅与 UP 规则，保存至本地数据目录，不影响现有抽卡记录。
          </div>
          <div class="row-inline">
            <button type="button" class="btn primary" disabled={busy} onClick={() => void handleSyncMedia()}>
              一键同步新图
            </button>
            <button type="button" class="btn" disabled={busy} onClick={() => void handleCheckMedia()}>
              检查缺漏
            </button>
            <label class="btn" style={{ cursor: busy ? "not-allowed" : "pointer" }}>
              导入离线资源包 (.zip)
              <input
                type="file"
                accept=".zip,application/zip"
                style={{ display: "none" }}
                disabled={busy}
                onChange={(e) => void handleOfflinePack(e)}
              />
            </label>
          </div>

          {mediaCheck && (
            <div class="muted" style={{ marginTop: "6px" }}>
              来源：{mediaCheck.mirrorUsed} · 远端共 {mediaCheck.remoteAssetCount} 项 · 缺失图片{" "}
              {mediaCheck.missingAssets.length} 张 · 卡池规则更新 {mediaCheck.newUpPools.length} 项
            </div>
          )}

          {mediaResult && (
            <div style={{ marginTop: "6px" }}>
              <div>
                补充完成（{mediaResult.mirrorUsed}）：新增图片 {mediaResult.downloaded} 张，跳过已有{" "}
                {mediaResult.skipped} 张，更新卡池 UP {mediaResult.updatedUpPools.length} 项
                {mediaResult.failed.length > 0 ? `，失败 ${mediaResult.failed.length} 项` : ""}。
              </div>
            </div>
          )}
        </section>

        <section class="info-box">
          <strong>检查软件版本与快捷更新</strong>
          <div class="muted" style={{ margin: "4px 0 8px" }}>
            {info?.runtime.mode === "android-apk"
              ? "下载安装包时强制校验 SHA256 并调起系统安装器更新，应用沙盒内的抽卡记录与登录会话会保留。"
              : "更新前自动备份本地数据库（backups）并强校验 SHA256；便携版原地替换时严格保留 data 目录。"}
          </div>
          <div class="row-inline">
            <button type="button" class="btn" disabled={busy} onClick={() => void handleCheckAppUpdate()}>
              检查新版本
            </button>
            <button type="button" class="btn" onClick={() => void handleOpenRelease()}>
              打开 Release 下载页
            </button>
          </div>

          {appCheck && (
            <div style={{ marginTop: "8px" }}>
              <div>
                <strong>
                  {appCheck.hasUpdate
                    ? `发现新版本 v${appCheck.latestVersion}${appCheck.isPrerelease ? "（预览版）" : ""}`
                    : `已是最新版本 v${appCheck.currentVersion}`}
                </strong>{" "}
                <span class="muted">· 来源：{appCheck.mirrorUsed}</span>
              </div>
              {appCheck.notes && (
                <div class="log-box" style={{ maxHeight: "110px", whiteSpace: "pre-wrap" }}>
                  {appCheck.notes}
                </div>
              )}
              {appCheck.hasUpdate && (
                <div class="row-inline" style={{ marginTop: "6px" }}>
                  <button type="button" class="btn primary" disabled={busy} onClick={() => void handleQuickUpdate()}>
                    {info?.runtime.canApplyInPlace
                      ? staged?.version === appCheck.latestVersion
                        ? info.runtime.mode === "android-apk"
                          ? `立即安装 APK v${appCheck.latestVersion}`
                          : `立即安装 v${appCheck.latestVersion}（自动备份并重启）`
                        : `下载并更新至 v${appCheck.latestVersion}`
                      : `下载校验安装包 (${appCheck.assetName})`}
                  </button>
                </div>
              )}
            </div>
          )}

          {!appCheck && staged && info?.runtime.canApplyInPlace && (
            <div style={{ marginTop: "8px" }}>
              <div class="muted">
                检测到已校验的本地安装包：{staged.assetName} ({fmtSize(staged.size)})
              </div>
              <div class="row-inline" style={{ marginTop: "6px" }}>
                <button type="button" class="btn primary" disabled={busy} onClick={() => void handleApplyExisting()}>
                  {info.runtime.mode === "android-apk"
                    ? `立即安装 APK v${staged.version}`
                    : `立即安装 v${staged.version}（自动备份并重启）`}
                </button>
              </div>
            </div>
          )}

          {applyRes && <div style={{ marginTop: "8px" }}>{applyRes.message}</div>}
        </section>

        {job && (
          <section class="info-box">
            <strong>
              任务状态：{job.state === "running" ? "进行中…" : job.state === "done" ? "已完成" : "失败"}
            </strong>
            <div class="log-box">
              {job.progress.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

import { analyzeAccountCore } from "../core/analysis/engine.js";
import {
  formatBindingsLabel,
  grantOAuth,
  listBindings,
  parseHyTokenInput,
  PassportError,
  qrCreate,
  qrExchange,
  qrPollStatus,
  type Binding,
  type Provider,
} from "../core/auth/passport.js";
import { toCsv } from "../core/io/csv.js";
import { looksLikeLcx, parseLcx, readLcxMeta, resolveLcxAccount, type PoolMapEntry } from "../core/io/lcx.js";
import { planImport } from "../core/io/plan.js";
import { parseV1 } from "../core/io/v1.js";
import { ImportError } from "../core/io/validate.js";
import { maskKey } from "../core/mask.js";
import { fingerprint, scrubUrl } from "../core/redact.js";
import { inspectPassport, syncFromPassport } from "../core/route-b.js";
import { CHANNEL_NAMES, type AccountRow } from "../core/types.js";
import { checkAppUpdate } from "../core/update/checker.js";
import {
  buildDeltaManifestDoc,
  collectManifestAssetPaths,
  diffRemoteUpPools,
  isValidWebpBytes,
  MAX_TOTAL_PACK_BYTES,
  mergeRawManifestDocs,
  normalizeRawManifestDoc,
  SAFE_CATEGORY_REL_RE,
  sanitizeRemoteUpMap,
  type RawManifestDoc,
} from "../core/update/media-pure.js";
import {
  buildGitHubReleaseCandidates,
  buildRawRepoCandidates,
  DEFAULT_MEDIA_REF,
  DEFAULT_REPO,
  defaultUpdateSettings,
  fetchWithMirrorFallback,
  mergeUpdateSettingsPatch,
  MIRROR_OPTIONS,
  parseUpdateSettingsObject,
  repoWebUrl,
  type MirrorCandidate,
  type RepoRef,
} from "../core/update/mirrors-pure.js";
import { expectedAssetNameForMode, runtimeModeLabel } from "../core/update/semver.js";
import type { MediaCheckResult, MediaSyncResult, StagedUpdateInfo, UpdateSettings } from "../core/update/types.js";
import { VERSION } from "../version.js";
import { ApiError, type ApiTransport } from "../web/api/errors.js";
import type {
  BackupListResponse,
  ExportSaveResponse,
  PassportQrStatusResponse,
  SyncJob,
  SyncSummary,
  SyncSummaryItem,
} from "../web/api/types.js";
import type { MobileUpdateBridge, MobileUpdatePersistedState } from "./bridge-types.js";
import type { MobileSnapshot, MobileStore } from "./store.js";
import type { MobileVault } from "./vault.js";

const QR_SESSION_TTL_MS = 5 * 60 * 1000;
const QR_MAX_SESSIONS = 32;
const QR_MAX_CONSECUTIVE_ERRORS = 3;
const MAX_AVATAR_BYTES = 64 * 1024;
const AVATAR_MEDIA_RE = /^media\/(?:avatars|chars)\/[A-Za-z0-9_.-]+\.webp$/;
const AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const textEncoder = new TextEncoder();

interface QrSession {
  provider: Provider;
  save: boolean;
  createdAt: number;
  consecutiveErrors: number;
  result?: Extract<PassportQrStatusResponse, { status: "confirmed" }>;
  errorResult?: Extract<PassportQrStatusResponse, { status: "error" }>;
  confirmPromise?: Promise<PassportQrStatusResponse>;
}

interface MobileBackupEntry {
  file: string;
  size: number;
  mtime: number;
  snapshot: MobileSnapshot;
}

export interface MobileRouterDeps {
  store: MobileStore;
  vault: MobileVault;
  version?: string;
  repo?: RepoRef;
  fetch?: typeof fetch;
  fetchBytes?: (url: string) => Promise<{ status: number; bodyBase64: string }>;
  sleep?: (ms: number) => Promise<void>;
  upOverride?: Record<string, { up6Ids?: string[] }>;
  update?: MobileUpdateBridge;
  initialUpdateState?: MobileUpdatePersistedState;
  initialSettingsJson?: string;
  onShareExport?: (opts: { filename: string; mime: string; text: string }) => Promise<boolean>;
}

function parseJsonSafe(raw: string | undefined): unknown {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function base64ToUint8Array(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function parseProvider(raw: unknown): Provider {
  if (raw === undefined || raw === "") return "hypergryph";
  if (raw !== "hypergryph" && raw !== "gryphline") {
    throw new ApiError(400, "bad_request", "provider 仅支持 hypergryph 或 gryphline");
  }
  return raw;
}

function validateAvatar(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ApiError(400, "bad_avatar", "avatar 必须是字符串");
  }
  if (raw === "") return "";
  if (AVATAR_MEDIA_RE.test(raw) && !raw.includes("..")) return raw;
  if (raw.startsWith("data:")) {
    if (textEncoder.encode(raw).length > MAX_AVATAR_BYTES) {
      throw new ApiError(400, "bad_avatar", "头像 DataURL 超过 64 KB 上限");
    }
    if (AVATAR_DATA_URL_RE.test(raw)) return raw;
    throw new ApiError(400, "bad_avatar", "仅支持 PNG/JPEG/WebP 格式的 base64 DataURL");
  }
  throw new ApiError(400, "bad_avatar", "头像格式非法");
}

function redactBindings(rawBindings: Binding[]) {
  return rawBindings
    .filter((b) => !b.isDeleted)
    .map((b) => ({
      channelName: b.channelName,
      channelMasterId: b.channelMasterId,
      roleCount: b.roles.length,
      isDefault: b.isDefault,
      uidFingerprint: fingerprint(b.uid),
    }));
}

function detectImportFormat(text: string): "v1" | "lcx" {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let doc: unknown;
  try {
    doc = JSON.parse(clean);
  } catch {
    throw new ImportError("导入文件不是合法 JSON");
  }
  if (
    doc &&
    typeof doc === "object" &&
    !Array.isArray(doc) &&
    (doc as Record<string, unknown>).format === "better-endfield-gacha/v1"
  ) {
    return "v1";
  }
  if (looksLikeLcx(doc)) return "lcx";
  throw new ImportError("无法识别导入格式（支持 better-endfield-gacha/v1 与离愁轩 JSON）");
}

function stamp(now = new Date()): string {
  const raw = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${raw.slice(0, 8)}-${raw.slice(8, 14)}`;
}

/** 创建移动端应用内 API 调度器，实现与桌面本地服务同构的 `/api/*` 契约。 */
export function createMobileTransport(deps: MobileRouterDeps): ApiTransport {
  const doFetch = deps.fetch ?? fetch;
  const currentVersion = deps.version ?? VERSION;
  const repo = deps.repo ?? DEFAULT_REPO;
  const jobs = new Map<string, SyncJob>();
  const qrSessions = new Map<string, QrSession>();
  const backups: MobileBackupEntry[] = [];
  let jobSeq = 0;

  // 移动端热更与镜像状态（启动时由原生 updateReadState 注入，内存与原生沙盒保持同步）
  let updateSettings: UpdateSettings = parseUpdateSettingsObject(
    parseJsonSafe(deps.initialSettingsJson),
    currentVersion,
  );
  const builtinManifestRaw = parseJsonSafe(deps.initialUpdateState?.builtinManifestJson);
  let builtinManifest: RawManifestDoc = normalizeRawManifestDoc(builtinManifestRaw);
  let overrideManifest: RawManifestDoc = normalizeRawManifestDoc(
    parseJsonSafe(deps.initialUpdateState?.overrideManifestJson),
  );
  let remoteUpOverride: Record<string, { up6Ids: string[] }> = sanitizeRemoteUpMap(
    parseJsonSafe(deps.initialUpdateState?.remoteUpMapJson),
  );
  const localOverrideFiles = new Set<string>(
    (deps.initialUpdateState?.localOverridePaths ?? []).filter((rel) => SAFE_CATEGORY_REL_RE.test(rel)),
  );
  let stagedUpdate: StagedUpdateInfo | null = deps.initialUpdateState?.staged ?? null;

  function activeUpOverride(): Record<string, { up6Ids?: string[] }> | undefined {
    const hasDeps = deps.upOverride && Object.keys(deps.upOverride).length > 0;
    const hasRemote = Object.keys(remoteUpOverride).length > 0;
    if (!hasDeps && !hasRemote) return undefined;
    return { ...(deps.upOverride ?? {}), ...remoteUpOverride };
  }

  function builtinAssetPaths(): Set<string> {
    return new Set(collectManifestAssetPaths(builtinManifest));
  }

  function hasLocalAsset(relPath: string): boolean {
    if (!SAFE_CATEGORY_REL_RE.test(relPath)) return false;
    return builtinAssetPaths().has(relPath) || localOverrideFiles.has(relPath);
  }

  function mergedManifestDoc(): RawManifestDoc {
    return mergeRawManifestDocs(builtinManifest, overrideManifest);
  }

  function getMediaStats() {
    const builtinCount = collectManifestAssetPaths(builtinManifest).length;
    const overrideCount = collectManifestAssetPaths(mergedManifestDoc()).filter((rel) =>
      localOverrideFiles.has(rel),
    ).length;
    return {
      builtinCount,
      overrideCount,
      hasRemoteUpMap: Object.keys(remoteUpOverride).length > 0,
    };
  }

  function resolveEffectiveSettings(
    overrides?: { mirror?: unknown; customMirror?: unknown; includePrerelease?: unknown },
  ): UpdateSettings {
    if (!overrides) return updateSettings;
    const patch: Partial<UpdateSettings> = {};
    if (overrides.mirror !== undefined && overrides.mirror !== "") {
      patch.mirror = overrides.mirror as UpdateSettings["mirror"];
    }
    if (overrides.customMirror !== undefined) {
      if (typeof overrides.customMirror !== "string") {
        throw new ApiError(400, "bad_mirror", "customMirror 必须是字符串");
      }
      patch.customMirror = overrides.customMirror;
    }
    if (typeof overrides.includePrerelease === "boolean") {
      patch.includePrerelease = overrides.includePrerelease;
    }
    try {
      return mergeUpdateSettingsPatch(updateSettings, patch);
    } catch (e) {
      throw new ApiError(400, "bad_mirror", e instanceof Error ? e.message : String(e));
    }
  }

  function hasRunningKind(kind: string): boolean {
    for (const j of jobs.values()) {
      if (j.kind === kind && j.state === "running") return true;
    }
    return false;
  }

  function startBackgroundJob(
    kind: string,
    runner: (log: (msg: string) => void) => Promise<unknown>,
  ): { jobId: string } {
    const id = `job-${++jobSeq}`;
    const job: SyncJob = {
      id,
      kind,
      state: "running",
      progress: [],
      startedAt: Date.now(),
    };
    jobs.set(id, job);

    void (async (): Promise<void> => {
      try {
        const result = await runner((msg) => job.progress.push(msg));
        job.result = result as SyncSummary;
        job.state = "done";
        job.endedAt = Date.now();
      } catch (err) {
        job.error = scrubUrl(err instanceof Error ? err.message : String(err));
        job.state = "error";
        job.endedAt = Date.now();
      }
    })();

    return { jobId: id };
  }

  async function downloadBinaryWithMirrorFallback(candidates: MirrorCandidate[]): Promise<{
    bytes: Uint8Array;
    base64: string;
    label: string;
  }> {
    if (deps.fetchBytes) {
      const errs: string[] = [];
      for (const c of candidates) {
        try {
          const res = await deps.fetchBytes(c.url);
          if (res.status < 200 || res.status >= 300) {
            errs.push(`${c.label}: HTTP ${res.status}`);
            continue;
          }
          const bytes = base64ToUint8Array(res.bodyBase64);
          return { bytes, base64: res.bodyBase64, label: c.label };
        } catch (e) {
          errs.push(`${c.label}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      throw new Error(`所有下载源均不可用：${errs.join("；")}`);
    }

    const { candidate, response } = await fetchWithMirrorFallback(candidates, {
      fetch: doFetch,
      timeoutMs: 12_000,
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes, base64: uint8ArrayToBase64(bytes), label: candidate.label };
  }

  function createSnapshotBackup(): string {
    const snapshot = deps.store.exportSnapshot();
    const json = JSON.stringify(snapshot);
    const file = `gacha-${stamp()}-${backups.length + 1}.json`;
    backups.unshift({
      file,
      size: textEncoder.encode(json).length,
      mtime: Date.now(),
      snapshot,
    });
    if (backups.length > 10) backups.length = 10;
    return file;
  }

  function hasRunningSync(): boolean {
    return hasRunningKind("sync");
  }

  async function finalizeQrConfirm(
    session: QrSession,
    scanCode: string,
  ): Promise<PassportQrStatusResponse> {
    try {
      const hytoken = await qrExchange(scanCode, doFetch);
      const oauth = await grantOAuth(hytoken, session.provider, doFetch);
      const rawBindings = await listBindings(oauth, session.provider, doFetch);
      const bindings = redactBindings(rawBindings);
      const label = formatBindingsLabel(rawBindings);

      let vaultId: string | undefined;
      if (session.save) {
        vaultId = fingerprint(hytoken);
        await deps.vault.save(vaultId, session.provider, hytoken, label);
      }

      const confirmed: Extract<PassportQrStatusResponse, { status: "confirmed" }> = {
        status: "confirmed",
        ...(vaultId ? { vaultId } : {}),
        label,
        bindings,
      };
      session.result = confirmed;
      return confirmed;
    } catch (err) {
      const errRes: Extract<PassportQrStatusResponse, { status: "error" }> = {
        status: "error",
        error: scrubUrl(err instanceof Error ? err.message : String(err)),
      };
      session.errorResult = errRes;
      return errRes;
    } finally {
      session.confirmPromise = undefined;
    }
  }

  return async (rawPath, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    const url = new URL(rawPath, "http://mobile.local");
    const pathname = url.pathname;
    const body = (init.body ?? {}) as Record<string, unknown>;

    if (method === "GET" && pathname === "/api/health") {
      return { ok: true, version: deps.version ?? VERSION };
    }

    if (method === "GET" && pathname === "/api/accounts") {
      const avatars = deps.store.getAccountAvatars();
      return deps.store.listAccounts().map((a) => {
        const c = deps.store.countRecords(a.accountKey);
        return {
          accountKey: a.accountKey,
          maskedKey: maskKey(a.accountKey, false),
          region: a.region,
          channelName: a.channelName,
          nickname: a.nickname,
          source: a.source,
          updatedAt: a.updatedAt,
          counts: { total: c.total, draws: c.draws },
          avatar: avatars.get(a.accountKey) ?? "",
        };
      });
    }

    const avatarMatch = /^\/api\/accounts\/([^/]+)\/avatar$/.exec(pathname);
    if (method === "PUT" && avatarMatch) {
      const key = decodeURIComponent(avatarMatch[1]!);
      if (!deps.store.getAccount(key)) {
        throw new ApiError(404, "not_found", "账号不存在");
      }
      const avatar = validateAvatar(body.avatar);
      deps.store.setAccountAvatar(key, avatar);
      await deps.store.flushPersist();
      return { accountKey: key, avatar };
    }

    const accountMatch = /^\/api\/accounts\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && accountMatch) {
      const key = decodeURIComponent(accountMatch[1]!);
      if (!deps.store.getAccount(key)) {
        throw new ApiError(404, "not_found", "账号不存在");
      }
      if (hasRunningSync()) {
        throw new ApiError(409, "conflict", "已有同步任务正在运行，请等待同步完成后再删除");
      }
      const backup = createSnapshotBackup();
      const res = deps.store.deleteAccount(key);
      await deps.store.flushPersist();
      return { accountKey: key, deleted: res.deleted, records: res.records, backup };
    }

    const analysisMatch = /^\/api\/accounts\/([^/]+)\/analysis$/.exec(pathname);
    if (method === "GET" && analysisMatch) {
      const key = decodeURIComponent(analysisMatch[1]!);
      if (!deps.store.getAccount(key)) {
        throw new ApiError(404, "not_found", "账号不存在");
      }
      return analyzeAccountCore({
        accountKey: key,
        records: deps.store.getRecords(key),
        pools: deps.store.getAllPools(),
        rerunChar: deps.store.getRerunCounts(key, "char"),
        rerunWeapon: deps.store.getRerunCounts(key, "weapon"),
        upOverride: activeUpOverride(),
      });
    }

    const recordsMatch = /^\/api\/accounts\/([^/]+)\/records$/.exec(pathname);
    if (method === "GET" && recordsMatch) {
      const key = decodeURIComponent(recordsMatch[1]!);
      if (!deps.store.getAccount(key)) {
        throw new ApiError(404, "not_found", "账号不存在");
      }
      const feed = url.searchParams.get("feed") || undefined;
      const rawType = url.searchParams.get("type") || undefined;
      if (rawType !== undefined && rawType !== "char" && rawType !== "weapon") {
        throw new ApiError(400, "bad_request", "无效的 type 参数（仅支持 char|weapon）");
      }
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") || 200)));
      const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
      const rawOrder = url.searchParams.get("order");
      const order = rawOrder === "desc" ? "desc" : "asc";
      return {
        total: deps.store.countRecordsFiltered(key, { type: rawType, feed }),
        items: deps.store.getRecordsPaged(key, { type: rawType, feed, limit, offset, order }),
      };
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
    if (method === "GET" && jobMatch) {
      const job = jobs.get(decodeURIComponent(jobMatch[1]!));
      if (!job) throw new ApiError(404, "not_found", "任务不存在");
      return { ...job, progress: [...job.progress] };
    }

    if (method === "POST" && pathname === "/api/sync") {
      if (body.mode !== "passport") {
        throw new ApiError(400, "bad_request", "移动端仅支持鹰角通行证（路线 B）同步");
      }
      const channel =
        typeof body.channel === "string" && (body.channel === "1" || body.channel === "2")
          ? body.channel
          : undefined;
      const vaultId = typeof body.vaultId === "string" && body.vaultId ? body.vaultId : undefined;
      if (hasRunningSync()) {
        throw new ApiError(409, "conflict", "已有同步任务正在运行");
      }
      const metas = await deps.vault.list();
      if (vaultId && !metas.some((m) => m.id === vaultId)) {
        throw new ApiError(404, "not_found", `未找到 vaultId=${vaultId} 的通行证会话`);
      }
      if (!vaultId && metas.length === 0) {
        throw new ApiError(400, "no_vault", "本地尚未保存通行证会话，请先登录并保存");
      }

      const id = `job-${++jobSeq}`;
      const job: SyncJob = {
        id,
        kind: "sync",
        state: "running",
        progress: [],
        startedAt: Date.now(),
      };
      jobs.set(id, job);

      void (async (): Promise<void> => {
        try {
          const targets = metas.filter((m) => !vaultId || m.id === vaultId);
          const summaryItems: SyncSummaryItem[] = [];
          for (const m of targets) {
            const entry = await deps.vault.load(m.id);
            if (!entry) continue;
            const items = await syncFromPassport({
              store: deps.store,
              hytoken: entry.token,
              provider: entry.provider,
              channel,
              fetch: doFetch,
              sleep: deps.sleep,
              onProgress: (msg) => job.progress.push(msg),
            });
            for (const it of items) {
              const skippedNoRole = !it.error && !it.account && !it.report;
              summaryItems.push({
                channelName:
                  it.account?.channelName ||
                  it.binding.channelName ||
                  CHANNEL_NAMES[it.binding.channelMasterId] ||
                  "",
                maskedKey: it.account
                  ? maskKey(it.account.accountKey, false)
                  : skippedNoRole
                    ? "已跳过（无角色）"
                    : `cn_${it.binding.channelMasterId || "?"}_#unknown`,
                ok: !it.error && (it.report ? it.report.ok : true),
                feeds: (it.report?.feeds ?? []).map((f) => ({
                  label: f.label,
                  fetched: f.fetched,
                  added: f.added,
                  status: f.status,
                  ...(f.error ? { error: scrubUrl(f.error) } : {}),
                })),
                warnings: [...it.warnings, ...(it.report?.warnings ?? [])].map((w) => scrubUrl(w)),
                ...(it.error ? { error: scrubUrl(it.error) } : {}),
              });
            }
          }
          await deps.store.flushPersist();
          const result: SyncSummary = { items: summaryItems };
          job.result = result;
          job.state = "done";
          job.endedAt = Date.now();
        } catch (err) {
          job.error = scrubUrl(err instanceof Error ? err.message : String(err));
          job.state = "error";
          job.endedAt = Date.now();
        }
      })();

      return { jobId: id };
    }

    if (method === "POST" && pathname === "/api/passport/inspect") {
      if (typeof body.input !== "string" || !body.input.trim()) {
        throw new ApiError(400, "bad_request", "请提供通行证 token 或 JSON 内容");
      }
      const provider = parseProvider(body.provider);
      const token = parseHyTokenInput(body.input);
      if (!token) {
        throw new ApiError(400, "bad_token", "无法识别通行证 token");
      }
      let rawBindings: Binding[];
      try {
        rawBindings = await inspectPassport(token, provider, doFetch);
      } catch (err) {
        if (err instanceof PassportError) {
          const status = err.status === undefined || (typeof err.status === "number" && err.status >= 500) ? 502 : 400;
          throw new ApiError(status, "passport_error", err.message);
        }
        throw err;
      }
      const bindings = redactBindings(rawBindings);
      if (body.save === true) {
        const vaultId = fingerprint(token);
        const label = formatBindingsLabel(rawBindings);
        await deps.vault.save(vaultId, provider, token, label);
        return { bindings, vaultId };
      }
      return { bindings };
    }

    if (method === "POST" && pathname === "/api/passport/qr") {
      const provider = parseProvider(body.provider);
      if (provider === "gryphline") {
        throw new ApiError(400, "bad_request", "国际服暂不支持扫码登录，请使用通行证登录页或 token");
      }
      const save = typeof body.save === "boolean" ? body.save : true;
      let created;
      try {
        created = await qrCreate(doFetch);
      } catch (err) {
        if (err instanceof PassportError) {
          throw new ApiError(502, "passport_error", err.message);
        }
        throw err;
      }
      const now = Date.now();
      for (const [id, s] of qrSessions) {
        if (now - s.createdAt > QR_SESSION_TTL_MS) qrSessions.delete(id);
      }
      while (qrSessions.size >= QR_MAX_SESSIONS) {
        const oldest = qrSessions.keys().next().value;
        if (oldest === undefined) break;
        qrSessions.delete(oldest);
      }
      qrSessions.set(created.scanId, {
        provider,
        save,
        createdAt: now,
        consecutiveErrors: 0,
      });
      return { scanId: created.scanId, scanUrl: created.scanUrl };
    }

    const qrMatch = /^\/api\/passport\/qr\/([^/]+)$/.exec(pathname);
    if (method === "GET" && qrMatch) {
      const scanId = decodeURIComponent(qrMatch[1]!);
      const session = qrSessions.get(scanId);
      if (!session || Date.now() - session.createdAt > QR_SESSION_TTL_MS) {
        if (session) qrSessions.delete(scanId);
        throw new ApiError(404, "qr_expired", "扫码会话不存在或已过期，请重新生成");
      }
      if (session.result) return session.result;
      if (session.errorResult) return session.errorResult;
      if (session.confirmPromise) return session.confirmPromise;

      const res = await qrPollStatus(scanId, doFetch);
      if (session.result) return session.result;
      if (session.errorResult) return session.errorResult;
      if (session.confirmPromise) return session.confirmPromise;

      if (!res.ok) {
        session.consecutiveErrors += 1;
        const errMsg = scrubUrl(res.error);
        if (session.consecutiveErrors >= QR_MAX_CONSECUTIVE_ERRORS) {
          const errRes: Extract<PassportQrStatusResponse, { status: "error" }> = {
            status: "error",
            error: `连续 ${session.consecutiveErrors} 次轮询扫码状态失败：${errMsg}`,
          };
          session.errorResult = errRes;
          return errRes;
        }
        return {
          status: "pending" as const,
          consecutiveErrors: session.consecutiveErrors,
          transientError: errMsg,
        };
      }
      if (res.state === "pending") {
        session.consecutiveErrors = 0;
        return {
          status: "pending" as const,
          ...(res.status !== 100 && res.msg ? { hint: res.msg } : {}),
        };
      }
      session.consecutiveErrors = 0;
      session.confirmPromise = finalizeQrConfirm(session, res.scanCode);
      return session.confirmPromise;
    }

    if (method === "GET" && pathname === "/api/passport/vault") {
      return deps.vault.list();
    }

    if (method === "DELETE" && pathname === "/api/passport/vault") {
      return { cleared: await deps.vault.clear() };
    }

    if (method === "POST" && pathname === "/api/export/save") {
      const fmt = body.format;
      if (fmt !== "json" && fmt !== "csv") {
        throw new ApiError(400, "bad_request", "不支持的导出格式（可选 json|csv）");
      }
      const accountKey = typeof body.account === "string" && body.account ? body.account : undefined;
      const list = accountKey
        ? (() => {
            const acc = deps.store.getAccount(accountKey);
            if (!acc) throw new ApiError(404, "not_found", "账号不存在");
            return [acc];
          })()
        : deps.store.listAccounts();
      const includeGifts = fmt === "csv" ? body.includeGifts === true : body.includeGifts !== false;

      let text: string;
      let mime: string;
      let recordsCount = 0;
      if (fmt === "csv") {
        const records = list.flatMap((a) => deps.store.getRecords(a.accountKey));
        text = toCsv(records, { includeGifts });
        recordsCount = records.filter((r) => includeGifts || r.kind === "draw").length;
        mime = "text/csv; charset=utf-8";
      } else {
        const doc = {
          format: "better-endfield-gacha/v1",
          exportedAt: new Date().toISOString(),
          accounts: list.map((a) => {
            const recs = deps.store.getRecords(a.accountKey);
            const kept = includeGifts ? recs : recs.filter((r) => r.kind === "draw");
            recordsCount += kept.length;
            return { ...a, records: kept };
          }),
        };
        text = JSON.stringify(doc, null, 2);
        mime = "application/json; charset=utf-8";
      }

      const filename = `beg-export-${stamp()}.${fmt}`;
      if (deps.onShareExport) {
        await deps.onShareExport({ filename, mime, text });
      }
      const res: ExportSaveResponse = {
        file: filename,
        dir: "app-share",
        bytes: textEncoder.encode(text).length,
        accounts: list.length,
        records: recordsCount,
      };
      return res;
    }

    if (method === "POST" && pathname === "/api/import") {
      if (typeof body.text !== "string" || !body.text.trim()) {
        throw new ApiError(400, "bad_request", "缺少导入内容 text");
      }
      const rawFormat = body.format ?? "auto";
      if (rawFormat !== "auto" && rawFormat !== "v1" && rawFormat !== "lcx") {
        throw new ApiError(400, "bad_request", "format 仅支持 auto|v1|lcx");
      }
      const targetAccount = typeof body.account === "string" && body.account ? body.account : undefined;
      const apply = body.apply === true;
      let format: "v1" | "lcx";
      try {
        format = rawFormat === "auto" ? detectImportFormat(body.text) : rawFormat;
      } catch (err) {
        throw new ApiError(400, "bad_import", err instanceof Error ? err.message : String(err));
      }

      if (format === "v1") {
        let parsed;
        try {
          parsed = parseV1(body.text);
        } catch (err) {
          throw new ApiError(400, "bad_import", err instanceof Error ? err.message : String(err));
        }
        const selected = targetAccount
          ? parsed.filter((p) => p.account.accountKey === targetAccount)
          : parsed;
        if (targetAccount && selected.length === 0) {
          throw new ApiError(404, "not_found", "导入文件中不包含指定账号");
        }
        const plans = selected.map((p) => ({
          parsed: p,
          plan: planImport(deps.store, p.account, p.records, p.skipped),
        }));
        let backupFile: string | undefined;
        if (apply) {
          backupFile = createSnapshotBackup();
          for (const { parsed: p, plan } of plans) {
            if (!plan.accountExists) deps.store.upsertAccount(p.account);
            deps.store.insertRecords(p.account.accountKey, plan.newRecords);
          }
          await deps.store.flushPersist();
        }
        return {
          plans: plans.map(({ plan }) => ({
            maskedKey: maskKey(plan.accountKey, false),
            total: plan.total,
            added: plan.newRecords.length,
            duplicates: plan.duplicates,
            conflicts: plan.conflicts.length,
            skipped: plan.skipped.length,
          })),
          warnings: [],
          unresolvedPools: [],
          applied: apply,
          ...(backupFile ? { backup: backupFile } : {}),
        };
      }

      let acc: AccountRow | null = targetAccount ? deps.store.getAccount(targetAccount) : null;
      let createdAccount = false;
      if (targetAccount && !acc) {
        throw new ApiError(404, "not_found", "目标账号不存在");
      }
      if (!acc) {
        if (body.createAccount !== true) {
          throw new ApiError(400, "need_account", "导入离愁轩 JSON 需要指定目标账号或启用 createAccount");
        }
        let meta;
        try {
          meta = readLcxMeta(body.text);
        } catch (err) {
          throw new ApiError(400, "bad_import", err instanceof Error ? err.message : String(err));
        }
        const resolved = resolveLcxAccount(meta, deps.store.listAccounts());
        acc = resolved.account;
        createdAccount = !resolved.matched;
      }

      let lcxRes;
      try {
        lcxRes = parseLcx(body.text, {
          localRecords: deps.store.getRecords(acc.accountKey),
          poolMap: (body.poolMap as Record<string, PoolMapEntry>) ?? {},
        });
      } catch (err) {
        throw new ApiError(400, "bad_import", err instanceof Error ? err.message : String(err));
      }
      const plan = planImport(deps.store, acc, lcxRes.records, [], { allowTruncatedMs: true });
      let backupFile: string | undefined;
      if (apply) {
        backupFile = createSnapshotBackup();
        if (!plan.accountExists) deps.store.upsertAccount(acc);
        deps.store.insertRecords(acc.accountKey, plan.newRecords);
        await deps.store.flushPersist();
      }
      return {
        plans: [
          {
            maskedKey: maskKey(plan.accountKey, false),
            total: plan.total,
            added: plan.newRecords.length,
            duplicates: plan.duplicates,
            conflicts: plan.conflicts.length,
            skipped: plan.skipped.length,
          },
        ],
        warnings: lcxRes.warnings,
        unresolvedPools: lcxRes.unresolvedPools,
        applied: apply,
        ...(createdAccount ? { createdAccount: true } : {}),
        ...(backupFile ? { backup: backupFile } : {}),
      };
    }

    if (method === "GET" && pathname === "/api/backups") {
      const res: BackupListResponse = {
        dir: "app-sandbox",
        files: backups.map(({ file, size, mtime }) => ({ file, size, mtime })),
      };
      return res;
    }

    if (method === "POST" && pathname === "/api/backup") {
      return { file: createSnapshotBackup() };
    }

    if (method === "POST" && pathname === "/api/backup/restore") {
      const target = backups.find((b) => b.file === body.file);
      if (!target) throw new ApiError(404, "not_found", "备份不存在");
      const apply = body.apply === true;
      const snap = target.snapshot;
      const byAcc = new Map<string, typeof snap.records>();
      for (const r of snap.records) {
        (byAcc.get(r.accountKey) ?? byAcc.set(r.accountKey, []).get(r.accountKey)!).push(r);
      }
      const plans = snap.accounts.map((acc) => {
        const recs = (byAcc.get(acc.accountKey) ?? []).map(({ accountKey: _ak, ...rest }) => rest);
        return { acc, plan: planImport(deps.store, acc, recs) };
      });
      let backupFile: string | undefined;
      if (apply) {
        backupFile = createSnapshotBackup();
        for (const p of snap.pools) deps.store.upsertPool(p);
        for (const { acc, plan } of plans) {
          if (!plan.accountExists) deps.store.upsertAccount(acc);
          deps.store.insertRecords(acc.accountKey, plan.newRecords);
        }
        await deps.store.flushPersist();
      }
      return {
        plans: plans.map(({ plan }) => ({
          maskedKey: maskKey(plan.accountKey, false),
          total: plan.total,
          added: plan.newRecords.length,
          duplicates: plan.duplicates,
          conflicts: plan.conflicts.length,
          skipped: plan.skipped.length,
        })),
        warnings: [],
        unresolvedPools: [],
        applied: apply,
        ...(backupFile ? { backup: backupFile } : {}),
      };
    }

    if (method === "GET" && pathname === "/api/update/info") {
      const canApplyInPlace = Boolean(deps.update);
      return {
        version: currentVersion,
        runtime: {
          mode: "android-apk" as const,
          modeLabel: runtimeModeLabel("android-apk"),
          webDir: "android-assets",
          dataDir: "app-sandbox",
          canApplyInPlace,
        },
        settings: updateSettings,
        mirrors: MIRROR_OPTIONS,
        staged: stagedUpdate,
        mediaStats: getMediaStats(),
      };
    }

    if (method === "PUT" && pathname === "/api/update/settings") {
      const next = resolveEffectiveSettings(body);
      const nextJson = JSON.stringify(next, null, 2) + "\n";
      if (deps.update) {
        await deps.update.writeSettings(nextJson);
      }
      updateSettings = next;
      return { settings: updateSettings };
    }

    if (method === "POST" && pathname === "/api/update/check") {
      const settings = resolveEffectiveSettings(body);
      try {
        return await checkAppUpdate({
          currentVersion,
          settings,
          runtime: {
            mode: "android-apk",
            canApplyInPlace: Boolean(deps.update),
          },
          repo,
          fetch: doFetch,
        });
      } catch (err) {
        throw new ApiError(502, "update_check_failed", err instanceof Error ? err.message : String(err));
      }
    }

    if (method === "POST" && pathname === "/api/update/download") {
      if (typeof body.version !== "string" || !body.version.trim()) {
        throw new ApiError(400, "bad_request", "缺少目标版本号 version");
      }
      if (!deps.update) {
        throw new ApiError(400, "unsupported", "当前测试/网页环境未挂载 Android 安装器桥接");
      }
      if (hasRunningKind("update-download")) {
        throw new ApiError(409, "conflict", "已有更新下载任务正在运行");
      }
      const targetVersion = body.version.trim();
      const tagName =
        typeof body.tagName === "string" && body.tagName.trim()
          ? body.tagName.trim()
          : `android-v${targetVersion.replace(/^v/i, "")}`;
      const assetName = expectedAssetNameForMode(targetVersion, "android-apk");
      const assetRel = `releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(assetName)}`;
      const shaRel = `${assetRel}.sha256`;
      const settings = resolveEffectiveSettings(body);
      const assetCandidates = buildGitHubReleaseCandidates(assetRel, settings, repo);
      const shaCandidates = buildGitHubReleaseCandidates(shaRel, settings, repo);
      const updateBridge = deps.update;

      return startBackgroundJob("update-download", async (log) => {
        log(`正在下载并校验 ${assetName}…`);
        const info = await updateBridge.downloadAndStageApk({
          version: targetVersion,
          tagName,
          assetName,
          candidateUrls: assetCandidates.map((c) => ({ label: c.label, url: c.url })),
          sha256CandidateUrls: shaCandidates.map((c) => ({ label: c.label, url: c.url })),
        });
        stagedUpdate = info;
        log(`SHA256 校验通过（${info.mirrorUsed}），安装包已就绪`);
        return info;
      });
    }

    if (method === "POST" && pathname === "/api/update/apply") {
      if (!deps.update) {
        throw new ApiError(400, "unsupported", "当前环境不支持应用 Android APK 更新");
      }
      if (!stagedUpdate) {
        throw new ApiError(404, "not_found", "尚未下载并校验完成可用的 APK 安装包");
      }
      const reqVer = typeof body.version === "string" && body.version.trim() ? body.version.trim() : stagedUpdate.version;
      if (reqVer !== stagedUpdate.version) {
        throw new ApiError(409, "conflict", `当前已暂存安装包为 v${stagedUpdate.version}，与请求版本不一致`);
      }
      const applyOut = await deps.update.installStagedApk({ version: stagedUpdate.version });
      return {
        started: applyOut.started,
        mode: "android-apk" as const,
        version: stagedUpdate.version,
        backupFile: "",
        message: applyOut.message,
        shuttingDown: false,
      };
    }

    if (method === "POST" && pathname === "/api/update/open-release") {
      const releasesBase = `${repoWebUrl(repo)}/releases`;
      const rawUrl =
        typeof body.releaseUrl === "string" && body.releaseUrl.trim() ? body.releaseUrl.trim() : releasesBase;
      if (!rawUrl.startsWith(releasesBase)) {
        throw new ApiError(400, "bad_url", "仅允许打开本项目官方 Releases 页面");
      }
      if (!deps.update) {
        return { ok: false, url: rawUrl };
      }
      const ok = await deps.update.openReleasePage(rawUrl);
      return { ok, url: rawUrl };
    }

    if (method === "POST" && pathname === "/api/media/check") {
      const settings = resolveEffectiveSettings(body);
      const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : DEFAULT_MEDIA_REF;
      try {
        const manifestCands = buildRawRepoCandidates("src/web/public/media/manifest.json", ref, settings, repo);
        const { candidate, response } = await fetchWithMirrorFallback(manifestCands, {
          fetch: doFetch,
          timeoutMs: 10_000,
          accept: "application/json, text/plain, */*",
        });
        const remoteDoc = normalizeRawManifestDoc((await response.json()) as unknown);
        const remoteAssets = collectManifestAssetPaths(remoteDoc);
        const localAssets = collectManifestAssetPaths(mergedManifestDoc()).filter((rel) => hasLocalAsset(rel));
        const missingAssets = remoteAssets.filter((rel) => !hasLocalAsset(rel));

        let newUpPools: string[] = [];
        try {
          const upCands = buildRawRepoCandidates("src/core/data/up-map.json", ref, settings, repo);
          const { response: upRes } = await fetchWithMirrorFallback(upCands, {
            fetch: doFetch,
            timeoutMs: 8_000,
            accept: "application/json, */*",
          });
          const remoteUp = sanitizeRemoteUpMap(await upRes.json());
          newUpPools = diffRemoteUpPools(remoteUp, deps.upOverride, remoteUpOverride);
        } catch {
          // 次要 up-map 检测异常不阻断媒体缺漏检查
        }

        const out: MediaCheckResult = {
          mirrorUsed: candidate.label,
          remoteRef: ref,
          remoteManifestVersion: remoteDoc.version,
          remoteAssetCount: remoteAssets.length,
          localAssetCount: localAssets.length,
          missingAssets,
          newUpPools,
          upAlreadySynced: newUpPools.length === 0,
          alreadyUpToDate: missingAssets.length === 0 && newUpPools.length === 0,
          checkedAt: Date.now(),
        };
        return out;
      } catch (err) {
        throw new ApiError(502, "media_check_failed", err instanceof Error ? err.message : String(err));
      }
    }

    if (method === "POST" && pathname === "/api/media/sync") {
      if (hasRunningKind("media-sync")) {
        throw new ApiError(409, "conflict", "已有图片资源同步任务正在运行");
      }
      const settings = resolveEffectiveSettings(body);
      const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : DEFAULT_MEDIA_REF;

      return startBackgroundJob("media-sync", async (log) => {
        log("正在检查远端图鉴清单…");
        const manifestCands = buildRawRepoCandidates("src/web/public/media/manifest.json", ref, settings, repo);
        const { candidate: manifestCand, response: manifestRes } = await fetchWithMirrorFallback(manifestCands, {
          fetch: doFetch,
          timeoutMs: 10_000,
          accept: "application/json, text/plain, */*",
        });
        const remoteDoc = normalizeRawManifestDoc((await manifestRes.json()) as unknown);
        const remoteAssets = collectManifestAssetPaths(remoteDoc);
        const missingAssets = remoteAssets.filter((rel) => !hasLocalAsset(rel));
        log(`远端清单共 ${remoteAssets.length} 项，待补充 ${missingAssets.length} 张图片`);

        const addedAssets: string[] = [];
        const failed: Array<{ path: string; reason: string }> = [];
        const downloadedFiles: Array<{ relPath: string; base64: string }> = [];
        let cursor = 0;

        const worker = async () => {
          while (cursor < missingAssets.length) {
            const rel = missingAssets[cursor++]!;
            try {
              const fileCands = buildRawRepoCandidates(`src/web/public/media/${rel}`, ref, settings, repo);
              const { bytes, base64 } = await downloadBinaryWithMirrorFallback(fileCands);
              if (!isValidWebpBytes(bytes)) {
                throw new Error("非有效 WebP 文件头");
              }
              localOverrideFiles.add(rel);
              addedAssets.push(rel);
              downloadedFiles.push({ relPath: rel, base64 });
              log(`已同步 ${addedAssets.length}/${missingAssets.length}：${rel}`);
            } catch (e) {
              failed.push({ path: rel, reason: e instanceof Error ? e.message : String(e) });
            }
          }
        };

        if (missingAssets.length > 0) {
          await Promise.all(Array.from({ length: Math.min(4, missingAssets.length) }, () => worker()));
        }

        const combinedOverride = mergeRawManifestDocs(overrideManifest, remoteDoc);
        const cleanDelta = buildDeltaManifestDoc(combinedOverride, builtinManifestRaw, (rel) => hasLocalAsset(rel));
        overrideManifest = cleanDelta;
        if (deps.update) {
          await deps.update.writeMediaOverrides(downloadedFiles, JSON.stringify(cleanDelta, null, 2) + "\n");
        }

        let updatedUpPools: string[] = [];
        try {
          log("正在检查卡池 UP 规则表 (up-map.json)…");
          const upCands = buildRawRepoCandidates("src/core/data/up-map.json", ref, settings, repo);
          const { response: upRes } = await fetchWithMirrorFallback(upCands, {
            fetch: doFetch,
            timeoutMs: 10_000,
            accept: "application/json, */*",
          });
          const remoteUp = sanitizeRemoteUpMap(await upRes.json());
          updatedUpPools = diffRemoteUpPools(remoteUp, deps.upOverride, remoteUpOverride);
          remoteUpOverride = remoteUp;
          if (deps.update) {
            await deps.update.writeRemoteUpMap(
              JSON.stringify({ _comment: "由 BEGT 移动端热补丁维护", ...remoteUp }, null, 2) + "\n",
            );
          }
          if (updatedUpPools.length > 0) {
            log(`已更新 ${updatedUpPools.length} 个卡池 UP 规则`);
          }
        } catch (e) {
          log(`卡池 UP 规则跳过更新：${e instanceof Error ? e.message : String(e)}`);
        }

        const result: MediaSyncResult = {
          mirrorUsed: manifestCand.label,
          downloaded: addedAssets.length,
          skipped: remoteAssets.length - missingAssets.length,
          failed,
          addedAssets,
          updatedUpPools,
          manifestVersion: mergedManifestDoc().version,
        };
        return result;
      });
    }

    if (method === "POST" && pathname === "/api/media/import") {
      if (!deps.update) {
        throw new ApiError(400, "unsupported", "当前环境未挂载移动端离线包解压桥接");
      }
      if (typeof body.dataBase64 !== "string" || !body.dataBase64.trim()) {
        throw new ApiError(400, "bad_request", "缺少离线资源压缩包数据");
      }
      const cleanB64 = body.dataBase64.trim().replace(/^data:[^;]+;base64,/i, "");
      const approxBytes = Math.floor((cleanB64.length * 3) / 4);
      if (!cleanB64 || approxBytes === 0 || approxBytes > MAX_TOTAL_PACK_BYTES) {
        throw new ApiError(400, "bad_request", "离线压缩包大小无效或超过 64 MB 上限");
      }
      const zipOut = await deps.update.importMediaZip(cleanB64);
      const inferred = normalizeRawManifestDoc(null);
      for (const rel of zipOut.addedAssets) {
        if (!SAFE_CATEGORY_REL_RE.test(rel)) continue;
        localOverrideFiles.add(rel);
        const [cat, fileName] = rel.split("/") as [string, string];
        const stem = fileName.slice(0, -5);
        if (cat === "chars") inferred.chars.push(stem);
        else if (cat === "weapons") inferred.weapons.push(stem);
        else if (cat === "boxes") inferred.boxes.push(stem);
        else if (cat === "currency") inferred.currency.push(stem);
        else if (cat === "avatars") inferred.avatars.push({ id: stem, file: stem });
        else if (cat === "banners") inferred.banners[stem] = `${stem}.webp`;
      }

      let updatedUpPools: string[] = [];
      const parsedUpRaw = parseJsonSafe(zipOut.upMapJson);
      if (parsedUpRaw !== null) {
        const parsedUp = sanitizeRemoteUpMap(parsedUpRaw);
        updatedUpPools = diffRemoteUpPools(parsedUp, deps.upOverride, remoteUpOverride);
        remoteUpOverride = { ...remoteUpOverride, ...parsedUp };
        await deps.update.writeRemoteUpMap(
          JSON.stringify({ _comment: "离线资源包导入的卡池 UP 规则", ...remoteUpOverride }, null, 2) + "\n",
        );
      }

      const explicitRaw = parseJsonSafe(zipOut.explicitManifestJson);
      if (zipOut.addedAssets.length === 0 && updatedUpPools.length === 0 && explicitRaw === null) {
        throw new ApiError(400, "bad_media_pack", "压缩包中未发现可用的 .webp 图片、manifest.json 或 up-map.json");
      }

      let mergedDoc = mergeRawManifestDocs(overrideManifest, inferred);
      if (explicitRaw !== null) {
        mergedDoc = mergeRawManifestDocs(mergedDoc, normalizeRawManifestDoc(explicitRaw));
      }
      const cleanDelta = buildDeltaManifestDoc(mergedDoc, builtinManifestRaw, (rel) => hasLocalAsset(rel));
      overrideManifest = cleanDelta;
      await deps.update.writeMediaOverrides([], JSON.stringify(cleanDelta, null, 2) + "\n");

      const result: MediaSyncResult = {
        mirrorUsed: "本地离线压缩包",
        downloaded: zipOut.addedAssets.length,
        skipped: 0,
        failed: zipOut.failed,
        addedAssets: zipOut.addedAssets,
        updatedUpPools,
        manifestVersion: mergedManifestDoc().version,
      };
      return result;
    }

    throw new ApiError(404, "not_found", `移动端暂不支持接口：${method} ${pathname}`);
  };
}

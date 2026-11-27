import fs from "node:fs";
import path from "node:path";
import {
  applyStagedUpdate,
  checkAppUpdate,
  checkMediaUpdates,
  collectManifestAssetPaths,
  detectRuntimeEnv,
  downloadAndVerifyUpdate,
  GITHUB_REPO_WEB_URL,
  hasLocalMediaAsset,
  importOfflineMediaPack,
  isMirrorId,
  MIRROR_OPTIONS,
  mediaOverrideDir,
  normalizeCustomMirrorUrl,
  readJsonIfExists,
  readMergedManifest,
  readStagedUpdate,
  readUpdateSettings,
  runtimeModeLabel,
  syncMediaUpdates,
  writeUpdateSettings,
} from "../../core/update/index.js";
import type { InstallMode, MirrorId, UpdateSettings } from "../../core/update/index.js";
import { HttpError, type Router } from "../http.js";
import type { AppDeps } from "../index.js";
import { openExternalUrl } from "../open-window.js";

const MAX_MEDIA_PACK_BASE64_BODY = 90 * 1024 * 1024;
const MAX_MEDIA_PACK_RAW_BYTES = 64 * 1024 * 1024;

function resolveRuntime(deps: AppDeps) {
  return (
    deps.runtime ??
    detectRuntimeEnv({
      dataDir: deps.dataDir,
      webDir: deps.webDir ?? "",
    })
  );
}

function resolveEffectiveSettings(
  deps: AppDeps,
  overrides?: { mirror?: unknown; customMirror?: unknown; includePrerelease?: unknown },
): UpdateSettings {
  const saved = readUpdateSettings(deps.dataDir, deps.version);
  if (!overrides) return saved;

  let mirror: MirrorId = saved.mirror;
  if (overrides.mirror !== undefined && overrides.mirror !== "") {
    if (!isMirrorId(overrides.mirror)) {
      throw new HttpError(400, "不支持的镜像源选项", "bad_mirror");
    }
    mirror = overrides.mirror;
  }

  let customMirror = saved.customMirror;
  if (overrides.customMirror !== undefined) {
    if (typeof overrides.customMirror !== "string") {
      throw new HttpError(400, "customMirror 必须是字符串", "bad_mirror");
    }
    try {
      customMirror = normalizeCustomMirrorUrl(overrides.customMirror);
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e), "bad_mirror");
    }
  }

  const includePrerelease =
    typeof overrides.includePrerelease === "boolean" ? overrides.includePrerelease : saved.includePrerelease;

  if (mirror === "custom" && !customMirror) {
    throw new HttpError(400, "请先填写自定义镜像地址", "bad_mirror");
  }
  return { mirror, customMirror, includePrerelease };
}

function getMediaStats(webDir: string, dataDir: string) {
  const builtin = readMergedManifest(webDir, undefined);
  const builtinAssets = collectManifestAssetPaths(builtin).filter((rel) => hasLocalMediaAsset(webDir, undefined, rel));
  let overrideFiles = 0;
  const overrideRoot = dataDir && dataDir !== ":memory:" ? mediaOverrideDir(dataDir) : "";
  if (overrideRoot && fs.existsSync(overrideRoot)) {
    const merged = readMergedManifest(webDir, dataDir);
    for (const rel of collectManifestAssetPaths(merged)) {
      if (fs.existsSync(path.join(overrideRoot, rel))) {
        overrideFiles += 1;
      }
    }
  }
  const hasRemoteUpMap =
    overrideRoot !== "" && readJsonIfExists(path.join(overrideRoot, "up-map.json")) !== null;
  return {
    builtinCount: builtinAssets.length,
    overrideCount: overrideFiles,
    hasRemoteUpMap,
  };
}

export function register(router: Router, deps: AppDeps): void {
  router.get("/api/update/info", () => {
    const runtime = resolveRuntime(deps);
    const settings = readUpdateSettings(deps.dataDir, deps.version);
    const staged = readStagedUpdate(deps.dataDir);
    const webDir = deps.webDir ?? runtime.webDir;
    return {
      version: deps.version,
      runtime: {
        ...runtime,
        modeLabel: runtimeModeLabel(runtime.mode),
      },
      settings,
      mirrors: MIRROR_OPTIONS,
      staged,
      mediaStats: getMediaStats(webDir, deps.dataDir),
    };
  });

  router.add("PUT", "/api/update/settings", async (c) => {
    const body = await c.json<{ mirror?: unknown; customMirror?: unknown; includePrerelease?: unknown }>();
    const nextPatch = resolveEffectiveSettings(deps, body);
    try {
      const saved = writeUpdateSettings(deps.dataDir, nextPatch, deps.version);
      return { settings: saved };
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e), "bad_settings");
    }
  });

  router.post("/api/update/check", async (c) => {
    const body = await c.json<{ mirror?: unknown; customMirror?: unknown; includePrerelease?: unknown }>();
    const settings = resolveEffectiveSettings(deps, body);
    const runtime = resolveRuntime(deps);
    try {
      return await checkAppUpdate({
        currentVersion: deps.version,
        settings,
        runtime,
        fetch: deps.fetch,
      });
    } catch (e) {
      throw new HttpError(502, e instanceof Error ? e.message : String(e), "update_check_failed");
    }
  });

  router.post("/api/update/download", async (c) => {
    const body = await c.json<{
      version?: unknown;
      tagName?: unknown;
      targetMode?: unknown;
      mirror?: unknown;
      customMirror?: unknown;
      includePrerelease?: unknown;
    }>();
    if (deps.dataDir === ":memory:") {
      throw new HttpError(400, "内存数据库模式不支持下载更新包", "bad_request");
    }
    if (typeof body.version !== "string" || !body.version.trim()) {
      throw new HttpError(400, "缺少目标版本号 version", "bad_request");
    }
    const version = body.version.trim();
    const tagName = typeof body.tagName === "string" && body.tagName.trim() ? body.tagName.trim() : `v${version}`;
    let targetMode: InstallMode | undefined;
    if (body.targetMode !== undefined && body.targetMode !== "") {
      if (
        body.targetMode !== "tauri-nsis" &&
        body.targetMode !== "tauri-portable" &&
        body.targetMode !== "cli-portable" &&
        body.targetMode !== "source"
      ) {
        throw new HttpError(400, "无效的 targetMode", "bad_request");
      }
      targetMode = body.targetMode;
    }

    if (deps.jobs.hasRunning("update-download")) {
      throw new HttpError(409, "已有更新下载任务正在运行", "conflict");
    }

    const settings = resolveEffectiveSettings(deps, body);
    const runtime = resolveRuntime(deps);
    const job = deps.jobs.start("update-download", async (log) => {
      return await downloadAndVerifyUpdate({
        version,
        tagName,
        targetMode,
        runtime,
        settings,
        dataDir: deps.dataDir,
        fetch: deps.fetch,
        onProgress: log,
      });
    });

    return { jobId: job.id };
  });

  router.post("/api/update/apply", async (c) => {
    const body = await c.json<{ version?: unknown }>();
    if (deps.dataDir === ":memory:") {
      throw new HttpError(400, "内存数据库模式不支持原地更新", "bad_request");
    }
    const staged = readStagedUpdate(deps.dataDir);
    if (!staged) {
      throw new HttpError(404, "尚未下载并校验完成可用的更新包", "not_found");
    }
    if (typeof body.version === "string" && body.version.trim() && body.version.trim() !== staged.version) {
      throw new HttpError(409, `当前已暂存安装包为 v${staged.version}，与请求版本不一致`, "conflict");
    }

    const runtime = resolveRuntime(deps);
    try {
      const result = applyStagedUpdate({
        staged,
        runtime,
        store: deps.store,
        dataDir: deps.dataDir,
        parentPid: deps.parentPid,
        spawnDetached: deps.spawnDetached,
        requestShutdown: () => {
          if (deps.requestShutdown) {
            const timer = setTimeout(() => {
              deps.requestShutdown?.();
            }, 150);
            timer.unref?.();
          }
        },
      });
      return result;
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e), "update_apply_failed");
    }
  });

  router.post("/api/update/open-release", async (c) => {
    const body = await c.json<{ releaseUrl?: unknown }>();
    const rawUrl = typeof body.releaseUrl === "string" && body.releaseUrl.trim() ? body.releaseUrl.trim() : `${GITHUB_REPO_WEB_URL}/releases`;
    if (!rawUrl.startsWith(`${GITHUB_REPO_WEB_URL}/releases`)) {
      throw new HttpError(400, "仅允许打开本项目官方 Releases 页面", "bad_url");
    }
    (deps.openExternal ?? openExternalUrl)(rawUrl);
    return { ok: true, url: rawUrl };
  });

  router.post("/api/media/check", async (c) => {
    const body = await c.json<{ ref?: unknown; mirror?: unknown; customMirror?: unknown }>();
    const settings = resolveEffectiveSettings(deps, body);
    const runtime = resolveRuntime(deps);
    const webDir = deps.webDir ?? runtime.webDir;
    const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : undefined;
    try {
      return await checkMediaUpdates({
        dataDir: deps.dataDir,
        webDir,
        settings,
        ref,
        fetch: deps.fetch,
      });
    } catch (e) {
      throw new HttpError(502, e instanceof Error ? e.message : String(e), "media_check_failed");
    }
  });

  router.post("/api/media/sync", async (c) => {
    const body = await c.json<{ ref?: unknown; mirror?: unknown; customMirror?: unknown }>();
    if (deps.dataDir === ":memory:") {
      throw new HttpError(400, "内存数据库模式不支持同步图片资源", "bad_request");
    }
    if (deps.jobs.hasRunning("media-sync")) {
      throw new HttpError(409, "已有图片资源同步任务正在运行", "conflict");
    }
    const settings = resolveEffectiveSettings(deps, body);
    const runtime = resolveRuntime(deps);
    const webDir = deps.webDir ?? runtime.webDir;
    const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : undefined;

    const job = deps.jobs.start("media-sync", async (log) => {
      return await syncMediaUpdates({
        dataDir: deps.dataDir,
        webDir,
        settings,
        ref,
        fetch: deps.fetch,
        onProgress: log,
      });
    });

    return { jobId: job.id };
  });

  router.post("/api/media/import", async (c) => {
    const body = await c.json<{ dataBase64?: unknown; fileName?: unknown }>(MAX_MEDIA_PACK_BASE64_BODY);
    if (deps.dataDir === ":memory:") {
      throw new HttpError(400, "内存数据库模式不支持导入离线资源包", "bad_request");
    }
    if (typeof body.dataBase64 !== "string" || !body.dataBase64.trim()) {
      throw new HttpError(400, "缺少离线资源压缩包数据", "bad_request");
    }
    const cleanB64 = body.dataBase64.trim().replace(/^data:[^;]+;base64,/i, "");
    const zipBuffer = Buffer.from(cleanB64, "base64");
    if (zipBuffer.length === 0 || zipBuffer.length > MAX_MEDIA_PACK_RAW_BYTES) {
      throw new HttpError(400, "离线压缩包大小无效或超过 64 MB 上限", "bad_request");
    }
    const runtime = resolveRuntime(deps);
    const webDir = deps.webDir ?? runtime.webDir;
    try {
      return importOfflineMediaPack({
        dataDir: deps.dataDir,
        webDir,
        zipBuffer,
      });
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e), "bad_media_pack");
    }
  });
}

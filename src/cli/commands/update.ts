import fs from "node:fs";
import path from "node:path";
import { GachaStore } from "../../core/storage/store.js";
import {
  applyStagedUpdate,
  checkAppUpdate,
  checkMediaUpdates,
  detectRuntimeEnv,
  downloadAndVerifyUpdate,
  importOfflineMediaPack,
  isMirrorId,
  normalizeCustomMirrorUrl,
  readUpdateSettings,
  runtimeModeLabel,
  syncMediaUpdates,
  writeUpdateSettings,
} from "../../core/update/index.js";
import type { MirrorId, UpdateSettings } from "../../core/update/index.js";
import { resolveWebDir } from "../../server/web-dir.js";
import { VERSION } from "../../version.js";
import type { Command } from "../types.js";

function resolveCliSettings(dataDir: string, opts: { mirror?: string; customMirror?: string; prerelease?: boolean }): UpdateSettings {
  const saved = readUpdateSettings(dataDir, VERSION);
  const mirror: MirrorId = opts.mirror ? (() => {
    if (!isMirrorId(opts.mirror)) {
      throw new Error(`未知镜像源：${opts.mirror}（可选 auto|ghfast|ghproxy|ghproxy_org|jsdelivr|direct|custom）`);
    }
    return opts.mirror;
  })() : saved.mirror;
  const customMirror = opts.customMirror !== undefined ? normalizeCustomMirrorUrl(opts.customMirror) : saved.customMirror;
  const includePrerelease = opts.prerelease ?? saved.includePrerelease;
  return { mirror, customMirror, includePrerelease };
}

export const update: Command = {
  name: "update",
  summary: "检查更新 / 快捷升级 / 补充新图与卡池表（--check --media --media-zip <zip> --apply --mirror <id>）",
  async run(ctx) {
    const dataDir = ctx.dataDir();
    const webDir = resolveWebDir();
    const asJson = ctx.bool("json");

    let settings: UpdateSettings;
    try {
      settings = resolveCliSettings(dataDir, {
        mirror: ctx.str("mirror"),
        customMirror: ctx.str("custom-mirror"),
        prerelease: ctx.bool("prerelease") ? true : undefined,
      });
      if (ctx.str("mirror") || ctx.str("custom-mirror")) {
        settings = writeUpdateSettings(dataDir, settings, VERSION);
      }
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      return 2;
    }

    const runtime = detectRuntimeEnv({ dataDir, webDir });

    const mediaZip = ctx.str("media-zip");
    if (mediaZip) {
      const fullZip = path.resolve(mediaZip);
      if (!fs.existsSync(fullZip)) {
        console.error(`未找到离线资源压缩包：${fullZip}`);
        return 1;
      }
      const res = importOfflineMediaPack({
        dataDir,
        webDir,
        zipBuffer: fs.readFileSync(fullZip),
        onProgress: asJson ? undefined : (m) => console.log(m),
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`离线补充完成：新增图片 ${res.downloaded} 张，卡池 UP ${res.updatedUpPools.length} 条`);
      }
      return res.failed.length > 0 ? 1 : 0;
    }

    if (ctx.bool("media")) {
      const res = await syncMediaUpdates({
        dataDir,
        webDir,
        settings,
        ref: ctx.str("ref"),
        onProgress: asJson ? undefined : (m) => console.log(m),
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `新图与规则同步完成（${res.mirrorUsed}）：新增 ${res.downloaded} 张，跳过 ${res.skipped} 张，更新卡池 ${res.updatedUpPools.length} 条`,
        );
        if (res.failed.length > 0) {
          for (const f of res.failed) console.error(`  失败：${f.path} (${f.reason})`);
        }
      }
      return res.failed.length > 0 ? 1 : 0;
    }

    if (ctx.bool("apply")) {
      const check = await checkAppUpdate({ currentVersion: VERSION, settings, runtime });
      if (!check.hasUpdate) {
        console.log(`当前版本 v${check.currentVersion} 已是最新（${runtimeModeLabel(runtime.mode)}）。`);
        return 0;
      }
      if (!asJson) console.log(`发现新版本 v${check.latestVersion}（来源：${check.mirrorUsed}），开始下载并校验…`);
      const staged = await downloadAndVerifyUpdate({
        version: check.latestVersion,
        tagName: check.tagName,
        runtime,
        settings,
        dataDir,
        onProgress: asJson ? undefined : (m) => console.log(`  ${m}`),
      });
      if (!runtime.canApplyInPlace) {
        if (asJson) {
          console.log(JSON.stringify({ check, staged }, null, 2));
        } else {
          console.log(`已下载并校验更新包：${staged.filePath}\n当前为 ${runtimeModeLabel(runtime.mode)}，请手动执行升级或 git pull。`);
        }
        return 0;
      }
      const store = GachaStore.open(dataDir);
      try {
        const applied = applyStagedUpdate({ staged, runtime, store, dataDir });
        if (asJson) {
          console.log(JSON.stringify(applied, null, 2));
        } else {
          console.log(applied.message);
        }
        return 0;
      } finally {
        store.close();
      }
    }

    // 默认或 --check：同时检查软件版本与缺失媒体/卡池规则
    const [appCheck, mediaCheck] = await Promise.all([
      checkAppUpdate({ currentVersion: VERSION, settings, runtime }),
      checkMediaUpdates({ dataDir, webDir, settings, ref: ctx.str("ref") }).catch((e) => ({
        error: e instanceof Error ? e.message : String(e),
      })),
    ]);

    if (asJson) {
      console.log(JSON.stringify({ runtime: { mode: runtime.mode, label: runtimeModeLabel(runtime.mode) }, app: appCheck, media: mediaCheck }, null, 2));
      return 0;
    }

    console.log(`当前版本：v${appCheck.currentVersion}（${runtimeModeLabel(runtime.mode)}）`);
    console.log(
      appCheck.hasUpdate
        ? `发现新版本：v${appCheck.latestVersion}（来源：${appCheck.mirrorUsed}，可执行 beg update --apply 更新）`
        : `软件版本已是最新（来源：${appCheck.mirrorUsed}）`,
    );
    if ("error" in mediaCheck) {
      console.log(`图鉴增量检查跳过：${mediaCheck.error}`);
    } else {
      console.log(
        mediaCheck.alreadyUpToDate
          ? `图鉴与卡池规则已是最新（本地 ${mediaCheck.localAssetCount} 项）`
          : `可热补充：缺失图片 ${mediaCheck.missingAssets.length} 张 · 卡池规则 ${mediaCheck.newUpPools.length} 条（可执行 beg update --media 同步）`,
      );
    }
    return 0;
  },
};

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { analyzeAccount, analyzeAccountCore } from "../src/core/analysis/index.js";
import { fingerprint, redact } from "../src/core/redact.js";
import { GachaStore } from "../src/core/storage/store.js";
import type { AccountRow, GachaRecord, PoolInfo } from "../src/core/types.js";
import { createMobileTransport } from "../src/mobile/router.js";
import { createAndroidNativeBridge } from "../src/mobile/native-bridge.js";
import { MobileStore } from "../src/mobile/store.js";
import { MobileVault } from "../src/mobile/vault.js";
import type {
  AccountAnalysis,
  AccountSummary,
  ExportSaveResponse,
  ImportResponse,
  PassportInspectResponse,
  SyncJob,
} from "../src/web/api/types.js";

function nodeSha256Prefix(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

describe("pure TS redact parity with node:crypto", () => {
  it("matches SHA-256 prefix across empty, ASCII, multibyte UTF-8, and multi-block inputs", () => {
    const samples = [
      "",
      "synth_token_12345",
      "管理员_终末地_测试Token_🔒",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "中文长文本".repeat(30),
    ];
    for (const s of samples) {
      const expected = nodeSha256Prefix(s);
      expect(fingerprint(s)).toBe(expected);
      expect(redact(s)).toBe(`<LEN=${s.length}, SHA256_PREFIX=${expected}>`);
    }
  });
});

describe("MobileStore parity & MobileRouter Route-B flow", () => {
  it("matches GachaStore + analyzeAccount output on identical records and snapshot round-trip", () => {
    const acc: AccountRow = {
      accountKey: "cn_1_uid100_role200",
      region: "cn",
      channelMasterId: "1",
      bindingUid: "uid100",
      roleId: "role200",
      nickname: "合成管理员",
      serverId: "1",
      serverName: "国服",
      channelName: "官服",
      source: "passport",
      updatedAt: 1700000000000,
    };
    const pool: PoolInfo = {
      poolId: "special_1_0_1",
      gachaType: "char",
      poolName: "熔火测试寻访",
      poolType: "E_CharacterGachaPoolType_Special",
      up6Ids: ["chr_0016_laevat"],
      versionNum: "1.0",
    };
    const records: GachaRecord[] = [
      {
        type: "char",
        feed: "char:E_CharacterGachaPoolType_Special",
        poolType: "E_CharacterGachaPoolType_Special",
        poolId: "special_1_0_1",
        poolName: "熔火测试寻访",
        itemId: "chr_0016_laevat",
        itemName: "莱万汀",
        itemSubType: "",
        rarity: 6,
        isFree: false,
        isNew: true,
        gachaTs: "1700000001000",
        seqId: "10",
        kind: "draw",
      },
      {
        type: "char",
        feed: "char:E_CharacterGachaPoolType_Special",
        poolType: "E_CharacterGachaPoolType_Special",
        poolId: "special_1_0_1",
        poolName: "熔火测试寻访",
        itemId: "chr_0005_chen",
        itemName: "陈千语",
        itemSubType: "",
        rarity: 5,
        isFree: false,
        isNew: true,
        gachaTs: "1700000000500",
        seqId: "2",
        kind: "draw",
      },
    ];

    const sqliteStore = GachaStore.open(":memory:");
    const mobileStore = new MobileStore();
    try {
      sqliteStore.upsertAccount(acc);
      sqliteStore.upsertPool(pool);
      expect(sqliteStore.insertRecords(acc.accountKey, records)).toBe(2);
      expect(sqliteStore.insertRecords(acc.accountKey, records)).toBe(0);

      mobileStore.upsertAccount(acc);
      mobileStore.upsertPool(pool);
      expect(mobileStore.insertRecords(acc.accountKey, records)).toBe(2);
      expect(mobileStore.insertRecords(acc.accountKey, records)).toBe(0);

      expect(mobileStore.maxSeqId(acc.accountKey, "char:E_CharacterGachaPoolType_Special")).toBe("10");

      const snap = mobileStore.exportSnapshot();
      const restored = new MobileStore();
      restored.loadSnapshot(snap);

      const now = 1700001234567;
      const a1 = analyzeAccount({
        accountKey: acc.accountKey,
        records: sqliteStore.getRecords(acc.accountKey),
        pools: sqliteStore.getAllPools(),
        rerunChar: sqliteStore.getRerunCounts(acc.accountKey, "char"),
        rerunWeapon: sqliteStore.getRerunCounts(acc.accountKey, "weapon"),
        now,
      });
      const a2 = analyzeAccountCore({
        accountKey: acc.accountKey,
        records: restored.getRecords(acc.accountKey),
        pools: restored.getAllPools(),
        rerunChar: restored.getRerunCounts(acc.accountKey, "char"),
        rerunWeapon: restored.getRerunCounts(acc.accountKey, "weapon"),
        now,
      });
      expect(a2).toEqual(a1);
    } finally {
      sqliteStore.close();
    }
  });

  it("handles Route-B passport inspect, sync, analysis, export, and import via in-app transport", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      const jsonOk = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (url.includes("/user/oauth2/v2/grant")) {
        return jsonOk({ status: 0, data: { token: "oauth_synth_1" } });
      }
      if (url.includes("/account/binding/v1/binding_list")) {
        return jsonOk({
          status: 0,
          data: {
            list: [
              {
                appCode: "endfield",
                bindingList: [
                  {
                    uid: "bind_synth_1",
                    channelMasterId: "1",
                    channelName: "官服",
                    isOfficial: true,
                    isDefault: true,
                    isDeleted: false,
                    isBanned: false,
                    roles: [
                      {
                        roleId: "role_synth_1",
                        nickName: "合成测试",
                        serverId: "1",
                        serverName: "国服",
                        level: 50,
                        isDefault: true,
                        isBanned: false,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        });
      }
      if (url.includes("/account/binding/v1/u8_token_by_uid")) {
        return jsonOk({ status: 0, data: { token: "u8_synth_1" } });
      }
      if (url.includes("/game/role/v1/query_role_list")) {
        return jsonOk({
          status: 0,
          data: {
            uid: "bind_synth_1",
            roles: [{ roleId: "role_synth_1", nickName: "合成测试", serverId: "1", serverName: "国服" }],
          },
        });
      }
      if (url.includes("/api/record/char/meta")) {
        return jsonOk({ code: 0, data: { pool_types: ["E_CharacterGachaPoolType_Special"] } });
      }
      if (url.includes("/api/record/char?")) {
        if (!url.includes("pool_type=E_CharacterGachaPoolType_Special")) {
          return jsonOk({ code: 0, data: { list: [], hasMore: false } });
        }
        return jsonOk({
          code: 0,
          data: {
            list: [
              {
                poolId: "special_1_0_1",
                poolName: "熔火测试",
                charId: "chr_0016_laevat",
                charName: "莱万汀",
                rarity: 6,
                isFree: false,
                isNew: true,
                gachaTs: "1700000002000",
                seqId: "101",
                kind: "draw",
              },
            ],
            hasMore: false,
          },
        });
      }
      if (url.includes("/api/record/weapon/pool")) {
        return jsonOk({ code: 0, data: { list: [] } });
      }
      if (url.includes("/api/record/rerun_count")) {
        return jsonOk({ code: 0, data: { list: [] } });
      }
      if (url.includes("/api/content")) {
        return jsonOk({
          code: 0,
          data: {
            pool: {
              pool_id: "special_1_0_1",
              pool_gacha_type: "char",
              pool_name: "熔火测试",
              pool_type: "E_CharacterGachaPoolType_Special",
              up6_name: "莱万汀",
              version_num: "1.0",
            },
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    let persistedCount = 0;
    let exportedText = "";
    const store = new MobileStore(() => {
      persistedCount += 1;
    });
    const vault = new MobileVault();
    const transport = createMobileTransport({
      store,
      vault,
      fetch: fakeFetch,
      sleep: async () => {},
      onShareExport: async (o) => {
        exportedText = o.text;
        return true;
      },
    });

    await expect(transport("/api/sync", { method: "POST", body: { mode: "cache" } })).rejects.toMatchObject({
      status: 400,
    });

    const inspect = (await transport("/api/passport/inspect", {
      method: "POST",
      body: { input: "hy_synth_token_1234567890", provider: "hypergryph", save: true },
    })) as PassportInspectResponse;
    expect(inspect.vaultId).toBeTruthy();
    expect(inspect.bindings).toHaveLength(1);

    const { jobId } = (await transport("/api/sync", {
      method: "POST",
      body: { mode: "passport", vaultId: inspect.vaultId },
    })) as { jobId: string };

    let job: SyncJob | null = null;
    for (let i = 0; i < 30; i++) {
      job = (await transport(`/api/jobs/${jobId}`, {})) as SyncJob;
      if (job.state !== "running") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(job?.state).toBe("done");
    expect(persistedCount).toBeGreaterThan(0);

    const accounts = (await transport("/api/accounts", {})) as AccountSummary[];
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.counts.draws).toBe(1);

    const analysis = (await transport(
      `/api/accounts/${encodeURIComponent(accounts[0]!.accountKey)}/analysis`,
      {},
    )) as AccountAnalysis;
    expect(analysis.global?.totalDraws).toBe(1);

    const exp = (await transport("/api/export/save", {
      method: "POST",
      body: { format: "json" },
    })) as ExportSaveResponse;
    expect(exp.records).toBe(1);
    expect(exportedText).toContain("better-endfield-gacha/v1");

    const impStore = new MobileStore();
    const impTransport = createMobileTransport({ store: impStore, vault: new MobileVault() });
    const imp = (await impTransport("/api/import", {
      method: "POST",
      body: { text: exportedText, format: "v1", apply: true },
    })) as ImportResponse;
    expect(imp.applied).toBe(true);
    expect(imp.plans[0]?.added).toBe(1);

    const del = (await impTransport(`/api/accounts/${encodeURIComponent(accounts[0]!.accountKey)}`, {
      method: "DELETE",
    })) as { accountKey: string; deleted: boolean; records: number; backup?: string };
    expect(del.deleted).toBe(true);
    expect(del.records).toBe(1);
    expect(del.backup).toBeTruthy();
    expect(impStore.listAccounts()).toHaveLength(0);
  });

  it("builds mobile bundle cleanly via vite.mobile.config.ts without Node built-ins", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const outDir = path.resolve("dist-mobile");
    try {
      await build({
        configFile: path.resolve("vite.mobile.config.ts"),
        mode: "production",
        logLevel: "silent",
      });
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    expect(fs.existsSync(path.join(outDir, "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "media", "manifest.json"))).toBe(true);
  });

  it("wires Android JavascriptInterface callbacks into NativeMobileBridge", async () => {
    const g = globalThis as unknown as { window?: unknown };
    const prevWindow = g.window;
    const win: Record<string, unknown> = {};
    g.window = win;

    const calls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    win.BegNativeAndroid = {
      postRequest(reqId: string, action: string, payloadJson: string) {
        const payload = JSON.parse(payloadJson) as Record<string, unknown>;
        calls.push({ action, payload });
        const cb = win.__begNativeCallback as (id: string, res: string) => void;
        if (action === "httpFetch") {
          cb(reqId, JSON.stringify({ ok: true, data: { status: 200, statusText: "OK", bodyText: '{"ok":1}' } }));
        } else if (action === "openPassportLogin") {
          cb(reqId, JSON.stringify({ ok: true, data: "hy_synth_webview_tok" }));
        } else {
          cb(reqId, JSON.stringify({ ok: true, data: null }));
        }
      },
    };

    try {
      const bridge = createAndroidNativeBridge();
      expect(bridge).toBeDefined();
      const res = await bridge!.fetch!("https://as.hypergryph.com/test", { method: "POST", body: "{}" });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"ok":1}');
      expect(await bridge!.openPassportLogin!("hypergryph")).toBe("hy_synth_webview_tok");
      expect(bridge!.update).toBeDefined();
      expect(calls.map((c) => c.action)).toEqual(["httpFetch", "openPassportLogin"]);
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it("supports mobile update checks, mirror settings, APK download/install bridge, and live media/UP hot-patching", async () => {
    const store = new MobileStore();
    const acc: AccountRow = {
      accountKey: "cn_1_uid777_role777",
      region: "cn",
      channelMasterId: "1",
      bindingUid: "uid777",
      roleId: "role777",
      nickname: "热更测试员",
      serverId: "1",
      serverName: "国服",
      channelName: "官服",
      source: "passport",
      updatedAt: 1700000000000,
    };
    store.upsertAccount(acc);
    store.upsertPool({
      poolId: "special_9_9_1",
      gachaType: "char",
      poolName: "未来特许池",
      poolType: "E_CharacterGachaPoolType_Special",
      up6Ids: [],
      versionNum: "9.9",
    });
    store.insertRecords(acc.accountKey, [
      {
        feed: "char:E_CharacterGachaPoolType_Special",
        poolId: "special_9_9_1",
        poolName: "未来特许池",
        poolType: "E_CharacterGachaPoolType_Special",
        itemId: "chr_9999_future",
        itemName: "未来干员",
        itemSubType: "",
        rarity: 6,
        isFree: false,
        isNew: true,
        gachaTs: "1700000001000",
        seqId: "1",
        kind: "draw",
        type: "char",
      },
    ]);

    const fakeWebpHeader = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "ascii");
    const fakeWebpB64 = Buffer.concat([fakeWebpHeader, Buffer.from("TESTDATA")]).toString("base64");
    const savedOverrides: string[] = [];
    let persistedSettings = "";
    let persistedUpMap = "";
    let installedVer = "";

    const stubFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/releases.atom")) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Repository/1/android-v0.3.0</id><updated>2026-11-28T06:00:00Z</updated><link rel="alternate" href="https://github.com/Vodyanitsaaa/better-endfield-gacha/releases/tag/android-v0.3.0"/><title>android-v0.3.0</title><content type="html">Mobile fix</content></entry></feed>`,
          { status: 200 },
        );
      }
      if (url.endsWith("src/web/public/media/manifest.json")) {
        return new Response(
          JSON.stringify({
            version: 2,
            chars: ["chr_0016_laevat", "chr_9999_future"],
            weapons: [],
            boxes: [],
            currency: [],
            avatars: [],
            banners: {},
            itemAlias: {},
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("src/core/data/up-map.json")) {
        return new Response(JSON.stringify({ special_9_9_1: { up6Ids: ["chr_9999_future"] } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const transport = createMobileTransport({
      store,
      vault: new MobileVault(),
      version: "0.1.0",
      repo: { owner: "Vodyanitsaaa", name: "better-endfield-gacha" },
      fetch: stubFetch,
      fetchBytes: async (url) => {
        if (url.endsWith("chr_9999_future.webp")) {
          return { status: 200, bodyBase64: fakeWebpB64 };
        }
        return { status: 404, bodyBase64: "" };
      },
      initialUpdateState: {
        builtinManifestJson: JSON.stringify({
          version: 1,
          chars: ["chr_0016_laevat"],
          weapons: [],
          boxes: [],
          currency: [],
          avatars: [],
          banners: {},
          itemAlias: {},
        }),
        localOverridePaths: [],
      },
      update: {
        readState: async () => ({ localOverridePaths: savedOverrides }),
        writeSettings: async (json) => {
          persistedSettings = json;
        },
        writeMediaOverrides: async (files, delta) => {
          for (const f of files) savedOverrides.push(f.relPath);
          expect(JSON.parse(delta).chars).toEqual(["chr_9999_future"]);
        },
        writeRemoteUpMap: async (json) => {
          persistedUpMap = json;
        },
        importMediaZip: async () => ({
          addedAssets: ["weapons/wpn_zip_01.webp"],
          upMapJson: JSON.stringify({ weaponbox_zip: { up6Ids: ["wpn_zip_01"] } }),
          failed: [],
        }),
        downloadAndStageApk: async (opts) => ({
          version: opts.version,
          tagName: opts.tagName,
          assetName: opts.assetName,
          filePath: "/cache/updates/" + opts.assetName,
          sha256: "a".repeat(64),
          size: 7_800_000,
          mode: "android-apk",
          mirrorUsed: opts.candidateUrls[0]!.label,
          stagedAt: Date.now(),
        }),
        installStagedApk: async (opts) => {
          installedVer = opts.version;
          return { started: true, message: "ok" };
        },
        openReleasePage: async () => true,
      },
    });

    const info = (await transport("/api/update/info", { method: "GET" })) as {
      runtime: { mode: string; canApplyInPlace: boolean };
      mediaStats: { builtinCount: number; overrideCount: number; hasRemoteUpMap: boolean };
    };
    expect(info.runtime.mode).toBe("android-apk");
    expect(info.runtime.canApplyInPlace).toBe(true);
    expect(info.mediaStats).toEqual({ builtinCount: 1, overrideCount: 0, hasRemoteUpMap: false });

    await transport("/api/update/settings", {
      method: "PUT",
      body: { mirror: "ghfast", includePrerelease: false },
    });
    expect(JSON.parse(persistedSettings).mirror).toBe("ghfast");

    const checkRes = (await transport("/api/update/check", {
      method: "POST",
      body: {},
    })) as { hasUpdate: boolean; latestVersion: string; assetName: string };
    expect(checkRes.hasUpdate).toBe(true);
    expect(checkRes.latestVersion).toBe("0.3.0");
    expect(checkRes.assetName).toBe("better-endfield-gacha-0.3.0-android.apk");

    const { jobId: mediaJobId } = (await transport("/api/media/sync", {
      method: "POST",
      body: {},
    })) as { jobId: string };
    let mediaJob: SyncJob;
    for (let i = 0; i < 40; i++) {
      mediaJob = (await transport(`/api/jobs/${mediaJobId}`, { method: "GET" })) as SyncJob;
      if (mediaJob.state !== "running") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(mediaJob!.state).toBe("done");
    expect(savedOverrides).toEqual(["chars/chr_9999_future.webp"]);
    expect(persistedUpMap).toContain("special_9_9_1");

    // Hot-patched UP map takes effect immediately in analysis!
    const analysis = (await transport(`/api/accounts/${encodeURIComponent(acc.accountKey)}/analysis`, {
      method: "GET",
    })) as AccountAnalysis;
    expect(analysis.groups[0]!.upKnown).toBe(true);
    expect(analysis.groups[0]!.hits[0]!.isUp).toBe(true);

    // Offline zip import + APK download/apply
    const zipImport = (await transport("/api/media/import", {
      method: "POST",
      body: { fileName: "pack.zip", dataBase64: Buffer.from("PK").toString("base64") },
    })) as { downloaded: number; updatedUpPools: string[] };
    expect(zipImport.downloaded).toBe(1);
    expect(zipImport.updatedUpPools).toEqual(["weaponbox_zip"]);

    const { jobId: dlJobId } = (await transport("/api/update/download", {
      method: "POST",
      body: { version: "0.3.0", tagName: "android-v0.3.0" },
    })) as { jobId: string };
    for (let i = 0; i < 40; i++) {
      const j = (await transport(`/api/jobs/${dlJobId}`, { method: "GET" })) as SyncJob;
      if (j.state !== "running") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const applied = (await transport("/api/update/apply", {
      method: "POST",
      body: { version: "0.3.0" },
    })) as { started: boolean; version: string };
    expect(applied.started).toBe(true);
    expect(installedVer).toBe("0.3.0");
  });
});

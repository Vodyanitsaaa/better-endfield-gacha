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
        } else if (action === "launchExternalUri") {
          cb(reqId, JSON.stringify({ ok: true, data: false }));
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
      expect(await bridge!.launchExternalUri!("hypergryph://scan_login?scanId=1")).toBe(false);
      expect(calls.map((c) => c.action)).toEqual(["httpFetch", "openPassportLogin", "launchExternalUri"]);
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});

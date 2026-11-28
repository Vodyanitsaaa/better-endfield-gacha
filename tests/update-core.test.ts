import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeUpResolver } from "../src/core/analysis/up.js";
import { GachaStore } from "../src/core/storage/store.js";
import {
  applyStagedUpdate,
  buildPortableTrampolineScript,
  buildRawRepoCandidates,
  checkAppUpdate,
  checkMediaUpdates,
  compareSemver,
  crc32,
  defaultUpdateSettings,
  detectRuntimeEnv,
  downloadAndVerifyUpdate,
  fetchWithMirrorFallback,
  importOfflineMediaPack,
  isPrereleaseVersion,
  normalizeCustomMirrorUrl,
  parseReleasesAtom,
  parseSha256Text,
  readMergedManifest,
  readUpdateSettings,
  readZipEntries,
  syncMediaUpdates,
  writeUpdateSettings,
} from "../src/core/update/index.js";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeWebp(tag = "DEMO"): Buffer {
  const header = Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "ascii");
  const payload = Buffer.from(tag, "utf8");
  const total = Buffer.concat([header, payload]);
  total.writeUInt32LE(total.length - 8, 4);
  return total;
}

function makeFakeExe(size = 2048): Buffer {
  const buf = Buffer.alloc(size, 0);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  return buf;
}

function buildTestZip(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const method = e.deflate ? 8 : 0;
    const comp = e.deflate ? deflateRawSync(e.data) : e.data;
    const sum = crc32(e.data);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localChunks.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(e.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralChunks.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("update semver, mirrors, and zip", () => {
  it("compares prerelease and stable semver properly", () => {
    expect(isPrereleaseVersion("0.1.0-rc.2")).toBe(true);
    expect(isPrereleaseVersion("0.1.0")).toBe(false);
    expect(compareSemver("0.1.0-rc.2", "0.1.0-rc.10")).toBe(-1);
    expect(compareSemver("0.1.0-rc.10", "0.1.0")).toBe(-1);
    expect(compareSemver("v0.2.0", "0.1.0")).toBe(1);
    expect(compareSemver("v0.1.0-rc.2", "0.1.0-rc.2")).toBe(0);
  });

  it("validates custom mirror URLs against SSRF / non-https / credentials", () => {
    expect(normalizeCustomMirrorUrl("https://proxy.example.com")).toBe("https://proxy.example.com/");
    expect(normalizeCustomMirrorUrl("")).toBe("");
    expect(() => normalizeCustomMirrorUrl("http://proxy.example.com")).toThrow();
    expect(() => normalizeCustomMirrorUrl("https://user:pass@proxy.example.com")).toThrow();
    expect(() => normalizeCustomMirrorUrl("https://127.0.0.1:8080/")).toThrow();
    expect(() => normalizeCustomMirrorUrl("https://192.168.1.2/")).toThrow();
  });

  it("persists update settings cleanly and falls back across mirrors", async () => {
    const dataDir = mkTempDir("beg-upd-settings-");
    expect(readUpdateSettings(dataDir, "0.1.0-rc.2")).toEqual({
      ...defaultUpdateSettings("0.1.0-rc.2"),
      includePrerelease: true,
    });

    const saved = writeUpdateSettings(dataDir, {
      mirror: "custom",
      customMirror: "https://cdn.example.test",
      includePrerelease: false,
    });
    expect(saved).toEqual({
      mirror: "custom",
      customMirror: "https://cdn.example.test/",
      includePrerelease: false,
    });

    const candidates = buildRawRepoCandidates("src/web/public/media/manifest.json", "main", {
      mirror: "auto",
      customMirror: "https://cdn.example.test/",
    });
    expect(candidates[0]?.mirrorId).toBe("custom");
    expect(candidates.some((c) => c.mirrorId === "ghfast")).toBe(true);
    expect(candidates.some((c) => c.mirrorId === "jsdelivr")).toBe(true);
    expect(candidates[candidates.length - 1]?.mirrorId).toBe("direct");

    const calls: string[] = [];
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("ghfast.top") || url.includes("cdn.example.test")) {
        return new Response("upstream timeout", { status: 504 });
      }
      return new Response("ok-body", { status: 200 });
    });

    const { candidate, response } = await fetchWithMirrorFallback(candidates, { fetch: mockFetch });
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(candidate.mirrorId).toBe("ghproxy");
    expect(await response.text()).toBe("ok-body");
  });

  it("parses store and deflate ZIP entries safely and rejects path traversal", () => {
    const zip = buildTestZip([
      { name: "chars/chr_0099.webp", data: makeFakeWebp("A"), deflate: false },
      { name: "manifest.json", data: Buffer.from('{"chars":["chr_0099"]}', "utf8"), deflate: true },
    ]);
    const parsed = readZipEntries(zip);
    expect(parsed.map((e) => e.name)).toEqual(["chars/chr_0099.webp", "manifest.json"]);

    const evilZip = buildTestZip([{ name: "../../evil.exe", data: Buffer.from("bad") }]);
    expect(() => readZipEntries(evilZip)).toThrow(/非法路径/);
  });
});

describe("update check, media hot-sync, and installer", () => {
  it("parses releases.atom with prerelease filter and verifies sha256 download + portable apply", async () => {
    const installRoot = mkTempDir("beg-portable-app-");
    const dataDir = path.join(installRoot, "data");
    const webDir = path.join(installRoot, "resources", "dist-web");
    const cliEntry = path.join(installRoot, "resources", "dist", "cli", "index.js");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(path.dirname(cliEntry), { recursive: true });
    fs.writeFileSync(path.join(installRoot, "better-endfield-gacha.exe"), makeFakeExe());
    fs.writeFileSync(cliEntry, "// cli");
    fs.writeFileSync(path.join(webDir, "index.html"), "<html></html>");

    const runtime = detectRuntimeEnv({ dataDir, webDir, entryScript: cliEntry, platform: "win32" });
    expect(runtime.mode).toBe("tauri-portable");
    expect(runtime.canApplyInPlace).toBe(true);

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>tag:github.com,2008:Repository/1/v0.2.0-rc.1</id>
          <updated>2026-11-29T10:00:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/moton16/better-endfield-gacha/releases/tag/v0.2.0-rc.1"/>
          <title>v0.2.0-rc.1</title>
          <content type="html">&lt;p&gt;候选版优化&lt;/p&gt;</content>
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/1/v0.1.5</id>
          <updated>2026-11-28T10:00:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/moton16/better-endfield-gacha/releases/tag/v0.1.5"/>
          <title>v0.1.5</title>
          <content type="html">&lt;ul&gt;&lt;li&gt;正式版修复&lt;/li&gt;&lt;/ul&gt;</content>
        </entry>
      </feed>`;

    const entries = parseReleasesAtom(atomXml);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.isPrerelease).toBe(true);
    expect(entries[1]?.isPrerelease).toBe(false);

    const desktopZip = buildTestZip([
      { name: "better-endfield-gacha.exe", data: makeFakeExe(4096) },
      { name: "resources/dist/cli/index.js", data: Buffer.from("// new"), deflate: true },
      { name: "resources/dist-web/index.html", data: Buffer.from("<html>new</html>"), deflate: true },
    ]);
    const zipSha = createHash("sha256").update(desktopZip).digest("hex");
    expect(parseSha256Text(`${zipSha}  better-endfield-gacha-0.1.5-win-x64-desktop.zip`)).toBe(zipSha);

    const stubFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("releases.atom")) {
        return new Response(atomXml, { status: 200 });
      }
      if (url.endsWith(".sha256")) {
        return new Response(`${zipSha}  better-endfield-gacha-0.1.5-win-x64-desktop.zip\n`, { status: 200 });
      }
      if (url.endsWith("better-endfield-gacha-0.1.5-win-x64-desktop.zip")) {
        return new Response(new Uint8Array(desktopZip), {
          status: 200,
          headers: { "content-length": String(desktopZip.length) },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const stableCheck = await checkAppUpdate({
      currentVersion: "0.1.0-rc.2",
      settings: { mirror: "direct", customMirror: "", includePrerelease: false },
      runtime,
      fetch: stubFetch,
    });
    expect(stableCheck.hasUpdate).toBe(true);
    expect(stableCheck.latestVersion).toBe("0.1.5");
    expect(stableCheck.assetName).toBe("better-endfield-gacha-0.1.5-win-x64-desktop.zip");

    const preCheck = await checkAppUpdate({
      currentVersion: "0.1.0-rc.2",
      settings: { mirror: "direct", customMirror: "", includePrerelease: true },
      runtime,
      fetch: stubFetch,
    });
    expect(preCheck.latestVersion).toBe("0.2.0-rc.1");

    const staged = await downloadAndVerifyUpdate({
      version: stableCheck.latestVersion,
      tagName: stableCheck.tagName,
      runtime,
      settings: { mirror: "direct", customMirror: "", includePrerelease: false },
      dataDir,
      fetch: stubFetch,
    });
    expect(staged.sha256).toBe(zipSha);
    expect(fs.existsSync(staged.filePath)).toBe(true);

    const store = GachaStore.open(dataDir);
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    let shutdownCalled = false;
    try {
      const res = applyStagedUpdate({
        staged,
        runtime,
        store,
        dataDir,
        parentPid: 99999,
        spawnDetached: (cmd, args) => spawned.push({ cmd, args }),
        requestShutdown: () => {
          shutdownCalled = true;
        },
      });
      expect(res.started).toBe(true);
      expect(res.shuttingDown).toBe(true);
      expect(fs.existsSync(path.join(dataDir, "backups", res.backupFile))).toBe(true);
      expect(shutdownCalled).toBe(true);
      expect(spawned).toHaveLength(1);
      expect(buildPortableTrampolineScript()).toContain("resources\\$dirName");
    } finally {
      store.close();
    }
  });

  it("syncs delta media + remote up-map without overwriting manual up-map.override.json, and imports offline zip", async () => {
    const root = mkTempDir("beg-media-sync-");
    const webDir = path.join(root, "dist-web");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(webDir, "media", "chars"), { recursive: true });
    fs.writeFileSync(
      path.join(webDir, "media", "manifest.json"),
      JSON.stringify({
        version: 1,
        chars: ["chr_0016_laevat"],
        weapons: [],
        boxes: [],
        currency: [],
        avatars: [],
        banners: {},
        itemAlias: {},
      }),
    );
    fs.writeFileSync(path.join(webDir, "media", "chars", "chr_0016_laevat.webp"), makeFakeWebp("OLD"));

    // User manual override should never be clobbered by remote sync
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "up-map.override.json"),
      JSON.stringify({ special_1_8_1: { up6Ids: ["chr_custom_user"] } }),
    );

    const remoteManifest = {
      version: 2,
      chars: ["chr_0016_laevat", "chr_0099_newchar"],
      weapons: [],
      boxes: [],
      currency: [],
      avatars: [],
      banners: { special_1_8_2: "banner_1_8_2.webp" },
      itemAlias: {},
    };
    const remoteUpMap = {
      special_1_8_1: { up6Ids: ["chr_remote_should_yield_to_user"] },
      special_1_8_2: { up6Ids: ["chr_0099_newchar"] },
    };

    const fetchedPaths: string[] = [];
    const stubFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      fetchedPaths.push(url);
      if (url.endsWith("src/web/public/media/manifest.json")) {
        return new Response(JSON.stringify(remoteManifest), { status: 200 });
      }
      if (url.endsWith("src/core/data/up-map.json")) {
        return new Response(JSON.stringify(remoteUpMap), { status: 200 });
      }
      if (url.endsWith("src/web/public/media/chars/chr_0099_newchar.webp")) {
        return new Response(new Uint8Array(makeFakeWebp("NEW_CHAR")), { status: 200 });
      }
      if (url.endsWith("src/web/public/media/banners/banner_1_8_2.webp")) {
        return new Response(new Uint8Array(makeFakeWebp("NEW_BANNER")), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const preview = await checkMediaUpdates({
      dataDir,
      webDir,
      settings: { mirror: "direct", customMirror: "" },
      fetch: stubFetch,
    });
    expect(preview.missingAssets).toEqual(["banners/banner_1_8_2.webp", "chars/chr_0099_newchar.webp"]);
    expect(preview.newUpPools).toEqual(["special_1_8_2"]);

    fetchedPaths.length = 0;
    const synced = await syncMediaUpdates({
      dataDir,
      webDir,
      settings: { mirror: "direct", customMirror: "" },
      fetch: stubFetch,
    });
    expect(synced.downloaded).toBe(2);
    expect(synced.skipped).toBe(1); // chr_0016_laevat was NOT re-downloaded!
    expect(fetchedPaths.some((u) => u.includes("chr_0016_laevat"))).toBe(false);
    expect(synced.updatedUpPools).toEqual(["special_1_8_2"]);

    const mergedManifest = readMergedManifest(webDir, dataDir);
    expect(mergedManifest.chars).toEqual(["chr_0016_laevat", "chr_0099_newchar"]);
    expect(mergedManifest.banners.special_1_8_2).toBe("banner_1_8_2.webp");

    // up-map resolver honors user manual override over remote hotfix over built-in
    const resolver = makeUpResolver(new Map(), { dataDir });
    expect(resolver.up6("special_1_8_1")).toEqual({ ids: ["chr_custom_user"], known: true });
    expect(resolver.up6("special_1_8_2")).toEqual({ ids: ["chr_0099_newchar"], known: true });

    // Offline zip pack import adds a weapon & overrides safely
    const offlineZip = buildTestZip([
      { name: "media/weapons/wpn_new_01.webp", data: makeFakeWebp("WPN") },
      { name: "up-map.json", data: Buffer.from(JSON.stringify({ weaponbox_1_8_1: { up6Ids: ["wpn_new_01"] } })) },
    ]);
    const imported = importOfflineMediaPack({ dataDir, webDir, zipBuffer: offlineZip });
    expect(imported.addedAssets).toEqual(["weapons/wpn_new_01.webp"]);
    expect(imported.updatedUpPools).toEqual(["weaponbox_1_8_1"]);
    const afterOffline = readMergedManifest(webDir, dataDir);
    expect(afterOffline.weapons).toContain("wpn_new_01");
    expect(makeUpResolver(new Map(), { dataDir }).up6("weaponbox_1_8_1")).toEqual({
      ids: ["wpn_new_01"],
      known: true,
    });
  });

  it("isolates android-v* release tags from desktop update checks and vice versa", async () => {
    const mixedAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v9.9.9</id>
    <updated>2026-11-28T05:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/Vodyanitsaaa/better-endfield-gacha/releases/tag/v9.9.9"/>
    <title>v9.9.9</title>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/android-v0.2.0</id>
    <updated>2026-11-28T05:10:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/Vodyanitsaaa/better-endfield-gacha/releases/tag/android-v0.2.0"/>
    <title>android-v0.2.0</title>
  </entry>
</feed>`;

    const stubFetch = vi.fn(async () => new Response(mixedAtom, { status: 200 }));

    const androidCheck = await checkAppUpdate({
      currentVersion: "0.1.0",
      settings: { mirror: "direct", customMirror: "", includePrerelease: false },
      runtime: { mode: "android-apk", canApplyInPlace: true },
      repo: { owner: "Vodyanitsaaa", name: "better-endfield-gacha" },
      fetch: stubFetch,
    });
    expect(androidCheck.hasUpdate).toBe(true);
    expect(androidCheck.tagName).toBe("android-v0.2.0");
    expect(androidCheck.latestVersion).toBe("0.2.0");
    expect(androidCheck.isPrerelease).toBe(false);
    expect(androidCheck.assetName).toBe("better-endfield-gacha-0.2.0-android.apk");

    const desktopCheck = await checkAppUpdate({
      currentVersion: "10.0.0",
      settings: { mirror: "direct", customMirror: "", includePrerelease: true },
      runtime: { mode: "tauri-nsis", canApplyInPlace: true },
      repo: { owner: "Vodyanitsaaa", name: "better-endfield-gacha" },
      fetch: stubFetch,
    });
    expect(desktopCheck.tagName).toBe("v9.9.9");
    expect(desktopCheck.hasUpdate).toBe(false);
  });
});

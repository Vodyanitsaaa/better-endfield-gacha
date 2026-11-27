import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/index.js";

const tempDirs: string[] = [];
const apps: Array<{ close: () => Promise<void> }> = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeWebp(tag: string): Buffer {
  const header = Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "ascii");
  const payload = Buffer.from(tag, "utf8");
  const out = Buffer.concat([header, payload]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

function makeFakeExe(): Buffer {
  const b = Buffer.alloc(2048, 0);
  b[0] = 0x4d;
  b[1] = 0x5a;
  return b;
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("update & media overlay server endpoints", () => {
  it("enforces auth, serves media overlay before built-in webDir, and runs check/download/apply + media sync", async () => {
    const root = mkTempDir("beg-upd-srv-");
    const dataDir = path.join(root, "data");
    const webDir = path.join(root, "dist-web");
    fs.mkdirSync(path.join(webDir, "media", "chars"), { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<html><body>BEG</body></html>");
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
    fs.writeFileSync(path.join(webDir, "media", "chars", "chr_0016_laevat.webp"), makeFakeWebp("BUILTIN"));

    const fakeSetup = makeFakeExe();
    const setupSha = createHash("sha256").update(fakeSetup).digest("hex");
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>v0.2.0</id><updated>2026-11-28T00:00:00Z</updated><link rel="alternate" href="https://github.com/moton16/better-endfield-gacha/releases/tag/v0.2.0"/><title>v0.2.0</title><content type="html">Release 0.2.0</content></entry></feed>`;
    const remoteManifest = {
      version: 3,
      chars: ["chr_0016_laevat", "chr_0099_overlay"],
      weapons: [],
      boxes: [],
      currency: [],
      avatars: [],
      banners: {},
      itemAlias: {},
    };

    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const openedUrls: string[] = [];
    let didShutdown = false;

    const app = createApp({
      dataDir,
      webDir,
      deps: {
        version: "0.1.0-rc.2",
        runtime: {
          mode: "tauri-nsis",
          installRoot: root,
          exePath: path.join(root, "better-endfield-gacha.exe"),
          webDir,
          dataDir,
          platform: "win32",
          arch: "x64",
          canApplyInPlace: true,
        },
        fetch: vi.fn(async (input) => {
          const u = String(input);
          if (u.endsWith("releases.atom")) return new Response(atomXml, { status: 200 });
          if (u.endsWith("better-endfield-gacha-0.2.0-win-x64-setup.exe.sha256")) {
            return new Response(`${setupSha}  better-endfield-gacha-0.2.0-win-x64-setup.exe\n`, { status: 200 });
          }
          if (u.endsWith("better-endfield-gacha-0.2.0-win-x64-setup.exe")) {
            return new Response(new Uint8Array(fakeSetup), { status: 200 });
          }
          if (u.endsWith("src/web/public/media/manifest.json")) {
            return new Response(JSON.stringify(remoteManifest), { status: 200 });
          }
          if (u.endsWith("src/core/data/up-map.json")) {
            return new Response(JSON.stringify({ special_1_9_1: { up6Ids: ["chr_0099_overlay"] } }), { status: 200 });
          }
          if (u.endsWith("chars/chr_0099_overlay.webp")) {
            return new Response(new Uint8Array(makeFakeWebp("OVERLAY_WEBP")), { status: 200 });
          }
          return new Response("missing", { status: 404 });
        }),
        spawnDetached: (cmd, args) => spawned.push({ cmd, args }),
        openExternal: (url) => openedUrls.push(url),
        requestShutdown: () => {
          didShutdown = true;
        },
      },
    });
    apps.push(app);
    await app.listen();
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { "X-BEG-Key": app.key, "Content-Type": "application/json" };

    // 1. Auth boundary
    const unauth = await fetch(`${base}/api/update/info`);
    expect(unauth.status).toBe(401);

    // 2. Settings + info
    const infoRes = await fetch(`${base}/api/update/info`, { headers: { "X-BEG-Key": app.key } });
    expect(infoRes.status).toBe(200);
    const infoJson = (await infoRes.json()) as { version: string; runtime: { mode: string } };
    expect(infoJson.version).toBe("0.1.0-rc.2");
    expect(infoJson.runtime.mode).toBe("tauri-nsis");

    // 3. Open release validates URL strictly
    const badOpen = await fetch(`${base}/api/update/open-release`, {
      method: "POST",
      headers,
      body: JSON.stringify({ releaseUrl: "https://evil.example/phish" }),
    });
    expect(badOpen.status).toBe(400);

    const okOpen = await fetch(`${base}/api/update/open-release`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(okOpen.status).toBe(200);
    expect(openedUrls[0]).toContain("github.com/moton16/better-endfield-gacha/releases");

    // 4. Media sync populates overlay & /media/ serves merged manifest + new image without restart
    const mediaStart = (await (
      await fetch(`${base}/api/media/sync`, { method: "POST", headers, body: JSON.stringify({}) })
    ).json()) as { jobId: string };
    let mediaJob: { state: string } = { state: "running" };
    for (let i = 0; i < 20 && mediaJob.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      mediaJob = (await (await fetch(`${base}/api/jobs/${mediaStart.jobId}`, { headers: { "X-BEG-Key": app.key } })).json()) as {
        state: string;
      };
    }
    expect(mediaJob.state).toBe("done");

    const manifestRes = await fetch(`${base}/media/manifest.json`);
    expect(manifestRes.status).toBe(200);
    const mergedManifest = (await manifestRes.json()) as { chars: string[] };
    expect(mergedManifest.chars).toEqual(["chr_0016_laevat", "chr_0099_overlay"]);

    const overlayImg = await fetch(`${base}/media/chars/chr_0099_overlay.webp`);
    expect(overlayImg.status).toBe(200);
    expect(Buffer.from(await overlayImg.arrayBuffer()).toString("ascii")).toContain("OVERLAY_WEBP");

    // 5. Check + download + apply update
    const checkRes = (await (
      await fetch(`${base}/api/update/check`, { method: "POST", headers, body: JSON.stringify({}) })
    ).json()) as { hasUpdate: boolean; latestVersion: string };
    expect(checkRes.hasUpdate).toBe(true);
    expect(checkRes.latestVersion).toBe("0.2.0");

    const dlStart = (await (
      await fetch(`${base}/api/update/download`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: "0.2.0", tagName: "v0.2.0" }),
      })
    ).json()) as { jobId: string };
    let dlJob: { state: string } = { state: "running" };
    for (let i = 0; i < 20 && dlJob.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      dlJob = (await (await fetch(`${base}/api/jobs/${dlStart.jobId}`, { headers: { "X-BEG-Key": app.key } })).json()) as {
        state: string;
      };
    }
    expect(dlJob.state).toBe("done");

    const applyRes = (await (
      await fetch(`${base}/api/update/apply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: "0.2.0" }),
      })
    ).json()) as { started: boolean; backupFile: string };
    expect(applyRes.started).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toContain("better-endfield-gacha-0.2.0-win-x64-setup.exe");

    await new Promise((r) => setTimeout(r, 220));
    expect(didShutdown).toBe(true);
  });
});

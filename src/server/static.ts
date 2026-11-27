import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { mediaOverrideDir, readMergedManifest } from "../core/update/media-sync.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const SAFE_MEDIA_WEBP_RE = /^\/media\/(chars|weapons|boxes|currency|avatars|banners)\/([A-Za-z0-9_.-]+\.webp)$/;

function isInsideRoot(rootReal: string, filePath: string): boolean {
  try {
    const real = fs.realpathSync(filePath);
    return real.startsWith(rootReal + path.sep);
  } catch {
    return false;
  }
}

/** 媒体资源热更新叠加层：优先返回 `<dataDir>/media-override/` 中的新图与合并 manifest，未命中时回退内置静态包。 */
export function serveMediaOverlay(
  webDir: string,
  dataDir: string,
  pathname: string,
  res: ServerResponse,
  method = "GET",
): boolean {
  if (!dataDir || dataDir === ":memory:" || !pathname.startsWith("/media/")) {
    return false;
  }

  const overrideRoot = mediaOverrideDir(dataDir);
  if (!fs.existsSync(overrideRoot)) {
    return false;
  }

  if (pathname === "/media/manifest.json") {
    const overrideManifest = path.join(overrideRoot, "manifest.json");
    if (!fs.existsSync(overrideManifest)) return false;
    const merged = readMergedManifest(webDir, dataDir);
    const body = Buffer.from(JSON.stringify(merged), "utf8");
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
    });
    res.end(method === "HEAD" ? undefined : body);
    return true;
  }

  const m = SAFE_MEDIA_WEBP_RE.exec(pathname);
  if (!m) return false;
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(overrideRoot);
  } catch {
    return false;
  }
  const file = path.resolve(overrideRoot, m[1]!, m[2]!);
  if (!file.startsWith(path.resolve(overrideRoot) + path.sep)) return false;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  if (!isInsideRoot(rootReal, file)) return false;

  const stat = fs.statSync(file);
  res.writeHead(200, {
    "Content-Type": "image/webp",
    "Content-Length": stat.size,
  });
  if (method === "HEAD") {
    res.end();
    return true;
  }
  const stream = fs.createReadStream(file);
  stream.on("error", () => {
    if (!res.writableEnded) res.destroy();
  });
  stream.pipe(res);
  return true;
}

export function serveStatic(root: string, pathname: string, res: ServerResponse, method = "GET"): boolean {
  const rootAbs = path.resolve(root);
  if (!fs.existsSync(rootAbs)) return false;
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(rootAbs);
  } catch {
    return false;
  }

  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (rel.includes("\0") || rel.includes("\\")) return false;
  if (rel.endsWith("/")) rel += "index.html";

  let file = path.resolve(rootAbs, "." + rel);
  if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) return false; // 路径穿越

  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(rel)) return false; // 缺失的资源文件 → 404
    file = path.join(rootAbs, "index.html"); // SPA 回退
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  }

  if (!isInsideRoot(rootReal, file)) return false;

  const stat = fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] ?? "application/octet-stream",
    "Content-Length": stat.size,
  });
  if (method === "HEAD") {
    res.end();
    return true;
  }
  const stream = fs.createReadStream(file);
  stream.on("error", () => {
    if (!res.writableEnded) res.destroy();
  });
  stream.pipe(res);
  return true;
}

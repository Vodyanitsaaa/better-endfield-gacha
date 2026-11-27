import { inflateRawSync } from "node:zlib";

export interface ZipEntryData {
  name: string;
  data: Buffer;
}

export interface ReadZipOptions {
  maxEntries?: number;
  maxTotalUncompressedBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 2500;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sanitizeZipEntryPath(rawName: string): string | null {
  if (!rawName || rawName.includes("\0")) return null;
  const normalized = rawName.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === "." || part === "..") return null;
  }
  return parts.join("/");
}

/** 轻量无依赖 ZIP 解包器：严格校验目录穿越、符号链接、CRC32 与解压体积上限。 */
export function readZipEntries(zipBuf: Buffer, opts: ReadZipOptions = {}): ZipEntryData[] {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTotalBytes = opts.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  if (zipBuf.length < 22) {
    throw new Error("无效的 ZIP 压缩包（文件过短）");
  }

  let eocdOffset = -1;
  const minScan = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minScan; i--) {
    if (zipBuf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("无效的 ZIP 压缩包（未找到目录尾记录）");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP 条目数超出限制 (${totalEntries} > ${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("ZIP 中央目录边界损坏");
  }

  const out: ZipEntryData[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("ZIP 中央目录条目截断");
    }
    if (zipBuf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error("ZIP 中央目录签名无效");
    }
    const flags = zipBuf.readUInt16LE(cursor + 8);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const extAttrs = zipBuf.readUInt32LE(cursor + 38);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error("ZIP 文件名长度越界");
    }
    const rawName = zipBuf.subarray(cursor + 46, nameEnd).toString("utf8");
    cursor = nameEnd + extraLen + commentLen;

    // 跳过目录条目，拒绝符号链接与加密条目
    const isDir = rawName.endsWith("/") || rawName.endsWith("\\");
    const unixMode = (extAttrs >>> 16) & 0xf000;
    if (unixMode === 0xa000) {
      throw new Error(`ZIP 内包含不安全的符号链接：${rawName}`);
    }
    if (isDir) continue;
    if ((flags & 0x01) !== 0) {
      throw new Error(`不支持加密 ZIP 条目：${rawName}`);
    }

    const safePath = sanitizeZipEntryPath(rawName);
    if (!safePath) {
      throw new Error(`ZIP 包含非法路径条目：${rawName}`);
    }

    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== LFH_SIG) {
      throw new Error(`ZIP 本地文件头损坏：${safePath}`);
    }
    const lfhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      throw new Error(`ZIP 数据段越界：${safePath}`);
    }

    if (totalUncompressed + uncompSize > maxTotalBytes) {
      throw new Error(`ZIP 解压总大小超出限制 (${Math.round(maxTotalBytes / 1024 / 1024)} MB)`);
    }

    const compressed = zipBuf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: maxTotalBytes - totalUncompressed });
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 (${method})：${safePath}`);
    }

    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压大小不匹配：${safePath}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败：${safePath}`);
    }

    totalUncompressed += data.length;
    out.push({ name: safePath, data });
  }

  return out;
}

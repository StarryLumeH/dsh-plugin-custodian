/**
 * tar.js —— 解 npm tarball 的最小实现（只读、无依赖）。
 *
 * 只用得上两件事：把 gzip 解开、按 512 字节块顺序读出 header 与内容。
 * npm 发布的 tarball 一定是 ustar（可能带 PAX 头），这里覆盖 ustar / GNU 长名 /
 * PAX 扩展三种情况；遇到无法识别的块类型直接跳过，绝不因为一个怪文件整体失败。
 *
 * 之所以要自己解：npm registry 只给整包 integrity，要做到「指出哪个文件不一致」，
 * 必须拿到官方包里每个文件的字节。
 */
import { gunzipSync } from 'node:zlib';
import { posix } from 'node:path';

const BLOCK = 512;

function readString(block, offset, length) {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8').trim();
}

/** tar 的 size 字段可能是 12 位八进制，也可能是 base-256（首字节高位为 1）。 */
function readSize(block) {
  const first = block[80];
  if (first & 0x80) {
    let value = 0;
    for (let i = 81; i < 88; i += 1) value = value * 256 + block[i];
    return value;
  }
  const octal = readString(block, 124, 12) || '0';
  return Number.parseInt(octal.replace(/[^0-7]/g, ''), 8) || 0;
}

/** 解析 PAX 扩展头（`len key=value\n` 序列），只关心 path。 */
function parsePax(data) {
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      out[key] = value;
    }
    offset += length;
  }
  return out;
}

/**
 * 解开 tarball，返回 `Map<相对路径, Buffer>`；目录与链接不计入。
 * 路径统一成 posix 形式，并去掉 npm 固定的 `package/` 前缀。
 */
export function readTarball(buffer) {
  const tar = gunzipSync(buffer);
  const files = new Map();
  let offset = 0;
  let pendingLongName = null;
  let pendingPax = null;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    // 全 0 块 = 归档结束
    if (header.every((byte) => byte === 0)) break;

    const size = readSize(header);
    const typeflag = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    const data = tar.subarray(dataStart, dataEnd);
    const padded = Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === 'L') {
      pendingLongName = readString(data, 0, data.length);
      offset = dataStart + padded;
      continue;
    }
    if (typeflag === 'x') {
      pendingPax = parsePax(data);
      offset = dataStart + padded;
      continue;
    }

    let name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    if (prefix) name = `${prefix}/${name}`;
    if (pendingPax?.path) name = pendingPax.path;
    if (pendingLongName) name = pendingLongName;
    pendingPax = null;
    pendingLongName = null;

    let normalized = name.split('\\').join('/');
    if (normalized.startsWith('package/')) normalized = normalized.slice('package/'.length);
    normalized = posix.normalize(normalized).replace(/^\.\//, '');

    const isFile = typeflag === '0' || typeflag === '\u0000' || typeflag === '7';
    if (isFile && normalized && !normalized.startsWith('..')) {
      files.set(normalized, Buffer.from(data));
    }
    offset = dataStart + padded;
  }

  return files;
}

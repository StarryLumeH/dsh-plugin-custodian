/**
 * zip.js —— 最小 ZIP 读写（只读/只写本插件自己产出的包，零依赖）。
 *
 * 为什么自己写：`.dshpm` 备份包本质是 ZIP，而本插件至今没有任何运行时依赖。
 * 引入 jszip/fflate 会把安装面变大，还要过 pnpm 的供应链检查；而这里只需要
 * 「几个小文本文件、store 或 deflate、无加密无 zip64」这一个子集。
 *
 * 写入：固定时间戳（1980-01-01），压缩后不更小的条目就用 store，
 * 保证同样的输入产出**逐字节相同**的包 —— 便于测试与比对。
 * 读取：只接受 method 0/8、拒绝 zip64/加密/目录项、拒绝带 `/`、`\`、`..` 的条目名，
 * 并对条目数与总解压体积设上限，避免压缩炸弹。
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

/**
 * 物理资源上限（防资源耗尽 / Zip Bomb）。
 *
 * 我们的包结构写死 3 个条目（manifest / payload / signature）：
 *   · 条目数 ≤ 3     —— 多一个都拒；
 *   · 单个解压 ≤ 2MB —— payload.bin 是密文（明文 + 16 字节 GCM 认证标签），
 *                       若按 1MB 卡，"明文接近 1MB"的合法包会因膨胀被误判，
 *                       故留一倍余量到 2MB；
 *   · 总解压 ≤ 5MB   —— 与前端 5MB 的文件上限对齐；
 *   · 压缩比 ≤ 100:1 —— 密文几乎不可压缩，正常比值接近 1；
 *   · inflate 时传 maxOutputLength —— 头里写的 uncompressedSize 可以撒谎，
 *     只有真正限制解压输出才能挡住"谎报尺寸"的炸弹。
 */
const MAX_ENTRIES = 3;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_RATIO = 100;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

/** 写入 ZIP。`entries` 形如 `[{ name, data: Buffer }]`。 */
export function writeZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(CENTRAL_SIG, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(0x21, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(raw.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(offset, 42);

    chunks.push(local, name, body);
    central.push(header, name);
    offset += local.length + name.length + body.length;
  }

  const centralBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuffer, eocd]);
}

function rejectZip(reason) {
  const error = new Error(reason);
  error.code = 'integrity';
  error.statusCode = 400;
  return error;
}

/** 读取 ZIP，返回 `Map<条目名, Buffer>`。任何不规范的结构都直接抛错。 */
export function readZip(buffer) {
  const total = buffer.length;
  if (total < 22) throw rejectZip('不是有效的 .dshpm 包（文件过短）');

  let eocd = -1;
  const floor = Math.max(0, total - 22 - 0xffff);
  for (let index = total - 22; index >= floor; index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD_SIG) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw rejectZip('不是有效的 .dshpm 包（找不到 ZIP 目录）');

  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0) throw rejectZip('包内没有任何文件');
  if (count > MAX_ENTRIES) throw rejectZip(`包内条目过多（${count} 个）`);
  if (centralOffset + centralSize > total) throw rejectZip('ZIP 目录越界');

  const files = new Map();
  let cursor = centralOffset;
  let totalBytes = 0;

  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > total || buffer.readUInt32LE(cursor) !== CENTRAL_SIG) {
      throw rejectZip('ZIP 目录条目损坏');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) throw rejectZip('包内含有加密条目，拒绝导入');
    if (method !== 0 && method !== 8) throw rejectZip(`不支持的压缩方式（${method}）`);
    if (uncompressedSize > MAX_ENTRY_BYTES) throw rejectZip(`条目过大：${name}`);
    // 压缩比：极小压缩包解压出巨大数据（Zip Bomb 的典型形态）
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_RATIO) {
      throw rejectZip(`条目压缩比异常：${name}`);
    }
    totalBytes += uncompressedSize;
    if (totalBytes > MAX_TOTAL_BYTES) throw rejectZip('解压后总体积超过上限');

    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw rejectZip(`包内条目名非法：${name}`);
    }
    if (files.has(name)) throw rejectZip(`包内条目重复：${name}`);

    if (localOffset + 30 > total || buffer.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw rejectZip(`条目头损坏：${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > total) throw rejectZip(`条目数据越界：${name}`);

    const raw = buffer.subarray(dataStart, dataEnd);
    let content;
    try {
      // maxOutputLength 是真正的炸弹防线：头里的 uncompressedSize 可以撒谎，
      // 解压时的输出上限不会。超限时 zlib 直接抛 ERR_BUFFER_TOO_LARGE。
      content = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
    } catch {
      throw rejectZip(`条目解压失败：${name}`);
    }
    if (content.length !== uncompressedSize) throw rejectZip(`条目长度不一致：${name}`);
    if (crc32(content) !== expectedCrc) throw rejectZip(`条目 CRC 校验失败：${name}`);
    files.set(name, content);
  }

  return files;
}

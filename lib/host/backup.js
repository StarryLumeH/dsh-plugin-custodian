/**
 * backup.js —— `.dshpm` 的格式、加密、双签名与严格解析（纯函数，不碰磁盘、不碰服务）。
 *
 * 包结构（ZIP，见 zip.js）：
 *   manifest.json   { format, schemaVersion, kind, exportedAt, salt, iv, payload }
 *   payload.bin     AES-256-GCM 密文（解开是列表文本 / 完整数据 JSON）
 *   signature.txt   H1 / H2 两行十六进制
 *
 * 两道防护：
 *   1. 加密 —— 解压只能看到二进制密文，明文结构与字段名不外露；
 *      key = HKDF(静态口令, salt)，AAD 绑死 manifest 的 schema/kind/salt/exportedAt，
 *      改清单里任何一个身份字段都会让 GCM 认证失败；
 *   2. 双签名 —— H1 = SHA-256(明文)，H2 = Argon2id(H1, salt)（Worker 里算，不占主线程）。
 *      校验顺序：解压 → 解密（GCM 认证）→ H1 → H2 → 注入扫描 → 白名单解析。
 *
 * "导入后会怎样"不在这里算：那是 import-plan.js 的事。
 * 不认识的格式/版本一律按非法包拒绝，连"版本号不对"都不单独提示——对外只有红盾。
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { deriveH2 } from './argon.js';
import { readZip, writeZip } from './zip.js';
import {
  GROUP_COUNT_MAX,
  PACKAGE_LINE_MAX,
  isValidGroupId,
  isValidGroupNamePayload,
  isValidNotePayload,
  isValidPackageName,
  isValidVersion,
} from './validate.js';

/** 格式版本：3 把 exportedAt 并入 AAD、移除未认证的 pluginCount。 */
const PACKAGE_SCHEMA_VERSION = 3;
const PACKAGE_FORMAT = 'dshpm';
export const PACKAGE_EXTENSION = '.dshpm';
const MANIFEST_FILE = 'manifest.json';
const PAYLOAD_FILE = 'payload.bin';
const SIGNATURE_FILE = 'signature.txt';
/** 清单只允许这几个字段：多一个都视为伪造（防止未来字段被塞进未认证区）。 */
const MANIFEST_KEYS = new Set(['format', 'schemaVersion', 'kind', 'exportedAt', 'salt', 'iv', 'payload']);

const SALT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const SALT_PATTERN = /^[A-Za-z0-9]{16}$/;
const SIGNATURE_PATTERN = /^[0-9A-F]{64}$/;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const MAX_PACKAGE_BYTES = 5 * 1024 * 1024;
/** 插件数上限：正常安装到上百个已经罕见，100 足够宽松，又不给批量伪造留空间。 */
const MAX_PLUGINS = 100;

/** 口令与 HKDF 上下文：只影响"解压后是不是乱码"，不是密码学意义的密钥管理。 */
const KEY_SECRET = 'dsh-plugin-custodian/backup/key/v3';
const KEY_INFO = 'dshpm/payload/v3';

/** 导出时间：`formatTimestamp` 的输出，且已并入 AAD —— 形状与值都不能改。 */
const EXPORTED_AT_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** 恶意特征：命中任何一条都直接拒绝，不做"清洗后继续"。 */
const INJECTION_RULES = [
  [/<\s*\/?\s*script/i, '检测到 <script> 标签'],
  [/javascript\s*:/i, '检测到 javascript: 伪协议'],
  [/\bon(?:error|load|click|mouseover|focus)\s*=/i, '检测到内联事件处理器'],
  [/\.\.[/\\]/, '检测到路径穿越符 ../'],
  [/\u0000/, '检测到空字节'],
  [/[;|`]|\$\(|&&/, '检测到 shell 元字符'],
];

/** 导入被拒绝时统一用这个错误，route 会带 `code: 'integrity'` 返回。 */
export class BackupRejected extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'BackupRejected';
    this.statusCode = 400;
    this.code = 'integrity';
  }
}

function reject(reason) {
  return new BackupRejected(reason);
}

/**
 * 身份/结构类失败的统一说法：
 * 不解释格式、不提示版本、不区分「格式不对」与「被人改过」——对外就是同一件事。
 */
const TAMPERED = '数据已被篡改';

const pad2 = (value) => String(value).padStart(2, '0');

/** 导出时间统一成 `YYYY-MM-DD HH:mm:ss`（本地时区）。 */
export function formatTimestamp(date = new Date()) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/** 16 位随机盐（去掉易混淆字符）。 */
function createSalt() {
  const bytes = randomBytes(16);
  let salt = '';
  for (let index = 0; index < bytes.length; index += 1) {
    salt += SALT_ALPHABET[bytes[index] % SALT_ALPHABET.length];
  }
  return salt;
}

/** H1：明文的 SHA-256（大写十六进制）。 */
function hashPlaintext(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase();
}

// ── 对称加密 ───────────────────────────────────────────────────────────────
function deriveKey(salt, secret = KEY_SECRET) {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from(salt, 'utf8'),
      Buffer.from(KEY_INFO, 'utf8'),
      KEY_BYTES,
    ),
  );
}

/**
 * 附加认证数据：把清单里的身份字段绑进密文。
 * exportedAt 也在这里 —— 它不再是"只能约束形状"的展示字段，改一个数字 GCM 就会失败。
 */
function aadOf({ schemaVersion, kind, salt, exportedAt }) {
  return Buffer.from(`${PACKAGE_FORMAT}|${schemaVersion}|${kind}|${salt}|${exportedAt}`, 'utf8');
}

function encryptPayload(text, salt, iv, aad) {
  const cipher = createCipheriv('aes-256-gcm', deriveKey(salt), iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]);
}

function decryptPayload(buffer, salt, iv, aad) {
  if (buffer.length <= 16) throw reject('载荷解密失败');
  const tag = buffer.subarray(buffer.length - 16);
  const body = buffer.subarray(0, buffer.length - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(salt), iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    throw reject('载荷解密失败');
  }
}

// ── 载荷 ───────────────────────────────────────────────────────────────────
function parseEntryLine(line) {
  if (line.length > PACKAGE_LINE_MAX) return { error: `单行超过 ${PACKAGE_LINE_MAX} 字符` };
  const at = line.lastIndexOf('@');
  const hasVersion = at > 0;
  const name = hasVersion ? line.slice(0, at) : line;
  const version = hasVersion ? line.slice(at + 1) : null;
  if (!isValidPackageName(name)) return { error: '不是合法的 npm 包名（必须小写）' };
  if (hasVersion && !isValidVersion(version)) return { error: '不是合法的版本号' };
  return { name, version };
}

function buildListPayload(plugins) {
  return `${plugins
    .map((plugin) => (plugin.version ? `${plugin.name}@${plugin.version}` : plugin.name))
    .join('\n')}\n`;
}

/**
 * 导出侧的备注校验：能写进包里的，必须是本插件自己规则允许的形状。
 * 不满足就拒绝导出（400 + 插件名），不做截断、不做字符清洗。
 */
function noteForExport(name, raw) {
  if (raw === null || raw === undefined) return null;
  if (!isValidNotePayload(raw)) {
    throw Object.assign(
      new Error(
        `插件「${name}」的备注不符合备份规则（最多 20 个汉字或 40 个英文字符，仅限中英文逗号句号），请修改后再导出`,
      ),
      { statusCode: 400 },
    );
  }
  return raw;
}

function buildFullPayload({ plugins, groups, defaultGroupId, assign, notes, exportedAt }) {
  const groupList = groups ?? [];
  // 导出侧与导入侧同一套分组规则：本插件写出的包，自己必须能读回来。
  // 一次性把所有不合规的分组名报出来，省得用户改一个、再撞下一个。
  const badIds = groupList.filter((group) => !isValidGroupId(group?.id));
  if (badIds.length) {
    throw Object.assign(new Error('有分组的 id 非法，无法导出；请检查本地分组数据'), { statusCode: 400 });
  }
  const badNames = groupList.filter((group) => !isValidGroupNamePayload(group?.name));
  if (badNames.length) {
    const listed = badNames
      .slice(0, 5)
      .map((group) => `「${String(group.name ?? '')}」`)
      .join('、');
    throw Object.assign(
      new Error(
        `有 ${badNames.length} 个分组名不符合备份规则（只能包含中文、英文和数字，最多 20 字）：${listed}${
          badNames.length > 5 ? ' 等' : ''
        }。请先改名再导出`,
      ),
      { statusCode: 400 },
    );
  }

  if (groupList.length > GROUP_COUNT_MAX) {
    throw Object.assign(new Error(`分组数量超过上限（${GROUP_COUNT_MAX} 个），请先合并分组再导出`), { statusCode: 400 });
  }
  const groupIds = new Set(groupList.map((group) => group.id));
  const fallbackDefault = defaultGroupId ?? null;
  if (fallbackDefault !== null && !groupIds.has(fallbackDefault)) {
    throw Object.assign(new Error('默认分组不在分组列表里，无法导出；请重新设置默认分组'), { statusCode: 400 });
  }

  const document = {
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    exportedAt,
    defaultGroupId: fallbackDefault,
    groups: groupList.map((group, index) => ({
      id: group.id,
      name: group.name,
      order: Number.isFinite(group.order) ? group.order : index,
    })),
    plugins: (plugins ?? []).map((plugin) => {
      // 导出侧同样保证引用自洽：归属必须落在本次写出的分组里。
      // 正常流程下 store 已经把悬空归属清掉了，这里只是最后一道保险。
      const groupId = assign?.[plugin.name] ?? fallbackDefault;
      if (groupId !== null && groupId !== undefined && !groupIds.has(groupId)) {
        throw Object.assign(
          new Error(`插件「${plugin.name}」的归属分组不存在，无法导出；请先重新分配分组`),
          { statusCode: 400 },
        );
      }
      return {
        name: plugin.name,
        version: plugin.version ?? null,
        groupId: groupId ?? null,
        note: noteForExport(plugin.name, notes?.[plugin.name] ?? null),
      };
    }),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * 用一段明文直接封包。内部 buildPackage 走它；测试也走它来模拟"知道格式的攻击者"。
 */
export async function sealPackage({ kind, payloadText, exportedAt = new Date() }) {
  const normalizedKind = kind === 'full' ? 'full' : 'list';
  const stamp = formatTimestamp(exportedAt);
  const salt = createSalt();
  const iv = randomBytes(IV_BYTES);
  const identity = { schemaVersion: PACKAGE_SCHEMA_VERSION, kind: normalizedKind, salt, exportedAt: stamp };
  const ciphertext = encryptPayload(payloadText, salt, iv, aadOf(identity));

  const manifest = {
    format: PACKAGE_FORMAT,
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    kind: normalizedKind,
    exportedAt: stamp,
    salt,
    iv: iv.toString('base64'),
    payload: PAYLOAD_FILE,
  };

  const h1 = hashPlaintext(payloadText);
  const h2 = (await deriveH2(h1, salt)).toUpperCase();

  return writeZip([
    { name: MANIFEST_FILE, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
    { name: PAYLOAD_FILE, data: ciphertext },
    { name: SIGNATURE_FILE, data: Buffer.from(`${h1}\n${h2}\n`, 'utf8') },
  ]);
}

/** 打包成 `.dshpm`（ZIP）缓冲。 */
export async function buildPackage({
  kind,
  plugins,
  groups = [],
  defaultGroupId = null,
  assign = {},
  notes = {},
  exportedAt = new Date(),
}) {
  const normalizedKind = kind === 'full' ? 'full' : 'list';
  const pool = plugins ?? [];
  // 导出侧与导入侧保持同一组上限：本插件产出的包，自己必须能读回来。
  if (pool.length > MAX_PLUGINS) {
    throw Object.assign(
      new Error(`插件数量超过上限（${MAX_PLUGINS} 个），请分批导出`),
      { statusCode: 400 },
    );
  }
  for (const plugin of pool) {
    // 导出侧与导入侧同一套包名/版本规则：自己写出的包，自己必须读得回来。
    // 装了大写包名（npm 存量允许）时，这里会明确指出，而不是产出一个
    // 自己都拒绝导入的包。
    if (!isValidPackageName(plugin.name)) {
      throw Object.assign(
        new Error(`插件名「${String(plugin.name ?? '')}」不是合法的 npm 包名（必须小写），无法写入备份`),
        { statusCode: 400 },
      );
    }
    if (plugin.version !== undefined && plugin.version !== null && !isValidVersion(plugin.version)) {
      throw Object.assign(
        new Error(`插件「${plugin.name}」的版本号「${String(plugin.version)}」不是合法 semver，无法写入备份`),
        { statusCode: 400 },
      );
    }
    const line = plugin.version ? `${plugin.name}@${plugin.version}` : plugin.name;
    if (line.length > PACKAGE_LINE_MAX) {
      throw Object.assign(
        new Error(`插件「${plugin.name}」的名字与版本超过 ${PACKAGE_LINE_MAX} 字符，无法写入备份`),
        { statusCode: 400 },
      );
    }
  }
  const payloadText =
    normalizedKind === 'full'
      ? buildFullPayload({ plugins: pool, groups, defaultGroupId, assign, notes, exportedAt: formatTimestamp(exportedAt) })
      : buildListPayload(pool);
  return sealPackage({ kind: normalizedKind, payloadText, exportedAt });
}

function toPackageBuffer(input) {
  let buffer;
  if (Buffer.isBuffer(input)) {
    buffer = input;
  } else {
    if (typeof input !== 'string' || !input.trim()) throw reject('没有收到备份文件内容');
    const trimmed = input.trim();
    if (!/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) throw reject('备份数据不是合法的 base64');
    buffer = Buffer.from(trimmed, 'base64');
  }
  // 包体上限对两条入口都生效（HTTP 那条还会在 body 读取阶段先挡一次）
  if (!buffer.length) throw reject('备份数据为空');
  if (buffer.length > MAX_PACKAGE_BYTES) throw reject('备份包超过大小上限');
  return buffer;
}

/** 扫描恶意特征；命中即拒绝。 */
function assertSafePayload(text) {
  for (const [pattern, reason] of INJECTION_RULES) {
    if (pattern.test(text)) throw reject(reason);
  }
}

function parseSignature(text) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 2) throw reject('签名结构不正确');
  const [h1, h2] = lines.map((line) => line.toUpperCase());
  if (!SIGNATURE_PATTERN.test(h1) || !SIGNATURE_PATTERN.test(h2)) throw reject('签名结构不正确');
  return { h1, h2 };
}

function parseListPayload(text) {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const plugins = [];
  const seen = new Set();
  lines.forEach((line, index) => {
    if (!line || line !== line.trim()) {
      throw reject(`第 ${index + 1} 行格式非法：${JSON.stringify(line)}（含空白字符）`);
    }
    const parsed = parseEntryLine(line);
    if (parsed.error) {
      throw reject(`第 ${index + 1} 行格式非法：${line}（${parsed.error}）`);
    }
    // 同一个包只能出现一次：一台机器装不了两个版本，重名只可能是伪造或拼装，
    // 直接整包拒绝，不做"保留第一条"这种静默去重。
    const key = parsed.name.toLowerCase();
    if (seen.has(key)) {
      throw reject(`第 ${index + 1} 行：插件名重复（同一个包不能出现两次）`);
    }
    seen.add(key);
    if (plugins.length >= MAX_PLUGINS) throw reject(`插件数量超过上限（${MAX_PLUGINS} 个）`);
    plugins.push({ name: parsed.name, version: parsed.version, groupId: null, note: null });
  });

  if (!plugins.length) throw reject('备份包里没有任何插件');
  return { plugins, groups: [], defaultGroupId: null };
}

function parseFullPayload(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw reject(TAMPERED);
  }
  if (!document || typeof document !== 'object') throw reject(TAMPERED);
  if (document.schemaVersion !== PACKAGE_SCHEMA_VERSION) {
    throw reject(TAMPERED);
  }
  if (!Array.isArray(document.plugins)) throw reject(TAMPERED);
  if (document.plugins.length > MAX_PLUGINS) throw reject(`插件数量超过上限（${MAX_PLUGINS} 个）`);

  // 先解析分组：插件的归属要按"本包内定义的分组"校验引用。
  // 注意：这里只要求"包内自洽"，不要求"本机已存在"——新机器导入别人的备份时，
  // 分组本来就应该由备份创建出来。
  if (document.groups !== undefined && !Array.isArray(document.groups)) {
    throw reject(TAMPERED);
  }
  const groups = [];
  const groupIds = new Set();
  (document.groups ?? []).forEach((group, index) => {
    const id = typeof group?.id === 'string' ? group.id : '';
    const name = typeof group?.name === 'string' ? group.name : '';
    if (!isValidGroupId(id)) throw reject(`第 ${index + 1} 个分组的 id 非法`);
    if (!isValidGroupNamePayload(name)) {
      throw reject(`第 ${index + 1} 个分组的名称不符合备份规则`);
    }
    if (groupIds.has(id)) throw reject(`第 ${index + 1} 个分组的 id 重复`);
    if (groups.length >= GROUP_COUNT_MAX) throw reject(`分组数量超过上限（${GROUP_COUNT_MAX} 个）`);
    groupIds.add(id);
    groups.push({ id, name, order: Number.isFinite(group?.order) ? group.order : index });
  });

  // 默认分组也必须指向包内存在的分组（或为空）。
  const defaultGroupId =
    typeof document.defaultGroupId === 'string' && document.defaultGroupId ? document.defaultGroupId : null;
  if (defaultGroupId !== null && !groupIds.has(defaultGroupId)) {
    throw reject('备份的默认分组不在分组列表里');
  }

  const plugins = [];
  const seen = new Set();
  document.plugins.forEach((item, index) => {
    const name = typeof item?.name === 'string' ? item.name : '';
    if (!isValidPackageName(name)) {
      throw reject(`第 ${index + 1} 个插件的包名不合法：${name || '(空)'}`);
    }
    const version = item?.version === undefined || item?.version === null ? null : item.version;
    if (version !== null && !isValidVersion(version)) {
      throw reject(`第 ${index + 1} 个插件的版本号不合法：${String(version)}`);
    }
    // full 包与 list 包、导出侧共用同一条"名字@版本 ≤ 100 字符"的限制：
    // 否则一个 1MB 的版本号能一路走进预览、job 进度和 installBundle。
    if ((version ? `${name}@${version}` : name).length > PACKAGE_LINE_MAX) {
      throw reject(`第 ${index + 1} 个插件的名字与版本超过 ${PACKAGE_LINE_MAX} 字符`);
    }
    // 重名同样整包拒绝：npm 包名大小写不敏感，`DSH-Pet` 与 `dsh-pet` 视为同一个包。
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw reject(`第 ${index + 1} 个插件的包名重复（同一个包不能出现两次）`);
    }
    seen.add(key);
    // 备注必须长得像"本插件导出的"：超长、非白名单字符、首尾空白、非字符串，都判定为
    // 手工构造的攻击包，整包拒绝。不回声备注原文，避免把不可信文本带进错误信息。
    const rawNote = item?.note;
    let note = null;
    if (rawNote !== undefined && rawNote !== null) {
      if (!isValidNotePayload(rawNote)) {
        throw reject(`第 ${index + 1} 个插件的备注不符合备份规则`);
      }
      note = rawNote;
    }
    // 归属必须指向本包内定义的分组（或为空）：新机器导入时可以凭备份创建分组，
    // 但"包内根本没有这个组"说明包不自洽（正常导出不可能产出），整包拒绝。
    const rawGroupId = item?.groupId;
    let groupId = null;
    if (rawGroupId !== undefined && rawGroupId !== null) {
      if (typeof rawGroupId !== 'string' || !rawGroupId) {
        throw reject(`第 ${index + 1} 个插件的分组引用非法`);
      }
      if (!groupIds.has(rawGroupId)) {
        throw reject(`第 ${index + 1} 个插件指向了备份里不存在的分组`);
      }
      groupId = rawGroupId;
    }
    plugins.push({ name, version, groupId, note });
  });
  if (!plugins.length) throw reject('备份包里没有任何插件');

  return { plugins, groups, defaultGroupId };
}

/**
 * 打开并校验 `.dshpm` 包。任何不合规都抛 `BackupRejected`（400 + code=integrity）。
 * @param {Buffer|string} input 原始字节或 base64
 */
export async function openPackage(input) {
  const buffer = toPackageBuffer(input);
  const files = readZip(buffer);

  const manifestRaw = files.get(MANIFEST_FILE);
  if (!manifestRaw) throw reject(TAMPERED);
  let manifest;
  try {
    manifest = JSON.parse(manifestRaw.toString('utf8'));
  } catch {
    throw reject(TAMPERED);
  }
  if (!manifest || manifest.format !== PACKAGE_FORMAT) {
    throw reject(TAMPERED);
  }
  // 策略：凡是"这不像我们的包"的结构/身份失败（清单缺失、格式/版本/种类不对、
  // 字段缺失或多余），统一说"数据已被篡改"——不解释格式、不提示版本，外部表现与坏包一致。
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_KEYS.has(key)) throw reject(TAMPERED);
  }
  // 只认当前格式。不认识的版本一律按普通非法包处理，
  // 既不解释版本、也不保留任何解析分支 —— 对外只有"导入已被拒绝"。
  if (manifest.schemaVersion !== PACKAGE_SCHEMA_VERSION) {
    throw reject(TAMPERED);
  }
  if (manifest.kind !== 'list' && manifest.kind !== 'full') {
    throw reject(TAMPERED);
  }
  // exportedAt 在 AAD 里：形状不对直接拒，值与发布时不一致则会在解密阶段失败。
  if (typeof manifest.exportedAt !== 'string' || !EXPORTED_AT_PATTERN.test(manifest.exportedAt)) {
    throw reject(TAMPERED);
  }
  if (manifest.payload !== PAYLOAD_FILE) throw reject(TAMPERED);
  if (typeof manifest.salt !== 'string' || !SALT_PATTERN.test(manifest.salt)) {
    throw reject(TAMPERED);
  }
  if (typeof manifest.iv !== 'string' || !manifest.iv) throw reject(TAMPERED);

  const payload = files.get(PAYLOAD_FILE);
  const signature = files.get(SIGNATURE_FILE);
  if (!payload) throw reject(TAMPERED);
  if (!signature) throw reject(TAMPERED);

  const unexpected = [...files.keys()].filter(
    (name) => name !== MANIFEST_FILE && name !== PAYLOAD_FILE && name !== SIGNATURE_FILE,
  );
  if (unexpected.length) throw reject(TAMPERED);

  // 1) 解密：GCM 认证失败即拒绝
  const iv = Buffer.from(manifest.iv, 'base64');
  if (iv.length !== IV_BYTES) throw reject(TAMPERED);

  const plaintext = decryptPayload(
    payload,
    manifest.salt,
    iv,
    aadOf({
      schemaVersion: manifest.schemaVersion,
      kind: manifest.kind,
      salt: manifest.salt,
      exportedAt: manifest.exportedAt,
    }),
  );

  // 2) 双签名：先 H1（便宜），再 H2（Argon2id，Worker）
  const { h1, h2 } = parseSignature(signature.toString('utf8'));
  const actualH1 = hashPlaintext(plaintext);
  if (actualH1 !== h1) throw reject('明文摘要不一致');
  const actualH2 = (await deriveH2(h1, manifest.salt)).toUpperCase();
  if (actualH2 !== h2) throw reject('派生签名不一致');

  // 3) 注入扫描 + 白名单解析
  assertSafePayload(plaintext);
  const data = manifest.kind === 'full' ? parseFullPayload(plaintext) : parseListPayload(plaintext);

  return {
    kind: manifest.kind,
    signed: true,
    // 已在 AAD 里认证：这个时间就是导出时写下的时间，改不动。
    exportedAt: manifest.exportedAt,
    ...data,
  };
}

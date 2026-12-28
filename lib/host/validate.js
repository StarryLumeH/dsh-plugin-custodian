/**
 * validate.js —— 用户输入的白名单校验（前后端共用同一套规则）。
 *
 * 分组名：只允许中文汉字、英文字母与数字，按**码点**计长，上限 20 个字。
 *   —— 不含空格、标点、emoji：它是导航标签，不是正文。
 * 备注：中文/英文/数字/空格/中英文逗号句号，按**单位**计长
 *   （汉字 2、其余 1），上限 40 单位 = 20 汉字 / 40 英文字符。
 *
 * 导出与导入都用这套规则：包里出现任何"不可能由本插件写出的形状"，
 * 都意味着这个包不是正常导出的，整包拒绝。
 */
const GROUP_PATTERN = /^[\u4e00-\u9fffA-Za-z0-9]+$/;
const NOTE_PATTERN = /^[\u4e00-\u9fffA-Za-z0-9 ，。.,]+$/;
const GROUP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/;

export const GROUP_NAME_MAX = 20;
export const NOTE_MAX_UNITS = 40;
/** 分组数量上限：本机状态、备份包、导入合并三处共用同一个数。 */
export const GROUP_COUNT_MAX = 40;
/** 备份里"插件名@版本"的单行上限：package-format 的导入与导出共用。 */
export const PACKAGE_LINE_MAX = 100;
/** 版本号本身的长度上限：semver 的真实长度远小于它，超长只能是伪造。 */
export const VERSION_MAX_CHARS = 64;

const badInput = (message) => Object.assign(new Error(message), { statusCode: 400 });

// ── 备注 ────────────────────────────────────────────────────────────────────
/** 备注长度：汉字 2 单位，其余允许字符 1 单位。 */
export function noteUnits(text) {
  let units = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    units += code >= 0x4e00 && code <= 0x9fff ? 2 : 1;
  }
  return units;
}

function assertNoteText(text) {
  if (!text) throw badInput('备注不能为空');
  if (CONTROL.test(text)) throw badInput('备注含有不允许的控制字符');
  if (!NOTE_PATTERN.test(text)) {
    throw badInput('备注只能包含中文、英文、数字、空格，以及中英文逗号和句号');
  }
  const units = noteUnits(text);
  if (units > NOTE_MAX_UNITS) {
    throw badInput(`备注最多 20 个汉字或 40 个英文字符（当前 ${units}/${NOTE_MAX_UNITS}）`);
  }
}

/** 手写 / 导出：trim 后校验，返回规范化文本。 */
export function validateNote(raw) {
  const text = (typeof raw === 'string' ? raw : '').trim();
  assertNoteText(text);
  return text;
}

/**
 * 导入：按文件里的原样判定，不 trim、不截断、不清洗。
 * 本插件导出时一定写 trim 后的值，所以首尾带空白同样意味着"不是我们的包"。
 */
export function isValidNotePayload(text) {
  if (typeof text !== 'string' || !text || text !== text.trim()) return false;
  try {
    assertNoteText(text);
    return true;
  } catch {
    return false;
  }
}

/** 备注允许清空。 */
export function normalizeNote(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return '';
  return validateNote(raw);
}

// ── 分组 ────────────────────────────────────────────────────────────────────
/** 分组名：中文、英文字母或数字，1~20 个字。 */
export function validateGroupName(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const trimmed = text.trim();
  if (!trimmed) throw badInput('分组名不能为空');
  if (CONTROL.test(text)) throw badInput('分组名含有不允许的控制字符');
  if (!GROUP_PATTERN.test(trimmed)) throw badInput('分组名只能包含中文、英文和数字');
  const length = [...trimmed].length;
  if (length > GROUP_NAME_MAX) {
    throw badInput(`分组名最多 ${GROUP_NAME_MAX} 个字（当前 ${length}）`);
  }
  return trimmed;
}

/** 导入：分组名按原样判定，首尾空白同样视为"不是我们的包"。 */
export function isValidGroupNamePayload(text) {
  if (typeof text !== 'string' || !text || text !== text.trim()) return false;
  if (CONTROL.test(text)) return false;
  if (!GROUP_PATTERN.test(text)) return false;
  return [...text].length <= GROUP_NAME_MAX;
}

/** 分组 id 的合法形状（与 saveGroups 的校验保持一致）。 */
export function isValidGroupId(id) {
  return typeof id === 'string' && GROUP_ID_PATTERN.test(id);
}

// ── npm 包名 / 版本 ─────────────────────────────────────────────────────────
// 导出、导入、卸载、assign/note 共用同一套形状：任何会被拼进安装 spec、
// 或会被拼成文件系统路径的名字，都必须先过这里。
const PACKAGE_NAME_PATTERN = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const PACKAGE_NAME_MAX = 214;

/** npm 包名：小写、允许 scope、无空格与 shell 元字符；长度 ≤ 214。 */
export function isValidPackageName(name) {
  return typeof name === 'string' && name.length <= PACKAGE_NAME_MAX && PACKAGE_NAME_PATTERN.test(name);
}

/** 版本号：只接受 semver 形状，且长度受限（否则可由 1MB 的"版本号"把安装 spec 撑爆）。 */
export function isValidVersion(version) {
  return (
    typeof version === 'string' &&
    version.length <= VERSION_MAX_CHARS &&
    VERSION_PATTERN.test(version)
  );
}

// ── 通道 ────────────────────────────────────────────────────────────────────
const ALLOWED_REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com'];

export function validateChannel(raw, label) {
  const value = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!ALLOWED_REGISTRIES.includes(value)) {
    throw badInput(`${label}只能是 registry.npmjs.org 或 registry.npmmirror.com`);
  }
  return value;
}

// ── 自定义更新源 ────────────────────────────────────────────────────────────
const CUSTOM_SOURCE_MAX = 512;

/** 单个插件的自定义更新源：http/https registry 地址，不带账号、查询参数或锚点。 */
export function normalizeCustomSourceUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > CUSTOM_SOURCE_MAX) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return text.replace(/\/+$/, '');
}

export function normalizeCustomSources(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isValidPackageName(name)) continue;
    const source = normalizeCustomSourceUrl(value);
    if (source) out[name] = source;
  }
  return out;
}

export function normalizeIgnoredCustomSources(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((name) => typeof name === 'string')
      .map((name) => name.trim())
      .filter((name) => isValidPackageName(name)),
  )].sort((a, b) => a.localeCompare(b));
}

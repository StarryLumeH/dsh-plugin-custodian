/**
 * npm.js —— 只读的 npm registry 客户端（元数据 + tarball + 版本比较）。
 *
 * 只用两个官方源：registry.npmjs.org 与 registry.npmmirror.com。基址由设置里的
 * `versionChannel` / `downloadChannel` / `integrityChannel` 决定，本模块不关心谁选的。
 * 所有请求都有超时；元数据带 60 秒内存缓存，避免"检查更新 + 完整性检测"重复拉。
 */
import { createHash } from 'node:crypto';

const META_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 25_000;
export const SOURCE_PROBE_TIMEOUT_MS = 20_000;

/** @type {Map<string, { at: number, value: any }>} */
const packumentCache = new Map();

export function normalizeRegistry(base) {
  const raw = typeof base === 'string' ? base.trim() : '';
  const value = raw || 'https://registry.npmmirror.com';
  return value.replace(/\/+$/, '');
}

function encodeName(name) {
  return name.startsWith('@') ? name.replace('/', '%2F') : encodeURIComponent(name);
}

async function request(url, { accept = 'application/json' } = {}) {
  const response = await fetch(url, {
    headers: { accept, 'user-agent': 'dsh-plugin-custodian' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!response.ok) {
    const error = new Error(`registry 返回 ${response.status}（${url}）`);
    error.statusCode = 502;
    // 保留 HTTP 状态：调用方要能区分"包不存在（404）"与"源不可达"。
    error.status = response.status;
    throw error;
  }
  return response;
}

/** 拉整份 packument（带缓存）。 */
export async function fetchPackument(name, registryBase) {
  const base = normalizeRegistry(registryBase);
  const key = `${base}|${name}`;
  const cached = packumentCache.get(key);
  if (cached && Date.now() - cached.at < META_TTL_MS) return cached.value;
  const response = await request(`${base}/${encodeName(name)}`);
  const value = await response.json();
  packumentCache.set(key, { at: Date.now(), value });
  return value;
}

/** 拉 packument，但把 404 当成"源里没有这个包"返回 null。 */
export async function resolvePackument(name, registryBase) {
  try {
    return await fetchPackument(name, registryBase);
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

/**
 * 探测插件源是否可达。
 * 只要服务器回了 HTTP 响应就算"通"（404 也算通：说明源在线，只是没有 /-/ping）。
 */
export async function probeRegistry(registryBase) {
  const base = normalizeRegistry(registryBase);
  try {
    const response = await fetch(`${base}/-/ping`, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-plugin-custodian' },
      signal: AbortSignal.timeout(8000),
      redirect: 'follow',
    });
    return { ok: true, status: response.status };
  } catch (error) {
    return { ok: false, message: error?.message ?? '网络不可达' };
  }
}

/**
 * 探测单个插件在指定版本拉取通道上是否存在。
 *
 * 这是“查源”而不是“对比版本”：只需要拿到该包的 HTTP 2xx 响应，不读缓存、
 * 不比较大小。每次调用都是独立的 AbortSignal.timeout，因此前端顺序检查时，
 * 每换一个插件计时器都会重置；卡住超过 20 秒就返回 timeout 供界面终止本轮。
 */
export async function probePluginSource(name, registryBase, { timeoutMs = SOURCE_PROBE_TIMEOUT_MS } = {}) {
  const base = normalizeRegistry(registryBase);
  const url = `${base}/${encodeName(name)}`;
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'application/vnd.npm.install-v1+json, application/json',
        'user-agent': 'dsh-plugin-custodian',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    try {
      await response.body?.cancel?.();
    } catch {
      /* 只要响应头已到就算拿到源；body 取消失败不影响结论 */
    }
    if (response.ok) return { ok: true, code: 'ok', status: response.status, url };
    return {
      ok: false,
      code: response.status === 404 ? 'not-found' : 'http',
      status: response.status,
      url,
      message: `registry 返回 ${response.status}`,
    };
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ok: false,
      code: timeout ? 'timeout' : 'network',
      url,
      message: timeout
        ? '您的网络连接不通畅，请检查后再试。'
        : `无法连接插件源：${error?.message ?? '网络错误'}`,
    };
  }
}

export function latestVersion(packument) {
  const tags = packument?.['dist-tags'];
  if (tags && typeof tags.latest === 'string') return tags.latest;
  const versions = Object.keys(packument?.versions ?? {});
  return versions.length ? versions.sort(compareVersions).at(-1) : null;
}

export function distOf(packument, version) {
  const entry = packument?.versions?.[version];
  if (!entry) return null;
  return {
    version,
    tarball: entry.dist?.tarball ?? null,
    integrity: entry.dist?.integrity ?? null,
    engines: entry.engines ?? null,
    peerDependencies: entry.peerDependencies ?? null,
    dependencies: entry.dependencies ?? null,
  };
}

export async function fetchTarball(url) {
  const response = await request(url, { accept: '*/*' });
  const buffer = Buffer.from(await response.arrayBuffer());
  return buffer;
}

export function sha512Base64(buffer) {
  return createHash('sha512').update(buffer).digest('base64');
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 校验整包 integrity。
 *
 * 只用**官方源自己声明的**哈希（`sha512-…` / `sha256-…` / `sha1-…`）。
 * 源没有声明 integrity 时绝不拿 `shasum` 凑数：明确返回 `unavailable`，
 * 并把下载到的 tarball 的 SHA-256 一并带出 —— 逐文件比对用的就是它。
 *
 * 返回 { status: 'match' | 'mismatch' | 'unavailable', expected, actual, algorithm, sha256 }。
 */
export function verifyIntegrity(buffer, integrity) {
  const sha256 = sha256Hex(buffer);
  if (typeof integrity === 'string' && integrity.includes('-')) {
    const [algorithm, expected] = integrity.split('-', 2);
    const digest = {
      sha512: sha512Base64,
      sha256: () => createHash('sha256').update(buffer).digest('base64'),
      sha1: () => createHash('sha1').update(buffer).digest('base64'),
    }[algorithm];
    if (digest) {
      const actual = digest(buffer);
      return {
        status: actual === expected ? 'match' : 'mismatch',
        expected,
        actual,
        algorithm,
        sha256,
      };
    }
  }
  return { status: 'unavailable', expected: null, actual: null, algorithm: null, sha256 };
}

/** semver 比较（子集但足够：数字段 + prerelease 规则）。返回 -1 / 0 / 1。 */
export function compareVersions(a, b) {
  const parse = (value) => {
    const text = String(value ?? '').trim().replace(/^v/, '');
    const [core, pre = ''] = text.split('+')[0].split('-');
    return {
      core: core.split('.').map((n) => Number.parseInt(n, 10) || 0),
      pre: pre ? pre.split('.') : [],
    };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const l = left.core[i] ?? 0;
    const r = right.core[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  // 有 prerelease 的版本小于同号正式版
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  const len = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < len; i += 1) {
    const l = left.pre[i];
    const r = right.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l);
    const rn = /^\d+$/.test(r);
    if (ln && rn) {
      if (Number(l) !== Number(r)) return Number(l) < Number(r) ? -1 : 1;
    } else if (ln !== rn) {
      return ln ? -1 : 1;
    } else if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
}

/** 清空缓存（切换源后调用，避免拿旧源的元数据）。 */
export function clearPackumentCache() {
  packumentCache.clear();
}

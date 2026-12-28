/**
 * force-update.js —— 强制更新通道与紧急使用会话。
 *
 * 与普通自身更新（release.js）完全分开：
 *   · 只认可固定格式 `X.Y.Z-force.N` 的 Release；
 *   · 强制状态、紧急状态、空令牌文件、校验链全部落在数据目录；
 *   · 每条记录都带本机随机密钥的 HMAC，读取时先验 MAC；
 *   · 紧急使用时间只来自 NTP（ntp.aliyun.com），不使用系统时间；
 *   · 监控在后台每 2 秒比对文件内容、字段、文件名与 mtime，任一处异常立即失效。
 *
 * 纯本地机制不可能阻止拥有同一用户权限、且能任意改写插件代码的人；
 * 这里的目标是把"随手改文件 / 改时间 / 删一个文件继续用"的门槛拉到最高。
 */
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, lstat, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import dgram from 'node:dgram';
import {
  dataDir,
  emergencyPath,
  forceKeyPath,
  forceUpdatePath,
  forceVerifyDir,
} from './paths.js';
import { deriveH2 } from './argon.js';
import { compareVersions } from './npm.js';
import {
  SELF_RELEASES_URL,
  SELF_REPO,
  assetNameFor,
  buildInstallCommand,
  isForceVersion,
} from './release.js';

export const EMERGENCY_DURATION_MS = 30 * 60 * 1000;
export const EMERGENCY_CHALLENGE_MS = 15 * 1000;
export const FORCE_MONITOR_INTERVAL_MS = 2000;
export const FORCE_CHECK_THROTTLE_MS = 5 * 60 * 1000;
export const NTP_HOST = 'ntp.aliyun.com';

export const SELF_RELEASES_API_URL = `https://api.github.com/repos/${SELF_REPO}/releases?per_page=50`;

const TOKEN_RE = /^[0-9a-f]{20}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const FORCE_TAG_RE = /^v?(\d+\.\d+\.\d+)-force\.(\d+)$/;
const VERIFY_FILES = ['origin.json', 'a.json', 'b.json', 'c.json', 'd.json'];
const VERIFY_FILES_SORTED = [...VERIFY_FILES].sort();
const NTP_EPOCH_OFFSET = 2208988800;
const FILE_NAMES_RE = /^[a-z0-9]+\.json$/;

function forceError(message, statusCode = 400, code = 'force-error') {
  return Object.assign(new Error(message), { statusCode, code });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 版本 ───────────────────────────────────────────────────────────────────
/** 解析强制版本 tag：`v0.2.0-force.1` → { version, base, sequence }；不匹配返回 null。 */
export function parseForceTag(tag) {
  const match = FORCE_TAG_RE.exec(String(tag ?? '').trim());
  if (!match) return null;
  return {
    version: `${match[1]}-force.${match[2]}`,
    base: match[1],
    sequence: Number(match[2]),
  };
}

export { isForceVersion };

/**
 * 从 Releases 列表中挑出比当前版本更高的强制版本。
 * 只看非 draft、tag 符合 `-force.N` 的 Release；普通版本不会进入这里。
 */
export function evaluateForceReleases(releases, currentVersion, profileName) {
  if (!Array.isArray(releases)) {
    throw forceError('GitHub Releases 返回了无法识别的数据', 502, 'invalid-response');
  }
  const current = String(currentVersion ?? '').trim();
  let best = null;
  for (const release of releases) {
    if (!release || typeof release !== 'object' || release.draft === true) continue;
    const parsed = parseForceTag(release.tag_name);
    if (!parsed) continue;
    if (compareVersions(parsed.version, current) <= 0) continue;
    if (!best || compareVersions(parsed.version, best.version) > 0) best = { ...parsed, release };
  }
  if (!best) {
    return {
      current,
      available: false,
      latest: null,
      releaseUrl: SELF_RELEASES_URL,
      releaseName: null,
      publishedAt: null,
      assetName: null,
      assetUrl: null,
      installCommand: null,
    };
  }
  const version = best.version;
  const release = best.release;
  const assetName = assetNameFor(version);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((item) => item && item.name === assetName);
  const rawAssetUrl = typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : null;
  const installCommand = buildInstallCommand({
    assetUrl: rawAssetUrl,
    assetName,
    profileName,
  });
  const prefix = `https://github.com/${SELF_REPO}/`;
  const releaseUrl =
    typeof release.html_url === 'string' && release.html_url.startsWith(prefix)
      ? release.html_url
      : SELF_RELEASES_URL;
  return {
    current,
    available: true,
    latest: version,
    releaseUrl,
    releaseName:
      typeof release.name === 'string' && release.name.trim() ? release.name.trim() : `v${version}`,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    assetName,
    assetUrl: installCommand ? rawAssetUrl : null,
    installCommand,
  };
}

/** 拉取 Releases 列表（强制通道专用，不复用普通更新的 `/releases/latest`）。 */
export async function fetchReleases({
  fetchImpl = globalThis.fetch,
  url = SELF_RELEASES_API_URL,
  timeoutMs = 12_000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw forceError('当前环境不支持网络请求', 502, 'network');
  }
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-plugin-custodian',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw forceError(
      timeout ? '连接 GitHub 超时，请检查网络或代理' : '无法连接 GitHub，请检查网络或代理',
      502,
      timeout ? 'timeout' : 'network',
    );
  }
  if (!response.ok) {
    if (response.status === 429 || response.status === 403) {
      throw forceError('GitHub API 请求受限或已达限额，请稍后再试', 502, 'rate-limited');
    }
    throw forceError(`GitHub Releases 返回 HTTP ${response.status}`, 502, 'http');
  }
  try {
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error('bad json');
    return data;
  } catch {
    throw forceError('GitHub Releases 返回了无法识别的数据', 502, 'invalid-response');
  }
}

// ── 密钥、MAC 与文件基础 ───────────────────────────────────────────────────
function hmac(key, text) {
  return createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function signBody(key, data) {
  const body = { ...data };
  delete body.mac;
  return hmac(key, canonical(body));
}

function withMac(key, data) {
  const body = { ...data };
  delete body.mac;
  return { ...body, mac: signBody(key, body) };
}

function validMac(key, data) {
  if (!data || typeof data !== 'object' || typeof data.mac !== 'string' || !HEX64_RE.test(data.mac)) {
    return false;
  }
  const expected = signBody(key, data);
  try {
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(data.mac, 'hex'));
  } catch {
    return false;
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function readJsonFile(path) {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return null;
    const value = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function writeJsonFile(path, value) {
  await mkdir(dataDir(), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(value), 'utf8');
  await rm(path, { force: true });
  await rename(temp, path);
}

async function readBytes(path) {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return null;
    const buf = await readFile(path);
    return { buf, st, hash: sha256(buf), mtimeMs: Math.round(st.mtimeMs), size: st.size };
  } catch {
    return null;
  }
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function tokenPath(token) {
  if (!TOKEN_RE.test(String(token ?? ''))) throw forceError('令牌格式非法', 500, 'token-invalid');
  return join(dataDir(), token);
}

async function loadKeyFile() {
  try {
    const key = await readFile(forceKeyPath());
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

async function ensureKeyFile() {
  const existing = await loadKeyFile();
  if (existing) return existing;
  if (await pathExists(forceKeyPath())) throw forceError('本机校验密钥损坏', 423, 'force-corrupt');
  await mkdir(dataDir(), { recursive: true });
  const fresh = randomBytes(32);
  await writeFile(forceKeyPath(), fresh, { mode: 0o600 });
  return fresh;
}

// ── NTP ────────────────────────────────────────────────────────────────────
/**
 * 解析 NTP 响应。校验 mode=4、LI≠3、stratum 合法，并比对 originate（响应中的
 * 客户端发送时间）与请求包，降低伪造包与串包的概率。
 */
export function parseNtpResponse(buffer, requestTransmit = null) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 48) return null;
  const first = buffer[0];
  const li = first >> 6;
  const mode = first & 0x07;
  const stratum = buffer[1];
  if (mode !== 4 || li === 3 || stratum < 1 || stratum > 15) return null;
  if (requestTransmit) {
    if (requestTransmit.length !== 8) return null;
    if (!buffer.subarray(24, 32).equals(requestTransmit)) return null;
  }
  const seconds = buffer.readUInt32BE(40);
  const fraction = buffer.readUInt32BE(44);
  if (!seconds) return null;
  const ms = (seconds - NTP_EPOCH_OFFSET) * 1000 + Math.floor((fraction * 1000) / 0x100000000);
  if (!Number.isFinite(ms) || ms < 1577836800000 || ms > 4102444800000) return null;
  return ms;
}

/** 向 NTP 服务器发一次 UDP 请求，返回服务端 transmit 对应的时间戳（Unix ms）。 */
export function queryNtp({ host = NTP_HOST, port = 123, timeoutMs = 2500 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* 已关闭 */
      }
      if (error) reject(error);
      else resolve(value);
    };
    const request = Buffer.alloc(48);
    request[0] = 0x1b;
    const localMs = Date.now();
    request.writeUInt32BE((Math.floor(localMs / 1000) + NTP_EPOCH_OFFSET) >>> 0, 40);
    request.writeUInt32BE(Math.floor(((localMs % 1000) * 0x100000000) / 1000) >>> 0, 44);
    const transmit = Buffer.from(request.subarray(40, 48));
    timer = setTimeout(
      () => finish(forceError('NTP 请求超时', 503, 'ntp-timeout')),
      timeoutMs,
    );
    socket.once('error', (error) =>
      finish(forceError(`NTP 请求失败：${error.message}`, 503, 'ntp-error')),
    );
    socket.on('message', (message) => {
      const at = parseNtpResponse(message, transmit);
      if (at !== null) finish(null, at);
    });
    socket.send(request, port, host, (error) => {
      if (error) finish(forceError(`NTP 请求失败：${error.message}`, 503, 'ntp-error'));
    });
  });
}

/**
 * 多次采样取中位数。至少要有 2 个有效样本，且最大最小差不超过 3 秒；
 * 否则直接失败，不用系统时间兜底。
 */
export async function sampleTrustedTime({
  query = queryNtp,
  samples = 3,
  spreadMs = 3000,
  staggerMs = 120,
} = {}) {
  const jobs = [];
  for (let index = 0; index < samples; index += 1) {
    jobs.push(
      (async () => {
        if (index > 0) await sleep(index * staggerMs);
        return query();
      })(),
    );
  }
  const settled = await Promise.allSettled(jobs);
  const valid = settled
    .filter((item) => item.status === 'fulfilled' && Number.isFinite(item.value))
    .map((item) => Number(item.value))
    .sort((left, right) => left - right);
  if (valid.length < 2) {
    throw forceError('无法从 NTP 获取可信时间，请检查网络后重试', 503, 'ntp-unavailable');
  }
  if (valid[valid.length - 1] - valid[0] > spreadMs) {
    throw forceError('NTP 时间校验异常，请稍后重试', 503, 'ntp-inconsistent');
  }
  return valid[Math.floor(valid.length / 2)];
}

// ── 令牌 ───────────────────────────────────────────────────────────────────
/**
 * 令牌 = Argon2id(AES-256-GCM(key, nonce, aad, purpose|epochSeconds), salt) 的小写 hex 前 20 位。
 * nonce 与 salt 都由 用途+时间 确定性派生，因此同一个时间点重复计算得到同一个令牌。
 */
export async function deriveEmergencyToken(
  key,
  purpose,
  epochSeconds,
  derive = deriveH2,
) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('令牌密钥无效');
  if (purpose !== 'start' && purpose !== 'deadline') throw new Error('令牌用途无效');
  const at = Math.floor(Number(epochSeconds));
  if (!Number.isFinite(at) || at <= 0) throw new Error('令牌时间无效');
  const aad = Buffer.from('dsh-plugin-custodian/force-token/v1', 'utf8');
  const nonce = createHash('sha256')
    .update(Buffer.concat([Buffer.from(`nonce|${purpose}|${at}|`, 'utf8'), key]))
    .digest()
    .subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const plain = Buffer.from(`dsh-plugin-custodian|${purpose}|${at}`, 'utf8');
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const salt = createHash('sha256')
    .update(`salt|${purpose}|${at}|v1`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  const h2 = await derive(encrypted.toString('hex'), salt);
  const token = String(h2 ?? '').toLowerCase().slice(0, 20);
  if (!TOKEN_RE.test(token)) throw new Error('令牌计算失败');
  return token;
}

// ── 强制更新服务 ───────────────────────────────────────────────────────────
export function createForceService({
  selfVersion,
  profileName = 'desktop',
  logger = null,
  fetchImpl = null,
  ntpQuery = queryNtp,
  deriveToken = deriveEmergencyToken,
  checkThrottleMs = FORCE_CHECK_THROTTLE_MS,
  monitorIntervalMs = FORCE_MONITOR_INTERVAL_MS,
  challengeWaitMs = EMERGENCY_CHALLENGE_MS,
} = {}) {
  const state = {
    force: false,
    forceVersion: '',
    installCommand: null,
    assetName: null,
    releaseUrl: SELF_RELEASES_URL,
    releaseName: null,
    publishedAt: null,
    checkedAt: 0,
    tampered: false,
    emergencyActive: false,
    emergencyReason: null,
    emergencyRemainingMs: 0,
    error: null,
    errorCode: null,
  };
  let key = null;
  let forceStartToken = '0';
  let forceDeadlineToken = '0';
  let emergencyRecord = null;
  let snapshot = null;
  let deadlineMonoNs = 0n;
  let monitorTimer = null;
  let monitorBusy = false;
  let challenges = new Map();
  let checking = null;
  let readyPromise = null;
  let stopped = false;

  const log = (level, message) => {
    try {
      logger?.[level]?.('force', message);
    } catch {
      /* 日志失败不影响主流程 */
    }
  };

  function applyMeta(evaluated) {
    state.installCommand = evaluated.installCommand ?? null;
    state.assetName = evaluated.assetName ?? null;
    state.releaseUrl = evaluated.releaseUrl || SELF_RELEASES_URL;
    state.releaseName = evaluated.releaseName ?? null;
    state.publishedAt = evaluated.publishedAt ?? null;
  }

  function stopMonitor() {
    if (monitorTimer) clearInterval(monitorTimer);
    monitorTimer = null;
  }

  function expireEmergency(reason = 'expired') {
    if (!state.emergencyActive && state.emergencyReason === reason) return;
    state.emergencyActive = false;
    state.emergencyReason = reason;
    state.emergencyRemainingMs = 0;
    deadlineMonoNs = 0n;
    snapshot = null;
    stopMonitor();
    log('warn', `紧急使用结束（${reason}）`);
  }

  function publicState() {
    if (state.emergencyActive) {
      const remaining = Number((deadlineMonoNs - process.hrtime.bigint()) / 1_000_000n);
      if (remaining <= 0) expireEmergency('expired');
      else state.emergencyRemainingMs = remaining;
    }
    if (!state.emergencyActive) state.emergencyRemainingMs = 0;
    return {
      force: state.force ? 1 : 0,
      forceVersion: state.forceVersion || '',
      current: selfVersion,
      lock: Boolean(state.force && !state.emergencyActive),
      emergencyActive: Boolean(state.emergencyActive),
      emergencyUsed: forceStartToken !== '0',
      emergencyRemainingMs: state.emergencyRemainingMs || 0,
      emergencyDeadlineAtNtp: emergencyRecord?.deadlineAtNtp ?? 0,
      emergencyReason: state.emergencyReason ?? null,
      tampered: state.tampered ? 1 : 0,
      checkedAt: state.checkedAt || 0,
      installCommand: state.installCommand ?? null,
      assetName: state.assetName ?? null,
      releaseUrl: state.releaseUrl || SELF_RELEASES_URL,
      releaseName: state.releaseName ?? null,
      publishedAt: state.publishedAt ?? null,
      error: state.error ?? null,
      code: state.errorCode ?? null,
    };
  }

  function tokensUsed() {
    return forceStartToken !== '0';
  }

  async function persistForce() {
    const currentKey = await ensureKeyFile();
    key = currentKey;
    const body = {
      schemaVersion: 1,
      force: state.force ? 1 : 0,
      forceVersion: state.force ? state.forceVersion || '' : '',
      // 未进入强制状态时一律归零；强制状态保留当前令牌（含已失效的令牌，防止再次申请）
      emergencyStartToken: state.force ? forceStartToken : '0',
      emergencyDeadlineToken: state.force ? forceDeadlineToken : '0',
      emergencyDeadlineAtNtp: state.force ? emergencyRecord?.deadlineAtNtp ?? 0 : 0,
      tampered: state.tampered ? 1 : 0,
      checkedAt: state.checkedAt || 0,
      installCommand: state.installCommand ?? null,
      assetName: state.assetName ?? null,
      releaseUrl: state.releaseUrl || SELF_RELEASES_URL,
      releaseName: state.releaseName ?? null,
      publishedAt: state.publishedAt ?? null,
    };
    await writeJsonFile(forceUpdatePath(), withMac(currentKey, body));
  }

  async function cleanup() {
    stopMonitor();
    const oldToken = forceStartToken;
    state.force = false;
    state.forceVersion = '';
    state.installCommand = null;
    state.assetName = null;
    state.releaseName = null;
    state.publishedAt = null;
    state.releaseUrl = SELF_RELEASES_URL;
    state.checkedAt = 0;
    state.tampered = false;
    state.emergencyActive = false;
    state.emergencyReason = null;
    state.emergencyRemainingMs = 0;
    state.error = null;
    state.errorCode = null;
    forceStartToken = '0';
    forceDeadlineToken = '0';
    emergencyRecord = null;
    snapshot = null;
    deadlineMonoNs = 0n;
    challenges = new Map();
    await rm(forceUpdatePath(), { force: true });
    await rm(emergencyPath(), { force: true });
    await rm(forceVerifyDir(), { recursive: true, force: true });
    if (oldToken !== '0' && TOKEN_RE.test(oldToken)) {
      await rm(tokenPath(oldToken), { force: true });
    }
    await rm(forceKeyPath(), { force: true });
    key = null;
    log('info', '强制更新已完成，校验与紧急使用记录已清理');
  }

  async function verifySnapshot(current, checkMtime = true) {
    if (!current) return false;
    const directory = forceVerifyDir();
    let names;
    try {
      names = (await readdir(directory)).sort();
    } catch {
      return false;
    }
    if (names.length !== VERIFY_FILES.length) return false;
    if (!VERIFY_FILES_SORTED.every((name, index) => names[index] === name)) return false;

    const files = {};
    for (const name of VERIFY_FILES) {
      const got = await readBytes(join(directory, name));
      if (!got) return false;
      if (got.hash !== current.hashes[name]) return false;
      if (checkMtime && got.mtimeMs !== current.mtimes[name]) return false;
      files[name] = got;
    }

    let origin;
    try {
      origin = JSON.parse(files['origin.json'].buf.toString('utf8'));
    } catch {
      return false;
    }
    if (!validMac(current.key, origin)) return false;
    if (origin.activated !== 1 || origin.sessionId !== current.sessionId) return false;
    if (origin.startToken !== current.tokens.start || origin.deadlineToken !== current.tokens.deadline) {
      return false;
    }
    if (origin.startedAtNtp !== current.startedAtNtp || origin.deadlineAtNtp !== current.deadlineAtNtp) {
      return false;
    }
    if (origin.forceVersion !== current.forceVersion) return false;
    if (origin.tokenName !== current.tokens.start || origin.tokenSize !== 0) return false;

    let previous = files['origin.json'].hash;
    for (const stage of ['a', 'b', 'c', 'd']) {
      let item;
      try {
        item = JSON.parse(files[`${stage}.json`].buf.toString('utf8'));
      } catch {
        return false;
      }
      if (!validMac(current.key, item)) return false;
      if (item.stage !== stage || item.prev !== previous) return false;
      if (item.originHash !== files['origin.json'].hash) return false;
      if (stage === 'd') {
        if (!item.mtimes || typeof item.mtimes !== 'object') return false;
        for (const name of ['origin.json', 'a.json', 'b.json', 'c.json']) {
          if (item.mtimes[name] !== current.mtimes[name]) return false;
        }
      }
      previous = files[`${stage}.json`].hash;
    }

    const force = await readBytes(forceUpdatePath());
    const emergency = await readBytes(emergencyPath());
    const tokenFile = await readBytes(tokenPath(current.tokens.start));
    if (!force || !emergency || !tokenFile) return false;
    if (force.hash !== current.core.forceHash || emergency.hash !== current.core.emergencyHash) {
      return false;
    }
    if (tokenFile.size !== 0 || tokenFile.mtimeMs !== current.core.tokenMtimeMs) return false;
    if (origin.forceMtimeMs !== current.core.forceMtimeMs) return false;
    if (origin.emergencyMtimeMs !== current.core.emergencyMtimeMs) return false;
    if (origin.tokenMtimeMs !== current.core.tokenMtimeMs) return false;
    if (checkMtime) {
      if (force.mtimeMs !== current.core.forceMtimeMs) return false;
      if (emergency.mtimeMs !== current.core.emergencyMtimeMs) return false;
    }

    let forceData;
    let emergencyData;
    try {
      forceData = JSON.parse(force.buf.toString('utf8'));
      emergencyData = JSON.parse(emergency.buf.toString('utf8'));
    } catch {
      return false;
    }
    if (!validMac(current.key, forceData) || !validMac(current.key, emergencyData)) return false;
    if (forceData.force !== 1 || forceData.tampered !== 0) return false;
    if (forceData.forceVersion !== current.forceVersion) return false;
    if (forceData.emergencyStartToken !== current.tokens.start) return false;
    if (forceData.emergencyDeadlineToken !== current.tokens.deadline) return false;
    if (
      emergencyData.active !== 1 ||
      emergencyData.startToken !== current.tokens.start ||
      emergencyData.deadlineToken !== current.tokens.deadline ||
      emergencyData.startedAtNtp !== current.startedAtNtp ||
      emergencyData.deadlineAtNtp !== current.deadlineAtNtp
    ) {
      return false;
    }
    if (emergencyData.deadlineAtNtp - emergencyData.startedAtNtp !== EMERGENCY_DURATION_MS) {
      return false;
    }
    return true;
  }

  /** 重启后从 origin 与链文件重建期望快照；任一环不成立返回 null。 */
  async function loadSnapshotFromDisk() {
    const keyNow = await loadKeyFile();
    if (!keyNow) return null;
    const directory = forceVerifyDir();
    let names;
    try {
      names = (await readdir(directory)).sort();
    } catch {
      return null;
    }
    if (names.length !== VERIFY_FILES.length) return null;
    if (!VERIFY_FILES_SORTED.every((name, index) => names[index] === name)) return null;

    const files = {};
    for (const name of VERIFY_FILES) {
      const got = await readBytes(join(directory, name));
      if (!got) return null;
      files[name] = got;
    }
    let origin;
    try {
      origin = JSON.parse(files['origin.json'].buf.toString('utf8'));
    } catch {
      return null;
    }
    if (!validMac(keyNow, origin)) return null;
    if (
      origin.schemaVersion !== 1 ||
      origin.activated !== 1 ||
      typeof origin.sessionId !== 'string' ||
      !TOKEN_RE.test(String(origin.startToken ?? '')) ||
      !TOKEN_RE.test(String(origin.deadlineToken ?? ''))
    ) {
      return null;
    }
    if (origin.startToken === origin.deadlineToken) return null;
    if (!Number.isFinite(origin.startedAtNtp) || !Number.isFinite(origin.deadlineAtNtp)) return null;
    if (origin.deadlineAtNtp - origin.startedAtNtp !== EMERGENCY_DURATION_MS) return null;
    if (origin.tokenName !== origin.startToken || origin.tokenSize !== 0) return null;

    let previous = files['origin.json'].hash;
    let lastItem = null;
    for (const stage of ['a', 'b', 'c', 'd']) {
      let item;
      try {
        item = JSON.parse(files[`${stage}.json`].buf.toString('utf8'));
      } catch {
        return null;
      }
      if (!validMac(keyNow, item)) return null;
      if (item.stage !== stage || item.prev !== previous) return null;
      if (item.originHash !== files['origin.json'].hash) return null;
      if (stage === 'd') {
        if (!item.mtimes || typeof item.mtimes !== 'object') return null;
        for (const name of ['origin.json', 'a.json', 'b.json', 'c.json']) {
          if (item.mtimes[name] !== files[name].mtimeMs) return null;
        }
        lastItem = item;
      }
      previous = files[`${stage}.json`].hash;
    }
    if (!lastItem) return null;

    return {
      key: keyNow,
      tokens: { start: origin.startToken, deadline: origin.deadlineToken },
      sessionId: origin.sessionId,
      startedAtNtp: origin.startedAtNtp,
      deadlineAtNtp: origin.deadlineAtNtp,
      forceVersion: String(origin.forceVersion ?? ''),
      hashes: Object.fromEntries(VERIFY_FILES.map((name) => [name, files[name].hash])),
      mtimes: Object.fromEntries(VERIFY_FILES.map((name) => [name, files[name].mtimeMs])),
      core: {
        forceHash: String(origin.forceHash ?? ''),
        emergencyHash: String(origin.emergencyHash ?? ''),
        forceMtimeMs: origin.forceMtimeMs,
        emergencyMtimeMs: origin.emergencyMtimeMs,
        tokenMtimeMs: origin.tokenMtimeMs,
      },
    };
  }

  /** 写入 origin → a → b → c → d 校验文件并建立内存期望快照。 */
  async function createSnapshot() {
    const directory = forceVerifyDir();
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });

    const force = await readBytes(forceUpdatePath());
    const emergency = await readBytes(emergencyPath());
    const tokenFile = await readBytes(tokenPath(forceStartToken));
    if (!force || !emergency || !tokenFile || tokenFile.size !== 0) {
      throw forceError('无法建立紧急使用校验', 500, 'force-seal');
    }
    const origin = withMac(key, {
      schemaVersion: 1,
      sessionId: randomUUID(),
      activated: 1,
      startToken: forceStartToken,
      deadlineToken: forceDeadlineToken,
      startedAtNtp: emergencyRecord.startedAtNtp,
      deadlineAtNtp: emergencyRecord.deadlineAtNtp,
      forceVersion: state.forceVersion,
      forceHash: force.hash,
      forceMtimeMs: force.mtimeMs,
      emergencyHash: emergency.hash,
      emergencyMtimeMs: emergency.mtimeMs,
      tokenName: forceStartToken,
      tokenSize: 0,
      tokenMtimeMs: tokenFile.mtimeMs,
      createdAt: Date.now(),
    });
    const originText = JSON.stringify(origin);
    await writeFile(join(directory, 'origin.json'), originText, 'utf8');
    const originHash = sha256(Buffer.from(originText, 'utf8'));

    const hashes = { 'origin.json': originHash };
    let previous = originHash;
    for (const stage of ['a', 'b', 'c']) {
      const record = withMac(key, {
        schemaVersion: 1,
        stage,
        prev: previous,
        originHash,
      });
      const text = JSON.stringify(record);
      await writeFile(join(directory, `${stage}.json`), text, 'utf8');
      hashes[`${stage}.json`] = sha256(Buffer.from(text, 'utf8'));
      previous = hashes[`${stage}.json`];
    }
    const mtimes = {};
    for (const name of ['origin.json', 'a.json', 'b.json', 'c.json']) {
      const st = await lstat(join(directory, name));
      mtimes[name] = Math.round(st.mtimeMs);
    }
    const last = withMac(key, {
      schemaVersion: 1,
      stage: 'd',
      prev: previous,
      originHash,
      mtimes,
    });
    const lastText = JSON.stringify(last);
    await writeFile(join(directory, 'd.json'), lastText, 'utf8');
    hashes['d.json'] = sha256(Buffer.from(lastText, 'utf8'));
    const lastStat = await lstat(join(directory, 'd.json'));

    const built = {
      key,
      tokens: { start: forceStartToken, deadline: forceDeadlineToken },
      sessionId: origin.sessionId,
      startedAtNtp: origin.startedAtNtp,
      deadlineAtNtp: origin.deadlineAtNtp,
      forceVersion: state.forceVersion,
      hashes,
      mtimes: { ...mtimes, 'd.json': Math.round(lastStat.mtimeMs) },
      core: {
        forceHash: origin.forceHash,
        emergencyHash: origin.emergencyHash,
        forceMtimeMs: origin.forceMtimeMs,
        emergencyMtimeMs: origin.emergencyMtimeMs,
        tokenMtimeMs: origin.tokenMtimeMs,
      },
    };
    if (!(await verifySnapshot(built, true))) {
      throw forceError('无法建立紧急使用校验', 500, 'force-seal');
    }
    return built;
  }

  async function markTampered() {
    const wasActive = state.emergencyActive;
    state.tampered = true;
    state.emergencyActive = false;
    state.emergencyReason = 'tampered';
    state.emergencyRemainingMs = 0;
    deadlineMonoNs = 0n;
    snapshot = null;
    stopMonitor();
    challenges = new Map();
    log('warn', wasActive ? '紧急使用校验失败，已立即锁定' : '强制更新记录校验失败，已锁定');
    try {
      if (key) await persistForce();
    } catch {
      /* 内存中仍保持锁定 */
    }
  }

  function startMonitor() {
    stopMonitor();
    if (stopped) return;
    monitorTimer = setInterval(() => {
      void monitorTick();
    }, monitorIntervalMs);
    monitorTimer.unref?.();
  }

  async function monitorTick() {
    if (monitorBusy || !snapshot || !state.emergencyActive || stopped) return;
    monitorBusy = true;
    try {
      if (process.hrtime.bigint() >= deadlineMonoNs) {
        expireEmergency('expired');
        return;
      }
      const ok = await verifySnapshot(snapshot, true);
      if (!ok) await markTampered();
    } catch {
      await markTampered();
    } finally {
      monitorBusy = false;
    }
  }

  async function resumeEmergency() {
    if (forceStartToken === '0' || forceDeadlineToken === '0') return;
    if (!TOKEN_RE.test(forceStartToken) || !TOKEN_RE.test(forceDeadlineToken)) {
      await markTampered();
      return;
    }
    const emergencyData = await readJsonFile(emergencyPath());
    const keyNow = await loadKeyFile();
    if (!emergencyData || !keyNow || !validMac(keyNow, emergencyData)) {
      await markTampered();
      return;
    }
    if (
      emergencyData.schemaVersion !== 1 ||
      emergencyData.active !== 1 ||
      emergencyData.startToken !== forceStartToken ||
      emergencyData.deadlineToken !== forceDeadlineToken ||
      !Number.isFinite(emergencyData.startedAtNtp) ||
      !Number.isFinite(emergencyData.deadlineAtNtp) ||
      emergencyData.deadlineAtNtp - emergencyData.startedAtNtp !== EMERGENCY_DURATION_MS
    ) {
      await markTampered();
      return;
    }
    const built = await loadSnapshotFromDisk();
    if (!built) {
      await markTampered();
      return;
    }
    if (
      built.forceVersion !== state.forceVersion ||
      built.tokens.start !== forceStartToken ||
      built.tokens.deadline !== forceDeadlineToken ||
      !(await verifySnapshot(built, true))
    ) {
      await markTampered();
      return;
    }
    emergencyRecord = emergencyData;
    let nowMs;
    try {
      nowMs = await sampleTrustedTime({ query: ntpQuery });
    } catch (error) {
      // 重启后无法确认时间剩余：保持强制锁定，不授予紧急使用
      state.emergencyActive = false;
      state.emergencyReason = 'ntp-unavailable';
      state.error = error.message;
      state.errorCode = error.code ?? 'ntp-unavailable';
      log('warn', `重启恢复紧急使用失败：${error.message}`);
      return;
    }
    const remaining = emergencyData.deadlineAtNtp - nowMs;
    if (remaining <= 0) {
      state.emergencyActive = false;
      state.emergencyReason = 'expired';
      log('info', '重启时紧急使用已到期');
      return;
    }
    if (remaining > EMERGENCY_DURATION_MS) {
      await markTampered();
      return;
    }
    snapshot = built;
    state.emergencyActive = true;
    state.emergencyReason = null;
    state.error = null;
    state.errorCode = null;
    deadlineMonoNs = process.hrtime.bigint() + BigInt(Math.floor(remaining)) * 1_000_000n;
    startMonitor();
    log('info', '紧急使用已恢复');
  }

  async function initialize() {
    const exists = await pathExists(forceUpdatePath());
    const keyNow = await loadKeyFile();
    if (!exists) {
      if ((await pathExists(emergencyPath())) || (await pathExists(forceVerifyDir()))) {
        state.force = true;
        state.tampered = true;
        state.emergencyReason = 'tampered';
      }
      return;
    }
    if (!keyNow) {
      state.force = true;
      state.tampered = true;
      state.emergencyReason = 'tampered';
      return;
    }
    const data = await readJsonFile(forceUpdatePath());
    if (!data || !validMac(keyNow, data)) {
      state.force = true;
      state.tampered = true;
      state.emergencyReason = 'tampered';
      return;
    }
    key = keyNow;
    state.checkedAt = Number.isFinite(data.checkedAt) ? data.checkedAt : 0;
    applyMeta({
      installCommand: data.installCommand,
      assetName: data.assetName,
      releaseUrl: data.releaseUrl,
      releaseName: data.releaseName,
      publishedAt: data.publishedAt,
    });
    forceStartToken =
      typeof data.emergencyStartToken === 'string' ? data.emergencyStartToken : '0';
    forceDeadlineToken =
      typeof data.emergencyDeadlineToken === 'string' ? data.emergencyDeadlineToken : '0';
    // 只要运行版本已经达到强制版本，就先清理全部校验痕迹（即使此前被标记篡改），
    // 这是唯一能解除锁定的路径。
    if (
      data.force === 1 &&
      typeof data.forceVersion === 'string' &&
      parseForceTag(`v${data.forceVersion}`) !== null &&
      compareVersions(selfVersion, data.forceVersion) >= 0
    ) {
      await cleanup();
      return;
    }
    if (data.tampered === 1) {
      state.force = true;
      state.tampered = true;
      state.forceVersion = typeof data.forceVersion === 'string' ? data.forceVersion : '';
      state.emergencyReason = 'tampered';
      forceStartToken =
        typeof data.emergencyStartToken === 'string' && data.emergencyStartToken === '0'
          ? '0'
          : typeof data.emergencyStartToken === 'string' && TOKEN_RE.test(data.emergencyStartToken)
            ? data.emergencyStartToken
            : '0';
      forceDeadlineToken =
        typeof data.emergencyDeadlineToken === 'string' && TOKEN_RE.test(data.emergencyDeadlineToken)
          ? data.emergencyDeadlineToken
          : '0';
      return;
    }
    if (data.force !== 1) {
      if ((await pathExists(emergencyPath())) || (await pathExists(forceVerifyDir()))) {
        state.force = true;
        state.tampered = true;
        state.emergencyReason = 'tampered';
      }
      return;
    }
    // 强制状态本身必须自洽
    if (
      typeof data.forceVersion !== 'string' ||
      parseForceTag(`v${data.forceVersion}`) === null ||
      !(data.emergencyStartToken === '0' || TOKEN_RE.test(String(data.emergencyStartToken ?? ''))) ||
      !(data.emergencyDeadlineToken === '0' || TOKEN_RE.test(String(data.emergencyDeadlineToken ?? '')))
    ) {
      state.force = true;
      state.tampered = true;
      state.forceVersion = typeof data.forceVersion === 'string' ? data.forceVersion : '';
      state.emergencyReason = 'tampered';
      return;
    }
    if ((data.emergencyStartToken === '0') !== (data.emergencyDeadlineToken === '0')) {
      state.force = true;
      state.tampered = true;
      state.forceVersion = data.forceVersion;
      state.emergencyReason = 'tampered';
      return;
    }
    state.force = true;
    state.forceVersion = data.forceVersion;
    forceStartToken = data.emergencyStartToken;
    forceDeadlineToken = data.emergencyDeadlineToken;
    if (compareVersions(selfVersion, state.forceVersion) >= 0) {
      await cleanup();
      return;
    }
    if (tokensUsed()) await resumeEmergency();
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = initialize().catch((error) => {
        log('warn', `读取强制更新状态失败：${error.message}`);
        state.force = true;
        state.tampered = true;
        state.emergencyActive = false;
        state.emergencyReason = 'tampered';
      });
    }
    return readyPromise;
  }

  function start() {
    stopped = false;
    void ready();
    return () => {
      stopped = true;
      stopMonitor();
    };
  }

  function stop() {
    stopped = true;
    stopMonitor();
    readyPromise = null;
  }

  /** 进入插件管理器时调用；服务端节流，避免频繁请求 GitHub API。 */
  async function check({ force = false } = {}) {
    await ready();
    if (checking) return checking;
    if (state.tampered) return publicState();
    if (state.force && state.forceVersion && compareVersions(selfVersion, state.forceVersion) >= 0) {
      await cleanup();
      return publicState();
    }
    // 紧急使用期间绝不改写任何参与校验的文件
    if (state.emergencyActive) return publicState();
    const now = Date.now();
    if (!force && state.checkedAt && now - state.checkedAt < checkThrottleMs) {
      return publicState();
    }
    checking = (async () => {
      try {
        const releases = await fetchReleases({ fetchImpl: fetchImpl ?? globalThis.fetch });
        const evaluated = evaluateForceReleases(releases, selfVersion, profileName);
        state.checkedAt = Date.now();
        state.error = null;
        state.errorCode = null;
        if (evaluated.available) {
          const alreadyForced = state.force;
          state.force = true;
          state.forceVersion = evaluated.latest;
          state.tampered = false;
          applyMeta(evaluated);
          if (!alreadyForced) {
            forceStartToken = '0';
            forceDeadlineToken = '0';
            emergencyRecord = null;
            state.emergencyActive = false;
            state.emergencyReason = null;
          }
          if (!(tokensUsed() && !state.emergencyActive)) await persistForce();
          log('warn', `检测到强制更新 ${evaluated.latest}`);
        } else if (!state.force) {
          state.force = false;
          state.forceVersion = '';
          forceStartToken = '0';
          forceDeadlineToken = '0';
          await persistForce();
        } else {
          // 已经处于强制状态但远端没查到：保持锁定，不自行解除
          if (!(tokensUsed() && !state.emergencyActive)) await persistForce();
        }
      } catch (error) {
        state.error = error.message;
        state.errorCode = error.code ?? 'error';
        log('warn', `强制更新检查失败：${error.message}`);
      }
      return publicState();
    })().finally(() => {
      checking = null;
    });
    return checking;
  }

  async function challenge() {
    await ready();
    if (!state.force) throw forceError('当前没有强制更新', 409, 'no-force');
    if (state.tampered) throw forceError('校验异常，紧急使用不可用，请完成更新', 423, 'force-tampered');
    if (state.emergencyActive) throw forceError('紧急使用进行中', 409, 'emergency-active');
    if (tokensUsed()) throw forceError('紧急使用时间已结束，请完成更新', 409, 'emergency-used');
    const nowMono = process.hrtime.bigint();
    for (const [id, item] of challenges) {
      if (Number(nowMono - item.startedNs) / 1_000_000 > 10 * 60 * 1000) challenges.delete(id);
    }
    const challengeId = randomUUID();
    challenges.set(challengeId, { startedNs: nowMono, used: false });
    return { challengeId, waitMs: challengeWaitMs };
  }

  async function startEmergency({ challengeId } = {}) {
    await ready();
    if (!state.force) throw forceError('当前没有强制更新', 409, 'no-force');
    if (state.tampered) throw forceError('校验异常，紧急使用不可用，请完成更新', 423, 'force-tampered');
    if (state.emergencyActive) throw forceError('紧急使用进行中', 409, 'emergency-active');
    if (tokensUsed()) throw forceError('紧急使用时间已结束，请完成更新', 409, 'emergency-used');
    const item = challenges.get(String(challengeId ?? ''));
    if (!item || item.used) throw forceError('确认已失效，请重新申请', 409, 'challenge-invalid');
    const elapsed = Number(process.hrtime.bigint() - item.startedNs) / 1_000_000;
    if (elapsed < challengeWaitMs) {
      const wait = Math.ceil((challengeWaitMs - elapsed) / 1000);
      throw forceError(`请等待 ${wait} 秒后再确认`, 400, 'challenge-wait');
    }
    item.used = true;
    challenges.delete(String(challengeId));

    let nowMs;
    try {
      nowMs = await sampleTrustedTime({ query: ntpQuery });
    } catch (error) {
      state.error = error.message;
      state.errorCode = error.code ?? 'ntp-unavailable';
      throw forceError(error.message, 503, error.code ?? 'ntp-unavailable');
    }

    try {
      const currentKey = await ensureKeyFile();
      key = currentKey;
      const startSeconds = Math.floor(nowMs / 1000);
      const deadlineSeconds = startSeconds + Math.floor(EMERGENCY_DURATION_MS / 1000);
      const startToken = await deriveToken(currentKey, 'start', startSeconds);
      const deadlineToken = await deriveToken(currentKey, 'deadline', deadlineSeconds);
      if (!TOKEN_RE.test(startToken) || !TOKEN_RE.test(deadlineToken) || startToken === deadlineToken) {
        throw forceError('生成紧急使用令牌失败', 500, 'token-invalid');
      }
      const previousToken = forceStartToken;
      forceStartToken = startToken;
      forceDeadlineToken = deadlineToken;
      const startedAtNtp = startSeconds * 1000;
      const deadlineAtNtp = deadlineSeconds * 1000;
      emergencyRecord = {
        schemaVersion: 1,
        active: 1,
        startedAtNtp,
        deadlineAtNtp,
        startToken,
        deadlineToken,
      };
      state.force = true;
      state.tampered = false;
      state.emergencyActive = false;
      state.emergencyReason = null;
      state.error = null;
      state.errorCode = null;

      // 先清掉旧的校验目录与旧令牌文件（如果存在）
      await rm(forceVerifyDir(), { recursive: true, force: true });
      if (previousToken !== '0' && TOKEN_RE.test(previousToken)) {
        await rm(tokenPath(previousToken), { force: true });
      }
      await writeFile(tokenPath(startToken), Buffer.alloc(0));
      await persistForce();
      await writeJsonFile(emergencyPath(), withMac(currentKey, emergencyRecord));
      snapshot = await createSnapshot();

      state.emergencyActive = true;
      deadlineMonoNs = process.hrtime.bigint() + BigInt(Math.max(0, deadlineAtNtp - nowMs)) * 1_000_000n;
      startMonitor();
      log('info', '已授予 30 分钟紧急使用时间');
      return publicState();
    } catch (error) {
      // 激活中途失败：不留下“看起来可用”的紧急状态
      state.emergencyActive = false;
      snapshot = null;
      deadlineMonoNs = 0n;
      stopMonitor();
      if (error instanceof Error) throw error;
      throw forceError(String(error), 500, 'emergency-start-failed');
    }
  }

  return {
    start,
    stop,
    ready,
    state: async () => {
      await ready();
      return publicState();
    },
    isLocked: () => Boolean(state.force && !state.emergencyActive),
    check,
    challenge,
    startEmergency,
    // 测试辅助：直接跑一轮监控，不依赖真实定时器
    _tick: monitorTick,
    _peek: () => publicState(),
  };
}

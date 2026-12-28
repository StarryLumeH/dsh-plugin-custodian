/**
 * guard-worker.cjs —— 独立线程周期复核插件文件与状态签名。
 *
 * 只做三件事：读状态、按清单哈希插件文件、发现异常时写带 MAC 的锁定信号并通知主线程。
 * 不访问 DSH 文件，不修改插件文件。
 */
const { parentPort, workerData } = require('node:worker_threads');
const { createHash, createHmac, timingSafeEqual, randomBytes } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { lstat, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join, sep } = require('node:path');

const {
  pluginDir,
  workerTickMs = 30000,
  statePath,
  backupPath,
  keyPath,
  signalPath,
} = workerData;

const HEX64 = /^[0-9a-f]{64}$/;
let signaled = '';
let running = false;
let stopped = false;

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function validMac(key, data) {
  if (!data || typeof data !== 'object' || typeof data.mac !== 'string' || !HEX64.test(data.mac)) {
    return false;
  }
  const body = { ...data };
  delete body.mac;
  try {
    const expected = createHmac('sha256', key).update(canonical(body)).digest('hex');
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(data.mac, 'hex'));
  } catch {
    return false;
  }
}

function withMac(key, data) {
  const body = { ...data };
  delete body.mac;
  return { ...body, mac: createHmac('sha256', key).update(canonical(body)).digest('hex') };
}

function hashFile(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function readJson(path) {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return null;
    const value = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function safeJoin(rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || /[\\:*?"<>|]/.test(part))) {
    return null;
  }
  const full = join(pluginDir, ...parts);
  const prefix = pluginDir.endsWith(sep) ? pluginDir : pluginDir + sep;
  return full === pluginDir || full.startsWith(prefix) ? full : null;
}

async function readState(key) {
  const values = [];
  for (const path of [statePath, backupPath]) {
    const data = await readJson(path);
    if (validMac(key, data)) values.push(data);
  }
  if (!values.length) return null;
  values.sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0));
  return values[0];
}

async function writeSignal(key, reason) {
  if (signaled === reason) return;
  signaled = reason;
  try {
    const record = withMac(key, {
      schemaVersion: 1,
      reason,
      at: Date.now(),
      pid: process.pid,
    });
    const temp = `${signalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, JSON.stringify(record), 'utf8');
    await rm(signalPath, { force: true });
    await rename(temp, signalPath);
    parentPort.postMessage({ type: 'tamper', reason });
  } catch {
    /* 通知失败时继续由主线程的深度校验兜底 */
  }
}

async function tick() {
  if (running || stopped) return;
  running = true;
  try {
    let key;
    try {
      key = await readFile(keyPath);
    } catch {
      return;
    }
    if (!key || key.length !== 32) return;
    const state = await readState(key);
    if (!state) {
      await writeSignal(key, 'state-invalid');
      return;
    }
    if (state.lock === 1) {
      parentPort.postMessage({ type: 'heartbeat' });
      return;
    }
    const files = state.files && typeof state.files === 'object' ? state.files : {};
    for (const [rel, info] of Object.entries(files)) {
      const path = safeJoin(rel);
      if (!path || !info || typeof info.sha256 !== 'string') {
        await writeSignal(key, 'plugin-modified');
        return;
      }
      let st;
      try {
        st = await lstat(path);
      } catch {
        await writeSignal(key, 'plugin-modified');
        return;
      }
      if (!st.isFile()) {
        await writeSignal(key, 'plugin-modified');
        return;
      }
      const hash = await hashFile(path).catch(() => null);
      if (!hash || hash !== info.sha256) {
        await writeSignal(key, 'plugin-modified');
        return;
      }
    }
    signaled = '';
    parentPort.postMessage({ type: 'heartbeat' });
  } catch {
    /* 短暂 IO 错误不立即下结论，主线程深度校验兜底 */
  } finally {
    running = false;
  }
}

parentPort.on('message', (message) => {
  if (message && message.type === 'stop') {
    stopped = true;
    process.exit(0);
  }
});

const timer = setInterval(() => {
  void tick();
}, Math.max(50, Number(workerTickMs) || 30000));
void tick();

process.on('exit', () => {
  clearInterval(timer);
});

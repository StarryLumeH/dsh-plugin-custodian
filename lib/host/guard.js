/**
 * guard.js —— 插件自身与 DSH 安装文件的只读安全守护。
 *
 * 三层：
 *   · 入口/接口快速自检：只做 stat、状态 MAC、清单摘要检查，毫秒级；
 *   · 深度校验：完整哈希插件文件与 DSH 核心文件，异常时立即锁定；
 *   · Worker 周期互监：独立线程按清单复核插件文件，主线程检查 Worker 心跳。
 *
 * 恢复只走官方包：插件文件与发布清单一致，或 DSH 新版本/文件恢复一致时才能解除锁定。
 * 本模块对 DSH 只读，不写、不删 DSH 的任何文件。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  dataDir,
  guardKeyPath,
  guardStateBackupPath,
  guardStatePath,
  guardWorkerLockPath,
} from './paths.js';

const DEFAULT_WORKER_TICK_MS = 30_000;
const DEFAULT_DEEP_INTERVAL_MS = 60 * 60_000;
const DEFAULT_QUICK_THROTTLE_MS = 400;
const MAX_DSH_FILES = 240;
const MAX_DSH_HASH_BYTES = 8 * 1024 * 1024;

const SAFE_SEGMENT = /^[^/\\:*?"<>|]+$/;
const HEX64 = /^[0-9a-f]{64}$/;

function roundMtime(st) {
  return Math.round(st.mtimeMs);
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
  return createHmac('sha256', key).update(canonical(body)).digest('hex');
}

function withMac(key, data) {
  const body = { ...data };
  delete body.mac;
  return { ...body, mac: signBody(key, body) };
}

function validMac(key, data) {
  if (
    !data ||
    typeof data !== 'object' ||
    typeof data.mac !== 'string' ||
    !HEX64.test(data.mac) ||
    !key ||
    key.length !== 32
  ) {
    return false;
  }
  try {
    return timingSafeEqual(
      Buffer.from(signBody(key, data), 'hex'),
      Buffer.from(data.mac, 'hex'),
    );
  } catch {
    return false;
  }
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function hashFile(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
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

async function writeJsonAtomic(path, value) {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(value), 'utf8');
  await rm(path, { force: true });
  await rename(temp, path);
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function safeJoin(base, rel) {
  const parts = String(rel ?? '').split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || !SAFE_SEGMENT.test(part))) {
    return null;
  }
  const full = join(base, ...parts);
  const prefix = base.endsWith(sep) ? base : base + sep;
  return full === base || full.startsWith(prefix) ? full : null;
}

/**
 * 插件运行目录：guard.js 位于 lib/host，包根目录就是上两级。
 * 测试可通过 options.pluginDir 注入临时目录。
 */
async function defaultPluginDir() {
  try {
    return await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  } catch {
    return resolve(fileURLToPath(new URL('../../', import.meta.url)));
  }
}

/** 收集 DSH 安装基线；只读，不写 DSH。 */
async function collectDshBaseline(root, versionHint) {
  if (!root) return null;
  let st;
  try {
    st = await lstat(root);
  } catch {
    return null;
  }
  if (st.isFile()) {
    const rel = basename(root) || 'dsh-core';
    const small = st.size <= 4 * 1024 * 1024;
    let hash = null;
    if (small) {
      try {
        hash = await hashFile(root);
      } catch {
        hash = null;
      }
    }
    return {
      root,
      mode: 'file',
      version: versionHint ?? null,
      files: {
        [rel]: { size: st.size, mtimeMs: roundMtime(st), hash },
      },
    };
  }
  if (!st.isDirectory()) return null;

  let version = versionHint ?? null;
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) version = version ?? pkg.version;
  } catch {
    /* DSH 目录可能没有可读 package.json */
  }

  const files = {};
  const picked = [];
  let hashedBytes = 0;
  const walk = async (dir, prefix, depth) => {
    if (picked.length >= MAX_DSH_FILES || depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (picked.length >= MAX_DSH_FILES) break;
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.cache') continue;
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(abs, rel, depth + 1);
      } else if (entry.isFile()) {
        if (!/\.(?:js|cjs|mjs|json|yml|yaml)$/i.test(entry.name)) continue;
        picked.push({ abs, rel });
      }
    }
  };
  await walk(root, '', 0);

  for (const item of picked) {
    try {
      const info = await lstat(item.abs);
      if (!info.isFile()) continue;
      let hash = null;
      if (info.size <= 2 * 1024 * 1024 && hashedBytes + info.size <= MAX_DSH_HASH_BYTES) {
        hash = await hashFile(item.abs);
        hashedBytes += info.size;
      }
      files[item.rel] = { size: info.size, mtimeMs: roundMtime(info), hash };
    } catch {
      /* 单个文件读取失败不阻断其它文件 */
    }
  }
  return { root, mode: 'dir', version, files };
}

/** 只列出 DSH 目录下受监控的文件名，不读文件内容。 */
async function listDshPaths(root) {
  const out = [];
  const walk = async (dir, prefix, depth) => {
    if (out.length >= MAX_DSH_FILES || depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_DSH_FILES) break;
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.cache') continue;
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(abs, rel, depth + 1);
      else if (entry.isFile() && /\.(?:js|cjs|mjs|json|yml|yaml)$/i.test(entry.name)) out.push(rel);
    }
  };
  await walk(root, '', 0);
  return out;
}

export function createGuardService({
  selfVersion,
  pluginDir = null,
  dshVersion = () => null,
  dshRoot = undefined,
  logger = null,
  workerEnabled = true,
  workerTickMs = DEFAULT_WORKER_TICK_MS,
  deepIntervalMs = DEFAULT_DEEP_INTERVAL_MS,
  quickThrottleMs = DEFAULT_QUICK_THROTTLE_MS,
} = {}) {
  let packageDir = pluginDir;
  let manifest = null;
  let manifestHash = '';
  let key = null;
  let state = {
    schemaVersion: 1,
    version: selfVersion,
    manifestHash: '',
    files: {},
    dsh: null,
    lock: 0,
    reason: '',
    lockedAt: 0,
    lockedVersion: '',
    createdAt: 0,
    updatedAt: 0,
  };
  let readyPromise = null;
  let worker = null;
  let workerAlive = false;
  let lastWorkerBeat = 0;
  let started = false;
  let stopping = false;
  let lastQuickAt = 0;
  let lastDeepAt = 0;
  let deepRunning = false;
  let dshRootCache;
  let backgroundHashStarted = false;

  const log = (level, message) => {
    try {
      logger?.[level]?.('guard', message);
    } catch {
      /* 日志失败不影响守护流程 */
    }
  };

  function manifestPath() {
    return join(packageDir, 'lib', 'host', 'guard-manifest.json');
  }

  function resolveDshRoot() {
    if (dshRoot !== undefined) return dshRoot;
    if (dshRootCache !== undefined) return dshRootCache;
    const candidates = [];
    const fromEnv = process.env.DSH_PLUGIN_CUSTODIAN_DSH_ROOT;
    if (fromEnv && fromEnv.trim()) candidates.push(resolve(fromEnv.trim()));
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
      candidates.push(join(process.resourcesPath, 'app.asar'));
    }
    for (const key of ['DSH_INSTALL_DIR', 'DSH_APP_ROOT', 'DSH_ROOT']) {
      const value = process.env[key];
      if (value && value.trim()) {
        candidates.push(resolve(value.trim(), 'resources', 'app.asar'));
        candidates.push(resolve(value.trim(), 'app.asar'));
      }
    }
    try {
      const exeDir = dirname(process.execPath);
      candidates.push(join(exeDir, 'resources', 'app.asar'));
      candidates.push(join(exeDir, '..', 'resources', 'app.asar'));
    } catch {
      /* 忽略路径解析失败 */
    }
    try {
      let current = resolve(process.cwd());
      for (let depth = 0; depth < 5; depth += 1) {
        candidates.push(join(current, 'resources', 'app.asar'));
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    } catch {
      /* 忽略 cwd 探测失败 */
    }
    for (const arg of process.argv.slice(0, 6)) {
      if (typeof arg === 'string' && /app\.asar/i.test(arg)) {
        candidates.push(resolve(arg));
      }
    }
    dshRootCache = null;
    for (const candidate of candidates) {
      try {
        statSync(candidate);
        dshRootCache = candidate;
        break;
      } catch {
        /* 尝试下一个候选 */
      }
    }
    return dshRootCache;
  }

  async function loadKeyFile() {
    try {
      const value = await readFile(guardKeyPath());
      return value.length === 32 ? value : null;
    } catch {
      return null;
    }
  }

  async function ensureKey() {
    if (key && key.length === 32) return key;
    const existing = await loadKeyFile();
    if (existing) {
      key = existing;
      return key;
    }
    await mkdir(dataDir(), { recursive: true });
    const fresh = randomBytes(32);
    await writeFile(guardKeyPath(), fresh, { mode: 0o600 });
    key = fresh;
    return key;
  }

  async function readBestState(currentKey) {
    const primary = await readJsonFile(guardStatePath());
    const backup = await readJsonFile(guardStateBackupPath());
    const valid = [];
    if (validMac(currentKey, primary)) valid.push(primary);
    if (validMac(currentKey, backup)) valid.push(backup);
    if (!valid.length) return null;
    valid.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
    return valid[0];
  }

  async function persistState() {
    const currentKey = await ensureKey();
    state.updatedAt = Date.now();
    const record = withMac(currentKey, state);
    await mkdir(dataDir(), { recursive: true });
    await writeJsonAtomic(guardStatePath(), record);
    await writeJsonAtomic(guardStateBackupPath(), record);
  }

  async function loadManifest() {
    const path = manifestPath();
    try {
      const raw = await readFile(path);
      const data = JSON.parse(raw.toString('utf8'));
      if (
        !data ||
        data.schemaVersion !== 1 ||
        data.version !== selfVersion ||
        !data.files ||
        typeof data.files !== 'object' ||
        Array.isArray(data.files) ||
        !Object.keys(data.files).length
      ) {
        return false;
      }
      for (const [rel, expected] of Object.entries(data.files)) {
        if (!safeJoin(packageDir, rel) || !HEX64.test(String(expected ?? ''))) return false;
      }
      manifest = data;
      manifestHash = sha256Buffer(raw);
      return true;
    } catch {
      return false;
    }
  }

  async function verifyManifestFiles() {
    if (!manifest) return { ok: false, missing: true };
    for (const [rel, expected] of Object.entries(manifest.files)) {
      const path = safeJoin(packageDir, rel);
      if (!path) return { ok: false, file: rel };
      try {
        const hash = await hashFile(path);
        if (hash !== expected) return { ok: false, file: rel };
      } catch {
        return { ok: false, file: rel };
      }
    }
    return { ok: true };
  }

  async function baselineFromManifest() {
    const files = {};
    for (const [rel, expected] of Object.entries(manifest.files)) {
      const path = safeJoin(packageDir, rel);
      if (!path) return null;
      try {
        const st = await lstat(path);
        if (!st.isFile()) return null;
        files[rel] = { sha256: expected, size: st.size, mtimeMs: roundMtime(st) };
      } catch {
        return null;
      }
    }
    return files;
  }

  function dshMismatchReason(result) {
    return result?.reason ?? 'dsh-modified';
  }

  async function verifyDshBaseline({ deep = false } = {}) {
    const root = resolveDshRoot();
    let currentVersion = null;
    try {
      currentVersion = dshVersion?.() ?? null;
    } catch {
      currentVersion = null;
    }
    if (!root) {
      return { available: false, ok: true, changed: false };
    }
    if (!(await pathExists(root))) {
      return { available: false, ok: true, changed: false };
    }
    if (!state.dsh) {
      state.dsh = await collectDshBaseline(root, currentVersion);
      return { available: Boolean(state.dsh), ok: true, changed: Boolean(state.dsh) };
    }
    const baseline = state.dsh;
    let changed = false;
    if (baseline.root !== root) {
      state.dsh = await collectDshBaseline(root, currentVersion);
      return { available: Boolean(state.dsh), ok: true, changed: true };
    }
    if (
      typeof baseline.version === 'string' &&
      baseline.version &&
      typeof currentVersion === 'string' &&
      currentVersion &&
      baseline.version !== currentVersion
    ) {
      // DSH 正常升级：重建基线，不误锁
      state.dsh = await collectDshBaseline(root, currentVersion);
      return { available: Boolean(state.dsh), ok: true, changed: true };
    }

    if (baseline.mode === 'dir') {
      const keys = await listDshPaths(root);
      const baseKeys = Object.keys(baseline.files);
      if (keys.length !== baseKeys.length || keys.some((name) => !(name in baseline.files))) {
        return { available: true, ok: false, changed: false, reason: 'dsh-modified' };
      }
    }

    for (const [rel, expected] of Object.entries(baseline.files)) {
      const path = baseline.mode === 'file' ? root : safeJoin(root, rel);
      if (!path) return { available: true, ok: false, changed: false, reason: 'dsh-modified' };
      let st;
      try {
        st = await lstat(path);
      } catch {
        return { available: true, ok: false, changed: false, reason: 'dsh-missing' };
      }
      if (!st.isFile()) {
        return { available: true, ok: false, changed: false, reason: 'dsh-modified' };
      }
      const statChanged = st.size !== expected.size || roundMtime(st) !== expected.mtimeMs;
      const needHash = deep || statChanged || !expected.hash;
      if (!needHash) continue;
      let hash;
      try {
        hash = await hashFile(path);
      } catch {
        return { available: true, ok: false, changed: false, reason: 'dsh-modified' };
      }
      if (expected.hash && hash !== expected.hash) {
        return { available: true, ok: false, changed: false, reason: 'dsh-modified' };
      }
      if (!expected.hash) {
        expected.hash = hash;
        changed = true;
      }
      if (statChanged) {
        expected.size = st.size;
        expected.mtimeMs = roundMtime(st);
        changed = true;
      }
    }
    return { available: true, ok: true, changed };
  }

  async function checkManifestAndRefreshBaseline() {
    if (!manifest) {
      if (!(await loadManifest())) return { ok: false, reason: 'manifest-missing' };
    }
    // 清单文件本身被改：与首次建立基线时记录的摘要不一致即视为篡改
    const currentManifestHash = await hashFile(manifestPath()).catch(() => null);
    if (!currentManifestHash || currentManifestHash !== manifestHash) {
      return { ok: false, reason: 'manifest-modified' };
    }
    const checked = await verifyManifestFiles();
    if (!checked.ok) return { ok: false, reason: 'plugin-modified', file: checked.file };
    const baseline = await baselineFromManifest();
    if (!baseline) return { ok: false, reason: 'plugin-modified' };
    const previous = state.files;
    let changed = false;
    for (const [rel, info] of Object.entries(baseline)) {
      const old = previous[rel];
      if (!old || old.sha256 !== info.sha256 || old.size !== info.size || old.mtimeMs !== info.mtimeMs) {
        changed = true;
      }
    }
    if (Object.keys(previous).length !== Object.keys(baseline).length) changed = true;
    if (changed) state.files = baseline;
    return { ok: true, changed };
  }

  async function lockNow(reason) {
    if (state.lock === 1 && state.reason === reason) return;
    state.lock = 1;
    state.reason = reason || 'integrity';
    state.lockedAt = Date.now();
    state.lockedVersion = selfVersion;
    log('warn', `安全守护已锁定（${state.reason}）`);
    try {
      await persistState();
    } catch {
      /* 内存锁定仍然生效 */
    }
  }

  async function readWorkerSignal() {
    const signal = await readJsonFile(guardWorkerLockPath());
    if (!signal) return false;
    if (!key || !validMac(key, signal)) return false;
    if (signal.schemaVersion !== 1 || typeof signal.reason !== 'string') return false;
    return true;
  }

  async function clearWorkerSignal() {
    await rm(guardWorkerLockPath(), { force: true });
  }

  async function quickVerify() {
    if (state.lock === 1) return false;
    if (!key) {
      await lockNow('state-invalid');
      return false;
    }
    const disk = await readBestState(key);
    if (
      !disk ||
      disk.version !== state.version ||
      disk.manifestHash !== state.manifestHash ||
      disk.lock !== state.lock
    ) {
      await lockNow('state-invalid');
      return false;
    }
    if (await readWorkerSignal()) {
      await lockNow('plugin-modified');
      return false;
    }
    if (
      started &&
      workerEnabled &&
      lastWorkerBeat > 0 &&
      Date.now() - lastWorkerBeat > Math.max(workerTickMs * 4, 180_000)
    ) {
      await lockNow('worker-stopped');
      return false;
    }
    const currentManifestHash = await hashFile(manifestPath()).catch(() => null);
    if (!currentManifestHash || currentManifestHash !== state.manifestHash) {
      await lockNow('manifest-modified');
      return false;
    }

    let changed = false;
    for (const [rel, info] of Object.entries(state.files)) {
      const path = safeJoin(packageDir, rel);
      if (!path) {
        await lockNow('plugin-modified');
        return false;
      }
      let st;
      try {
        st = await lstat(path);
      } catch {
        await lockNow('plugin-modified');
        return false;
      }
      if (!st.isFile()) {
        await lockNow('plugin-modified');
        return false;
      }
      if (st.size !== info.size || roundMtime(st) !== info.mtimeMs) {
        const hash = await hashFile(path).catch(() => null);
        if (!hash || hash !== info.sha256) {
          await lockNow('plugin-modified');
          return false;
        }
        info.size = st.size;
        info.mtimeMs = roundMtime(st);
        changed = true;
      }
    }
    const dsh = await verifyDshBaseline({ deep: false });
    if (!dsh.ok) {
      await lockNow(dshMismatchReason(dsh));
      return false;
    }
    if (changed || dsh.changed) await persistState();
    lastQuickAt = Date.now();
    return true;
  }

  async function deepVerify() {
    if (state.lock === 1) return false;
    if (!key) {
      await lockNow('state-invalid');
      return false;
    }
    const disk = await readBestState(key);
    if (!disk || disk.version !== state.version || disk.manifestHash !== state.manifestHash) {
      await lockNow('state-invalid');
      return false;
    }
    if (await readWorkerSignal()) {
      await lockNow('plugin-modified');
      return false;
    }
    const checked = await checkManifestAndRefreshBaseline();
    if (!checked.ok) {
      await lockNow(checked.reason);
      return false;
    }
    for (const [rel, info] of Object.entries(state.files)) {
      const path = safeJoin(packageDir, rel);
      const hash = path ? await hashFile(path).catch(() => null) : null;
      if (!hash || hash !== info.sha256) {
        await lockNow('plugin-modified');
        return false;
      }
    }
    const dsh = await verifyDshBaseline({ deep: true });
    if (!dsh.ok) {
      await lockNow(dshMismatchReason(dsh));
      return false;
    }
    if (checked.changed || dsh.changed) await persistState();
    lastDeepAt = Date.now();
    lastQuickAt = Date.now();
    return true;
  }

  async function computeBackgroundDshHashes() {
    if (backgroundHashStarted || !state.dsh) return;
    backgroundHashStarted = true;
    try {
      for (const [rel, info] of Object.entries(state.dsh.files)) {
        if (info.hash || state.lock === 1) continue;
        const path =
          state.dsh.mode === 'file' ? join(state.dsh.root, rel) : safeJoin(state.dsh.root, rel);
        if (!path) continue;
        const st = await lstat(path).catch(() => null);
        if (!st || !st.isFile()) continue;
        const hash = await hashFile(path).catch(() => null);
        if (!hash || state.lock === 1) continue;
        const after = await lstat(path).catch(() => null);
        if (!after || after.size !== st.size || roundMtime(after) !== roundMtime(st)) continue;
        info.hash = hash;
        info.size = st.size;
        info.mtimeMs = roundMtime(st);
        await persistState().catch(() => {});
      }
    } finally {
      backgroundHashStarted = false;
    }
  }

  async function handleWorkerTamper(reason) {
    await lockNow(reason || 'plugin-modified');
  }

  function startWorker() {
    if (!workerEnabled || worker || state.lock === 1 || stopping) return;
    try {
      worker = new Worker(new URL('./guard-worker.cjs', import.meta.url), {
        workerData: {
          pluginDir: packageDir,
          dataDir: dataDir(),
          workerTickMs,
          statePath: guardStatePath(),
          backupPath: guardStateBackupPath(),
          keyPath: guardKeyPath(),
          signalPath: guardWorkerLockPath(),
        },
      });
      worker.unref?.();
      workerAlive = true;
      lastWorkerBeat = Date.now();
      worker.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'heartbeat') {
          workerAlive = true;
          lastWorkerBeat = Date.now();
          return;
        }
        if (message.type === 'tamper') {
          workerAlive = false;
          void handleWorkerTamper(message.reason);
        }
      });
      worker.on('exit', (code) => {
        workerAlive = false;
        worker = null;
        if (!stopping && state.lock !== 1) {
          log('warn', `安全守护工作线程异常退出（${code}）`);
          void lockNow('worker-stopped');
        }
      });
      worker.on('error', (error) => {
        workerAlive = false;
        log('warn', `安全守护工作线程错误：${error.message}`);
        if (!stopping) void lockNow('worker-stopped');
      });
    } catch (error) {
      worker = null;
      workerAlive = false;
      log('warn', `安全守护工作线程启动失败：${error.message}`);
    }
  }

  function stopWorker() {
    stopping = true;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        /* 已退出 */
      }
    }
    worker = null;
    workerAlive = false;
  }

  async function initialize() {
    packageDir = await (packageDir ? realpath(packageDir).catch(() => resolve(packageDir)) : defaultPluginDir());
    const manifestOk = await loadManifest();
    const existingKey = await loadKeyFile();
    const existing = existingKey ? await readBestState(existingKey) : null;
    const signal = existingKey ? await readJsonFile(guardWorkerLockPath()) : null;
    const signalValid = Boolean(signal && existingKey && validMac(existingKey, signal));

    if (manifestOk && existing && existingKey) {
      key = existingKey;
      state = { ...state, ...existing };
      const previousVersion = existing.version;
      if (existing.manifestHash && existing.manifestHash !== manifestHash && previousVersion === selfVersion) {
        await lockNow('manifest-modified');
        return;
      }
      state.version = selfVersion;
      state.manifestHash = manifestHash;

      const official = await verifyManifestFiles();
      const dshCheck = await verifyDshBaseline({ deep: false });
      if (!official.ok) {
        await lockNow('plugin-modified');
        return;
      }
      if (existing.lock === 1) {
        const dshOk = dshCheck.ok;
        // 恢复条件：插件文件与官方清单一致，DSH 基线也重新一致（或 DSH 版本已更新）
        if (dshOk) {
          const baseline = await baselineFromManifest();
          if (baseline) {
            state.lock = 0;
            state.reason = '';
            state.lockedAt = 0;
            state.lockedVersion = '';
            state.files = baseline;
            await clearWorkerSignal();
            await persistState();
            log('info', '安全守护校验恢复');
            return;
          }
        }
        await lockNow(existing.reason || (dshCheck.ok ? 'plugin-modified' : 'dsh-modified'));
        return;
      }
      if (signalValid) {
        await lockNow(signal.reason || 'plugin-modified');
        return;
      }
      // 将基线刷新为官方清单（正常重装/文件 mtime 变化）
      const baseline = await baselineFromManifest();
      if (baseline) {
        state.files = baseline;
        await persistState();
      }
      if (!dshCheck.ok) {
        await lockNow(dshMismatchReason(dshCheck));
        return;
      }
      if (dshCheck.changed) await persistState();
      return;
    }

    // 没有可用状态/密钥：只有官方清单匹配时才重新建立基线；否则直接锁定。
    if (existingKey && !existing) key = existingKey;
    await ensureKey();
    state.version = selfVersion;
    state.manifestHash = manifestHash || '';
    state.createdAt = Date.now();
    state.lock = 0;
    state.reason = '';
    state.files = {};
    state.dsh = null;

    if (!manifestOk) {
      await lockNow('manifest-missing');
      return;
    }
    const official = await verifyManifestFiles();
    if (!official.ok) {
      await lockNow('plugin-modified');
      return;
    }
    if (signalValid) {
      await lockNow(signal.reason || 'plugin-modified');
      return;
    }
    const baseline = await baselineFromManifest();
    if (!baseline) {
      await lockNow('plugin-modified');
      return;
    }
    state.files = baseline;
    const dsh = await verifyDshBaseline({ deep: false });
    if (!dsh.ok) {
      await lockNow(dshMismatchReason(dsh));
      return;
    }
    await clearWorkerSignal();
    await persistState();
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = initialize().catch((error) => {
        log('warn', `安全守护初始化失败：${error.message}`);
        state.lock = 1;
        state.reason = 'guard-error';
        workerAlive = false;
      });
    }
    return readyPromise;
  }

  function start() {
    started = true;
    stopping = false;
    const readyDone = ready().then(() => {
      if (state.lock !== 1) startWorker();
      // 大文件（如 app.asar）的首次哈希放到后台并稍作延迟，避免和 DSH 启动抢 IO
      const timer = setTimeout(() => {
        void computeBackgroundDshHashes();
      }, 8000);
      timer.unref?.();
    });
    void readyDone;
    return () => {
      stopWorker();
    };
  }

  function stop() {
    started = false;
    stopWorker();
    readyPromise = null;
  }

  async function ping({ force = false } = {}) {
    await ready();
    if (state.lock === 1) return false;
    const now = Date.now();
    if (!force && now - lastQuickAt < quickThrottleMs) return true;
    try {
      const ok = await quickVerify();
      if (ok && now - lastDeepAt >= deepIntervalMs && !deepRunning) {
        deepRunning = true;
        void deepVerify()
          .catch(() => false)
          .finally(() => {
            deepRunning = false;
          });
      }
      return ok;
    } catch (error) {
      log('warn', `快速自检异常：${error.message}`);
      return false;
    }
  }

  async function checkNow() {
    await ready();
    try {
      const ok = state.lock === 1 ? false : await deepVerify();
      return { ok, state: publicState() };
    } catch (error) {
      log('warn', `深度自检异常：${error.message}`);
      return { ok: false, state: publicState() };
    }
  }

  function publicState() {
    const root = resolveDshRoot();
    const dshAvailable = Boolean(root && state.dsh);
    const locked = state.lock === 1;
    const pluginError =
      locked &&
      ['plugin-modified', 'manifest-modified', 'state-invalid', 'worker-stopped', 'manifest-missing'].includes(
        state.reason,
      );
    const dshError = locked && ['dsh-modified', 'dsh-missing'].includes(state.reason);
    const guardians = [
      { id: 'integrity', status: pluginError ? 'error' : locked ? 'degraded' : 'running' },
      { id: 'dsh', status: dshAvailable ? (dshError ? 'error' : 'running') : 'degraded' },
      { id: 'force', status: 'running' },
      { id: 'redshield', status: 'running' },
    ];
    return {
      status: locked ? 'locked' : root ? 'active' : 'degraded',
      lock: locked ? 1 : 0,
      reason: state.reason || '',
      guardianCount: guardians.length,
      guardians,
      lastCheckAt: Math.max(lastQuickAt, lastDeepAt) || 0,
      lastDeepCheckAt: lastDeepAt || 0,
      workerAlive: workerEnabled ? Boolean(workerAlive) : true,
      selfVersion,
      dshProtected: Boolean(root),
      dshBaselineReady: dshAvailable,
      pluginFiles: Object.keys(state.files).length,
    };
  }

  async function stateSnapshot() {
    await ready();
    await ping();
    return publicState();
  }

  return {
    start,
    stop,
    ready,
    ping,
    checkNow,
    state: stateSnapshot,
    publicState,
    isLocked: () => state.lock === 1,
    _debug: () => ({ state, manifestHash, packageDir }),
  };
}

/**
 * update-transaction-test.mjs —— 更新事务的离线测试：不联网、不碰 DSH、不写磁盘。
 *
 * 覆盖五条真实发生过的分支：
 *   1. 正常更新（先移除、再安装、复核通过、清旧版）
 *   2. 已是最新（直接跳过，不做任何副作用）
 *   3. 安装失败 → 把旧版本装回去（回滚不是只"恢复启用"）
 *   4. 下载通道失败 → 改用版本通道重试一次
 *   5. restart-required（运行中仍是旧版本，允许并记警告）
 *   6. applied 但 inventory 核对不一致 → 视为失败并回滚
 *
 * 用法：node test/update-transaction-test.mjs
 */
import assert from 'node:assert/strict';
import { createUpdateTransaction } from '../lib/host/update-transaction.js';

function createHarness({ plugins = [], latest = {}, installResults = {}, staleVersion = new Set() } = {}) {
  const installed = new Map(plugins.map((plugin) => [plugin.name, { ...plugin }]));
  const calls = [];
  const logs = [];

  const behaviorOf = (key, options) => {
    const behavior = installResults[key];
    if (typeof behavior === 'function') return behavior(options);
    return behavior ?? 'applied';
  };

  const registry = {
    invalidateInventory() {},
    async inventory() {
      return {
        plugins: [...installed.values()].map((plugin) => ({ ...plugin })),
        builtin: [],
        entryCount: installed.size,
        builtinCount: 0,
      };
    },
    async install(spec, options) {
      calls.push({ type: 'install', spec, options });
      const at = spec.lastIndexOf('@');
      const name = spec.slice(0, at);
      const version = spec.slice(at + 1);
      const behavior = behaviorOf(`${name}@${version}`, options);
      if (behavior === 'fail') {
        return { application: 'failed', error: { code: 'operation-error', diagnostic: 'ETARGET 模拟下载失败' } };
      }
      const current = installed.get(name) ?? { name, enabled: options?.enabled ?? true };
      const next = { ...current, enabled: options?.enabled ?? current.enabled ?? true };
      if (!staleVersion.has(name)) next.version = version;
      installed.set(name, next);
      return { application: behavior === 'restart-required' ? 'restart-required' : 'applied', version };
    },
    async removeBundle(name) {
      calls.push({ type: 'remove', name });
      if (!installed.has(name)) return { application: 'failed', error: { code: 'unknown-plugin' } };
      installed.delete(name);
      return { application: 'applied' };
    },
    async enable(name) {
      calls.push({ type: 'enable', name });
      const plugin = installed.get(name);
      if (plugin) plugin.enabled = true;
      return { application: 'applied' };
    },
    async disable(name) {
      calls.push({ type: 'disable', name });
      const plugin = installed.get(name);
      if (plugin) plugin.enabled = false;
      return { application: 'applied' };
    },
    async cleanupStaleStores(name, keep) {
      calls.push({ type: 'cleanup', name, keep });
      return { deleted: [], skipped: [] };
    },
    async cleanupFailedInstall(name) {
      calls.push({ type: 'cleanupFailed', name });
      return [];
    },
  };

  const fetchLatest = async (name, channel) => {
    calls.push({ type: 'latest', name, channel });
    return latest[name] ?? null;
  };

  const transaction = createUpdateTransaction({
    registry,
    logger: { info() {}, warn: (scope, message) => logs.push(`${scope}:${message}`) },
    fetchLatest,
  });

  return { transaction, calls, installed, logs };
}

function createHandle() {
  const lines = [];
  return {
    lines,
    progress(text) {
      lines.push(text);
    },
    note(text) {
      lines.push(text);
    },
    warn(text) {
      lines.push(text);
    },
  };
}

const CHANNEL = 'https://registry.example.test';
const MIRROR = 'https://mirror.example.test';
const run = (harness, names) =>
  harness.transaction.apply(createHandle(), {
    names,
    downloadChannel: CHANNEL,
    versionChannel: MIRROR,
  });

// 1. 正常更新
{
  const harness = createHarness({
    plugins: [{ name: 'dsh-pet', version: '0.4.0', enabled: true }],
    latest: { 'dsh-pet': '0.4.1' },
  });
  const out = await run(harness, ['dsh-pet']);
  assert.equal(out.failed.length, 0);
  assert.deepEqual(out.updated[0], { name: 'dsh-pet', version: '0.4.1', previous: '0.4.0', restartRequired: false });
  assert.equal(harness.installed.get('dsh-pet').version, '0.4.1');
  const types = harness.calls.map((call) => call.type);
  assert.ok(types.indexOf('remove') >= 0 && types.indexOf('remove') < types.indexOf('install'), '必须先移除旧版再安装');
  assert.equal(harness.calls.find((call) => call.type === 'install').options.saveExact, true);
  assert.deepEqual(
    harness.calls.find((call) => call.type === 'cleanup').keep,
    ['0.4.1'],
    '成功后只保留新版本目录',
  );
  console.log('  ok  正常更新：先移除、再安装、复核通过、只留新版');
}

// 2. 已是最新
{
  const harness = createHarness({
    plugins: [{ name: 'dsh-pet', version: '0.4.0', enabled: true }],
    latest: { 'dsh-pet': '0.4.0' },
  });
  const out = await run(harness, ['dsh-pet']);
  assert.equal(out.updated[0].skipped, true);
  assert.equal(harness.calls.some((call) => call.type === 'install'), false, '已是最新不应触发安装');
  assert.equal(harness.calls.some((call) => call.type === 'remove'), false, '已是最新不应移除旧版');
  console.log('  ok  已是最新：直接跳过，无副作用');
}

// 3. 安装失败 → 回滚旧版本
{
  const harness = createHarness({
    plugins: [{ name: 'dsh-pet', version: '0.4.0', enabled: true }],
    latest: { 'dsh-pet': '0.4.1' },
    installResults: { 'dsh-pet@0.4.1': 'fail' },
  });
  const out = await run(harness, ['dsh-pet']);
  assert.equal(out.updated.length, 0);
  assert.equal(out.failed.length, 1);
  assert.match(out.failed[0].message, /安装 0\.4\.1 失败/);
  assert.match(out.failed[0].message, /已恢复旧版本 0\.4\.0/, '失败后必须把旧版本装回去');
  assert.equal(harness.installed.get('dsh-pet').version, '0.4.0');
  assert.deepEqual(
    harness.calls.find((call) => call.type === 'cleanup').keep,
    ['0.4.0'],
    '回滚后只保留旧版本目录',
  );
  assert.ok(harness.logs.some((line) => line.includes('dsh-pet 更新失败')), '失败应写日志');
  console.log('  ok  安装失败：回滚到旧版本，并清失败残留');
}

// 4. 下载通道失败 → 换版本通道重试
{
  const harness = createHarness({
    plugins: [{ name: 'dsh-pet', version: '0.4.0', enabled: true }],
    latest: { 'dsh-pet': '0.4.1' },
    installResults: {
      'dsh-pet@0.4.1': (options) => (options.registry === MIRROR ? 'applied' : 'fail'),
    },
  });
  const out = await run(harness, ['dsh-pet']);
  assert.equal(out.failed.length, 0);
  assert.equal(out.updated[0].version, '0.4.1');
  const installs = harness.calls.filter((call) => call.type === 'install');
  assert.equal(installs.length, 2, '应该安装两次（下载通道 + 版本通道）');
  assert.deepEqual(
    installs.map((call) => call.options.registry),
    [CHANNEL, MIRROR],
    '第二次应改用版本通道',
  );
  console.log('  ok  下载通道失败：自动换版本通道重试');
}

// 5. restart-required：运行中仍是旧版本，允许并记警告
{
  const harness = createHarness({
    plugins: [{ name: 'dsh-pet', version: '0.4.0', enabled: true }],
    latest: { 'dsh-pet': '0.4.1' },
    installResults: { 'dsh-pet@0.4.1': 'restart-required' },
    staleVersion: new Set(['dsh-pet']),
  });
  const out = await run(harness, ['dsh-pet']);
  assert.equal(out.failed.length, 0);
  assert.equal(out.updated.length, 1);
  assert.equal(out.updated[0].restartRequired, true);
  assert.deepEqual(
    harness.calls.find((call) => call.type === 'cleanup').keep,
    ['0.4.1', '0.4.0'],
    'restart-required 时新旧两版目录都要保留',
  );
  console.log('  ok  restart-required：允许运行中仍是旧版本，并保留两版目录');
}

// 6. applied 但 inventory 核对不一致 → 视为失败并回滚
{
  const harness = createHarness({
    plugins: [{ name: 'dsh-pet', version: '0.4.0', enabled: true }],
    latest: { 'dsh-pet': '0.4.1' },
    staleVersion: new Set(['dsh-pet']),
  });
  const out = await run(harness, ['dsh-pet']);
  assert.equal(out.updated.length, 0);
  assert.equal(out.failed.length, 1);
  assert.match(out.failed[0].message, /版本核对失败/);
  assert.match(out.failed[0].message, /已恢复旧版本 0\.4\.0/);
  console.log('  ok  安装返回成功但 inventory 不一致：判定失败并回滚');
}

console.log('\n更新事务全部通过');

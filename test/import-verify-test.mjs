/**
 * import-verify-test.mjs —— 导入前「插件源核验」的离线用例。
 *
 * 覆盖：通道不可达 / 三种核验结论 / 只保留存在的插件与版本 / latest 解析 /
 * 取消 / 核验中网络中断。不联网、不安装、不写盘。
 *
 * 用法：node test/import-verify-test.mjs
 */
import assert from 'node:assert/strict';
import { buildVerifiedPlan, createImportVerifier, hashPlan } from '../lib/host/import-verify.js';

const packument = (versions, latest) => ({
  'dist-tags': { latest: latest ?? versions[versions.length - 1] },
  versions: Object.fromEntries(versions.map((version) => [version, { version, dist: {} }])),
});

const OPENED = {
  kind: 'full',
  exportedAt: '2026-11-27 12:00:00',
  defaultGroupId: 'g1',
  groups: [{ id: 'g1', name: '备份组', order: 0 }],
  plugins: [
    { name: 'ok-a', version: '1.0.0', groupId: 'g1', note: '备注A' },
    { name: 'missing-b', version: '1.0.0', groupId: 'g1', note: null },
    { name: 'noversion-c', version: '9.9.9', groupId: 'g1', note: null },
    { name: 'kept-d', version: '2.0.0', groupId: 'g1', note: 'D' },
    { name: 'latest-e', version: null, groupId: 'g1', note: null },
  ],
};

const PACKUMENTS = {
  'ok-a': packument(['1.0.0'], '1.0.0'),
  'noversion-c': packument(['0.1.0'], '0.1.0'),
  'kept-d': packument(['2.0.0'], '2.0.0'),
  'latest-e': packument(['0.1.0', '0.2.0'], '0.2.0'),
};
const MISSING = new Set(['missing-b']);

const STATE = {
  groups: [{ id: 'default', name: '默认分组', order: 0 }],
  defaultGroupId: 'default',
  assign: {},
  notes: {},
};
const INSTALLED = [{ name: 'kept-d', version: '2.0.0', enabled: true }];

function createHarness({ probeOk = true, failName = null, cancelAfter = null } = {}) {
  let calls = 0;
  const verifier = createImportVerifier({
    probeChannel: async () => (probeOk ? { ok: true, status: 200 } : { ok: false, message: 'offline' }),
    fetchPackage: async (name) => {
      calls += 1;
      if (failName === name) throw new Error('network boom');
      if (MISSING.has(name)) return null;
      return PACKUMENTS[name] ?? null;
    },
    logger: { warn() {} },
  });
  return {
    verifier,
    calls: () => calls,
    cancelled: () => (cancelAfter === null ? false : calls > cancelAfter),
  };
}

const handle = () => ({ progress() {}, note() {}, warn() {} });

async function verify(harness, { mode = 'A', onConflict = 'local', isCancelled } = {}) {
  return harness.verifier.verify({
    handle: handle(),
    opened: OPENED,
    mode,
    onConflict,
    installed: INSTALLED,
    state: STATE,
    channel: 'https://registry.test',
    isCancelled: isCancelled ?? harness.cancelled,
  });
}

// 1. 通道不可达
{
  const harness = createHarness({ probeOk: false });
  await assert.rejects(verify(harness), (error) => error.code === 'channel');
  console.log('  ok  通道不可达：直接报 channel 错误，不进入逐项核验');
}

// 2. mode A：三种结论 + 计划只保留存在的版本
{
  const harness = createHarness();
  const result = await verify(harness, { mode: 'A' });
  assert.equal(result.cancelled, false);
  const byName = Object.fromEntries(result.results.map((item) => [item.name, item.status]));
  assert.deepEqual(byName, {
    'ok-a': 'ok',
    'missing-b': 'missing',
    'noversion-c': 'no-version',
    'kept-d': 'ok',
    'latest-e': 'ok',
  });
  assert.deepEqual(result.plan.installs, [
    { name: 'ok-a', spec: 'ok-a@1.0.0', version: '1.0.0' },
    { name: 'latest-e', spec: 'latest-e@0.2.0', version: '0.2.0' },
  ]);
  assert.deepEqual(result.skipped, ['missing-b', 'noversion-c']);
  assert.deepEqual(result.summary, { ok: 3, missing: 1, noVersion: 1 });
  // 计划里只有"存在且要装"或"已存在"的插件才有归属/备注
  assert.deepEqual(result.plan.moves.map((move) => move.name).sort(), ['latest-e', 'ok-a']);
  // 听备份时，已存在插件的归属/备注也会被计划带上（但不需要联网装）
  const overwrite = await verify(createHarness(), { mode: 'A', onConflict: 'backup' });
  assert.deepEqual(
    overwrite.plan.moves.map((move) => move.name).sort(),
    ['kept-d', 'latest-e', 'ok-a'],
    '听备份时 kept 插件的归属也应保留',
  );
  assert.equal(hashPlan(result.plan), result.planHash);
  console.log('  ok  mode A：missing / no-version 被跳过，只保留存在的版本');
}

// 3. mode B：解析 latest 并钉死成具体版本
{
  const harness = createHarness();
  const result = await verify(harness, { mode: 'B' });
  assert.deepEqual(result.plan.installs, [
    { name: 'ok-a', spec: 'ok-a@1.0.0', version: '1.0.0' },
    { name: 'noversion-c', spec: 'noversion-c@0.1.0', version: '0.1.0' },
    { name: 'latest-e', spec: 'latest-e@0.2.0', version: '0.2.0' },
  ]);
  // mode B 下"源版本等于备份版本"不算异常（ok-a 就是这种情况）
  assert.equal(result.results.find((item) => item.name === 'ok-a').resolvedVersion, '1.0.0');
  console.log('  ok  mode B：latest 解析成具体版本，杜绝"核验 1.0 装 2.0"');
}

// 4. 取消：核验中途停止
{
  const harness = createHarness({ cancelAfter: 2 });
  const result = await verify(harness, { mode: 'A' });
  assert.deepEqual(result, { cancelled: true });
  console.log('  ok  核验可取消：中途停止且不产出计划');
}

// 5. 核验过程中网络中断 → channel 错误
{
  const harness = createHarness({ failName: 'noversion-c' });
  await assert.rejects(verify(harness), (error) => error.code === 'channel');
  console.log('  ok  核验中网络中断：报 channel 错误，提示换源');
}

// 6. 计划指纹随本地状态变化
{
  const results = await verify(createHarness(), { mode: 'A' });
  const moved = buildVerifiedPlan({
    opened: OPENED,
    mode: 'A',
    onConflict: 'local',
    installed: [...INSTALLED, { name: 'ok-a', version: '1.0.0', enabled: true }],
    state: STATE,
    results: results.results,
  });
  assert.notEqual(hashPlan(moved), results.planHash, '本地已装插件变化后，计划指纹必须不同');
  console.log('  ok  计划指纹：本地状态变化会被发现（导入前需重新核验）');
}

console.log('\n导入核验全部通过');

/**
 * custom-source-test.mjs —— 自定义更新源 / 已忽略自定义源配置的离线用例。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, normalizeState } from '../lib/host/store.js';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';
import { evaluateUpdates } from '../lib/host/updates.js';
import { createUpdateTransaction } from '../lib/host/update-transaction.js';
import {
  normalizeCustomSourceUrl,
  normalizeCustomSources,
  normalizeIgnoredCustomSources,
} from '../lib/host/validate.js';
import {
  applyCustomSourceFlags,
  createSourceCheckRecord,
  matchSourceCheck,
} from '../lib/host/source-check.js';

assert.equal(normalizeCustomSourceUrl('https://registry.example.com/'), 'https://registry.example.com');
assert.equal(normalizeCustomSourceUrl('http://registry.local:4873'), 'http://registry.local:4873');
assert.equal(normalizeCustomSourceUrl('ftp://registry.example.com'), null);
assert.equal(normalizeCustomSourceUrl('https://user:pass@registry.example.com'), null);
assert.equal(normalizeCustomSourceUrl('https://registry.example.com/?a=1'), null);
assert.equal(normalizeCustomSourceUrl('not a url'), null);
assert.deepEqual(
  normalizeCustomSources({ 'dsh-pet': 'https://registry.example.com/', bad: 'ftp://x', 'Bad Name': 'https://a.example' }),
  { 'dsh-pet': 'https://registry.example.com' },
);
assert.deepEqual(
  normalizeIgnoredCustomSources(['dsh-pet', 'dsh-pet', 'Bad Name', 'dsh-plugin-custodian']),
  ['dsh-pet', 'dsh-plugin-custodian'],
);

const normalized = normalizeState({
  customSources: { 'dsh-pet': 'https://registry.example.com/' },
  ignoredCustomSources: ['dsh-plugin-custodian'],
});
assert.deepEqual(normalized.customSources, { 'dsh-pet': 'https://registry.example.com' });
assert.deepEqual(normalized.ignoredCustomSources, ['dsh-plugin-custodian']);

const record = createSourceCheckRecord({
  checkedAt: 1000,
  installedNames: ['official-plugin', 'custom-plugin', 'pending-plugin'],
  officialNames: ['official-plugin'],
  customSourceNames: ['custom-plugin'],
});
const entries = new Map(record.plugins.map((entry) => [entry.name, entry]));
assert.deepEqual(entries.get('official-plugin'), { name: 'official-plugin', official: 1 });
assert.deepEqual(entries.get('custom-plugin'), { name: 'custom-plugin', official: 0, customSource: 1 });
assert.deepEqual(entries.get('pending-plugin'), { name: 'pending-plugin', official: 0, customSource: 0 });
const flagged = applyCustomSourceFlags(record, []);
assert.equal(flagged.plugins.find((entry) => entry.name === 'custom-plugin').customSource, 0);
assert.equal(flagged.plugins.find((entry) => entry.name === 'official-plugin').customSource, undefined);
const matched = matchSourceCheck(record, ['official-plugin', 'custom-plugin', 'pending-plugin', 'new-plugin'], ['new-plugin']);
assert.deepEqual(matched.remainingNames, ['pending-plugin'], '忽略列表里的新装插件不进入待处理列表');

const sandbox = mkdtempSync(join(tmpdir(), 'ph-custom-source-'));
const previousDataDir = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = sandbox;
try {
  const store = createStore({});
  let inventory = [
    { name: 'dsh-pet', version: '1.0.0' },
    { name: 'ghost', version: '2.0.0' },
    { name: 'dsh-plugin-custodian', version: '0.1.8' },
  ];
  const service = createService({
    ctx: { get: () => undefined },
    store,
    registry: {
      available: () => true,
      inventory: async () => ({
        plugins: inventory,
        builtin: [],
        entryCount: inventory.length,
        builtinCount: 0,
      }),
    },
    jobs: createJobRegistry({}),
    logger: { info() {}, warn() {} },
    reset: { status: async () => ({}) },
    selfName: 'dsh-plugin-custodian',
    selfVersion: '0.1.8',
  });

  await service.saveSourceCheck({ official: ['dsh-pet'] });
  const savedFile = join(sandbox, 'source-check.json');
  let saved = JSON.parse(readFileSync(savedFile, 'utf8'));
  assert.equal(saved.plugins.find((entry) => entry.name === 'ghost').customSource, 0);

  const setResult = await service.customSourceAction({
    action: 'set',
    name: 'ghost',
    url: 'https://registry.example.com/',
  });
  assert.equal(setResult.customSources.ghost, 'https://registry.example.com');
  saved = JSON.parse(readFileSync(savedFile, 'utf8'));
  assert.equal(saved.plugins.find((entry) => entry.name === 'ghost').customSource, 1);
  assert.equal(saved.plugins.find((entry) => entry.name === 'dsh-pet').customSource, undefined);
  let snapshot = await service.getSourceCheck();
  assert.deepEqual(snapshot.remaining, [], '自定义源插件不在待处理列表');

  await service.customSourceAction({ action: 'delete', name: 'ghost' });
  saved = JSON.parse(readFileSync(savedFile, 'utf8'));
  assert.equal(saved.plugins.find((entry) => entry.name === 'ghost').customSource, 0);
  snapshot = await service.getSourceCheck();
  assert.deepEqual(snapshot.remaining.map((item) => item.name), ['ghost']);

  await service.customSourceAction({ action: 'ignore', name: 'ghost' });
  snapshot = await service.getSourceCheck();
  assert.deepEqual(snapshot.remaining, [], '被忽略的插件不在待处理列表');
  await service.customSourceAction({ action: 'unignore', name: 'ghost' });
  snapshot = await service.getSourceCheck();
  assert.deepEqual(snapshot.remaining.map((item) => item.name), ['ghost']);

  await service.customSourceAction({ action: 'ignore', name: 'ghost' });
  await service.customSourceAction({ action: 'set', name: 'ghost', url: 'https://registry.example.com' });
  const state = await store.get();
  assert.equal(state.customSources.ghost, 'https://registry.example.com');
  assert.equal(state.ignoredCustomSources.includes('ghost'), false, '添加自定义源应从忽略列表移除');

  inventory = [...inventory, { name: 'new-plugin', version: '3.0.0' }];
  snapshot = await service.getSourceCheck();
  assert.deepEqual(snapshot.remaining.map((item) => item.name), ['new-plugin']);
  await assert.rejects(
    service.customSourceAction({ action: 'set', name: 'ghost', url: 'ftp://bad' }),
    /自定义源地址不合法/,
  );
  await assert.rejects(service.customSourceAction({ action: 'unknown', name: 'ghost' }), /未知操作/);
} finally {
  if (previousDataDir === undefined) delete process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  else process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = previousDataDir;
  rmSync(sandbox, { recursive: true, force: true });
}

// evaluateUpdates：自定义源走自定义通道；已忽略插件不联网、不出结果。
{
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const name = String(url).split('/').pop();
    return {
      ok: true,
      status: 200,
      json: async () => ({
        name,
        'dist-tags': { latest: '2.0.0' },
        versions: { '2.0.0': { name, version: '2.0.0', engines: { dsh: '^0.4.0' } } },
      }),
    };
  };
  try {
    const result = await evaluateUpdates({
      plugins: [
        { name: 'custom-plugin', version: '1.0.0' },
        { name: 'ignored-plugin', version: '1.0.0' },
        { name: 'official-plugin', version: '1.0.0' },
      ],
      channel: 'https://mirror.example.test',
      customSources: { 'custom-plugin': 'https://custom.example.test' },
      ignoredCustomSources: ['ignored-plugin'],
    });
    assert.ok(calls.includes('https://custom.example.test/custom-plugin'));
    assert.ok(calls.includes('https://mirror.example.test/official-plugin'));
    assert.ok(!calls.some((url) => url.includes('ignored-plugin')), '忽略的自定义插件不联网检查更新');
    assert.deepEqual(result.items.map((item) => item.name).sort(), ['custom-plugin', 'official-plugin']);
  } finally {
    globalThis.fetch = previousFetch;
  }
}

// updateTransaction：更新自定义源插件时，查询与安装都走自定义源；忽略插件直接跳过。
{
  const calls = [];
  const installed = new Map([
    ['custom-plugin', { name: 'custom-plugin', version: '1.0.0', enabled: true }],
    ['ignored-plugin', { name: 'ignored-plugin', version: '1.0.0', enabled: true }],
  ]);
  const registry = {
    invalidateInventory() {},
    async inventory() {
      return { plugins: [...installed.values()].map((item) => ({ ...item })), builtin: [], entryCount: installed.size, builtinCount: 0 };
    },
    async install(spec, options) {
      calls.push({ type: 'install', spec, registry: options?.registry });
      const at = spec.lastIndexOf('@');
      const name = spec.slice(0, at);
      const version = spec.slice(at + 1);
      const current = installed.get(name) ?? { name, enabled: true };
      installed.set(name, { ...current, version, enabled: options?.enabled ?? true });
      return { application: 'applied', version };
    },
    async removeBundle(name) {
      calls.push({ type: 'remove', name });
      installed.delete(name);
      return { application: 'applied' };
    },
    async enable() {},
    async disable() {},
    async cleanupStaleStores() { return { deleted: [], skipped: [] }; },
    async cleanupFailedInstall() { return []; },
  };
  const transaction = createUpdateTransaction({
    registry,
    logger: { warn() {} },
    fetchLatest: async (name, channel) => {
      calls.push({ type: 'latest', name, channel });
      return '2.0.0';
    },
  });
  const handle = { progress() {}, note() {}, warn() {} };
  const result = await transaction.apply(handle, {
    names: ['custom-plugin', 'ignored-plugin'],
    downloadChannel: 'https://mirror.example.test',
    versionChannel: 'https://mirror.example.test',
    customSources: { 'custom-plugin': 'https://custom.example.test' },
    ignoredCustomSources: ['ignored-plugin'],
  });
  assert.deepEqual(result.updated.map((item) => item.name), ['custom-plugin']);
  assert.ok(calls.some((call) => call.type === 'latest' && call.name === 'custom-plugin' && call.channel === 'https://custom.example.test'));
  assert.ok(calls.some((call) => call.type === 'install' && call.spec.startsWith('custom-plugin@') && call.registry === 'https://custom.example.test'));
  assert.ok(!calls.some((call) => call.name === 'ignored-plugin' || call.type === 'remove' && call.name === 'ignored-plugin'));
}

console.log('自定义源配置 ok：URL 校验 / 状态持久化 / 忽略与自定义互斥 / 保存标记同步 / 更新路由与跳过');

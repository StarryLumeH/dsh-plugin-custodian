/**
 * view-settings-test.mjs —— 插件管理页显示配置的数值持久化与迁移用例。
 *
 * 0/1 约定：pluginDisplay 0=卡片 1=列表；groupDisplay 0=文件夹 1=列表；
 * groupExpanded 0=默认收起 1=默认展开。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, normalizeState } from '../lib/host/store.js';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';

const migratedList = normalizeState({ display: 'list' });
assert.equal(migratedList.settings.pluginDisplay, 1, '旧 display=list 必须迁移为 1');
const migratedCard = normalizeState({ display: 'card' });
assert.equal(migratedCard.settings.pluginDisplay, 0, '旧 display=card 必须迁移为 0');
const defaults = normalizeState({});
assert.equal(defaults.settings.pluginDisplay, 0);
assert.equal(defaults.settings.groupDisplay, 1);
assert.equal(defaults.settings.groupExpanded, 1);
const custom = normalizeState({
  settings: { pluginDisplay: 1, groupDisplay: 0, groupExpanded: 0 },
});
assert.deepEqual(
  {
    pluginDisplay: custom.settings.pluginDisplay,
    groupDisplay: custom.settings.groupDisplay,
    groupExpanded: custom.settings.groupExpanded,
  },
  { pluginDisplay: 1, groupDisplay: 0, groupExpanded: 0 },
);

const sandbox = mkdtempSync(join(tmpdir(), 'ph-view-settings-'));
const previousDataDir = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = sandbox;
try {
  const store = createStore({});
  const service = createService({
    ctx: { get: () => undefined },
    store,
    registry: {
      available: () => true,
      inventory: async () => ({ plugins: [], builtin: [], entryCount: 0, builtinCount: 0 }),
    },
    jobs: createJobRegistry({}),
    logger: { info() {}, warn() {} },
    reset: { status: async () => ({}) },
    selfName: 'dsh-plugin-custodian',
    selfVersion: '0.1.9',
  });
  const saved = await service.saveSettings({ pluginDisplay: 1, groupDisplay: 0, groupExpanded: 0 });
  assert.equal(saved.settings.pluginDisplay, 1);
  assert.equal(saved.settings.groupDisplay, 0);
  assert.equal(saved.settings.groupExpanded, 0);
  const reloaded = await createStore({}).get();
  assert.equal(reloaded.settings.pluginDisplay, 1, '重开读取保存的插件显示样式');
  assert.equal(reloaded.settings.groupDisplay, 0, '重开读取保存的分组显示样式');
  assert.equal(reloaded.settings.groupExpanded, 0, '重开读取保存的分组展开状态');
  await assert.rejects(service.saveSettings({ pluginDisplay: 2 }), /0 或 1/);
  await assert.rejects(service.saveSettings({ groupDisplay: 'folder' }), /0 或 1/);
} finally {
  if (previousDataDir === undefined) delete process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  else process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = previousDataDir;
  rmSync(sandbox, { recursive: true, force: true });
}

console.log('显示设置 ok：0/1 持久化 / 重开读取 / 旧 display 迁移 / 非法值拒绝');

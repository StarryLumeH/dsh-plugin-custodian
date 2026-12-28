/**
 * source-check-test.mjs —— 已保存检测结果的格式、匹配规则与持久化用例。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';
import {
  createSourceCheckRecord,
  matchSourceCheck,
  normalizeSourceCheck,
  readSourceCheck,
  removeSourceCheck,
  writeSourceCheck,
} from '../lib/host/source-check.js';

const checkedAt = new Date(2026, 11, 28, 12, 0, 0).getTime();
const record = createSourceCheckRecord({
  checkedAt,
  installedNames: ['b', 'a', '@scope/c'],
  officialNames: ['a', 'not-installed'],
});
const byName = new Map(record.plugins.map((entry) => [entry.name, entry]));
assert.deepEqual(byName.get('a'), { name: 'a', official: 1 }, '官方源插件不能带第二个状态');
assert.deepEqual(byName.get('b'), { name: 'b', official: 0, customSource: 0 });
assert.equal(Object.hasOwn(byName.get('a'), 'customSource'), false);
assert.equal(byName.has('not-installed'), false, '未安装的官方源名单不能写入记录');
assert.deepEqual(normalizeSourceCheck(record), record);
assert.equal(normalizeSourceCheck({ checkedAt: 0, plugins: [] }), null);

const savedForMatch = normalizeSourceCheck({
  checkedAt,
  plugins: [
    { name: 'dsh-pet', official: 1 },
    { name: 'mirror-only', official: 0, customSource: 0 },
    { name: 'custom-set', official: 0, customSource: 1 },
    { name: 'uninstalled', official: 1 },
  ],
});
const matched = matchSourceCheck(savedForMatch, ['dsh-pet', 'mirror-only', 'custom-set', 'new-plugin']);
assert.equal(matched.pruned, true, '已卸载插件应从保存清单剔除');
assert.deepEqual(matched.record.plugins.map((entry) => entry.name), ['dsh-pet', 'mirror-only', 'custom-set']);
assert.equal(matched.officialCount, 1);
assert.deepEqual(matched.newNames, ['new-plugin']);
assert.deepEqual(
  matched.remainingNames,
  ['mirror-only', 'new-plugin'],
  '待处理列表 = 未设置自定义源的无官方源插件 + 新装插件',
);

const sandbox = mkdtempSync(join(tmpdir(), 'ph-source-check-'));
const previousDataDir = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = sandbox;
try {
  const written = await writeSourceCheck(record);
  assert.equal(written.checkedAt, checkedAt);
  const file = join(sandbox, 'source-check.json');
  assert.ok(existsSync(file), '保存文件必须落到用户数据目录');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw.checkedAt, checkedAt);
  assert.equal(raw.plugins.find((entry) => entry.name === 'a').customSource, undefined);
  assert.equal(raw.plugins.find((entry) => entry.name === 'b').customSource, 0);
  assert.deepEqual(await readSourceCheck(), record);
  await removeSourceCheck();
  assert.equal(await readSourceCheck(), null);

  let inventory = [
    { name: 'dsh-pet', version: '0.4.14' },
    { name: 'mirror-only', version: '1.0.0' },
    { name: 'dsh-plugin-custodian', version: '0.1.7' },
  ];
  const service = createService({
    ctx: { get: () => undefined },
    store: { get: async () => ({}), peek: () => ({}), update: async () => ({}) },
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
    selfVersion: '0.1.7',
  });
  const saved = await service.saveSourceCheck({ official: ['dsh-pet'] });
  assert.equal(saved.hasSaved, true);
  assert.equal(saved.count, 2, '插件管理器本身不写入已保存检测清单');
  const initial = await service.getSourceCheck();
  assert.equal(initial.hasSaved, true);
  assert.equal(initial.officialCount, 1);
  assert.deepEqual(initial.remaining.map((item) => item.name), ['mirror-only']);

  inventory = [
    { name: 'dsh-pet', version: '0.4.14' },
    { name: 'new-plugin', version: '2.0.0' },
    { name: 'dsh-plugin-custodian', version: '0.1.7' },
  ];
  const afterChange = await service.getSourceCheck();
  assert.deepEqual(afterChange.newNames, ['new-plugin']);
  assert.deepEqual(afterChange.remaining.map((item) => item.name), ['new-plugin']);
  const persisted = JSON.parse(readFileSync(join(sandbox, 'source-check.json'), 'utf8'));
  assert.deepEqual(
    persisted.plugins.map((entry) => entry.name).sort(),
    ['dsh-pet'],
    '卸载的旧项不应继续留在保存清单中',
  );
  await service.clearSourceCheck();
  assert.equal((await service.getSourceCheck()).hasSaved, false);
} finally {
  if (previousDataDir === undefined) delete process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  else process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = previousDataDir;
  rmSync(sandbox, { recursive: true, force: true });
}

console.log('检测结果保存 ok：清单格式 / 匹配过滤 / 新装与卸载 / 持久化读写与清除');

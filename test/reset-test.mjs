/**
 * reset-test.mjs —— 重置/恢复流程离线用例。
 *
 * 使用临时数据目录和假 registry，不触碰真实 profile。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReset, resolveResetSource } from '../lib/host/reset.js';

const previousDataDir = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeHandle() {
  return {
    events: [],
    progress(step, info = {}) {
      this.events.push({ type: 'progress', step, ...info });
    },
    note(text) {
      this.events.push({ type: 'note', text });
    },
    warn(text) {
      this.events.push({ type: 'warn', text });
    },
    heartbeat(text) {
      this.events.push({ type: 'heartbeat', text });
    },
    setTotal(total) {
      this.events.push({ type: 'total', total });
    },
  };
}

function makeFixture({ install = null, inventory = [], removeFail = [] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ph-reset-'));
  process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = dataDir;
  let state = {
    groups: [
      { id: 'default', name: '默认分组', order: 0 },
      { id: 'g2', name: '分组2', order: 1 },
    ],
    defaultGroupId: 'default',
    assign: { a: 'g2', b: 'default', ignored: 'default' },
    notes: { a: 'note-a', b: 'note-b' },
    settings: {
      versionChannel: 'https://version.example',
      downloadChannel: 'https://download.example',
    },
    customSources: { a: 'https://custom.example' },
    ignoredCustomSources: ['ignored'],
    recordedDirs: {},
  };
  const calls = { install: [], removed: [], cancel: [], enabled: [] };
  const installCalls = [];
  const registry = {
    calls,
    async setBundleEnabled(name, enabled) {
      calls.enabled.push({ name, enabled });
    },
    async planUninstall(names) {
      return { items: names.map((name) => ({ name, entries: [] })) };
    },
    async removeBundle(name) {
      calls.removed.push(name);
      if (removeFail.includes(name)) throw new Error(`remove failed: ${name}`);
    },
    async applyUninstallPlan() {
      return { deleted: [], skipped: [] };
    },
    async install(spec, options) {
      calls.install.push({ spec, options });
      installCalls.push({ spec, options });
      if (install) return install(spec, options, installCalls);
      return { application: 'applied', version: '1.0.0' };
    },
    async cancelInstall(requestId) {
      calls.cancel.push(requestId);
      return { status: 'cancelled' };
    },
    async inventory() {
      return { plugins: inventory };
    },
  };
  const store = {
    async get() {
      return structuredClone(state);
    },
    async update(mutator) {
      state = mutator(structuredClone(state));
      return state;
    },
    peek: () => state,
  };
  const reset = createReset({
    store,
    registry,
    logger: { info() {}, warn() {} },
    selfName: 'dsh-plugin-custodian',
    selfVersion: '0.2.2',
  });
  const plugins = [
    { name: 'a', version: '1.0.0', enabled: true },
    { name: 'ignored', version: '2.0.0', enabled: false },
    { name: 'b', version: '3.0.0', enabled: true },
  ];
  return { dataDir, reset, store, registry, calls, plugins };
}

function cleanup(fixture) {
  rmSync(fixture.dataDir, { recursive: true, force: true });
}

try {
  // 来源解析：忽略 > 自定义 > 全局
  {
    const state = {
      customSources: { a: 'https://custom.example' },
      ignoredCustomSources: ['ignored'],
      settings: { versionChannel: 'https://v', downloadChannel: 'https://d' },
    };
    assert.deepEqual(resolveResetSource(state, 'a'), {
      mode: 'custom',
      customSource: 'https://custom.example',
      versionChannel: null,
      downloadChannel: null,
    });
    assert.equal(resolveResetSource(state, 'ignored').mode, 'ignored');
    assert.deepEqual(resolveResetSource(state, 'b'), {
      mode: 'global',
      customSource: null,
      versionChannel: 'https://v',
      downloadChannel: 'https://d',
    });
  }

  // 1) 忽略来源的插件：未确认时阻止重置，不产生备份
  {
    const fixture = makeFixture();
    const handle = makeHandle();
    await assert.rejects(
      fixture.reset.start(handle, { plugins: fixture.plugins, only: null }),
      (error) => error.code === 'reset-ignored-sources' && /ignored/.test(error.message),
    );
    assert.equal(fixture.calls.removed.length, 0, '预检失败不能再卸载');
    const backup = join(fixture.dataDir, 'reset-backup.json');
    assert.equal(existsSync(backup), false);
    cleanup(fixture);
  }

  // 2) 确认后：备份来源快照、实际卸载列表；恢复按自定义源/全局通道并跳过忽略插件
  {
    const fixture = makeFixture();
    const handle = makeHandle();
    const started = await fixture.reset.start(handle, {
      plugins: fixture.plugins,
      only: null,
      allowIgnored: true,
    });
    assert.equal(started.phase, 'awaiting-restart');
    assert.deepEqual(started.ignored, ['ignored']);
    assert.deepEqual(started.removed, ['a', 'ignored', 'b']);
    const backupPath = join(fixture.dataDir, 'reset-backup.json');
    let record = JSON.parse(readFileSync(backupPath, 'utf8'));
    assert.deepEqual(record.uninstalled, ['a', 'ignored', 'b']);
    const byName = new Map(record.plugins.map((item) => [item.name, item]));
    assert.equal(byName.get('a').source.mode, 'custom');
    assert.equal(byName.get('a').source.customSource, 'https://custom.example');
    assert.equal(byName.get('b').source.mode, 'global');
    assert.equal(byName.get('b').source.downloadChannel, 'https://download.example');
    assert.equal(byName.get('ignored').source.mode, 'ignored');

    const result = await fixture.reset.restore(handle, {
      downloadChannel: 'https://download.example',
      versionChannel: 'https://version.example',
      customSources: fixture.store.peek().customSources,
      ignoredCustomSources: fixture.store.peek().ignoredCustomSources,
    });
    assert.equal(result.phase, 'awaiting-check');
    assert.equal(result.cancelled, false);
    assert.deepEqual(result.restored.map((item) => item.name), ['a', 'b']);
    assert.deepEqual(result.skipped.map((item) => item.name), ['ignored']);
    assert.deepEqual(
      fixture.calls.install.map((item) => [item.spec, item.options.registry]),
      [
        ['a@1.0.0', 'https://custom.example'],
        ['b@3.0.0', 'https://download.example'],
      ],
      '已忽略的插件不能进入安装调用；其余按预检来源走',
    );
    assert.ok(fixture.calls.install.every((item) => item.options.requestId), '必须传 requestId 以支持取消');
    record = JSON.parse(readFileSync(backupPath, 'utf8'));
    assert.equal(record.phase, 'awaiting-check');
    const state = fixture.store.peek();
    assert.equal(state.defaultGroupId, 'default');
    assert.equal(state.notes.a, 'note-a');
    cleanup(fixture);
  }

  // 3) 取消/DSH 关闭造成的 cancelled：不算安装失败、不消耗 attempts、标记为中断
  {
    const fixture = makeFixture({
      install(spec) {
        if (spec.startsWith('b@')) return { application: 'cancelled' };
        return { application: 'applied' };
      },
    });
    const handle = makeHandle();
    await fixture.reset.start(handle, { plugins: fixture.plugins, only: null, allowIgnored: true });
    const result = await fixture.reset.restore(handle, {
      downloadChannel: 'https://download.example',
      versionChannel: 'https://version.example',
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.interrupted, true);
    assert.equal(result.phase, 'restoring');
    const backup = JSON.parse(readFileSync(join(fixture.dataDir, 'reset-backup.json'), 'utf8'));
    assert.equal(backup.attempts, 0, '取消不能消耗自动重试次数');
    assert.equal(
      (backup.failures ?? []).filter((item) => item.name === 'b').length,
      0,
      '取消不能写成安装失败',
    );
    assert.equal(backup.interrupted, true);
    const status = await fixture.reset.status({ running: false });
    assert.equal(status.running, false);
    assert.equal(status.interrupted, true);
    cleanup(fixture);
  }

  // 4) 真正安装失败：记录失败、消耗 attempts、进入继续恢复状态
  {
    const fixture = makeFixture({
      install(spec) {
        if (spec.startsWith('b@')) {
          return { application: 'failed', error: { diagnostic: 'permission denied' } };
        }
        return { application: 'applied' };
      },
    });
    const handle = makeHandle();
    await fixture.reset.start(handle, { plugins: fixture.plugins, only: null, allowIgnored: true });
    const result = await fixture.reset.restore(handle, {
      downloadChannel: 'https://download.example',
      versionChannel: 'https://version.example',
    });
    assert.equal(result.phase, 'restoring');
    assert.equal(result.cancelled, false);
    const backup = JSON.parse(readFileSync(join(fixture.dataDir, 'reset-backup.json'), 'utf8'));
    assert.equal(backup.attempts, 1);
    assert.equal(backup.failures.some((item) => item.name === 'b' && item.stage === 'install'), true);
    cleanup(fixture);
  }

  // 5) 下载通道失败时改用版本通道
  {
    let bCalls = 0;
    const fixture = makeFixture({
      install(spec, options) {
        if (spec.startsWith('b@')) {
          bCalls += 1;
          if (bCalls === 1) {
            return { application: 'failed', error: { diagnostic: 'network ECONNRESET at fetch' } };
          }
          assert.equal(options.registry, 'https://version.example');
        }
        return { application: 'applied' };
      },
    });
    const handle = makeHandle();
    await fixture.reset.start(handle, { plugins: fixture.plugins, only: null, allowIgnored: true });
    const result = await fixture.reset.restore(handle, {
      downloadChannel: 'https://download.example',
      versionChannel: 'https://version.example',
    });
    assert.equal(result.phase, 'awaiting-check');
    assert.equal(bCalls, 2);
    cleanup(fixture);
  }

  // 6) cancelActive 把 DSH cancelInstall 的 requestId 传给插件管理器
  {
    let releaseInstall = null;
    let installedOptions = null;
    const fixture = makeFixture({
      install(spec, options) {
        if (spec.startsWith('a@')) {
          installedOptions = options;
          return new Promise((resolve) => {
            releaseInstall = resolve;
          });
        }
        return { application: 'applied' };
      },
    });
    const handle = makeHandle();
    await fixture.reset.start(handle, { plugins: [{ name: 'a', version: '1.0.0', enabled: true }], only: null });
    const pending = fixture.reset.restore(handle, {
      downloadChannel: 'https://download.example',
      versionChannel: 'https://version.example',
    });
    for (let i = 0; i < 50 && !releaseInstall; i += 1) await wait(10);
    assert.ok(releaseInstall, '安装应已经开始');
    const cancelled = await fixture.reset.cancelActive();
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(fixture.calls.cancel, [installedOptions.requestId]);
    releaseInstall({ application: 'cancelled' });
    const result = await pending;
    assert.equal(result.cancelled, true);
    cleanup(fixture);
  }

  // 7) 放弃恢复：删除备份，清理缺失插件的归属与备注，不动分组
  {
    const fixture = makeFixture({ inventory: [] });
    const handle = makeHandle();
    await fixture.reset.start(handle, { plugins: fixture.plugins, only: null, allowIgnored: true });
    const abandoned = await fixture.reset.abandon();
    assert.equal(abandoned.abandoned, true);
    assert.equal(existsSync(join(fixture.dataDir, 'reset-backup.json')), false);
    const state = fixture.store.peek();
    assert.equal(state.assign.a, undefined);
    assert.equal(state.assign.b, undefined);
    assert.equal(state.notes.a, undefined);
    assert.equal(state.assign.default, undefined);
    assert.equal(state.groups.length, 2, '放弃恢复不能删除分组定义');
    cleanup(fixture);
  }

  // 8) 兼容旧版备份（没有 source / uninstalled 字段），按当前全局通道恢复
  {
    const fixture = makeFixture({ inventory: [] });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(fixture.dataDir, 'reset-backup.json'),
      JSON.stringify({
        schemaVersion: 1,
        phase: 'restoring',
        createdAt: new Date().toISOString(),
        exportedAt: new Date().toISOString(),
        groups: fixture.store.peek().groups,
        defaultGroupId: 'default',
        assign: {},
        notes: {},
        plugins: [{ name: 'dsh-plugin-wallpaper-engine', version: '1.5.6', groupId: 'default', note: null }],
        restored: [],
        failures: [{ name: 'dsh-plugin-wallpaper-engine', stage: 'install', message: '安装已取消', at: new Date().toISOString() }],
        attempts: 1,
      }),
      'utf8',
    );
    const handle = makeHandle();
    const result = await fixture.reset.restore(handle, {
      downloadChannel: 'https://download.example',
      versionChannel: 'https://version.example',
    });
    assert.equal(result.phase, 'awaiting-check');
    assert.equal(result.cancelled, false);
    assert.equal(fixture.calls.install.length, 1);
    assert.equal(fixture.calls.install[0].spec, 'dsh-plugin-wallpaper-engine@1.5.6');
    assert.equal(fixture.calls.install[0].options.registry, 'https://download.example');
    assert.equal(fixture.calls.install[0].options.requestId !== undefined, true);
    cleanup(fixture);
  }
} finally {
  if (previousDataDir === undefined) delete process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  else process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = previousDataDir;
}

console.log('重置恢复流程全部通过');

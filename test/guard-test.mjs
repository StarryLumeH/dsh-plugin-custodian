/**
 * guard-test.mjs —— 安全守护模块离线用例。
 *
 * 不触碰真实 DSH 安装与真实数据目录：插件目录、DSH 模拟文件、数据目录都在临时目录中。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGuardService } from '../lib/host/guard.js';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const SELF_VERSION = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

// 仓库内清单必须与当前发布文件一致（防止改完代码忘记重新生成清单）
{
  const manifest = JSON.parse(readFileSync(join(REPO, 'lib', 'host', 'guard-manifest.json'), 'utf8'));
  assert.equal(manifest.version, SELF_VERSION, '守护清单版本必须等于 package.json 版本');
  for (const [rel, expected] of Object.entries(manifest.files)) {
    const actual = sha256(readFileSync(join(REPO, ...rel.split('/'))));
    assert.equal(actual, expected, `守护清单与仓库文件不一致：${rel}，请重新运行 test/generate-guard-manifest.mjs`);
  }
  const hostFiles = readdirSync(join(REPO, 'lib', 'host'));
  for (const name of hostFiles) {
    if (!/\.(?:js|cjs)$/.test(name) || name === 'guard-manifest.json') continue;
    assert.ok(manifest.files[`lib/host/${name}`], `守护清单漏掉了 lib/host/${name}`);
  }
  assert.ok(manifest.files['client.js'] && manifest.files['index.js'], '守护清单必须覆盖入口与客户端文件');
}

const PLUGIN_FILES = {
  'index.js': "export const name = 'fixture-plugin';\n",
  'client.js': "export const client = 'fixture-client';\n",
  'lib/foo.js': "export const foo = 1;\n",
  'package.json': JSON.stringify({ name: 'fixture-plugin', version: SELF_VERSION }),
};

function createPackage() {
  const root = mkdtempSync(join(tmpdir(), 'ph-guard-pkg-'));
  for (const [rel, content] of Object.entries(PLUGIN_FILES)) {
    const path = join(root, ...rel.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }
  const manifest = {
    schemaVersion: 1,
    version: SELF_VERSION,
    files: {
      'index.js': sha256(PLUGIN_FILES['index.js']),
      'client.js': sha256(PLUGIN_FILES['client.js']),
      'lib/foo.js': sha256(PLUGIN_FILES['lib/foo.js']),
      'package.json': sha256(PLUGIN_FILES['package.json']),
    },
  };
  const manifestPath = join(root, 'lib', 'host', 'guard-manifest.json');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
  return root;
}

function createFixture() {
  const pkgDir = createPackage();
  const dataDir = mkdtempSync(join(tmpdir(), 'ph-guard-data-'));
  const dshRoot = join(dataDir, 'fake-dsh-core.js');
  writeFileSync(dshRoot, "console.log('fake dsh core');\n", 'utf8');
  return { pkgDir, dataDir, dshRoot };
}

function makeGuard(fixture, { workerEnabled = false, dshVersion = () => '1.0.0', ...extra } = {}) {
  process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = fixture.dataDir;
  return createGuardService({
    selfVersion: SELF_VERSION,
    pluginDir: fixture.pkgDir,
    dshRoot: fixture.dshRoot,
    dshVersion,
    workerEnabled,
    workerTickMs: 60,
    quickThrottleMs: 0,
    deepIntervalMs: 10 * 60 * 1000,
    ...extra,
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const previousDataDir = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;

try {
  // 1) 首次运行：生成基线，状态正常
  {
    const fixture = createFixture();
    const guard = makeGuard(fixture);
    const stop = guard.start();
    await guard.ready();
    const state = await guard.state();
    assert.equal(state.lock, 0);
    assert.equal(state.status, 'active');
    assert.equal(state.dshProtected, true);
    assert.equal(state.guardianCount, 4);
    assert.equal(state.pluginFiles, 4);
    assert.equal(await guard.ping(), true);
    assert.equal(await guard.checkNow().then((r) => r.ok), true);
    stop();
    guard.stop();
    rmSync(fixture.pkgDir, { recursive: true, force: true });
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }

  // 2) 插件文件被改 → 立即锁定；恢复官方文件 + 重启 → 解除
  {
    const fixture = createFixture();
    const guard = makeGuard(fixture);
    const stop = guard.start();
    await guard.ready();
    assert.equal((await guard.state()).lock, 0);
    writeFileSync(join(fixture.pkgDir, 'client.js'), 'tampered!', 'utf8');
    assert.equal(await guard.ping({ force: true }), false);
    let state = await guard.state();
    assert.equal(state.lock, 1);
    assert.equal(state.reason, 'plugin-modified');
    assert.equal(state.guardians.find((item) => item.id === 'integrity').status, 'error');
    stop();
    guard.stop();

    // 只恢复文件，重启后应从锁定恢复
    writeFileSync(join(fixture.pkgDir, 'client.js'), PLUGIN_FILES['client.js'], 'utf8');
    const recovered = makeGuard(fixture);
    const stopRecovered = recovered.start();
    await recovered.ready();
    state = await recovered.state();
    assert.equal(state.lock, 0, '官方文件恢复后应解除锁定');
    assert.equal(state.reason, '');
    stopRecovered();
    recovered.stop();
    rmSync(fixture.pkgDir, { recursive: true, force: true });
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }

  // 3) 清单被改 → 锁定
  {
    const fixture = createFixture();
    const guard = makeGuard(fixture);
    const stop = guard.start();
    await guard.ready();
    await guard.state();
    const manifestPath = join(fixture.pkgDir, 'lib', 'host', 'guard-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.files['index.js'] = sha256('anything');
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    assert.equal(await guard.ping({ force: true }), false);
    const state = await guard.state();
    assert.equal(state.lock, 1);
    assert.equal(state.reason, 'manifest-modified');
    stop();
    guard.stop();
    rmSync(fixture.pkgDir, { recursive: true, force: true });
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }

  // 4) 插件文件与清单一起改，但状态签名/清单摘要不符 → 锁定
  {
    const fixture = createFixture();
    const guard = makeGuard(fixture);
    const stop = guard.start();
    await guard.ready();
    await guard.state();
    const manifestPath = join(fixture.pkgDir, 'lib', 'host', 'guard-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const tampered = 'tampered index\n';
    writeFileSync(join(fixture.pkgDir, 'index.js'), tampered, 'utf8');
    manifest.files['index.js'] = sha256(tampered);
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    assert.equal(await guard.ping({ force: true }), false);
    assert.equal((await guard.state()).lock, 1);
    stop();
    guard.stop();
    rmSync(fixture.pkgDir, { recursive: true, force: true });
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }

  // 5) DSH 核心文件被改 → 锁定；恢复后解除；DSH 版本变化 → 重建基线不误锁
  {
    const fixture = createFixture();
    const guard = makeGuard(fixture);
    const stop = guard.start();
    await guard.ready();
    assert.equal((await guard.state()).lock, 0);
    writeFileSync(fixture.dshRoot, "console.log('tampered dsh');\n", 'utf8');
    assert.equal(await guard.ping({ force: true }), false);
    let state = await guard.state();
    assert.equal(state.lock, 1);
    assert.equal(state.reason, 'dsh-modified');
    stop();
    guard.stop();

    writeFileSync(fixture.dshRoot, "console.log('fake dsh core');\n", 'utf8');
    const recovered = makeGuard(fixture);
    const stopRecovered = recovered.start();
    await recovered.ready();
    state = await recovered.state();
    assert.equal(state.lock, 0, 'DSH 文件恢复后应解除锁定');
    stopRecovered();
    recovered.stop();

    // DSH 正常升级：版本号变化，即便文件变了也重建基线
    writeFileSync(fixture.dshRoot, "console.log('new dsh core v2');\n", 'utf8');
    const upgraded = makeGuard(fixture, { dshVersion: () => '2.0.0' });
    const stopUpgraded = upgraded.start();
    await upgraded.ready();
    state = await upgraded.state();
    assert.equal(state.lock, 0, 'DSH 版本变化不能误判为篡改');
    stopUpgraded();
    upgraded.stop();
    rmSync(fixture.pkgDir, { recursive: true, force: true });
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }

  // 6) 独立 Worker：插件文件被改后自动写锁定信号
  {
    const fixture = createFixture();
    const guard = makeGuard(fixture, { workerEnabled: true });
    const stop = guard.start();
    await guard.ready();
    await guard.state();
    await wait(160);
    writeFileSync(join(fixture.pkgDir, 'lib', 'foo.js'), 'tampered by worker test\n', 'utf8');
    let locked = false;
    for (let i = 0; i < 30; i += 1) {
      await wait(80);
      const result = await guard.ping({ force: true });
      if (!result) {
        locked = true;
        break;
      }
    }
    assert.equal(locked, true, 'Worker 应在周期校验中发现篡改');
    const state = await guard.state();
    assert.equal(state.lock, 1);
    stop();
    guard.stop();
    rmSync(fixture.pkgDir, { recursive: true, force: true });
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }

  // 7) 宿主侧锁定：锁定后修改类接口返回 guard-locked
  {
    const fakeGuard = {
      ready: async () => {},
      ping: async () => false,
      isLocked: () => true,
      state: async () => ({ lock: 1, status: 'locked', guardianCount: 4, guardians: [] }),
      checkNow: async () => ({ ok: false, state: { lock: 1 } }),
    };
    const store = { settings: { pluginDisplay: 0, groupDisplay: 1, groupExpanded: 1 } };
    const service = createService({
      ctx: { get: () => undefined },
      store: {
        get: async () => store,
        update: async (mutate) => mutate(structuredClone(store)),
        peek: () => store,
      },
      registry: { available: () => false, inventory: async () => ({ plugins: [], builtin: [] }) },
      jobs: createJobRegistry({}),
      logger: { info() {}, warn() {} },
      reset: { status: async () => ({}) },
      guard: fakeGuard,
      selfName: 'dsh-plugin-custodian',
      selfVersion: SELF_VERSION,
    });
    await assert.rejects(service.saveSettings({ pluginDisplay: 1 }), (error) => error.code === 'guard-locked');
    assert.equal((await service.guardState()).lock, 1);
    assert.equal((await service.guardCheck()).ok, false);
  }
} finally {
  if (previousDataDir === undefined) delete process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  else process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = previousDataDir;
}

console.log('安全守护全部通过');

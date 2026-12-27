/**
 * registry-test.mjs —— 用假 registry 跑完整链路：更新规则 + 完整性校验。
 *
 * 为什么要这一层：更新忽略规则（本次 / 永久）和完整性比对（整包 + 逐文件）
 * 是本插件最容易出错的业务，靠真实 npm 只能覆盖"已是最新"这一种情况。
 * 这里把 globalThis.fetch 换掉，其余代码一行不改。
 *
 * 用法：node test/registry-test.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

// ── 造一个最小 npm tarball ─────────────────────────────────────────────────
function makeTar(entries) {
  const blocks = [];
  for (const { path, content } of entries) {
    const header = Buffer.alloc(512, 0);
    Buffer.from(path, 'utf8').copy(header, 0);
    header.write('0000644', 100, 'ascii');
    Buffer.from(content.length.toString(8).padStart(11, '0'), 'ascii').copy(header, 124);
    header.write('0000000', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write('0', 156, 'ascii');
    header.write('ustar', 257, 'ascii');
    header.write('00', 263, 'ascii');
    blocks.push(header);
    const data = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
    content.copy(data, 0);
    blocks.push(data);
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

const FILES = {
  'package.json': '{"name":"demo-pkg","version":"1.0.0"}',
  'index.js': 'export const answer = 42;\n',
  'lib/x.js': 'export const x = 1;\n',
};
let tarball = gzipSync(
  makeTar(Object.entries(FILES).map(([path, content]) => ({ path: `package/${path}`, content: Buffer.from(content) }))),
);
let integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;

// ── 假 registry ────────────────────────────────────────────────────────────
const REGISTRY = 'https://registry.example.test';
let packuments = {};
let fetchCount = 0;

globalThis.fetch = async (url) => {
  fetchCount += 1;
  const target = String(url);
  if (target.endsWith('.tgz')) {
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
    };
  }
  const name = decodeURIComponent(target.slice(REGISTRY.length + 1).replace('%2F', '/'));
  const packument = packuments[name];
  if (!packument) {
    return { ok: false, status: 404, json: async () => ({}) };
  }
  return { ok: true, status: 200, json: async () => packument };
};

function packumentFor(name, versions, latest) {
  const map = {};
  for (const version of versions) {
    map[version] = {
      name,
      version,
      engines: { dsh: '^0.2.0' },
      dist: { tarball: `${REGISTRY}/${name}/-/x-${version}.tgz`, integrity },
    };
  }
  return { name, 'dist-tags': { latest }, versions: map };
}

// ── 1. 更新规则 ────────────────────────────────────────────────────────────
const { evaluateUpdates } = await import('../lib/host/updates.js');
const { clearPackumentCache } = await import('../lib/host/npm.js');

async function runUpdates(options) {
  clearPackumentCache();
  return evaluateUpdates({
    channel: REGISTRY,
    dshVersion: '0.2.1',
    onProgress: () => {},
    ...options,
  });
}

// 1a. 有新版本 → 出现在列表
packuments = { alpha: packumentFor('alpha', ['0.0.1', '0.0.2', '0.0.3'], '0.0.3') };
let result = await runUpdates({ plugins: [{ name: 'alpha', version: '0.0.1' }] });
assert.equal(result.items.length, 1, '应检出新版本');
assert.equal(result.items[0].latestVersion, '0.0.3');
assert.equal(result.items[0].note, null, '0.0.1→0.0.3 不跨大版本，不应提示卸载');
assert.equal(result.items[0].dshRange, '^0.2.0');
console.log('  ok  检出新版本');

// 1b. 本次忽略 0.0.2，云端 0.0.3 → 仍然显示，并清掉旧记录
result = await runUpdates({
  plugins: [{ name: 'alpha', version: '0.0.1' }],
  ignoreOnce: { alpha: '0.0.2' },
});
assert.equal(result.items.length, 1, '更新的版本必须重新出现');
assert.deepEqual(result.prunedOnce, ['alpha'], '旧的一次性忽略记录应被清掉');
console.log('  ok  出现更新版本时一次性忽略自动失效');

// 1c. 本次忽略 0.0.3，云端仍是 0.0.3 → 不显示
result = await runUpdates({
  plugins: [{ name: 'alpha', version: '0.0.1' }],
  ignoreOnce: { alpha: '0.0.3' },
});
assert.equal(result.items.length, 0, '忽略的那一版不应再提示');
console.log('  ok  忽略当前最新版后不再提示');

// 1d. 永久忽略 → 完全不联网
packuments = { beta: packumentFor('beta', ['1.0.0', '2.0.0'], '2.0.0') };
const before = fetchCount;
result = await runUpdates({
  plugins: [{ name: 'beta', version: '1.0.0' }],
  ignoreForever: { beta: '2.0.0' },
});
assert.equal(result.items.length, 0);
assert.equal(fetchCount, before, '永久忽略的包不应发起任何请求');
console.log('  ok  永久忽略不联网');

// 1e. 已卸载的包名从两张名单里自动清掉
result = await runUpdates({
  plugins: [{ name: 'alpha', version: '0.0.1' }],
  ignoreOnce: { gone: '1.0.0' },
  ignoreForever: { gone2: '1.0.0' },
});
assert.ok(result.prunedOnce.includes('gone'));
assert.ok(result.prunedForever.includes('gone2'));
console.log('  ok  已卸载的忽略记录被清理');

// 1f. 跳过本插件自身
result = await runUpdates({
  plugins: [{ name: 'dsh-plugin-custodian', version: '0.1.0' }],
  selfName: 'dsh-plugin-custodian',
});
assert.equal(result.items.length, 0);
console.log('  ok  检查更新跳过自身');

// 1g. 跨大版本 → 显示卸载提示；engines 不兼容 → 也提示
packuments = { gamma: packumentFor('gamma', ['1.0.0', '2.0.0'], '2.0.0') };
result = await runUpdates({ plugins: [{ name: 'gamma', version: '1.0.0' }] });
assert.ok(result.items[0].note?.includes('跨大版本'), '跨大版本应提示需卸载');
console.log('  ok  跨大版本显示卸载提示');

// ── 2. 完整性（真实文件 + 假 registry）────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), 'ph-profile-'));
const packageDir = join(profile, 'node_modules', 'demo-pkg');
mkdirSync(join(packageDir, 'lib'), { recursive: true });
writeFileSync(join(profile, 'cordis.patch.yml'), '- []\n');
writeFileSync(join(profile, 'package.json'), '{"name":"x","dsh":{"profile":{}}}\n');
writeFileSync(join(packageDir, 'package.json'), FILES['package.json']);
writeFileSync(join(packageDir, 'index.js'), FILES['index.js']);
writeFileSync(join(packageDir, 'lib', 'x.js'), FILES['lib/x.js']);
process.env.DSH_PROFILE_DIR = profile;

const { checkOne, repairOne } = await import('../lib/host/integrity.js');
const { setProfileDir } = await import('../lib/host/paths.js');
setProfileDir(profile, 'test');
clearPackumentCache();
packuments = { 'demo-pkg': packumentFor('demo-pkg', ['1.0.0'], '1.0.0') };

let check = await checkOne('demo-pkg', { registryBase: REGISTRY });
assert.equal(check.status, 'ok', `干净安装应判定一致，实际 ${check.status}：${JSON.stringify(check.diffs)}`);
assert.equal(check.integrity.status, 'match');
assert.equal(check.fileCount, 3);
console.log('  ok  干净安装判定为一致');

// 篡改一个文件
writeFileSync(join(packageDir, 'index.js'), 'export const answer = 41; // tampered\n');
writeFileSync(join(packageDir, 'lib', 'extra.js'), '// 用户加的\n');
clearPackumentCache();
check = await checkOne('demo-pkg', { registryBase: REGISTRY });
assert.equal(check.status, 'tampered');
assert.deepEqual(
  check.diffs.map((diff) => `${diff.file}:${diff.status}`).sort(),
  ['index.js:modified', 'lib/extra.js:extra'],
  `差异应精确定位到文件，实际 ${JSON.stringify(check.diffs)}`,
);
console.log('  ok  指出具体哪个文件不一致');

// 修复：覆盖回官方内容
const repaired = await repairOne('demo-pkg', { registryBase: REGISTRY });
assert.ok(repaired.written >= 1);
clearPackumentCache();
check = await checkOne('demo-pkg', { registryBase: REGISTRY });
assert.equal(check.status, 'tampered', '多出来的文件仍在，仍是"不一致"（我们只覆盖不删除）');
assert.deepEqual(check.diffs.map((diff) => `${diff.file}:${diff.status}`), ['lib/extra.js:extra']);
rmSync(join(packageDir, 'lib', 'extra.js'));
clearPackumentCache();
check = await checkOne('demo-pkg', { registryBase: REGISTRY });
assert.equal(check.status, 'ok', '删掉多余文件后应回到一致');
console.log('  ok  修复后可复检为一致');

rmSync(profile, { recursive: true, force: true });
delete process.env.DSH_PROFILE_DIR;

// ── 3. 卸载清单：只认宿主重算出来的路径 ───────────────────────────────────
const { createRegistry } = await import('../lib/host/registry.js');
const { setProfileDir: setProfileDir2 } = await import('../lib/host/paths.js');
const uninstallProfile = mkdtempSync(join(tmpdir(), 'ph-uninstall-'));
const petDir = join(uninstallProfile, 'node_modules', 'dsh-pet');
const otherDir = join(uninstallProfile, 'node_modules', 'dsh-other');
mkdirSync(petDir, { recursive: true });
mkdirSync(otherDir, { recursive: true });
writeFileSync(join(petDir, 'index.js'), '// pet\n');
writeFileSync(join(otherDir, 'index.js'), '// other\n');
writeFileSync(join(uninstallProfile, 'package.json'), '{"name":"p"}\n');
writeFileSync(join(uninstallProfile, 'cordis.patch.yml'), '- []\n');
process.env.DSH_PROFILE_DIR = uninstallProfile;
setProfileDir2(uninstallProfile, 'test');

const registry = createRegistry({ ctx: { get: () => null }, logger: { info() {}, warn() {} } });

// 名字是 `..` 时不能把 profile 根当成安装目录
const traversal = await registry.planUninstall(['..']);
assert.equal(
  traversal.items[0].entries.some((entry) => resolve(entry.path) === resolve(uninstallProfile)),
  false,
  '伪装成 .. 的名字不能解析到 profile 根',
);
console.log('  ok  恶意插件名拿不到 profile 根');

// 伪造清单：只有宿主重算出来的 dsh-pet 安装目录允许删
const forged = await registry.applyUninstallPlan([
  {
    name: 'dsh-pet',
    entries: [
      { path: join(uninstallProfile, 'package.json'), action: 'delete' },
      { path: otherDir, action: 'delete' },
      { path: petDir, action: 'delete' },
    ],
  },
]);
assert.equal(forged.skipped.length, 2, `跳过的项数不对：${JSON.stringify(forged.skipped)}`);
assert.ok(existsSync(join(uninstallProfile, 'package.json')), 'profile/package.json 不能被伪造清单删掉');
assert.ok(existsSync(otherDir), '别人的安装目录不能被伪造清单删掉');
assert.equal(existsSync(petDir), false, '重算清单里的安装目录应被删除');
assert.equal(forged.deleted.length, 1);
console.log('  ok  伪造的卸载清单被拦下（profile 内任意删除已堵）');

// 符号链接：profile 内的链接指向外部时，不能按"归属 profile"去递归删除
const outsideDir = mkdtempSync(join(tmpdir(), 'ph-outside-'));
writeFileSync(join(outsideDir, 'keep.txt'), 'do not delete\n');
const linkDir = join(uninstallProfile, 'node_modules', 'dsh-link');
let linked = true;
try {
  symlinkSync(outsideDir, linkDir, 'junction');
} catch {
  linked = false;
}
if (linked) {
  const linkedPlan = await registry.applyUninstallPlan([
    { name: 'dsh-link', entries: [{ path: linkDir, action: 'delete' }] },
  ]);
  assert.equal(linkedPlan.deleted.length, 0, '指向 profile 外的链接不能被当成插件自有目录');
  assert.ok(existsSync(join(outsideDir, 'keep.txt')), '链接目标里的文件必须还在');
  console.log('  ok  符号链接指向外部时不会被递归删除');
} else {
  console.log('  skip 当前环境不允许建 junction，跳过符号链接用例');
}
if (linked) rmSync(linkDir, { force: true });
rmSync(outsideDir, { recursive: true, force: true });

// ── 4. 用户插件与 DSH 内置 bundle 的归类 ─────────────────────────────────
{
  const bundles = [
    {
      name: 'dsh-pet',
      version: '0.4.14',
      description: '用户安装的插件',
      enabled: true,
      installed: true,
      removable: true,
      official: false,
      availability: 'profile',
      source: 'dsh-pet@0.4.14',
      rows: [{ rowId: 'dsh-pet', moduleName: 'dsh-pet', entryId: 'include:dsh-pet' }],
      overrides: [],
    },
    {
      name: '@deepseek-ai/dsh-desktop-host',
      version: '0.4.0-rc.1',
      description: 'Private Node-mode host process for the Electron desktop application',
      enabled: true,
      installed: false,
      removable: true,
      official: false,
      availability: 'profile',
      rows: [{ rowId: 'remote-config', moduleName: '@deepseek-ai/dsh-remote-config', entryId: 'include:remote-config' }],
      overrides: [],
    },
    {
      name: '@deepseek-ai/dsh-base',
      version: '0.4.0-rc.1',
      enabled: true,
      installed: false,
      removable: false,
      official: false,
      availability: 'installation',
      rows: [],
      overrides: [],
    },
  ];
  const entries = [
    { entryId: 'include:dsh-pet', enabled: true, fiberPhase: 'active' },
    { entryId: 'include:remote-config', enabled: true, fiberPhase: 'active' },
  ];
  const fakeCtx = {
    get: (name) =>
      name === 'pluginManager'
        ? {
            listBundles: async () => bundles,
            listPlugins: async () => entries,
          }
        : undefined,
  };
  const classification = createRegistry({ ctx: fakeCtx, logger: { info() {}, warn() {} } });
  const inv = await classification.inventory();
  assert.deepEqual(
    inv.plugins.map((item) => item.name),
    ['dsh-pet'],
    '只有真正安装进 profile 的 bundle 才属于用户插件',
  );
  assert.ok(
    inv.plugins.some((item) => item.name === '@deepseek-ai/dsh-desktop-host') === false,
    '桌面宿主不能被当成用户插件列出或启停',
  );
  const desktopHost = inv.builtin.find((item) => item.name === '@deepseek-ai/dsh-desktop-host');
  assert.ok(desktopHost, '桌面宿主应归到内置插件区');
  assert.equal(desktopHost.removable, false);
  assert.ok(inv.builtin.some((item) => item.name === '@deepseek-ai/dsh-base'));
  console.log('  ok  桌面宿主等内置 bundle 归为只读内置项');
}

rmSync(uninstallProfile, { recursive: true, force: true });
delete process.env.DSH_PROFILE_DIR;

console.log('\nregistry 链路全部通过');

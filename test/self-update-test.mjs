/**
 * self-update-test.mjs —— GitHub Releases 自身更新检查的离线用例。
 *
 * 不访问真实 GitHub：全局 fetch 被替换成假响应，覆盖版本比较、正式版过滤、
 * 安装包选择、复制命令生成、错误码映射，以及“内置 bundle 拒绝启停”的守卫。
 */
import assert from 'node:assert/strict';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';
import {
  SELF_LATEST_RELEASE_URL,
  buildInstallCommand,
  evaluateRelease,
  fetchLatestRelease,
  versionFromTag,
} from '../lib/host/release.js';

const ASSET_NAME = 'dsh-plugin-custodian-0.1.2.tgz';
const ASSET_URL = `https://github.com/StarryLumeH/dsh-plugin-custodian/releases/download/v0.1.2/${ASSET_NAME}`;
const RELEASE = {
  tag_name: 'v0.1.2',
  name: 'v0.1.2',
  draft: false,
  prerelease: false,
  html_url: 'https://github.com/StarryLumeH/dsh-plugin-custodian/releases/tag/v0.1.2',
  published_at: '2026-12-28T00:00:00Z',
  assets: [{ name: ASSET_NAME, browser_download_url: ASSET_URL }],
};

assert.equal(versionFromTag('v0.1.2'), '0.1.2');
assert.equal(versionFromTag('0.1.2'), '0.1.2');
assert.throws(() => versionFromTag('latest'), /不是有效版本号/);

const newer = evaluateRelease(RELEASE, '0.1.1');
assert.equal(newer.latest, '0.1.2');
assert.equal(newer.available, true);
assert.equal(newer.assetUrl, ASSET_URL);
assert.equal(evaluateRelease(RELEASE, '0.1.2').available, false, '同版本不应提示更新');
assert.equal(evaluateRelease(RELEASE, '0.2.0').available, false, '本地更新版本不应提示降级');
assert.throws(() => evaluateRelease({ ...RELEASE, prerelease: true }, '0.1.1'), /不是正式版/);
assert.throws(() => evaluateRelease({ ...RELEASE, draft: true }, '0.1.1'), /不是正式版/);

const noAsset = evaluateRelease({ ...RELEASE, assets: [] }, '0.1.1');
assert.equal(noAsset.available, true);
assert.equal(noAsset.assetUrl, null, '没有对应 tgz 资产时不能拼下载地址');
const untrusted = evaluateRelease(
  { ...RELEASE, assets: [{ name: ASSET_NAME, browser_download_url: 'https://evil.example/x.tgz' }] },
  '0.1.1',
);
assert.equal(untrusted.assetUrl, null, '不在本仓库 Release 下的资产 URL 不能被采用');
assert.equal(
  evaluateRelease({ ...RELEASE, html_url: 'https://evil.example/release' }, '0.1.1').releaseUrl,
  'https://github.com/StarryLumeH/dsh-plugin-custodian/releases',
);

const command = buildInstallCommand({ assetUrl: ASSET_URL, assetName: ASSET_NAME, profileName: 'desktop' });
assert.equal(command, `dsh plugin --profile desktop add '${ASSET_URL}'`);
assert.ok(!command.includes('Invoke-WebRequest'), '安装命令不能下载到本地临时文件');
assert.ok(!command.includes('$env:TEMP'), '安装命令不能依赖临时目录');
assert.equal(
  buildInstallCommand({ assetUrl: 'https://evil.example/x.tgz', assetName: ASSET_NAME, profileName: 'desktop' }),
  null,
);
assert.equal(
  buildInstallCommand({ assetUrl: ASSET_URL, assetName: ASSET_NAME, profileName: 'desktop; calc' }),
  null,
  '异常 profile 名不能被拼进命令',
);
// 检测到新版本时，安装命令里的版本号必须同步替换为新版本。
const nextVersion = '0.1.4';
const nextAssetName = `dsh-plugin-custodian-${nextVersion}.tgz`;
const nextAssetUrl = `https://github.com/StarryLumeH/dsh-plugin-custodian/releases/download/v${nextVersion}/${nextAssetName}`;
const nextRelease = evaluateRelease(
  {
    ...RELEASE,
    tag_name: `v${nextVersion}`,
    assets: [{ name: nextAssetName, browser_download_url: nextAssetUrl }],
  },
  '0.1.3',
);
assert.equal(nextRelease.available, true);
assert.equal(nextRelease.latest, '0.1.4');
const nextCommand = buildInstallCommand({
  assetUrl: nextRelease.assetUrl,
  assetName: nextRelease.assetName,
  profileName: 'desktop',
});
assert.equal(nextCommand, `dsh plugin --profile desktop add '${nextAssetUrl}'`);
assert.ok(nextCommand.includes('/v0.1.4/') && nextCommand.includes('dsh-plugin-custodian-0.1.4.tgz'));

function response(status, body = {}, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

let seenRequest = null;
const fakeFetch = (handler) => async (url, options) => {
  seenRequest = { url, options };
  return handler();
};

const success = await fetchLatestRelease({
  fetchImpl: fakeFetch(() => response(200, RELEASE)),
});
assert.equal(success.tag_name, 'v0.1.2');
assert.equal(seenRequest.url, SELF_LATEST_RELEASE_URL);
assert.equal(seenRequest.options.headers.accept, 'application/vnd.github+json');

await assert.rejects(
  fetchLatestRelease({ fetchImpl: fakeFetch(() => response(404, {})) }),
  (error) => error.code === 'no-release' && error.status === 404,
);
await assert.rejects(
  fetchLatestRelease({ fetchImpl: fakeFetch(() => response(403, {}, { 'x-ratelimit-remaining': '0' })) }),
  (error) => error.code === 'rate-limited',
);
await assert.rejects(
  fetchLatestRelease({ fetchImpl: fakeFetch(() => response(503, {})) }),
  (error) => error.code === 'http' && /HTTP 503/.test(error.message),
);
await assert.rejects(
  fetchLatestRelease({
    fetchImpl: async () => {
      throw new Error('socket hang up');
    },
  }),
  (error) => error.code === 'network' && /无法连接 GitHub/.test(error.message),
);

function makeService(registry = {}) {
  return createService({
    ctx: { get: () => undefined },
    store: { get: async () => ({}), peek: () => ({}), update: async () => ({}) },
    registry: {
      available: () => true,
      inventory: async () => ({ plugins: [], builtin: [], entryCount: 0, builtinCount: 0 }),
      ...registry,
    },
    jobs: createJobRegistry({}),
    logger: { info() {}, warn() {} },
    reset: { status: async () => ({}) },
    selfName: 'dsh-plugin-custodian',
    selfVersion: '0.1.1',
  });
}

const previousProfile = process.env.DSH_PROFILE;
const previousFetch = globalThis.fetch;
try {
  process.env.DSH_PROFILE = 'desktop';
  globalThis.fetch = fakeFetch(() => response(200, RELEASE));
  const service = makeService();
  const info = await service.selfUpdateCheck();
  assert.equal(info.current, '0.1.1');
  assert.equal(info.latest, '0.1.2');
  assert.equal(info.available, true);
  assert.equal(info.source, 'github-releases');
  assert.equal(info.profileName, 'desktop');
  assert.ok(info.installCommand.includes(`--profile desktop add '${ASSET_URL}'`));
  assert.equal(typeof info.checkedAt, 'number');

  globalThis.fetch = fakeFetch(() => response(200, { ...RELEASE, tag_name: 'v0.1.1' }));
  const same = await makeService().selfUpdateCheck();
  assert.equal(same.available, false);
  assert.equal(same.installCommand, null, '没有新版时不应生成安装命令');

  globalThis.fetch = fakeFetch(() => response(404, {}));
  const missing = await makeService().selfUpdateCheck();
  assert.equal(missing.available, false);
  assert.equal(missing.code, 'no-release');
  assert.match(missing.error, /还没有发布任何正式版/);
  assert.equal(missing.installCommand, null);

  const guarded = makeService({
    inventory: async () => ({
      plugins: [],
      builtin: [{ name: '@deepseek-ai/dsh-desktop-host' }],
      entryCount: 0,
      builtinCount: 1,
    }),
  });
  await assert.rejects(
    guarded.bulkToggle({ names: ['@deepseek-ai/dsh-desktop-host'], enabled: false }),
    /DSH 内置组件/,
  );
} finally {
  if (previousProfile === undefined) delete process.env.DSH_PROFILE;
  else process.env.DSH_PROFILE = previousProfile;
  globalThis.fetch = previousFetch;
}

console.log('自身更新检查 ok：GitHub 正式版比较、资产选择、命令生成、错误映射、内置组件拦截');

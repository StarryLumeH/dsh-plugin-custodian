/**
 * force-update-test.mjs —— 强制更新与紧急使用的离线用例。
 *
 * 不访问真实 GitHub / NTP：所有网络入口都注入假实现；数据目录用临时目录。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EMERGENCY_DURATION_MS,
  createForceService,
  deriveEmergencyToken,
  evaluateForceReleases,
  fetchReleases,
  isForceVersion,
  parseForceTag,
  parseNtpResponse,
  sampleTrustedTime,
} from '../lib/host/force-update.js';
import { evaluateRelease } from '../lib/host/release.js';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';

const releaseOf = (tag, extra = {}) => {
  const version = tag.replace(/^v/, '');
  const assetName = `dsh-plugin-custodian-${version}.tgz`;
  return {
    tag_name: tag,
    name: tag,
    draft: false,
    prerelease: true,
    html_url: `https://github.com/StarryLumeH/dsh-plugin-custodian/releases/tag/${tag}`,
    published_at: '2026-12-28T00:00:00Z',
    assets: [
      {
        name: assetName,
        browser_download_url: `https://github.com/StarryLumeH/dsh-plugin-custodian/releases/download/${tag}/${assetName}`,
      },
    ],
    ...extra,
  };
};

// ── 版本规则 ───────────────────────────────────────────────────────────────
assert.deepEqual(parseForceTag('v0.2.0-force.1'), {
  version: '0.2.0-force.1',
  base: '0.2.0',
  sequence: 1,
});
assert.equal(parseForceTag('v0.2.0'), null);
assert.equal(parseForceTag('v0.2.0-force'), null);
assert.equal(parseForceTag('v0.2.0-force.1-beta'), null);
assert.equal(isForceVersion('0.2.0-force.2'), true);
assert.equal(isForceVersion('0.2.0'), false);
assert.throws(
  () => evaluateRelease(releaseOf('v0.2.0-force.1', { prerelease: false }), '0.1.9'),
  (error) => error.code === 'force-release',
  '普通更新通道必须拒绝 force 版本',
);

const releases = [
  releaseOf('v0.1.9', { prerelease: false }),
  releaseOf('v0.2.0-force.1'),
  releaseOf('v0.2.0-force.2'),
  releaseOf('v0.3.0', { prerelease: false }),
  releaseOf('v0.4.0-force.1', { draft: true }),
];
const picked = evaluateForceReleases(releases, '0.1.9', 'desktop');
assert.equal(picked.available, true);
assert.equal(picked.latest, '0.2.0-force.2');
assert.ok(picked.installCommand.includes('--profile desktop'));
assert.ok(picked.installCommand.includes('v0.2.0-force.2/dsh-plugin-custodian-0.2.0-force.2.tgz'));
assert.equal(evaluateForceReleases(releases, '0.2.0-force.2', 'desktop').available, false);
assert.equal(
  evaluateForceReleases(releases, '0.2.0', 'desktop').available,
  false,
  '同基础版本的正式版已经高于 force 预发布版，不应被强制',
);
assert.equal(evaluateForceReleases(releases, '0.3.0', 'desktop').available, false);
const noAsset = evaluateForceReleases(
  [{ ...releaseOf('v0.2.0-force.1'), assets: [] }],
  '0.1.9',
  'desktop',
);
assert.equal(noAsset.available, true);
assert.equal(noAsset.installCommand, null);
assert.equal(
  evaluateForceReleases(
    [
      {
        ...releaseOf('v0.2.0-force.1'),
        assets: [
          {
            name: 'dsh-plugin-custodian-0.2.0-force.1.tgz',
            browser_download_url: 'https://evil.example/x.tgz',
          },
        ],
      },
    ],
    '0.1.9',
    'desktop',
  ).installCommand,
  null,
  '不属于本仓库 Release 的资产不得拼进安装命令',
);

// ── 强制通道的列表接口 ─────────────────────────────────────────────────────
let seen = null;
const okFetch = (body) => async (url, options) => {
  seen = { url, options };
  return { ok: true, status: 200, json: async () => body };
};
const fetched = await fetchReleases({ fetchImpl: okFetch(releases) });
assert.equal(fetched.length, releases.length);
assert.ok(seen.url.includes('/releases?per_page=50'));
assert.equal(seen.options.headers.accept, 'application/vnd.github+json');
await assert.rejects(
  fetchReleases({
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
  }),
  (error) => error.code === 'rate-limited',
);
await assert.rejects(
  fetchReleases({
    fetchImpl: async () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    },
  }),
  (error) => error.code === 'timeout',
);

// ── NTP 解析与采样 ─────────────────────────────────────────────────────────
function ntpPacket({ seconds, fraction = 0, li = 0, mode = 4, stratum = 2, originate = null }) {
  const buffer = Buffer.alloc(48);
  buffer[0] = (li << 6) | (3 << 3) | mode;
  buffer[1] = stratum;
  if (originate) originate.copy(buffer, 24);
  buffer.writeUInt32BE(seconds, 40);
  buffer.writeUInt32BE(fraction, 44);
  return buffer;
}
const unixSeconds = 1_760_000_000;
const nonce = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
const packet = ntpPacket({
  seconds: unixSeconds + 2208988800,
  fraction: 0x80000000,
  originate: nonce,
});
const parsed = parseNtpResponse(packet, nonce);
assert.ok(parsed >= unixSeconds * 1000 + 499 && parsed <= unixSeconds * 1000 + 501);
assert.equal(parseNtpResponse(packet, Buffer.alloc(8)), null, 'originate 不符必须拒绝');
assert.equal(
  parseNtpResponse(ntpPacket({ seconds: unixSeconds + 2208988800, mode: 3, originate: nonce }), nonce),
  null,
  'mode 不是服务端响应必须拒绝',
);
assert.equal(
  parseNtpResponse(ntpPacket({ seconds: unixSeconds + 2208988800, stratum: 0, originate: nonce }), nonce),
  null,
  'stratum 0 必须拒绝',
);
assert.equal(
  parseNtpResponse(ntpPacket({ seconds: unixSeconds + 2208988800, li: 3, originate: nonce }), nonce),
  null,
  'LI=3（时钟未同步）必须拒绝',
);

let samples = 0;
const sampled = await sampleTrustedTime({
  samples: 3,
  staggerMs: 0,
  query: async () => 1_760_000_000_000 + (samples += 1),
});
assert.equal(sampled, 1_760_000_000_002);
await assert.rejects(
  sampleTrustedTime({
    samples: 2,
    staggerMs: 0,
    query: async () => {
      throw new Error('offline');
    },
  }),
  (error) => error.code === 'ntp-unavailable',
);
let spreadIndex = 0;
await assert.rejects(
  sampleTrustedTime({
    samples: 3,
    staggerMs: 0,
    query: async () => (spreadIndex++ === 0 ? 1000 : 9000),
  }),
  (error) => error.code === 'ntp-inconsistent',
);

// ── 令牌：AES-256-GCM → Argon2id，取前 20 位小写 hex ──────────────────────
const tokenKey = Buffer.alloc(32, 7);
const tokenA = await deriveEmergencyToken(tokenKey, 'start', unixSeconds);
const tokenB = await deriveEmergencyToken(tokenKey, 'start', unixSeconds);
const tokenC = await deriveEmergencyToken(tokenKey, 'deadline', unixSeconds + 1800);
assert.match(tokenA, /^[0-9a-f]{20}$/);
assert.equal(tokenA, tokenB, '同一时间同一用途必须得到同一令牌');
assert.notEqual(tokenA, tokenC, '用途不同令牌必须不同');
assert.notEqual(
  await deriveEmergencyToken(tokenKey, 'start', unixSeconds + 1),
  tokenA,
  '时间不同令牌必须不同',
);

// ── 服务流程（全部使用临时数据目录与假网络）───────────────────────────────
const previousDataDir = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
const makeSandbox = () => mkdtempSync(join(tmpdir(), 'ph-force-'));
const useSandbox = (sandbox) => {
  process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = sandbox;
};
const forceRelease = releaseOf('v0.2.0-force.1');
const fakeFetch = async () => ({
  ok: true,
  status: 200,
  json: async () => [forceRelease],
});
const makeForce = (sandbox, { selfVersion = '0.1.9', clock } = {}) => {
  useSandbox(sandbox);
  return createForceService({
    selfVersion,
    profileName: 'desktop',
    fetchImpl: fakeFetch,
    ntpQuery: async () => clock.now,
    checkThrottleMs: 0,
    monitorIntervalMs: 60_000,
    challengeWaitMs: 25,
  });
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  // 1) 检测 → 锁定 → 15 秒挑战（测试里缩短等待）→ 激活 → 文件一致
  {
    const sandbox = makeSandbox();
    const clock = { now: 1_760_000_000_000 };
    const force = makeForce(sandbox, { clock });
    force.start();
    let state = await force.check();
    assert.equal(state.force, 1);
    assert.equal(state.forceVersion, '0.2.0-force.1');
    assert.equal(state.lock, true);
    assert.equal(state.emergencyUsed, false);
    assert.ok(state.installCommand.includes('dsh-plugin-custodian-0.2.0-force.1.tgz'));
    const initialForce = JSON.parse(readFileSync(join(sandbox, 'force-update.json'), 'utf8'));
    assert.equal(initialForce.force, 1);
    assert.equal(initialForce.emergencyStartToken, '0', '紧急使用标记初始必须为 0');
    assert.equal(initialForce.emergencyDeadlineToken, '0');
    assert.equal(initialForce.tampered, 0);

    const challenge = await force.challenge();
    assert.equal(challenge.waitMs, 25);
    await assert.rejects(
      force.startEmergency({ challengeId: challenge.challengeId }),
      (error) => error.code === 'challenge-wait',
      '未到等待时间不得激活',
    );
    await wait(40);
    state = await force.startEmergency({ challengeId: challenge.challengeId });
    assert.equal(state.emergencyActive, true);
    assert.ok(state.emergencyRemainingMs > 29 * 60 * 1000);
    assert.equal(state.lock, false);

    const emergencyData = JSON.parse(readFileSync(join(sandbox, 'emergency.json'), 'utf8'));
    const forceData = JSON.parse(readFileSync(join(sandbox, 'force-update.json'), 'utf8'));
    assert.equal(emergencyData.active, 1);
    assert.match(emergencyData.startToken, /^[0-9a-f]{20}$/);
    assert.match(emergencyData.deadlineToken, /^[0-9a-f]{20}$/);
    assert.equal(forceData.emergencyStartToken, emergencyData.startToken, '强制状态与紧急记录的开始令牌必须一致');
    assert.equal(forceData.emergencyDeadlineToken, emergencyData.deadlineToken);
    assert.equal(emergencyData.deadlineAtNtp - emergencyData.startedAtNtp, EMERGENCY_DURATION_MS);
    assert.equal(emergencyData.startedAtNtp, 1_760_000_000_000);
    assert.ok(existsSync(join(sandbox, emergencyData.startToken)), '必须创建以开始令牌命名的空文件');
    assert.equal(statSync(join(sandbox, emergencyData.startToken)).size, 0, '令牌文件必须为空');
    assert.deepEqual(readdirSync(join(sandbox, 'force-verify')).sort(), [
      'a.json',
      'b.json',
      'c.json',
      'd.json',
      'origin.json',
    ]);

    await force._tick();
    state = await force.state();
    assert.equal(state.emergencyActive, true, '文件未变时监控不得误报');
    assert.equal(state.tampered, 0);

    // 篡改紧急记录 → 立即失效并锁定
    writeFileSync(join(sandbox, 'emergency.json'), '{"active":0}', 'utf8');
    await force._tick();
    state = await force.state();
    assert.equal(state.tampered, 1);
    assert.equal(state.emergencyActive, false);
    assert.equal(state.lock, true);
    assert.equal(state.emergencyUsed, true);
    const afterTamper = JSON.parse(readFileSync(join(sandbox, 'force-update.json'), 'utf8'));
    assert.equal(afterTamper.tampered, 1, '篡改标记必须落盘，退出重启后仍锁定');
    await assert.rejects(force.challenge(), (error) => error.code === 'force-tampered');
    force.stop();

    // 安装并运行新版本后：清理全部校验文件，恢复正常
    const upgraded = makeForce(sandbox, { selfVersion: '0.2.0-force.1', clock });
    upgraded.start();
    const upgradedState = await upgraded.state();
    assert.equal(upgradedState.force, 0);
    assert.equal(upgradedState.lock, false);
    assert.equal(upgradedState.tampered, 0);
    assert.equal(existsSync(join(sandbox, 'force-update.json')), false);
    assert.equal(existsSync(join(sandbox, 'emergency.json')), false);
    assert.equal(existsSync(join(sandbox, 'force-key.bin')), false);
    assert.equal(existsSync(join(sandbox, 'force-verify')), false);
    assert.equal(existsSync(join(sandbox, emergencyData.startToken)), false);
    upgraded.stop();
    rmSync(sandbox, { recursive: true, force: true });
  }

  // 2) 重启恢复：核心文件、链、mtime 都一致时，按 NTP 剩余时间继续；过期则锁定
  {
    const sandbox = makeSandbox();
    const clock = { now: 1_760_000_000_000 };
    const first = makeForce(sandbox, { clock });
    first.start();
    await first.check();
    const challenge = await first.challenge();
    await wait(40);
    await first.startEmergency({ challengeId: challenge.challengeId });
    first.stop();

    clock.now = 1_760_000_000_000 + 10 * 60 * 1000;
    const second = makeForce(sandbox, { clock });
    second.start();
    let state = await second.state();
    assert.equal(state.emergencyActive, true, '重启后 NTP 校验仍在 30 分钟内应继续可用');
    assert.ok(state.emergencyRemainingMs <= 20 * 60 * 1000 + 1000);
    assert.ok(state.emergencyRemainingMs > 19 * 60 * 1000);
    second.stop();

    clock.now = 1_760_000_000_000 + 31 * 60 * 1000;
    const third = makeForce(sandbox, { clock });
    third.start();
    state = await third.state();
    assert.equal(state.emergencyActive, false);
    assert.equal(state.emergencyReason, 'expired');
    assert.equal(state.lock, true, '紧急使用到期后必须回到强制弹窗');
    assert.equal(state.emergencyUsed, true);
    assert.equal(state.tampered, 0, '正常到期不应误报篡改');
    third.stop();
    rmSync(sandbox, { recursive: true, force: true });
  }

  // 3) 重启时 NTP 不可用：fail-closed，保持锁定
  {
    const sandbox = makeSandbox();
    const clock = { now: 1_760_000_000_000 };
    const first = makeForce(sandbox, { clock });
    first.start();
    await first.check();
    const challenge = await first.challenge();
    await wait(40);
    await first.startEmergency({ challengeId: challenge.challengeId });
    first.stop();

    useSandbox(sandbox);
    const second = createForceService({
      selfVersion: '0.1.9',
      profileName: 'desktop',
      fetchImpl: fakeFetch,
      ntpQuery: async () => {
        throw Object.assign(new Error('offline'), { code: 'ntp-timeout' });
      },
      monitorIntervalMs: 60_000,
      challengeWaitMs: 25,
    });
    second.start();
    const state = await second.state();
    assert.equal(state.emergencyActive, false);
    assert.equal(state.lock, true);
    assert.equal(state.emergencyReason, 'ntp-unavailable');
    second.stop();
    rmSync(sandbox, { recursive: true, force: true });
  }

  // 4) 各种文件篡改
  const tamperCases = [
    ['令牌文件被写入内容', (sandbox, info) => writeFileSync(join(sandbox, info.startToken), 'x')],
    ['令牌文件被删除', (sandbox, info) => rmSync(join(sandbox, info.startToken))],
    ['令牌文件 mtime 被改', (sandbox, info) => {
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(sandbox, info.startToken), later, later);
    }],
    ['校验文件缺失', (sandbox) => rmSync(join(sandbox, 'force-verify', 'c.json'))],
    ['校验目录多出文件', (sandbox) => writeFileSync(join(sandbox, 'force-verify', 'extra.json'), '{}')],
    ['强制状态字段被改', (sandbox) => {
      const path = join(sandbox, 'force-update.json');
      const data = JSON.parse(readFileSync(path, 'utf8'));
      data.checkedAt = (data.checkedAt || 0) + 1;
      writeFileSync(path, JSON.stringify(data));
    }],
  ];
  for (const [label, tamper] of tamperCases) {
    const sandbox = makeSandbox();
    const clock = { now: 1_760_000_000_000 };
    const force = makeForce(sandbox, { clock });
    force.start();
    await force.check();
    const challenge = await force.challenge();
    await wait(40);
    await force.startEmergency({ challengeId: challenge.challengeId });
    const emergencyData = JSON.parse(readFileSync(join(sandbox, 'emergency.json'), 'utf8'));
    await force._tick();
    assert.equal((await force.state()).emergencyActive, true, `${label} 前应先处于紧急使用中`);
    tamper(sandbox, emergencyData);
    await force._tick();
    const state = await force.state();
    assert.equal(state.tampered, 1, `${label} 必须被判为篡改`);
    assert.equal(state.emergencyActive, false, `${label} 必须立即失效`);
    assert.equal(state.lock, true, `${label} 必须锁定`);
    force.stop();

    // 重启后仍保持锁定
    const restarted = makeForce(sandbox, { clock });
    restarted.start();
    const restartedState = await restarted.state();
    assert.equal(restartedState.lock, true, `${label} 退出重启后必须仍锁定`);
    assert.equal(restartedState.tampered, 1, `${label} 重启后应保留篡改标记`);
    restarted.stop();
    rmSync(sandbox, { recursive: true, force: true });
  }

  // 5) 宿主侧锁定：强制锁定期间拒绝修改类接口
  {
    const fakeForce = {
      ready: async () => {},
      isLocked: () => true,
      state: async () => ({ force: 1, lock: true, forceVersion: '0.2.0-force.1' }),
      check: async () => ({ force: 1, lock: true }),
      challenge: async () => ({}),
      startEmergency: async () => ({}),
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
      force: fakeForce,
      selfName: 'dsh-plugin-custodian',
      selfVersion: '0.1.9',
    });
    await assert.rejects(service.saveSettings({ pluginDisplay: 1 }), (error) => error.code === 'force-locked');
    assert.equal((await service.forceState()).force, 1);
    assert.equal((await service.forceCheck()).lock, true);
  }
} finally {
  if (previousDataDir === undefined) delete process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  else process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = previousDataDir;
}

console.log('强制更新与紧急使用全部通过');

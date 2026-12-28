/**
 * source-probe-test.mjs —— 自定义插件更新源“查源”的离线用例。
 *
 * 只替换全局 fetch，不访问网络：覆盖存在 / 404 / HTTP 错误 / 超时 / 网络错误，
 * 以及不读缓存、通道白名单和服务端入口。
 */
import assert from 'node:assert/strict';
import { probePluginSource, SOURCE_PROBE_TIMEOUT_MS } from '../lib/host/npm.js';
import { createService } from '../lib/host/service.js';
import { createJobRegistry } from '../lib/host/jobs.js';

assert.equal(SOURCE_PROBE_TIMEOUT_MS, 20_000);

const previousFetch = globalThis.fetch;
let calls = [];
try {
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, status: 200, body: { cancel: async () => {} } };
  };

  const ok = await probePluginSource('@scope/demo', 'https://registry.npmmirror.com/');
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'ok');
  assert.equal(calls.at(-1).url, 'https://registry.npmmirror.com/@scope%2Fdemo');
  assert.match(calls.at(-1).options.headers.accept, /install-v1/);
  assert.ok(calls.at(-1).options.signal);

  await probePluginSource('dsh-pet', 'https://registry.npmjs.org');
  await probePluginSource('dsh-pet', 'https://registry.npmjs.org');
  assert.equal(calls.length, 3, '查源必须每次联网，不能读 packument 缓存');

  globalThis.fetch = async () => ({ ok: false, status: 404, body: { cancel: async () => {} } });
  const missing = await probePluginSource('ghost', 'https://registry.npmjs.org');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'not-found');
  assert.equal(missing.status, 404);

  globalThis.fetch = async () => ({ ok: false, status: 500, body: { cancel: async () => {} } });
  const failed = await probePluginSource('broken', 'https://registry.npmjs.org');
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'http');
  assert.equal(failed.status, 500);

  globalThis.fetch = async () => {
    const error = new Error('signal timed out');
    error.name = 'TimeoutError';
    throw error;
  };
  const timeout = await probePluginSource('slow', 'https://registry.npmjs.org', { timeoutMs: 1 });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.code, 'timeout');
  assert.equal(timeout.message, '您的网络连接不通畅，请检查后再试。');

  globalThis.fetch = async () => {
    throw new Error('socket hang up');
  };
  const network = await probePluginSource('offline', 'https://registry.npmjs.org');
  assert.equal(network.ok, false);
  assert.equal(network.code, 'network');
  assert.match(network.message, /无法连接插件源/);

  globalThis.fetch = async () => ({ ok: true, status: 200, body: { cancel: async () => {} } });
  const service = createService({
    ctx: { get: () => undefined },
    store: { get: async () => ({ settings: {} }), peek: () => ({}), update: async () => ({}) },
    registry: { available: () => true, inventory: async () => ({ plugins: [], builtin: [], entryCount: 0, builtinCount: 0 }) },
    jobs: createJobRegistry({}),
    logger: { info() {}, warn() {} },
    reset: { status: async () => ({}) },
    selfName: 'dsh-plugin-custodian',
    selfVersion: '0.1.6',
  });
  const viaService = await service.probeSource({
    name: 'dsh-pet',
    channel: 'https://registry.npmjs.org',
  });
  assert.equal(viaService.ok, true);
  await assert.rejects(
    service.probeSource({ name: 'dsh-pet', channel: 'https://evil.example' }),
    /只能是 registry\.npmjs\.org 或 registry\.npmmirror\.com/,
  );
  await assert.rejects(service.probeSource({ name: '../bad', channel: 'https://registry.npmjs.org' }), /插件名不合法/);
} finally {
  globalThis.fetch = previousFetch;
}

console.log('插件源探测 ok：存在 / 404 / HTTP / 超时 / 网络错误 / 不读缓存 / 通道白名单');

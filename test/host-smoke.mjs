/**
 * host-smoke.mjs —— 宿主半边的装配冒烟：不连 DSH，也不碰真实数据目录。
 *
 * selftest 覆盖的是纯逻辑，registry-test 覆盖 pluginManager 适配，但"index.js 能不能
 * 被真正 apply 起来"一直没有守卫：一个拼错的模块名、一个循环依赖、一次构造顺序错误，
 * 都要等到重载插件时才在用户界面里炸。这里补三件事：
 *   1. 入口导出与路由表自洽（数量、唯一性、handler 形状）；
 *   2. 没有 webServer 的 profile（headless / TUI）能降级装配；
 *   3. 有 webServer 时只挂一条 `/plugin-custodian` 前缀路由。
 *
 * 用法：node test/host-smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 自检绝不写用户真实的那份 state.json
const sandbox = mkdtempSync(join(tmpdir(), 'ph-host-'));
process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR = sandbox;
process.env.DSH_PLUGIN_CUSTODIAN_GUARD_WORKER = '0';
delete process.env.DSH_PROFILE_DIR;

const entry = await import('../index.js');
const { createRoutes, MOUNT_PATH } = await import('../lib/host/routes.js');

assert.equal(entry.name, 'dsh-plugin-custodian');
assert.deepEqual(entry.inject, ['webServer'], '宿主半边只依赖 webServer');
assert.equal(typeof entry.apply, 'function');
assert.equal(MOUNT_PATH, '/plugin-custodian');

// ── 路由表 ────────────────────────────────────────────────────────────────
const routes = createRoutes(new Proxy({}, { get: () => async () => null }));
assert.equal(routes.length, 39, `端点数量变了（${routes.length}），记得同步文档`);
const seen = new Set();
for (const route of routes) {
  const key = `${route.method} ${route.path}`;
  assert.equal(seen.has(key), false, `路由重复：${key}`);
  seen.add(key);
  assert.equal(typeof route.handler, 'function', `${key} 缺少 handler`);
  assert.ok(route.path.startsWith('/'), `${key} 的 path 必须以 / 开头`);
  assert.ok(['GET', 'POST'].includes(route.method), `${key} 用了未支持的方法`);
}

// ── 装配：没有 webServer ──────────────────────────────────────────────────
const warnings = [];
const headless = {
  logger: { info() {}, warn: (message) => warnings.push(message) },
  get: () => undefined,
  effect: (callback) => {
    callback();
    return () => {};
  },
};
await entry.apply(headless);
assert.ok(
  warnings.some((line) => line.includes('没有 webServer')),
  '没有 webServer 时应降级为宿主服务并告警',
);

// ── 装配：有 webServer → 挂一条前缀路由 ───────────────────────────────────
const mounted = [];
const withServer = {
  logger: { info() {}, warn: () => {} },
  get: (name) =>
    name === 'webServer'
      ? {
          register: (options) => {
            mounted.push(options);
            return () => {};
          },
        }
      : undefined,
  effect: (callback) => {
    callback();
    return () => {};
  },
};
await entry.apply(withServer);
assert.equal(mounted.length, 1, '`/plugin-custodian` 只应挂载一次');
assert.equal(mounted[0].kind, 'prefix');
assert.equal(mounted[0].path, MOUNT_PATH);
assert.equal(typeof mounted[0].handler, 'function');

// 等状态预热那一次读盘跑完，再删临时目录（避免 Windows 上的句柄占用）
await new Promise((resolve) => setTimeout(resolve, 50));
rmSync(sandbox, { recursive: true, force: true });

// ── 路由层：畸形路径编码必须是 400，不能把异常抛出去 ─────────────────────
const { createRouter } = await import('../lib/host/http.js');
const { EventEmitter } = await import('node:events');
const router = createRouter([{ method: 'GET', path: '/job/:id', handler: ({ params }) => params }]);

function fakeExchange({ url, method = 'GET', headers = {}, body = null }) {
  const res = {
    statusCode: 0,
    body: '',
    writableEnded: false,
    writeHead(status) {
      this.statusCode = status;
    },
    end(payload) {
      this.body = payload;
      this.writableEnded = true;
    },
  };
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = headers;
  req.resume = () => {};
  if (body !== null) {
    setImmediate(() => {
      req.emit('data', Buffer.from(body));
      req.emit('end');
    });
  }
  return { req, res };
}

const broken = fakeExchange({ url: '/plugin-custodian/job/%E0%A4%A' });
await router(broken.req, broken.res, { mountPath: MOUNT_PATH });
assert.equal(broken.res.statusCode, 400, '畸形百分号编码应回 400');
assert.match(JSON.parse(broken.res.body).error.message, /编码不合法/);

const okExchange = fakeExchange({ url: '/plugin-custodian/job/abc%20def' });
await router(okExchange.req, okExchange.res, { mountPath: MOUNT_PATH });
assert.equal(okExchange.res.statusCode, 200);
assert.equal(JSON.parse(okExchange.res.body).data.id, 'abc def', '路径参数应先切段再解码');

// ── 路由层：写请求的来源/类型校验（浏览器侧的 CSRF 基本防线）─────────────
const writeRouter = createRouter([{ method: 'POST', path: '/probe', handler: ({ body }) => body }]);
const probe = async (headers, body = '{"a":1}') => {
  const exchange = fakeExchange({ url: '/plugin-custodian/probe', method: 'POST', headers, body });
  await writeRouter(exchange.req, exchange.res, { mountPath: MOUNT_PATH });
  return exchange.res;
};

const noType = await probe({}, '{}');
assert.equal(noType.statusCode, 415, '没有 application/json 的写请求应被拒');
const crossSite = await probe({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' });
assert.equal(crossSite.statusCode, 403, '跨站写请求应被拒');
const foreignOrigin = await probe({
  'content-type': 'application/json',
  origin: 'http://evil.example',
  host: '127.0.0.1:57990',
});
assert.equal(foreignOrigin.statusCode, 403, 'Origin 与 Host 不一致应被拒');
const sameOrigin = await probe({
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
  origin: 'http://127.0.0.1:57990',
  host: '127.0.0.1:57990',
});
assert.equal(sameOrigin.statusCode, 200, '同源 JSON 写请求应放行');
assert.deepEqual(JSON.parse(sameOrigin.body).data, { a: 1 });

console.log(`宿主装配 ok：${routes.length} 条路由，前缀挂载 ${MOUNT_PATH}，畸形路径回 400，跨站写请求被拒`);

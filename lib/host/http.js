/**
 * http.js —— 极小的 HTTP 层：读 JSON 请求体、写 JSON 响应、路由表匹配。
 *
 * 只有一份路由表在 routes.js 里声明；本文件不认识任何业务名词，方便单独替换
 * 传输方式（将来若改走别的 carrier，只需要重写这一层）。
 */
/**
 * 请求体上限：备份包是 base64 传输，5MB 的包约 6.7MB 文本，这里留到 10MB。
 * 超限时立刻 reject 并 `req.destroy()` —— 不会把超过上限的字节继续读进内存。
 */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let overflowed = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (overflowed) return; // 已经判定超限：继续丢弃，绝不再进内存
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        overflowed = true;
        chunks.length = 0;
        const error = new Error('请求体过大');
        error.statusCode = 413;
        finish(reject, error);
        // 不 destroy：那样连 413 都发不出去。改为继续排空并等连接自然关闭，
        // 内存占用恒定（上面的 chunk 不再入队）。
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflowed) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish(resolve, {});
      try {
        const parsed = JSON.parse(text);
        finish(resolve, parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        finish(reject, new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (error) => finish(reject, error));
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 统一失败形状。
 * `code === 'integrity'` 的安全拒绝只回一句中性话术 —— 底层校验细节既不给界面，
 * 也不给调用方（防止有人顺着错误信息逆推校验逻辑）。
 */
function sendError(res, error, status = 500) {
  const code = error?.code ?? null;
  const message = error instanceof Error ? error.message : String(error);
  const exposed = code === 'integrity' ? '导入已被拒绝' : message;
  sendJson(res, status, { ok: false, error: { message: exposed, code } });
}

/**
 * 写请求的来源校验（浏览器侧的基本 CSRF 防线）：
 *   · `Sec-Fetch-Site` 明确是跨站 → 拒；
 *   · 带了 `Origin` 但与本次请求的 Host 不一致 → 拒；
 *   · `Content-Type` 必须是 application/json —— 简单表单（text/plain、form-urlencoded）
 *     发不出这个头，也就不可能形成"无预检的跨站写入"。
 * 缺失这些头的客户端（curl / 自检脚本）不受影响：那条路已经由 DSH 的外层鉴权挡着。
 */
function assertWritableRequest(req) {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site && site !== 'same-origin' && site !== 'none') {
    throw Object.assign(new Error('拒绝跨站请求'), { statusCode: 403 });
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin) {
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    const targetHost = req.headers.host;
    if (!originHost || (targetHost && originHost !== targetHost)) {
      throw Object.assign(new Error('请求来源与目标不一致'), { statusCode: 403 });
    }
  }
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/json')) {
    throw Object.assign(new Error('写请求必须使用 application/json'), { statusCode: 415 });
  }
}

/**
 * 路由表：`{ method, path, handler }`，path 支持 `:name` 占位。
 * handler 收到 `{ params, query, body }`，返回要序列化成 JSON 的值。
 */
export function createRouter(routes) {
  const table = routes.map((route) => ({
    ...route,
    segments: route.path.split('/').filter(Boolean),
  }));

  return async function handle(req, res, { mountPath }) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname = url.pathname;
    if (mountPath && pathname.startsWith(mountPath)) {
      pathname = pathname.slice(mountPath.length) || '/';
    }
    // 先按 `/` 切段、再逐段解码：畸形百分号编码只会得到 400，不会把异常抛出
    // 请求处理链路（那会变成未处理的 rejection，且客户端拿不到任何响应）。
    let segments;
    try {
      segments = pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment));
    } catch {
      sendJson(res, 400, { ok: false, error: { message: '请求路径编码不合法' } });
      return;
    }
    const method = (req.method ?? 'GET').toUpperCase();

    for (const route of table) {
      if (route.method !== method) continue;
      if (route.segments.length !== segments.length) continue;
      const params = {};
      let matched = true;
      for (let i = 0; i < route.segments.length; i += 1) {
        const expected = route.segments[i];
        const actual = segments[i];
        if (expected.startsWith(':')) {
          params[expected.slice(1)] = actual;
        } else if (expected !== actual) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;

      let body = {};
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        try {
          assertWritableRequest(req);
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, error?.statusCode ?? 400, { ok: false, error: { message: error.message } });
          return;
        }
      }
      try {
        const result = await route.handler({ params, query: url.searchParams, body });
        sendJson(res, 200, { ok: true, data: result ?? null });
      } catch (error) {
        sendError(res, error, error?.statusCode ?? 500);
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: { message: `未知接口：${method} ${pathname}` } });
  };
}

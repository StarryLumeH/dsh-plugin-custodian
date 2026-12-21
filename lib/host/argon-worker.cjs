/**
 * argon-worker.cjs —— 在独立线程里跑一次 Argon2id。
 *
 * 为什么必须是 .cjs：hash-wasm 的 UMD 产物是 CommonJS，而本包 `type: module`；
 * 用 .cjs 后缀让 Node 按 CJS 解析，`require` 才拿得到那张内联的 WASM 表。
 *
 * 这里只做一件事：收到 { h1, salt }，算完把 { h2 } 发回去；出错回 { error }。
 * 任何加密参数都不落在消息里 —— 参数固定在下方常量，减少被外部构造输入的空间。
 */
const { parentPort, workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');

const requireHere = createRequire(__filename);

const ARGON = {
  parallelism: 1,
  iterations: 2,
  memorySize: 16384,
  hashLength: 32,
  outputType: 'hex',
};

(async () => {
  try {
    const { argon2id } = requireHere('hash-wasm/dist/argon2.umd.min.js');
    const h2 = await argon2id({
      password: String(workerData?.h1 ?? ''),
      salt: String(workerData?.salt ?? ''),
      ...ARGON,
    });
    parentPort.postMessage({ h2 });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
})();

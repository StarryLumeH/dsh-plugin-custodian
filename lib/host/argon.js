/**
 * argon.js —— Argon2id 封装：默认丢进 worker_threads，绝不阻塞 DSH 主线程。
 *
 * 背景：hash-wasm 的 argon2id 是 WASM 实现，一旦开始计算，哪怕包在 Promise 里，
 * 也会把所在线程占满（16MB / 2 轮约 40ms）。备份是低频操作，但主线程被卡 40ms
 * 在设置面板里是能被感觉到的，所以统一走 Worker。
 *
 * 只有在 Worker 起不来（极少数被裁剪的运行时）时才退回本线程 —— 这是一条
 * 保功能不保体感的兜底路径，正常情况下不会走到。
 */
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';

const WORKER_URL = new URL('./argon-worker.cjs', import.meta.url);

/** 与 argon-worker.cjs 保持一致的参数（改一处必须改两处）。 */
const ARGON = {
  parallelism: 1,
  iterations: 2,
  memorySize: 16384,
  hashLength: 32,
  outputType: 'hex',
};

function deriveInline(h1, salt) {
  const require = createRequire(import.meta.url);
  const { argon2id } = require('hash-wasm/dist/argon2.umd.min.js');
  return argon2id({ password: h1, salt, ...ARGON });
}

/**
 * H2 = Argon2id(H1, salt)。
 * @param {string} h1 SHA-256 明文后的十六进制
 * @param {string} salt 16 位盐
 * @returns {Promise<string>} 十六进制小写
 */
export function deriveH2(h1, salt) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(WORKER_URL, { workerData: { h1, salt } });
    } catch {
      deriveInline(h1, salt).then(resolve, reject);
      return;
    }

    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      settle(value);
    };

    worker.once('message', (message) => {
      if (message && typeof message.h2 === 'string') finish(resolve, message.h2);
      else finish(reject, new Error(message?.error ?? 'Argon2id 计算失败'));
    });
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => {
      if (!settled && code !== 0) finish(reject, new Error(`Argon2id worker 异常退出（${code}）`));
    });
  });
}

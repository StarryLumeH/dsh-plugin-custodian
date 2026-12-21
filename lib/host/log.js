/**
 * log.js —— 「日志生成」开关的落点。
 *
 * 默认关闭：关闭时所有写日志的调用都是空操作，磁盘上不会出现任何文件。
 * 开启后每次操作追加一行到 `<data>/logs/plugin-custodian-YYYY-MM-DD.log`，导出时把
 * 目录下所有日志拼成一份（有大小上限，避免把几百 MB 塞进浏览器）。
 */
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logDir } from './paths.js';

const MAX_EXPORT_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 30;

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  };
}

export function createLogger({ isEnabled }) {
  let writeChain = Promise.resolve();

  function currentFile() {
    return join(logDir(), `plugin-custodian-${stamp().day}.log`);
  }

  function record(level, scope, message) {
    if (!isEnabled()) return;
    const { time } = stamp();
    const line = `${stamp().day} ${time} [${level}] ${scope}: ${message}\n`;
    const file = currentFile();
    writeChain = writeChain.then(
      async () => {
        await mkdir(logDir(), { recursive: true });
        await appendFile(file, line, 'utf8');
      },
      () => undefined,
    );
  }

  return {
    info: (scope, message) => record('info', scope, message),
    warn: (scope, message) => record('warn', scope, message),
    error: (scope, message) => record('error', scope, message),

    /** 日志目录里是否已有文件。 */
    async hasLogs() {
      try {
        const names = await readdir(logDir());
        return names.some((n) => n.startsWith('plugin-custodian-') && n.endsWith('.log'));
      } catch {
        return false;
      }
    },

    /** 拼一份可导出的全文（按文件名排序，截断到上限）。 */
    async readAll() {
      let names;
      try {
        names = (await readdir(logDir()))
          .filter((n) => n.startsWith('plugin-custodian-') && n.endsWith('.log'))
          .sort()
          .slice(-MAX_FILES);
      } catch {
        return '';
      }
      const chunks = [];
      let size = 0;
      for (const name of names) {
        try {
          const text = await readFile(join(logDir(), name), 'utf8');
          const piece = `===== ${name} =====\n${text}\n`;
          size += Buffer.byteLength(piece);
          if (size > MAX_EXPORT_BYTES) {
            chunks.push('…（日志超过 4 MB，已截断）\n');
            break;
          }
          chunks.push(piece);
        } catch {
          // 单个文件读失败不影响其它文件
        }
      }
      return chunks.join('');
    },

    /** 用户选好目录后落盘，返回写入路径。 */
    async exportTo(directory, fileName = 'plugin-custodian.log') {
      const text = await this.readAll();
      if (!text) return null;
      const target = join(directory, fileName);
      await writeFile(target, text, 'utf8');
      return target;
    },
  };
}

/**
 * check-imports.mjs —— 找出 import 了却没在文件里用到的名字。
 * 只为"不留死代码"这一条服务；test/ 不进 npm 包（见 files 白名单）。
 *
 * 用法：node test/check-imports.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = ['index.js', ...readdirSync(join(root, 'lib', 'host')).map((name) => join('lib', 'host', name))];
let bad = 0;

for (const file of files) {
  const source = readFileSync(join(root, file), 'utf8');
  const importRe = /import\s+\{([^}]+)\}\s+from/g;
  let match;
  while ((match = importRe.exec(source)) !== null) {
    for (const raw of match[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/).pop()?.trim();
      if (!name) continue;
      const body = source.replace(match[0], '');
      const uses = body.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
      if (uses === 0) {
        console.log(`UNUSED  ${file}: ${name}`);
        bad += 1;
      }
    }
  }
}

console.log(bad === 0 ? '所有 import 都有使用' : `${bad} 个未使用的 import`);
process.exitCode = bad === 0 ? 0 : 1;

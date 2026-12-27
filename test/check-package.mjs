/**
 * check-package.mjs —— 发布包边界守卫（把内部文档挡在 GitHub Release 的 tarball 之外）。
 *
 * npm 的规则是：只要 `package.json` 里有 `files`，它就是一个**白名单**——没写进去的
 * 目录（`docs/`、`test/`、`node_modules/`）永远不会被发布；根目录的 `.npmignore`
 * 也覆盖不了它。这个脚本把这件事变成一条可回归的断言，而不是靠记忆：
 *
 *   1. `files` 里写的每个条目都必须真实存在（防止改名后留下空指向）；
 *   2. 发布集合里不允许出现 docs/ / test/ / 打包产物；
 *   3. 运行所需文件必须齐全（入口、客户端、patch、图标、locale、宿主模块）；
 *   4. `exports` 指向的静态文件必须存在；
 *   5. 顺带打印"如果现在发布，包里会有多少文件、多大"。
 *
 * 用法：node test/check-package.mjs（已包含在 npm test 里）
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** npm 无论如何都会带上这些（在包根目录）。 */
const ALWAYS_INCLUDED = ['package.json', 'README.md', 'LICENSE'];

/** 绝不允许出现在发布包里的顶层目录。 */
const FORBIDDEN_PREFIXES = ['docs/', 'test/', 'scripts/', 'node_modules/', '.git/', '.github/', 'coverage/'];

/** 绝不允许出现在发布包里的文件名 / 后缀。 */
const FORBIDDEN_FILES = [/\.tgz$/i, /\.tmp$/i, /\.log$/i, /\.dshpm$/i, /(^|\/)\.DS_Store$/, /(^|\/)Thumbs\.db$/];

const toPosix = (value) => value.split(sep).join('/');

function walk(relativeDir) {
  const out = [];
  for (const entry of readdirSync(join(root, relativeDir), { withFileTypes: true })) {
    const rel = `${relativeDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// ── 1. 白名单条目必须存在 ─────────────────────────────────────────────────
const files = pkg.files ?? [];
assert.ok(files.length > 0, 'package.json 缺少 files 白名单：npm 会把整个仓库（含 docs/）打进包里');
for (const entry of files) {
  assert.ok(existsSync(join(root, entry)), `files 里的条目不存在：${entry}`);
}

// ── 2. 组装"如果现在发布"的文件集合 ───────────────────────────────────────
const published = new Set();
for (const entry of [...ALWAYS_INCLUDED, ...files]) {
  const target = join(root, entry);
  if (!existsSync(target)) continue;
  if (statSync(target).isDirectory()) {
    for (const file of walk(toPosix(relative(root, target)))) published.add(file);
  } else {
    published.add(toPosix(relative(root, target)));
  }
}

// ── 3. 边界断言 ───────────────────────────────────────────────────────────
for (const prefix of FORBIDDEN_PREFIXES) {
  const leaked = [...published].filter((file) => file.startsWith(prefix));
  assert.deepEqual(leaked, [], `${prefix} 必须被 files 白名单拦住，却出现了：${leaked.slice(0, 5).join(', ')}`);
}
for (const pattern of FORBIDDEN_FILES) {
  const leaked = [...published].filter((file) => pattern.test(file));
  assert.deepEqual(leaked, [], `发布包不允许包含 ${pattern}：${leaked.join(', ')}`);
}

// ── 4. 运行所需文件必须齐全 ───────────────────────────────────────────────
const required = [
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'lib/host/store.js',
  'lib/host/service.js',
  'lib/host/routes.js',
  'lib/host/backup.js',
  'lib/host/argon-worker.cjs',
  pkg.main,
  pkg.dsh?.bundle?.patch?.replace(/^\.\//, ''),
].filter(Boolean);
const missing = required.filter((file) => !published.has(toPosix(file)));
assert.deepEqual(missing, [], `发布包缺少运行文件：${missing.join(', ')}`);

// ── 5. exports 指向的文件必须存在 ─────────────────────────────────────────
for (const [key, value] of Object.entries(pkg.exports ?? {})) {
  if (typeof value !== 'string' || !value.startsWith('./') || value.includes('*')) continue;
  assert.ok(existsSync(join(root, value)), `exports["${key}"] 指向的文件不存在：${value}`);
}

// ── 6. 摘要 ───────────────────────────────────────────────────────────────
const bytes = [...published].reduce((sum, file) => sum + statSync(join(root, file)).size, 0);
console.log(
  `发布包边界 ok：${published.size} 个文件，解压后约 ${Math.round(bytes / 1024)} KB；` +
    'docs/ 与 test/ 已排除',
);

/**
 * architecture.mjs —— 结构守卫：把"分层 / 单一入口 / 单文件客户端"这些口头约定变成断言。
 *
 * 目的不是追求形式，而是防止下一次改动悄悄把依赖方向拧反：
 *   · 工具层不得反向依赖领域层或服务层；
 *   · 只有 registry.js 允许出现 pluginManager；
 *   · 每个宿主模块都必须被别处真正引用（不留孤儿）；
 *   · 客户端必须是单文件（DSH 的 Client 模块系统只认一个自包含文件）。
 *
 * 用法：node test/architecture.mjs
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const hostDir = join(root, 'lib', 'host');

/** 层号越大越靠上：依赖只允许向下（或同层）。 */
const LAYER = { tool: 1, domain: 2, service: 3, transport: 4 };
const MODULES = {
  // L1 工具层：不认识任何业务
  'paths.js': 'tool',
  'validate.js': 'tool',
  'npm.js': 'tool',
  'zip.js': 'tool',
  'tar.js': 'tool',
  'argon.js': 'tool',
  'range.js': 'tool',
  'jobs.js': 'tool',
  // L2 领域层：各自的业务关注点
  'store.js': 'domain',
  'registry.js': 'domain',
  'install-result.js': 'domain',
  'integrity.js': 'domain',
  'updates.js': 'domain',
  'release.js': 'domain',
  'force-update.js': 'domain',
  'guard.js': 'domain',
  'source-check.js': 'domain',
  'update-transaction.js': 'domain',
  'backup.js': 'domain',
  'import-plan.js': 'domain',
  'import-verify.js': 'domain',
  'reset.js': 'domain',
  'log.js': 'domain',
  // L3 编排层
  'service.js': 'service',
  // L4 传输层：不认识业务名词
  'http.js': 'transport',
  'routes.js': 'transport',
};
const files = readdirSync(hostDir);
for (const file of files) {
  if (!/\.(?:js|cjs)$/.test(file) || file.endsWith('.cjs')) continue;
  assert.ok(MODULES[file], `lib/host/${file} 没有登记分层，先想清楚它属于哪一层`);
}

/** 只抓相对导入，并归一成模块文件名（`./x.js` 与 `./lib/host/x.js` 都记作 `x.js`）。 */
function relativeImports(source) {
  const out = new Set();
  const re = /(?:^|\n)\s*import\s+(?:[^'"]*?\sfrom\s+)?['"](\.\/[^'"]+)['"]/g;
  let match;
  while ((match = re.exec(source)) !== null) out.add(match[1].replace(/^.*\//, ''));
  return out;
}

const sources = new Map();
for (const file of files) {
  if (!/\.(?:js|cjs)$/.test(file) || file.endsWith('.cjs')) continue;
  sources.set(file, readFileSync(join(hostDir, file), 'utf8'));
}

// ── 1. 依赖方向：只能向下或同层 ────────────────────────────────────────────
for (const [file, source] of sources) {
  const self = LAYER[MODULES[file]];
  for (const target of relativeImports(source)) {
    assert.ok(MODULES[target], `${file} 导入了未登记的模块 ${target}`);
    assert.ok(
      LAYER[MODULES[target]] <= self,
      `依赖方向拧反：${MODULES[file]}(${file}) → ${MODULES[target]}(${target})`,
    );
  }
}

// ── 2. 只有 registry.js 能碰 pluginManager ─────────────────────────────────
/** 去掉注释再判断：注释里写"不碰 pluginManager"不该被当成引用。 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\n)\s*\/\/[^\n]*/g, '$1');
}
for (const [file, source] of sources) {
  if (file === 'registry.js') continue;
  assert.equal(
    stripComments(source).includes('pluginManager'),
    false,
    `${file} 不应直接引用 pluginManager（只允许 registry.js）`,
  );
}

// ── 3. 每个模块都要被真正引用（不留孤儿文件）─────────────────────────────
const entrySource = readFileSync(join(root, 'index.js'), 'utf8');
const referenced = new Set(relativeImports(entrySource));
for (const source of sources.values()) for (const target of relativeImports(source)) referenced.add(target);
for (const file of sources.keys()) {
  assert.ok(referenced.has(file), `${file} 没有被任何模块引用（孤儿模块？）`);
}

// ── 4. 客户端必须是单文件：没有相对导入，且只有一次 ModuleLoader 注册 ──────
const clientSource = readFileSync(join(root, 'client.js'), 'utf8');
assert.equal(relativeImports(clientSource).size, 0, 'client.js 不能有相对导入：DSH 只装载单文件');
assert.equal(clientSource.includes('__ModuleLoader__.load('), true, 'client.js 必须通过 __ModuleLoader__ 注册');

// ── 5. 前后端同规则：客户端那份"复制"必须与 validate.js 逐字一致 ───────────
// 客户端不能 import 宿主模块（单文件），所以备注/分组规则只能抄一份；
// 这里把"抄"变成可校验的：数字或正则一旦漂移，测试立刻失败。
const validateSource = readFileSync(join(hostDir, 'validate.js'), 'utf8');
const pull = (source, pattern, label) => {
  const match = pattern.exec(source);
  assert.ok(match, `找不到 ${label}`);
  return match[1];
};
const CLIENT_RULES = [
  ['NOTE_MAX_UNITS', /const NOTE_MAX_UNITS = (\d+)/],
  ['GROUP_NAME_MAX', /const GROUP_NAME_MAX = (\d+)/],
];
for (const [name, pattern] of CLIENT_RULES) {
  assert.equal(
    pull(clientSource, pattern, `client.js ${name}`),
    pull(validateSource, new RegExp(`export const ${name} = (\\d+)`), `validate.js ${name}`),
    `${name} 在 client.js 与 validate.js 之间不一致`,
  );
}
for (const [label, clientPattern, hostPattern] of [
  ['NOTE_PATTERN', /const NOTE_PATTERN = (\/.*?\/);/, /const NOTE_PATTERN = (\/.*?\/);/],
  ['GROUP_PATTERN', /const GROUP_PATTERN = (\/.*?\/);/, /const GROUP_PATTERN = (\/.*?\/);/],
]) {
  assert.equal(
    pull(clientSource, clientPattern, `client.js ${label}`),
    pull(validateSource, hostPattern, `validate.js ${label}`),
    `${label} 在 client.js 与 validate.js 之间不一致`,
  );
}

console.log(
  `结构守卫 ok：${sources.size} 个宿主模块分 4 层，依赖全部向下；只有 registry.js 碰 pluginManager；客户端单文件；备注/分组规则前后端一致`,
);

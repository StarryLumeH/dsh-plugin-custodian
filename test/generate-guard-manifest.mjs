/**
 * generate-guard-manifest.mjs —— 生成安全守护清单（发布前运行）。
 * 清单只包含运行时需要校验的文件；不包含清单自身。
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const manifestRel = 'lib/host/guard-manifest.json';
const included = new Set(['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'package.json']);

function walk(dir, base = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, rel);
    else if (entry.isFile()) {
      if (rel === manifestRel) continue;
      if (rel.startsWith('locale/') || rel.startsWith('lib/')) included.add(rel);
    }
  }
}

for (const file of ['locale', 'lib']) {
  try {
    walk(join(root, file), file);
  } catch {
    /* 目录不存在时忽略 */
  }
}

const files = {};
for (const rel of [...included].sort()) {
  const path = join(root, ...rel.split('/'));
  if (!statSync(path).isFile()) continue;
  files[rel] = createHash('sha256').update(readFileSync(path)).digest('hex');
}
const manifest = { schemaVersion: 1, version: pkg.version, files };
writeFileSync(join(root, manifestRel), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`guard manifest: ${Object.keys(files).length} files, version ${pkg.version}`);

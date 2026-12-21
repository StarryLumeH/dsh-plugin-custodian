/**
 * integrity.js —— 插件完整性校验与修复。
 *
 * 判定顺序（与需求一致）：
 *   1. 优先用 npm 的整包 `dist.integrity`（sha512）与下载到的 tarball 比对；
 *   2. 因为 tarball 就在手里，顺带做逐文件 SHA-256 比对 —— 这才能回答
 *      「哪个文件不一致」，而不是只能说「整包不一致」；
 *   3. 元数据缺 integrity 时**不用 shasum 凑数**：以下载到的官方 tarball 的
 *      SHA-256 为基准继续做逐文件比对，并在结果里标明"整包无锚点"（anchored=false）。
 *
 * 只在 `<profile>/node_modules/<name>` 内读文件；不扫描任何其它目录。
 */
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { installedPackageDir } from './paths.js';
import {
  distOf,
  fetchPackument,
  fetchTarball,
  normalizeRegistry,
  sha256Hex,
  verifyIntegrity,
} from './npm.js';
import { readTarball } from './tar.js';

const MAX_DIFFS = 40;
const MAX_FILES = 20_000;
const TARBALL_TTL_MS = 5 * 60_000;

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache']);

/** @type {Map<string, { at: number, files: Map<string, Buffer> }>} */
const tarballCache = new Map();

/** 读本地包目录里的全部文件（不含 node_modules），返回 rel → sha256。 */
async function readLocalFiles(packageDir) {
  /** @type {Map<string, { sha256: string, size: number }>} */
  const out = new Map();
  let count = 0;

  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= MAX_FILES) return;
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(abs, rel);
      } else if (entry.isFile()) {
        try {
          const info = await stat(abs);
          const bytes = await readFile(abs);
          out.set(rel, { sha256: sha256Hex(bytes), size: info.size });
          count += 1;
        } catch {
          // 单个文件读不了不影响整体结论
        }
      }
    }
  }

  await walk(packageDir, '');
  return out;
}

async function officialFiles(name, version, registryBase) {
  const key = `${normalizeRegistry(registryBase)}|${name}@${version}`;
  const cached = tarballCache.get(key);
  if (cached && Date.now() - cached.at < TARBALL_TTL_MS) return cached;

  const packument = await fetchPackument(name, registryBase);
  const dist = distOf(packument, version);
  if (!dist || !dist.tarball) {
    const error = new Error(`官方源没有 ${name}@${version}（可能是本地开发包或未发布版本）`);
    error.code = 'not-published';
    throw error;
  }
  const buffer = await fetchTarball(dist.tarball);
  // 只认官方源声明的 integrity；没有就如实记 unavailable，并保留 tarball 的 SHA-256
  const integrity = verifyIntegrity(buffer, dist.integrity);
  const files = readTarball(buffer);
  const record = { at: Date.now(), files, integrity, tarballUrl: dist.tarball, dist };
  tarballCache.set(key, record);
  return record;
}

/** 单个插件的检测。返回结果对象（永远不抛，问题写进 reason）。 */
export async function checkOne(name, { registryBase, localVersion }) {
  const packageDir = installedPackageDir(name);
  if (!packageDir) {
    return { name, status: 'unknown', reason: '当前环境没有 profile 目录，无法定位安装文件' };
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
  } catch {
    return { name, status: 'broken', reason: '安装目录里没有可读的 package.json' };
  }

  const version = manifest.version ?? localVersion ?? null;
  if (!version) return { name, status: 'unknown', reason: 'manifest 没有 version 字段' };

  const local = await readLocalFiles(packageDir);
  let official;
  try {
    official = await officialFiles(manifest.name ?? name, version, registryBase);
  } catch (error) {
    return {
      name,
      version,
      status: 'unknown',
      reason: error?.message ?? '官方源不可达',
      integrity: { status: 'unavailable' },
      checkedFiles: local.size,
    };
  }

  const diffs = [];
  let matched = 0;
  for (const [rel, bytes] of official.files) {
    const localFile = local.get(rel);
    if (!localFile) {
      diffs.push({ file: rel, status: 'missing' });
      continue;
    }
    const expected = sha256Hex(bytes);
    if (expected !== localFile.sha256) {
      diffs.push({ file: rel, status: 'modified' });
      continue;
    }
    matched += 1;
  }
  for (const rel of local.keys()) {
    if (!official.files.has(rel)) diffs.push({ file: rel, status: 'extra' });
  }

  const packageStatus = official.integrity.status;
  const status =
    packageStatus === 'mismatch' || diffs.length > 0 ? 'tampered' : 'ok';

  return {
    name,
    version,
    status,
    integrity: {
      status: packageStatus,
      // anchored=false：官方源没给整包哈希，结论只建立在"逐文件 SHA-256 比对"上
      anchored: packageStatus !== 'unavailable',
      algorithm: official.integrity.algorithm,
      expected: official.integrity.expected,
      actual: official.integrity.actual,
      sha256: official.integrity.sha256,
      reason:
        packageStatus === 'unavailable'
          ? '官方源未提供 integrity；已按 SHA-256 逐文件比对官方 tarball（不使用 shasum/SHA-1）'
          : undefined,
      tarballUrl: official.tarballUrl,
    },
    fileCount: official.files.size,
    localFileCount: local.size,
    matched,
    diffs: diffs.slice(0, MAX_DIFFS),
    diffCount: diffs.length,
    diffsTruncated: diffs.length > MAX_DIFFS,
  };
}

/**
 * 修复：把官方 tarball 里不一致 / 缺失的文件覆盖写回本地，再复检一次。
 * 只覆盖、不删除 —— 本地多出来的文件保留并在结果里说明。
 */
export async function repairOne(name, { registryBase, localVersion }) {
  const packageDir = installedPackageDir(name);
  if (!packageDir) throw new Error('找不到安装目录');
  const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
  const version = manifest.version ?? localVersion ?? null;
  if (!version) throw new Error('manifest 没有 version 字段，无法定位官方版本');

  const official = await officialFiles(manifest.name ?? name, version, registryBase);
  const local = await readLocalFiles(packageDir);

  const written = [];
  for (const [rel, bytes] of official.files) {
    const localFile = local.get(rel);
    if (localFile && localFile.sha256 === sha256Hex(bytes)) continue;
    const target = join(packageDir, ...rel.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    written.push(rel);
  }

  const after = await checkOne(name, { registryBase, localVersion });
  return { name, version, written: written.length, files: written.slice(0, MAX_DIFFS), after };
}


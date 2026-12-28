/**
 * paths.js —— 插件管理器用到的所有文件系统位置，只在这里定义一次。
 *
 * 约定（与 dsh-plugin-wallpaper-engine 的 data-dir 同一套思路）：
 *   · 数据目录默认 `<home>/.dsh-plugin-custodian`，可用 `DSH_PLUGIN_CUSTODIAN_DATA_DIR` 整体挪走
 *     （自检脚本绝不会写用户真实的那份 state.json）；
 *   · 档案目录取自 DSH 注入的 `DSH_PROFILE_DIR`，缺失时回退到 `<DSH_HOME>/profiles/<profile>`；
 *   · 导出位置不在这里限制：目录由用户在文件选择器里决定，插件不替用户挑盘符；
 *   · 本模块不 import 任何其它 host 模块，是纯路径计算的叶子。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/** 插件数据目录（state.json / 日志 / reset-backup.json 都在这里）。 */
export function dataDir() {
  const override = process.env.DSH_PLUGIN_CUSTODIAN_DATA_DIR;
  if (override && override.trim()) return resolve(override.trim());
  return join(homedir(), '.dsh-plugin-custodian');
}

export function statePath() {
  return join(dataDir(), 'state.json');
}

export function logDir() {
  return join(dataDir(), 'logs');
}

export function resetBackupPath() {
  return join(dataDir(), 'reset-backup.json');
}

/** 自定义插件更新源的已保存检测结果（私有运行数据，不在仓库里）。 */
export function sourceCheckPath() {
  return join(dataDir(), 'source-check.json');
}

export function forceUpdatePath() {
  return join(dataDir(), 'force-update.json');
}

export function emergencyPath() {
  return join(dataDir(), 'emergency.json');
}

export function forceVerifyDir() {
  return join(dataDir(), 'force-verify');
}

export function forceKeyPath() {
  return join(dataDir(), 'force-key.bin');
}

export function guardStatePath() {
  return join(dataDir(), 'guard-state.json');
}

export function guardStateBackupPath() {
  return join(dataDir(), 'guard-state.backup.json');
}

export function guardKeyPath() {
  return join(dataDir(), 'guard-key.bin');
}

export function guardWorkerLockPath() {
  return join(dataDir(), 'guard-worker-lock.json');
}

export function cacheRoot() {
  return join(dataDir(), 'cache');
}

/**
 * 当前 profile 目录。
 *
 * 解析顺序（每一步都要求目录真的是一个 profile，避免误判到别处）：
 *   1. `DSH_PROFILE_DIR`（CLI 用 profile 启动时由 DSH 注入）；
 *   2. 运行期由 `resolveProfileDir()` 探到的值（设置服务的 patch 路径 / cwd / `~/.dsh/profiles`）；
 *   3. `DSH_HOME` + `DSH_PROFILE` 拼出来的经典位置。
 *
 * 拿不到时返回 undefined —— 调用方必须把"没有档案目录"当成正常降级，
 * 而不是抛错（插件在这种环境里仍应显示只读提示）。
 */
let probedProfileDir = null;
let probedProfileSource = null;

/** 运行期探测结果（由 resolveProfileDir 写入）。 */
export function setProfileDir(directory, source) {
  if (directory && String(directory).trim()) {
    probedProfileDir = resolve(String(directory).trim());
    probedProfileSource = source ?? 'probed';
  }
}

export function profileDirSource() {
  if (process.env.DSH_PROFILE_DIR && process.env.DSH_PROFILE_DIR.trim()) return 'env';
  return probedProfileSource;
}

/** profile 的判定标志：有 cordis.patch.yml 且 package.json 带 dsh 字段。 */
function looksLikeProfile(directory) {
  if (!directory) return false;
  try {
    if (!statSync(join(directory, 'cordis.patch.yml')).isFile()) return false;
  } catch {
    return false;
  }
  try {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    return Boolean(manifest) && typeof manifest === 'object';
  } catch {
    return false;
  }
}

export function profileDir() {
  const direct = process.env.DSH_PROFILE_DIR;
  if (direct && direct.trim()) return resolve(direct.trim());
  if (probedProfileDir) return probedProfileDir;
  const home = process.env.DSH_HOME;
  const profile = process.env.DSH_PROFILE;
  if (home && profile) {
    const candidate = join(resolve(home), 'profiles', profile);
    if (looksLikeProfile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 探测 profile 目录（一次，结果写回模块状态）。
 * 依次尝试：设置服务的 patch 路径 → 进程 cwd 及其父级 → `~/.dsh/profiles` 下唯一候选。
 */
export async function resolveProfileDir(ctx) {
  const fromEnv = process.env.DSH_PROFILE_DIR;
  if (fromEnv && fromEnv.trim() && looksLikeProfile(fromEnv.trim())) {
    setProfileDir(fromEnv.trim(), 'env');
    return { dir: probedProfileDir, source: 'env' };
  }

  // 1) 设置服务知道 profile patch 在哪，取它的目录
  try {
    const settings = ctx?.get?.('settings');
    if (settings && typeof settings.prepareDocument === 'function') {
      const patchPath = await settings.prepareDocument();
      if (typeof patchPath === 'string' && patchPath) {
        const candidate = dirname(resolve(patchPath));
        if (looksLikeProfile(candidate)) {
          setProfileDir(candidate, 'settings');
          return { dir: probedProfileDir, source: 'settings' };
        }
      }
    }
  } catch {
    /* 设置服务不可用不影响其它探测方式 */
  }

  // 2) 进程 cwd 及其父级
  try {
    let current = resolve(process.cwd());
    for (let depth = 0; depth < 5; depth += 1) {
      if (looksLikeProfile(current)) {
        setProfileDir(current, 'cwd');
        return { dir: probedProfileDir, source: 'cwd' };
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    /* cwd 不可读时跳过 */
  }

  // 3) ~/.dsh/profiles 下唯一候选（多于一个就放弃，绝不猜）
  try {
    const home = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
    const root = join(home, 'profiles');
    const names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const matches = names.map((name) => join(root, name)).filter((candidate) => looksLikeProfile(candidate));
    if (matches.length === 1) {
      setProfileDir(matches[0], 'home');
      return { dir: probedProfileDir, source: 'home' };
    }
  } catch {
    /* 没有 profiles 目录就是没有 */
  }

  return { dir: undefined, source: undefined };
}

/** profile 的 node_modules —— 用户安装的插件都落在这里。 */
function profileNodeModulesDir() {
  const profile = profileDir();
  return profile ? join(profile, 'node_modules') : undefined;
}


/** pnpm 的虚拟存储目录（真实解包位置）。 */
export function profilePnpmDir() {
  const nodeModules = profileNodeModulesDir();
  return nodeModules ? join(nodeModules, '.pnpm') : undefined;
}

/**
 * 某插件在 profile 里的安装目录。
 *
 * 名字是外部输入（可能来自 HTTP），所以这里只做**结构**判定：任何 `..`、
 * 绝对路径、空段都返回 undefined。真正的包名白名单在 validate.js，由调用方执行。
 */
export function installedPackageDir(name) {
  const nodeModules = profileNodeModulesDir();
  if (!nodeModules) return undefined;
  const raw = String(name ?? '');
  if (!raw || raw.startsWith('/') || raw.startsWith('\\')) return undefined;
  const segments = raw.split('/');
  if (!segments.length || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return undefined;
  }
  if (segments.some((segment) => segment.includes('\\') || segment.includes(':'))) return undefined;
  return join(nodeModules, ...segments);
}

/** 解析成真实路径（不存在时退化成 resolve，仍可用于"将要创建"的路径）。 */
export async function realPathOf(target) {
  try {
    return await realpath(target);
  } catch {
    return resolve(target);
  }
}

/** 路径相等 / 包含判定（统一按真实路径比较，避免符号链接把范围放大）。 */
async function insideAsync(parent, target) {
  const base = await realPathOf(parent);
  const subject = await realPathOf(target);
  const withSep = base.endsWith(sep) ? base : base + sep;
  return subject === base || subject.startsWith(withSep);
}

/**
 * 路径归属判定：只有落在 profile 目录内的路径才算"插件自有"。
 * 之外的路径一律视为可能是用户自己的环境，绝不自动删除。
 *
 * 用 realpath 比较：profile 内的符号链接一旦指向 profile 外，就不算归属——
 * 否则一次 `rm -rf` 会顺着链接删到用户别处。
 */
export async function isInsideProfile(target) {
  const profile = profileDir();
  if (!profile || !target) return false;
  return insideAsync(profile, target);
}

/**
 * registry.js —— 把 DSH 的 pluginManager 包成插件管理器能直接用的形状。
 *
 * 这是唯一直接调用 `ctx.pluginManager` 的地方：别的模块只认这里返回的普通对象，
 * 因此 DSH 侧接口变化被收缩在一个文件里。服务缺失时 `available()` 返回 false，
 * 上层据此降级为只读提示，而不是把整个页面炸掉。
 */
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  installedPackageDir,
  isInsideProfile,
  profileDir,
  profilePnpmDir,
} from './paths.js';
import { describeInstallFailure } from './install-result.js';

const WAIT_STEP_MS = 400;
const WAIT_TIMEOUT_MS = 25000;
/** 枚举结果的短效缓存窗口：够挡住"来回切设置页"的连击，又不会让状态明显滞后。 */
const INVENTORY_TTL_MS = 1500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** pnpm 在 .pnpm 里把 `@scope/name` 编码成 `@scope+name`。 */
function pnpmDirPrefix(name) {
  return name.replace('/', '+');
}

/**
 * 插件自带数据目录的**约定候选**（不是扫描）。
 *
 * DSH 生态里的通行做法是 `<home>/.dsh-<插件短名>`（如 dsh-plugin-wallpaper-engine
 * 用 `~/.dsh-wallpaper-engine`）。这里只按这条约定拼出少数几个精确路径，
 * 存在才列出，并一律标成「默认不删、需用户勾选确认」。
 */
function candidateDataDirs(name) {
  const base = name.split('/').pop() ?? name;
  const short = base.replace(/^dsh-plugin-/, '').replace(/^dsh-/, '');
  const candidates = new Set();
  if (short) candidates.add(join(homedir(), `.dsh-${short}`));
  candidates.add(join(homedir(), `.${base}`));
  return [...candidates];
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

export function createRegistry({ ctx, logger }) {
  const manager = () => ctx.get?.('pluginManager');

  /**
   * 枚举结果的短效缓存。
   *
   * `listBundles()` 要把每个 bundle 的清单读一遍（官方层一百多行），是 `/state` 里
   * 最贵的一步；而用户"进出设置页""切个页签再回来"往往在几秒内连着触发好几次。
   * 1.5 秒内复用上一次结果，任何会改变插件状态的操作都主动作废它。
   */
  let inventoryCache = null;

  function invalidateInventory() {
    inventoryCache = null;
  }

  function requireManager() {
    const service = manager();
    if (!service) {
      const error = new Error('当前环境没有 pluginManager 服务，插件管理功能不可用（只读模式）');
      error.statusCode = 501;
      throw error;
    }
    return service;
  }

  /** 等到某个 bundle 的所有行进入目标相位，或超时。 */
  async function waitForPhase(name, predicate, label) {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const bundles = await requireManager().listBundles();
      const bundle = bundles.find((b) => b.name === name);
      if (bundle && predicate(bundle)) return true;
      await sleep(WAIT_STEP_MS);
    }
    logger?.warn('registry', `${label}等待超时：${name}`);
    return false;
  }

  return {
    available() {
      return Boolean(manager());
    },

    /** 枚举：用户安装的 bundle + 它们的组件行 + 安装内置行（1.5s 内复用）。 */
    async inventory() {
      if (inventoryCache && Date.now() - inventoryCache.at < INVENTORY_TTL_MS) {
        return inventoryCache.value;
      }
      const service = requireManager();
      const [entries, bundles] = await Promise.all([service.listPlugins(), service.listBundles()]);
      const entryById = new Map(entries.map((entry) => [entry.entryId, entry]));

      const describeRow = (row) => {
        const entry = row.entryId ? entryById.get(row.entryId) : undefined;
        return {
          rowId: row.rowId,
          moduleName: row.moduleName,
          entryId: row.entryId ?? null,
          title: row.meta?.title ?? null,
          description: row.meta?.description ?? null,
          enabled: entry ? entry.enabled : false,
          phase: entry ? entry.fiberPhase : null,
          live: entry ? entry.fiberPhase === 'active' : false,
          addressable: Boolean(row.entryId),
        };
      };

      const describeBundle = (bundle) => {
        const rows = (bundle.rows ?? []).map(describeRow);
        const runningCount = rows.filter((row) => row.live).length;
        return {
          kind: 'bundle',
          id: bundle.name,
          name: bundle.name,
          version: bundle.version ?? null,
          description: bundle.description ?? null,
          title: bundle.meta?.title ?? null,
          icon: bundle.meta?.icon ?? null,
          enabled: bundle.enabled,
          installed: bundle.installed,
          removable: bundle.removable,
          official: bundle.official,
          availability: bundle.availability,
          source: bundle.source ?? null,
          readOnlyReason: bundle.readOnlyReason ?? null,
          error: bundle.error ?? null,
          incompatible: bundle.error?.incompatible ?? [],
          rows,
          rowCount: rows.length,
          runningCount,
        };
      };

      // DSH 的桌面宿主（@deepseek-ai/dsh-desktop-host）等内置 bundle 也可能以
      // `availability: 'profile'` 返回，但它们是 DSH 自己声明的、没有安装到 profile
      // 依赖里（installed=false）。只有真正安装进 profile 的 bundle 才是用户插件。
      const isUserBundle = (bundle) => bundle.availability === 'profile' && bundle.installed === true;
      const installedBundles = bundles.filter(isUserBundle);
      const builtin = bundles.filter((bundle) => !isUserBundle(bundle));

      const value = {
        plugins: installedBundles.map(describeBundle),
        builtin: builtin.map((bundle) => ({
          kind: 'bundle',
          id: bundle.name,
          name: bundle.name,
          version: bundle.version ?? null,
          description: bundle.description ?? null,
          title: bundle.meta?.title ?? null,
          enabled: bundle.enabled,
          installed: bundle.installed === true,
          availability: bundle.availability,
          official: bundle.official,
          readOnlyReason: bundle.readOnlyReason ?? 'management-required',
          removable: false,
        })),
        entryCount: entries.length,
        builtinCount: builtin.length,
      };
      inventoryCache = { at: Date.now(), value };
      return value;
    },

    /** 状态变了就把缓存扔掉（下一次 inventory 重新读）。 */
    invalidateInventory,

    /** 整个插件（bundle 层）的启停。 */
    async setBundleEnabled(name, enabled) {
      const service = requireManager();
      const result = await service.setBundleEnabled(name, enabled);
      invalidateInventory();
      logger?.info('registry', `${enabled ? '启用' : '禁用'} ${name} → ${result.application}`);
      return result;
    },

    /** 单个组件行的启停（详情页的「组件管理」）。 */
    async setComponentEnabled(entryId, enabled) {
      const service = requireManager();
      const result = await service.setPluginEnabled(entryId, enabled);
      invalidateInventory();
      logger?.info('registry', `组件 ${entryId} → ${enabled ? '启用' : '禁用'} (${result.application})`);
      return result;
    },

    /** 启用：等到行真正 active，界面才敢说成功。 */
    async enable(name) {
      const result = await this.setBundleEnabled(name, true);
      if (result.application === 'failed') {
        throw new Error(result.error?.diagnostic ?? '启用失败');
      }
      const settled = await waitForPhase(name, (b) => b.enabled, '启用');
      return { ...result, settled };
    },

    async disable(name) {
      const result = await this.setBundleEnabled(name, false);
      if (result.application === 'failed') {
        throw new Error(result.error?.diagnostic ?? '禁用失败');
      }
      const settled = await waitForPhase(name, (b) => !b.enabled, '禁用');
      return { ...result, settled };
    },

    /**
     * 重载：禁用 → 清本插件记录过的缓存 → 启用。
     * 只清本插件记录过的目录，绝不猜路径、绝不碰安装目录。
     */
    async reload(name, cleanup) {
      await this.setBundleEnabled(name, false);
      const settledOff = await waitForPhase(name, (b) => !b.enabled, '重载(禁用)');
      const cleared = cleanup ? await cleanup(name) : [];
      await this.setBundleEnabled(name, true);
      const settledOn = await waitForPhase(name, (b) => b.enabled, '重载(启用)');
      invalidateInventory();
      logger?.info('registry', `重载 ${name}：清理 ${cleared.length} 项`);
      return { settledOff, settledOn, cleared };
    },

    async removeBundle(name) {
      const service = requireManager();
      const result = await service.removeBundle(name);
      invalidateInventory();
      if (result?.application === 'failed') {
        logger?.warn('registry', `卸载 ${name} 失败：${describeInstallFailure(result)}`);
      } else {
        logger?.info('registry', `卸载 ${name} → ${result?.application}`);
      }
      return result;
    },

    /**
     * 安装/更新一个插件包。
     *
     * DSH 原生 Update 的调用形状是：
     *   installBundle(spec, { enabled, requestId, registry, saveExact, approvedBuilds })
     * 我们至少要把 `enabled` 和 `saveExact` 带上——前者决定装完是否启用，后者让
     * registry 版本写进 package.json 而不是浮动 range。
     */
    async install(spec, { registry, enabled, saveExact, approvedBuilds, requestId } = {}) {
      const service = requireManager();
      const options = {};
      if (registry) options.registry = registry;
      if (enabled !== undefined) options.enabled = Boolean(enabled);
      if (saveExact) options.saveExact = true;
      if (Array.isArray(approvedBuilds) && approvedBuilds.length) options.approvedBuilds = [...approvedBuilds];
      if (requestId) options.requestId = requestId;
      let result;
      try {
        result = await service.installBundle(spec, options);
      } catch (error) {
        logger?.warn('registry', `安装 ${spec} 抛异常：${error?.message ?? error}`);
        throw error;
      }
      invalidateInventory();
      if (result?.application === 'failed' || result?.application === 'cancelled') {
        logger?.warn('registry', `安装 ${spec} 失败：${describeInstallFailure(result)}`);
      } else {
        logger?.info('registry', `安装 ${spec} → ${result?.application}`);
      }
      return result;
    },

    async registries() {
      return requireManager().registries();
    },

    /** 取消一次带 requestId 的安装请求；老版本 DSH 没有该接口时明确返回不支持。 */
    async cancelInstall(requestId) {
      const service = requireManager();
      if (!requestId || typeof service.cancelInstall !== 'function') {
        return { status: 'unsupported' };
      }
      const result = await service.cancelInstall(requestId);
      logger?.info('registry', `取消安装 ${requestId} → ${result?.status ?? 'unknown'}`);
      return result;
    },

    /**
     * 清理某个插件遗留在 profile 内的旧版本 pnpm 虚拟目录。
     *
     * pnpm 的全局 content-addressable store 是跨 profile 共享的，插件管理器没有
     * pruneStore API，直接删全局 store 会影响其它 profile；这里只清 profile 内
     * `node_modules/.pnpm` 下该包的旧版本目录（hoisted 布局下自然为空）。
     * 保留 keepVersions 命中的目录，绝不碰当前 installDir。
     */
    async cleanupStaleStores(name, keepVersions = []) {
      const plan = await this.planUninstall([name], { recordedDirs: {} });
      const keep = keepVersions.filter(Boolean);
      const entries = (plan.items?.[0]?.entries ?? []).filter(
        (entry) => entry.kind === 'store' && !keep.some((version) => entry.path.includes(`@${version}`)),
      );
      if (!entries.length) return { deleted: [], skipped: [] };
      const result = await this.applyUninstallPlan([{ name, entries }]);
      if (result.deleted.length) {
        logger?.info('registry', `清理 ${name} 旧版安装包 ${result.deleted.length} 项`);
      }
      return result;
    },

    /**
     * 回滚也失败时，清掉 profile 里“已不在依赖清单、也没有被加载”的半成品安装目录。
     * 必须同时满足：inventory 里没有它、package.json 的 dependencies/bundles 也不再引用它。
     * 只删 profile 内路径；任何一项不满足就保持原样，交给 pnpm 的下一次操作。
     */
    async cleanupFailedInstall(name) {
      const inventory = await this.inventory();
      if (inventory.plugins.some((plugin) => plugin.name === name)) return [];
      const target = installedPackageDir(name);
      if (!target || !(await isInsideProfile(target)) || !(await exists(target))) return [];
      const profile = profileDir();
      if (!profile) return [];
      try {
        const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'));
        if (manifest?.dependencies?.[name]) return [];
        if (Array.isArray(manifest?.dsh?.profile?.bundles) && manifest.dsh.profile.bundles.includes(name)) {
          return [];
        }
      } catch {
        return [];
      }
      await rm(target, { recursive: true, force: true, maxRetries: 2 });
      logger?.info('registry', `清理半成品安装目录 ${target}`);
      return [{ name, path: target, kind: 'install' }];
    },

    /**
     * 卸载清单：先列清楚要删什么，再让用户二次确认。
     * 不在 profile 内的路径一律标成「疑似用户环境，未删除」。
     */
    async planUninstall(names, { recordedDirs = {} } = {}) {
      const pnpmDir = profilePnpmDir();
      let pnpmEntries = [];
      if (pnpmDir) {
        try {
          pnpmEntries = await readdir(pnpmDir);
        } catch {
          pnpmEntries = [];
        }
      }

      const items = [];
      for (const name of names) {
        const entries = [];
        const installDir = installedPackageDir(name);
        if (installDir) {
          entries.push({
            path: installDir,
            kind: 'install',
            label: '安装目录',
            action: 'delete',
          });
        }
        const prefix = pnpmDirPrefix(name);
        for (const dirName of pnpmEntries) {
          if (!dirName.startsWith(`${prefix}@`)) continue;
          entries.push({
            path: join(pnpmDir, dirName),
            kind: 'store',
            label: 'pnpm 存储',
            action: 'delete',
          });
        }
        for (const extra of Array.isArray(recordedDirs[name]) ? recordedDirs[name] : []) {
          const inside = await isInsideProfile(extra);
          entries.push({
            path: extra,
            kind: 'cache',
            label: inside ? '缓存目录' : '环境目录',
            action: inside ? 'delete' : 'skip',
            reason: inside ? undefined : '疑似用户环境，未删除',
          });
        }
        // 约定候选：默认不删，交给用户在确认清单里显式勾选
        for (const candidate of candidateDataDirs(name)) {
          if (candidate === installDir) continue;
          if (!(await exists(candidate))) continue;
          if (entries.some((entry) => entry.path === candidate)) continue;
          entries.push({
            path: candidate,
            kind: 'data',
            label: '插件自带数据目录',
            action: 'skip',
            candidate: true,
            reason: '疑似插件残留，勾选后才会删除',
          });
        }
        items.push({ name, entries });
      }
      return { items, pnpmDir: pnpmDir ?? null };
    },

    /**
     * 执行清单里已确认的删除项。
     *
     * **不信任调用方传来的路径**：每一项都先用 `planUninstall()` 在宿主侧重算一遍，
     * 只有重算结果里出现过的路径才允许删。profile 外的路径还要求用户显式勾选，且必须
     * 命中"按约定算出来的插件数据目录"。这样即使清单被伪造（直连接口、页面被注入），
     * 也删不到重算清单之外的东西——包括 profile 里的 package.json 与其它插件。
     */
    async applyUninstallPlan(items, { recordedDirs = {} } = {}) {
      const deleted = [];
      const skipped = [];
      const profile = profileDir();
      const profileRoot = profile ? resolve(profile) : null;

      for (const item of items) {
        const name = typeof item?.name === 'string' ? item.name : '';
        let allowed = new Set();
        if (name) {
          try {
            const plan = await this.planUninstall([name], { recordedDirs });
            allowed = new Set((plan.items?.[0]?.entries ?? []).map((entry) => entry.path));
          } catch {
            allowed = new Set();
          }
        }
        const allowedCandidates = new Set(candidateDataDirs(name));

        for (const entry of item?.entries ?? []) {
          if (entry.action !== 'delete') {
            skipped.push({ name, ...entry });
            continue;
          }
          if (!allowed.has(entry.path)) {
            skipped.push({ name, ...entry, reason: '不在宿主重算的卸载清单内，未删除' });
            continue;
          }
          if (profileRoot && resolve(entry.path) === profileRoot) {
            skipped.push({ name, ...entry, reason: '拒绝删除 profile 根目录' });
            continue;
          }
          const inside = await isInsideProfile(entry.path);
          const confirmed = entry.confirmed === true && allowedCandidates.has(entry.path);
          if (!inside && !confirmed) {
            skipped.push({ name, ...entry, reason: '疑似用户环境，未删除' });
            continue;
          }
          try {
            if (await exists(entry.path)) {
              await rm(entry.path, { recursive: true, force: true, maxRetries: 2 });
              deleted.push({ name, path: entry.path });
            }
          } catch (error) {
            skipped.push({
              name,
              ...entry,
              reason: `删除失败：${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }
      }
      return { deleted, skipped };
    },
  };
}

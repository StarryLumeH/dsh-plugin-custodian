/**
 * service.js —— 业务编排层：把存储、registry、jobs、完整性、更新、备份、重置
 * 拼成界面直接调用的操作。它不认识 HTTP，也不认识 React。
 *
 * 每个会动档案或联网的动作都返回 `{ jobId }`，由界面轮询进度；
 * 只读或瞬时完成的动作直接返回结果。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { dataDir, profileDir, profileDirSource } from './paths.js';
import { DEFAULT_GROUP } from './store.js';
import {
  BackupRejected,
  PACKAGE_EXTENSION,
  buildPackage,
  formatTimestamp,
  openPackage,
} from './backup.js';
import { planImport } from './import-plan.js';
import { buildVerifiedPlan, createImportVerifier, hashPlan } from './import-verify.js';
import { createUpdateTransaction } from './update-transaction.js';
import { createForceService } from './force-update.js';
import { checkOne, repairOne } from './integrity.js';
import { describeInstallFailure } from './install-result.js';
import { probePluginSource, probeRegistry, resolvePackument } from './npm.js';
import { evaluateUpdates } from './updates.js';
import {
  SELF_RELEASES_URL,
  buildInstallCommand,
  evaluateRelease,
  fetchLatestRelease,
} from './release.js';
import {
  applyCustomSourceFlags,
  createSourceCheckRecord,
  matchSourceCheck,
  readSourceCheck,
  removeSourceCheck,
  writeSourceCheck,
} from './source-check.js';
import {
  GROUP_COUNT_MAX,
  isValidPackageName,
  normalizeCustomSourceUrl,
  normalizeNote,
  validateChannel,
  validateGroupName,
} from './validate.js';

function badRequest(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

/** 备份内容的指纹：核验与执行必须是同一份文件（同一个 base64 字符串）。 */
function digestOf(data) {
  return createHash('sha256').update(String(data ?? ''), 'utf8').digest('hex');
}

/**
 * 导入会话锁。
 *
 * 从"选中文件、算出预览"开始，一直持有到导入结束（或用户取消）。同一时刻只允许
 * 一个导入会话：多标签页、刷新重开、直接打接口都绕不过去。
 *
 * 锁带 id：预览返回给前端，真正导入时必须带同一个 id；否则视为过期会话。
 * 预览超过 10 分钟没有推进则自动作废，避免用户关掉页面后永久占锁。
 */
let importLock = null;

const IMPORT_BUSY = '已有导入任务正在进行，请稍后再试';
const IMPORT_SESSION_TTL_MS = 10 * 60 * 1000;

function importBusy(message = IMPORT_BUSY) {
  return Object.assign(new Error(message), { statusCode: 409, code: 'import-busy' });
}

function importSessionLost() {
  return Object.assign(new Error('导入会话已失效，请重新选择文件'), {
    statusCode: 409,
    code: 'import-lock-lost',
  });
}

/** 核验或执行时发现"这次带来的不是预览时那份文件"。 */
function sessionChanged() {
  return Object.assign(new Error('备份文件已变化，请重新选择文件'), {
    statusCode: 409,
    code: 'import-session-changed',
  });
}

/** 只释放自己那把锁：并发的另一个会话不会误放。 */
function releaseImportLock(id) {
  if (!importLock) return;
  if (id && importLock.id !== id) return;
  importLock = null;
}

/**
 * 全局变更互斥（一个宿主进程一把锁）。
 *
 * 导入会话锁只解决"两份导入"，解决不了"导入的同时在卸载 / 重置 / 批量更新"——
 * 那几种操作都会动 profile 与 state.json，撞在一起会互相覆盖。这里统一串行化：
 * 长任务开始前拿锁，结束（成功或失败）释放；第二个请求直接 409。
 */
let mutationLock = null;

function beginMutation(label) {
  if (mutationLock) {
    throw Object.assign(new Error(`已有任务正在进行（${mutationLock.label}），请等它结束后再试`), {
      statusCode: 409,
      code: 'busy',
    });
  }
  const token = { label };
  mutationLock = token;
  return () => {
    if (mutationLock === token) mutationLock = null;
  };
}

/**
 * 导出位置：用户选哪儿就写哪儿。
 * 目录由文件选择器决定，插件不替用户挑盘符、不做白名单——只要求给了一个非空字符串。
 */
function exportDir(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw badRequest('没有选择导出位置');
  return resolve(raw.trim());
}

export function createService({
  ctx,
  store,
  registry,
  jobs,
  logger,
  reset,
  selfName,
  selfVersion,
  importVerifier = null,
  force = null,
  guard = null,
}) {
  let activeResetRestoreJob = null;
  const forceService =
    force ??
    createForceService({
      selfVersion,
      logger,
      get profileName() {
        return selfProfileName();
      },
    });
  const guardService =
    guard ?? {
      ready: async () => {},
      ping: async () => true,
      isLocked: () => false,
      state: async () => ({
        status: 'active',
        lock: 0,
        reason: '',
        guardianCount: 4,
        guardians: [
          { id: 'integrity', status: 'running' },
          { id: 'dsh', status: 'degraded' },
          { id: 'force', status: 'running' },
          { id: 'redshield', status: 'running' },
        ],
        lastCheckAt: 0,
        lastDeepCheckAt: 0,
        workerAlive: true,
        selfVersion,
        dshProtected: false,
        dshBaselineReady: false,
        pluginFiles: 0,
      }),
      checkNow: async () => ({ ok: true, state: null }),
    };
  const installed = async () => (await registry.inventory()).plugins;

  const activeCustomSourceNames = (state) =>
    Object.keys(state.customSources ?? {}).filter(
      (name) => !(state.ignoredCustomSources ?? []).includes(name),
    );

  /** 自定义源配置变化后，把已保存检测清单里的 customSource 标记同步写回。 */
  async function syncSavedCustomSourceFlags(state) {
    const saved = await readSourceCheck();
    if (!saved) return;
    const synced = applyCustomSourceFlags(saved, activeCustomSourceNames(state));
    if (JSON.stringify(synced) !== JSON.stringify(saved)) await writeSourceCheck(synced);
  }

  /** 更新事务的领域实现：移除 → 安装 → 复核 → 回滚 → 清残留。 */
  const updateTransaction = createUpdateTransaction({ registry, logger });

  /** 导入核验：把备份名单逐个拿到插件源上查，只留存在的插件与版本。 */
  const verifier =
    importVerifier ??
    createImportVerifier({
      probeChannel: probeRegistry,
      fetchPackage: resolvePackument,
      logger,
    });

  /** `pluginManager.registries()` 单次约 0.5s，只按需拉取并缓存 30 秒。 */
  const REGISTRIES_TTL_MS = 30_000;
  let registriesCache = null;

  function assertNotSelf(names, action) {
    if (names.includes(selfName)) {
      throw badRequest(`不能对插件管理器自身执行「${action}」——请先关闭本页面或换一个插件`);
    }
  }

  /** DSH 版本：优先读 Client 模块图的 release，读不到就留空（界面显示"未知"）。 */
  function dshVersion() {
    try {
      const graph = ctx.get?.('clientModules')?.graph?.();
      const version = graph?.release?.version;
      return typeof version === 'string' && version ? version : null;
    } catch {
      return null;
    }
  }

  function normalizeNames(raw) {
    if (!Array.isArray(raw)) throw badRequest('names 必须是数组');
    const names = [...new Set(raw.filter((name) => typeof name === 'string' && name.trim()).map((n) => n.trim()))];
    if (!names.length) throw badRequest('没有选中任何插件');
    if (names.length > 200) throw badRequest('一次最多操作 200 个插件');
    // 只卡长度：卸载要能处理已存在的大写包名，路径穿越由 installedPackageDir 挡。
    for (const name of names) {
      if (name.length > 214) throw badRequest('插件名过长');
    }
    return names;
  }

  function selfProfileName() {
    const fromEnv = process.env.DSH_PROFILE?.trim();
    if (fromEnv) return fromEnv;
    const dir = profileDir();
    return dir ? basename(dir) : 'desktop';
  }

  /**
   * 只允许操作插件清单里“用户安装、非只读”的 bundle。
   * DSH 桌面端的 @deepseek-ai/dsh-desktop-host 等内置 bundle 也在 listBundles 里，
   * 但它们不是用户插件；防住直连接口时误把宿主组件停掉。
   */
  async function assertWritablePlugins(names, action) {
    const inventory = await registry.inventory();
    const builtin = new Set((inventory.builtin ?? []).map((item) => item.name));
    const readonly = new Map(
      (inventory.plugins ?? [])
        .filter((item) => item.readOnlyReason)
        .map((item) => [item.name, item.readOnlyReason]),
    );
    for (const name of names) {
      if (builtin.has(name)) {
        throw badRequest(`${name} 是 DSH 内置组件，不能在插件管理器中${action}；已放在「内置插件（只读）」里。`);
      }
      if (readonly.has(name)) {
        throw badRequest(`${name} 受 DSH 保护（${readonly.get(name)}），不能在插件管理器中${action}。`);
      }
    }
  }

  const service = {
    // ── 只读快照 ─────────────────────────────────────────────────────────────
    job(id) {
      const job = jobs.get(String(id ?? ''));
      if (!job) throw Object.assign(new Error('没有这个任务，或它已被回收'), { statusCode: 404 });
      return job;
    },

    /**
     * 页面主快照。
     *
     * 注意：这里**刻意不读 `pluginManager.registries()`** —— 它每次要约 570 ms
     * （要问 pnpm 自己认哪个源），放在首屏路径上等于给每次进入页面加了半秒。
     * 那个信息只有「源与通道」页签需要，改由独立的 `/registries` 接口按需拉取。
     */
    async state() {
      if (guard) {
        await guardService.ready();
        await guardService.ping();
      }
      const managerAvailable = registry.available();
      const inventory = managerAvailable
        ? await registry.inventory()
        : { plugins: [], builtin: [], entryCount: 0, builtinCount: 0 };
      const state = await store.get();
      const resetStatus = await reset.status({
        running: Boolean(
          activeResetRestoreJob && jobs.get(activeResetRestoreJob)?.state === 'running',
        ),
      });
      return {
        self: { name: selfName, version: selfVersion },
        dshVersion: dshVersion(),
        profileDir: profileDir() ?? null,
        profileSource: profileDirSource() ?? null,
        dataDir: dataDir(),
        caps: {
          manager: managerAvailable,
          profile: Boolean(profileDir()),
          write: Boolean(profileDir()),
        },
        plugins: inventory.plugins,
        builtin: inventory.builtin,
        entryCount: inventory.entryCount,
        groups: state.groups,
        defaultGroupId: state.defaultGroupId,
        assign: state.assign,
        notes: state.notes,
        settings: state.settings,
        customSources: state.customSources ?? {},
        ignoredCustomSources: state.ignoredCustomSources ?? [],
        ignored: {
          once: state.ignoredOnce,
          forever: state.ignoredForever,
        },
        lastUpdateCheckAt: state.lastUpdateCheckAt,
        reset: resetStatus,
      };
    },

    /** pnpm 自己认的源：慢（~0.5s），只给「源与通道」页签按需调用，并缓存 30 秒。 */
    async registries() {
      const now = Date.now();
      if (registriesCache && now - registriesCache.at < REGISTRIES_TTL_MS) {
        return registriesCache.value;
      }
      try {
        const value = await registry.registries();
        registriesCache = { at: now, value };
        return value;
      } catch {
        return null;
      }
    },

    // ── 分组 / 备注 / 显示 / 设置 ────────────────────────────────────────────
    async saveGroups({ groups, defaultGroupId, assign }) {
      if (!Array.isArray(groups)) throw badRequest('groups 必须是数组');
      // 存量非法名不会走到这里：store 在读取时已把它们重命名为 非法写入N。
      const before = await store.get();
      const beforeCount = before.groups?.length ?? 0;
      // 允许"变少"：万一状态已经超过上限，用户必须还能删组自救；
      // 但不允许继续增长。
      if (groups.length > GROUP_COUNT_MAX && groups.length > beforeCount) throw badRequest('分组数量过多');
      const seen = new Set();
      const next = groups.map((group, index) => {
        const id = typeof group?.id === 'string' ? group.id.trim() : '';
        if (!id || seen.has(id)) throw badRequest('分组 id 非法或重复');
        seen.add(id);
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw badRequest('分组 id 含有非法字符');
        return {
          id,
          name: validateGroupName(group?.name),
          order: Number.isFinite(group?.order) ? group.order : index,
          builtin: id === DEFAULT_GROUP.id,
        };
      });
      // 只有"一个分组都不剩"才补回初始分组；初始分组本身允许在不再是默认分组时被删除。
      if (!next.length) next.unshift({ ...DEFAULT_GROUP });

      const nextDefault =
        typeof defaultGroupId === 'string' && next.some((group) => group.id === defaultGroupId)
          ? defaultGroupId
          : next[0].id;

      // 显式归属补丁：切换默认分组时前端会把"原来跟着默认走"的插件钉在原分组，
      // 这里只写入这些显式映射，绝不因为改默认分组而移动任何已有插件。
      const pinned = {};
      if (assign !== undefined) {
        if (!assign || typeof assign !== 'object' || Array.isArray(assign)) throw badRequest('assign 必须是对象');
        const entries = Object.entries(assign);
        if (entries.length > 5000) throw badRequest('assign 条目过多');
        for (const [name, groupId] of entries) {
          if (!isValidPackageName(name)) throw badRequest('assign 里有非法的插件名');
          if (typeof groupId !== 'string' || !next.some((group) => group.id === groupId)) {
            throw badRequest('assign 指向了不存在的分组');
          }
          pinned[name] = groupId;
        }
      }

      // 宿主侧兜底：只改默认标记时，把"没有显式归属"的已安装插件钉在旧默认分组，
      // 保证即便调用方不传 assign，换默认也不会让任何插件换组。
      const oldDefault = before.defaultGroupId;
      const beforeIds = new Set((before.groups ?? []).map((group) => group.id));
      const autoPinned = {};
      if (nextDefault !== oldDefault && next.some((group) => group.id === oldDefault)) {
        const kept = new Set(next.map((group) => group.id));
        let known = [];
        try {
          known = await installed();
        } catch {
          known = [];
        }
        for (const plugin of known) {
          const name = plugin?.name;
          if (typeof name !== 'string' || !name) continue;
          const current = before.assign?.[name];
          // 只钉"没有显式归属"和"归属本来就悬空"的插件；
          // 归属到本次被删分组的插件必须走删除回落，否则会把旧默认 id 又盖回来。
          if (!current || (!kept.has(current) && !beforeIds.has(current))) autoPinned[name] = oldDefault;
        }
      }

      const saved = await store.update((draft) => {
        const previous = draft.groups.map((group) => group.id);
        const kept = new Set(next.map((group) => group.id));
        draft.groups = next;
        draft.defaultGroupId = nextDefault;
        // 被删掉的分组：里面的插件回到当前默认分组（这是唯一会自动转移归属的路径）
        for (const [name, groupId] of Object.entries(draft.assign)) {
          if (!kept.has(groupId)) draft.assign[name] = nextDefault;
        }
        if (Object.keys(autoPinned).length) Object.assign(draft.assign, autoPinned);
        if (Object.keys(pinned).length) Object.assign(draft.assign, pinned);
        const removed = previous.filter((id) => !kept.has(id));
        if (removed.length) logger?.info('groups', `删除分组 ${removed.join(', ')}，插件已回到默认分组`);
        return draft;
      });
      return { groups: saved.groups, defaultGroupId: saved.defaultGroupId };
    },

    async assignPlugin({ name, groupId }) {
      const target = String(name ?? '').trim();
      if (!target) throw badRequest('缺少插件名');
      // 归属键会进 state.json，也可能被拼进备份：必须是合法 npm 包名，拒绝任意字符串。
      if (!isValidPackageName(target)) throw badRequest('插件名不合法（必须是小写 npm 包名）');
      const state = await store.get();
      if (!state.groups.some((group) => group.id === groupId)) throw badRequest('目标分组不存在');
      const saved = await store.update((draft) => {
        draft.assign[target] = groupId;
        return draft;
      });
      logger?.info('groups', `${target} → ${groupId}`);
      return { assign: saved.assign };
    },

    async saveNote({ name, note }) {
      const target = String(name ?? '').trim();
      if (!target) throw badRequest('缺少插件名');
      if (!isValidPackageName(target)) throw badRequest('插件名不合法（必须是小写 npm 包名）');
      const value = normalizeNote(note);
      const saved = await store.update((draft) => {
        if (value) draft.notes[target] = value;
        else delete draft.notes[target];
        return draft;
      });
      return { notes: saved.notes };
    },

    async saveSettings(patch = {}) {
      const allowed = {};
      if (patch.versionChannel !== undefined) {
        allowed.versionChannel = validateChannel(patch.versionChannel, '版本拉取通道');
      }
      if (patch.downloadChannel !== undefined) {
        allowed.downloadChannel = validateChannel(patch.downloadChannel, '下载通道');
      }
      if (patch.integrityChannel !== undefined) {
        allowed.integrityChannel = validateChannel(patch.integrityChannel, '完整性检测源');
      }
      if (patch.logging !== undefined) allowed.logging = patch.logging === true;
      if (patch.showBuiltin !== undefined) allowed.showBuiltin = patch.showBuiltin === true;
      for (const [key, label] of [
        ['pluginDisplay', '插件显示样式'],
        ['groupDisplay', '分组显示样式'],
        ['groupExpanded', '分组展开状态'],
      ]) {
        if (patch[key] === undefined) continue;
        if (patch[key] !== 0 && patch[key] !== 1) throw badRequest(`${label}只能是 0 或 1`);
        allowed[key] = patch[key];
      }
      const saved = await store.update((draft) => {
        Object.assign(draft.settings, allowed);
        return draft;
      });
      logger?.info('settings', `更新设置 ${JSON.stringify(allowed)}`);
      return { settings: saved.settings };
    },

    // ── 启停 / 重载 / 组件 ───────────────────────────────────────────────────
    async bulkToggle({ names, enabled }) {
      const list = normalizeNames(names);
      assertNotSelf(list, enabled ? '启用' : '禁用');
      const label = enabled ? '批量启用插件' : '批量禁用插件';
      const release = beginMutation(label);
      try {
        await assertWritablePlugins(list, enabled ? '启用' : '禁用');
      } catch (error) {
        release();
        throw error;
      }
      return {
        jobId: jobs.start({ kind: 'toggle', title: `${enabled ? '批量启用' : '批量禁用'} ${list.length} 个插件`, total: list.length }, async (handle) => {
          const done = [];
          const failed = [];
          let index = 0;
          try {
            for (const name of list) {
              index += 1;
              handle.progress(`正在${enabled ? '启用' : '禁用'} ${name}（${index}/${list.length}）`, {
                done: index - 1,
                total: list.length,
              });
              try {
                await (enabled ? registry.enable(name) : registry.disable(name));
                done.push(name);
              } catch (error) {
                failed.push({ name, message: error.message });
                handle.warn(`${name} 失败：${error.message}`);
              }
            }
            return { done, failed };
          } finally {
            release();
          }
        }),
      };
    },

    async bulkReload({ names }) {
      const list = normalizeNames(names);
      const release = beginMutation('重载插件');
      try {
        await assertWritablePlugins(list, '重载');
      } catch (error) {
        release();
        throw error;
      }
      return {
        jobId: jobs.start({ kind: 'reload', title: `重载 ${list.length} 个插件`, total: list.length }, async (handle) => {
          const done = [];
          const failed = [];
          let index = 0;
          try {
            const state = await store.get();
            for (const name of list) {
              index += 1;
              handle.progress(`正在重载 ${name}（${index}/${list.length}）`, {
                done: index - 1,
                total: list.length,
              });
              try {
                const result = await registry.reload(name, async (target) => {
                  const dirs = Array.isArray(state.recordedDirs[target]) ? state.recordedDirs[target] : [];
                  if (!dirs.length) return [];
                  const cleaned = await registry.applyUninstallPlan(
                    [{ name: target, entries: dirs.map((path) => ({ path, action: 'delete', kind: 'cache' })) }],
                    { recordedDirs: state.recordedDirs },
                  );
                  return cleaned.deleted.map((item) => item.path);
                });
                if (result.cleared?.length) handle.note(`${name}：已清理 ${result.cleared.length} 个缓存目录`);
                else handle.note(`${name}：没有记录过该插件的缓存目录，跳过清理（不会猜路径）`);
                done.push(name);
              } catch (error) {
                failed.push({ name, message: error.message });
                handle.warn(`${name} 重载失败：${error.message}`);
              }
            }
            return { done, failed };
          } finally {
            release();
          }
        }),
      };
    },

    async setComponent({ entryId, enabled }) {
      if (typeof entryId !== 'string' || !entryId) throw badRequest('缺少组件 entryId');
      const result = await registry.setComponentEnabled(entryId, enabled === true);
      return {
        application: result.application,
        error:
          result.error?.diagnostic ??
          (result.application === 'overridden'
            ? '该组件被更高优先级的配置覆盖，未能更改'
            : null),
      };
    },

    // ── 卸载（清单 → 二次确认 → 执行）─────────────────────────────────────────
    async planUninstall({ names }) {
      const list = normalizeNames(names);
      assertNotSelf(list, '卸载');
      const state = await store.get();
      return registry.planUninstall(list, { recordedDirs: state.recordedDirs });
    },

    async executeUninstall({ items }) {
      if (!Array.isArray(items) || !items.length) throw badRequest('没有待卸载的插件');
      if (items.length > 200) throw badRequest('一次最多卸载 200 个插件');
      const list = items.map((item) => String(item?.name ?? '')).filter(Boolean);
      assertNotSelf(list, '卸载');
      const release = beginMutation('卸载插件');
      return {
        jobId: jobs.start({ kind: 'uninstall', title: `卸载 ${list.length} 个插件`, total: list.length }, async (handle) => {
          const removed = [];
          const failed = [];
          const skipped = [];
          let index = 0;
          // 清单的二次确认是"用户勾选了哪些候选"，不是"允许删哪些路径"：
          // 可删集合永远由 registry 在宿主侧重算，客户端只决定要不要删其中某项。
          // 第一句就进 try：锁必须在任何 await 之前被 finally 兜住，否则一次读盘失败
          // 会把全局变更锁永久占住。
          try {
            const state = await store.get();
            for (const item of items) {
              const name = String(item?.name ?? '');
              index += 1;
              handle.progress(`正在卸载 ${name}（${index}/${list.length}）`, {
                done: index - 1,
                total: list.length,
              });
              let inventory;
              let plugin;
              try {
                inventory = await registry.inventory();
                plugin = inventory.plugins.find((entry) => entry.name === name);
              } catch (error) {
                failed.push({ name, message: error.message });
                handle.warn(`${name} 卸载失败：${error.message}`);
                continue;
              }
              // 只删清单里确实存在的插件：名字对不上（含被伪造的名字）一律拒绝执行。
              if (!plugin) {
                failed.push({ name, message: '找不到这个插件（可能已被卸载）' });
                handle.warn(`${name} 卸载失败：找不到这个插件`);
                continue;
              }
              try {
                if (plugin.enabled) {
                  handle.note(`${name}：先禁用`);
                  await registry.disable(name);
                }
                const result = await registry.removeBundle(name);
                if (result.application === 'failed' && result.error?.code !== 'unknown-plugin') {
                  throw new Error(result.error?.diagnostic ?? '卸载失败');
                }
                removed.push(name);
              } catch (error) {
                failed.push({ name, message: error.message });
                handle.warn(`${name} 卸载失败：${error.message}（已跳过残留清理）`);
                continue;
              }
              // 只有官方卸载成功后才碰残留目录；entries 只是"用户确认了哪些候选"。
              const plan = await registry.applyUninstallPlan([{ name, entries: item?.entries ?? [] }], {
                recordedDirs: state.recordedDirs,
              });
              skipped.push(...plan.skipped.map((entry) => ({ name, path: entry.path, reason: entry.reason })));
              if (plan.deleted.length) handle.note(`${name}：清理 ${plan.deleted.length} 项残留`);
            }
            await store.update((draft) => {
              for (const name of removed) {
                delete draft.assign[name];
                delete draft.notes[name];
                delete draft.recordedDirs[name];
                delete draft.ignoredOnce[name];
                delete draft.ignoredForever[name];
                if (draft.customSources) delete draft.customSources[name];
                draft.ignoredCustomSources = (draft.ignoredCustomSources ?? []).filter((item) => item !== name);
              }
              return draft;
            });
            return { removed, failed, skipped };
          } finally {
            release();
          }
        }),
      };
    },

    // ── 完整性 ───────────────────────────────────────────────────────────────
    async checkIntegrity({ names }) {
      const state = await store.get();
      const all = await installed();
      const ignored = new Set(state.ignoredCustomSources ?? []);
      const requested = names && names.length ? all.filter((plugin) => names.includes(plugin.name)) : all;
      const skippedIgnored =
        names && names.length
          ? requested.filter((plugin) => ignored.has(plugin.name)).map((plugin) => plugin.name)
          : [];
      const pool = requested.filter((plugin) => !ignored.has(plugin.name));
      if (!pool.length) {
        if (skippedIgnored.length) {
          return {
            jobId: jobs.start(
              { kind: 'integrity', title: '完整性检测（0 个插件）', total: 0 },
              async () => ({ results: [], skippedIgnored }),
            ),
          };
        }
        throw badRequest('没有可检测的插件');
      }
      return {
        jobId: jobs.start({ kind: 'integrity', title: `完整性检测（${pool.length} 个插件）`, total: pool.length }, async (handle) => {
          const results = [];
          let index = 0;
          for (const plugin of pool) {
            index += 1;
            const customSource = state.customSources?.[plugin.name] || null;
            const registryBase = customSource || state.settings.integrityChannel;
            handle.progress(`正在将 ${plugin.name} 与${customSource ? '自定义源' : '官方源'}对比中…（${index}/${pool.length}）`, {
              done: index - 1,
              total: pool.length,
            });
            const result = await checkOne(plugin.name, {
              registryBase,
              localVersion: plugin.version,
            });
            results.push(customSource ? { ...result, customSource } : result);
            if (result.status === 'ok') handle.note(`${plugin.name}：与官方一致`);
            else if (result.status === 'tampered') {
              handle.warn(
                `${plugin.name}：发现 ${result.diffCount} 处不一致${result.diffs[0] ? `（如 ${result.diffs[0].file}）` : ''}`,
              );
              } else handle.warn(`${plugin.name}：无法确认（${result.reason ?? '原因未知'}）`);
          }
          return { results, skippedIgnored };
        }),
      };
    },

    async repairIntegrity({ names }) {
      const list = normalizeNames(names);
      const state = await store.get();
      const ignored = new Set(state.ignoredCustomSources ?? []);
      const release = beginMutation('修复完整性');
      return {
        jobId: jobs.start({ kind: 'repair', title: `修复 ${list.length} 个插件`, total: list.length }, async (handle) => {
          const repaired = [];
          const failed = [];
          let index = 0;
          try {
            for (const name of list) {
              index += 1;
              handle.progress(`正在修复 ${name}（${index}/${list.length}）`, { done: index - 1, total: list.length });
              if (ignored.has(name)) {
                failed.push({ name, message: '该插件已在自定义检测选项中被忽略，不进行修复' });
                handle.warn(`${name}：已被忽略自定义源，跳过修复`);
                continue;
              }
              try {
                const inventory = await registry.inventory();
                const plugin = inventory.plugins.find((entry) => entry.name === name);
                if (plugin?.enabled) {
                  handle.note(`${name}：先禁用`);
                  await registry.disable(name);
                }
                const customSource = state.customSources?.[name] || null;
                const result = await repairOne(name, {
                  registryBase: customSource || state.settings.downloadChannel,
                  localVersion: plugin?.version,
                });
                handle.note(`${name}：覆盖 ${result.written} 个文件，复检 → ${result.after.status}`);
                if (plugin?.enabled) {
                  handle.note(`${name}：重新启用`);
                  await registry.enable(name);
                }
                repaired.push({ name, written: result.written, status: result.after.status, diffs: result.after.diffs ?? [] });
              } catch (error) {
                failed.push({ name, message: error.message });
                handle.warn(`${name} 修复失败：${error.message}`);
              }
            }
            return { repaired, failed };
          } finally {
            release();
          }
        }),
      };
    },

    // ── 更新 ─────────────────────────────────────────────────────────────────
    /** 读取已保存的检测结果，并按当前已安装清单对齐（卸载项直接写回移除）。 */
    async getSourceCheck() {
      const inventory = await registry.inventory();
      const installedPlugins = (inventory.plugins ?? []).filter((plugin) => plugin.name !== selfName);
      const byName = new Map(installedPlugins.map((plugin) => [plugin.name, plugin]));
      const installedNames = [...byName.keys()];
      const state = await store.get();
      const custom = state.customSources ?? {};
      const ignored = state.ignoredCustomSources ?? [];
      const pending = () =>
        installedNames
          .filter((name) => !ignored.includes(name) && !Object.prototype.hasOwnProperty.call(custom, name))
          .map((name) => ({ name, version: byName.get(name)?.version ?? null }));
      const saved = await readSourceCheck();
      if (!saved) {
        return { hasSaved: false, checkedAt: null, remaining: pending(), officialCount: 0, newNames: [] };
      }
      let current = saved;
      const synced = applyCustomSourceFlags(saved, activeCustomSourceNames(state));
      if (JSON.stringify(synced) !== JSON.stringify(saved)) {
        await writeSourceCheck(synced);
        current = synced;
      }
      const matched = matchSourceCheck(current, installedNames, ignored);
      if (matched.pruned) await writeSourceCheck(matched.record);
      const pendingNames = matched.remainingNames.filter(
        (name) => !ignored.includes(name) && !Object.prototype.hasOwnProperty.call(custom, name),
      );
      return {
        hasSaved: true,
        checkedAt: current.checkedAt,
        remaining: pendingNames.map((name) => ({
          name,
          version: byName.get(name)?.version ?? null,
        })),
        officialCount: matched.officialCount,
        newNames: matched.newNames.filter(
          (name) => !ignored.includes(name) && !Object.prototype.hasOwnProperty.call(custom, name),
        ),
      };
    },

    /** 保存本次全部检测结果；覆盖旧的保存记录。 */
    async saveSourceCheck({ official } = {}) {
      if (!Array.isArray(official)) throw badRequest('official 必须是数组');
      const inventory = await registry.inventory();
      const installedPlugins = (inventory.plugins ?? []).filter((plugin) => plugin.name !== selfName);
      const state = await store.get();
      const custom = state.customSources ?? {};
      const ignored = state.ignoredCustomSources ?? [];
      const officialNames = official.filter(
        (name) => typeof name === 'string' && !ignored.includes(name) && !Object.prototype.hasOwnProperty.call(custom, name),
      );
      const record = createSourceCheckRecord({
        installedNames: installedPlugins.map((plugin) => plugin.name),
        officialNames,
        customSourceNames: activeCustomSourceNames(state),
      });
      await writeSourceCheck(record);
      return { hasSaved: true, checkedAt: record.checkedAt, count: record.plugins.length };
    },

    async clearSourceCheck() {
      await removeSourceCheck();
      return { cleared: true };
    },

    /** 自定义源 / 忽略自定义源的全局操作（set / delete / ignore / unignore）。 */
    async customSourceAction({ action, name, url } = {}) {
      const target = typeof name === 'string' ? name.trim() : '';
      if (!isValidPackageName(target)) throw badRequest('插件名不合法');
      let next;
      if (action === 'set') {
        const sourceUrl = normalizeCustomSourceUrl(url);
        if (!sourceUrl) {
          throw badRequest('自定义源地址不合法（仅支持 http/https，且不能包含账号、查询参数或锚点）');
        }
        next = await store.update((draft) => {
          draft.customSources[target] = sourceUrl;
          draft.ignoredCustomSources = (draft.ignoredCustomSources ?? []).filter((item) => item !== target);
          return draft;
        });
      } else if (action === 'delete') {
        next = await store.update((draft) => {
          delete draft.customSources[target];
          return draft;
        });
      } else if (action === 'ignore') {
        next = await store.update((draft) => {
          delete draft.customSources[target];
          if (!draft.ignoredCustomSources.includes(target)) draft.ignoredCustomSources.push(target);
          return draft;
        });
      } else if (action === 'unignore') {
        next = await store.update((draft) => {
          draft.ignoredCustomSources = (draft.ignoredCustomSources ?? []).filter((item) => item !== target);
          return draft;
        });
      } else {
        throw badRequest('未知操作');
      }
      await syncSavedCustomSourceFlags(next);
      return {
        action,
        name: target,
        customSources: next.customSources,
        ignoredCustomSources: next.ignoredCustomSources,
      };
    },

    /** 单插件查源：只判断指定版本拉取通道是否存在该包，不做版本对比。 */
    async probeSource({ name, channel }) {
      const target = typeof name === 'string' ? name.trim() : '';
      if (!isValidPackageName(target)) throw badRequest('插件名不合法');
      const registryBase = validateChannel(channel, '版本拉取通道');
      return probePluginSource(target, registryBase);
    },

    async checkUpdates() {
      const state = await store.get();
      const plugins = await installed();
      return {
        jobId: jobs.start({ kind: 'update-check', title: '检查更新', total: plugins.length }, async (handle) => {
          const result = await evaluateUpdates({
            plugins,
            channel: state.settings.versionChannel,
            ignoreOnce: state.ignoredOnce,
            ignoreForever: state.ignoredForever,
            customSources: state.customSources ?? {},
            ignoredCustomSources: state.ignoredCustomSources ?? [],
            selfName,
            dshVersion: dshVersion(),
            onProgress: (text, done, total) => handle.progress(text, { done, total }),
          });
          handle.note(
            `检查完成：${result.items.length} 个可更新，${result.upToDate.length} 个已是最新，${result.errors.length} 个失败`,
          );
          for (const error of result.errors) handle.warn(`${error.name}：${error.message}`);
          await store.update((draft) => {
            for (const name of result.prunedOnce ?? []) delete draft.ignoredOnce[name];
            for (const name of result.prunedForever ?? []) delete draft.ignoredForever[name];
            draft.lastUpdateCheckAt = Date.now();
            return draft;
          });
          return result;
        }),
      };
    },

    async ignoreUpdate({ name, version, mode, enabled = true }) {
      const target = String(name ?? '').trim();
      if (!target) throw badRequest('缺少插件名');
      if (mode !== 'once' && mode !== 'forever') throw badRequest('mode 只能是 once 或 forever');
      const key = mode === 'once' ? 'ignoredOnce' : 'ignoredForever';
      const saved = await store.update((draft) => {
        if (enabled) draft[key][target] = String(version ?? '');
        else delete draft[key][target];
        return draft;
      });
      return { once: saved.ignoredOnce, forever: saved.ignoredForever };
    },

    async applyUpdates({ names }) {
      const list = normalizeNames(names);
      assertNotSelf(list, '更新');
      const state = await store.get();
      const release = beginMutation('更新插件');
      return {
        jobId: jobs.start({ kind: 'update', title: `更新 ${list.length} 个插件`, total: list.length }, async (handle) => {
          try {
            return await updateTransaction.apply(handle, {
              names: list,
              downloadChannel: state.settings.downloadChannel,
              versionChannel: state.settings.versionChannel,
              customSources: state.customSources ?? {},
              ignoredCustomSources: state.ignoredCustomSources ?? [],
            });
          } finally {
            release();
          }
        }),
      };
    },

    // ── 自身更新 ─────────────────────────────────────────────────────────────
    /**
     * 检查 DeepSeek Harness 插件管理器自身在 GitHub Releases 上的正式版。
     * 只返回“有没有新版 + 怎样在终端安装”，绝不自动下载或修改 profile；
     * 没有正式版、网络失败都返回结构化 error，不抛出。
     */
    async selfUpdateCheck() {
      const checkedAt = Date.now();
      const profileName = selfProfileName();
      const base = {
        current: selfVersion,
        latest: null,
        available: false,
        source: 'github-releases',
        releaseUrl: SELF_RELEASES_URL,
        releaseName: null,
        publishedAt: null,
        assetName: null,
        assetUrl: null,
        profileName,
        installCommand: null,
        checkedAt,
      };
      try {
        const release = await fetchLatestRelease();
        const evaluated = evaluateRelease(release, selfVersion);
        const installCommand = evaluated.available
          ? buildInstallCommand({
              assetUrl: evaluated.assetUrl,
              assetName: evaluated.assetName,
              profileName,
            })
          : null;
        return {
          ...base,
          latest: evaluated.latest,
          available: evaluated.available,
          releaseUrl: evaluated.releaseUrl,
          releaseName: evaluated.releaseName,
          publishedAt: evaluated.publishedAt,
          assetName: evaluated.assetName,
          assetUrl: evaluated.assetUrl,
          installCommand,
        };
      } catch (error) {
        return { ...base, error: error.message, code: error.code ?? 'error' };
      }
    },

    // ── 强制更新 ─────────────────────────────────────────────────────────────
    async forceState() {
      return forceService.state();
    },
    async forceCheck() {
      return forceService.check();
    },
    async forceEmergencyChallenge() {
      return forceService.challenge();
    },
    async forceEmergencyStart({ challengeId } = {}) {
      return forceService.startEmergency({ challengeId });
    },

    // ── 安全守护 ─────────────────────────────────────────────────────────────
    async guardState() {
      return guardService.state();
    },
    async guardCheck() {
      return guardService.checkNow();
    },

    // ── 备份 ─────────────────────────────────────────────────────────────────
    /**
     * 导出 `.dshpm` 备份包。
     * 给了 `directory` 就落盘；`dryRun`（或没有目录选择器时的兜底）只回 base64，
     * 由浏览器下载 —— 包格式与签名永远只有宿主这一处生成。
     */
    async exportBackup({ kind, names, directory, dryRun = false }) {
      // dryRun 只回 base64（浏览器下载）；要落盘就写进用户选中的目录。
      const target = dryRun ? null : exportDir(directory);
      const state = await store.get();
      const plugins = await installed();
      const full = kind === 'full';
      const pool = full
        ? plugins
        : Array.isArray(names) && names.length
          ? plugins.filter((plugin) => names.includes(plugin.name))
          : plugins;
      if (!pool.length) throw badRequest('没有选中任何插件');

      const buffer = await buildPackage({
        kind: full ? 'full' : 'list',
        plugins: pool,
        groups: state.groups,
        defaultGroupId: state.defaultGroupId,
        assign: state.assign,
        notes: state.notes,
      });
      // 文件名用本地时间，与 manifest 里的导出时间保持同一时区
      const stamp = formatTimestamp().replace(/[: ]/g, '-');
      const fileName = `${full ? 'dsh-plugin-full' : 'dsh-plugin-list'}-${stamp}${PACKAGE_EXTENSION}`;

      if (!target) {
        return { fileName, base64: buffer.toString('base64'), count: pool.length };
      }
      const file = join(target, fileName);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, buffer);
      logger?.info('backup', `备份包 → ${file}`);
      return { path: file, count: pool.length };
    },

    /** 取消预览 / 中止核验：标记会话后释放锁（只放自己那把）。 */
    cancelImport({ lockId = null } = {}) {
      if (typeof lockId !== 'string' || !lockId) return { cancelled: false };
      if (importLock && importLock.id === lockId) {
        // 核验是只读任务：标记取消后立即释放会话锁，用户可以马上重新选文件。
        importLock.cancelled = true;
      }
      releaseImportLock(lockId);
      return { cancelled: true };
    },

    /**
     * 核验插件源：把备份名单逐个拿到当前下载源上查一遍。
     * 只读、可取消；结论存进导入会话，执行阶段只能跑这份结论。
     */
    async verifyBackup({ data, lockId, mode, onConflict = 'local' }) {
      const session = importLock;
      if (!session || !lockId || session.id !== lockId) throw importSessionLost();
      if (session.phase === 'running') throw importBusy('导入正在执行，不能再核验');
      if (session.digest !== digestOf(data)) throw sessionChanged();
      const state = await store.get();
      const plugins = await installed();
      const channel = state.settings.downloadChannel;
      const normalizedMode = mode === 'B' ? 'B' : 'A';
      const normalizedConflict = onConflict === 'backup' ? 'backup' : 'local';

      session.phase = 'verifying';
      session.cancelled = false;
      session.mode = normalizedMode;
      session.onConflict = normalizedConflict;
      session.at = Date.now();

      const jobId = jobs.start(
        {
          kind: 'verify',
          title: `核验插件源（${session.opened.plugins.length} 个插件）`,
          total: session.opened.plugins.length,
        },
        async (handle) => {
          try {
            const result = await verifier.verify({
              handle,
              opened: session.opened,
              mode: normalizedMode,
              onConflict: normalizedConflict,
              installed: plugins,
              state,
              channel,
              isCancelled: () => session.cancelled === true,
            });
            if (result.cancelled) {
              session.phase = 'preview';
              session.verified = null;
              return { cancelled: true };
            }
            session.verified = {
              at: Date.now(),
              mode: normalizedMode,
              onConflict: normalizedConflict,
              channel,
              planHash: result.planHash,
              plan: result.plan,
              results: result.results,
              summary: result.summary,
              lockId: session.id,
            };
            session.phase = 'verified';
            logger?.info('backup', `源核验完成：${result.summary.ok}/${result.total} 个插件可用`);
            return result;
          } catch (error) {
            if (session.phase === 'verifying') session.phase = 'preview';
            session.verified = null;
            throw error;
          }
        },
      );
      return { jobId };
    },

    async importBackup({
      data,
      fileName,
      mode,
      onConflict = 'local',
      dryRun = false,
      lockId = null,
    }) {
      let session;
      let sessionId;
      if (dryRun) {
        // 预览新建会话；真正导入必须沿用预览那把锁。
        const now = Date.now();
        if (importLock && now - importLock.at < IMPORT_SESSION_TTL_MS) throw importBusy();
        session = { id: randomUUID(), at: now, phase: 'preview' };
        importLock = session;
        sessionId = session.id;
      } else {
        session = importLock;
        if (!session || !lockId || session.id !== lockId) throw importSessionLost();
        if (session.phase === 'running') throw importBusy('导入正在执行');
        // 同一份包：核验与执行必须基于同样的字节。
        if (session.digest !== digestOf(data)) throw sessionChanged();
        if (!session.verified) throw badRequest('请先完成插件源核验，再执行导入', 409);
        if (session.verified.lockId !== session.id) throw importSessionLost();
        if (session.verified.mode !== (mode === 'B' ? 'B' : 'A')) {
          throw badRequest('恢复方式已变化，请重新核验', 409);
        }
        if (session.verified.onConflict !== (onConflict === 'backup' ? 'backup' : 'local')) {
          throw badRequest('已存在内容的处理方式已变化，请重新核验', 409);
        }
        sessionId = session.id;
      }

      if (dryRun) {
        let opened;
        let state;
        let plan;
        try {
          // 只认 .dshpm：后缀不对直接拒绝，连解压都不做
          if (!new RegExp(`\\${PACKAGE_EXTENSION}$`, 'i').test(String(fileName ?? ''))) {
            throw new BackupRejected(`只接受本插件导出的 ${PACKAGE_EXTENSION} 备份包，其他格式一律拒绝`);
          }
          opened = await openPackage(data);
          state = await store.get();
          const plugins = await installed();
          const defaultGroup = state.groups.find((group) => group.id === state.defaultGroupId);
          plan = planImport(opened, {
            installed: plugins,
            mode: mode === 'B' ? 'B' : 'A',
            defaultGroupId: state.defaultGroupId,
            defaultGroupName: defaultGroup?.name ?? null,
            localGroups: state.groups,
            onConflict: onConflict === 'backup' ? 'backup' : 'local',
          });
        } catch (error) {
          // 任何一步失败都释放锁，避免把后续导入永久卡死
          releaseImportLock(sessionId);
          // zip 层与包层都会抛 code=integrity 的错误，统一在这里留一条中性记录
          if (error?.code === 'integrity') {
            // 中性记录：不写原因、不写文件名、不写任何可推断校验逻辑的信息
            logger?.warn('backup', '拦截了非法的备份导入尝试');
          }
          throw error;
        }

        // 计算期间会话可能已被 TTL 过期后的新会话顶替，不能再动别人的锁。
        if (!importLock || importLock.id !== sessionId) throw importSessionLost();

        // 会话记住"打开后的包 + 内容指纹"：核验与执行都基于它，不再重新解析。
        session.opened = opened;
        session.digest = digestOf(data);
        session.verified = null;

        return {
          kind: opened.kind,
          exportedAt: opened.exportedAt,
          installs: plan.installs,
          kept: plan.kept,
          items: plan.items,
          groups: plan.groups,
          groupsCount: plan.groups.length,
          groupsReused: Math.max(0, (opened.groups?.length ?? 0) - plan.groups.length),
          onConflict: onConflict === 'backup' ? 'backup' : 'local',
          defaultGroupId: plan.defaultGroupId ?? null,
          defaultGroupName: plan.defaultGroupName ?? null,
          // 备份里一共带了多少条备注（不等于会写回多少条：已存在插件在"本地优先"下不覆盖）
          notesCount: (opened.plugins ?? []).filter((plugin) => typeof plugin.note === 'string' && plugin.note).length,
          total: opened.plugins.length,
          lockId: sessionId,
        };
      }

      // 执行阶段只跑核验过的那份结论：先按当前本地状态重算计划并比对指纹，
      // 防止"核验之后本地分组/已装插件被改动"导致执行内容与用户确认的不一致。
      const state = await store.get();
      const plugins = await installed();
      let plan;
      try {
        plan = buildVerifiedPlan({
          opened: session.opened,
          mode: session.verified.mode,
          onConflict: session.verified.onConflict,
          installed: plugins,
          state,
          results: session.verified.results,
        });
      } catch (error) {
        releaseImportLock(sessionId);
        throw error;
      }
      if (hashPlan(plan) !== session.verified.planHash) {
        releaseImportLock(sessionId);
        throw badRequest('本地状态已变化，请重新核验后再导入', 409);
      }

      // 进入执行阶段：TTL 重新计时。全局变更锁先拿，拿不到立刻把会话锁还回去
      // （否则用户会被一把"已结束但没释放"的会话锁挡十分钟）。
      let releaseMutation;
      try {
        releaseMutation = beginMutation('导入备份');
      } catch (error) {
        releaseImportLock(sessionId);
        throw error;
      }
      session.phase = 'running';
      session.at = Date.now();
      const opened = session.opened;
      const normalizedMode = session.verified.mode;
      let jobId;
      try {
        jobId = jobs.start(
          { kind: 'import', title: `导入备份（${plan.installs.length} 个待安装）`, total: plan.installs.length + 1 },
          async (handle) => {
            // 两把锁跟着任务走：任务跑完（成功/失败）才一起释放
            try {
              const installedNames = [];
              const failed = [];
              let index = 0;
              for (const install of plan.installs) {
                index += 1;
                handle.progress(`正在安装 ${install.spec}（${index}/${plan.installs.length}）`, {
                  done: index - 1,
                  total: plan.installs.length + 1,
                });
                try {
                  const result = await registry.install(install.spec, {
                    registry: state.settings.downloadChannel,
                  });
                  if (result.application === 'failed') {
                    throw new Error(describeInstallFailure(result));
                  }
                  if (result.application === 'cancelled') throw new Error('安装已取消');
                  installedNames.push(install.name);
                } catch (error) {
                  failed.push({ name: install.name, message: error.message });
                  handle.warn(`${install.name} 安装失败：${error.message}`);
                }
              }

              handle.progress('正在恢复分组、备注与归属', {
                done: plan.installs.length,
                total: plan.installs.length + 1,
              });
              // 恢复顺序（一次原子提交，但逻辑上分三步）：
              //   1) 分组：属于用户自己的组织数据，与"插件有没有装上"无关，先落；
              //   2) 备注与归属：只写给"确实在本机"的插件 —— 已存在（kept）或本次装成功；
              //   3) 默认分组：跟随上面的分组结果。
              // 安装失败的插件不会把备注/归属种进本地：装不上就是装不上，不留下假状态。
              const restorable = new Set([...plan.kept.map((item) => item.name), ...installedNames]);
              const moves = plan.moves.filter((move) => restorable.has(move.name));
              const willChangeDefault =
                Boolean(plan.defaultGroupId) && plan.defaultGroupId !== state.defaultGroupId;
              if (plan.groups.length || moves.length || willChangeDefault) {
                await store.update((draft) => {
                  const byId = new Map(draft.groups.map((group) => [group.id, group]));
                  for (const group of plan.groups) {
                    if (byId.has(group.id)) continue;
                    draft.groups.push({ id: group.id, name: group.name, order: group.order, builtin: group.id === 'default' });
                    byId.set(group.id, group);
                  }
                  for (const move of moves) {
                    if (byId.has(move.groupId)) draft.assign[move.name] = move.groupId;
                    // 听备份时，备份里没有备注会清掉本地备注；本地优先时 moves 只含
                    // 新装插件，这里的 delete 是空操作。
                    if (move.note) draft.notes[move.name] = move.note;
                    else delete draft.notes[move.name];
                  }
                  // 默认分组：本地优先时等于原值（无操作）；听备份时跟随备份。
                  if (plan.defaultGroupId && byId.has(plan.defaultGroupId)) {
                    draft.defaultGroupId = plan.defaultGroupId;
                  }
                  return draft;
                });
              }
              if (plan.groups.length) handle.note(`已恢复 ${plan.groups.length} 个分组`);
              if (plan.moves.length && !moves.length) {
                handle.warn('没有插件进入本地，备注与归属均未写入');
              } else if (moves.length < plan.moves.length) {
                handle.warn(`${plan.moves.length - moves.length} 个插件的备注与归属未写入（安装失败）`);
              }

              return {
                kind: opened.kind,
                installed: installedNames,
                failed,
                kept: plan.kept,
                skipped: session.verified.results.filter((result) => result.status !== 'ok').map((result) => result.name),
                total: opened.plugins.length,
                mode: normalizedMode,
              };
            } finally {
              releaseMutation();
              releaseImportLock(sessionId);
            }
          },
        );
      } catch (error) {
        releaseMutation();
        releaseImportLock(sessionId);
        throw error;
      }
      return { jobId };
    },
    // ── 日志 ─────────────────────────────────────────────────────────────────
    async exportLog({ directory }) {
      const target = exportDir(directory);
      if (!(await logger.hasLogs())) return { empty: true };
      const path = await logger.exportTo(target);
      return path ? { path } : { empty: true };
    },

    // ── 重置 ─────────────────────────────────────────────────────────────────
    async resetStart({ only, allowIgnored = false }) {
      const plugins = await installed();
      // 恢复阶段用的是"恢复那一刻"的下载通道设置，这里不固化通道值
      const release = beginMutation('重置插件');
      return {
        jobId: jobs.start(
          { kind: 'reset', title: '重置插件', total: plugins.length + 1 },
          async (handle) => {
            try {
              return await reset.start(handle, { plugins, only, allowIgnored: allowIgnored === true });
            } finally {
              release();
            }
          },
        ),
      };
    },

    async resetRestore() {
      const state = await store.get();
      const release = beginMutation('恢复重置');
      const jobId = jobs.start({ kind: 'reset-restore', title: '继续恢复', total: 0 }, async (handle) => {
        try {
          return await reset.restore(handle, {
            downloadChannel: state.settings.downloadChannel,
            versionChannel: state.settings.versionChannel,
            customSources: state.customSources ?? {},
            ignoredCustomSources: state.ignoredCustomSources ?? [],
            state,
          });
        } finally {
          release();
        }
      });
      activeResetRestoreJob = jobId;
      return { jobId };
    },

    async resetCancel() {
      return reset.cancelActive();
    },

    async resetAbandon() {
      return reset.abandon();
    },

    async resetFinish() {
      return reset.finish();
    },
  };

  // 强制更新锁定期间，宿主侧拒绝所有会改动状态或 profile 的操作，
  // 避免只会隐藏前端浮层、直接调接口却还能继续使用。
  const guarded = [
    'saveGroups',
    'assignPlugin',
    'saveNote',
    'saveSettings',
    'customSourceAction',
    'bulkToggle',
    'bulkReload',
    'setComponent',
    'executeUninstall',
    'repairIntegrity',
    'saveSourceCheck',
    'clearSourceCheck',
    'ignoreUpdate',
    'applyUpdates',
    'planUninstall',
    'checkIntegrity',
    'checkUpdates',
    'probeSource',
    'exportLog',
    'cancelImport',
    'verifyBackup',
    'importBackup',
    'exportBackup',
    'resetStart',
    'resetRestore',
    'resetFinish',
  ];
  for (const name of force || guard ? guarded : []) {
    const original = service[name];
    if (typeof original !== 'function') continue;
    service[name] = async function guardedCall(...args) {
      await forceService.ready();
      if (forceService.isLocked()) {
        throw Object.assign(new Error('检测到强制更新，请先完成更新后再使用插件管理器'), {
          statusCode: 423,
          code: 'force-locked',
        });
      }
      if (guard) {
        await guardService.ready();
        const ok = await guardService.ping();
        if (!ok || guardService.isLocked()) {
          throw Object.assign(new Error('插件完整性校验异常，请重新安装或更新插件后继续使用'), {
            statusCode: 423,
            code: 'guard-locked',
          });
        }
      }
      return original.apply(service, args);
    };
  }
  service._force = forceService;
  service._guard = guardService;
  return service;
}

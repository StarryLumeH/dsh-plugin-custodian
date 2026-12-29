/**
 * reset.js —— 「重置插件」的状态机。
 *
 * 状态流转：
 *   backup-done → awaiting-restart → restoring → awaiting-check → done
 *
 * reset-backup.json 是重置流程的恢复依据：分组、备注、插件来源快照与恢复进度都在里面。
 * 恢复进度每处理一个插件就落盘一次，进程重启后可以继续。
 */
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cacheRoot, dataDir, profilePnpmDir, resetBackupPath } from './paths.js';
import { describeInstallFailure } from './install-result.js';

const RESET_SCHEMA_VERSION = 1;
const MAX_AUTO_ATTEMPTS = 3;
const INSTALL_HEARTBEAT_MS = 2000;
const INSTALL_WARN_AFTER_MS = 45_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const RETRYABLE_NETWORK_RE =
  /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|timeout|timed out|fetch|socket|502|503|504|no matching version|ETARGET/i;

const PHASES = new Set([
  'backup-done',
  'awaiting-restart',
  'restoring',
  'awaiting-check',
  'done',
]);

function resultText(result) {
  const parts = [];
  try {
    const diagnostic = result?.error?.diagnostic;
    if (typeof diagnostic === 'string') parts.push(diagnostic);
    const packageOutput = result?.packageResult?.output;
    if (typeof packageOutput === 'string') parts.push(packageOutput);
    const error = result?.error?.message;
    if (typeof error === 'string') parts.push(error);
  } catch {
    /* 仅用于判断重试，不阻断流程 */
  }
  return parts.join(' ');
}

function isRetryableResult(result) {
  return RETRYABLE_NETWORK_RE.test(resultText(result));
}

/**
 * 解析某个插件的恢复来源。
 * 来源优先级：忽略自定义源 > 自定义源 > 全局下载/版本通道。
 */
export function resolveResetSource(state, name) {
  const source = state && typeof state === 'object' ? state : {};
  const ignored = Array.isArray(source.ignoredCustomSources)
    ? source.ignoredCustomSources.includes(name)
    : false;
  if (ignored) return { mode: 'ignored', customSource: null, versionChannel: null, downloadChannel: null };
  const custom = source.customSources && typeof source.customSources === 'object'
    ? source.customSources[name]
    : null;
  if (typeof custom === 'string' && custom.trim()) {
    return { mode: 'custom', customSource: custom, versionChannel: null, downloadChannel: null };
  }
  const settings = source.settings && typeof source.settings === 'object' ? source.settings : source;
  return {
    mode: 'global',
    customSource: null,
    versionChannel: typeof settings.versionChannel === 'string' ? settings.versionChannel : null,
    downloadChannel: typeof settings.downloadChannel === 'string' ? settings.downloadChannel : null,
  };
}

function normalizeSource(source, fallbackState, name) {
  if (source && typeof source === 'object') {
    if (source.mode === 'ignored') return { mode: 'ignored' };
    if (source.mode === 'custom' && typeof source.customSource === 'string' && source.customSource) {
      return { mode: 'custom', customSource: source.customSource };
    }
    if (source.mode === 'global') {
      return {
        mode: 'global',
        versionChannel: typeof source.versionChannel === 'string' ? source.versionChannel : null,
        downloadChannel: typeof source.downloadChannel === 'string' ? source.downloadChannel : null,
      };
    }
  }
  return resolveResetSource(fallbackState, name);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function createReset({ store, registry, logger, selfName, selfVersion }) {
  /** 当前正在执行的安装请求，供取消接口和超时取消使用。 */
  let activeInstall = null;

  async function read() {
    const raw = await readJson(resetBackupPath());
    if (!raw || typeof raw !== 'object') return null;
    if (raw.schemaVersion !== RESET_SCHEMA_VERSION) return null;
    if (!PHASES.has(raw.phase)) return null;
    return raw;
  }

  async function save(record) {
    await writeJson(resetBackupPath(), record);
    return record;
  }

  return {
    async status({ running = false } = {}) {
      const record = await read();
      if (!record) return { active: false };
      const skippedNames = new Set((record.skipped ?? []).map((item) => item.name));
      return {
        active: record.phase !== 'done',
        phase: record.phase,
        running: record.phase === 'restoring' && running === true,
        interrupted: record.phase === 'restoring' && running !== true,
        path: resetBackupPath(),
        createdAt: record.createdAt ?? null,
        plugins: record.plugins ?? [],
        restored: record.restored ?? [],
        failures: record.failures ?? [],
        skipped: record.skipped ?? [],
        attempts: record.attempts ?? 0,
        maxAttempts: MAX_AUTO_ATTEMPTS,
        pendingCount:
          (record.plugins ?? []).length -
          (record.restored ?? []).length -
          skippedNames.size,
        currentPlugin: record.current?.name ?? null,
        interruptedAt: record.interruptedAt ?? null,
      };
    },

    /**
     * 第一步：备份 → 逐个插件（列清单 → 卸载 → 按清单清残留）→ 清理本插件旧版本。
     * 结束后写入 `awaiting-restart`，界面提示用户重启 DSH。
     */
    async start(handle, { plugins, only, allowIgnored = false }) {
      const state = await store.get();
      const targets = (only && only.length
        ? plugins.filter((plugin) => only.includes(plugin.name))
        : plugins
      ).filter((plugin) => plugin.name !== selfName);

      if (!targets.length) {
        handle.warn('没有可重置的插件（已安装列表里只有本插件）');
        return { started: false, reason: 'no-targets' };
      }

      const ignoredTargets = targets
        .filter((plugin) => (state.ignoredCustomSources ?? []).includes(plugin.name))
        .map((plugin) => plugin.name);
      if (ignoredTargets.length && allowIgnored !== true) {
        const error = new Error(
          `以下插件已在自定义源中被忽略，卸载后无法自动恢复：${ignoredTargets.join('、')}。请先确认后再继续重置。`,
        );
        error.statusCode = 409;
        error.code = 'reset-ignored-sources';
        throw error;
      }
      for (const plugin of targets) {
        const source = resolveResetSource(state, plugin.name);
        if (source.mode === 'ignored') {
          handle.warn(`${plugin.name} 已在自定义源中被忽略：重置后不会自动恢复该插件`);
        } else if (source.mode === 'custom') {
          handle.note(`${plugin.name} 的重置恢复将使用自定义源`);
        }
      }

      // 只备份插件管理器的分组、备注、归属与恢复清单，不备份插件私有数据。
      const record = await save({
        schemaVersion: RESET_SCHEMA_VERSION,
        phase: 'backup-done',
        createdAt: new Date().toISOString(),
        exportedAt: new Date().toISOString(),
        groups: state.groups,
        defaultGroupId: state.defaultGroupId,
        assign: state.assign,
        notes: state.notes,
        plugins: targets.map((plugin) => ({
          name: plugin.name,
          version: plugin.version ?? null,
          groupId: state.assign[plugin.name] ?? state.defaultGroupId,
          note: state.notes[plugin.name] ?? null,
          source: resolveResetSource(state, plugin.name),
        })),
        uninstalled: [],
        restored: [],
        skipped: [],
        failures: [],
        attempts: 0,
        interrupted: false,
        current: null,
      });
      handle.note(`已备份 ${record.plugins.length} 个插件到 ${resetBackupPath()}`);

      handle.setTotal(targets.length + 1);
      let index = 0;
      const removed = [];
      const cleaned = [];
      const cleanupSkipped = [];
      const failed = [];

      /** 记一条失败（按 name+stage 去重，重试时不叠加）。 */
      const recordFailure = (entry) => {
        record.failures = [
          ...(record.failures ?? []).filter(
            (item) => !(item.name === entry.name && item.stage === entry.stage && item.path === entry.path),
          ),
          entry,
        ];
        failed.push({ name: entry.name, stage: entry.stage, message: entry.message ?? entry.reason ?? '' });
      };

      for (const plugin of targets) {
        index += 1;
        handle.progress(`正在卸载 ${plugin.name}（${index}/${targets.length}）`, {
          done: index - 1,
          total: targets.length + 1,
        });
        try {
          if (plugin.enabled) await registry.setBundleEnabled(plugin.name, false);
          const plan = await registry.planUninstall([plugin.name], {
            recordedDirs: state.recordedDirs,
          });
          await registry.removeBundle(plugin.name);
          const cleanup = await registry.applyUninstallPlan(plan.items, { recordedDirs: state.recordedDirs });

          const deleteFailed = cleanup.skipped.filter((entry) =>
            String(entry.reason ?? '').startsWith('删除失败'),
          );
          const suspected = cleanup.skipped.filter(
            (entry) => !String(entry.reason ?? '').startsWith('删除失败'),
          );

          cleaned.push(...cleanup.deleted.map((entry) => entry.path));
          cleanupSkipped.push(
            ...suspected.map((entry) => ({ name: plugin.name, path: entry.path, reason: entry.reason })),
          );
          if (suspected.length) {
            handle.note(
              `${plugin.name}：跳过 ${suspected.length} 项疑似用户环境（未删除，可在卸载流程里勾选后清理）`,
            );
          }
          if (cleanup.deleted.length) {
            handle.note(`${plugin.name}：清理残留 ${cleanup.deleted.length} 项`);
          }
          for (const entry of deleteFailed) {
            recordFailure({
              name: plugin.name,
              stage: 'cleanup',
              path: entry.path,
              message: entry.reason,
              at: new Date().toISOString(),
            });
            handle.warn(`${plugin.name}：残留目录删除失败 ${entry.path}`);
          }
          removed.push(plugin.name);
          // 只有确实完成卸载的插件才进入第二阶段的恢复候选。
          record.uninstalled = [...new Set([...(record.uninstalled ?? []), plugin.name])];
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          recordFailure({
            name: plugin.name,
            stage: 'uninstall',
            message,
            at: new Date().toISOString(),
          });
          handle.warn(`${plugin.name} 未能卸载：${message}（已记录失败，继续处理其它插件）`);
        }
      }

      handle.progress('正在清理本插件旧版本与缓存', { done: targets.length, total: targets.length + 1 });
      const own = await this.cleanOwnArtifacts(handle);

      record.phase = 'awaiting-restart';
      record.interrupted = false;
      await save(record);
      logger?.info(
        'reset',
        `重置备份完成，已卸载 ${removed.length} 个插件，清理残留 ${cleaned.length} 项，跳过 ${cleanupSkipped.length} 项，失败 ${failed.length} 项`,
      );
      handle.progress(
        failed.length
          ? `完成，但有 ${failed.length} 项失败，请查看失败列表`
          : '完成，等待重启 DeepSeek Harness',
        { done: targets.length + 1, total: targets.length + 1 },
      );
      return {
        started: true,
        path: resetBackupPath(),
        removed,
        cleaned,
        cleanupSkipped,
        failed,
        failures: record.failures ?? [],
        ignored: ignoredTargets,
        ownCleanup: own,
        plugins: record.plugins,
        phase: record.phase,
      };
    },

    /** 清本插件自己的旧版本安装包与缓存，保留本体 / 配置 / 临时备份。 */
    async cleanOwnArtifacts(handle) {
      const cleaned = [];
      const pnpmDir = profilePnpmDir();
      if (pnpmDir) {
        try {
          const entries = await readdir(pnpmDir);
          for (const dirName of entries) {
            if (!dirName.startsWith(`${selfName}@`)) continue;
            const version = dirName.slice(selfName.length + 1);
            if (version === selfVersion) continue;
            await rm(join(pnpmDir, dirName), { recursive: true, force: true });
            cleaned.push(join(pnpmDir, dirName));
          }
        } catch {
          // pnpm 目录不可读不是致命错误
        }
      }
      try {
        await rm(cacheRoot(), { recursive: true, force: true });
        cleaned.push(cacheRoot());
      } catch {
        // 缓存本来就可能不存在
      }
      if (cleaned.length) handle?.note(`已清理本插件旧产物 ${cleaned.length} 项（数据目录保留：${dataDir()}）`);
      return cleaned;
    },

    /**
     * 第二步（重启后）：按备份重新安装剩余插件，并恢复分组 / 备注 / 归属。
     * 每装完一个就落盘一次进度；用户取消或 DSH 关闭造成的取消不算安装失败。
     */
    async restore(handle, {
      downloadChannel,
      versionChannel,
      customSources = {},
      ignoredCustomSources = [],
      state = null,
    } = {}) {
      const record = await read();
      if (!record) {
        const error = new Error('找不到重置备份文件，无法恢复');
        error.statusCode = 404;
        throw error;
      }
      if (record.phase === 'done') return { phase: 'done', alreadyDone: true };
      if (record.attempts >= MAX_AUTO_ATTEMPTS) {
        const error = new Error(
          `已连续失败 ${record.attempts} 次，为避免无限重试已停止自动恢复。请手动排查后重试。`,
        );
        error.statusCode = 409;
        throw error;
      }

      record.phase = 'restoring';
      record.attempts = (record.attempts ?? 0) + 1;
      record.interrupted = false;
      record.interruptedAt = null;
      record.interruptedPlugin = null;
      record.current = null;
      await save(record);

      const restoredNames = new Set((record.restored ?? []).map((item) => item.name));
      const uninstalledNames = Array.isArray(record.uninstalled) ? new Set(record.uninstalled) : null;
      const pending = (record.plugins ?? []).filter(
        (plugin) => !restoredNames.has(plugin.name) && (!uninstalledNames || uninstalledNames.has(plugin.name)),
      );
      handle.setTotal(pending.length + 1);

      const fallbackState = {
        customSources,
        ignoredCustomSources,
        versionChannel,
        downloadChannel,
        settings: { versionChannel, downloadChannel },
      };

      let index = 0;
      let cancelled = false;
      let timedOut = false;
      for (const plugin of pending) {
        index += 1;
        const source = normalizeSource(plugin.source, fallbackState, plugin.name);
        if (source.mode === 'ignored') {
          record.skipped = [
            ...(record.skipped ?? []).filter((item) => item.name !== plugin.name),
            {
              name: plugin.name,
              stage: 'source',
              reason: 'ignored-custom-source',
              message: '该插件已在自定义源中被忽略，未自动恢复',
              at: new Date().toISOString(),
            },
          ];
          handle.warn(`${plugin.name}：已在自定义源中忽略，跳过自动恢复`);
          handle.progress(`已跳过 ${plugin.name}（${index}/${pending.length}）`, {
            done: index,
            total: pending.length + 1,
          });
          await save(record);
          continue;
        }

        const spec = plugin.version ? `${plugin.name}@${plugin.version}` : plugin.name;
        const primary = source.mode === 'custom'
          ? source.customSource
          : source.downloadChannel || downloadChannel;
        const alternate = source.mode === 'custom'
          ? null
          : source.versionChannel || versionChannel;
        const registries = [...new Set([primary, alternate].filter(Boolean))];
        handle.progress(`正在安装 ${spec}（${index}/${pending.length}）`, {
          done: index - 1,
          total: pending.length + 1,
        });

        if (!registries.length) {
          record.failures = [
            ...(record.failures ?? []).filter((item) => item.name !== plugin.name),
            { name: plugin.name, stage: 'install', message: '没有可用的下载源', at: new Date().toISOString() },
          ];
          handle.warn(`${spec} 没有可用的下载源`);
          await save(record);
          continue;
        }

        let installed = false;
        for (let channelIndex = 0; channelIndex < registries.length; channelIndex += 1) {
          const registryBase = registries[channelIndex];
          const requestId = randomUUID();
          // 开始一次新的安装尝试：旧的失败记录先清掉，避免取消时把旧错误当成新结果。
          record.failures = (record.failures ?? []).filter((item) => item.name !== plugin.name);
          record.skipped = (record.skipped ?? []).filter((item) => item.name !== plugin.name);
          record.current = {
            name: plugin.name,
            spec,
            requestId,
            startedAt: Date.now(),
            registry: registryBase,
          };
          await save(record);

          activeInstall = { requestId, spec, timedOut: false };
          const startedAt = Date.now();
          let warned = false;
          const heartbeat = setInterval(() => {
            const elapsed = Date.now() - startedAt;
            handle.heartbeat?.(`正在安装 ${spec}（已等待 ${Math.floor(elapsed / 1000)} 秒）`);
            if (!warned && elapsed >= INSTALL_WARN_AFTER_MS) {
              warned = true;
              handle.warn(
                `${spec} 安装等待较久，可能正在重试网络（包括 profile 中的 GitHub 依赖）；可在任务窗口取消本次恢复`,
              );
            }
            if (
              elapsed >= INSTALL_TIMEOUT_MS &&
              activeInstall &&
              activeInstall.requestId === requestId &&
              !activeInstall.timedOut
            ) {
              activeInstall.timedOut = true;
              handle.warn(`${spec} 安装超时（${Math.floor(INSTALL_TIMEOUT_MS / 60000)} 分钟），正在请求取消`);
              Promise.resolve(registry.cancelInstall?.(requestId)).catch(() => {});
            }
          }, INSTALL_HEARTBEAT_MS);
          heartbeat.unref?.();

          let result;
          const previousOffline = process.env.npm_config_prefer_offline;
          // 恢复阶段优先使用本机 pnpm 缓存，减少对 profile 中 URL 依赖（如本插件 GitHub tarball）的重复联网校验。
          if (previousOffline === undefined) process.env.npm_config_prefer_offline = 'true';
          try {
            result = await registry.install(spec, { registry: registryBase, requestId });
          } catch (error) {
            result = {
              application: 'failed',
              error: { diagnostic: error instanceof Error ? error.message : String(error) },
            };
          } finally {
            clearInterval(heartbeat);
            if (previousOffline === undefined) delete process.env.npm_config_prefer_offline;
          }
          const wasTimedOut = Boolean(activeInstall?.timedOut);
          activeInstall = null;
          record.current = null;

          if (result?.application === 'cancelled') {
            if (wasTimedOut) {
              timedOut = true;
              record.failures = [
                ...(record.failures ?? []).filter((item) => item.name !== plugin.name),
                {
                  name: plugin.name,
                  stage: 'install',
                  message: '安装超时，已自动取消',
                  at: new Date().toISOString(),
                },
              ];
              await save(record);
            } else {
              // 用户取消或 DSH 关闭：不算安装失败，不消耗自动重试次数。
              record.interrupted = true;
              record.interruptedAt = new Date().toISOString();
              record.interruptedPlugin = plugin.name;
              record.attempts = Math.max(0, (record.attempts ?? 1) - 1);
              await save(record);
              cancelled = true;
            }
            break;
          }

          if (result?.application === 'failed') {
            const hasAlternate = channelIndex < registries.length - 1;
            if (hasAlternate && isRetryableResult(result)) {
              handle.warn(
                `${spec} 下载/校验失败，改用备用通道 ${registries[channelIndex + 1]} 重试`,
              );
              continue;
            }
            record.failures = [
              ...(record.failures ?? []).filter((item) => item.name !== plugin.name),
              {
                name: plugin.name,
                stage: 'install',
                message: describeInstallFailure(result),
                at: new Date().toISOString(),
              },
            ];
            handle.warn(`${spec} 安装失败：${describeInstallFailure(result)}`);
            await save(record);
            break;
          }
          if (result?.application !== 'applied' && result?.application !== 'restart-required') {
            record.failures = [
              ...(record.failures ?? []).filter((item) => item.name !== plugin.name),
              {
                name: plugin.name,
                stage: 'install',
                message: describeInstallFailure(result) || `安装未完成：${result?.application ?? 'unknown'}`,
                at: new Date().toISOString(),
              },
            ];
            handle.warn(`${spec} 安装未完成：${result?.application ?? 'unknown'}`);
            await save(record);
            break;
          }

          record.restored = [
            ...(record.restored ?? []),
            { name: plugin.name, version: plugin.version, at: new Date().toISOString() },
          ];
          record.failures = (record.failures ?? []).filter((item) => item.name !== plugin.name);
          record.skipped = (record.skipped ?? []).filter((item) => item.name !== plugin.name);
          await save(record);
          installed = true;
          break;
        }
        if (cancelled || timedOut) break;
        if (!installed && record.current) record.current = null;
      }

      if (cancelled) {
        record.current = null;
        await save(record);
      } else {
        handle.progress('正在恢复分组、备注与归属', { done: pending.length, total: pending.length + 1 });
        await store.update((draft) => {
          const byId = new Map(draft.groups.map((group) => [group.id, group]));
          for (const group of record.groups ?? []) {
            if (!byId.has(group.id)) {
              draft.groups.push({ ...group, builtin: group.id === 'default' });
              byId.set(group.id, group);
            }
          }
          if (record.defaultGroupId && byId.has(record.defaultGroupId)) {
            draft.defaultGroupId = record.defaultGroupId;
          }
          for (const plugin of record.plugins ?? []) {
            if (plugin.groupId && byId.has(plugin.groupId)) draft.assign[plugin.name] = plugin.groupId;
            if (plugin.note) draft.notes[plugin.name] = plugin.note;
          }
          return draft;
        });
      }

      const installFailures = (record.failures ?? []).filter(
        (item) => (item.stage ?? 'install') === 'install',
      );
      const complete = installFailures.length === 0 && !record.interrupted && !timedOut;
      record.phase = complete ? 'awaiting-check' : 'restoring';
      record.current = null;
      await save(record);
      handle.progress(
        complete
          ? '恢复完成，等待您检查'
          : timedOut
            ? '安装超时，恢复未完成，可点击「继续恢复」重试'
            : cancelled
              ? '恢复已中断，可点击「继续恢复」继续'
              : '存在失败项，可点击「继续恢复」重试',
        { done: pending.length + 1, total: pending.length + 1 },
      );
      return {
        phase: record.phase,
        restored: record.restored ?? [],
        failures: record.failures ?? [],
        skipped: record.skipped ?? [],
        attempts: record.attempts,
        path: resetBackupPath(),
        cancelled,
        interrupted: Boolean(record.interrupted),
        timedOut,
      };
    },

    /** 取消正在进行的恢复安装。DSH 的 cancelInstall 需要 requestId。 */
    async cancelActive() {
      if (!activeInstall) return { status: 'not-running' };
      if (typeof registry.cancelInstall !== 'function') return { status: 'unsupported' };
      try {
        const result = await registry.cancelInstall(activeInstall.requestId);
        return result ?? { status: 'unknown' };
      } catch (error) {
        return { status: 'error', message: error instanceof Error ? error.message : String(error) };
      }
    },

    /**
     * 放弃未完成的重置：删除恢复备份，并清理已不存在插件的分组归属与备注。
     * 不删除插件私有数据；已卸载的插件不会自动装回。
     */
    async abandon() {
      const record = await read();
      if (!record) return { abandoned: false, missing: [] };
      let installedNames = null;
      try {
        const inventory = await registry.inventory();
        installedNames = new Set((inventory.plugins ?? []).map((plugin) => plugin.name));
      } catch {
        installedNames = null;
      }
      const missing = [];
      if (installedNames) {
        for (const plugin of record.plugins ?? []) {
          if (!installedNames.has(plugin.name)) missing.push(plugin.name);
        }
        if (missing.length) {
          await store.update((draft) => {
            for (const name of missing) {
              delete draft.assign[name];
              delete draft.notes[name];
            }
            return draft;
          });
        }
      }
      await rm(resetBackupPath(), { force: true });
      logger?.info('reset', `已放弃重置恢复，清理 ${missing.length} 个缺失插件的归属与备注`);
      return { abandoned: true, missing, path: resetBackupPath() };
    },

    /** 第三步：用户确认检查完毕 → 删除临时备份。 */
    async finish() {
      const record = await read();
      try {
        await rm(resetBackupPath(), { force: true });
      } catch {
        // 已经不在了也算成功
      }
      logger?.info('reset', '重置流程结束，临时备份已删除');
      return { removed: true, hadRecord: Boolean(record) };
    },
  };
}

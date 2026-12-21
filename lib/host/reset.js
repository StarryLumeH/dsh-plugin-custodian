/**
 * reset.js —— 「重置插件」的状态机。
 *
 * 状态流转（与需求逐字对应）：
 *   backup-done → awaiting-restart → restoring → awaiting-check → done
 *
 * 备份文件 `<data>/reset-backup.json` 是本模块唯一的真相：分组、备注、插件名、
 * 版本、导出时间与恢复进度都在里面。进程重启后靠它继续，因此恢复进度必须**每装完
 * 一个就落盘一次**，不能等全部结束再写。
 */
import { readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cacheRoot, dataDir, profilePnpmDir, resetBackupPath } from './paths.js';
import { describeInstallFailure } from './install-result.js';

const RESET_SCHEMA_VERSION = 1;
const MAX_AUTO_ATTEMPTS = 3;

const PHASES = new Set([
  'backup-done',
  'awaiting-restart',
  'restoring',
  'awaiting-check',
  'done',
]);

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
    async status() {
      const record = await read();
      if (!record) return { active: false };
      return {
        active: record.phase !== 'done',
        phase: record.phase,
        path: resetBackupPath(),
        createdAt: record.createdAt ?? null,
        plugins: record.plugins ?? [],
        restored: record.restored ?? [],
        failures: record.failures ?? [],
        attempts: record.attempts ?? 0,
        maxAttempts: MAX_AUTO_ATTEMPTS,
        pendingCount: (record.plugins ?? []).length - (record.restored ?? []).length,
      };
    },

    /**
     * 第一步：备份 → 逐个插件（列清单 → 卸载 → 按清单清残留）→ 清理本插件旧版本。
     * 结束后写入 `awaiting-restart`，界面提示用户重启 DSH。
     */
    async start(handle, { plugins, only }) {
      const state = await store.get();
      const targets = (only && only.length
        ? plugins.filter((plugin) => only.includes(plugin.name))
        : plugins
      ).filter((plugin) => plugin.name !== selfName);

      if (!targets.length) {
        handle.warn('没有可重置的插件（已安装列表里只有本插件）');
        return { started: false, reason: 'no-targets' };
      }

      // 重置备份与 state.json 同属"用户本机数据目录里的明文"（分组、备注、插件名）。
      // 刻意不加密：旁边的 state.json 本来就是明文，只给这一个文件加密是安全剧场。
      // 真要静态加密，应该整个数据目录一起做（本机密钥库），那是另一个取舍。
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
        })),
        restored: [],
        failures: [],
        attempts: 0,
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
          // 复用卸载流程：先列清单（此时安装目录还在），再卸载，最后按清单清残留。
          // 疑似用户环境（action!=='delete'）原样跳过，绝不碰。
          const plan = await registry.planUninstall([plugin.name], {
            recordedDirs: state.recordedDirs,
          });
          await registry.removeBundle(plugin.name);
          // recordedDirs 一起传下去：applyUninstallPlan 会在宿主侧重算可删集合，
          // 只认它自己算出来的路径。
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
          // 目录确实没删掉 → 必须记失败，绝不能让界面显示"已清理"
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
     * 每装完一个就落盘一次进度，失败也能"继续恢复"。
     */
    async restore(handle, { downloadChannel }) {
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
      await save(record);

      const restoredNames = new Set((record.restored ?? []).map((item) => item.name));
      const pending = (record.plugins ?? []).filter((plugin) => !restoredNames.has(plugin.name));
      handle.setTotal(pending.length + 1);

      let index = 0;
      for (const plugin of pending) {
        index += 1;
        const spec = plugin.version ? `${plugin.name}@${plugin.version}` : plugin.name;
        handle.progress(`正在安装 ${spec}（${index}/${pending.length}）`, {
          done: index - 1,
          total: pending.length + 1,
        });
        try {
          const result = await registry.install(spec, { registry: downloadChannel });
          if (result.application === 'failed') {
            throw new Error(describeInstallFailure(result));
          }
          if (result.application === 'cancelled') throw new Error('安装已取消');
          record.restored = [...(record.restored ?? []), { name: plugin.name, version: plugin.version, at: new Date().toISOString() }];
          record.failures = (record.failures ?? []).filter((item) => item.name !== plugin.name);
        } catch (error) {
          record.failures = [
            ...(record.failures ?? []).filter((item) => item.name !== plugin.name),
            { name: plugin.name, stage: 'install', message: error.message, at: new Date().toISOString() },
          ];
          handle.warn(`${spec} 安装失败：${error.message}`);
        }
        await save(record);
      }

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

      // 只统计"安装阶段"的失败：卸载/清理阶段的失败在第一步就已落盘，
      // 若把它们也算进来，恢复即使全部成功也永远到不了 awaiting-check。
      const installFailures = (record.failures ?? []).filter(
        (item) => (item.stage ?? 'install') === 'install',
      );
      const complete = installFailures.length === 0;
      record.phase = complete ? 'awaiting-check' : 'restoring';
      await save(record);
      handle.progress(complete ? '恢复完成，等待您检查' : '存在失败项，可点击「继续恢复」', {
        done: pending.length + 1,
        total: pending.length + 1,
      });
      return {
        phase: record.phase,
        restored: record.restored ?? [],
        failures: record.failures ?? [],
        attempts: record.attempts,
        path: resetBackupPath(),
      };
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

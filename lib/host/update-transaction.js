/**
 * update-transaction.js —— 「更新插件」的事务：记录启用状态 → 移除旧版 → 安装新版 →
 * 重读 inventory 复核 → 失败回滚 → 清理 profile 内旧版本目录。
 *
 * 为什么独立成模块：这串操作有严格的顺序与回滚语义，属于领域逻辑；`service.js` 只负责
 * 拿锁、起任务、把进度句柄传进来。依赖通过参数注入（registry / logger / fetchLatest），
 * 所以它可以在不联网、不碰 DSH 的测试里完整跑一遍。
 *
 * 对外只有一个方法：
 *   apply(handle, { names, downloadChannel, versionChannel }) → { updated, failed }
 */
import { describeInstallFailure, installFailureHint, isFileLockFailure } from './install-result.js';
import { compareVersions, fetchPackument, latestVersion } from './npm.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isIncompatiblePlugin(plugin) {
  const code = plugin?.error?.code;
  return code === 'incompatible-version' || code === 'incompatible';
}

/** 默认实现：从 npm 元数据里取最新版本号。测试注入假实现即可离线。 */
export async function defaultFetchLatest(name, channel) {
  const packument = await fetchPackument(name, channel);
  return latestVersion(packument);
}

export function createUpdateTransaction({ registry, logger, fetchLatest = defaultFetchLatest }) {
  const installOne = (name, version, enabled, channel) =>
    registry.install(`${name}@${version}`, {
      registry: channel || undefined,
      enabled,
      saveExact: true,
    });

  /** HMR 下必须先把旧版本移除；文件被占用时先停插件、等一会儿再试一次。 */
  const removeOld = async (name) => {
    let result;
    try {
      result = await registry.removeBundle(name);
    } catch (error) {
      if (!isFileLockFailure(error.message)) throw error;
      result = { application: 'failed', error: { code: 'operation-error', diagnostic: error.message } };
    }
    const locked =
      result?.error?.code === 'bundle-in-use' || isFileLockFailure(describeInstallFailure(result));
    if (result?.application === 'failed' && locked) {
      try {
        await registry.disable(name);
      } catch {
        /* 已经停过/已卸载时忽略 */
      }
      await sleep(1800);
      result = await registry.removeBundle(name);
    }
    return result;
  };

  /** 安装结果不是唯一真相：再读一次 inventory，确认版本与启用状态真的落盘。 */
  const verifyInstalled = async (name, expectedVersion, expectEnabled, allowStaleVersion) => {
    const read = async () => {
      // 绕过 registry 的短效枚举缓存：刚安装完必须看到最新状态
      registry.invalidateInventory?.();
      return registry.inventory();
    };
    let plugin = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const inventory = await read();
      plugin = inventory.plugins.find((entry) => entry.name === name) ?? null;
      const versionOk = !expectedVersion || plugin?.version === expectedVersion;
      const enabledOk = !expectEnabled || Boolean(plugin?.enabled);
      if (plugin && versionOk && enabledOk) break;
      if (attempt < 4) await sleep(250);
    }
    if (!plugin) throw new Error('安装返回成功，但重新读取插件列表时找不到它');
    let warning = '';
    if (expectedVersion && plugin.version !== expectedVersion) {
      const detail = `版本核对失败：期望 ${expectedVersion}，实际 ${plugin.version ?? '未知'}`;
      // restart-required 时运行中的版本可能还是旧的，等重启后再核对；
      // applied 则必须当场核对通过。
      if (!allowStaleVersion) throw new Error(detail);
      warning = detail;
    }
    if (expectEnabled && !plugin.enabled) {
      await registry.enable(name);
      const after = await read();
      const refreshed = after.plugins.find((entry) => entry.name === name);
      if (!refreshed?.enabled) throw new Error('安装后启用状态核对失败');
    }
    if (!expectEnabled && plugin.enabled) {
      await registry.disable(name);
    }
    return { plugin, version: plugin.version ?? expectedVersion, warning };
  };

  /** 只清 profile 内该包的旧版本虚拟目录；绝不动当前 installDir / 全局 pnpm store。 */
  const cleanupStale = async (name, keepVersions, label, handle) => {
    try {
      const result = await registry.cleanupStaleStores(name, keepVersions);
      const failedDirs = keepVersions.length ? [] : await registry.cleanupFailedInstall(name);
      const deleted = result.deleted.length + failedDirs.length;
      if (deleted) {
        handle.note(`${name}：${label}清理 ${deleted} 项旧版本/残留目录`);
      } else {
        handle.note(`${name}：${label}检查完成，profile 内无旧版本残留`);
      }
      if (result.skipped.length) handle.warn(`${name}：${label}有 ${result.skipped.length} 项未能清理`);
    } catch (error) {
      handle.warn(`${name}：${label}清理失败（不影响更新结果）：${error.message}`);
    }
  };

  /** 失败回滚：新版本装不上时把旧版本装回去，而不是只"恢复启用"。 */
  const recoverOldVersion = async ({ name, localVersion, wasEnabled, existed, removed, channels }) => {
    if (!existed) return { message: '', restoredVersion: null };
    if (!removed) {
      // 旧版本还在，只是可能被临时停用；重新选中即可。
      if (!wasEnabled) return { message: '', restoredVersion: localVersion };
      try {
        await registry.enable(name);
        return { message: '已恢复启用状态', restoredVersion: localVersion };
      } catch {
        return {
          message: '恢复启用失败，请到 DSH 原生插件页手动启用',
          restoredVersion: localVersion,
        };
      }
    }
    if (!localVersion) {
      return {
        message: '旧版本号未知，插件已被卸载，请到 DSH 原生插件页重新安装',
        restoredVersion: null,
      };
    }
    let last = '';
    for (const channel of channels) {
      try {
        const restored = await installOne(name, localVersion, wasEnabled, channel);
        if (restored.application === 'failed') {
          last = describeInstallFailure(restored);
          continue;
        }
        return {
          message: `已恢复旧版本 ${localVersion}${restored.application === 'restart-required' ? '（需重启 DSH 生效）' : ''}`,
          restoredVersion: localVersion,
        };
      } catch (error) {
        last = error.message;
      }
    }
    return {
      message: `旧版本 ${localVersion} 恢复失败：${last || '未知原因'}，插件已卸载，请到 DSH 原生插件页重新安装`,
      restoredVersion: null,
    };
  };

  return {
    async apply(handle, { names, downloadChannel, versionChannel, customSources = {}, ignoredCustomSources = [] }) {
      const updated = [];
      const failed = [];
      const ignoredCustom = new Set(ignoredCustomSources);

      /** 注册表/网络类失败才值得换另一条通道重试；文件占用重试没用。 */
      const shouldRetryOtherChannel = (result, retryVersionChannel, retryDownloadChannel) => {
        if (!retryVersionChannel || !retryDownloadChannel || retryVersionChannel === retryDownloadChannel) return false;
        const text = `${result?.error?.diagnostic ?? ''} ${describeInstallFailure(result)}`;
        return /not-found|no matching|ETARGET|404|network|ECONN|ENOTFOUND|EAI_AGAIN|fetch/i.test(text);
      };

      let index = 0;
      for (const name of names) {
        index += 1;
        handle.progress(`正在更新 ${name}（${index}/${names.length}）`, { done: index - 1, total: names.length });
        if (ignoredCustom.has(name)) {
          handle.note(`${name}：已在自定义源中忽略，跳过更新`);
          continue;
        }
        const customSource = customSources?.[name] || null;
        const pluginVersionChannel = customSource || versionChannel;
        const pluginDownloadChannel = customSource || downloadChannel;
        const channels = [...new Set([pluginDownloadChannel, pluginVersionChannel].filter(Boolean))];
        let wasEnabled = true;
        let existed = false;
        let localVersion = null;
        let removed = false;
        try {
          const latest = await fetchLatest(name, pluginVersionChannel);
          if (!latest) throw new Error(customSource ? '自定义源没有可用版本' : '官方源没有可用版本');
          const inventory = await registry.inventory();
          const plugin = inventory.plugins.find((entry) => entry.name === name);
          existed = Boolean(plugin);
          // DSH 因版本不兼容把插件置为 enabled=false；升级完成后应恢复启用并重新加载
          wasEnabled = isIncompatiblePlugin(plugin) ? true : plugin?.enabled ?? true;
          localVersion = plugin?.version ?? null;
          if (localVersion && compareVersions(latest, localVersion) <= 0) {
            handle.note(`${name} 已是最新（${localVersion}）`);
            updated.push({ name, version: localVersion, skipped: true });
            continue;
          }

          // 与原生 Update 一致：先移除旧 bundle，再安装新版本。
          // HMR 下直接 installBundle 会被 already-installed 拒绝；而且不先卸载，
          // 旧版本的文件/模块会一直占着。
          if (existed) {
            handle.note(`${name}：移除旧版本 ${localVersion ?? '（版本未知）'}`);
            const removal = await removeOld(name);
            if (removal?.application === 'failed') {
              throw new Error(
                `移除旧版本失败：${installFailureHint(removal, {
                  downloadChannel: pluginDownloadChannel,
                  versionChannel: pluginVersionChannel,
                })}`,
              );
            }
            removed = true;
          }

          handle.note(`${name}：安装 ${latest}`);
          let result = await installOne(name, latest, wasEnabled, pluginDownloadChannel);
          if (
            result?.application === 'failed' &&
            isFileLockFailure(
              installFailureHint(result, {
                downloadChannel: pluginDownloadChannel,
                versionChannel: pluginVersionChannel,
              }),
            )
          ) {
            handle.warn(`${name}：安装文件仍被占用，等待 1.5s 后重试一次`);
            await sleep(1500);
            result = await installOne(name, latest, wasEnabled, pluginDownloadChannel);
          }
          if (
            result?.application === 'failed' &&
            shouldRetryOtherChannel(result, pluginVersionChannel, pluginDownloadChannel)
          ) {
            handle.warn(`${name}：下载通道失败，改用版本通道 ${pluginVersionChannel} 重试`);
            result = await installOne(name, latest, wasEnabled, pluginVersionChannel);
          }
          if (result?.application !== 'applied' && result?.application !== 'restart-required') {
            const detail = result?.application === 'cancelled'
              ? '安装被取消'
              : `安装 ${latest} 失败：${installFailureHint(result, {
                  downloadChannel: pluginDownloadChannel,
                  versionChannel: pluginVersionChannel,
                })}`;
            throw new Error(detail);
          }
          if (result.pendingBuilds?.length) {
            handle.warn(
              `${name} 有未批准的构建脚本：${result.pendingBuilds.join(', ')}；` +
                '请先到 DSH 原生插件页允许这些脚本后重试',
            );
          }

          const allowStale = result.application === 'restart-required';
          const check = await verifyInstalled(name, result.version ?? latest, wasEnabled, allowStale);
          if (check.warning) {
            handle.warn(`${name}：${check.warning}（restart-required，重启后再核对）`);
          }
          const installedVersion = result.version ?? latest;
          await cleanupStale(
            name,
            [installedVersion, ...(allowStale && localVersion ? [localVersion] : [])],
            '旧版安装包',
            handle,
          );
          updated.push({
            name,
            version: installedVersion,
            previous: localVersion,
            restartRequired: allowStale,
          });
          if (wasEnabled) handle.note(`${name}：已启用 ${installedVersion}`);
          if (allowStale) handle.warn(`${name}：需要重启 DSH 后才能完全生效`);
        } catch (error) {
          const recovery = await recoverOldVersion({
            name,
            localVersion,
            wasEnabled,
            existed,
            removed,
            channels,
          });
          const message = `${error.message}${recovery.message ? `；${recovery.message}` : ''}`;
          failed.push({ name, message });
          handle.warn(`${name} 更新失败：${message}`);
          logger?.warn('updates', `${name} 更新失败：${message}`);
          await cleanupStale(
            name,
            recovery.restoredVersion ? [recovery.restoredVersion] : [],
            '失败残留',
            handle,
          );
        }
      }
      return { updated, failed };
    },
  };
}

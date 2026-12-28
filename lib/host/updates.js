/**
 * updates.js —— 检查更新（纯函数，状态由调用方持有）。
 *
 * 规则（逐条对应需求）：
 *   · 已卸载的包名自动从两张忽略名单里清掉；
 *   · 「永久忽略」的包不再联网检查（要它重新出现在列表里，用户在忽略页移除即可）；
 *   · 「仅忽略本次」只在远端版本**仍是**被忽略的那个版本时跳过；一旦出现更新的版本，
 *     记录自动失效并重新展示；
 *   · 检查更新永远跳过本插件自己。
 */
import {
  compareVersions,
  distOf,
  fetchPackument,
  latestVersion,
} from './npm.js';
import { majorOf, satisfiesRange } from './range.js';

/** 新版本是否需要先卸载旧版本才能升级 —— 只依据 manifest 字段判断。 */
function uninstallNote({ localVersion, latestVersion: next, engines, dshVersion }) {
  if (!localVersion || !next) return null;
  const localMajor = majorOf(localVersion);
  const nextMajor = majorOf(next);
  if (localMajor !== null && nextMajor !== null && nextMajor > localMajor) {
    return `跨大版本升级（${localVersion} → ${next}），需要卸载当前版本`;
  }
  const range = engines?.dsh;
  if (typeof range === 'string' && dshVersion) {
    const ok = satisfiesRange(dshVersion, range);
    if (ok === false) {
      return `新版本声明支持 DSH ${range}，当前为 ${dshVersion}`;
    }
  }
  return null;
}

/**
 * @returns {Promise<{
 *   items: any[], upToDate: any[], errors: any[],
 *   prunedOnce: string[], prunedForever: string[], dropped: string[]
 * }>}
 */
export async function evaluateUpdates({
  plugins,
  channel,
  ignoreOnce = {},
  ignoreForever = {},
  customSources = {},
  ignoredCustomSources = [],
  selfName,
  dshVersion = null,
  onProgress = () => {},
}) {
  const installed = new Map(plugins.map((plugin) => [plugin.name, plugin]));
  const ignoredCustom = new Set(ignoredCustomSources);
  const prunedOnce = [];
  const prunedForever = [];
  const dropped = [];

  // 已卸载 → 从两张名单里移除
  for (const name of Object.keys(ignoreOnce)) {
    if (!installed.has(name)) {
      dropped.push(name);
      prunedOnce.push(name);
    }
  }
  for (const name of Object.keys(ignoreForever)) {
    if (!installed.has(name) && !prunedForever.includes(name)) {
      prunedForever.push(name);
    }
  }

  const items = [];
  const upToDate = [];
  const errors = [];
  const total = plugins.length;
  let index = 0;

  for (const plugin of plugins) {
    index += 1;
    onProgress(`正在检查 ${plugin.name}（${index}/${total}）`, index, total);
    if (selfName && plugin.name === selfName) continue;

    // 已忽略自定义源：更新检查完全跳过，不联网、不出现在任何结果里
    if (ignoredCustom.has(plugin.name)) continue;

    // 永久忽略：完全不联网
    if (Object.prototype.hasOwnProperty.call(ignoreForever, plugin.name)) continue;

    try {
      const customChannel = customSources?.[plugin.name] || null;
      const lookupChannel = customChannel || channel;
      const packument = await fetchPackument(plugin.name, lookupChannel);
      const latest = latestVersion(packument);
      if (!latest) {
        errors.push({
          name: plugin.name,
          message: customChannel ? '自定义源没有可用版本' : '官方源没有可用版本',
        });
        continue;
      }
      if (!plugin.version || compareVersions(latest, plugin.version) <= 0) {
        upToDate.push({ name: plugin.name, version: plugin.version ?? null, latest });
        continue;
      }
      const onceVersion = ignoreOnce[plugin.name];
      if (onceVersion === latest) {
        // 远端仍然是被忽略的那一版 —— 本次跳过
        continue;
      }
      if (onceVersion) {
        // 出现了更新的版本 → 本次忽略自动失效
        prunedOnce.push(plugin.name);
      }

      const dist = distOf(packument, latest);
      const dshRange = dist?.engines?.dsh ?? null;
      const dshCompatible =
        !(typeof dshRange === 'string' && dshVersion && satisfiesRange(dshVersion, dshRange) === false);
      items.push({
        name: plugin.name,
        title: plugin.title ?? null,
        description: plugin.description ?? null,
        localVersion: plugin.version ?? null,
        latestVersion: latest,
        engines: dist?.engines ?? null,
        dshRange,
        dshCompatible,
        peerDependencies: dist?.peerDependencies ?? null,
        note: uninstallNote({
          localVersion: plugin.version,
          latestVersion: latest,
          engines: dist?.engines,
          dshVersion,
        }),
      });
    } catch (error) {
      errors.push({
        name: plugin.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  items.sort((a, b) => a.name.localeCompare(b.name));
  return { items, upToDate, errors, prunedOnce, prunedForever, dropped };
}

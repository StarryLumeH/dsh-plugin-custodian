/**
 * source-check.js —— 自定义插件更新源的“已保存检测结果”。
 *
 * 存储格式（用户界面不展示原始 JSON）：
 *   {
 *     "checkedAt": 1730000000000,
 *     "plugins": [
 *       { "name": "foo", "official": 1 },
 *       { "name": "bar", "official": 0, "customSource": 0 }
 *     ]
 *   }
 *
 * official=1 表示该插件被标记为官方源插件，此时不写 customSource；
 * official=0 表示未查询到官方源，customSource=0/1 表示用户是否已设置自定义源。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sourceCheckPath } from './paths.js';

const NAME_MAX = 214;
const byName = (a, b) => a.localeCompare(b);

function cleanNames(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(
    list
      .filter((name) => typeof name === 'string')
      .map((name) => name.trim())
      .filter((name) => name && name.length <= NAME_MAX),
  )].sort(byName);
}

/** 校验并规范化保存内容；损坏的数据一律当作没有保存结果。 */
export function normalizeSourceCheck(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checkedAt = Number(raw.checkedAt);
  if (!Number.isFinite(checkedAt) || checkedAt <= 0 || !Array.isArray(raw.plugins)) return null;
  const seen = new Set();
  const plugins = [];
  for (const item of raw.plugins) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > NAME_MAX || seen.has(name)) continue;
    const official = item.official === 1 ? 1 : item.official === 0 ? 0 : null;
    if (official === null) continue;
    seen.add(name);
    if (official === 1) plugins.push({ name, official: 1 });
    else plugins.push({ name, official: 0, customSource: item.customSource === 1 ? 1 : 0 });
  }
  return { checkedAt, plugins };
}

/** 由当前已安装清单、本次官方源通过名单与已设置的自定义源生成保存记录。 */
export function createSourceCheckRecord({
  checkedAt = Date.now(),
  installedNames = [],
  officialNames = [],
  customSourceNames = [],
}) {
  const installed = cleanNames(installedNames);
  const installedSet = new Set(installed);
  const official = new Set(cleanNames(officialNames).filter((name) => installedSet.has(name)));
  const custom = new Set(cleanNames(customSourceNames).filter((name) => installedSet.has(name)));
  const plugins = installed.map((name) =>
    official.has(name)
      ? { name, official: 1 }
      : { name, official: 0, customSource: custom.has(name) ? 1 : 0 },
  );
  return { checkedAt, plugins };
}

/** 自定义源配置变更后，同步已保存清单里的 customSource 标记（official=1 仍不带第二状态）。 */
export function applyCustomSourceFlags(saved, customSourceNames = []) {
  const custom = new Set(cleanNames(customSourceNames));
  return {
    checkedAt: saved.checkedAt,
    plugins: saved.plugins.map((entry) =>
      entry.official === 1
        ? { name: entry.name, official: 1 }
        : { name: entry.name, official: 0, customSource: custom.has(entry.name) ? 1 : 0 },
    ),
  };
}

/**
 * 把保存清单与当前已安装清单对齐：
 *   · 已卸载的条目从保存清单中剔除（由调用方写回）；
 *   · 新装插件进入待处理列表；
 *   · 官方源通过（official=1）的不进入待处理列表；
 *   · 无官方源但已设置自定义源（official=0, customSource=1）的不进入待处理列表；
 *   · 其余无官方源且未设置自定义源的进入待处理列表。
 */
export function matchSourceCheck(saved, installedNames = [], ignoredNames = []) {
  const installed = cleanNames(installedNames);
  const currentSet = new Set(installed);
  const ignored = new Set(cleanNames(ignoredNames));
  const entries = Array.isArray(saved?.plugins) ? saved.plugins : [];
  const savedNames = new Set(entries.map((entry) => entry.name));
  const kept = entries.filter((entry) => currentSet.has(entry.name));
  const newNames = installed.filter((name) => !savedNames.has(name) && !ignored.has(name));
  const remaining = [];
  let officialCount = 0;
  for (const entry of kept) {
    if (entry.official === 1) {
      officialCount += 1;
      continue;
    }
    if (entry.customSource === 1 || ignored.has(entry.name)) continue;
    remaining.push(entry.name);
  }
  remaining.push(...newNames);
  return {
    pruned: kept.length !== entries.length,
    record: { checkedAt: saved?.checkedAt, plugins: kept },
    remainingNames: [...new Set(remaining)].sort(byName),
    officialCount,
    newNames: [...new Set(newNames)].sort(byName),
  };
}

export async function readSourceCheck() {
  try {
    return normalizeSourceCheck(JSON.parse(await readFile(sourceCheckPath(), 'utf8')));
  } catch {
    return null;
  }
}

export async function writeSourceCheck(record) {
  const normalized = normalizeSourceCheck(record);
  if (!normalized) throw new Error('检测结果格式不合法');
  const target = sourceCheckPath();
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return normalized;
}

export async function removeSourceCheck() {
  await rm(sourceCheckPath(), { force: true });
}

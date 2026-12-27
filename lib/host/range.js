/**
 * range.js —— semver 范围判断（只服务于 `engines.dsh` 这类声明）。
 *
 * 支持：`*` / `x` / 精确版本 / `^` / `~` / `>=` `>` `<=` `<` `=`，
 * 以及空格表示的 AND、`||` 表示的 OR。够用即可 —— 判断不了的情况一律返回
 * `undefined`，调用方据此「不显示兼容性结论」，而不是瞎猜。
 */
import { compareVersions } from './npm.js';

function normalize(part) {
  return part.trim().replace(/^v/, '');
}

function expandComparator(raw) {
  const text = normalize(raw);
  if (!text || text === '*' || text === 'x' || text === 'X') return [() => true];
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(text);
  if (!match) return null;
  const operator = match[1] ?? '=';
  const version = match[2].trim();
  if (!/^\d/.test(version)) return null;
  const [core] = version.split(/[-+]/);
  const nums = core.split('.').map((n) => Number.parseInt(n, 10));

  const atLeast = (minimum) => (v) => compareVersions(v, minimum) >= 0;
  const atMost = (maximum) => (v) => compareVersions(v, maximum) <= 0;

  switch (operator) {
    case '>=':
      return [atLeast(version)];
    case '>':
      return [(v) => compareVersions(v, version) > 0];
    case '<=':
      return [atMost(version)];
    case '<':
      return [(v) => compareVersions(v, version) < 0];
    case '=':
      return [(v) => compareVersions(v, version) === 0];
    case '~': {
      // 下界保留 prerelease（如 ^0.4.0-rc.1 必须接受 0.4.0-rc.1 本身）
      const lower = version;
      const upper = `${nums[0]}.${(nums[1] ?? 0) + 1}.0`;
      return [atLeast(lower), (v) => compareVersions(v, upper) < 0];
    }
    case '^': {
      const major = nums[0] ?? 0;
      const minor = nums[1] ?? 0;
      const patch = nums[2] ?? 0;
      const lower = version;
      const upper = major > 0 ? `${major + 1}.0.0` : minor > 0 ? `0.${minor + 1}.0` : `0.0.${patch + 1}`;
      return [atLeast(lower), (v) => compareVersions(v, upper) < 0];
    }
    default:
      return null;
  }
}

/**
 * @returns {boolean|undefined} undefined 表示"这个范围我判断不了"
 */
export function satisfiesRange(version, range) {
  if (!version || typeof range !== 'string' || !range.trim()) return undefined;
  const branches = range.split('||');
  const results = [];
  for (const branch of branches) {
    const parts = branch.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const predicates = [];
    let broken = false;
    for (const part of parts) {
      const expanded = expandComparator(part);
      if (!expanded) {
        broken = true;
        break;
      }
      predicates.push(...expanded);
    }
    if (broken) continue;
    results.push(predicates.every((predicate) => predicate(version)));
  }
  if (!results.length) return undefined;
  return results.some(Boolean);
}

/** 版本的主版本号（无法解析时返回 null）。 */
export function majorOf(version) {
  const match = /^[v^~]?(\d+)\./.exec(String(version ?? '').trim());
  return match ? Number.parseInt(match[1], 10) : null;
}

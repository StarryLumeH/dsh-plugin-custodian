/**
 * store.js —— 插件管理器唯一的持久化状态（`<data>/state.json`）。
 *
 * 这里只做三件事：读、写（原子）、按函数改。业务规则（分组名校验之类）不在这，
 * 由调用方在写入前做完 —— 保持本模块是纯粹的存储层。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { statePath } from './paths.js';
import {
  isValidGroupNamePayload,
  normalizeCustomSources,
  normalizeIgnoredCustomSources,
} from './validate.js';

const SCHEMA_VERSION = 1;

/** 内置分组：永远存在，且是初始默认分组。 */
export const DEFAULT_GROUP = { id: 'default', name: '默认分组', order: 0, builtin: true };

/** 两个官方源；默认用中国大陆镜像。 */
export const REGISTRY_NPM = 'https://registry.npmjs.org';
export const REGISTRY_MIRROR = 'https://registry.npmmirror.com';

function defaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    groups: [{ ...DEFAULT_GROUP }],
    defaultGroupId: DEFAULT_GROUP.id,
    /** 包名 → 分组 id */
    assign: {},
    /** 包名 → 备注（≤40 单位 = 20 汉字） */
    notes: {},
    settings: {
      versionChannel: REGISTRY_MIRROR,
      downloadChannel: REGISTRY_MIRROR,
      integrityChannel: REGISTRY_MIRROR,
      logging: false,
      showBuiltin: false,
      /** 0=卡片 1=列表 */
      pluginDisplay: 0,
      /** 0=文件夹 1=列表（现有分组样式） */
      groupDisplay: 1,
      /** 0=默认收起 1=默认展开 */
      groupExpanded: 1,
    },
    /** 包名 → 本次忽略的版本 */
    ignoredOnce: {},
    /** 包名 → 永久忽略的版本 */
    ignoredForever: {},
    /** 包名 → 用户自定义的更新源地址（全局生效） */
    customSources: {},
    /** 用户选择忽略自定义源（不检测更新 / 完整性）的插件名列表 */
    ignoredCustomSources: [],
    /** 包名 → 本插件记录过的该私有目录（卸载 / 重载时只清这些） */
    recordedDirs: {},
    lastUpdateCheckAt: 0,
  };
}

/**
 * 状态里可能存着不符合当前规则的分组名（带空格、标点、emoji）。
 * 不做"保留旧名字"的兜底：按顺序直接重命名成 非法写入1、非法写入2……
 * 已占用的名字会跳过，保证重命名后不会撞名。
 */
function sanitizeGroupNames(groups) {
  const used = new Set(groups.filter((group) => isValidGroupNamePayload(group.name)).map((group) => group.name));
  let counter = 0;
  return groups.map((group) => {
    if (isValidGroupNamePayload(group.name)) return group;
    let name;
    do {
      counter += 1;
      name = `非法写入${counter}`;
    } while (used.has(name));
    used.add(name);
    return { ...group, name };
  });
}

/** 结构兜底：老文件缺字段、被手改坏、类型不对，都收敛回合法形状。 */
export function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object') return base;
  const str = (v, fallback) => (typeof v === 'string' && v.trim() ? v : fallback);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const groups = Array.isArray(raw.groups)
    ? raw.groups
        .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
        .map((g, i) => ({
          id: String(g.id),
          name: String(g.name),
          order: Number.isFinite(g.order) ? g.order : i,
          builtin: g.id === DEFAULT_GROUP.id,
        }))
    : base.groups;
  // 初始分组允许被删掉（只要还有别的分组）；空列表才补回一个可用的默认分组。
  if (!groups.length) groups.unshift({ ...DEFAULT_GROUP });
  const namedGroups = sanitizeGroupNames(groups);
  const defaultGroupId = namedGroups.some((g) => g.id === raw.defaultGroupId)
    ? raw.defaultGroupId
    : namedGroups[0].id;
  const settings = obj(raw.settings);
  const bit = (value, fallback) => (value === 0 || value === 1 ? value : fallback);
  // 悬空归属（指向不存在的分组）直接清掉：它只会让导出产出不自洽的包。
  const groupIds = new Set(namedGroups.map((g) => g.id));
  const assign = {};
  for (const [name, groupId] of Object.entries(obj(raw.assign))) {
    if (typeof groupId === 'string' && groupIds.has(groupId)) assign[name] = groupId;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    groups: namedGroups,
    defaultGroupId,
    assign,
    notes: obj(raw.notes),
    settings: {
      versionChannel: str(settings.versionChannel, base.settings.versionChannel),
      downloadChannel: str(settings.downloadChannel, base.settings.downloadChannel),
      integrityChannel: str(settings.integrityChannel, base.settings.integrityChannel),
      logging: settings.logging === true,
      showBuiltin: settings.showBuiltin === true,
      // 老版本存的 'card'/'list' 迁移成 0/1：0=卡片 1=列表
      pluginDisplay: bit(settings.pluginDisplay, raw.display === 'list' ? 1 : 0),
      groupDisplay: bit(settings.groupDisplay, 1),
      groupExpanded: bit(settings.groupExpanded, 1),
    },
    ignoredOnce: obj(raw.ignoredOnce),
    ignoredForever: obj(raw.ignoredForever),
    customSources: normalizeCustomSources(raw.customSources),
    ignoredCustomSources: normalizeIgnoredCustomSources(raw.ignoredCustomSources),
    recordedDirs: obj(raw.recordedDirs),
    lastUpdateCheckAt: Number.isFinite(raw.lastUpdateCheckAt) ? raw.lastUpdateCheckAt : 0,
  };
}

export function createStore({ onError } = {}) {
  let cache = null;
  let queue = Promise.resolve();

  async function load() {
    if (cache) return cache;
    try {
      const text = await readFile(statePath(), 'utf8');
      cache = normalizeState(JSON.parse(text));
      return cache;
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        onError?.(`state.json 读取失败，已回退到默认状态：${error.message}`);
      }
    }

    cache = defaultState();
    return cache;
  }

  async function persist(next) {
    const file = statePath();
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
  }

  return {
    async get() {
      return load();
    },
    /** 同步读一份内存里已有的状态（日志开关这类高频同步判断用）。 */
    peek() {
      return cache;
    },
    /** 读 → 改 → 写；串行化，避免并发请求互相覆盖。 */
    async update(mutator) {
      const run = async () => {
        const current = await load();
        const draft = normalizeState(structuredClone(current));
        const result = await mutator(draft);
        const next = normalizeState(result ?? draft);
        cache = next;
        await persist(next);
        return next;
      };
      const task = queue.then(run, run);
      queue = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
  };
}

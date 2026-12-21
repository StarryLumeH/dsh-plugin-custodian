/**
 * import-plan.js —— 把「已验签的备份」+「本地状态」算成一张可预览、可执行的导入计划。
 *
 * 这里只有纯计算：不碰磁盘、不碰服务、不调 pluginManager。输入是 openPackage() 的
 * 结果与本地分组/已安装列表，输出是 installs / moves / kept / groups / items。
 *
 * 为什么单独一个文件：`backup.js` 管"包长什么样、能不能被信任"，本文件管"倒进本地
 * 会发生什么"。两件事的变更理由完全不同，混在一个模块里会互相牵连。
 *
 * 语义（与界面上的两个选项一一对应）：
 *   mode A：缺失插件按备份版本安装；mode B：缺失插件装最新版；已存在插件保持本地版本
 *   onConflict 'local'：本地优先，已存在插件的分组/备注不动
 *   onConflict 'backup'：听备份，已存在插件也按备份覆盖分组与备注
 */
import { BackupRejected } from './backup.js';
import { GROUP_COUNT_MAX } from './validate.js';

const reject = (reason) => new BackupRejected(reason);

export function planImport(
  parsed,
  {
    installed,
    mode,
    defaultGroupId,
    defaultGroupName = null,
    localGroups = [],
    onConflict = 'local',
  },
) {
  const overwrite = onConflict === 'backup';
  const installedByName = new Map(installed.map((plugin) => [plugin.name, plugin]));
  const installs = [];
  const moves = [];
  const kept = [];
  const items = [];

  // 本地分组：名字（小写）→ id，用于同名合并；id → 名字，用于预览展示。
  const localIdByName = new Map();
  const localNameById = new Map();
  for (const group of localGroups ?? []) {
    const id = typeof group?.id === 'string' ? group.id : '';
    const name = typeof group?.name === 'string' ? group.name : '';
    if (!id) continue;
    localNameById.set(id, name);
    const key = name.toLowerCase();
    if (key && !localIdByName.has(key)) localIdByName.set(key, id);
  }

  const usedIds = new Set((localGroups ?? []).map((group) => group.id));
  const idMap = new Map(); // 包内分组 id → 目标分组 id
  const nameById = new Map(); // 目标分组 id → 展示名
  const groups = [];

  for (const group of parsed.groups ?? []) {
    const key = group.name.toLowerCase();
    const existingId = localIdByName.get(key);
    if (existingId) {
      idMap.set(group.id, existingId);
      nameById.set(existingId, localNameById.get(existingId) ?? group.name);
      continue;
    }
    // 名字不冲突，但 id 可能和本地撞（最典型的是两边都把内置 default 改了名）。
    // 新 id 必须可控且有限：截短基底再加序号，避免 64 字符 id 把后缀切掉导致死循环。
    const idBase = group.id.slice(0, 48);
    let targetId = group.id;
    let suffix = 1;
    while (usedIds.has(targetId)) {
      suffix += 1;
      if (suffix > 1000) throw reject('分组 id 冲突过多，备份不可信');
      targetId = `${idBase}-${suffix}`;
    }
    usedIds.add(targetId);
    localIdByName.set(key, targetId);
    localNameById.set(targetId, group.name);
    idMap.set(group.id, targetId);
    nameById.set(targetId, group.name);
    groups.push({ id: targetId, name: group.name, order: group.order });
  }
  // 导入后的分组总数同样不能破上限：否则本地分组会越滚越多，最终导出被拒、
  // 而 saveGroups 又因为超过上限拒绝任何改动，形成死锁。
  if ((localGroups ?? []).length + groups.length > GROUP_COUNT_MAX) {
    throw reject(`导入后分组会超过上限（${GROUP_COUNT_MAX} 个），请先删除或合并本地分组`);
  }

  if (defaultGroupId && defaultGroupName) nameById.set(defaultGroupId, defaultGroupName);

  // 默认分组：本地优先时保持本地；听备份时跟随备份（映射到合并后的分组）。
  const backupDefaultId = parsed.defaultGroupId ? idMap.get(parsed.defaultGroupId) ?? null : null;
  const resolvedDefaultId = overwrite ? backupDefaultId ?? defaultGroupId ?? null : defaultGroupId ?? null;
  if (resolvedDefaultId) nameById.set(resolvedDefaultId, nameById.get(resolvedDefaultId) ?? resolvedDefaultId);

  for (const item of parsed.plugins) {
    const existing = installedByName.get(item.name);
    const targetGroupId = item.groupId ? idMap.get(item.groupId) ?? null : defaultGroupId ?? null;
    // 预览条目带备注原文：备注已在 openPackage 阶段通过白名单校验，界面上用文本节点
    // 原样展示（不截断、不转义成实体、不藏进二级弹窗）。它只给人看，不进 AI 核验词。
    const preview = {
      name: item.name,
      version: item.version ?? null,
      groupId: targetGroupId,
      groupName: targetGroupId ? nameById.get(targetGroupId) ?? null : null,
      note: item.note ?? null,
    };
    if (existing) {
      kept.push({ name: item.name, localVersion: existing.version ?? null });
      // 本地优先：已存在插件完全不动；听备份：分组与备注都按备份写回。
      if (overwrite) moves.push({ name: item.name, groupId: targetGroupId, note: item.note });
      items.push({ ...preview, action: 'kept', localVersion: existing.version ?? null });
      continue;
    }
    const spec = mode === 'A' && item.version ? `${item.name}@${item.version}` : item.name;
    installs.push({ name: item.name, spec, version: mode === 'A' ? item.version : null });
    moves.push({ name: item.name, groupId: targetGroupId, note: item.note });
    items.push({ ...preview, action: 'install', localVersion: null });
  }

  return {
    installs,
    moves,
    kept,
    groups,
    items,
    defaultGroupId: resolvedDefaultId,
    defaultGroupName: resolvedDefaultId ? nameById.get(resolvedDefaultId) ?? null : null,
  };
}

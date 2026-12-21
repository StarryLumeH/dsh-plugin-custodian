/**
 * import-verify.js —— 导入前的「插件源核验」：把备份名单逐个拿到 npm 源上查一遍，
 * 只把**确实存在**的插件与版本放进恢复计划。
 *
 * 为什么要有这一步：备份只是一张名单，包名/版本本身是可以随便写的。AI 核验词本来
 * 直接来自名单，等于让攻击者决定"给你看什么"。所以顺序要反过来：
 *
 *   备份名单 → 源核验（本文件）→ 只留存在的插件与版本 → 生成 AI 核验词 → 人工承诺
 *
 * 于是"伪造一个不存在的包"在源核验阶段就被丢掉，连进入 AI 核验词的机会都没有。
 * 核验是只读的（不安装、不写状态），所以不占全局变更锁。
 */
import { createHash } from 'node:crypto';
import { planImport } from './import-plan.js';
import { latestVersion } from './npm.js';

/** 计划指纹：导入执行前用它确认"用户确认的计划"与"现在要执行的计划"是同一份。 */
export function hashPlan(plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex').toUpperCase();
}

function channelError(message) {
  return Object.assign(new Error(message), { code: 'channel', statusCode: 502 });
}

/**
 * 单个插件的核验结论：
 *   ok         源里有这个包，且能装到 resolvedVersion
 *   missing    源里根本没有这个包
 *   no-version 包在，但没有可用/指定的版本
 */
function classify(plugin, packument, mode) {
  const base = { name: plugin.name, backupVersion: plugin.version ?? null };
  if (!packument) return { ...base, status: 'missing', resolvedVersion: null };
  if (mode === 'A') {
    const wanted = plugin.version ?? latestVersion(packument);
    if (!wanted || !packument.versions?.[wanted]) return { ...base, status: 'no-version', resolvedVersion: null };
    return { ...base, status: 'ok', resolvedVersion: wanted };
  }
  const latest = latestVersion(packument);
  if (!latest) return { ...base, status: 'no-version', resolvedVersion: null };
  return { ...base, status: 'ok', resolvedVersion: latest };
}

/**
 * 用核验结论生成"只含存在的插件"的恢复计划。
 * 核验阶段与执行阶段都调它：前者算 planHash，后者重算并比对，防止预览后被本地改动。
 */
export function buildVerifiedPlan({ opened, mode, onConflict, installed, state, results }) {
  const normalizedMode = mode === 'B' ? 'B' : 'A';
  const basePlan = planImport(opened, {
    installed,
    mode: normalizedMode,
    defaultGroupId: state.defaultGroupId,
    defaultGroupName: state.groups.find((group) => group.id === state.defaultGroupId)?.name ?? null,
    localGroups: state.groups,
    onConflict: onConflict === 'backup' ? 'backup' : 'local',
  });

  const ok = new Map(results.filter((result) => result.status === 'ok').map((result) => [result.name, result]));
  const keptNames = new Set(basePlan.kept.map((item) => item.name));
  const installs = basePlan.installs
    .filter((install) => ok.has(install.name))
    .map((install) => {
      const version = ok.get(install.name).resolvedVersion;
      return { name: install.name, spec: `${install.name}@${version}`, version };
    });
  const installNames = new Set(installs.map((install) => install.name));
  // 已存在的插件不需要从源恢复，但它们的归属/备注仍然可以按备份写回。
  const moves = basePlan.moves.filter((move) => installNames.has(move.name) || keptNames.has(move.name));

  return {
    installs,
    moves,
    kept: basePlan.kept,
    groups: basePlan.groups,
    defaultGroupId: basePlan.defaultGroupId ?? null,
    defaultGroupName: basePlan.defaultGroupName ?? null,
  };
}

export function createImportVerifier({ probeChannel, fetchPackage, logger }) {
  return {
    async verify({ handle, opened, mode, onConflict = 'local', installed, state, channel, isCancelled }) {
      const normalizedMode = mode === 'B' ? 'B' : 'A';
      const total = opened.plugins.length;

      handle?.progress('正在连接插件源…', { done: 0, total });
      const probe = await probeChannel(channel);
      if (!probe?.ok) {
        throw channelError('无法连接插件源：请在「源与通道」中更换源，或检查网络后重试');
      }

      const results = [];
      let index = 0;
      for (const plugin of opened.plugins) {
        if (isCancelled?.()) return { cancelled: true };
        index += 1;
        handle?.progress(`正在核验 ${plugin.name}（${index}/${total}）`, { done: index - 1, total });
        let packument;
        try {
          packument = await fetchPackage(plugin.name, channel);
        } catch (error) {
          logger?.warn('backup', `核验 ${plugin.name} 时插件源不可达`);
          throw channelError('核验过程中插件源不可达：请检查网络，或在「源与通道」中更换源后重试');
        }
        const result = classify(plugin, packument, normalizedMode);
        results.push(result);
        if (result.status === 'ok') handle?.note(`${plugin.name}：源中存在 ${result.resolvedVersion}`);
        else if (result.status === 'missing') handle?.warn(`${plugin.name}：源中未找到，将被跳过`);
        else handle?.warn(`${plugin.name}：源中不提供该版本，将被跳过`);
      }

      if (isCancelled?.()) return { cancelled: true };
      handle?.progress('正在生成恢复计划', { done: total, total });

      const plan = buildVerifiedPlan({
        opened,
        mode: normalizedMode,
        onConflict,
        installed,
        state,
        results,
      });

      const summary = {
        ok: results.filter((result) => result.status === 'ok').length,
        missing: results.filter((result) => result.status === 'missing').length,
        noVersion: results.filter((result) => result.status === 'no-version').length,
      };

      return {
        cancelled: false,
        mode: normalizedMode,
        channel,
        results,
        skipped: results.filter((result) => result.status !== 'ok').map((result) => result.name),
        summary,
        plan,
        planHash: hashPlan(plan),
        installs: plan.installs,
        total,
      };
    },
  };
}

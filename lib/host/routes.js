/**
 * routes.js —— HTTP 路由表。一行一个接口，handler 只做参数整形，业务在 service 里。
 *
 * 挂载点由 index.js 决定（`/plugin-custodian`），这里的 path 都是**相对挂载点**的。
 */
export const MOUNT_PATH = '/plugin-custodian';

export function createRoutes(service) {
  return [
    // 快照
    { method: 'GET', path: '/state', handler: () => service.state() },
    // pnpm 自己认的源：单次约 0.5s，只在「源与通道」页签按需拉
    { method: 'GET', path: '/registries', handler: () => service.registries() },

    // 分组 / 备注 / 设置
    { method: 'POST', path: '/groups', handler: ({ body }) => service.saveGroups(body) },
    { method: 'POST', path: '/assign', handler: ({ body }) => service.assignPlugin(body) },
    { method: 'POST', path: '/note', handler: ({ body }) => service.saveNote(body) },
    { method: 'POST', path: '/settings', handler: ({ body }) => service.saveSettings(body) },
    { method: 'POST', path: '/custom-sources/action', handler: ({ body }) => service.customSourceAction(body) },

    // 启停 / 重载 / 组件
    { method: 'POST', path: '/plugins/toggle', handler: ({ body }) => service.bulkToggle(body) },
    { method: 'POST', path: '/plugins/reload', handler: ({ body }) => service.bulkReload(body) },
    { method: 'POST', path: '/component', handler: ({ body }) => service.setComponent(body) },

    // 卸载
    { method: 'POST', path: '/uninstall/plan', handler: ({ body }) => service.planUninstall(body) },
    { method: 'POST', path: '/uninstall/execute', handler: ({ body }) => service.executeUninstall(body) },

    // 进度
    { method: 'GET', path: '/job/:id', handler: ({ params }) => service.job(params.id) },

    // 完整性
    { method: 'POST', path: '/integrity/check', handler: ({ body }) => service.checkIntegrity(body) },
    { method: 'POST', path: '/integrity/repair', handler: ({ body }) => service.repairIntegrity(body) },

    // 更新
    { method: 'GET', path: '/source-check', handler: () => service.getSourceCheck() },
    { method: 'POST', path: '/source-check/save', handler: ({ body }) => service.saveSourceCheck(body) },
    { method: 'POST', path: '/source-check/clear', handler: () => service.clearSourceCheck() },
    { method: 'POST', path: '/source/probe', handler: ({ body }) => service.probeSource(body) },
    { method: 'POST', path: '/updates/check', handler: () => service.checkUpdates() },
    { method: 'POST', path: '/updates/ignore', handler: ({ body }) => service.ignoreUpdate(body) },
    { method: 'POST', path: '/updates/apply', handler: ({ body }) => service.applyUpdates(body) },

    // 自身更新：只检查 GitHub Releases，返回给用户复制到终端执行的安装命令
    { method: 'GET', path: '/self-update/check', handler: () => service.selfUpdateCheck() },

    // 强制更新：独立于普通自身更新；紧急使用会话与倒计时
    { method: 'GET', path: '/force/state', handler: () => service.forceState() },
    { method: 'POST', path: '/force/check', handler: () => service.forceCheck() },
    { method: 'POST', path: '/force/emergency/challenge', handler: () => service.forceEmergencyChallenge() },
    { method: 'POST', path: '/force/emergency/start', handler: ({ body }) => service.forceEmergencyStart(body) },

    // 安全守护中心：只返回状态，不暴露校验细节
    { method: 'GET', path: '/guard/state', handler: () => service.guardState() },
    { method: 'POST', path: '/guard/check', handler: () => service.guardCheck() },

    // 备份
    { method: 'POST', path: '/backup/export', handler: ({ body }) => service.exportBackup(body) },
    { method: 'POST', path: '/backup/import', handler: ({ body }) => service.importBackup(body) },
    { method: 'POST', path: '/backup/verify', handler: ({ body }) => service.verifyBackup(body) },
    { method: 'POST', path: '/backup/import/cancel', handler: ({ body }) => service.cancelImport(body) },

    // 日志
    { method: 'POST', path: '/log/export', handler: ({ body }) => service.exportLog(body) },

    // 重置
    { method: 'POST', path: '/reset/start', handler: ({ body }) => service.resetStart(body) },
    { method: 'POST', path: '/reset/restore', handler: () => service.resetRestore() },
    { method: 'POST', path: '/reset/cancel', handler: () => service.resetCancel() },
    { method: 'POST', path: '/reset/abandon', handler: () => service.resetAbandon() },
    { method: 'POST', path: '/reset/finish', handler: () => service.resetFinish() },
  ];
}

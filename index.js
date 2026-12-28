/**
 * dsh-plugin-custodian —— 宿主半边（Cordis 插件入口）。
 *
 * 这里只做组装：把存储、registry、任务、服务、路由按依赖顺序接起来，然后挂一个
 * `/plugin-custodian` 前缀路由。任何具体能力都不在本文件里实现。
 */
import { createRequire } from 'node:module';
import { createJobRegistry } from './lib/host/jobs.js';
import { createLogger } from './lib/host/log.js';
import { createRouter } from './lib/host/http.js';
import { createRegistry } from './lib/host/registry.js';
import { createReset } from './lib/host/reset.js';
import { createService } from './lib/host/service.js';
import { createStore } from './lib/host/store.js';
import { createRoutes, MOUNT_PATH } from './lib/host/routes.js';
import { profileDir, resolveProfileDir } from './lib/host/paths.js';
import { createForceService } from './lib/host/force-update.js';
import { createGuardService } from './lib/host/guard.js';
import { basename } from 'node:path';

const require = createRequire(import.meta.url);
const pkg = require('./package.json');

export const name = 'dsh-plugin-custodian';

/** 没有 webServer 的 profile（headless / TUI）里不加载本插件。 */
export const inject = ['webServer'];

export async function apply(ctx) {
  const warn = (message) => ctx.logger?.warn?.(`[dsh-plugin-custodian] ${message}`);

  // 先定位 profile：卸载清单、完整性校验都依赖它。定位不到就降级为只读。
  try {
    const resolved = await resolveProfileDir(ctx);
    if (!resolved.dir) warn('定位不到 profile 目录，插件管理将降级为只读');
    else ctx.logger?.info?.(`[dsh-plugin-custodian] profile: ${resolved.dir} (${resolved.source})`);
  } catch (error) {
    warn(`定位 profile 失败：${error.message}`);
  }

  const store = createStore({ onError: warn });
  const logger = createLogger({ isEnabled: () => Boolean(store.peek()?.settings.logging) });
  const registry = createRegistry({ ctx, logger });
  const jobs = createJobRegistry({ logger });
  const readDshVersion = () => {
    try {
      const graph = ctx.get?.('clientModules')?.graph?.();
      const version = graph?.release?.version;
      return typeof version === 'string' && version ? version : null;
    } catch {
      return null;
    }
  };
  const guard = createGuardService({
    selfVersion: pkg.version,
    logger,
    dshVersion: readDshVersion,
    workerEnabled: process.env.DSH_PLUGIN_CUSTODIAN_GUARD_WORKER !== '0',
  });
  const force = createForceService({
    selfVersion: pkg.version,
    profileName:
      process.env.DSH_PROFILE?.trim() ||
      (profileDir() ? basename(profileDir()) : 'desktop'),
    logger,
  });
  const reset = createReset({
    store,
    registry,
    logger,
    selfName: pkg.name,
    selfVersion: pkg.version,
  });
  const service = createService({
    ctx,
    store,
    registry,
    jobs,
    logger,
    reset,
    force,
    guard,
    selfName: pkg.name,
    selfVersion: pkg.version,
  });
  const router = createRouter(createRoutes(service));

  // 预热一次状态，让日志开关与首屏都快一拍
  store.get().catch((error) => warn(`状态读取失败：${error.message}`));

  // 强制更新状态的后台恢复与每 2 秒校验；插件卸载时停掉定时器。
  ctx.effect(() => {
    const stopForce = force.start();
    const stopGuard = guard.start();
    return () => {
      stopGuard();
      stopForce();
    };
  }, 'dsh-plugin-custodian: force guard');

  const webServer = ctx.get('webServer');
  if (!webServer) {
    warn('当前环境没有 webServer，插件管理器只保留宿主服务，不对外提供接口');
    return;
  }

  ctx.effect(
    () =>
      webServer.register({
        kind: 'prefix',
        path: MOUNT_PATH,
        handler: (req, res) => router(req, res, { mountPath: MOUNT_PATH }),
      }),
    'dsh-plugin-custodian: http api',
  );

  logger.info('boot', `插件管理器已挂载 ${MOUNT_PATH}（v${pkg.version}）`);
}

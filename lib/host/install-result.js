/**
 * install-result.js —— 把 DSH pluginManager 的安装结果翻译成一条能排查的日志。
 *
 * DSH 的失败结果不是异常：`{ application: 'failed', error: { code, diagnostic },
 * packageResult, failedAt, pendingBuilds, registries }`。其中 `diagnostic` 经常为空，
 * 真正有用的信息在 `code`、`failedAt`、`packageResult.kind` 和 pnpm 日志路径里。
 * 这个模块只做纯格式化，不碰 DSH、不碰文件系统，方便单测/复用。
 */

/** DSH 的拒绝码（与原生插件页的 CODE_KEYS 对齐）。 */
const CODE_TEXT = {
  'management-required': '该插件由 DSH 管理，不能在这里操作',
  unaddressable: '该插件没有可管理的入口',
  'unknown-plugin': '找不到这个插件',
  'invalid-spec': '安装参数不是合法的包名/版本',
  'already-installed': '该插件已经安装；HMR 模式下必须先移除旧版本，不能直接覆盖安装',
  'ambiguous-install': '这个 spec 同时匹配了多个包，请写完整包名',
  'not-bundle': '目标包不是 DSH 插件（没有 bundle patch）',
  'not-removable': '该插件不可移除',
  'stop-profile': '该插件是当前 profile 的启动组件，不能在运行中替换',
  'bundle-in-use': '插件仍在运行，文件仍被占用',
  'stale-approval': '构建脚本授权已过期，请重新批准',
  'incompatible-version': '插件与当前 DSH 版本不兼容',
  'operation-error': 'Host 报了一个操作错误',
};

/** pnpm/Windows 常见的“文件被占用”特征。 */
const LOCK_RE = /EBUSY|EPERM|ENOTEMPTY|EACCES|being used by another process|used by another process|另一个程序|占用|locked|Cannot remove|resource busy/i;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function safeJson(value, limit = 1200) {
  try {
    return JSON.stringify(value).slice(0, limit);
  } catch {
    return '';
  }
}

/** 这条错误/诊断是否像“文件被占用”。 */
export function isFileLockFailure(value) {
  return LOCK_RE.test(String(value ?? ''));
}

/** pnpm 日志路径（不同版本字段名不同，全部兜住）。 */
function logPathOf(result) {
  const pkg = result?.packageResult ?? {};
  return (
    text(pkg.logPath) ||
    text(pkg.log) ||
    text(result?.logPath) ||
    text(result?.log) ||
    ''
  );
}

/**
 * 把安装结果压成一行中文诊断。
 * 例：`Already installed; code=already-installed；application=failed；kind=…；log=…`
 */
export function describeInstallFailure(result) {
  const error = result?.error ?? {};
  const code = text(error.code);
  const diagnostic = text(error.diagnostic) || text(error.message);
  const parts = [];

  if (diagnostic) parts.push(diagnostic);
  else if (code) parts.push(CODE_TEXT[code] ?? `安装被拒绝（${code}）`);
  else parts.push('安装失败（Host 没有返回 diagnostic / message）');

  if (code) parts.push(`code=${code}`);

  if (Array.isArray(error.incompatible) && error.incompatible.length) {
    const named = error.incompatible
      .map((item) => {
        const requirements = item?.requirements && typeof item.requirements === 'object'
          ? Object.entries(item.requirements).map(([name, range]) => `${name} ${range}`).join(', ')
          : '';
        return `${item?.name ?? '?'}@${item?.version ?? '?'}${requirements ? `（要求 ${requirements}）` : ''}`;
      })
      .join('、');
    parts.push(`不兼容=${named}`);
  }

  if (result?.application) parts.push(`application=${result.application}`);
  if (result?.stage) parts.push(`stage=${result.stage}`);
  if (result?.failedAt) parts.push(`failedAt=${result.failedAt}`);
  if (result?.restartReason) parts.push(`restartReason=${result.restartReason}`);
  const pkg = result?.packageResult;
  if (pkg?.kind) parts.push(`kind=${pkg.kind}`);
  if (Number.isFinite(pkg?.exitCode)) parts.push(`exit=${pkg.exitCode}`);
  const output = text(pkg?.stderr) || text(pkg?.output);
  if (output) parts.push(`output=${output.slice(-1200)}`);
  if (Array.isArray(result?.pendingBuilds) && result.pendingBuilds.length) {
    parts.push(`pendingBuilds=${result.pendingBuilds.join(', ')}`);
  }
  if (Array.isArray(result?.registries) && result.registries.length) {
    parts.push(`registries=${result.registries.join(', ')}`);
  }
  const logPath = logPathOf(result);
  if (logPath) parts.push(`log=${logPath}`);
  if (!diagnostic && !code && result?.error) parts.push(`raw=${safeJson(result.error)}`);

  return parts.join('；').slice(0, 4000);
}

/** 给用户看的失败提示：补充“文件被占用”和“换通道”的可操作建议。 */
export function installFailureHint(result, { downloadChannel, versionChannel } = {}) {
  const summary = describeInstallFailure(result);
  const raw = `${summary} ${safeJson(result?.error)} ${safeJson(result?.packageResult)}`;
  const hints = [];
  if (isFileLockFailure(raw)) {
    hints.push('插件文件被占用，请关闭该插件的独立进程（如桌宠/壁纸进程）或重启 DSH 后重试');
  }
  const maybeRegistryProblem = /not-found|no matching|ETARGET|404|network|ECONN|ENOTFOUND|EAI_AGAIN|fetch/i.test(raw);
  if (maybeRegistryProblem && downloadChannel && versionChannel && downloadChannel !== versionChannel) {
    hints.push(`检查版本通道（${versionChannel}）与下载通道（${downloadChannel}）是否同步了该版本，可把下载通道切到官方源后重试`);
  }
  if (Array.isArray(result?.pendingBuilds) && result.pendingBuilds.length) {
    hints.push('该插件有未批准的构建脚本，请先到 DSH 原生插件页允许后重试');
  }
  return hints.length ? `${summary}。${hints.join('；')}` : summary;
}

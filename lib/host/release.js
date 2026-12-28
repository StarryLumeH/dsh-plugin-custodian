/**
 * release.js —— 插件自身的 GitHub Releases 更新检查。
 *
 * 只读取正式版：`GET /repos/<owner>/<repo>/releases/latest`（GitHub 本身不会返回
 * draft 或 prerelease）。这一层只负责把 Release JSON 转成界面能用的普通对象，
 * 以及生成“下载 + 本地安装”的 PowerShell 命令；不直接改 profile。
 */
import { compareVersions } from './npm.js';

export const SELF_REPO = 'StarryLumeH/dsh-plugin-custodian';
export const SELF_RELEASES_URL = `https://github.com/${SELF_REPO}/releases`;
export const SELF_LATEST_RELEASE_URL = `https://api.github.com/repos/${SELF_REPO}/releases/latest`;

const ASSET_URL_RE = /^https:\/\/github\.com\/StarryLumeH\/dsh-plugin-custodian\/releases\/download\/[A-Za-z0-9._%/-]+\.tgz$/;
const REQUEST_TIMEOUT_MS = 12_000;
const ASSET_NAME_RE = /^dsh-plugin-custodian-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.tgz$/;
const PROFILE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const FORCE_VERSION_RE = /^\d+\.\d+\.\d+-force\.\d+$/;

function releaseError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  if (status !== undefined) error.status = status;
  return error;
}

/** `v0.1.2` → `0.1.2`；不是版本号就抛错，绝不拿任意 tag 拼下载地址。 */
export function versionFromTag(tag) {
  const raw = String(tag ?? '').trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(raw)) {
    throw releaseError('invalid-tag', `GitHub Release 的标签不是有效版本号：${tag ?? '（空）'}`);
  }
  return raw;
}

export function assetNameFor(version) {
  return `dsh-plugin-custodian-${version}.tgz`;
}

/** 强制包版本固定为 `X.Y.Z-force.N`；普通更新通道必须排除这类版本。 */
export function isForceVersion(value) {
  return FORCE_VERSION_RE.test(String(value ?? '').trim().replace(/^v/i, ''));
}

function trustedReleaseUrl(value) {
  const prefix = `https://github.com/${SELF_REPO}/`;
  return typeof value === 'string' && value.startsWith(prefix) ? value : SELF_RELEASES_URL;
}

function trustedAssetUrl(value) {
  return typeof value === 'string' && ASSET_URL_RE.test(value) ? value : null;
}

/**
 * 把 GitHub Release 转成更新结论。
 * 调用方已经用 latest 接口时 draft/prerelease 正常不会出现；这里仍再挡一次。
 */
export function evaluateRelease(release, currentVersion) {
  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    throw releaseError('invalid-response', 'GitHub Releases 返回了无法识别的数据');
  }
  if (release.draft === true || release.prerelease === true) {
    throw releaseError('not-stable', 'GitHub 上最新的 Release 不是正式版');
  }
  const current = String(currentVersion ?? '').trim();
  const latest = versionFromTag(release.tag_name);
  if (isForceVersion(latest)) {
    throw releaseError('force-release', '检测到强制更新包，请通过强制更新通道处理');
  }
  const assetName = assetNameFor(latest);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((item) => item && item.name === assetName);
  return {
    current,
    latest,
    available: compareVersions(latest, current) > 0,
    releaseUrl: trustedReleaseUrl(release.html_url),
    releaseName:
      typeof release.name === 'string' && release.name.trim() ? release.name.trim() : `v${latest}`,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    assetName,
    assetUrl: trustedAssetUrl(asset?.browser_download_url),
  };
}

/**
 * 生成可复制到 PowerShell 的命令：让 DSH 直接从 GitHub Release 的 HTTPS 地址
 * 下载并安装到当前 profile，不在本地留下安装包文件，也不让依赖指向临时路径。
 * 命令里的版本号不是写死的：assetUrl 来自检测到的 Release 版本对应资产，
 * 检测到 vX.Y.Z 就会生成包含 vX.Y.Z 的安装命令。
 */
export function buildInstallCommand({ assetUrl, assetName, profileName }) {
  const url = trustedAssetUrl(assetUrl);
  if (!url || typeof assetName !== 'string' || !ASSET_NAME_RE.test(assetName)) return null;
  const profile = String(profileName ?? '').trim();
  if (!PROFILE_NAME_RE.test(profile)) return null;
  return `dsh plugin --profile ${profile} add '${url}'`;
}

/** 拉取最新正式版 Release；网络/状态码错误转成带 code 的 Error。 */
export async function fetchLatestRelease({
  fetchImpl = globalThis.fetch,
  url = SELF_LATEST_RELEASE_URL,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw releaseError('network', '当前环境不支持网络请求');
  }
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-plugin-custodian',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw releaseError(
      timeout ? 'timeout' : 'network',
      timeout ? '连接 GitHub 超时，请检查网络或代理' : '无法连接 GitHub，请检查网络或代理',
    );
  }
  if (!response.ok) {
    if (response.status === 404) {
      throw releaseError('no-release', 'GitHub 上还没有发布任何正式版', 404);
    }
    if (response.status === 429 || response.status === 403) {
      throw releaseError('rate-limited', 'GitHub API 请求受限或已达限额，请稍后再试', response.status);
    }
    throw releaseError('http', `GitHub Releases 返回 HTTP ${response.status}`, response.status);
  }
  try {
    const data = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad json');
    return data;
  } catch {
    throw releaseError('invalid-response', 'GitHub Releases 返回了无法识别的数据');
  }
}

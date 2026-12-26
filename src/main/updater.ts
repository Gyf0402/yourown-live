import crypto from 'node:crypto';
import { app, net, session, shell } from 'electron';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import type {
  AppUpdateCheckResult,
  HotUpdateAvailability,
  HotUpdateDownloadOptions,
  HotUpdateDownloadResult,
  HotUpdateManifest,
  HotUpdateMetadata,
  UpdateAssetInfo,
  UpdateDownloadChannel,
  UpdateDownloadOptions,
  UpdateDownloadProgress,
} from '../shared/types';
import { recordDiagnostic } from './diagnostics';
import { validatePublicDnsRecords } from './cast-stream-proxy';

import { getEffectiveAppVersion, getHotUpdateRuntimeInfo, resolveUpdateRepoConfig } from './hot-update-runtime';
import {
  activatePreparedHotUpdate, compareSemver, evaluateCompat, installHotUpdateArchive,
  isHotUpdateMetadata, isReleaseVersion, normalizeVersion, readHotUpdateState, rollbackToBuiltin,
} from './hot-update-store';

export { compareSemver } from './hot-update-store';

export { resolveUpdateRepoConfig } from './hot-update-runtime';

export const RELEASES_PAGE_URL = `https://github.com/${resolveUpdateRepoConfig()}/releases`;

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

// Curated China-friendly GitHub release proxy nodes (always paired with official SHA-256 verification)
const GITHUB_MIRRORS: Array<{ id: string; label: string; prefix: string }> = [
  { id: 'edgeone', label: 'EdgeOne 加速', prefix: 'https://edgeone.gh-proxy.org/' },
  { id: 'hk', label: '香港加速', prefix: 'https://hk.gh-proxy.org/' },
  { id: 'ghfast', label: 'GHFast 加速', prefix: 'https://ghfast.top/' },
  { id: 'ghproxy', label: 'GHProxy 加速', prefix: 'https://gh-proxy.org/' },
];

const PARALLEL_SEGMENTS = 6;
const MIN_PARALLEL_BYTES = 4 * 1024 * 1024; // 4 MB
const SEGMENT_FLUSH_BYTES = 1024 * 1024; // 1 MB positioned write batch per worker
const SINGLE_STREAM_HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB write buffer

let activeDownloadController: AbortController | null = null;
const activeDownloadReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();

function parseSha256Hex(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = String(raw)
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : undefined;
}

export function isPortableInstall(): boolean {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  try {
    const exeDir = path.dirname(process.execPath);
    const hasUninstaller =
      existsSync(path.join(exeDir, 'Uninstall YourOwn Live.exe')) ||
      existsSync(path.join(exeDir, 'Uninstall.exe'));
    if (hasUninstaller) return false;
    const lowerPath = exeDir.toLowerCase();
    if (
      lowerPath.includes('\\program files\\') ||
      lowerPath.includes('\\program files (x86)\\') ||
      lowerPath.includes('\\appdata\\local\\programs\\')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function getUpdateTempDir(): string {
  return path.join(app.getPath('temp'), 'yourown-live-updates');
}

export async function cleanStaleUpdateDownloads(): Promise<void> {
  const roots = [getUpdateTempDir(), path.join(storeOptions().hotUpdatesRoot, 'downloads')];
  for (const root of roots) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith('.part'))
      .map((entry) => fs.unlink(path.join(root, entry.name)).catch(() => {})));
  }
}

function sanitizeFileName(raw: string): string {
  const base = path.basename(String(raw || '').trim()).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || `YourOwn-Live-Update-${Date.now()}.exe`;
}

export function isAllowedUpdateUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
    if (u.hostname === 'github.com') {
      return u.pathname.toLowerCase().startsWith(`/${resolveUpdateRepoConfig().toLowerCase()}/releases/download/`);
    }
    return ALLOWED_DOWNLOAD_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function officialAssetUrl(tag: string, name: string): string {
  return `https://github.com/${resolveUpdateRepoConfig()}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

interface GithubAssetPayload {
  name?: string;
  size?: number;
  digest?: string;
}

interface GithubReleasePayload {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GithubAssetPayload[];
}

interface ReleaseAssets {
  installerAsset?: UpdateAssetInfo;
  portableAsset?: UpdateAssetInfo;
  macDmgAsset?: UpdateAssetInfo;
  hotUpdateManifestAsset?: UpdateAssetInfo;
  hotUpdateBundleAsset?: UpdateAssetInfo;
  checksumsUrl?: string;
}

export function filterAssetsForPlatform(
  assets: ReleaseAssets,
  platform: NodeJS.Platform = process.platform
): ReleaseAssets {
  if (platform === 'win32') {
    return { ...assets, macDmgAsset: undefined };
  }
  if (platform === 'darwin') {
    return { ...assets, installerAsset: undefined, portableAsset: undefined };
  }
  // Linux and other platforms do not have desktop full installer assets; keep hot-update & checksums.
  return {
    ...assets,
    installerAsset: undefined,
    portableAsset: undefined,
    macDmgAsset: undefined,
  };
}

export function pickAssets(assets: GithubAssetPayload[] = [], tag: string): ReleaseAssets {
  const picked: ReleaseAssets = {};
  for (const a of assets) {
    const name = typeof a?.name === 'string' ? a.name : '';
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
    const url = officialAssetUrl(tag, name);
    const size = Number.isSafeInteger(a.size) && Number(a.size) > 0 ? a.size! : 0;
    const sha256 = parseSha256Hex(a.digest);
    const asset = { name, url, size, sha256 };
    const lower = name.toLowerCase();
    if (lower === 'sha256sums.txt') picked.checksumsUrl ??= url;
    else if (lower === 'hot-update-manifest.json') picked.hotUpdateManifestAsset ??= asset;
    else if (lower.endsWith('-hot-update.tar.gz')) picked.hotUpdateBundleAsset ??= asset;
    else if (lower.endsWith('.exe')) picked.installerAsset ??= asset;
    else if (lower.endsWith('.zip')) picked.portableAsset ??= asset;
    else if (lower.endsWith('.dmg')) picked.macDmgAsset ??= asset;
  }
  return picked;
}

function getUpdaterSession() {
  return session.fromPartition('updater');
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<Response> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  let signal: AbortSignal;
  let fallbackController: AbortController | null = null;
  const onParentAbort = () => fallbackController?.abort();
  if (parentSignal && typeof AbortSignal.any === 'function') {
    signal = AbortSignal.any([parentSignal, timeoutController.signal]);
  } else if (parentSignal) {
    fallbackController = new AbortController();
    const onTimeoutAbort = () => fallbackController?.abort();
    timeoutController.signal.addEventListener('abort', onTimeoutAbort, { once: true });
    if (parentSignal.aborted) {
      fallbackController.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    signal = fallbackController.signal;
  } else {
    signal = timeoutController.signal;
  }

  try {
    return await getUpdaterSession().fetch(url, { ...init, signal });
  } catch (err) {
    if (fallbackController && parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
    if (timedOut) {
      const timeoutErr = new Error('REQUEST_TIMEOUT');
      timeoutErr.name = 'AbortError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function isAllowedDownloadHop(raw: string, channel: UpdateDownloadChannel): boolean {
  if (channel === 'direct') return isAllowedUpdateUrl(raw);
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      !isIP(host) && host.includes('.') &&
      !/(?:^|\.)(?:localhost|localdomain|local|internal|lan|home|home\.arpa|corp|test|invalid)$/.test(host);
  } catch {
    return false;
  }
}

interface DownloadResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
  url: string;
}

// Electron 的 fetch 在 manual 模式下不会返回重定向响应。取消该跳后，由调用方验证并发起下一跳。
function requestDownloadHop(
  url: string, headers: Record<string, string>, timeoutMs: number, signal: AbortSignal
): Promise<DownloadResponse | { redirect: string }> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, session: getUpdaterSession(), headers, redirect: 'manual', credentials: 'omit' });
    const timeout = setTimeout(() => stop(new Error('REQUEST_TIMEOUT')), timeoutMs);
    function cleanup() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
    function stop(error: Error) {
      cleanup();
      reject(error);
      request.abort();
    }
    function onAbort() { stop(new Error('DOWNLOAD_ABORTED')); }
    request.on('error', (error) => { cleanup(); reject(error); });
    request.on('redirect', (_status, _method, location) => {
      cleanup();
      resolve({ redirect: location });
      request.abort();
    });
    request.on('response', (response) => {
      clearTimeout(timeout);
      const stream = response as Electron.IncomingMessage & Readable;
      stream.once('end', cleanup);
      stream.once('close', () => {
        cleanup();
        if (!stream.readableEnded) request.abort();
      });
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers ?? {})) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item !== undefined) headers.append(name, item);
        }
      }
      const status = response.statusCode;
      const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
      resolve({ status, ok: status >= 200 && status < 300, headers, body, url });
    });
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener('abort', onAbort, { once: true });
      request.end();
    }
  });
}

async function validateMirrorHost(url: string, signal: AbortSignal): Promise<void> {
  const { hostname } = new URL(url);
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const resolved = await Promise.race([getUpdaterSession().resolveHost(hostname), aborted]);
    validatePublicDnsRecords(hostname, resolved.endpoints.map(({ address, family }) => ({
      address, family: family === 'ipv4' ? 4 : family === 'ipv6' ? 6 : 0,
    })));
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function fetchWithValidatedRedirects(
  url: string, headers: Record<string, string>, channel: UpdateDownloadChannel,
  timeoutMs: number, signal: AbortSignal
): Promise<DownloadResponse> {
  const deadline = Date.now() + timeoutMs;
  const timed = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  for (let hops = 0; hops <= 6; hops++) {
    if (!isAllowedDownloadHop(url, channel)) throw new Error('更新下载地址或重定向不受信任');
    if (channel === 'mirror') await validateMirrorHost(url, timed);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('REQUEST_TIMEOUT');
    const response = await requestDownloadHop(url, headers, remaining, signal);
    if (!('redirect' in response)) return response;
    url = response.redirect;
  }
  throw new Error('更新下载重定向超过次数限制');
}

export async function readDownloadChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>, abortPromise: Promise<never>, timeoutMs = 25_000
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([reader.read(), abortPromise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function readReleaseJson(response: Response, signal: AbortSignal): Promise<GithubReleasePayload | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('REQUEST_TIMEOUT'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await readDownloadChunk(reader, aborted);
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8')) as GithubReleasePayload;
      size += value.length;
      if (size > 2 * 1024 * 1024) return null;
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    signal.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => {});
  }
}

async function fetchOfficialText(url: string, parentSignal?: AbortSignal): Promise<string | undefined> {
  // 先检查每次重定向的目标，再允许 Chromium 发送下一跳请求。
  if (!isAllowedUpdateUrl(url) || new URL(url).hostname !== 'github.com' || parentSignal?.aborted) return;
  return new Promise((resolve) => {
    const request = net.request({
      url, session: getUpdaterSession(), redirect: 'manual', credentials: 'omit',
      headers: { 'User-Agent': `YourOwn-Live/${getEffectiveAppVersion()}` },
    });
    let redirects = 0;
    const timeout = setTimeout(stop, 15_000);
    function finish(value?: string): void {
      clearTimeout(timeout);
      parentSignal?.removeEventListener('abort', stop);
      resolve(value);
    }
    function stop(): void {
      finish();
      request.abort();
    }
    parentSignal?.addEventListener('abort', stop, { once: true });
    request.on('redirect', (_status, _method, location) => {
      if (++redirects <= 5 && isAllowedUpdateUrl(location)) request.followRedirect();
      else stop();
    });
    request.on('error', () => finish());
    request.on('response', (response) => {
      response.on('error', () => finish());
      if (response.statusCode !== 200) {
        stop();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 128 * 1024) chunks.push(chunk);
        else stop();
      });
      response.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
      response.on('aborted', () => finish());
    });
    request.end();
  });
}

async function fetchOfficialSha256FromChecksums(
  checksumsUrl: string,
  fileName: string,
  parentSignal?: AbortSignal
): Promise<string | undefined> {
  const text = await fetchOfficialText(checksumsUrl, parentSignal);
  if (!text) return;
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match && match[2] === fileName) return match[1].toLowerCase();
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

const MAX_HOT_BUNDLE_BYTES = 64 * 1024 * 1024;
const trustedFullAssets = new Map<string, UpdateAssetInfo & { checksumsUrl?: string }>();
const verifiedDownloadedFiles = new Set<string>();
const downloadedFileDigests = new Map<string, string>();
let exitActionInProgress = false;

function acquireExitAction(): void {
  if (exitActionInProgress) throw new Error('已有安装或重启操作正在进行');
  exitActionInProgress = true;
}

let trustedHotUpdate: { metadata: HotUpdateMetadata; bundle: UpdateAssetInfo } | undefined;

function storeOptions() {
  const { hotUpdatesRoot, baseVersion, baseCompat } = getHotUpdateRuntimeInfo();
  return { hotUpdatesRoot, baseVersion, baseCompat };
}

async function checkHotUpdate(tag: string, version: string, assets: ReleaseAssets): Promise<HotUpdateAvailability> {
  const unavailable = (incompatibilityReason: string) => ({ eligible: false, incompatibilityReason });
  if (!app.isPackaged && process.env.YOUROWN_LIVE_FORCE_HOT_UPDATE !== '1') {
    return unavailable('开发模式未启用热更新引导器');
  }
  const { hotUpdateBundleAsset: asset, hotUpdateManifestAsset, checksumsUrl } = assets;
  if (!asset || !hotUpdateManifestAsset) return unavailable('此发布未提供热更新清单或更新包');
  const text = await fetchOfficialText(hotUpdateManifestAsset.url);
  if (!text) return unavailable('无法获取官方热更新清单');
  let manifest: HotUpdateManifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return unavailable('官方热更新清单无法解析');
  }
  if (!isHotUpdateMetadata(manifest) || manifest.version !== version || manifest.releaseTag !== tag) {
    return unavailable('官方热更新清单无效或与发布版本不符');
  }
  const { bundle, ...metadata } = manifest;
  if (!bundle || bundle.name !== asset.name || typeof bundle.sha256 !== 'string' ||
      !/^[a-fA-F0-9]{64}$/.test(bundle.sha256) || !Number.isSafeInteger(bundle.size) ||
      bundle.size <= 0 || bundle.size > MAX_HOT_BUNDLE_BYTES || (asset.size > 0 && bundle.size !== asset.size)) {
    return unavailable('官方热更新包的名称、体积或 SHA-256 无效');
  }
  const options = storeOptions();
  const compatible = evaluateCompat(options.baseVersion, options.baseCompat, manifest);
  if (!compatible.compatible) return unavailable(compatible.reason!);
  const sha256 = bundle.sha256.toLowerCase();
  const checksum = checksumsUrl ? await fetchOfficialSha256FromChecksums(checksumsUrl, bundle.name) : undefined;
  const digests = [asset.sha256, checksum].filter(Boolean);
  if (!digests.length || digests.some((digest) => digest !== sha256)) {
    return unavailable('官方 SHA-256 缺失或与热更新清单不一致');
  }
  const state = readHotUpdateState(options.hotUpdatesRoot);
  const trustedBundle = { ...asset, size: bundle.size, sha256 };
  trustedHotUpdate = { metadata, bundle: trustedBundle };
  return {
    eligible: true, bundle: trustedBundle, targetVersion: version,
    failedPreviously: state.failedVersions.includes(version),
    suppressedAutoDownload: state.suppressedAutoVersions.includes(version),
    alreadyStaged: state.stagedVersion === version || (state.pendingVersion === version && state.pendingAttempts === 0),
  };
}

export async function checkForAppUpdates(overrideCurrentVersion?: string): Promise<AppUpdateCheckResult> {
  const currentVersion = normalizeVersion(overrideCurrentVersion || getEffectiveAppVersion());
  const repo = resolveUpdateRepoConfig();
  const releases = `https://github.com/${repo}/releases`;
  const portable = isPortableInstall();
  const headers = { 'User-Agent': `YourOwn-Live/${currentVersion}` };

  async function result(tag: string, data: GithubReleasePayload, rawAssets: ReleaseAssets): Promise<AppUpdateCheckResult> {
    const assets = filterAssetsForPlatform(rawAssets, process.platform);
    const latestVersion = normalizeVersion(tag);
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const { installerAsset, portableAsset, macDmgAsset, checksumsUrl } = assets;
    trustedHotUpdate = undefined;
    trustedFullAssets.clear();
    if (hasUpdate) {
      for (const asset of [installerAsset, portableAsset, macDmgAsset]) {
        if (asset) trustedFullAssets.set(asset.url, { ...asset, checksumsUrl });
      }
    }
    const hotUpdate = hasUpdate ? await checkHotUpdate(tag, latestVersion, assets).catch(() => ({
      eligible: false, incompatibilityReason: '暂时无法校验热更新兼容性',
    })) : undefined;
    recordDiagnostic('info', 'system', hasUpdate
      ? `检查更新：发现新版本 v${latestVersion}（当前 v${currentVersion}）`
      : `检查更新：当前已是最新版本 v${currentVersion}`);
    return {
      ok: true, currentVersion, latestVersion, hasUpdate,
      releaseName: data.name || `YourOwn Live v${latestVersion}`,
      releaseNotes: (data.body || '').trim(), publishedAt: data.published_at,
      releaseUrl: `${releases}/tag/${encodeURIComponent(tag)}`,
      installerAsset, portableAsset, macDmgAsset, checksumsUrl, hotUpdate, isPortableInstall: portable,
    };
  }

  try {
    const releaseDeadline = AbortSignal.timeout(15_000);
    const response = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
      redirect: 'error',
      headers: { ...headers, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    }, 10000, releaseDeadline).catch(() => undefined);
    if (response?.ok) {
      const data = await readReleaseJson(response, releaseDeadline);
      const tag = data?.tag_name;
      if (data && !data.draft && !data.prerelease && tag && isReleaseVersion(normalizeVersion(tag)) &&
          /^v?[0-9A-Za-z.-]+$/.test(tag)) {
        return await result(tag, data, pickAssets(data.assets, tag));
      }
    }
    await response?.body?.cancel().catch(() => {});

    const fallback = await fetchWithTimeout(`${releases}/latest`, { redirect: 'follow', headers }, 10000);
    const target = fallback.ok && fallback.url && new URL(fallback.url);
    await fallback.body?.cancel().catch(() => {});
    const tagPrefix = `/${repo}/releases/tag/`.toLowerCase();
    if (target && target.origin === 'https://github.com' && target.pathname.toLowerCase().startsWith(tagPrefix)) {
      const tag = decodeURIComponent(target.pathname.slice(tagPrefix.length));
      const version = normalizeVersion(tag);
      if (isReleaseVersion(version) && /^v?[0-9A-Za-z.-]+$/.test(tag)) {
        const names = [
          `YourOwn-Live-${version}-win-x64-Setup.exe`, `YourOwn-Live-${version}-win-x64-Portable.zip`,
          `YourOwn-Live-${version}-mac-arm64.dmg`, 'hot-update-manifest.json',
          `YourOwn-Live-${version}-hot-update.tar.gz`, 'SHA256SUMS.txt',
        ];
        return await result(tag, {}, pickAssets(names.map((name) => ({ name })), tag));
      }
    }
    throw new Error(`GitHub 返回状态码 ${response?.status ?? fallback.status}`);
  } catch (err) {
    const error = err instanceof Error && err.name !== 'AbortError' ? err.message : '连接 GitHub 超时，请稍后重试';
    recordDiagnostic('warn', 'system', `检查更新失败：${error}`);
    return { ok: false, currentVersion, hasUpdate: false, releaseUrl: releases, isPortableInstall: portable, error };
  }
}

export async function cancelActiveUpdateDownload(): Promise<void> {
  hotUpdateGeneration++;
  activeDownloadController?.abort();
  const readers = Array.from(activeDownloadReaders);
  await Promise.all(readers.map((reader) => reader.cancel().catch(() => {})));
}

interface ResolvedEndpoint {
  resolvedUrl: string;
  totalBytes: number;
  supportsRange: boolean;
  channel: UpdateDownloadChannel;
  nodeLabel: string;
}

function parseContentRange(header: string | null): {
  start: number;
  end: number;
  total: number | null;
} | null {
  if (!header) return null;
  const m = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? null : Number(m[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    (total !== null && (!Number.isSafeInteger(total) || total <= 0 || end >= total))
  ) {
    return null;
  }
  return { start, end, total };
}

function parseContentRangeTotal(header: string | null): number {
  const parsed = parseContentRange(header);
  return parsed?.total ?? 0;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('DOWNLOAD_ABORTED'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('DOWNLOAD_ABORTED'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function writeAllAt(
  fh: fs.FileHandle,
  data: Uint8Array,
  startPosition: number,
  signal: AbortSignal,
  onWritten?: (bytes: number) => void
): Promise<number> {
  let offset = 0;
  let position = startPosition;
  while (offset < data.byteLength) {
    if (signal.aborted) throw new Error('DOWNLOAD_ABORTED');
    const { bytesWritten } = await fh.write(
      data,
      offset,
      data.byteLength - offset,
      position
    );
    if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
      throw new Error('写入更新文件失败（写入返回 0 字节）');
    }
    offset += bytesWritten;
    position += bytesWritten;
    onWritten?.(bytesWritten);
  }
  return offset;
}

async function probeDownloadEndpoint(
  probeUrl: string,
  channel: UpdateDownloadChannel,
  nodeLabel: string,
  timeoutMs: number,
  parentSignal: AbortSignal
): Promise<ResolvedEndpoint> {
  const resp = await fetchWithValidatedRedirects(probeUrl, {
    Range: 'bytes=0-0',
    'User-Agent': `YourOwn-Live/${app.getVersion()}`,
  }, channel, timeoutMs, parentSignal);

  try {
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (!resp.ok || contentType.includes('text/html')) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const resolvedUrl = resp.url || probeUrl;
    if (resp.status === 206) {
      const totalBytes = parseContentRangeTotal(resp.headers.get('content-range'));
      if (totalBytes <= 0) {
        throw new Error('无效的 Content-Range');
      }
      return {
        resolvedUrl,
        totalBytes,
        supportsRange: true,
        channel,
        nodeLabel,
      };
    }

    const totalBytes = Number(resp.headers.get('content-length') || 0) || 0;
    return {
      resolvedUrl,
      totalBytes,
      supportsRange: false,
      channel,
      nodeLabel,
    };
  } finally {
    await resp.body?.cancel().catch(() => {});
  }
}

async function resolveDownloadEndpoint(
  officialUrl: string,
  preferredChannel: UpdateDownloadChannel,
  parentSignal: AbortSignal
): Promise<ResolvedEndpoint> {
  if (preferredChannel === 'mirror') {
    const probeController = new AbortController();
    const onParentAbort = () => probeController.abort();
    if (parentSignal.aborted) {
      probeController.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const mirrorPromises = GITHUB_MIRRORS.map((m) =>
        probeDownloadEndpoint(
          `${m.prefix}${officialUrl}`,
          'mirror',
          m.label,
          6500,
          probeController.signal
        ).then((res) => {
          if (res.totalBytes > 0 && res.totalBytes < 512 * 1024) {
            throw new Error('镜像返回文件异常过小');
          }
          return res;
        })
      );

      // Race all mirror nodes and pick the fastest healthy responder immediately
      const fastest = await Promise.any(mirrorPromises);
      probeController.abort(); // Cancel slower mirror probes
      return fastest;
    } catch {
      if (parentSignal.aborted) {
        throw new Error('DOWNLOAD_ABORTED');
      }
      recordDiagnostic('warn', 'system', '加速镜像暂不可用，自动回退官方直连下载');
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  return probeDownloadEndpoint(officialUrl, 'direct', '官方直连', 18000, parentSignal);
}

interface ProgressTracker {
  addBytes: (delta: number) => void;
  setTotalBytes: (total: number) => void;
  getDownloaded: () => number;
  emitNow: () => void;
}

function createProgressTracker(
  initialTotal: number,
  fileName: string,
  channel: UpdateDownloadChannel,
  sourceLabel: string,
  signal: AbortSignal,
  emitProgress: (progress: UpdateDownloadProgress) => void
): ProgressTracker {
  let downloadedBytes = 0;
  let totalBytes = initialTotal;
  const speedWindow: Array<{ ts: number; bytes: number }> = [{ ts: Date.now(), bytes: 0 }];
  let lastEmitTs = 0;

  const computeSpeed = (now: number): number => {
    speedWindow.push({ ts: now, bytes: downloadedBytes });
    while (speedWindow.length > 2 && now - speedWindow[0].ts > 1600) {
      speedWindow.shift();
    }
    const oldest = speedWindow[0];
    const elapsedSec = Math.max(0.15, (now - oldest.ts) / 1000);
    return Math.max(0, Math.round((downloadedBytes - oldest.bytes) / elapsedSec));
  };

  const emitNow = () => {
    if (signal.aborted) return;
    const now = Date.now();
    const speedBytesPerSec = computeSpeed(now);
    const percent =
      totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
    emitProgress({
      phase: 'downloading',
      percent,
      downloadedBytes,
      totalBytes,
      speedBytesPerSec,
      fileName,
      channel,
      sourceLabel,
    });
    lastEmitTs = now;
  };

  return {
    addBytes(delta: number) {
      if (delta <= 0) return;
      downloadedBytes += delta;
      const now = Date.now();
      if (now - lastEmitTs >= 180) {
        emitNow();
      }
    },
    setTotalBytes(total: number) {
      if (total > 0) totalBytes = total;
    },
    getDownloaded() {
      return downloadedBytes;
    },
    emitNow,
  };
}

async function downloadInParallelRanges(
  targetUrl: string,
  partPath: string,
  totalBytes: number,
  channel: UpdateDownloadChannel,
  nodeLabel: string,
  fileName: string,
  controller: AbortController,
  emitProgress: (progress: UpdateDownloadProgress) => void
): Promise<{ bytes: number; segmentCount: number }> {
  const segmentCount = Math.min(
    PARALLEL_SEGMENTS,
    Math.max(2, Math.ceil(totalBytes / MIN_PARALLEL_BYTES))
  );
  const sourceLabel = `${nodeLabel} (${segmentCount} 线程)`;

  const segmentController = new AbortController();
  const onParentAbort = () => segmentController.abort();
  if (controller.signal.aborted) {
    segmentController.abort();
  } else {
    controller.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const segmentAbortPromise = new Promise<never>((_, reject) => {
    if (segmentController.signal.aborted) {
      reject(new Error('DOWNLOAD_ABORTED'));
      return;
    }
    segmentController.signal.addEventListener(
      'abort',
      () => reject(new Error('DOWNLOAD_ABORTED')),
      { once: true }
    );
  });
  segmentAbortPromise.catch(() => {});

  const tracker = createProgressTracker(
    totalBytes,
    fileName,
    channel,
    sourceLabel,
    segmentController.signal,
    emitProgress
  );
  tracker.emitNow();

  const fh = await fs.open(partPath, 'wx');
  try {
    await fh.truncate(totalBytes);

    const segmentSize = Math.ceil(totalBytes / segmentCount);
    const segments: Array<{ index: number; start: number; end: number }> = [];
    for (let i = 0; i < segmentCount; i++) {
      const start = i * segmentSize;
      if (start >= totalBytes) break;
      const end = Math.min(totalBytes - 1, start + segmentSize - 1);
      segments.push({ index: i, start, end });
    }

    const downloadSegment = async (seg: { index: number; start: number; end: number }): Promise<number> => {
      const expectedLen = seg.end - seg.start + 1;
      let segCommitted = 0;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (segmentController.signal.aborted) throw new Error('DOWNLOAD_ABORTED');
        const rangeStart = seg.start + segCommitted;
        if (rangeStart > seg.end) return segCommitted;

        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const resp = await fetchWithValidatedRedirects(targetUrl, {
            Range: `bytes=${rangeStart}-${seg.end}`,
            'User-Agent': `YourOwn-Live/${app.getVersion()}`,
          }, channel, 20_000, segmentController.signal);

          if (resp.status !== 206 || !resp.body) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`分片 #${seg.index + 1} 未返回 206 (HTTP ${resp.status})`);
          }

          const contentRangeHeader = resp.headers.get('content-range');
          const parsedRange = parseContentRange(contentRangeHeader);
          if (
            !parsedRange ||
            parsedRange.start !== rangeStart ||
            parsedRange.end !== seg.end ||
            (parsedRange.total !== null && parsedRange.total !== totalBytes)
          ) {
            await resp.body.cancel().catch(() => {});
            throw new Error(`分片 #${seg.index + 1} Content-Range 不匹配 (${contentRangeHeader})`);
          }

          reader = resp.body.getReader();
          activeDownloadReaders.add(reader);

          const pendingChunks: Uint8Array[] = [];
          let pendingLen = 0;

          const flushBuffer = async () => {
            if (pendingLen <= 0) return;
            const merged =
              pendingChunks.length === 1
                ? pendingChunks[0]
                : Buffer.concat(pendingChunks, pendingLen);
            pendingChunks.length = 0;
            pendingLen = 0;
            await writeAllAt(
              fh,
              merged,
              seg.start + segCommitted,
              segmentController.signal,
              (written) => {
                segCommitted += written;
                tracker.addBytes(written);
              }
            );
          };

          while (true) {
            if (segmentController.signal.aborted) throw new Error('DOWNLOAD_ABORTED');
            const { done, value } = await readDownloadChunk(reader, segmentAbortPromise);
            if (segmentController.signal.aborted) throw new Error('DOWNLOAD_ABORTED');
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            const remaining = expectedLen - (segCommitted + pendingLen);
            if (remaining <= 0) break;
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;

            pendingChunks.push(slice);
            pendingLen += slice.byteLength;

            if (pendingLen >= SEGMENT_FLUSH_BYTES || segCommitted + pendingLen >= expectedLen) {
              await flushBuffer();
            }
            if (segCommitted >= expectedLen) break;
          }

          await flushBuffer();

          if (segCommitted === expectedLen) {
            return segCommitted;
          }
          throw new Error(`分片 #${seg.index + 1} 提前结束 (${segCommitted}/${expectedLen})`);
        } catch (err) {
          if (segmentController.signal.aborted || attempt === 2) {
            throw err;
          }
          await abortableSleep(400 * (attempt + 1), segmentController.signal);
        } finally {
          if (reader) {
            activeDownloadReaders.delete(reader);
            await Promise.race([
              reader.cancel().catch(() => {}),
              new Promise<void>((r) => setTimeout(r, 300)),
            ]);
          }
        }
      }

      throw new Error(`分片 #${seg.index + 1} 未完成 (${segCommitted}/${expectedLen})`);
    };

    let firstError: unknown = null;
    const segmentTasks = segments.map((seg) =>
      downloadSegment(seg).catch((err) => {
        if (!firstError) {
          firstError = err;
          segmentController.abort();
        }
        throw err;
      })
    );

    const settled = await Promise.allSettled(segmentTasks);
    if (firstError) {
      throw firstError;
    }

    let totalWritten = 0;
    for (const entry of settled) {
      if (entry.status !== 'fulfilled') {
        throw entry.reason;
      }
      totalWritten += entry.value;
    }

    const stat = await fh.stat();
    if (
      totalWritten !== totalBytes ||
      tracker.getDownloaded() !== totalBytes ||
      stat.size !== totalBytes
    ) {
      throw new Error(
        `文件体积不完整 (written=${totalWritten}, tracked=${tracker.getDownloaded()}, disk=${stat.size}, expected=${totalBytes})`
      );
    }
    return { bytes: totalWritten, segmentCount: segments.length };
  } finally {
    segmentController.abort();
    controller.signal.removeEventListener('abort', onParentAbort);
    await fh.close().catch(() => {});
  }
}

async function downloadSingleStream(
  targetUrl: string,
  partPath: string,
  expectedTotalBytes: number,
  channel: UpdateDownloadChannel,
  nodeLabel: string,
  fileName: string,
  controller: AbortController,
  abortPromise: Promise<never>,
  emitProgress: (progress: UpdateDownloadProgress) => void,
  maxBytes?: number
): Promise<number> {
  const response = await fetchWithValidatedRedirects(targetUrl, {
    'User-Agent': `YourOwn-Live/${app.getVersion()}`,
  }, channel, 20_000, controller.signal);

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (response.status !== 200 || !response.body || contentType.includes('text/html')) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`下载失败（HTTP ${response.status}）`);
  }

  const totalBytes = expectedTotalBytes || Number(response.headers.get('content-length') || 0);
  const sourceLabel = `${nodeLabel} (单流高速缓冲)`;
  const tracker = createProgressTracker(
    totalBytes,
    fileName,
    channel,
    sourceLabel,
    controller.signal,
    emitProgress
  );
  tracker.setTotalBytes(totalBytes);
  tracker.emitNow();

  const fileStream = createWriteStream(partPath, {
    flags: 'wx',
    highWaterMark: SINGLE_STREAM_HIGH_WATER_MARK,
  });
  let fileStreamError: Error | null = null;
  fileStream.on('error', (err) => {
    fileStreamError = err instanceof Error ? err : new Error(String(err));
  });

  const reader = response.body.getReader();
  activeDownloadReaders.add(reader);
  let receivedBytes = 0;

  try {
    while (true) {
      if (controller.signal.aborted) throw new Error('DOWNLOAD_ABORTED');
      if (fileStreamError) throw fileStreamError;
      const { done, value } = await readDownloadChunk(reader, abortPromise);
      if (controller.signal.aborted) throw new Error('DOWNLOAD_ABORTED');
      if (fileStreamError) throw fileStreamError;
      if (done) break;
      if (value && value.byteLength > 0) {
        if (maxBytes && receivedBytes + value.byteLength > maxBytes) throw new Error('更新包下载体积超出官方发布信息');
        if (!fileStream.write(value)) {
          await Promise.race([
            new Promise<void>((resolve, reject) => {
              const cleanup = () => {
                fileStream.off('drain', onDrain);
                fileStream.off('error', onErr);
                fileStream.off('close', onClose);
              };
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = (err: Error) => {
                cleanup();
                reject(err);
              };
              const onClose = () => {
                cleanup();
                reject(fileStreamError || new Error('更新文件写入中断'));
              };
              fileStream.once('drain', onDrain);
              fileStream.once('error', onErr);
              fileStream.once('close', onClose);
            }),
            abortPromise,
          ]);
        }
        if (fileStreamError) throw fileStreamError;
        receivedBytes += value.byteLength;
        tracker.addBytes(value.byteLength);
      }
    }
    if (fileStreamError) throw fileStreamError;
    await new Promise<void>((resolve, reject) => {
      if (fileStream.closed || fileStream.destroyed) {
        if (fileStreamError) reject(fileStreamError);
        else resolve();
        return;
      }
      const cleanup = () => {
        fileStream.off('error', onErr);
        fileStream.off('close', onClose);
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        if (fileStreamError) reject(fileStreamError);
        else resolve();
      };
      fileStream.once('error', onErr);
      fileStream.once('close', onClose);
      fileStream.end();
    });
    const writtenBytes = fileStream.bytesWritten;
    const stat = await fs.stat(partPath);
    const contentEncoding = (response.headers.get('content-encoding') || '').trim().toLowerCase();
    const hasEncodedBody = Boolean(contentEncoding && contentEncoding !== 'identity');
    const expectedLen = !hasEncodedBody && totalBytes > 0 ? totalBytes : 0;
    if (writtenBytes <= 0 || writtenBytes !== receivedBytes || stat.size !== writtenBytes) {
      throw new Error(
        `下载文件写入异常 (received=${receivedBytes}, written=${writtenBytes}, disk=${stat.size})`
      );
    }
    if (expectedLen > 0 && writtenBytes !== expectedLen) {
      throw new Error(`下载文件体积不完整 (${writtenBytes}/${expectedLen})`);
    }
    return writtenBytes;
  } catch (streamErr) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 120);
      fileStream.once('close', done);
      fileStream.destroy();
    });
    throw streamErr;
  } finally {
    activeDownloadReaders.delete(reader);
    await reader.cancel().catch(() => {});
  }
}

async function downloadAsset(
  url: string,
  fileName: string,
  emitProgress: (progress: UpdateDownloadProgress) => void,
  options?: UpdateDownloadOptions,
  expectedSize?: number,
  mode: 'full' | 'hot' = 'full'
): Promise<{
  ok: boolean;
  filePath?: string;
  cancelled?: boolean;
  verifiedSha256?: boolean;
  error?: string;
}> {
  if (!isAllowedUpdateUrl(url)) {
    return { ok: false, error: '非法更新下载地址，仅允许从官方 GitHub Releases 下载' };
  }
  if (activeDownloadController) return { ok: false, error: '已有更新下载正在进行' };

  const controller = new AbortController();
  const safeName = sanitizeFileName(fileName);
  const targetDir = mode === 'hot'
    ? path.join(storeOptions().hotUpdatesRoot, 'downloads')
    : getUpdateTempDir();
  const finalPath = path.join(targetDir, safeName);
  const partPath = `${finalPath}.${crypto.randomUUID()}.part`;
  activeDownloadController = controller;

  const channel: UpdateDownloadChannel = options?.channel === 'mirror' ? 'mirror' : 'direct';

  emitProgress({
    phase: 'downloading',
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speedBytesPerSec: 0,
    fileName: safeName,
    channel,
    sourceLabel: channel === 'mirror' ? '正在优选加速节点...' : '正在连接官方节点...',
  });

  const abortPromise = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) {
      reject(new Error('DOWNLOAD_ABORTED'));
      return;
    }
    controller.signal.addEventListener('abort', () => reject(new Error('DOWNLOAD_ABORTED')), {
      once: true,
    });
  });
  // Prevent UnhandledPromiseRejection if abort fires after Promise.race settles
  abortPromise.catch(() => {});

  try {
    await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
    // Resolve official SHA-256 checksum (ONLY from official GitHub API digest or official SHA256SUMS.txt)
    let expectedSha256 = parseSha256Hex(options?.expectedSha256);
    if (!expectedSha256 && options?.checksumsUrl) {
      expectedSha256 = await fetchOfficialSha256FromChecksums(
        options.checksumsUrl,
        safeName,
        controller.signal
      );
    }

    if (!expectedSha256) throw new Error('缺少官方 SHA-256，无法验证更新包');

    const runAttempt = async (attemptChannel: UpdateDownloadChannel) => {
      const endpoint = await resolveDownloadEndpoint(url, attemptChannel, controller.signal);
      if (expectedSize && endpoint.totalBytes && endpoint.totalBytes !== expectedSize) {
        throw new Error('更新包下载体积与官方发布信息不一致');
      }
      recordDiagnostic(
        'info',
        'system',
        `更新包下载通道：${endpoint.nodeLabel} · ${
          endpoint.supportsRange && endpoint.totalBytes >= MIN_PARALLEL_BYTES
            ? `${PARALLEL_SEGMENTS} 线程分片`
            : '单流高速缓冲'
        } (${endpoint.totalBytes ? `${(endpoint.totalBytes / 1048576).toFixed(1)} MB` : '未知大小'})`
      );

      if (endpoint.supportsRange && endpoint.totalBytes >= MIN_PARALLEL_BYTES) {
        try {
          const { bytes, segmentCount } = await downloadInParallelRanges(
            endpoint.resolvedUrl,
            partPath,
            endpoint.totalBytes,
            endpoint.channel,
            endpoint.nodeLabel,
            safeName,
            controller,
            emitProgress
          );
          return { bytes, endpoint, parallel: true, segmentCount };
        } catch (rangeErr) {
          if (controller.signal.aborted) throw rangeErr;
          await fs.unlink(partPath).catch(() => {});
          recordDiagnostic(
            'warn',
            'system',
            `多线程分片下载失败（${
              rangeErr instanceof Error ? rangeErr.message : String(rangeErr)
            }），回退单流高速缓冲下载`
          );
        }
      }

      const bytes = await downloadSingleStream(
        endpoint.resolvedUrl,
        partPath,
        endpoint.totalBytes,
        endpoint.channel,
        endpoint.nodeLabel,
        safeName,
        controller,
        abortPromise,
        emitProgress,
        expectedSize
      );
      return { bytes, endpoint, parallel: false, segmentCount: 1 };
    };

    let result: { bytes: number; endpoint: ResolvedEndpoint; parallel: boolean; segmentCount: number };
    try {
      result = await runAttempt(channel);
    } catch (firstErr) {
      if (controller.signal.aborted || channel !== 'mirror') {
        throw firstErr;
      }
      await fs.unlink(partPath).catch(() => {});
      recordDiagnostic(
        'warn',
        'system',
        `加速通道下载异常（${
          firstErr instanceof Error ? firstErr.message : String(firstErr)
        }），自动回退官方直连重试`
      );
      result = await runAttempt('direct');
    }

    if (controller.signal.aborted) {
      throw new Error('DOWNLOAD_ABORTED');
    }

    if (expectedSize && result.bytes !== expectedSize) throw new Error('更新包下载体积与官方发布信息不一致');
    const totalBytes = result.endpoint.totalBytes || result.bytes;
    const finalSourceLabel = `${result.endpoint.nodeLabel} (${
      result.parallel ? `${result.segmentCount} 线程` : '单流'
    })`;

    let verifiedSha256 = false;
    if (expectedSha256) {
      emitProgress({
        phase: 'verifying',
        percent: 100,
        downloadedBytes: result.bytes,
        totalBytes,
        speedBytesPerSec: 0,
        fileName: safeName,
        channel: result.endpoint.channel,
        sourceLabel: finalSourceLabel,
      });
      const actualSha256 = await computeFileSha256(partPath);
      if (actualSha256 !== expectedSha256) {
        await fs.unlink(partPath).catch(() => {});
        recordDiagnostic(
          'error',
          'system',
          `更新包 SHA-256 校验不匹配！期望 ${expectedSha256.slice(0, 12)}...，实际 ${actualSha256.slice(0, 12)}...`
        );
        throw new Error('SHA-256 校验失败，文件可能已损坏或被篡改，已自动删除，请切换「官方直连」重试');
      }
      verifiedSha256 = true;
    }

    if (controller.signal.aborted) throw new Error('DOWNLOAD_ABORTED');
    await fs.unlink(finalPath).catch(() => {});
    await fs.rename(partPath, finalPath);
    if (mode === 'full' && verifiedSha256) {
      verifiedDownloadedFiles.add(finalPath);
      downloadedFileDigests.set(finalPath, expectedSha256);
    }

    emitProgress({
      phase: 'completed',
      percent: 100,
      downloadedBytes: result.bytes,
      totalBytes,
      speedBytesPerSec: 0,
      fileName: safeName,
      filePath: finalPath,
      channel: result.endpoint.channel,
      sourceLabel: finalSourceLabel,
      verifiedSha256,
    });
    recordDiagnostic(
      'info',
      'system',
      `更新包下载完成：${safeName}（${finalSourceLabel}${verifiedSha256 ? ' · SHA-256 校验通过' : ''}）`
    );
    return { ok: true, filePath: finalPath, verifiedSha256 };
  } catch (err) {
    await fs.unlink(partPath).catch(() => {});
    const wasAborted = controller.signal.aborted;
    if (wasAborted) {
      emitProgress({
        phase: 'cancelled',
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        speedBytesPerSec: 0,
        fileName: safeName,
        channel,
      });
      return { ok: false, cancelled: true };
    }
    const msg =
      err instanceof Error
        ? err.name === 'AbortError' || err.message === 'REQUEST_TIMEOUT'
          ? '连接下载节点超时，请切换通道重试或点「GitHub 页面」通过浏览器下载'
          : err.message
        : '下载更新失败';
    emitProgress({
      phase: 'error',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      fileName: safeName,
      channel,
      error: msg,
    });
    recordDiagnostic('warn', 'system', `更新包下载失败：${msg}`);
    return { ok: false, error: msg };
  } finally {
    activeDownloadController = null;
  }
}

let activeHotDownload: { version: string; promise: Promise<HotUpdateDownloadResult> } | undefined;
let hotUpdateGeneration = 0;

export async function downloadUpdateAsset(
  url: string, _fileName: string, emitProgress: (progress: UpdateDownloadProgress) => void,
  options?: UpdateDownloadOptions
) {
  if (activeHotDownload) return { ok: false, error: '热更新正在准备，请稍候' };
  const asset = trustedFullAssets.get(url);
  if (!asset || !isAllowedUpdateUrl(asset.url)) return { ok: false, error: '该更新包未经主进程确认，请重新检查更新' };
  return downloadAsset(asset.url, asset.name, (progress) => emitProgress({ ...progress, mode: 'full' }), {
    channel: options?.channel, expectedSha256: asset.sha256, checksumsUrl: asset.checksumsUrl,
  }, asset.size || undefined);

}

export function downloadAndStageHotUpdate(
  params: HotUpdateDownloadOptions, emitProgress: (progress: UpdateDownloadProgress) => void
): Promise<HotUpdateDownloadResult> {
  const { targetVersion, bundleUrl, expectedSha256, mode, channel } = params;
  const fail = (error: string) => Promise.resolve({ ok: false, error });
  if (typeof expectedSha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expectedSha256)) return fail('热更新必须提供官方 SHA-256');
  if (!isAllowedUpdateUrl(bundleUrl) || !isReleaseVersion(targetVersion) ||
      (mode !== 'apply' && mode !== 'stage')) return fail('无效的热更新下载参数');
  const trusted = trustedHotUpdate;
  if (!trusted || targetVersion !== trusted.metadata.version || bundleUrl !== trusted.bundle.url ||
      expectedSha256.toLowerCase() !== trusted.bundle.sha256) return fail('请重新检查更新以获取官方热更新校验信息');
  if (activeHotDownload?.version === targetVersion) return activeHotDownload.promise;
  if (activeHotDownload || activeDownloadController) {
    return Promise.resolve({ ok: false, busy: true, error: '已有更新下载正在进行' });
  }
  const generation = hotUpdateGeneration;

  const promise = (async (): Promise<HotUpdateDownloadResult> => {
    const options = storeOptions();
    const state = readHotUpdateState(options.hotUpdatesRoot);
    if (mode === 'stage' && (state.failedVersions.includes(targetVersion) ||
        state.suppressedAutoVersions.includes(targetVersion))) {
      return { ok: false, error: '该热更新需要手动确认后重试' };
    }
    const { bundle, metadata } = trusted;
    let completed: UpdateDownloadProgress | undefined;
    const download = await downloadAsset(bundle.url, bundle.name, (progress) => {
      if (progress.phase === 'completed') completed = { ...progress, mode: 'hot', filePath: undefined, targetVersion };
      else emitProgress({ ...progress, mode: 'hot', targetVersion });
    }, { channel, expectedSha256 }, bundle.size, 'hot');
    if (!download.ok || !download.filePath || !download.verifiedSha256 || !completed) return download;
    const ready = { ...completed, phase: 'extracting' as const };
    try {
      emitProgress(ready);
      await installHotUpdateArchive({
        ...options, expectedVersion: targetVersion, expectedMetadata: metadata,
        archivePath: download.filePath, activateMode: mode === 'stage' ? 'staged' : 'pending',
        canActivate: () => generation === hotUpdateGeneration,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : '无法安全解压热更新包';
      emitProgress({ ...ready, phase: 'error', error });
      return { ok: false, error };
    } finally {
      await fs.unlink(download.filePath).catch(() => {});
    }
    activeHotDownload = undefined;
    emitProgress({ ...ready, phase: 'completed', readyVersion: targetVersion, verifiedSha256: true });
    return { ok: true, readyVersion: targetVersion };
  })().finally(() => { activeHotDownload = undefined; });
  activeHotDownload = { version: targetVersion, promise };
  return promise;
}

export function applyStagedHotUpdate(version: string, onRelaunch: () => void): void {
  if (activeHotDownload) throw new Error('热更新正在准备，请稍候');
  acquireExitAction();
  try {
    activatePreparedHotUpdate({ ...storeOptions(), version });
  } catch (error) {
    exitActionInProgress = false;
    throw error;
  }
  onRelaunch();
}

export function rollbackActiveHotUpdate(onRelaunch: () => void): void {
  acquireExitAction();
  try {
    rollbackToBuiltin({ hotUpdatesRoot: storeOptions().hotUpdatesRoot, reason: '用户手动回退到内置版本' });
  } catch (error) {
    exitActionInProgress = false;
    throw error;
  }
  void cancelActiveUpdateDownload();
  onRelaunch();
}

export async function installDownloadedUpdate(
  filePath: string,
  onQuitForInstaller: () => void
): Promise<{ ok: boolean; notReady?: boolean; error?: string }> {
  let acquired = false;
  let launched = false;
  try {
    const resolvedTarget = path.resolve(filePath);
    const allowedDir = path.resolve(getUpdateTempDir()) + path.sep;
    if (path.dirname(resolvedTarget) + path.sep !== allowedDir) {
      return { ok: false, error: '无效的安装文件路径' };
    }
    const lower = resolvedTarget.toLowerCase();
    if (
      (lower.endsWith('.exe') || lower.endsWith('.zip')) &&
      process.platform !== 'win32'
    ) {
      return { ok: false, error: '当前系统不支持安装 Windows 更新包' };
    }
    if (lower.endsWith('.dmg') && process.platform !== 'darwin') {
      return { ok: false, error: '当前系统不支持打开 macOS DMG 安装包' };
    }
    if (!verifiedDownloadedFiles.has(resolvedTarget)) {
      return { ok: false, notReady: true, error: '安装包尚未完成官方校验，请重新下载' };
    }
    if (lower.endsWith('.exe')) {
      acquireExitAction();
      acquired = true;
    }
    const matches = await fs.lstat(resolvedTarget)
      .then((stat) => stat.isFile() ? computeFileSha256(resolvedTarget) : undefined)
      .catch(() => undefined);
    if (!matches || matches !== downloadedFileDigests.get(resolvedTarget)) {
      verifiedDownloadedFiles.delete(resolvedTarget);
      downloadedFileDigests.delete(resolvedTarget);
      return { ok: false, notReady: true, error: '安装包不存在或已变更，请重新下载' };
    }

    if (lower.endsWith('.exe')) {
      const openErr = await shell.openPath(resolvedTarget);
      if (openErr) {
        return { ok: false, error: `启动安装程序失败：${openErr}` };
      }
      recordDiagnostic(
        'info',
        'system',
        `已启动安装程序并准备退出当前版本：${path.basename(resolvedTarget)}`
      );
      launched = true;
      setTimeout(() => {
        onQuitForInstaller();
      }, 650);
      return { ok: true };
    }

    if (lower.endsWith('.dmg')) {
      const openErr = await shell.openPath(resolvedTarget);
      return openErr ? { ok: false, error: `打开 DMG 安装包失败：${openErr}` } : { ok: true };
    }
    if (!lower.endsWith('.zip')) return { ok: false, error: '不支持的更新包类型' };
    shell.showItemInFolder(resolvedTarget);
    recordDiagnostic('info', 'system', `已定位便携更新包：${path.basename(resolvedTarget)}`);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '启动更新失败' };
  } finally {
    if (acquired && !launched) exitActionInProgress = false;
  }
}

export async function openSafeExternalUrl(rawUrl: string): Promise<boolean> {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    await shell.openExternal(u.toString());
    return true;
  } catch {
    return false;
  }
}

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HotUpdateMetadata, HotUpdateRollbackInfo } from '../shared/types';
import { extractTarGzSafe } from './hot-update-archive';

export const HOT_UPDATE_ENTRY = 'dist-electron/main/main.js';
const requiredFiles = [HOT_UPDATE_ENTRY, 'dist-electron/main/preload.js', 'dist/index.html'];
const stageDockPairFiles = ['dist/stage-dock.html', 'dist-electron/main/stage-dock-preload.js'];

export interface RuntimeCompat {
  schemaVersion: 1;
  baseVersion: string;
  electronMajor: number;
  nativeCoreHash: string;
  mainDepsHash: string;
}

interface BaseOptions {
  hotUpdatesRoot: string;
  baseVersion: string;
  baseCompat?: RuntimeCompat;
}

interface HotUpdateState {
  activeVersion?: string;
  previousVersion?: string;
  pendingVersion?: string;
  stagedVersion?: string;
  pendingAttempts: number;
  activeBootAttempts: number;
  suppressedAutoVersions: string[];
  failedVersions: string[];
  lastRollback?: HotUpdateRollbackInfo;
}

interface BootTarget {
  mode: 'hot-update' | 'builtin';
  effectiveVersion: string;
  baseVersion: string;
  bundleDir?: string;
  entryPath?: string;
  isPending: boolean;
  lastRollback?: HotUpdateRollbackInfo;
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '').split('+')[0];
}

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value);
}

export function compareSemver(a: string, b: string): number {
  const split = (value: string) => {
    const normalized = normalizeVersion(value);
    const separator = normalized.indexOf('-');
    return separator < 0 ? [normalized, ''] : [normalized.slice(0, separator), normalized.slice(separator + 1)];
  };
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  const partsA = coreA.split('.');
  const partsB = coreB.split('.');
  const compareNumeric = (x: string, y: string) => {
    const lhs = BigInt(/^\d+$/.test(x) ? x : '0');
    const rhs = BigInt(/^\d+$/.test(y) ? y : '0');
    return lhs === rhs ? 0 : lhs > rhs ? 1 : -1;
  };
  for (let i = 0; i < Math.max(partsA.length, partsB.length, 3); i++) {
    const order = compareNumeric(partsA[i] ?? '0', partsB[i] ?? '0');
    if (order) return order;
  }
  if (preA === preB) return 0;
  if (!preA || !preB) return preA ? -1 : 1;
  const aIds = preA.split('.');
  const bIds = preB.split('.');
  for (let i = 0; i < Math.min(aIds.length, bIds.length); i++) {
    const x = aIds[i];
    const y = bIds[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const order = compareNumeric(x, y);
      if (order) return order;
      continue;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return Math.sign(aIds.length - bIds.length);
}

export function isHotUpdateMetadata(value: unknown): value is HotUpdateMetadata {
  if (!value || typeof value !== 'object') return false;
  const m = value as Partial<HotUpdateMetadata>;
  return m.schemaVersion === 1 && isReleaseVersion(m.version) && isReleaseVersion(m.minBaseVersion) &&
    (m.releaseTag === `v${m.version}` || m.releaseTag === m.version) &&
    typeof m.builtAt === 'string' && Number.isFinite(Date.parse(m.builtAt)) &&
    Number.isSafeInteger(m.electronMajor) && Number(m.electronMajor) > 0 &&
    typeof m.nativeCoreHash === 'string' && /^[\da-f]{64}$/.test(m.nativeCoreHash) &&
    typeof m.mainDepsHash === 'string' && /^[\da-f]{64}$/.test(m.mainDepsHash) &&
    typeof m.requireFullUpdate === 'boolean' && m.entry === HOT_UPDATE_ENTRY &&
    (m.stageMultiscreen === undefined || typeof m.stageMultiscreen === 'boolean');
}

export function evaluateCompat(baseVersion: string, baseCompat: RuntimeCompat | undefined, manifest: HotUpdateMetadata):
  { compatible: boolean; reason?: string } {
  let reason: string | undefined;
  if (manifest.schemaVersion !== 1) reason = '热更新清单版本不受支持';
  else if (manifest.requireFullUpdate) reason = '发布方要求全量更新';
  else if (!isReleaseVersion(manifest.minBaseVersion) || compareSemver(baseVersion, manifest.minBaseVersion) < 0) {
    reason = `需要新版基座应用（最低 v${manifest.minBaseVersion}）`;
  } else if (baseCompat?.schemaVersion !== 1) reason = '当前基座缺少运行时兼容指纹';
  else if (manifest.electronMajor !== baseCompat.electronMajor) reason = 'Electron 版本升级';
  else if (manifest.nativeCoreHash !== baseCompat.nativeCoreHash) reason = 'Rust 原生核心升级';
  else if (manifest.mainDepsHash !== baseCompat.mainDepsHash) reason = '主进程运行依赖变更';
  return reason ? { compatible: false, reason } : { compatible: true };
}

const versionFields = ['activeVersion', 'previousVersion', 'pendingVersion', 'stagedVersion'] as const;

function loadState(root: string): { state: HotUpdateState; corrupt: boolean } {
  const state: HotUpdateState = { pendingAttempts: 0, activeBootAttempts: 0, failedVersions: [], suppressedAutoVersions: [] };
  let raw: HotUpdateState;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')) as HotUpdateState;
  } catch (error) {
    if (error instanceof SyntaxError) return { state, corrupt: true };
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state, corrupt: false };
    throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state, corrupt: true };
  for (const key of versionFields) if (isReleaseVersion(raw[key])) state[key] = raw[key];
  if (state.pendingVersion && Number.isSafeInteger(raw.pendingAttempts) && raw.pendingAttempts >= 0) {
    state.pendingAttempts = raw.pendingAttempts;
  }
  if (state.activeVersion && Number.isSafeInteger(raw.activeBootAttempts) && raw.activeBootAttempts >= 0) {
    state.activeBootAttempts = raw.activeBootAttempts;
  }
  if (Array.isArray(raw.suppressedAutoVersions)) {
    state.suppressedAutoVersions = [...new Set(raw.suppressedAutoVersions.filter(isReleaseVersion))];
  }
  if (Array.isArray(raw.failedVersions)) state.failedVersions = [...new Set(raw.failedVersions.filter(isReleaseVersion))];
  const last = raw.lastRollback;
  if (last && isReleaseVersion(last.fromVersion) && (last.toVersion === 'builtin' || isReleaseVersion(last.toVersion)) &&
      typeof last.reason === 'string' && typeof last.at === 'string') state.lastRollback = last;
  return { state, corrupt: false };
}

export function readHotUpdateState(root: string): HotUpdateState {
  return loadState(root).state;
}

function writeState(root: string, state: HotUpdateState): void {
  fs.mkdirSync(root, { recursive: true });
  const tmp = path.join(root, `state-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', flush: true });
    fs.renameSync(tmp, path.join(root, 'state.json'));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function releasesDir(root: string): string {
  return path.join(root, 'releases');
}

function prune(root: string, state: HotUpdateState): void {
  const releases = releasesDir(root);
  const keep = new Set(versionFields.map((key) => state[key]));
  try {
    for (const entry of fs.readdirSync(releases)) {
      if (isReleaseVersion(entry) && !keep.has(entry)) fs.rmSync(path.join(releases, entry), { recursive: true, force: true });
    }
  } catch {
    // 清理可在下次启动重试，已写入的版本选择仍有效。
  }
}

function validateRelease(dir: string, version: string, options: BaseOptions, expected?: HotUpdateMetadata): string {
  if (!isReleaseVersion(version) || compareSemver(version, options.baseVersion) <= 0) {
    throw new Error('热更新版本必须高于当前基座');
  }
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('热更新目录无效');
  const root = fs.realpathSync(dir);
  function requireFile(name: string): string {
    const target = path.join(root, name);
    if (!fs.lstatSync(target).isFile() || fs.realpathSync(target) !== target) {
      throw new Error(`热更新文件无效：${name}`);
    }
    return target;
  }
  const manifest: unknown = JSON.parse(fs.readFileSync(requireFile('manifest.json'), 'utf8'));
  if (!isHotUpdateMetadata(manifest) || manifest.version !== version) throw new Error('热更新包内清单无效或版本不符');
  if (expected && (Object.keys(expected) as (keyof HotUpdateMetadata)[]).some((key) => expected[key] !== manifest[key])) {
    throw new Error('热更新包内清单与官方发布清单不一致');
  }
  const compatibility = evaluateCompat(options.baseVersion, options.baseCompat, manifest);
  if (!compatibility.compatible) throw new Error(compatibility.reason);
  for (const file of requiredFiles) requireFile(file);
  const expectsStageDock =
    manifest.stageMultiscreen === true ||
    fs.existsSync(path.join(root, 'dist-electron/main/stage-dock-ipc.js')) ||
    stageDockPairFiles.some((file) => fs.existsSync(path.join(root, file)));
  if (expectsStageDock) {
    for (const file of stageDockPairFiles) requireFile(file);
    const stageDockHtml = fs.readFileSync(path.join(root, 'dist/stage-dock.html'), 'utf8');
    const pendingJsAssets: string[] = [];
    const visitedAssets = new Set<string>();
    const assetMatches = stageDockHtml.matchAll(/(?:src|href)=["']\.\/(assets\/[^"']+)["']/gi);
    for (const match of assetMatches) {
      const relAsset = match[1];
      if (!relAsset) continue;
      const distRel = path.posix.join('dist', relAsset);
      requireFile(distRel);
      if (distRel.endsWith('.js') && !visitedAssets.has(distRel)) {
        visitedAssets.add(distRel);
        pendingJsAssets.push(distRel);
      }
    }
    // Recursively verify transitive ES module chunk imports (static, bare side-effect, re-export, dynamic)
    const importRe = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+\.js)["']/g;
    while (pendingJsAssets.length > 0) {
      const curRel = pendingJsAssets.pop()!;
      const curSource = fs.readFileSync(path.join(root, curRel), 'utf8');
      const curDir = path.posix.dirname(curRel);
      for (const m of curSource.matchAll(importRe)) {
        const spec = m[1];
        if (!spec) continue;
        const resolvedRel = path.posix.normalize(path.posix.join(curDir, spec));
        if (!resolvedRel.startsWith('dist/')) {
          throw new Error(`热更新文件无效：${resolvedRel}`);
        }
        requireFile(resolvedRel);
        if (!visitedAssets.has(resolvedRel)) {
          visitedAssets.add(resolvedRel);
          pendingJsAssets.push(resolvedRel);
        }
      }
    }
  }
  return path.join(root, HOT_UPDATE_ENTRY);
}

function validEntry(options: BaseOptions, state: HotUpdateState, version?: string): string | undefined {
  if (!version || state.failedVersions.includes(version)) return;
  try {
    return validateRelease(path.join(releasesDir(options.hotUpdatesRoot), version), version, options);
  } catch {
    return undefined;
  }
}

function markFailed(options: BaseOptions, state: HotUpdateState, version: string, reason: string): void {
  if (!state.failedVersions.includes(version)) state.failedVersions.push(version);
  if (state.pendingVersion === version) {
    delete state.pendingVersion;
    state.pendingAttempts = 0;
  }
  if (state.activeVersion === version) state.activeBootAttempts = 0;
  for (const key of ['stagedVersion', 'activeVersion', 'previousVersion'] as const) {
    if (state[key] === version) delete state[key];
  }
  if (!validEntry(options, state, state.activeVersion)) {
    state.activeBootAttempts = 0;
    state.activeVersion = validEntry(options, state, state.previousVersion) ? state.previousVersion : undefined;
    delete state.previousVersion;
  }
  state.lastRollback = {
    fromVersion: version, toVersion: state.activeVersion ?? 'builtin', reason, at: new Date().toISOString(),
  };
}

function recoverStaging(options: BaseOptions): void {
  const root = options.hotUpdatesRoot;
  const staging = path.join(root, 'staging');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(staging, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const candidate = path.join(staging, entry.name);
    const backup = /^(.+)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-backup$/i.exec(entry.name);
    const version = backup?.[1];
    if (entry.isDirectory() && isReleaseVersion(version)) {
      const release = path.join(releasesDir(root), version);
      if (!fs.existsSync(release)) {
        let valid = false;
        try {
          validateRelease(candidate, version, options);
          valid = true;
        } catch {
          // 无效备份交给下方清理。
        }
        if (valid) {
          fs.mkdirSync(releasesDir(root), { recursive: true });
          fs.renameSync(candidate, release);
          continue;
        }
      }
    }
    fs.rmSync(candidate, { recursive: true, force: true });
  }
}

export function selectBootTarget(options: BaseOptions): BootTarget {
  const { hotUpdatesRoot: root, baseVersion } = options;
  recoverStaging(options);
  const { state, corrupt } = loadState(root);
  const before = JSON.stringify(state);
  for (const key of versionFields) {
    const version = state[key];
    if (version && compareSemver(version, baseVersion) <= 0) delete state[key];
  }
  if (!state.pendingVersion) state.pendingAttempts = 0;
  if (!state.activeVersion) state.activeBootAttempts = 0;

  if (state.stagedVersion && !validEntry(options, state, state.stagedVersion)) delete state.stagedVersion;
  if (!state.pendingVersion && state.stagedVersion) {
    state.pendingVersion = state.stagedVersion;
    state.pendingAttempts = 0;
    delete state.stagedVersion;
  }

  const pending = state.pendingVersion;
  if (pending && state.pendingAttempts >= 2) {
    markFailed(options, state, pending, '连续两次启动未确认健康');
  } else if (pending && !validEntry(options, state, pending)) {
    markFailed(options, state, pending, '热更新文件缺失或与基座不兼容');
  }
  if (state.activeVersion && state.activeBootAttempts >= 2) {
    markFailed(options, state, state.activeVersion, '连续两次启动未确认健康');
  } else if (state.activeVersion && !validEntry(options, state, state.activeVersion)) {
    markFailed(options, state, state.activeVersion, '热更新文件缺失或与基座不兼容');
  }
  const candidate = state.pendingVersion ?? state.activeVersion;
  const entryPath = validEntry(options, state, candidate);
  if (entryPath) {
    if (state.pendingVersion) state.pendingAttempts++;
    else state.activeBootAttempts++;
  }
  if (corrupt || before !== JSON.stringify(state)) writeState(root, state);
  prune(root, state);

  if (candidate && entryPath) return {
    mode: 'hot-update', effectiveVersion: candidate, baseVersion,
    bundleDir: path.dirname(path.dirname(path.dirname(entryPath))), entryPath,
    isPending: candidate === state.pendingVersion, lastRollback: state.lastRollback,
  };
  return { mode: 'builtin', effectiveVersion: baseVersion, baseVersion, isPending: false, lastRollback: state.lastRollback };
}

export async function installHotUpdateArchive(options: BaseOptions & {
  archivePath: string;
  expectedVersion: string;
  expectedMetadata?: HotUpdateMetadata;
  canActivate?: () => boolean;
  activateMode: 'pending' | 'staged';
}): Promise<void> {
  const { hotUpdatesRoot: root, expectedVersion: version } = options;
  if (!isReleaseVersion(version)) throw new Error('热更新目标版本无效');
  const staging = path.join(root, 'staging', `${version}-${randomUUID()}`);
  const target = path.join(releasesDir(root), version);
  const backup = staging + '-backup';
  try {
    await extractTarGzSafe(options.archivePath, staging);
    validateRelease(staging, version, options, options.expectedMetadata);
    if (options.canActivate && !options.canActivate()) throw new Error('热更新已取消');
    const state = readHotUpdateState(root);
    if (options.activateMode === 'staged' &&
        (state.failedVersions.includes(version) || state.suppressedAutoVersions.includes(version))) {
      throw new Error('该热更新需要手动确认后重试');
    }
    if (state.activeVersion === version || state.previousVersion === version) {
      throw new Error('该版本正在使用或保留用于回滚');
    }
    fs.mkdirSync(releasesDir(root), { recursive: true });
    if (fs.existsSync(target)) fs.renameSync(target, backup);
    try {
      fs.renameSync(staging, target);
      if (options.activateMode === 'staged') {
        state.stagedVersion = version;
        if (state.pendingVersion === version) {
          delete state.pendingVersion;
          state.pendingAttempts = 0;
        }
      } else {
        state.pendingVersion = version;
        state.pendingAttempts = 0;
        delete state.stagedVersion;
      }
      state.failedVersions = state.failedVersions.filter((failed) => failed !== version);
      if (options.activateMode === 'pending') {
        state.suppressedAutoVersions = state.suppressedAutoVersions.filter((suppressed) => suppressed !== version);
      }
      writeState(root, state);
    } catch (error) {
      fs.rmSync(target, { recursive: true, force: true });
      if (fs.existsSync(backup)) fs.renameSync(backup, target);
      throw error;
    }
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* 已完成切换 */ }
    prune(root, state);
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export class PreparedHotUpdateError extends Error {}

export function activatePreparedHotUpdate(options: BaseOptions & { version: string }): void {
  const { hotUpdatesRoot: root, version } = options;
  const state = readHotUpdateState(root);
  if ((state.stagedVersion !== version && state.pendingVersion !== version) || !validEntry(options, state, version)) {
    throw new PreparedHotUpdateError('找不到已准备且兼容的热更新版本，请重新下载');
  }
  state.pendingVersion = version;
  state.pendingAttempts = 0;
  if (state.stagedVersion === version) delete state.stagedVersion;
  writeState(root, state);
}

export function confirmHealthyBoot({ hotUpdatesRoot: root, version }: { hotUpdatesRoot: string; version: string }): void {
  const state = readHotUpdateState(root);
  if (state.pendingVersion === version) {
    if (state.activeVersion && state.activeVersion !== version) state.previousVersion = state.activeVersion;
    state.activeVersion = version;
    delete state.pendingVersion;
    state.pendingAttempts = 0;
    state.activeBootAttempts = 0;
    writeState(root, state);
    prune(root, state);
  } else if (state.activeVersion === version && state.activeBootAttempts > 0) {
    state.activeBootAttempts = 0;
    writeState(root, state);
  }
}

export function cancelIncompleteBootAttempt({ hotUpdatesRoot: root, version }:
  { hotUpdatesRoot: string; version: string }): void {
  const state = readHotUpdateState(root);
  if (state.pendingVersion === version && state.pendingAttempts > 0) state.pendingAttempts--;
  else if (state.activeVersion === version && state.activeBootAttempts > 0) state.activeBootAttempts--;
  else return;
  writeState(root, state);
}

export function recordBootFailureAndRollback(options: BaseOptions & { failedVersion: string; reason: string }): void {
  const { hotUpdatesRoot: root, failedVersion, reason } = options;
  if (!isReleaseVersion(failedVersion)) return;
  const state = readHotUpdateState(root);
  markFailed(options, state, failedVersion, reason);
  writeState(root, state);
  prune(root, state);
}

export function rollbackToBuiltin({ hotUpdatesRoot: root, reason }: { hotUpdatesRoot: string; reason: string }): void {
  const state = readHotUpdateState(root);
  const fromVersion = state.activeVersion ?? state.pendingVersion ?? state.stagedVersion;
  for (const key of versionFields) delete state[key];
  state.pendingAttempts = 0;
  state.activeBootAttempts = 0;
  if (fromVersion) {
    if (!state.suppressedAutoVersions.includes(fromVersion)) state.suppressedAutoVersions.push(fromVersion);
    state.lastRollback = { fromVersion, toVersion: 'builtin', reason, at: new Date().toISOString() };
  }
  writeState(root, state);
  prune(root, state);
}

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HotUpdateRollbackInfo } from '../shared/types';
import type { RuntimeCompat } from './hot-update-store';

export interface HotUpdateRuntimeInfo {
  baseVersion: string;
  effectiveVersion: string;
  isHotUpdated: boolean;
  builtinAppPath: string;
  hotUpdatesRoot: string;
  baseCompat?: RuntimeCompat;
  lastRollback?: HotUpdateRollbackInfo;
  markHealthy?: () => void;
  cancelStartupAttempt?: () => void;
  reportStartupFailure?: (reason: string) => void;
}

declare global {
  var __YOUROWN_LIVE_RUNTIME__: HotUpdateRuntimeInfo | undefined;
}

const DEFAULT_UPDATE_REPO = 'Gyf0402/yourown-live';

export function resolveUpdateRepoConfig(override = process.env.YOUROWN_LIVE_UPDATE_REPO): string {
  return override && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(override) &&
    override.split('/').every((part) => part !== '.' && part !== '..')
    ? override : DEFAULT_UPDATE_REPO;
}

export function resolveHotUpdatesRoot(userData: string, repo = resolveUpdateRepoConfig()): string {
  const normalized = repo.toLowerCase();
  if (normalized === DEFAULT_UPDATE_REPO.toLowerCase()) return path.join(userData, 'hot-updates');
  const suffix = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return path.join(userData, `hot-updates-repo-${suffix}`);
}

export function readBaseRuntimeCompat(appPath: string): RuntimeCompat | undefined {
  try {
    const compat = JSON.parse(fs.readFileSync(path.join(appPath, 'dist-electron/runtime-compat.json'), 'utf8')) as RuntimeCompat;
    if (compat.schemaVersion === 1 && typeof compat.baseVersion === 'string' &&
        Number.isSafeInteger(compat.electronMajor) && compat.electronMajor > 0 &&
        /^[a-f0-9]{64}$/.test(compat.mainDepsHash) && /^[a-f0-9]{64}$/.test(compat.nativeCoreHash)) {
      return compat;
    }
  } catch {
    // 开发入口或旧基座可能没有兼容指纹。
  }
  return undefined;
}

export function getHotUpdateRuntimeInfo(): HotUpdateRuntimeInfo {
  if (globalThis.__YOUROWN_LIVE_RUNTIME__) return globalThis.__YOUROWN_LIVE_RUNTIME__;
  // 原生模块和存储测试也会在普通 Node.js 中加载。
  const electron = process.versions.electron ? (require('electron') as typeof import('electron')).app : undefined;
  const builtinAppPath = electron?.getAppPath() ?? path.resolve(__dirname, '../..');
  const baseCompat = readBaseRuntimeCompat(builtinAppPath);
  const baseVersion = electron?.getVersion() ?? baseCompat?.baseVersion ?? '0.0.0';
  return {
    baseVersion, effectiveVersion: baseVersion, isHotUpdated: false, builtinAppPath, baseCompat,
    hotUpdatesRoot: resolveHotUpdatesRoot(electron?.getPath('userData') ?? builtinAppPath),
  };
}

export const getEffectiveAppVersion = (): string => getHotUpdateRuntimeInfo().effectiveVersion;
export const getBaseAppVersion = (): string => getHotUpdateRuntimeInfo().baseVersion;
export const getBuiltinAppPath = (): string => getHotUpdateRuntimeInfo().builtinAppPath;
export const getBaseRuntimeCompat = (): RuntimeCompat | undefined => getHotUpdateRuntimeInfo().baseCompat;
export const getHotUpdatesRoot = (): string => getHotUpdateRuntimeInfo().hotUpdatesRoot;
export const notifyHotUpdateHealthy = (): void => getHotUpdateRuntimeInfo().markHealthy?.();

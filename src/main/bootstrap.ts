import { app } from 'electron';
import Module from 'node:module';
import path from 'node:path';
import { readBaseRuntimeCompat, resolveHotUpdatesRoot, type HotUpdateRuntimeInfo } from './hot-update-runtime';
import { cancelIncompleteBootAttempt, confirmHealthyBoot, recordBootFailureAndRollback, selectBootTarget } from './hot-update-store';

const BUILTIN_RECOVERY_ARG = '--yourown-live-builtin-recovery';

function bootstrap(): void {
  const isHeadless = process.env.YOUROWN_LIVE_HEADLESS === '1';
  const userDataOverride = process.env.YOUROWN_LIVE_USER_DATA?.trim();
  if (userDataOverride) {
    // Set userData before single-instance lock so both lock socket and sessionData follow the volume (F-20).
    app.setPath('userData', path.resolve(userDataOverride));
  }
  // 启动选择会修改待验证次数。副实例必须在读取状态之前退出。
  if (!app.requestSingleInstanceLock()) {
    app.exit(isHeadless ? 1 : 0);
    return;
  }
  const builtinAppPath = app.getAppPath();
  const baseVersion = app.getVersion();
  const hotUpdatesRoot = resolveHotUpdatesRoot(app.getPath('userData'));
  const baseCompat = readBaseRuntimeCompat(builtinAppPath);
  const runtime: HotUpdateRuntimeInfo = {
    baseVersion, builtinAppPath, hotUpdatesRoot, baseCompat,
    effectiveVersion: baseVersion, isHotUpdated: false,
  };
  globalThis.__YOUROWN_LIVE_RUNTIME__ = runtime;
  const recovery = process.argv.includes(BUILTIN_RECOVERY_ARG);
  if (recovery) process.argv.splice(process.argv.indexOf(BUILTIN_RECOVERY_ARG), 1);
  if (isHeadless || recovery || (!app.isPackaged && process.env.YOUROWN_LIVE_FORCE_HOT_UPDATE !== '1')) {
    require('./main');
    return;
  }

  const options = { hotUpdatesRoot, baseVersion, baseCompat };
  let target: ReturnType<typeof selectBootTarget> | undefined;
  try {
    target = selectBootTarget(options);
  } catch (error) {
    console.error('无法读取或更新热更新启动状态', error);
  }
  runtime.lastRollback = target?.lastRollback;
  if (!target?.entryPath || !target.bundleDir) {
    require('./main');
    return;
  }

  const { bundleDir } = target;
  const modules = Module as typeof Module & { _nodeModulePaths(from: string): string[] };
  const nodeModulePaths = modules._nodeModulePaths;
  modules._nodeModulePaths = function (from) {
    const candidates = nodeModulePaths.call(this, from);
    const relative = path.relative(bundleDir, from);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      candidates.unshift(path.join(builtinAppPath, 'node_modules'));
    }
    return candidates;
  };

  const version = target.effectiveVersion;
  runtime.effectiveVersion = version;
  runtime.isHotUpdated = true;
  let watchdog: NodeJS.Timeout | undefined;
  let settled = false;
  function clearStartupGuard(): void {
    settled = true;
    clearTimeout(watchdog);
    delete runtime.reportStartupFailure;
    delete runtime.cancelStartupAttempt;
    delete runtime.markHealthy;
    process.removeListener('uncaughtException', onException);
    process.removeListener('unhandledRejection', onException);
  }
  function onException(error: unknown): void {
    if (settled) return;
    clearStartupGuard();
    const reason = error instanceof Error ? error.message : String(error);
    let forceBuiltin = false;
    try {
      recordBootFailureAndRollback({ ...options, failedVersion: version, reason });
    } catch (rollbackError) {
      console.error('无法保存热更新回滚状态', rollbackError);
      forceBuiltin = true;
    }
    // 新进程重新加载上一个可用版本，避免保留已注册的 IPC 和窗口监听。
    app.releaseSingleInstanceLock();
    app.relaunch(forceBuiltin ? { args: [...process.argv.slice(1), BUILTIN_RECOVERY_ARG] } : undefined);
    app.exit(1);
  }

  runtime.markHealthy = () => {
    if (settled) return;
    try {
      confirmHealthyBoot({ hotUpdatesRoot, version });
    } catch (error) {
      onException(error);
      return;
    }
    clearStartupGuard();
  };
  runtime.cancelStartupAttempt = () => {
    if (settled) return;
    clearStartupGuard();
    try {
      cancelIncompleteBootAttempt({ hotUpdatesRoot, version });
    } catch (error) {
      console.error('无法撤销热更新启动尝试', error);
    }
  };
  runtime.reportStartupFailure = onException;
  process.on('uncaughtException', onException);
  process.on('unhandledRejection', onException);
  watchdog = setTimeout(() => onException(new Error('25 秒内未收到界面健康确认')), 25_000);

  try {
    require(target.entryPath);
  } catch (error) {
    onException(error);
  }
}

bootstrap();

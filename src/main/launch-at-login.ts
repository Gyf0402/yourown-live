import type { LaunchAtLoginState } from '../shared/types';

// 以系统登录项为准，只有用户主动切换时才写入。
export function launchAtLogin(
  app: Electron.App,
  platform: NodeJS.Platform,
  requested?: boolean,
): LaunchAtLoginState {
  if (platform !== 'win32' && platform !== 'darwin') {
    return { enabled: false, unavailable: true, message: '当前系统不支持开机自启' };
  }
  if (!app.isPackaged) {
    return { enabled: false, unavailable: true, message: '请在打包后的应用中设置' };
  }

  if (typeof requested === 'boolean') {
    app.setLoginItemSettings({ openAtLogin: requested });
  }
  const item = app.getLoginItemSettings();
  if (platform === 'darwin' && item.status === 'requires-approval') {
    return { enabled: false, message: '请在「系统设置 → 通用 → 登录项」中允许启动' };
  }
  // Windows 任务管理器可以单独禁用已注册的启动项。
  const enabled = item.openAtLogin && (platform !== 'win32' || item.executableWillLaunchAtLogin);
  if (requested !== undefined && enabled !== requested) {
    return { enabled, message: '更改未生效，请检查系统启动项设置' };
  }
  return { enabled };
}

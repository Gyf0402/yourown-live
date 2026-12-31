import { contextBridge, ipcRenderer } from 'electron';
import type {
  ActiveWatchPanePayload,
  AuthStatusMap,
  CastConfigPatch,
  CastRemoteControlCommand,
  CastServerStatus,
  ChannelPlatform,
  DanmakuMessage,
  DanmakuStatusEvent,
  DiagnosticLogEntry,
  DirectStreamRequest,
  LibrarySyncSnapshot,
  LiveHubAPI,
  LiveStatusSyncPacket,
  LiveStatusCheckItem,
  MiniWindowState,
  PersistedState,
  PlatformId,
  SuperChatEvent,
  TrayAction,
  UpdateDownloadOptions,
  UpdateDownloadProgress,
  WatchStatsSaveOptions,
  WatchStatsStore,
  WatchStatsUpdate,
  WebviewPointerActivityPayload,
} from '../shared/types';

const api: LiveHubAPI = {
  platform: process.platform,
  stageMultiscreen: {
    syncContext: (ctx) => ipcRenderer.invoke('livehub:stage-multiscreen-sync-context', ctx),
    pushSnapshot: (snapshot) => ipcRenderer.invoke('livehub:stage-multiscreen-push-snapshot', snapshot),
    pushLibrary: (library) => ipcRenderer.invoke('livehub:stage-multiscreen-push-library', library),
    sendCommandResult: (commandId, result) =>
      ipcRenderer.invoke('livehub:stage-multiscreen-command-result', commandId, result),
    onDockCommand: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, envelope: unknown) => callback(envelope);
      ipcRenderer.on('livehub:stage-dock-command', listener);
      return () => ipcRenderer.removeListener('livehub:stage-dock-command', listener);
    },
    onDockWindowStateChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, info: any) => callback(info);
      ipcRenderer.on('livehub:stage-multiscreen-window-state', listener);
      return () => ipcRenderer.removeListener('livehub:stage-multiscreen-window-state', listener);
    },
    onUserClosedDock: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('livehub:stage-multiscreen-user-closed', listener);
      return () => ipcRenderer.removeListener('livehub:stage-multiscreen-user-closed', listener);
    },
    onDockWindowPrefsChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, prefs: any) => callback(prefs);
      ipcRenderer.on('livehub:stage-multiscreen-window-prefs', listener);
      return () => ipcRenderer.removeListener('livehub:stage-multiscreen-window-prefs', listener);
    },
    onDockCrashFallback: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: any) => callback(payload);
      ipcRenderer.on('livehub:stage-multiscreen-crash-fallback', listener);
      return () => ipcRenderer.removeListener('livehub:stage-multiscreen-crash-fallback', listener);
    },
    focusDock: () => ipcRenderer.invoke('livehub:stage-multiscreen-focus-dock'),
    getWindowState: () => ipcRenderer.invoke('livehub:stage-multiscreen-get-state'),
    acquirePlaybackLease: (req) => ipcRenderer.invoke('livehub:stage-multiscreen-acquire-lease', req),
    releasePlaybackLease: (leaseId) => ipcRenderer.invoke('livehub:stage-multiscreen-release-lease', leaseId),
    onRevokeLeases: (callback) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { leaseIds: string[]; reason: string }
      ) => {
        if (payload && Array.isArray(payload.leaseIds)) {
          callback(payload.leaseIds, payload.reason || 'revoked');
        }
      };
      ipcRenderer.on('livehub:stage-multiscreen-revoke-leases', listener);
      return () => ipcRenderer.removeListener('livehub:stage-multiscreen-revoke-leases', listener);
    },
    startCrossWindowDrag: (payload) => ipcRenderer.invoke('livehub:stage-multiscreen-start-drag', payload),
    endCrossWindowDrag: (dragId) => ipcRenderer.invoke('livehub:stage-multiscreen-end-drag', dragId),
    cancelCrossWindowDrag: (dragId) => ipcRenderer.invoke('livehub:stage-multiscreen-cancel-drag', dragId),
    getDiagnostics: () => ipcRenderer.invoke('livehub:stage-multiscreen-diagnostics'),
  },
  loadState: () => ipcRenderer.invoke('livehub:load-state'),
  onStateReadOnlyRecovery: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, readOnly: boolean) => callback(readOnly);
    ipcRenderer.on('livehub:state-read-only-recovery', listener);
    return () => ipcRenderer.removeListener('livehub:state-read-only-recovery', listener);
  },
  saveState: (state: PersistedState) => ipcRenderer.invoke('livehub:save-state', state),
  onStatePersistenceStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, failed: boolean) => callback(failed);
    ipcRenderer.on('livehub:state-persistence-status', listener);
    return () => ipcRenderer.removeListener('livehub:state-persistence-status', listener);
  },
  applyLibraryOperation: (op) => ipcRenderer.invoke('livehub:apply-library-op', op),
  onLibrarySync: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: LibrarySyncSnapshot) => callback(snapshot);
    ipcRenderer.on('livehub:library-sync', listener);
    return () => ipcRenderer.removeListener('livehub:library-sync', listener);
  },
  reportPlayerLiveStatus: (report) => ipcRenderer.invoke('livehub:report-player-live-status', report),
  onLiveStatusesSync: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, packet: LiveStatusSyncPacket) => callback(packet);
    ipcRenderer.on('livehub:live-statuses-sync', listener);
    return () => ipcRenderer.removeListener('livehub:live-statuses-sync', listener);
  },
  loadWatchStats: () => ipcRenderer.invoke('livehub:load-watch-stats'),
  saveWatchStats: (stats: WatchStatsStore, options?: WatchStatsSaveOptions) =>
    ipcRenderer.invoke('livehub:save-watch-stats', stats, options),
  getWatchStatsSnapshot: () => ipcRenderer.invoke('livehub:watch-stats-snapshot'),
  reportDesktopWatchSlot: (slotIndex: number, pane: ActiveWatchPanePayload | null) =>
    ipcRenderer.invoke('livehub:watch-stats-report-slot', slotIndex, pane),
  clearDesktopWatchSlotsFrom: (visibleSlotCount: number) =>
    ipcRenderer.invoke('livehub:watch-stats-clear-from', visibleSlotCount),
  removeWatchStreamer: (streamerKey: string, memberKeys?: string[]) =>
    ipcRenderer.invoke('livehub:watch-stats-remove-streamer', streamerKey, memberKeys),
  clearAllWatchStats: () => ipcRenderer.invoke('livehub:watch-stats-clear-all'),
  importWatchStatsStore: (store: WatchStatsStore) =>
    ipcRenderer.invoke('livehub:watch-stats-import', store),
  flushWatchStats: () => ipcRenderer.invoke('livehub:watch-stats-flush'),
  ackBeforeClose: () => ipcRenderer.invoke('livehub:ack-before-close'),
  setAlwaysOnTop: (flag: boolean) => ipcRenderer.invoke('livehub:set-always-on-top', flag),
  setPlayerWindowFullScreen: (flag: boolean) =>
    ipcRenderer.invoke('livehub:set-player-window-fullscreen', flag),
  setMiniMode: (enabled: boolean, slotIndex?: number) =>
    ipcRenderer.invoke('livehub:set-mini-mode', enabled, slotIndex),
  getMiniModeState: () => ipcRenderer.invoke('livehub:get-mini-mode-state'),
  setMiniAlwaysOnTop: (flag: boolean) =>
    ipcRenderer.invoke('livehub:set-mini-always-on-top', flag),
  getWindowVisibility: () => ipcRenderer.invoke('livehub:get-window-visibility'),
  toggleBossHide: () => ipcRenderer.invoke('livehub:toggle-boss-hide'),
  setBossKeyShortcut: (shortcut: string) =>
    ipcRenderer.invoke('livehub:set-boss-key', shortcut),
  getLaunchAtLogin: () => ipcRenderer.invoke('livehub:get-launch-at-login'),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('livehub:set-launch-at-login', enabled),
  openPlatformLogin: (platform: PlatformId) =>
    ipcRenderer.invoke('livehub:open-login', platform),
  getAuthStatus: () => ipcRenderer.invoke('livehub:get-auth-status'),
  clearPlatformCookies: (platform?: PlatformId) =>
    ipcRenderer.invoke('livehub:clear-cookies', platform),
  exportAuthCookies: (platforms?: PlatformId[]) =>
    ipcRenderer.invoke('livehub:export-auth-cookies', platforms),
  importAuthCookies: (platforms?: PlatformId[]) =>
    ipcRenderer.invoke('livehub:import-auth-cookies', platforms),
  getWebviewPreloadPath: () => ipcRenderer.invoke('livehub:get-webview-preload'),
  wakeWebview: (webContentsId: number, width?: number, height?: number) =>
    ipcRenderer.invoke('livehub:wake-webview', webContentsId, width, height),
  onWebviewPointerActivity: (callback: (payload: WebviewPointerActivityPayload) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: WebviewPointerActivityPayload
    ) => {
      callback(payload);
    };
    ipcRenderer.on('livehub:webview-pointer-activity', listener);
    return () => {
      ipcRenderer.removeListener('livehub:webview-pointer-activity', listener);
    };
  },
  registerFreeWebContents: (webContentsId: number) =>
    ipcRenderer.invoke('livehub:register-free-web', webContentsId),
  resolveLiveInput: (rawInput: string, fallbackPlatform?: ChannelPlatform) =>
    ipcRenderer.invoke('livehub:resolve-live-input', rawInput, fallbackPlatform),
  resolveStream: (req: DirectStreamRequest) =>
    ipcRenderer.invoke('livehub:resolve-stream', req),
  checkLiveStatuses: (items: LiveStatusCheckItem[], options?: { maxAgeMs?: number }) =>
    ipcRenderer.invoke('livehub:check-live-statuses', items, options),
  startDanmaku: (
    slotIndex: number,
    platform: PlatformId,
    roomId: string,
    forceReconnect?: boolean
  ) => ipcRenderer.invoke('livehub:start-danmaku', slotIndex, platform, roomId, forceReconnect),
  stopDanmaku: (slotIndex: number) => ipcRenderer.invoke('livehub:stop-danmaku', slotIndex),
  getSuperChatSnapshot: (slotIndex: number) =>
    ipcRenderer.invoke('livehub:get-superchat-snapshot', slotIndex),
  sendDanmaku: (platform: PlatformId, roomId: string, text: string) =>
    ipcRenderer.invoke('livehub:send-danmaku', platform, roomId, text),
  setWindowTheme: (isDark: boolean) => ipcRenderer.invoke('livehub:set-window-theme', isDark),
  copyScreenshot: (dataUrl: string) => ipcRenderer.invoke('livehub:copy-screenshot', dataUrl),
  getDiagnostics: () => ipcRenderer.invoke('livehub:get-diagnostics'),
  clearDiagnostics: () => ipcRenderer.invoke('livehub:clear-diagnostics'),
  getAppInfo: () => ipcRenderer.invoke('livehub:get-app-info'),
  runCoreBenchmark: (iterations?: number) =>
    ipcRenderer.invoke('livehub:run-core-benchmark', iterations),
  checkForUpdates: () => ipcRenderer.invoke('livehub:check-updates'),
  downloadHotUpdate: (options) => ipcRenderer.invoke('livehub:download-hot-update', options),
  applyHotUpdateAndRelaunch: (version) => ipcRenderer.invoke('livehub:apply-hot-update', version),
  rollbackHotUpdate: () => ipcRenderer.invoke('livehub:rollback-hot-update'),
  confirmHotUpdateHealthy: () => ipcRenderer.invoke('livehub:confirm-hot-update-healthy'),
  onMenuCheckUpdates: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('livehub:menu-check-updates', listener);
    return () => ipcRenderer.removeListener('livehub:menu-check-updates', listener);
  },
  downloadUpdate: (url: string, fileName: string, options?: UpdateDownloadOptions) =>
    ipcRenderer.invoke('livehub:download-update', url, fileName, options),
  cancelUpdateDownload: () => ipcRenderer.invoke('livehub:cancel-update-download'),
  installDownloadedUpdate: (filePath: string) =>
    ipcRenderer.invoke('livehub:install-downloaded-update', filePath),
  openExternalUrl: (url: string) => ipcRenderer.invoke('livehub:open-external-url', url),
  openReleasePage: () => ipcRenderer.invoke('livehub:open-release-page'),
  getCastStatus: () => ipcRenderer.invoke('livehub:cast-get-status'),
  updateCastConfig: (patch: CastConfigPatch, desktopState?: PersistedState) =>
    ipcRenderer.invoke('livehub:cast-update-config', patch, desktopState),
  refreshRemotePairingQr: () => ipcRenderer.invoke('livehub:cast-refresh-remote-qr'),
  refreshPadPairingQr: () => ipcRenderer.invoke('livehub:cast-refresh-pad-qr'),
  respondCastPairing: (requestId: string, approve: boolean) =>
    ipcRenderer.invoke('livehub:cast-respond-pairing', requestId, approve),
  revokeCastDevice: (deviceId: string) =>
    ipcRenderer.invoke('livehub:cast-revoke-device', deviceId),
  stopAllCasting: () => ipcRenderer.invoke('livehub:cast-stop-all'),
  onBossKeyTriggered: (callback: (hidden: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, hidden: boolean) => {
      callback(hidden);
    };
    ipcRenderer.on('livehub:boss-toggled', listener);
    return () => {
      ipcRenderer.removeListener('livehub:boss-toggled', listener);
    };
  },
  onWindowVisibilityChanged: (
    callback: (payload: { hidden: boolean; bossHidden: boolean }) => void
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { hidden: boolean; bossHidden: boolean }
    ) => {
      callback(payload);
    };
    ipcRenderer.on('livehub:window-visibility', listener);
    return () => {
      ipcRenderer.removeListener('livehub:window-visibility', listener);
    };
  },
  onAuthStatusChanged: (
    callback: (payload: { status: AuthStatusMap; changedPlatform?: PlatformId }) => void
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { status: AuthStatusMap; changedPlatform?: PlatformId }
    ) => {
      callback(payload);
    };
    ipcRenderer.on('livehub:auth-changed', listener);
    return () => {
      ipcRenderer.removeListener('livehub:auth-changed', listener);
    };
  },
  onDanmakuBatch: (callback: (batch: DanmakuMessage[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, batch: DanmakuMessage[]) => {
      callback(batch);
    };
    ipcRenderer.on('livehub:danmaku-batch', listener);
    return () => {
      ipcRenderer.removeListener('livehub:danmaku-batch', listener);
    };
  },
  onSuperChatEvent: (callback: (ev: SuperChatEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, ev: SuperChatEvent) => {
      callback(ev);
    };
    ipcRenderer.on('livehub:superchat-event', listener);
    return () => {
      ipcRenderer.removeListener('livehub:superchat-event', listener);
    };
  },
  onDanmakuStatus: (callback: (ev: DanmakuStatusEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, ev: DanmakuStatusEvent) => {
      callback(ev);
    };
    ipcRenderer.on('livehub:danmaku-status', listener);
    return () => {
      ipcRenderer.removeListener('livehub:danmaku-status', listener);
    };
  },
  onDiagnosticLog: (callback: (entry: DiagnosticLogEntry) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, entry: DiagnosticLogEntry) => {
      callback(entry);
    };
    ipcRenderer.on('livehub:diagnostic-log', listener);
    return () => {
      ipcRenderer.removeListener('livehub:diagnostic-log', listener);
    };
  },
  onTrayAction: (callback: (action: TrayAction) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: TrayAction) => {
      callback(action);
    };
    ipcRenderer.on('livehub:tray-action', listener);
    return () => {
      ipcRenderer.removeListener('livehub:tray-action', listener);
    };
  },
  onBeforeWindowClose: (callback: () => void) => {
    const listener = () => {
      callback();
    };
    ipcRenderer.on('livehub:before-close', listener);
    return () => {
      ipcRenderer.removeListener('livehub:before-close', listener);
    };
  },
  onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, isFullScreen: boolean) => {
      callback(isFullScreen);
    };
    ipcRenderer.on('livehub:fullscreen-changed', listener);
    return () => {
      ipcRenderer.removeListener('livehub:fullscreen-changed', listener);
    };
  },
  onMiniModeChanged: (callback: (state: MiniWindowState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: MiniWindowState) => {
      callback(state);
    };
    ipcRenderer.on('livehub:mini-mode-changed', listener);
    return () => {
      ipcRenderer.removeListener('livehub:mini-mode-changed', listener);
    };
  },
  onUpdateDownloadProgress: (callback: (progress: UpdateDownloadProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: UpdateDownloadProgress) => {
      callback(progress);
    };
    ipcRenderer.on('livehub:update-download-progress', listener);
    return () => {
      ipcRenderer.removeListener('livehub:update-download-progress', listener);
    };
  },
  onWatchStatsUpdated: (callback: (snapshot: WatchStatsUpdate) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: WatchStatsUpdate) => {
      callback(snapshot);
    };
    ipcRenderer.on('livehub:watch-stats-updated', listener);
    return () => {
      ipcRenderer.removeListener('livehub:watch-stats-updated', listener);
    };
  },
  onCastStatusChanged: (callback: (status: CastServerStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: CastServerStatus) => {
      callback(status);
    };
    ipcRenderer.on('livehub:cast-status', listener);
    return () => {
      ipcRenderer.removeListener('livehub:cast-status', listener);
    };
  },
  onCastRemoteCommand: (
    callback: (cmd: CastRemoteControlCommand, authoritativeState?: PersistedState) => void
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      cmd: CastRemoteControlCommand,
      authoritativeState?: PersistedState
    ) => {
      callback(cmd, authoritativeState);
    };
    ipcRenderer.on('livehub:cast-remote-cmd', listener);
    return () => {
      ipcRenderer.removeListener('livehub:cast-remote-cmd', listener);
    };
  },
};

contextBridge.exposeInMainWorld('livehub', api);

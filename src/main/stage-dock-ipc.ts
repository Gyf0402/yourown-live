import { BrowserWindow, type IpcMain, screen, type NativeImage } from 'electron';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveParsedPlaybackTarget } from '../shared/playback-target';
import { isLivePlatform } from '../shared/platforms';
import { getStreamerWatchKey } from '../shared/watch-stats';
import {
  isValidStageCommandEnvelope,
  isValidStageDockDropTarget,
  isValidStageDockWindowCommand,
  type StageCommandEnvelope,
  type StageCommandResult,
  type StageDisplayInfo,
  type StageDockLibrarySnapshot,
  type StageDockLiveStatusPatch,
  type StageDockPreviewStreamRequest,
  type StageDockSnapshot,
  type StageDockWindowStateInfo,
} from '../shared/stage-dock-protocol';
import { findDisplayContainingRect, type StageDisplayDescriptor } from '../shared/stage-dock-bounds';
import { sanitizeStageDockWindowPreferences } from '../shared/stage-dock-settings';
import type {
  ActiveWatchPanePayload,
  ChannelPlatform,
  DirectStreamRequest,
  DirectStreamResult,
  LiveStatusSyncPacket,
  PersistedState,
  PlatformId,
  StageDockWindowPreferences,
} from '../shared/types';
import type { IpcAuthorization } from './ipc-authorization';
import { StageDockWindowController, type StageDockWindowHandle } from './stage-dock-window-controller';
import { StageDragSessionManager } from './stage-drag-session';
import { StagePlaybackCoordinator } from './stage-playback-coordinator';
import {
  StreamResolutionCancelledError,
  StreamResolutionPriority,
  StreamResolutionScheduler,
} from './stream-resolution-scheduler';

export interface StageDockMainDeps {
  isMac: boolean;
  getMainWindow: () => BrowserWindow | null;
  focusMainWindow: () => void;
  getDevServerUrl: () => string | undefined;
  getWindowIcon: () => NativeImage;
  getIsDarkTheme: () => boolean;
  applyWindowChrome: (win: BrowserWindow, mode: 'normal' | 'mini' | 'stage-dock', isDark: boolean) => void;
  getAuthoritativeState: () => PersistedState | null;
  resolveDirectStreamRaw: (req: DirectStreamRequest, signal: AbortSignal) => Promise<DirectStreamResult>;
  registerStreamHost: (rawUrl: string | undefined, referer: string | undefined) => void;
  updateWatchStatsSlot: (slotIndex: number, payload: ActiveWatchPanePayload | null) => void;
  recordDiagnostic: (level: 'info' | 'warn' | 'error', source: 'window' | 'stream', message: string) => void;
}

interface PendingCommandEntry {
  resolve: (result: StageCommandResult) => void;
  timer: NodeJS.Timeout;
}

function toDisplayDescriptor(d: Electron.Display): StageDisplayDescriptor {
  return {
    id: d.id,
    bounds: { ...d.bounds },
    workArea: { ...d.workArea },
    scaleFactor: d.scaleFactor,
    label: d.label,
  };
}

function wrapBrowserWindow(win: BrowserWindow): StageDockWindowHandle {
  return {
    isDestroyed: () => win.isDestroyed(),
    isVisible: () => !win.isDestroyed() && win.isVisible(),
    isMinimized: () => !win.isDestroyed() && win.isMinimized(),
    isMaximized: () => !win.isDestroyed() && win.isMaximized(),
    isFullScreen: () => !win.isDestroyed() && win.isFullScreen(),
    getBounds: () => win.getBounds(),
    setBounds: (b) => {
      if (!win.isDestroyed()) win.setBounds(b, false);
    },
    maximize: () => {
      if (!win.isDestroyed()) win.maximize();
    },
    unmaximize: () => {
      if (!win.isDestroyed()) win.unmaximize();
    },
    setFullScreen: (flag) => {
      if (!win.isDestroyed()) win.setFullScreen(flag);
    },
    setAlwaysOnTop: (flag) => {
      if (!win.isDestroyed()) win.setAlwaysOnTop(flag, 'floating');
    },
    setAudioMuted: (muted) => {
      if (!win.isDestroyed()) win.webContents.setAudioMuted(muted);
    },
    show: () => {
      if (!win.isDestroyed()) win.show();
    },
    showInactive: () => {
      if (!win.isDestroyed()) win.showInactive();
    },
    hide: () => {
      if (!win.isDestroyed()) win.hide();
    },
    focus: () => {
      if (!win.isDestroyed()) win.focus();
    },
    destroy: () => {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}

export class StageDockMainService {
  private dockBrowserWindow: BrowserWindow | null = null;
  private activeSessionId = '';
  private lastSnapshotSequence = -1;
  private latestSnapshot: StageDockSnapshot | null = null;
  private latestLibrary: StageDockLibrarySnapshot | null = null;
  private latestLiveStatuses: StageDockLiveStatusPatch | null = null;
  private pendingCommands = new Map<string, PendingCommandEntry>();

  public readonly playbackCoordinator: StagePlaybackCoordinator;
  public readonly streamScheduler: StreamResolutionScheduler;
  public readonly dragSessionManager: StageDragSessionManager;
  public readonly windowController: StageDockWindowController;

  constructor(private readonly deps: StageDockMainDeps) {
    this.streamScheduler = new StreamResolutionScheduler({
      executor: (req, signal) => deps.resolveDirectStreamRaw(req, signal),
      maxDesktopConcurrency: 4,
      maxDockConcurrency: 3,
      maxPerPlatformConcurrency: 2,
      perPlatformStaggerMs: 120,
      rateLimitBackoffMs: 1500,
    });

    this.playbackCoordinator = new StagePlaybackCoordinator({
      revokeTimeoutMs: 1500,
      onRevokeLeases: (owner, leaseIds, reason) => {
        if (owner === 'dock') {
          if (this.dockBrowserWindow && !this.dockBrowserWindow.isDestroyed()) {
            this.dockBrowserWindow.webContents.send('stage-dock:revoke-leases', { leaseIds, reason });
          } else {
            for (const id of leaseIds) this.playbackCoordinator.releaseLease(id, 'dock');
          }
        } else {
          const mainWin = this.deps.getMainWindow();
          if (mainWin && !mainWin.isDestroyed()) {
            mainWin.webContents.send('livehub:stage-multiscreen-revoke-leases', { leaseIds, reason });
          } else {
            for (const id of leaseIds) this.playbackCoordinator.releaseLease(id, 'main');
          }
        }
      },
      onOwnerUnresponsive: async (owner, timedOutLeases) => {
        this.deps.recordDiagnostic(
          'warn',
          'window',
          `播放租约撤销超时（${owner}，${timedOutLeases.length} 路），触发安全恢复`
        );
        if (owner === 'dock') {
          return this.windowController.forceDestroyForUnresponsiveRecovery();
        }
        return false;
      },
      onWatchStatsSlotUpdate: (slotIndex, payload) => {
        this.deps.updateWatchStatsSlot(slotIndex, payload);
      },
    });

    this.dragSessionManager = new StageDragSessionManager({
      dragEndGraceMs: 350,
      hardTtlMs: 30_000,
      onBroadcastEvent: (ev) => {
        if (this.dockBrowserWindow && !this.dockBrowserWindow.isDestroyed()) {
          this.dockBrowserWindow.webContents.send('stage-dock:drag-session', ev);
        }
      },
    });

    this.windowController = new StageDockWindowController({
      createWindow: async (opts) => {
        const isDark = this.deps.getIsDarkTheme();
        const win = new BrowserWindow({
          x: opts.bounds.x,
          y: opts.bounds.y,
          width: opts.bounds.width,
          height: opts.bounds.height,
          minWidth: 640,
          minHeight: 420,
          title: 'YourOwn Live — 副屏导播监看台',
          icon: this.deps.getWindowIcon(),
          backgroundColor: isDark ? '#0c0c0f' : '#f3f3f6',
          titleBarStyle: 'hidden',
          ...(this.deps.isMac
            ? { trafficLightPosition: { x: 14, y: 15 } }
            : {
                titleBarOverlay: {
                  color: '#00000000',
                  symbolColor: isDark ? '#ececef' : '#18181b',
                  height: 44,
                },
              }),
          show: false,
          alwaysOnTop: opts.alwaysOnTop,
          webPreferences: {
            preload: path.join(__dirname, 'stage-dock-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webviewTag: false,
            backgroundThrottling: false,
          },
        });

        this.dockBrowserWindow = win;

        win.on('close', (event) => {
          event.preventDefault();
          opts.onUserClose();
        });
        win.on('closed', () => {
          if (this.dockBrowserWindow === win) {
            this.dockBrowserWindow = null;
          }
          this.dragSessionManager.cancelSession();
          this.streamScheduler.cancelByTag('dock:all');
          void this.playbackCoordinator.revokeAllForOwner('dock', 'dock-closed', { immediateForce: true });
        });
        win.on('resize', () => opts.onBoundsChanged());
        win.on('move', () => opts.onBoundsChanged());
        win.on('maximize', () => opts.onBoundsChanged());
        win.on('unmaximize', () => opts.onBoundsChanged());
        win.on('minimize', () => opts.onVisibilityChanged?.(true, false));
        win.on('restore', () => opts.onVisibilityChanged?.(false, win.isVisible()));
        // Read live `win.isVisible()` inside `hide`/`show` so an async macOS AppKit `hide` event
        // delivered after a subsequent `win.show()` can never falsely mark the visible dock hidden!
        win.on('hide', () => opts.onVisibilityChanged?.(win.isMinimized(), win.isVisible()));
        win.on('show', () => opts.onVisibilityChanged?.(win.isMinimized(), win.isVisible()));
        win.on('enter-full-screen', () => opts.onFullScreenChanged(true));
        win.on('leave-full-screen', () => opts.onFullScreenChanged(false));
        const devUrl = this.deps.getDevServerUrl();
        const targetUrl = devUrl
          ? new URL('stage-dock.html', devUrl.endsWith('/') ? devUrl : `${devUrl}/`).toString()
          : pathToFileURL(path.join(__dirname, '../../dist/stage-dock.html')).href;
        const expectedNorm = targetUrl.split('#')[0].split('?')[0];
        const blockUntrustedNav = (event: Electron.Event, navUrl: string) => {
          const navNorm = String(navUrl || '').split('#')[0].split('?')[0];
          if (navNorm !== expectedNorm) {
            event.preventDefault();
          }
        };
        win.webContents.on('will-navigate', blockUntrustedNav);
        win.webContents.on('will-redirect', blockUntrustedNav);
        win.webContents.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
          if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
            this.streamScheduler.cancelByTag('dock:all');
            opts.onDidStartNavigation();
          }
        });
        win.webContents.on('did-navigate', () => {
          opts.onDidNavigate?.();
        });
        win.webContents.on('did-fail-load', (_event, code, desc, _url, isMainFrame) => {
          if (isMainFrame && code !== -3) {
            this.deps.recordDiagnostic('error', 'window', `副屏导播窗加载中断：${desc} (${code})`);
            opts.onLoadFailed?.(`${desc} (${code})`);
          }
        });
        win.webContents.on('render-process-gone', (_event, details) => {
          this.streamScheduler.cancelByTag('dock:all');
          this.dragSessionManager.cancelSession();
          opts.onRenderProcessGone(details?.reason || 'crashed');
        });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

        void win.loadURL(targetUrl).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.deps.recordDiagnostic('error', 'window', `副屏导播窗加载失败：${msg}`);
          opts.onLoadFailed?.(msg);
        });

        return wrapBrowserWindow(win);
      },
      getDisplays: () => (screen ? screen.getAllDisplays().map(toDisplayDescriptor) : []),
      getPrimaryDisplayId: () => (screen ? screen.getPrimaryDisplay().id : undefined),
      getMainWindowBounds: () => {
        const mw = this.deps.getMainWindow();
        return mw && !mw.isDestroyed() ? mw.getBounds() : undefined;
      },
      focusMainWindow: () => this.deps.focusMainWindow(),
      onRevokeDockLeases: async (reason, immediateForce, acquiredBefore) => {
        this.streamScheduler.cancelByTag('dock:all');
        await this.playbackCoordinator.revokeAllForOwner('dock', reason, {
          immediateForce: Boolean(immediateForce),
          ...(typeof acquiredBefore === 'number' ? { acquiredBefore } : {}),
        });
      },
      onUserClosedDock: () => {
        this.dragSessionManager.cancelSession();
        const mainWin = this.deps.getMainWindow();
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('livehub:stage-multiscreen-user-closed');
        }
      },
      onDockPreferencesChanged: (prefs) => {
        const mainWin = this.deps.getMainWindow();
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('livehub:stage-multiscreen-window-prefs', prefs);
        }
      },
      onStateChanged: (info) => {
        void this.playbackCoordinator.updateGlobalState({ dockVisible: info.visible });
        this.broadcastWindowState(info);
      },
      onCrashFallback: (reason, willAutoRecover) => {
        this.deps.recordDiagnostic(
          'error',
          'window',
          `副屏导播窗渲染进程崩溃（${reason}），已释放副屏播放租约并通知主窗回退`
        );
        const mainWin = this.deps.getMainWindow();
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('livehub:stage-multiscreen-crash-fallback', {
            reason,
            willAutoRecover,
          });
        }
      },
    });
  }

  public getDockBrowserWindow(): BrowserWindow | null {
    return this.dockBrowserWindow && !this.dockBrowserWindow.isDestroyed()
      ? this.dockBrowserWindow
      : null;
  }

  public registerIpcHandlers(ipcMain: IpcMain, auth: IpcAuthorization): void {
    // --- Main Window IPCs ---
    ipcMain.handle(
      'livehub:stage-multiscreen-sync-context',
      async (
        event,
        ctx: {
          enabled?: boolean;
          stageActive?: boolean;
          mainReady?: boolean;
          sessionId?: string;
          savedWindowPrefs?: StageDockWindowPreferences;
        }
      ) => {
        auth.assertMainWindowFrame(event, 'stage-multiscreen-sync-context');
        if (ctx && typeof ctx.sessionId === 'string' && ctx.sessionId.trim()) {
          const nextSession = ctx.sessionId.trim();
          if (nextSession !== this.activeSessionId) {
            this.activeSessionId = nextSession;
            this.lastSnapshotSequence = -1;
            this.latestSnapshot = null;
            this.dragSessionManager.cancelSession();
          }
        }
        if (ctx?.savedWindowPrefs) {
          const cleanPrefs = sanitizeStageDockWindowPreferences(ctx.savedWindowPrefs);
          if (cleanPrefs) {
            this.windowController.setSavedPreferences(cleanPrefs);
          }
        }
        await this.windowController.updateContext({
          ...(typeof ctx?.enabled === 'boolean' ? { enabled: ctx.enabled } : {}),
          ...(typeof ctx?.stageActive === 'boolean' ? { stageActive: ctx.stageActive } : {}),
          ...(typeof ctx?.mainReady === 'boolean' ? { mainReady: ctx.mainReady } : {}),
        });
        return this.windowController.getStateInfo();
      }
    );

    ipcMain.handle('livehub:stage-multiscreen-push-snapshot', (event, snapshot: StageDockSnapshot) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-push-snapshot');
      if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.sessionId !== 'string') return;
      if (snapshot.sessionId !== this.activeSessionId) {
        this.activeSessionId = snapshot.sessionId;
        this.lastSnapshotSequence = -1;
      }
      if (typeof snapshot.sequence === 'number' && snapshot.sequence < this.lastSnapshotSequence) {
        return;
      }
      this.lastSnapshotSequence = snapshot.sequence;
      this.latestSnapshot = snapshot;
      // Do NOT overwrite playbackCoordinator.castSuspendedSlotIndex from renderer snapshots:
      // Main-process CastServer (via onCastSuspendedSlotChanged) is the sole authoritative source.
      const dock = this.getDockBrowserWindow();
      if (dock) {
        dock.webContents.send('stage-dock:snapshot', snapshot);
      }
    });

    ipcMain.handle('livehub:stage-multiscreen-push-library', (event, library: StageDockLibrarySnapshot) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-push-library');
      if (!library || typeof library !== 'object') return;
      this.latestLibrary = library;
      const dock = this.getDockBrowserWindow();
      if (dock) {
        dock.webContents.send('stage-dock:library', library);
      }
    });

    ipcMain.handle(
      'livehub:stage-multiscreen-command-result',
      (event, commandId: string, result: StageCommandResult) => {
        auth.assertMainWindowFrame(event, 'stage-multiscreen-command-result');
        const pending = this.pendingCommands.get(commandId);
        if (!pending) return;
        this.pendingCommands.delete(commandId);
        clearTimeout(pending.timer);
        pending.resolve(result ?? { ok: false, error: '无效响应' });
      }
    );

    ipcMain.handle('livehub:stage-multiscreen-focus-dock', async (event) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-focus-dock');
      await this.windowController.focusDock();
    });

    ipcMain.handle('livehub:stage-multiscreen-get-state', (event) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-get-state');
      return this.windowController.getStateInfo();
    });

    ipcMain.handle(
      'livehub:stage-multiscreen-acquire-lease',
      async (
        event,
        req: { slotIndex: number; roomKey: string; bindingGeneration: number; sessionId: string }
      ) => {
        auth.assertMainWindowFrame(event, 'stage-multiscreen-acquire-lease');
        if (!req || typeof req !== 'object') return { ok: false, reason: 'invalid-request' };
        const res = await this.playbackCoordinator.acquireLease({
          owner: 'main',
          slotIndex: req.slotIndex,
          roomKey: req.roomKey,
          bindingGeneration: req.bindingGeneration,
          sessionId: req.sessionId,
        });
        return res.ok ? { ok: true, leaseId: res.lease.leaseId } : { ok: false, reason: res.reason };
      }
    );

    ipcMain.handle('livehub:stage-multiscreen-release-lease', (event, leaseId: string) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-release-lease');
      if (typeof leaseId === 'string') {
        this.playbackCoordinator.releaseLease(leaseId, 'main');
      }
    });

    ipcMain.handle(
      'livehub:stage-multiscreen-start-drag',
      (
        event,
        payload: {
          dragId: string;
          channelId: string;
          displayName: string;
          platform: ChannelPlatform;
          sourceSessionId: string;
        }
      ) => {
        auth.assertMainWindowFrame(event, 'stage-multiscreen-start-drag');
        if (!payload || typeof payload !== 'object') return false;
        return this.dragSessionManager.startSession(payload);
      }
    );

    ipcMain.handle('livehub:stage-multiscreen-end-drag', (event, dragId?: string) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-end-drag');
      this.dragSessionManager.markSourceDragEnded(typeof dragId === 'string' ? dragId : undefined);
    });

    ipcMain.handle('livehub:stage-multiscreen-cancel-drag', (event, dragId?: string) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-cancel-drag');
      this.dragSessionManager.cancelSession(typeof dragId === 'string' ? dragId : undefined);
    });

    ipcMain.handle('livehub:stage-multiscreen-diagnostics', (event) => {
      auth.assertMainWindowFrame(event, 'stage-multiscreen-diagnostics');
      return {
        ...this.playbackCoordinator.getDiagnostics(),
        ...this.streamScheduler.getDiagnostics(),
      };
    });

    // --- StageDock Window IPCs (strictly minimal privilege) ---
    ipcMain.handle('stage-dock:ready', (event) => {
      auth.assertStageDockFrame(event, 'stage-dock:ready');
      this.windowController.markDockReady();
      const dock = this.getDockBrowserWindow();
      if (dock) {
        this.deps.applyWindowChrome(dock, 'stage-dock', this.deps.getIsDarkTheme());
      }
      return {
        snapshot: this.latestSnapshot,
        library: this.latestLibrary,
        liveStatuses: this.latestLiveStatuses,
        windowState: this.windowController.getStateInfo(),
      };
    });

    ipcMain.handle('stage-dock:dispatch', async (event, envelope: unknown): Promise<StageCommandResult> => {
      auth.assertStageDockFrame(event, 'stage-dock:dispatch');
      if (!isValidStageCommandEnvelope(envelope)) {
        return { ok: false, error: '无效的导播命令格式' };
      }
      // `drop-channel` MUST only originate from `stage-dock:commit-drop` after consuming a valid drag session
      if (envelope.command.type === 'drop-channel') {
        return { ok: false, error: '跨窗拖拽必须通过有效拖拽会话提交' };
      }
      const res = await this.forwardCommandToMain(envelope);
      if (envelope.command.type === 'disable-multiscreen') {
        setImmediate(() => {
          void this.windowController.updateContext({ enabled: false });
        });
      }
      return res;
    });

    ipcMain.handle(
      'stage-dock:acquire-lease',
      async (
        event,
        req: { slotIndex: number; roomKey: string; bindingGeneration: number; sessionId: string }
      ) => {
        auth.assertStageDockFrame(event, 'stage-dock:acquire-lease');
        if (!req || typeof req !== 'object' || !this.activeSessionId || req.sessionId !== this.activeSessionId) {
          return { ok: false, reason: 'session-mismatch' };
        }
        const snap = this.latestSnapshot;
        if (
          !snap ||
          snap.layout !== 'stage' ||
          snap.sessionId !== this.activeSessionId ||
          req.slotIndex === snap.mainSlotIndex ||
          !snap.dockOrder.includes(req.slotIndex)
        ) {
          return { ok: false, reason: 'not-dock-slot' };
        }
        const snapSlot = snap.slots.find((s) => s.slotIndex === req.slotIndex);
        if (
          !snapSlot ||
          !snapSlot.directEligible ||
          snapSlot.paused ||
          snapSlot.castSuspended ||
          snapSlot.bindingGeneration !== req.bindingGeneration ||
          !snapSlot.platform ||
          !isLivePlatform(snapSlot.platform) ||
          !snapSlot.roomId
        ) {
          return { ok: false, reason: 'binding-mismatch' };
        }
        const expectedRoomKey = getStreamerWatchKey(snapSlot.platform, snapSlot.roomId);
        if (typeof req.roomKey !== 'string' || req.roomKey.trim().toLowerCase() !== expectedRoomKey) {
          return { ok: false, reason: 'room-mismatch' };
        }
        const res = await this.playbackCoordinator.acquireLease({
          owner: 'dock',
          slotIndex: req.slotIndex,
          roomKey: expectedRoomKey,
          bindingGeneration: snapSlot.bindingGeneration,
          sessionId: this.activeSessionId,
        });
        return res.ok ? { ok: true, leaseId: res.lease.leaseId } : { ok: false, reason: res.reason };
      }
    );

    ipcMain.handle('stage-dock:release-lease', (event, leaseId: string) => {
      auth.assertStageDockFrame(event, 'stage-dock:release-lease');
      if (typeof leaseId === 'string') {
        this.playbackCoordinator.releaseLease(leaseId, 'dock');
      }
    });

    ipcMain.handle(
      'stage-dock:request-preview-stream',
      async (event, req: StageDockPreviewStreamRequest): Promise<DirectStreamResult> => {
        auth.assertStageDockFrame(event, 'stage-dock:request-preview-stream');
        const fail = (error: string, platform: PlatformId = 'huya', roomId = ''): DirectStreamResult => ({
          ok: false,
          platform,
          roomId,
          status: 'error',
          referer: '',
          qualities: [],
          lines: [],
          error,
        });
        if (!req || typeof req !== 'object' || typeof req.leaseId !== 'string') {
          return fail('无效的预览流请求');
        }
        const lease = this.playbackCoordinator.getLease(req.leaseId);
        if (!lease || lease.state !== 'active' || lease.owner !== 'dock' || lease.slotIndex !== req.slotIndex) {
          return fail('预览播放租约已失效');
        }
        const snap = this.latestSnapshot;
        if (
          !snap ||
          snap.layout !== 'stage' ||
          snap.sessionId !== lease.sessionId ||
          req.slotIndex === snap.mainSlotIndex ||
          !snap.dockOrder.includes(req.slotIndex)
        ) {
          return fail('该槽位当前不属于副屏预览范围');
        }
        const snapSlot = snap.slots.find((s) => s.slotIndex === req.slotIndex);
        if (
          !snapSlot ||
          !snapSlot.directEligible ||
          snapSlot.paused ||
          snapSlot.castSuspended ||
          snapSlot.bindingGeneration !== lease.bindingGeneration ||
          !snapSlot.platform ||
          !isLivePlatform(snapSlot.platform) ||
          !snapSlot.roomId
        ) {
          return fail('槽位绑定已变更');
        }
        const resolvedPlatform: PlatformId = snapSlot.platform;
        const resolvedRoomId: string = snapSlot.roomId;
        const expectedKey = getStreamerWatchKey(resolvedPlatform, resolvedRoomId);
        if (expectedKey !== lease.roomKey) {
          return fail('槽位房间绑定不匹配');
        }

        // For Xiaohongshu, resolve signed `roomUrl` server-side from authoritative state/channels,
        // ALWAYS prioritizing candidates carrying a fresh `xsec_token` over unsigned room URLs.
        let resolvedSignedRoomUrl: string | undefined;
        if (resolvedPlatform === 'xiaohongshu') {
          const state = this.deps.getAuthoritativeState();
          const candidates: Array<{ url: string; priority: number }> = [];
          const hasToken = (u: string): boolean => /[?&]xsec_token=[^&]+/i.test(u);
          const addCandidate = (url: string | null | undefined, basePriority: number) => {
            if (!url) return;
            const parsed = resolveParsedPlaybackTarget(url, 'xiaohongshu');
            if (!parsed || parsed.roomKey !== expectedKey) return;
            candidates.push({ url, priority: basePriority + (hasToken(url) ? 100 : 0) });
          };
          if (snapSlot.channelId && state?.channels) {
            const byId = state.channels.find((c) => c.id === snapSlot.channelId);
            addCandidate(byId?.url, 30);
          }
          const authPane = state?.settings.panes[req.slotIndex];
          addCandidate(authPane?.url, 20);
          if (state?.channels) {
            for (const ch of state.channels) {
              if (ch.platform === 'xiaohongshu') addCandidate(ch.url, 15);
            }
          }
          if (state?.settings.panes) {
            for (const p of state.settings.panes) {
              if (p.platform === 'xiaohongshu') addCandidate(p.url, 10);
            }
          }
          candidates.sort((a, b) => b.priority - a.priority);
          resolvedSignedRoomUrl = candidates[0]?.url;
        }

        const isBindingStillValid = (): boolean => {
          const curLease = this.playbackCoordinator.getLease(req.leaseId);
          if (!curLease || curLease.state !== 'active' || curLease.owner !== 'dock') return false;
          const curSnap = this.latestSnapshot;
          if (
            !curSnap ||
            curSnap.layout !== 'stage' ||
            curSnap.sessionId !== curLease.sessionId ||
            !curSnap.dockOrder.includes(req.slotIndex)
          ) {
            return false;
          }
          const curSlot = curSnap.slots.find((s) => s.slotIndex === req.slotIndex);
          return Boolean(
            curSlot &&
              curSlot.directEligible &&
              !curSlot.paused &&
              !curSlot.castSuspended &&
              curSlot.bindingGeneration === curLease.bindingGeneration &&
              curSlot.platform === resolvedPlatform &&
              curSlot.roomId === resolvedRoomId
          );
        };

        const priority =
          req.priority === 'manual'
            ? StreamResolutionPriority.MANUAL_PREVIEW
            : req.priority === 'hover'
              ? StreamResolutionPriority.HOVER
              : StreamResolutionPriority.PAGE_AUTO;
        const tags = ['dock:all', `dock:slot:${req.slotIndex}`];
        if (typeof req.pageTag === 'string' && req.pageTag.trim()) {
          tags.push(req.pageTag.trim());
        }

        try {
          const result = await this.streamScheduler.schedule(
            {
              platform: resolvedPlatform,
              roomId: resolvedRoomId,
              ...(resolvedPlatform === 'xiaohongshu' && resolvedSignedRoomUrl
                ? { roomUrl: resolvedSignedRoomUrl }
                : {}),
              ...(req.previewHeight === 480 || req.previewHeight === 720
                ? { previewHeight: req.previewHeight }
                : {}),
              autoHighestQuality: false,
              supportsHevc: Boolean(req.supportsHevc),
              supportedCodecs: req.supportedCodecs,
              supportedContainers: req.supportedContainers,
              enforcePublicStreamProbe: true,
            },
            {
              lane: 'dock',
              priority,
              tags,
              isStillValid: isBindingStillValid,
            }
          );
          if (!isBindingStillValid()) {
            return fail('PREVIEW_CANCELLED', resolvedPlatform, resolvedRoomId);
          }
          if (result.ok) {
            // Re-arbitrate canonical room identity (Bilibili/Douyu/Huya short roomId -> canonicalRoomId,
            // and Xiaohongshu hostId) before returning any playable stream URL!
            const canonicalRoom = result.canonicalRoomId || result.roomId;
            const canonicalId = result.hostId
              ? `${result.platform}:host:${result.hostId}`
              : getStreamerWatchKey(result.platform, canonicalRoom);
            const bound = await this.playbackCoordinator.bindCanonicalRoom(req.leaseId, canonicalId);
            if (!bound.ok) {
              return fail('PREVIEW_CANCELLED', resolvedPlatform, resolvedRoomId);
            }
            if (!isBindingStillValid()) {
              return fail('PREVIEW_CANCELLED', resolvedPlatform, resolvedRoomId);
            }
            this.deps.registerStreamHost(result.flvUrl, result.referer);
            this.deps.registerStreamHost(result.flvFallbackUrl, result.referer);
            this.deps.registerStreamHost(result.hlsUrl, result.referer);
          }
          return result;
        } catch (err) {
          if (err instanceof StreamResolutionCancelledError) {
            return fail('PREVIEW_CANCELLED', resolvedPlatform, resolvedRoomId);
          }
          return fail(
            err instanceof Error ? err.message : '预览流解析失败',
            resolvedPlatform,
            resolvedRoomId
          );
        }
      }
    );

    ipcMain.handle('stage-dock:cancel-preview-tag', (event, tag: string) => {
      auth.assertStageDockFrame(event, 'stage-dock:cancel-preview-tag');
      if (typeof tag === 'string' && tag.startsWith('dock:')) {
        this.streamScheduler.cancelByTag(tag);
      }
    });

    ipcMain.handle(
      'stage-dock:report-watch-stats',
      (event, leaseId: string, slotIndex: number, payload: ActiveWatchPanePayload | null) => {
        auth.assertStageDockFrame(event, 'stage-dock:report-watch-stats');
        if (typeof leaseId !== 'string' || !Number.isInteger(slotIndex)) return;
        if (payload === null) {
          this.playbackCoordinator.reportWatchStats('dock', leaseId, slotIndex, null);
          return;
        }
        // Construct authoritative identity strictly from trusted snapshot + active dock lease
        // so a compromised StageDock renderer cannot forge arbitrary platform/roomId watch stats!
        const lease = this.playbackCoordinator.getLease(leaseId);
        const snap = this.latestSnapshot;
        if (
          !lease ||
          lease.state !== 'active' ||
          lease.owner !== 'dock' ||
          lease.slotIndex !== slotIndex ||
          !snap ||
          snap.layout !== 'stage' ||
          snap.sessionId !== lease.sessionId ||
          !snap.dockOrder.includes(slotIndex)
        ) {
          return;
        }
        const snapSlot = snap.slots.find((s) => s.slotIndex === slotIndex);
        if (
          !snapSlot ||
          !snapSlot.platform ||
          !isLivePlatform(snapSlot.platform) ||
          !snapSlot.roomId ||
          snapSlot.bindingGeneration !== lease.bindingGeneration
        ) {
          return;
        }
        const safePayload: ActiveWatchPanePayload = {
          slotIndex,
          platform: snapSlot.platform,
          roomId: snapSlot.roomId,
          ...(typeof payload.hostId === 'string' && payload.hostId.trim() ? { hostId: payload.hostId.trim() } : {}),
          channelId: snapSlot.channelId,
          displayName: typeof payload.displayName === 'string' && payload.displayName.trim()
            ? payload.displayName.trim()
            : snapSlot.title,
          ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
          ...(typeof payload.category === 'string' ? { category: payload.category } : {}),
          unmuted: !snapSlot.effectiveMuted,
          solo: false,
        };
        this.playbackCoordinator.reportWatchStats('dock', leaseId, slotIndex, safePayload);
      }
    );

    ipcMain.handle(
      'stage-dock:commit-drop',
      async (
        event,
        payload: {
          dragId?: string;
          target?: unknown;
          expectedLayoutRevision?: number;
          sessionId?: string;
        }
      ): Promise<StageCommandResult> => {
        auth.assertStageDockFrame(event, 'stage-dock:commit-drop');
        if (
          !payload ||
          typeof payload.dragId !== 'string' ||
          !isValidStageDockDropTarget(payload.target) ||
          typeof payload.sessionId !== 'string' ||
          payload.sessionId !== this.activeSessionId
        ) {
          return { ok: false, error: '无效的跨窗拖拽目标' };
        }
        if (
          payload.target.kind === 'slot' &&
          this.latestSnapshot &&
          (payload.target.slotIndex === this.latestSnapshot.mainSlotIndex ||
            !this.latestSnapshot.dockOrder.includes(payload.target.slotIndex))
        ) {
          return { ok: false, error: '目标槽位不属于副屏网格' };
        }
        const consumed = this.dragSessionManager.consumeSession(payload.dragId, this.activeSessionId);
        if (!consumed.ok) {
          return { ok: false, error: '拖拽会话已过期或已取消' };
        }
        const envelope: StageCommandEnvelope = {
          sessionId: this.activeSessionId,
          commandId: `drop-${crypto.randomUUID()}`,
          expectedLayoutRevision:
            typeof payload.expectedLayoutRevision === 'number' &&
            Number.isSafeInteger(payload.expectedLayoutRevision) &&
            payload.expectedLayoutRevision >= 0
              ? payload.expectedLayoutRevision
              : 0,
          command: {
            type: 'drop-channel',
            dragId: consumed.session.dragId,
            channelId: consumed.session.channelId,
            target: payload.target,
          },
        };
        return this.forwardCommandToMain(envelope);
      }
    );

    ipcMain.handle('stage-dock:list-displays', (event): StageDisplayInfo[] => {
      auth.assertStageDockFrame(event, 'stage-dock:list-displays');
      const allDisplays = screen.getAllDisplays();
      const primaryId = screen.getPrimaryDisplay().id;
      const descriptors = allDisplays.map(toDisplayDescriptor);
      const mainWin = this.deps.getMainWindow();
      const mainDisplay =
        mainWin && !mainWin.isDestroyed()
          ? findDisplayContainingRect(mainWin.getBounds(), descriptors)
          : null;
      const dockWin = this.getDockBrowserWindow();
      const dockDisplay = dockWin ? findDisplayContainingRect(dockWin.getBounds(), descriptors) : null;
      return allDisplays.map((d, index) => ({
        id: d.id,
        label: d.label?.trim() || `显示器 ${index + 1}`,
        isPrimary: d.id === primaryId,
        isMainWindowDisplay: mainDisplay ? d.id === mainDisplay.id : d.id === primaryId,
        isCurrentDockDisplay: dockDisplay ? d.id === dockDisplay.id : false,
        bounds: { ...d.bounds },
        workArea: { ...d.workArea },
        scaleFactor: d.scaleFactor,
      }));
    });

    ipcMain.handle('stage-dock:control-window', async (event, command: unknown) => {
      auth.assertStageDockFrame(event, 'stage-dock:control-window');
      if (!isValidStageDockWindowCommand(command)) {
        return { ok: false, error: '无效的窗口控制指令' };
      }
      switch (command.type) {
        case 'set-fullscreen':
          await this.windowController.setFullScreen(command.flag);
          return { ok: true };
        case 'toggle-fullscreen':
          await this.windowController.toggleFullScreen();
          return { ok: true };
        case 'set-always-on-top':
          await this.windowController.setAlwaysOnTop(command.flag);
          return { ok: true };
        case 'move-to-display': {
          const moved = await this.windowController.moveToDisplay(command.displayId);
          return moved ? { ok: true } : { ok: false, error: '目标显示器不存在' };
        }
        case 'focus-main': {
          const focused = this.windowController.focusMainWindow();
          return focused ? { ok: true } : { ok: false, error: '老板键隐藏期间无法聚焦主窗口' };
        }
        case 'close':
          await this.windowController.updateContext({ enabled: false });
          const mainWin = this.deps.getMainWindow();
          if (mainWin && !mainWin.isDestroyed()) {
            mainWin.webContents.send('livehub:stage-multiscreen-user-closed');
          }
          return { ok: true };
      }
    });
  }

  public onMainWindowVisibilityChanged(visible: boolean): void {
    void this.playbackCoordinator.updateGlobalState({ mainVisible: visible });
    void this.windowController.updateContext({ mainVisible: visible });
  }

  public onBossHiddenChanged(bossHidden: boolean): void {
    void this.playbackCoordinator.updateGlobalState({ bossHidden });
    void this.windowController.applyBossHiddenImmediate(bossHidden);
  }

  public async onMiniModeChanging(miniActive: boolean): Promise<void> {
    if (miniActive) {
      this.dragSessionManager.cancelSession();
      await this.playbackCoordinator.updateGlobalState({ miniActive: true });
      await this.windowController.updateContext({ miniActive: true });
    } else {
      await this.playbackCoordinator.updateGlobalState({ miniActive: false });
      await this.windowController.updateContext({ miniActive: false });
    }
  }

  public onCastSuspendedSlotChanged(slotIndex: number | null): void {
    void this.playbackCoordinator.updateGlobalState({ castSuspendedSlotIndex: slotIndex });
  }

  public onLiveStatusesSynced(packet: LiveStatusSyncPacket): void {
    this.latestLiveStatuses = packet;
    const dock = this.getDockBrowserWindow();
    if (dock) {
      dock.webContents.send('stage-dock:live-statuses', packet);
    }
  }

  public onAuthPlatformChanged(platform?: PlatformId): void {
    this.streamScheduler.bumpAuthEpoch(platform);
  }

  public onThemeChanged(isDark: boolean): void {
    const dock = this.getDockBrowserWindow();
    if (dock) {
      this.deps.applyWindowChrome(dock, 'stage-dock', isDark);
    }
  }

  public onDisplayTopologyChanged(): void {
    void this.windowController.handleDisplayTopologyChanged();
  }

  public onMainRendererReset(): void {
    this.activeSessionId = '';
    this.lastSnapshotSequence = -1;
    this.latestSnapshot = null;
    this.dragSessionManager.cancelSession();
    for (const [cmdId, entry] of this.pendingCommands.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: '主窗口正在重新加载' });
      this.pendingCommands.delete(cmdId);
    }
    this.streamScheduler.cancelByTag('dock:all');
    // Main's own old document is navigating away -> force clear main leases;
    // StageDock is still alive -> revoke dock leases gracefully and await ACK!
    void this.playbackCoordinator.revokeAllForOwner('main', 'main-reset', { immediateForce: true });
    void this.playbackCoordinator.revokeAllForOwner('dock', 'main-reset', { immediateForce: false });
    void this.windowController.updateContext({ mainReady: false });
  }

  public async shutdown(): Promise<void> {
    for (const [cmdId, entry] of this.pendingCommands.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: '应用正在退出' });
      this.pendingCommands.delete(cmdId);
    }
    this.dragSessionManager.dispose();
    this.streamScheduler.dispose();
    await this.windowController.shutdown();
    this.playbackCoordinator.dispose();
  }

  private forwardCommandToMain(envelope: StageCommandEnvelope): Promise<StageCommandResult> {
    const mainWin = this.deps.getMainWindow();
    if (!mainWin || mainWin.isDestroyed()) {
      return Promise.resolve({ ok: false, error: '主窗口未就绪' });
    }
    if (!this.activeSessionId || envelope.sessionId !== this.activeSessionId) {
      return Promise.resolve({ ok: false, error: '导播会话已更新，请重试' });
    }
    return new Promise<StageCommandResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(envelope.commandId);
        resolve({ ok: false, error: '主窗口响应超时' });
      }, 6000);
      this.pendingCommands.set(envelope.commandId, { resolve, timer });
      try {
        mainWin.webContents.send('livehub:stage-dock-command', envelope);
      } catch {
        clearTimeout(timer);
        this.pendingCommands.delete(envelope.commandId);
        resolve({ ok: false, error: '无法投递指令至主窗口' });
      }
    });
  }

  private broadcastWindowState(info: StageDockWindowStateInfo): void {
    const mainWin = this.deps.getMainWindow();
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.webContents.send('livehub:stage-multiscreen-window-state', info);
      } catch {
        // Ignore
      }
    }
    const dock = this.getDockBrowserWindow();
    if (dock) {
      try {
        dock.webContents.send('stage-dock:window-state', info);
      } catch {
        // Ignore
      }
    }
  }
}

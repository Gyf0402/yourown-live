import {
  findDisplayContainingRect,
  resolveStageDockBoundsAfterDisplayChange,
  resolveStageDockBoundsForDisplay,
  resolveStageDockInitialBounds,
  type StageDisplayDescriptor,
  type StageDisplayRect,
} from '../shared/stage-dock-bounds';
import type { StageDockWindowStateInfo } from '../shared/stage-dock-protocol';
import type { StageDockWindowPreferences } from '../shared/types';

export type StageDockWindowState =
  | 'disabled'
  | 'creating'
  | 'connecting'
  | 'visible'
  | 'suspended'
  | 'recovering'
  | 'closing'
  | 'failed';

export interface StageDockVisibilityContext {
  enabled: boolean;
  stageActive: boolean;
  mainReady: boolean;
  mainVisible: boolean;
  bossHidden: boolean;
  miniActive: boolean;
  quitting: boolean;
}

export interface StageDockWindowHandle {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getBounds(): StageDisplayRect;
  setBounds(bounds: StageDisplayRect): void;
  maximize(): void;
  unmaximize(): void;
  setFullScreen(flag: boolean): void;
  setAlwaysOnTop(flag: boolean): void;
  setAudioMuted(muted: boolean): void;
  show(): void;
  showInactive?(): void;
  hide(): void;
  focus(): void;
  destroy(): void;
}

export interface StageDockWindowControllerAdapter {
  createWindow: (opts: {
    bounds: StageDisplayRect;
    alwaysOnTop: boolean;
    onUserClose: () => void;
    onBoundsChanged: () => void;
    onFullScreenChanged: (fullScreen: boolean) => void;
    onRenderProcessGone: (reason: string) => void;
    onDidStartNavigation: () => void;
    onDidNavigate?: () => void;
    onLoadFailed?: (reason: string) => void;
    onVisibilityChanged?: (minimized: boolean, visible: boolean) => void;
  }) => Promise<StageDockWindowHandle> | StageDockWindowHandle;
  getDisplays: () => StageDisplayDescriptor[];
  getPrimaryDisplayId: () => number | undefined;
  getMainWindowBounds: () => StageDisplayRect | undefined;
  focusMainWindow: () => void;
  onRevokeDockLeases: (
    reason: string,
    immediateForce?: boolean,
    acquiredBefore?: number
  ) => Promise<void> | void;
  onUserClosedDock: () => void;
  onDockPreferencesChanged: (prefs: StageDockWindowPreferences) => void;
  onStateChanged?: (info: StageDockWindowStateInfo) => void;
  onCrashFallback?: (reason: string, willAutoRecover: boolean) => void;
  now?: () => number;
  readyTimeoutMs?: number;
  fullScreenExitWaitMs?: number;
}

export function shouldShowStageDock(ctx: StageDockVisibilityContext): boolean {
  return (
    ctx.enabled &&
    ctx.stageActive &&
    ctx.mainReady &&
    ctx.mainVisible &&
    !ctx.bossHidden &&
    !ctx.miniActive &&
    !ctx.quitting
  );
}

const CRASH_WINDOW_MS = 30_000;
const MAX_AUTO_RECOVERIES = 2;
const DEFAULT_READY_TIMEOUT_MS = 12_000;
const DEFAULT_FULLSCREEN_EXIT_WAIT_MS = 450;

/**
 * Independent lifecycle & multi-display controller for the StageDock BrowserWindow.
 * Serializes all async window transitions so rapid sequences (fullscreen -> move display -> boss key)
 * always converge to the latest desired state and never accidentally call `show()` while boss-hidden.
 */
export class StageDockWindowController {
  private state: StageDockWindowState = 'disabled';
  private context: StageDockVisibilityContext = {
    enabled: false,
    stageActive: false,
    mainReady: false,
    mainVisible: true,
    bossHidden: false,
    miniActive: false,
    quitting: false,
  };
  private win: StageDockWindowHandle | null = null;
  private closingWindows = new Set<StageDockWindowHandle>();
  private disablingOrClosing = false;
  private windowGen = 0;
  private dockReady = false;
  private dockMinimized = false;
  private dockUserHidden = false;
  private suspendedByController = false;
  private readyTimer: NodeJS.Timeout | null = null;
  private leaveFullScreenWaiters: Array<() => void> = [];
  private prefs: StageDockWindowPreferences = {};
  private currentDisplayId: number | null = null;
  private fullScreen = false;
  private alwaysOnTop = false;
  private crashTimestamps: number[] = [];
  private lastError: string | undefined;
  private opQueue: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly readyTimeoutMs: number;
  private readonly fullScreenExitWaitMs: number;

  constructor(private readonly adapter: StageDockWindowControllerAdapter) {
    this.now = adapter.now ?? (() => Date.now());
    this.readyTimeoutMs = Math.max(0, adapter.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    this.fullScreenExitWaitMs = Math.max(0, adapter.fullScreenExitWaitMs ?? DEFAULT_FULLSCREEN_EXIT_WAIT_MS);
  }

  public getWindow(): StageDockWindowHandle | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  public getState(): StageDockWindowState {
    return this.state;
  }

  public getVisibilityContext(): Readonly<StageDockVisibilityContext> {
    return { ...this.context };
  }

  public getStateInfo(): StageDockWindowStateInfo {
    const displays = this.adapter.getDisplays();
    const alive = Boolean(this.win && !this.win.isDestroyed());
    const nativeVisible =
      alive &&
      Boolean(this.win?.isVisible()) &&
      !this.dockMinimized &&
      !this.dockUserHidden &&
      !this.win?.isMinimized();
    return {
      state: this.state,
      visible: this.state === 'visible' && nativeVisible,
      enabled: this.context.enabled,
      alwaysOnTop: this.alwaysOnTop,
      fullScreen: this.fullScreen,
      displayId: this.currentDisplayId,
      displayCount: displays.length,
      crashCount: this.crashTimestamps.length,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  public setSavedPreferences(saved?: StageDockWindowPreferences): void {
    this.prefs = saved ? { ...saved } : {};
    this.alwaysOnTop = Boolean(saved?.alwaysOnTop);
    if (saved?.displayId !== undefined) {
      this.currentDisplayId = saved.displayId;
    }
  }

  public updateContext(patch: Partial<StageDockVisibilityContext>): Promise<void> {
    const prevEnabled = this.context.enabled;
    this.context = { ...this.context, ...patch };
    if (patch.enabled === true && !prevEnabled) {
      // Explicit re-enable clears previous crash failure state
      this.crashTimestamps = [];
      this.lastError = undefined;
      if (this.state === 'failed') {
        this.state = 'disabled';
      }
    }
    return this.enqueue(() => this.reconcile());
  }

  public markDockReady(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.dockReady = true;
    this.clearReadyTimer();
    if (this.state === 'connecting' || this.state === 'creating') {
      if (shouldShowStageDock(this.context)) {
        this.state = 'visible';
        this.emitState();
      }
    }
  }

  public focusDock(): Promise<void> {
    return this.enqueue(async () => {
      if (!shouldShowStageDock(this.context)) return;
      await this.reconcile();
      if (this.win && !this.win.isDestroyed() && shouldShowStageDock(this.context)) {
        this.win.show();
        this.win.focus();
      }
    });
  }

  public setAlwaysOnTop(flag: boolean): Promise<void> {
    return this.enqueue(async () => {
      this.alwaysOnTop = Boolean(flag);
      this.prefs = { ...this.prefs, alwaysOnTop: this.alwaysOnTop };
      if (this.win && !this.win.isDestroyed()) {
        this.win.setAlwaysOnTop(this.alwaysOnTop);
      }
      this.adapter.onDockPreferencesChanged({ ...this.prefs });
      this.emitState();
    });
  }

  public setFullScreen(flag: boolean): Promise<void> {
    return this.enqueue(async () => {
      if (!this.win || this.win.isDestroyed() || !shouldShowStageDock(this.context)) return;
      const target = Boolean(flag);
      if (this.win.isFullScreen() !== target) {
        this.win.setFullScreen(target);
      }
      this.fullScreen = target;
      this.emitState();
    });
  }

  public toggleFullScreen(): Promise<void> {
    return this.setFullScreen(!this.fullScreen);
  }

  public moveToDisplay(displayId: number): Promise<boolean> {
    let moved = false;
    return this.enqueue(async () => {
      const displays = this.adapter.getDisplays();
      const target = displays.find((d) => d.id === displayId);
      if (!target) return;

      const win = this.getWindow();
      const gen = this.windowGen;
      const wasFullScreen = Boolean(win && win.isFullScreen());
      if (win && wasFullScreen) {
        await this.exitFullScreenAndWait(win);
        if (gen !== this.windowGen || win.isDestroyed()) return;
      }
      if (win && win.isMaximized()) {
        win.unmaximize();
      }

      const preferredSize = this.prefs.bounds
        ? { width: this.prefs.bounds.width, height: this.prefs.bounds.height }
        : win
          ? { width: win.getBounds().width, height: win.getBounds().height }
          : undefined;
      const nextBounds = resolveStageDockBoundsForDisplay(target, preferredSize);
      this.currentDisplayId = target.id;
      this.prefs = {
        ...this.prefs,
        displayId: target.id,
        bounds: nextBounds,
        maximized: false,
      };
      if (win && !win.isDestroyed()) {
        win.setBounds(nextBounds);
      }
      this.adapter.onDockPreferencesChanged({ ...this.prefs });
      moved = true;
      this.emitState();
    }).then(() => moved);
  }

  public handleDisplayTopologyChanged(): Promise<void> {
    return this.enqueue(async () => {
      const win = this.getWindow();
      if (!win) return;
      const gen = this.windowGen;
      const displays = this.adapter.getDisplays();
      const wasFullScreen = win.isFullScreen();
      const result = resolveStageDockBoundsAfterDisplayChange({
        currentBounds: win.getBounds(),
        displays,
        primaryDisplayId: this.adapter.getPrimaryDisplayId(),
        mainWindowBounds: this.adapter.getMainWindowBounds(),
        isFullScreen: wasFullScreen,
      });
      this.currentDisplayId = result.displayId;
      if (result.migrated) {
        if (wasFullScreen) {
          await this.exitFullScreenAndWait(win);
          if (gen !== this.windowGen || win.isDestroyed()) return;
        }
        if (win.isMaximized()) {
          win.unmaximize();
        }
        win.setBounds(result.bounds);
        this.prefs = {
          ...this.prefs,
          displayId: result.displayId,
          bounds: result.bounds,
          maximized: false,
        };
        this.adapter.onDockPreferencesChanged({ ...this.prefs });
      }
      // Never call show() while hidden/boss-hidden/suspended or user-minimized/hidden!
      if (
        shouldShowStageDock(this.context) &&
        !this.dockMinimized &&
        !this.dockUserHidden &&
        !win.isVisible()
      ) {
        win.show();
      }
      this.emitState();
    });
  }

  /**
   * Focuses Main Window only when NOT boss-hidden or quitting (prevents late dock IPC from
   * breaking Boss Key privacy hide).
   */
  public focusMainWindow(): boolean {
    if (this.context.bossHidden || this.context.quitting) {
      return false;
    }
    this.adapter.focusMainWindow();
    return true;
  }

  /**
   * Immediate synchronous/forced silence + hide for Boss Key (even if renderer is hung).
   */
  public applyBossHiddenImmediate(bossHidden: boolean): Promise<void> {
    this.context = { ...this.context, bossHidden };
    if (bossHidden && this.win && !this.win.isDestroyed()) {
      this.suspendedByController = true;
      try {
        this.win.setAudioMuted(true);
      } catch {
        // Ignore
      }
      try {
        this.win.hide();
      } catch {
        // Ignore
      }
    }
    return this.enqueue(() => this.reconcile());
  }

  /**
   * Synchronously destroys an unresponsive dock window during playback lease revocation timeout
   * WITHOUT entering `this.opQueue` (avoiding self-deadlock when invoked from inside `destroyWindowInternal`).
   * Returns `true` ONLY when every targeted dock window handle is confirmed destroyed (fail-closed!).
   */
  public forceDestroyForUnresponsiveRecovery(): Promise<boolean> {
    this.clearReadyTimer();
    const targets = new Set<StageDockWindowHandle>(this.closingWindows);
    if (this.win) {
      targets.add(this.win);
      this.win = null;
    }
    this.windowGen += 1;
    this.dockReady = false;
    this.dockMinimized = false;
    this.dockUserHidden = false;
    this.suspendedByController = false;
    this.fullScreen = false;
    this.resolveLeaveFullScreenWaiters();

    let allDestroyed = true;
    for (const w of targets) {
      try {
        if (!w.isDestroyed()) {
          try {
            w.setAudioMuted(true);
          } catch {
            // Ignore
          }
          try {
            w.hide();
          } catch {
            // Ignore
          }
          w.destroy();
        }
      } catch {
        // Checked below via isDestroyed()
      }
      if (!w.isDestroyed()) {
        allDestroyed = false;
      } else {
        this.closingWindows.delete(w);
      }
    }

    if (!allDestroyed) {
      return Promise.resolve(false);
    }

    if (!this.disablingOrClosing && !this.context.quitting && this.context.enabled) {
      this.state = 'recovering';
      this.emitState();
      // Schedule bounded recovery asynchronously so recovering never strands with win === null
      queueMicrotask(() => {
        void this.enqueue(() => this.recoverAfterUnresponsiveDestroy());
      });
    }

    return Promise.resolve(true);
  }

  public shutdown(): Promise<void> {
    this.context = { ...this.context, quitting: true };
    this.disablingOrClosing = true;
    this.clearReadyTimer();
    return this.enqueue(async () => {
      this.state = 'closing';
      this.emitState();
      await this.destroyWindowInternal('shutdown', true);
      this.state = 'disabled';
      this.disablingOrClosing = false;
      this.emitState();
    });
  }

  private enqueue(fn: () => Promise<void> | void): Promise<void> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.catch(() => {});
    return next;
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private resolveLeaveFullScreenWaiters(): void {
    if (this.leaveFullScreenWaiters.length === 0) return;
    const waiters = this.leaveFullScreenWaiters.splice(0, this.leaveFullScreenWaiters.length);
    for (const fn of waiters) fn();
  }

  private async exitFullScreenAndWait(win: StageDockWindowHandle): Promise<void> {
    if (!win.isFullScreen()) {
      this.fullScreen = false;
      return;
    }
    const waitPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, this.fullScreenExitWaitMs);
      this.leaveFullScreenWaiters.push(done);
    });
    try {
      win.setFullScreen(false);
    } catch {
      this.resolveLeaveFullScreenWaiters();
    }
    this.fullScreen = false;
    // In synchronous mock handles where setFullScreen updates isFullScreen immediately, resolve fast
    if (!win.isFullScreen()) {
      this.resolveLeaveFullScreenWaiters();
      return;
    }
    await waitPromise;
  }

  private async reconcile(): Promise<void> {
    if (this.context.quitting) {
      this.disablingOrClosing = true;
      this.state = 'closing';
      this.emitState();
      await this.destroyWindowInternal('quitting', true);
      this.state = 'disabled';
      this.disablingOrClosing = false;
      this.emitState();
      return;
    }

    if (!this.context.enabled) {
      this.disablingOrClosing = true;
      if (this.win && !this.win.isDestroyed()) {
        this.state = 'closing';
        this.emitState();
      }
      await this.destroyWindowInternal('disabled', false);
      this.state = 'disabled';
      this.disablingOrClosing = false;
      this.emitState();
      return;
    }

    this.disablingOrClosing = false;
    const wantVisible = shouldShowStageDock(this.context);
    if (!wantVisible) {
      this.suspendedByController = true;
      if (this.win && !this.win.isDestroyed()) {
        try {
          this.win.setAudioMuted(true);
        } catch {
          // Ignore
        }
        try {
          this.win.hide();
        } catch {
          // Ignore
        }
      }
      const reason = this.context.bossHidden
        ? 'boss-hidden'
        : this.context.miniActive
          ? 'mini-active'
          : !this.context.stageActive
            ? 'left-stage'
            : 'main-hidden';
      await this.adapter.onRevokeDockLeases(reason, false);
      if (this.state !== 'failed') {
        this.state = 'suspended';
      }
      this.emitState();
      return;
    }

    if (this.state === 'failed') {
      return;
    }

    // Desired state: visible! Clear controller-initiated suspension before calling show()
    // so controller-triggered `win.hide()` events NEVER block Boss/Mini/Stage recovery!
    const wasControllerSuspended = this.suspendedByController;
    this.suspendedByController = false;
    if (wasControllerSuspended) {
      this.dockUserHidden = false;
    }

    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.setAudioMuted(false);
      } catch {
        // Ignore
      }
      if (!this.win.isVisible() && !this.dockMinimized && !this.dockUserHidden) {
        this.win.show();
      }
      // Never promote `connecting` -> `visible` before `markDockReady()` confirms renderer handshake
      this.state = this.dockReady ? 'visible' : 'connecting';
      this.emitState();
      return;
    }

    // Need to create the StageDock window
    this.state = 'creating';
    this.dockReady = false;
    this.dockMinimized = false;
    this.dockUserHidden = false;
    this.emitState();

    const gen = ++this.windowGen;
    const placement = resolveStageDockInitialBounds({
      displays: this.adapter.getDisplays(),
      primaryDisplayId: this.adapter.getPrimaryDisplayId(),
      mainWindowBounds: this.adapter.getMainWindowBounds(),
      saved: this.prefs,
    });
    this.currentDisplayId = placement.displayId;

    let created: StageDockWindowHandle;
    try {
      created = await this.adapter.createWindow({
        bounds: placement.bounds,
        alwaysOnTop: this.alwaysOnTop,
        onUserClose: () => {
          if (gen !== this.windowGen || this.context.quitting) return;
          void this.handleUserClose(gen);
        },
        onBoundsChanged: () => {
          if (gen !== this.windowGen) return;
          this.captureNormalBounds();
        },
        onFullScreenChanged: (fs) => {
          if (gen !== this.windowGen) return;
          this.fullScreen = fs;
          if (!fs) {
            this.resolveLeaveFullScreenWaiters();
          }
          this.emitState();
        },
        onRenderProcessGone: (reason) => {
          if (gen !== this.windowGen || this.context.quitting) return;
          void this.handleRenderProcessGone(gen, reason);
        },
        onDidStartNavigation: () => {
          if (gen !== this.windowGen) return;
          // Graceful revoke while old document is still alive (never drop leases silently!)
          this.dockReady = false;
          void this.adapter.onRevokeDockLeases('dock-navigating', false);
        },
        onDidNavigate: () => {
          if (gen !== this.windowGen) return;
          // Old document has committed navigation away; force-clear any pre-navigation leases left over
          void this.adapter.onRevokeDockLeases('dock-navigated', true, this.now());
        },
        onLoadFailed: (reason) => {
          if (gen !== this.windowGen || this.context.quitting) return;
          void this.handleRenderProcessGone(gen, `load-failed:${reason}`);
        },
        onVisibilityChanged: (minimized, nativeVisible) => {
          if (gen !== this.windowGen || this.context.quitting) return;
          const curWin = this.getWindow();
          const effectiveVisible = curWin ? curWin.isVisible() : Boolean(nativeVisible);
          const effectiveMinimized = Boolean(minimized) || Boolean(curWin?.isMinimized());
          const prevInactive = this.dockMinimized || this.dockUserHidden;
          this.dockMinimized = effectiveMinimized;
          // Distinguish OS-minimized / user-initiated hide (e.g. macOS Cmd+H) from our own
          // controller-initiated `win.hide()` during Boss Key / Mini / leaving Stage!
          if (!effectiveVisible) {
            if (!this.suspendedByController && shouldShowStageDock(this.context) && !this.dockMinimized) {
              this.dockUserHidden = true;
            }
          } else {
            this.dockUserHidden = false;
          }
          const nextInactive = this.dockMinimized || this.dockUserHidden;
          if (nextInactive && !prevInactive && shouldShowStageDock(this.context)) {
            void this.adapter.onRevokeDockLeases('dock-minimized', false);
          }
          this.emitState();
        },
      });
    } catch (err) {
      if (gen !== this.windowGen) return;
      this.state = 'failed';
      this.lastError = err instanceof Error ? err.message : '副屏导播窗口创建失败';
      this.emitState();
      return;
    }

    // Re-check desired state after async createWindow (e.g. boss key pressed during creation!)
    if (gen !== this.windowGen || this.context.quitting || !this.context.enabled) {
      try {
        created.destroy();
      } catch {
        // Ignore
      }
      this.state = 'disabled';
      this.emitState();
      return;
    }

    this.win = created;
    this.fullScreen = created.isFullScreen();
    if (placement.maximized && !created.isMaximized()) {
      created.maximize();
    }

    if (!shouldShowStageDock(this.context)) {
      this.suspendedByController = true;
      created.setAudioMuted(true);
      created.hide();
      this.state = 'suspended';
      this.emitState();
      return;
    }

    created.setAudioMuted(false);
    created.show();
    this.state = 'connecting';
    this.startReadyTimeout(gen);
    this.emitState();
  }

  private startReadyTimeout(gen: number): void {
    this.clearReadyTimer();
    if (this.readyTimeoutMs <= 0) return;
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (gen !== this.windowGen || this.dockReady || this.context.quitting) return;
      if (this.state !== 'connecting' && this.state !== 'creating') return;
      void this.handleRenderProcessGone(gen, 'ready-timeout');
    }, this.readyTimeoutMs);
  }

  private captureNormalBounds(): void {
    const win = this.getWindow();
    if (!win || win.isFullScreen() || win.isMinimized()) return;
    const maximized = win.isMaximized();
    const bounds = win.getBounds();
    const display = findDisplayContainingRect(bounds, this.adapter.getDisplays());
    if (display) {
      this.currentDisplayId = display.id;
    }
    this.prefs = {
      ...this.prefs,
      ...(this.currentDisplayId !== null ? { displayId: this.currentDisplayId } : {}),
      ...(!maximized ? { bounds } : {}),
      maximized,
      alwaysOnTop: this.alwaysOnTop,
    };
    this.adapter.onDockPreferencesChanged({ ...this.prefs });
  }

  private handleUserClose(gen: number): Promise<void> {
    return this.enqueue(async () => {
      if (gen !== this.windowGen || this.context.quitting) return;
      this.disablingOrClosing = true;
      this.context = { ...this.context, enabled: false };
      this.state = 'closing';
      this.emitState();
      await this.destroyWindowInternal('user-closed', false);
      this.state = 'disabled';
      this.disablingOrClosing = false;
      this.adapter.onUserClosedDock();
      this.emitState();
    });
  }

  private handleRenderProcessGone(gen: number, reason: string): Promise<void> {
    return this.enqueue(async () => {
      if (gen !== this.windowGen || this.context.quitting) return;
      const now = this.now();
      this.crashTimestamps = this.crashTimestamps.filter((t) => now - t <= CRASH_WINDOW_MS);
      this.crashTimestamps.push(now);
      this.lastError = `副屏窗口异常退出 (${reason})`;

      await this.destroyWindowInternal('render-process-gone', true);

      const withinBudget = this.crashTimestamps.length <= MAX_AUTO_RECOVERIES;
      const wantNow = shouldShowStageDock(this.context);
      if (withinBudget && !wantNow) {
        // Suspended (Boss Key / Mini / non-stage): keep suspended so resume recreates cleanly
        this.state = 'suspended';
        this.emitState();
        return;
      }
      const willAutoRecover = withinBudget && wantNow;
      this.state = willAutoRecover ? 'recovering' : 'failed';
      this.adapter.onCrashFallback?.(reason, willAutoRecover);
      this.emitState();

      if (willAutoRecover) {
        await this.reconcile();
      }
    });
  }

  private async recoverAfterUnresponsiveDestroy(): Promise<void> {
    if (this.context.quitting || !this.context.enabled || this.win) return;
    const now = this.now();
    this.crashTimestamps = this.crashTimestamps.filter((t) => now - t <= CRASH_WINDOW_MS);
    this.crashTimestamps.push(now);
    const withinBudget = this.crashTimestamps.length <= MAX_AUTO_RECOVERIES;
    const wantNow = shouldShowStageDock(this.context);
    if (withinBudget && !wantNow) {
      this.state = 'suspended';
      this.emitState();
      return;
    }
    const willAutoRecover = withinBudget && wantNow;
    this.lastError = '副屏窗口无响应已强制重建';
    this.state = willAutoRecover ? 'recovering' : 'failed';
    this.adapter.onCrashFallback?.('unresponsive-timeout', willAutoRecover);
    this.emitState();
    if (willAutoRecover) {
      await this.reconcile();
    }
  }

  private async destroyWindowInternal(reason: string, immediateForce: boolean): Promise<void> {
    this.clearReadyTimer();
    const win = this.win;
    this.win = null;
    this.windowGen += 1;
    this.dockReady = false;
    this.dockMinimized = false;
    this.dockUserHidden = false;
    this.suspendedByController = false;
    this.fullScreen = false;
    this.resolveLeaveFullScreenWaiters();
    if (win && !win.isDestroyed()) {
      this.closingWindows.add(win);
      try {
        win.setAudioMuted(true);
      } catch {
        // Ignore
      }
      try {
        win.hide();
      } catch {
        // Ignore
      }
    }
    try {
      await this.adapter.onRevokeDockLeases(reason, immediateForce);
    } finally {
      if (win) {
        if (!win.isDestroyed()) {
          try {
            win.destroy();
          } catch {
            // Ignore
          }
        }
        this.closingWindows.delete(win);
      }
    }
  }

  private emitState(): void {
    this.adapter.onStateChanged?.(this.getStateInfo());
  }
}

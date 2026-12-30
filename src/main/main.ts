import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  Tray,
  webContents,
} from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { VersionedStateAuthority } from '../shared/cast-command';
import { sanitizeLayoutPresets, sanitizeLayoutPresetsRevision } from '../shared/layout-presets';
import {
  cookieDomainMatches,
  DEFAULT_BOSS_KEY_SHORTCUT,
  detectPlatformFromUrl,
  formatBossKeyShortcut,
  getPlatformForCookieDomain,
  isAuthenticatedXiaohongshuWebSession,
  isLivePlatform,
  isValidLayoutMode,
  parseLiveInput,
  PLATFORMS,
  resolveBossKeyShortcut,
  SAMPLE_CHANNELS,
  sanitizeXiaohongshuLiveRoomUrl,
} from '../shared/platforms';
import { getMaxCustomLayoutSlot, sanitizeCustomLayout } from '../shared/custom-layout';
import {
  BASE_PANE_SLOTS,
  MAX_DESKTOP_PANE_SLOTS,
  clampStageDockCount,
  clampStageRowRatio,
  createEmptyPane,
  resolveStageMainSlotIndex,
  sanitizePersistedLayoutRevision,
  sanitizeStageDockOrder,
  sanitizeStageLayoutSnapshot,
} from '../shared/stage-layout';
import { sanitizeStageMultiscreenSettings } from '../shared/stage-dock-settings';
import { NORMAL_WINDOW_MIN_HEIGHT, NORMAL_WINDOW_MIN_WIDTH, createInitialMiniWindowState } from '../shared/mini-window';
import {
  createWebviewPointerActivityRelay,
  type WebviewPointerActivityRelay,
} from '../shared/pane-pointer-idle';
import { clampVolume } from '../shared/volume';
import type {
  ActiveWatchPanePayload,
  AppSettings,
  AuthStatusMap,
  CastConfigPatch,
  ChannelLibraryOperation,
  ChannelPlatform,
  DirectStreamRequest,
  LiveStatusCheckItem,
  MiniWindowBounds,
  MiniWindowState,
  PaneSlot,
  PlayerLiveStatusReport,
  PersistedState,
  PlatformId,
  HotUpdateDownloadOptions,
  UpdateDownloadOptions,
  UpdateDownloadProgress,
  WatchStatsSaveOptions,
  WatchStatsStore,
  WebviewPointerActivityPayload,
  WindowBounds,
} from '../shared/types';
import { WatchStatsTracker } from '../shared/watch-stats-tracker';
import {
  createPreExtendedLayoutBackupHook,
  finishStateSaveForQuit,
  StatePersistence,
} from './state-persistence';
import { getHotUpdateRuntimeInfo, notifyHotUpdateHealthy } from './hot-update-runtime';
import { PreparedHotUpdateError, readHotUpdateState } from './hot-update-store';
import { MiniWindowController } from './mini-window-controller';
import { projectPadAuthSummary } from './pad-projection';
import { CastServer } from './cast-server';
import {
  exportAuthCookieBundleFromAdapter,
  flushCookiesBounded,
  maybeImportStartupCookieFileWithAdapter,
  PlatformCookieController,
  readBoundedCookieBundleFile,
  sanitizeCookieErrorMessage,
  withElectronCdpCookieAdapter,
  writeFileAtomicPrivate,
  type PlatformCookieHooks,
} from './auth-cookie-transfer';
import { ADMIN_MIN_TOKEN_LENGTH, DEFAULT_ADMIN_PORT, HeadlessAdminServer } from './headless-admin-server';
import { resolveShortLiveInput, resolveShortLiveInputRestricted } from './live-input-resolver';
import { PAIRED_DEVICES_FILENAME, PairedDeviceStore } from './paired-device-store';
import { applyAuthoritativeLibraryOperation } from './library-operation';
import { launchAtLogin } from './launch-at-login';
import { LiveStatusCoordinator } from './live-status-coordinator';
import { createIpcAuthorization, defaultIsTrustedDesktopUrl } from './ipc-authorization';
import { StageDockMainService } from './stage-dock-ipc';
import { StreamResolutionPriority } from './stream-resolution-scheduler';
import { WatchStatsDiskPersistence } from './watch-stats-persistence';
import {
  checkLiveStatuses,
  cleanupStreamExtractor,
  resolveDirectStream,
  type StreamTransportOptions,
} from './stream-extractor';
import { DanmakuManager } from './danmaku-manager';
import {
  clearDiagnostics,
  getDiagnostics,
  recordDiagnostic,
  subscribeDiagnostics,
} from './diagnostics';
import {
  getNativeCore,
  getRustCoreStatus,
  runHybridDanmakuBenchmark,
} from './native-core';
import {
  applyStagedHotUpdate,
  cancelActiveUpdateDownload,
  cleanStaleUpdateDownloads,
  downloadAndStageHotUpdate,
  rollbackActiveHotUpdate,
  checkForAppUpdates,
  downloadUpdateAsset,
  installDownloadedUpdate,
  openSafeExternalUrl,
  RELEASES_PAGE_URL,
} from './updater';

const isHeadless = process.env.YOUROWN_LIVE_HEADLESS === '1';

if (!isHeadless) {
  // Enable hardware video decode + Windows HEVC (MediaFoundation) + GPU rasterization + auto-play
  app.commandLine.appendSwitch(
    'enable-features',
    'PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport'
  );
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-accelerated-video-decode');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Prevent Chromium from auto-pausing or throttling live video when occluded or in background
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const LIVEHUB_PARTITION = 'persist:livehub';
const isMac = process.platform === 'darwin';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';

let mainWindow: BrowserWindow | null = null;
let mainFrameNavGeneration = 0;
let mainFrameSendValidity = new AbortController();
let playerWindowFullscreen: 'active' | 'leaving' | 'reentering' | null = null;
let tray: Tray | null = null;
let isBossHidden = false;
let isQuitting = false;
let currentBossShortcut = DEFAULT_BOSS_KEY_SHORTCUT;
let latestWindowBounds: WindowBounds | undefined;
let latestMiniWindowBounds: MiniWindowBounds | undefined;
let currentWindowDarkTheme = false;
let miniWindowController: MiniWindowController | null = null;
let lastSavedState: PersistedState | null = null;
let stateAuthority: VersionedStateAuthority | null = null;
let pendingStateLoad: Promise<PersistedState | null> | null = null;
const statePersistence = new StatePersistence({
  getFilePath: getStateFilePath,
  getLatestState: () => stateAuthority?.getState() ?? lastSavedState,
  getWindowBounds: () => latestWindowBounds,
  getMiniWindowBounds: () => latestMiniWindowBounds,
  beforeOverwrite: createPreExtendedLayoutBackupHook(),
  onReadOnlyRecoveryChanged: (readOnly, error) => {
    if (readOnly) {
      recordDiagnostic('warn', 'system', `无法读取状态文件，已保护原文件：${error instanceof Error ? error.message : String(error)}`);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:state-read-only-recovery', readOnly);
    }
  },
  onStatusChanged: (failed, error) => {
    if (failed) {
      recordDiagnostic('error', 'system', `状态保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:state-persistence-status', failed);
    }
  },
});
let beforeCloseAckResolver: (() => void) | null = null;
const watchStatsPersistence = new WatchStatsDiskPersistence({
  getFilePath: () => getWatchStatsFilePath(),
  onDiagnostic: (level, message) => recordDiagnostic(level, 'system', message),
});
const mainWatchStatsTracker = new WatchStatsTracker({
  loadStats: () => watchStatsPersistence.load(),
  saveStats: (store, opts) => watchStatsPersistence.save(store, opts),
  isDocumentHiddenFn: () => false,
});
let castServer: CastServer | null = null;
let stageDockService: StageDockMainService | null = null;
let headlessAdminServer: HeadlessAdminServer | null = null;
let pairedDeviceStore: PairedDeviceStore | null = null;
let headlessRecoveryTimer: NodeJS.Timeout | null = null;
let shutdownPromise: Promise<void> | null = null;
const platformCookieController = new PlatformCookieController();
const liveStatuses = new LiveStatusCoordinator(
  (items) => checkLiveStatuses(items, { transportPolicy: 'restricted' }),
  (packet) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:live-statuses-sync', packet);
    }
    castServer?.notifyLiveStatusesUpdated(packet.statuses, packet.statusSeq);
    stageDockService?.onLiveStatusesSynced(packet);
  },
  (channelId) => mainWatchStatsTracker.getActiveSnapshot().activePanes.some((p) => p.channelId === channelId)
);
let boundsSaveTimer: NodeJS.Timeout | null = null;
const loginWindows = new Map<PlatformId, BrowserWindow>();
const extraWindows = new Set<BrowserWindow>();
const freeWebContentsIds = new Set<number>();
const mobileWebContentsIds = new Set<number>();
const webviewPointerRelays = new Map<
  number,
  { relay: WebviewPointerActivityRelay; cleanup: () => void }
>();
let authSyncTimer: NodeJS.Timeout | null = null;
let lastEmittedAuthJson = '';
const danmakuAuthRevisions = { douyu: 0, bilibili: 0 };
const DANMAKU_AUTH_COOKIE_NAMES = {
  douyu: new Set(['acf_auth', 'dy_auth']),
  bilibili: new Set(['SESSDATA', 'bili_jct']),
};
const danmakuManager = new DanmakuManager(
  (batch) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:danmaku-batch', batch);
    }
  },
  {
    emitSuperChat: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:superchat-event', ev);
      }
    },
    emitStatus: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:danmaku-status', ev);
      }
    },
    getSession: () => session.fromPartition(LIVEHUB_PARTITION),
    // Use CDP Network.getCookies so CHIPS partitioned cookies are excluded on Bilibili sends (A-01).
    getScopedCookies: async (url) => {
      const liveSession = session.fromPartition(LIVEHUB_PARTITION);
      return withElectronCdpCookieAdapter(liveSession, async (adapter) => {
        const list = adapter.getForUrl ? await adapter.getForUrl(url) : await adapter.getAll();
        return list
          .filter((c) => !c.partitionKey)
          .map((c) => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            hostOnly: c.hostOnly,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            sameSite: (c.sameSite ?? 'unspecified') as Electron.Cookie['sameSite'],
            session: Boolean(c.session),
            ...(c.expirationDate !== undefined ? { expirationDate: c.expirationDate } : {}),
          }));
      });
    },
  }
);

subscribeDiagnostics((entry) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('livehub:diagnostic-log', entry);
  }
});

function invalidateMainFrameSends(): void {
  mainFrameNavGeneration++;
  mainFrameSendValidity.abort();
  mainFrameSendValidity = new AbortController();
}

mainWatchStatsTracker.subscribeRealtime(update => {
  if (!mainWindow || mainWindow.isDestroyed() || isBossHidden ||
      !mainWindow.isVisible() || mainWindow.isMinimized()) return;
  try {
    mainWindow.webContents.send('livehub:watch-stats-updated', update);
  } catch {
    // Ignore if webContents is not ready
  }
});

app.on('second-instance', () => { if (!isQuitting && !isHeadless) showMainWindow(); });

function getStateFilePath(): string {
  return path.join(app.getPath('userData'), 'livehub-state.json');
}

function getWatchStatsFilePath(): string {
  return path.join(app.getPath('userData'), 'livehub-watch-stats.json');
}

function createDefaultPanes(): PaneSlot[] {
  return [0, 1, 2, 3].map((slotIndex) => ({
    slotIndex,
    channelId: null,
    url: null,
    platform: null,
    title: `画面 ${slotIndex + 1}`,
    muted: slotIndex !== 0,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  }));
}

function createDefaultSettings(): AppSettings {
  return {
    layout: '1x2',
    layoutPresets: [],
    layoutPresetsRevision: 0,
    sidebarCollapsed: false,
    alwaysOnTop: false,
    globalMuted: false,
    soloSlotIndex: null,
    autoHighestQuality: true,
    stageQualityMode: 'quality',
    compactFlvBuffer: false,
    hideGiftEffects: true,
    volumeNormalize: false,
    danmakuEnabled: true,
    danmakuArea: 'half',
    danmakuOpacity: 0.85,
    danmakuFontSize: 18,
    danmakuSpeed: 1,
    danmakuMode: 'scroll',
    danmakuBlockKeywords: [],
    theme: 'light',
    customGroups: [],
    hiddenDefaultGroups: [],
    splitRatios: { col: 50, row: 50 },
    bossKeyShortcut: DEFAULT_BOSS_KEY_SHORTCUT,
    panes: createDefaultPanes(),
  };
}

function createDefaultState(): PersistedState {
  return {
    channels: SAMPLE_CHANNELS,
    settings: createDefaultSettings(),
  };
}

function loadPersistedState(): Promise<PersistedState | null> {
  if (stateAuthority) return Promise.resolve(stateAuthority.getState());
  if (isQuitting) return Promise.resolve(null);
  pendingStateLoad ??= readPersistedState().finally(() => { pendingStateLoad = null; });
  return pendingStateLoad;
}

async function readPersistedState(): Promise<PersistedState | null> {
  const recovering = statePersistence.isReadOnlyRecovery;
  const authority = await statePersistence.readInitialState((raw) => {
    const parsed = JSON.parse(raw) as Partial<PersistedState> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        (parsed.channels !== undefined && !Array.isArray(parsed.channels)) ||
        (parsed.settings !== undefined && (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings))) ||
        (parsed.channels === undefined && parsed.settings === undefined)) {
      throw new Error('状态文件格式无效');
    }
    const defaults = createDefaultSettings();
    let layout = isValidLayoutMode(parsed.settings?.layout) ? parsed.settings.layout : defaults.layout;
    const rawCustomLayout = sanitizeCustomLayout(parsed.settings?.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (layout === 'custom' && !rawCustomLayout) {
      layout = '1x2';
    }
    const rawPanes = Array.isArray(parsed.settings?.panes) &&
      parsed.settings.panes.length >= 1 &&
      parsed.settings.panes.length <= MAX_DESKTOP_PANE_SLOTS
      ? parsed.settings.panes
      : defaults.panes;
    let maxReferencedSlot = rawPanes.length - 1;
    if (rawCustomLayout) {
      maxReferencedSlot = Math.max(maxReferencedSlot, getMaxCustomLayoutSlot(rawCustomLayout));
    }
    if (
      typeof parsed.settings?.stageMainSlotIndex === 'number' &&
      Number.isInteger(parsed.settings.stageMainSlotIndex) &&
      parsed.settings.stageMainSlotIndex >= 0 &&
      parsed.settings.stageMainSlotIndex < MAX_DESKTOP_PANE_SLOTS
    ) {
      maxReferencedSlot = Math.max(maxReferencedSlot, parsed.settings.stageMainSlotIndex);
    }
    if (Array.isArray(parsed.settings?.stageDockOrder)) {
      for (const s of parsed.settings.stageDockOrder) {
        if (typeof s === 'number' && Number.isInteger(s) && s >= 0 && s < MAX_DESKTOP_PANE_SLOTS) {
          maxReferencedSlot = Math.max(maxReferencedSlot, s);
        }
      }
    }
    const safeRawStageMain =
      typeof parsed.settings?.stageMainSlotIndex === 'number' &&
      Number.isInteger(parsed.settings.stageMainSlotIndex) &&
      parsed.settings.stageMainSlotIndex >= 0 &&
      parsed.settings.stageMainSlotIndex < MAX_DESKTOP_PANE_SLOTS
        ? parsed.settings.stageMainSlotIndex
        : 0;
    const validExplicitStageOrder = sanitizeStageDockOrder(
      parsed.settings?.stageDockOrder,
      MAX_DESKTOP_PANE_SLOTS,
      safeRawStageMain
    );
    if (layout === 'stage' && validExplicitStageOrder.length === 0 && parsed.settings?.stageDockCount !== undefined) {
      const denseStageTotal = 1 + clampStageDockCount(parsed.settings.stageDockCount);
      maxReferencedSlot = Math.max(maxReferencedSlot, denseStageTotal - 1);
    }
    const paddedLen = Math.min(MAX_DESKTOP_PANE_SLOTS, Math.max(BASE_PANE_SLOTS, maxReferencedSlot + 1));
    const panes: PaneSlot[] = Array.from({ length: paddedLen }, (_, idx) => {
      const basePane = defaults.panes[idx] ?? createEmptyPane(idx, idx !== 0);
      const rawPane = rawPanes[idx];
      return {
        ...basePane,
        ...(rawPane ?? {}),
        volume: clampVolume(rawPane?.volume, basePane.volume ?? 1),
        slotIndex: idx,
      };
    });
    const rawStageMain = parsed.settings?.stageMainSlotIndex;
    const rawStageOrder = parsed.settings?.stageDockOrder;
    const cleanDockOrder = sanitizeStageDockOrder(
      rawStageOrder,
      paddedLen,
      typeof rawStageMain === 'number' && Number.isInteger(rawStageMain) && rawStageMain >= 0 && rawStageMain < paddedLen
        ? rawStageMain
        : 0
    );
    const stageDockCount = layout === 'stage' || parsed.settings?.stageDockCount !== undefined
      ? (cleanDockOrder.length > 0 ? cleanDockOrder.length : clampStageDockCount(parsed.settings?.stageDockCount))
      : undefined;
    const stageMainSlotIndex = layout === 'stage' || parsed.settings?.stageMainSlotIndex !== undefined
      ? resolveStageMainSlotIndex({
          layout: 'stage',
          stageDockCount,
          stageMainSlotIndex: rawStageMain,
          stageDockOrder: cleanDockOrder.length > 0 ? cleanDockOrder : undefined,
          panes,
        })
      : undefined;
    const stageDockOrder = cleanDockOrder.length > 0 && stageMainSlotIndex !== undefined
      ? cleanDockOrder.filter((s) => s !== stageMainSlotIndex)
      : undefined;
    const dualSplitReversed = (layout === '1x2' || layout === '2x1') && parsed.settings?.dualSplitReversed === true
      ? true
      : undefined;
    const layoutRevision = sanitizePersistedLayoutRevision(parsed.settings?.layoutRevision);
    const stageMultiscreen = parsed.settings?.stageMultiscreen !== undefined
      ? sanitizeStageMultiscreenSettings(parsed.settings.stageMultiscreen)
      : undefined;
    const lastStageSnapshot = sanitizeStageLayoutSnapshot(parsed.settings?.lastStageSnapshot, paddedLen);
    const loaded: PersistedState = {
      revision: parsed.revision,
      libraryRevision: parsed.libraryRevision,
      channels: Array.isArray(parsed.channels) ? parsed.channels : SAMPLE_CHANNELS,
      settings: {
        ...defaults,
        ...parsed.settings,
        layout,
        layoutRevision,
        layoutPresets: sanitizeLayoutPresets(parsed.settings?.layoutPresets),
        layoutPresetsRevision: sanitizeLayoutPresetsRevision(parsed.settings?.layoutPresetsRevision),
        stageDockCount,
        stageMainSlotIndex,
        ...(stageDockOrder && stageDockOrder.length > 0 ? { stageDockOrder } : { stageDockOrder: undefined }),
        ...(stageMultiscreen ? { stageMultiscreen } : { stageMultiscreen: undefined }),
        ...(lastStageSnapshot ? { lastStageSnapshot } : { lastStageSnapshot: undefined }),
        ...(dualSplitReversed ? { dualSplitReversed } : { dualSplitReversed: undefined }),
        ...(layout === 'custom' && rawCustomLayout ? { customLayout: rawCustomLayout } : { customLayout: undefined }),
        stageQualityMode: parsed.settings?.stageQualityMode === 'balanced' || parsed.settings?.stageQualityMode === 'economy'
          ? parsed.settings.stageQualityMode : 'quality',
        compactFlvBuffer: parsed.settings?.compactFlvBuffer === true,
        ...(layout === 'stage' ? {
          splitRatios: {
            col: parsed.settings?.splitRatios?.col ?? 50,
            row: clampStageRowRatio(parsed.settings?.splitRatios?.row),
          },
        } : {}),
        bossKeyShortcut: resolveBossKeyShortcut(parsed.settings?.bossKeyShortcut),
        panes,
      },
    };
    return new VersionedStateAuthority(loaded);
  }, () => new VersionedStateAuthority(createDefaultState()));
  if (!authority || isQuitting) return null;

  const loaded = authority.getState();
  stateAuthority = authority;
  lastSavedState = loaded;
  latestWindowBounds = loaded.settings.windowBounds;
  latestMiniWindowBounds = loaded.settings.miniWindowBounds;
  liveStatuses.setChannels(loaded.channels, false);
  if (recovering) {
    castServer?.notifyLibrarySynced(authority.getLibrarySnapshot());
    const settings = loaded.settings;
    if (!isHeadless) {
      registerBossShortcut(resolveBossKeyShortcut(settings.bossKeyShortcut));
      await castServer?.updateConfig({
        bindAddress: settings.castBindAddress,
        port: settings.castPort,
        targetSlotIndex: settings.castTargetSlotIndex,
        localSuspendOnPlaying: settings.castLocalSuspend,
        tvDanmakuScale: settings.castDanmakuScale,
      });
    } else {
      // Preserve env-pinned bind/port during headless state recovery, and re-sync same-slot rooms (F-09 / A-22).
      await castServer?.updateConfig({
        targetSlotIndex: settings.castTargetSlotIndex,
        localSuspendOnPlaying: settings.castLocalSuspend,
        tvDanmakuScale: settings.castDanmakuScale,
      });
      castServer?.notifyDesktopStateChanged(loaded);
    }
  }
  return loaded;
}

function writeAuthoritativeStateToDisk(authoritative: PersistedState, notify = true): Promise<boolean> {
  if (statePersistence.isReadOnlyRecovery) return Promise.resolve(false);
  lastSavedState = authoritative;
  if (notify) castServer?.notifyDesktopStateChanged(authoritative);

  return statePersistence.saveLatest();
}

function acceptDesktopSnapshot(incoming: PersistedState, options?: { explicitCastTarget?: boolean }) {
  return statePersistence.isReadOnlyRecovery ? undefined : stateAuthority?.acceptDesktopSnapshot(incoming, options);
}

async function savePersistedStateFromDesktop(incoming: PersistedState): Promise<number | void> {
  const accepted = acceptDesktopSnapshot(incoming);
  if (!accepted) return;
  const { state, revision } = accepted;
  await writeAuthoritativeStateToDisk(state);
  return revision;
}

function buildPlatformCookieHooks(): PlatformCookieHooks {
  return {
    onBeforeReplacePlatform: (platform) => {
      // Immediately advance authEpoch before cookie replacement starts so in-flight pre-login
      // or old-account stream extractions are cancelled and never delivered after account swap!
      stageDockService?.onAuthPlatformChanged(platform);
      danmakuManager.beginPlatformIdentitySwitch(platform);
      if (platform === 'douyu' || platform === 'bilibili') {
        danmakuAuthRevisions[platform] += 1;
        danmakuManager.setLocalAuthorUid(platform);
      }
    },
    onAfterReplacePlatform: (platform) => {
      stageDockService?.onAuthPlatformChanged(platform);
      danmakuManager.endPlatformIdentitySwitch(platform);
      notifyAuthStatusChanged(platform);
      castServer?.notifyAuthStatusChanged();
    },
  };
}

async function computeAuthStatus(): Promise<AuthStatusMap> {
  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  const danmakuRevisions = { ...danmakuAuthRevisions };
  const [cookies, douyuSendCookies, biliLiveCookies, biliSendCookies] = await Promise.all([
    liveSession.cookies.get({}),
    liveSession.cookies.get({ url: 'https://www.douyu.com' }),
    liveSession.cookies.get({ url: 'https://api.live.bilibili.com/room/v1/Room/get_info' }),
    liveSession.cookies.get({ url: 'https://api.live.bilibili.com/msg/send' }),
  ]);

  const findCookie = (domainKeyword: string, names: string[]) =>
    cookies.find(
      (c) =>
        cookieDomainMatches(c.domain, domainKeyword) &&
        names.includes(c.name) &&
        Boolean(c.value)
    );

  // Require real session tokens scoped to live endpoints rather than bare UID or passport-only cookies (F-15 / A-31).
  const huyaUdbUid = findCookie('huya.com', ['udb_uid']);
  const huyaYyuid = findCookie('huya.com', ['yyuid']);
  const huyaName = findCookie('huya.com', ['username']);
  const huyaLoggedIn = Boolean(huyaUdbUid || (huyaYyuid && huyaName));
  const douyuAuthCookie = douyuSendCookies.find(
    (c) => (c.name === 'acf_auth' || c.name === 'dy_auth') && Boolean(c.value)
  );
  const douyuUid = findCookie('douyu.com', ['acf_uid'])?.value;
  const douyuName = findCookie('douyu.com', ['acf_username', 'acf_uid'])?.value;
  const biliLiveSess = biliLiveCookies.find((c) => c.name === 'SESSDATA' && Boolean(c.value));
  const biliSendSess = biliSendCookies.find((c) => c.name === 'SESSDATA' && Boolean(c.value));
  const biliSendCsrf = biliSendCookies.find((c) => c.name === 'bili_jct' && Boolean(c.value));
  const biliUid = biliLiveCookies.find((c) => c.name === 'DedeUserID' && Boolean(c.value))?.value;
  danmakuManager.setLocalAuthorUid('douyu', douyuAuthCookie ? douyuUid : undefined);
  danmakuManager.setLocalAuthorUid('bilibili', biliLiveSess ? biliUid : undefined);
  const douyinCookie = findCookie('douyin.com', ['sessionid', 'sessionid_ss', 'sid_tt']);
  const douyinUid = findCookie('douyin.com', ['uid_tt'])?.value;
  const xhsCookie = cookies.find(
    (c) =>
      cookieDomainMatches(c.domain, 'xiaohongshu.com') &&
      c.name === 'web_session' &&
      isAuthenticatedXiaohongshuWebSession(c.value)
  );

  const decodeSafe = (val?: string) => {
    if (!val) return undefined;
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };

  return {
    huya: {
      loggedIn: huyaLoggedIn,
      accountHint: huyaLoggedIn ? decodeSafe(huyaName?.value) || `UID ${(huyaUdbUid ?? huyaYyuid)!.value}` : undefined,
    },
    douyu: {
      loggedIn: Boolean(douyuAuthCookie),
      accountHint: douyuAuthCookie ? decodeSafe(douyuName) || '已验证' : undefined,
      danmakuAuth: {
        ready: Boolean(douyuAuthCookie),
        revision: danmakuRevisions.douyu,
      },
    },
    bilibili: {
      loggedIn: Boolean(biliLiveSess),
      accountHint: biliLiveSess ? (biliUid ? `UID ${biliUid}` : '已验证') : undefined,
      danmakuAuth: {
        ready: Boolean(biliSendSess && biliSendCsrf),
        revision: danmakuRevisions.bilibili,
      },
    },
    douyin: {
      loggedIn: Boolean(douyinCookie),
      accountHint: douyinCookie ? (douyinUid ? '账号已登录' : '已验证') : undefined,
    },
    xiaohongshu: {
      loggedIn: Boolean(xhsCookie),
      accountHint: xhsCookie ? '账号已登录' : undefined,
    },
  };
}

const pendingAuthEpochPlatforms = new Set<PlatformId>();
let pendingAuthEpochAll = false;

function notifyAuthStatusChanged(changedPlatform?: PlatformId): void {
  // Synchronously accumulate changed platforms and bump authEpoch immediately without waiting for
  // the 400ms UI debounce or skipping same-label account swaps (e.g. XHS Account A -> Account B).
  if (changedPlatform) {
    pendingAuthEpochPlatforms.add(changedPlatform);
    stageDockService?.onAuthPlatformChanged(changedPlatform);
  } else {
    pendingAuthEpochAll = true;
    stageDockService?.onAuthPlatformChanged(undefined);
  }
  if (authSyncTimer) clearTimeout(authSyncTimer);
  authSyncTimer = setTimeout(() => {
    const flushedAll = pendingAuthEpochAll;
    const flushedPlatforms = [...pendingAuthEpochPlatforms];
    pendingAuthEpochAll = false;
    pendingAuthEpochPlatforms.clear();
    void computeAuthStatus().then((status) => {
      const serialized = JSON.stringify(status);
      if (serialized === lastEmittedAuthJson) return;
      lastEmittedAuthJson = serialized;
      if (flushedAll) {
        stageDockService?.onAuthPlatformChanged(undefined);
      } else {
        for (const p of flushedPlatforms) {
          stageDockService?.onAuthPlatformChanged(p);
        }
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:auth-changed', {
          status,
          changedPlatform,
        });
      }
      if (changedPlatform) {
        const popup = loginWindows.get(changedPlatform);
        if (popup && !popup.isDestroyed() && status[changedPlatform].loggedIn) {
          popup.setTitle(`${PLATFORMS[changedPlatform].name} — 登录成功！可关闭窗口（已解锁高画质 Cookie）`);
        }
      }
    });
  }, 400);
}

// Ad-source & P2P upload domains/paths (based on douyu-p2p-block, Huya-Ad-Skipper, better-douyin & live telemetry traces)
// Passing explicit URL patterns lets Chromium filter in C++ inside the Network Service without waking main-process JS
// on every normal video chunk / image / API request (critical for Douyin / Bilibili smooth playback).
const AD_AND_BLOAT_FILTER_URLS = [
  '*://*.va.huya.com/*',
  '*://*.p2p.huya.com/*',
  '*://statwup.huya.com/*',
  '*://ylog.huya.com/*',
  '*://stat.huya.com/*',
  '*://ad.huya.com/*',
  '*://*.ourdvsss.com/live*',
  '*://api.galaxyclouds.cn/p2p*',
  '*://*.congyicn.com/*',
  '*://proxy-tel-s.alicdn.com/f/pcdn*',
  '*://sdkapi.douyucdn.cn/p2p*',
  '*://dot.douyu.com/*',
  '*://rtb.douyu.com/*',
  '*://wan.douyu.com/*',
  '*://cm.bilibili.com/*',
  '*://data.bilibili.com/*',
  '*://*.hdslb.com/*bili-collect*',
  '*://*.bilibili.com/*bili-collect*',
  '*://*.bilibili.com/*reporter-pb/*',
  '*://ad.toutiao.com/*',
  '*://analytics.oceanengine.com/*',
  '*://mon.snssdk.com/*',
  '*://mon.zijieapi.com/*',
  '*://is.snssdk.com/ad*',
  '*://*.snssdk.com/*pangolin-sdk*',
  '*://*.doubleclick.net/*',
  '*://*.googlesyndication.com/*',
  '*://*.googleadservices.com/*',
  '*://*.google-analytics.com/*',
  '*://*.googletagmanager.com/*',
  '*://hm.baidu.com/*',
  '*://*.cnzz.com/*',
  '*://pos.baidu.com/*',
  '*://cpro.baidu.com/*',
  '*://*.tanx.com/*',
  '*://*/*.svga',
  '*://*/*.svga?*',
  '*://*.huya.com/*sidebarNavGroup/*',
  '*://*.msstatic.com/*sidebarNavGroup/*',
  '*://*.huya.com/*anchorpost/*',
  '*://*.msstatic.com/*anchorpost/*',
  '*://*.hdslb.com/*bfs/activity-plat/*',
  '*://activity.hdslb.com/blackboard/*',
];

const HARD_AD_AND_P2P_RE =
  /(\.va\.huya\.com|\.p2p\.huya\.com|statwup\.huya\.com|ylog\.huya\.com|stat\.huya\.com|ad\.huya\.com|ourdvsss\.com\/live\?msg=getpeer|api\.galaxyclouds\.cn\/p2p|congyicn\.com\/(?:FlashP2PMonitorNew|dist\/yhp2p)|proxy-tel-s\.alicdn\.com\/f\/pcdn|sdkapi\.douyucdn\.cn\/p2p|dot\.douyu\.com|rtb\.douyu\.com|wan\.douyu\.com|cm\.bilibili\.com|data\.bilibili\.com|bili-collect\.js|reporter-pb\/|ad\.toutiao\.com|analytics\.oceanengine\.com|mon\.snssdk\.com|mon\.zijieapi\.com|is\.snssdk\.com\/ad|pangolin-sdk|doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|hm\.baidu\.com|cnzz\.com|pos\.baidu\.com|cpro\.baidu\.com|tanx\.com)/i;

const BLOAT_BLOCK_RE =
  /(\.svga(\?|$)|sidebarNavGroup\/|anchorpost\/|bfs\/activity-plat\/|activity\.hdslb\.com\/blackboard\/)/i;

const AUTH_COOKIE_NAMES_BY_PLATFORM: Record<PlatformId, Set<string>> = {
  huya: new Set(['yyuid', 'udb_uid', 'username']),
  douyu: new Set(['acf_auth', 'dy_auth', 'acf_uid', 'acf_username']),
  bilibili: new Set(['SESSDATA', 'DedeUserID', 'bili_jct']),
  douyin: new Set(['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']),
  xiaohongshu: new Set(['web_session']),
};

let mobileHeaderHookWide = false;

function refreshLiveSessionHeaderHooks(force = false): void {
  const needWide = mobileWebContentsIds.size > 0;
  if (!force && needWide === mobileHeaderHookWide) return;
  mobileHeaderHookWide = needWide;

  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  const urls = needWide
    ? ['http://*/*', 'https://*/*']
    : [
        'https://api.live.bilibili.com/*',
        'https://api.bilibili.com/*',
        'https://www.douyu.com/*',
      ];

  liveSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    const isMobileWeb =
      needWide &&
      typeof details.webContentsId === 'number' &&
      mobileWebContentsIds.has(details.webContentsId);
    const needsBiliOrDouyuHeaders =
      details.url.startsWith('https://api.live.bilibili.com/') ||
      details.url.startsWith('https://api.bilibili.com/') ||
      details.url.startsWith('https://www.douyu.com/');

    if (!isMobileWeb && !needsBiliOrDouyuHeaders) {
      callback({});
      return;
    }

    const headers = { ...details.requestHeaders };

    if (isMobileWeb) {
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === 'sec-ch-ua' ||
          lower === 'sec-ch-ua-full-version-list' ||
          lower === 'sec-ch-ua-platform-version'
        ) {
          delete headers[key];
        }
      }
      headers['Sec-CH-UA-Mobile'] = '?1';
      headers['Sec-CH-UA-Platform'] = '"iOS"';
    }

    if (needsBiliOrDouyuHeaders) {
      const hasRef = Object.keys(headers).some((k) => k.toLowerCase() === 'referer');
      const hasOrigin = Object.keys(headers).some((k) => k.toLowerCase() === 'origin');
      if (details.url.includes('douyu.com')) {
        if (!hasRef) headers['Referer'] = 'https://www.douyu.com/';
        if (!hasOrigin) headers['Origin'] = 'https://www.douyu.com';
      } else {
        if (!hasRef) headers['Referer'] = 'https://live.bilibili.com/';
        if (!hasOrigin) headers['Origin'] = 'https://live.bilibili.com';
      }
    }

    callback({ requestHeaders: headers });
  });
}

function setMobileWebContentsFlag(webContentsId: number, isMobile: boolean): void {
  const changed = isMobile
    ? !mobileWebContentsIds.has(webContentsId)
    : mobileWebContentsIds.has(webContentsId);
  if (!changed) return;
  if (isMobile) {
    mobileWebContentsIds.add(webContentsId);
  } else {
    mobileWebContentsIds.delete(webContentsId);
  }
  refreshLiveSessionHeaderHooks(false);
}

function isAllowedSessionPermission(permission: string): boolean {
  return (
    permission === 'fullscreen' ||
    permission === 'media' ||
    permission === 'mediaKeySystem' ||
    permission === 'pointerLock' ||
    permission === 'clipboard-sanitized-write'
  );
}

function configureLiveSession(): void {
  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  liveSession.setUserAgent(DEFAULT_UA);

  // Intercept only ad sources, P2P upload nodes, telemetry beacons, and heavy promo bloat
  liveSession.webRequest.onBeforeRequest({ urls: AD_AND_BLOAT_FILTER_URLS }, (details, callback) => {
    if (details.resourceType !== 'mainFrame' && HARD_AD_AND_P2P_RE.test(details.url)) {
      callback({ cancel: true });
      return;
    }
    if (
      details.resourceType !== 'mainFrame' &&
      details.resourceType !== 'subFrame' &&
      details.resourceType !== 'stylesheet' &&
      details.resourceType !== 'media' &&
      details.resourceType !== 'webSocket' &&
      BLOAT_BLOCK_RE.test(details.url)
    ) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });

  // Narrow Referer/Origin hook by default; widens automatically only while a mobile-mode webview is open
  refreshLiveSessionHeaderHooks(true);

  // Explicitly approve fullscreen, media, DRM (mediaKeySystem), pointerLock & copy-link clipboard write inside webviews
  liveSession.setPermissionCheckHandler((_wc, permission) => isAllowedSessionPermission(permission));
  liveSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isAllowedSessionPermission(permission));
  });

  liveSession.cookies.on('changed', (_event, cookie, cause, removed) => {
    castServer?.notifyAuthStatusChanged();
    // Ignore transient overwrite removals & non-auth tracking cookie rotations (e.g. Douyin msToken/ttwid)
    if (removed && cause === 'overwrite') return;
    const changedPlatform = getPlatformForCookieDomain(cookie.domain);
    if (changedPlatform && AUTH_COOKIE_NAMES_BY_PLATFORM[changedPlatform].has(cookie.name)) {
      if (changedPlatform === 'douyu' || changedPlatform === 'bilibili') {
        if (DANMAKU_AUTH_COOKIE_NAMES[changedPlatform].has(cookie.name)) {
          danmakuAuthRevisions[changedPlatform] += 1;
          // Cancel queued sends on live auth cookie rotation too (A-09).
          danmakuManager.cancelPlatformSends(changedPlatform);
        }
        danmakuManager.setLocalAuthorUid(changedPlatform);
      }
      notifyAuthStatusChanged(changedPlatform);
    }
  });
}

const TRUSTED_THIRD_PARTY_OAUTH_DOMAINS = [
  'open.weixin.qq.com',
  'wx.qq.com',
  'graph.qq.com',
  'ptlogin2.qq.com',
  'ssl.ptlogin2.qq.com',
  'xui.ptlogin2.qq.com',
  'api.weibo.com',
  'passport.weibo.com',
];

const TRUSTED_LIVE_AUTH_PLATFORM_DOMAINS: Array<[string, PlatformId]> = [
  ['huya.com', 'huya'],
  ['yy.com', 'huya'],
  ['douyu.com', 'douyu'],
  ['bilibili.com', 'bilibili'],
  ['douyin.com', 'douyin'],
  ['xiaohongshu.com', 'xiaohongshu'],
];

function isTrustedAuthNavigationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_THIRD_PARTY_OAUTH_DOMAINS.some((d) => cookieDomainMatches(host, d))) {
      return true;
    }
    return TRUSTED_LIVE_AUTH_PLATFORM_DOMAINS.some(([d]) => cookieDomainMatches(host, d));
  } catch {
    return false;
  }
}

function classifyTrustedAuthPopupUrl(
  rawUrl: string,
  fallbackPlatform?: PlatformId
): { allowed: boolean; isThirdPartyOAuth: boolean; platform?: PlatformId } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      return { allowed: false, isThirdPartyOAuth: false };
    }
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_THIRD_PARTY_OAUTH_DOMAINS.some((d) => cookieDomainMatches(host, d))) {
      return {
        allowed: true,
        isThirdPartyOAuth: true,
        platform: fallbackPlatform,
      };
    }

    const matchedPlatformEntry = TRUSTED_LIVE_AUTH_PLATFORM_DOMAINS.find(([d]) =>
      cookieDomainMatches(host, d)
    );
    if (!matchedPlatformEntry) {
      return { allowed: false, isThirdPartyOAuth: false };
    }

    const isDedicatedAuthSubdomain =
      /^(?:passport|login|account|accounts|sso|udb|i)\./i.test(host);
    const hasAuthPathSegment =
      /(?:^|\/|[._-])(?:passport|login|oauth|authorize|qrcode|qrlogin|sso)(?:\/|$|[._-])/i.test(
        parsed.pathname.toLowerCase()
      );
    if (!isDedicatedAuthSubdomain && !hasAuthPathSegment) {
      return { allowed: false, isThirdPartyOAuth: false };
    }

    return {
      allowed: true,
      isThirdPartyOAuth: false,
      platform: matchedPlatformEntry[1] ?? fallbackPlatform,
    };
  } catch {
    return { allowed: false, isThirdPartyOAuth: false };
  }
}

function openAuthPopupWindow(
  targetUrl: string,
  title?: string,
  platform?: PlatformId,
  allowDuplicatePopup = false
): void {
  if (platform && !allowDuplicatePopup) {
    const existing = loginWindows.get(platform);
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
  }

  const popup = new BrowserWindow({
    width: 1080,
    height: 760,
    parent: mainWindow ?? undefined,
    title: title || '平台账号登录（Cookie 自动同步至所有画面）',
    backgroundColor: '#111318',
    autoHideMenuBar: true,
    webPreferences: {
      partition: LIVEHUB_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  popup.webContents.setUserAgent(DEFAULT_UA);

  // Restrict child popups & top-level navigations strictly to HTTPS platform auth & trusted OAuth providers
  popup.webContents.on('will-navigate', (navEvent, navigationUrl) => {
    if (!isTrustedAuthNavigationUrl(navigationUrl)) {
      navEvent.preventDefault();
    }
  });

  popup.webContents.setWindowOpenHandler(({ url }) => {
    const authCheck = classifyTrustedAuthPopupUrl(url, platform);
    if (authCheck.allowed) {
      openAuthPopupWindow(
        url,
        authCheck.isThirdPartyOAuth ? '第三方快捷授权登录' : undefined,
        authCheck.platform ?? platform,
        true
      );
    }
    return { action: 'deny' };
  });

  extraWindows.add(popup);
  popup.on('closed', () => {
    extraWindows.delete(popup);
  });

  if (platform) {
    if (!allowDuplicatePopup) {
      loginWindows.set(platform, popup);
    }
    popup.on('closed', () => {
      if (!allowDuplicatePopup && loginWindows.get(platform) === popup) {
        loginWindows.delete(platform);
      }
      if (!isQuitting) {
        notifyAuthStatusChanged(platform);
      }
    });
  }

  void popup.loadURL(targetUrl).catch(() => {});
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function loadBundledAppIcon(targetSize?: number): Electron.NativeImage | null {
  const candidates = [
    path.join(__dirname, '..', '..', 'dist', 'icon.png'),
    path.join(__dirname, '..', '..', 'public', 'icon.png'),
    path.join(__dirname, '..', '..', 'build', 'icon.png'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) {
        return targetSize
          ? img.resize({ width: targetSize, height: targetSize, quality: 'best' })
          : img;
      }
    } catch {
      // Fall through to next candidate
    }
  }
  return null;
}

function createTrayIconImage(targetSize = 32): Electron.NativeImage {
  const bundled = loadBundledAppIcon(targetSize);
  if (bundled) return bundled;

  // Fallback procedural rounded-square blue-purple prism icon with a white play triangle
  const w = 32;
  const h = 32;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * 4 + 1);
    raw[rowStart] = 0; // filter byte
    for (let x = 0; x < w; x++) {
      const px = rowStart + 1 + x * 4;
      const nx = (x + 0.5) / w;
      const ny = (y + 0.5) / h;
      // Rounded square SDF (radius 7/32)
      const dx = Math.max(0, Math.abs(nx - 0.5) - 0.27);
      const dy = Math.max(0, Math.abs(ny - 0.5) - 0.27);
      const dist = Math.hypot(dx, dy);
      const radius = 0.21;
      if (dist <= radius + 0.025) {
        const edgeAlpha = dist <= radius ? 1 : Math.max(0, 1 - (dist - radius) / 0.025);
        // Gradient #007aff -> #5856d6 -> #af52de
        const t = Math.min(1, Math.max(0, (nx + ny) * 0.5));
        let r = Math.round(0 + t * 145);
        let g = Math.round(122 - t * 38);
        let b = Math.round(255 - t * 33);
        // White play triangle inside
        const tx = (nx - 0.37) / 0.34;
        const ty = Math.abs(ny - 0.5) / 0.23;
        if (tx >= 0 && tx <= 1 && ty <= 1 - tx) {
          r = 255;
          g = 255;
          b = 255;
        }
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        raw[px + 3] = Math.round(edgeAlpha * 255);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

function syncDanmakuVisibility(): void {
  const windowHidden =
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !mainWindow.isVisible() ||
    mainWindow.isMinimized();
  const effectiveHidden = isBossHidden || windowHidden;
  danmakuManager.setRendererHidden(effectiveHidden);
  stageDockService?.onMainWindowVisibilityChanged(!windowHidden);
  // The tracker emits one full snapshot on restore, even if both show and restore fire.
  mainWatchStatsTracker.setWindowVisibility({
    hidden: windowHidden,
    bossHidden: isBossHidden,
  });
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('livehub:window-visibility', {
        hidden: windowHidden,
        bossHidden: isBossHidden,
      });
    } catch {
      // Ignore if webContents is not ready yet
    }
  }
}

function showMainWindow(): void {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (isBossHidden) {
    isBossHidden = false;
    try {
      mainWindow.webContents.setAudioMuted(false);
    } catch {
      // Ignore
    }
    stageDockService?.onBossHiddenChanged(false);
    mainWindow.webContents.send('livehub:boss-toggled', false);
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  syncDanmakuVisibility();
  updateTrayMenu();
}

function updateTrayMenu(): void {
  if (!tray) return;
  const bossShortcutLabel = formatBossKeyShortcut(currentBossShortcut, process.platform) || '无';
  const visible = Boolean(
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && !isBossHidden
  );
  const menu = Menu.buildFromTemplate([
    {
      label: visible ? '隐藏到托盘' : '显示 YourOwn Live 主窗口',
      click: () => {
        if (visible) {
          mainWindow?.hide();
          updateTrayMenu();
        } else {
          showMainWindow();
        }
      },
    },
    {
      label: isBossHidden ? `退出老板键恢复 (${bossShortcutLabel})` : `老板键一键静音隐藏 (${bossShortcutLabel})`,
      click: () => {
        toggleBossMode();
      },
    },
    {
      label: miniWindowController?.getState().active ? '返回主窗口（退出小窗）' : '小窗播放',
      click: () => {
        showMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('livehub:tray-action', 'toggle-mini-window');
        }
      },
    },
    {
      label: '全局静音 / 恢复声音',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('livehub:tray-action', 'toggle-mute');
        }
      },
    },
    {
      label: '大屏投屏与手机遥控',
      click: () => {
        showMainWindow();
        void miniWindowController?.setMiniMode(false).finally(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:tray-action', 'open-cast');
          }
        });
      },
    },
    {
      label: '观看时长统计',
      click: () => {
        showMainWindow();
        void miniWindowController?.setMiniMode(false).finally(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:tray-action', 'open-watch-stats');
          }
        });
      },
    },
    {
      label: '账号管理与诊断日志',
      click: () => {
        showMainWindow();
        void miniWindowController?.setMiniMode(false).finally(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:tray-action', 'open-settings');
          }
        });
      },
    },
    { type: 'separator' },
    {
      label: '退出 YourOwn Live',
      click: () => {
        void shutdownAndExit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray(): void {
  if (tray) return;
  try {
    const icon = createTrayIconImage();
    if (isMac) {
      const menuBarIcon = icon.resize({ width: 16, height: 16, quality: 'best' });
      menuBarIcon.addRepresentation({ scaleFactor: 2, buffer: icon.toPNG() });
      tray = new Tray(menuBarIcon);
    } else {
      tray = new Tray(icon);
      tray.on('click', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (isBossHidden || !mainWindow.isVisible() || mainWindow.isMinimized()) {
          showMainWindow();
        } else {
          mainWindow.focus();
        }
      });
    }
    tray.setToolTip('YourOwn Live — 打造你的纯净无广告直播看播台');
    updateTrayMenu();
  } catch (err) {
    recordDiagnostic(
      'warn',
      'window',
      `系统托盘初始化失败：${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function applyWindowChromeTo(
  win: BrowserWindow | null | undefined,
  mode: 'normal' | 'mini' | 'stage-dock',
  isDark = currentWindowDarkTheme
): void {
  if (!win || win.isDestroyed()) return;
  try {
    win.setBackgroundColor(mode === 'mini' ? '#000000' : (isDark ? '#0c0c0f' : '#f3f3f6'));
    if (!isMac) {
      win.setTitleBarOverlay({
        color: '#00000000',
        symbolColor: mode === 'mini' ? '#ececef' : (isDark ? '#ececef' : '#18181b'),
        height: mode === 'mini' ? 30 : mode === 'stage-dock' ? 44 : 48,
      });
    }
  } catch {
    // Ignore on unsupported platforms
  }
}

function applyWindowChrome(mode: 'normal' | 'mini', isDark = currentWindowDarkTheme): void {
  applyWindowChromeTo(mainWindow, mode, isDark);
}

function exitPlayerWindowFullscreenNow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (playerWindowFullscreen === 'reentering') {
    playerWindowFullscreen = 'leaving';
  } else if (playerWindowFullscreen === 'active') {
    playerWindowFullscreen = 'leaving';
    mainWindow.setFullScreen(false);
  }
}

function ensureMiniWindowController(): MiniWindowController {
  if (miniWindowController) return miniWindowController;
  miniWindowController = new MiniWindowController({
    isMac,
    isAvailable: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    isFullScreen: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()),
    isPlayerFullScreen: () => playerWindowFullscreen !== null,
    exitPlayerFullScreen: () => exitPlayerWindowFullscreenNow(),
    waitForLeaveFullScreen: (timeoutMs) =>
      new Promise<boolean>((resolve) => {
        const win = mainWindow;
        if (!win || win.isDestroyed() || !win.isFullScreen()) {
          resolve(true);
          return;
        }
        let settled = false;
        const finish = (left: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!win.isDestroyed()) {
            win.removeListener('leave-full-screen', onLeave);
          }
          resolve(left);
        };
        const onLeave = () => finish(true);
        const timer = setTimeout(() => {
          finish(!win.isDestroyed() && !win.isFullScreen());
        }, timeoutMs);
        win.once('leave-full-screen', onLeave);
      }),
    isFullScreenable: () =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreenable()),
    setFullScreenable: (flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setFullScreenable(flag);
    },
    isMaximized: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()),
    isMinimized: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized()),
    isVisible: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    unmaximize: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.unmaximize();
    },
    waitForUnmaximize: (timeoutMs) =>
      new Promise<boolean>((resolve) => {
        const win = mainWindow;
        if (!win || win.isDestroyed() || !win.isMaximized()) {
          resolve(true);
          return;
        }
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!win.isDestroyed()) {
            win.removeListener('unmaximize', onUnmax);
          }
          resolve(ok);
        };
        const onUnmax = () => finish(true);
        const timer = setTimeout(() => {
          finish(!win.isDestroyed() && !win.isMaximized());
        }, timeoutMs);
        win.once('unmaximize', onUnmax);
      }),
    maximize: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.maximize();
    },
    getBounds: () => mainWindow!.getBounds(),
    getNormalBounds: () => mainWindow!.getNormalBounds(),
    setBounds: (b) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBounds(b, false);
    },
    setMinimumSize: (w, h) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMinimumSize(w, h);
    },
    isAlwaysOnTop: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
    setAlwaysOnTop: (flag, level = 'floating') => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(flag, level);
      }
    },
    isMaximizable: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximizable()),
    setMaximizable: (flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMaximizable(flag);
    },
    isMinimizable: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimizable()),
    setMinimizable: (flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMinimizable(flag);
    },
    setWindowButtonVisibility: (visible) => {
      if (isMac && mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setWindowButtonVisibility === 'function') {
        mainWindow.setWindowButtonVisibility(visible);
      }
    },
    setAspectRatio: (ratio) => {
      if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setAspectRatio === 'function') {
        mainWindow.setAspectRatio(ratio);
      }
    },
    applyWindowChrome: (mode) => applyWindowChrome(mode, currentWindowDarkTheme),
    getCurrentDisplayWorkArea: () => {
      const refBounds = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : { x: 0, y: 0, width: 1280, height: 720 };
      return screen.getDisplayMatching(refBounds).workArea;
    },
    getAllDisplayWorkAreas: () => screen.getAllDisplays().map((d) => d.workArea),
    getSavedMiniBounds: () => latestMiniWindowBounds,
    saveMiniBounds: (b) => {
      latestMiniWindowBounds = b;
    },
    onStateChanged: (nextState: MiniWindowState) => {
      // Keep StageDock suspended throughout 'entering', 'mini', AND 'leaving' until phase returns to 'normal'
      void stageDockService?.onMiniModeChanging(nextState.phase !== 'normal');
      if (mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.webContents.send('livehub:mini-mode-changed', nextState);
        } catch {
          // Ignore if webContents is not ready
        }
      }
      updateTrayMenu();
    },
  });
  return miniWindowController;
}

const handleDisplayMetricsChange = () => {
  miniWindowController?.ensureMiniBoundsVisible();
  stageDockService?.onDisplayTopologyChanged();
};

function captureWindowBounds(): void {
  if (!stateAuthority || !mainWindow || mainWindow.isDestroyed()) return;
  if (miniWindowController?.canCaptureMiniBounds()) {
    miniWindowController.captureCurrentMiniBounds();
    return;
  }
  if (miniWindowController && !miniWindowController.canCaptureNormalBounds()) {
    return;
  }
  if (mainWindow.isFullScreen() || mainWindow.isMinimized()) return;
  const isMaximized = mainWindow.isMaximized();
  const b = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  latestWindowBounds = {
    x: b.x,
    y: b.y,
    width: Math.max(NORMAL_WINDOW_MIN_WIDTH, b.width),
    height: Math.max(NORMAL_WINDOW_MIN_HEIGHT, b.height),
    isMaximized,
  };
}

function scheduleBoundsPersist(): void {
  captureWindowBounds();
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    const auth = stateAuthority?.getState() ?? lastSavedState;
    if (auth && !isQuitting) {
      void writeAuthoritativeStateToDisk(auth);
    }
  }, 600);
}

function validateSavedBounds(saved?: WindowBounds): WindowBounds {
  const fallback: WindowBounds = { width: 1480, height: 920, isMaximized: false };
  if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) {
    return fallback;
  }
  const width = Math.max(980, Math.round(saved.width));
  const height = Math.max(620, Math.round(saved.height));
  if (typeof saved.x === 'number' && typeof saved.y === 'number') {
    const displays = screen.getAllDisplays();
    const visibleOnAny = displays.some((d) => {
      const wa = d.workArea;
      return (
        saved.x! + width > wa.x + 80 &&
        saved.x! < wa.x + wa.width - 80 &&
        saved.y! + height > wa.y + 60 &&
        saved.y! < wa.y + wa.height - 60
      );
    });
    if (visibleOnAny) {
      return {
        x: Math.round(saved.x),
        y: Math.round(saved.y),
        width,
        height,
        isMaximized: Boolean(saved.isMaximized),
      };
    }
  }
  return { width, height, isMaximized: Boolean(saved.isMaximized) };
}

function shutdownAndExit(options?: { relaunch?: boolean; exitCode?: number }): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  isQuitting = true;
  shutdownPromise = (async () => {
    let hadFlushError = false;
    const requestedExitCode = options?.exitCode ?? 0;
    // Only enforce the hard 15s exit deadline in headless mode so desktop save-confirmation
    // dialogs are never forcibly killed while the user is choosing (A-04).
    const deadlineTimer = isHeadless
      ? setTimeout(() => {
          console.error('[YourOwn Live] 退出落盘超过总期限 (15s)，强制退出');
          app.exit(1);
        }, 15_000)
      : undefined;
    deadlineTimer?.unref?.();

    try {
      getHotUpdateRuntimeInfo().cancelStartupAttempt?.();
      statePersistence.pauseRetries();
      if (headlessRecoveryTimer) {
        clearInterval(headlessRecoveryTimer);
        headlessRecoveryTimer = null;
      }
      void cancelActiveUpdateDownload();

      if (boundsSaveTimer) {
        clearTimeout(boundsSaveTimer);
        boundsSaveTimer = null;
      }
      if (authSyncTimer) {
        clearTimeout(authSyncTimer);
        authSyncTimer = null;
      }

      if (!isHeadless) {
        captureWindowBounds();
        await stageDockService?.shutdown().catch(() => {});
      }

      // Ask renderer to flush any unsaved state and await its acknowledgement before closing
      if (!isHeadless && mainWindow && !mainWindow.isDestroyed()) {
        try {
          const ackPromise = new Promise<void>((resolve) => {
            beforeCloseAckResolver = resolve;
          });
          mainWindow.webContents.send('livehub:before-close');
          await Promise.race([
            ackPromise,
            new Promise<void>((resolve) => setTimeout(resolve, 2500)),
          ]);
        } catch {
          // Ignore
        } finally {
          beforeCloseAckResolver = null;
        }
      }

      if (headlessAdminServer) {
        await headlessAdminServer.shutdown().catch((err) => {
          hadFlushError = true;
          console.error('[YourOwn Live] 关闭管理后台失败', err);
        });
        headlessAdminServer = null;
      }

      // Stop accepting new cookie transactions and wait for in-flight replacements before flushing (A-05).
      const cookiesDrained = await platformCookieController.beginShutdownAndDrain(5000).catch(() => false);
      if (!cookiesDrained) {
        hadFlushError = true;
        console.error('[YourOwn Live] 等待在途 Cookie 事务完成超时');
      }

      if (castServer) {
        await castServer.shutdown().catch((err) => {
          hadFlushError = true;
          console.error('[YourOwn Live] 关闭投屏网关失败', err);
        });
      }

      if (pairedDeviceStore) {
        const drained = await pairedDeviceStore.drain(3000).catch(() => false);
        if (!drained) {
          hadFlushError = true;
          console.error('[YourOwn Live] 配对设备记录落盘失败或超时');
        }
      }

      const statsFlushed = await mainWatchStatsTracker.flushAsync().catch(() => false);
      if (!statsFlushed && isHeadless) {
        hadFlushError = true;
        console.error('[YourOwn Live] 观看统计落盘失败');
      }
      mainWatchStatsTracker.dispose();

      if (stateAuthority || lastSavedState || statePersistence.isReadOnlyRecovery) {
        if (isHeadless) {
          // Headless mode never opens modal dialogs (F-07).
          const stateResult = await statePersistence.flushForQuit(4000);
          if (stateResult !== 'saved' && stateResult !== 'read-only') {
            hadFlushError = true;
            console.error(`[YourOwn Live] 无头状态落盘未完成：${stateResult}`);
          }
        } else {
          await finishStateSaveForQuit(statePersistence, () => {
            const win = mainWindow;
            return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !isBossHidden ? win : undefined;
          }, async (result, parent) => {
            const dialogOpts = {
              type: 'warning' as const,
              title: '状态尚未保存',
              message: result === 'timeout' ? '等待保存超时' : '无法将最新状态写入磁盘',
              detail: '可以重试保存，或放弃本次尚未保存的改动后退出。',
              buttons: ['重试保存', '放弃改动并退出'],
              defaultId: 0,
              cancelId: 0,
            };
            const choice = await (parent ? dialog.showMessageBox(parent, dialogOpts) : dialog.showMessageBox(dialogOpts));
            return choice.response === 0;
          });
        }
      }

      let watchStatsTimeout: NodeJS.Timeout | undefined;
      let watchStatsIdle = false;
      try {
        watchStatsIdle = await Promise.race([
          watchStatsPersistence.waitForIdle().then(() => true, () => false),
          new Promise<boolean>((resolve) => {
            watchStatsTimeout = setTimeout(() => resolve(false), 3000);
            watchStatsTimeout.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(watchStatsTimeout);
      }
      if (!watchStatsIdle) {
        hadFlushError = true;
        console.error('[YourOwn Live] 等待观看统计写盘队列完成超时或失败');
      }

      danmakuManager.stopAll();
      cleanupStreamExtractor();
      if (!isHeadless) {
        globalShortcut.unregisterAll();
        screen.removeListener('display-added', handleDisplayMetricsChange);
        screen.removeListener('display-removed', handleDisplayMetricsChange);
        screen.removeListener('display-metrics-changed', handleDisplayMetricsChange);
      }

      if (tray) {
        try {
          tray.destroy();
        } catch {
          // Ignore
        }
        tray = null;
      }

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
      }

      for (const win of Array.from(loginWindows.values())) {
        if (!win.isDestroyed()) win.destroy();
      }
      loginWindows.clear();

      for (const win of Array.from(extraWindows)) {
        if (!win.isDestroyed()) win.destroy();
      }
      extraWindows.clear();

      for (const wc of webContents.getAllWebContents()) {
        try {
          if (wc.getType() === 'webview' && !wc.isDestroyed()) {
            wc.setAudioMuted(true);
            wc.close({ waitForBeforeUnload: false });
          }
        } catch {
          // Ignore already-disposed webContents
        }
      }

      try {
        const liveSession = session.fromPartition(LIVEHUB_PARTITION);
        liveSession.flushStorageData();
        const cookiesFlushed = await flushCookiesBounded(liveSession, 3000);
        if (!cookiesFlushed) {
          hadFlushError = true;
          console.error('[YourOwn Live] Cookie 存储刷盘超时或失败');
        }
      } catch (err) {
        hadFlushError = true;
        console.error('[YourOwn Live] Cookie 存储刷盘失败', err);
      }

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.destroy();
      }
      mainWindow = null;

      if (options?.relaunch) {
        app.releaseSingleInstanceLock();
        app.relaunch();
      }
    } catch (err) {
      hadFlushError = true;
      console.error('[YourOwn Live] 退出流程异常：', err);
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      app.exit(requestedExitCode !== 0 ? requestedExitCode : (isHeadless && hadFlushError ? 1 : 0));
    }
  })();
  return shutdownPromise;
}

function toggleBossMode(): boolean {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return false;
  if (isBossHidden) {
    showMainWindow();
    return false;
  }
  isBossHidden = true;
  try {
    mainWindow.webContents.setAudioMuted(true);
  } catch {
    // Ignore
  }
  mainWindow.hide();
  stageDockService?.onBossHiddenChanged(true);
  syncDanmakuVisibility();
  mainWindow.webContents.send('livehub:boss-toggled', true);
  updateTrayMenu();
  return true;
}

function registerBossShortcut(shortcut: string): { ok: boolean; error?: string } {
  try {
    globalShortcut.unregisterAll();
    const trimmed = shortcut.trim();
    if (!trimmed) {
      currentBossShortcut = '';
      updateTrayMenu();
      return { ok: true };
    }
    const success = globalShortcut.register(trimmed, () => {
      toggleBossMode();
    });
    if (!success) {
      if (currentBossShortcut && currentBossShortcut !== trimmed) {
        globalShortcut.register(currentBossShortcut, () => {
          toggleBossMode();
        });
      }
      const label = formatBossKeyShortcut(trimmed, process.platform);
      return { ok: false, error: `快捷键 ${label} 注册失败，可能被其他软件占用` };
    }
    currentBossShortcut = trimmed;
    updateTrayMenu();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '快捷键格式无效',
    };
  }
}

function openReleasePage(): Promise<boolean> {
  return openSafeExternalUrl(RELEASES_PAGE_URL);
}

function configureApplicationMenu(): void {
  if (!isMac) {
    Menu.setApplicationMenu(null);
    return;
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { label: '检查更新...', click: () => {
          showMainWindow();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:menu-check-updates');
          }
        } },
        { label: '在 GitHub Releases 查看更新', click: () => void openReleasePage() },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu', label: '编辑' },
    {
      role: 'windowMenu',
      label: '窗口',
      submenu: [
        { label: '显示主窗口', click: showMainWindow },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'togglefullscreen' },
        { role: 'close' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]));
}

function createMainWindow(initialState: PersistedState): void {
  const bounds = validateSavedBounds(latestWindowBounds ?? initialState.settings.windowBounds);
  const startDark = initialState.settings.theme === 'dark';
  currentWindowDarkTheme = startDark;
  playerWindowFullscreen = null;
  ensureMiniWindowController();

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 980,
    minHeight: 620,
    title: 'YourOwn Live — 打造你的纯净无广告直播看播台',
    icon: createTrayIconImage(256),
    backgroundColor: startDark ? '#0c0c0f' : '#f3f3f6',
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 17 } }
      : {
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: startDark ? '#ececef' : '#18181b',
            height: 48,
          },
        }),
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });

  if (bounds.isMaximized) {
    mainWindow.maximize();
  }
  captureWindowBounds();

  mainWindow.on('resize', scheduleBoundsPersist);
  mainWindow.on('move', scheduleBoundsPersist);
  mainWindow.on('maximize', scheduleBoundsPersist);
  mainWindow.on('unmaximize', () => {
    miniWindowController?.handleNativeUnmaximize();
    scheduleBoundsPersist();
  });
  mainWindow.on('enter-full-screen', () => {
    miniWindowController?.handleUnexpectedFullScreenEnter();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:fullscreen-changed', true);
    }
  });
  mainWindow.on('leave-full-screen', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (playerWindowFullscreen === 'reentering') {
      // macOS 的退出动画完成后，再处理播放器发起的下一次全屏。
      playerWindowFullscreen = 'active';
      mainWindow.setFullScreen(true);
      return;
    }
    playerWindowFullscreen = null;
    miniWindowController?.handleFullScreenLeave();
    mainWindow.webContents.send('livehub:fullscreen-changed', false);
  });
  mainWindow.on('show', () => {
    syncDanmakuVisibility();
    updateTrayMenu();
  });
  mainWindow.on('hide', () => {
    syncDanmakuVisibility();
    updateTrayMenu();
  });
  mainWindow.on('minimize', () => {
    syncDanmakuVisibility();
    updateTrayMenu();
  });
  mainWindow.on('restore', () => {
    miniWindowController?.ensureMiniBoundsVisible();
    syncDanmakuVisibility();
    updateTrayMenu();
  });

  mainWindow.once('ready-to-show', () => {
    if (isQuitting || isBossHidden) return;
    mainWindow?.show();
    mainWindow?.focus();
    captureWindowBounds();
    updateTrayMenu();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    syncDanmakuVisibility();
  });

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[YourOwn Live] did-fail-load:', code, desc, url);
    recordDiagnostic('error', 'window', `页面加载失败 (${code}): ${desc}`);
  });

  // Enforce strict <webview> security sandbox on attachment & isolate zoom per pane
  const isCaseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
  const canonFsPath = (p: string) => {
    const norm = path.normalize(p);
    return isCaseInsensitiveFs ? norm.toLowerCase() : norm;
  };
  const allowedPreloadPaths = new Set([
    canonFsPath(path.join(__dirname, 'webview-preload.js')),
    canonFsPath(
      path.join(__dirname.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'), 'webview-preload.js')
    ),
  ]);
  const pendingWebviewMeta: Array<{ isFreeWeb: boolean; isMobile: boolean }> = [];
  mainWindow.webContents.on('will-attach-webview', (attachEvent, webPreferences, params) => {
    const targetSrc = String(params?.src || '').trim();
    if (targetSrc && targetSrc !== 'about:blank' && !/^https?:\/\//i.test(targetSrc)) {
      attachEvent.preventDefault();
      recordDiagnostic('warn', 'window', `已拦截非 HTTP(S) Webview 加载请求：${targetSrc.slice(0, 64)}`);
      return;
    }

    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.webSecurity = true;
    webPreferences.sandbox = true;

    if (webPreferences.preload) {
      if (!allowedPreloadPaths.has(canonFsPath(webPreferences.preload))) {
        delete webPreferences.preload;
      }
    }

    const isFreeWeb = !webPreferences.preload;
    const isMobile = /iPhone|Mobile/i.test(params?.useragent || '');
    pendingWebviewMeta.push({ isFreeWeb, isMobile });
  });
  mainWindow.webContents.on('did-attach-webview', (_event, guestContents) => {
    const meta = pendingWebviewMeta.shift();
    try {
      if (typeof guestContents.setZoomMode === 'function') {
        guestContents.setZoomMode('isolated');
      }
    } catch {
      // Ignore if unsupported
    }
    if (meta?.isFreeWeb) {
      freeWebContentsIds.add(guestContents.id);
      setMobileWebContentsFlag(
        guestContents.id,
        Boolean(meta.isMobile || /iPhone|Mobile/i.test(guestContents.getUserAgent() || ''))
      );
    } else {
      const guestId = guestContents.id;
      webviewPointerRelays.get(guestId)?.cleanup();
      const relay = createWebviewPointerActivityRelay({
        onEmit: (ev) => {
          if (
            !mainWindow ||
            mainWindow.isDestroyed() ||
            mainWindow.webContents.isDestroyed() ||
            guestContents.isDestroyed() ||
            freeWebContentsIds.has(guestId)
          ) {
            return;
          }
          const payload: WebviewPointerActivityPayload = {
            webContentsId: guestId,
            ...ev,
          };
          mainWindow.webContents.send('livehub:webview-pointer-activity', payload);
        },
      });

      const readFallbackCursor = () => {
        try {
          const pt = screen.getCursorScreenPoint();
          return pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? pt : null;
        } catch {
          return null;
        }
      };

      const handleBeforeMouseEvent = (_mouseEvent: Electron.Event, mouse: Electron.MouseInputEvent) => {
        if (guestContents.isDestroyed() || freeWebContentsIds.has(guestId)) {
          cleanup();
          return;
        }
        relay.handleMouseEvent({
          type: mouse.type,
          x: mouse.x,
          y: mouse.y,
          globalX: mouse.globalX,
          globalY: mouse.globalY,
          movementX: mouse.movementX,
          movementY: mouse.movementY,
          fallbackScreenPoint: readFallbackCursor,
        });
      };

      // Electron 45 before-mouse-event does not emit mouseWheel; input-event covers wheel & trackpad scroll
      // natively across the main document, nested iframes, and cross-origin iframes (F-03).
      const handleInputEvent = (_inputEv: Electron.Event, input: Electron.InputEvent) => {
        if (input.type !== 'mouseWheel' && input.type !== 'gestureScrollUpdate') return;
        if (guestContents.isDestroyed() || freeWebContentsIds.has(guestId)) {
          cleanup();
          return;
        }
        const mouseLike = input as Electron.InputEvent & {
          x?: number;
          y?: number;
          globalX?: number;
          globalY?: number;
        };
        relay.handleMouseEvent({
          type: input.type,
          x: mouseLike.x,
          y: mouseLike.y,
          globalX: mouseLike.globalX,
          globalY: mouseLike.globalY,
          fallbackScreenPoint: readFallbackCursor,
        });
      };

      const handleStartNavigation = (
        details: Electron.Event<Electron.WebContentsWillNavigateEventParams> & {
          isMainFrame?: boolean;
          isSameDocument?: boolean;
        },
        _url: string,
        isInPlace: boolean,
        isMainFrame: boolean
      ) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
          relay.resetPending();
        }
      };

      const handleDestroyed = () => {
        cleanup();
      };

      const cleanup = () => {
        if (!guestContents.isDestroyed()) {
          guestContents.removeListener('before-mouse-event', handleBeforeMouseEvent);
          guestContents.removeListener('input-event', handleInputEvent);
          guestContents.removeListener('did-start-navigation', handleStartNavigation);
          guestContents.removeListener('destroyed', handleDestroyed);
        }
        relay.dispose();
        if (webviewPointerRelays.get(guestId)?.relay === relay) {
          webviewPointerRelays.delete(guestId);
        }
      };

      webviewPointerRelays.set(guestId, { relay, cleanup });
      guestContents.on('before-mouse-event', handleBeforeMouseEvent);
      guestContents.on('input-event', handleInputEvent);
      guestContents.on('did-start-navigation', handleStartNavigation);
      guestContents.once('destroyed', handleDestroyed);
    }
  });

  const attachMiniWindowLifecycle = (win: BrowserWindow) => {
    win.webContents.on(
      'did-start-navigation',
      (details, _url, isInPlace, isMainFrame) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
          void miniWindowController?.handleRendererReset();
        }
      }
    );
    win.webContents.on('render-process-gone', () => {
      void miniWindowController?.handleRendererReset();
    });
    win.on('closed', () => {
      miniWindowController?.handleWindowClosed();
    });
  };
  attachMiniWindowLifecycle(mainWindow);

  const attachStageDockLifecycle = (win: BrowserWindow) => {
    const blockUntrustedMainNav = (event: Electron.Event, navUrl: string) => {
      const devUrl =
        app.isPackaged || getHotUpdateRuntimeInfo().isHotUpdated
          ? undefined
          : process.env.VITE_DEV_SERVER_URL;
      const devOrigin = (() => {
        if (!devUrl) return undefined;
        try {
          return new URL(devUrl).origin;
        } catch {
          return undefined;
        }
      })();
      const expectedMainUrl = pathToFileURL(path.join(__dirname, '../../dist/index.html')).href;
      if (!defaultIsTrustedDesktopUrl(navUrl, 'main', devOrigin, { main: expectedMainUrl })) {
        event.preventDefault();
      }
    };
    win.webContents.on('will-navigate', blockUntrustedMainNav);
    win.webContents.on('will-redirect', blockUntrustedMainNav);
    win.webContents.on(
      'did-start-navigation',
      (details, _url, isInPlace, isMainFrame) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
          stageDockService?.onMainRendererReset();
        }
      }
    );
    win.webContents.on('render-process-gone', () => {
      stageDockService?.onMainRendererReset();
    });
    win.on('closed', () => {
      stageDockService?.onMainRendererReset();
    });
  };
  attachStageDockLifecycle(mainWindow);

  mainWindow.webContents.on(
    'did-start-navigation',
    (details, _url, isInPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
        invalidateMainFrameSends();
        mainWatchStatsTracker.clearInactiveSlotsFrom(0);
        danmakuManager.releaseDesktopLeases();
      }
    }
  );

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (!isQuitting && details && details.reason !== 'clean-exit') {
      getHotUpdateRuntimeInfo().reportStartupFailure?.(`主窗口渲染进程异常退出（${details.reason}，退出码 ${details.exitCode}）`);
    }
    invalidateMainFrameSends();
    mainWatchStatsTracker.clearInactiveSlotsFrom(0);
    danmakuManager.releaseDesktopLeases();
  });

  mainWindow.on('close', (event) => {
    event.preventDefault();
    if (isQuitting) return;
    if (isMac) {
      mainWindow?.hide();
    } else {
      void shutdownAndExit();
    }
  });

  mainWindow.on('closed', () => {
    invalidateMainFrameSends();
    mainWatchStatsTracker.clearInactiveSlotsFrom(0);
    danmakuManager.releaseDesktopLeases();
    mainWindow = null;
    if (!isMac && !isQuitting) {
      void shutdownAndExit();
    }
  });

  const devServerUrl = getHotUpdateRuntimeInfo().isHotUpdated ? undefined : process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl).catch((err) => {
      console.error('[YourOwn Live] loadURL failed:', err);
    });
  } else {
    void mainWindow
      .loadURL(pathToFileURL(path.join(__dirname, '../../dist/index.html')).href)
      .catch((err) => {
        console.error('[YourOwn Live] loadURL failed:', err);
      });
  }
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-prevent-unload', (unloadEvent) => {
    unloadEvent.preventDefault();
  });

  if (contents.getType() === 'webview') {
    const existingUa = contents.getUserAgent();
    if (!existingUa || existingUa.includes('Electron/')) {
      contents.setUserAgent(DEFAULT_UA);
    }

    try {
      if (typeof contents.setZoomMode === 'function') {
        contents.setZoomMode('isolated');
      }
    } catch {
      // Ignore if unsupported
    }

    contents.once('destroyed', () => {
      freeWebContentsIds.delete(contents.id);
      setMobileWebContentsFlag(contents.id, false);
    });

    // Allow Escape inside a focused <webview> to exit mini mode cleanly without intercepting normal text / IME input
    contents.on('before-input-event', (_inputEvent, input) => {
      if (
        input.type === 'keyDown' &&
        !input.isAutoRepeat &&
        !input.isComposing &&
        input.key === 'Escape' &&
        !input.control &&
        !input.meta &&
        !input.alt &&
        !input.shift &&
        miniWindowController?.getState().active
      ) {
        void miniWindowController.setMiniMode(false);
      }
    });

    // Block custom desktop client protocol launches & prevent offline Douyin room from jumping to plaza
    contents.on('will-navigate', (navEvent, navigationUrl) => {
      try {
        const parsed = new URL(navigationUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          navEvent.preventDefault();
          return;
        }
        if (freeWebContentsIds.has(contents.id)) {
          return;
        }
        // Prevent Douyin offline room (live.douyin.com/{digits}) from redirecting to live plaza (live.douyin.com/)
        const currentUrl = contents.getURL();
        if (currentUrl) {
          const cur = new URL(currentUrl);
          const curIsDouyinRoom =
            cur.hostname.includes('live.douyin.com') && /^\/\d+\/?$/.test(cur.pathname);
          const nextIsDouyinPlaza =
            parsed.hostname.includes('live.douyin.com') &&
            (parsed.pathname === '/' || parsed.pathname === '' || parsed.pathname.startsWith('/category'));
          if (curIsDouyinRoom && nextIsDouyinPlaza) {
            navEvent.preventDefault();
          }
        }
      } catch {
        navEvent.preventDefault();
      }
    });

    // Intercept window.open inside webview: allow login/auth popups, navigate in-place for free-web panes
    contents.setWindowOpenHandler((details) => {
      const { url, referrer } = details;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { action: 'deny' };
        }
        const currentHref = contents.getURL();
        const loadOpts =
          referrer && referrer.url
            ? { httpReferrer: referrer }
            : currentHref && /^https?:/i.test(currentHref)
              ? { httpReferrer: currentHref }
              : undefined;
        const currentPlatform = detectPlatformFromUrl(currentHref) ?? undefined;
        const authCheck = classifyTrustedAuthPopupUrl(url, currentPlatform);
        if (freeWebContentsIds.has(contents.id)) {
          if (authCheck.allowed && authCheck.isThirdPartyOAuth) {
            openAuthPopupWindow(url, '第三方快捷授权登录', authCheck.platform, true);
            return { action: 'deny' };
          }
          // In free-web mode (e.g., Bilibili video cards with target="_blank"), open seamlessly in-place with Referer preserved
          setImmediate(() => {
            if (!contents.isDestroyed()) {
              void contents.loadURL(url, loadOpts).catch(() => {});
            }
          });
          return { action: 'deny' };
        }
        if (authCheck.allowed) {
          openAuthPopupWindow(
            url,
            authCheck.isThirdPartyOAuth ? '第三方快捷授权登录' : undefined,
            authCheck.platform,
            authCheck.isThirdPartyOAuth
          );
          return { action: 'deny' };
        }
        // Navigate in-place if it's a valid live room link, deny random promo tabs
        if (
          /(?:^|\.)(?:huya\.com|douyu\.com|bilibili\.com|douyin\.com|xiaohongshu\.com)$/i.test(
            parsed.hostname
          )
        ) {
          setImmediate(() => {
            if (!contents.isDestroyed()) {
              void contents.loadURL(url, loadOpts).catch(() => {});
            }
          });
        }
        return { action: 'deny' };
      } catch {
        return { action: 'deny' };
      }
    });

    // Native right-click menu for free-web panes (sites with custom menus like Bilibili player preventDefault automatically)
    contents.on('context-menu', (_ev, params) => {
      if (!freeWebContentsIds.has(contents.id) || contents.isDestroyed()) return;
      const template: Electron.MenuItemConstructorOptions[] = [];
      const hasLink = Boolean(params.linkURL && /^https?:\/\//i.test(params.linkURL));
      if (hasLink) {
        template.push(
          {
            label: '在当前分屏打开链接',
            click: () => {
              if (!contents.isDestroyed()) {
                const cur = contents.getURL();
                void contents
                  .loadURL(
                    params.linkURL,
                    cur && /^https?:/i.test(cur) ? { httpReferrer: cur } : undefined
                  )
                  .catch(() => {});
              }
            },
          },
          {
            label: '在系统浏览器打开链接',
            click: () => {
              void openSafeExternalUrl(params.linkURL);
            },
          },
          {
            label: '复制链接地址',
            click: () => {
              void clipboard.writeText(params.linkURL).catch(() => {});
            },
          },
          { type: 'separator' }
        );
      }

      if (params.isEditable) {
        template.push(
          { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
          { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
          { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
          { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
          { type: 'separator' }
        );
      } else if (params.selectionText?.trim()) {
        template.push(
          { label: '复制选中内容', role: 'copy' },
          { type: 'separator' }
        );
      }

      template.push(
        {
          label: '后退',
          enabled: contents.navigationHistory.canGoBack(),
          click: () => {
            if (!contents.isDestroyed() && contents.navigationHistory.canGoBack()) {
              contents.navigationHistory.goBack();
            }
          },
        },
        {
          label: '前进',
          enabled: contents.navigationHistory.canGoForward(),
          click: () => {
            if (!contents.isDestroyed() && contents.navigationHistory.canGoForward()) {
              contents.navigationHistory.goForward();
            }
          },
        },
        {
          label: '刷新页面',
          click: () => {
            if (!contents.isDestroyed()) contents.reload();
          },
        }
      );

      const curUrl = contents.getURL();
      if (curUrl && /^https?:\/\//i.test(curUrl)) {
        template.push(
          { type: 'separator' },
          {
            label: '复制当前网址',
            click: () => {
              void clipboard.writeText(curUrl).catch(() => {});
            },
          },
          {
            label: '在系统浏览器打开当前页',
            click: () => {
              void openSafeExternalUrl(curUrl);
            },
          }
        );
      }

      const menu = Menu.buildFromTemplate(template);
      menu.popup({ window: mainWindow ?? undefined });
    });
  }
});

const streamHostReferers = new Map<string, string>();

const KNOWN_STREAM_REFERERS: Array<[RegExp, string]> = [
  [/(bilivideo\.(com|cn)|smtcdns\.net|hdslb\.com)$/i, 'https://live.bilibili.com/'],
  [/(huya\.com|msstatic\.com|hycdn\.cn)$/i, 'https://www.huya.com/'],
  [/(douyucdn\.cn|douyucdn2\.cn|edgesrv\.com|akmcdn\.com|bytefcdn)/i, 'https://www.douyu.com/'],
  [/(douyincdn\.com|douyinpic\.com|douyinliving\.com|amemv\.com|snssdk\.com|bytecdn\.cn|ibytedtos\.com)/i, 'https://live.douyin.com/'],
  [/^(?:live(?:-source[\w-]*)?|live-i\d*|sns-avatar[\w-]*|sns-na[\w-]*)\.xhscdn\.com$/i, 'https://www.xiaohongshu.com/'],
];

function registerStreamHost(streamUrl: string | undefined, referer: string, baseUrl?: string): void {
  if (!streamUrl || !referer) return;
  try {
    const u = baseUrl ? new URL(streamUrl, baseUrl) : new URL(streamUrl);
    if (u.hostname) {
      const host = u.hostname.toLowerCase();
      if (streamHostReferers.size > 160 && !streamHostReferers.has(host)) {
        const firstKey = streamHostReferers.keys().next().value;
        if (firstKey) streamHostReferers.delete(firstKey);
      }
      streamHostReferers.set(host, referer);
    }
  } catch {
    // Ignore malformed URLs
  }
}

function matchStreamReferer(rawUrl: string): string | null {
  // Fast-path host extraction without allocating a full URL object on every request
  let start = 0;
  if (rawUrl.startsWith('https://')) start = 8;
  else if (rawUrl.startsWith('http://')) start = 7;
  else return null;

  let end = rawUrl.indexOf('/', start);
  if (end === -1) end = rawUrl.length;
  const colonIdx = rawUrl.indexOf(':', start);
  if (colonIdx !== -1 && colonIdx < end) end = colonIdx;
  if (end <= start) return null;

  const host = rawUrl.slice(start, end).toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return null;

  const exact = streamHostReferers.get(host);
  if (exact) return exact;
  for (const [re, ref] of KNOWN_STREAM_REFERERS) {
    if (re.test(host)) return ref;
  }
  return null;
}

function configureDirectStreamNetworking(): void {
  const defaultSes = session.defaultSession;

  defaultSes.setPermissionCheckHandler((_wc, permission) => isAllowedSessionPermission(permission));
  defaultSes.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isAllowedSessionPermission(permission));
  });

  defaultSes.webRequest.onBeforeSendHeaders(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const ref = matchStreamReferer(details.url);
      if (!ref) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      const headers = { ...details.requestHeaders };
      // Strip Origin (file:// / localhost) so live CDNs do not reject with 403
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'origin' || key.toLowerCase() === 'referer') {
          delete headers[key];
        }
      }
      headers['Referer'] = ref;
      headers['User-Agent'] = DEFAULT_UA;
      callback({ requestHeaders: headers });
    }
  );

  defaultSes.webRequest.onHeadersReceived(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const ref = matchStreamReferer(details.url);
      if (!ref) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      const responseHeaders = { ...(details.responseHeaders || {}) };

      // Propagate referer across 301/302 CDN edge redirects
      if (details.statusCode >= 300 && details.statusCode < 400) {
        for (const [k, v] of Object.entries(responseHeaders)) {
          if (k.toLowerCase() === 'location' && Array.isArray(v) && v[0]) {
            registerStreamHost(v[0], ref, details.url);
          }
        }
      }

      for (const key of Object.keys(responseHeaders)) {
        if (key.toLowerCase().startsWith('access-control-allow-')) {
          delete responseHeaders[key];
        }
      }
      responseHeaders['Access-Control-Allow-Origin'] = ['*'];
      responseHeaders['Access-Control-Allow-Methods'] = ['GET, HEAD, OPTIONS'];
      responseHeaders['Access-Control-Allow-Headers'] = ['*'];
      responseHeaders['Access-Control-Expose-Headers'] = ['*'];
      callback({ responseHeaders });
    }
  );
}

app.whenReady().then(async () => {
  const runtime = getHotUpdateRuntimeInfo();
  if (isHeadless) {
    process.on('SIGTERM', () => void shutdownAndExit());
    process.on('SIGINT', () => void shutdownAndExit());
  } else {
    await cleanStaleUpdateDownloads();
  }
  recordDiagnostic('info', 'system', runtime.isHotUpdated
    ? `当前运行 v${runtime.effectiveVersion}（热更新，基座 v${runtime.baseVersion}）`
    : `当前运行 v${runtime.effectiveVersion}${isHeadless ? '（无头网关模式）' : ''}`);
  if (runtime.lastRollback) {
    const { fromVersion, toVersion, reason } = runtime.lastRollback;
    recordDiagnostic('warn', 'system', `热更新回滚 v${fromVersion} → ${toVersion === 'builtin' ? '内置版本' : 'v' + toVersion}（${reason}）`);
  }
  getNativeCore();
  configureLiveSession();
  configureDirectStreamNetworking();

  const cookieHooks = buildPlatformCookieHooks();
  if (isHeadless) {
    const liveSession = session.fromPartition(LIVEHUB_PARTITION);
    const startupImport = await withElectronCdpCookieAdapter(liveSession, (adapter) =>
      maybeImportStartupCookieFileWithAdapter(
        app.getPath('userData'),
        adapter,
        platformCookieController,
        cookieHooks,
        true
      )
    ).catch((err) => ({
      attempted: true,
      summary: {
        ok: false, platforms: [] as PlatformId[], importedCount: 0, removedCount: 0,
        sessionCookieCount: 0, skippedCount: 0, warnings: [] as string[],
        error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '启动 Cookie 适配器初始化失败',
      },
      filePath: '',
    }));
    if (startupImport.attempted) {
      if (startupImport.summary?.ok) {
        recordDiagnostic(
          'info',
          'auth',
          `启动 Cookie 导入完成：写入 ${startupImport.summary.importedCount} 条，替换 ${startupImport.summary.removedCount} 条，跳过 ${startupImport.summary.skippedCount} 条`
        );
      } else {
        recordDiagnostic(
          'error',
          'auth',
          `启动 Cookie 导入失败（已保留源文件）：${startupImport.summary?.error || '未知错误'}`
        );
      }
    }
  }

  const initialState = await loadPersistedState() ?? createDefaultState();
  await mainWatchStatsTracker.hydrate();
  if (isQuitting) return;
  if (!isHeadless) {
    currentBossShortcut = resolveBossKeyShortcut(initialState.settings.bossKeyShortcut);
    registerBossShortcut(currentBossShortcut);
  }

  const persistLibraryChange = (authority: VersionedStateAuthority, changed: boolean) =>
    changed || statePersistence.hasFailed
      ? writeAuthoritativeStateToDisk(authority.getState(), changed)
      : statePersistence.waitForIdle();

  async function applyLibraryOperation(op: ChannelLibraryOperation) {
    const authority = stateAuthority;
    if (!authority || statePersistence.isReadOnlyRecovery) throw new Error('状态文件处于只读恢复模式');
    if (op.type === 'enrich-channel-meta' && op.expectedTargetVersion !== undefined &&
        !liveStatuses.isCurrentTargetVersion(op.channelId, op.expectedTargetVersion)) {
      return { ok: false, snapshot: authority.getLibrarySnapshot(), error: '频道直播目标已变更' };
    }
    return applyAuthoritativeLibraryOperation(authority, op, (snapshot) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:library-sync', snapshot);
      }
      liveStatuses.setChannels(snapshot.channels);
      castServer?.notifyLibrarySynced(snapshot);
    }, changed => persistLibraryChange(authority, changed));
  }

  const refreshLiveStatuses = (ids?: string[]) => liveStatuses.refresh(
    ids ?? stateAuthority?.getState().channels.map(ch => ch.id) ?? []
  );
  if (isHeadless) {
    pairedDeviceStore = new PairedDeviceStore(
      path.join(app.getPath('userData'), PAIRED_DEVICES_FILENAME)
    );
  }
  castServer = new CastServer({
    resolveLiveInputRestricted: resolveShortLiveInputRestricted,
    applyLibraryOperation,
    replayLibraryOperation: async opId => {
      const authority = stateAuthority;
      if (!authority || statePersistence.isReadOnlyRecovery) return;
      const result = authority.getLibraryOperationReplay(opId);
      if (!result?.ok) return result;
      const persisted = await persistLibraryChange(authority, false).catch(() => false);
      return { ...result, persisted };
    },
    refreshLiveStatuses,
    getAuthSummary: async () => projectPadAuthSummary(await computeAuthStatus()),
    distDir: path.join(__dirname, '../../dist'),
    // Disable Vite dev proxy unconditionally in headless production mode (F-18).
    getDevServerUrl: () => (isHeadless || app.isPackaged || runtime.isHotUpdated ? undefined : process.env.VITE_DEV_SERVER_URL),
    getPersistedState: () => stateAuthority?.getState() ?? lastSavedState ?? initialState,
    resolveStream: async (req) => {
      const liveSession = session.fromPartition(LIVEHUB_PARTITION);
      return resolveDirectStream({ ...req, enforcePublicStreamProbe: true }, liveSession, {
        transportPolicy: isHeadless ? 'restricted' : req.transportPolicy,
      });
    },
    pairedDeviceStore: pairedDeviceStore ?? undefined,
    strictPort: isHeadless,
    requireExactBindAddress: isHeadless,
    enforceRestrictedTransport: isHeadless,
    bindRetryAttempts: isHeadless ? 10 : 1,
    bindRetryDelayMs: isHeadless ? 1500 : 0,
    danmakuManager,
    watchStatsTracker: mainWatchStatsTracker,
    onStatusChanged: (status) => {
      liveStatuses.updateReceiverPolling(status);
      stageDockService?.onCastSuspendedSlotChanged(
        status.localSuspendActive ? status.targetSlotIndex : null
      );
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:cast-status', status);
      }
    },
    onRemoteCommand: (cmd) => {
      if (!stateAuthority || statePersistence.isReadOnlyRecovery) return { ok: false, error: '状态文件处于只读恢复模式' };
      const { changed, ok, error, state } = stateAuthority.applyRemoteCommand(cmd);
      if (changed) {
        void writeAuthoritativeStateToDisk(state, cmd.type !== 'select-slot');
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('livehub:cast-remote-cmd', cmd, state);
        }
      }
      return { ok, error };
    },
  });

  if (isHeadless) {
    try {
      const castBind = (process.env.YOUROWN_LIVE_CAST_BIND || '').trim();
      const castPortRaw = Number(process.env.YOUROWN_LIVE_CAST_PORT || '19527');
      const castPort = Number.isInteger(castPortRaw) && castPortRaw >= 1024 && castPortRaw <= 65535 ? castPortRaw : 0;
      if (!castBind || !castPort) {
        console.error('[YourOwn Live] 无头模式必须显式指定合法的 YOUROWN_LIVE_CAST_BIND 与 YOUROWN_LIVE_CAST_PORT');
        await shutdownAndExit({ exitCode: 1 });
        return;
      }

      // Validate ALL admin settings BEFORE starting any listening socket (A-20).
      const adminToken = (process.env.YOUROWN_LIVE_ADMIN_TOKEN || '').trim();
      const adminBind = (process.env.YOUROWN_LIVE_ADMIN_BIND || castBind).trim();
      const adminPortRaw = Number(process.env.YOUROWN_LIVE_ADMIN_PORT || String(DEFAULT_ADMIN_PORT));
      const adminPort =
        Number.isInteger(adminPortRaw) && adminPortRaw >= 1024 && adminPortRaw <= 65535
          ? adminPortRaw
          : 0;
      if (adminToken) {
        if (adminToken.length < ADMIN_MIN_TOKEN_LENGTH || adminToken.length > 512) {
          console.error(`[YourOwn Live] YOUROWN_LIVE_ADMIN_TOKEN 长度必须介于 ${ADMIN_MIN_TOKEN_LENGTH}..512 位`);
          await shutdownAndExit({ exitCode: 1 });
          return;
        }
        if (!adminBind || !adminPort) {
          console.error('[YourOwn Live] YOUROWN_LIVE_ADMIN_BIND 或 YOUROWN_LIVE_ADMIN_PORT 无效');
          await shutdownAndExit({ exitCode: 1 });
          return;
        }
      }

      if (statePersistence.isReadOnlyRecovery) {
        let recoveryAttempts = 0;
        headlessRecoveryTimer = setInterval(() => {
          if (!statePersistence.isReadOnlyRecovery || isQuitting || ++recoveryAttempts > 20) {
            if (headlessRecoveryTimer) clearInterval(headlessRecoveryTimer);
            headlessRecoveryTimer = null;
            return;
          }
          void loadPersistedState();
        }, 15_000);
        headlessRecoveryTimer.unref?.();
      }

      const restoredCount = await castServer.loadPersistedDevices();
      recordDiagnostic('info', 'cast', `已恢复 ${restoredCount} 台有效配对设备`);
      const status = await castServer.updateConfig({
        enabled: true,
        bindAddress: castBind,
        port: castPort,
      });
      if (!status.listening || status.actualPort !== castPort) {
        console.error(`[YourOwn Live] 无头网关监听失败：${status.error || '端口未就绪'}`);
        await shutdownAndExit({ exitCode: 1 });
        return;
      }
      console.log(`[YourOwn Live] 无头网关已就绪：http://${status.bindAddress}:${status.actualPort}`);

      if (adminToken) {
        const activeCast = castServer;
        headlessAdminServer = new HeadlessAdminServer({
          distDir: path.join(__dirname, '../../dist'),
          bindAddress: adminBind,
          port: adminPort,
          adminToken,
          bindRetryAttempts: 10,
          bindRetryDelayMs: 1500,
          getCastStatus: () => activeCast.getStatus(),
          getServerInstanceId: () => activeCast.getServerInstanceId(),
          getPersistedState: () => stateAuthority?.getState() ?? lastSavedState ?? initialState,
          getAuthStatus: () => computeAuthStatus(),
          refreshQr: (role) => role === 'pad' ? activeCast.refreshPadPairingQr() : activeCast.refreshRemotePairingQr(),
          respondPairing: (requestId, approve) => activeCast.respondPairing(requestId, approve),
          revokeDevice: (deviceId) => activeCast.revokeDeviceAsync(deviceId),
          applyTvCommand: async (cmd) => {
            if (!stateAuthority || statePersistence.isReadOnlyRecovery) {
              return { ok: false, persisted: false, error: '状态文件处于只读恢复模式，无法写入' };
            }
            const applied = stateAuthority.applyRemoteCommand(cmd);
            if (!applied.ok) {
              return { ok: false, persisted: false, error: applied.error || '指令被权威状态拒绝' };
            }
            // Write to disk FIRST without notifying CastServer so failed writes never silently take effect (A-14).
            const persisted = await writeAuthoritativeStateToDisk(applied.state, false);
            if (!persisted) {
              return {
                ok: true,
                persisted: false,
                error: '权威状态内存中已更新，但落盘失败，请检查数据卷写入权限',
              };
            }
            // Re-read latest authoritative state after async save so older commands never replay stale targets (A-15).
            const latest = stateAuthority.getState();
            if (cmd.type === 'select-slot' && typeof latest.settings.castTargetSlotIndex === 'number') {
              await activeCast.updateConfig({ targetSlotIndex: latest.settings.castTargetSlotIndex });
            } else if (cmd.type === 'update-danmaku-prefs' && typeof latest.settings.castDanmakuScale === 'number') {
              await activeCast.updateConfig({ tvDanmakuScale: latest.settings.castDanmakuScale });
            } else {
              activeCast.notifyDesktopStateChanged(latest);
            }
            return { ok: true, persisted: true };
          },
          importCookies: async (bundle, allowedPlatforms) => {
            const liveSession = session.fromPartition(LIVEHUB_PARTITION);
            return withElectronCdpCookieAdapter(liveSession, (adapter) =>
              platformCookieController.importBundleWithAdapter(
                adapter,
                bundle,
                allowedPlatforms,
                cookieHooks,
                { requirePartitionMetadata: true }
              )
            );
          },
          clearCookies: async (platform) => {
            const liveSession = session.fromPartition(LIVEHUB_PARTITION);
            const removedCount = await withElectronCdpCookieAdapter(liveSession, (adapter) =>
              platformCookieController.clearPlatformsWithAdapter(adapter, platform, cookieHooks, true)
            );
            return { removedCount, status: await computeAuthStatus() };
          },
        });
        await headlessAdminServer.start();
        console.log(`[YourOwn Live] 管理后台已就绪：http://${adminBind}:${adminPort}/admin`);
      }
      return;
    } catch (err) {
      console.error('[YourOwn Live] 无头网关启动异常：', err instanceof Error ? err.message : String(err));
      await shutdownAndExit({ exitCode: 1 });
      return;
    }
  }

  const desktopDevServerUrl = app.isPackaged || runtime.isHotUpdated ? undefined : process.env.VITE_DEV_SERVER_URL;
  const desktopDevOrigin = (() => {
    if (!desktopDevServerUrl) return undefined;
    try {
      return new URL(desktopDevServerUrl).origin;
    } catch {
      return undefined;
    }
  })();

  const expectedDesktopEntryUrls = {
    main: pathToFileURL(path.join(__dirname, '../../dist/index.html')).href,
    stageDock: pathToFileURL(path.join(__dirname, '../../dist/stage-dock.html')).href,
  };

  stageDockService = new StageDockMainService({
    isMac,
    getMainWindow: () => mainWindow,
    focusMainWindow: () => {
      if (isBossHidden || isQuitting) return;
      showMainWindow();
    },
    getDevServerUrl: () => desktopDevServerUrl,
    getWindowIcon: () => createTrayIconImage(256),
    getIsDarkTheme: () => currentWindowDarkTheme,
    applyWindowChrome: (win, mode, isDark) => applyWindowChromeTo(win, mode, isDark),
    getAuthoritativeState: () => stateAuthority?.getState() ?? lastSavedState,
    resolveDirectStreamRaw: async (req, signal) => {
      const liveSession = session.fromPartition(LIVEHUB_PARTITION);
      return resolveDirectStream({ ...req, enforcePublicStreamProbe: true }, liveSession, { signal });
    },
    registerStreamHost: (rawUrl, referer) => {
      if (referer) registerStreamHost(rawUrl, referer);
    },
    updateWatchStatsSlot: (slotIndex, payload) => mainWatchStatsTracker.updateSlot(slotIndex, payload),
    recordDiagnostic: (level, source, message) => recordDiagnostic(level, source, message),
  });

  const ipcAuth = createIpcAuthorization({
    getMainWindow: () => mainWindow,
    getStageDockWindow: () => stageDockService?.getDockBrowserWindow() ?? null,
    isTrustedUrl: (url, role) =>
      defaultIsTrustedDesktopUrl(url, role, desktopDevOrigin, expectedDesktopEntryUrls),
  });
  const isMainFrame = (event: Electron.IpcMainInvokeEvent) => ipcAuth.isMainWindowFrame(event);
  stageDockService.registerIpcHandlers(ipcMain, ipcAuth);

  ipcMain.handle('livehub:load-state', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'load-state');
    const loaded = await loadPersistedState();
    if (!event.sender.isDestroyed()) {
      event.sender.send('livehub:state-persistence-status', statePersistence.hasFailed);
      event.sender.send('livehub:state-read-only-recovery', statePersistence.isReadOnlyRecovery);
      const packet = liveStatuses.getSnapshot();
      if (packet.statusSeq > 0) event.sender.send('livehub:live-statuses-sync', packet);
    }
    return loaded;
  });
  ipcMain.handle('livehub:apply-library-op', (event, op: ChannelLibraryOperation) => {
    ipcAuth.assertMainWindowFrame(event, 'apply-library-op');
    return applyLibraryOperation(op);
  });
  ipcMain.handle('livehub:save-state', async (event, state: PersistedState) => {
    ipcAuth.assertMainWindowFrame(event, 'save-state');
    return savePersistedStateFromDesktop(state);
  });
  ipcMain.handle('livehub:load-watch-stats', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'load-watch-stats');
    return watchStatsPersistence.load();
  });
  ipcMain.handle(
    'livehub:save-watch-stats',
    async (event, stats: WatchStatsStore, options?: WatchStatsSaveOptions) => {
      ipcAuth.assertMainWindowFrame(event, 'save-watch-stats');
      return watchStatsPersistence.save(stats, options);
    }
  );
  ipcMain.handle('livehub:watch-stats-snapshot', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'watch-stats-snapshot');
    await mainWatchStatsTracker.hydrate();
    return mainWatchStatsTracker.getSyncSnapshot();
  });
  ipcMain.handle(
    'livehub:watch-stats-report-slot',
    (event, slotIndex: number, pane: ActiveWatchPanePayload | null) => {
      if (!ipcAuth.isMainWindowFrame(event)) return;
      if (typeof slotIndex !== 'number' || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= MAX_DESKTOP_PANE_SLOTS) return;
      mainWatchStatsTracker.updateSlot(slotIndex, pane);
    }
  );
  ipcMain.handle('livehub:watch-stats-clear-from', (event, visibleSlotCount: number) => {
    if (!ipcAuth.isMainWindowFrame(event)) return;
    if (typeof visibleSlotCount !== 'number') return;
    mainWatchStatsTracker.clearInactiveSlotsFrom(visibleSlotCount);
  });
  ipcMain.handle(
    'livehub:watch-stats-remove-streamer',
    async (event, streamerKey: string, memberKeys?: string[]) => {
      ipcAuth.assertMainWindowFrame(event, 'watch-stats-remove-streamer');
      await mainWatchStatsTracker.removeStreamerAsync(streamerKey, memberKeys);
      return mainWatchStatsTracker.getSyncSnapshot();
    }
  );
  ipcMain.handle('livehub:watch-stats-clear-all', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'watch-stats-clear-all');
    await mainWatchStatsTracker.clearAllAsync();
    return mainWatchStatsTracker.getSyncSnapshot();
  });
  ipcMain.handle('livehub:watch-stats-import', async (event, store: WatchStatsStore) => {
    ipcAuth.assertMainWindowFrame(event, 'watch-stats-import');
    await mainWatchStatsTracker.importValidatedStoreAsync(store);
    return mainWatchStatsTracker.getSyncSnapshot();
  });
  ipcMain.handle('livehub:watch-stats-flush', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'watch-stats-flush');
    return mainWatchStatsTracker.flushAsync();
  });
  ipcMain.handle('livehub:ack-before-close', (event) => {
    if (!ipcAuth.isMainWindowFrame(event)) return;
    beforeCloseAckResolver?.();
    beforeCloseAckResolver = null;
  });

  ipcMain.handle('livehub:set-always-on-top', (event, flag: boolean) => {
    if (!ipcAuth.isMainWindowFrame(event) || !mainWindow || mainWindow.isDestroyed()) return false;
    const desired = Boolean(flag);
    if (miniWindowController?.isMiniChromeActive()) {
      miniWindowController.updateNormalAlwaysOnTop(desired);
      return desired;
    }
    mainWindow.setAlwaysOnTop(desired, 'screen-saver');
    return mainWindow.isAlwaysOnTop();
  });

  ipcMain.handle('livehub:set-player-window-fullscreen', async (event, flag: boolean) => {
    if (!ipcAuth.isMainWindowFrame(event) || !mainWindow || mainWindow.isDestroyed()) return;
    if (flag) {
      if (miniWindowController?.isMiniChromeActive()) {
        await miniWindowController.setMiniMode(false);
        if (!mainWindow || mainWindow.isDestroyed()) return;
      }
      if (playerWindowFullscreen === 'leaving') {
        playerWindowFullscreen = 'reentering';
      } else if (playerWindowFullscreen === null && !mainWindow.isFullScreen()) {
        // 只记录播放器发起的窗口全屏，保留用户已经开启的系统全屏。
        playerWindowFullscreen = 'active';
        mainWindow.setFullScreen(true);
      }
    } else {
      exitPlayerWindowFullscreenNow();
    }
  });

  ipcMain.handle('livehub:set-mini-mode', async (event, enabled: boolean, slotIndex?: number) => {
    if (
      isQuitting ||
      !ipcAuth.isMainWindowFrame(event) ||
      !mainWindow ||
      mainWindow.isDestroyed()
    ) {
      return miniWindowController?.getState() ?? createInitialMiniWindowState();
    }
    if (enabled) {
      await stageDockService?.onMiniModeChanging(true);
    }
    const ctrl = ensureMiniWindowController();
    return ctrl.setMiniMode(Boolean(enabled), slotIndex);
  });

  ipcMain.handle('livehub:get-mini-mode-state', (event) => {
    if (!ipcAuth.isMainWindowFrame(event)) {
      return createInitialMiniWindowState();
    }
    return ensureMiniWindowController().getState();
  });

  ipcMain.handle('livehub:set-mini-always-on-top', (event, flag: boolean) => {
    if (isQuitting || !ipcAuth.isMainWindowFrame(event)) {
      return miniWindowController?.getState() ?? createInitialMiniWindowState();
    }
    return ensureMiniWindowController().setMiniAlwaysOnTop(Boolean(flag));
  });

  ipcMain.handle('livehub:get-window-visibility', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'get-window-visibility');
    const hidden =
      !mainWindow ||
      mainWindow.isDestroyed() ||
      !mainWindow.isVisible() ||
      mainWindow.isMinimized();
    return { hidden, bossHidden: isBossHidden };
  });

  ipcMain.handle('livehub:toggle-boss-hide', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'toggle-boss-hide');
    return toggleBossMode();
  });

  ipcMain.handle('livehub:set-boss-key', (event, shortcut: string) => {
    ipcAuth.assertMainWindowFrame(event, 'set-boss-key');
    return registerBossShortcut(shortcut);
  });

  ipcMain.handle('livehub:open-login', (event, platform: PlatformId) => {
    ipcAuth.assertMainWindowFrame(event, 'open-login');
    const meta = PLATFORMS[platform];
    if (!meta) return;
    openAuthPopupWindow(
      meta.loginUrl,
      `${meta.name} — 扫码/账号登录（Cookie 本地持久化）`,
      platform
    );
  });

  ipcMain.handle('livehub:get-auth-status', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'get-auth-status');
    return computeAuthStatus();
  });

  const parseStrictPlatforms = (raw: unknown): { ok: true; platforms?: PlatformId[] } | { ok: false; error: string } => {
    if (raw === undefined) return { ok: true, platforms: undefined };
    if (!Array.isArray(raw) || raw.length === 0 ||
        raw.some((p) => typeof p !== 'string' || !isLivePlatform(p as PlatformId))) {
      return { ok: false, error: '无效的平台参数' };
    }
    return { ok: true, platforms: raw as PlatformId[] };
  };

  ipcMain.handle('livehub:clear-cookies', async (event, platform?: PlatformId) => {
    if (!isMainFrame(event) || isQuitting) {
      return computeAuthStatus();
    }
    // Reject explicit invalid platform instead of widening to ALL platforms (A-25).
    if (platform !== undefined && (typeof platform !== 'string' || !isLivePlatform(platform))) {
      throw new Error('无效的平台参数');
    }
    const liveSession = session.fromPartition(LIVEHUB_PARTITION);
    await withElectronCdpCookieAdapter(liveSession, (adapter) =>
      platformCookieController.clearPlatformsWithAdapter(adapter, platform, cookieHooks, true)
    );
    return computeAuthStatus();
  });

  ipcMain.handle('livehub:export-auth-cookies', async (event, platforms?: PlatformId[]) => {
    if (!isMainFrame(event) || isQuitting || !mainWindow || mainWindow.isDestroyed()) {
      return {
        ok: false, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: '仅主窗口可导出平台 Cookie',
      };
    }
    const parsedPlatforms = parseStrictPlatforms(platforms);
    if (!parsedPlatforms.ok) {
      return {
        ok: false, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: parsedPlatforms.error,
      };
    }
    const navGen = mainFrameNavGeneration;
    const isStillValid = () =>
      !isQuitting && navGen === mainFrameNavGeneration && Boolean(mainWindow && !mainWindow.isDestroyed());
    const dateTag = new Date().toISOString().slice(0, 10);
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: '导出平台登录态 Cookie（含敏感凭据，权限 0600）',
      defaultPath: `yourown-live-auth-cookies-${dateTag}.json`,
      filters: [{ name: 'JSON 文件', extensions: ['json'] }],
    });
    if (!isStillValid() || picked.canceled || !picked.filePath) {
      return {
        ok: false, cancelled: true, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
      };
    }
    try {
      const liveSession = session.fromPartition(LIVEHUB_PARTITION);
      const bundle = await withElectronCdpCookieAdapter(liveSession, (adapter) =>
        exportAuthCookieBundleFromAdapter(adapter, parsedPlatforms.platforms, true)
      );
      // Re-check navigation generation after async cookie enumeration (A-26).
      if (!isStillValid()) {
        return {
          ok: false, cancelled: true, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
        };
      }
      await writeFileAtomicPrivate(picked.filePath, JSON.stringify(bundle, null, 2));
      const warnings: string[] = [];
      if (bundle.sessionCookieCount > 0) {
        warnings.push(`含 ${bundle.sessionCookieCount} 条会话 Cookie，重启后可能不会保留。`);
      }
      if (bundle.skippedCount > 0) {
        warnings.push(`已跳过 ${bundle.skippedCount} 条不合规或分区 Cookie。`);
      }
      return {
        ok: true,
        platforms: bundle.platforms,
        exportedCount: bundle.cookies.length,
        sessionCookieCount: bundle.sessionCookieCount,
        skippedCount: bundle.skippedCount,
        warnings,
      };
    } catch (err) {
      return {
        ok: false,
        platforms: [],
        sessionCookieCount: 0,
        skippedCount: 0,
        warnings: [],
        error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '导出失败',
      };
    }
  });

  ipcMain.handle('livehub:import-auth-cookies', async (event, platforms?: PlatformId[]) => {
    if (!isMainFrame(event) || isQuitting || !mainWindow || mainWindow.isDestroyed()) {
      return {
        ok: false, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: '仅主窗口可导入平台 Cookie',
      };
    }
    const parsedPlatforms = parseStrictPlatforms(platforms);
    if (!parsedPlatforms.ok) {
      return {
        ok: false, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: parsedPlatforms.error,
      };
    }
    const navGen = mainFrameNavGeneration;
    const isStillValid = () =>
      !isQuitting && navGen === mainFrameNavGeneration && Boolean(mainWindow && !mainWindow.isDestroyed());
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择平台登录态 Cookie JSON 文件（按平台整组替换）',
      properties: ['openFile'],
      filters: [{ name: 'JSON 文件', extensions: ['json'] }],
    });
    const filePath = picked.filePaths[0];
    if (!isStillValid() || picked.canceled || !filePath) {
      return {
        ok: false, cancelled: true, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
      };
    }
    try {
      const read = await readBoundedCookieBundleFile(filePath);
      if (!isStillValid()) {
        return {
          ok: false, cancelled: true, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [],
        };
      }
      if (!read.ok) {
        return {
          ok: false, platforms: [], sessionCookieCount: 0, skippedCount: 0, warnings: [], error: read.error,
        };
      }
      const liveSession = session.fromPartition(LIVEHUB_PARTITION);
      return await withElectronCdpCookieAdapter(liveSession, (adapter) =>
        platformCookieController.importBundleWithAdapter(
          adapter,
          read.data,
          parsedPlatforms.platforms,
          cookieHooks,
          { requirePartitionMetadata: true, isStillValid }
        )
      );
    } catch (err) {
      return {
        ok: false,
        platforms: [],
        sessionCookieCount: 0,
        skippedCount: 0,
        warnings: [],
        error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '导入失败',
      };
    }
  });

  ipcMain.handle('livehub:get-webview-preload', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'get-webview-preload');
    const rawPath = path.join(__dirname, 'webview-preload.js');
    const unpackedPath = rawPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const resolved = unpackedPath !== rawPath && existsSync(unpackedPath) ? unpackedPath : rawPath;
    return pathToFileURL(resolved).toString();
  });

  ipcMain.handle(
    'livehub:wake-webview',
    async (event, webContentsId: number, width = 800, height = 500) => {
      if (!ipcAuth.isMainWindowFrame(event)) return;
      try {
        const wc = webContents.fromId(webContentsId);
        if (!wc || wc.isDestroyed()) return;
        const cx = Math.max(40, Math.round(width * 0.5));
        const cy = Math.max(40, Math.round(height * 0.5));
        const bx = Math.max(60, Math.round(width * 0.72));
        const by = Math.max(40, Math.round(height - 36));
        const relay1 = webviewPointerRelays.get(webContentsId)?.relay;
        const token1 = relay1?.beginInjectedMove(cx, cy);
        try {
          wc.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
        } finally {
          if (token1 !== undefined) relay1?.endInjectedMove(token1);
        }
        await new Promise((r) => setTimeout(r, 80));
        if (wc.isDestroyed()) return;
        const relay2 = webviewPointerRelays.get(webContentsId)?.relay;
        const token2 = relay2?.beginInjectedMove(bx, by);
        try {
          wc.sendInputEvent({ type: 'mouseMove', x: bx, y: by });
        } finally {
          if (token2 !== undefined) relay2?.endInjectedMove(token2);
        }
      } catch {
        // Ignore if webContents was disposed
      }
    }
  );

  ipcMain.handle(
    'livehub:register-free-web',
    (event, webContentsId: number) => {
      if (!ipcAuth.isMainWindowFrame(event)) return;
      if (typeof webContentsId === 'number' && Number.isFinite(webContentsId)) {
        freeWebContentsIds.add(webContentsId);
        webviewPointerRelays.get(webContentsId)?.cleanup();
        const wc = webContents.fromId(webContentsId);
        if (wc && !wc.isDestroyed()) {
          try {
            if (typeof wc.setZoomMode === 'function') {
              wc.setZoomMode('isolated');
            }
          } catch {
            // Ignore
          }
          setMobileWebContentsFlag(webContentsId, /iPhone|Mobile/i.test(wc.getUserAgent() || ''));
        }
      }
    }
  );

  ipcMain.handle(
    'livehub:resolve-live-input',
    async (
      event, rawInput: string, fallbackPlatform?: ChannelPlatform,
      transportPolicy?: StreamTransportOptions['transportPolicy']
    ) => {
      ipcAuth.assertMainWindowFrame(event, 'resolve-live-input');
      return transportPolicy === 'restricted'
        ? resolveShortLiveInputRestricted(rawInput, fallbackPlatform)
        : resolveShortLiveInput(rawInput, fallbackPlatform);
    }
  );

  ipcMain.handle('livehub:resolve-stream', async (event, req: DirectStreamRequest) => {
    ipcAuth.assertMainWindowFrame(event, 'resolve-stream');
    const playerObservation = req.playerBinding && liveStatuses.capturePlayerObservation({
      ...req.playerBinding, platform: req.platform, roomId: req.roomId,
    });
    const navGen = mainFrameNavGeneration;
    const result = stageDockService
      ? await stageDockService.streamScheduler.schedule(
          { ...req, enforcePublicStreamProbe: true },
          {
            lane: 'main',
            priority: StreamResolutionPriority.MAIN,
            isStillValid: () => !isQuitting && navGen === mainFrameNavGeneration,
            cloneForCaller: (res) => (playerObservation ? { ...res, playerObservation } : res),
          }
        )
      : await (async () => {
          const liveSession = session.fromPartition(LIVEHUB_PARTITION);
          const raw = await resolveDirectStream(
            { ...req, enforcePublicStreamProbe: true },
            liveSession
          );
          return playerObservation ? { ...raw, playerObservation } : raw;
        })();
    if (result.ok) {
      // Bind canonical room identity (Bilibili/Douyu/Huya canonicalRoomId + Xiaohongshu hostId)
      // on any matching active main lease so alias rooms revoke conflicting dock streams BEFORE returning!
      if (stageDockService) {
        const inputKey = `${req.platform}:${String(req.roomId || '').trim().toLowerCase()}`;
        const canonicalRoom = result.canonicalRoomId || result.roomId;
        const canonicalKey = result.hostId
          ? `${result.platform}:host:${result.hostId}`
          : `${result.platform}:${String(canonicalRoom || '').trim().toLowerCase()}`;
        const mainLeases = stageDockService.playbackCoordinator.getActiveLeases('main');
        const matched = mainLeases.find((l) => l.roomKey === inputKey || l.canonicalRoomKey === inputKey);
        if (matched && canonicalKey !== matched.roomKey) {
          const bound = await stageDockService.playbackCoordinator.bindCanonicalRoom(
            matched.leaseId,
            canonicalKey
          );
          if (!bound.ok) {
            return {
              ok: false,
              platform: req.platform,
              roomId: req.roomId,
              status: 'error',
              referer: result.referer,
              qualities: [],
              lines: [],
              error: '无法接管同直播间副屏播放权，请重试',
            };
          }
        }
      }
      registerStreamHost(result.flvUrl, result.referer);
      registerStreamHost(result.flvFallbackUrl, result.referer);
      registerStreamHost(result.hlsUrl, result.referer);
    }
    return result;
  });

  ipcMain.handle('livehub:report-player-live-status', (event, report: PlayerLiveStatusReport) => {
    if (!ipcAuth.isMainWindowFrame(event)) return;
    if (report && typeof report === 'object') liveStatuses.reportPlayerStatus(report);
  });

  ipcMain.handle(
    'livehub:check-live-statuses',
    async (event, items: LiveStatusCheckItem[], options?: { maxAgeMs?: number }) => {
      ipcAuth.assertMainWindowFrame(event, 'check-live-statuses');
      const maxAgeMs =
        typeof options?.maxAgeMs === 'number' && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
          ? options.maxAgeMs
          : undefined;
      return Array.isArray(items) ? liveStatuses.refresh(items.map(({ id }) => id), maxAgeMs) : {};
    }
  );

  ipcMain.handle('livehub:cast-get-status', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'cast-get-status');
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.getStatus();
  });
  ipcMain.handle('livehub:cast-update-config', async (event, patch: CastConfigPatch, desktopState?: PersistedState) => {
    ipcAuth.assertMainWindowFrame(event, 'cast-update-config');
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    if (!stateAuthority || statePersistence.isReadOnlyRecovery) return castServer.getStatus();
    if (!desktopState) return castServer.updateConfig(patch || {});

    // 先更新权威窗格，再切换运行中的投屏目标，避免从交换前的槽位解析直播。
    const accepted = acceptDesktopSnapshot(desktopState, {
      explicitCastTarget: patch?.targetSlotIndex !== undefined,
    });
    if (!accepted) return castServer.getStatus();
    const { state, revision } = accepted;
    await Promise.all([
      castServer.updateConfig({ ...patch, targetSlotIndex: state.settings.castTargetSlotIndex }),
      writeAuthoritativeStateToDisk(state),
    ]);
    return { ...castServer.getStatus(), stateRevision: revision };
  });
  ipcMain.handle('livehub:cast-refresh-pad-qr', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'cast-refresh-pad-qr');
    if (!castServer) throw new Error('Cast server not initialized');
    return castServer.refreshPadPairingQr();
  });
  ipcMain.handle('livehub:cast-refresh-remote-qr', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'cast-refresh-remote-qr');
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.refreshRemotePairingQr();
  });
  ipcMain.handle(
    'livehub:cast-respond-pairing',
    (event, requestId: string, approve: boolean) => {
      ipcAuth.assertMainWindowFrame(event, 'cast-respond-pairing');
      if (!castServer) {
        throw new Error('Cast server not initialized');
      }
      return castServer.respondPairing(String(requestId || ''), Boolean(approve));
    }
  );
  ipcMain.handle('livehub:cast-revoke-device', async (event, deviceId: string) => {
    ipcAuth.assertMainWindowFrame(event, 'cast-revoke-device');
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    const res = await castServer.revokeDeviceAsync(String(deviceId || ''));
    return res.status;
  });
  ipcMain.handle('livehub:cast-stop-all', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'cast-stop-all');
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.stopAllCasting();
  });

  const isValidDesktopSlot = (slot: unknown): slot is number =>
    typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot < MAX_DESKTOP_PANE_SLOTS;

  ipcMain.handle(
    'livehub:start-danmaku',
    async (
      event,
      slotIndex: number,
      platform: PlatformId,
      roomId: string,
      forceReconnect?: boolean
    ) => {
      if (!ipcAuth.isMainWindowFrame(event) || !isValidDesktopSlot(slotIndex)) {
        return { ok: false, error: '无效的分屏槽位' };
      }
      return danmakuManager.startSlot(slotIndex, platform, roomId, Boolean(forceReconnect));
    }
  );

  ipcMain.handle('livehub:stop-danmaku', (event, slotIndex: number) => {
    if (!ipcAuth.isMainWindowFrame(event) || !isValidDesktopSlot(slotIndex)) return;
    danmakuManager.stopSlot(slotIndex);
  });

  ipcMain.handle('livehub:get-superchat-snapshot', (event, slotIndex: number) => {
    if (!ipcAuth.isMainWindowFrame(event) || !isValidDesktopSlot(slotIndex)) return null;
    return danmakuManager.getSlotSuperChatSnapshot(slotIndex);
  });

  ipcMain.handle(
    'livehub:send-danmaku',
    async (event, platform: PlatformId, roomId: string, text: string) => {
      const authorizedSender =
        typeof isMainFrame === 'function'
          ? isMainFrame(event)
          : Boolean(
              mainWindow &&
                event.sender === mainWindow.webContents &&
                event.senderFrame === event.sender.mainFrame
            );
      if (
        isQuitting ||
        !authorizedSender ||
        typeof roomId !== 'string' ||
        typeof text !== 'string'
      ) {
        return { ok: false, error: '无法发送这条弹幕' };
      }
      const navigationGeneration = mainFrameNavGeneration;
      return danmakuManager.sendDanmaku(platform, roomId, text, {
        isStillValid: () => !isQuitting && mainWindow?.webContents === event.sender &&
          navigationGeneration === mainFrameNavGeneration,
        signal: mainFrameSendValidity.signal,
      });
    }
  );

  ipcMain.handle('livehub:set-window-theme', (event, isDark: boolean) => {
    if (!ipcAuth.isMainWindowFrame(event)) return;
    currentWindowDarkTheme = Boolean(isDark);
    applyWindowChrome(
      miniWindowController?.isMiniChromeActive() ? 'mini' : 'normal',
      currentWindowDarkTheme
    );
    stageDockService?.onThemeChanged(currentWindowDarkTheme);
  });

  ipcMain.handle('livehub:copy-screenshot', async (event, dataUrl: string) => {
    if (!ipcAuth.isMainWindowFrame(event)) return false;
    try {
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
      const buf = Buffer.from(base64, 'base64');
      if (buf.length === 0) return false;
      const blob = new Blob([buf], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('livehub:webview-copy-share-url', async (event, candidateHref?: unknown) => {
    try {
      const sender = event.sender;
      if (
        !sender ||
        sender.isDestroyed() ||
        sender.getType() !== 'webview' ||
        event.senderFrame !== sender.mainFrame
      ) {
        return { ok: false };
      }
      const senderUrl = sender.getURL();
      const parsedSender = parseLiveInput(senderUrl);
      if (
        !parsedSender.ok ||
        parsedSender.platform !== 'xiaohongshu' ||
        parsedSender.roomId === 'home'
      ) {
        return { ok: false };
      }
      const cleanUrl = sanitizeXiaohongshuLiveRoomUrl(
        typeof candidateHref === 'string' ? candidateHref : senderUrl,
        parsedSender.roomId
      );
      await clipboard.writeText(cleanUrl);
      return { ok: true, url: cleanUrl };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('livehub:get-diagnostics', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'get-diagnostics');
    return getDiagnostics();
  });
  ipcMain.handle('livehub:clear-diagnostics', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'clear-diagnostics');
    clearDiagnostics();
  });

  ipcMain.handle('livehub:get-app-info', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'get-app-info');
    const { effectiveVersion, baseVersion, isHotUpdated, lastRollback, hotUpdatesRoot } = getHotUpdateRuntimeInfo();
    let stagedHotUpdateVersion: string | undefined;
    try {
      const state = readHotUpdateState(hotUpdatesRoot);
      stagedHotUpdateVersion = state.stagedVersion ?? (state.pendingAttempts === 0 ? state.pendingVersion : undefined);
    } catch {
      // 状态目录不可读时仍可显示基座信息。
    }
    return {
      version: effectiveVersion, baseVersion, isHotUpdated, stagedHotUpdateVersion,
      lastHotUpdateRollback: lastRollback,
      electron: process.versions.electron, chrome: process.versions.chrome,
      userDataPath: app.getPath('userData'), rustCore: getRustCoreStatus(),
    };
  });

  let coreBenchInFlight = false;
  ipcMain.handle('livehub:run-core-benchmark', async (event, iterations?: number) => {
    if (!ipcAuth.isMainWindowFrame(event)) {
      throw new Error('拒绝非主窗口发起的压测调用');
    }
    if (coreBenchInFlight) {
      throw new Error('已有压测正在进行中，请稍候');
    }
    coreBenchInFlight = true;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return runHybridDanmakuBenchmark(iterations);
    } finally {
      coreBenchInFlight = false;
    }
  });

  ipcMain.handle('livehub:check-updates', async (event) => {
    ipcAuth.assertMainWindowFrame(event, 'check-updates');
    return checkForAppUpdates();
  });

  ipcMain.handle('livehub:get-launch-at-login', (event) => {
    if (!isMainFrame(event)) throw new Error('仅主窗口可读取开机自启设置');
    return launchAtLogin(app, process.platform);
  });
  ipcMain.handle('livehub:set-launch-at-login', (event, enabled: unknown) => {
    if (!isMainFrame(event) || isQuitting || typeof enabled !== 'boolean') {
      throw new Error('无法更改开机自启设置');
    }
    return launchAtLogin(app, process.platform, enabled);
  });

  const sendDownloadProgress = (progress: UpdateDownloadProgress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:update-download-progress', progress);
    }
  };

  ipcMain.handle('livehub:download-update', (event, url: string, fileName: string, options?: UpdateDownloadOptions) => {
    if (!isMainFrame(event) || isQuitting) return { ok: false, error: '当前窗口无法下载更新' };
    return downloadUpdateAsset(url, fileName, sendDownloadProgress, options);
  });

  ipcMain.handle('livehub:download-hot-update', (event, options: HotUpdateDownloadOptions) => {
    if (!isMainFrame(event) || isQuitting || !options) return { ok: false, error: '当前窗口无法下载热更新' };
    return downloadAndStageHotUpdate(options, sendDownloadProgress);
  });
  const relaunch = () => { void shutdownAndExit({ relaunch: true }); };
  function runHotUpdateAction(event: Electron.IpcMainInvokeEvent, action: () => void) {
    if (!isMainFrame(event) || isQuitting) return { ok: false, error: '当前窗口无法执行热更新操作' };
    try {
      action();
      return { ok: true };
    } catch (error) {
      return { ok: false, notReady: error instanceof PreparedHotUpdateError,
        error: error instanceof Error ? error.message : '热更新操作失败' };
    }
  }
  ipcMain.handle('livehub:apply-hot-update', (event, version: string) =>
    runHotUpdateAction(event, () => applyStagedHotUpdate(version, relaunch)));
  ipcMain.handle('livehub:rollback-hot-update', (event) =>
    runHotUpdateAction(event, () => rollbackActiveHotUpdate(relaunch)));
  ipcMain.handle('livehub:confirm-hot-update-healthy', (event) => {
    if (isMainFrame(event)) notifyHotUpdateHealthy();
  });

  ipcMain.handle('livehub:cancel-update-download', async (event) => {
    if (!isMainFrame(event)) return;
    await cancelActiveUpdateDownload();
  });

  ipcMain.handle('livehub:install-downloaded-update', async (event, filePath: string) => {
    if (!isMainFrame(event) || isQuitting) return { ok: false, error: '当前窗口无法安装更新' };
    return installDownloadedUpdate(filePath, () => {
      void shutdownAndExit();
    });
  });

  ipcMain.handle('livehub:open-external-url', async (event, url: string) => {
    ipcAuth.assertMainWindowFrame(event, 'open-external-url');
    return openSafeExternalUrl(url);
  });

  ipcMain.handle('livehub:open-release-page', (event) => {
    ipcAuth.assertMainWindowFrame(event, 'open-release-page');
    return openReleasePage();
  });
  configureApplicationMenu();
  createMainWindow(initialState);
  createTray();
  screen.on('display-added', handleDisplayMetricsChange);
  screen.on('display-removed', handleDisplayMetricsChange);
  screen.on('display-metrics-changed', handleDisplayMetricsChange);
  recordDiagnostic(
    'info',
    'system',
    `YourOwn Live 已启动 (Electron ${process.versions.electron}, Chromium ${process.versions.chrome})`
  );

  app.on('activate', () => {
    if (isQuitting || isHeadless) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
    } else {
      createMainWindow(lastSavedState ?? initialState);
    }
  });
});

app.on('before-quit', (event) => {
  event.preventDefault();
  void shutdownAndExit();
});

app.on('will-quit', () => {
  if (!isHeadless) globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (!isMac && !isHeadless) {
    void shutdownAndExit();
  }
});

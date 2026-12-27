import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheck, Tv } from 'lucide-react';
import { applyCastRemoteCommandToSettings, composeApplicableSlotMigration, enrichLibraryChannel, mergeCastRemoteSettings, reconcileLibraryPanes } from '../shared/cast-command';
import { PaneNavigation, pickChannelOpenSlot } from '../shared/pane-navigation';
import {
  MAX_LAYOUT_PRESETS, applyImportedLayoutPresets, buildLayoutPresetPlan, captureLayoutPreset,
  deleteLayoutPreset, renameLayoutPreset, upsertLayoutPreset, validateLayoutPresetName,
} from '../shared/layout-presets';
import { updateRoomPlaybackDelay, type RoomPlaybackDelayUpdate } from '../shared/room-playback-delay';
import {
  DEFAULT_BOSS_KEY_SHORTCUT,
  PLATFORM_LIST,
  SAMPLE_CHANNELS,
  findMatchingLiveChannel,
  getChannelPlatformMeta,
  getVisibleGroups,
  isLivePlatform,
  parseLiveInput,
} from '../shared/platforms';
import {
  type CustomContainerSize,
  MAX_CUSTOM_LEAVES,
  canSplitCustomLeaf,
  countCustomLeaves,
  createCustomTemplateTree,
  findCustomLeafBySlot,
  removeCustomLeaf,
  resetCustomSplitRatios,
  sanitizeCustomLayout,
  splitCustomLeaf,
  swapCustomLeaves,
  updateCustomSplitRatio,
  CUSTOM_TEMPLATE_LEAF_COUNTS,
} from '../shared/custom-layout';
import {
  commitDropPlan,
  type ActiveDragPayload,
  type DropTarget,
} from '../shared/layout-drop';
import {
  MAX_DESKTOP_PANE_SLOTS,
  allocatePaneSlot,
  bumpLayoutRevision,
  changeLayoutInSettings,
  clampStageDockCount,
  createEmptyPane,
  ensurePaneSlots,
  getVisualSlotOrder,
  isSlotVisible,
  promoteStageMainInSettings,
  removeStageDockSlotInSettings,
  resizeStageDockInSettings,
  resolveSingleLayoutTargetSlot,
  resolveStageDockOrder,
  resolveStageMainSlotIndex,
  sanitizeLayoutRevision,
  type LivePaneUrlSnapshot,
} from '../shared/stage-layout';
import {
  prunePausedSlots,
  resolveGlobalPlaybackState,
  setSlotPaused,
  toggleGlobalPausedSlots,
} from '../shared/global-playback';
import {
  BossVisibilityCoordinator,
  createInitialMiniWindowState,
  resolveActiveSlotAfterOverlayExit,
  resolveMiniAudioState,
  resolveMiniTargetSlot,
  type MiniAudioOverride,
} from '../shared/mini-window';
import { clampVolume } from '../shared/volume';
import type {
  AppInfo,
  AppSettings,
  AppUpdateCheckResult,
  AuthStatusMap,
  CastConfigPatch,
  CastRemoteControlCommand,
  CastServerStatus,
  Channel,
  ChannelLibraryOperation,
  ChannelMetaEnrichment,
  ChannelPlatform,
  ChannelQuickOption,
  ChannelSortMode,
  CustomLayoutTemplateId,
  CustomSplitDirection,
  DanmakuArea,
  DanmakuMode,
  DirectStreamResult,
  LayoutMode,
  LibrarySyncSnapshot,
  LiveRoomStatus,
  MiniWindowState,
  PaneSlot,
  PaneViewMode,
  PersistedState,
  PlatformId,
  SlotMigrationStep,
  SplitRatios,
  ThemeMode,
  UpdateDownloadProgress,
} from '../shared/types';
import { CastModal } from './components/CastModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import type { PaneRoomBinding } from './components/LivePane';
import { LoginModal } from './components/LoginModal';
import { Sidebar } from './components/Sidebar';
import { SplitGrid } from './components/SplitGrid';
import { TopBar } from './components/TopBar';
import { readStoredChannel, UpdateModal, type CompletedFullAsset } from './components/UpdateModal';
import { WatchStatsModal } from './components/WatchStatsModal';
import { watchStatsTracker } from './watch-stats-tracker';
import { useStageDockBridge } from './stage/useStageDockBridge';
import appIconUrl from './assets/app-icon.png';

const DEFAULT_AUTH_STATUS: AuthStatusMap = {
  huya: { loggedIn: false },
  douyu: { loggedIn: false },
  bilibili: { loggedIn: false },
  douyin: { loggedIn: false },
  xiaohongshu: { loggedIn: false },
};

const DEFAULT_EPOCHS: Record<PlatformId, number> = {
  huya: 0,
  douyu: 0,
  bilibili: 0,
  douyin: 0,
  xiaohongshu: 0,
};

const FALLBACK_SETTINGS: AppSettings = {
  layout: '1x2',
  sidebarCollapsed: false,
  alwaysOnTop: false,
  globalMuted: false,
  soloSlotIndex: null,
  autoHighestQuality: true,
  hideGiftEffects: true,
  volumeNormalize: false,
  danmakuEnabled: true,
  danmakuArea: 'half',
  danmakuOpacity: 0.85,
  danmakuFontSize: 18,
  danmakuSpeed: 1,
  danmakuMode: 'scroll',
  danmakuBlockKeywords: [],
  danmakuShowSuperChat: true,
  theme: 'light',
  customGroups: [],
  hiddenDefaultGroups: [],
  splitRatios: { col: 50, row: 50 },
  bossKeyShortcut: DEFAULT_BOSS_KEY_SHORTCUT,
  panes: [0, 1, 2, 3].map((slotIndex) => ({
    slotIndex,
    channelId: null,
    url: null,
    platform: null,
    title: `画面 ${slotIndex + 1}`,
    muted: slotIndex !== 0,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  })),
};

const THEME_CYCLE: ThemeMode[] = ['light', 'dark', 'system'];
const isMac = window.livehub?.platform === 'darwin';

export function App() {
  const [channels, setChannels] = useState<Channel[]>(SAMPLE_CHANNELS);
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const stageDockOrder = useMemo(() => resolveStageDockOrder(settings), [settings]);
  const stageDockOrderRef = useRef(stageDockOrder);
  stageDockOrderRef.current = stageDockOrder;
  // 侧栏短链解析早于 handleAddChannel，保留发起解析时的代次来识别迟到的回调。
  const presetGenerationRef = useRef(0);
  const sidebarGeneration = presetGenerationRef.current;
  const [authStatus, setAuthStatus] = useState<AuthStatusMap>(DEFAULT_AUTH_STATUS);
  const [reloadEpochs, setReloadEpochs] = useState<Record<PlatformId, number>>(DEFAULT_EPOCHS);
  const [slotReloadTicks, setSlotReloadTicks] = useState<Record<number, number>>({});
  const [volumeSyncSeqs, setVolumeSyncSeqs] = useState<Record<number, number>>({});
  const [activeSlotIndex, setActiveSlotIndex] = useState(0);
  const [maximizedSlotIndex, setMaximizedSlotIndex] = useState<number | null>(null);
  const [fullscreenSlotIndex, setFullscreenSlotIndex] = useState<number | null>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveDragPayload | null>(null);
  const activeDragRef = useRef<ActiveDragPayload | null>(null);
  activeDragRef.current = activeDrag;
  const [flashSlotIndex, setFlashSlotIndex] = useState<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const [stageScrollToSlot, setStageScrollToSlot] = useState<{ slotIndex: number; seq: number } | null>(null);
  const stageScrollSeqRef = useRef(0);
  const gridContainerSizeRef = useRef<CustomContainerSize | null>(null);
  const [gridContainerSize, setGridContainerSize] = useState<CustomContainerSize | null>(null);
  const [miniState, setMiniState] = useState<MiniWindowState>(() => createInitialMiniWindowState());
  const [miniAudioOverride, setMiniAudioOverride] = useState<MiniAudioOverride | null>(null);
  const [miniNotice, setMiniNotice] = useState<string | null>(null);
  const miniNoticeTimerRef = useRef<number | null>(null);
  const miniStateRef = useRef<MiniWindowState>(miniState);
  miniStateRef.current = miniState;
  const maximizedSlotRef = useRef<number | null>(maximizedSlotIndex);
  maximizedSlotRef.current = maximizedSlotIndex;
  const castSuspendedSlotRef = useRef<number | null>(null);
  const enterMiniModeRef = useRef<(requestedSlotIndex?: number) => Promise<void>>(async () => {});
  const exitMiniModeRef = useRef<() => Promise<void>>(async () => {});
  const miniToggleMuteRef = useRef<() => void>(() => {});
  const webviewFullscreenReqRef = useRef(0);
  const paneLiveSnapshotReadersRef = useRef<Map<number, () => LivePaneUrlSnapshot | null>>(new Map());
  const registerPaneLiveSnapshotReader = useCallback(
    (slotIndex: number, reader: () => LivePaneUrlSnapshot | null) => {
      paneLiveSnapshotReadersRef.current.set(slotIndex, reader);
      return () => {
        if (paneLiveSnapshotReadersRef.current.get(slotIndex) === reader) {
          paneLiveSnapshotReadersRef.current.delete(slotIndex);
        }
      };
    },
    []
  );
  const [webviewPreloadPath, setWebviewPreloadPath] = useState('');
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [watchStatsModalOpen, setWatchStatsModalOpen] = useState(false);
  const [castModalOpen, setCastModalOpen] = useState(false);
  const [castStatus, setCastStatus] = useState<CastServerStatus | null>(null);
  const castStatusRef = useRef(castStatus);
  castStatusRef.current = castStatus;
  const [pendingCastPresetApply, setPendingCastPresetApply] = useState<{
    id: string; name: string; slotIndex: number; fromTitle: string; toTitle: string | null;
    fromUrl: string | null; toUrl: string | null; tvPlaying: boolean; tvConnected: boolean;
  } | null>(null);
  const [closePopoversEpoch, setClosePopoversEpoch] = useState(0);
  const closeTopbarPopovers = useCallback(() => {
    setClosePopoversEpoch((value) => value + 1);
    setPendingCastPresetApply(null);
  }, []);
  const [watchSecondsLookup, setWatchSecondsLookup] = useState<Record<string, number>>({});
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const checkingUpdateRef = useRef<Promise<AppUpdateCheckResult | null> | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [stagedHotUpdateVersion, setStagedHotUpdateVersion] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateDownloadProgress>({
    phase: 'idle', percent: 0, downloadedBytes: 0, totalBytes: 0, speedBytesPerSec: 0,
  });
  const [completedFullAsset, setCompletedFullAsset] = useState<CompletedFullAsset | null>(null);
  const [autoStageRetry, setAutoStageRetry] = useState(0);
  const autoStageInFlight = useRef(false);
  const autoStageMounted = useRef(false);
  const autoStageTimer = useRef<number | undefined>(undefined);
  const attemptedHotVersions = useRef(new Set<string>());
  const cancelledHotVersions = useRef(new Set<string>());
  const hotUpdateHealthSent = useRef(false);
  const [hydrated, setHydrated] = useState(false);
  const [stateWriteFailed, setStateWriteFailed] = useState(false);
  const [stateReadOnly, setStateReadOnly] = useState(false);
  const [splashStage, setSplashStage] = useState<'visible' | 'leaving' | 'gone'>('visible');
  const [liveStatuses, setLiveStatuses] = useState<Record<string, LiveRoomStatus>>({});
  const liveStatusesRef = useRef<Record<string, LiveRoomStatus>>(liveStatuses);
  liveStatusesRef.current = liveStatuses;
  const [effectiveTheme, setEffectiveTheme] = useState<'light' | 'dark'>('light');
  const activeCrossDragIdRef = useRef<string | null>(null);
  const cancelCrossDragRef = useRef<(dragId?: string) => void>(() => {});
  const endCrossDragRef = useRef<(dragId?: string) => void>(() => {});
  const [checkingStatuses, setCheckingStatuses] = useState(false);
  const [bossHidden, setBossHidden] = useState(false);
  const [windowHidden, setWindowHidden] = useState(false);
  const [pausedSlots, setPausedSlots] = useState<Set<number>>(() => new Set());
  const backgroundRef = useRef(false);
  backgroundRef.current = bossHidden || windowHidden;
  const bossVisibility = useRef(new BossVisibilityCoordinator()).current;
  const lastStatusCheckAtRef = useRef(0);
  const prevAuthRef = useRef<AuthStatusMap>(DEFAULT_AUTH_STATUS);
  const authHydratedRef = useRef(false);
  const channelsRef = useRef<Channel[]>(channels);
  const settingsRef = useRef<AppSettings>(settings);
  const stateRevisionRef = useRef<number>(1);
  const adoptedLibraryRevisionRef = useRef(0);
  const adoptedStatusSeqRef = useRef(0);
  const adoptedRemoteRevisionRef = useRef(0);
  const latestLibraryRef = useRef<LibrarySyncSnapshot | null>(null);
  const pendingRemoteRef = useRef<Array<{ cmd: CastRemoteControlCommand; state: PersistedState }>>([]);
  const pendingSlotMigrationsRef = useRef<SlotMigrationStep[]>([]);
  const hydratedRef = useRef(false);
  const persistableSnapshotRef = useRef<PersistedState | null>(null);
  const paneNavigation = useRef(new PaneNavigation()).current;
  const getPaneNavigationGeneration = useCallback((slotIndex: number) => paneNavigation.getGeneration(slotIndex), [paneNavigation]);
  useLayoutEffect(() => {
    settingsRef.current = settings;
    const pendingSteps = pendingSlotMigrationsRef.current;
    persistableSnapshotRef.current = hydrated
      ? {
          channels,
          settings,
          revision: stateRevisionRef.current,
          ...(pendingSteps.length > 0 ? { slotMigrationSteps: pendingSteps.slice() } : {}),
        }
      : null;
  }, [channels, settings, hydrated]);
  const activeSlotRef = useRef(activeSlotIndex);
  activeSlotRef.current = activeSlotIndex;
  const fullscreenSlotRef = useRef(fullscreenSlotIndex);
  fullscreenSlotRef.current = fullscreenSlotIndex;
  const checkingStatusesRef = useRef(false);
  const prevChannelOptionsRef = useRef<{ sig: string; list: ReadonlyArray<ChannelQuickOption> }>({
    sig: '',
    list: [],
  });

  const showMiniNotice = useCallback((message: string) => {
    setMiniNotice(message);
    if (miniNoticeTimerRef.current !== null) {
      window.clearTimeout(miniNoticeTimerRef.current);
    }
    miniNoticeTimerRef.current = window.setTimeout(() => {
      miniNoticeTimerRef.current = null;
      setMiniNotice(null);
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (miniNoticeTimerRef.current !== null) {
        window.clearTimeout(miniNoticeTimerRef.current);
      }
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  const triggerSlotFlash = useCallback((slotIndex: number) => {
    setFlashSlotIndex(slotIndex);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = null;
      setFlashSlotIndex((cur) => (cur === slotIndex ? null : cur));
    }, 1100);
  }, []);

  const requestStageScrollToSlot = useCallback((slotIndex: number) => {
    stageScrollSeqRef.current += 1;
    setStageScrollToSlot({ slotIndex, seq: stageScrollSeqRef.current });
  }, []);

  const handleContainerSizeChange = useCallback((size: CustomContainerSize | null) => {
    gridContainerSizeRef.current = size;
    setGridContainerSize((prev) =>
      prev && size && prev.width === size.width && prev.height === size.height
        ? prev
        : !prev && !size
          ? prev
          : size
    );
  }, []);

  const clearActiveDrag = useCallback(() => {
    activeDragRef.current = null;
    setActiveDrag(null);
  }, []);

  // Guarantee drag shield never sticks on cancel, blur, Escape, or drops outside the grid.
  // Note: Window blur clears local main-window highlight ONLY without cancelling the cross-window
  // drag session, so dragging from Sidebar across displays onto StageDock stays active!
  // Escape & dragend listeners stay bound independently of `activeDrag` so pressing Escape after
  // window blur still cancels an active cross-window drag session immediately.
  useEffect(() => {
    const onEnd = () => {
      clearActiveDrag();
      if (activeCrossDragIdRef.current) {
        endCrossDragRef.current(activeCrossDragIdRef.current);
        activeCrossDragIdRef.current = null;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (activeDrag || activeCrossDragIdRef.current)) {
        clearActiveDrag();
        if (activeCrossDragIdRef.current) {
          cancelCrossDragRef.current(activeCrossDragIdRef.current);
          activeCrossDragIdRef.current = null;
        }
      }
    };
    window.addEventListener('dragend', onEnd, true);
    window.addEventListener('drop', onEnd, false);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('dragend', onEnd, true);
      window.removeEventListener('drop', onEnd, false);
      window.removeEventListener('keydown', onKey);
    };
  }, [activeDrag, clearActiveDrag]);

  useEffect(() => {
    if (!activeDrag) return;
    const onBlur = () => {
      clearActiveDrag();
    };
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
    };
  }, [activeDrag, clearActiveDrag]);

  const syncActiveSlotAfterMiniExit = useCallback(() => {
    setActiveSlotIndex((cur) =>
      resolveActiveSlotAfterOverlayExit(
        cur,
        maximizedSlotRef.current,
        getVisualSlotOrder(settingsRef.current)
      )
    );
  }, []);

  useEffect(() => {
    if (typeof window.livehub?.getMiniModeState === 'function') {
      void window.livehub
        .getMiniModeState()
        .then((st) => {
          setMiniState(st);
          if (!st.active && st.phase === 'normal') {
            setMiniAudioOverride(null);
          }
        })
        .catch(() => {});
    }
    if (typeof window.livehub?.onMiniModeChanged !== 'function') return;
    return window.livehub.onMiniModeChanged((next) => {
      const wasMini = miniStateRef.current.active || miniStateRef.current.phase !== 'normal';
      setMiniState(next);
      if (next.phase === 'normal' && !next.active) {
        setMiniAudioOverride(null);
        if (wasMini) {
          syncActiveSlotAfterMiniExit();
        }
      }
      if (next.error) {
        showMiniNotice(next.error);
      }
    });
  }, [showMiniNotice, syncActiveSlotAfterMiniExit]);

  // Preserve exact array reference unless a channel's id/platform/name actually changed,
  // so 60s status/group refreshes, pin toggles, or drags never pierce React.memo(LivePane)!
  const channelOptions = useMemo<ReadonlyArray<ChannelQuickOption>>(() => {
    const sig = channels
      .map((c) => `${c.id}\t${c.platform}\t${c.name}\t${c.roomId}\t${c.hostId || ''}`)
      .join('\n');
    if (sig === prevChannelOptionsRef.current.sig) {
      return prevChannelOptionsRef.current.list;
    }
    const list: ChannelQuickOption[] = channels.map((c) => ({
      id: c.id,
      platform: c.platform,
      name: c.name,
      roomId: c.roomId,
      ...(c.hostId ? { hostId: c.hostId } : {}),
    }));
    prevChannelOptionsRef.current = { sig, list };
    return list;
  }, [channels]);

  const applyAuthStatusUpdate = useCallback(
    (nextStatus: AuthStatusMap, changedPlatform?: PlatformId) => {
      const prev = prevAuthRef.current;
      for (const platform of ['douyu', 'bilibili'] as const) {
        const current = prev[platform].danmakuAuth;
        if (current && current.revision > (nextStatus[platform].danmakuAuth?.revision ?? -1)) {
          nextStatus = { ...nextStatus, [platform]: prev[platform] };
        }
      }
      const platformsToReload: PlatformId[] = [];
      if (authHydratedRef.current) {
        PLATFORM_LIST.forEach(({ id: pid }) => {
          if (!prev[pid]?.loggedIn && nextStatus[pid]?.loggedIn) {
            platformsToReload.push(pid);
          } else if (changedPlatform === pid && nextStatus[pid]?.loggedIn && !prev[pid]?.loggedIn) {
            platformsToReload.push(pid);
          }
        });
      }
      prevAuthRef.current = nextStatus;
      setAuthStatus(nextStatus);

      if (platformsToReload.length > 0) {
        // Refresh credentials while preserving explicit selections. Automatic tiers are never pinned.
        setReloadEpochs((epochs) => {
          const updated = { ...epochs };
          platformsToReload.forEach((pid) => {
            updated[pid] = (updated[pid] || 0) + 1;
          });
          return updated;
        });
      }
    },
    []
  );

  const adoptLibrarySnapshot = useCallback((snapshot: LibrarySyncSnapshot) => {
    if (snapshot.libraryRevision <= adoptedLibraryRevisionRef.current) return;
    const previousChannels = channelsRef.current;
    adoptedLibraryRevisionRef.current = snapshot.libraryRevision;
    latestLibraryRef.current = snapshot;
    channelsRef.current = snapshot.channels;
    stateRevisionRef.current = Math.max(stateRevisionRef.current, snapshot.revision);
    setChannels(snapshot.channels);
    if (!hydratedRef.current) return;
    const before = new Map(previousChannels.map((channel) => [channel.id, channel]));
    const current = new Map(snapshot.channels.map((channel) => [channel.id, channel]));
    setLiveStatuses((prev) => {
      const statuses = Object.entries(prev);
      const matching = statuses.filter(([id]) => {
        const old = before.get(id);
        const channel = current.get(id);
        return old && channel && old.url === channel.url &&
          old.platform === channel.platform && old.roomId === channel.roomId;
      });
      return matching.length === statuses.length ? prev : Object.fromEntries(matching);
    });
    setSettings((prev) => ({
      ...prev,
      customGroups: snapshot.customGroups,
      hiddenDefaultGroups: snapshot.hiddenDefaultGroups,
      panes: reconcileLibraryPanes(
        prev.panes, previousChannels, snapshot.channels,
        snapshot.renamedChannelId ? new Set([snapshot.renamedChannelId]) : undefined
      ),
    }));
  }, [setSettings]);

  const applyLibraryOperation = useCallback(async (op: ChannelLibraryOperation) => {
    const background = op.type === 'enrich-channel-meta' || op.type === 'enrich-channels-meta-batch';
    const result = await window.livehub.applyLibraryOperation(
      background ? op : { ...op, opId: op.opId ?? crypto.randomUUID() }
    );
    adoptLibrarySnapshot(result.snapshot);
    return result;
  }, [adoptLibrarySnapshot]);

  // Sync light/dark/system theme with DOM attribute and Windows titlebar overlay
  useEffect(() => {
    const mode: ThemeMode = settings.theme ?? 'light';
    const media = window.matchMedia('(prefers-color-scheme: dark)');

    const applyTheme = () => {
      const isDark = mode === 'dark' || (mode === 'system' && media.matches);
      setEffectiveTheme(isDark ? 'dark' : 'light');
      document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
      if (typeof window.livehub?.setWindowTheme === 'function') {
        void window.livehub.setWindowTheme(isDark);
      }
    };

    applyTheme();
    if (mode === 'system') {
      media.addEventListener('change', applyTheme);
      return () => media.removeEventListener('change', applyTheme);
    }
  }, [settings.theme]);

  useEffect(() => {
    let mounted = true;
    void watchStatsTracker.hydrate();
    const unlistenWatchSummary = watchStatsTracker.subscribeSummary((lookup) => {
      if (mounted) {
        setWatchSecondsLookup(lookup);
      }
    });

    const unlistenPersistence = window.livehub.onStatePersistenceStatus(setStateWriteFailed);
    const unlistenRecovery = window.livehub.onStateReadOnlyRecovery((readOnly) => {
      if (readOnly) setStateReadOnly(true);
    });
    const unlistenLibrary = window.livehub.onLibrarySync(adoptLibrarySnapshot);
    const unlistenLiveStatuses = window.livehub.onLiveStatusesSync((packet) => {
      if (packet.statusSeq <= adoptedStatusSeqRef.current) return;
      adoptedStatusSeqRef.current = packet.statusSeq;
      setLiveStatuses(packet.statuses);
    });

    const loadStateWhenReadable = async () => {
      while (mounted) {
        const state = await window.livehub.loadState();
        if (state) return state;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 1200));
      }
      return null;
    };

    const visibilityToken = bossVisibility.captureSnapshotToken();
    Promise.all([
      loadStateWhenReadable(),
      window.livehub.getWebviewPreloadPath(),
      window.livehub.getAuthStatus(),
      typeof window.livehub.getWindowVisibility === 'function'
        ? window.livehub.getWindowVisibility().catch(() => null)
        : Promise.resolve(null),
    ]).then(([state, preloadPath, initialAuth, initialVisibility]) => {
      if (!mounted || !state) return;
      if (initialVisibility && bossVisibility.applyInitialSnapshot(visibilityToken, initialVisibility.bossHidden)) {
        setWindowHidden(initialVisibility.hidden);
        watchStatsTracker.setWindowVisibility(initialVisibility);
        setBossHidden(bossVisibility.getBossHidden());
      }
      const revision = state.revision ?? 1;
      stateRevisionRef.current = Math.max(stateRevisionRef.current, revision);
      adoptLibrarySnapshot({
        channels: state.channels,
        customGroups: state.settings.customGroups ?? [],
        hiddenDefaultGroups: state.settings.hiddenDefaultGroups ?? [],
        libraryRevision: state.libraryRevision ?? 1,
        revision,
      });
      let initialSettings = state.settings;
      for (const remote of pendingRemoteRef.current) {
        if ((remote.state.revision ?? 0) > revision) {
          initialSettings = mergeCastRemoteSettings(initialSettings, remote.state.settings, remote.cmd);
        }
      }
      pendingRemoteRef.current = [];
      adoptedRemoteRevisionRef.current = Math.max(adoptedRemoteRevisionRef.current, revision);
      const library = latestLibraryRef.current!;
      setSettings({
        ...initialSettings,
        customGroups: library.customGroups,
        hiddenDefaultGroups: library.hiddenDefaultGroups,
        panes: reconcileLibraryPanes(
          initialSettings.panes, state.channels, library.channels,
          library.renamedChannelId ? new Set([library.renamedChannelId]) : undefined
        ),
      });
      hydratedRef.current = true;
      const initialVisualOrder = getVisualSlotOrder(initialSettings);
      if (initialSettings.layout === 'stage') {
        setActiveSlotIndex(resolveStageMainSlotIndex(initialSettings));
      } else {
        setActiveSlotIndex(initialVisualOrder[0] ?? 0);
      }
      setWebviewPreloadPath(preloadPath);
      applyAuthStatusUpdate(initialAuth);
      authHydratedRef.current = true;
      setHydrated(true);
      if (state.settings.alwaysOnTop) {
        void window.livehub.setAlwaysOnTop(true);
      }
    });

    const unlistenBoss = window.livehub.onBossKeyTriggered((hidden) => {
      watchStatsTracker.setBossHidden(hidden);
      setBossHidden(bossVisibility.applyLiveEvent(hidden));
    });

    const unlistenWindowVisibility =
      typeof window.livehub.onWindowVisibilityChanged === 'function'
        ? window.livehub.onWindowVisibilityChanged((payload) => {
            setWindowHidden(payload.hidden);
            watchStatsTracker.setWindowVisibility(payload);
            setBossHidden(bossVisibility.applyLiveEvent(payload.bossHidden));
          })
        : () => {};

    const unlistenAuth = window.livehub.onAuthStatusChanged(({ status, changedPlatform }) => {
      applyAuthStatusUpdate(status, changedPlatform);
    });

    if (typeof window.livehub.getCastStatus === 'function') {
      void window.livehub
        .getCastStatus()
        .then((st) => {
          if (mounted) setCastStatus(st);
        })
        .catch(() => {});
    }

    const unlistenCastStatus =
      typeof window.livehub.onCastStatusChanged === 'function'
        ? window.livehub.onCastStatusChanged((st) => {
            if (mounted) setCastStatus(st);
          })
        : () => {};

    // A remote command can restore the last saved value while the local wheel edit is still pending.
    const signalRemoteVolume = (cmd: CastRemoteControlCommand) => {
      if (cmd.type !== 'set-volume' || !Number.isFinite(cmd.volume)) return;
      const slot = cmd.slotIndex ?? 0;
      if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_DESKTOP_PANE_SLOTS) return;
      setVolumeSyncSeqs((prev) => ({ ...prev, [slot]: (prev[slot] ?? 0) + 1 }));
    };
    const unlistenCastRemoteCmd =
      typeof window.livehub.onCastRemoteCommand === 'function'
        ? window.livehub.onCastRemoteCommand((cmd, authoritativeState) => {
            if (!authoritativeState) {
              signalRemoteVolume(cmd);
              if (cmd.type === 'select-channel') paneNavigation.invalidate(cmd.slotIndex ?? 0);
              setSettings((prev) => applyCastRemoteCommandToSettings(prev, channelsRef.current, cmd));
              return;
            }
            const revision = authoritativeState.revision ?? 0;
            if (revision <= adoptedRemoteRevisionRef.current) return;
            adoptedRemoteRevisionRef.current = revision;
            stateRevisionRef.current = Math.max(stateRevisionRef.current, revision);
            if (!hydratedRef.current) {
              if (cmd.type === 'select-channel') paneNavigation.invalidate(cmd.slotIndex ?? 0);
              pendingRemoteRef.current.push({ cmd, state: authoritativeState });
              return;
            }
            const authLayoutRev = sanitizeLayoutRevision(authoritativeState.settings.layoutRevision);
            const localLayoutRev = sanitizeLayoutRevision(settingsRef.current.layoutRevision);
            if (pendingSlotMigrationsRef.current.length > 0) {
              pendingSlotMigrationsRef.current = pendingSlotMigrationsRef.current.filter(
                (step) => step.toLayoutRevision > authLayoutRev
              );
            }
            const maxSlots = Math.max(
              authoritativeState.settings.panes.length,
              settingsRef.current.panes.length
            );
            const migMap = composeApplicableSlotMigration(
              pendingSlotMigrationsRef.current,
              authLayoutRev,
              localLayoutRev,
              maxSlots
            );
            let effectiveCmd = cmd;
            let effectiveAuthSettings = authoritativeState.settings;
            if (migMap.size > 0) {
              const remapSlot = (slot: number) => migMap.get(slot) ?? slot;
              if (cmd.type !== 'update-danmaku-prefs' && cmd.type !== 'reload-stream') {
                const mappedSlot = remapSlot(cmd.slotIndex ?? 0);
                effectiveCmd = { ...cmd, slotIndex: mappedSlot };
              }
              const remappedPanes = ensurePaneSlots(authoritativeState.settings.panes, maxSlots).slice();
              for (let oldIdx = 0; oldIdx < authoritativeState.settings.panes.length; oldIdx += 1) {
                const authPane = authoritativeState.settings.panes[oldIdx];
                if (!authPane) continue;
                const destIdx = remapSlot(oldIdx);
                remappedPanes[destIdx] = destIdx === oldIdx ? authPane : { ...authPane, slotIndex: destIdx };
              }
              effectiveAuthSettings = {
                ...authoritativeState.settings,
                panes: remappedPanes,
                soloSlotIndex:
                  authoritativeState.settings.soloSlotIndex === null
                    ? null
                    : remapSlot(authoritativeState.settings.soloSlotIndex),
                ...(authoritativeState.settings.castTargetSlotIndex !== undefined
                  ? { castTargetSlotIndex: remapSlot(authoritativeState.settings.castTargetSlotIndex) }
                  : {}),
              };
            }
            signalRemoteVolume(effectiveCmd);
            if (effectiveCmd.type === 'select-channel') paneNavigation.invalidate(effectiveCmd.slotIndex ?? 0);
            const currentChannels = channelsRef.current;
            setSettings((prev) => {
              const merged = mergeCastRemoteSettings(prev, effectiveAuthSettings, effectiveCmd);
              return {
                ...merged,
                panes: reconcileLibraryPanes(merged.panes, [], currentChannels),
              };
            });
          })
        : () => {};

    const unlistenTray =
      typeof window.livehub.onTrayAction === 'function'
        ? window.livehub.onTrayAction((action) => {
            if (action === 'toggle-mute') {
              if (miniStateRef.current.active) {
                miniToggleMuteRef.current();
              } else {
                setSettings((prev) => ({ ...prev, globalMuted: !prev.globalMuted }));
              }
            } else if (action === 'toggle-mini-window') {
              if (miniStateRef.current.active) {
                void exitMiniModeRef.current();
              } else {
                void enterMiniModeRef.current();
              }
            } else if (action === 'open-settings') {
              setWatchStatsModalOpen(false);
              setCastModalOpen(false);
              setLoginModalOpen(true);
            } else if (action === 'open-watch-stats') {
              setLoginModalOpen(false);
              setCastModalOpen(false);
              setWatchStatsModalOpen(true);
            } else if (action === 'open-cast') {
              setLoginModalOpen(false);
              setWatchStatsModalOpen(false);
              setUpdateModalOpen(false);
              setCastModalOpen(true);
            }
          })
        : () => {};

    const unlistenClose =
      typeof window.livehub.onBeforeWindowClose === 'function'
        ? window.livehub.onBeforeWindowClose(() => {
            const flushTasks: Array<Promise<unknown>> = [watchStatsTracker.flushAsync()];
            const snapshot = persistableSnapshotRef.current;
            if (snapshot) {
              flushTasks.push(
                window.livehub
                  .saveState(snapshot)
                  .then((rev) => {
                    if (typeof rev === 'number' && rev > stateRevisionRef.current) {
                      stateRevisionRef.current = rev;
                    }
                    const sentLayoutRev = sanitizeLayoutRevision(snapshot.settings.layoutRevision);
                    if (snapshot.slotMigrationSteps && pendingSlotMigrationsRef.current.length > 0) {
                      pendingSlotMigrationsRef.current = pendingSlotMigrationsRef.current.filter(
                        (step) => step.toLayoutRevision > sentLayoutRev
                      );
                    }
                  })
              );
            }
            void Promise.allSettled(flushTasks).finally(() => {
              void window.livehub.ackBeforeClose?.();
            });
          })
        : () => {};

    const unlistenFullscreen =
      typeof window.livehub.onWindowFullScreenChanged === 'function'
        ? window.livehub.onWindowFullScreenChanged((isFs) => {
            if (!isFs) {
              setFullscreenSlotIndex(null);
              syncActiveSlotAfterMiniExit();
            }
          })
        : () => {};

    return () => {
      mounted = false;
      unlistenWatchSummary();
      unlistenLibrary();
      unlistenPersistence();
      unlistenRecovery();
      unlistenLiveStatuses();
      unlistenBoss();
      unlistenWindowVisibility();
      unlistenAuth();
      unlistenCastStatus();
      unlistenCastRemoteCmd();
      unlistenTray();
      unlistenClose();
      unlistenFullscreen();
    };
  }, [adoptLibrarySnapshot, applyAuthStatusUpdate, paneNavigation, setSettings]);

  // Register unload flush once (using latest refs) + debounced disk persistence
  useEffect(() => {
    const flushNow = () => {
      watchStatsTracker.flushNow();
      const snapshot = persistableSnapshotRef.current;
      if (snapshot) void window.livehub.saveState(snapshot);
    };
    window.addEventListener('beforeunload', flushNow);
    return () => {
      window.removeEventListener('beforeunload', flushNow);
    };
  }, []);

  useEffect(() => {
    const payload = persistableSnapshotRef.current;
    if (!payload) return;
    const delayMs = castStatus?.listening ? 90 : 420;
    const timer = window.setTimeout(() => {
      void window.livehub.saveState(payload).then((rev) => {
        if (typeof rev === 'number' && rev > stateRevisionRef.current) {
          stateRevisionRef.current = rev;
        }
        const sentLayoutRev = sanitizeLayoutRevision(payload.settings.layoutRevision);
        if (payload.slotMigrationSteps && pendingSlotMigrationsRef.current.length > 0) {
          pendingSlotMigrationsRef.current = pendingSlotMigrationsRef.current.filter(
            (step) => step.toLayoutRevision > sentLayoutRev
          );
        }
      });
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [channels, settings, hydrated, castStatus?.listening]);

  const refreshLiveStatuses = useCallback(async (targetList?: Channel[], options?: { maxAgeMs?: number }) => {
    const rawList = targetList ?? channelsRef.current;
    const list = rawList.filter(
      (c): c is Channel & { platform: PlatformId } =>
        isLivePlatform(c.platform) && c.roomId.trim().toLowerCase() !== 'home'
    );
    if (
      list.length === 0 ||
      typeof window.livehub?.checkLiveStatuses !== 'function'
    ) {
      return;
    }
    if (!targetList && checkingStatusesRef.current) return;
    if (!targetList) {
      checkingStatusesRef.current = true;
      lastStatusCheckAtRef.current = Date.now();
      setCheckingStatuses(true);
    }
    try {
      const res = await window.livehub.checkLiveStatuses(
        list.map((c) => ({
          id: c.id,
          platform: c.platform,
          roomId: c.roomId,
          ...(c.platform === 'xiaohongshu' ? { roomUrl: c.url } : {}),
        })),
        options
      );
      const currentChannels = channelsRef.current;
      const currentById = new Map(currentChannels.map((c) => [c.id, c]));
      const { customGroups, hiddenDefaultGroups } = latestLibraryRef.current ?? settingsRef.current;
      const visibleGroups = getVisibleGroups(customGroups, hiddenDefaultGroups, currentChannels);
      const entries = list.flatMap((expected): ChannelMetaEnrichment[] => {
        const info = res[expected.id];
        const current = currentById.get(expected.id);
        if (!info || (info.roomId && info.roomId !== expected.roomId)) return [];
        const entry = {
          channelId: expected.id,
          expectedPlatform: expected.platform,
          expectedRoomId: expected.roomId,
          expectedUrl: expected.url,
          anchorName: info.anchorName,
          category: info.category,
          liveTitle: info.title ?? '',
          hostId: info.hostId,
        };
        const next = enrichLibraryChannel(current, entry, visibleGroups);
        return next && next !== current ? [entry] : [];
      });
      if (entries.length) await applyLibraryOperation({ type: 'enrich-channels-meta-batch', entries });

    } catch {
      // Ignore transient network failures
    } finally {
      if (!targetList) {
        checkingStatusesRef.current = false;
        setCheckingStatuses(false);
      }
    }
  }, [applyLibraryOperation]);

  // Smooth Apple-style opening curtain reveal once state is hydrated
  useEffect(() => {
    if (!hydrated) return;
    const leaveTimer = window.setTimeout(() => setSplashStage('leaving'), 260);
    const goneTimer = window.setTimeout(() => setSplashStage('gone'), 760);
    return () => {
      window.clearTimeout(leaveTimer);
      window.clearTimeout(goneTimer);
    };
  }, [hydrated]);

  // Auto-check all channels on startup and every 60s (pauses when window is hidden or sidebar is collapsed)
  useEffect(() => {
    if (!hydrated) return;
    if (!backgroundRef.current && !document.hidden) void refreshLiveStatuses(undefined, { maxAgeMs: 45_000 });
    const timer = window.setInterval(() => {
      if (document.hidden || backgroundRef.current || settingsRef.current.sidebarCollapsed) {
        return;
      }
      void refreshLiveStatuses(undefined, { maxAgeMs: 45_000 });
    }, 60_000);
    const onVisibility = () => {
      if (
        !document.hidden &&
        !backgroundRef.current &&
        !settingsRef.current.sidebarCollapsed &&
        Date.now() - lastStatusCheckAtRef.current >= 45_000
      ) {
        void refreshLiveStatuses(undefined, { maxAgeMs: 45_000 });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hydrated, refreshLiveStatuses]);

  // Refresh immediately when sidebar is reopened or boss-key returns after a pause
  useEffect(() => {
    if (!hydrated || bossHidden || windowHidden || settings.sidebarCollapsed || document.hidden) return;
    if (Date.now() - lastStatusCheckAtRef.current >= 45_000) {
      void refreshLiveStatuses(undefined, { maxAgeMs: 45_000 });
    }
  }, [hydrated, bossHidden, windowHidden, settings.sidebarCollapsed, refreshLiveStatuses]);

  const visualOrder = useMemo(() => getVisualSlotOrder(settings), [settings]);
  const stageMainSlotIndex = resolveStageMainSlotIndex(settings);
  const playingChannelIds = useMemo(() => {
    const ids = new Set<string>();
    visualOrder.forEach((slot) => {
      const p = settings.panes[slot];
      if (p?.channelId && p.url) ids.add(p.channelId);
    });
    return ids;
  }, [visualOrder, settings.panes]);

  const handlePromoteStageMain = useCallback((slotIndex: number) => {
    const current = settingsRef.current;
    const promotion = promoteStageMainInSettings(current, slotIndex);
    if (!promotion.promoted) return;

    setSettings((prev) => {
      const result = prev === current ? promotion : promoteStageMainInSettings(prev, slotIndex);
      return result.promoted ? result.settings : prev;
    });
    setActiveSlotIndex(slotIndex);
    setMaximizedSlotIndex((cur) => (cur !== null && cur !== slotIndex ? null : cur));
    if (!allVisiblePausedRef.current) {
      setPausedSlots((prev) => setSlotPaused(prev, slotIndex, false));
    }
  }, []);

  const loadUrlInPane = useCallback(
    (
      slotIndex: number,
      url: string,
      title?: string,
      channelId: string | null = null,
      explicitPlatform?: ChannelPlatform | null,
      modeOverride?: PaneViewMode
    ) => {
      paneNavigation.invalidate(slotIndex);
      const parsed = explicitPlatform ? null : parseLiveInput(url);
      const platform: ChannelPlatform | null =
        explicitPlatform ?? (parsed?.ok ? parsed.platform : 'web');
      const matchedBookmark =
        !channelId && platform && platform !== 'web'
          ? (() => {
              const p = parsed?.ok ? parsed : parseLiveInput(url, platform);
              if (!p.ok || p.roomId === 'home') return undefined;
              return findMatchingLiveChannel(channelsRef.current, {
                platform: p.platform,
                roomId: p.roomId,
                url,
              });
            })()
          : undefined;
      const effectiveChannelId = channelId ?? matchedBookmark?.id ?? null;
      const platformMeta = platform ? getChannelPlatformMeta(platform) : null;
      setSettings((prev) => {
        const nextPanes = prev.panes.map((p) =>
          p.slotIndex === slotIndex
            ? {
                ...p,
                url,
                channelId: effectiveChannelId,
                platform,
                ...(modeOverride ? { mode: modeOverride } : {}),
                title: matchedBookmark?.name || title || platformMeta?.name || '直播间',
                preferredQualityId: undefined,
                preferredLineId: undefined,
              }
            : p
        );
        return { ...prev, panes: nextPanes };
      });
      setActiveSlotIndex(slotIndex);
    },
    [paneNavigation]
  );

  const loadChannelInPane = useCallback(
    (slotIndex: number, channel: Channel) => {
      loadUrlInPane(slotIndex, channel.url, channel.name, channel.id, channel.platform);
    },
    [loadUrlInPane]
  );

  const handleSelectChannelById = useCallback(
    (slotIndex: number, channelId: string) => {
      const chosen = channelsRef.current.find((c) => c.id === channelId);
      if (chosen) {
        loadChannelInPane(slotIndex, chosen);
      }
    },
    [loadChannelInPane]
  );

  const openChannelSmart = useCallback(
    (channel: Channel, plannedSlot?: number) => {
      const current = settingsRef.current;
      const targetSlot = plannedSlot ?? pickChannelOpenSlot(current, activeSlotRef.current, channel.id);
      if (!isSlotVisible(current, targetSlot)) return;
      const pane = current.panes[targetSlot];
      if (pane?.channelId === channel.id && pane.url) {
        if (pane.url !== channel.url) loadChannelInPane(targetSlot, channel);
        if (current.layout === 'stage' && targetSlot !== resolveStageMainSlotIndex(current)) {
          handlePromoteStageMain(targetSlot);
        } else if (pane.url === channel.url) {
          setActiveSlotIndex(targetSlot);
        }
        return;
      }

      loadChannelInPane(targetSlot, channel);
    },
    [handlePromoteStageMain, loadChannelInPane]
  );

  const openUnbookmarkedStreamerSmart = useCallback(
    (item: { platform: PlatformId; roomId: string; url: string; displayName: string }) => {
      const current = settingsRef.current;
      const order = getVisualSlotOrder(current);
      const visiblePanes = order.map((slot) => current.panes[slot]).filter((p): p is PaneSlot => Boolean(p));
      const activeSlotIndex = activeSlotRef.current;
      const normUrl = item.url.trim().toLowerCase();
      const existing = visiblePanes.find((p) => {
        if (!p.url) return false;
        if (p.url.trim().toLowerCase() === normUrl) return true;
        if (current.layout !== 'stage' || p.platform !== item.platform) return false;
        const parsed = parseLiveInput(p.url, item.platform);
        return parsed.ok && parsed.platform === item.platform && parsed.roomId === item.roomId;
      });
      if (existing) {
        if (current.layout === 'stage' && existing.slotIndex !== resolveStageMainSlotIndex(current)) {
          handlePromoteStageMain(existing.slotIndex);
        } else {
          setActiveSlotIndex(existing.slotIndex);
        }
        return;
      }
      const activePane = visiblePanes.find((p) => p.slotIndex === activeSlotIndex);
      const targetSlot =
        (activePane && !activePane.url ? activePane.slotIndex : null) ??
        visiblePanes.find((p) => !p.url)?.slotIndex ??
        (activePane?.slotIndex ?? visiblePanes[0]?.slotIndex ?? 0);

      loadUrlInPane(targetSlot, item.url, item.displayName, null, item.platform);
    },
    [handlePromoteStageMain, loadUrlInPane]
  );

  const handleAddChannel = useCallback(
    async (channel: Channel, openImmediately = true, bindSlotIndex?: number, canBind?: () => boolean) => {
      const isCurrent = bindSlotIndex === undefined ? undefined : paneNavigation.capture(bindSlotIndex);
      const opening = openImmediately && bindSlotIndex === undefined
        ? paneNavigation.captureChannelOpening(
            settingsRef.current, activeSlotRef.current, findMatchingLiveChannel(channelsRef.current, channel)?.id
          )
        : undefined;
      if (canBind && !canBind()) return { ok: false, error: '当前窗格已切换' };
      const result = await applyLibraryOperation({ type: 'add-channel', channel }).catch(() => null);
      if (!result?.ok || !result.channel) return { ok: false, error: result?.error };
      const savedId = result.channel.id;
      const saved = channelsRef.current.find((item) => item.id === savedId);
      if (!saved) return { ok: false, error: '频道已删除' };
      if (bindSlotIndex !== undefined && isCurrent) {
        setSettings((prev) => {
          if (!isCurrent() || (canBind && !canBind())) return prev;
          const channel = channelsRef.current.find((item) => item.id === savedId);
          if (!channel) return prev;
          return {
            ...prev,
            panes: prev.panes.map((pane) => pane.slotIndex === bindSlotIndex ? {
              ...pane, channelId: channel.id, platform: channel.platform, url: channel.url, title: channel.name,
            } : pane),
          };
        });
      }
      void refreshLiveStatuses([saved]);
      if (opening?.isCurrent()) openChannelSmart(saved, opening.slotIndex);
      else if (openImmediately && isCurrent?.()) openChannelSmart(saved, bindSlotIndex);
      return { ok: true, persisted: result.persisted };
    },
    [applyLibraryOperation, openChannelSmart, paneNavigation, refreshLiveStatuses, setSettings]
  );

  const handleBookmarkFromPane = useCallback(
    (channel: Channel, slotIndex: number, canBind: () => boolean) =>
      handleAddChannel(channel, false, slotIndex, canBind),
    [handleAddChannel]
  );

  const submitLibraryOperation = useCallback((op: ChannelLibraryOperation) => {
    void applyLibraryOperation(op).catch(() => {});
  }, [applyLibraryOperation]);

  const handleRemoveChannel = useCallback((channelId: string) => {
    submitLibraryOperation({ type: 'delete-channel', channelId });
  }, [submitLibraryOperation]);

  const handleTogglePin = useCallback((channelId: string) => {
    const current = channelsRef.current.find((channel) => channel.id === channelId);
    if (current) submitLibraryOperation({ type: 'set-pinned', channelId, pinned: !current.pinned });
  }, [submitLibraryOperation]);

  const handleReorderChannels = useCallback(
    (channelId: string, targetChannelId: string, position: 'before' | 'after') => {
      if (!channelId || !targetChannelId || channelId === targetChannelId) return;
      submitLibraryOperation({ type: 'move-channel', channelId, targetChannelId, position });
    },
    [submitLibraryOperation]
  );

  const handleChangeChannelSortMode = useCallback((mode: ChannelSortMode) => {
    setSettings((prev) => ({ ...prev, channelSortMode: mode }));
  }, [setSettings]);

  const handleRenameChannel = useCallback((channelId: string, name: string, group?: string) => {
    if (name.trim()) submitLibraryOperation({ type: 'rename-channel', channelId, name, group });
  }, [submitLibraryOperation]);

  const handleRoomMeta = useCallback(
    (binding: PaneRoomBinding, result: DirectStreamResult) => {
      const { slotIndex, navigationGeneration, channelId, expectedUrl, platform, roomId } = binding;
      const pane = settingsRef.current.panes[slotIndex];
      if (paneNavigation.getGeneration(slotIndex) !== navigationGeneration ||
          pane?.channelId !== channelId || pane.url !== expectedUrl || pane.platform !== platform) return;

      const channel = channelsRef.current.find((item) => item.id === channelId);
      if (!channel || channel.platform !== platform || channel.roomId !== roomId || channel.url !== expectedUrl) return;
      const { playerObservation, category, title, anchorName, hostId, status } = result;
      if (!playerObservation) return;
      if (status === 'live' || status === 'replay' || status === 'offline') {
        void window.livehub.reportPlayerLiveStatus({
          channelId, platform, roomId, expectedUrl, status, title, anchorName, hostId, category,
          observation: playerObservation,
        }).catch(() => {});
      }
      const entry = {
        channelId, expectedPlatform: platform, expectedRoomId: roomId, expectedUrl,
        expectedTargetVersion: playerObservation.targetVersion,
        category, liveTitle: category ? title : undefined, anchorName, hostId,
      };
      const { customGroups, hiddenDefaultGroups } = latestLibraryRef.current ?? settingsRef.current;
      const groups = getVisibleGroups(customGroups, hiddenDefaultGroups, channelsRef.current);
      if (enrichLibraryChannel(channel, entry, groups) !== channel) {
        submitLibraryOperation({ type: 'enrich-channel-meta', ...entry });
      }
    },
    [paneNavigation, submitLibraryOperation]
  );

  const handleAddGroup = useCallback((name: string) => {
    submitLibraryOperation({ type: 'create-group', name });
  }, [submitLibraryOperation]);

  const handleRemoveGroup = useCallback((name: string) => {
    submitLibraryOperation({ type: 'delete-group', name });
  }, [submitLibraryOperation]);

  const handleRenameGroup = useCallback((oldName: string, newName: string) => {
    submitLibraryOperation({ type: 'rename-group', oldName, newName });
  }, [submitLibraryOperation]);

  const handleRestoreDefaultGroups = useCallback(() => {
    submitLibraryOperation({ type: 'restore-default-groups' });
  }, [submitLibraryOperation]);

  const handleImportChannels = useCallback(
    async (imported: Channel[], importedGroups: string[] = []) => {
      const previousIds = new Set(channelsRef.current.map((channel) => channel.id));
      const result = await applyLibraryOperation({
        type: 'import-channels', channels: imported, customGroups: importedGroups,
      });
      if (!result.ok || !result.importCounts) throw new Error(result.error || '导入失败');
      const added = result.snapshot.channels.filter((channel) => !previousIds.has(channel.id));
      if (added.length) void refreshLiveStatuses(added);
      // 等待写盘期间可能又收到收藏同步，使用已采纳的最新权威快照。
      return { ...result.importCounts, persisted: result.persisted, channels: channelsRef.current };
    },
    [applyLibraryOperation, refreshLiveStatuses]
  );

  const handleImportLayoutPresets = useCallback((raw: unknown, latestChannels = channelsRef.current) => {
    const now = Date.now();
    const current = settingsRef.current;
    const result = applyImportedLayoutPresets(current, raw, latestChannels, now);
    if (result.added) {
      setSettings((prev) => prev === current ? result.settings :
        applyImportedLayoutPresets(prev, raw, latestChannels, now).settings);
    }
    return { added: result.added, skipped: result.skipped, limitSkipped: result.limitSkipped };
  }, [setSettings]);

  const handleSaveLayoutPreset = useCallback((name: string, overwritePresetId?: string) => {
    const current = settingsRef.current;
    const presets = current.layoutPresets ?? [];
    const checked = validateLayoutPresetName(name, presets, overwritePresetId);
    if (!checked.ok) return { ok: false, error: checked.message, duplicatePresetId: checked.duplicatePresetId };
    if (!overwritePresetId && presets.length >= MAX_LAYOUT_PRESETS) {
      return { ok: false, error: '看播分组已达上限' };
    }
    const now = Date.now();
    const order = stageDockOrderRef.current;
    const library = channelsRef.current;
    const capture = (prev: AppSettings) => {
      const existing = prev.layoutPresets?.find((p) => p.id === overwritePresetId);
      if (overwritePresetId && !existing) return { ok: false as const, error: '看播分组已删除' };
      return captureLayoutPreset({
        name: existing?.name ?? checked.name, settings: prev, stageDockOrder: order, channels: library,
        existingId: existing?.id, createdAt: existing?.createdAt, now,
      });
    };
    const result = capture(current);
    if (!result.ok) return result;
    setSettings((prev) => {
      const latest = prev === current ? result : capture(prev);
      return latest.ok ? upsertLayoutPreset(prev, latest.preset) : prev;
    });
    showMiniNotice(`已${overwritePresetId ? '更新' : '保存'}看播分组「${result.preset.name}」`);
    return { ok: true };
  }, [setSettings, showMiniNotice]);

  const handleUpdateLayoutPreset = useCallback((id: string) => {
    const preset = settingsRef.current.layoutPresets?.find((p) => p.id === id);
    return preset ? handleSaveLayoutPreset(preset.name, id) : { ok: false, error: '看播分组已删除' };
  }, [handleSaveLayoutPreset]);

  const handleRenameLayoutPreset = useCallback((id: string, nextName: string) => {
    const presets = settingsRef.current.layoutPresets ?? [];
    if (!presets.some((p) => p.id === id)) return { ok: false, error: '看播分组已删除' };
    const checked = validateLayoutPresetName(nextName, presets, id);
    if (!checked.ok) return { ...checked, error: checked.message };
    const now = Date.now();
    setSettings((prev) => renameLayoutPreset(prev, id, checked.name, now));
    showMiniNotice(`看播分组已重命名为「${checked.name}」`);
    return checked;
  }, [setSettings, showMiniNotice]);

  const handleDeleteLayoutPreset = useCallback((id: string) => {
    const preset = settingsRef.current.layoutPresets?.find((p) => p.id === id);
    if (!preset) return;
    setSettings((prev) => deleteLayoutPreset(prev, id));
    showMiniNotice(`已删除看播分组「${preset.name}」`);
  }, [setSettings, showMiniNotice]);

  const handleToggleMute = useCallback((slotIndex: number) => {
    setSettings((prev) => {
      // If globally muted, clicking unmute on a specific pane unmutes ONLY that pane cleanly
      if (prev.globalMuted) {
        return {
          ...prev,
          globalMuted: false,
          soloSlotIndex: null,
          panes: prev.panes.map((p) => ({
            ...p,
            muted: p.slotIndex === slotIndex ? false : true,
          })),
        };
      }
      if (prev.soloSlotIndex !== null && prev.soloSlotIndex !== slotIndex) {
        return {
          ...prev,
          globalMuted: false,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === slotIndex ? { ...p, muted: false } : p
          ),
        };
      }
      if (prev.soloSlotIndex === slotIndex) {
        return {
          ...prev,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === slotIndex ? { ...p, muted: true } : p
          ),
        };
      }
      return {
        ...prev,
        globalMuted: false,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex ? { ...p, muted: !p.muted } : p
        ),
      };
    });
  }, []);

  const handleToggleSolo = useCallback((slotIndex: number) => {
    setSettings((prev) => ({
      ...prev,
      globalMuted: false,
      soloSlotIndex: prev.soloSlotIndex === slotIndex ? null : slotIndex,
    }));
  }, []);

  const handleToggleMode = useCallback((slotIndex: number, mode: PaneViewMode) => {
    setSettings((prev) => ({
      ...prev,
      panes: prev.panes.map((p) => (p.slotIndex === slotIndex ? { ...p, mode } : p)),
    }));
  }, []);

  const handleUpdatePanePrefs = useCallback(
    (
      slotIndex: number,
      patch: Partial<
        Pick<
          PaneSlot,
          | 'volume'
          | 'fitMode'
          | 'preferredQualityId'
          | 'preferredLineId'
          | 'danmakuEnabled'
          | 'webZoom'
          | 'webUserAgentMode'
        >
      >
    ) => {
      const normalizedPatch =
        patch.volume !== undefined
          ? { ...patch, volume: clampVolume(patch.volume, 1) }
          : patch;
      setSettings((prev) => ({
        ...prev,
        panes: prev.panes.map((p) => (p.slotIndex === slotIndex ? { ...p, ...normalizedPatch } : p)),
      }));
    },
    []
  );

  const handleUpdateTitle = useCallback((slotIndex: number, title: string) => {
    setSettings((prev) => {
      const target = prev.panes[slotIndex];
      if (!target || target.title === title) return prev;
      if (target.channelId) {
        const ch = channelsRef.current.find((c) => c.id === target.channelId);
        if (ch?.remarkLocked) return prev;
      }
      return {
        ...prev,
        panes: prev.panes.map((p) => (p.slotIndex === slotIndex ? { ...p, title } : p)),
      };
    });
  }, []);

  const handleClearPane = useCallback((slotIndex: number) => {
    paneNavigation.invalidate(slotIndex);
    setPausedSlots((prev) => setSlotPaused(prev, slotIndex, false));
    setMaximizedSlotIndex((cur) => (cur === slotIndex ? null : cur));
    setFullscreenSlotIndex((cur) => {
      if (cur === slotIndex) {
        void window.livehub?.setPlayerWindowFullScreen?.(false);
        return null;
      }
      return cur;
    });
    setSettings((prev) => ({
      ...prev,
      soloSlotIndex: prev.soloSlotIndex === slotIndex ? null : prev.soloSlotIndex,
      panes: prev.panes.map((p) =>
        p.slotIndex === slotIndex
          ? {
              ...p,
              channelId: null,
              url: null,
              platform: null,
              title: `画面 ${slotIndex + 1}`,
              preferredQualityId: undefined,
              preferredLineId: undefined,
              webZoom: undefined,
              webUserAgentMode: undefined,
            }
          : p
      ),
    }));
  }, [paneNavigation]);

  const collectLivePaneSnapshots = useCallback(
    (slots?: ReadonlyArray<number>): Partial<Record<number, LivePaneUrlSnapshot>> => {
      const targetSlots = slots ?? getVisualSlotOrder(settingsRef.current);
      const result: Partial<Record<number, LivePaneUrlSnapshot>> = {};
      for (const slot of targetSlots) {
        try {
          const snap = paneLiveSnapshotReadersRef.current.get(slot)?.() ?? null;
          if (snap) result[slot] = snap;
        } catch {
          // Ignore snapshot read failures for unmounted or destroyed webviews
        }
      }
      return result;
    },
    []
  );

  const handleSwapPanes = useCallback((fromSlot: number, toSlot: number) => {
    if (fromSlot === toSlot) return;
    const current = settingsRef.current;
    if (current.layout === 'stage') {
      const mainSlot = resolveStageMainSlotIndex(current);
      const dockSlot = fromSlot === mainSlot ? toSlot : toSlot === mainSlot ? fromSlot : null;
      if (dockSlot !== null && isSlotVisible(current, dockSlot)) {
        handlePromoteStageMain(dockSlot);
        return;
      }
    }
    if ((current.layout === '1x2' || current.layout === '2x1') &&
        ((fromSlot === 0 && toSlot === 1) || (fromSlot === 1 && toSlot === 0))) {
      setSettings((prev) => ({
        ...prev,
        dualSplitReversed: prev.dualSplitReversed ? undefined : true,
        layoutRevision: bumpLayoutRevision(prev),
      }));
      setActiveSlotIndex(fromSlot);
      return;
    }
    if (current.layout === 'custom') {
      const tree = sanitizeCustomLayout(current.customLayout, MAX_DESKTOP_PANE_SLOTS);
      if (tree) {
        const swapped = swapCustomLeaves(tree, fromSlot, toSlot);
        if (swapped !== tree) {
          setSettings((prev) => ({
            ...prev,
            customLayout: swapped,
            layoutRevision: bumpLayoutRevision(prev),
          }));
          setActiveSlotIndex(fromSlot);
          return;
        }
      }
    }
    paneNavigation.invalidate(fromSlot);
    paneNavigation.invalidate(toSlot);
    setSettings((prev) => {
      const a = prev.panes[fromSlot];
      const b = prev.panes[toSlot];
      if (!a || !b) return prev;
      const nextPanes = prev.panes.map((p) => {
        if (p.slotIndex === fromSlot) {
          return { ...b, slotIndex: fromSlot };
        }
        if (p.slotIndex === toSlot) {
          return { ...a, slotIndex: toSlot };
        }
        return p;
      });
      let nextSolo = prev.soloSlotIndex;
      if (nextSolo === fromSlot) nextSolo = toSlot;
      else if (nextSolo === toSlot) nextSolo = fromSlot;
      return { ...prev, panes: nextPanes, soloSlotIndex: nextSolo };
    });
    setMaximizedSlotIndex((cur) => {
      if (cur === fromSlot) return toSlot;
      if (cur === toSlot) return fromSlot;
      return cur;
    });
    setFullscreenSlotIndex((cur) => {
      if (cur === fromSlot) return toSlot;
      if (cur === toSlot) return fromSlot;
      return cur;
    });
    setActiveSlotIndex(toSlot);
  }, [handlePromoteStageMain, paneNavigation]);

  const handleUpdateCastConfig = useCallback(async (patch: CastConfigPatch, desktopSettings?: AppSettings) => {
    if (typeof window.livehub?.updateCastConfig !== 'function') return;
    const isDirectTargetSwitch = !desktopSettings && patch.targetSlotIndex !== undefined;
    const effectiveDesktopSettings =
      desktopSettings ??
      (patch.targetSlotIndex !== undefined
        ? { ...settingsRef.current, castTargetSlotIndex: patch.targetSlotIndex }
        : undefined);
    const expectedCastTarget = effectiveDesktopSettings
      ? effectiveDesktopSettings.castTargetSlotIndex
      : settingsRef.current.castTargetSlotIndex;
    if (isDirectTargetSwitch && effectiveDesktopSettings) {
      // Optimistically update local state so any queued debounced autosave timer is replaced
      // with the new targetSlotIndex instead of racing with the old slot value.
      settingsRef.current = effectiveDesktopSettings;
      setSettings((prev) => ({
        ...prev,
        castTargetSlotIndex: patch.targetSlotIndex,
      }));
    }
    const pendingSteps = pendingSlotMigrationsRef.current;
    const desktopState = effectiveDesktopSettings && {
      channels: channelsRef.current,
      settings: effectiveDesktopSettings,
      revision: persistableSnapshotRef.current?.revision ?? stateRevisionRef.current,
      ...(pendingSteps.length > 0 ? { slotMigrationSteps: pendingSteps.slice() } : {}),
    };
    const next = await window.livehub.updateCastConfig(patch, desktopState);
    if (typeof next.stateRevision === 'number' && next.stateRevision > stateRevisionRef.current) {
      stateRevisionRef.current = next.stateRevision;
    }
    if (desktopState?.slotMigrationSteps && pendingSlotMigrationsRef.current.length > 0) {
      const sentLayoutRev = sanitizeLayoutRevision(effectiveDesktopSettings?.layoutRevision);
      pendingSlotMigrationsRef.current = pendingSlotMigrationsRef.current.filter(
        (step) => step.toLayoutRevision > sentLayoutRev
      );
    }
    setCastStatus(next);
    setSettings((prev) => ({
      ...prev,
      ...(next.bindAddress ? { castBindAddress: next.bindAddress } : {}),
      castPort: next.port,
      castTargetSlotIndex: prev.castTargetSlotIndex === expectedCastTarget
        ? next.targetSlotIndex
        : prev.castTargetSlotIndex,
      castLocalSuspend: next.localSuspendOnPlaying,
      castDanmakuScale: next.tvDanmakuScale,
    }));
  }, [setSettings]);

  const exitSlotFullscreen = useCallback(() => {
    setFullscreenSlotIndex(null);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    void window.livehub?.setPlayerWindowFullScreen?.(false);
  }, []);

  const handleChangeStageDockCount = useCallback((delta: -1 | 1) => {
    const current = settingsRef.current;
    if (current.layout !== 'stage') return;
    const curOrder = resolveStageDockOrder(current);
    const dockCount = curOrder.length;
    const nextDockCount = clampStageDockCount(dockCount + delta);
    if (nextDockCount === dockCount) return;

    const activeCast = castStatusRef.current;
    const castActive = Boolean(
      activeCast?.listening &&
        (activeCast.localSuspendActive || activeCast.activeTvDevice?.connected || activeCast.activeTvDevice?.playing)
    );
    const result = resizeStageDockInSettings(current, nextDockCount, curOrder, {
      protectedCastSlotIndex: castActive ? activeCast?.targetSlotIndex : null,
    });
    const { removedSlots, addedSlots } = result;
    for (const slot of removedSlots) {
      paneNavigation.invalidate(slot);
      watchStatsTracker.updateSlot(slot, null);
    }

    setSettings(result.settings);
    if (removedSlots.length > 0) {
      const removedSet = new Set(removedSlots);
      const nextMain = resolveStageMainSlotIndex(result.settings);
      setActiveSlotIndex((cur) => (removedSet.has(cur) ? nextMain : cur));
      setMaximizedSlotIndex((cur) => (cur !== null && removedSet.has(cur) ? null : cur));
      const fullscreenSlot = fullscreenSlotRef.current;
      if (fullscreenSlot !== null && removedSet.has(fullscreenSlot)) {
        exitSlotFullscreen();
      }
    } else if (addedSlots.length > 0) {
      requestStageScrollToSlot(addedSlots[addedSlots.length - 1]);
    }
  }, [paneNavigation, exitSlotFullscreen, requestStageScrollToSlot]);

  const handleRemovePane = useCallback((slotIndex: number) => {
    const current = settingsRef.current;
    if (current.layout === 'stage') {
      const res = removeStageDockSlotInSettings(current, slotIndex, resolveStageDockOrder(current));
      if (!res.removed) {
        return;
      }
      paneNavigation.invalidate(slotIndex);
      watchStatsTracker.updateSlot(slotIndex, null);
      setSettings(res.settings);
      const nextMain = resolveStageMainSlotIndex(res.settings);
      setActiveSlotIndex((cur) => (cur === slotIndex ? nextMain : cur));
      setMaximizedSlotIndex((cur) => (cur === slotIndex ? null : cur));
      if (fullscreenSlotRef.current === slotIndex) exitSlotFullscreen();
      return;
    }

    if (current.layout === 'custom') {
      const tree = sanitizeCustomLayout(current.customLayout, MAX_DESKTOP_PANE_SLOTS);
      if (!tree || countCustomLeaves(tree) <= 1) {
        handleClearPane(slotIndex);
        return;
      }
      const leaf = findCustomLeafBySlot(tree, slotIndex);
      if (!leaf) return;
      const nextTree = removeCustomLeaf(tree, leaf.id);
      if (!nextTree) {
        handleClearPane(slotIndex);
        return;
      }
      paneNavigation.invalidate(slotIndex);
      watchStatsTracker.updateSlot(slotIndex, null);
      const nextSettings: AppSettings = {
        ...current,
        customLayout: nextTree,
        soloSlotIndex: current.soloSlotIndex === slotIndex ? null : current.soloSlotIndex,
        panes: current.panes.map((p) => (p.slotIndex === slotIndex ? createEmptyPane(slotIndex, true) : p)),
        layoutRevision: bumpLayoutRevision(current),
      };
      setSettings(nextSettings);
      const nextVisual = getVisualSlotOrder(nextSettings);
      const fallback = nextVisual[0] ?? 0;
      setActiveSlotIndex((cur) => (cur === slotIndex ? fallback : cur));
      setMaximizedSlotIndex((cur) => (cur === slotIndex ? null : cur));
      if (fullscreenSlotRef.current === slotIndex) exitSlotFullscreen();
      return;
    }

    handleClearPane(slotIndex);
  }, [exitSlotFullscreen, handleClearPane, paneNavigation]);

  const handleUpdateCustomSplitRatio = useCallback((splitId: string, ratio: number) => {
    setSettings((prev) => {
      if (prev.layout !== 'custom') return prev;
      const tree = sanitizeCustomLayout(prev.customLayout, MAX_DESKTOP_PANE_SLOTS);
      if (!tree) return prev;
      const nextTree = updateCustomSplitRatio(tree, splitId, ratio, gridContainerSizeRef.current);
      if (nextTree === tree) return prev;
      return {
        ...prev,
        customLayout: nextTree,
        layoutRevision: bumpLayoutRevision(prev),
      };
    });
  }, []);

  const handleResetCustomSplitRatio = useCallback((splitId: string) => {
    setSettings((prev) => {
      if (prev.layout !== 'custom') return prev;
      const tree = sanitizeCustomLayout(prev.customLayout, MAX_DESKTOP_PANE_SLOTS);
      if (!tree) return prev;
      const nextTree = resetCustomSplitRatios(tree, splitId);
      return {
        ...prev,
        customLayout: nextTree,
        layoutRevision: bumpLayoutRevision(prev),
      };
    });
  }, []);

  const handleResetAllCustomRatios = useCallback(() => {
    setSettings((prev) => {
      if (prev.layout !== 'custom') return prev;
      const tree = sanitizeCustomLayout(prev.customLayout, MAX_DESKTOP_PANE_SLOTS);
      if (!tree) return prev;
      const nextTree = resetCustomSplitRatios(tree);
      return {
        ...prev,
        customLayout: nextTree,
        layoutRevision: bumpLayoutRevision(prev),
      };
    });
    showMiniNotice('已重置所有分屏比例');
  }, [showMiniNotice]);

  const handleQuickSplitCustom = useCallback((direction: CustomSplitDirection) => {
    const current = settingsRef.current;
    if (current.layout !== 'custom') return;
    const tree = sanitizeCustomLayout(current.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (!tree) return;
    const targetSlot = isSlotVisible(current, activeSlotRef.current)
      ? activeSlotRef.current
      : getVisualSlotOrder(current)[0] ?? 0;
    const targetLeaf = findCustomLeafBySlot(tree, targetSlot);
    if (!targetLeaf) return;
    const activeCast = castStatusRef.current;
    const castActive = Boolean(
      activeCast?.listening &&
        (activeCast.localSuspendActive || activeCast.activeTvDevice?.connected || activeCast.activeTvDevice?.playing)
    );
    const check = canSplitCustomLeaf(tree, targetLeaf.id, direction, gridContainerSizeRef.current);
    if (!check.ok) {
      showMiniNotice(check.reason);
      return;
    }
    const alloc = allocatePaneSlot(current, {
      protectedCastSlotIndex: castActive ? activeCast?.targetSlotIndex : null,
      muted: true,
    });
    if (!alloc) {
      showMiniNotice(`已达 ${MAX_DESKTOP_PANE_SLOTS} 画面上限，无法继续拆分`);
      return;
    }
    const res = splitCustomLeaf(tree, targetLeaf.id, alloc.slotIndex, direction, 'after', {
      containerSize: gridContainerSizeRef.current,
    });
    if (!res.ok) {
      showMiniNotice(res.reason);
      return;
    }
    setSettings({
      ...current,
      panes: alloc.panes,
      customLayout: res.tree,
      layoutRevision: bumpLayoutRevision(current),
    });
    setActiveSlotIndex(alloc.slotIndex);
  }, [showMiniNotice]);

  const handleApplyCustomTemplate = useCallback((templateId: CustomLayoutTemplateId) => {
    const current = settingsRef.current;
    const need = CUSTOM_TEMPLATE_LEAF_COUNTS[templateId];
    const prevVisual = getVisualSlotOrder(current);
    const activeCast = castStatusRef.current;
    const castActive = Boolean(
      activeCast?.listening &&
        (activeCast.localSuspendActive || activeCast.activeTvDevice?.connected || activeCast.activeTvDevice?.playing)
    );
    const protectedCastSlot = castActive ? (activeCast?.targetSlotIndex ?? null) : null;

    // Keep currently visible occupied rooms first, then empty visible panes, so active streams never reload.
    const occupied = prevVisual.filter((s) => Boolean(current.panes[s]?.url));
    const empty = prevVisual.filter((s) => !current.panes[s]?.url);
    const chosen: number[] = [...occupied, ...empty].slice(0, need);
    let panes = current.panes;
    const exclude = new Set<number>(chosen);
    while (chosen.length < need) {
      const alloc = allocatePaneSlot(
        { ...current, panes },
        { protectedCastSlotIndex: protectedCastSlot, excludeSlots: exclude, muted: true }
      );
      if (!alloc) {
        showMiniNotice('可用槽位不足，无法套用该模板');
        return;
      }
      panes = alloc.panes;
      chosen.push(alloc.slotIndex);
      exclude.add(alloc.slotIndex);
    }

    const nextTree = createCustomTemplateTree(templateId, chosen);
    const chosenSet = new Set(chosen);
    const removedSlots = prevVisual.filter((s) => !chosenSet.has(s));
    for (const slot of removedSlots) {
      paneNavigation.invalidate(slot);
      watchStatsTracker.updateSlot(slot, null);
    }

    setSettings({
      ...current,
      layout: 'custom',
      panes,
      dualSplitReversed: undefined,
      customLayout: nextTree,
      soloSlotIndex: current.soloSlotIndex !== null && chosenSet.has(current.soloSlotIndex)
        ? current.soloSlotIndex
        : null,
      layoutRevision: bumpLayoutRevision(current),
    });
    setMaximizedSlotIndex((cur) => (cur !== null && chosenSet.has(cur) ? cur : null));
    if (fullscreenSlotRef.current !== null && !chosenSet.has(fullscreenSlotRef.current)) {
      exitSlotFullscreen();
    }
    setActiveSlotIndex((cur) => (chosenSet.has(cur) ? cur : chosen[0] ?? 0));
  }, [exitSlotFullscreen, paneNavigation, showMiniNotice]);

  const handleCommitDrop = useCallback((target: DropTarget) => {
    const drag = activeDragRef.current;
    clearActiveDrag();
    if (!drag) return;
    const current = settingsRef.current;
    const activeCast = castStatusRef.current;
    const castActive = Boolean(
      activeCast?.listening &&
        (activeCast.localSuspendActive || activeCast.activeTvDevice?.connected || activeCast.activeTvDevice?.playing)
    );
    const res = commitDropPlan(
      {
        settings: current,
        channels: channelsRef.current,
        stageDockOrder: resolveStageDockOrder(current),
        slotLiveSnapshots: collectLivePaneSnapshots(getVisualSlotOrder(current)),
        containerSize: gridContainerSizeRef.current,
        maximizedSlotIndex: maximizedSlotRef.current,
        fullscreenSlotIndex: fullscreenSlotRef.current,
        miniActive: miniStateRef.current.active,
        castActive,
        castTargetSlotIndex: activeCast?.listening ? activeCast.targetSlotIndex : null,
      },
      drag,
      target
    );
    if (!res.ok) {
      if (res.plan.label && res.plan.reason !== 'self') showMiniNotice(res.plan.label);
      return;
    }
    if (res.plan.action === 'focus-existing' && res.focusSlotIndex !== undefined) {
      if (maximizedSlotRef.current !== null && maximizedSlotRef.current !== res.focusSlotIndex) {
        setMaximizedSlotIndex(null);
      }
      setActiveSlotIndex(res.focusSlotIndex);
      triggerSlotFlash(res.focusSlotIndex);
      if (res.scrollToStageSlot !== undefined) requestStageScrollToSlot(res.scrollToStageSlot);
      return;
    }

    for (const slot of [...res.removedSlots, ...res.reboundSlots]) {
      paneNavigation.invalidate(slot);
      if (res.removedSlots.includes(slot)) watchStatsTracker.updateSlot(slot, null);
    }
    if (res.settings !== current) {
      setSettings(res.settings);
    }
    if (res.nextActiveSlot !== undefined) setActiveSlotIndex(res.nextActiveSlot);
    if (res.scrollToStageSlot !== undefined) {
      window.requestAnimationFrame(() => requestStageScrollToSlot(res.scrollToStageSlot!));
    }
  }, [clearActiveDrag, collectLivePaneSnapshots, paneNavigation, requestStageScrollToSlot, showMiniNotice, triggerSlotFlash]);

  const handleChangeLayout = useCallback((layout: LayoutMode) => {
    const current = settingsRef.current;
    if (
      (layout === 'stage' && current.layout === 'stage') ||
      (layout === '1x1' && current.layout === '1x1') ||
      (layout === 'custom' && current.layout === 'custom' && Boolean(sanitizeCustomLayout(current.customLayout, MAX_DESKTOP_PANE_SLOTS)))
    ) {
      return;
    }

    const activeCast = castStatusRef.current;
    const castActive = Boolean(
      activeCast?.listening &&
        (activeCast.localSuspendActive || activeCast.activeTvDevice?.connected || activeCast.activeTvDevice?.playing)
    );
    const layoutOptions = {
      activeSlotIndex: activeSlotRef.current,
      maximizedSlotIndex: maximizedSlotRef.current,
      fullscreenSlotIndex: fullscreenSlotRef.current,
      stageDockOrderOverride: resolveStageDockOrder(current),
      protectedCastSlotIndex: castActive ? activeCast?.targetSlotIndex : null,
    };
    let slotLiveSnapshots: Partial<Record<number, LivePaneUrlSnapshot>> = {};
    if (layout === '1x1') {
      const targetSlot = resolveSingleLayoutTargetSlot(current, layoutOptions);
      if (targetSlot > 0) {
        slotLiveSnapshots = collectLivePaneSnapshots([targetSlot, 0]);
      }
    } else if (current.layout === 'custom' || current.layout === 'stage') {
      slotLiveSnapshots = collectLivePaneSnapshots(getVisualSlotOrder(current));
    }

    const result = changeLayoutInSettings(current, layout, {
      ...layoutOptions,
      slotLiveSnapshots,
      channels: channelsRef.current,
    });
    const { migratedSlotMap, removedSlots, nextActiveSlot } = result;
    const nextVisibleSet = new Set(getVisualSlotOrder(result.settings));

    for (const slot of removedSlots) {
      paneNavigation.invalidate(slot);
      watchStatsTracker.updateSlot(slot, null);
    }
    for (const m of migratedSlotMap) {
      paneNavigation.invalidate(m.from);
      paneNavigation.invalidate(m.to);
    }

    const mapMigrated = (slot: number | null) => {
      if (slot === null) return null;
      return migratedSlotMap.find((m) => m.from === slot)?.to ?? slot;
    };

    let castTarget: number | null = null;
    if (activeCast?.listening && migratedSlotMap.length > 0) {
      const mappedCast = mapMigrated(activeCast.targetSlotIndex);
      if (mappedCast !== null && mappedCast !== activeCast.targetSlotIndex) {
        castTarget = mappedCast;
      }
    }
    const nextSettings = castTarget === null
      ? result.settings
      : { ...result.settings, castTargetSlotIndex: castTarget };

    if (migratedSlotMap.length > 0) {
      const fromLayoutRevision = sanitizeLayoutRevision(current.layoutRevision);
      const toLayoutRevision = sanitizeLayoutRevision(nextSettings.layoutRevision);
      if (toLayoutRevision > fromLayoutRevision) {
        pendingSlotMigrationsRef.current = [
          ...pendingSlotMigrationsRef.current,
          { fromLayoutRevision, toLayoutRevision, map: migratedSlotMap },
        ];
      }
    }

    setSettings(nextSettings);

    if (result.truncatedToMaxCustomLeaves) {
      showMiniNotice(`自定义布局最多保留 ${MAX_CUSTOM_LEAVES} 个画面，已截取前 ${MAX_CUSTOM_LEAVES} 屏`);
    }

    const remapVisibleSlot = (slot: number | null) => {
      const mapped = mapMigrated(slot);
      return mapped !== null && nextVisibleSet.has(mapped) ? mapped : null;
    };
    setMaximizedSlotIndex((cur) => (nextVisibleSet.size <= 1 ? null : remapVisibleSlot(cur)));
    const fullscreenSlot = fullscreenSlotRef.current;
    const nextFullscreenSlot = remapVisibleSlot(fullscreenSlot);
    if (nextFullscreenSlot === null && fullscreenSlot !== null) exitSlotFullscreen();
    else if (nextFullscreenSlot !== fullscreenSlot) setFullscreenSlotIndex(nextFullscreenSlot);
    setActiveSlotIndex(nextActiveSlot);

    if (castTarget !== null) {
      void handleUpdateCastConfig({ targetSlotIndex: castTarget }, nextSettings).catch((error) => {
        console.error('切换布局后更新投屏目标失败', error);
      });
    }
  }, [collectLivePaneSnapshots, exitSlotFullscreen, handleUpdateCastConfig, paneNavigation, showMiniNotice]);

  const handleToggleMaximize = useCallback((slotIndex: number) => {
    setMaximizedSlotIndex((cur) => (cur === slotIndex ? null : slotIndex));
    setActiveSlotIndex(slotIndex);
  }, []);

  const castSuspendedSlotIndex = castStatus?.localSuspendActive ? castStatus.targetSlotIndex : null;
  castSuspendedSlotRef.current = castSuspendedSlotIndex;

  const globalPlayback = useMemo(
    () => resolveGlobalPlaybackState(settings, pausedSlots, castSuspendedSlotIndex),
    [settings, pausedSlots, castSuspendedSlotIndex]
  );
  const allVisiblePausedRef = useRef(globalPlayback.allVisiblePaused);
  allVisiblePausedRef.current = globalPlayback.allVisiblePaused;

  const handleImmediateStageCheckpoint = useCallback((nextSettings: AppSettings) => {
    if (!hydratedRef.current || typeof window.livehub?.saveState !== 'function') return;
    const pendingSteps = pendingSlotMigrationsRef.current;
    const payload: PersistedState = {
      channels: channelsRef.current,
      settings: nextSettings,
      revision: stateRevisionRef.current,
      ...(pendingSteps.length > 0 ? { slotMigrationSteps: pendingSteps.slice() } : {}),
    };
    persistableSnapshotRef.current = payload;
    void window.livehub.saveState(payload).then((rev) => {
      if (typeof rev === 'number' && rev > stateRevisionRef.current) {
        stateRevisionRef.current = rev;
      }
    }).catch(() => {});
  }, []);

  const handleToggleGlobalMute = useCallback(() => {
    setSettings((prev) => ({ ...prev, globalMuted: !prev.globalMuted }));
  }, []);

  const stageDockBridge = useStageDockBridge({
    hydrated,
    settings,
    settingsRef,
    setSettings,
    channels,
    channelsRef,
    liveStatusesRef,
    stageDockOrder,
    stageDockOrderRef,
    stateRevisionRef,
    libraryRevisionRef: adoptedLibraryRevisionRef,
    pausedSlots,
    setPausedSlots,
    allVisiblePaused: globalPlayback.allVisiblePaused,
    allVisiblePausedRef,
    slotReloadTicks,
    setSlotReloadTicks,
    reloadEpochs,
    effectiveTheme,
    bossHidden,
    miniActive: miniState.active,
    castTargetSlotIndex: castStatus?.listening ? castStatus.targetSlotIndex : null,
    castSuspendedSlotIndex,
    castActive: Boolean(
      castStatus?.listening &&
        (castStatus.localSuspendActive ||
          castStatus.activeTvDevice?.connected ||
          castStatus.activeTvDevice?.playing)
    ),
    paneNavigation,
    collectLivePaneSnapshots,
    setActiveSlotIndex,
    setMaximizedSlotIndex,
    onToggleMute: handleToggleMute,
    onToggleGlobalMute: handleToggleGlobalMute,
    onToggleGlobalPause: () => {
      setPausedSlots((prev) =>
        toggleGlobalPausedSlots(settingsRef.current, prev, castSuspendedSlotRef.current)
      );
    },
    onClearPane: handleClearPane,
    onRemovePane: handleRemovePane,
    onClearWatchStatsSlot: (slotIndex) => watchStatsTracker.updateSlot(slotIndex, null),
    onLoadChannelInPane: loadChannelInPane,
    onImmediateCheckpoint: handleImmediateStageCheckpoint,
    showNotice: showMiniNotice,
  });
  cancelCrossDragRef.current = stageDockBridge.cancelCrossWindowDrag;
  endCrossDragRef.current = stageDockBridge.endCrossWindowDrag;

  // Bump lease recovery epoch whenever Boss Key, window visibility, Mini Mode, or Cast suspend
  // recovers so any revoked Main-Window playback lease re-acquires reliably!
  const [stageLeaseRecoveryEpoch, setStageLeaseRecoveryEpoch] = useState(0);
  const prevLeaseBlockersRef = useRef({
    bossHidden,
    windowHidden,
    miniActive: miniState.active,
    castSuspendedSlotIndex,
  });
  useEffect(() => {
    const prev = prevLeaseBlockersRef.current;
    const recovered =
      (prev.bossHidden && !bossHidden) ||
      (prev.windowHidden && !windowHidden) ||
      (prev.miniActive && !miniState.active) ||
      (prev.castSuspendedSlotIndex !== null && castSuspendedSlotIndex === null);
    prevLeaseBlockersRef.current = {
      bossHidden,
      windowHidden,
      miniActive: miniState.active,
      castSuspendedSlotIndex,
    };
    if (recovered) {
      setStageLeaseRecoveryEpoch((n) => n + 1);
    }
  }, [bossHidden, windowHidden, miniState.active, castSuspendedSlotIndex]);

  useEffect(() => {
    setPausedSlots((prev) => prunePausedSlots(settings, prev, castSuspendedSlotIndex));
  }, [settings, castSuspendedSlotIndex]);

  const handleToggleGlobalPause = useCallback(() => {
    setPausedSlots((prev) =>
      toggleGlobalPausedSlots(settingsRef.current, prev, castSuspendedSlotRef.current)
    );
  }, []);

  const handleSlotPausedChange = useCallback((slotIndex: number, paused: boolean) => {
    setPausedSlots((prev) => setSlotPaused(prev, slotIndex, paused));
  }, []);

  const canEnterMiniMode = useMemo(() => {
    const res = resolveMiniTargetSlot(settings, {
      fullscreenSlotIndex,
      maximizedSlotIndex,
      activeSlotIndex,
      castSuspendedSlotIndex,
    });
    return res.slotIndex !== null;
  }, [settings, fullscreenSlotIndex, maximizedSlotIndex, activeSlotIndex, castSuspendedSlotIndex]);

  const handleExitMiniMode = useCallback(async () => {
    if (typeof window.livehub?.setMiniMode !== 'function') return;
    const next = await window.livehub.setMiniMode(false).catch(() => null);
    if (next) {
      setMiniState(next);
    }
    setMiniAudioOverride(null);
    syncActiveSlotAfterMiniExit();
  }, [syncActiveSlotAfterMiniExit]);

  const handleApplyLayoutPreset = useCallback(async (presetId: string, confirmedCastSwitch = false) => {
    const prepare = () => {
      const currentSettings = settingsRef.current;
      const preset = currentSettings.layoutPresets?.find((p) => p.id === presetId);
      if (!preset) return null;
      const status = castStatusRef.current;
      const params = {
        preset, channels: channelsRef.current, currentSettings, currentStageDockOrder: stageDockOrderRef.current,
        castActive: Boolean(status?.listening && (status.localSuspendActive || status.activeTvDevice?.connected || status.activeTvDevice?.playing)),
        castTargetSlotIndex: status?.listening ? status.targetSlotIndex : null,
      };
      const plan = buildLayoutPresetPlan(params);
      const impact = plan.castImpact;
      if (impact?.affected) {
        const fromUrl = currentSettings.panes[impact.slotIndex]?.url ?? null;
        const target = plan.settings.panes[impact.slotIndex];
        const toUrl = target?.url ?? null;
        // 确认期间遥控器可能已换台，确认只适用于刚才展示的目标。
        const approved = confirmedCastSwitch && pendingCastPresetApply?.id === presetId &&
          pendingCastPresetApply.slotIndex === impact.slotIndex &&
          pendingCastPresetApply.fromUrl === fromUrl && pendingCastPresetApply.toUrl === toUrl;
        if (!approved) {
          // 自由网页和直播广场无法推流到电视，切换后电视将停止播放。
          const parsed = toUrl && target.platform !== 'web' ? parseLiveInput(toUrl, target.platform ?? undefined) : null;
          const toTitle = parsed?.ok && isLivePlatform(parsed.platform) && parsed.roomId !== 'home' ? impact.toTitle : null;
          setPendingCastPresetApply({ id: presetId, name: preset.name, ...impact, fromUrl, toUrl, toTitle,
            tvPlaying: Boolean(status?.activeTvDevice?.playing || status?.localSuspendActive),
            tvConnected: Boolean(status?.activeTvDevice?.connected),
          });
          return null;
        }
      }
      return { params, plan };
    };

    let prepared = prepare();
    if (!prepared) return;
    if (miniStateRef.current.active) {
      const generation = presetGenerationRef.current;
      await handleExitMiniMode();
      if (generation !== presetGenerationRef.current) return;
      prepared = prepare();
      if (!prepared) return;
    }
    if (fullscreenSlotRef.current !== null) exitSlotFullscreen();
    setMaximizedSlotIndex(null);
    const { params, plan: finalPlan } = prepared;
    presetGenerationRef.current++;
    for (const slot of finalPlan.invalidatedSlots) paneNavigation.invalidate(slot);
    const nextVisibleSet = new Set(getVisualSlotOrder(finalPlan.settings, finalPlan.stageDockOrder));
    for (const pane of params.currentSettings.panes) {
      if (!nextVisibleSet.has(pane.slotIndex)) {
        watchStatsTracker.updateSlot(pane.slotIndex, null);
      }
    }
    const latestSettings = settingsRef.current;
    const preset = latestSettings.layoutPresets?.find((p) => p.id === presetId);
    if (preset) {
      const committedPlan = buildLayoutPresetPlan({
        ...params,
        preset,
        currentSettings: latestSettings,
        currentStageDockOrder: resolveStageDockOrder(latestSettings),
      });
      settingsRef.current = committedPlan.settings;
      stageDockOrderRef.current = resolveStageDockOrder(committedPlan.settings);
      setSettings(committedPlan.settings);
      handleImmediateStageCheckpoint(committedPlan.settings);
    }
    setActiveSlotIndex(finalPlan.activeSlotIndex);
    showMiniNotice(`已打开看播分组「${params.preset.name}」`);
  }, [pendingCastPresetApply, handleExitMiniMode, exitSlotFullscreen, paneNavigation, showMiniNotice, handleImmediateStageCheckpoint]);

  const handleEnterMiniMode = useCallback(
    async (requestedSlotIndex?: number) => {
      closeTopbarPopovers();
      if (typeof window.livehub?.setMiniMode !== 'function') return;
      const target = resolveMiniTargetSlot(settingsRef.current, {
        requestedSlotIndex,
        fullscreenSlotIndex: fullscreenSlotRef.current,
        maximizedSlotIndex: maximizedSlotRef.current,
        activeSlotIndex: activeSlotRef.current,
        castSuspendedSlotIndex: castSuspendedSlotRef.current,
      });
      if (target.slotIndex === null) {
        showMiniNotice(
          target.reason === 'cast-suspended'
            ? '该画面正在电视大屏省流播放，请先恢复本机同看'
            : '请先打开一个直播间或网页再开启小窗播放'
        );
        return;
      }

      setLoginModalOpen(false);
      setWatchStatsModalOpen(false);
      setCastModalOpen(false);
      setUpdateModalOpen(false);

      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }

      const initialAudio = resolveMiniAudioState(target.slotIndex, settingsRef.current, {
        miniSlotIndex: null,
        miniOverride: null,
        bossHidden: false,
      });
      setMiniAudioOverride({
        muted: initialAudio.effectiveMuted,
        volume: initialAudio.effectiveVolume,
      });
      setActiveSlotIndex(target.slotIndex);

      const next = await window.livehub.setMiniMode(true, target.slotIndex).catch(() => null);
      if (next) {
        setMiniState(next);
        if (next.active) {
          setFullscreenSlotIndex(null);
        } else {
          setMiniAudioOverride(null);
          if (next.error) showMiniNotice(next.error);
        }
      }
    },
    [showMiniNotice, closeTopbarPopovers]
  );

  const handleSwitchMiniSlot = useCallback(
    async (nextSlotIndex: number) => {
      if (typeof window.livehub?.setMiniMode !== 'function') return;
      const target = resolveMiniTargetSlot(settingsRef.current, {
        requestedSlotIndex: nextSlotIndex,
        castSuspendedSlotIndex: castSuspendedSlotRef.current,
      });
      if (target.slotIndex === null) {
        if (target.reason === 'cast-suspended') {
          showMiniNotice('该画面正在电视大屏省流播放，暂无法切入小窗');
        }
        return;
      }
      const nextPane = settingsRef.current.panes[target.slotIndex];
      const nextVolume = clampVolume(nextPane?.volume, 1);
      setMiniAudioOverride((prev) => ({
        muted: prev?.muted ?? false,
        volume: prev?.volume ?? nextVolume,
      }));
      setActiveSlotIndex(target.slotIndex);
      const next = await window.livehub.setMiniMode(true, target.slotIndex).catch(() => null);
      if (next) setMiniState(next);
    },
    [showMiniNotice]
  );

  const handleToggleMiniAlwaysOnTop = useCallback(async () => {
    if (typeof window.livehub?.setMiniAlwaysOnTop !== 'function') return;
    const next = await window.livehub
      .setMiniAlwaysOnTop(!miniStateRef.current.alwaysOnTop)
      .catch(() => null);
    if (next) setMiniState(next);
  }, []);

  const handleMiniToggleMute = useCallback(() => {
    setMiniAudioOverride((prev) => {
      const slot = miniStateRef.current.slotIndex;
      const paneVol =
        slot !== null ? clampVolume(settingsRef.current.panes[slot]?.volume, 1) : 1;
      const curMuted = prev?.muted ?? false;
      const curVol = prev?.volume ?? paneVol;
      return {
        muted: !curMuted,
        volume: curMuted && curVol === 0 ? 0.5 : curVol,
      };
    });
  }, []);

  const handleMiniChangeVolume = useCallback((volume: number) => {
    const clamped = clampVolume(volume, 1);
    setMiniAudioOverride((prev) => ({
      muted: prev?.muted ?? false,
      volume: clamped,
    }));
  }, []);

  enterMiniModeRef.current = handleEnterMiniMode;
  exitMiniModeRef.current = handleExitMiniMode;
  miniToggleMuteRef.current = handleMiniToggleMute;

  // Auto-exit mini mode if the target pane was cleared or hidden by layout changes
  useEffect(() => {
    if (!miniState.active || miniState.slotIndex === null) return;
    const targetPane = settings.panes[miniState.slotIndex];
    if (!isSlotVisible(settings, miniState.slotIndex) || !targetPane?.url) {
      void handleExitMiniMode();
    }
  }, [miniState.active, miniState.slotIndex, settings, handleExitMiniMode]);

  const handleToggleFullscreen = useCallback((slotIndex: number) => {
    closeTopbarPopovers();
    if (miniStateRef.current.active) {
      void handleExitMiniMode().then(() => {
        setFullscreenSlotIndex(slotIndex);
        setActiveSlotIndex(slotIndex);
        void window.livehub?.setPlayerWindowFullScreen?.(true);
      });
      return;
    }
    const exiting = fullscreenSlotRef.current === slotIndex;
    setFullscreenSlotIndex(exiting ? null : slotIndex);
    if (exiting && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    void window.livehub?.setPlayerWindowFullScreen?.(!exiting);
    if (exiting) {
      setActiveSlotIndex(
        resolveActiveSlotAfterOverlayExit(
          slotIndex,
          maximizedSlotRef.current,
          getVisualSlotOrder(settingsRef.current)
        )
      );
    } else {
      setActiveSlotIndex(slotIndex);
    }
  }, [handleExitMiniMode, closeTopbarPopovers]);

  // Sync HTML5 fullscreen initiated inside a <webview> (e.g. Bilibili / Douyin / YouTube player fullscreen)
  // so the pane expands to true 100vw x 100vh instead of staying clipped inside its split cell.
  const handleWebviewHtmlFullscreenChange = useCallback((slotIndex: number, entering: boolean) => {
    closeTopbarPopovers();
    const reqId = ++webviewFullscreenReqRef.current;
    if (entering && miniStateRef.current.active) {
      void handleExitMiniMode().then(() => {
        if (webviewFullscreenReqRef.current !== reqId) return;
        setFullscreenSlotIndex(slotIndex);
        setActiveSlotIndex(slotIndex);
      });
      return;
    }
    setFullscreenSlotIndex((cur) => {
      if (entering) return slotIndex;
      return cur === slotIndex ? null : cur;
    });
      if (entering) {
        setActiveSlotIndex(slotIndex);
      } else {
        syncActiveSlotAfterMiniExit();
      }
    }, [handleExitMiniMode, syncActiveSlotAfterMiniExit, closeTopbarPopovers]);

  const handleChangeRoomPlaybackDelay = useCallback((update: RoomPlaybackDelayUpdate) => {
    setSettings((prev) => {
      const delays = updateRoomPlaybackDelay(prev.roomPlaybackDelaySeconds, update);
      return delays === prev.roomPlaybackDelaySeconds
        ? prev
        : { ...prev, roomPlaybackDelaySeconds: delays };
    });
  }, []);

  const handleChangeSplitRatios = useCallback((splitRatios: SplitRatios) => {
    setSettings((prev) => {
      if (
        prev.splitRatios?.col === splitRatios.col &&
        prev.splitRatios?.row === splitRatios.row
      ) {
        return prev;
      }
      return {
        ...prev,
        splitRatios,
        layoutRevision: bumpLayoutRevision(prev),
      };
    });
  }, []);

  const handleChangeDanmakuArea = useCallback((area: DanmakuArea) => {
    setSettings((prev) => ({ ...prev, danmakuArea: area }));
  }, []);

  const handleChangeDanmakuOpacity = useCallback((opacity: number) => {
    const clamped = Math.max(0.15, Math.min(1, Math.round(opacity * 100) / 100));
    setSettings((prev) => ({ ...prev, danmakuOpacity: clamped }));
  }, []);

  const handleChangeDanmakuFontSize = useCallback((size: number) => {
    const clamped = Math.max(12, Math.min(28, Math.round(size)));
    setSettings((prev) => ({ ...prev, danmakuFontSize: clamped }));
  }, []);

  const handleChangeDanmakuSpeed = useCallback((speed: number) => {
    const clamped = Math.max(0.4, Math.min(1.6, Math.round(speed * 10) / 10));
    setSettings((prev) => ({ ...prev, danmakuSpeed: clamped }));
  }, []);

  const handleChangeDanmakuMode = useCallback((mode: DanmakuMode) => {
    setSettings((prev) => ({ ...prev, danmakuMode: mode }));
  }, []);

  const handleChangeDanmakuBlockKeywords = useCallback((keywords: string[]) => {
    setSettings((prev) => ({ ...prev, danmakuBlockKeywords: keywords }));
  }, []);

  const handleChangeDanmakuShowSuperChat = useCallback((show: boolean) => {
    setSettings((prev) => ({ ...prev, danmakuShowSuperChat: show }));
  }, []);

  const handleCycleTheme = useCallback(() => {
    setSettings((prev) => {
      const cur: ThemeMode = prev.theme ?? 'light';
      const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
      return { ...prev, theme: next };
    });
  }, []);

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !settings.alwaysOnTop;
    const confirmed = await window.livehub.setAlwaysOnTop(next);
    setSettings((prev) => ({ ...prev, alwaysOnTop: confirmed }));
  }, [settings.alwaysOnTop]);

  const handleUpdateBossKey = useCallback(async (shortcut: string) => {
    const res = await window.livehub.setBossKeyShortcut(shortcut);
    if (res.ok) {
      setSettings((prev) => ({ ...prev, bossKeyShortcut: shortcut.trim() }));
    }
    return res;
  }, []);

  const handleLoginPlatform = useCallback((platform: PlatformId) => {
    void window.livehub.openPlatformLogin(platform);
  }, []);

  const handleRefreshAuth = useCallback(async () => {
    const next = await window.livehub.getAuthStatus();
    applyAuthStatusUpdate(next);
  }, [applyAuthStatusUpdate]);

  const handleClearPlatformCookies = useCallback(
    async (platform: PlatformId) => {
      const next = await window.livehub.clearPlatformCookies(platform);
      applyAuthStatusUpdate(next, platform);
    },
    [applyAuthStatusUpdate]
  );

  const handleReloadAllPanes = useCallback(() => {
    setReloadEpochs((epochs) => ({
      huya: (epochs.huya || 0) + 1,
      douyu: (epochs.douyu || 0) + 1,
      bilibili: (epochs.bilibili || 0) + 1,
      douyin: (epochs.douyin || 0) + 1,
      xiaohongshu: (epochs.xiaohongshu || 0) + 1,
    }));
  }, []);

  const handleCheckUpdate = useCallback((): Promise<AppUpdateCheckResult | null> => {
    if (checkingUpdateRef.current) return checkingUpdateRef.current;
    if (typeof window.livehub?.checkForUpdates !== 'function') return Promise.resolve(null);
    setCheckingUpdate(true);
    const pending = window.livehub.checkForUpdates().then((result) => {
      setUpdateInfo(result);
      return result;
    }).catch(() => {
      const result = { ok: false, currentVersion: '', hasUpdate: false, releaseUrl: '', error: '无法连接更新服务' };
      setUpdateInfo(result);
      return result;
    }).finally(() => {
      checkingUpdateRef.current = null;
      setCheckingUpdate(false);
    });
    checkingUpdateRef.current = pending;
    return pending;
  }, []);

  const markHotUpdateReady = useCallback((version: string) => {
    setStagedHotUpdateVersion(version);
    setUpdateInfo((previous) => previous?.latestVersion === version && previous.hotUpdate
      ? { ...previous, hotUpdate: { ...previous.hotUpdate, alreadyStaged: true } }
      : previous);
  }, []);

  const openUpdateModal = useCallback(() => {
    closeTopbarPopovers();
    setLoginModalOpen(false);
    setCastModalOpen(false);
    setWatchStatsModalOpen(false);
    setUpdateModalOpen(true);
  }, [closeTopbarPopovers]);

  useEffect(() => {
    if (!hydrated || splashStage !== 'gone' || hotUpdateHealthSent.current) return;
    hotUpdateHealthSent.current = true;
    void window.livehub?.confirmHotUpdateHealthy?.().catch(() => {});
  }, [hydrated, splashStage]);

  useEffect(() => {
    let disposed = false;
    void window.livehub?.getAppInfo?.().then((info) => {
      if (disposed) return;
      setAppInfo(info);
      if (info.stagedHotUpdateVersion) setStagedHotUpdateVersion((prior) => prior ?? info.stagedHotUpdateVersion!);
    }).catch(() => {});
    const unsubscribe = window.livehub?.onUpdateDownloadProgress?.((progress) => {
      setUpdateProgress(progress);
      if (progress.mode === 'full' && progress.phase === 'completed' && progress.filePath && progress.fileName) {
        setCompletedFullAsset({ filePath: progress.filePath, fileName: progress.fileName, verifiedSha256: progress.verifiedSha256 });
      }
      if (progress.mode === 'hot' && progress.phase === 'cancelled' && progress.targetVersion) {
        cancelledHotVersions.current.add(progress.targetVersion);
      }
      if (progress.mode === 'hot' && progress.phase === 'completed' && progress.readyVersion) {
        markHotUpdateReady(progress.readyVersion);
      }
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [markHotUpdateReady]);

  useEffect(() => window.livehub?.onMenuCheckUpdates?.(() => {
    openUpdateModal();
    void handleCheckUpdate();
  }), [handleCheckUpdate, openUpdateModal]);

  const handleIgnoreUpdateVersion = useCallback((version: string) => {
    setSettings((prev) => ({ ...prev, ignoredUpdateVersion: version }));
  }, []);

  const handleOpenCastModal = useCallback(() => {
    closeTopbarPopovers();
    setLoginModalOpen(false);
    setWatchStatsModalOpen(false);
    setUpdateModalOpen(false);
    setCastModalOpen(true);
  }, [closeTopbarPopovers]);

  const handleRefreshRemoteQr = useCallback(async () => {
    if (typeof window.livehub?.refreshRemotePairingQr !== 'function') return;
    const next = await window.livehub.refreshRemotePairingQr();
    setCastStatus(next);
  }, []);

  const handleRefreshPadQr = useCallback(async () => {
    if (typeof window.livehub?.refreshPadPairingQr !== 'function') return;
    setCastStatus(await window.livehub.refreshPadPairingQr());
  }, []);

  const handleRespondCastPairing = useCallback(async (requestId: string, approve: boolean) => {
    if (typeof window.livehub?.respondCastPairing !== 'function') return;
    const next = await window.livehub.respondCastPairing(requestId, approve);
    setCastStatus(next);
  }, []);

  const handleRevokeCastDevice = useCallback(async (deviceId: string) => {
    if (typeof window.livehub?.revokeCastDevice !== 'function') return;
    const next = await window.livehub.revokeCastDevice(deviceId);
    setCastStatus(next);
  }, []);

  const handleStopAllCasting = useCallback(async () => {
    if (typeof window.livehub?.stopAllCasting !== 'function') return;
    const next = await window.livehub.stopAllCasting();
    setCastStatus(next);
  }, []);

  const handleResumeLocalFromCast = useCallback(() => {
    void handleUpdateCastConfig({ localSuspendOnPlaying: false });
  }, [handleUpdateCastConfig]);

  const castTvMetricsText = useMemo(() => {
    const tv = castStatus?.activeTvDevice;
    if (!tv) return undefined;
    const parts = [
      tv.protocol,
      tv.resolution,
      typeof tv.latencySec === 'number' ? `延迟 ${tv.latencySec}s` : undefined,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }, [
    castStatus?.activeTvDevice?.protocol,
    castStatus?.activeTvDevice?.resolution,
    castStatus?.activeTvDevice?.latencySec,
  ]);

  useEffect(() => {
    if (!hydrated || typeof window.livehub?.checkForUpdates !== 'function') return;
    const timer = window.setTimeout(() => void handleCheckUpdate(), 5000);
    return () => window.clearTimeout(timer);
  }, [hydrated, handleCheckUpdate]);

  useEffect(() => {
    autoStageMounted.current = true;
    return () => {
      autoStageMounted.current = false;
      window.clearTimeout(autoStageTimer.current);
    };
  }, []);

  const updateDownloadBusy = updateProgress.phase === 'downloading' ||
    updateProgress.phase === 'verifying' || updateProgress.phase === 'extracting';

  useEffect(() => {
    window.clearTimeout(autoStageTimer.current);
    const hot = updateInfo?.hotUpdate;
    const version = updateInfo?.latestVersion;
    if (!hydrated || !settings.autoDownloadHotUpdate || !version || !hot?.eligible ||
        !hot.bundle?.sha256 || hot.alreadyStaged || hot.suppressedAutoDownload || hot.failedPreviously ||
        version === stagedHotUpdateVersion || version === settings.ignoredUpdateVersion ||
        attemptedHotVersions.current.has(version) || cancelledHotVersions.current.has(version) ||
        updateDownloadBusy || autoStageInFlight.current) return;

    autoStageInFlight.current = true;
    void window.livehub.downloadHotUpdate({
      bundleUrl: hot.bundle.url, expectedSha256: hot.bundle.sha256, targetVersion: version,
      mode: 'stage', channel: readStoredChannel(),
    }).then((result) => {
      if (result.busy) return;
      if (result.cancelled) cancelledHotVersions.current.add(version);
      else attemptedHotVersions.current.add(version);
      if (result.ok && result.readyVersion) markHotUpdateReady(result.readyVersion);
    }).catch(() => {
      attemptedHotVersions.current.add(version);
    }).finally(() => {
      autoStageInFlight.current = false;
      if (autoStageMounted.current) {
        autoStageTimer.current = window.setTimeout(() => setAutoStageRetry((value) => value + 1), 750);
      }
    });
  }, [hydrated, settings.autoDownloadHotUpdate, settings.ignoredUpdateVersion,
    updateInfo, stagedHotUpdateVersion, markHotUpdateReady, autoStageRetry, updateDownloadBusy]);

  const clearStagedHotUpdate = useCallback((version: string) => {
    attemptedHotVersions.current.add(version);
    setStagedHotUpdateVersion((current) => current === version ? null : current);
    setUpdateInfo((previous) => previous?.latestVersion === version && previous.hotUpdate
      ? { ...previous, hotUpdate: { ...previous.hotUpdate, alreadyStaged: false } }
      : previous);
  }, []);

  const availableUpdateVersion = updateInfo?.hasUpdate && updateInfo.latestVersion &&
    updateInfo.latestVersion !== settings.ignoredUpdateVersion ? updateInfo.latestVersion
      : stagedHotUpdateVersion !== settings.ignoredUpdateVersion ? stagedHotUpdateVersion : null;

  // Global keyboard shortcuts: 1-9 solo, P mini-window, M mute active, R reload active, Tab cycle pane, Esc restore/close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (pendingCastPresetApply || (!miniStateRef.current.active && document.querySelector('.layout-preset-popover')) || document.querySelector('.confirm-backdrop') ||
          (e.key !== 'Escape' && target?.closest?.('.modal-backdrop')) ||
          (e.key === 'Tab' && (target?.closest?.('.topbar, .volume-boost-popover, .dm-style-popover, .direct-volume-box') || Boolean(document.querySelector('.volume-boost-popover'))))) return;
      const tag = target?.tagName?.toLowerCase();
      const isTextInput =
        tag === 'textarea' ||
        Boolean(target?.isContentEditable) ||
        (tag === 'input' &&
          !['range', 'button', 'checkbox', 'radio'].includes(
            ((target as HTMLInputElement).type || '').toLowerCase()
          ));
      const isFormControl = isTextInput || tag === 'input' || tag === 'select';
      if (e.key !== 'Escape' && isFormControl) {
        return;
      }
      if (e.key === 'Escape' && isTextInput) {
        return;
      }

      if (e.key === 'Escape') {
        if (updateModalOpen) {
          setUpdateModalOpen(false);
          return;
        }
        if (watchStatsModalOpen) {
          setWatchStatsModalOpen(false);
          return;
        }
        if (castModalOpen) {
          setCastModalOpen(false);
          return;
        }
        if (loginModalOpen) {
          setLoginModalOpen(false);
          return;
        }
        if (fullscreenSlotIndex !== null) {
          e.preventDefault();
          setFullscreenSlotIndex(null);
          syncActiveSlotAfterMiniExit();
          if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => {});
          }
          void window.livehub?.setPlayerWindowFullScreen?.(false);
          return;
        }
        if (miniStateRef.current.active) {
          e.preventDefault();
          void handleExitMiniMode();
          return;
        }
        if (maximizedSlotIndex !== null && !document.fullscreenElement) {
          setMaximizedSlotIndex(null);
          return;
        }
        return;
      }

      if (loginModalOpen || updateModalOpen || watchStatsModalOpen || castModalOpen) return;

      if ((e.key === 'p' || e.key === 'P') && !e.repeat) {
        e.preventDefault();
        if (miniStateRef.current.active) {
          void handleExitMiniMode();
        } else {
          void handleEnterMiniMode();
        }
        return;
      }

      const isMini = miniStateRef.current.active;
      const current = settingsRef.current;
      const curVisualOrder = getVisualSlotOrder(current);
      if (!isMini && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        if (idx < curVisualOrder.length) {
          const targetSlot = curVisualOrder[idx];
          e.preventDefault();
          setActiveSlotIndex(targetSlot);
          handleToggleSolo(targetSlot);
        }
        return;
      }

      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        if (isMini) {
          handleMiniToggleMute();
        } else {
          handleToggleMute(activeSlotRef.current);
        }
        return;
      }

      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        const slot =
          isMini && miniStateRef.current.slotIndex !== null
            ? miniStateRef.current.slotIndex
            : activeSlotRef.current;
        setSlotReloadTicks((prev) => ({ ...prev, [slot]: (prev[slot] ?? 0) + 1 }));
        return;
      }

      if (!isMini && e.key === 'Tab' && curVisualOrder.length > 1 && maximizedSlotIndex === null) {
        if (current.layout === 'stage') return;
        e.preventDefault();
        setActiveSlotIndex((cur) => {
          const pos = curVisualOrder.indexOf(cur);
          return curVisualOrder[(pos + 1) % curVisualOrder.length];
        });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    pendingCastPresetApply,
    loginModalOpen,
    updateModalOpen,
    watchStatsModalOpen,
    castModalOpen,
    fullscreenSlotIndex,
    maximizedSlotIndex,
    handleToggleSolo,
    handleToggleMute,
    handleEnterMiniMode,
    handleExitMiniMode,
    handleMiniToggleMute,
  ]);

  if (stateReadOnly && !hydrated) {
    return (
      <div className="app-shell">
        <div className="boot-curtain" role="status">
          <div className="boot-emblem">
            <div className="boot-title">状态文件暂时无法读取</div>
            <div className="boot-sub">原文件已受到保护。应用会自动重试读取。</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-platform={isMac ? 'darwin' : undefined}
      className={`app-shell ${hydrated ? 'is-ready' : ''} ${
        fullscreenSlotIndex !== null ? 'is-player-fullscreen' : ''
      } ${miniState.active ? 'is-mini-window' : ''}`}
    >
      {splashStage !== 'gone' && (
        <div
          className={`boot-curtain ${splashStage === 'leaving' ? 'is-leaving' : ''}`}
          aria-hidden="true"
        >
          <div className="boot-emblem">
            <div className="boot-prism">
              <img className="boot-icon-img" src={appIconUrl} alt="YourOwn Live" draggable={false} />
            </div>
            <div className="boot-title">YourOwn Live</div>
            <div className="boot-sub">自由选择爱看的主播 · 纯净流无广告看播台</div>
          </div>
        </div>
      )}

      <TopBar
        settings={settings}
        closePopoversEpoch={closePopoversEpoch}
        presetMenu={{
          stageDockOrder, channels, liveStatuses,
          onSavePreset: handleSaveLayoutPreset,
          onUpdatePreset: handleUpdateLayoutPreset,
          onRenamePreset: handleRenameLayoutPreset,
          onDeletePreset: handleDeleteLayoutPreset,
          onApplyPreset: handleApplyLayoutPreset,
        }}
        authStatus={authStatus}
        onToggleSidebar={() =>
          setSettings((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }))
        }
        onChangeLayout={handleChangeLayout}
        onChangeStageDockCount={handleChangeStageDockCount}
        stageMultiscreenEnabled={stageDockBridge.stageMultiscreenEnabled}
        stageMultiscreenVisible={stageDockBridge.stageMultiscreenActive}
        onToggleStageMultiscreen={stageDockBridge.toggleStageMultiscreen}
        onFocusStageDock={stageDockBridge.focusStageDock}
        globalPaused={globalPlayback.allVisiblePaused}
        canToggleGlobalPause={globalPlayback.canToggleGlobalPause}
        onToggleGlobalPause={handleToggleGlobalPause}
        onQuickSplitCustom={handleQuickSplitCustom}
        onApplyCustomTemplate={handleApplyCustomTemplate}
        onResetCustomRatios={handleResetAllCustomRatios}
        {...(() => {
          if (settings.layout !== 'custom') return {};
          const tree = sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS);
          if (!tree) return { canSplitCustomHorizontal: false, canSplitCustomVertical: false };
          const slot = isSlotVisible(settings, activeSlotIndex) ? activeSlotIndex : visualOrder[0] ?? 0;
          const leaf = findCustomLeafBySlot(tree, slot);
          if (!leaf) return { canSplitCustomHorizontal: false, canSplitCustomVertical: false };
          const h = canSplitCustomLeaf(tree, leaf.id, 'horizontal', gridContainerSize);
          const v = canSplitCustomLeaf(tree, leaf.id, 'vertical', gridContainerSize);
          return {
            canSplitCustomHorizontal: h.ok,
            canSplitCustomVertical: v.ok,
            customSplitBlockedReason: !h.ok ? h.reason : !v.ok ? v.reason : undefined,
          };
        })()}
        onToggleGlobalMute={() =>
          setSettings((prev) => ({ ...prev, globalMuted: !prev.globalMuted }))
        }
        onToggleAlwaysOnTop={() => void handleToggleAlwaysOnTop()}
        onChangeStageQuality={(stageQualityMode) => setSettings(prev => ({ ...prev, stageQualityMode }))}
        onToggleCompactBuffer={() => setSettings(prev => ({ ...prev, compactFlvBuffer: !prev.compactFlvBuffer }))}
        canEnterMiniMode={canEnterMiniMode}
        onEnterMiniMode={() => void handleEnterMiniMode()}
        onToggleAutoQuality={() =>
          setSettings((prev) => ({
            ...prev,
            autoHighestQuality: !prev.autoHighestQuality,
          }))
        }
        onToggleHideGifts={() =>
          setSettings((prev) => ({
            ...prev,
            hideGiftEffects: !prev.hideGiftEffects,
          }))
        }
        onToggleVolumeNormalize={() =>
          setSettings((prev) => ({
            ...prev,
            volumeNormalize: !prev.volumeNormalize,
          }))
        }
        onToggleDanmaku={() =>
          setSettings((prev) => {
            const nextEnabled = !prev.danmakuEnabled;
            return {
              ...prev,
              danmakuEnabled: nextEnabled,
              panes: prev.panes.map((p) => ({ ...p, danmakuEnabled: undefined })),
            };
          })
        }
        onChangeDanmakuArea={handleChangeDanmakuArea}
        onChangeDanmakuOpacity={handleChangeDanmakuOpacity}
        onChangeDanmakuFontSize={handleChangeDanmakuFontSize}
        onChangeDanmakuSpeed={handleChangeDanmakuSpeed}
        onChangeDanmakuMode={handleChangeDanmakuMode}
        onChangeDanmakuBlockKeywords={handleChangeDanmakuBlockKeywords}
        onChangeDanmakuShowSuperChat={handleChangeDanmakuShowSuperChat}
        onCycleTheme={handleCycleTheme}
        onBossHide={() => void window.livehub.toggleBossHide()}
        watchStatsOpen={watchStatsModalOpen}
        onOpenWatchStats={() => {
          closeTopbarPopovers();
          setLoginModalOpen(false);
          setUpdateModalOpen(false);
          setCastModalOpen(false);
          setWatchStatsModalOpen((v) => !v);
        }}
        castOpen={castModalOpen}
        castListening={Boolean(castStatus?.listening)}
        castTvPlaying={Boolean(castStatus?.activeTvDevice?.playing)}
        castPendingCount={castStatus?.pendingPairings.length ?? 0}
        onOpenCastModal={() => {
          closeTopbarPopovers();
          setLoginModalOpen(false);
          setWatchStatsModalOpen(false);
          setUpdateModalOpen(false);
          setCastModalOpen((v) => !v);
        }}
        onOpenLoginModal={() => {
          closeTopbarPopovers();
          setWatchStatsModalOpen(false);
          setCastModalOpen(false);
          setLoginModalOpen(true);
        }}
        availableUpdateVersion={availableUpdateVersion}
        stagedHotUpdateVersion={stagedHotUpdateVersion}
        onOpenUpdateModal={openUpdateModal}
      />

      {stateWriteFailed && (
        <div role="status" className="state-persistence-warning">
          改动已应用，暂时无法写入磁盘。应用会自动重试保存。
        </div>
      )}

      <div className={`workspace ${settings.sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        <div className={`sidebar-shell ${settings.sidebarCollapsed ? 'collapsed' : ''}`}>
          <Sidebar
            channels={channels}
            customGroups={settings.customGroups ?? []}
            hiddenDefaultGroups={settings.hiddenDefaultGroups ?? []}
            channelSortMode={settings.channelSortMode ?? 'live'}
            authStatus={authStatus}
            playingChannelIds={playingChannelIds}
            liveStatuses={liveStatuses}
            watchSecondsLookup={watchSecondsLookup}
            checkingStatuses={checkingStatuses}
            onRefreshLiveStatuses={() => void refreshLiveStatuses()}
            onAddChannel={(channel, open = true) => {
              if (sidebarGeneration !== presetGenerationRef.current) {
                const existing = findMatchingLiveChannel(channelsRef.current, channel);
                const bound = existing && getVisualSlotOrder(settingsRef.current).some((slot) => {
                  const pane = settingsRef.current.panes[slot];
                  return pane?.channelId === existing.id && Boolean(pane.url);
                });
                if (existing && bound && (channel.roomId !== existing.roomId || channel.url !== existing.url)) {
                  return;
                }
                return void handleAddChannel(channel, false);
              }
              return void handleAddChannel(channel, open);
            }}
            onRemoveChannel={handleRemoveChannel}
            onTogglePin={handleTogglePin}
            onReorderChannels={handleReorderChannels}
            onChangeChannelSortMode={handleChangeChannelSortMode}
            onRenameChannel={handleRenameChannel}
            onAddGroup={handleAddGroup}
            onRemoveGroup={handleRemoveGroup}
            onRenameGroup={handleRenameGroup}
            onRestoreDefaultGroups={handleRestoreDefaultGroups}
            onOpenChannel={(channel) => {
              if (sidebarGeneration === presetGenerationRef.current) openChannelSmart(channel);
            }}
            isStageLayout={settings.layout === 'stage'}
            onAppendToStageDock={stageDockBridge.appendChannelToStageDock}
            onChannelDragStart={(channel, dragId) => {
              activeCrossDragIdRef.current = dragId;
              setActiveDrag({ kind: 'channel', channelId: channel.id, channelSnapshot: channel });
              stageDockBridge.startCrossWindowDrag(channel, dragId);
            }}
            onChannelDragEnd={() => {
              clearActiveDrag();
              if (activeCrossDragIdRef.current) {
                stageDockBridge.endCrossWindowDrag(activeCrossDragIdRef.current);
                activeCrossDragIdRef.current = null;
              }
            }}
            onLoginPlatform={handleLoginPlatform}
            onOpenWatchStats={() => {
              setLoginModalOpen(false);
              setUpdateModalOpen(false);
              setCastModalOpen(false);
              setWatchStatsModalOpen(true);
            }}
            onOpenLoginModal={() => {
              setWatchStatsModalOpen(false);
              setCastModalOpen(false);
              setLoginModalOpen(true);
            }}
          />
        </div>

        <SplitGrid
          settings={settings}
          channels={channels}
          stageMainSlotIndex={stageMainSlotIndex}
          stageDockOrder={stageDockOrder}
          stageMultiscreenActive={stageDockBridge.stageMultiscreenActive}
          stageDockHoldingLeases={stageDockBridge.dockHoldingLeases}
          stageLeaseRecoveryEpoch={stageLeaseRecoveryEpoch}
          stageSessionId={stageDockBridge.sessionId}
          liveStatuses={liveStatuses}
          onPromoteStageMain={handlePromoteStageMain}
          bossHidden={bossHidden}
          windowHidden={windowHidden}
          authStatus={authStatus}
          reloadEpochs={reloadEpochs}
          slotReloadTicks={slotReloadTicks}
          volumeSyncSeqs={volumeSyncSeqs}
          channelOptions={channelOptions}
          activeSlotIndex={activeSlotIndex}
          maximizedSlotIndex={maximizedSlotIndex}
          fullscreenSlotIndex={fullscreenSlotIndex}
          miniSlotIndex={miniState.active ? miniState.slotIndex : null}
          miniAlwaysOnTop={miniState.alwaysOnTop}
          miniAudioOverride={miniAudioOverride}
          onEnterMiniMode={(slot) => void handleEnterMiniMode(slot)}
          onExitMiniMode={() => void handleExitMiniMode()}
          onToggleMiniAlwaysOnTop={() => void handleToggleMiniAlwaysOnTop()}
          onSwitchMiniSlot={(slot) => void handleSwitchMiniSlot(slot)}
          onMiniToggleMute={handleMiniToggleMute}
          onMiniChangeVolume={handleMiniChangeVolume}
          webviewPreloadPath={webviewPreloadPath}
          onSelectPane={setActiveSlotIndex}
          onToggleMaximize={handleToggleMaximize}
          onToggleFullscreen={handleToggleFullscreen}
          onWebviewHtmlFullscreenChange={handleWebviewHtmlFullscreenChange}
          onDetectedCategory={handleRoomMeta}
          onBookmarkFromPane={handleBookmarkFromPane}
          getPaneNavigationGeneration={getPaneNavigationGeneration}
          registerPaneLiveSnapshotReader={registerPaneLiveSnapshotReader}
          getPaneLiveSnapshots={collectLivePaneSnapshots}
          onChangeSplitRatios={handleChangeSplitRatios}
          onUpdateCustomSplitRatio={handleUpdateCustomSplitRatio}
          onResetCustomSplitRatio={handleResetCustomSplitRatio}
          onContainerSizeChange={handleContainerSizeChange}
          activeDrag={activeDrag}
          onPaneDragStart={(slotIndex) => setActiveDrag({ kind: 'pane', slotIndex })}
          onPaneDragEnd={clearActiveDrag}
          onCommitDrop={handleCommitDrop}
          onRemovePane={handleRemovePane}
          flashSlotIndex={flashSlotIndex}
          stageScrollToSlot={stageScrollToSlot}
          onLoadUrlInPane={loadUrlInPane}
          onLoadChannelInPane={loadChannelInPane}
          onSelectChannelId={handleSelectChannelById}
          onToggleMute={handleToggleMute}
          onToggleSolo={handleToggleSolo}
          onToggleMode={handleToggleMode}
          pausedSlots={pausedSlots}
          onSlotPausedChange={handleSlotPausedChange}
          onUpdateTitle={handleUpdateTitle}
          onUpdatePanePrefs={handleUpdatePanePrefs}
          onChangeRoomPlaybackDelay={handleChangeRoomPlaybackDelay}
          onClearPane={handleClearPane}
          onSwapPanes={handleSwapPanes}
          onLoginPlatform={handleLoginPlatform}
          onChangeDanmakuArea={handleChangeDanmakuArea}
          onChangeDanmakuOpacity={handleChangeDanmakuOpacity}
          onChangeDanmakuFontSize={handleChangeDanmakuFontSize}
          onChangeDanmakuSpeed={handleChangeDanmakuSpeed}
          onChangeDanmakuMode={handleChangeDanmakuMode}
          onChangeDanmakuBlockKeywords={handleChangeDanmakuBlockKeywords}
          onChangeDanmakuShowSuperChat={handleChangeDanmakuShowSuperChat}
          castTargetSlotIndex={castStatus?.listening ? castStatus.targetSlotIndex : null}
          castSuspendedSlotIndex={
            castStatus?.localSuspendActive ? castStatus.targetSlotIndex : null
          }
          castActive={Boolean(
            castStatus?.listening &&
              (castStatus.localSuspendActive || castStatus.activeTvDevice?.connected || castStatus.activeTvDevice?.playing)
          )}
          castTvDeviceLabel={castStatus?.activeTvDevice?.deviceHint}
          castTvMetricsText={castTvMetricsText}
          onOpenCastModal={handleOpenCastModal}
          onResumeLocalFromCast={handleResumeLocalFromCast}
          onStopAllCasting={() => void handleStopAllCasting()}
        />
      </div>

      {pendingCastPresetApply && (
        <ConfirmDialog
          title={`打开「${pendingCastPresetApply.name}」？`}
          description={<div className="preset-confirm-description">
            {pendingCastPresetApply.tvPlaying
              ? <>电视正在播放「{pendingCastPresetApply.fromTitle}」。打开此看播分组后，电视将</>
              : pendingCastPresetApply.tvConnected
                ? <>电视已连接并指向「{pendingCastPresetApply.fromTitle}」。打开此看播分组后，电视将</>
                : <>本地投屏已挂起「{pendingCastPresetApply.fromTitle}」。打开此看播分组后，电视将</>}
            {pendingCastPresetApply.toTitle ? `切换到「${pendingCastPresetApply.toTitle}」` : '停止当前画面'}。
          </div>}
          confirmText="打开并切换"
          onCancel={() => setPendingCastPresetApply(null)}
          onConfirm={() => {
            setPendingCastPresetApply(null);
            void handleApplyLayoutPreset(pendingCastPresetApply.id, true);
          }}
        />
      )}

      {loginModalOpen && (
        <LoginModal
          bossKeyShortcut={settings.bossKeyShortcut}
          authStatus={authStatus}
          channels={channels}
          customGroups={settings.customGroups ?? []}
          updateInfo={updateInfo}
          checkingUpdate={checkingUpdate}
          onCheckUpdate={handleCheckUpdate}
          onOpenUpdateModal={openUpdateModal}
          appInfo={appInfo}
          autoDownloadHotUpdate={Boolean(settings.autoDownloadHotUpdate)}
          onAutoDownloadHotUpdateChange={(enabled) =>
            setSettings((previous) => ({ ...previous, autoDownloadHotUpdate: enabled }))
          }
          onClose={() => setLoginModalOpen(false)}
          onUpdateBossKey={handleUpdateBossKey}
          onRefreshAuth={handleRefreshAuth}
          onClearPlatformCookies={handleClearPlatformCookies}
          onReloadAllPanes={handleReloadAllPanes}
          onImportChannels={handleImportChannels}
          layoutPresets={settings.layoutPresets ?? []}
          onImportLayoutPresets={handleImportLayoutPresets}
        />
      )}

      {watchStatsModalOpen && (
        <WatchStatsModal
          channels={channels}
          customGroups={settings.customGroups ?? []}
          hiddenDefaultGroups={settings.hiddenDefaultGroups ?? []}
          liveStatuses={liveStatuses}
          onClose={() => setWatchStatsModalOpen(false)}
          onOpenChannel={openChannelSmart}
          onOpenUnbookmarkedStreamer={openUnbookmarkedStreamerSmart}
          onBookmarkStreamer={(ch) => handleAddChannel(ch, false)}
        />
      )}

      {!castModalOpen && (castStatus?.pendingPairings.length ?? 0) > 0 && (
        <div className="cast-floating-pairing-banner" role="status">
          <Tv size={18} style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
          <div className="cast-floating-pairing-text">
            <strong>
              {castStatus!.pendingPairings[0].role === 'tv' ? '电视大屏请求接入'
                : castStatus!.pendingPairings[0].role === 'pad' ? '平板端请求配对' : '手机遥控器请求接入'} ·
              配对码 {castStatus!.pendingPairings[0].code}
            </strong>
            <span>
              {castStatus!.pendingPairings[0].deviceHint} ({castStatus!.pendingPairings[0].ip})
            </span>
          </div>
          <button
            type="button"
            className="primary-btn"
            onClick={() =>
              void handleRespondCastPairing(castStatus!.pendingPairings[0].requestId, true)
            }
          >
            <ShieldCheck size={13} />
            <span>允许</span>
          </button>
          <button type="button" className="icon-btn" onClick={handleOpenCastModal}>
            <span>查看</span>
          </button>
        </div>
      )}

      {castModalOpen && (
        <CastModal
          status={castStatus}
          panes={settings.panes}
          visualSlotOrder={visualOrder}
          bossKeyShortcut={settings.bossKeyShortcut}
          onClose={() => setCastModalOpen(false)}
          onUpdateConfig={handleUpdateCastConfig}
          onRefreshRemoteQr={handleRefreshRemoteQr}
          onRefreshPadQr={handleRefreshPadQr}
          onRespondPairing={handleRespondCastPairing}
          onRevokeDevice={handleRevokeCastDevice}
          onStopAll={handleStopAllCasting}
        />
      )}

      {miniNotice && (
        <div className="mini-notice-toast" role="status">
          {miniNotice}
        </div>
      )}

      {updateModalOpen && (
        <UpdateModal
          updateInfo={updateInfo ?? { ok: false, currentVersion: appInfo?.version ?? '', hasUpdate: false, releaseUrl: '' }}
          downloadState={updateProgress}
          completedFullAsset={completedFullAsset}
          onClearFullAsset={(filePath) => setCompletedFullAsset((current) =>
            current?.filePath === filePath ? null : current)}
          onClearStagedHotUpdate={clearStagedHotUpdate}
          stagedHotUpdateVersion={stagedHotUpdateVersion}
          checking={checkingUpdate}
          onClose={() => setUpdateModalOpen(false)}
          onRecheck={async () => {
            await handleCheckUpdate();
          }}
          onIgnoreVersion={handleIgnoreUpdateVersion}
        />
      )}
    </div>
  );
}

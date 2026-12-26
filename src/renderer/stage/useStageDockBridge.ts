import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commitDropPlan, findVisibleChannelSlot } from '../../shared/layout-drop';
import { getVisibleGroups } from '../../shared/platforms';
import { buildStageBulkFillResult } from '../../shared/stage-bulk-fill';
import {
  buildStageDockLibrarySnapshot,
  buildStageDockSnapshot,
  isValidStageCommandEnvelope,
  type StageCommandEnvelope,
  type StageCommandResult,
  type StageDockDropTarget,
  type StageDockWindowStateInfo,
} from '../../shared/stage-dock-protocol';
import {
  bumpStageMultiscreenRevision,
  sanitizeStageDecodeCap,
  sanitizeStageGridSize,
  sanitizeStageMultiscreenSettings,
  sanitizeStageQualityModeOptional,
} from '../../shared/stage-dock-settings';
import {
  addStageDockChannelInSettings,
  allocatePaneSlot,
  bumpLayoutRevision,
  createEmptyPane,
  promoteStageMainInSettings,
  removeStageDockSlotInSettings,
  reorderStageDockInSettings,
  resolveStageDockOrder,
  resolveStageMainSlotIndex,
  type LivePaneUrlSnapshot,
} from '../../shared/stage-layout';
import type {
  AppSettings,
  Channel,
  LiveRoomStatus,
  PlatformId,
  StageDockWindowPreferences,
} from '../../shared/types';
import { setSlotPaused } from '../../shared/global-playback';
import type { PaneNavigation } from '../../shared/pane-navigation';

export interface UseStageDockBridgeParams {
  hydrated: boolean;
  settings: AppSettings;
  settingsRef: React.MutableRefObject<AppSettings>;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  channels: ReadonlyArray<Channel>;
  channelsRef: React.MutableRefObject<Channel[]>;
  liveStatusesRef: React.MutableRefObject<Record<string, LiveRoomStatus>>;
  stageDockOrder: ReadonlyArray<number>;
  stageDockOrderRef: React.MutableRefObject<number[]>;
  stateRevisionRef: React.MutableRefObject<number>;
  libraryRevisionRef: React.MutableRefObject<number>;
  pausedSlots: ReadonlySet<number>;
  setPausedSlots: React.Dispatch<React.SetStateAction<Set<number>>>;
  allVisiblePaused: boolean;
  allVisiblePausedRef: React.MutableRefObject<boolean>;
  slotReloadTicks: Readonly<Record<number, number>>;
  setSlotReloadTicks: React.Dispatch<React.SetStateAction<Record<number, number>>>;
  reloadEpochs: Readonly<Record<PlatformId, number>>;
  effectiveTheme: 'light' | 'dark';
  bossHidden: boolean;
  miniActive: boolean;
  castTargetSlotIndex: number | null;
  castSuspendedSlotIndex: number | null;
  castActive: boolean;
  paneNavigation: PaneNavigation;
  collectLivePaneSnapshots: (slots?: ReadonlyArray<number>) => Partial<Record<number, LivePaneUrlSnapshot>>;
  setActiveSlotIndex: React.Dispatch<React.SetStateAction<number>>;
  setMaximizedSlotIndex: React.Dispatch<React.SetStateAction<number | null>>;
  onToggleMute: (slotIndex: number) => void;
  onToggleGlobalMute: () => void;
  onToggleGlobalPause: () => void;
  onClearPane: (slotIndex: number) => void;
  onRemovePane: (slotIndex: number) => void;
  onClearWatchStatsSlot?: (slotIndex: number) => void;
  onLoadChannelInPane: (slotIndex: number, channel: Channel) => void;
  onImmediateCheckpoint: (nextSettings: AppSettings) => void;
  showNotice: (msg: string) => void;
}

const DEFAULT_WINDOW_STATE: StageDockWindowStateInfo = {
  state: 'disabled',
  visible: false,
  enabled: false,
  alwaysOnTop: false,
  fullScreen: false,
  displayId: null,
  displayCount: 1,
  crashCount: 0,
};

function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `stage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sameWindowPrefs(
  a?: StageDockWindowPreferences,
  b?: StageDockWindowPreferences
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.displayId === b.displayId &&
    a.maximized === b.maximized &&
    a.alwaysOnTop === b.alwaysOnTop &&
    a.bounds?.x === b.bounds?.x &&
    a.bounds?.y === b.bounds?.y &&
    a.bounds?.width === b.bounds?.width &&
    a.bounds?.height === b.bounds?.height
  );
}

/**
 * Main-window coordinator bridge for Multi-Screen Stage Collaboration.
 * Serializes all dock commands against live `settingsRef` (preventing stale reads under rapid clicks),
 * pushes minimal sanitized `StageDockSnapshot` & `StageDockLibrarySnapshot` projections,
 * and handles dock close / crash fallback gracefully without losing any stage slots.
 */
export function useStageDockBridge(params: UseStageDockBridgeParams) {
  const {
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
    libraryRevisionRef,
    pausedSlots,
    setPausedSlots,
    allVisiblePaused,
    allVisiblePausedRef,
    slotReloadTicks,
    setSlotReloadTicks,
    reloadEpochs,
    effectiveTheme,
    bossHidden,
    miniActive,
    castTargetSlotIndex,
    castSuspendedSlotIndex,
    castActive,
    paneNavigation,
    collectLivePaneSnapshots,
    setActiveSlotIndex,
    setMaximizedSlotIndex,
    onToggleMute,
    onToggleGlobalMute,
    onToggleGlobalPause,
    onClearPane,
    onRemovePane,
    onClearWatchStatsSlot,
    onLoadChannelInPane,
    onImmediateCheckpoint,
    showNotice,
  } = params;

  const sessionIdRef = useRef<string>(createSessionId());
  const snapshotSeqRef = useRef(0);
  const processedCmdIdsRef = useRef<Set<string>>(new Set());
  const commandQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [dockWindowState, setDockWindowState] = useState<StageDockWindowStateInfo>(DEFAULT_WINDOW_STATE);

  const msSettings = useMemo(
    () => sanitizeStageMultiscreenSettings(settings.stageMultiscreen),
    [settings.stageMultiscreen]
  );
  const multiscreenEnabled = Boolean(settings.stageMultiscreen?.enabled);
  const stageActive = settings.layout === 'stage';
  // Keep Main Window in main-only mode until the dock window is fully disabled or failed (never mount
  // single-window dock players while the dock is still closing/revoking leases, nor during Boss/Mini/recovery!).
  const dockAliveOrClosing =
    dockWindowState.state !== 'disabled' && dockWindowState.state !== 'failed';
  const dockHoldingLeases =
    dockAliveOrClosing && dockWindowState.state !== 'suspended';
  const stageMultiscreenActive =
    hydrated &&
    stageActive &&
    ((multiscreenEnabled && dockWindowState.state !== 'failed') || dockAliveOrClosing);

  // Keep latest handlers in refs so IPC listeners never resubscribe or capture stale closures
  const handlersRef = useRef({
    onToggleMute,
    onToggleGlobalMute,
    onToggleGlobalPause,
    onClearPane,
    onRemovePane,
    onClearWatchStatsSlot,
    onLoadChannelInPane,
    onImmediateCheckpoint,
    showNotice,
    castTargetSlotIndex,
    castSuspendedSlotIndex,
    castActive,
    collectLivePaneSnapshots,
  });
  handlersRef.current = {
    onToggleMute,
    onToggleGlobalMute,
    onToggleGlobalPause,
    onClearPane,
    onRemovePane,
    onClearWatchStatsSlot,
    onLoadChannelInPane,
    onImmediateCheckpoint,
    showNotice,
    castTargetSlotIndex,
    castSuspendedSlotIndex,
    castActive,
    collectLivePaneSnapshots,
  };

  // Helper that updates both settingsRef AND stageDockOrderRef synchronously + schedules React update
  const commitSettingsSync = useCallback(
    (updater: (prev: AppSettings) => AppSettings, checkpoint = false): AppSettings => {
      const next = updater(settingsRef.current);
      if (next !== settingsRef.current) {
        settingsRef.current = next;
        stageDockOrderRef.current = resolveStageDockOrder(next);
        setSettings(next);
        if (checkpoint) {
          handlersRef.current.onImmediateCheckpoint(next);
        }
      }
      return next;
    },
    [setSettings, settingsRef, stageDockOrderRef]
  );

  // Sync window lifecycle context to Electron main process
  useEffect(() => {
    const api = window.livehub?.stageMultiscreen;
    if (!api) return;
    void api
      .syncContext({
        enabled: multiscreenEnabled,
        stageActive,
        mainReady: hydrated,
        sessionId: sessionIdRef.current,
        savedWindowPrefs: settings.stageMultiscreen?.window,
      })
      .then((info) => {
        if (info) setDockWindowState(info);
      })
      .catch(() => {});
  }, [hydrated, stageActive, multiscreenEnabled]);

  // Push read-only StageDockSnapshot whenever relevant workspace state changes
  useEffect(() => {
    const api = window.livehub?.stageMultiscreen;
    if (!api || !hydrated) return;
    const sequence = ++snapshotSeqRef.current;
    const snapshot = buildStageDockSnapshot({
      sessionId: sessionIdRef.current,
      sequence,
      stateRevision: stateRevisionRef.current,
      libraryRevision: libraryRevisionRef.current,
      settings,
      stageDockOrder,
      getBindingGeneration: (slot) => paneNavigation.getGeneration(slot),
      pausedSlots,
      allVisiblePaused,
      slotReloadTicks,
      reloadEpochs,
      effectiveTheme,
      bossHidden,
      miniActive,
      castTargetSlotIndex,
      castSuspendedSlotIndex,
    });
    void api.pushSnapshot(snapshot).catch(() => {});
  }, [
    hydrated,
    settings,
    stageDockOrder,
    pausedSlots,
    allVisiblePaused,
    slotReloadTicks,
    reloadEpochs,
    effectiveTheme,
    bossHidden,
    miniActive,
    castTargetSlotIndex,
    castSuspendedSlotIndex,
    paneNavigation,
    stateRevisionRef,
    libraryRevisionRef,
  ]);

  // Push minimal channel library catalog on library/group changes
  useEffect(() => {
    const api = window.livehub?.stageMultiscreen;
    if (!api || !hydrated) return;
    const groups = getVisibleGroups(
      settings.customGroups ?? [],
      settings.hiddenDefaultGroups ?? [],
      channels
    );
    const lib = buildStageDockLibrarySnapshot(libraryRevisionRef.current, channels, groups);
    void api.pushLibrary(lib).catch(() => {});
  }, [hydrated, channels, settings.customGroups, settings.hiddenDefaultGroups, libraryRevisionRef]);

  // Helper to open a channel at a specific virtual dock position (allocating empty slots if needed)
  const openChannelAtDockPosition = useCallback(
    (dockPosition: number, channel: Channel): StageCommandResult => {
      const current = settingsRef.current;
      if (current.layout !== 'stage') {
        return { ok: false, error: '当前不是导播台布局' };
      }
      const existing = findVisibleChannelSlot(current, channel, resolveStageDockOrder(current), {
        slotLiveSnapshots: handlersRef.current.collectLivePaneSnapshots(),
        channels: channelsRef.current,
      });
      if (existing) {
        return {
          ok: true,
          notice: `「${channel.name}」已在画面 ${existing.visualIndex + 1} 打开`,
          highlightSlotIndex: existing.slotIndex,
          scrollToSlotIndex: existing.slotIndex,
        };
      }
      const mainSlot = resolveStageMainSlotIndex(current);
      const protectedCast = handlersRef.current.castActive
        ? handlersRef.current.castTargetSlotIndex
        : null;
      let panes = current.panes;
      const dockOrder = [...resolveStageDockOrder(current)];

      // If dockPosition refers to an existing dock slot, replace/open directly there
      if (dockPosition < dockOrder.length) {
        const targetSlot = dockOrder[dockPosition];
        paneNavigation.invalidate(targetSlot);
        const next = commitSettingsSync(
          (prev) => ({
            ...prev,
            panes: prev.panes.map((p) =>
              p.slotIndex === targetSlot
                ? {
                    ...p,
                    channelId: channel.id,
                    url: channel.url,
                    platform: channel.platform,
                    title: channel.name,
                    mode: 'pure',
                    preferredQualityId: undefined,
                    preferredLineId: undefined,
                  }
                : p
            ),
          }),
          true
        );
        return {
          ok: true,
          scrollToSlotIndex: targetSlot,
          layoutRevision: next.layoutRevision,
        };
      }

      // Allocate empty slots up to dockPosition so the channel lands at the exact grid cell chosen
      const exclude = new Set<number>([mainSlot, ...dockOrder]);
      while (dockOrder.length <= dockPosition) {
        const alloc = allocatePaneSlot(
          { ...current, panes, stageMainSlotIndex: mainSlot, stageDockOrder: dockOrder },
          {
            protectedCastSlotIndex: protectedCast,
            excludeSlots: exclude,
            stageDockOrderOverride: dockOrder,
            muted: true,
            allowReuseOccupiedHiddenSlot: false,
          }
        );
        if (!alloc) {
          return { ok: false, error: '已达导播台槽位上限，无法继续添加' };
        }
        panes = alloc.panes;
        dockOrder.push(alloc.slotIndex);
        exclude.add(alloc.slotIndex);
      }

      const targetSlot = dockOrder[dockPosition];
      panes = panes.map((p) =>
        p.slotIndex === targetSlot
          ? {
              ...createEmptyPane(targetSlot, true),
              channelId: channel.id,
              url: channel.url,
              platform: channel.platform,
              title: channel.name,
              muted: true,
              mode: 'pure',
            }
          : p
      );
      paneNavigation.invalidate(targetSlot);
      const next = commitSettingsSync(
        (prev) => ({
          ...prev,
          panes,
          stageMainSlotIndex: mainSlot,
          stageDockOrder: dockOrder,
          stageDockCount: dockOrder.length,
          layoutRevision: bumpLayoutRevision(prev),
        }),
        true
      );
      return {
        ok: true,
        scrollToSlotIndex: targetSlot,
        layoutRevision: next.layoutRevision,
      };
    },
    [channelsRef, commitSettingsSync, paneNavigation, settingsRef]
  );

  // Execute one validated StageCommandEnvelope synchronously against live `settingsRef`
  const executeDockCommand = useCallback(
    (envelope: StageCommandEnvelope): StageCommandResult => {
      if (envelope.sessionId !== sessionIdRef.current) {
        return { ok: false, error: '导播会话已更新' };
      }
      if (processedCmdIdsRef.current.has(envelope.commandId)) {
        return { ok: true };
      }
      processedCmdIdsRef.current.add(envelope.commandId);
      if (processedCmdIdsRef.current.size > 128) {
        const oldest = processedCmdIdsRef.current.values().next().value;
        if (oldest !== undefined) processedCmdIdsRef.current.delete(oldest);
      }

      const current = settingsRef.current;
      const cmd = envelope.command;
      const liveDockOrder = resolveStageDockOrder(current);
      const liveMainSlot = resolveStageMainSlotIndex(current);
      const currentLayoutRev = current.layoutRevision ?? 0;

      const isDockSlotMember = (slot: number): boolean =>
        current.layout === 'stage' && slot !== liveMainSlot && liveDockOrder.includes(slot);

      const checkLayoutRev = (): boolean => envelope.expectedLayoutRevision === currentLayoutRev;
      const checkBindingGen = (slot: number): boolean =>
        envelope.expectedBindingGeneration === undefined ||
        paneNavigation.getGeneration(slot) === envelope.expectedBindingGeneration;

      switch (cmd.type) {
        case 'promote': {
          if (!checkLayoutRev() || !isDockSlotMember(cmd.slotIndex) || !checkBindingGen(cmd.slotIndex)) {
            return { ok: false, error: '该画面已更新，请重新点击' };
          }
          const promo = promoteStageMainInSettings(current, cmd.slotIndex);
          if (!promo.promoted) {
            return { ok: false, error: '无法切到主画面' };
          }
          commitSettingsSync(() => promo.settings, true);
          setActiveSlotIndex(cmd.slotIndex);
          setMaximizedSlotIndex((cur) => (cur !== null && cur !== cmd.slotIndex ? null : cur));
          // Global pause stays paused; individually paused preview resumes on explicit promote
          if (!allVisiblePausedRef.current) {
            setPausedSlots((prev) => setSlotPaused(prev, cmd.slotIndex, false));
          }
          return { ok: true, layoutRevision: promo.settings.layoutRevision };
        }

        case 'toggle-mute':
          if (!isDockSlotMember(cmd.slotIndex) || !checkBindingGen(cmd.slotIndex)) {
            return { ok: false, error: '该副屏槽位已变更' };
          }
          handlersRef.current.onToggleMute(cmd.slotIndex);
          return { ok: true };

        case 'toggle-global-mute':
          handlersRef.current.onToggleGlobalMute();
          return { ok: true };

        case 'toggle-global-pause':
          handlersRef.current.onToggleGlobalPause();
          return { ok: true };

        case 'reload':
          if (!isDockSlotMember(cmd.slotIndex) || !checkBindingGen(cmd.slotIndex)) {
            return { ok: false, error: '该副屏槽位已变更' };
          }
          setSlotReloadTicks((prev) => ({
            ...prev,
            [cmd.slotIndex]: (prev[cmd.slotIndex] ?? 0) + 1,
          }));
          return { ok: true };

        case 'clear': {
          if (!checkLayoutRev() || !isDockSlotMember(cmd.slotIndex) || !checkBindingGen(cmd.slotIndex)) {
            return { ok: false, error: '该副屏槽位已变更，无法清空' };
          }
          paneNavigation.invalidate(cmd.slotIndex);
          handlersRef.current.onClearWatchStatsSlot?.(cmd.slotIndex);
          const next = commitSettingsSync(
            (prev) => ({
              ...prev,
              panes: prev.panes.map((p) =>
                p.slotIndex === cmd.slotIndex ? createEmptyPane(cmd.slotIndex, p.muted) : p
              ),
            }),
            true
          );
          return { ok: true, layoutRevision: next.layoutRevision };
        }

        case 'remove': {
          if (
            !checkLayoutRev() ||
            !isDockSlotMember(cmd.slotIndex) ||
            liveDockOrder.length <= 1 ||
            !checkBindingGen(cmd.slotIndex)
          ) {
            return { ok: false, error: '该副屏槽位已变更或不可移除' };
          }
          const res = removeStageDockSlotInSettings(current, cmd.slotIndex, liveDockOrder);
          if (!res.removed) {
            return { ok: false, error: '无法移除该副屏槽位' };
          }
          paneNavigation.invalidate(cmd.slotIndex);
          handlersRef.current.onClearWatchStatsSlot?.(cmd.slotIndex);
          commitSettingsSync(() => res.settings, true);
          const nextMain = resolveStageMainSlotIndex(res.settings);
          setActiveSlotIndex((cur) => (cur === cmd.slotIndex ? nextMain : cur));
          setMaximizedSlotIndex((cur) => (cur === cmd.slotIndex ? null : cur));
          return { ok: true, layoutRevision: res.settings.layoutRevision };
        }

        case 'open-channel': {
          if (!checkLayoutRev() || !isDockSlotMember(cmd.slotIndex)) {
            return { ok: false, error: '该副屏槽位已变更' };
          }
          const channel = channelsRef.current.find((c) => c.id === cmd.channelId);
          if (!channel) return { ok: false, error: '频道不存在或已删除' };
          const existing = findVisibleChannelSlot(current, channel, liveDockOrder, {
            slotLiveSnapshots: handlersRef.current.collectLivePaneSnapshots(),
            channels: channelsRef.current,
          });
          if (existing) {
            return {
              ok: true,
              notice: `「${channel.name}」已在画面 ${existing.visualIndex + 1} 打开`,
              highlightSlotIndex: existing.slotIndex,
              scrollToSlotIndex: existing.slotIndex,
            };
          }
          paneNavigation.invalidate(cmd.slotIndex);
          const next = commitSettingsSync(
            (prev) => ({
              ...prev,
              panes: prev.panes.map((p) =>
                p.slotIndex === cmd.slotIndex
                  ? {
                      ...p,
                      channelId: channel.id,
                      url: channel.url,
                      platform: channel.platform,
                      title: channel.name,
                      mode: 'pure',
                      preferredQualityId: undefined,
                      preferredLineId: undefined,
                    }
                  : p
              ),
            }),
            true
          );
          return {
            ok: true,
            scrollToSlotIndex: cmd.slotIndex,
            layoutRevision: next.layoutRevision,
          };
        }

        case 'open-channel-at-position': {
          if (!checkLayoutRev()) {
            return { ok: false, error: '导播布局已更新，请重试' };
          }
          const channel = channelsRef.current.find((c) => c.id === cmd.channelId);
          if (!channel) return { ok: false, error: '频道不存在或已删除' };
          return openChannelAtDockPosition(cmd.dockPosition, channel);
        }

        case 'append-channel': {
          if (current.layout !== 'stage') {
            return { ok: false, error: '当前不是导播台布局' };
          }
          const channel = channelsRef.current.find((c) => c.id === cmd.channelId);
          if (!channel) return { ok: false, error: '频道不存在或已删除' };
          const existing = findVisibleChannelSlot(current, channel, liveDockOrder, {
            slotLiveSnapshots: handlersRef.current.collectLivePaneSnapshots(),
            channels: channelsRef.current,
          });
          if (existing) {
            return {
              ok: true,
              notice: `「${channel.name}」已在画面 ${existing.visualIndex + 1} 打开`,
              highlightSlotIndex: existing.slotIndex,
              scrollToSlotIndex: existing.slotIndex,
            };
          }
          const added = addStageDockChannelInSettings(current, channel, { kind: 'append' }, {
            protectedCastSlotIndex: handlersRef.current.castActive
              ? handlersRef.current.castTargetSlotIndex
              : null,
            stageDockOrderOverride: liveDockOrder,
          });
          if (!added.ok) return { ok: false, error: added.reason };
          paneNavigation.invalidate(added.slotIndex);
          commitSettingsSync(() => added.settings, true);
          return {
            ok: true,
            scrollToSlotIndex: added.slotIndex,
            layoutRevision: added.settings.layoutRevision,
          };
        }

        case 'reorder': {
          if (
            !checkLayoutRev() ||
            !isDockSlotMember(cmd.fromSlot) ||
            (cmd.toSlot !== 'tail' && !isDockSlotMember(cmd.toSlot))
          ) {
            return { ok: false, error: '副屏顺序已更新，请重试' };
          }
          const res = reorderStageDockInSettings(
            current,
            cmd.fromSlot,
            cmd.toSlot,
            cmd.side,
            liveDockOrder
          );
          if (!res.moved) return { ok: false, error: '顺序未发生变化' };
          commitSettingsSync(() => res.settings);
          return { ok: true, layoutRevision: res.settings.layoutRevision };
        }

        case 'drop-channel': {
          if (current.layout !== 'stage') {
            return { ok: false, error: '当前不是导播台布局' };
          }
          const channel = channelsRef.current.find((c) => c.id === cmd.channelId);
          if (!channel) return { ok: false, error: '拖拽的频道已不存在' };
          const target: StageDockDropTarget = cmd.target;
          if (target.kind === 'slot' && !isDockSlotMember(target.slotIndex)) {
            return { ok: false, error: '目标槽位不属于副屏网格' };
          }
          if (target.kind === 'virtual-cell') {
            return openChannelAtDockPosition(target.dockPosition, channel);
          }
          const dropTarget =
            target.kind === 'append'
              ? ({ kind: 'stage-append' } as const)
              : ({
                  kind: 'pane',
                  slotIndex: target.slotIndex,
                  relX: target.edge === 'left' ? 0.08 : target.edge === 'right' ? 0.92 : 0.5,
                  relY: 0.5,
                } as const);
          const committed = commitDropPlan(
            {
              settings: current,
              channels: channelsRef.current,
              stageDockOrder: liveDockOrder,
              slotLiveSnapshots: handlersRef.current.collectLivePaneSnapshots(),
              castActive: handlersRef.current.castActive,
              castTargetSlotIndex: handlersRef.current.castTargetSlotIndex,
            },
            { kind: 'channel', channelId: channel.id, channelSnapshot: channel },
            dropTarget
          );
          if (!committed.ok) {
            return { ok: false, error: committed.plan.label || '无法放置到此处' };
          }
          if (committed.plan.action === 'focus-existing') {
            return {
              ok: true,
              notice: committed.plan.label,
              highlightSlotIndex: committed.focusSlotIndex,
              scrollToSlotIndex: committed.scrollToStageSlot ?? committed.focusSlotIndex,
            };
          }
          for (const slot of [...committed.reboundSlots, ...committed.addedSlots]) {
            paneNavigation.invalidate(slot);
          }
          commitSettingsSync(() => committed.settings, true);
          return {
            ok: true,
            scrollToSlotIndex: committed.scrollToStageSlot ?? committed.nextActiveSlot,
            layoutRevision: committed.settings.layoutRevision,
          };
        }

        case 'bulk-fill': {
          if (current.layout !== 'stage') {
            return { ok: false, error: '当前不是导播台布局' };
          }
          const filled = buildStageBulkFillResult({
            settings: current,
            channels: channelsRef.current,
            liveStatuses: liveStatusesRef.current,
            group: cmd.group,
            protectedCastSlotIndex: handlersRef.current.castActive
              ? handlersRef.current.castTargetSlotIndex
              : null,
            stageDockOrderOverride: liveDockOrder,
            slotLiveSnapshots: handlersRef.current.collectLivePaneSnapshots(),
          });
          if (filled.candidateCount === 0) {
            return {
              ok: false,
              error: cmd.group && cmd.group !== '全部'
                ? `分组「${cmd.group}」当前没有已确认开播的主播`
                : '当前没有已确认开播的主播（可先刷新开播状态）',
            };
          }
          if (filled.addedCount === 0) {
            const msg =
              filled.skippedCapacityCount > 0
                ? '已达 81 个副屏上限，无法继续填入'
                : '所有已开播主播均已在导播台中打开';
            return { ok: true, notice: msg };
          }
          for (const slot of filled.addedSlots) {
            paneNavigation.invalidate(slot);
          }
          commitSettingsSync(() => filled.settings, true);
          const parts = [`已填入 ${filled.addedCount} 个开播主播`];
          if (filled.skippedDuplicateCount > 0) parts.push(`跳过 ${filled.skippedDuplicateCount} 个已打开`);
          if (filled.skippedCapacityCount > 0) parts.push(`${filled.skippedCapacityCount} 个因容量上限未加入`);
          return {
            ok: true,
            notice: parts.join(' · '),
            scrollToSlotIndex: filled.addedSlots[0],
            layoutRevision: filled.settings.layoutRevision,
          };
        }

        case 'set-grid': {
          const grid = sanitizeStageGridSize({ rows: cmd.rows, cols: cmd.cols });
          const next = commitSettingsSync((prev) => ({
            ...prev,
            stageMultiscreen: {
              ...sanitizeStageMultiscreenSettings(prev.stageMultiscreen),
              grid,
              multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
            },
            layoutRevision: bumpLayoutRevision(prev),
          }));
          return { ok: true, layoutRevision: next.layoutRevision };
        }

        case 'set-decode-cap': {
          const cap = sanitizeStageDecodeCap(cmd.cap);
          commitSettingsSync((prev) => ({
            ...prev,
            stageMultiscreen: {
              ...sanitizeStageMultiscreenSettings(prev.stageMultiscreen),
              decodeCap: cap,
              multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
            },
          }));
          return { ok: true };
        }

        case 'set-dock-quality': {
          const preferredQuality = sanitizeStageQualityModeOptional(cmd.quality);
          commitSettingsSync((prev) => {
            const base = sanitizeStageMultiscreenSettings(prev.stageMultiscreen);
            const nextMs = {
              ...base,
              multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
            };
            if (preferredQuality === undefined) delete nextMs.preferredQuality;
            else nextMs.preferredQuality = preferredQuality;
            return { ...prev, stageMultiscreen: nextMs };
          });
          return { ok: true };
        }

        case 'disable-multiscreen': {
          commitSettingsSync((prev) => ({
            ...prev,
            stageMultiscreen: {
              ...sanitizeStageMultiscreenSettings(prev.stageMultiscreen),
              enabled: false,
              multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
            },
          }), true);
          return { ok: true };
        }
      }
    },
    [
      allVisiblePausedRef,
      channelsRef,
      commitSettingsSync,
      liveStatusesRef,
      openChannelAtDockPosition,
      paneNavigation,
      setActiveSlotIndex,
      setMaximizedSlotIndex,
      setPausedSlots,
      setSlotReloadTicks,
      settingsRef,
      stageDockOrderRef,
    ]
  );

  // Subscribe to Main Process StageDock events
  useEffect(() => {
    const api = window.livehub?.stageMultiscreen;
    if (!api) return;

    void api.getWindowState().then(setDockWindowState).catch(() => {});

    const unsubState = api.onDockWindowStateChanged((info) => {
      setDockWindowState(info);
    });
    const unsubClosed = api.onUserClosedDock(() => {
      commitSettingsSync((prev) => {
        if (!prev.stageMultiscreen?.enabled) return prev;
        return {
          ...prev,
          stageMultiscreen: {
            ...sanitizeStageMultiscreenSettings(prev.stageMultiscreen),
            enabled: false,
            multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
          },
        };
      }, true);
      handlersRef.current.showNotice('已收回副屏导播窗，所有画面已无损保留在单窗导播台');
    });
    const unsubPrefs = api.onDockWindowPrefsChanged((prefs) => {
      commitSettingsSync((prev) => {
        const cur = sanitizeStageMultiscreenSettings(prev.stageMultiscreen);
        if (sameWindowPrefs(cur.window, prefs)) return prev;
        return {
          ...prev,
          stageMultiscreen: {
            ...cur,
            window: prefs,
            multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
          },
        };
      });
    });
    const unsubCrash = api.onDockCrashFallback(({ willAutoRecover }) => {
      handlersRef.current.showNotice(
        willAutoRecover
          ? '副屏导播窗异常中断，已自动释放资源并正在恢复…'
          : '副屏导播窗多次异常中断，已回退到单窗导播台（可随时重新开启）'
      );
    });
    const unsubCommand = api.onDockCommand((rawEnvelope) => {
      if (!isValidStageCommandEnvelope(rawEnvelope)) return;
      commandQueueRef.current = commandQueueRef.current.then(async () => {
        const result = executeDockCommand(rawEnvelope);
        await api.sendCommandResult(rawEnvelope.commandId, result).catch(() => {});
      });
    });

    return () => {
      unsubState();
      unsubClosed();
      unsubPrefs();
      unsubCrash();
      unsubCommand();
    };
  }, [commitSettingsSync, executeDockCommand]);

  const toggleStageMultiscreen = useCallback(() => {
    const nextEnabled = !Boolean(settingsRef.current.stageMultiscreen?.enabled);
    commitSettingsSync(
      (prev) => ({
        ...prev,
        stageMultiscreen: {
          ...sanitizeStageMultiscreenSettings(prev.stageMultiscreen),
          enabled: nextEnabled,
          multiscreenRevision: bumpStageMultiscreenRevision(prev.stageMultiscreen),
        },
      }),
      true
    );
    if (nextEnabled) {
      handlersRef.current.showNotice('已开启导播台多屏协作');
    } else {
      handlersRef.current.showNotice('已收回至单窗导播台');
    }
  }, [commitSettingsSync, settingsRef]);

  const focusStageDock = useCallback(() => {
    void window.livehub?.stageMultiscreen?.focusDock().catch(() => {});
  }, []);

  const appendChannelToStageDock = useCallback(
    (channel: Channel) => {
      const current = settingsRef.current;
      if (current.layout !== 'stage') return;
      const res = executeDockCommand({
        sessionId: sessionIdRef.current,
        commandId: `local-append-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        expectedLayoutRevision: current.layoutRevision ?? 0,
        command: { type: 'append-channel', channelId: channel.id },
      });
      if (res.notice) handlersRef.current.showNotice(res.notice);
      else if (!res.ok && res.error) handlersRef.current.showNotice(res.error);
      else handlersRef.current.showNotice(`已将「${channel.name}」加入副屏`);
    },
    [executeDockCommand, settingsRef]
  );

  const startCrossWindowDrag = useCallback((channel: Channel, dragId: string) => {
    void window.livehub?.stageMultiscreen
      ?.startCrossWindowDrag({
        dragId,
        channelId: channel.id,
        displayName: channel.name,
        platform: channel.platform,
        sourceSessionId: sessionIdRef.current,
      })
      .catch(() => {});
  }, []);

  const endCrossWindowDrag = useCallback((dragId?: string) => {
    void window.livehub?.stageMultiscreen?.endCrossWindowDrag(dragId).catch(() => {});
  }, []);

  const cancelCrossWindowDrag = useCallback((dragId?: string) => {
    void window.livehub?.stageMultiscreen?.cancelCrossWindowDrag(dragId).catch(() => {});
  }, []);

  return {
    sessionId: sessionIdRef.current,
    stageMultiscreenEnabled: multiscreenEnabled,
    stageMultiscreenActive,
    dockHoldingLeases,
    dockWindowState,
    msSettings,
    toggleStageMultiscreen,
    focusStageDock,
    appendChannelToStageDock,
    startCrossWindowDrag,
    endCrossWindowDrag,
    cancelCrossWindowDrag,
  };
}

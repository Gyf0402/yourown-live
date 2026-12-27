import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Plus } from 'lucide-react';
import {
  type CustomContainerSize,
  type CustomDividerGeometry,
  type CustomLeafGeometry,
  computeCustomLayoutGeometry,
  formatLinearCoord,
  sanitizeCustomLayout,
  updateCustomSplitRatio,
} from '../../shared/custom-layout';
import {
  type ActiveDragPayload,
  type DropContext,
  type DropPlan,
  type DropTarget,
  resolveDropPlan,
} from '../../shared/layout-drop';
import { detectPlatformFromUrl, isLivePlatform } from '../../shared/platforms';
import {
  resolveMiniAudioState,
  resolveMiniPaneState,
  type MiniAudioOverride,
} from '../../shared/mini-window';
import {
  DEFAULT_STAGE_ROW_RATIO,
  MAX_DESKTOP_PANE_SLOTS,
  MIN_STAGE_DOCK_SLOTS,
  clampStageRowRatio,
  getRenderSlotOrder,
  getVisualSlotOrder,
  type LivePaneUrlSnapshot,
} from '../../shared/stage-layout';
import { resolveEffectiveStageDockPlaybackPrefs } from '../../shared/stage-dock-settings';
import {
  computeStagePreviewPlan,
  type StagePreviewSlotMeta,
} from '../../shared/stage-preview-plan';
import { isDirectStreamTargetEligible } from '../../shared/playback-target';
import type {
  AppSettings,
  AuthStatusMap,
  Channel,
  ChannelPlatform,
  ChannelQuickOption,
  DanmakuArea,
  DanmakuMode,
  DirectStreamResult,
  LiveRoomStatus,
  PaneSlot,
  PaneViewMode,
  PlatformId,
  SplitRatios,
} from '../../shared/types';
import { LivePane, type BookmarkFromPane, type PaneRoomBinding } from './LivePane';
import { StageStatusCard } from './StageStatusCard';
import type { MiniSwitchablePaneItem } from './MiniWindowControls';
import type { RoomPlaybackDelayUpdate } from '../../shared/room-playback-delay';

interface SplitGridProps {
  settings: AppSettings;
  channels: ReadonlyArray<Channel>;
  stageMainSlotIndex: number;
  stageDockOrder: ReadonlyArray<number>;
  stageMultiscreenActive?: boolean;
  stageDockHoldingLeases?: boolean;
  stageLeaseRecoveryEpoch?: number;
  stageSessionId?: string;
  liveStatuses?: Readonly<Record<string, LiveRoomStatus>>;
  onPromoteStageMain: (slotIndex: number) => void;
  bossHidden: boolean;
  windowHidden: boolean;
  authStatus: AuthStatusMap;
  reloadEpochs: Record<PlatformId, number>;
  slotReloadTicks: Readonly<Record<number, number>>;
  volumeSyncSeqs: Readonly<Record<number, number>>;
  channelOptions: ReadonlyArray<ChannelQuickOption>;
  activeSlotIndex: number;
  maximizedSlotIndex: number | null;
  fullscreenSlotIndex: number | null;
  miniSlotIndex: number | null;
  miniAlwaysOnTop: boolean;
  miniAudioOverride: MiniAudioOverride | null;
  onEnterMiniMode: (slotIndex: number) => void;
  onExitMiniMode: () => void;
  onToggleMiniAlwaysOnTop: () => void;
  onSwitchMiniSlot: (slotIndex: number) => void;
  onMiniToggleMute: () => void;
  onMiniChangeVolume: (volume: number) => void;
  webviewPreloadPath: string;
  onSelectPane: (slotIndex: number) => void;
  onToggleMaximize: (slotIndex: number) => void;
  onToggleFullscreen: (slotIndex: number) => void;
  onWebviewHtmlFullscreenChange: (slotIndex: number, entering: boolean) => void;
  onDetectedCategory: (binding: PaneRoomBinding, result: DirectStreamResult) => void;
  onBookmarkFromPane: BookmarkFromPane;
  getPaneNavigationGeneration: (slotIndex: number) => number;
  registerPaneLiveSnapshotReader?: (
    slotIndex: number,
    reader: () => LivePaneUrlSnapshot | null
  ) => () => void;
  getPaneLiveSnapshots?: (slots?: ReadonlyArray<number>) => Partial<Record<number, LivePaneUrlSnapshot>>;
  onChangeSplitRatios: (ratios: SplitRatios) => void;
  onUpdateCustomSplitRatio?: (splitId: string, ratio: number) => void;
  onResetCustomSplitRatio?: (splitId: string) => void;
  onContainerSizeChange?: (size: CustomContainerSize | null) => void;
  activeDrag?: ActiveDragPayload | null;
  onPaneDragStart?: (slotIndex: number) => void;
  onPaneDragEnd?: () => void;
  onCommitDrop?: (target: DropTarget) => void;
  onRemovePane?: (slotIndex: number) => void;
  flashSlotIndex?: number | null;
  stageScrollToSlot?: { slotIndex: number; seq: number } | null;
  onLoadUrlInPane: (
    slotIndex: number,
    url: string,
    title?: string,
    channelId?: string | null,
    explicitPlatform?: ChannelPlatform | null,
    modeOverride?: PaneViewMode
  ) => void;
  onLoadChannelInPane: (slotIndex: number, channel: Channel) => void;
  onSelectChannelId: (slotIndex: number, channelId: string) => void;
  onToggleMute: (slotIndex: number) => void;
  onToggleSolo: (slotIndex: number) => void;
  onToggleMode: (slotIndex: number, mode: PaneViewMode) => void;
  pausedSlots?: ReadonlySet<number>;
  onSlotPausedChange?: (slotIndex: number, paused: boolean) => void;
  onUpdateTitle: (slotIndex: number, title: string) => void;
  onChangeRoomPlaybackDelay: (update: RoomPlaybackDelayUpdate) => void;
  onUpdatePanePrefs: (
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
  ) => void;
  onClearPane: (slotIndex: number) => void;
  onSwapPanes: (fromSlot: number, toSlot: number) => void;
  onLoginPlatform: (platform: PlatformId) => void;
  onChangeDanmakuArea: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity: (opacity: number) => void;
  onChangeDanmakuFontSize: (size: number) => void;
  onChangeDanmakuSpeed: (speed: number) => void;
  onChangeDanmakuMode: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat: (show: boolean) => void;
  castTargetSlotIndex?: number | null;
  castSuspendedSlotIndex?: number | null;
  castActive?: boolean;
  castTvDeviceLabel?: string;
  castTvMetricsText?: string;
  onOpenCastModal?: () => void;
  onResumeLocalFromCast?: () => void;
  onStopAllCasting?: () => void;
}

interface PreviewOverlayState {
  plan: DropPlan;
  rect: { left: number; top: number; width: number; height: number } | null;
}

interface ActiveCustomDividerDrag {
  splitId: string;
  direction: 'horizontal' | 'vertical';
  parentStartPx: number;
  availableSpanPx: number;
  minRatio: number;
  maxRatio: number;
  ratio: number;
  originPx: number;
}

function getLayoutClassName(layout: AppSettings['layout']): string {
  if (layout === '1+2') return 'layout-1plus2';
  return `layout-${layout}`;
}

function getRowDividerTop(ratio: number, stageTrackInset: number | null): string {
  const offset = stageTrackInset === null ? 4 : (ratio / 100) * stageTrackInset;
  return `calc(${ratio}% - ${offset}px)`;
}

function getStageTrackInset(grid: HTMLDivElement): number {
  const rowGap = parseFloat(getComputedStyle(grid).rowGap) || 0;
  return grid.offsetHeight - grid.clientHeight + rowGap;
}

function leafToStyle(leaf: CustomLeafGeometry): CSSProperties {
  return {
    position: 'absolute',
    left: formatLinearCoord(leaf.left),
    top: formatLinearCoord(leaf.top),
    width: formatLinearCoord(leaf.width),
    height: formatLinearCoord(leaf.height),
  };
}

function dividerToStyle(div: CustomDividerGeometry): CSSProperties {
  return {
    left: formatLinearCoord(div.left),
    top: formatLinearCoord(div.top),
    width: formatLinearCoord(div.width),
    height: formatLinearCoord(div.height),
  };
}

function computePreviewRect(
  stageEl: HTMLElement,
  gridEl: HTMLDivElement,
  plan: DropPlan,
  fallbackTargetEl: HTMLElement | null
): { left: number; top: number; width: number; height: number } | null {
  const stageRect = stageEl.getBoundingClientRect();
  const slotEl =
    plan.action === 'focus-existing' && plan.highlightSlotIndex !== undefined
      ? gridEl.querySelector<HTMLElement>(`.pane-wrapper[data-pane-slot="${plan.highlightSlotIndex}"]`)
      : fallbackTargetEl;
  if (!slotEl) return null;
  const r = slotEl.getBoundingClientRect();
  const left = r.left - stageRect.left;
  const top = r.top - stageRect.top;
  const w = r.width;
  const h = r.height;
  if (w <= 0 || h <= 0) return null;

  if (plan.action === 'focus-existing' || plan.previewEdge === 'center' || !plan.previewEdge) {
    return { left, top, width: w, height: h };
  }
  switch (plan.previewEdge) {
    case 'left':
      return { left, top, width: Math.max(40, w * 0.5), height: h };
    case 'right':
      return { left: left + w * 0.5, top, width: Math.max(40, w * 0.5), height: h };
    case 'top':
      return { left, top, width: w, height: Math.max(40, h * 0.5) };
    case 'bottom':
      return { left, top: top + h * 0.5, width: w, height: Math.max(40, h * 0.5) };
  }
}

export function SplitGrid({
  settings,
  channels,
  stageMainSlotIndex,
  stageDockOrder,
  stageMultiscreenActive = false,
  stageDockHoldingLeases = false,
  stageLeaseRecoveryEpoch = 0,
  stageSessionId,
  liveStatuses,
  onPromoteStageMain,
  bossHidden,
  windowHidden,
  authStatus,
  reloadEpochs,
  slotReloadTicks,
  volumeSyncSeqs,
  channelOptions,
  activeSlotIndex,
  maximizedSlotIndex,
  fullscreenSlotIndex,
  miniSlotIndex,
  miniAlwaysOnTop,
  miniAudioOverride,
  onEnterMiniMode,
  onExitMiniMode,
  onToggleMiniAlwaysOnTop,
  onSwitchMiniSlot,
  onMiniToggleMute,
  onMiniChangeVolume,
  webviewPreloadPath,
  onSelectPane,
  onToggleMaximize,
  onToggleFullscreen,
  onWebviewHtmlFullscreenChange,
  onDetectedCategory,
  onBookmarkFromPane,
  getPaneNavigationGeneration,
  registerPaneLiveSnapshotReader,
  getPaneLiveSnapshots,
  onChangeSplitRatios,
  onUpdateCustomSplitRatio,
  onResetCustomSplitRatio,
  onContainerSizeChange,
  activeDrag = null,
  onPaneDragStart,
  onPaneDragEnd,
  onCommitDrop,
  onRemovePane,
  flashSlotIndex = null,
  stageScrollToSlot = null,
  onLoadUrlInPane,
  onLoadChannelInPane,
  onSelectChannelId,
  onToggleMute,
  onToggleSolo,
  onToggleMode,
  pausedSlots,
  onSlotPausedChange,
  onUpdateTitle,
  onUpdatePanePrefs,
  onChangeRoomPlaybackDelay,
  onClearPane,
  onSwapPanes,
  onLoginPlatform,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  castTargetSlotIndex = null,
  castSuspendedSlotIndex = null,
  castActive = false,
  castTvDeviceLabel,
  castTvMetricsText,
  onOpenCastModal,
  onResumeLocalFromCast,
  onStopAllCasting,
}: SplitGridProps) {
  const stageRef = useRef<HTMLElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const colDividerRef = useRef<HTMLDivElement | null>(null);
  const rowDividerRef = useRef<HTMLDivElement | null>(null);
  const [draggingAxis, setDraggingAxis] = useState<'col' | 'row' | null>(null);
  const [customDividerDrag, setCustomDividerDrag] = useState<ActiveCustomDividerDrag | null>(null);
  const [stageTrackInset, setStageTrackInset] = useState(0);
  const [containerSize, setContainerSize] = useState<CustomContainerSize | null>(null);
  const [dropPreview, setDropPreview] = useState<PreviewOverlayState | null>(null);
  const [appendZoneHot, setAppendZoneHot] = useState(false);
  const [visibleDockSlots, setVisibleDockSlots] = useState<number[]>([]);
  const [singleManualPreviews, setSingleManualPreviews] = useState<number[]>([]);
  const singleLruRef = useRef<Record<number, number>>({});
  const singlePrevLiveRef = useRef<number[]>([]);
  const autoScrollRef = useRef<{ rafId: number | null; speed: number }>({ rafId: null, speed: 0 });
  const customDragRatioRef = useRef<number>(0.5);
  const customDragDirtyRef = useRef(false);
  const containerSizeRef = useRef<CustomContainerSize | null>(containerSize);
  containerSizeRef.current = containerSize;
  const onUpdateCustomSplitRatioRef = useRef(onUpdateCustomSplitRatio);
  onUpdateCustomSplitRatioRef.current = onUpdateCustomSplitRatio;

  const isStageLayout = settings.layout === 'stage';
  const isCustomLayout = settings.layout === 'custom';
  const validCustomTree = useMemo(
    () => (isCustomLayout ? sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS) : null),
    [isCustomLayout, settings.customLayout]
  );
  const validCustomTreeRef = useRef(validCustomTree);
  validCustomTreeRef.current = validCustomTree;

  const visualOrder = useMemo(
    () => getVisualSlotOrder(settings, stageDockOrder),
    [settings, stageDockOrder]
  );
  const renderOrder = useMemo(
    () => getRenderSlotOrder(settings, stageDockOrder),
    [settings, stageDockOrder]
  );
  const visualIndexMap = useMemo(() => {
    const map = new Map<number, number>();
    visualOrder.forEach((slot, idx) => map.set(slot, idx));
    return map;
  }, [visualOrder]);

  const visibleCount = visualOrder.length;
  const dockCount = Math.max(MIN_STAGE_DOCK_SLOTS, stageDockOrder.length);
  const visiblePanes = useMemo(
    () =>
      renderOrder
        .map((slot) => settings.panes[slot])
        .filter((pane): pane is PaneSlot => Boolean(pane)),
    [renderOrder, settings.panes]
  );

  const isMiniActive = miniSlotIndex !== null;
  const isFullscreenActive = fullscreenSlotIndex !== null && visualIndexMap.has(fullscreenSlotIndex);
  const effectiveMaxSlot =
    !isMiniActive &&
    !isFullscreenActive &&
    maximizedSlotIndex !== null &&
    visualIndexMap.has(maximizedSlotIndex)
      ? maximizedSlotIndex
      : null;
  // Decouple multiscreen ownership from fullscreen/maximize so entering fullscreen on Main NEVER
  // mounts 81 background dock LivePanes or bypasses main playback leases!
  const isMultiscreenMainOnly =
    isStageLayout &&
    stageMultiscreenActive &&
    !isMiniActive;

  // Single-window fallback decode budget protection: stays active across normal, maximized,
  // fullscreen, and Mini modes whenever > decodeCap dock slots exist, preventing 82-pane avalanche!
  const singleWindowDecodeCap = useMemo(
    () => resolveEffectiveStageDockPlaybackPrefs(settings).decodeCap,
    [settings]
  );
  const singleWindowBudgetActive =
    isStageLayout &&
    !isMultiscreenMainOnly &&
    !(stageMultiscreenActive && isMiniActive) &&
    singleWindowDecodeCap !== 'unlimited' &&
    stageDockOrder.length > singleWindowDecodeCap;

  useEffect(() => {
    if (!singleWindowBudgetActive) {
      setVisibleDockSlots([]);
      setSingleManualPreviews([]);
      singlePrevLiveRef.current = [];
      return;
    }
    const grid = gridRef.current;
    if (!grid || typeof IntersectionObserver === 'undefined') return;
    const visSet = new Set<number>();
    const io = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const slot = Number((entry.target as HTMLElement).dataset.paneSlot);
          if (!Number.isInteger(slot)) continue;
          if (entry.isIntersecting) {
            if (!visSet.has(slot)) {
              visSet.add(slot);
              changed = true;
            }
          } else if (visSet.delete(slot)) {
            changed = true;
          }
        }
        if (changed) {
          setVisibleDockSlots([...visSet]);
        }
      },
      { root: grid, rootMargin: '0px 180px 0px 180px', threshold: 0.05 }
    );
    const nodes = grid.querySelectorAll<HTMLElement>('.pane-wrapper.is-stage-dock[data-pane-slot]');
    nodes.forEach((n) => io.observe(n));
    return () => io.disconnect();
  }, [singleWindowBudgetActive, stageDockOrder]);

  const singleWindowCardSlotSet = useMemo(() => {
    if (!singleWindowBudgetActive) return null;
    const metaMap = new Map<number, StagePreviewSlotMeta>();
    for (const slot of stageDockOrder) {
      const pane = settings.panes[slot];
      const occupied = Boolean(pane?.url);
      const directPlayable = Boolean(
        pane &&
          occupied &&
          castSuspendedSlotIndex !== slot &&
          !(pausedSlots?.has(slot)) &&
          isDirectStreamTargetEligible({
            url: pane.url,
            platform: pane.platform,
            mode: pane.mode,
          })
      );
      metaMap.set(slot, { slotIndex: slot, occupied, directPlayable });
    }
    const plan = computeStagePreviewPlan({
      dockOrder: stageDockOrder,
      pageSize: stageDockOrder.length,
      pageIndex: 0,
      decodeCap: singleWindowDecodeCap,
      slots: metaMap,
      visibleSlotsOverride: visibleDockSlots.length > 0 ? visibleDockSlots : undefined,
      previousLiveSlots: singlePrevLiveRef.current,
      manualPreviewSlots: singleManualPreviews,
      lruTimestamps: singleLruRef.current,
    });
    singlePrevLiveRef.current = plan.liveSlots;
    const cardSet = new Set(plan.cardSlots);
    // Never replace the actively focused fullscreen / maximized / mini target slot with a status card
    if (fullscreenSlotIndex !== null) cardSet.delete(fullscreenSlotIndex);
    if (effectiveMaxSlot !== null) cardSet.delete(effectiveMaxSlot);
    if (miniSlotIndex !== null) cardSet.delete(miniSlotIndex);
    return cardSet;
  }, [
    singleWindowBudgetActive,
    stageDockOrder,
    settings.panes,
    castSuspendedSlotIndex,
    pausedSlots,
    singleWindowDecodeCap,
    visibleDockSlots,
    singleManualPreviews,
    fullscreenSlotIndex,
    effectiveMaxSlot,
    miniSlotIndex,
  ]);

  const handleRequestSingleWindowPreview = useCallback((slotIndex: number) => {
    singleLruRef.current[slotIndex] = Date.now();
    setSingleManualPreviews((prev) => [slotIndex, ...prev.filter((s) => s !== slotIndex)].slice(0, 25));
  }, []);

  const displayedPanes = useMemo(() => {
    if (isMultiscreenMainOnly) {
      const mainPane = settings.panes[stageMainSlotIndex];
      return mainPane ? [mainPane] : visiblePanes.slice(0, 1);
    }
    // Entering Mini from multiscreen mounts ONLY the mini target slot (never 81 background dock panes)
    if (stageMultiscreenActive && isMiniActive && miniSlotIndex !== null) {
      const miniPane = settings.panes[miniSlotIndex];
      return miniPane ? [miniPane] : visiblePanes.slice(0, 1);
    }
    return visiblePanes;
  }, [isMultiscreenMainOnly, stageMultiscreenActive, isMiniActive, miniSlotIndex, settings.panes, stageMainSlotIndex, visiblePanes]);

  const canMaximize = visibleCount > 1 && !isMultiscreenMainOnly;
  const isCustomPositioned = isCustomLayout && Boolean(validCustomTree) && effectiveMaxSlot === null && !isMiniActive && !isFullscreenActive;

  const customGeometry = useMemo(
    () => (isCustomPositioned && validCustomTree ? computeCustomLayoutGeometry(validCustomTree, containerSize) : null),
    [isCustomPositioned, validCustomTree, containerSize]
  );
  const customLeafMap = useMemo(() => {
    const map = new Map<number, CustomLeafGeometry>();
    customGeometry?.leaves.forEach((leaf) => map.set(leaf.slotIndex, leaf));
    return map;
  }, [customGeometry]);

  const miniSwitchablePanes = useMemo<ReadonlyArray<MiniSwitchablePaneItem>>(() => {
    if (!isMiniActive) return [];
    return visualOrder
      .map((slot) => settings.panes[slot])
      .filter((p): p is PaneSlot => Boolean(p?.url) && castSuspendedSlotIndex !== p.slotIndex)
      .map((p) => ({
        slotIndex: p.slotIndex,
        title: p.title,
        platform: p.platform,
      }));
  }, [isMiniActive, visualOrder, settings.panes, castSuspendedSlotIndex]);

  const colRatio = Math.max(20, Math.min(80, settings.splitRatios?.col ?? (settings.layout === '1+2' ? 64 : 50)));
  const rowRatio = isStageLayout
    ? clampStageRowRatio(settings.splitRatios?.row)
    : Math.max(20, Math.min(80, settings.splitRatios?.row ?? 50));

  const ratiosRef = useRef({ col: colRatio, row: rowRatio });
  if (!draggingAxis) {
    ratiosRef.current = { col: colRatio, row: rowRatio };
  }

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRef.current.rafId !== null) {
      window.cancelAnimationFrame(autoScrollRef.current.rafId);
      autoScrollRef.current.rafId = null;
    }
    autoScrollRef.current.speed = 0;
  }, []);

  const updateAutoScroll = useCallback((clientX: number) => {
    const grid = gridRef.current;
    if (!grid || !isStageLayout || grid.scrollWidth <= grid.clientWidth) {
      stopAutoScroll();
      return;
    }
    const rect = grid.getBoundingClientRect();
    const edgePx = 64;
    let speed = 0;
    if (clientX < rect.left + edgePx) {
      const intensity = Math.max(0, Math.min(1, (rect.left + edgePx - clientX) / edgePx));
      speed = -Math.round(4 + intensity * 12);
    } else if (clientX > rect.right - edgePx) {
      const intensity = Math.max(0, Math.min(1, (clientX - (rect.right - edgePx)) / edgePx));
      speed = Math.round(4 + intensity * 12);
    }
    if (speed === 0) {
      stopAutoScroll();
      return;
    }
    autoScrollRef.current.speed = speed;
    if (autoScrollRef.current.rafId === null) {
      const tick = () => {
        const cur = gridRef.current;
        if (!cur || autoScrollRef.current.speed === 0) {
          autoScrollRef.current.rafId = null;
          return;
        }
        cur.scrollLeft += autoScrollRef.current.speed;
        autoScrollRef.current.rafId = window.requestAnimationFrame(tick);
      };
      autoScrollRef.current.rafId = window.requestAnimationFrame(tick);
    }
  }, [isStageLayout, stopAutoScroll]);

  // Clear drag preview & auto-scroll whenever active drag terminates
  useEffect(() => {
    if (!activeDrag) {
      setDropPreview(null);
      setAppendZoneHot(false);
      stopAutoScroll();
    }
  }, [activeDrag, stopAutoScroll]);

  useEffect(() => () => stopAutoScroll(), [stopAutoScroll]);

  // Observe grid dimensions for BSP custom geometry & split feasibility checks
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const measure = () => {
      const next: CustomContainerSize = {
        width: grid.clientWidth,
        height: grid.clientHeight,
      };
      setContainerSize((prev) =>
        prev && prev.width === next.width && prev.height === next.height ? prev : next
      );
      onContainerSizeChange?.(next.width > 0 && next.height > 0 ? next : null);
      if (isStageLayout && effectiveMaxSlot === null) {
        setStageTrackInset(getStageTrackInset(grid));
      }
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(grid);
    return () => observer.disconnect();
  }, [isStageLayout, effectiveMaxSlot, onContainerSizeChange]);

  // Scroll newly added/reordered/focused stage dock pane into view
  useEffect(() => {
    if (!stageScrollToSlot || !isStageLayout || !gridRef.current) return;
    const el = gridRef.current.querySelector<HTMLElement>(
      `.pane-wrapper[data-pane-slot="${stageScrollToSlot.slotIndex}"]`
    );
    el?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }, [stageScrollToSlot, isStageLayout]);

  // Cancel any in-progress divider drag cleanly when switching layouts or entering overlays
  useEffect(() => {
    setDraggingAxis(null);
    setCustomDividerDrag(null);
  }, [settings.layout, effectiveMaxSlot, isMiniActive, isFullscreenActive]);

  // Drive fixed-layout grid tracks & divider handles directly via rAF during drag
  useEffect(() => {
    if (!draggingAxis) return;
    const grid = gridRef.current;
    if (!grid) return;

    const rect = grid.getBoundingClientRect();
    const trackInset = isStageLayout ? getStageTrackInset(grid) : null;
    const rowTrackHeight = rect.height - (trackInset ?? 0);
    let rafId: number | null = null;
    let dirty = false;

    const applyDomPreview = () => {
      rafId = null;
      const { col, row } = ratiosRef.current;
      if (settings.layout === '1x2' || settings.layout === '1+2' || settings.layout === '2x2') {
        grid.style.gridTemplateColumns = `${col}fr ${100 - col}fr`;
      }
      if (isStageLayout || settings.layout === '2x1' || settings.layout === '1+2' || settings.layout === '2x2') {
        grid.style.gridTemplateRows = `${row}fr ${100 - row}fr`;
      }
      if (colDividerRef.current) {
        colDividerRef.current.style.left = `calc(${col}% - 4px)`;
      }
      if (rowDividerRef.current) {
        rowDividerRef.current.style.top = getRowDividerTop(row, trackInset);
        if (settings.layout === '1+2') {
          rowDividerRef.current.style.left = `calc(${col}% + 4px)`;
        }
      }
    };

    const handleMove = (e: MouseEvent) => {
      if (draggingAxis === 'col' && rect.width > 0) {
        const pct = ((e.clientX - rect.left) / rect.width) * 100;
        const clamped = Math.max(20, Math.min(80, Math.round(pct * 10) / 10));
        if (clamped !== ratiosRef.current.col) {
          ratiosRef.current = { ...ratiosRef.current, col: clamped };
          dirty = true;
        }
      } else if (draggingAxis === 'row' && rowTrackHeight > 0) {
        const offset = e.clientY - rect.top - (isStageLayout ? 4 : 0);
        const pct = Math.round((offset / rowTrackHeight) * 1000) / 10;
        const clamped = isStageLayout ? clampStageRowRatio(pct) : Math.max(20, Math.min(80, pct));
        if (clamped !== ratiosRef.current.row) {
          ratiosRef.current = { ...ratiosRef.current, row: clamped };
          dirty = true;
        }
      }
      if (dirty && rafId === null) {
        rafId = window.requestAnimationFrame(applyDomPreview);
      }
    };

    const handleUp = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        applyDomPreview();
      }
      setDraggingAxis(null);
      if (dirty) {
        dirty = false;
        onChangeSplitRatios({ ...ratiosRef.current });
      }
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    window.addEventListener('blur', handleUp);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
      window.removeEventListener('blur', handleUp);
    };
  }, [draggingAxis, isStageLayout, settings.layout, onChangeSplitRatios]);

  // Drive custom BSP divider dragging directly on DOM via rAF, committing once on mouseup
  useEffect(() => {
    if (!customDividerDrag) return;
    const grid = gridRef.current;
    if (!grid) return;

    const drag = customDividerDrag;
    customDragRatioRef.current = drag.ratio;
    let rafId: number | null = null;
    let committed = false;

    const applyTreeGeometryToDom = (tree: typeof validCustomTreeRef.current) => {
      if (!tree) return;
      const geom = computeCustomLayoutGeometry(tree, containerSizeRef.current);
      for (const leaf of geom.leaves) {
        const el = grid.querySelector<HTMLElement>(`.pane-wrapper[data-custom-leaf-id="${CSS.escape(leaf.nodeId)}"]`);
        if (!el) continue;
        el.style.left = formatLinearCoord(leaf.left);
        el.style.top = formatLinearCoord(leaf.top);
        el.style.width = formatLinearCoord(leaf.width);
        el.style.height = formatLinearCoord(leaf.height);
      }
      for (const div of geom.dividers) {
        const el = grid.querySelector<HTMLElement>(`.split-divider-custom[data-custom-split-id="${CSS.escape(div.splitId)}"]`);
        if (!el) continue;
        el.style.left = formatLinearCoord(div.left);
        el.style.top = formatLinearCoord(div.top);
        el.style.width = formatLinearCoord(div.width);
        el.style.height = formatLinearCoord(div.height);
      }
    };

    const applyPreview = () => {
      rafId = null;
      const tree = validCustomTreeRef.current;
      if (!tree) return;
      const tempTree = updateCustomSplitRatio(
        tree,
        drag.splitId,
        customDragRatioRef.current,
        containerSizeRef.current
      );
      applyTreeGeometryToDom(tempTree);
    };

    const handleMove = (e: MouseEvent) => {
      const tree = validCustomTreeRef.current;
      if (!tree) return;
      const rect = grid.getBoundingClientRect();
      const liveSize =
        containerSizeRef.current ??
        (rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : null);
      const liveGeom = liveSize ? computeCustomLayoutGeometry(tree, liveSize) : null;
      const liveDiv = liveGeom?.dividers.find((d) => d.splitId === drag.splitId);
      const availableSpanPx =
        liveDiv && liveDiv.availableSpanPx > 0 ? liveDiv.availableSpanPx : drag.availableSpanPx;
      if (availableSpanPx <= 0) return;
      const parentStartPx =
        liveDiv && liveDiv.availableSpanPx > 0 ? liveDiv.parentStartPx : drag.parentStartPx;
      const minRatio = liveDiv ? liveDiv.minRatio : drag.minRatio;
      const maxRatio = liveDiv ? liveDiv.maxRatio : drag.maxRatio;
      const originPx =
        rect.width > 0 || rect.height > 0
          ? (drag.direction === 'horizontal' ? rect.left : rect.top)
          : drag.originPx;

      const coord = drag.direction === 'horizontal' ? e.clientX : e.clientY;
      const raw = (coord - originPx - parentStartPx - 4) / availableSpanPx;
      const clamped = Math.max(minRatio, Math.min(maxRatio, Math.round(raw * 10000) / 10000));
      if (Math.abs(clamped - customDragRatioRef.current) > 0.0001) {
        customDragRatioRef.current = clamped;
        customDragDirtyRef.current = true;
        if (rafId === null) rafId = window.requestAnimationFrame(applyPreview);
      }
    };

    const handleUp = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        applyPreview();
      }
      committed = true;
      const finalRatio = customDragRatioRef.current;
      const wasDirty = customDragDirtyRef.current;
      customDragDirtyRef.current = false;
      setCustomDividerDrag(null);
      if (wasDirty) {
        onUpdateCustomSplitRatioRef.current?.(drag.splitId, finalRatio);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      committed = true;
      customDragDirtyRef.current = false;
      applyTreeGeometryToDom(validCustomTreeRef.current);
      setCustomDividerDrag(null);
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    window.addEventListener('blur', handleUp);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
      window.removeEventListener('blur', handleUp);
      window.removeEventListener('keydown', handleKeyDown);
      if (!committed && customDragDirtyRef.current) {
        customDragDirtyRef.current = false;
        applyTreeGeometryToDom(validCustomTreeRef.current);
      }
    };
  }, [customDividerDrag]);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || !isStageLayout || effectiveMaxSlot !== null) return;

    const handleWheel = (e: WheelEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.pane-wrapper.is-stage-dock')) return;
      if (grid.scrollWidth > grid.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        grid.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    };

    grid.addEventListener('wheel', handleWheel, { passive: false });
    return () => grid.removeEventListener('wheel', handleWheel);
  }, [isStageLayout, effectiveMaxSlot]);

  const buildDropContext = useCallback((): DropContext => ({
    settings,
    channels,
    stageDockOrder,
    slotLiveSnapshots: getPaneLiveSnapshots?.(visualOrder),
    containerSize,
    maximizedSlotIndex: effectiveMaxSlot,
    fullscreenSlotIndex: isFullscreenActive ? fullscreenSlotIndex : null,
    miniActive: isMiniActive,
    castActive,
    castTargetSlotIndex,
  }), [
    settings,
    channels,
    stageDockOrder,
    getPaneLiveSnapshots,
    visualOrder,
    containerSize,
    effectiveMaxSlot,
    isFullscreenActive,
    fullscreenSlotIndex,
    isMiniActive,
    castActive,
    castTargetSlotIndex,
  ]);

  const resolveTargetFromPointer = useCallback((e: React.DragEvent): {
    target: DropTarget;
    paneEl: HTMLElement;
  } | null => {
    const targetNode = e.target;
    if (!(targetNode instanceof Element)) return null;
    const paneEl = targetNode.closest<HTMLElement>('.pane-wrapper[data-pane-slot]');
    if (!paneEl) return null;
    const slotIndex = Number(paneEl.dataset.paneSlot);
    if (!Number.isInteger(slotIndex)) return null;
    const r = paneEl.getBoundingClientRect();
    const relX = r.width > 0 ? (e.clientX - r.left) / r.width : 0.5;
    const relY = r.height > 0 ? (e.clientY - r.top) / r.height : 0.5;
    return {
      paneEl,
      target: { kind: 'pane', slotIndex, relX, relY },
    };
  }, []);

  const handleGridDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!activeDrag) return;
    e.preventDefault();
    updateAutoScroll(e.clientX);
    const resolved = resolveTargetFromPointer(e);
    const grid = gridRef.current;
    const stage = stageRef.current;
    if (!resolved || !grid || !stage) {
      setDropPreview(null);
      return;
    }
    const plan = resolveDropPlan(buildDropContext(), activeDrag, resolved.target);
    e.dataTransfer.dropEffect =
      plan.action === 'blocked'
        ? 'none'
        : activeDrag.kind === 'pane'
          ? 'move'
          : 'copy';
    setAppendZoneHot(false);
    setDropPreview({
      plan,
      rect: computePreviewRect(stage, grid, plan, resolved.paneEl),
    });
  }, [activeDrag, buildDropContext, resolveTargetFromPointer, updateAutoScroll]);

  const handleGridDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!activeDrag) return;
    e.preventDefault();
    e.stopPropagation();
    stopAutoScroll();
    setDropPreview(null);
    setAppendZoneHot(false);
    const resolved = resolveTargetFromPointer(e);
    if (!resolved) {
      onPaneDragEnd?.();
      return;
    }
    onCommitDrop?.(resolved.target);
  }, [activeDrag, onCommitDrop, onPaneDragEnd, resolveTargetFromPointer, stopAutoScroll]);

  const handleGridDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!activeDrag) return;
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) return;
    setDropPreview(null);
    stopAutoScroll();
  }, [activeDrag, stopAutoScroll]);

  const handleAppendDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!activeDrag) return;
    e.preventDefault();
    e.stopPropagation();
    stopAutoScroll();
    const plan = resolveDropPlan(buildDropContext(), activeDrag, { kind: 'stage-append' });
    e.dataTransfer.dropEffect = plan.action === 'blocked' ? 'none' : activeDrag.kind === 'pane' ? 'move' : 'copy';
    setAppendZoneHot(true);
    setDropPreview({ plan, rect: null });
  }, [activeDrag, buildDropContext, stopAutoScroll]);

  const handleAppendDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!activeDrag) return;
    e.preventDefault();
    e.stopPropagation();
    stopAutoScroll();
    setAppendZoneHot(false);
    setDropPreview(null);
    onCommitDrop?.({ kind: 'stage-append' });
  }, [activeDrag, onCommitDrop, stopAutoScroll]);

  const gridStyle: CSSProperties = {};
  if (effectiveMaxSlot !== null || isMultiscreenMainOnly) {
    gridStyle.gridTemplateColumns = '1fr';
    gridStyle.gridTemplateRows = '1fr';
  } else if (isStageLayout) {
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
    gridStyle.gridTemplateColumns = `repeat(${dockCount}, minmax(210px, 1fr))`;
  } else if (settings.layout === '1x2') {
    gridStyle.gridTemplateColumns = `${colRatio}fr ${100 - colRatio}fr`;
  } else if (settings.layout === '2x1') {
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
  } else if (settings.layout === '1+2') {
    gridStyle.gridTemplateColumns = `${colRatio}fr ${100 - colRatio}fr`;
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
  } else if (settings.layout === '2x2') {
    gridStyle.gridTemplateColumns = `${colRatio}fr ${100 - colRatio}fr`;
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
  }

  const showColHandle =
    !isMiniActive &&
    !isCustomLayout &&
    effectiveMaxSlot === null &&
    (settings.layout === '1x2' || settings.layout === '1+2' || settings.layout === '2x2');
  const showRowHandle =
    !isMiniActive &&
    !isCustomLayout &&
    !isMultiscreenMainOnly &&
    effectiveMaxSlot === null &&
    (isStageLayout || settings.layout === '2x1' || settings.layout === '1+2' || settings.layout === '2x2');
  const rowDividerTop = getRowDividerTop(rowRatio, isStageLayout ? stageTrackInset : null);
  const showStageAppendZone =
    isStageLayout &&
    !isMultiscreenMainOnly &&
    Boolean(activeDrag) &&
    effectiveMaxSlot === null &&
    !isMiniActive &&
    !isFullscreenActive;
  const anyDividerDragging = Boolean(draggingAxis || customDividerDrag);
  const appendZonePlan = showStageAppendZone && activeDrag
    ? resolveDropPlan(buildDropContext(), activeDrag, { kind: 'stage-append' })
    : null;

  return (
    <main className="stage" ref={stageRef}>
      <div
        ref={gridRef}
        className={`split-grid ${getLayoutClassName(settings.layout)} ${
          isMultiscreenMainOnly ? 'is-multiscreen-main-only' : ''
        } ${
          effectiveMaxSlot !== null ? 'has-maximized' : ''
        } ${anyDividerDragging ? 'is-resizing' : ''} ${activeDrag ? 'is-drag-active' : ''}`}
        style={gridStyle}
        onDragOver={handleGridDragOver}
        onDragLeave={handleGridDragLeave}
        onDrop={handleGridDrop}
      >
        {/* 播放器始终按物理槽位升序挂在同一父节点，纯视觉重排/拆分均零重载。 */}
        {displayedPanes.map((pane) => {
          const visualIndex = visualIndexMap.get(pane.slotIndex) ?? 0;
          const isSolo = settings.soloSlotIndex === pane.slotIndex;
          const authPlatform = isLivePlatform(pane.platform)
            ? pane.platform
            : pane.url
              ? detectPlatformFromUrl(pane.url)
              : null;
          const isPlatformLoggedIn = authPlatform
            ? Boolean(authStatus[authPlatform]?.loggedIn)
            : true;
          const platformReloadEpoch = authPlatform ? reloadEpochs[authPlatform] : 0;
          const isMaximized = effectiveMaxSlot === pane.slotIndex;
          const isHiddenByMaximize =
            effectiveMaxSlot !== null && effectiveMaxSlot !== pane.slotIndex;
          const isPlayerFullscreen = fullscreenSlotIndex === pane.slotIndex;
          const isHiddenByFullscreen =
            fullscreenSlotIndex !== null && fullscreenSlotIndex !== pane.slotIndex;
          const stageRole = isStageLayout ? (pane.slotIndex === stageMainSlotIndex ? 'main' : 'dock') : undefined;
          const dockCol = stageRole === 'dock' ? stageDockOrder.indexOf(pane.slotIndex) + 1 : undefined;
          const canRemovePane =
            (isCustomLayout && visibleCount > 1) ||
            (isStageLayout && stageRole === 'dock' && dockCount > MIN_STAGE_DOCK_SLOTS);

          // Single-window fallback budget protection: render lightweight status card for over-budget dock slots
          if (
            stageRole === 'dock' &&
            singleWindowCardSlotSet !== null &&
            singleWindowCardSlotSet.has(pane.slotIndex)
          ) {
            const directEligible = isDirectStreamTargetEligible({
              url: pane.url,
              platform: pane.platform,
              mode: pane.mode,
            });
            const cardLiveStatus = pane.channelId ? liveStatuses?.[pane.channelId] : undefined;
            return (
              <div
                key={pane.slotIndex}
                data-pane-slot={pane.slotIndex}
                className={`pane-wrapper is-stage-dock is-stage-budget-card${
                  flashSlotIndex === pane.slotIndex ? ' is-focus-flash' : ''
                }`}
                style={dockCol !== undefined ? { gridColumn: dockCol } : undefined}
              >
                <StageStatusCard
                  slotIndex={pane.slotIndex}
                  platform={pane.platform}
                  title={pane.title}
                  mode={pane.mode}
                  liveStatus={cardLiveStatus}
                  muted={pane.muted}
                  paused={pausedSlots?.has(pane.slotIndex) ?? false}
                  castSuspended={castSuspendedSlotIndex === pane.slotIndex}
                  canLoadPreview={
                    directEligible &&
                    castSuspendedSlotIndex !== pane.slotIndex &&
                    !(pausedSlots?.has(pane.slotIndex))
                  }
                  compact
                  onPromote={onPromoteStageMain}
                  onLoadPreview={handleRequestSingleWindowPreview}
                  onToggleMute={onToggleMute}
                  onRemove={canRemovePane ? onRemovePane : undefined}
                />
              </div>
            );
          }

          const miniPaneState = resolveMiniPaneState(pane.slotIndex, miniSlotIndex, {
            isMaximized,
            isHiddenByMaximize,
            isPlayerFullscreen,
            isHiddenByFullscreen,
            bossHidden,
            stageRole,
          });
          const audioState = resolveMiniAudioState(pane.slotIndex, settings, {
            miniSlotIndex,
            miniOverride: miniAudioOverride,
            bossHidden,
          });

          let paneStyle: CSSProperties | undefined;
          let customLeafId: string | undefined;
          if (effectiveMaxSlot === null && !isMiniActive && !isFullscreenActive) {
            if (isCustomPositioned) {
              const leaf = customLeafMap.get(pane.slotIndex);
              if (leaf) {
                paneStyle = leafToStyle(leaf);
                customLeafId = leaf.nodeId;
              }
            } else if (settings.layout === '1x2' && settings.dualSplitReversed) {
              paneStyle = { gridColumn: pane.slotIndex === 0 ? 2 : 1, gridRow: 1 };
            } else if (settings.layout === '2x1' && settings.dualSplitReversed) {
              paneStyle = { gridRow: pane.slotIndex === 0 ? 2 : 1, gridColumn: 1 };
            }
          }

          const removePaneTitle = isStageLayout
            ? '关闭并移除此副屏'
            : '关闭并移除此分屏格';

          return (
            <LivePane
              key={pane.slotIndex}
              pane={pane}
              paneStyle={paneStyle}
              visualIndex={visualIndex}
              visualFirstSlot={visualOrder[0] ?? 0}
              customLeafId={customLeafId}
              isCustomLayout={isCustomLayout}
              canRemovePane={canRemovePane}
              removePaneTitle={removePaneTitle}
              onRemovePane={onRemovePane}
              isFocusFlash={flashSlotIndex === pane.slotIndex}
              onPaneDragStart={onPaneDragStart}
              onPaneDragEnd={onPaneDragEnd}
              stageRole={stageRole}
              stageDockColumn={dockCol}
              stageMultiscreenActive={stageMultiscreenActive || stageDockHoldingLeases}
              stageLeaseRecoveryEpoch={stageLeaseRecoveryEpoch}
              stageSessionId={stageSessionId}
              onPromoteStageMain={onPromoteStageMain}
              isActive={activeSlotIndex === pane.slotIndex}
              isSolo={isSolo}
              isMaximized={isMaximized}
              canMaximize={canMaximize}
              isHiddenByMaximize={isHiddenByMaximize}
              isMiniTarget={miniPaneState.isMiniTarget}
              isHiddenByMini={miniPaneState.isHiddenByMini}
              miniAlwaysOnTop={miniAlwaysOnTop}
              miniVolumeOverride={miniPaneState.isMiniTarget ? audioState.effectiveVolume : null}
              miniSwitchablePanes={miniPaneState.isMiniTarget ? miniSwitchablePanes : undefined}
              onEnterMiniMode={onEnterMiniMode}
              onExitMiniMode={onExitMiniMode}
              onToggleMiniAlwaysOnTop={onToggleMiniAlwaysOnTop}
              onSwitchMiniSlot={onSwitchMiniSlot}
              onMiniToggleMute={onMiniToggleMute}
              onMiniChangeVolume={onMiniChangeVolume}
              isObscured={windowHidden || miniPaneState.isObscured}
              bossHidden={bossHidden}
              isPlayerFullscreen={isPlayerFullscreen}
              effectiveMuted={audioState.effectiveMuted}
              isPlatformLoggedIn={isPlatformLoggedIn}
              platformReloadEpoch={platformReloadEpoch}
              authStatus={authStatus}
              reloadEpochs={reloadEpochs}
              slotReloadTick={slotReloadTicks[pane.slotIndex] ?? 0}
              volumeSyncSeq={volumeSyncSeqs[pane.slotIndex] ?? 0}
              channelOptions={channelOptions}
              webviewPreloadPath={webviewPreloadPath}
              autoHighestQuality={settings.autoHighestQuality}
              stageQualityMode={settings.stageQualityMode}
              compactFlvBuffer={settings.compactFlvBuffer}
              hideGiftEffects={settings.hideGiftEffects}
              volumeNormalize={Boolean(settings.volumeNormalize)}
              danmakuEnabled={settings.danmakuEnabled}
              danmakuArea={settings.danmakuArea ?? 'half'}
              danmakuOpacity={settings.danmakuOpacity ?? 0.85}
              danmakuFontSize={settings.danmakuFontSize ?? 18}
              danmakuSpeed={settings.danmakuSpeed ?? 1}
              danmakuMode={settings.danmakuMode ?? 'scroll'}
              danmakuBlockKeywords={settings.danmakuBlockKeywords ?? []}
              danmakuShowSuperChat={settings.danmakuShowSuperChat !== false}
              onChangeDanmakuArea={onChangeDanmakuArea}
              onChangeDanmakuOpacity={onChangeDanmakuOpacity}
              onChangeDanmakuFontSize={onChangeDanmakuFontSize}
              onChangeDanmakuSpeed={onChangeDanmakuSpeed}
              onChangeDanmakuMode={onChangeDanmakuMode}
              onChangeDanmakuBlockKeywords={onChangeDanmakuBlockKeywords}
              onChangeDanmakuShowSuperChat={onChangeDanmakuShowSuperChat}
              onUpdatePanePrefs={onUpdatePanePrefs}
              roomPlaybackDelays={settings.roomPlaybackDelaySeconds}
              onChangeRoomPlaybackDelay={onChangeRoomPlaybackDelay}
              onToggleMaximize={onToggleMaximize}
              onToggleFullscreen={onToggleFullscreen}
              onWebviewHtmlFullscreenChange={onWebviewHtmlFullscreenChange}
              onDetectedCategory={onDetectedCategory}
              onBookmarkFromPane={onBookmarkFromPane}
              getPaneNavigationGeneration={getPaneNavigationGeneration}
              registerPaneLiveSnapshotReader={registerPaneLiveSnapshotReader}
              onSelectPane={onSelectPane}
              onLoadUrlInPane={onLoadUrlInPane}
              onLoadChannelInPane={onLoadChannelInPane}
              onSelectChannelId={onSelectChannelId}
              onToggleMute={onToggleMute}
              onToggleSolo={onToggleSolo}
              onToggleMode={onToggleMode}
              isPaused={pausedSlots?.has(pane.slotIndex) ?? false}
              onPausedChange={onSlotPausedChange}
              onUpdateTitle={onUpdateTitle}
              onClearPane={onClearPane}
              onSwapPanes={onSwapPanes}
              onLoginPlatform={onLoginPlatform}
              isCastTarget={castTargetSlotIndex === pane.slotIndex}
              isCastSuspended={castSuspendedSlotIndex === pane.slotIndex}
              castDeviceLabel={
                castSuspendedSlotIndex === pane.slotIndex ? castTvDeviceLabel : undefined
              }
              castMetricsText={
                castSuspendedSlotIndex === pane.slotIndex ? castTvMetricsText : undefined
              }
              onOpenCastModal={onOpenCastModal}
              onResumeLocalFromCast={onResumeLocalFromCast}
              onStopAllCasting={onStopAllCasting}
            />
          );
        })}

        {customGeometry?.dividers.map((div) => (
          <div
            key={div.splitId}
            data-custom-split-id={div.splitId}
            className={`split-divider split-divider-custom ${
              div.direction === 'horizontal' ? 'split-divider-col' : 'split-divider-row'
            } ${customDividerDrag?.splitId === div.splitId ? 'dragging' : ''}`}
            style={dividerToStyle(div)}
            onMouseDown={(e) => {
              e.preventDefault();
              const grid = gridRef.current;
              if (!grid || div.availableSpanPx <= 0) return;
              const rect = grid.getBoundingClientRect();
              customDragDirtyRef.current = false;
              setCustomDividerDrag({
                splitId: div.splitId,
                direction: div.direction,
                parentStartPx: div.parentStartPx,
                availableSpanPx: div.availableSpanPx,
                minRatio: div.minRatio,
                maxRatio: div.maxRatio,
                ratio: div.effectiveRatio,
                originPx: div.direction === 'horizontal' ? rect.left : rect.top,
              });
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onResetCustomSplitRatio?.(div.splitId);
            }}
            title={
              div.direction === 'horizontal'
                ? '左右拖拽调整比例（双击还原）'
                : '上下拖拽调整比例（双击还原）'
            }
          />
        ))}
      </div>

      {showColHandle && (
        <div
          ref={colDividerRef}
          className={`split-divider split-divider-col ${draggingAxis === 'col' ? 'dragging' : ''}`}
          style={{ left: `calc(${colRatio}% - 4px)` }}
          onMouseDown={(e) => {
            e.preventDefault();
            setDraggingAxis('col');
          }}
          onDoubleClick={() =>
            onChangeSplitRatios({
              ...ratiosRef.current,
              col: settings.layout === '1+2' ? 64 : 50,
            })
          }
          title="左右拖拽调整分屏比例（双击还原默认）"
        />
      )}

      {showRowHandle && (
        <div
          ref={rowDividerRef}
          className={`split-divider split-divider-row ${draggingAxis === 'row' ? 'dragging' : ''}`}
          style={{
            top: rowDividerTop,
            left: settings.layout === '1+2' ? `calc(${colRatio}% + 4px)` : 0,
            right: 0,
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            setDraggingAxis('row');
          }}
          onDoubleClick={() =>
            onChangeSplitRatios({ ...ratiosRef.current, row: isStageLayout ? DEFAULT_STAGE_ROW_RATIO : 50 })
          }
          title="上下拖拽调整分屏比例（双击还原默认）"
        />
      )}

      {showStageAppendZone && appendZonePlan && appendZonePlan.action !== 'blocked' && (
        <div
          className={`stage-dock-append-zone ${appendZoneHot ? 'is-hot' : ''}`}
          style={{ top: `calc(${rowRatio}% + 8px)` }}
          onDragOver={handleAppendDragOver}
          onDragLeave={() => {
            setAppendZoneHot(false);
            setDropPreview(null);
          }}
          onDrop={handleAppendDrop}
        >
          <Plus size={18} />
          <span>{activeDrag?.kind === 'pane' ? '移到末尾' : '加入副屏'}</span>
        </div>
      )}

      {activeDrag && dropPreview?.rect && dropPreview.plan.label && (
        <div className="drop-preview-overlay" aria-hidden="true">
          <div
            className={`drop-preview-box ${
              dropPreview.plan.action === 'blocked'
                ? 'is-blocked'
                : dropPreview.plan.action === 'focus-existing'
                  ? 'is-focus'
                  : ''
            }`}
            style={{
              left: dropPreview.rect.left,
              top: dropPreview.rect.top,
              width: dropPreview.rect.width,
              height: dropPreview.rect.height,
            }}
          >
            <span className="drop-preview-label">{dropPreview.plan.label}</span>
          </div>
        </div>
      )}

      {anyDividerDragging && (
        <div
          className={`split-drag-shield ${
            (draggingAxis ?? (customDividerDrag?.direction === 'horizontal' ? 'col' : 'row')) === 'col'
              ? 'col-cursor'
              : 'row-cursor'
          }`}
        />
      )}
    </main>
  );
}

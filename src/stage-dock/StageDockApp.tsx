import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeStagePreviewPlan,
  findStageDockPageForSlot,
  type StagePreviewSlotMeta,
} from '../shared/stage-preview-plan';
import type { StageDockSlotProjection } from '../shared/stage-dock-protocol';
import { StageChannelPicker } from './StageChannelPicker';
import { StageDockGrid } from './StageDockGrid';
import { StageDockToolbar } from './StageDockToolbar';
import { useStageDockConnection } from './useStageDockConnection';
import { useStageDockHotkeys } from './useStageDockHotkeys';

const HOVER_PREVIEW_DELAY_MS = 400;

export function StageDockApp() {
  const {
    connected,
    snapshot,
    library,
    liveStatuses,
    windowState,
    displays,
    activeDragSession,
    toast,
    showToast,
    flashSlotIndex,
    scrollToSlotRequest,
    dispatchCommand,
    commitCrossWindowDrop,
    controlWindow,
  } = useStageDockConnection();

  const [pageIndex, setPageIndex] = useState(0);
  const [pinnedSlots, setPinnedSlots] = useState<number[]>([]);
  const [manualPreviewSlots, setManualPreviewSlots] = useState<number[]>([]);
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null);
  const [resolvedOfflineBySlot, setResolvedOfflineBySlot] = useState<
    Record<number, { roomKey: string; resolvedAt: number }>
  >({});
  const [leaseRecoveryEpoch, setLeaseRecoveryEpoch] = useState(0);
  const [pickerTarget, setPickerTarget] = useState<
    { kind: 'slot'; slotIndex: number } | { kind: 'virtual'; dockPosition: number } | null
  >(null);

  const lruRef = useRef<Record<number, number>>({});
  const prevLiveRef = useRef<number[]>([]);
  const hoverTimerRef = useRef<number | null>(null);
  const prevPageRef = useRef<number>(0);
  const lastHandledScrollSeqRef = useRef<number>(0);

  const isMac = window.stageDock?.platform === 'darwin';
  const dockWindowVisible = windowState ? windowState.visible : true;
  const dockSuspended = Boolean(
    !snapshot ||
      snapshot.bossHidden ||
      snapshot.miniActive ||
      snapshot.lifecycle !== 'ready' ||
      !dockWindowVisible
  );

  // Bump lease recovery epoch whenever window visibility / Boss Key / Mini Mode recovers
  const prevSuspendedRef = useRef(dockSuspended);
  useEffect(() => {
    if (prevSuspendedRef.current && !dockSuspended) {
      setLeaseRecoveryEpoch((n) => n + 1);
    }
    prevSuspendedRef.current = dockSuspended;
  }, [dockSuspended]);

  // Keep DOM theme attribute synced with Main Window theme
  useEffect(() => {
    const theme = snapshot?.theme ?? 'dark';
    document.documentElement.setAttribute('data-theme', theme);
  }, [snapshot?.theme]);

  const slotMap = useMemo(() => {
    const map = new Map<number, StageDockSlotProjection>();
    snapshot?.slots.forEach((s) => map.set(s.slotIndex, s));
    return map;
  }, [snapshot?.slots]);

  const pageCapacity = snapshot ? Math.max(1, snapshot.grid.rows * snapshot.grid.cols) : 9;

  // Auto-jump ONCE per scrollToSlotRequest.seq once the target slot is present in snapshot.dockOrder
  useEffect(() => {
    if (!scrollToSlotRequest || !snapshot) return;
    if (scrollToSlotRequest.seq === lastHandledScrollSeqRef.current) return;
    const targetPage = findStageDockPageForSlot(
      snapshot.dockOrder,
      scrollToSlotRequest.slotIndex,
      pageCapacity
    );
    if (targetPage !== null) {
      lastHandledScrollSeqRef.current = scrollToSlotRequest.seq;
      setPageIndex(targetPage);
    }
  }, [scrollToSlotRequest, snapshot, pageCapacity]);

  // Cancel queued stream resolutions from previous page when flipping pages
  useEffect(() => {
    if (prevPageRef.current !== pageIndex) {
      const oldTag = `dock:page:${prevPageRef.current}`;
      prevPageRef.current = pageIndex;
      void window.stageDock?.cancelPreviewTag(oldTag).catch(() => {});
      setHoveredSlot(null);
    }
  }, [pageIndex]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const handleResolvedOfflineChange = useCallback(
    (slotIndex: number, roomKey: string | null, offline: boolean) => {
      const resolvedAt = Date.now();
      setResolvedOfflineBySlot((prev) => {
        if (!offline || !roomKey) {
          if (!(slotIndex in prev)) return prev;
          const next = { ...prev };
          delete next[slotIndex];
          return next;
        }
        return { ...prev, [slotIndex]: { roomKey, resolvedAt } };
      });
    },
    []
  );

  const previewPlan = useMemo(() => {
    if (!snapshot) {
      return {
        pageIndex: 0,
        pageCount: 1,
        pageSize: 9,
        pageSlots: [],
        liveSlots: [],
        cardSlots: [],
        evictedSlots: [],
        effectivePinnedSlots: [],
        blockedByAllPinned: false,
      };
    }
    const explicitOverrideSet = new Set<number>([...manualPreviewSlots, ...pinnedSlots]);
    const metaMap = new Map<number, StagePreviewSlotMeta>();
    for (const slot of snapshot.slots) {
      const occupied = Boolean(slot.platform || slot.channelId || slot.roomId);
      const status = slot.channelId ? liveStatuses[slot.channelId] : undefined;
      const slotRoomKey =
        slot.platform && slot.roomId
          ? `${slot.platform}:${slot.roomId.trim().toLowerCase()}`
          : null;
      // Only a newer successful probe can supersede an offline stream resolution.
      const offline = resolvedOfflineBySlot[slot.slotIndex];
      const confirmedLive =
        offline && status?.status === 'live' && !status.stale && status.checkedAt > offline.resolvedAt;
      const explicitlyOfflineOrUnknown =
        status?.status === 'offline' ||
        status?.status === 'unknown' ||
        (offline?.roomKey === slotRoomKey && !confirmedLive);
      const allowAutoForStatus =
        !explicitlyOfflineOrUnknown || explicitOverrideSet.has(slot.slotIndex);
      const directPlayable = Boolean(
        occupied &&
          slot.directEligible &&
          !slot.paused &&
          !slot.castSuspended &&
          !dockSuspended &&
          allowAutoForStatus
      );
      metaMap.set(slot.slotIndex, { slotIndex: slot.slotIndex, occupied, directPlayable });
    }
    const plan = computeStagePreviewPlan({
      dockOrder: snapshot.dockOrder,
      pageSize: pageCapacity,
      pageIndex,
      decodeCap: snapshot.decodeCap,
      slots: metaMap,
      previousLiveSlots: prevLiveRef.current,
      pinnedSlots,
      manualPreviewSlots,
      hoveredSlot,
      lruTimestamps: lruRef.current,
    });
    prevLiveRef.current = plan.liveSlots;
    return plan;
  }, [
    snapshot,
    liveStatuses,
    resolvedOfflineBySlot,
    dockSuspended,
    pageCapacity,
    pageIndex,
    pinnedSlots,
    manualPreviewSlots,
    hoveredSlot,
  ]);

  // Reconcile pinnedSlots whenever decodeCap drops, slots are removed, or slots become ineligible
  // (Skip while suspended by Boss Key / Mini / dock minimize so user's pins survive temporary hides!)
  useEffect(() => {
    if (!snapshot || dockSuspended) return;
    const dockSet = new Set(snapshot.dockOrder);
    const pageSet = new Set(previewPlan.pageSlots);
    const effPinSet = new Set(previewPlan.effectivePinnedSlots);
    setPinnedSlots((prev) => {
      const cleaned = prev.filter((s) => dockSet.has(s) && (!pageSet.has(s) || effPinSet.has(s)));
      return cleaned.length === prev.length ? prev : cleaned;
    });
  }, [snapshot, dockSuspended, previewPlan.pageSlots, previewPlan.effectivePinnedSlots]);

  useEffect(() => {
    if (previewPlan.pageIndex !== pageIndex) {
      setPageIndex(previewPlan.pageIndex);
    }
  }, [previewPlan.pageIndex, pageIndex]);

  const liveSlotSet = useMemo(() => new Set(previewPlan.liveSlots), [previewPlan.liveSlots]);
  const pinnedSlotSet = useMemo(
    () => new Set(previewPlan.effectivePinnedSlots),
    [previewPlan.effectivePinnedSlots]
  );
  const manualSlotSet = useMemo(() => new Set(manualPreviewSlots), [manualPreviewSlots]);

  const handlePromote = useCallback(
    (slotIndex: number, bindingGeneration: number) => {
      void dispatchCommand({ type: 'promote', slotIndex }, bindingGeneration);
    },
    [dispatchCommand]
  );

  const handleRequestPreview = useCallback(
    (slotIndex: number) => {
      if (
        snapshot &&
        snapshot.decodeCap !== 'unlimited' &&
        previewPlan.effectivePinnedSlots.length >= snapshot.decodeCap &&
        !pinnedSlotSet.has(slotIndex)
      ) {
        showToast(`已固定 ${snapshot.decodeCap} 路预览达到上限，请先取消固定其中一路`);
        return;
      }
      // Clear any resolved-offline block when user explicitly requests manual preview
      setResolvedOfflineBySlot((prev) => {
        if (!(slotIndex in prev)) return prev;
        const next = { ...prev };
        delete next[slotIndex];
        return next;
      });
      lruRef.current[slotIndex] = Date.now();
      setManualPreviewSlots((prev) => [slotIndex, ...prev.filter((s) => s !== slotIndex)].slice(0, 32));
    },
    [pinnedSlotSet, previewPlan.effectivePinnedSlots.length, showToast, snapshot]
  );

  const handleTogglePin = useCallback(
    (slotIndex: number) => {
      if (pinnedSlotSet.has(slotIndex)) {
        setPinnedSlots((prev) => prev.filter((s) => s !== slotIndex));
        return;
      }
      if (
        snapshot &&
        snapshot.decodeCap !== 'unlimited' &&
        previewPlan.effectivePinnedSlots.length >= snapshot.decodeCap
      ) {
        showToast(`当前并发解码上限为 ${snapshot.decodeCap} 路，固定数量不可超过上限`);
        return;
      }
      lruRef.current[slotIndex] = Date.now();
      setPinnedSlots((prev) => [...prev.filter((s) => s !== slotIndex), slotIndex]);
    },
    [pinnedSlotSet, previewPlan.effectivePinnedSlots.length, showToast, snapshot]
  );

  const handleHoverChange = useCallback((slotIndex: number | null) => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (slotIndex === null) {
      setHoveredSlot(null);
      return;
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      lruRef.current[slotIndex] = Date.now();
      setHoveredSlot(slotIndex);
    }, HOVER_PREVIEW_DELAY_MS);
  }, []);

  const handleSelectChannelFromPicker = useCallback(
    (channelId: string) => {
      const target = pickerTarget;
      setPickerTarget(null);
      if (!target) return;
      if (target.kind === 'slot') {
        void dispatchCommand({ type: 'open-channel', slotIndex: target.slotIndex, channelId });
      } else {
        void dispatchCommand({
          type: 'open-channel-at-position',
          dockPosition: target.dockPosition,
          channelId,
        });
      }
    },
    [dispatchCommand, pickerTarget]
  );

  const openChannelIds = useMemo(() => {
    const ids = new Set<string>();
    snapshot?.slots.forEach((s) => {
      if (s.channelId) ids.add(s.channelId);
    });
    return ids;
  }, [snapshot?.slots]);

  useStageDockHotkeys({
    enabled: Boolean(snapshot && snapshot.lifecycle === 'ready'),
    pageSlots: previewPlan.pageSlots,
    slotMap,
    pageIndex: previewPlan.pageIndex,
    pageCount: previewPlan.pageCount,
    pickerOpen: pickerTarget !== null,
    fullScreen: Boolean(windowState?.fullScreen),
    onPromoteSlot: handlePromote,
    onChangePage: setPageIndex,
    onCloseOverlay: () => setPickerTarget(null),
    onExitFullScreen: () => void controlWindow({ type: 'set-fullscreen', flag: false }),
  });

  return (
    <div className="sd-shell" data-platform={isMac ? 'darwin' : undefined}>
      <StageDockToolbar
        snapshot={snapshot}
        windowState={windowState}
        displays={displays}
        groups={library?.groups ?? ['全部']}
        pageIndex={previewPlan.pageIndex}
        pageCount={previewPlan.pageCount}
        liveDecodeCount={previewPlan.liveSlots.length}
        isMac={isMac}
        onChangePage={setPageIndex}
        onSetGrid={(rows, cols) => void dispatchCommand({ type: 'set-grid', rows, cols })}
        onSetDecodeCap={(cap) => {
          void dispatchCommand({ type: 'set-decode-cap', cap });
          if (cap === 'unlimited') {
            showToast('已开启无限制并发解码，高密度网格会显著增加带宽与 GPU 占用', 3200);
          }
        }}
        onSetDockQuality={(quality) => void dispatchCommand({ type: 'set-dock-quality', quality })}
        onBulkFill={(group) => void dispatchCommand({ type: 'bulk-fill', group })}
        onToggleGlobalMute={() => void dispatchCommand({ type: 'toggle-global-mute' })}
        onToggleGlobalPause={() => void dispatchCommand({ type: 'toggle-global-pause' })}
        onToggleAlwaysOnTop={() =>
          void controlWindow({ type: 'set-always-on-top', flag: !windowState?.alwaysOnTop })
        }
        onToggleFullScreen={() => void controlWindow({ type: 'toggle-fullscreen' })}
        onMoveToDisplay={(displayId) => void controlWindow({ type: 'move-to-display', displayId })}
        onFocusMain={() => void controlWindow({ type: 'focus-main' })}
        onExitMultiscreen={() => void controlWindow({ type: 'close' })}
      />

      {!connected || !snapshot ? (
        <div className="sd-empty-state">
          <div className="sd-empty-state-title">正在连接主导播窗口…</div>
          <div className="sd-empty-state-sub">主窗口就绪后将自动同步副屏编排与直播状态</div>
        </div>
      ) : (
        <StageDockGrid
          snapshot={snapshot}
          liveStatuses={liveStatuses}
          pageIndex={previewPlan.pageIndex}
          pageSlots={previewPlan.pageSlots}
          liveSlotSet={liveSlotSet}
          pinnedSlotSet={pinnedSlotSet}
          manualSlotSet={manualSlotSet}
          hoveredSlot={hoveredSlot}
          slotMap={slotMap}
          activeDragSession={activeDragSession}
          flashSlotIndex={flashSlotIndex}
          dockSuspended={dockSuspended}
          leaseRecoveryEpoch={leaseRecoveryEpoch}
          onPromote={handlePromote}
          onRequestPreview={handleRequestPreview}
          onTogglePin={handleTogglePin}
          onToggleMute={(slotIndex) => void dispatchCommand({ type: 'toggle-mute', slotIndex })}
          onReload={(slotIndex) => void dispatchCommand({ type: 'reload', slotIndex })}
          onRemove={(slotIndex) => void dispatchCommand({ type: 'remove', slotIndex })}
          onReorder={(fromSlot, toSlot, side) =>
            void dispatchCommand({ type: 'reorder', fromSlot, toSlot, side })
          }
          onOpenPicker={setPickerTarget}
          onHoverChange={handleHoverChange}
          onResolvedOfflineChange={handleResolvedOfflineChange}
          onCrossWindowDrop={(dragId, target) => void commitCrossWindowDrop(dragId, target)}
        />
      )}

      <StageChannelPicker
        open={pickerTarget !== null}
        targetLabel={
          pickerTarget?.kind === 'virtual'
            ? `将填入副屏第 ${pickerTarget.dockPosition + 1} 格`
            : pickerTarget
              ? `将填入画面槽位 #${pickerTarget.slotIndex + 1}`
              : ''
        }
        channels={library?.channels ?? []}
        groups={library?.groups ?? ['全部']}
        liveStatuses={liveStatuses}
        openChannelIds={openChannelIds}
        onSelectChannel={handleSelectChannelFromPicker}
        onClose={() => setPickerTarget(null)}
      />

      {toast && (
        <div className="sd-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}

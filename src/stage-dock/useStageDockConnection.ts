import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  StageCommandEnvelope,
  StageCommandResult,
  StageDisplayInfo,
  StageDockCommand,
  StageDockDragSessionEvent,
  StageDockDropTarget,
  StageDockLibrarySnapshot,
  StageDockSnapshot,
  StageDockWindowCommand,
  StageDockWindowStateInfo,
} from '../shared/stage-dock-protocol';
import type { LiveRoomStatus } from '../shared/types';

export interface ActiveCrossWindowDrag {
  dragId: string;
  channelId: string;
  displayName: string;
  platform: string;
}

function makeCommandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useStageDockConnection() {
  const [snapshot, setSnapshot] = useState<StageDockSnapshot | null>(null);
  const [library, setLibrary] = useState<StageDockLibrarySnapshot | null>(null);
  const [liveStatuses, setLiveStatuses] = useState<Record<string, LiveRoomStatus>>({});
  const [windowState, setWindowState] = useState<StageDockWindowStateInfo | null>(null);
  const [displays, setDisplays] = useState<StageDisplayInfo[]>([]);
  const [connected, setConnected] = useState(false);
  const [activeDragSession, setActiveDragSession] = useState<ActiveCrossWindowDrag | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [flashSlotIndex, setFlashSlotIndex] = useState<number | null>(null);
  const [scrollToSlotRequest, setScrollToSlotRequest] = useState<{
    slotIndex: number;
    seq: number;
  } | null>(null);

  const snapshotRef = useRef<StageDockSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const lastSessionIdRef = useRef<string>('');
  const lastSeqRef = useRef<number>(-1);
  const lastStatusSeqRef = useRef<number>(0);
  const toastTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const scrollSeqRef = useRef(0);

  const showToast = useCallback((msg: string, durationMs = 2400) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, durationMs);
  }, []);

  const triggerFlashSlot = useCallback((slotIndex: number) => {
    setFlashSlotIndex(slotIndex);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = null;
      setFlashSlotIndex((cur) => (cur === slotIndex ? null : cur));
    }, 1200);
  }, []);

  const applyIncomingSnapshot = useCallback((incoming: StageDockSnapshot | null) => {
    if (!incoming) return;
    if (incoming.sessionId !== lastSessionIdRef.current) {
      lastSessionIdRef.current = incoming.sessionId;
      lastSeqRef.current = incoming.sequence;
      setSnapshot(incoming);
      return;
    }
    if (incoming.sequence < lastSeqRef.current) return;
    lastSeqRef.current = incoming.sequence;
    setSnapshot(incoming);
  }, []);

  const refreshDisplays = useCallback(async () => {
    const api = window.stageDock;
    if (!api) return;
    try {
      const list = await api.listDisplays();
      if (Array.isArray(list)) setDisplays(list);
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    const api = window.stageDock;
    if (!api) return;
    let alive = true;

    const unsubSnap = api.onSnapshot((incoming) => {
      if (!alive) return;
      applyIncomingSnapshot(incoming);
    });
    const unsubLib = api.onLibrarySync((lib) => {
      if (!alive) return;
      setLibrary(lib);
    });
    const unsubStatuses = api.onLiveStatusesSync((packet) => {
      if (!alive) return;
      if (packet.statusSeq < lastStatusSeqRef.current) return;
      lastStatusSeqRef.current = packet.statusSeq;
      setLiveStatuses(packet.statuses);
    });
    const unsubWinState = api.onWindowStateChanged((st) => {
      if (!alive) return;
      setWindowState(st);
      void refreshDisplays();
    });
    const unsubDrag = api.onDragSession((ev: StageDockDragSessionEvent) => {
      if (!alive) return;
      if (ev.type === 'started') {
        setActiveDragSession({
          dragId: ev.dragId,
          channelId: ev.channelId,
          displayName: ev.displayName,
          platform: ev.platform,
        });
      } else {
        setActiveDragSession((cur) => (cur && cur.dragId === ev.dragId ? null : cur));
      }
    });

    void api
      .ready()
      .then((initial) => {
        if (!alive) return;
        setConnected(true);
        if (initial.snapshot) applyIncomingSnapshot(initial.snapshot);
        if (initial.library) setLibrary(initial.library);
        if (initial.liveStatuses) {
          lastStatusSeqRef.current = initial.liveStatuses.statusSeq;
          setLiveStatuses(initial.liveStatuses.statuses);
        }
        if (initial.windowState) setWindowState(initial.windowState);
        void refreshDisplays();
      })
      .catch(() => {
        if (alive) setConnected(false);
      });

    return () => {
      alive = false;
      unsubSnap();
      unsubLib();
      unsubStatuses();
      unsubWinState();
      unsubDrag();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, [applyIncomingSnapshot, refreshDisplays]);

  const handleCommandOutcome = useCallback(
    (res: StageCommandResult) => {
      if (!res.ok && res.error) {
        showToast(res.error);
      } else if (res.notice) {
        showToast(res.notice);
      }
      if (typeof res.scrollToSlotIndex === 'number') {
        scrollSeqRef.current += 1;
        setScrollToSlotRequest({ slotIndex: res.scrollToSlotIndex, seq: scrollSeqRef.current });
      }
      if (typeof res.highlightSlotIndex === 'number') {
        triggerFlashSlot(res.highlightSlotIndex);
      }
    },
    [showToast, triggerFlashSlot]
  );

  const dispatchCommand = useCallback(
    async (
      command: StageDockCommand,
      expectedBindingGeneration?: number
    ): Promise<StageCommandResult> => {
      const api = window.stageDock;
      const cur = snapshotRef.current;
      if (!api || !cur) {
        return { ok: false, error: '尚未连接至主窗口' };
      }
      const envelope: StageCommandEnvelope = {
        sessionId: cur.sessionId,
        commandId: makeCommandId(),
        expectedLayoutRevision: cur.layoutRevision,
        ...(expectedBindingGeneration !== undefined ? { expectedBindingGeneration } : {}),
        command,
      };
      try {
        const res = await api.dispatch(envelope);
        handleCommandOutcome(res);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '指令执行失败';
        showToast(msg);
        return { ok: false, error: msg };
      }
    },
    [handleCommandOutcome, showToast]
  );

  const commitCrossWindowDrop = useCallback(
    async (dragId: string, target: StageDockDropTarget): Promise<StageCommandResult> => {
      const api = window.stageDock;
      const cur = snapshotRef.current;
      setActiveDragSession(null);
      if (!api || !cur) return { ok: false, error: '尚未连接至主窗口' };
      try {
        const res = await api.commitCrossWindowDrop({
          dragId,
          target,
          expectedLayoutRevision: cur.layoutRevision,
          sessionId: cur.sessionId,
        });
        handleCommandOutcome(res);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '跨窗拖放失败';
        showToast(msg);
        return { ok: false, error: msg };
      }
    },
    [handleCommandOutcome, showToast]
  );

  const controlWindow = useCallback(
    async (cmd: StageDockWindowCommand) => {
      const api = window.stageDock;
      if (!api) return;
      try {
        const res = await api.controlWindow(cmd);
        if (!res.ok && res.error) showToast(res.error);
        if (cmd.type === 'move-to-display') void refreshDisplays();
      } catch {
        // Ignore
      }
    },
    [refreshDisplays, showToast]
  );

  return {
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
    refreshDisplays,
  };
}

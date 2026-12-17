import {
  createEmptyWatchStatsStore,
  sanitizeWatchStatsStore,
} from '../shared/watch-stats';
import type { ActiveWatchPaneInput } from '../shared/watch-stats';
import { WatchStatsTracker } from '../shared/watch-stats-tracker';
import type {
  ActiveLiveWatchSnapshot,
  WatchRealtimeListener,
  WatchStatsTrackerOptions,
  WatchSummaryListener,
} from '../shared/watch-stats-tracker';
import type {
  ActiveWatchPanePayload,
  LiveHubAPI,
  WatchStatsSaveOptions,
  WatchStatsStore,
  WatchStatsTick,
  WatchStatsUpdate,
} from '../shared/types';

export type { ActiveLiveWatchSnapshot, WatchStatsTrackerOptions };
export { WatchStatsTracker };

function getLiveHubBridge(): Partial<LiveHubAPI> | undefined {
  return typeof window !== 'undefined'
    ? (window as unknown as { livehub?: Partial<LiveHubAPI> }).livehub
    : undefined;
}

/**
 * Renderer client backed by the Main-Process Single-Writer WatchStatsTracker.
 * Forwards desktop slot playback states and admin mutations over IPC, and receives
 * unified snapshots combining desktop panes and paired TV playback leases without
 * risking dual-writer disk overwrites.
 */
class RendererWatchStatsBridge {
  private fallback: WatchStatsTracker | null = null;
  private store: WatchStatsStore = createEmptyWatchStatsStore();
  private readError: string | null = null;
  private historyRevision = 0;
  private sequence = -1;
  private pendingTick: WatchStatsTick | null = null;
  private lookup: Record<string, number> = {};
  private activeStreamerKeys = new Set<string>();
  private activeSessionSecondsByKey = new Map<string, number>();
  private activePanes: ActiveWatchPaneInput[] = [];
  private realtimeListeners = new Set<WatchRealtimeListener>();
  private summaryListeners = new Set<WatchSummaryListener>();
  private ipcSubscribed = false;
  private hydrateInFlight: Promise<WatchStatsStore> | null = null;
  private lastSerializedSlots = new Map<number, string>();
  private lastPayloads = new Map<number, ActiveWatchPanePayload>();
  private initialDesktopResetSent = false;

  private hasMainSingleWriter(): boolean {
    const api = getLiveHubBridge();
    return Boolean(
      api &&
        typeof api.getWatchStatsSnapshot === 'function' &&
        typeof api.reportDesktopWatchSlot === 'function'
    );
  }

  private getFallback(): WatchStatsTracker {
    if (!this.fallback) {
      this.fallback = new WatchStatsTracker();
    }
    return this.fallback;
  }

  private ensureIpcSubscription(): void {
    if (this.ipcSubscribed) return;
    const api = getLiveHubBridge();
    if (typeof api?.onWatchStatsUpdated !== 'function') return;
    this.ipcSubscribed = true;
    api.onWatchStatsUpdated((snap) => {
      this.applySnapshot(snap);
    });
  }

  private applySnapshot(snap: WatchStatsUpdate): void {
    if (!snap || typeof snap !== 'object' || snap.sequence < this.sequence) return;
    if ('store' in snap) {
      this.store = sanitizeWatchStatsStore(snap.store);
    } else {
      if (snap.sequence === this.sequence) return;
      if (this.sequence < 0 || snap.sequence !== this.sequence + 1 || snap.historyRevision !== this.historyRevision) {
        if (!this.pendingTick || snap.sequence > this.pendingTick.sequence) this.pendingTick = snap;
        if (!this.hydrateInFlight) void this.hydrate().catch(() => {});
        return;
      }
      this.store.updatedAt = snap.updatedAt;
      this.store.daily[snap.today.date] = snap.today;
      Object.assign(this.store.streamers, snap.streamers);
      Object.assign(this.store.totals, snap.totals);
    }
    this.sequence = snap.sequence;
    this.readError = snap.readError ?? null;
    this.historyRevision = snap.historyRevision;
    this.activeStreamerKeys = new Set(snap.activeStreamerKeys || []);
    this.activeSessionSecondsByKey = new Map(
      Object.entries(snap.activeSessionSecondsByKey || {})
    );
    this.activePanes = (snap.activePanes || []).map((p) => ({
      slotIndex: p.slotIndex,
      platform: p.platform,
      roomId: p.roomId,
      ...(p.hostId ? { hostId: p.hostId } : {}),
      channelId: p.channelId ?? null,
      displayName: p.displayName,
      title: p.title,
      category: p.category,
      url: p.url,
      unmuted: p.unmuted,
      solo: p.solo,
    }));

    if (snap.lookup && JSON.stringify(this.lookup) !== JSON.stringify(snap.lookup)) {
      this.lookup = snap.lookup;
      for (const fn of this.summaryListeners) {
        fn(this.lookup);
      }
    }
    for (const fn of this.realtimeListeners) {
      fn(snap);
    }
  }

  async hydrate(): Promise<WatchStatsStore> {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().hydrate();
    }
    this.ensureIpcSubscription();
    if (this.hydrateInFlight) return this.hydrateInFlight;
    const api = getLiveHubBridge()!;
    this.hydrateInFlight = (async () => {
      if (!this.initialDesktopResetSent) {
        this.initialDesktopResetSent = true;
        // Clear any orphan desktop slots from an earlier crashed/reloaded renderer session
        // (strictly preserves external TV leases), then re-push any slots already active in this session.
        await api.clearDesktopWatchSlotsFrom?.(0);
        for (const [slotIdx, payload] of this.lastPayloads.entries()) {
          await api.reportDesktopWatchSlot?.(slotIdx, payload);
        }
      }
      // Keep only the latest tick across a resync. A second gap during the read
      // requires another snapshot, but a contiguous tick can be applied directly.
      do {
        const requested = this.pendingTick;
        this.applySnapshot(await api.getWatchStatsSnapshot!());
        const pending = this.pendingTick;
        this.pendingTick = null;
        if (!pending || pending.sequence <= this.sequence) break;
        if (pending.sequence === this.sequence + 1 && pending.historyRevision === this.historyRevision) {
          this.applySnapshot(pending);
          break;
        }
        if (pending === requested) break;
      } while (true);
      return this.store;
    })().finally(() => {
      this.hydrateInFlight = null;
    });
    return this.hydrateInFlight;
  }

  getStore(): WatchStatsStore {
    if (!this.hasMainSingleWriter()) return this.getFallback().getStore();
    return this.store;
  }

  getLookup(): Record<string, number> {
    if (!this.hasMainSingleWriter()) return this.getFallback().getLookup();
    return this.lookup;
  }

  getHistoryRevision(): number {
    if (!this.hasMainSingleWriter()) return this.getFallback().getHistoryRevision();
    return this.historyRevision;
  }

  getReadError(): string | null {
    if (!this.hasMainSingleWriter()) return this.getFallback().getReadError();
    return this.readError;
  }

  getActiveSnapshot(): ActiveLiveWatchSnapshot {
    if (!this.hasMainSingleWriter()) return this.getFallback().getActiveSnapshot();
    return {
      activeStreamerKeys: this.activeStreamerKeys,
      activeSessionSecondsByKey: this.activeSessionSecondsByKey,
      activePanes: this.activePanes,
    };
  }

  setBossHidden(hidden: boolean): void {
    if (!this.hasMainSingleWriter()) {
      this.getFallback().setBossHidden(hidden);
    }
    // Main process already tracks boss-key transitions directly on mainWatchStatsTracker
  }

  setWindowVisibility(payload: { hidden: boolean; bossHidden?: boolean }): void {
    if (!this.hasMainSingleWriter()) {
      this.getFallback().setWindowVisibility(payload);
    }
    // Main process already tracks BrowserWindow visibility directly on mainWatchStatsTracker
  }

  updateSlot(slotIndex: number, next: ActiveWatchPaneInput | null): void {
    if (!this.hasMainSingleWriter()) {
      this.getFallback().updateSlot(slotIndex, next);
      return;
    }
    this.ensureIpcSubscription();
    const payload = next
      ? {
          slotIndex: next.slotIndex,
          platform: next.platform,
          roomId: next.roomId,
          ...(next.hostId ? { hostId: next.hostId } : {}),
          channelId: next.channelId ?? null,
          displayName: next.displayName,
          title: next.title,
          category: next.category,
          url: next.url,
          unmuted: next.unmuted,
          solo: next.solo,
        }
      : null;
    const serialized = payload ? JSON.stringify(payload) : '';
    if (this.lastSerializedSlots.get(slotIndex) === serialized) return;
    if (payload) {
      this.lastSerializedSlots.set(slotIndex, serialized);
      this.lastPayloads.set(slotIndex, payload);
    } else {
      this.lastPayloads.delete(slotIndex);
      if (!this.lastSerializedSlots.has(slotIndex)) return;
      this.lastSerializedSlots.delete(slotIndex);
    }
    void getLiveHubBridge()?.reportDesktopWatchSlot?.(slotIndex, payload);
  }

  clearInactiveSlotsFrom(visibleSlotCount: number): void {
    if (!this.hasMainSingleWriter()) {
      this.getFallback().clearInactiveSlotsFrom(visibleSlotCount);
      return;
    }
    for (const slot of Array.from(this.lastSerializedSlots.keys())) {
      if (slot >= visibleSlotCount) {
        this.lastSerializedSlots.delete(slot);
        this.lastPayloads.delete(slot);
      }
    }
    void getLiveHubBridge()?.clearDesktopWatchSlotsFrom?.(visibleSlotCount);
  }

  async removeStreamerAsync(
    streamerKey: string,
    memberKeys?: readonly string[]
  ): Promise<void> {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().removeStreamerAsync(streamerKey, memberKeys);
    }
    const snap = await getLiveHubBridge()?.removeWatchStreamer?.(
      streamerKey,
      memberKeys ? [...memberKeys] : undefined
    );
    if (snap) this.applySnapshot(snap);
  }

  removeStreamer(streamerKey: string, memberKeys?: readonly string[]): void {
    void this.removeStreamerAsync(streamerKey, memberKeys);
  }

  async clearAllAsync(): Promise<void> {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().clearAllAsync();
    }
    const snap = await getLiveHubBridge()?.clearAllWatchStats?.();
    if (snap) this.applySnapshot(snap);
  }

  clearAll(): void {
    void this.clearAllAsync();
  }

  async importValidatedStoreAsync(cleanStore: WatchStatsStore): Promise<void> {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().importValidatedStoreAsync(cleanStore);
    }
    const snap = await getLiveHubBridge()?.importWatchStatsStore?.(cleanStore);
    if (snap) this.applySnapshot(snap);
  }

  importValidatedStore(cleanStore: WatchStatsStore): void {
    void this.importValidatedStoreAsync(cleanStore);
  }

  flushNow(): void {
    if (!this.hasMainSingleWriter()) {
      this.getFallback().flushNow();
      return;
    }
    void getLiveHubBridge()?.flushWatchStats?.();
  }

  async flushAsync(options?: WatchStatsSaveOptions): Promise<boolean> {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().flushAsync(options);
    }
    return (await getLiveHubBridge()?.flushWatchStats?.()) ?? true;
  }

  subscribeRealtime(listener: WatchRealtimeListener): () => void {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().subscribeRealtime(listener);
    }
    this.ensureIpcSubscription();
    this.realtimeListeners.add(listener);
    return () => {
      this.realtimeListeners.delete(listener);
    };
  }

  subscribeSummary(listener: WatchSummaryListener): () => void {
    if (!this.hasMainSingleWriter()) {
      return this.getFallback().subscribeSummary(listener);
    }
    this.ensureIpcSubscription();
    this.summaryListeners.add(listener);
    listener(this.lookup);
    return () => {
      this.summaryListeners.delete(listener);
    };
  }
}

export const watchStatsTracker = new RendererWatchStatsBridge();

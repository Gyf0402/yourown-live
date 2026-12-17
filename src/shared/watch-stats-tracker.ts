import {
  buildStreamerSecondsLookup,
  createEmptyWatchStatsStore,
  formatLocalDateKey,
  getStreamerWatchKey,
  recordWatchElapsed,
  removeStreamerFromWatchStats,
  resolveStreamerMemberKeys,
  sanitizeWatchStatsStore,
} from './watch-stats';
import { sanitizeXiaohongshuHostId } from './platforms';
import type {
  ActiveWatchPaneInput,
  ActiveWatchSessionState,
} from './watch-stats';
import type {
  ActiveWatchPanePayload,
  LiveHubAPI,
  WatchStatsLoadResult,
  WatchStatsSaveOptions,
  WatchStatsSaveResult,
  WatchStatsStore,
  WatchStatsSyncSnapshot,
  WatchStatsUpdate,
} from './types';

export type WatchRealtimeListener = (update: WatchStatsUpdate) => void;
export type WatchSummaryListener = (lookup: Record<string, number>) => void;

const DEFAULT_AUTO_FLUSH_INTERVAL_MS = 25_000;
const DEFAULT_SUMMARY_BROADCAST_INTERVAL_MS = 60_000;
const DEFAULT_RETRY_SAVE_DELAY_MS = 4_000;

export interface ActiveLiveWatchSnapshot {
  activeStreamerKeys: Set<string>;
  activeSessionSecondsByKey: Map<string, number>;
  activePanes: ActiveWatchPaneInput[];
}

interface RecordedTickEntry {
  seq: number;
  panes: ActiveWatchPaneInput[];
  rawElapsedSeconds: number;
  nowMs: number;
}

export interface WatchStatsTrackerOptions {
  loadStats?: () => Promise<WatchStatsLoadResult | WatchStatsStore>;
  saveStats?: (
    store: WatchStatsStore,
    options?: WatchStatsSaveOptions
  ) => Promise<WatchStatsSaveResult | void>;
  nowFn?: () => number;
  isDocumentHiddenFn?: () => boolean;
  autoFlushIntervalMs?: number;
  summaryBroadcastIntervalMs?: number;
  retrySaveDelayMs?: number;
}

function normalizeLoadResult(raw: WatchStatsLoadResult | WatchStatsStore | null | undefined): WatchStatsLoadResult {
  if (raw && typeof raw === 'object' && 'store' in raw) {
    return {
      store: sanitizeWatchStatsStore(raw.store),
      readError: typeof raw.readError === 'string' ? raw.readError : undefined,
    };
  }
  return {
    store: sanitizeWatchStatsStore(raw),
  };
}

function normalizeSaveResult(raw: WatchStatsSaveResult | void): WatchStatsSaveResult {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    return raw;
  }
  return { ok: true };
}

export class WatchStatsTracker {
  private readonly loadStatsFn: () => Promise<WatchStatsLoadResult | WatchStatsStore>;
  private readonly saveStatsFn: (
    store: WatchStatsStore,
    options?: WatchStatsSaveOptions
  ) => Promise<WatchStatsSaveResult | void>;
  private readonly nowFn: () => number;
  private readonly isDocHiddenFn: () => boolean;
  private readonly autoFlushIntervalMs: number;
  private readonly summaryBroadcastIntervalMs: number;
  private readonly retrySaveDelayMs: number;

  private store: WatchStatsStore;
  private hydrated = false;
  private hydratePromise: Promise<WatchStatsStore> | null = null;
  private readError: string | null = null;
  private preHydrationTicks: RecordedTickEntry[] = [];
  private unmergedRecoveryTicks: RecordedTickEntry[] = [];

  private bossHidden = false;
  private windowHidden = false;
  private activeSlots = new Map<number, ActiveWatchPaneInput>();
  private externalLeases = new Map<
    string,
    { pane: ActiveWatchPaneInput; expiresAt: number }
  >();
  private leaseExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sessionMap = new Map<string, ActiveWatchSessionState>();

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private retrySaveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTickAt: number | null = null;
  private lastFlushAt = 0;
  private lastSummaryBroadcastAt = 0;
  private lastObservedDateKey = '';

  private mutationSeq = 0;
  private savedSeq = 0;
  private forceNextSave = false;
  private historyRevision = 0;
  private syncSequence = 0;
  private inFlightFlush: Promise<boolean> | null = null;

  private realtimeListeners = new Set<WatchRealtimeListener>();
  private summaryListeners = new Set<WatchSummaryListener>();
  private cachedLookup: Record<string, number> = {};

  constructor(options: WatchStatsTrackerOptions = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.isDocHiddenFn =
      options.isDocumentHiddenFn ??
      (() => typeof document !== 'undefined' && Boolean(document.hidden));
    this.loadStatsFn =
      options.loadStats ??
      (async () => {
        const api =
          typeof window !== 'undefined'
            ? (window as unknown as { livehub?: Partial<LiveHubAPI> }).livehub
            : undefined;
        if (typeof api?.loadWatchStats === 'function') {
          return api.loadWatchStats();
        }
        return { store: createEmptyWatchStatsStore(this.nowFn()) };
      });
    this.saveStatsFn =
      options.saveStats ??
      (async (store, saveOpts) => {
        const api =
          typeof window !== 'undefined'
            ? (window as unknown as { livehub?: Partial<LiveHubAPI> }).livehub
            : undefined;
        if (typeof api?.saveWatchStats === 'function') {
          return api.saveWatchStats(store, saveOpts);
        }
        return { ok: true };
      });
    this.autoFlushIntervalMs = options.autoFlushIntervalMs ?? DEFAULT_AUTO_FLUSH_INTERVAL_MS;
    this.summaryBroadcastIntervalMs =
      options.summaryBroadcastIntervalMs ?? DEFAULT_SUMMARY_BROADCAST_INTERVAL_MS;
    this.retrySaveDelayMs = options.retrySaveDelayMs ?? DEFAULT_RETRY_SAVE_DELAY_MS;

    const now = this.nowFn();
    this.store = createEmptyWatchStatsStore(now);
    this.lastObservedDateKey = formatLocalDateKey(now);
  }

  hydrate(): Promise<WatchStatsStore> {
    if (this.hydrated) {
      return Promise.resolve(this.store);
    }
    if (this.hydratePromise) {
      return this.hydratePromise;
    }

    this.hydratePromise = (async () => {
      let loadedRes: WatchStatsLoadResult;
      try {
        const raw = await this.loadStatsFn();
        loadedRes = normalizeLoadResult(raw);
      } catch (err) {
        loadedRes = {
          store: createEmptyWatchStatsStore(this.nowFn()),
          readError: err instanceof Error ? err.message : String(err),
        };
      }

      // Rebuild store & sessionMap from loaded base, then replay any early pre-hydration playback ticks
      this.store = sanitizeWatchStatsStore(loadedRes.store, this.nowFn());
      this.readError = loadedRes.readError ?? null;
      this.sessionMap.clear();
      this.unmergedRecoveryTicks = [];

      const earlyTicks = this.preHydrationTicks;
      this.preHydrationTicks = [];
      let replayedAny = false;
      for (const entry of earlyTicks) {
        const ok = recordWatchElapsed(
          this.store,
          entry.panes,
          entry.rawElapsedSeconds,
          entry.nowMs,
          this.sessionMap
        );
        if (ok) {
          replayedAny = true;
          if (this.readError !== null) {
            this.unmergedRecoveryTicks.push(entry);
          }
        }
      }

      this.hydrated = true;
      this.hydratePromise = null;
      this.lastObservedDateKey = formatLocalDateKey(this.nowFn());
      this.historyRevision += 1;

      if (replayedAny) {
        this.mutationSeq += 1;
      }

      this.refreshLookupAndNotifySummary();
      this.notifyRealtime();

      if (this.mutationSeq > this.savedSeq) {
        void this.flushAsync();
      }

      return this.store;
    })();

    return this.hydratePromise;
  }

  getStore(): WatchStatsStore {
    return this.store;
  }

  getLookup(): Record<string, number> {
    return this.cachedLookup;
  }

  getHistoryRevision(): number {
    return this.historyRevision;
  }

  getReadError(): string | null {
    return this.readError;
  }

  hasUnsavedChanges(): boolean {
    return this.mutationSeq > this.savedSeq || this.forceNextSave;
  }

  getActiveSnapshot(): ActiveLiveWatchSnapshot {
    const eligible = this.getEligiblePanes();
    const activeStreamerKeys = new Set<string>();
    const activeSessionSecondsByKey = new Map<string, number>();
    for (const p of eligible) {
      const key = getStreamerWatchKey(p.platform, p.roomId);
      activeStreamerKeys.add(key);
      const sess = this.sessionMap.get(key);
      if (sess) {
        activeSessionSecondsByKey.set(key, Math.round(sess.currentSessionSeconds));
      }
    }
    return {
      activeStreamerKeys,
      activeSessionSecondsByKey,
      activePanes: eligible,
    };
  }

  getSyncSnapshot(): WatchStatsSyncSnapshot {
    const active = this.getActiveSnapshot();
    const sessionObj: Record<string, number> = {};
    for (const [k, sec] of active.activeSessionSecondsByKey.entries()) {
      sessionObj[k] = sec;
    }
    const activePanes: ActiveWatchPanePayload[] = active.activePanes.map((p) => ({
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
    return {
      sequence: this.syncSequence,
      store: this.store,
      readError: this.readError,
      historyRevision: this.historyRevision,
      lookup: this.cachedLookup,
      activeStreamerKeys: Array.from(active.activeStreamerKeys),
      activeSessionSecondsByKey: sessionObj,
      activePanes,
    };
  }

  setBossHidden(hidden: boolean): void {
    this.setWindowVisibility({ hidden: this.windowHidden, bossHidden: hidden });
  }

  setWindowHidden(hidden: boolean): void {
    this.setWindowVisibility({ hidden, bossHidden: this.bossHidden });
  }

  setWindowVisibility(payload: { hidden: boolean; bossHidden?: boolean }): void {
    const nextWindowHidden = Boolean(payload.hidden);
    const nextBossHidden =
      typeof payload.bossHidden === 'boolean' ? payload.bossHidden : this.bossHidden;
    if (nextWindowHidden === this.windowHidden && nextBossHidden === this.bossHidden) {
      return;
    }

    const now = this.nowFn();
    // Settle elapsed time under the PREVIOUS visibility state before changing eligibility
    this.settleCurrentTick(now);

    this.windowHidden = nextWindowHidden;
    this.bossHidden = nextBossHidden;
    this.syncTicker(now);
    this.notifyRealtime();

    if ((this.windowHidden || this.bossHidden) && this.hasUnsavedChanges()) {
      void this.flushAsync();
    }
  }

  updateSlot(slotIndex: number, next: ActiveWatchPaneInput | null): void {
    const prev = this.activeSlots.get(slotIndex) ?? null;
    const prevKey = prev ? getStreamerWatchKey(prev.platform, prev.roomId) : null;
    const nextKey = next ? getStreamerWatchKey(next.platform, next.roomId) : null;
    const now = this.nowFn();

    if (
      prevKey !== nextKey ||
      (prev && next && (prev.unmuted !== next.unmuted || prev.solo !== next.solo))
    ) {
      this.settleCurrentTick(now);
    }

    if (!next) {
      if (!prev) return;
      this.activeSlots.delete(slotIndex);
      this.syncTicker(now);
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
      return;
    }

    this.activeSlots.set(slotIndex, next);
    if (this.hydrated && nextKey && next.platform === 'xiaohongshu') {
      const cleanHost = sanitizeXiaohongshuHostId(next.hostId);
      const existingRec = this.store.streamers[nextKey];
      if (cleanHost && existingRec && !existingRec.hostId) {
        existingRec.hostId = cleanHost;
        this.historyRevision += 1;
        this.mutationSeq += 1;
        this.refreshLookupAndNotifySummary(now);
        this.notifyRealtime();
      }
    }
    this.syncTicker(now);
    if (prevKey !== nextKey) {
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (prevKey && this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
    } else if (
      prev &&
      (prev.displayName !== next.displayName ||
        prev.unmuted !== next.unmuted ||
        prev.title !== next.title ||
        prev.category !== next.category)
    ) {
      this.notifyRealtime();
    }
  }

  clearInactiveSlotsFrom(visibleSlotCount: number): void {
    const now = this.nowFn();
    let changed = false;
    for (const slot of Array.from(this.activeSlots.keys())) {
      if (slot >= visibleSlotCount) {
        if (!changed) {
          this.settleCurrentTick(now);
          changed = true;
        }
        this.activeSlots.delete(slot);
      }
    }
      if (changed) {
      this.syncTicker(now);
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
    }
  }

  /**
   * Register or refresh an external playback lease (e.g. a paired TV receiver reporting real
   * media-time progress). External leases are NOT suppressed by desktop minimize or boss-key hide,
   * and expire automatically if heartbeats stop arriving within `ttlMs`.
   */
  updateExternalLease(
    leaseId: string,
    next: ActiveWatchPaneInput | null,
    ttlMs = 7_500
  ): void {
    const cleanId = leaseId.trim();
    if (!cleanId) return;
    const now = this.nowFn();
    this.pruneExpiredExternalLeases(now);

    const prevEntry = this.externalLeases.get(cleanId) ?? null;
    const prev = prevEntry?.pane ?? null;
    const prevKey = prev ? getStreamerWatchKey(prev.platform, prev.roomId) : null;
    const nextKey = next ? getStreamerWatchKey(next.platform, next.roomId) : null;

    if (
      prevKey !== nextKey ||
      (prev && next && (prev.unmuted !== next.unmuted || prev.solo !== next.solo))
    ) {
      this.settleCurrentTick(now);
    }

    const oldTimer = this.leaseExpiryTimers.get(cleanId);
    if (oldTimer) {
      clearTimeout(oldTimer);
      this.leaseExpiryTimers.delete(cleanId);
    }

    if (!next) {
      if (!prevEntry) return;
      this.externalLeases.delete(cleanId);
      this.syncTicker(now);
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
      return;
    }

    const safeTtl = Math.max(1_000, ttlMs);
    const expiresAt = now + safeTtl;
    this.externalLeases.set(cleanId, { pane: next, expiresAt });

    if (this.hydrated && nextKey && next.platform === 'xiaohongshu') {
      const cleanHost = sanitizeXiaohongshuHostId(next.hostId);
      const existingRec = this.store.streamers[nextKey];
      if (cleanHost && existingRec && !existingRec.hostId) {
        existingRec.hostId = cleanHost;
        this.historyRevision += 1;
        this.mutationSeq += 1;
      }
    }

    const expTimer = setTimeout(() => {
      this.leaseExpiryTimers.delete(cleanId);
      this.pruneExpiredExternalLeases(this.nowFn());
    }, safeTtl + 60);
    if (typeof (expTimer as unknown as { unref?: () => void }).unref === 'function') {
      (expTimer as unknown as { unref: () => void }).unref();
    }
    this.leaseExpiryTimers.set(cleanId, expTimer);

    this.syncTicker(now);
    if (prevKey !== nextKey) {
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (prevKey && this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
    } else if (
      prev &&
      (prev.displayName !== next.displayName ||
        prev.unmuted !== next.unmuted ||
        prev.title !== next.title ||
        prev.category !== next.category)
    ) {
      this.notifyRealtime();
    }
  }

  clearExternalLeases(prefix?: string): void {
    const now = this.nowFn();
    let changed = false;
    for (const key of Array.from(this.externalLeases.keys())) {
      if (!prefix || key.startsWith(prefix)) {
        if (!changed) {
          this.settleCurrentTick(now);
          changed = true;
        }
        this.externalLeases.delete(key);
        const timer = this.leaseExpiryTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          this.leaseExpiryTimers.delete(key);
        }
      }
    }
    if (changed) {
      this.syncTicker(now);
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
    }
  }

  private pruneExpiredExternalLeases(now: number): void {
    if (this.externalLeases.size === 0) return;
    let earliestExpired: number | null = null;
    for (const entry of this.externalLeases.values()) {
      if (entry.expiresAt <= now) {
        if (earliestExpired === null || entry.expiresAt < earliestExpired) {
          earliestExpired = entry.expiresAt;
        }
      }
    }
    if (earliestExpired === null) return;

    // Settle active slice strictly up to lease expiry timestamp before dropping expired leases
    if (this.lastTickAt !== null && earliestExpired > this.lastTickAt) {
      this.settleCurrentTick(earliestExpired);
    }

    let removed = false;
    for (const [id, entry] of Array.from(this.externalLeases.entries())) {
      if (entry.expiresAt <= now) {
        this.externalLeases.delete(id);
        const timer = this.leaseExpiryTimers.get(id);
        if (timer) {
          clearTimeout(timer);
          this.leaseExpiryTimers.delete(id);
        }
        removed = true;
      }
    }
    if (removed) {
      this.syncTicker(now);
      this.refreshLookupAndNotifySummary(now);
      this.notifyRealtime();
      if (this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
    }
  }

  async removeStreamerAsync(
    streamerKey: string,
    memberKeys?: readonly string[]
  ): Promise<void> {
    if (!this.hydrated) {
      await this.hydrate();
    }
    const now = this.nowFn();
    this.settleCurrentTick(now);
    const normKey = streamerKey.trim().toLowerCase();
    const removedKeys = resolveStreamerMemberKeys(this.store, normKey, memberKeys);
    this.store = removeStreamerFromWatchStats(this.store, normKey, now, removedKeys);
    for (const k of removedKeys) {
      this.sessionMap.delete(k);
    }
    this.preHydrationTicks = this.preHydrationTicks
      .map((t) => ({
        ...t,
        panes: t.panes.filter(
          (p) => !removedKeys.has(getStreamerWatchKey(p.platform, p.roomId))
        ),
      }))
      .filter((t) => t.panes.length > 0);
    this.unmergedRecoveryTicks = this.unmergedRecoveryTicks
      .map((t) => ({
        ...t,
        panes: t.panes.filter(
          (p) => !removedKeys.has(getStreamerWatchKey(p.platform, p.roomId))
        ),
      }))
      .filter((t) => t.panes.length > 0);
    this.historyRevision += 1;
    this.mutationSeq += 1;
    this.refreshLookupAndNotifySummary(now);
    this.notifyRealtime();
    await this.flushAsync();
  }

  removeStreamer(streamerKey: string, memberKeys?: readonly string[]): void {
    void this.removeStreamerAsync(streamerKey, memberKeys);
  }

  async clearAllAsync(): Promise<void> {
    if (!this.hydrated) {
      await this.hydrate();
    }
    const now = this.nowFn();
    this.store = createEmptyWatchStatsStore(now);
    this.sessionMap.clear();
    this.preHydrationTicks = [];
    this.unmergedRecoveryTicks = [];
    this.readError = null;
    if (this.tickTimer !== null) {
      this.lastTickAt = now;
    } else {
      this.lastTickAt = null;
    }
    this.historyRevision += 1;
    this.mutationSeq += 1;
    this.forceNextSave = true;
    this.refreshLookupAndNotifySummary(now);
    this.notifyRealtime();
    await this.flushAsync({ forceReplace: true });
  }

  clearAll(): void {
    void this.clearAllAsync();
  }

  async importValidatedStoreAsync(cleanStore: WatchStatsStore): Promise<void> {
    if (!this.hydrated) {
      await this.hydrate();
    }
    const now = this.nowFn();
    this.store = sanitizeWatchStatsStore(cleanStore, now);
    // Reset active session state & tick baseline so pre-import playback never leaks into restored history
    this.sessionMap.clear();
    this.preHydrationTicks = [];
    this.unmergedRecoveryTicks = [];
    this.readError = null;
    if (this.tickTimer !== null) {
      this.lastTickAt = now;
    } else {
      this.lastTickAt = null;
    }
    this.historyRevision += 1;
    this.mutationSeq += 1;
    this.forceNextSave = true;
    this.refreshLookupAndNotifySummary(now);
    this.notifyRealtime();
    await this.flushAsync({ forceReplace: true });
  }

  importValidatedStore(cleanStore: WatchStatsStore): void {
    void this.importValidatedStoreAsync(cleanStore);
  }

  flushNow(): void {
    void this.flushAsync();
  }

  async flushAsync(options?: WatchStatsSaveOptions): Promise<boolean> {
    const now = this.nowFn();
    this.settleCurrentTick(now);

    if (!this.hydrated) {
      await this.hydrate();
    }

    if (this.inFlightFlush) {
      await this.inFlightFlush;
      if (!this.hasUnsavedChanges() && !options?.forceReplace) {
        return true;
      }
    }

    const run = async (): Promise<boolean> => {
      this.clearRetrySaveTimer();

      while (this.mutationSeq > this.savedSeq || this.forceNextSave || options?.forceReplace) {
        const targetSeq = this.mutationSeq;
        const useForce = Boolean(options?.forceReplace || this.forceNextSave);
        // Clear single-shot caller force flag after first iteration
        options = undefined;

        const snapshot = sanitizeWatchStatsStore(this.store, this.nowFn());
        let res: WatchStatsSaveResult;
        try {
          res = normalizeSaveResult(
            await this.saveStatsFn(snapshot, useForce ? { forceReplace: true } : undefined)
          );
        } catch (err) {
          res = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }

        if (!res.ok) {
          this.scheduleRetryFlush();
          return false;
        }

        this.savedSeq = Math.max(this.savedSeq, targetSeq);
        if (useForce) {
          this.forceNextSave = false;
        }
        this.lastFlushAt = this.nowFn();

        if (res.recoveredStore) {
          // Startup transient read lock cleared: adopt merged history + replay any ticks recorded after targetSeq
          const postTargetTicks = this.unmergedRecoveryTicks.filter((t) => t.seq > targetSeq);
          this.unmergedRecoveryTicks = [];
          this.readError = null;
          this.store = sanitizeWatchStatsStore(res.recoveredStore, this.nowFn());
          for (const t of postTargetTicks) {
            recordWatchElapsed(this.store, t.panes, t.rawElapsedSeconds, t.nowMs, this.sessionMap);
          }
          this.historyRevision += 1;
          this.refreshLookupAndNotifySummary();
          this.notifyRealtime();
        }
      }

      return true;
    };

    const p = run().finally(() => {
      if (this.inFlightFlush === p) {
        this.inFlightFlush = null;
      }
    });
    this.inFlightFlush = p;
    return p;
  }

  /** Manual tick stepping for deterministic unit tests. */
  stepTickForTest(now = this.nowFn()): void {
    this.onTick(now);
  }

  dispose(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const timer of this.leaseExpiryTimers.values()) {
      clearTimeout(timer);
    }
    this.leaseExpiryTimers.clear();
    this.clearRetrySaveTimer();
    this.lastTickAt = null;
  }

  subscribeRealtime(listener: WatchRealtimeListener): () => void {
    this.realtimeListeners.add(listener);
    return () => {
      this.realtimeListeners.delete(listener);
    };
  }

  subscribeSummary(listener: WatchSummaryListener): () => void {
    this.summaryListeners.add(listener);
    listener(this.cachedLookup);
    return () => {
      this.summaryListeners.delete(listener);
    };
  }

  private getEligiblePanes(now = this.nowFn()): ActiveWatchPaneInput[] {
    const list: ActiveWatchPaneInput[] = [];
    if (!this.bossHidden && this.activeSlots.size > 0) {
      const isHidden = this.windowHidden || this.isDocHiddenFn();
      for (const pane of this.activeSlots.values()) {
        if (isHidden && !pane.unmuted) continue;
        list.push(pane);
      }
    }
    if (this.externalLeases.size > 0) {
      for (const entry of this.externalLeases.values()) {
        if (entry.expiresAt > now) {
          list.push(entry.pane);
        }
      }
    }
    return list;
  }

  private syncTicker(now = this.nowFn()): void {
    const shouldRun = this.getEligiblePanes(now).length > 0;
    if (shouldRun && this.tickTimer === null) {
      this.lastTickAt = now;
      this.tickTimer = setInterval(() => {
        this.onTick();
      }, 1000);
    } else if (!shouldRun && this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
      this.lastTickAt = null;
    }
  }

  private recordEligibleSlice(
    eligible: ReadonlyArray<ActiveWatchPaneInput>,
    rawElapsed: number,
    now: number
  ): boolean {
    const paneCopy = eligible.map((p) => ({ ...p }));
    const recorded = recordWatchElapsed(
      this.store,
      paneCopy,
      rawElapsed,
      now,
      this.sessionMap
    );
    if (!recorded) return false;

    const todayKey = formatLocalDateKey(now);
    if (todayKey !== this.lastObservedDateKey) {
      this.lastObservedDateKey = todayKey;
      this.historyRevision += 1;
    }

    this.mutationSeq += 1;
    const entry: RecordedTickEntry = {
      seq: this.mutationSeq,
      panes: paneCopy,
      rawElapsedSeconds: rawElapsed,
      nowMs: now,
    };

    if (!this.hydrated) {
      this.preHydrationTicks.push(entry);
    } else if (this.readError !== null) {
      this.unmergedRecoveryTicks.push(entry);
    }

    return true;
  }

  private settleCurrentTick(now = this.nowFn()): void {
    if (this.lastTickAt === null) return;
    const rawElapsed = (now - this.lastTickAt) / 1000;
    this.lastTickAt = now;
    if (rawElapsed < 0.25) return;
    const eligible = this.getEligiblePanes(now - 1);
    if (eligible.length === 0) return;
    this.recordEligibleSlice(eligible, rawElapsed, now);
  }

  private onTick(now = this.nowFn()): void {
    this.pruneExpiredExternalLeases(now);
    const prev = this.lastTickAt ?? now - 1000;
    this.lastTickAt = now;
    const rawElapsed = (now - prev) / 1000;
    if (rawElapsed <= 0) return;

    const eligible = this.getEligiblePanes(now);
    if (eligible.length === 0) {
      this.syncTicker(now);
      return;
    }

    const previousDaily = this.store.daily;
    const previousRevision = this.historyRevision;
    const recorded = this.recordEligibleSlice(eligible, rawElapsed, now);
    if (!recorded) return;

    const refreshSummary = now - this.lastSummaryBroadcastAt >= this.summaryBroadcastIntervalMs;
    if (refreshSummary) {
      this.refreshLookupAndNotifySummary(now);
    }
    // First tick of the day may prune old buckets and change the archived totals.
    const ordinaryTick = previousRevision === this.historyRevision && previousDaily === this.store.daily;
    this.notifyRealtime(ordinaryTick, refreshSummary);

    if (this.hydrated && now - this.lastFlushAt >= this.autoFlushIntervalMs) {
      void this.flushAsync();
    }
  }

  private scheduleRetryFlush(): void {
    if (this.retrySaveTimer !== null || this.retrySaveDelayMs <= 0) return;
    this.retrySaveTimer = setTimeout(() => {
      this.retrySaveTimer = null;
      if (this.hasUnsavedChanges()) {
        void this.flushAsync();
      }
    }, this.retrySaveDelayMs);
  }

  private clearRetrySaveTimer(): void {
    if (this.retrySaveTimer !== null) {
      clearTimeout(this.retrySaveTimer);
      this.retrySaveTimer = null;
    }
  }

  private refreshLookupAndNotifySummary(now = this.nowFn()): void {
    this.lastSummaryBroadcastAt = now;
    this.cachedLookup = buildStreamerSecondsLookup(this.store);
    for (const fn of this.summaryListeners) {
      fn(this.cachedLookup);
    }
  }

  private notifyRealtime(ordinaryTick = false, includeSummary = false): void {
    this.syncSequence++;
    if (!this.realtimeListeners.size) return;
    const snapshot = this.getSyncSnapshot();
    const today = this.store.daily[this.lastObservedDateKey];
    let update: WatchStatsUpdate = snapshot;
    if (ordinaryTick && today) {
      const { store, lookup, ...live } = snapshot;
      const { wallClockSeconds, streamSeconds, unmutedSeconds, hourlyWallSeconds } = store.totals;
      const streamers: WatchStatsStore['streamers'] = {};
      for (const key of live.activeStreamerKeys) {
        if (store.streamers[key]) streamers[key] = store.streamers[key];
      }
      update = {
        ...live, updatedAt: store.updatedAt, today, streamers,
        totals: { wallClockSeconds, streamSeconds, unmutedSeconds, hourlyWallSeconds },
        ...(includeSummary ? { lookup } : {}),
      };
    }
    for (const fn of this.realtimeListeners) {
      fn(update);
    }
  }
}

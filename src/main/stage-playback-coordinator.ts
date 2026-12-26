import crypto from 'node:crypto';
import type { ActiveWatchPanePayload } from '../shared/types';

export type StagePlaybackOwner = 'main' | 'dock';

export interface StagePlaybackLease {
  leaseId: string;
  roomKey: string;
  canonicalRoomKey?: string;
  slotIndex: number;
  owner: StagePlaybackOwner;
  bindingGeneration: number;
  sessionId: string;
  acquiredAt: number;
  state: 'active' | 'revoking' | 'released';
}

export interface AcquireStageLeaseRequest {
  owner: StagePlaybackOwner;
  slotIndex: number;
  roomKey: string;
  bindingGeneration: number;
  sessionId: string;
}

export type AcquireStageLeaseResult =
  | { ok: true; lease: StagePlaybackLease }
  | {
      ok: false;
      reason:
        | 'boss-hidden'
        | 'dock-suspended'
        | 'cast-suspended'
        | 'invalid-request'
        | 'superseded'
        | 'revocation-failed';
    };

export interface StagePlaybackGlobalState {
  bossHidden: boolean;
  miniActive: boolean;
  castSuspendedSlotIndex: number | null;
  mainVisible: boolean;
  dockVisible: boolean;
}

export interface StagePlaybackCoordinatorOptions {
  /** Timeout waiting for renderer teardown ACK during cross-window handoff. */
  revokeTimeoutMs?: number;
  /** Sends revocation notice to target renderer window so it tears down its DirectPlayer and ACKs. */
  onRevokeLeases?: (
    owner: StagePlaybackOwner,
    leaseIds: string[],
    reason: string
  ) => void;
  /**
   * Invoked when an owner fails to ACK revocation before `revokeTimeoutMs`.
   * For `'dock'`, the host should destroy/recover the unresponsive dock webContents before resolving,
   * ensuring the same room never streams twice concurrently.
   */
  onOwnerUnresponsive?: (
    owner: StagePlaybackOwner,
    timedOutLeases: StagePlaybackLease[]
  ) => Promise<boolean> | boolean;
  /** Forwards validated watch-stats slot updates to the authoritative WatchStatsTracker. */
  onWatchStatsSlotUpdate?: (slotIndex: number, payload: ActiveWatchPanePayload | null) => void;
  now?: () => number;
}

export interface StagePlaybackDiagnostics {
  activeDesktopPlaybackLeases: number;
  activeMainPlaybackLeases: number;
  activeDockPlaybackLeases: number;
  revokingLeases: number;
  forcedTimeoutRecoveries: number;
}

interface PendingRevocation {
  lease: StagePlaybackLease;
  resolve: (acked: boolean) => void;
  promise: Promise<boolean>;
  timer: NodeJS.Timeout;
}

function normalizeRoomKey(roomKey: string): string {
  return roomKey.trim().toLowerCase();
}

function ownerSlotKey(owner: StagePlaybackOwner, slotIndex: number): string {
  return `${owner}:${slotIndex}`;
}

/**
 * Main-process playback ownership & WatchStats lease arbiter across Main and StageDock windows.
 *
 * Core invariants:
 * - At most ONE active playback lease exists per `roomKey` across both desktop windows.
 * - Cross-window swap revokes the old owner and awaits teardown ACK (or unresponsive recovery)
 *   before granting the new owner a lease.
 * - Boss key, Mini mode, and Cast local-suspend are enforced centrally and immediately revoke
 *   ineligible leases.
 * - WatchStats slot reports are strictly validated against active lease ownership so an old
 *   dock unmount can never wipe WatchStats for a slot promoted to main.
 */
export class StagePlaybackCoordinator {
  private readonly revokeTimeoutMs: number;
  private readonly now: () => number;
  private leasesById = new Map<string, StagePlaybackLease>();
  private activeLeaseIdByRoom = new Map<string, string>();
  private activeLeaseIdByOwnerSlot = new Map<string, string>();
  private pendingRevocations = new Map<string, PendingRevocation>();
  private latestAcquireSeqByOwnerSlot = new Map<string, number>();
  private watchStatsOwnerBySlot = new Map<number, string>(); // slotIndex -> leaseId
  private forcedTimeoutRecoveries = 0;

  private globalState: StagePlaybackGlobalState = {
    bossHidden: false,
    miniActive: false,
    castSuspendedSlotIndex: null,
    mainVisible: true,
    dockVisible: false,
  };

  constructor(private readonly options: StagePlaybackCoordinatorOptions = {}) {
    this.revokeTimeoutMs = Math.max(50, options.revokeTimeoutMs ?? 1500);
    this.now = options.now ?? (() => Date.now());
  }

  public getGlobalState(): Readonly<StagePlaybackGlobalState> {
    return { ...this.globalState };
  }

  public getActiveLeases(owner?: StagePlaybackOwner): StagePlaybackLease[] {
    const out: StagePlaybackLease[] = [];
    for (const lease of this.leasesById.values()) {
      if (lease.state !== 'active') continue;
      if (owner && lease.owner !== owner) continue;
      out.push({ ...lease });
    }
    return out;
  }

  public getLease(leaseId: string): StagePlaybackLease | null {
    const lease = this.leasesById.get(leaseId);
    return lease ? { ...lease } : null;
  }

  public getDiagnostics(): StagePlaybackDiagnostics {
    let activeMainPlaybackLeases = 0;
    let activeDockPlaybackLeases = 0;
    let revokingLeases = 0;
    for (const lease of this.leasesById.values()) {
      if (lease.state === 'active') {
        if (lease.owner === 'main') activeMainPlaybackLeases += 1;
        else activeDockPlaybackLeases += 1;
      } else if (lease.state === 'revoking') {
        revokingLeases += 1;
      }
    }
    return {
      activeDesktopPlaybackLeases: activeMainPlaybackLeases + activeDockPlaybackLeases,
      activeMainPlaybackLeases,
      activeDockPlaybackLeases,
      revokingLeases,
      forcedTimeoutRecoveries: this.forcedTimeoutRecoveries,
    };
  }

  private checkEligibility(
    owner: StagePlaybackOwner,
    slotIndex: number
  ): 'ok' | 'boss-hidden' | 'dock-suspended' | 'cast-suspended' {
    if (this.globalState.bossHidden) return 'boss-hidden';
    if (this.globalState.castSuspendedSlotIndex === slotIndex) return 'cast-suspended';
    if (owner === 'dock' && (this.globalState.miniActive || !this.globalState.dockVisible)) {
      return 'dock-suspended';
    }
    return 'ok';
  }

  public async acquireLease(rawReq: AcquireStageLeaseRequest): Promise<AcquireStageLeaseResult> {
    const owner = rawReq.owner;
    const slotIndex = rawReq.slotIndex;
    const roomKey = typeof rawReq.roomKey === 'string' ? normalizeRoomKey(rawReq.roomKey) : '';
    const sessionId = typeof rawReq.sessionId === 'string' ? rawReq.sessionId.trim() : '';
    const bindingGeneration = rawReq.bindingGeneration;

    if (
      (owner !== 'main' && owner !== 'dock') ||
      !Number.isInteger(slotIndex) ||
      slotIndex < 0 ||
      !roomKey ||
      !sessionId ||
      !Number.isInteger(bindingGeneration) ||
      bindingGeneration < 0
    ) {
      return { ok: false, reason: 'invalid-request' };
    }

    const initialCheck = this.checkEligibility(owner, slotIndex);
    if (initialCheck !== 'ok') {
      return { ok: false, reason: initialCheck };
    }

    const osKey = ownerSlotKey(owner, slotIndex);
    const existingSameSlotId = this.activeLeaseIdByOwnerSlot.get(osKey);
    if (existingSameSlotId) {
      const existing = this.leasesById.get(existingSameSlotId);
      if (
        existing &&
        existing.state === 'active' &&
        existing.roomKey === roomKey &&
        existing.bindingGeneration === bindingGeneration &&
        existing.sessionId === sessionId
      ) {
        // Mint a fresh unique leaseId for each acquire call so an overlapping/cancelled
        // StrictMode effect releasing the previous leaseId can never kill the newer holder.
        const replacement: StagePlaybackLease = {
          ...existing,
          leaseId: crypto.randomUUID(),
          acquiredAt: this.now(),
          state: 'active',
        };
        this.leasesById.delete(existing.leaseId);
        existing.state = 'released';
        this.leasesById.set(replacement.leaseId, replacement);
        if (this.activeLeaseIdByRoom.get(existing.roomKey) === existing.leaseId) {
          this.activeLeaseIdByRoom.set(replacement.roomKey, replacement.leaseId);
        }
        if (existing.canonicalRoomKey && this.activeLeaseIdByRoom.get(existing.canonicalRoomKey) === existing.leaseId) {
          this.activeLeaseIdByRoom.set(existing.canonicalRoomKey, replacement.leaseId);
        }
        this.activeLeaseIdByOwnerSlot.set(osKey, replacement.leaseId);
        if (this.watchStatsOwnerBySlot.get(slotIndex) === existing.leaseId) {
          this.watchStatsOwnerBySlot.set(slotIndex, replacement.leaseId);
        }
        return { ok: true, lease: { ...replacement } };
      }
    }

    const seq = (this.latestAcquireSeqByOwnerSlot.get(osKey) ?? 0) + 1;
    this.latestAcquireSeqByOwnerSlot.set(osKey, seq);

    // Loop until all conflicting active/revoking leases for this room or slot are completely cleared.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const conflicts = this.collectConflicts(owner, slotIndex, roomKey);
      if (conflicts.length === 0) break;

      const cleared = await this.revokeAndAwait(conflicts, 'handoff');
      if (!cleared) {
        return { ok: false, reason: 'revocation-failed' };
      }
      if (this.latestAcquireSeqByOwnerSlot.get(osKey) !== seq) {
        return { ok: false, reason: 'superseded' };
      }
      const recheck = this.checkEligibility(owner, slotIndex);
      if (recheck !== 'ok') {
        return { ok: false, reason: recheck };
      }
    }

    if (this.latestAcquireSeqByOwnerSlot.get(osKey) !== seq) {
      return { ok: false, reason: 'superseded' };
    }
    const finalCheck = this.checkEligibility(owner, slotIndex);
    if (finalCheck !== 'ok') {
      return { ok: false, reason: finalCheck };
    }
    if (this.collectConflicts(owner, slotIndex, roomKey).length > 0) {
      return { ok: false, reason: 'revocation-failed' };
    }

    const lease: StagePlaybackLease = {
      leaseId: crypto.randomUUID(),
      roomKey,
      slotIndex,
      owner,
      bindingGeneration,
      sessionId,
      acquiredAt: this.now(),
      state: 'active',
    };
    this.leasesById.set(lease.leaseId, lease);
    this.activeLeaseIdByRoom.set(roomKey, lease.leaseId);
    this.activeLeaseIdByOwnerSlot.set(osKey, lease.leaseId);
    return { ok: true, lease: { ...lease } };
  }

  /**
   * Registers the canonical room identity discovered by stream extraction (e.g. Bilibili short ID
   * `123` -> canonical `123000`, or Xiaohongshu `hostId`) and re-arbitrates cross-window conflicts
   * before returning any playable stream URL to a renderer.
   */
  public async bindCanonicalRoom(
    leaseId: string,
    rawCanonicalKey: string
  ): Promise<{ ok: true } | { ok: false; reason: 'lease-inactive' | 'conflict-with-main' | 'revocation-failed' }> {
    const canonicalKey = normalizeRoomKey(rawCanonicalKey);
    const initial = this.leasesById.get(leaseId);
    if (!initial || initial.state !== 'active') {
      return { ok: false, reason: 'lease-inactive' };
    }
    if (!canonicalKey || canonicalKey === initial.roomKey || canonicalKey === initial.canonicalRoomKey) {
      if (canonicalKey && canonicalKey !== initial.roomKey) {
        initial.canonicalRoomKey = canonicalKey;
        this.activeLeaseIdByRoom.set(canonicalKey, initial.leaseId);
      }
      return { ok: true };
    }

    const findCanonicalConflicts = (self: StagePlaybackLease): StagePlaybackLease[] => {
      const conflicts: StagePlaybackLease[] = [];
      for (const other of this.leasesById.values()) {
        if (other.leaseId === self.leaseId || other.state === 'released') continue;
        if (other.roomKey === canonicalKey || other.canonicalRoomKey === canonicalKey) {
          conflicts.push(other);
        }
      }
      return conflicts;
    };

    // Loop & re-check after each async revokeAndAwait so concurrent acquireLease calls
    // arriving during revocation cannot leave two active leases for the same canonical room.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = this.leasesById.get(leaseId);
      if (!current || current.state !== 'active') {
        return { ok: false, reason: 'lease-inactive' };
      }
      const conflicts = findCanonicalConflicts(current);
      if (conflicts.length === 0) break;
      if (current.owner === 'dock' && conflicts.some((c) => c.owner === 'main')) {
        // Main always wins over dock when an alias resolves to the same live room
        this.finalizeLeaseRemoval(current, true);
        return { ok: false, reason: 'conflict-with-main' };
      }
      const cleared = await this.revokeAndAwait(conflicts, 'canonical-room-conflict');
      if (!cleared) {
        return { ok: false, reason: 'revocation-failed' };
      }
    }

    const lease = this.leasesById.get(leaseId);
    if (!lease || lease.state !== 'active') {
      return { ok: false, reason: 'lease-inactive' };
    }
    const residual = findCanonicalConflicts(lease);
    if (residual.length > 0) {
      if (lease.owner === 'dock' && residual.some((c) => c.owner === 'main')) {
        this.finalizeLeaseRemoval(lease, true);
        return { ok: false, reason: 'conflict-with-main' };
      }
      return { ok: false, reason: 'revocation-failed' };
    }

    if (lease.canonicalRoomKey && this.activeLeaseIdByRoom.get(lease.canonicalRoomKey) === lease.leaseId) {
      this.activeLeaseIdByRoom.delete(lease.canonicalRoomKey);
    }
    lease.canonicalRoomKey = canonicalKey;
    this.activeLeaseIdByRoom.set(canonicalKey, lease.leaseId);
    return { ok: true };
  }

  public releaseLease(leaseId: string, expectedOwner?: StagePlaybackOwner): boolean {
    const lease = this.leasesById.get(leaseId);
    if (!lease) return false;
    if (expectedOwner && lease.owner !== expectedOwner) return false;
    this.finalizeLeaseRemoval(lease, true);
    return true;
  }

  /**
   * Immediately revokes all leases held by an owner (e.g., dock closed/crashed/hidden,
   * entering mini mode, or boss key triggered).
   */
  public async revokeAllForOwner(
    owner: StagePlaybackOwner,
    reason: string,
    options?: { immediateForce?: boolean; acquiredBefore?: number }
  ): Promise<void> {
    // Invalidate any in-flight acquire attempts for this owner
    for (const [key, seq] of this.latestAcquireSeqByOwnerSlot.entries()) {
      if (key.startsWith(`${owner}:`)) {
        this.latestAcquireSeqByOwnerSlot.set(key, seq + 1);
      }
    }
    const targets: StagePlaybackLease[] = [];
    for (const lease of this.leasesById.values()) {
      if (lease.owner !== owner || lease.state === 'released') continue;
      if (
        typeof options?.acquiredBefore === 'number' &&
        lease.acquiredAt >= options.acquiredBefore
      ) {
        continue;
      }
      targets.push(lease);
    }
    if (targets.length === 0) return;

    if (options?.immediateForce) {
      for (const lease of targets) {
        this.finalizeLeaseRemoval(lease, true);
      }
      return;
    }

    await this.revokeAndAwait(targets, reason);
  }

  public async revokeSlot(
    slotIndex: number,
    reason: string,
    ownerFilter?: StagePlaybackOwner
  ): Promise<void> {
    const targets: StagePlaybackLease[] = [];
    for (const lease of this.leasesById.values()) {
      if (lease.slotIndex !== slotIndex || lease.state === 'released') continue;
      if (ownerFilter && lease.owner !== ownerFilter) continue;
      targets.push(lease);
    }
    if (targets.length === 0) return;
    await this.revokeAndAwait(targets, reason);
  }

  public updateGlobalState(patch: Partial<StagePlaybackGlobalState>): Promise<void> {
    const prev = this.globalState;
    this.globalState = { ...prev, ...patch };

    const toRevoke: StagePlaybackLease[] = [];
    for (const lease of this.leasesById.values()) {
      if (lease.state === 'released') continue;
      if (this.checkEligibility(lease.owner, lease.slotIndex) !== 'ok') {
        toRevoke.push(lease);
      }
    }
    if (toRevoke.length === 0) return Promise.resolve();
    const reason = this.globalState.bossHidden
      ? 'boss-hidden'
      : this.globalState.miniActive
        ? 'mini-active'
        : this.globalState.castSuspendedSlotIndex !== null
          ? 'cast-suspended'
          : 'visibility-changed';
    return this.revokeAndAwait(toRevoke, reason).then(() => {});
  }

  /**
   * Validates WatchStats updates against active lease ownership.
   * Rejects stale/cross-window updates so unloading an old dock tile never clears a promoted main slot.
   */
  public reportWatchStats(
    owner: StagePlaybackOwner,
    leaseId: string,
    slotIndex: number,
    payload: ActiveWatchPanePayload | null
  ): boolean {
    const lease = this.leasesById.get(leaseId);
    if (!lease || lease.state !== 'active' || lease.owner !== owner || lease.slotIndex !== slotIndex) {
      return false;
    }
    if (payload === null) {
      if (this.watchStatsOwnerBySlot.get(slotIndex) === leaseId) {
        this.watchStatsOwnerBySlot.delete(slotIndex);
        this.options.onWatchStatsSlotUpdate?.(slotIndex, null);
      }
      return true;
    }
    this.watchStatsOwnerBySlot.set(slotIndex, leaseId);
    this.options.onWatchStatsSlotUpdate?.(slotIndex, { ...payload, slotIndex });
    return true;
  }

  public dispose(): void {
    for (const pending of this.pendingRevocations.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingRevocations.clear();
    for (const slotIndex of [...this.watchStatsOwnerBySlot.keys()]) {
      this.watchStatsOwnerBySlot.delete(slotIndex);
      this.options.onWatchStatsSlotUpdate?.(slotIndex, null);
    }
    this.leasesById.clear();
    this.activeLeaseIdByRoom.clear();
    this.activeLeaseIdByOwnerSlot.clear();
  }

  private collectConflicts(
    owner: StagePlaybackOwner,
    slotIndex: number,
    roomKey: string
  ): StagePlaybackLease[] {
    const conflicts = new Map<string, StagePlaybackLease>();
    for (const lease of this.leasesById.values()) {
      if (lease.state === 'released') continue;
      if (
        lease.roomKey === roomKey ||
        lease.canonicalRoomKey === roomKey ||
        lease.slotIndex === slotIndex ||
        (lease.owner === owner && lease.slotIndex === slotIndex)
      ) {
        conflicts.set(lease.leaseId, lease);
      }
    }
    return [...conflicts.values()];
  }

  private async revokeAndAwait(
    targets: StagePlaybackLease[],
    reason: string
  ): Promise<boolean> {
    const byOwner: Record<StagePlaybackOwner, string[]> = { main: [], dock: [] };
    const waitEntries: Array<{ lease: StagePlaybackLease; promise: Promise<boolean> }> = [];

    for (const lease of targets) {
      if (lease.state === 'released') continue;
      const existingPending = this.pendingRevocations.get(lease.leaseId);
      if (existingPending) {
        waitEntries.push({ lease, promise: existingPending.promise });
        continue;
      }

      lease.state = 'revoking';
      // Clear WatchStats for revoking lease immediately so stopped playback never over-counts
      if (this.watchStatsOwnerBySlot.get(lease.slotIndex) === lease.leaseId) {
        this.watchStatsOwnerBySlot.delete(lease.slotIndex);
        this.options.onWatchStatsSlotUpdate?.(lease.slotIndex, null);
      }

      byOwner[lease.owner].push(lease.leaseId);

      let resolveFn!: (acked: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        resolveFn = resolve;
      });
      const timer = setTimeout(() => {
        if (!this.pendingRevocations.has(lease.leaseId)) return;
        this.pendingRevocations.delete(lease.leaseId);
        resolveFn(false);
      }, this.revokeTimeoutMs);
      this.pendingRevocations.set(lease.leaseId, { lease, resolve: resolveFn, promise, timer });
      waitEntries.push({ lease, promise });
    }

    for (const owner of ['dock', 'main'] as const) {
      if (byOwner[owner].length > 0) {
        try {
          this.options.onRevokeLeases?.(owner, byOwner[owner], reason);
        } catch {
          // Never fail-open when IPC delivery throws: treat owner as unresponsive so controlled
          // recovery (forced dock destruction / fail-closed denial) runs before any new grant!
          for (const id of byOwner[owner]) {
            const pending = this.pendingRevocations.get(id);
            if (pending) {
              clearTimeout(pending.timer);
              this.pendingRevocations.delete(id);
              pending.resolve(false);
            }
          }
        }
      }
    }

    const results = await Promise.all(waitEntries.map((w) => w.promise));
    const timedOutByOwner = new Map<StagePlaybackOwner, StagePlaybackLease[]>();
    results.forEach((acked, idx) => {
      if (!acked) {
        const lease = waitEntries[idx].lease;
        if (lease.state !== 'released') {
          const list = timedOutByOwner.get(lease.owner) ?? [];
          list.push(lease);
          timedOutByOwner.set(lease.owner, list);
        }
      }
    });

    if (timedOutByOwner.size === 0) return true;

    let allRecovered = true;
    for (const [owner, leases] of timedOutByOwner.entries()) {
      this.forcedTimeoutRecoveries += 1;
      let recovered = false;
      if (this.options.onOwnerUnresponsive) {
        try {
          recovered = Boolean(await this.options.onOwnerUnresponsive(owner, leases));
        } catch {
          recovered = false;
        }
      }
      if (recovered) {
        for (const lease of leases) {
          this.finalizeLeaseRemoval(lease, true);
        }
      } else {
        allRecovered = false;
        // Keep unresponsive lease out of active set but mark revoked only if recovery succeeded;
        // if no recovery callback was supplied, fail closed so dual-streaming is prevented!
        for (const lease of leases) {
          if (this.leasesById.has(lease.leaseId) && lease.state !== 'released') {
            // Re-keep as revoking until explicit release or owner teardown
          }
        }
      }
    }

    return allRecovered;
  }

  private finalizeLeaseRemoval(lease: StagePlaybackLease, acked: boolean): void {
    lease.state = 'released';
    this.leasesById.delete(lease.leaseId);
    if (this.activeLeaseIdByRoom.get(lease.roomKey) === lease.leaseId) {
      this.activeLeaseIdByRoom.delete(lease.roomKey);
    }
    if (lease.canonicalRoomKey && this.activeLeaseIdByRoom.get(lease.canonicalRoomKey) === lease.leaseId) {
      this.activeLeaseIdByRoom.delete(lease.canonicalRoomKey);
    }
    const osKey = ownerSlotKey(lease.owner, lease.slotIndex);
    if (this.activeLeaseIdByOwnerSlot.get(osKey) === lease.leaseId) {
      this.activeLeaseIdByOwnerSlot.delete(osKey);
    }
    if (this.watchStatsOwnerBySlot.get(lease.slotIndex) === lease.leaseId) {
      this.watchStatsOwnerBySlot.delete(lease.slotIndex);
      this.options.onWatchStatsSlotUpdate?.(lease.slotIndex, null);
    }
    const pending = this.pendingRevocations.get(lease.leaseId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRevocations.delete(lease.leaseId);
      pending.resolve(acked);
    }
  }
}

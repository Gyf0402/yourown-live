import type { DirectStreamRequest, DirectStreamResult, PlatformId } from '../shared/types';

export const StreamResolutionPriority = {
  MAIN: 0,
  MANUAL_PREVIEW: 1,
  PAGE_AUTO: 2,
  HOVER: 3,
} as const;

export type StreamResolutionPriorityValue =
  (typeof StreamResolutionPriority)[keyof typeof StreamResolutionPriority];

export type StreamResolutionLane = 'main' | 'dock';

export interface ScheduledResolveOptions {
  lane: StreamResolutionLane;
  priority: StreamResolutionPriorityValue;
  /** Optional cancellation tag(s) (e.g. `dock:page:0`, `dock:slot:7`, `dock:all`). */
  tags?: ReadonlyArray<string>;
  signal?: AbortSignal;
  /** Re-verified right before resolving to the caller; if false, result is discarded as stale. */
  isStillValid?: () => boolean;
  /** Per-caller hook to attach isolated `playerObservation` without polluting coalesced peers. */
  cloneForCaller?: (result: DirectStreamResult) => DirectStreamResult;
}

export interface StreamResolutionSchedulerOptions {
  executor: (req: DirectStreamRequest, signal: AbortSignal) => Promise<DirectStreamResult>;
  maxDesktopConcurrency?: number; // default 4
  maxDockConcurrency?: number; // default 3 (reserves 1 lane for main)
  maxPerPlatformConcurrency?: number; // default 2
  perPlatformStaggerMs?: number; // default 120
  rateLimitBackoffMs?: number; // default 1500
  random?: () => number;
  now?: () => number;
}

export interface StreamResolutionDiagnostics {
  pendingStreamResolutions: number;
  inflightStreamResolutions: number;
  discardedStaleResults: number;
  coalescedHits: number;
}

interface AttachedCaller {
  lane: StreamResolutionLane;
  priority: StreamResolutionPriorityValue;
  tags: Set<string>;
  isStillValid?: () => boolean;
  cloneForCaller?: (result: DirectStreamResult) => DirectStreamResult;
  signal?: AbortSignal;
  abortHandler?: () => void;
  cancelled: boolean;
  resolve: (result: DirectStreamResult) => void;
  reject: (error: unknown) => void;
}

interface ScheduledJob {
  key: string;
  req: DirectStreamRequest;
  platform: PlatformId;
  authEpoch: number;
  lane: StreamResolutionLane;
  priority: StreamResolutionPriorityValue;
  seq: number;
  callers: Set<AttachedCaller>;
  state: 'queued' | 'running' | 'done';
  abortController: AbortController;
}

export class StreamResolutionCancelledError extends Error {
  public readonly code = 'STREAM_RESOLUTION_CANCELLED';
  constructor(message = 'Stream resolution cancelled') {
    super(message);
    this.name = 'StreamResolutionCancelledError';
  }
}

function buildCoalescingKey(req: DirectStreamRequest, authEpoch: number): string {
  const codecs = req.supportedCodecs
    ? `${req.supportedCodecs.hevcFlv ? 1 : 0}:${req.supportedCodecs.av1Flv ? 1 : 0}`
    : `${req.supportsHevc ? 1 : 0}:0`;
  const containers = req.supportedContainers
    ? `${req.supportedContainers.flv ? 1 : 0}:${req.supportedContainers.hls ? 1 : 0}`
    : '1:1';
  const roomKey = req.roomId.trim().toLowerCase();
  const roomUrlKey = req.platform === 'xiaohongshu' && req.roomUrl ? req.roomUrl.trim() : '';
  return [
    req.platform,
    roomKey,
    roomUrlKey,
    req.qualityId ?? '',
    req.lineId ?? '',
    req.previewHeight ?? '',
    req.autoHighestQuality ? '1' : '0',
    codecs,
    containers,
    String(authEpoch),
  ].join('|');
}

function cloneDirectStreamResult(res: DirectStreamResult): DirectStreamResult {
  const { playerObservation: _omit, ...rest } = res;
  return {
    ...rest,
    qualities: Array.isArray(res.qualities) ? res.qualities.map((q) => ({ ...q })) : [],
    lines: Array.isArray(res.lines) ? res.lines.map((l) => ({ ...l })) : [],
  };
}

function isRateLimitFailure(res?: DirectStreamResult, err?: unknown): boolean {
  const msg = (res?.error || (err instanceof Error ? err.message : String(err ?? ''))).toLowerCase();
  return msg.includes('429') || msg.includes('too many') || msg.includes('rate limit') || msg.includes('频繁');
}

/**
 * Global desktop direct-stream resolution scheduler:
 * - Enforces total desktop concurrency (default 4), dock cap (default 3, reserving 1 fast lane for MAIN),
 *   and per-platform concurrency (default 2) with stagger pacing and 429 jitter backoff.
 * - Priority queue: MAIN (0) > MANUAL_PREVIEW (1) > PAGE_AUTO (2) > HOVER (3).
 * - Coalesces identical in-flight/queued requests without cross-contaminating `playerObservation`.
 * - Propagates `AbortSignal` and drops cancelled queued tasks with zero upstream calls.
 */
export class StreamResolutionScheduler {
  private readonly maxDesktopConcurrency: number;
  private readonly maxDockConcurrency: number;
  private readonly maxPerPlatformConcurrency: number;
  private readonly perPlatformStaggerMs: number;
  private readonly rateLimitBackoffMs: number;
  private readonly random: () => number;
  private readonly now: () => number;

  private authEpochs = new Map<PlatformId, number>();
  private queue: ScheduledJob[] = [];
  private jobsByKey = new Map<string, ScheduledJob>();
  private runningTotal = 0;
  private runningDock = 0;
  private runningByPlatform = new Map<PlatformId, number>();
  private platformNextAllowedAt = new Map<PlatformId, number>();
  private wakeTimers = new Map<PlatformId, NodeJS.Timeout>();
  private jobSeq = 0;

  private discardedStaleResults = 0;
  private coalescedHits = 0;
  private disposed = false;

  constructor(private readonly options: StreamResolutionSchedulerOptions) {
    this.maxDesktopConcurrency = Math.max(1, options.maxDesktopConcurrency ?? 4);
    this.maxDockConcurrency = Math.max(
      1,
      Math.min(this.maxDesktopConcurrency, options.maxDockConcurrency ?? 3)
    );
    this.maxPerPlatformConcurrency = Math.max(1, options.maxPerPlatformConcurrency ?? 2);
    this.perPlatformStaggerMs = Math.max(0, options.perPlatformStaggerMs ?? 120);
    this.rateLimitBackoffMs = Math.max(0, options.rateLimitBackoffMs ?? 1500);
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
  }

  public bumpAuthEpoch(platform?: PlatformId): void {
    const targets: PlatformId[] = platform
      ? [platform]
      : ['huya', 'douyu', 'bilibili', 'douyin', 'xiaohongshu'];
    const targetSet = new Set<PlatformId>(targets);
    for (const p of targets) {
      this.authEpochs.set(p, (this.authEpochs.get(p) ?? 0) + 1);
    }
    // Cancel all queued/running jobs started under the superseded auth epoch so stale-account
    // streams can never be delivered after login/logout/cookie changes.
    for (const job of [...this.jobsByKey.values()]) {
      if (!targetSet.has(job.platform)) continue;
      for (const caller of [...job.callers]) {
        this.discardedStaleResults += 1;
        this.cancelCaller(job, caller, 'Auth epoch changed');
      }
    }
    this.pump();
  }

  public getDiagnostics(): StreamResolutionDiagnostics {
    return {
      pendingStreamResolutions: this.queue.length,
      inflightStreamResolutions: this.runningTotal,
      discardedStaleResults: this.discardedStaleResults,
      coalescedHits: this.coalescedHits,
    };
  }

  public schedule(
    req: DirectStreamRequest,
    opts: ScheduledResolveOptions
  ): Promise<DirectStreamResult> {
    if (this.disposed || opts.signal?.aborted) {
      return Promise.reject(new StreamResolutionCancelledError());
    }

    const authEpoch = this.authEpochs.get(req.platform) ?? 0;
    const key = buildCoalescingKey(req, authEpoch);

    return new Promise<DirectStreamResult>((resolve, reject) => {
      const caller: AttachedCaller = {
        lane: opts.lane,
        priority: opts.priority,
        tags: new Set(opts.tags ?? []),
        isStillValid: opts.isStillValid,
        cloneForCaller: opts.cloneForCaller,
        signal: opts.signal,
        cancelled: false,
        resolve,
        reject,
      };

      const existing = this.jobsByKey.get(key);
      if (existing && existing.state !== 'done') {
        this.coalescedHits += 1;
        existing.callers.add(caller);
        // Upgrade queued job priority & lane if a higher-priority caller coalesces onto it
        if (opts.priority < existing.priority) {
          existing.priority = opts.priority;
        }
        if (opts.lane === 'main' && existing.lane === 'dock') {
          existing.lane = 'main';
        }
        this.bindCallerAbort(existing, caller);
        if (existing.state === 'queued') {
          this.sortQueue();
          this.pump();
        }
        return;
      }

      // Strip per-slot `playerBinding` from shared executor request so coalesced results never leak observations
      const sharedReq: DirectStreamRequest = { ...req };
      delete sharedReq.playerBinding;

      const job: ScheduledJob = {
        key,
        req: sharedReq,
        platform: req.platform,
        authEpoch,
        lane: opts.lane,
        priority: opts.priority,
        seq: ++this.jobSeq,
        callers: new Set([caller]),
        state: 'queued',
        abortController: new AbortController(),
      };
      this.jobsByKey.set(key, job);
      this.queue.push(job);
      this.bindCallerAbort(job, caller);
      this.sortQueue();
      this.pump();
    });
  }

  public cancelByTag(tag: string): number {
    let cancelledCount = 0;
    for (const job of [...this.jobsByKey.values()]) {
      for (const caller of [...job.callers]) {
        if (caller.tags.has(tag)) {
          this.cancelCaller(job, caller);
          cancelledCount += 1;
        }
      }
    }
    this.pump();
    return cancelledCount;
  }

  public dispose(): void {
    this.disposed = true;
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    for (const job of [...this.jobsByKey.values()]) {
      for (const caller of [...job.callers]) {
        this.cancelCaller(job, caller);
      }
    }
    this.queue = [];
    this.jobsByKey.clear();
  }

  private bindCallerAbort(job: ScheduledJob, caller: AttachedCaller): void {
    if (!caller.signal) return;
    const onAbort = () => {
      this.cancelCaller(job, caller);
      this.pump();
    };
    caller.abortHandler = onAbort;
    caller.signal.addEventListener('abort', onAbort, { once: true });
  }

  private detachCallerAbort(caller: AttachedCaller): void {
    if (caller.signal && caller.abortHandler) {
      caller.signal.removeEventListener('abort', caller.abortHandler);
      caller.abortHandler = undefined;
    }
  }

  private cancelCaller(job: ScheduledJob, caller: AttachedCaller, message?: string): void {
    if (caller.cancelled) return;
    caller.cancelled = true;
    this.detachCallerAbort(caller);
    job.callers.delete(caller);
    caller.reject(new StreamResolutionCancelledError(message));

    if (job.callers.size === 0 && job.state !== 'done') {
      if (job.state === 'queued') {
        job.state = 'done';
        this.queue = this.queue.filter((j) => j !== job);
        if (this.jobsByKey.get(job.key) === job) {
          this.jobsByKey.delete(job.key);
        }
      } else if (job.state === 'running') {
        // Detach aborted in-flight job from coalescing index immediately so new callers never coalesce onto it
        if (this.jobsByKey.get(job.key) === job) {
          this.jobsByKey.delete(job.key);
        }
        job.abortController.abort();
      }
    } else if (job.state === 'queued') {
      // Recompute effective priority/lane from remaining callers
      let bestPriority: StreamResolutionPriorityValue = StreamResolutionPriority.HOVER;
      let hasMain = false;
      for (const c of job.callers) {
        if (c.priority < bestPriority) bestPriority = c.priority;
        if (c.lane === 'main') hasMain = true;
      }
      job.priority = bestPriority;
      job.lane = hasMain ? 'main' : 'dock';
      this.sortQueue();
    }
  }

  private sortQueue(): void {
    this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  }

  private scheduleWake(platform: PlatformId, delayMs: number): void {
    if (this.disposed || this.wakeTimers.has(platform)) return;
    const timer = setTimeout(() => {
      this.wakeTimers.delete(platform);
      this.pump();
    }, Math.max(1, Math.ceil(delayMs)));
    this.wakeTimers.set(platform, timer);
  }

  private pump(): void {
    if (this.disposed) return;
    const now = this.now();

    for (let i = 0; i < this.queue.length; ) {
      if (this.runningTotal >= this.maxDesktopConcurrency) break;
      const job = this.queue[i];

      // Prune queued jobs whose authEpoch or callers became stale
      const currentAuthEpoch = this.authEpochs.get(job.platform) ?? 0;
      if (job.authEpoch !== currentAuthEpoch) {
        for (const caller of [...job.callers]) {
          this.discardedStaleResults += 1;
          this.cancelCaller(job, caller, 'Auth epoch changed');
        }
      } else {
        for (const caller of [...job.callers]) {
          if (caller.isStillValid && !caller.isStillValid()) {
            this.discardedStaleResults += 1;
            this.cancelCaller(job, caller);
          }
        }
      }
      // `cancelCaller` already removes `job` from `this.queue` when its last caller drops;
      // check identity at index `i` so we NEVER double-splice the next valid job!
      if (this.queue[i] !== job) {
        continue;
      }
      if (job.state === 'done' || job.callers.size === 0) {
        this.queue.splice(i, 1);
        continue;
      }

      if (job.lane === 'dock' && this.runningDock >= this.maxDockConcurrency) {
        i += 1;
        continue;
      }

      const platRunning = this.runningByPlatform.get(job.platform) ?? 0;
      if (platRunning >= this.maxPerPlatformConcurrency) {
        i += 1;
        continue;
      }

      // Main lane bypasses stagger delay (still respects 429 backoff if set higher than stagger)
      const nextAllowed = this.platformNextAllowedAt.get(job.platform) ?? 0;
      if (nextAllowed > now && (job.lane === 'dock' || nextAllowed - now > this.perPlatformStaggerMs)) {
        this.scheduleWake(job.platform, nextAllowed - now);
        i += 1;
        continue;
      }

      this.queue.splice(i, 1);
      this.startJob(job, now);
    }
  }

  private startJob(job: ScheduledJob, startedAt: number): void {
    job.state = 'running';
    const countedAsDock = job.lane === 'dock';
    this.runningTotal += 1;
    if (countedAsDock) this.runningDock += 1;
    this.runningByPlatform.set(job.platform, (this.runningByPlatform.get(job.platform) ?? 0) + 1);

    if (this.perPlatformStaggerMs > 0) {
      const nextStagger = startedAt + this.perPlatformStaggerMs;
      const existing = this.platformNextAllowedAt.get(job.platform) ?? 0;
      if (nextStagger > existing) {
        this.platformNextAllowedAt.set(job.platform, nextStagger);
      }
    }

    void this.options
      .executor(job.req, job.abortController.signal)
      .then((rawResult) => {
        if (!rawResult.ok && isRateLimitFailure(rawResult)) {
          this.applyRateLimitBackoff(job.platform);
        }
        this.finishJob(job, countedAsDock, { ok: true, result: rawResult });
      })
      .catch((err) => {
        if (isRateLimitFailure(undefined, err)) {
          this.applyRateLimitBackoff(job.platform);
        }
        this.finishJob(job, countedAsDock, { ok: false, error: err });
      });
  }

  private applyRateLimitBackoff(platform: PlatformId): void {
    if (this.rateLimitBackoffMs <= 0) return;
    const jitter = 0.8 + this.random() * 0.4; // 0.8x..1.2x
    const until = this.now() + Math.round(this.rateLimitBackoffMs * jitter);
    const prev = this.platformNextAllowedAt.get(platform) ?? 0;
    if (until > prev) {
      this.platformNextAllowedAt.set(platform, until);
    }
  }

  private finishJob(
    job: ScheduledJob,
    countedAsDock: boolean,
    outcome: { ok: true; result: DirectStreamResult } | { ok: false; error: unknown }
  ): void {
    job.state = 'done';
    if (this.jobsByKey.get(job.key) === job) {
      this.jobsByKey.delete(job.key);
    }
    this.runningTotal = Math.max(0, this.runningTotal - 1);
    if (countedAsDock) {
      this.runningDock = Math.max(0, this.runningDock - 1);
    }
    const platCur = this.runningByPlatform.get(job.platform) ?? 0;
    if (platCur <= 1) this.runningByPlatform.delete(job.platform);
    else this.runningByPlatform.set(job.platform, platCur - 1);

    const currentAuthEpoch = this.authEpochs.get(job.platform) ?? 0;
    const authStale = job.authEpoch !== currentAuthEpoch;

    for (const caller of [...job.callers]) {
      this.detachCallerAbort(caller);
      if (caller.cancelled) continue;
      if (authStale || (caller.isStillValid && !caller.isStillValid())) {
        this.discardedStaleResults += 1;
        caller.reject(
          new StreamResolutionCancelledError(
            authStale ? 'Auth epoch changed' : 'Stale stream resolution discarded'
          )
        );
        continue;
      }
      if (outcome.ok) {
        const cloned = cloneDirectStreamResult(outcome.result);
        const finalResult = caller.cloneForCaller ? caller.cloneForCaller(cloned) : cloned;
        caller.resolve(finalResult);
      } else {
        caller.reject(outcome.error);
      }
    }
    job.callers.clear();
    this.pump();
  }
}

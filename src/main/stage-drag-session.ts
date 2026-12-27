import {
  STAGE_DRAG_MIME,
  extractCrossWindowDragIdStrict,
  type StageDockDragSessionEvent,
} from '../shared/stage-dock-protocol';
import type { ChannelPlatform } from '../shared/types';

export interface ActiveStageDragSession {
  dragId: string;
  channelId: string;
  displayName: string;
  platform: ChannelPlatform;
  sourceSessionId: string;
  startedAt: number;
  consumed: boolean;
}

export interface StageDragSessionManagerOptions {
  /** Grace window after `dragend` so an in-flight cross-window `drop` IPC can still consume the token. */
  dragEndGraceMs?: number;
  /** Hard upper TTL before an abandoned drag session is garbage-collected. */
  hardTtlMs?: number;
  onBroadcastEvent?: (event: StageDockDragSessionEvent) => void;
  now?: () => number;
}

/**
 * Extracts a cross-window `dragId` token from a Chromium HTML5 DataTransfer-like object.
 * Prefers our custom MIME payload `{ version: 1, dragId }` and falls back to `text/plain`
 * (`livehub-channel:<dragId>`) when the OS strips custom MIME types across windows/displays.
 */
export function extractCrossWindowDragId(dataTransfer: {
  getData: (format: string) => string;
}): string | null {
  let customMime: string | null = null;
  let textPlain: string | null = null;
  try {
    customMime = dataTransfer.getData(STAGE_DRAG_MIME);
  } catch {
    // Fall through
  }
  try {
    textPlain = dataTransfer.getData('text/plain');
  } catch {
    // Ignore
  }
  return extractCrossWindowDragIdStrict({ customMime, textPlain });
}

/**
 * Manages short-lived cross-window channel drag sessions without leaking raw/signed URLs
 * into OS clipboard/DataTransfer payloads.
 */
export class StageDragSessionManager {
  private readonly dragEndGraceMs: number;
  private readonly hardTtlMs: number;
  private readonly now: () => number;
  private active: ActiveStageDragSession | null = null;
  private graceTimer: NodeJS.Timeout | null = null;
  private ttlTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: StageDragSessionManagerOptions = {}) {
    this.dragEndGraceMs = Math.max(50, options.dragEndGraceMs ?? 350);
    this.hardTtlMs = Math.max(50, options.hardTtlMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
  }

  public getActiveSession(): Readonly<ActiveStageDragSession> | null {
    if (!this.active) return null;
    if (this.active.consumed || this.now() - this.active.startedAt > this.hardTtlMs) {
      this.clearInternal(true);
      return null;
    }
    return { ...this.active };
  }

  public startSession(input: {
    dragId: string;
    channelId: string;
    displayName: string;
    platform: ChannelPlatform;
    sourceSessionId: string;
  }): boolean {
    const dragId = input.dragId.trim();
    const channelId = input.channelId.trim();
    const sourceSessionId = input.sourceSessionId.trim();
    if (!dragId || dragId.length > 128 || !channelId || !sourceSessionId) return false;

    if (this.active) {
      this.clearInternal(true);
    }

    this.active = {
      dragId,
      channelId,
      displayName: input.displayName.trim().slice(0, 80) || channelId,
      platform: input.platform,
      sourceSessionId,
      startedAt: this.now(),
      consumed: false,
    };

    this.ttlTimer = setTimeout(() => {
      this.clearInternal(true);
    }, this.hardTtlMs);

    this.options.onBroadcastEvent?.({
      type: 'started',
      dragId: this.active.dragId,
      channelId: this.active.channelId,
      displayName: this.active.displayName,
      platform: this.active.platform,
    });
    return true;
  }

  /**
   * Called when source window fires `dragend`. Keeps the token valid for a short grace window
   * so out-of-order cross-window `drop` IPC can still consume it cleanly.
   */
  public markSourceDragEnded(dragId?: string): void {
    if (!this.active) return;
    if (dragId && this.active.dragId !== dragId) return;
    if (this.graceTimer) return;
    const expectedDragId = this.active.dragId;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.active && this.active.dragId === expectedDragId) {
        this.clearInternal(true);
      }
    }, this.dragEndGraceMs);
  }

  /**
   * Immediately cancels any active session (e.g. Escape, window close, reload, or crash).
   */
  public cancelSession(dragId?: string): void {
    if (!this.active) return;
    if (dragId && this.active.dragId !== dragId) return;
    this.clearInternal(true);
  }

  /**
   * Atomically validates and consumes a one-time drag token on cross-window drop.
   */
  public consumeSession(
    dragId: string,
    expectedSourceSessionId?: string
  ):
    | { ok: true; session: Readonly<ActiveStageDragSession> }
    | { ok: false; reason: 'missing' | 'expired' | 'consumed' | 'session-mismatch' } {
    if (!this.active || this.active.dragId !== dragId.trim()) {
      return { ok: false, reason: 'missing' };
    }
    if (this.active.consumed) {
      return { ok: false, reason: 'consumed' };
    }
    if (this.now() - this.active.startedAt > this.hardTtlMs) {
      this.clearInternal(true);
      return { ok: false, reason: 'expired' };
    }
    if (expectedSourceSessionId && this.active.sourceSessionId !== expectedSourceSessionId) {
      return { ok: false, reason: 'session-mismatch' };
    }
    const snapshot: ActiveStageDragSession = { ...this.active, consumed: true };
    this.active.consumed = true;
    this.clearInternal(true);
    return { ok: true, session: snapshot };
  }

  public dispose(): void {
    this.clearInternal(false);
  }

  private clearInternal(broadcast: boolean): void {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.ttlTimer) {
      clearTimeout(this.ttlTimer);
      this.ttlTimer = null;
    }
    const prev = this.active;
    this.active = null;
    if (broadcast && prev) {
      this.options.onBroadcastEvent?.({ type: 'ended', dragId: prev.dragId });
    }
  }
}

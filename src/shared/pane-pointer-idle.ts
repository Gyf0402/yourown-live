export const LIVE_PANE_POINTER_IDLE_MS = 10_000;
export const POINTER_MOVE_THRESHOLD_PX = 1;
export const DYNAMIC_LOCK_POLL_MS = 250;
export const WEBVIEW_POINTER_THROTTLE_MS = 100;
export const WAKE_WEBVIEW_SUPPRESS_TTL_MS = 260;

export interface PointerPoint {
  x: number;
  y: number;
}

export interface PointerMoveDelta {
  dx?: number;
  dy?: number;
}

export interface PanePointerIdleTimerHost {
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface PanePointerIdleControllerOptions extends PanePointerIdleTimerHost {
  timeoutMs?: number;
  moveThresholdPx?: number;
  dynamicLockPollMs?: number;
  hasDynamicLock?: () => boolean;
  onIdleChange?: (idle: boolean) => void;
  onInsideChange?: (inside: boolean) => void;
  onWake?: () => void;
}

export interface PanePointerIdleController {
  setEnabled: (enabled: boolean, isHoveredNow?: boolean, initialPoint?: PointerPoint | null) => void;
  syncHoverPresence: (isHoveredNow: boolean, initialPoint?: PointerPoint | null) => void;
  syncDynamicLock: () => void;
  resetForContextChange: (isHoveredNow: boolean, initialPoint?: PointerPoint | null) => void;
  handlePointerEnter: (point?: PointerPoint | null) => void;
  handlePointerLeave: () => void;
  handlePointerMove: (point: PointerPoint, delta?: PointerMoveDelta) => void;
  handlePointerActivity: (point?: PointerPoint | null) => void;
  setLock: (key: string, locked: boolean) => void;
  isIdle: () => boolean;
  isEnabled: () => boolean;
  isInside: () => boolean;
  isDisposed: () => boolean;
  dispose: () => void;
}

export type WebviewPointerActivityKind = 'move' | 'down' | 'up' | 'wheel';

export interface WebviewPointerRelayEvent {
  kind: WebviewPointerActivityKind;
  screenX?: number;
  screenY?: number;
  movementX?: number;
  movementY?: number;
}

export interface WebviewPointerRelayInput {
  type: string;
  x?: number;
  y?: number;
  globalX?: number;
  globalY?: number;
  movementX?: number;
  movementY?: number;
  fallbackScreenPoint?: () => PointerPoint | null;
}

export interface WebviewPointerActivityRelayOptions extends PanePointerIdleTimerHost {
  throttleMs?: number;
  suppressTtlMs?: number;
  suppressTolerancePx?: number;
  onEmit: (event: WebviewPointerRelayEvent) => void;
}

export interface WebviewPointerActivityRelay {
  beginInjectedMove: (x: number, y: number) => number;
  endInjectedMove: (token: number) => void;
  handleMouseEvent: (input: WebviewPointerRelayInput) => boolean;
  resetPending: () => void;
  dispose: () => void;
}

function defaultNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function defaultSetTimer(callback: () => void, delayMs: number): unknown {
  return setTimeout(callback, delayMs);
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function normalizePoint(point?: PointerPoint | null): PointerPoint | null {
  if (!point) return null;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  return { x: point.x, y: point.y };
}

export function createPanePointerIdleController(
  options: PanePointerIdleControllerOptions = {}
): PanePointerIdleController {
  const timeoutMs = Math.max(1, options.timeoutMs ?? LIVE_PANE_POINTER_IDLE_MS);
  const moveThresholdPx = Math.max(0, options.moveThresholdPx ?? POINTER_MOVE_THRESHOLD_PX);
  const dynamicLockPollMs = Math.max(16, options.dynamicLockPollMs ?? DYNAMIC_LOCK_POLL_MS);
  const now = options.now ?? defaultNow;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;

  let disposed = false;
  let enabled = false;
  let inside = false;
  let idle = false;
  let generation = 0;
  let dynamicLockHeld = false;
  let lastActivityAt = 0;
  let anchorPoint: PointerPoint | null = null;
  let timerHandle: unknown = null;
  const locks = new Set<string>();

  const clearPendingTimer = () => {
    if (timerHandle !== null) {
      clearTimer(timerHandle);
      timerHandle = null;
    }
  };

  const safeHasDynamicLock = (): boolean => {
    if (!options.hasDynamicLock) return false;
    try {
      return Boolean(options.hasDynamicLock());
    } catch {
      return false;
    }
  };

  const setInsideState = (nextInside: boolean) => {
    if (inside === nextInside) return;
    inside = nextInside;
    options.onInsideChange?.(nextInside);
  };

  const setIdleState = (nextIdle: boolean, emitWake: boolean) => {
    if (idle === nextIdle) return;
    idle = nextIdle;
    options.onIdleChange?.(nextIdle);
    if (!nextIdle && emitWake && !disposed) {
      options.onWake?.();
    }
  };

  const scheduleCheck = (delayMs: number) => {
    if (disposed || !enabled || !inside || locks.size > 0) return;
    clearPendingTimer();
    const expectedGen = generation;
    const boundedDelay = Math.max(1, Math.ceil(delayMs));
    timerHandle = setTimer(() => {
      timerHandle = null;
      if (disposed || !enabled || !inside || generation !== expectedGen || locks.size > 0) {
        return;
      }

      if (dynamicLockHeld) {
        if (safeHasDynamicLock()) {
          scheduleCheck(dynamicLockPollMs);
          return;
        }
        // Dynamic lock released: grant a full idle period from the release instant.
        dynamicLockHeld = false;
        lastActivityAt = now();
        scheduleCheck(timeoutMs);
        return;
      }

      const elapsed = now() - lastActivityAt;
      const remaining = timeoutMs - elapsed;
      if (remaining > 0) {
        scheduleCheck(remaining);
        return;
      }

      if (safeHasDynamicLock()) {
        dynamicLockHeld = true;
        scheduleCheck(dynamicLockPollMs);
        return;
      }

      setIdleState(true, false);
    }, boundedDelay);
  };

  const ensureTimerRunning = () => {
    if (disposed || !enabled || !inside || idle || locks.size > 0 || timerHandle !== null) return;
    if (dynamicLockHeld) {
      scheduleCheck(dynamicLockPollMs);
      return;
    }
    const remaining = timeoutMs - (now() - lastActivityAt);
    scheduleCheck(remaining > 0 ? remaining : timeoutMs);
  };

  const syncDynamicLock = () => {
    if (disposed) return;
    const lockedNow = safeHasDynamicLock();
    if (lockedNow) {
      if (!dynamicLockHeld) {
        dynamicLockHeld = true;
        clearPendingTimer();
        generation += 1;
        if (idle) {
          setIdleState(false, true);
        }
        if (!disposed && enabled && inside && locks.size === 0) {
          scheduleCheck(dynamicLockPollMs);
        }
      } else if (idle) {
        setIdleState(false, true);
      }
      return;
    }

    if (dynamicLockHeld) {
      dynamicLockHeld = false;
      clearPendingTimer();
      generation += 1;
      if (enabled && inside) {
        lastActivityAt = now();
        if (locks.size === 0) {
          scheduleCheck(timeoutMs);
        }
      }
    }
  };

  const leaveInternal = (resetAnchor: boolean) => {
    setInsideState(false);
    dynamicLockHeld = false;
    if (resetAnchor) anchorPoint = null;
    clearPendingTimer();
    generation += 1;
    setIdleState(false, false);
  };

  const syncHoverPresence = (isHoveredNow: boolean, initialPoint?: PointerPoint | null) => {
    if (disposed || !enabled) return;
    const valid = normalizePoint(initialPoint);
    if (isHoveredNow) {
      if (!inside) {
        setInsideState(true);
        if (valid) anchorPoint = valid;
        dynamicLockHeld = safeHasDynamicLock();
        lastActivityAt = now();
        setIdleState(false, true);
        if (!disposed && locks.size === 0) {
          scheduleCheck(dynamicLockHeld ? dynamicLockPollMs : timeoutMs);
        }
      } else if (anchorPoint === null && valid) {
        anchorPoint = valid;
      }
    } else if (inside || idle || timerHandle !== null) {
      leaveInternal(true);
    }
  };

  const setEnabled = (
    nextEnabled: boolean,
    isHoveredNow?: boolean,
    initialPoint?: PointerPoint | null
  ) => {
    if (disposed) return;
    if (!nextEnabled) {
      enabled = false;
      leaveInternal(true);
      return;
    }
    const wasEnabled = enabled;
    enabled = true;
    if (!wasEnabled) {
      syncHoverPresence(Boolean(isHoveredNow), initialPoint);
    } else if (isHoveredNow !== undefined) {
      syncHoverPresence(isHoveredNow, initialPoint);
    }
  };

  const resetForContextChange = (
    isHoveredNow: boolean,
    initialPoint?: PointerPoint | null
  ) => {
    if (disposed) return;
    const valid = normalizePoint(initialPoint);
    clearPendingTimer();
    generation += 1;
    const nextInside = Boolean(enabled && isHoveredNow);
    setInsideState(nextInside);
    dynamicLockHeld = nextInside ? safeHasDynamicLock() : false;
    anchorPoint = nextInside ? valid : null;
    const wasIdle = idle;
    setIdleState(false, wasIdle);
    if (disposed || !enabled || !inside) return;
    lastActivityAt = now();
    if (locks.size === 0) {
      scheduleCheck(dynamicLockHeld ? dynamicLockPollMs : timeoutMs);
    }
  };

  const handlePointerMove = (point: PointerPoint, delta?: PointerMoveDelta) => {
    if (disposed || !enabled) return;
    const valid = normalizePoint(point);
    if (!valid) return;

    if (!inside) {
      setInsideState(true);
      anchorPoint = valid;
      dynamicLockHeld = safeHasDynamicLock();
      lastActivityAt = now();
      setIdleState(false, true);
      ensureTimerRunning();
      return;
    }

    if (anchorPoint === null) {
      // If already idle without an anchor (e.g. mounted hovered before any move),
      // treat zero-delta / unverified boundary moves as anchor initialization only.
      if (idle) {
        const hasRealDelta = Boolean(
          delta &&
            typeof delta.dx === 'number' &&
            Number.isFinite(delta.dx) &&
            typeof delta.dy === 'number' &&
            Number.isFinite(delta.dy) &&
            Math.hypot(delta.dx, delta.dy) >= moveThresholdPx
        );
        anchorPoint = valid;
        if (!hasRealDelta) {
          return;
        }
        lastActivityAt = now();
        dynamicLockHeld = safeHasDynamicLock();
        setIdleState(false, true);
        ensureTimerRunning();
        return;
      }
      anchorPoint = valid;
      lastActivityAt = now();
      ensureTimerRunning();
      return;
    }

    const dist = Math.hypot(valid.x - anchorPoint.x, valid.y - anchorPoint.y);
    if (dist < moveThresholdPx) {
      return;
    }

    anchorPoint = valid;
    lastActivityAt = now();

    if (idle) {
      dynamicLockHeld = safeHasDynamicLock();
      setIdleState(false, true);
      ensureTimerRunning();
      return;
    }

    // While already awake, update only deadline & anchor without churning timers or React state.
    ensureTimerRunning();
  };

  const handlePointerEnter = (point?: PointerPoint | null) => {
    if (disposed || !enabled) return;
    const valid = normalizePoint(point);

    if (inside) {
      // Synthetic mouseenter caused by hiding toolbar at identical coordinates must never wake.
      if (!valid) return;
      if (anchorPoint === null) {
        anchorPoint = valid;
        return;
      }
      const dist = Math.hypot(valid.x - anchorPoint.x, valid.y - anchorPoint.y);
      if (dist >= moveThresholdPx) {
        handlePointerMove(valid);
      }
      return;
    }

    setInsideState(true);
    anchorPoint = valid;
    dynamicLockHeld = safeHasDynamicLock();
    lastActivityAt = now();
    setIdleState(false, true);
    if (!disposed && locks.size === 0) {
      scheduleCheck(dynamicLockHeld ? dynamicLockPollMs : timeoutMs);
    }
  };

  const handlePointerLeave = () => {
    if (disposed) return;
    leaveInternal(true);
  };

  const handlePointerActivity = (point?: PointerPoint | null) => {
    if (disposed || !enabled) return;
    const valid = normalizePoint(point);
    setInsideState(true);
    if (valid) anchorPoint = valid;
    lastActivityAt = now();
    if (idle) {
      dynamicLockHeld = safeHasDynamicLock();
      setIdleState(false, true);
    }
    ensureTimerRunning();
  };

  const setLock = (key: string, locked: boolean) => {
    if (disposed || !key) return;
    if (locked) {
      if (locks.has(key)) return;
      locks.add(key);
      dynamicLockHeld = false;
      clearPendingTimer();
      generation += 1;
      if (idle) {
        setIdleState(false, true);
      }
      return;
    }

    if (!locks.delete(key)) return;
    if (locks.size === 0 && enabled && inside) {
      dynamicLockHeld = safeHasDynamicLock();
      lastActivityAt = now();
      clearPendingTimer();
      generation += 1;
      scheduleCheck(dynamicLockHeld ? dynamicLockPollMs : timeoutMs);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearPendingTimer();
    generation += 1;
    locks.clear();
    enabled = false;
    setInsideState(false);
    idle = false;
    dynamicLockHeld = false;
    anchorPoint = null;
  };

  return {
    setEnabled,
    syncHoverPresence,
    syncDynamicLock,
    resetForContextChange,
    handlePointerEnter,
    handlePointerLeave,
    handlePointerMove,
    handlePointerActivity,
    setLock,
    isIdle: () => idle,
    isEnabled: () => enabled,
    isInside: () => inside,
    isDisposed: () => disposed,
    dispose,
  };
}

function mapMouseEventType(type: string): WebviewPointerActivityKind | null {
  switch (type) {
    case 'mouseMove':
      return 'move';
    case 'mouseDown':
      return 'down';
    case 'mouseUp':
      return 'up';
    case 'mouseWheel':
    case 'gestureScrollUpdate':
      return 'wheel';
    default:
      return null;
  }
}

export function createWebviewPointerActivityRelay(
  options: WebviewPointerActivityRelayOptions
): WebviewPointerActivityRelay {
  const throttleMs = Math.max(1, options.throttleMs ?? WEBVIEW_POINTER_THROTTLE_MS);
  const suppressTtlMs = Math.max(1, options.suppressTtlMs ?? WAKE_WEBVIEW_SUPPRESS_TTL_MS);
  const suppressTolerancePx = Math.max(0, options.suppressTolerancePx ?? 2);
  const now = options.now ?? defaultNow;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;

  let disposed = false;
  let lastMoveEmitAt = -Infinity;
  let lastWheelEmitAt = -Infinity;
  let trailingTimer: unknown = null;
  let pendingTrailingMove: WebviewPointerRelayEvent | null = null;
  let nextInjectToken = 1;
  const expectedInjectedMoves: Array<{ token: number; x: number; y: number; expiresAt: number }> = [];

  const clearTrailing = () => {
    if (trailingTimer !== null) {
      clearTimer(trailingTimer);
      trailingTimer = null;
    }
    pendingTrailingMove = null;
  };

  const pruneExpiredInjections = (currentNow: number) => {
    while (expectedInjectedMoves.length > 0 && expectedInjectedMoves[0].expiresAt < currentNow) {
      expectedInjectedMoves.shift();
    }
  };

  const consumeInjectedMoveMatch = (
    x: number | undefined,
    y: number | undefined,
    currentNow: number
  ): boolean => {
    pruneExpiredInjections(currentNow);
    if (expectedInjectedMoves.length === 0) return false;
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
      return false;
    }
    const idx = expectedInjectedMoves.findIndex(
      (entry) =>
        Math.abs(entry.x - x) <= suppressTolerancePx &&
        Math.abs(entry.y - y) <= suppressTolerancePx
    );
    if (idx === -1) return false;
    expectedInjectedMoves.splice(idx, 1);
    return true;
  };

  const beginInjectedMove = (x: number, y: number): number => {
    if (disposed || !Number.isFinite(x) || !Number.isFinite(y)) return 0;
    const currentNow = now();
    pruneExpiredInjections(currentNow);
    const token = nextInjectToken++;
    expectedInjectedMoves.push({
      token,
      x,
      y,
      expiresAt: currentNow + suppressTtlMs,
    });
    if (expectedInjectedMoves.length > 16) {
      expectedInjectedMoves.splice(0, expectedInjectedMoves.length - 16);
    }
    return token;
  };

  const endInjectedMove = (token: number) => {
    if (!token) return;
    const idx = expectedInjectedMoves.findIndex((entry) => entry.token === token);
    if (idx !== -1) {
      expectedInjectedMoves.splice(idx, 1);
    }
  };

  // Quantize to Math.floor to match Blink MouseEvent.screenX/screenY (FlooredIntPoint) across fractional DPIs.
  const resolveScreenPoint = (input: WebviewPointerRelayInput): PointerPoint | null => {
    if (
      typeof input.globalX === 'number' &&
      Number.isFinite(input.globalX) &&
      typeof input.globalY === 'number' &&
      Number.isFinite(input.globalY)
    ) {
      return { x: Math.floor(input.globalX), y: Math.floor(input.globalY) };
    }
    if (input.fallbackScreenPoint) {
      try {
        const pt = normalizePoint(input.fallbackScreenPoint());
        return pt ? { x: Math.floor(pt.x), y: Math.floor(pt.y) } : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  const handleMouseEvent = (input: WebviewPointerRelayInput): boolean => {
    if (disposed) return false;
    if (input.type === 'mouseLeave') {
      // Cancel queued trailing move so a departed pointer never re-arms the pane 100ms later (F-01).
      clearTrailing();
      return false;
    }

    const kind = mapMouseEventType(input.type);
    if (!kind) return false;

    const currentNow = now();
    if (kind === 'move' && consumeInjectedMoveMatch(input.x, input.y, currentNow)) {
      return false;
    }

    const screenPoint = resolveScreenPoint(input);
    const hasMovement =
      typeof input.movementX === 'number' &&
      Number.isFinite(input.movementX) &&
      typeof input.movementY === 'number' &&
      Number.isFinite(input.movementY);
    const eventPayload: WebviewPointerRelayEvent = {
      kind,
      ...(screenPoint ? { screenX: screenPoint.x, screenY: screenPoint.y } : {}),
      ...(hasMovement ? { movementX: input.movementX, movementY: input.movementY } : {}),
    };

    if (kind === 'down' || kind === 'up') {
      clearTrailing();
      options.onEmit(eventPayload);
      return true;
    }

    if (kind === 'wheel') {
      if (lastWheelEmitAt >= 0 && currentNow - lastWheelEmitAt < throttleMs) {
        return false;
      }
      lastWheelEmitAt = currentNow;
      clearTrailing();
      options.onEmit(eventPayload);
      return true;
    }

    if (!screenPoint) return false;

    const elapsed = currentNow - lastMoveEmitAt;
    if (lastMoveEmitAt < 0 || elapsed >= throttleMs) {
      clearTrailing();
      lastMoveEmitAt = currentNow;
      options.onEmit(eventPayload);
      return true;
    }

    // Coalesce trailing move while preserving accumulated movement delta for null-anchor first-frame wake (R-04).
    if (pendingTrailingMove && hasMovement) {
      const prevDx = typeof pendingTrailingMove.movementX === 'number' ? pendingTrailingMove.movementX : 0;
      const prevDy = typeof pendingTrailingMove.movementY === 'number' ? pendingTrailingMove.movementY : 0;
      pendingTrailingMove = {
        ...eventPayload,
        movementX: prevDx + input.movementX!,
        movementY: prevDy + input.movementY!,
      };
    } else {
      pendingTrailingMove = eventPayload;
    }

    if (trailingTimer === null) {
      const waitMs = Math.max(1, Math.ceil(throttleMs - elapsed));
      trailingTimer = setTimer(() => {
        trailingTimer = null;
        if (disposed || !pendingTrailingMove) return;
        const queued = pendingTrailingMove;
        pendingTrailingMove = null;
        lastMoveEmitAt = now();
        options.onEmit(queued);
      }, waitMs);
    }
    return true;
  };

  const resetPending = () => {
    clearTrailing();
    expectedInjectedMoves.length = 0;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    resetPending();
  };

  return {
    beginInjectedMove,
    endInjectedMove,
    handleMouseEvent,
    resetPending,
    dispose,
  };
}

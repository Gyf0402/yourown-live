import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import {
  createPanePointerIdleController,
  LIVE_PANE_POINTER_IDLE_MS,
  type PanePointerIdleController,
  type PointerPoint,
  type WebviewPointerActivityKind,
} from '../../shared/pane-pointer-idle';

export interface ExternalPointerActivity {
  kind: WebviewPointerActivityKind;
  screenX?: number;
  screenY?: number;
  movementX?: number;
  movementY?: number;
}

export interface UsePanePointerIdleOptions {
  containerRef: React.RefObject<HTMLElement | null>;
  enabled: boolean;
  resetKey: string | number;
  timeoutMs?: number;
  hasDynamicLock?: () => boolean;
  onWake?: () => void;
  onControlsReveal?: () => void;
}

export interface PanePointerIdleHandlers {
  onMouseEnter: (e: React.MouseEvent<HTMLElement>) => void;
  onMouseLeave: () => void;
  onMouseMove: (e: React.MouseEvent<HTMLElement>) => void;
  onPointerDownCapture: (e: React.PointerEvent<HTMLElement>) => void;
  onWheelCapture: (e: React.WheelEvent<HTMLElement>) => void;
  onFocusCapture: () => void;
  onBlurCapture: () => void;
  onKeyDownCapture: () => void;
}

export interface UsePanePointerIdleResult {
  isIdle: boolean;
  isIdleRef: React.RefObject<boolean>;
  isHoveredRef: React.RefObject<boolean>;
  setLock: (key: string, locked: boolean) => void;
  setDragLocked: (locked: boolean) => void;
  notifyExternalActivity: (activity: ExternalPointerActivity) => void;
  handlers: PanePointerIdleHandlers;
}

const EDITABLE_INPUT_SELECTOR =
  'input:not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]';

const PRESS_LOCK_KEY = '__pointer_press__';
const DRAG_LOCK_KEY = '__pane_drag__';

let globalPointerTrackerRefs = 0;
let lastKnownScreenPoint: PointerPoint | null = null;
let globalMouseMoveListener: ((ev: MouseEvent) => void) | null = null;
let globalPointerDownListener: ((ev: PointerEvent) => void) | null = null;

// Quantize host PointerEvent / MouseEvent coordinates with Math.floor to match Blink MouseEvent
// and Electron webview relay coordinates across fractional DPIs (R-03).
function recordKnownScreenPoint(x: unknown, y: unknown): PointerPoint | null {
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
    return null;
  }
  const point = { x: Math.floor(x), y: Math.floor(y) };
  lastKnownScreenPoint = point;
  return point;
}

function retainGlobalPointerTracker(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  globalPointerTrackerRefs += 1;
  if (globalPointerTrackerRefs === 1) {
    globalMouseMoveListener = (ev: MouseEvent) => {
      if (ev.isTrusted === false) return;
      recordKnownScreenPoint(ev.screenX, ev.screenY);
    };
    globalPointerDownListener = (ev: PointerEvent) => {
      if (ev.isTrusted === false) return;
      recordKnownScreenPoint(ev.screenX, ev.screenY);
    };
    window.addEventListener('mousemove', globalMouseMoveListener, { passive: true, capture: true });
    window.addEventListener('pointerdown', globalPointerDownListener, { passive: true, capture: true });
  }
  return () => {
    globalPointerTrackerRefs = Math.max(0, globalPointerTrackerRefs - 1);
    if (globalPointerTrackerRefs === 0) {
      lastKnownScreenPoint = null;
      if (typeof window.removeEventListener === 'function') {
        if (globalMouseMoveListener) {
          window.removeEventListener('mousemove', globalMouseMoveListener, { capture: true });
          globalMouseMoveListener = null;
        }
        if (globalPointerDownListener) {
          window.removeEventListener('pointerdown', globalPointerDownListener, { capture: true });
          globalPointerDownListener = null;
        }
      }
    }
  };
}

export function hasPaneInteractiveDomLock(
  container: HTMLElement | null,
  controlScopeSelector: string
): boolean {
  if (!container) return false;
  try {
    if (typeof container.querySelector === 'function' && container.querySelector('select:open')) {
      return true;
    }
  } catch {
    // Ignore engines without :open support
  }

  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active || typeof container.contains !== 'function' || !container.contains(active)) {
    return false;
  }

  if (typeof active.matches === 'function') {
    try {
      if (active.matches(EDITABLE_INPUT_SELECTOR)) {
        return true;
      }
    } catch {
      // Ignore selector error
    }

    try {
      if (
        controlScopeSelector &&
        typeof active.closest === 'function' &&
        Boolean(active.closest(controlScopeSelector)) &&
        active.matches(':focus-visible')
      ) {
        return true;
      }
    } catch {
      // Ignore selector error
    }
  }

  return false;
}

function isElementHovered(el: HTMLElement | null): boolean {
  if (!el || typeof el.matches !== 'function') return false;
  try {
    return el.matches(':hover');
  } catch {
    return false;
  }
}

function scheduleMicrotask(fn: () => void): void {
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(fn);
  } else {
    void Promise.resolve().then(fn);
  }
}

export function usePanePointerIdle({
  containerRef,
  enabled,
  resetKey,
  timeoutMs = LIVE_PANE_POINTER_IDLE_MS,
  hasDynamicLock,
  onWake,
  onControlsReveal,
}: UsePanePointerIdleOptions): UsePanePointerIdleResult {
  const [isIdle, setIsIdle] = useState(false);
  const isIdleRef = useRef(false);
  const isHoveredRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const hasDynamicLockRef = useRef(hasDynamicLock);
  hasDynamicLockRef.current = hasDynamicLock;
  const onWakeRef = useRef(onWake);
  onWakeRef.current = onWake;
  const onControlsRevealRef = useRef(onControlsReveal);
  onControlsRevealRef.current = onControlsReveal;

  const activeLocksRef = useRef<Set<string>>(new Set());
  const activePointersRef = useRef<Map<number, string>>(new Map());
  const wasEnabledRef = useRef(false);

  const createController = useCallback(
    () =>
      createPanePointerIdleController({
        timeoutMs,
        hasDynamicLock: () => Boolean(hasDynamicLockRef.current?.()),
        onIdleChange: (nextIdle) => {
          isIdleRef.current = nextIdle;
          setIsIdle((prev) => (prev === nextIdle ? prev : nextIdle));
        },
        onInsideChange: (nextInside) => {
          const prevInside = isHoveredRef.current;
          isHoveredRef.current = nextInside;
          if (!prevInside && nextInside) {
            onControlsRevealRef.current?.();
          }
        },
        onWake: () => {
          onWakeRef.current?.();
          onControlsRevealRef.current?.();
        },
      }),
    [timeoutMs]
  );

  const controllerRef = useRef<PanePointerIdleController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createController();
  }

  const getActiveController = useCallback((): PanePointerIdleController => {
    let ctrl = controllerRef.current;
    if (!ctrl || ctrl.isDisposed()) {
      ctrl = createController();
      controllerRef.current = ctrl;
      for (const lockKey of activeLocksRef.current) {
        ctrl.setLock(lockKey, true);
      }
    }
    return ctrl;
  }, [createController]);

  const setLock = useCallback((key: string, locked: boolean) => {
    if (!key) return;
    if (locked) {
      activeLocksRef.current.add(key);
    } else {
      activeLocksRef.current.delete(key);
    }
    controllerRef.current?.setLock(key, locked);
  }, []);

  const clearTransientInteractionLocks = useCallback(
    (includeDrag: boolean) => {
      activePointersRef.current.clear();
      setLock(PRESS_LOCK_KEY, false);
      if (includeDrag) {
        setLock(DRAG_LOCK_KEY, false);
      }
    },
    [setLock]
  );

  // Mouse move with buttons===0 only clears mouse-typed pointers & HTML5 drag, preserving active touch/pen holds (R-05).
  const clearMouseTransientLocks = useCallback(() => {
    for (const [id, pType] of activePointersRef.current.entries()) {
      if (pType === 'mouse' || pType === '') {
        activePointersRef.current.delete(id);
      }
    }
    if (activePointersRef.current.size === 0) {
      setLock(PRESS_LOCK_KEY, false);
    }
    setLock(DRAG_LOCK_KEY, false);
  }, [setLock]);

  const setDragLocked = useCallback(
    (locked: boolean) => {
      setLock(DRAG_LOCK_KEY, locked);
    },
    [setLock]
  );

  // Lifecycle mount/unmount & React StrictMode double-mount safety
  useEffect(() => {
    const releaseGlobalTracker = retainGlobalPointerTracker();
    const ctrl = getActiveController();
    return () => {
      releaseGlobalTracker();
      wasEnabledRef.current = false;
      isIdleRef.current = false;
      isHoveredRef.current = false;
      activePointersRef.current.clear();
      ctrl.dispose();
    };
  }, [getActiveController]);

  // Synchronize enabled state and physical slot / layout / binding context changes
  useEffect(() => {
    const ctrl = getActiveController();
    let rafId: number | null = null;

    if (!enabled) {
      wasEnabledRef.current = false;
      clearTransientInteractionLocks(true);
      ctrl.setEnabled(false);
      isIdleRef.current = false;
      isHoveredRef.current = false;
      setIsIdle(false);
      return;
    }

    const hoveredNow = isElementHovered(containerRef.current);
    if (!wasEnabledRef.current) {
      wasEnabledRef.current = true;
      ctrl.setEnabled(true, hoveredNow, lastKnownScreenPoint);
    } else {
      // Context change (room switch, slot swap, webview remount): clear stale press/drag locks while keeping business locks (F-02).
      clearTransientInteractionLocks(true);
      ctrl.resetForContextChange(hoveredNow, lastKnownScreenPoint);
    }

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (!enabledRef.current || ctrl.isDisposed()) return;
        ctrl.syncHoverPresence(isElementHovered(containerRef.current), lastKnownScreenPoint);
      });
    }

    const handleReleasePointer = (ev?: PointerEvent) => {
      const pointerId = ev?.pointerId;
      if (typeof pointerId === 'number' && Number.isFinite(pointerId)) {
        if (activePointersRef.current.has(pointerId)) {
          activePointersRef.current.delete(pointerId);
          if (activePointersRef.current.size === 0) {
            setLock(PRESS_LOCK_KEY, false);
          }
        } else if (activePointersRef.current.size === 0) {
          setLock(PRESS_LOCK_KEY, false);
        }
      } else {
        activePointersRef.current.clear();
        setLock(PRESS_LOCK_KEY, false);
      }
    };

    const handleReleaseAllTransient = () => {
      clearTransientInteractionLocks(true);
    };

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (!enabledRef.current || ctrl.isDisposed()) return;
        ctrl.syncHoverPresence(isElementHovered(containerRef.current), lastKnownScreenPoint);
      });
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointerup', handleReleasePointer as EventListener, true);
      window.addEventListener('pointercancel', handleReleasePointer as EventListener, true);
      window.addEventListener('lostpointercapture', handleReleasePointer as EventListener, true);
      window.addEventListener('dragend', handleReleaseAllTransient, true);
      window.addEventListener('drop', handleReleaseAllTransient, true);
      window.addEventListener('blur', handleReleaseAllTransient);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointerup', handleReleasePointer as EventListener, true);
        window.removeEventListener('pointercancel', handleReleasePointer as EventListener, true);
        window.removeEventListener('lostpointercapture', handleReleasePointer as EventListener, true);
        window.removeEventListener('dragend', handleReleaseAllTransient, true);
        window.removeEventListener('drop', handleReleaseAllTransient, true);
        window.removeEventListener('blur', handleReleaseAllTransient);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [enabled, resetKey, containerRef, getActiveController, clearTransientInteractionLocks, setLock]);

  const notifyExternalActivity = useCallback(
    (activity: ExternalPointerActivity) => {
      if (!enabledRef.current) return;
      const ctrl = controllerRef.current;
      if (!ctrl || ctrl.isDisposed()) return;

      // Guard against delayed trailing webview IPC re-arming a pane after pointer left (F-01).
      const container = containerRef.current;
      if (container && typeof container.matches === 'function' && !isElementHovered(container)) {
        return;
      }

      const point = recordKnownScreenPoint(activity.screenX, activity.screenY);
      switch (activity.kind) {
        case 'down':
        case 'up':
        case 'wheel':
          // Electron 45 WebMouseEvent omits button modifiers on mouseMove, so guest press/release/wheel
          // refresh activity & wake immediately without risking an un-observable cross-origin press deadlock (R-01).
          ctrl.handlePointerActivity(point);
          break;
        case 'move':
          if (point) {
            const dx =
              typeof activity.movementX === 'number' && Number.isFinite(activity.movementX)
                ? activity.movementX
                : undefined;
            const dy =
              typeof activity.movementY === 'number' && Number.isFinite(activity.movementY)
                ? activity.movementY
                : undefined;
            ctrl.handlePointerMove(
              point,
              dx !== undefined && dy !== undefined ? { dx, dy } : undefined
            );
          }
          break;
        default:
          break;
      }
    },
    [containerRef]
  );

  const handlers = useMemo<PanePointerIdleHandlers>(
    () => ({
      onMouseEnter: (e) => {
        if (!enabledRef.current) return;
        if (e.nativeEvent && e.nativeEvent.isTrusted === false) return;
        if (e.buttons === 0) {
          clearMouseTransientLocks();
        }
        const point = recordKnownScreenPoint(e.screenX, e.screenY);
        controllerRef.current?.handlePointerEnter(point);
      },
      onMouseLeave: () => {
        controllerRef.current?.handlePointerLeave();
      },
      onMouseMove: (e) => {
        if (!enabledRef.current) return;
        if (e.nativeEvent && e.nativeEvent.isTrusted === false) return;
        if (e.buttons === 0) {
          clearMouseTransientLocks();
        }
        const point = recordKnownScreenPoint(e.screenX, e.screenY);
        if (point) {
          const dx = typeof e.movementX === 'number' && Number.isFinite(e.movementX) ? e.movementX : undefined;
          const dy = typeof e.movementY === 'number' && Number.isFinite(e.movementY) ? e.movementY : undefined;
          controllerRef.current?.handlePointerMove(
            point,
            dx !== undefined && dy !== undefined ? { dx, dy } : undefined
          );
        }
      },
      onPointerDownCapture: (e) => {
        if (!enabledRef.current) return;
        if (e.nativeEvent && e.nativeEvent.isTrusted === false) return;
        const point = recordKnownScreenPoint(e.screenX, e.screenY);
        if (typeof e.pointerId === 'number' && Number.isFinite(e.pointerId)) {
          activePointersRef.current.set(e.pointerId, typeof e.pointerType === 'string' ? e.pointerType : 'mouse');
        }
        setLock(PRESS_LOCK_KEY, true);
        controllerRef.current?.handlePointerActivity(point);
      },
      onWheelCapture: (e) => {
        if (!enabledRef.current) return;
        if (e.nativeEvent && e.nativeEvent.isTrusted === false) return;
        const point = recordKnownScreenPoint(e.screenX, e.screenY);
        controllerRef.current?.handlePointerActivity(point);
      },
      onFocusCapture: () => {
        if (!enabledRef.current) return;
        controllerRef.current?.syncDynamicLock();
      },
      onBlurCapture: () => {
        if (!enabledRef.current) return;
        scheduleMicrotask(() => {
          if (!enabledRef.current) return;
          controllerRef.current?.syncDynamicLock();
        });
      },
      onKeyDownCapture: () => {
        if (!enabledRef.current) return;
        scheduleMicrotask(() => {
          if (!enabledRef.current) return;
          controllerRef.current?.syncDynamicLock();
        });
      },
    }),
    [clearMouseTransientLocks, setLock]
  );

  return {
    isIdle,
    isIdleRef,
    isHoveredRef,
    setLock,
    setDragLocked,
    notifyExternalActivity,
    handlers,
  };
}

import type { StageDockWindowPreferences } from './types';

export const STAGE_DOCK_MIN_WIDTH = 640;
export const STAGE_DOCK_MIN_HEIGHT = 420;
export const STAGE_DOCK_DEFAULT_WIDTH = 1280;
export const STAGE_DOCK_DEFAULT_HEIGHT = 820;

export interface StageDisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StageDisplayDescriptor {
  id: number;
  bounds: StageDisplayRect;
  workArea: StageDisplayRect;
  scaleFactor?: number;
  label?: string;
}

export interface StageDockPlacementResult {
  bounds: StageDisplayRect;
  displayId: number;
  maximized: boolean;
  usedSecondaryDisplay: boolean;
}

function intersectionArea(a: StageDisplayRect, b: StageDisplayRect): {
  width: number;
  height: number;
  area: number;
} {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { width, height, area: width * height };
}

function isValidRect(rect: StageDisplayRect | undefined): rect is StageDisplayRect {
  return Boolean(
    rect &&
      Number.isFinite(rect.x) &&
      Number.isFinite(rect.y) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.width > 0 &&
      rect.height > 0
  );
}

export function clampRectIntoWorkArea(
  rect: StageDisplayRect,
  workArea: StageDisplayRect
): StageDisplayRect {
  const maxW = Math.max(1, Math.round(workArea.width));
  const maxH = Math.max(1, Math.round(workArea.height));
  const minW = Math.min(STAGE_DOCK_MIN_WIDTH, maxW);
  const minH = Math.min(STAGE_DOCK_MIN_HEIGHT, maxH);
  const width = Math.max(minW, Math.min(maxW, Math.round(rect.width)));
  const height = Math.max(minH, Math.min(maxH, Math.round(rect.height)));
  const maxX = Math.round(workArea.x + Math.max(0, maxW - width));
  const maxY = Math.round(workArea.y + Math.max(0, maxH - height));
  const x = Math.max(Math.round(workArea.x), Math.min(maxX, Math.round(rect.x)));
  const y = Math.max(Math.round(workArea.y), Math.min(maxY, Math.round(rect.y)));
  return { x, y, width, height };
}

export function computeCenteredBoundsInDisplay(
  display: StageDisplayDescriptor,
  fillRatio = 0.9
): StageDisplayRect {
  const wa = display.workArea;
  const maxW = Math.max(1, Math.round(wa.width));
  const maxH = Math.max(1, Math.round(wa.height));
  const targetW = Math.max(Math.min(STAGE_DOCK_MIN_WIDTH, maxW), Math.round(maxW * fillRatio));
  const targetH = Math.max(Math.min(STAGE_DOCK_MIN_HEIGHT, maxH), Math.round(maxH * fillRatio));
  const width = Math.min(maxW, targetW);
  const height = Math.min(maxH, targetH);
  const x = Math.round(wa.x + Math.max(0, (maxW - width) / 2));
  const y = Math.round(wa.y + Math.max(0, (maxH - height) / 2));
  return { x, y, width, height };
}

export function findDisplayContainingRect(
  rect: StageDisplayRect | undefined,
  displays: ReadonlyArray<StageDisplayDescriptor>
): StageDisplayDescriptor | null {
  if (!isValidRect(rect) || displays.length === 0) return null;
  let best: StageDisplayDescriptor | null = null;
  let bestArea = 0;
  for (const display of displays) {
    const overlap = intersectionArea(rect, display.workArea);
    if (overlap.width >= 100 && overlap.height >= 80 && overlap.area > bestArea) {
      bestArea = overlap.area;
      best = display;
    }
  }
  return best;
}

function findPrimaryDisplay(
  displays: ReadonlyArray<StageDisplayDescriptor>,
  primaryDisplayId?: number
): StageDisplayDescriptor {
  if (primaryDisplayId !== undefined) {
    const match = displays.find((d) => d.id === primaryDisplayId);
    if (match) return match;
  }
  return (
    displays[0] ?? {
      id: 0,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    }
  );
}

/**
 * Resolves initial StageDock window placement across single-screen and multi-monitor setups:
 * 1. Saved `displayId` still exists -> restore saved bounds clamped to that display's workArea (or centered).
 * 2. Saved `bounds` overlaps any existing display -> clamp into that display's workArea.
 * 3. Any secondary display distinct from main window's display -> center at 90% of its workArea.
 * 4. Single-display fallback -> independent offset window so it doesn't completely obscure Main.
 */
export function resolveStageDockInitialBounds(input: {
  displays: ReadonlyArray<StageDisplayDescriptor>;
  primaryDisplayId?: number;
  mainWindowBounds?: StageDisplayRect;
  saved?: StageDockWindowPreferences;
}): StageDockPlacementResult {
  const { displays, primaryDisplayId, mainWindowBounds, saved } = input;
  const primary = findPrimaryDisplay(displays, primaryDisplayId);
  const mainDisplay = findDisplayContainingRect(mainWindowBounds, displays) ?? primary;

  // 1) Explicit saved displayId still connected
  if (saved?.displayId !== undefined) {
    const target = displays.find((d) => d.id === saved.displayId);
    if (target) {
      const bounds = isValidRect(saved.bounds)
        ? clampRectIntoWorkArea(saved.bounds, target.workArea)
        : computeCenteredBoundsInDisplay(target, 0.9);
      return {
        bounds,
        displayId: target.id,
        maximized: Boolean(saved.maximized),
        usedSecondaryDisplay: target.id !== mainDisplay.id,
      };
    }
  }

  // 2) Saved bounds overlap an active display (handles OS displayId churn on reboot/reconnect)
  if (isValidRect(saved?.bounds)) {
    const matched = findDisplayContainingRect(saved.bounds, displays);
    if (matched) {
      return {
        bounds: clampRectIntoWorkArea(saved.bounds, matched.workArea),
        displayId: matched.id,
        maximized: Boolean(saved.maximized),
        usedSecondaryDisplay: matched.id !== mainDisplay.id,
      };
    }
  }

  // 3) Automatic placement on the first secondary monitor distinct from Main
  const secondary = displays.find((d) => d.id !== mainDisplay.id);
  if (secondary) {
    return {
      bounds: computeCenteredBoundsInDisplay(secondary, 0.9),
      displayId: secondary.id,
      maximized: false,
      usedSecondaryDisplay: true,
    };
  }

  // 4) Single-display fallback: offset independent window
  const wa = mainDisplay.workArea;
  const maxW = Math.max(1, Math.round(wa.width));
  const maxH = Math.max(1, Math.round(wa.height));
  const width = Math.max(
    Math.min(STAGE_DOCK_MIN_WIDTH, maxW),
    Math.min(maxW, Math.round(Math.min(STAGE_DOCK_DEFAULT_WIDTH, maxW * 0.78)))
  );
  const height = Math.max(
    Math.min(STAGE_DOCK_MIN_HEIGHT, maxH),
    Math.min(maxH, Math.round(Math.min(STAGE_DOCK_DEFAULT_HEIGHT, maxH * 0.76)))
  );
  const offsetX = isValidRect(mainWindowBounds)
    ? mainWindowBounds.x + 48
    : wa.x + Math.round((maxW - width) / 2);
  const offsetY = isValidRect(mainWindowBounds)
    ? mainWindowBounds.y + 48
    : wa.y + Math.round((maxH - height) / 2);

  return {
    bounds: clampRectIntoWorkArea({ x: offsetX, y: offsetY, width, height }, wa),
    displayId: mainDisplay.id,
    maximized: false,
    usedSecondaryDisplay: false,
  };
}

/**
 * Re-validates the dock window's bounds after `display-removed` or `display-metrics-changed`.
 * Safely recovers offscreen windows back onto a surviving monitor.
 */
export function resolveStageDockBoundsAfterDisplayChange(input: {
  currentBounds: StageDisplayRect;
  displays: ReadonlyArray<StageDisplayDescriptor>;
  primaryDisplayId?: number;
  mainWindowBounds?: StageDisplayRect;
  isFullScreen?: boolean;
}): { bounds: StageDisplayRect; displayId: number; migrated: boolean } {
  const { currentBounds, displays, primaryDisplayId, mainWindowBounds, isFullScreen } = input;
  const primary = findPrimaryDisplay(displays, primaryDisplayId);
  const mainDisplay = findDisplayContainingRect(mainWindowBounds, displays) ?? primary;

  const matched = findDisplayContainingRect(currentBounds, displays);
  if (matched) {
    // Fullscreen windows occupy `display.bounds` (not `workArea`); when their monitor still exists,
    // never misclassify them as offscreen or force them out of fullscreen!
    if (isFullScreen) {
      return { bounds: currentBounds, displayId: matched.id, migrated: false };
    }
    const clamped = clampRectIntoWorkArea(currentBounds, matched.workArea);
    const changed =
      clamped.x !== currentBounds.x ||
      clamped.y !== currentBounds.y ||
      clamped.width !== currentBounds.width ||
      clamped.height !== currentBounds.height;
    return { bounds: clamped, displayId: matched.id, migrated: changed };
  }

  // Surviving secondary display preferred; otherwise safely recover to primary/main display
  const target = displays.find((d) => d.id !== mainDisplay.id) ?? primary;
  const bounds = isValidRect(currentBounds)
    ? clampRectIntoWorkArea(
        {
          x: Math.round(target.workArea.x + Math.max(0, (target.workArea.width - currentBounds.width) / 2)),
          y: Math.round(target.workArea.y + Math.max(0, (target.workArea.height - currentBounds.height) / 2)),
          width: currentBounds.width,
          height: currentBounds.height,
        },
        target.workArea
      )
    : computeCenteredBoundsInDisplay(target, 0.88);
  return { bounds, displayId: target.id, migrated: true };
}

export function resolveStageDockBoundsForDisplay(
  display: StageDisplayDescriptor,
  preferredSize?: { width: number; height: number }
): StageDisplayRect {
  if (
    preferredSize &&
    Number.isFinite(preferredSize.width) &&
    Number.isFinite(preferredSize.height) &&
    preferredSize.width > 0 &&
    preferredSize.height > 0
  ) {
    const wa = display.workArea;
    const width = Math.min(Math.round(wa.width), Math.max(Math.min(STAGE_DOCK_MIN_WIDTH, wa.width), Math.round(preferredSize.width)));
    const height = Math.min(Math.round(wa.height), Math.max(Math.min(STAGE_DOCK_MIN_HEIGHT, wa.height), Math.round(preferredSize.height)));
    return clampRectIntoWorkArea(
      {
        x: Math.round(wa.x + Math.max(0, (wa.width - width) / 2)),
        y: Math.round(wa.y + Math.max(0, (wa.height - height) / 2)),
        width,
        height,
      },
      wa
    );
  }
  return computeCenteredBoundsInDisplay(display, 0.9);
}

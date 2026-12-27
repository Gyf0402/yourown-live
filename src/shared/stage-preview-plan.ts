import { MAX_STAGE_DOCK_SLOTS } from './pane-limits';
import type { StageDecodeCap } from './types';

export interface StagePreviewSlotMeta {
  slotIndex: number;
  /** True only when this slot is eligible for direct-stream live decoding in dock preview. */
  directPlayable: boolean;
  /** True when this slot has a channel/URL assigned (even if web/full/paused/cast-suspended). */
  occupied: boolean;
}

export interface StagePreviewPlanInput {
  dockOrder: ReadonlyArray<number>;
  pageSize: number;
  pageIndex: number;
  decodeCap: StageDecodeCap;
  slots: ReadonlyMap<number, StagePreviewSlotMeta> | Readonly<Record<number, StagePreviewSlotMeta | undefined>>;
  /**
   * Optional viewport-visible slot subset (used by single-window SplitGrid horizontal dock fallback).
   * When omitted, pagination (`pageIndex` / `pageSize`) defines the active page scope.
   */
  visibleSlotsOverride?: ReadonlyArray<number>;
  previousLiveSlots?: ReadonlyArray<number>;
  pinnedSlots?: ReadonlyArray<number>;
  manualPreviewSlots?: ReadonlyArray<number>;
  hoveredSlot?: number | null;
  lruTimestamps?: Readonly<Record<number, number>>;
}

export interface StagePreviewPlan {
  pageIndex: number;
  pageCount: number;
  pageSize: number;
  /** Physical slots belonging to the current page (or full dockOrder in single-window override mode). */
  pageSlots: number[];
  /** Physical slots granted active media decoding (always <= numeric decodeCap). */
  liveSlots: number[];
  /** Occupied slots in pageSlots that are NOT in liveSlots (rendered as StageStatusCard). */
  cardSlots: number[];
  /** Previously live slots that must be torn down before activating new live slots. */
  evictedSlots: number[];
  /** Active pinned slots on the current page (clamped to numeric decodeCap). */
  effectivePinnedSlots: number[];
  /** True when a manual/hover preview request could not be admitted because all budget slots are pinned. */
  blockedByAllPinned: boolean;
}

function readSlotMeta(
  slots: StagePreviewPlanInput['slots'],
  slotIndex: number
): StagePreviewSlotMeta | undefined {
  if (slots instanceof Map) return slots.get(slotIndex);
  return (slots as Readonly<Record<number, StagePreviewSlotMeta | undefined>>)[slotIndex];
}

function readTimestamp(
  lru: Readonly<Record<number, number>> | undefined,
  slotIndex: number
): number {
  const value = lru?.[slotIndex];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function uniqueValidSlots(
  list: ReadonlyArray<number> | undefined,
  allowed: ReadonlySet<number>
): number[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const slot of list) {
    if (allowed.has(slot) && !seen.has(slot)) {
      seen.add(slot);
      out.push(slot);
    }
  }
  return out;
}

/**
 * Pure dual-layer concurrency planner shared by both the multi-screen `StageDockGrid`
 * and the single-window fallback `SplitGrid`.
 *
 * Guarantees:
 * - Off-page slots never receive decode budget (even if previously pinned/manual).
 * - Empty, web/full, paused, and cast-suspended slots never consume decode budget.
 * - When `decodeCap` is numeric, `liveSlots.length <= decodeCap` always holds.
 * - LRU eviction deterministically evicts the least-recently-interacted unpinned slot
 *   and reports it in `evictedSlots` so callers revoke before granting new streams.
 */
export function computeStagePreviewPlan(input: StagePreviewPlanInput): StagePreviewPlan {
  const dockOrder = input.dockOrder;
  const safePageSize = Math.max(
    1,
    Math.min(
      MAX_STAGE_DOCK_SLOTS,
      typeof input.pageSize === 'number' && Number.isFinite(input.pageSize)
        ? Math.trunc(input.pageSize)
        : 1
    )
  );
  const pageCount = Math.max(1, Math.ceil(dockOrder.length / safePageSize));
  const rawPage =
    typeof input.pageIndex === 'number' && Number.isFinite(input.pageIndex)
      ? Math.trunc(input.pageIndex)
      : 0;
  const pageIndex = Math.max(0, Math.min(pageCount - 1, rawPage));

  const usingViewportOverride = Array.isArray(input.visibleSlotsOverride);
  const pageSlots = usingViewportOverride
    ? [...dockOrder]
    : dockOrder.slice(pageIndex * safePageSize, (pageIndex + 1) * safePageSize);

  const dockSet = new Set(dockOrder);
  const scopeOrder = usingViewportOverride
    ? (() => {
        const visible = uniqueValidSlots(input.visibleSlotsOverride, dockSet);
        const visibleSet = new Set(visible);
        // Prioritize currently visible horizontal dock tiles first, then remaining dock slots
        // only when manual/pinned or when viewport has fewer tiles than budget.
        return [...visible, ...dockOrder.filter((s) => !visibleSet.has(s))];
      })()
    : pageSlots;

  const eligibleOrder = scopeOrder.filter((slot) => readSlotMeta(input.slots, slot)?.directPlayable === true);
  const eligibleSet = new Set(eligibleOrder);

  const numericCap =
    input.decodeCap === 'unlimited'
      ? eligibleOrder.length
      : Math.max(0, Math.min(eligibleOrder.length, input.decodeCap));

  const liveSet = new Set<number>();
  const effectivePinnedSlots: number[] = [];

  // Tier 1: Pinned slots on the current page/scope (never exceed numericCap)
  const pinnedEligible = uniqueValidSlots(input.pinnedSlots, eligibleSet);
  for (const slot of pinnedEligible) {
    if (liveSet.size >= numericCap) break;
    liveSet.add(slot);
    effectivePinnedSlots.push(slot);
  }

  // Tier 2: Explicit manual preview requests, ordered by most recent LRU timestamp first
  const manualEligible = uniqueValidSlots(input.manualPreviewSlots, eligibleSet)
    .filter((slot) => !liveSet.has(slot))
    .sort((a, b) => {
      const diff = readTimestamp(input.lruTimestamps, b) - readTimestamp(input.lruTimestamps, a);
      return diff !== 0 ? diff : scopeOrder.indexOf(a) - scopeOrder.indexOf(b);
    });
  let blockedByAllPinned = false;
  for (const slot of manualEligible) {
    if (liveSet.size >= numericCap) {
      if (input.decodeCap !== 'unlimited' && effectivePinnedSlots.length >= input.decodeCap) {
        blockedByAllPinned = true;
      }
      break;
    }
    liveSet.add(slot);
  }

  // Tier 3: Debounced hovered slot
  if (
    typeof input.hoveredSlot === 'number' &&
    eligibleSet.has(input.hoveredSlot) &&
    !liveSet.has(input.hoveredSlot)
  ) {
    if (liveSet.size < numericCap) {
      liveSet.add(input.hoveredSlot);
    } else if (input.decodeCap !== 'unlimited' && effectivePinnedSlots.length >= input.decodeCap) {
      blockedByAllPinned = true;
    }
  }

  // Tier 4 & Tier 5:
  // In single-window viewport override mode, viewport-visible tiles MUST outrank offscreen historical
  // tiles so horizontal scrolling immediately decodes newly visible rooms instead of keeping offscreen slots!
  if (usingViewportOverride) {
    const visibleSet = new Set(uniqueValidSlots(input.visibleSlotsOverride, eligibleSet));
    const prevSet = new Set(
      Array.isArray(input.previousLiveSlots)
        ? uniqueValidSlots(input.previousLiveSlots, eligibleSet)
        : []
    );

    const sortByLruThenScope = (a: number, b: number) => {
      const diff = readTimestamp(input.lruTimestamps, b) - readTimestamp(input.lruTimestamps, a);
      return diff !== 0 ? diff : scopeOrder.indexOf(a) - scopeOrder.indexOf(b);
    };

    // Tier 4a: Previously-live slots that are CURRENTLY visible in viewport (minimizes churn while staying visible)
    const prevVisible = [...prevSet]
      .filter((s) => visibleSet.has(s) && !liveSet.has(s))
      .sort(sortByLruThenScope);
    for (const slot of prevVisible) {
      if (liveSet.size >= numericCap) break;
      liveSet.add(slot);
    }

    // Tier 4b: Newly-visible slots in viewport order
    for (const slot of eligibleOrder) {
      if (liveSet.size >= numericCap) break;
      if (!visibleSet.has(slot) || liveSet.has(slot)) continue;
      liveSet.add(slot);
    }

    // Tier 5a: Remaining previously-live offscreen slots (if viewport has fewer tiles than budget)
    const prevOffscreen = [...prevSet]
      .filter((s) => !visibleSet.has(s) && !liveSet.has(s))
      .sort(sortByLruThenScope);
    for (const slot of prevOffscreen) {
      if (liveSet.size >= numericCap) break;
      liveSet.add(slot);
    }

    // Tier 5b: Remaining offscreen slots in order
    for (const slot of eligibleOrder) {
      if (liveSet.size >= numericCap) break;
      liveSet.add(slot);
    }
  } else {
    // Tier 4: Retain previously active eligible slots by most-recent LRU timestamp (minimizing churn)
    if (liveSet.size < numericCap && Array.isArray(input.previousLiveSlots)) {
      const prevEligible = uniqueValidSlots(input.previousLiveSlots, eligibleSet)
        .filter((slot) => !liveSet.has(slot))
        .sort((a, b) => {
          const diff = readTimestamp(input.lruTimestamps, b) - readTimestamp(input.lruTimestamps, a);
          return diff !== 0 ? diff : scopeOrder.indexOf(a) - scopeOrder.indexOf(b);
        });
      for (const slot of prevEligible) {
        if (liveSet.size >= numericCap) break;
        liveSet.add(slot);
      }
    }

    // Tier 5: Fill remaining budget in visual order
    for (const slot of eligibleOrder) {
      if (liveSet.size >= numericCap) break;
      liveSet.add(slot);
    }
  }

  const liveSlots = pageSlots.filter((slot) => liveSet.has(slot));
  const cardSlots = pageSlots.filter(
    (slot) => !liveSet.has(slot) && readSlotMeta(input.slots, slot)?.occupied === true
  );
  const evictedSlots = Array.isArray(input.previousLiveSlots)
    ? [...new Set(input.previousLiveSlots)].filter((slot) => !liveSet.has(slot))
    : [];

  return {
    pageIndex,
    pageCount,
    pageSize: safePageSize,
    pageSlots,
    liveSlots,
    cardSlots,
    evictedSlots,
    effectivePinnedSlots,
    blockedByAllPinned,
  };
}

/**
 * Helper to locate which 0-based page contains a given dock slot.
 */
export function findStageDockPageForSlot(
  dockOrder: ReadonlyArray<number>,
  slotIndex: number,
  pageSize: number
): number | null {
  const idx = dockOrder.indexOf(slotIndex);
  if (idx === -1) return null;
  const safeSize = Math.max(1, Math.trunc(Number.isFinite(pageSize) ? pageSize : 1));
  return Math.floor(idx / safeSize);
}

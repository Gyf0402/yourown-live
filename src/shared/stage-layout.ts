import {
  MAX_CUSTOM_LEAVES,
  countCustomLeaves,
  createCustomLayoutFromPreset,
  getCustomLayoutSlots,
  getMaxCustomLayoutSlot,
  sanitizeCustomLayout,
} from './custom-layout';
import {
  buildWebRoomId,
  findMatchingLiveChannel,
  formatWebUrlLabel,
  getChannelPlatformMeta,
  isLivePlatform,
  isValidLayoutMode,
  LAYOUT_CONFIGS,
  normalizeWebDedupUrl,
  parseLiveInput,
} from './platforms';
import {
  BASE_PANE_SLOTS,
  MAX_DESKTOP_PANE_SLOTS,
  MAX_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
} from './pane-limits';
import type {
  AppSettings,
  Channel,
  CustomLayoutNode,
  LayoutMode,
  PaneSlot,
  StageLayoutSnapshot,
} from './types';

export {
  BASE_PANE_SLOTS,
  MAX_DESKTOP_PANE_SLOTS,
  MAX_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
};
export const MIN_STAGE_DOCK_SLOTS = 1;
export const DEFAULT_STAGE_DOCK_SLOTS = 3;
export const DEFAULT_STAGE_ROW_RATIO = 74;
export const MIN_STAGE_ROW_RATIO = 45;
export const MAX_STAGE_ROW_RATIO = 85;

export const MAX_PERSISTED_LAYOUT_REVISION = Number.MAX_SAFE_INTEGER - 1_000_000;

export function sanitizeLayoutRevision(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : 0;
}

export function sanitizePersistedLayoutRevision(raw: unknown): number {
  const rev = sanitizeLayoutRevision(raw);
  return rev > MAX_PERSISTED_LAYOUT_REVISION ? 0 : rev;
}

export function bumpLayoutRevision(settings: Pick<AppSettings, 'layoutRevision'>): number {
  const rev = sanitizeLayoutRevision(settings.layoutRevision);
  return rev >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : rev + 1;
}

export function createEmptyPane(slotIndex: number, muted = slotIndex !== 0): PaneSlot {
  return {
    slotIndex,
    channelId: null,
    url: null,
    platform: null,
    title: `画面 ${slotIndex + 1}`,
    muted,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  };
}

export function ensurePaneSlots(panes: ReadonlyArray<PaneSlot>, minCount: number): PaneSlot[] {
  const targetLen = Math.min(
    MAX_DESKTOP_PANE_SLOTS,
    Math.max(BASE_PANE_SLOTS, panes.length, Math.trunc(Number.isFinite(minCount) ? minCount : 0))
  );
  if (panes.length === targetLen && panes.every((p, idx) => p && p.slotIndex === idx)) {
    return panes as PaneSlot[];
  }
  const result: PaneSlot[] = new Array(targetLen);
  for (let i = 0; i < targetLen; i += 1) {
    const existing = panes[i];
    if (existing) {
      result[i] = existing.slotIndex === i ? existing : { ...existing, slotIndex: i };
    } else {
      result[i] = createEmptyPane(i, i !== 0);
    }
  }
  return result;
}

export function clampStageDockCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count)) return DEFAULT_STAGE_DOCK_SLOTS;
  return Math.max(MIN_STAGE_DOCK_SLOTS, Math.min(MAX_STAGE_DOCK_SLOTS, Math.trunc(count)));
}

export function clampStageRowRatio(ratio: unknown): number {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return DEFAULT_STAGE_ROW_RATIO;
  return Math.max(MIN_STAGE_ROW_RATIO, Math.min(MAX_STAGE_ROW_RATIO, ratio));
}

export function sanitizeStageDockOrder(
  raw: unknown,
  maxSlots: number,
  mainSlotIndex: number
): number[] {
  if (!Array.isArray(raw)) return [];
  const safeMax = Math.max(0, Math.min(MAX_DESKTOP_PANE_SLOTS, Math.trunc(maxSlots)));
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (
      typeof item !== 'number' ||
      !Number.isInteger(item) ||
      item < 0 ||
      item >= safeMax ||
      item === mainSlotIndex ||
      seen.has(item)
    ) {
      continue;
    }
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_STAGE_DOCK_SLOTS) break;
  }
  return out;
}

type StageOrderSettings = Pick<
  AppSettings,
  'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder'
> & { panes?: ReadonlyArray<PaneSlot> };

function getValidCustomTree(
  settings: Pick<AppSettings, 'customLayout'> & { panes?: ReadonlyArray<PaneSlot> }
): CustomLayoutNode | null {
  return sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS);
}

function getStageMaxSlotBound(settings: { panes?: ReadonlyArray<PaneSlot>; stageDockOrder?: ReadonlyArray<number>; stageMainSlotIndex?: number }): number {
  const paneLen = settings.panes?.length ?? MAX_DESKTOP_PANE_SLOTS;
  return Math.min(MAX_DESKTOP_PANE_SLOTS, Math.max(BASE_PANE_SLOTS, paneLen));
}

function hasExplicitStageDockOrder(settings: StageOrderSettings, override?: ReadonlyArray<number>): boolean {
  const source = override ?? settings.stageDockOrder;
  if (!Array.isArray(source) || source.length === 0) return false;
  const maxSlots = getStageMaxSlotBound(settings);
  return source.some(
    (item) => typeof item === 'number' && Number.isInteger(item) && item >= 0 && item < maxSlots
  );
}

export function resolveStageMainSlotIndex(
  settings: StageOrderSettings
): number {
  const { stageMainSlotIndex } = settings;
  if (settings.layout === 'stage' && hasExplicitStageDockOrder(settings)) {
    const maxSlots = getStageMaxSlotBound(settings);
    const rawDock = sanitizeStageDockOrder(settings.stageDockOrder, maxSlots, -1);
    const dockSet = new Set(rawDock);
    if (
      typeof stageMainSlotIndex === 'number' &&
      Number.isInteger(stageMainSlotIndex) &&
      stageMainSlotIndex >= 0 &&
      stageMainSlotIndex < maxSlots &&
      !dockSet.has(stageMainSlotIndex)
    ) {
      return stageMainSlotIndex;
    }
    for (let slot = 0; slot < maxSlots; slot += 1) {
      if (!dockSet.has(slot)) return slot;
    }
    return 0;
  }

  const visibleCount = settings.layout === 'stage'
    ? 1 + clampStageDockCount(settings.stageDockCount)
    : isValidLayoutMode(settings.layout)
      ? settings.layout === 'custom'
        ? 0
        : LAYOUT_CONFIGS[settings.layout].count
      : 2;
  return isIndexInCount(stageMainSlotIndex, visibleCount) ? stageMainSlotIndex : 0;
}

export function resolveStageDockOrder(
  settings: StageOrderSettings,
  dockOrderOverride?: ReadonlyArray<number>
): number[] {
  const mainSlotIndex = resolveStageMainSlotIndex(settings);
  const maxSlots = getStageMaxSlotBound(settings);
  const candidate = dockOrderOverride ?? settings.stageDockOrder;
  if (Array.isArray(candidate) && candidate.length > 0) {
    const cleaned = sanitizeStageDockOrder(candidate, maxSlots, mainSlotIndex);
    if (cleaned.length > 0) return cleaned;
  }
  const denseCount = 1 + clampStageDockCount(settings.stageDockCount);
  const fallback: number[] = [];
  for (let slot = 0; slot < denseCount; slot += 1) {
    if (slot !== mainSlotIndex) fallback.push(slot);
  }
  return fallback;
}

function isIndexInCount(slotIndex: unknown, count: number): slotIndex is number {
  return typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < count;
}

export function getVisualSlotOrder(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder' | 'dualSplitReversed' | 'customLayout'> & {
    panes?: ReadonlyArray<PaneSlot>;
  },
  stageDockOrderOverride?: ReadonlyArray<number>
): number[] {
  switch (settings.layout) {
    case '1x1':
      return [0];
    case '1x2':
    case '2x1':
      return settings.dualSplitReversed ? [1, 0] : [0, 1];
    case '1+2':
      return [0, 1, 2];
    case '2x2':
      return [0, 1, 2, 3];
    case 'stage': {
      const main = resolveStageMainSlotIndex(settings);
      return [main, ...resolveStageDockOrder(settings, stageDockOrderOverride)];
    }
    case 'custom': {
      const tree = getValidCustomTree(settings);
      if (tree) return getCustomLayoutSlots(tree);
      return [0, 1];
    }
    default:
      return [0, 1];
  }
}

export function getRenderSlotOrder(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder' | 'dualSplitReversed' | 'customLayout'> & {
    panes?: ReadonlyArray<PaneSlot>;
  },
  stageDockOrderOverride?: ReadonlyArray<number>
): number[] {
  return [...getVisualSlotOrder(settings, stageDockOrderOverride)].sort((a, b) => a - b);
}

export function isSlotVisible(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder' | 'dualSplitReversed' | 'customLayout'> & {
    panes?: ReadonlyArray<PaneSlot>;
  },
  slotIndex: unknown,
  stageDockOrderOverride?: ReadonlyArray<number>
): slotIndex is number {
  return (
    typeof slotIndex === 'number' &&
    Number.isInteger(slotIndex) &&
    getVisualSlotOrder(settings, stageDockOrderOverride).includes(slotIndex)
  );
}

export function getVisibleSlotCount(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder' | 'customLayout'> & {
    panes?: ReadonlyArray<PaneSlot>;
  },
  stageDockOrderOverride?: ReadonlyArray<number>
): number {
  if (settings.layout === 'stage') {
    if (hasExplicitStageDockOrder(settings, stageDockOrderOverride)) {
      return 1 + resolveStageDockOrder(settings, stageDockOrderOverride).length;
    }
    return 1 + clampStageDockCount(settings.stageDockCount);
  }
  if (settings.layout === 'custom') {
    const tree = getValidCustomTree(settings);
    return tree ? countCustomLeaves(tree) : 2;
  }
  return isValidLayoutMode(settings.layout) ? LAYOUT_CONFIGS[settings.layout].count : 2;
}

/**
 * Shared Pad-compatible stage dock order synchronizer. Keeps its original signature and behavior
 * unchanged so `src/pad/*` stays isolated from desktop sparse slot allocation.
 */
export function syncStageDockOrder(
  prevOrder: ReadonlyArray<number>,
  visibleCount: number,
  mainSlotIndex: number,
  swappedFromMain?: number
): number[] {
  const swapIndex = isIndexInCount(swappedFromMain, visibleCount) && swappedFromMain !== mainSlotIndex
    ? prevOrder.indexOf(mainSlotIndex)
    : -1;
  const order = new Set<number>();
  prevOrder.forEach((previousSlot, index) => {
    if (swapIndex !== -1 && previousSlot === swappedFromMain) return;
    const slot = index === swapIndex ? swappedFromMain : previousSlot;
    if (isIndexInCount(slot, visibleCount) && slot !== mainSlotIndex) order.add(slot);
  });
  for (let slot = 0; slot < visibleCount; slot += 1) {
    if (slot !== mainSlotIndex) order.add(slot);
  }
  return [...order];
}

export interface AllocatePaneSlotResult {
  slotIndex: number;
  panes: PaneSlot[];
  createdNew: boolean;
  reusedOccupied: boolean;
}

export function sanitizeStageLayoutSnapshot(
  raw: unknown,
  maxSlots: number = MAX_DESKTOP_PANE_SLOTS
): StageLayoutSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Partial<StageLayoutSnapshot>;
  const safeMax = Math.max(0, Math.min(MAX_DESKTOP_PANE_SLOTS, Math.trunc(maxSlots)));
  if (
    typeof record.mainSlotIndex !== 'number' ||
    !Number.isInteger(record.mainSlotIndex) ||
    record.mainSlotIndex < 0 ||
    record.mainSlotIndex >= safeMax
  ) {
    return undefined;
  }
  const dockOrder = sanitizeStageDockOrder(record.dockOrder, safeMax, record.mainSlotIndex);
  if (dockOrder.length < MIN_STAGE_DOCK_SLOTS) return undefined;
  return {
    mainSlotIndex: record.mainSlotIndex,
    dockOrder,
  };
}

/**
 * Safely allocate a physical pane slot without ever hijacking a visible pane or an active cast slot.
 * Priority: unreferenced empty non-cast slot -> append new slot (up to MAX_DESKTOP_PANE_SLOTS) ->
 * (optional) unreferenced occupied non-cast slot.
 */
export function allocatePaneSlot(
  settings: AppSettings,
  options?: {
    protectedCastSlotIndex?: number | null;
    excludeSlots?: ReadonlySet<number>;
    stageDockOrderOverride?: ReadonlyArray<number>;
    muted?: boolean;
    allowReuseOccupiedHiddenSlot?: boolean;
  }
): AllocatePaneSlotResult | null {
  const referenced = new Set(getVisualSlotOrder(settings, options?.stageDockOrderOverride));
  if (options?.excludeSlots) {
    for (const s of options.excludeSlots) referenced.add(s);
  }
  const protectedSlot = options?.protectedCastSlotIndex ?? null;
  const defaultMuted = options?.muted ?? true;
  const allowReuseOccupied = options?.allowReuseOccupiedHiddenSlot ?? true;

  // 1) Reuse unreferenced empty non-protected slot
  for (let i = 0; i < settings.panes.length; i += 1) {
    if (referenced.has(i) || protectedSlot === i) continue;
    const pane = settings.panes[i];
    if (!pane?.url) {
      const panes = [...settings.panes];
      panes[i] = createEmptyPane(i, defaultMuted);
      return { slotIndex: i, panes, createdNew: false, reusedOccupied: false };
    }
  }

  // 2) Append a new physical slot dynamically up to MAX_DESKTOP_PANE_SLOTS
  if (settings.panes.length < MAX_DESKTOP_PANE_SLOTS) {
    const slotIndex = settings.panes.length;
    return {
      slotIndex,
      panes: [...settings.panes, createEmptyPane(slotIndex, defaultMuted)],
      createdNew: true,
      reusedOccupied: false,
    };
  }

  if (!allowReuseOccupied) {
    return null;
  }

  // 3) Fallback only when already at MAX_DESKTOP_PANE_SLOTS: reuse lowest unreferenced non-protected slot
  for (let i = 0; i < settings.panes.length; i += 1) {
    if (referenced.has(i) || protectedSlot === i) continue;
    const panes = [...settings.panes];
    panes[i] = createEmptyPane(i, defaultMuted);
    return { slotIndex: i, panes, createdNew: false, reusedOccupied: true };
  }

  return null;
}

export function promoteStageMainInSettings(
  prev: AppSettings,
  targetSlot: number
): { settings: AppSettings; promoted: boolean; prevMain: number; nextMain: number } {
  const prevMain = resolveStageMainSlotIndex(prev);
  if (prev.layout !== 'stage' || !isSlotVisible(prev, targetSlot) || targetSlot === prevMain) {
    return { settings: prev, promoted: false, prevMain, nextMain: prevMain };
  }
  const panes = prev.panes.map((pane) => {
    if (pane.slotIndex === targetSlot) return { ...pane, muted: false };
    if (pane.slotIndex === prevMain) return { ...pane, muted: true };
    return pane;
  });
  const currentDockOrder = resolveStageDockOrder(prev);
  const nextDockOrder = currentDockOrder.map((slot) => (slot === targetSlot ? prevMain : slot));
  return {
    settings: {
      ...prev,
      panes,
      stageMainSlotIndex: targetSlot,
      stageDockOrder: nextDockOrder,
      stageDockCount: nextDockOrder.length,
      soloSlotIndex: prev.soloSlotIndex === null ? null : targetSlot,
      layoutRevision: bumpLayoutRevision(prev),
    },
    promoted: true,
    prevMain,
    nextMain: targetSlot,
  };
}

export function resizeStageDockInSettings(
  prev: AppSettings,
  nextDockCount: number,
  prevDockOrder: ReadonlyArray<number> = [],
  options?: { protectedCastSlotIndex?: number | null }
): {
  settings: AppSettings;
  dockOrder: number[];
  nextVisibleCount: number;
  migratedSlots: { from: number; to: number } | null;
  removedSlots: number[];
  addedSlots: number[];
} {
  const targetDockCount = clampStageDockCount(nextDockCount);
  const mainSlot = resolveStageMainSlotIndex(prev);
  const baseDockOrder = resolveStageDockOrder(prev, prevDockOrder);
  let dockOrder = [...baseDockOrder];
  let panes = prev.panes;
  let soloSlotIndex = prev.soloSlotIndex;
  const removedSlots: number[] = [];
  const addedSlots: number[] = [];

  if (targetDockCount > dockOrder.length) {
    const exclude = new Set<number>([mainSlot, ...dockOrder]);
    while (dockOrder.length < targetDockCount) {
      const alloc = allocatePaneSlot(
        { ...prev, panes, stageDockOrder: dockOrder, stageMainSlotIndex: mainSlot },
        {
          protectedCastSlotIndex: options?.protectedCastSlotIndex,
          excludeSlots: exclude,
          stageDockOrderOverride: dockOrder,
          muted: true,
        }
      );
      if (!alloc) break;
      panes = alloc.panes;
      dockOrder.push(alloc.slotIndex);
      addedSlots.push(alloc.slotIndex);
      exclude.add(alloc.slotIndex);
    }
  } else if (targetDockCount < dockOrder.length) {
    // Shrink strictly from visual tail so every retained pane keeps its physical slot (zero reload).
    const kept = dockOrder.slice(0, targetDockCount);
    removedSlots.push(...dockOrder.slice(targetDockCount));
    dockOrder = kept;
    if (soloSlotIndex !== null && removedSlots.includes(soloSlotIndex)) {
      soloSlotIndex = null;
    }
  }

  if (soloSlotIndex !== null && soloSlotIndex !== mainSlot && !dockOrder.includes(soloSlotIndex)) {
    soloSlotIndex = null;
  }

  const nextVisibleCount = 1 + dockOrder.length;
  return {
    settings: {
      ...prev,
      panes,
      stageDockCount: dockOrder.length,
      stageMainSlotIndex: mainSlot,
      stageDockOrder: dockOrder,
      soloSlotIndex,
      layoutRevision: bumpLayoutRevision(prev),
    },
    dockOrder,
    nextVisibleCount,
    migratedSlots: null,
    removedSlots,
    addedSlots,
  };
}

export function removeStageDockSlotInSettings(
  prev: AppSettings,
  targetSlot: number,
  prevDockOrder?: ReadonlyArray<number>
): {
  settings: AppSettings;
  removed: boolean;
  dockOrder: number[];
  removedSlots: number[];
} {
  const mainSlot = resolveStageMainSlotIndex(prev);
  const currentDockOrder = resolveStageDockOrder(prev, prevDockOrder);
  if (
    prev.layout !== 'stage' ||
    targetSlot === mainSlot ||
    currentDockOrder.length <= MIN_STAGE_DOCK_SLOTS ||
    !currentDockOrder.includes(targetSlot)
  ) {
    return { settings: prev, removed: false, dockOrder: currentDockOrder, removedSlots: [] };
  }
  const nextDockOrder = currentDockOrder.filter((s) => s !== targetSlot);
  const panes = prev.panes.map((p) => (p.slotIndex === targetSlot ? createEmptyPane(targetSlot, true) : p));
  return {
    settings: {
      ...prev,
      panes,
      stageDockCount: nextDockOrder.length,
      stageMainSlotIndex: mainSlot,
      stageDockOrder: nextDockOrder,
      soloSlotIndex: prev.soloSlotIndex === targetSlot ? null : prev.soloSlotIndex,
      layoutRevision: bumpLayoutRevision(prev),
    },
    removed: true,
    dockOrder: nextDockOrder,
    removedSlots: [targetSlot],
  };
}

export function addStageDockChannelInSettings(
  prev: AppSettings,
  channel: Channel,
  position: { kind: 'append' } | { kind: 'before' | 'after'; targetSlot: number },
  options?: {
    protectedCastSlotIndex?: number | null;
    stageDockOrderOverride?: ReadonlyArray<number>;
  }
): {
  ok: true;
  settings: AppSettings;
  slotIndex: number;
  dockOrder: number[];
} | {
  ok: false;
  reason: string;
} {
  if (prev.layout !== 'stage') {
    return { ok: false, reason: '当前不是导播台布局' };
  }
  const mainSlot = resolveStageMainSlotIndex(prev);
  const currentDockOrder = resolveStageDockOrder(prev, options?.stageDockOrderOverride);
  if (currentDockOrder.length >= MAX_STAGE_DOCK_SLOTS) {
    return { ok: false, reason: `已达 ${MAX_STAGE_DOCK_SLOTS} 个副屏上限，无法继续添加` };
  }
  const alloc = allocatePaneSlot(prev, {
    protectedCastSlotIndex: options?.protectedCastSlotIndex,
    excludeSlots: new Set([mainSlot, ...currentDockOrder]),
    stageDockOrderOverride: currentDockOrder,
    muted: true,
  });
  if (!alloc) {
    return { ok: false, reason: `已达 ${MAX_DESKTOP_PANE_SLOTS} 画面上限，无法继续添加` };
  }

  const nextPanes = alloc.panes.map((pane) =>
    pane.slotIndex === alloc.slotIndex
      ? {
          ...createEmptyPane(alloc.slotIndex, true),
          channelId: channel.id,
          url: channel.url,
          platform: channel.platform,
          title: channel.name,
          muted: true,
          mode: 'pure' as const,
        }
      : pane
  );

  const nextDockOrder = [...currentDockOrder];
  if (position.kind === 'append') {
    nextDockOrder.push(alloc.slotIndex);
  } else {
    const idx = nextDockOrder.indexOf(position.targetSlot);
    if (idx === -1) nextDockOrder.push(alloc.slotIndex);
    else nextDockOrder.splice(position.kind === 'before' ? idx : idx + 1, 0, alloc.slotIndex);
  }

  return {
    ok: true,
    slotIndex: alloc.slotIndex,
    dockOrder: nextDockOrder,
    settings: {
      ...prev,
      panes: nextPanes,
      stageDockCount: nextDockOrder.length,
      stageMainSlotIndex: mainSlot,
      stageDockOrder: nextDockOrder,
      layoutRevision: bumpLayoutRevision(prev),
    },
  };
}

export function reorderStageDockInSettings(
  prev: AppSettings,
  sourceSlot: number,
  targetSlot: number | 'tail',
  side: 'before' | 'after' = 'after',
  prevDockOrder?: ReadonlyArray<number>
): { settings: AppSettings; moved: boolean; dockOrder: number[] } {
  const currentDockOrder = resolveStageDockOrder(prev, prevDockOrder);
  if (prev.layout !== 'stage' || !currentDockOrder.includes(sourceSlot)) {
    return { settings: prev, moved: false, dockOrder: currentDockOrder };
  }
  if (targetSlot === sourceSlot) {
    return { settings: prev, moved: false, dockOrder: currentDockOrder };
  }
  const without = currentDockOrder.filter((s) => s !== sourceSlot);
  if (targetSlot === 'tail') {
    without.push(sourceSlot);
  } else {
    const idx = without.indexOf(targetSlot);
    if (idx === -1) return { settings: prev, moved: false, dockOrder: currentDockOrder };
    without.splice(side === 'before' ? idx : idx + 1, 0, sourceSlot);
  }
  if (without.every((s, i) => s === currentDockOrder[i])) {
    return { settings: prev, moved: false, dockOrder: currentDockOrder };
  }
  return {
    settings: {
      ...prev,
      stageDockOrder: without,
      stageDockCount: without.length,
      layoutRevision: bumpLayoutRevision(prev),
    },
    moved: true,
    dockOrder: without,
  };
}

export interface LivePaneUrlSnapshot {
  url?: string | null;
  title?: string | null;
}

export function sanitizeLiveWebviewUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

type XsecTokenState = 'missing' | 'valid' | 'invalid';

function inspectXsecToken(rawUrl: string): {
  state: XsecTokenState;
  hasAnyNonEmpty: boolean;
} {
  try {
    const parsed = new URL(rawUrl);
    const values = parsed.searchParams.getAll('xsec_token');
    if (values.length === 0) return { state: 'missing', hasAnyNonEmpty: false };
    const trimmed = values.map((v) => v.trim());
    const hasAnyNonEmpty = trimmed.some((v) => v.length > 0);
    const allNonEmpty = trimmed.every((v) => v.length > 0);
    return {
      state: allNonEmpty && new Set(trimmed).size === 1 ? 'valid' : 'invalid',
      hasAnyNonEmpty,
    };
  } catch {
    return { state: 'missing', hasAnyNonEmpty: false };
  }
}

function normalizeSameRoomXhsSnapshotUrl(liveUrl: string): string {
  const parsed = new URL(liveUrl);
  parsed.hash = '';
  if (!parsed.port) {
    parsed.protocol = 'https:';
  }
  return parsed.toString();
}

export function applyLiveSnapshotToPane(
  pane: PaneSlot,
  snapshot?: LivePaneUrlSnapshot | null,
  channels?: ReadonlyArray<Channel>
): PaneSlot {
  if (!pane.url || !snapshot) return pane;
  const liveUrl = sanitizeLiveWebviewUrl(snapshot.url);
  if (!liveUrl) return pane;

  const rawTitle = typeof snapshot.title === 'string' ? snapshot.title.trim() : '';
  const liveTitle = rawTitle && rawTitle.toLowerCase() !== 'about:blank' ? rawTitle : '';

  if (pane.platform === 'web') {
    const normInitial = normalizeWebDedupUrl(pane.url);
    const normLive = normalizeWebDedupUrl(liveUrl);
    if (normInitial && normLive && normInitial === normLive) {
      return pane;
    }
    const matchedChannel = channels
      ? findMatchingLiveChannel(channels, {
          platform: 'web',
          roomId: buildWebRoomId(liveUrl),
          url: liveUrl,
        })
      : undefined;
    return {
      ...pane,
      url: liveUrl,
      platform: 'web',
      channelId: matchedChannel?.id ?? null,
      title: matchedChannel?.name || liveTitle || formatWebUrlLabel(liveUrl),
    };
  }

  const initialParsed = parseLiveInput(pane.url, pane.platform ?? undefined);
  const liveParsed = parseLiveInput(liveUrl);
  const initialIsLiveRoom = Boolean(
    initialParsed.ok && isLivePlatform(initialParsed.platform) && initialParsed.roomId !== 'home'
  );
  const liveIsLiveRoom = Boolean(
    liveParsed.ok && isLivePlatform(liveParsed.platform) && liveParsed.roomId !== 'home'
  );

  if (liveIsLiveRoom && liveParsed.ok && isLivePlatform(liveParsed.platform)) {
    const sameRoom = Boolean(
      initialIsLiveRoom &&
        initialParsed.ok &&
        initialParsed.platform === liveParsed.platform &&
        initialParsed.roomId.trim().toLowerCase() === liveParsed.roomId.trim().toLowerCase()
    );
    if (sameRoom && initialParsed.ok) {
      if (liveParsed.platform === 'xiaohongshu') {
        if (liveUrl === pane.url) return pane;
        const nextXhsUrl = normalizeSameRoomXhsSnapshotUrl(liveUrl);
        if (nextXhsUrl === pane.url) return pane;
        const prevXhsUrl = sanitizeLiveWebviewUrl(pane.url) ?? initialParsed.url;
        const prevToken = inspectXsecToken(prevXhsUrl);
        const nextToken = inspectXsecToken(nextXhsUrl);
        if (
          nextToken.state === 'valid' ||
          (nextToken.state === 'missing' && !prevToken.hasAnyNonEmpty)
        ) {
          return { ...pane, url: nextXhsUrl };
        }
      }
      return pane;
    }
    const nextPlatform = liveParsed.platform;
    const hasCustomPort = Boolean(new URL(liveUrl).port);
    const nextUrl = hasCustomPort ? liveUrl : liveParsed.url;
    const matchedChannel = channels
      ? findMatchingLiveChannel(channels, {
          platform: nextPlatform,
          roomId: liveParsed.roomId,
          url: nextUrl,
        })
      : undefined;
    const fallbackTitle = `${getChannelPlatformMeta(nextPlatform).shortName} ${liveParsed.roomId}`;
    return {
      ...pane,
      url: nextUrl,
      platform: nextPlatform,
      channelId: matchedChannel?.id ?? null,
      title: matchedChannel?.name || liveTitle || fallbackTitle,
      mode: 'full',
      preferredQualityId: undefined,
      preferredLineId: undefined,
    };
  }

  const normInitial = normalizeWebDedupUrl(pane.url);
  const normLive = normalizeWebDedupUrl(liveUrl);
  if (normInitial && normLive && normInitial === normLive) {
    return pane;
  }

  if (liveParsed.ok && isLivePlatform(liveParsed.platform) && liveParsed.roomId === 'home') {
    const samePlaza = Boolean(
      initialParsed.ok &&
        initialParsed.platform === liveParsed.platform &&
        initialParsed.roomId === 'home'
    );
    if (samePlaza) return pane;
    const nextPlatform = liveParsed.platform;
    const matchedChannel = channels
      ? findMatchingLiveChannel(channels, {
          platform: nextPlatform,
          roomId: 'home',
          url: liveParsed.url,
        })
      : undefined;
    return {
      ...pane,
      url: liveUrl,
      platform: nextPlatform,
      channelId: matchedChannel?.id ?? null,
      title:
        matchedChannel?.name ||
        liveTitle ||
        liveParsed.suggestedName ||
        getChannelPlatformMeta(nextPlatform).name,
      preferredQualityId: undefined,
      preferredLineId: undefined,
    };
  }

  const matchedChannel =
    channels && normLive
      ? channels.find(
          (ch) => ch.platform === pane.platform && normalizeWebDedupUrl(ch.url) === normLive
        )
      : undefined;
  return {
    ...pane,
    url: liveUrl,
    channelId: matchedChannel?.id ?? null,
    title: matchedChannel?.name || liveTitle || formatWebUrlLabel(liveUrl),
    preferredQualityId: undefined,
    preferredLineId: undefined,
  };
}

export interface LayoutChangeOptions {
  activeSlotIndex?: number | null;
  maximizedSlotIndex?: number | null;
  fullscreenSlotIndex?: number | null;
  slotLiveSnapshots?: Readonly<Partial<Record<number, LivePaneUrlSnapshot>>>;
  channels?: ReadonlyArray<Channel>;
  stageDockOrderOverride?: ReadonlyArray<number>;
  protectedCastSlotIndex?: number | null;
}

export function resolveSingleLayoutTargetSlot(
  prev: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder' | 'dualSplitReversed' | 'customLayout' | 'panes'>,
  options: LayoutChangeOptions = {}
): number {
  const visualOrder = getVisualSlotOrder(prev, options.stageDockOrderOverride);
  const visibleSet = new Set(visualOrder);
  const hasRoom = (slot: unknown): slot is number =>
    typeof slot === 'number' && Number.isInteger(slot) && visibleSet.has(slot) && Boolean(prev.panes[slot]?.url);

  const candidates: Array<number | null | undefined> = [
    options.fullscreenSlotIndex,
    options.maximizedSlotIndex,
    options.activeSlotIndex,
    prev.layout === 'stage' ? resolveStageMainSlotIndex(prev) : null,
  ];
  for (const candidate of candidates) {
    if (hasRoom(candidate)) return candidate;
  }

  const firstOccupied = visualOrder.find((slot) => Boolean(prev.panes[slot]?.url));
  return firstOccupied ?? 0;
}

export interface LayoutChangeResult {
  settings: AppSettings;
  nextVisibleCount: number;
  migratedSlots: { from: number; to: number } | null;
  migratedSlotMap: Array<{ from: number; to: number }>;
  removedSlots: number[];
  nextActiveSlot: number;
  truncatedToMaxCustomLeaves?: boolean;
}

export function changeLayoutInSettings(
  prev: AppSettings,
  layout: LayoutMode,
  options: LayoutChangeOptions = {}
): LayoutChangeResult {
  const prevVisualOrder = getVisualSlotOrder(prev, options.stageDockOrderOverride);
  const prevVisibleCount = prevVisualOrder.length;

  if (
    (layout === '1x1' && prev.layout === '1x1') ||
    (layout === 'stage' && prev.layout === 'stage') ||
    (layout === 'custom' && prev.layout === 'custom' && Boolean(getValidCustomTree(prev)))
  ) {
    return {
      settings: prev,
      nextVisibleCount: prevVisibleCount,
      migratedSlots: null,
      migratedSlotMap: [],
      removedSlots: [],
      nextActiveSlot: isSlotVisible(prev, options.activeSlotIndex, options.stageDockOrderOverride)
        ? options.activeSlotIndex
        : prevVisualOrder[0] ?? 0,
    };
  }

  if (layout === '1x1') {
    const targetSlot = resolveSingleLayoutTargetSlot(prev, options);
    let panes = prev.panes;
    let soloSlotIndex = prev.soloSlotIndex;
    let stageMainSlotIndex = prev.stageMainSlotIndex;
    let stageDockOrder = prev.stageDockOrder;
    let lastStageSnapshot = prev.layout === 'stage'
      ? {
          mainSlotIndex: resolveStageMainSlotIndex(prev),
          dockOrder: resolveStageDockOrder(prev, options.stageDockOrderOverride),
        }
      : sanitizeStageLayoutSnapshot(prev.lastStageSnapshot, prev.panes.length);
    let migratedSlots: { from: number; to: number } | null = null;
    const migratedSlotMap: Array<{ from: number; to: number }> = [];

    if (targetSlot > 0 && prev.panes[targetSlot] && prev.panes[0]) {
      panes = [...prev.panes];
      const migratedTargetPane = applyLiveSnapshotToPane(
        prev.panes[targetSlot],
        options.slotLiveSnapshots?.[targetSlot],
        options.channels
      );
      const migratedFirstPane = applyLiveSnapshotToPane(
        prev.panes[0],
        options.slotLiveSnapshots?.[0],
        options.channels
      );
      panes[0] = { ...migratedTargetPane, slotIndex: 0 };
      panes[targetSlot] = { ...migratedFirstPane, slotIndex: targetSlot };
      migratedSlots = { from: targetSlot, to: 0 };
      migratedSlotMap.push({ from: targetSlot, to: 0 }, { from: 0, to: targetSlot });
      soloSlotIndex = soloSlotIndex === targetSlot ? 0 : null;
      const swapSlot = (s: number) => (s === targetSlot ? 0 : s === 0 ? targetSlot : s);
      if (stageMainSlotIndex !== undefined) stageMainSlotIndex = swapSlot(stageMainSlotIndex);
      if (Array.isArray(stageDockOrder)) {
        stageDockOrder = stageDockOrder.map(swapSlot);
      }
      if (lastStageSnapshot) {
        lastStageSnapshot = {
          mainSlotIndex: swapSlot(lastStageSnapshot.mainSlotIndex),
          dockOrder: lastStageSnapshot.dockOrder.map(swapSlot),
        };
      }
    } else if (soloSlotIndex !== null && soloSlotIndex >= 1) {
      soloSlotIndex = null;
    }

    const removedSlots = prevVisualOrder.filter((s) => s !== 0);
    return {
      settings: {
        ...prev,
        layout,
        panes,
        soloSlotIndex,
        dualSplitReversed: undefined,
        customLayout: undefined,
        ...(stageMainSlotIndex !== undefined ? { stageMainSlotIndex } : {}),
        ...(stageDockOrder !== undefined ? { stageDockOrder } : {}),
        ...(lastStageSnapshot ? { lastStageSnapshot } : { lastStageSnapshot: undefined }),
        splitRatios: { col: 50, row: 50 },
        layoutRevision: bumpLayoutRevision(prev),
      },
      nextVisibleCount: 1,
      migratedSlots,
      migratedSlotMap,
      removedSlots,
      nextActiveSlot: 0,
    };
  }

  if (layout === 'custom') {
    const stageMain = prev.layout === 'stage' ? resolveStageMainSlotIndex(prev) : undefined;
    const stageDockOrder = prev.layout === 'stage'
      ? resolveStageDockOrder(prev, options.stageDockOrderOverride)
      : undefined;
    const truncatedToMaxCustomLeaves =
      prev.layout === 'stage' && prevVisualOrder.length > MAX_CUSTOM_LEAVES;
    const lastStageSnapshot =
      prev.layout === 'stage' && stageMain !== undefined && stageDockOrder && stageDockOrder.length >= MIN_STAGE_DOCK_SLOTS
        ? { mainSlotIndex: stageMain, dockOrder: [...stageDockOrder] }
        : sanitizeStageLayoutSnapshot(prev.lastStageSnapshot, prev.panes.length);
    const rawCustomLayout = createCustomLayoutFromPreset(prev.layout, prev.splitRatios, {
      dualSplitReversed: prev.dualSplitReversed,
      stageMainSlotIndex: stageMain,
      stageDockOrder,
    });
    const customLayout =
      sanitizeCustomLayout(rawCustomLayout, MAX_DESKTOP_PANE_SLOTS) ??
      createCustomLayoutFromPreset('1x2');
    const nextMaxSlot = getMaxCustomLayoutSlot(customLayout);
    const panes = ensurePaneSlots(prev.panes, nextMaxSlot + 1);
    const nextVisualSlots = getCustomLayoutSlots(customLayout);
    const nextVisibleSet = new Set(nextVisualSlots);
    const nextSolo =
      prev.soloSlotIndex !== null && nextVisibleSet.has(prev.soloSlotIndex)
        ? prev.soloSlotIndex
        : null;
    const nextSettings: AppSettings = {
      ...prev,
      layout: 'custom',
      panes,
      soloSlotIndex: nextSolo,
      dualSplitReversed: undefined,
      customLayout,
      ...(lastStageSnapshot ? { lastStageSnapshot } : { lastStageSnapshot: undefined }),
      layoutRevision: bumpLayoutRevision(prev),
    };
    const nextVisual = getVisualSlotOrder(nextSettings);
    const removedSlots = prevVisualOrder.filter((s) => !nextVisibleSet.has(s));
    const nextActive = isSlotVisible(nextSettings, options.activeSlotIndex)
      ? options.activeSlotIndex
      : nextVisual[0] ?? 0;
    return {
      settings: nextSettings,
      nextVisibleCount: nextVisual.length,
      migratedSlots: null,
      migratedSlotMap: [],
      removedSlots,
      nextActiveSlot: nextActive,
      ...(truncatedToMaxCustomLeaves ? { truncatedToMaxCustomLeaves: true } : {}),
    };
  }

  if (layout === 'stage') {
    let panes = ensurePaneSlots(prev.panes, BASE_PANE_SLOTS);
    const prevWasSparse = prev.layout === 'custom';
    const savedStageSnapshot = sanitizeStageLayoutSnapshot(prev.lastStageSnapshot, panes.length);
    const nextDockCount = prevWasSparse
      ? Math.max(MIN_STAGE_DOCK_SLOTS, Math.min(MAX_STAGE_DOCK_SLOTS, prevVisualOrder.length - 1))
      : clampStageDockCount(prev.stageDockCount);
    let nextMain: number;
    let nextDockOrder: number[];

    if (prevWasSparse && savedStageSnapshot) {
      const snapSlots = [savedStageSnapshot.mainSlotIndex, ...savedStageSnapshot.dockOrder];
      const activeSlot = options.activeSlotIndex;
      if (
        typeof activeSlot === 'number' &&
        snapSlots.includes(activeSlot) &&
        panes[activeSlot]?.url &&
        activeSlot !== savedStageSnapshot.mainSlotIndex
      ) {
        nextMain = activeSlot;
        nextDockOrder = savedStageSnapshot.dockOrder.map((slot) =>
          slot === activeSlot ? savedStageSnapshot.mainSlotIndex : slot
        );
      } else {
        nextMain = savedStageSnapshot.mainSlotIndex;
        nextDockOrder = [...savedStageSnapshot.dockOrder];
      }
    } else if (prevWasSparse && prevVisualOrder.length >= 2) {
      nextMain =
        typeof options.activeSlotIndex === 'number' &&
        prevVisualOrder.includes(options.activeSlotIndex) &&
        panes[options.activeSlotIndex]?.url
          ? options.activeSlotIndex
          : prevVisualOrder.find((s) => Boolean(panes[s]?.url)) ?? prevVisualOrder[0];
      nextDockOrder = prevVisualOrder.filter((s) => s !== nextMain);
    } else if (prevWasSparse && prevVisualOrder.length === 1) {
      nextMain = prevVisualOrder[0];
      const alloc = allocatePaneSlot(
        { ...prev, panes },
        {
          protectedCastSlotIndex: options.protectedCastSlotIndex,
          excludeSlots: new Set([nextMain]),
          muted: true,
        }
      );
      if (alloc) {
        panes = alloc.panes;
        nextDockOrder = [alloc.slotIndex];
      } else {
        const fallbackDock = nextMain === 0 ? 1 : 0;
        nextDockOrder = [fallbackDock];
      }
      panes = ensurePaneSlots(panes, Math.max(BASE_PANE_SLOTS, nextMain + 1, ...nextDockOrder.map((s) => s + 1)));
    } else {
      const hasPersistedDock = Array.isArray(prev.stageDockOrder) && prev.stageDockOrder.length > 0;
      const nextBaseCount = 1 + nextDockCount;
      const preliminaryMain = resolveStageMainSlotIndex({
        ...prev,
        layout: 'stage',
        stageDockCount: nextDockCount,
        panes,
      });
      const preliminaryDock = hasPersistedDock
        ? sanitizeStageDockOrder(prev.stageDockOrder, panes.length, preliminaryMain)
        : [];
      if (preliminaryDock.length === 0 && nextBaseCount > panes.length) {
        panes = ensurePaneSlots(panes, nextBaseCount);
      }
      const prevStageMain = resolveStageMainSlotIndex({
        ...prev,
        layout: 'stage',
        stageDockCount: nextDockCount,
        panes,
      });
      const persistedDock = hasPersistedDock
        ? sanitizeStageDockOrder(prev.stageDockOrder, panes.length, prevStageMain)
        : [];
      const persistedVisible =
        hasPersistedDock && persistedDock.length > 0
          ? [prevStageMain, ...persistedDock]
          : Array.from({ length: nextBaseCount }, (_, i) => i);
      const activeSlot = options.activeSlotIndex;
      nextMain =
        typeof activeSlot === 'number' &&
        persistedVisible.includes(activeSlot) &&
        panes[activeSlot]?.url
          ? activeSlot
          : prevStageMain;
      if (hasPersistedDock && persistedDock.length > 0) {
        if (nextMain === prevStageMain) {
          nextDockOrder = persistedDock;
        } else {
          nextDockOrder = persistedDock.map((slot) => (slot === nextMain ? prevStageMain : slot));
        }
      } else {
        nextDockOrder = [];
        for (let slot = 0; slot < nextBaseCount; slot += 1) {
          if (slot !== nextMain) nextDockOrder.push(slot);
        }
      }
    }

    const maxStageVisibleSlot = Math.max(nextMain, ...nextDockOrder);
    if (maxStageVisibleSlot >= panes.length) {
      panes = ensurePaneSlots(panes, maxStageVisibleSlot + 1);
    }

    const nextSettings: AppSettings = {
      ...prev,
      layout: 'stage',
      panes,
      stageDockCount: nextDockOrder.length,
      stageMainSlotIndex: nextMain,
      ...(prevWasSparse || (prev.stageDockOrder && prev.stageDockOrder.length > 0)
        ? { stageDockOrder: nextDockOrder }
        : {}),
      lastStageSnapshot: undefined,
      dualSplitReversed: undefined,
      customLayout: undefined,
      splitRatios: { col: prev.splitRatios?.col ?? 50, row: DEFAULT_STAGE_ROW_RATIO },
      layoutRevision: bumpLayoutRevision(prev),
    };
    const nextVisual = getVisualSlotOrder(nextSettings);
    const nextVisibleSet = new Set(nextVisual);
    if (nextSettings.soloSlotIndex !== null && !nextVisibleSet.has(nextSettings.soloSlotIndex)) {
      nextSettings.soloSlotIndex = null;
    }
    const removedSlots = prevVisualOrder.filter((s) => !nextVisibleSet.has(s));
    const nextActive = isSlotVisible(nextSettings, options.activeSlotIndex)
      ? options.activeSlotIndex
      : nextMain;
    return {
      settings: nextSettings,
      nextVisibleCount: nextVisual.length,
      migratedSlots: null,
      migratedSlotMap: [],
      removedSlots,
      nextActiveSlot: nextActive,
    };
  }

  // Switching to fixed multi-pane layout ('1x2' | '2x1' | '1+2' | '2x2').
  // If coming from a sparse layout ('custom' or sparse 'stage'), migrate visual slots into 0..targetCount-1
  // via lossless swaps so rooms in high-numbered slots (e.g. [5, 1, 3]) appear cleanly in fixed positions.
  const targetCount = LAYOUT_CONFIGS[layout].count;
  const maxRequired = Math.max(targetCount, prev.panes.length, ...prevVisualOrder.map((s) => s + 1));
  let panes = ensurePaneSlots(prev.panes, maxRequired);
  let soloSlotIndex = prev.soloSlotIndex;
  let stageMainSlotIndex = prev.stageMainSlotIndex;
  let stageDockOrder = prev.stageDockOrder;
  let lastStageSnapshot = prev.layout === 'stage'
    ? {
        mainSlotIndex: resolveStageMainSlotIndex(prev),
        dockOrder: resolveStageDockOrder(prev, options.stageDockOrderOverride),
      }
    : sanitizeStageLayoutSnapshot(prev.lastStageSnapshot, panes.length);
  const migratedSlotMap: Array<{ from: number; to: number }> = [];
  let firstMigration: { from: number; to: number } | null = null;

  const preserveReversedDual =
    (layout === '1x2' || layout === '2x1') &&
    prevVisualOrder.length >= 2 &&
    prevVisualOrder[0] === 1 &&
    prevVisualOrder[1] === 0;
  const hasSparseVisual =
    !preserveReversedDual &&
    prevVisualOrder
      .slice(0, targetCount)
      .some((slot, idx) => slot >= targetCount || (prev.layout === 'custom' && slot !== idx));

  if (hasSparseVisual) {
    panes = [...panes];
    const currentPosOfOrig = new Map<number, number>();
    const origAtPos = panes.map((_, i) => i);
    panes.forEach((_, i) => currentPosOfOrig.set(i, i));
    const snapshotApplied = new Set<number>();

    const getPaneWithSnapshot = (origSlot: number, posSlot: number): PaneSlot => {
      const base = panes[posSlot];
      if (snapshotApplied.has(origSlot)) return base;
      snapshotApplied.add(origSlot);
      return applyLiveSnapshotToPane(base, options.slotLiveSnapshots?.[origSlot], options.channels);
    };

    const destLimit = Math.min(targetCount, prevVisualOrder.length);
    for (let dest = 0; dest < destLimit; dest += 1) {
      const desiredOrig = prevVisualOrder[dest];
      const curPos = currentPosOfOrig.get(desiredOrig);
      if (curPos === undefined || curPos === dest) continue;
      const otherOrig = origAtPos[dest];
      const movingA = getPaneWithSnapshot(desiredOrig, curPos);
      const movingB = getPaneWithSnapshot(otherOrig, dest);
      panes[dest] = { ...movingA, slotIndex: dest };
      panes[curPos] = { ...movingB, slotIndex: curPos };
      origAtPos[dest] = desiredOrig;
      origAtPos[curPos] = otherOrig;
      currentPosOfOrig.set(desiredOrig, dest);
      currentPosOfOrig.set(otherOrig, curPos);
    }

    // Emit final permutation map (origSlot -> newSlot)
    for (let pos = 0; pos < origAtPos.length; pos += 1) {
      const orig = origAtPos[pos];
      if (orig !== pos) {
        migratedSlotMap.push({ from: orig, to: pos });
        if (!firstMigration) firstMigration = { from: orig, to: pos };
      }
    }

    const mappedSolo = soloSlotIndex === null ? null : (currentPosOfOrig.get(soloSlotIndex) ?? soloSlotIndex);
    soloSlotIndex = mappedSolo !== null && mappedSolo < targetCount ? mappedSolo : null;
    if (stageMainSlotIndex !== undefined) {
      stageMainSlotIndex = currentPosOfOrig.get(stageMainSlotIndex) ?? stageMainSlotIndex;
    }
    if (Array.isArray(stageDockOrder)) {
      stageDockOrder = stageDockOrder.map((s) => currentPosOfOrig.get(s) ?? s);
    }
    if (lastStageSnapshot) {
      lastStageSnapshot = {
        mainSlotIndex: currentPosOfOrig.get(lastStageSnapshot.mainSlotIndex) ?? lastStageSnapshot.mainSlotIndex,
        dockOrder: lastStageSnapshot.dockOrder.map((s) => currentPosOfOrig.get(s) ?? s),
      };
    }
  } else if (soloSlotIndex !== null && soloSlotIndex >= targetCount) {
    soloSlotIndex = null;
  }

  const nextSettings: AppSettings = {
    ...prev,
    layout,
    panes,
    soloSlotIndex,
    ...(stageMainSlotIndex !== undefined ? { stageMainSlotIndex } : {}),
    ...(stageDockOrder !== undefined ? { stageDockOrder } : {}),
    ...(lastStageSnapshot ? { lastStageSnapshot } : { lastStageSnapshot: undefined }),
    dualSplitReversed: preserveReversedDual ? true : undefined,
    customLayout: undefined,
    splitRatios:
      layout === '1+2'
        ? { col: 64, row: prev.layout === 'stage' ? 50 : prev.splitRatios?.row ?? 50 }
        : { col: 50, row: 50 },
    layoutRevision: bumpLayoutRevision(prev),
  };

  const nextVisibleSet = new Set(getVisualSlotOrder(nextSettings));
  const removedSlots = prevVisualOrder.filter((s) => !nextVisibleSet.has(s));
  const mappedActive =
    typeof options.activeSlotIndex === 'number'
      ? (migratedSlotMap.find((m) => m.from === options.activeSlotIndex)?.to ?? options.activeSlotIndex)
      : 0;
  const nextActiveSlot = isIndexInCount(mappedActive, targetCount) ? mappedActive : 0;

  return {
    settings: nextSettings,
    nextVisibleCount: targetCount,
    migratedSlots: firstMigration,
    migratedSlotMap,
    removedSlots,
    nextActiveSlot,
  };
}

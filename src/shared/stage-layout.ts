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
import type { AppSettings, Channel, PaneSlot } from './types';

export const MAX_PANE_SLOTS = 4;
export const MIN_STAGE_DOCK_SLOTS = 1;
export const DEFAULT_STAGE_DOCK_SLOTS = 3;
export const MAX_STAGE_DOCK_SLOTS = MAX_PANE_SLOTS - 1;
export const DEFAULT_STAGE_ROW_RATIO = 74;
export const MIN_STAGE_ROW_RATIO = 45;
export const MAX_STAGE_ROW_RATIO = 85;

export function clampStageDockCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count)) return DEFAULT_STAGE_DOCK_SLOTS;
  return Math.max(MIN_STAGE_DOCK_SLOTS, Math.min(MAX_STAGE_DOCK_SLOTS, Math.trunc(count)));
}

export function clampStageRowRatio(ratio: unknown): number {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return DEFAULT_STAGE_ROW_RATIO;
  return Math.max(MIN_STAGE_ROW_RATIO, Math.min(MAX_STAGE_ROW_RATIO, ratio));
}

export function getVisibleSlotCount(settings: Pick<AppSettings, 'layout' | 'stageDockCount'>): number {
  if (settings.layout === 'stage') return 1 + clampStageDockCount(settings.stageDockCount);
  return isValidLayoutMode(settings.layout) ? LAYOUT_CONFIGS[settings.layout].count : 2;
}

function isVisibleSlot(slotIndex: unknown, visibleCount: number): slotIndex is number {
  return typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < visibleCount;
}

export function resolveStageMainSlotIndex(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex'>
): number {
  const { stageMainSlotIndex } = settings;
  return isVisibleSlot(stageMainSlotIndex, getVisibleSlotCount(settings)) ? stageMainSlotIndex : 0;
}

export function syncStageDockOrder(
  prevOrder: ReadonlyArray<number>,
  visibleCount: number,
  mainSlotIndex: number,
  swappedFromMain?: number
): number[] {
  const swapIndex = isVisibleSlot(swappedFromMain, visibleCount) && swappedFromMain !== mainSlotIndex
    ? prevOrder.indexOf(mainSlotIndex)
    : -1;
  const order = new Set<number>();
  prevOrder.forEach((previousSlot, index) => {
    if (swapIndex !== -1 && previousSlot === swappedFromMain) return;
    const slot = index === swapIndex ? swappedFromMain : previousSlot;
    if (isVisibleSlot(slot, visibleCount) && slot !== mainSlotIndex) order.add(slot);
  });
  for (let slot = 0; slot < visibleCount; slot++) {
    if (slot !== mainSlotIndex) order.add(slot);
  }
  return [...order];
}

export function promoteStageMainInSettings(
  prev: AppSettings,
  targetSlot: number
): { settings: AppSettings; promoted: boolean; prevMain: number; nextMain: number } {
  const prevMain = resolveStageMainSlotIndex(prev);
  if (prev.layout !== 'stage' || !isVisibleSlot(targetSlot, getVisibleSlotCount(prev)) || targetSlot === prevMain) {
    return { settings: prev, promoted: false, prevMain, nextMain: prevMain };
  }
  const panes = prev.panes.map((pane) => {
    if (pane.slotIndex === targetSlot) return { ...pane, muted: false };
    if (pane.slotIndex === prevMain) return { ...pane, muted: true };
    return pane;
  });
  return {
    settings: {
      ...prev,
      panes,
      stageMainSlotIndex: targetSlot,
      soloSlotIndex: prev.soloSlotIndex === null ? null : targetSlot,
    },
    promoted: true,
    prevMain,
    nextMain: targetSlot,
  };
}

export function resizeStageDockInSettings(
  prev: AppSettings,
  nextDockCount: number,
  prevDockOrder: ReadonlyArray<number>
): {
  settings: AppSettings;
  dockOrder: number[];
  nextVisibleCount: number;
  migratedSlots: { from: number; to: number } | null;
} {
  const stageDockCount = clampStageDockCount(nextDockCount);
  const nextVisibleCount = 1 + stageDockCount;
  const prevMain = resolveStageMainSlotIndex(prev);
  let stageMainSlotIndex = prevMain;
  let migratedSlots: { from: number; to: number } | null = null;
  let { panes, soloSlotIndex } = prev;

  if (nextVisibleCount < getVisibleSlotCount(prev) && prevMain >= nextVisibleCount) {
    const destSlot = panes.slice(0, nextVisibleCount).find((pane) => !pane.url)?.slotIndex
      ?? [...prevDockOrder].reverse().find((slot) => isVisibleSlot(slot, nextVisibleCount))
      ?? 0;
    panes = [...panes];
    panes[destSlot] = { ...prev.panes[prevMain], slotIndex: destSlot };
    panes[prevMain] = { ...prev.panes[destSlot], slotIndex: prevMain };
    stageMainSlotIndex = destSlot;
    migratedSlots = { from: prevMain, to: destSlot };
    if (soloSlotIndex === prevMain) soloSlotIndex = destSlot;
    else if (soloSlotIndex === destSlot) soloSlotIndex = null;
  }

  if (soloSlotIndex !== null && soloSlotIndex >= nextVisibleCount) soloSlotIndex = null;
  return {
    settings: { ...prev, stageDockCount, stageMainSlotIndex, panes, soloSlotIndex },
    dockOrder: syncStageDockOrder(prevDockOrder, nextVisibleCount, stageMainSlotIndex),
    nextVisibleCount,
    migratedSlots,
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
    if (sameRoom) {
      if (
        liveParsed.platform === 'xiaohongshu' &&
        liveParsed.url !== pane.url &&
        (/[?&]xsec_token=/i.test(liveParsed.url) || !/[?&]xsec_token=/i.test(pane.url))
      ) {
        return { ...pane, url: liveParsed.url };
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
}

export function resolveSingleLayoutTargetSlot(
  prev: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'panes'>,
  options: LayoutChangeOptions = {}
): number {
  const prevVisibleCount = getVisibleSlotCount(prev);
  const hasRoom = (slot: unknown): slot is number =>
    isVisibleSlot(slot, prevVisibleCount) && Boolean(prev.panes[slot]?.url);

  const candidates: Array<number | null | undefined> = [
    options.fullscreenSlotIndex,
    options.maximizedSlotIndex,
    options.activeSlotIndex,
    prev.layout === 'stage' ? resolveStageMainSlotIndex(prev) : null,
  ];
  for (const candidate of candidates) {
    if (hasRoom(candidate)) return candidate;
  }

  const firstOccupied = prev.panes.slice(0, prevVisibleCount).find((pane) => Boolean(pane.url));
  return firstOccupied?.slotIndex ?? 0;
}

export function changeLayoutInSettings(
  prev: AppSettings,
  layout: AppSettings['layout'],
  options: LayoutChangeOptions = {}
): {
  settings: AppSettings;
  nextVisibleCount: number;
  migratedSlots: { from: number; to: number } | null;
  nextActiveSlot: number;
} {
  if ((layout === '1x1' && prev.layout === '1x1') || (layout === 'stage' && prev.layout === 'stage')) {
    const visibleCount = getVisibleSlotCount(prev);
    return {
      settings: prev,
      nextVisibleCount: visibleCount,
      migratedSlots: null,
      nextActiveSlot: isVisibleSlot(options.activeSlotIndex, visibleCount) ? options.activeSlotIndex : 0,
    };
  }

  if (layout === '1x1') {
    const targetSlot = resolveSingleLayoutTargetSlot(prev, options);
    let panes = prev.panes;
    let soloSlotIndex = prev.soloSlotIndex;
    let stageMainSlotIndex = prev.stageMainSlotIndex;
    let migratedSlots: { from: number; to: number } | null = null;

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
      soloSlotIndex = soloSlotIndex === targetSlot ? 0 : null;
      if (stageMainSlotIndex === targetSlot) stageMainSlotIndex = 0;
      else if (stageMainSlotIndex === 0) stageMainSlotIndex = targetSlot;
    } else if (soloSlotIndex !== null && soloSlotIndex >= 1) {
      soloSlotIndex = null;
    }

    return {
      settings: {
        ...prev,
        layout,
        panes,
        soloSlotIndex,
        ...(stageMainSlotIndex !== undefined ? { stageMainSlotIndex } : {}),
        splitRatios: { col: 50, row: 50 },
      },
      nextVisibleCount: 1,
      migratedSlots,
      nextActiveSlot: 0,
    };
  }

  const next: AppSettings = { ...prev, layout };
  if (layout === 'stage') {
    next.stageDockCount = clampStageDockCount(prev.stageDockCount);
  }
  const nextVisibleCount = getVisibleSlotCount(next);
  if (next.soloSlotIndex !== null && next.soloSlotIndex >= nextVisibleCount) {
    next.soloSlotIndex = null;
  }

  if (layout === 'stage') {
    const activeSlot = options.activeSlotIndex;
    next.stageMainSlotIndex = isVisibleSlot(activeSlot, nextVisibleCount) && prev.panes[activeSlot]?.url
      ? activeSlot
      : resolveStageMainSlotIndex(next);
    next.splitRatios = { col: prev.splitRatios?.col ?? 50, row: DEFAULT_STAGE_ROW_RATIO };
    return {
      settings: next,
      nextVisibleCount,
      migratedSlots: null,
      nextActiveSlot: isVisibleSlot(activeSlot, nextVisibleCount) ? activeSlot : next.stageMainSlotIndex,
    };
  }

  next.splitRatios =
    layout === '1+2'
      ? { col: 64, row: prev.layout === 'stage' ? 50 : prev.splitRatios?.row ?? 50 }
      : { col: 50, row: 50 };
  return {
    settings: next,
    nextVisibleCount,
    migratedSlots: null,
    nextActiveSlot: isVisibleSlot(options.activeSlotIndex, nextVisibleCount) ? options.activeSlotIndex : 0,
  };
}

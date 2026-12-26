import { paneMatchesChannel } from './layout-drop';
import { MAX_STAGE_DOCK_SLOTS } from './pane-limits';
import { getChannelDedupKey, isLivePlatform, sanitizeXiaohongshuHostId } from './platforms';
import {
  type LivePaneUrlSnapshot,
  allocatePaneSlot,
  applyLiveSnapshotToPane,
  bumpLayoutRevision,
  createEmptyPane,
  resolveStageDockOrder,
  resolveStageMainSlotIndex,
} from './stage-layout';
import type { AppSettings, Channel, LiveRoomStatus, PaneSlot } from './types';

export interface StageBulkFillInput {
  settings: AppSettings;
  channels: ReadonlyArray<Channel>;
  liveStatuses: Readonly<Record<string, LiveRoomStatus | undefined>>;
  /** Omit or pass `'全部'` to include all groups. */
  group?: string;
  /** Default false: skip stale cached live statuses. */
  includeStale?: boolean;
  /** Default false: only include `status === 'live'` (not replay). */
  includeReplay?: boolean;
  protectedCastSlotIndex?: number | null;
  stageDockOrderOverride?: ReadonlyArray<number>;
  slotLiveSnapshots?: Readonly<Partial<Record<number, LivePaneUrlSnapshot>>>;
}

export interface StageBulkFillResult {
  settings: AppSettings;
  dockOrder: number[];
  addedSlots: number[];
  addedCount: number;
  skippedDuplicateCount: number;
  skippedCapacityCount: number;
  candidateCount: number;
}

function isDuplicateCandidate(
  candidate: Channel,
  accepted: ReadonlyArray<Channel>
): boolean {
  const key = getChannelDedupKey(candidate);
  const xhsHost =
    candidate.platform === 'xiaohongshu' && candidate.roomId.trim().toLowerCase() !== 'home'
      ? sanitizeXiaohongshuHostId(candidate.hostId)
      : undefined;

  for (const existing of accepted) {
    if (existing.id === candidate.id) return true;
    if (getChannelDedupKey(existing) === key) return true;
    if (
      xhsHost &&
      existing.platform === 'xiaohongshu' &&
      existing.roomId.trim().toLowerCase() !== 'home' &&
      sanitizeXiaohongshuHostId(existing.hostId) === xhsHost
    ) {
      return true;
    }
  }
  return false;
}

function isStageRoomAlreadyOpen(
  panes: ReadonlyArray<PaneSlot>,
  stageSlots: ReadonlyArray<number>,
  channel: Channel,
  channels: ReadonlyArray<Channel>,
  slotLiveSnapshots?: Readonly<Partial<Record<number, LivePaneUrlSnapshot>>>
): boolean {
  for (const slotIndex of stageSlots) {
    const rawPane = panes[slotIndex];
    if (!rawPane?.url) continue;
    const effective = slotLiveSnapshots?.[slotIndex]
      ? applyLiveSnapshotToPane(rawPane, slotLiveSnapshots[slotIndex], channels)
      : rawPane;
    if (paneMatchesChannel(effective, channel, channels)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure one-click bulk fill for Stage mode:
 * - Filters live channels (optionally scoped to a group), skipping stale/offline/web/plaza entries.
 * - Deduplicates against the ENTIRE logical Stage (main + all dock pages) and across candidates
 *   using room-level matching (`channelId`, normalized URL, platform roomId, Xiaohongshu `hostId`).
 * - Fills existing empty dock slots first, then allocates new slots up to 81 docks without ever
 *   overwriting occupied hidden slots (`allowReuseOccupiedHiddenSlot: false`) or cast-protected slots.
 * - Commits a single atomic `AppSettings` update with one `layoutRevision` bump.
 */
export function buildStageBulkFillResult(input: StageBulkFillInput): StageBulkFillResult {
  const { settings, channels, liveStatuses } = input;
  const currentDockOrder = resolveStageDockOrder(settings, input.stageDockOrderOverride);
  if (settings.layout !== 'stage') {
    return {
      settings,
      dockOrder: currentDockOrder,
      addedSlots: [],
      addedCount: 0,
      skippedDuplicateCount: 0,
      skippedCapacityCount: 0,
      candidateCount: 0,
    };
  }

  const groupFilter = input.group && input.group !== '全部' ? input.group : undefined;
  const includeStale = Boolean(input.includeStale);
  const includeReplay = Boolean(input.includeReplay);
  const protectedCastSlot = input.protectedCastSlotIndex ?? null;
  const mainSlot = resolveStageMainSlotIndex(settings);

  const candidates: Channel[] = [];
  for (const channel of channels) {
    if (!isLivePlatform(channel.platform)) continue;
    if (channel.roomId.trim().toLowerCase() === 'home') continue;
    if (groupFilter && channel.group !== groupFilter) continue;
    const status = liveStatuses[channel.id];
    if (!status) continue;
    if (!includeStale && status.stale) continue;
    const isOnline = status.status === 'live' || (includeReplay && status.status === 'replay');
    if (!isOnline) continue;
    candidates.push(channel);
  }

  let panes = settings.panes;
  const dockOrder = [...currentDockOrder];
  const addedSlots: number[] = [];
  const acceptedCandidates: Channel[] = [];
  let skippedDuplicateCount = 0;
  let skippedCapacityCount = 0;

  for (const candidate of candidates) {
    const allStageSlots = [mainSlot, ...dockOrder];
    if (
      isDuplicateCandidate(candidate, acceptedCandidates) ||
      isStageRoomAlreadyOpen(panes, allStageSlots, candidate, channels, input.slotLiveSnapshots)
    ) {
      skippedDuplicateCount += 1;
      continue;
    }

    // 1) Prefer filling an existing empty non-cast dock slot in-place
    const emptyDockSlot = dockOrder.find(
      (slot) => slot !== protectedCastSlot && !panes[slot]?.url
    );
    if (emptyDockSlot !== undefined) {
      if (panes === settings.panes) panes = [...settings.panes];
      panes[emptyDockSlot] = {
        ...createEmptyPane(emptyDockSlot, true),
        channelId: candidate.id,
        url: candidate.url,
        platform: candidate.platform,
        title: candidate.name,
        muted: true,
        mode: 'pure',
      };
      addedSlots.push(emptyDockSlot);
      acceptedCandidates.push(candidate);
      continue;
    }

    // 2) Otherwise allocate a fresh slot up to MAX_STAGE_DOCK_SLOTS without clobbering hidden occupied slots
    if (dockOrder.length >= MAX_STAGE_DOCK_SLOTS) {
      skippedCapacityCount += 1;
      continue;
    }

    const workingSettings: AppSettings =
      panes === settings.panes
        ? { ...settings, stageMainSlotIndex: mainSlot, stageDockOrder: dockOrder }
        : { ...settings, panes, stageMainSlotIndex: mainSlot, stageDockOrder: dockOrder };

    const alloc = allocatePaneSlot(workingSettings, {
      protectedCastSlotIndex: protectedCastSlot,
      excludeSlots: new Set([mainSlot, ...dockOrder]),
      stageDockOrderOverride: dockOrder,
      muted: true,
      allowReuseOccupiedHiddenSlot: false,
    });
    if (!alloc) {
      skippedCapacityCount += 1;
      continue;
    }

    panes = alloc.panes;
    panes[alloc.slotIndex] = {
      ...createEmptyPane(alloc.slotIndex, true),
      channelId: candidate.id,
      url: candidate.url,
      platform: candidate.platform,
      title: candidate.name,
      muted: true,
      mode: 'pure',
    };
    dockOrder.push(alloc.slotIndex);
    addedSlots.push(alloc.slotIndex);
    acceptedCandidates.push(candidate);
  }

  if (addedSlots.length === 0) {
    return {
      settings,
      dockOrder: currentDockOrder,
      addedSlots: [],
      addedCount: 0,
      skippedDuplicateCount,
      skippedCapacityCount,
      candidateCount: candidates.length,
    };
  }

  return {
    settings: {
      ...settings,
      panes,
      stageMainSlotIndex: mainSlot,
      stageDockOrder: dockOrder,
      stageDockCount: dockOrder.length,
      layoutRevision: bumpLayoutRevision(settings),
    },
    dockOrder,
    addedSlots,
    addedCount: addedSlots.length,
    skippedDuplicateCount,
    skippedCapacityCount,
    candidateCount: candidates.length,
  };
}

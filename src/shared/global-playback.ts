import { getVisibleSlotCount } from './stage-layout';
import type { AppSettings, PadSnapshot } from './types';

export type PausedSlotSet = ReadonlySet<number>;

export interface GlobalPlaybackState {
  playableSlotIndices: number[];
  canToggleGlobalPause: boolean;
  allVisiblePaused: boolean;
}

/**
 * 根据当前可见且可播的槽位列表，推导顶栏「全局暂停 / 播放」按钮的状态。
 */
export function resolveGlobalPlaybackStateForSlots(
  playableSlotIndices: ReadonlyArray<number>,
  pausedSlots: PausedSlotSet
): GlobalPlaybackState {
  const slots = [...playableSlotIndices];
  const canToggleGlobalPause = slots.length > 0;
  const allVisiblePaused =
    canToggleGlobalPause && slots.every((slotIndex) => pausedSlots.has(slotIndex));
  return {
    playableSlotIndices: slots,
    canToggleGlobalPause,
    allVisiblePaused,
  };
}

/**
 * 点击顶栏「全局暂停 / 播放」按钮后计算新的暂停槽位集合：
 * - 若无可见可播槽位，或当前所有可见可播槽位均已暂停 -> 清空暂停标记（全部恢复播放）
 * - 否则 -> 将所有可见可播槽位全部标记为暂停
 */
export function toggleGlobalPausedSlotsForSlots(
  playableSlotIndices: ReadonlyArray<number>,
  pausedSlots: PausedSlotSet
): Set<number> {
  const { playableSlotIndices: slots, canToggleGlobalPause, allVisiblePaused } =
    resolveGlobalPlaybackStateForSlots(playableSlotIndices, pausedSlots);
  if (!canToggleGlobalPause || allVisiblePaused) {
    return new Set<number>();
  }
  return new Set<number>(slots);
}

/**
 * 修剪不再位于可见可播列表中的暂停槽位。无变化时返回原 Set 引用，避免多余重渲染。
 */
export function prunePausedSlotsForSlots(
  playableSlotIndices: ReadonlyArray<number>,
  pausedSlots: Set<number>
): Set<number> {
  if (pausedSlots.size === 0) return pausedSlots;
  const allowed = new Set(playableSlotIndices);
  let changed = false;
  for (const slot of pausedSlots) {
    if (!allowed.has(slot)) {
      changed = true;
      break;
    }
  }
  if (!changed) return pausedSlots;
  const next = new Set<number>();
  for (const slot of pausedSlots) {
    if (allowed.has(slot)) next.add(slot);
  }
  return next;
}

/**
 * 更新单个槽位的暂停状态。无变化时返回原 Set 引用。
 */
export function setSlotPaused(
  pausedSlots: Set<number>,
  slotIndex: number,
  paused: boolean
): Set<number> {
  const has = pausedSlots.has(slotIndex);
  if (has === paused) return pausedSlots;
  const next = new Set(pausedSlots);
  if (paused) next.add(slotIndex);
  else next.delete(slotIndex);
  return next;
}

/**
 * 桌面端：返回当前可见布局内已加载直播间/网页且未处于电视投屏本机挂起的槽位索引。
 */
export function getVisiblePlayableSlotIndices(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'panes'>,
  castSuspendedSlotIndex: number | null = null
): number[] {
  const visibleCount = getVisibleSlotCount(settings);
  const result: number[] = [];
  for (const pane of settings.panes.slice(0, visibleCount)) {
    if (pane && pane.url && pane.slotIndex !== castSuspendedSlotIndex) {
      result.push(pane.slotIndex);
    }
  }
  return result;
}

export function resolveGlobalPlaybackState(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'panes'>,
  pausedSlots: PausedSlotSet,
  castSuspendedSlotIndex: number | null = null
): GlobalPlaybackState {
  return resolveGlobalPlaybackStateForSlots(
    getVisiblePlayableSlotIndices(settings, castSuspendedSlotIndex),
    pausedSlots
  );
}

export function toggleGlobalPausedSlots(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'panes'>,
  pausedSlots: PausedSlotSet,
  castSuspendedSlotIndex: number | null = null
): Set<number> {
  return toggleGlobalPausedSlotsForSlots(
    getVisiblePlayableSlotIndices(settings, castSuspendedSlotIndex),
    pausedSlots
  );
}

export function prunePausedSlots(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'panes'>,
  pausedSlots: Set<number>,
  castSuspendedSlotIndex: number | null = null
): Set<number> {
  return prunePausedSlotsForSlots(
    getVisiblePlayableSlotIndices(settings, castSuspendedSlotIndex),
    pausedSlots
  );
}

/**
 * Pad 端：返回当前可见布局内处于开播状态（status === 'live'）且目标有效的槽位索引。
 */
export function getPadVisiblePlayableSlotIndices(
  visibleCount: number,
  slots: Readonly<Record<number, Pick<PadSnapshot, 'status' | 'platform' | 'roomId'> | undefined>>
): number[] {
  const result: number[] = [];
  for (let slotIndex = 0; slotIndex < visibleCount; slotIndex += 1) {
    const stream = slots[slotIndex];
    if (stream && stream.status === 'live' && stream.platform && stream.roomId) {
      result.push(slotIndex);
    }
  }
  return result;
}

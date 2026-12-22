import { getVisualSlotOrder } from './stage-layout';
import type { AppSettings, PadSnapshot } from './types';

export type DesktopGlobalPlaybackSettings = Pick<
  AppSettings,
  'layout' | 'stageDockCount' | 'panes'
> &
  Partial<
    Pick<
      AppSettings,
      'stageMainSlotIndex' | 'stageDockOrder' | 'dualSplitReversed' | 'customLayout'
    >
  >;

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
 * 兼容标准分屏、稀疏槽位导播台（>3 副屏）及自定义 BSP 分屏布局。
 */
export function getVisiblePlayableSlotIndices(
  settings: DesktopGlobalPlaybackSettings,
  castSuspendedSlotIndex: number | null = null
): number[] {
  const visibleSlots = getVisualSlotOrder(settings);
  const paneBySlot = new Map<number, AppSettings['panes'][number]>();
  for (const pane of settings.panes) {
    if (pane) paneBySlot.set(pane.slotIndex, pane);
  }
  const result: number[] = [];
  for (const slotIndex of visibleSlots) {
    const pane = paneBySlot.get(slotIndex);
    if (pane && pane.url && pane.slotIndex !== castSuspendedSlotIndex) {
      result.push(pane.slotIndex);
    }
  }
  return result;
}

export function resolveGlobalPlaybackState(
  settings: DesktopGlobalPlaybackSettings,
  pausedSlots: PausedSlotSet,
  castSuspendedSlotIndex: number | null = null
): GlobalPlaybackState {
  return resolveGlobalPlaybackStateForSlots(
    getVisiblePlayableSlotIndices(settings, castSuspendedSlotIndex),
    pausedSlots
  );
}

export function toggleGlobalPausedSlots(
  settings: DesktopGlobalPlaybackSettings,
  pausedSlots: PausedSlotSet,
  castSuspendedSlotIndex: number | null = null
): Set<number> {
  return toggleGlobalPausedSlotsForSlots(
    getVisiblePlayableSlotIndices(settings, castSuspendedSlotIndex),
    pausedSlots
  );
}

export function prunePausedSlots(
  settings: DesktopGlobalPlaybackSettings,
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

export interface WebviewPauseMediaResult {
  pausedCount: number;
  adoptedCount: number;
  alreadyPausedCount: number;
  pendingAutoplayCount: number;
  playingCount: number;
}

export interface BuildWebviewPauseMediaScriptOptions {
  onlyPendingAutoplay?: boolean;
}

function normalizeNonNegativeInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function normalizePauseOpId(pauseOpId: number): number {
  return Number.isFinite(pauseOpId) ? Math.trunc(pauseOpId) : 0;
}

export function parseWebviewPauseMediaResult(raw: unknown): WebviewPauseMediaResult {
  if (raw && typeof raw === 'object') {
    const record = raw as Partial<Record<keyof WebviewPauseMediaResult, unknown>>;
    return {
      pausedCount: normalizeNonNegativeInt(record.pausedCount),
      adoptedCount: normalizeNonNegativeInt(record.adoptedCount),
      alreadyPausedCount: normalizeNonNegativeInt(record.alreadyPausedCount),
      pendingAutoplayCount: normalizeNonNegativeInt(record.pendingAutoplayCount),
      playingCount: normalizeNonNegativeInt(record.playingCount),
    };
  }
  return {
    pausedCount: normalizeNonNegativeInt(raw),
    adoptedCount: 0,
    alreadyPausedCount: 0,
    pendingAutoplayCount: 0,
    playingCount: 0,
  };
}

const WEBVIEW_MEDIA_SCRIPT_HELPERS = `
  const docs = [];
  const visitedDocs = new Set();
  const collectDocs = (doc) => {
    if (!doc || visitedDocs.has(doc)) return;
    visitedDocs.add(doc);
    docs.push(doc);
    try {
      doc.querySelectorAll('iframe').forEach((f) => {
        try {
          if (f.contentDocument) collectDocs(f.contentDocument);
        } catch {}
      });
    } catch {}
  };
  const captureMediaIdentity = (m) => ({
    currentSrc: typeof m.currentSrc === 'string' ? m.currentSrc : '',
    srcProp: typeof m.src === 'string' ? m.src : '',
    srcAttr: typeof m.getAttribute === 'function' ? m.getAttribute('src') || '' : '',
    srcObject: m.srcObject ?? null,
  });
  const isSameMediaIdentity = (a, b) =>
    Boolean(a && b) &&
    a.currentSrc === b.currentSrc &&
    a.srcProp === b.srcProp &&
    a.srcAttr === b.srcAttr &&
    a.srcObject === b.srcObject;
  const clearMark = (m) => {
    const prev = m.__livehubGlobalPauseState;
    if (prev && typeof prev.cleanup === 'function') {
      try { prev.cleanup(); } catch {}
    }
    delete m.__livehubGlobalPauseState;
  };
  collectDocs(document);
`;

/**
 * 构建注入桌面 WebView 的全局暂停脚本：
 * - 仅对当前实际处于播放中的媒体执行暂停，并记录操作编号、资源身份及 play/pause/emptied 生命周期监听；
 * - 同一 WebView 内此前由全局暂停暂停且尚未被手动播放或换源的媒体，在后续全局暂停中继承至新操作编号（adoptedCount）；
 * - 原本就处于暂停或已结束的媒体不会获得恢复标记，避免后续「全局播放」误播。
 */
export function buildWebviewPauseMediaScript(
  pauseOpId: number,
  options: BuildWebviewPauseMediaScriptOptions = {}
): string {
  const opId = normalizePauseOpId(pauseOpId);
  const onlyPendingAutoplay = Boolean(options.onlyPendingAutoplay);
  return `(() => {
  const opId = ${JSON.stringify(opId)};
  const onlyPendingAutoplay = ${JSON.stringify(onlyPendingAutoplay)};
  ${WEBVIEW_MEDIA_SCRIPT_HELPERS}
  let pausedCount = 0;
  let adoptedCount = 0;
  let alreadyPausedCount = 0;
  let pendingAutoplayCount = 0;
  let playingCount = 0;
  for (const doc of docs) {
    try {
      doc.querySelectorAll('video, audio').forEach((m) => {
        try {
          if (!m.paused && !m.ended) {
            if (onlyPendingAutoplay && m.__livehubPendingAutoplayOpId !== opId) {
              playingCount += 1;
              return;
            }
            delete m.__livehubPendingAutoplayOpId;
            clearMark(m);
            const state = {
              opId,
              identity: captureMediaIdentity(m),
              seenOwnPauseEvent: false,
              cleanup: null,
            };
            if (typeof m.addEventListener === 'function') {
              const onPause = () => {
                if (m.__livehubGlobalPauseState === state) {
                  state.seenOwnPauseEvent = true;
                }
              };
              const onPlay = () => {
                if (m.__livehubGlobalPauseState !== state) return;
                if (!state.seenOwnPauseEvent && m.paused) return;
                clearMark(m);
              };
              const onEmptied = () => {
                if (m.__livehubGlobalPauseState === state) {
                  clearMark(m);
                }
              };
              m.addEventListener('pause', onPause);
              m.addEventListener('play', onPlay);
              m.addEventListener('emptied', onEmptied);
              state.cleanup = () => {
                if (typeof m.removeEventListener === 'function') {
                  m.removeEventListener('pause', onPause);
                  m.removeEventListener('play', onPlay);
                  m.removeEventListener('emptied', onEmptied);
                }
              };
            }
            m.__livehubGlobalPauseState = state;
            try {
              m.pause();
            } catch {
              clearMark(m);
              return;
            }
            pausedCount += 1;
          } else if (m.paused && !m.ended) {
            const prevState = m.__livehubGlobalPauseState;
            if (prevState && isSameMediaIdentity(prevState.identity, captureMediaIdentity(m))) {
              prevState.opId = opId;
              delete m.__livehubPendingAutoplayOpId;
              adoptedCount += 1;
              return;
            }
            clearMark(m);
            const hasPlayedBefore =
              Number(m.currentTime) > 0 || Boolean(m.played && m.played.length > 0);
            if (Boolean(m.autoplay) && !hasPlayedBefore) {
              if (!onlyPendingAutoplay || m.__livehubPendingAutoplayOpId === opId) {
                m.__livehubPendingAutoplayOpId = opId;
                pendingAutoplayCount += 1;
              } else {
                alreadyPausedCount += 1;
              }
            } else {
              if (!onlyPendingAutoplay || m.__livehubPendingAutoplayOpId === opId) {
                delete m.__livehubPendingAutoplayOpId;
              }
              alreadyPausedCount += 1;
            }
          } else {
            clearMark(m);
            delete m.__livehubPendingAutoplayOpId;
          }
        } catch {}
      });
    } catch {}
  }
  return {
    pausedCount,
    adoptedCount,
    alreadyPausedCount,
    pendingAutoplayCount,
    playingCount,
  };
})()`;
}

/**
 * 构建注入桌面 WebView 的全局恢复脚本：
 * - 严格仅恢复携带匹配 pauseOpId 且资源身份未变、仍处于暂停未结束状态的媒体；
 * - 绝不对无标记媒体做兜底播放，且在核对 opId 匹配前不会删除其他操作的有效标记。
 */
export function buildWebviewResumeMediaScript(pauseOpId: number): string {
  const opId = normalizePauseOpId(pauseOpId);
  return `(() => {
  const opId = ${JSON.stringify(opId)};
  ${WEBVIEW_MEDIA_SCRIPT_HELPERS}
  let resumedCount = 0;
  for (const doc of docs) {
    try {
      doc.querySelectorAll('video, audio').forEach((m) => {
        try {
          if (m.__livehubPendingAutoplayOpId === opId) {
            delete m.__livehubPendingAutoplayOpId;
          }
          const state = m.__livehubGlobalPauseState;
          if (!state || state.opId !== opId) return;
          const sameSource = isSameMediaIdentity(state.identity, captureMediaIdentity(m));
          clearMark(m);
          if (!sameSource || !m.paused || m.ended) return;
          const p = m.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
          resumedCount += 1;
        } catch {}
      });
    } catch {}
  }
  return resumedCount;
})()`;
}

/**
 * 检测 WebView 当前文档及同源 iframe 内是否存在仍在播放中的媒体元素。
 */
export function buildWebviewHasPlayingMediaScript(): string {
  return `(() => {
  const docs = [];
  const visitedDocs = new Set();
  const collectDocs = (doc) => {
    if (!doc || visitedDocs.has(doc)) return;
    visitedDocs.add(doc);
    docs.push(doc);
    try {
      doc.querySelectorAll('iframe').forEach((f) => {
        try {
          if (f.contentDocument) collectDocs(f.contentDocument);
        } catch {}
      });
    } catch {}
  };
  collectDocs(document);
  for (const doc of docs) {
    try {
      const list = doc.querySelectorAll('video, audio');
      for (let i = 0; i < list.length; i += 1) {
        const m = list[i];
        try {
          if (m && !m.paused && !m.ended) return true;
        } catch {}
      }
    } catch {}
  }
  return false;
})()`;
}

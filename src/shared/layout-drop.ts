import {
  type CustomContainerSize,
  canSplitCustomLeaf,
  createCustomLayoutFromPreset,
  findCustomLeafBySlot,
  moveCustomLeaf,
  sanitizeCustomLayout,
  splitCustomLeaf,
  swapCustomLeaves,
} from './custom-layout';
import {
  buildWebRoomId,
  findMatchingLiveChannel,
  getChannelDedupKey,
  parseLiveInput,
  sanitizeXiaohongshuHostId,
} from './platforms';
import {
  type LivePaneUrlSnapshot,
  MAX_DESKTOP_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
  addStageDockChannelInSettings,
  allocatePaneSlot,
  applyLiveSnapshotToPane,
  bumpLayoutRevision,
  createEmptyPane,
  getVisualSlotOrder,
  isSlotVisible,
  promoteStageMainInSettings,
  reorderStageDockInSettings,
  resolveStageDockOrder,
  resolveStageMainSlotIndex,
} from './stage-layout';
import type {
  AppSettings,
  Channel,
  CustomLayoutNode,
  CustomSplitDirection,
  LayoutMode,
  PaneSlot,
} from './types';

export type DropEdge = 'left' | 'right' | 'top' | 'bottom' | 'center';

export type ActiveDragPayload =
  | { kind: 'channel'; channelId: string; channelSnapshot?: Channel }
  | { kind: 'pane'; slotIndex: number };

export type DropTarget =
  | { kind: 'pane'; slotIndex: number; relX: number; relY: number }
  | { kind: 'stage-append' };

export interface DropContext {
  settings: AppSettings;
  channels: ReadonlyArray<Channel>;
  stageDockOrder?: ReadonlyArray<number>;
  slotLiveSnapshots?: Readonly<Partial<Record<number, LivePaneUrlSnapshot>>>;
  containerSize?: CustomContainerSize | null;
  maximizedSlotIndex?: number | null;
  fullscreenSlotIndex?: number | null;
  miniActive?: boolean;
  castActive?: boolean;
  castTargetSlotIndex?: number | null;
}

export type DropAction =
  | 'focus-existing'
  | 'replace'
  | 'swap'
  | 'split-dual'
  | 'split-custom'
  | 'move-custom'
  | 'stage-insert'
  | 'stage-append'
  | 'stage-reorder'
  | 'blocked';

export interface DropPlan {
  action: DropAction;
  label: string;
  previewEdge?: DropEdge;
  targetSlotIndex?: number;
  highlightSlotIndex?: number;
  nextLayout?: LayoutMode;
  direction?: CustomSplitDirection;
  side?: 'before' | 'after';
  reason?: string;
}

export interface CommitDropResult {
  ok: boolean;
  plan: DropPlan;
  settings: AppSettings;
  nextActiveSlot?: number;
  focusSlotIndex?: number;
  scrollToStageSlot?: number;
  removedSlots: number[];
  reboundSlots: number[];
  addedSlots: number[];
  layoutChanged: boolean;
}

const DEFAULT_EDGE_THRESHOLD = 0.26;

export function detectPaneDropEdge(
  relX: number,
  relY: number,
  allowedEdges: ReadonlyArray<Exclude<DropEdge, 'center'>>,
  threshold = DEFAULT_EDGE_THRESHOLD
): DropEdge {
  if (allowedEdges.length === 0) return 'center';
  const x = Number.isFinite(relX) ? Math.max(0, Math.min(1, relX)) : 0.5;
  const y = Number.isFinite(relY) ? Math.max(0, Math.min(1, relY)) : 0.5;
  const distances: Record<Exclude<DropEdge, 'center'>, number> = {
    left: x,
    right: 1 - x,
    top: y,
    bottom: 1 - y,
  };
  let bestEdge: Exclude<DropEdge, 'center'> | null = null;
  let bestDist = Infinity;
  for (const edge of allowedEdges) {
    const d = distances[edge];
    if (d <= threshold && d < bestDist) {
      bestDist = d;
      bestEdge = edge;
    }
  }
  return bestEdge ?? 'center';
}

function edgeToSplit(edge: Exclude<DropEdge, 'center'>): {
  direction: CustomSplitDirection;
  side: 'before' | 'after';
  edgeLabel: string;
} {
  switch (edge) {
    case 'left':
      return { direction: 'horizontal', side: 'before', edgeLabel: '左侧' };
    case 'right':
      return { direction: 'horizontal', side: 'after', edgeLabel: '右侧' };
    case 'top':
      return { direction: 'vertical', side: 'before', edgeLabel: '上方' };
    case 'bottom':
      return { direction: 'vertical', side: 'after', edgeLabel: '下方' };
  }
}

export function paneMatchesChannel(
  pane: PaneSlot | undefined,
  channel: Channel,
  channels?: ReadonlyArray<Channel>
): boolean {
  if (!pane?.url) return false;
  if (pane.channelId && pane.channelId === channel.id) return true;

  const channelKey = getChannelDedupKey(channel);
  if (pane.platform === 'web' || channel.platform === 'web') {
    if (pane.platform !== channel.platform) return false;
    const paneKey = getChannelDedupKey({
      platform: 'web',
      roomId: buildWebRoomId(pane.url),
      url: pane.url,
    });
    return paneKey === channelKey;
  }

  const parsedPane = parseLiveInput(pane.url, pane.platform ?? undefined);
  if (parsedPane.ok && parsedPane.platform === channel.platform) {
    const paneKey = getChannelDedupKey({
      platform: parsedPane.platform,
      roomId: parsedPane.roomId,
      url: parsedPane.url,
    });
    if (paneKey === channelKey) return true;
  } else if (pane.platform === channel.platform) {
    const paneKey = getChannelDedupKey({
      platform: pane.platform,
      roomId: pane.url,
      url: pane.url,
    });
    if (paneKey === channelKey) return true;
  }

  if (
    channel.platform === 'xiaohongshu' &&
    channel.roomId.trim().toLowerCase() !== 'home' &&
    pane.platform === 'xiaohongshu'
  ) {
    const targetHost = sanitizeXiaohongshuHostId(channel.hostId);
    if (targetHost && channels) {
      const paneChannel =
        pane.channelId
          ? channels.find((c) => c.id === pane.channelId)
          : parsedPane.ok && parsedPane.platform === 'xiaohongshu' && parsedPane.roomId !== 'home'
            ? findMatchingLiveChannel(channels, {
                platform: 'xiaohongshu',
                roomId: parsedPane.roomId,
                url: parsedPane.url,
              })
            : undefined;
      if (
        paneChannel &&
        paneChannel.platform === 'xiaohongshu' &&
        paneChannel.roomId.trim().toLowerCase() !== 'home' &&
        sanitizeXiaohongshuHostId(paneChannel.hostId) === targetHost
      ) {
        return true;
      }
    }
  }
  return false;
}

export function findVisibleChannelSlot(
  settings: AppSettings,
  channel: Channel,
  stageDockOrder?: ReadonlyArray<number>,
  options?: {
    slotLiveSnapshots?: Readonly<Partial<Record<number, LivePaneUrlSnapshot>>>;
    channels?: ReadonlyArray<Channel>;
  }
): { slotIndex: number; visualIndex: number } | null {
  const visualOrder = getVisualSlotOrder(settings, stageDockOrder);
  for (let visualIndex = 0; visualIndex < visualOrder.length; visualIndex += 1) {
    const slotIndex = visualOrder[visualIndex];
    const rawPane = settings.panes[slotIndex];
    if (!rawPane) continue;
    const effectivePane = options?.slotLiveSnapshots?.[slotIndex]
      ? applyLiveSnapshotToPane(rawPane, options.slotLiveSnapshots[slotIndex], options.channels)
      : rawPane;
    if (paneMatchesChannel(effectivePane, channel, options?.channels)) {
      return { slotIndex, visualIndex };
    }
  }
  return null;
}

function resolveDraggedChannel(
  ctx: DropContext,
  drag: Extract<ActiveDragPayload, { kind: 'channel' }>
): Channel | null {
  const live = ctx.channels.find((c) => c.id === drag.channelId);
  return live ?? null;
}

function getEffectiveCustomTree(settings: AppSettings, stageDockOrder?: ReadonlyArray<number>): CustomLayoutNode {
  if (settings.layout === 'custom') {
    const sanitized = sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (sanitized) return sanitized;
  }
  return createCustomLayoutFromPreset(settings.layout, settings.splitRatios, {
    dualSplitReversed: settings.dualSplitReversed,
    stageMainSlotIndex: settings.layout === 'stage' ? resolveStageMainSlotIndex(settings) : undefined,
    stageDockOrder: settings.layout === 'stage' ? resolveStageDockOrder(settings, stageDockOrder) : undefined,
  });
}

function hasFreeAllocationSlot(
  settings: AppSettings,
  ctx: DropContext
): boolean {
  const alloc = allocatePaneSlot(settings, {
    protectedCastSlotIndex: ctx.castActive ? ctx.castTargetSlotIndex : null,
    stageDockOrderOverride: ctx.stageDockOrder,
  });
  return alloc !== null;
}

/**
 * Single source of truth for both drag preview overlays and commit execution.
 */
export function resolveDropPlan(
  ctx: DropContext,
  drag: ActiveDragPayload,
  target: DropTarget
): DropPlan {
  const { settings } = ctx;

  if (ctx.fullscreenSlotIndex !== null && ctx.fullscreenSlotIndex !== undefined) {
    return { action: 'blocked', label: '全屏模式下暂不支持拖拽调整', reason: 'fullscreen' };
  }
  if (ctx.miniActive) {
    return { action: 'blocked', label: '小窗模式下暂不支持拖拽调整', reason: 'mini' };
  }

  const protectedCastSlot = ctx.castActive ? (ctx.castTargetSlotIndex ?? null) : null;

  if (drag.kind === 'channel') {
    const channel = resolveDraggedChannel(ctx, drag);
    if (!channel) {
      return { action: 'blocked', label: '该频道已从收藏中移除', reason: 'channel-deleted' };
    }

    // Global priority: duplicate room already playing in a visible pane -> focus & flash only.
    const existing = findVisibleChannelSlot(settings, channel, ctx.stageDockOrder, {
      slotLiveSnapshots: ctx.slotLiveSnapshots,
      channels: ctx.channels,
    });
    if (existing) {
      return {
        action: 'focus-existing',
        label: `已在画面 ${existing.visualIndex + 1} 播放 · 松手聚焦`,
        targetSlotIndex: existing.slotIndex,
        highlightSlotIndex: existing.slotIndex,
        previewEdge: 'center',
      };
    }

    if (ctx.maximizedSlotIndex !== null && ctx.maximizedSlotIndex !== undefined) {
      if (target.kind !== 'pane' || target.slotIndex !== ctx.maximizedSlotIndex) {
        return { action: 'blocked', label: '放大模式下仅支持中心替换', reason: 'maximized' };
      }
      const edge = detectPaneDropEdge(target.relX, target.relY, ['left', 'right', 'top', 'bottom']);
      if (edge !== 'center') {
        return {
          action: 'blocked',
          label: '放大模式下仅支持中心替换',
          reason: 'maximized',
          previewEdge: edge,
          targetSlotIndex: target.slotIndex,
        };
      }
      return {
        action: 'replace',
        label: `替换当前放大画面为「${channel.name}」`,
        targetSlotIndex: target.slotIndex,
        previewEdge: 'center',
      };
    }

    if (target.kind === 'stage-append') {
      if (settings.layout !== 'stage') {
        return { action: 'blocked', label: '当前布局不支持加入副屏', reason: 'not-stage' };
      }
      const dockOrder = resolveStageDockOrder(settings, ctx.stageDockOrder);
      if (dockOrder.length >= MAX_STAGE_DOCK_SLOTS || !hasFreeAllocationSlot(settings, ctx)) {
        return {
          action: 'blocked',
          label: `已达 ${MAX_DESKTOP_PANE_SLOTS} 画面上限，无法继续添加`,
          reason: 'max-slots',
        };
      }
      return {
        action: 'stage-append',
        label: '+ 加入副屏（默认静音）',
        previewEdge: 'right',
      };
    }

    // Target is a pane
    if (!isSlotVisible(settings, target.slotIndex, ctx.stageDockOrder)) {
      return { action: 'blocked', label: '目标画面不可见', reason: 'hidden-target' };
    }
    const targetPane = settings.panes[target.slotIndex];

    // Empty pane always accepts directly via replace
    if (!targetPane?.url) {
      return {
        action: 'replace',
        label: `在此画面打开「${channel.name}」`,
        targetSlotIndex: target.slotIndex,
        previewEdge: 'center',
      };
    }

    if (settings.layout === '1x1') {
      const edge = detectPaneDropEdge(target.relX, target.relY, ['left', 'right', 'top', 'bottom']);
      if (edge === 'center') {
        return {
          action: 'replace',
          label: `替换为「${channel.name}」`,
          targetSlotIndex: target.slotIndex,
          previewEdge: 'center',
        };
      }
      const { direction, side, edgeLabel } = edgeToSplit(edge);
      // Protect slot 1 if it's targeted by an active cast session (even when currently empty) -> lossless upgrade to custom.
      if (protectedCastSlot === 1) {
        const tree = getEffectiveCustomTree(settings, ctx.stageDockOrder);
        const targetLeaf = findCustomLeafBySlot(tree, target.slotIndex);
        if (!targetLeaf || !hasFreeAllocationSlot(settings, ctx)) {
          return { action: 'blocked', label: '无法继续拆分', reason: 'max-slots' };
        }
        const check = canSplitCustomLeaf(tree, targetLeaf.id, direction, ctx.containerSize);
        if (!check.ok) {
          return { action: 'blocked', label: check.reason, reason: 'cannot-split', previewEdge: edge, targetSlotIndex: target.slotIndex };
        }
        return {
          action: 'split-custom',
          label: `在${edgeLabel}新增分屏（保留投屏）`,
          targetSlotIndex: target.slotIndex,
          previewEdge: edge,
          nextLayout: 'custom',
          direction,
          side,
        };
      }
      const nextLayout: LayoutMode = direction === 'horizontal' ? '1x2' : '2x1';
      return {
        action: 'split-dual',
        label: direction === 'horizontal' ? `在${edgeLabel}分屏（左右双屏）` : `在${edgeLabel}分屏（上下双屏）`,
        targetSlotIndex: target.slotIndex,
        previewEdge: edge,
        nextLayout,
        direction,
        side,
      };
    }

    if (settings.layout === 'stage') {
      const mainSlot = resolveStageMainSlotIndex(settings);
      if (target.slotIndex === mainSlot) {
        return {
          action: 'replace',
          label: `替换主屏为「${channel.name}」`,
          targetSlotIndex: target.slotIndex,
          previewEdge: 'center',
        };
      }
      const edge = detectPaneDropEdge(target.relX, target.relY, ['left', 'right']);
      if (edge === 'left' || edge === 'right') {
        const dockOrder = resolveStageDockOrder(settings, ctx.stageDockOrder);
        if (dockOrder.length >= MAX_STAGE_DOCK_SLOTS || !hasFreeAllocationSlot(settings, ctx)) {
          return {
            action: 'blocked',
            label: `已达 ${MAX_DESKTOP_PANE_SLOTS} 画面上限，无法继续添加`,
            reason: 'max-slots',
            previewEdge: edge,
            targetSlotIndex: target.slotIndex,
          };
        }
        return {
          action: 'stage-insert',
          label: edge === 'left' ? '在左侧插入副屏（静音）' : '在右侧插入副屏（静音）',
          targetSlotIndex: target.slotIndex,
          previewEdge: edge,
          side: edge === 'left' ? 'before' : 'after',
        };
      }
      return {
        action: 'replace',
        label: `替换此副屏为「${channel.name}」`,
        targetSlotIndex: target.slotIndex,
        previewEdge: 'center',
      };
    }

    // Multi-pane fixed (1x2, 2x1, 1+2, 2x2) or custom
    const edge = detectPaneDropEdge(target.relX, target.relY, ['left', 'right', 'top', 'bottom']);
    if (edge === 'center') {
      return {
        action: 'replace',
        label: `替换为「${channel.name}」`,
        targetSlotIndex: target.slotIndex,
        previewEdge: 'center',
      };
    }
    const { direction, side, edgeLabel } = edgeToSplit(edge);
    const tree = getEffectiveCustomTree(settings, ctx.stageDockOrder);
    const targetLeaf = findCustomLeafBySlot(tree, target.slotIndex);
    if (!targetLeaf) {
      return { action: 'blocked', label: '无法定位目标分屏', reason: 'missing-leaf' };
    }
    if (!hasFreeAllocationSlot(settings, ctx)) {
      return {
        action: 'blocked',
        label: `已达 ${MAX_DESKTOP_PANE_SLOTS} 画面上限，无法继续拆分`,
        reason: 'max-slots',
        previewEdge: edge,
        targetSlotIndex: target.slotIndex,
      };
    }
    const check = canSplitCustomLeaf(tree, targetLeaf.id, direction, ctx.containerSize);
    if (!check.ok) {
      return {
        action: 'blocked',
        label: check.reason,
        reason: 'cannot-split',
        previewEdge: edge,
        targetSlotIndex: target.slotIndex,
      };
    }
    return {
      action: 'split-custom',
      label: settings.layout === 'custom'
        ? `在${edgeLabel}拆分新画面`
        : `在${edgeLabel}拆分（转为自定义布局）`,
      targetSlotIndex: target.slotIndex,
      previewEdge: edge,
      nextLayout: 'custom',
      direction,
      side,
    };
  }

  // Internal pane drag
  if (ctx.maximizedSlotIndex !== null && ctx.maximizedSlotIndex !== undefined) {
    return { action: 'blocked', label: '放大模式下暂不支持调整布局', reason: 'maximized' };
  }
  if (!isSlotVisible(settings, drag.slotIndex, ctx.stageDockOrder)) {
    return { action: 'blocked', label: '源画面已不在当前布局', reason: 'missing-source' };
  }

  if (target.kind === 'stage-append') {
    if (settings.layout !== 'stage') {
      return { action: 'blocked', label: '当前布局不支持', reason: 'not-stage' };
    }
    const mainSlot = resolveStageMainSlotIndex(settings);
    if (drag.slotIndex === mainSlot) {
      return { action: 'blocked', label: '主屏不能移动到副屏末尾', reason: 'main-to-tail' };
    }
    return {
      action: 'stage-reorder',
      label: '移到副屏末尾',
      previewEdge: 'right',
    };
  }

  if (!isSlotVisible(settings, target.slotIndex, ctx.stageDockOrder)) {
    return { action: 'blocked', label: '目标画面不可见', reason: 'hidden-target' };
  }
  if (target.slotIndex === drag.slotIndex) {
    return { action: 'blocked', label: '', reason: 'self' };
  }

  if (settings.layout === 'stage') {
    const mainSlot = resolveStageMainSlotIndex(settings);
    const isSourceDock = drag.slotIndex !== mainSlot;
    const isTargetDock = target.slotIndex !== mainSlot;
    if (isSourceDock && isTargetDock) {
      const edge = detectPaneDropEdge(target.relX, target.relY, ['left', 'right']);
      if (edge === 'left' || edge === 'right') {
        return {
          action: 'stage-reorder',
          label: edge === 'left' ? '移到此副屏左侧' : '移到此副屏右侧',
          targetSlotIndex: target.slotIndex,
          previewEdge: edge,
          side: edge === 'left' ? 'before' : 'after',
        };
      }
      return {
        action: 'stage-reorder',
        label: '调整副屏顺序（零重载）',
        targetSlotIndex: target.slotIndex,
        previewEdge: 'right',
        side: 'after',
      };
    }
    return {
      action: 'swap',
      label: '与主屏切换（零重载）',
      targetSlotIndex: target.slotIndex,
      previewEdge: 'center',
    };
  }

  if (settings.layout === 'custom') {
    const edge = detectPaneDropEdge(target.relX, target.relY, ['left', 'right', 'top', 'bottom']);
    if (edge === 'center') {
      return {
        action: 'swap',
        label: '互换位置（零重载）',
        targetSlotIndex: target.slotIndex,
        previewEdge: 'center',
      };
    }
    const { direction, side, edgeLabel } = edgeToSplit(edge);
    const tree = getEffectiveCustomTree(settings, ctx.stageDockOrder);
    const targetLeaf = findCustomLeafBySlot(tree, target.slotIndex);
    if (!targetLeaf) {
      return { action: 'blocked', label: '目标分屏不存在', reason: 'missing-leaf' };
    }
    const dryRun = moveCustomLeaf(tree, drag.slotIndex, targetLeaf.id, direction, side, {
      containerSize: ctx.containerSize,
    });
    if (!dryRun.ok) {
      return {
        action: 'blocked',
        label: dryRun.reason,
        reason: 'cannot-move',
        previewEdge: edge,
        targetSlotIndex: target.slotIndex,
      };
    }
    return {
      action: 'move-custom',
      label: `停靠到此画面${edgeLabel}（零重载）`,
      targetSlotIndex: target.slotIndex,
      previewEdge: edge,
      direction,
      side,
    };
  }

  return {
    action: 'swap',
    label: '互换位置',
    targetSlotIndex: target.slotIndex,
    previewEdge: 'center',
  };
}

/**
 * Atomically commit a drag-and-drop operation using the exact same decision rules as preview.
 */
export function commitDropPlan(
  ctx: DropContext,
  drag: ActiveDragPayload,
  target: DropTarget
): CommitDropResult {
  const plan = resolveDropPlan(ctx, drag, target);
  const { settings } = ctx;
  const noop: CommitDropResult = {
    ok: false,
    plan,
    settings,
    removedSlots: [],
    reboundSlots: [],
    addedSlots: [],
    layoutChanged: false,
  };

  if (plan.action === 'blocked') return noop;

  if (plan.action === 'focus-existing' && plan.targetSlotIndex !== undefined) {
    return {
      ok: true,
      plan,
      settings,
      nextActiveSlot: plan.targetSlotIndex,
      focusSlotIndex: plan.targetSlotIndex,
      scrollToStageSlot: settings.layout === 'stage' && plan.targetSlotIndex !== resolveStageMainSlotIndex(settings)
        ? plan.targetSlotIndex
        : undefined,
      removedSlots: [],
      reboundSlots: [],
      addedSlots: [],
      layoutChanged: false,
    };
  }

  const protectedCastSlot = ctx.castActive ? (ctx.castTargetSlotIndex ?? null) : null;

  if (drag.kind === 'channel') {
    const channel = resolveDraggedChannel(ctx, drag);
    if (!channel) return noop;

    if (plan.action === 'replace' && plan.targetSlotIndex !== undefined) {
      const slot = plan.targetSlotIndex;
      const panes = settings.panes.map((p) =>
        p.slotIndex === slot
          ? {
              ...p,
              channelId: channel.id,
              url: channel.url,
              platform: channel.platform,
              title: channel.name,
              preferredQualityId: undefined,
              preferredLineId: undefined,
            }
          : p
      );
      return {
        ok: true,
        plan,
        settings: { ...settings, panes },
        nextActiveSlot: slot,
        removedSlots: [],
        reboundSlots: [slot],
        addedSlots: [],
        layoutChanged: false,
      };
    }

    if (plan.action === 'split-dual' && plan.nextLayout && plan.side) {
      // Keep original room strictly in slot 0 (zero reload), put dragged room into clean slot 1.
      const nextPanes = settings.panes.map((p) =>
        p.slotIndex === 1
          ? {
              ...createEmptyPane(1, true),
              channelId: channel.id,
              url: channel.url,
              platform: channel.platform,
              title: channel.name,
              muted: true,
            }
          : p
      );
      const dualSplitReversed = plan.side === 'before' ? true : undefined;
      return {
        ok: true,
        plan,
        settings: {
          ...settings,
          layout: plan.nextLayout,
          panes: nextPanes,
          dualSplitReversed,
          customLayout: undefined,
          splitRatios: { col: 50, row: 50 },
          layoutRevision: bumpLayoutRevision(settings),
        },
        nextActiveSlot: 1,
        removedSlots: [],
        reboundSlots: [1],
        addedSlots: [1],
        layoutChanged: true,
      };
    }

    if (plan.action === 'split-custom' && plan.targetSlotIndex !== undefined && plan.direction && plan.side) {
      const tree = getEffectiveCustomTree(settings, ctx.stageDockOrder);
      const targetLeaf = findCustomLeafBySlot(tree, plan.targetSlotIndex);
      if (!targetLeaf) return noop;
      const alloc = allocatePaneSlot(settings, {
        protectedCastSlotIndex: protectedCastSlot,
        stageDockOrderOverride: ctx.stageDockOrder,
        muted: true,
      });
      if (!alloc) return noop;
      const splitRes = splitCustomLeaf(tree, targetLeaf.id, alloc.slotIndex, plan.direction, plan.side, {
        containerSize: ctx.containerSize,
      });
      if (!splitRes.ok) {
        return { ...noop, plan: { action: 'blocked', label: splitRes.reason, reason: 'cannot-split' } };
      }
      const nextPanes = alloc.panes.map((p) =>
        p.slotIndex === alloc.slotIndex
          ? {
              ...createEmptyPane(alloc.slotIndex, true),
              channelId: channel.id,
              url: channel.url,
              platform: channel.platform,
              title: channel.name,
              muted: true,
            }
          : p
      );
      return {
        ok: true,
        plan,
        settings: {
          ...settings,
          layout: 'custom',
          panes: nextPanes,
          dualSplitReversed: undefined,
          customLayout: splitRes.tree,
          layoutRevision: bumpLayoutRevision(settings),
        },
        nextActiveSlot: alloc.slotIndex,
        removedSlots: [],
        reboundSlots: alloc.reusedOccupied ? [alloc.slotIndex] : [],
        addedSlots: [alloc.slotIndex],
        layoutChanged: true,
      };
    }

    if (plan.action === 'stage-append' || plan.action === 'stage-insert') {
      const pos =
        plan.action === 'stage-append' || plan.targetSlotIndex === undefined
          ? ({ kind: 'append' } as const)
          : ({ kind: plan.side ?? 'after', targetSlot: plan.targetSlotIndex } as const);
      const res = addStageDockChannelInSettings(settings, channel, pos, {
        protectedCastSlotIndex: protectedCastSlot,
        stageDockOrderOverride: ctx.stageDockOrder,
      });
      if (!res.ok) {
        return { ...noop, plan: { action: 'blocked', label: res.reason, reason: 'cannot-add-dock' } };
      }
      return {
        ok: true,
        plan,
        settings: res.settings,
        nextActiveSlot: res.slotIndex,
        scrollToStageSlot: res.slotIndex,
        removedSlots: [],
        reboundSlots: [],
        addedSlots: [res.slotIndex],
        layoutChanged: true,
      };
    }

    return noop;
  }

  // Internal pane drag commit
  if (plan.action === 'stage-reorder') {
    const res = reorderStageDockInSettings(
      settings,
      drag.slotIndex,
      plan.targetSlotIndex ?? 'tail',
      plan.side ?? 'after',
      ctx.stageDockOrder
    );
    if (!res.moved) return noop;
    return {
      ok: true,
      plan,
      settings: res.settings,
      nextActiveSlot: drag.slotIndex,
      scrollToStageSlot: drag.slotIndex,
      removedSlots: [],
      reboundSlots: [],
      addedSlots: [],
      layoutChanged: true,
    };
  }

  if (plan.action === 'move-custom' && plan.targetSlotIndex !== undefined && plan.direction && plan.side) {
    const tree = getEffectiveCustomTree(settings, ctx.stageDockOrder);
    const targetLeaf = findCustomLeafBySlot(tree, plan.targetSlotIndex);
    if (!targetLeaf) return noop;
    const res = moveCustomLeaf(tree, drag.slotIndex, targetLeaf.id, plan.direction, plan.side, {
      containerSize: ctx.containerSize,
    });
    if (!res.ok) {
      return { ...noop, plan: { action: 'blocked', label: res.reason, reason: 'cannot-move' } };
    }
    return {
      ok: true,
      plan,
      settings: {
        ...settings,
        customLayout: res.tree,
        layoutRevision: bumpLayoutRevision(settings),
      },
      nextActiveSlot: drag.slotIndex,
      removedSlots: [],
      reboundSlots: [],
      addedSlots: [],
      layoutChanged: true,
    };
  }

  if (plan.action === 'swap' && plan.targetSlotIndex !== undefined) {
    if (settings.layout === 'stage') {
      const mainSlot = resolveStageMainSlotIndex(settings);
      const dockSlot = drag.slotIndex === mainSlot ? plan.targetSlotIndex : drag.slotIndex;
      const promo = promoteStageMainInSettings(settings, dockSlot);
      if (!promo.promoted) return noop;
      return {
        ok: true,
        plan,
        settings: promo.settings,
        nextActiveSlot: dockSlot,
        removedSlots: [],
        reboundSlots: [],
        addedSlots: [],
        layoutChanged: true,
      };
    }

    if (settings.layout === 'custom') {
      const tree = getEffectiveCustomTree(settings, ctx.stageDockOrder);
      const swapped = swapCustomLeaves(tree, drag.slotIndex, plan.targetSlotIndex);
      if (swapped === tree) return noop;
      return {
        ok: true,
        plan,
        settings: {
          ...settings,
          customLayout: swapped,
          layoutRevision: bumpLayoutRevision(settings),
        },
        nextActiveSlot: drag.slotIndex,
        removedSlots: [],
        reboundSlots: [],
        addedSlots: [],
        layoutChanged: true,
      };
    }

    // Fixed layouts: physical swap (legacy behavior preserved)
    const a = settings.panes[drag.slotIndex];
    const b = settings.panes[plan.targetSlotIndex];
    if (!a || !b) return noop;
    const nextPanes = settings.panes.map((p) => {
      if (p.slotIndex === drag.slotIndex) return { ...b, slotIndex: drag.slotIndex };
      if (p.slotIndex === plan.targetSlotIndex) return { ...a, slotIndex: plan.targetSlotIndex };
      return p;
    });
    let nextSolo = settings.soloSlotIndex;
    if (nextSolo === drag.slotIndex) nextSolo = plan.targetSlotIndex;
    else if (nextSolo === plan.targetSlotIndex) nextSolo = drag.slotIndex;
    return {
      ok: true,
      plan,
      settings: { ...settings, panes: nextPanes, soloSlotIndex: nextSolo },
      nextActiveSlot: plan.targetSlotIndex,
      removedSlots: [],
      reboundSlots: [drag.slotIndex, plan.targetSlotIndex],
      addedSlots: [],
      layoutChanged: false,
    };
  }

  return noop;
}

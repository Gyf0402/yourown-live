import {
  MAX_CUSTOM_DEPTH,
  MAX_CUSTOM_LEAVES,
  MAX_CUSTOM_NODES,
  MAX_DESKTOP_PANE_SLOTS,
} from './pane-limits';
import type {
  CustomLayoutLeafNode,
  CustomLayoutNode,
  CustomLayoutSplitNode,
  CustomLayoutTemplateId,
  CustomSplitDirection,
  LayoutMode,
  SplitRatios,
} from './types';

export { MAX_CUSTOM_DEPTH, MAX_CUSTOM_LEAVES, MAX_CUSTOM_NODES };
export const CUSTOM_SPLIT_GAP_PX = 8;
export const CUSTOM_MIN_LEAF_WIDTH = 180;
export const CUSTOM_MIN_LEAF_HEIGHT = 120;
const MIN_RATIO_FALLBACK = 0.05;
const MAX_RATIO_FALLBACK = 0.95;
const MAX_NODE_ID_LENGTH = 80;

export interface CustomContainerSize {
  width: number;
  height: number;
}

/** Represents `pct * containerDimension + px` with zero cumulative floating-point drift. */
export interface LinearCoord {
  pct: number;
  px: number;
}

export interface CustomLeafGeometry {
  nodeId: string;
  slotIndex: number;
  left: LinearCoord;
  top: LinearCoord;
  width: LinearCoord;
  height: LinearCoord;
}

export interface CustomDividerGeometry {
  splitId: string;
  direction: CustomSplitDirection;
  ratio: number;
  effectiveRatio: number;
  minRatio: number;
  maxRatio: number;
  left: LinearCoord;
  top: LinearCoord;
  width: LinearCoord;
  height: LinearCoord;
  /** Parent split box in CSS pixels when containerSize is available (for live drag calculation). */
  parentStartPx: number;
  parentSpanPx: number;
  availableSpanPx: number;
}

export interface CustomLayoutGeometry {
  leaves: CustomLeafGeometry[];
  dividers: CustomDividerGeometry[];
}

export interface CustomTemplateMeta {
  id: CustomLayoutTemplateId;
  label: string;
  leafCount: number;
  description: string;
}

export const CUSTOM_LAYOUT_TEMPLATES: ReadonlyArray<CustomTemplateMeta> = [
  { id: 'top-1-bottom-2', label: '上1下2', leafCount: 3, description: '上方主屏 + 下方双屏' },
  { id: 'top-2-bottom-1', label: '上2下1', leafCount: 3, description: '上方双屏 + 下方主屏' },
  { id: 'left-1-right-2', label: '左1右2', leafCount: 3, description: '左侧主屏 + 右侧双屏' },
  { id: 'left-2-right-1', label: '左2右1', leafCount: 3, description: '左侧双屏 + 右侧主屏' },
  { id: 'grid-2x2', label: '2×2', leafCount: 4, description: '四宫格均分' },
  { id: 'cols-3', label: '1×3', leafCount: 3, description: '三列并排' },
  { id: 'grid-2x3', label: '2×3', leafCount: 6, description: '六宫格均分' },
  { id: 'grid-3x3', label: '3×3', leafCount: 9, description: '九宫格均分' },
];

export const CUSTOM_TEMPLATE_LEAF_COUNTS: Record<CustomLayoutTemplateId, number> = {
  'top-1-bottom-2': 3,
  'top-2-bottom-1': 3,
  'left-1-right-2': 3,
  'left-2-right-1': 3,
  'grid-2x2': 4,
  'cols-3': 3,
  'grid-2x3': 6,
  'grid-3x3': 9,
};

function clampStageRowRatioLocal(ratio: unknown): number {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return 74;
  return Math.max(45, Math.min(85, ratio));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function roundRatio(ratio: number): number {
  return Math.round(ratio * 10000) / 10000;
}

function clampRawRatio(ratio: number): number {
  return Math.max(MIN_RATIO_FALLBACK, Math.min(MAX_RATIO_FALLBACK, roundRatio(ratio)));
}

function createIdFactory(existing?: CustomLayoutNode | null): (prefix: string) => string {
  const used = new Set<string>();
  if (existing) {
    const stack: CustomLayoutNode[] = [existing];
    while (stack.length > 0) {
      const node = stack.pop()!;
      used.add(node.id);
      if (node.type === 'split') {
        stack.push(node.first, node.second);
      }
    }
  }
  let seq = 1;
  return (prefix: string) => {
    let candidate = `${prefix}-${seq++}`;
    while (used.has(candidate)) {
      candidate = `${prefix}-${seq++}`;
    }
    used.add(candidate);
    return candidate;
  };
}

/**
 * Validate and deep-clone an untrusted BSP tree with strict recursion/size budgets
 * and cycle/DAG detection. Safe to invoke on persisted JSON and IPC payloads.
 */
export function sanitizeCustomLayout(
  raw: unknown,
  maxSlots = MAX_DESKTOP_PANE_SLOTS
): CustomLayoutNode | null {
  const safeMaxSlots =
    Number.isInteger(maxSlots) && maxSlots > 0
      ? Math.min(MAX_DESKTOP_PANE_SLOTS, maxSlots)
      : MAX_DESKTOP_PANE_SLOTS;
  const seenObjects = new WeakSet<object>();
  const seenIds = new Set<string>();
  const seenSlots = new Set<number>();
  let nodeCount = 0;
  let leafCount = 0;

  const visit = (value: unknown, depth: number): CustomLayoutNode | null => {
    if (depth > MAX_CUSTOM_DEPTH || !isPlainRecord(value)) return null;
    if (seenObjects.has(value)) return null;
    seenObjects.add(value);

    nodeCount += 1;
    if (nodeCount > MAX_CUSTOM_NODES) return null;

    const rawId = value.id;
    if (typeof rawId !== 'string') return null;
    const id = rawId.trim();
    if (!id || id.length > MAX_NODE_ID_LENGTH || seenIds.has(id)) return null;
    seenIds.add(id);

    if (value.type === 'leaf') {
      const slotIndex = value.slotIndex;
      if (
        typeof slotIndex !== 'number' ||
        !Number.isInteger(slotIndex) ||
        slotIndex < 0 ||
        slotIndex >= safeMaxSlots ||
        seenSlots.has(slotIndex)
      ) {
        return null;
      }
      leafCount += 1;
      if (leafCount > MAX_CUSTOM_LEAVES) return null;
      seenSlots.add(slotIndex);
      return { type: 'leaf', id, slotIndex };
    }

    if (value.type === 'split') {
      const direction = value.direction;
      if (direction !== 'horizontal' && direction !== 'vertical') return null;
      const ratio = value.ratio;
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
        return null;
      }
      const roundedRatio = roundRatio(ratio);
      if (roundedRatio <= 0 || roundedRatio >= 1) {
        return null;
      }
      const first = visit(value.first, depth + 1);
      if (!first) return null;
      const second = visit(value.second, depth + 1);
      if (!second) return null;
      return {
        type: 'split',
        id,
        direction,
        ratio: roundedRatio,
        first,
        second,
      };
    }

    return null;
  };

  return visit(raw, 0);
}

export function getCustomLayoutSlots(tree: CustomLayoutNode): number[] {
  const result: number[] = [];
  const visit = (node: CustomLayoutNode) => {
    if (node.type === 'leaf') {
      result.push(node.slotIndex);
      return;
    }
    visit(node.first);
    visit(node.second);
  };
  visit(tree);
  return result;
}

export function countCustomLeaves(tree: CustomLayoutNode): number {
  if (tree.type === 'leaf') return 1;
  return countCustomLeaves(tree.first) + countCustomLeaves(tree.second);
}

export function countCustomNodes(tree: CustomLayoutNode): number {
  if (tree.type === 'leaf') return 1;
  return 1 + countCustomNodes(tree.first) + countCustomNodes(tree.second);
}

export function getMaxCustomLayoutSlot(tree: CustomLayoutNode): number {
  if (tree.type === 'leaf') return tree.slotIndex;
  return Math.max(getMaxCustomLayoutSlot(tree.first), getMaxCustomLayoutSlot(tree.second));
}

export function findCustomLeafBySlot(
  tree: CustomLayoutNode,
  slotIndex: number
): CustomLayoutLeafNode | null {
  if (tree.type === 'leaf') return tree.slotIndex === slotIndex ? tree : null;
  return findCustomLeafBySlot(tree.first, slotIndex) ?? findCustomLeafBySlot(tree.second, slotIndex);
}

export function findCustomLeafById(
  tree: CustomLayoutNode,
  nodeId: string
): CustomLayoutLeafNode | null {
  if (tree.type === 'leaf') return tree.id === nodeId ? tree : null;
  return findCustomLeafById(tree.first, nodeId) ?? findCustomLeafById(tree.second, nodeId);
}

export function findCustomSplitById(
  tree: CustomLayoutNode,
  splitId: string
): CustomLayoutSplitNode | null {
  if (tree.type === 'leaf') return null;
  if (tree.id === splitId) return tree;
  return findCustomSplitById(tree.first, splitId) ?? findCustomSplitById(tree.second, splitId);
}

function getNodeDepth(tree: CustomLayoutNode, targetNodeId: string, depth = 0): number {
  if (tree.id === targetNodeId) return depth;
  if (tree.type === 'leaf') return -1;
  const left = getNodeDepth(tree.first, targetNodeId, depth + 1);
  if (left !== -1) return left;
  return getNodeDepth(tree.second, targetNodeId, depth + 1);
}

export function computeCustomMinSize(
  tree: CustomLayoutNode,
  gapPx = CUSTOM_SPLIT_GAP_PX
): { width: number; height: number } {
  if (tree.type === 'leaf') {
    return { width: CUSTOM_MIN_LEAF_WIDTH, height: CUSTOM_MIN_LEAF_HEIGHT };
  }
  const firstMin = computeCustomMinSize(tree.first, gapPx);
  const secondMin = computeCustomMinSize(tree.second, gapPx);
  if (tree.direction === 'horizontal') {
    return {
      width: firstMin.width + secondMin.width + gapPx,
      height: Math.max(firstMin.height, secondMin.height),
    };
  }
  return {
    width: Math.max(firstMin.width, secondMin.width),
    height: firstMin.height + secondMin.height + gapPx,
  };
}

export function computeFeasibleRatioBounds(
  split: CustomLayoutSplitNode,
  parentSpanPx: number | null,
  gapPx = CUSTOM_SPLIT_GAP_PX
): { min: number; max: number; feasible: boolean; effectiveRatio: number } {
  if (parentSpanPx === null || !Number.isFinite(parentSpanPx) || parentSpanPx <= 0) {
    const effectiveRatio = clampRawRatio(split.ratio);
    return { min: MIN_RATIO_FALLBACK, max: MAX_RATIO_FALLBACK, feasible: true, effectiveRatio };
  }

  const firstMin = computeCustomMinSize(split.first, gapPx);
  const secondMin = computeCustomMinSize(split.second, gapPx);
  const minA = split.direction === 'horizontal' ? firstMin.width : firstMin.height;
  const minB = split.direction === 'horizontal' ? secondMin.width : secondMin.height;
  const available = Math.max(0, parentSpanPx - gapPx);

  if (available <= 0 || minA + minB > available) {
    const total = minA + minB;
    const proportional = total > 0 ? roundRatio(minA / total) : 0.5;
    return { min: proportional, max: proportional, feasible: false, effectiveRatio: proportional };
  }

  const min = roundRatio(minA / available);
  const max = roundRatio(1 - minB / available);
  const effectiveRatio = Math.max(min, Math.min(max, roundRatio(split.ratio)));
  return { min, max, feasible: true, effectiveRatio };
}

function rebalanceCustomRatiosInternal(
  node: CustomLayoutNode,
  size: CustomContainerSize | null | undefined,
  gapPx = CUSTOM_SPLIT_GAP_PX
): CustomLayoutNode {
  if (node.type === 'leaf' || !size || size.width <= 0 || size.height <= 0) return node;
  const span = node.direction === 'horizontal' ? size.width : size.height;
  const bounds = computeFeasibleRatioBounds(node, span, gapPx);
  const avail = Math.max(0, span - gapPx);
  const firstSpan = avail * bounds.effectiveRatio;
  const secondSpan = Math.max(0, avail - firstSpan);
  const firstSize: CustomContainerSize =
    node.direction === 'horizontal'
      ? { width: firstSpan, height: size.height }
      : { width: size.width, height: firstSpan };
  const secondSize: CustomContainerSize =
    node.direction === 'horizontal'
      ? { width: secondSpan, height: size.height }
      : { width: size.width, height: secondSpan };
  const first = rebalanceCustomRatiosInternal(node.first, firstSize, gapPx);
  const second = rebalanceCustomRatiosInternal(node.second, secondSize, gapPx);
  if (first === node.first && second === node.second && bounds.effectiveRatio === node.ratio) {
    return node;
  }
  return { ...node, ratio: bounds.effectiveRatio, first, second };
}

export function canSplitCustomLeaf(
  tree: CustomLayoutNode,
  targetNodeId: string,
  direction: CustomSplitDirection,
  containerSize?: CustomContainerSize | null,
  gapPx = CUSTOM_SPLIT_GAP_PX
): { ok: true } | { ok: false; reason: string } {
  const leaf = findCustomLeafById(tree, targetNodeId);
  if (!leaf) return { ok: false, reason: '目标分屏不存在' };
  if (countCustomLeaves(tree) >= MAX_CUSTOM_LEAVES) {
    return { ok: false, reason: `已达 ${MAX_CUSTOM_LEAVES} 个分屏上限，无法继续拆分` };
  }
  if (countCustomNodes(tree) + 2 > MAX_CUSTOM_NODES) {
    return { ok: false, reason: '分屏结构已达上限，无法继续拆分' };
  }
  const depth = getNodeDepth(tree, targetNodeId);
  if (depth < 0 || depth + 1 > MAX_CUSTOM_DEPTH) {
    return { ok: false, reason: '分屏嵌套层级已达上限，无法继续拆分' };
  }

  if (containerSize && Number.isFinite(containerSize.width) && Number.isFinite(containerSize.height) &&
      containerSize.width > 0 && containerSize.height > 0) {
    const hypothetical = splitLeafUnchecked(tree, targetNodeId, 99, direction, 'after', () => 'probe');
    const minSize = computeCustomMinSize(hypothetical, gapPx);
    if (minSize.width > containerSize.width || minSize.height > containerSize.height) {
      return { ok: false, reason: '当前窗口空间不足，无法继续拆分' };
    }
  }

  return { ok: true };
}

export function formatLinearCoord(coord: LinearCoord): string {
  const pct = (coord.pct * 100).toFixed(4);
  if (Math.abs(coord.px) < 0.005) {
    return coord.pct === 0 ? '0px' : `${pct}%`;
  }
  if (coord.pct === 0) {
    return `${coord.px.toFixed(2)}px`;
  }
  const sign = coord.px >= 0 ? '+' : '-';
  return `calc(${pct}% ${sign} ${Math.abs(coord.px).toFixed(2)}px)`;
}

export function computeCustomLayoutGeometry(
  tree: CustomLayoutNode,
  containerSize?: CustomContainerSize | null,
  gapPx = CUSTOM_SPLIT_GAP_PX
): CustomLayoutGeometry {
  const leaves: CustomLeafGeometry[] = [];
  const dividers: CustomDividerGeometry[] = [];
  const hasSize = Boolean(
    containerSize &&
      Number.isFinite(containerSize.width) &&
      Number.isFinite(containerSize.height) &&
      containerSize.width > 0 &&
      containerSize.height > 0
  );

  const visit = (
    node: CustomLayoutNode,
    left: LinearCoord,
    top: LinearCoord,
    width: LinearCoord,
    height: LinearCoord,
    pxBox: { left: number; top: number; width: number; height: number } | null
  ) => {
    if (node.type === 'leaf') {
      leaves.push({ nodeId: node.id, slotIndex: node.slotIndex, left, top, width, height });
      return;
    }

    const parentSpanPx = pxBox
      ? node.direction === 'horizontal'
        ? pxBox.width
        : pxBox.height
      : null;
    const bounds = computeFeasibleRatioBounds(node, parentSpanPx, gapPx);
    const r = bounds.effectiveRatio;
    const availPx = parentSpanPx !== null ? Math.max(0, parentSpanPx - gapPx) : 0;

    if (node.direction === 'horizontal') {
      const firstW: LinearCoord = { pct: width.pct * r, px: (width.px - gapPx) * r };
      const secondLeft: LinearCoord = { pct: left.pct + firstW.pct, px: left.px + firstW.px + gapPx };
      const secondW: LinearCoord = { pct: width.pct * (1 - r), px: (width.px - gapPx) * (1 - r) };
      const divLeft: LinearCoord = { pct: left.pct + firstW.pct, px: left.px + firstW.px };

      const firstPxW = pxBox ? availPx * r : 0;
      const secondPxW = pxBox ? Math.max(0, availPx - firstPxW) : 0;

      dividers.push({
        splitId: node.id,
        direction: node.direction,
        ratio: node.ratio,
        effectiveRatio: r,
        minRatio: bounds.min,
        maxRatio: bounds.max,
        left: divLeft,
        top,
        width: { pct: 0, px: gapPx },
        height,
        parentStartPx: pxBox ? pxBox.left : 0,
        parentSpanPx: parentSpanPx ?? 0,
        availableSpanPx: availPx,
      });

      visit(
        node.first,
        left,
        top,
        firstW,
        height,
        pxBox ? { left: pxBox.left, top: pxBox.top, width: firstPxW, height: pxBox.height } : null
      );
      visit(
        node.second,
        secondLeft,
        top,
        secondW,
        height,
        pxBox
          ? { left: pxBox.left + firstPxW + gapPx, top: pxBox.top, width: secondPxW, height: pxBox.height }
          : null
      );
    } else {
      const firstH: LinearCoord = { pct: height.pct * r, px: (height.px - gapPx) * r };
      const secondTop: LinearCoord = { pct: top.pct + firstH.pct, px: top.px + firstH.px + gapPx };
      const secondH: LinearCoord = { pct: height.pct * (1 - r), px: (height.px - gapPx) * (1 - r) };
      const divTop: LinearCoord = { pct: top.pct + firstH.pct, px: top.px + firstH.px };

      const firstPxH = pxBox ? availPx * r : 0;
      const secondPxH = pxBox ? Math.max(0, availPx - firstPxH) : 0;

      dividers.push({
        splitId: node.id,
        direction: node.direction,
        ratio: node.ratio,
        effectiveRatio: r,
        minRatio: bounds.min,
        maxRatio: bounds.max,
        left,
        top: divTop,
        width,
        height: { pct: 0, px: gapPx },
        parentStartPx: pxBox ? pxBox.top : 0,
        parentSpanPx: parentSpanPx ?? 0,
        availableSpanPx: availPx,
      });

      visit(
        node.first,
        left,
        top,
        width,
        firstH,
        pxBox ? { left: pxBox.left, top: pxBox.top, width: pxBox.width, height: firstPxH } : null
      );
      visit(
        node.second,
        left,
        secondTop,
        width,
        secondH,
        pxBox
          ? { left: pxBox.left, top: pxBox.top + firstPxH + gapPx, width: pxBox.width, height: secondPxH }
          : null
      );
    }
  };

  visit(
    tree,
    { pct: 0, px: 0 },
    { pct: 0, px: 0 },
    { pct: 1, px: 0 },
    { pct: 1, px: 0 },
    hasSize ? { left: 0, top: 0, width: containerSize!.width, height: containerSize!.height } : null
  );

  return { leaves, dividers };
}

function splitLeafUnchecked(
  node: CustomLayoutNode,
  targetNodeId: string,
  newSlotIndex: number,
  direction: CustomSplitDirection,
  side: 'before' | 'after',
  makeId: (prefix: string) => string
): CustomLayoutNode {
  if (node.type === 'leaf') {
    if (node.id !== targetNodeId) return node;
    const newLeaf: CustomLayoutLeafNode = { type: 'leaf', id: makeId('leaf'), slotIndex: newSlotIndex };
    return {
      type: 'split',
      id: makeId('split'),
      direction,
      ratio: 0.5,
      first: side === 'before' ? newLeaf : node,
      second: side === 'before' ? node : newLeaf,
    };
  }
  const first = splitLeafUnchecked(node.first, targetNodeId, newSlotIndex, direction, side, makeId);
  if (first !== node.first) return { ...node, first };
  const second = splitLeafUnchecked(node.second, targetNodeId, newSlotIndex, direction, side, makeId);
  if (second !== node.second) return { ...node, second };
  return node;
}

export function splitCustomLeaf(
  tree: CustomLayoutNode,
  targetNodeId: string,
  newSlotIndex: number,
  direction: CustomSplitDirection,
  side: 'before' | 'after',
  options?: { containerSize?: CustomContainerSize | null; gapPx?: number }
): { ok: true; tree: CustomLayoutNode } | { ok: false; reason: string; tree: CustomLayoutNode } {
  const existingSlots = new Set(getCustomLayoutSlots(tree));
  if (existingSlots.has(newSlotIndex)) {
    return { ok: false, reason: '目标槽位已在当前布局中显示', tree };
  }
  const check = canSplitCustomLeaf(tree, targetNodeId, direction, options?.containerSize, options?.gapPx);
  if (!check.ok) {
    return { ok: false, reason: check.reason, tree };
  }
  const makeId = createIdFactory(tree);
  const nextRaw = splitLeafUnchecked(tree, targetNodeId, newSlotIndex, direction, side, makeId);
  const nextTree = rebalanceCustomRatiosInternal(nextRaw, options?.containerSize, options?.gapPx);
  return { ok: true, tree: nextTree };
}

export function removeCustomLeaf(tree: CustomLayoutNode, targetNodeId: string): CustomLayoutNode | null {
  if (tree.type === 'leaf') {
    return tree.id === targetNodeId ? null : tree;
  }
  if (tree.first.type === 'leaf' && tree.first.id === targetNodeId) {
    return tree.second;
  }
  if (tree.second.type === 'leaf' && tree.second.id === targetNodeId) {
    return tree.first;
  }
  const nextFirst = removeCustomLeaf(tree.first, targetNodeId);
  if (nextFirst !== tree.first) {
    return nextFirst ? { ...tree, first: nextFirst } : tree.second;
  }
  const nextSecond = removeCustomLeaf(tree.second, targetNodeId);
  if (nextSecond !== tree.second) {
    return nextSecond ? { ...tree, second: nextSecond } : tree.first;
  }
  return tree;
}

export function swapCustomLeaves(
  tree: CustomLayoutNode,
  slotA: number,
  slotB: number
): CustomLayoutNode {
  if (slotA === slotB) return tree;
  if (!findCustomLeafBySlot(tree, slotA) || !findCustomLeafBySlot(tree, slotB)) return tree;
  const mapNode = (node: CustomLayoutNode): CustomLayoutNode => {
    if (node.type === 'leaf') {
      if (node.slotIndex === slotA) return { ...node, slotIndex: slotB };
      if (node.slotIndex === slotB) return { ...node, slotIndex: slotA };
      return node;
    }
    const first = mapNode(node.first);
    const second = mapNode(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  return mapNode(tree);
}

/**
 * Move an existing leaf to an edge of another leaf. Always removes & collapses the source leaf
 * first, then resolves `targetNodeId` in the collapsed tree so same-parent moves stay valid.
 */
export function moveCustomLeaf(
  tree: CustomLayoutNode,
  sourceSlotIndex: number,
  targetNodeId: string,
  direction: CustomSplitDirection,
  side: 'before' | 'after',
  options?: { containerSize?: CustomContainerSize | null; gapPx?: number }
): { ok: true; tree: CustomLayoutNode } | { ok: false; reason: string; tree: CustomLayoutNode } {
  const sourceLeaf = findCustomLeafBySlot(tree, sourceSlotIndex);
  if (!sourceLeaf) return { ok: false, reason: '源分屏不存在', tree };
  if (sourceLeaf.id === targetNodeId) return { ok: false, reason: '已在当前位置', tree };
  if (!findCustomLeafById(tree, targetNodeId)) return { ok: false, reason: '目标分屏不存在', tree };

  const collapsed = removeCustomLeaf(tree, sourceLeaf.id);
  if (!collapsed) return { ok: false, reason: '无法移动最后一个分屏', tree };

  const splitResult = splitCustomLeaf(collapsed, targetNodeId, sourceSlotIndex, direction, side, options);
  if (!splitResult.ok) {
    return { ok: false, reason: splitResult.reason, tree };
  }
  return splitResult;
}

function getSplitAxisSpanWeight(node: CustomLayoutNode, direction: CustomSplitDirection): number {
  if (node.type === 'leaf') return 1;
  if (node.direction === direction) {
    return getSplitAxisSpanWeight(node.first, direction) + getSplitAxisSpanWeight(node.second, direction);
  }
  return Math.max(
    getSplitAxisSpanWeight(node.first, direction),
    getSplitAxisSpanWeight(node.second, direction)
  );
}

export function getDefaultSplitRatio(split: CustomLayoutSplitNode): number {
  const firstWeight = getSplitAxisSpanWeight(split.first, split.direction);
  const secondWeight = getSplitAxisSpanWeight(split.second, split.direction);
  return roundRatio(firstWeight / Math.max(1, firstWeight + secondWeight));
}

export function updateCustomSplitRatio(
  tree: CustomLayoutNode,
  splitId: string,
  nextRatio: number,
  containerSize?: CustomContainerSize | null,
  gapPx = CUSTOM_SPLIT_GAP_PX
): CustomLayoutNode {
  if (!Number.isFinite(nextRatio)) return tree;
  const geom = containerSize && containerSize.width > 0 && containerSize.height > 0
    ? computeCustomLayoutGeometry(tree, containerSize, gapPx)
    : null;
  const div = geom?.dividers.find((d) => d.splitId === splitId);

  const clamped = div
    ? Math.max(div.minRatio, Math.min(div.maxRatio, roundRatio(nextRatio)))
    : clampRawRatio(nextRatio);

  const patch = (node: CustomLayoutNode): CustomLayoutNode => {
    if (node.type === 'leaf') return node;
    if (node.id === splitId) {
      return Math.abs(node.ratio - clamped) < 0.0001 ? node : { ...node, ratio: clamped };
    }
    const first = patch(node.first);
    if (first !== node.first) return { ...node, first };
    const second = patch(node.second);
    if (second !== node.second) return { ...node, second };
    return node;
  };
  return patch(tree);
}

export function resetCustomSplitRatios(
  tree: CustomLayoutNode,
  splitId?: string
): CustomLayoutNode {
  const reset = (node: CustomLayoutNode): CustomLayoutNode => {
    if (node.type === 'leaf') return node;
    if (splitId !== undefined) {
      if (node.id === splitId) {
        const ratio = getDefaultSplitRatio(node);
        return Math.abs(node.ratio - ratio) < 0.0001 ? node : { ...node, ratio };
      }
      const first = reset(node.first);
      if (first !== node.first) return { ...node, first };
      const second = reset(node.second);
      if (second !== node.second) return { ...node, second };
      return node;
    }
    const first = reset(node.first);
    const second = reset(node.second);
    const ratio = getDefaultSplitRatio(node);
    if (first === node.first && second === node.second && Math.abs(node.ratio - ratio) < 0.0001) {
      return node;
    }
    return { ...node, ratio, first, second };
  };
  return reset(tree);
}

function buildBalancedChain(
  items: ReadonlyArray<CustomLayoutNode>,
  direction: CustomSplitDirection,
  makeId: (prefix: string) => string
): CustomLayoutNode {
  if (items.length === 1) return items[0];
  const mid = Math.floor(items.length / 2);
  const first = buildBalancedChain(items.slice(0, mid), direction, makeId);
  const second = buildBalancedChain(items.slice(mid), direction, makeId);
  return {
    type: 'split',
    id: makeId('split'),
    direction,
    ratio: roundRatio(mid / items.length),
    first,
    second,
  };
}

export function createCustomLayoutFromPreset(
  layout: LayoutMode,
  splitRatios?: Partial<SplitRatios>,
  options?: {
    dualSplitReversed?: boolean;
    stageMainSlotIndex?: number;
    stageDockOrder?: ReadonlyArray<number>;
  }
): CustomLayoutNode {
  const makeId = createIdFactory();
  const leaf = (slotIndex: number): CustomLayoutLeafNode => ({
    type: 'leaf',
    id: makeId('leaf'),
    slotIndex,
  });
  const colRatio = Math.max(0.2, Math.min(0.8, (splitRatios?.col ?? (layout === '1+2' ? 64 : 50)) / 100));
  const rowRatio = Math.max(0.2, Math.min(0.8, (splitRatios?.row ?? 50) / 100));
  const rev = Boolean(options?.dualSplitReversed);

  switch (layout) {
    case '1x1':
      return leaf(0);
    case '1x2':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'horizontal',
        ratio: roundRatio(colRatio),
        first: leaf(rev ? 1 : 0),
        second: leaf(rev ? 0 : 1),
      };
    case '2x1':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'vertical',
        ratio: roundRatio(rowRatio),
        first: leaf(rev ? 1 : 0),
        second: leaf(rev ? 0 : 1),
      };
    case '1+2':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'horizontal',
        ratio: roundRatio(colRatio),
        first: leaf(0),
        second: {
          type: 'split',
          id: makeId('split'),
          direction: 'vertical',
          ratio: roundRatio(rowRatio),
          first: leaf(1),
          second: leaf(2),
        },
      };
    case '2x2':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'vertical',
        ratio: roundRatio(rowRatio),
        first: {
          type: 'split',
          id: makeId('split'),
          direction: 'horizontal',
          ratio: roundRatio(colRatio),
          first: leaf(0),
          second: leaf(1),
        },
        second: {
          type: 'split',
          id: makeId('split'),
          direction: 'horizontal',
          ratio: roundRatio(colRatio),
          first: leaf(2),
          second: leaf(3),
        },
      };
    case 'stage': {
      const mainSlot = options?.stageMainSlotIndex ?? 0;
      const dockSlots = (options?.stageDockOrder ?? [1, 2, 3])
        .filter((s) => s !== mainSlot)
        .slice(0, MAX_CUSTOM_LEAVES - 1);
      if (dockSlots.length === 0) return leaf(mainSlot);
      if (dockSlots.length <= 4) {
        const stageRatio = roundRatio(clampStageRowRatioLocal(splitRatios?.row) / 100);
        return {
          type: 'split',
          id: makeId('split'),
          direction: 'vertical',
          ratio: stageRatio,
          first: leaf(mainSlot),
          second: buildBalancedChain(dockSlots.map(leaf), 'horizontal', makeId),
        };
      }
      // For 5..15 docks, wrap the bottom dock area into 2 or 3 balanced rows so leaves stay readable
      // instead of crushing 15 columns into unusable ~70px slivers.
      const rowCount = dockSlots.length <= 8 ? 2 : 3;
      const rowNodes: CustomLayoutNode[] = [];
      let cursor = 0;
      for (let r = 0; r < rowCount; r += 1) {
        const remainingItems = dockSlots.length - cursor;
        const remainingRows = rowCount - r;
        const count = Math.ceil(remainingItems / remainingRows);
        const slice = dockSlots.slice(cursor, cursor + count);
        cursor += count;
        rowNodes.push(buildBalancedChain(slice.map(leaf), 'horizontal', makeId));
      }
      const multiRowMainRatio = rowCount === 2 ? 0.52 : 0.4;
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'vertical',
        ratio: multiRowMainRatio,
        first: leaf(mainSlot),
        second: buildBalancedChain(rowNodes, 'vertical', makeId),
      };
    }
    case 'custom':
      return createCustomTemplateTree('top-1-bottom-2', [0, 1, 2]);
  }
}

export function createCustomTemplateTree(
  templateId: CustomLayoutTemplateId,
  slots: ReadonlyArray<number>
): CustomLayoutNode {
  const makeId = createIdFactory();
  const leaf = (slotIndex: number): CustomLayoutLeafNode => ({
    type: 'leaf',
    id: makeId('leaf'),
    slotIndex,
  });
  const need = CUSTOM_TEMPLATE_LEAF_COUNTS[templateId];
  const s = Array.from({ length: need }, (_, i) => slots[i] ?? i);

  switch (templateId) {
    case 'top-1-bottom-2':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'vertical',
        ratio: 0.6,
        first: leaf(s[0]),
        second: {
          type: 'split',
          id: makeId('split'),
          direction: 'horizontal',
          ratio: 0.5,
          first: leaf(s[1]),
          second: leaf(s[2]),
        },
      };
    case 'top-2-bottom-1':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'vertical',
        ratio: 0.4,
        first: {
          type: 'split',
          id: makeId('split'),
          direction: 'horizontal',
          ratio: 0.5,
          first: leaf(s[0]),
          second: leaf(s[1]),
        },
        second: leaf(s[2]),
      };
    case 'left-1-right-2':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'horizontal',
        ratio: 0.6,
        first: leaf(s[0]),
        second: {
          type: 'split',
          id: makeId('split'),
          direction: 'vertical',
          ratio: 0.5,
          first: leaf(s[1]),
          second: leaf(s[2]),
        },
      };
    case 'left-2-right-1':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'horizontal',
        ratio: 0.4,
        first: {
          type: 'split',
          id: makeId('split'),
          direction: 'vertical',
          ratio: 0.5,
          first: leaf(s[0]),
          second: leaf(s[1]),
        },
        second: leaf(s[2]),
      };
    case 'grid-2x2':
      return {
        type: 'split',
        id: makeId('split'),
        direction: 'vertical',
        ratio: 0.5,
        first: {
          type: 'split',
          id: makeId('split'),
          direction: 'horizontal',
          ratio: 0.5,
          first: leaf(s[0]),
          second: leaf(s[1]),
        },
        second: {
          type: 'split',
          id: makeId('split'),
          direction: 'horizontal',
          ratio: 0.5,
          first: leaf(s[2]),
          second: leaf(s[3]),
        },
      };
    case 'cols-3':
      return buildBalancedChain([leaf(s[0]), leaf(s[1]), leaf(s[2])], 'horizontal', makeId);
    case 'grid-2x3':
      return buildBalancedChain(
        [
          buildBalancedChain([leaf(s[0]), leaf(s[1]), leaf(s[2])], 'horizontal', makeId),
          buildBalancedChain([leaf(s[3]), leaf(s[4]), leaf(s[5])], 'horizontal', makeId),
        ],
        'vertical',
        makeId
      );
    case 'grid-3x3':
      return buildBalancedChain(
        [
          buildBalancedChain([leaf(s[0]), leaf(s[1]), leaf(s[2])], 'horizontal', makeId),
          buildBalancedChain([leaf(s[3]), leaf(s[4]), leaf(s[5])], 'horizontal', makeId),
          buildBalancedChain([leaf(s[6]), leaf(s[7]), leaf(s[8])], 'horizontal', makeId),
        ],
        'vertical',
        makeId
      );
  }
}

export function remapCustomLayoutSlots(
  tree: CustomLayoutNode,
  slotMap: ReadonlyMap<number, number>
): CustomLayoutNode {
  const mapNode = (node: CustomLayoutNode): CustomLayoutNode => {
    if (node.type === 'leaf') {
      const nextSlot = slotMap.get(node.slotIndex);
      return nextSlot === undefined || nextSlot === node.slotIndex
        ? node
        : { ...node, slotIndex: nextSlot };
    }
    const first = mapNode(node.first);
    const second = mapNode(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  return mapNode(tree);
}

/** Canonicalizes visual leaf order to `0..k-1`, returning both remapped tree and old->new map. */
export function canonicalizeCustomLayout(tree: CustomLayoutNode): {
  tree: CustomLayoutNode;
  oldToNew: Map<number, number>;
  newToOld: number[];
} {
  const newToOld = getCustomLayoutSlots(tree);
  const oldToNew = new Map<number, number>();
  newToOld.forEach((oldSlot, newSlot) => {
    oldToNew.set(oldSlot, newSlot);
  });
  return {
    tree: remapCustomLayoutSlots(tree, oldToNew),
    oldToNew,
    newToOld,
  };
}

/** Structural comparison ignoring random node IDs. */
export function customLayoutsStructurallyEqual(
  a: CustomLayoutNode,
  b: CustomLayoutNode,
  ratioTolerance = 0.01
): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'leaf' && b.type === 'leaf') return true;
  if (a.type === 'split' && b.type === 'split') {
    return (
      a.direction === b.direction &&
      Math.abs(a.ratio - b.ratio) <= ratioTolerance &&
      customLayoutsStructurallyEqual(a.first, b.first, ratioTolerance) &&
      customLayoutsStructurallyEqual(a.second, b.second, ratioTolerance)
    );
  }
  return false;
}

/** Deterministic structural key ignoring random node IDs, safe for preset deduplication. */
export function customLayoutStructureKey(tree: CustomLayoutNode): string {
  const encode = (node: CustomLayoutNode): unknown => {
    if (node.type === 'leaf') return ['L'];
    return ['S', node.direction, roundRatio(node.ratio), encode(node.first), encode(node.second)];
  };
  return JSON.stringify(encode(tree));
}

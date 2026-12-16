export interface MiniChatPosition {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

export type MiniChatResizeEdge = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

export interface MiniChatSizeBounds {
  minWidth: number;
  minHeight: number;
}

export interface MiniChatRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MiniChatInsets {
  gutter: number;
  topInset: number;
  bottomInset: number;
}

export interface MiniChatLayout extends MiniChatInsets {
  ready: boolean;
  left: number;
  top: number;
  width?: number;
  height?: number;
  effectiveW: number;
  effectiveH: number;
  travelX: number;
  travelY: number;
}

export const DEFAULT_MINI_CHAT_POSITION: Readonly<MiniChatPosition> = { x: 0, y: 1 };
export const DEFAULT_MINI_CHAT_SIZE_BOUNDS: Readonly<MiniChatSizeBounds> = { minWidth: 180, minHeight: 112 };
export const MINI_CHAT_RESIZE_EDGES: readonly MiniChatResizeEdge[] = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
export const MINI_CHAT_POSITIONS_STORAGE_KEY = 'yourownlive:mini-chat-positions:v1';
export const MAX_STORED_MINI_CHAT_ROOMS = 200;

const DEFAULT_INSETS: MiniChatInsets = { gutter: 10, topInset: 46, bottomInset: 56 };
const SNAP_DISTANCE = 8;
const RESIZE_EPSILON = 1e-6;
type PositionStorage = Pick<Storage, 'getItem' | 'setItem'>;
type PositionMap = Record<string, MiniChatPosition>;
const listeners = new Set<() => void>();
const aliasToCanonical = new Map<string, string>();

function resolveCanonicalRoomKey(key: string): string {
  let canonical = aliasToCanonical.get(key);
  while (canonical) {
    key = canonical;
    canonical = aliasToCanonical.get(key);
  }
  return key;
}

function rememberAlias(key: string, alias?: string): boolean {
  if (!alias || alias === key) return false;
  const changed = aliasToCanonical.get(alias) !== key;
  aliasToCanonical.delete(alias);
  aliasToCanonical.set(alias, key);
  if (aliasToCanonical.size > MAX_STORED_MINI_CHAT_ROOMS) {
    const oldest = aliasToCanonical.keys().next().value;
    if (oldest !== undefined) aliasToCanonical.delete(oldest);
  }
  return changed;
}

function notifyPositions() {
  listeners.forEach(listener => listener());
}

export function normalizeMiniChatRoomKey(value?: string): string | undefined {
  if (!value) return undefined;
  const separator = value.indexOf(':');
  if (separator < 0) return undefined;
  const platform = value.slice(0, separator).trim().toLowerCase();
  const roomId = value.slice(separator + 1).trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]*$/.test(platform) || !/^[^\s:/]+$/.test(roomId)) return undefined;
  return `${platform}:${roomId}`;
}

export function isDefaultMiniChatPosition(pos: MiniChatPosition): boolean {
  return isSameMiniChatPosition(pos, DEFAULT_MINI_CHAT_POSITION);
}

export function isSameMiniChatPosition(a: MiniChatPosition, b: MiniChatPosition): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function parseMiniChatPosition(value: unknown): MiniChatPosition | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { x, y, w, h } = value as Partial<MiniChatPosition>;
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1 ||
      typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 1) return undefined;
  if (w !== undefined && (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > 1)) return undefined;
  if (h !== undefined && (typeof h !== 'number' || !Number.isFinite(h) || h <= 0 || h > 1)) return undefined;
  return { x, y, ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}) };
}

export function parseMiniChatPositionMap(raw: string | null): PositionMap {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const map: PositionMap = {};
    for (const [key, candidate] of Object.entries(value)) {
      const roomKey = normalizeMiniChatRoomKey(key);
      const position = parseMiniChatPosition(candidate);
      if (!roomKey || !position) continue;
      delete map[roomKey];
      if (!isDefaultMiniChatPosition(position)) map[roomKey] = position;
    }
    return map;
  } catch {
    return {};
  }
}

function readPositions(storage: PositionStorage | undefined): PositionMap | undefined {
  try {
    return storage ? parseMiniChatPositionMap(storage.getItem(MINI_CHAT_POSITIONS_STORAGE_KEY)) : undefined;
  } catch {
    return undefined;
  }
}

function writePositions(storage: PositionStorage | undefined, map: PositionMap, notify: boolean) {
  if (!storage) return;
  const rooms = Object.entries(map).slice(-MAX_STORED_MINI_CHAT_ROOMS);
  try {
    storage.setItem(MINI_CHAT_POSITIONS_STORAGE_KEY, JSON.stringify(Object.fromEntries(rooms)));
  } catch {
    return;
  }
  if (notify || rooms.length < Object.keys(map).length) notifyPositions();
}

export function subscribeMiniChatPositions(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function migrateMiniChatPositionAlias(
  storage: PositionStorage | undefined,
  roomKey: string,
  aliasKey: string,
) {
  const requested = normalizeMiniChatRoomKey(roomKey);
  const alias = normalizeMiniChatRoomKey(aliasKey);
  if (!requested || !alias) return;
  const key = resolveCanonicalRoomKey(requested);
  if (alias === key) return;
  const linked = rememberAlias(key, alias);
  const map = readPositions(storage);
  if (map && map[alias]) {
    map[key] ??= map[alias];
    delete map[alias];
    writePositions(storage, map, true);
  } else if (linked) {
    notifyPositions();
  }
}

export function getMiniChatPositionForRoom(
  storage: PositionStorage | undefined,
  roomKey?: string,
  aliasKey?: string,
  touch = true,
): MiniChatPosition {
  const requested = normalizeMiniChatRoomKey(roomKey);
  if (!requested) return DEFAULT_MINI_CHAT_POSITION;
  if (aliasKey) migrateMiniChatPositionAlias(storage, requested, aliasKey);
  const key = resolveCanonicalRoomKey(requested);
  const map = readPositions(storage);
  if (!map) return DEFAULT_MINI_CHAT_POSITION;
  const position = map[key];
  if (touch && position && Object.keys(map).at(-1) !== key) {
    // 对象键按写入次序保存，最近访问的房间放在末尾。
    delete map[key];
    map[key] = position;
    writePositions(storage, map, false);
  }
  const alias = normalizeMiniChatRoomKey(aliasKey);
  return position ?? map[requested] ?? (alias ? map[alias] : undefined) ?? DEFAULT_MINI_CHAT_POSITION;
}

export function setMiniChatPositionForRoom(
  storage: PositionStorage | undefined,
  roomKey: string,
  position: MiniChatPosition,
  aliasKey?: string,
) {
  const requested = normalizeMiniChatRoomKey(roomKey);
  const next = parseMiniChatPosition(position);
  if (!requested || !next) return;
  const key = resolveCanonicalRoomKey(requested);
  const alias = normalizeMiniChatRoomKey(aliasKey);
  rememberAlias(key, alias);
  const map = readPositions(storage);
  if (!map) return;
  delete map[key];
  delete map[requested];
  if (alias) delete map[alias];
  if (!isDefaultMiniChatPosition(next)) map[key] = next;
  writePositions(storage, map, true);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function computeMiniChatSizeLimits(
  containerW: number,
  containerH: number,
  insets: MiniChatInsets = DEFAULT_INSETS,
  bounds: MiniChatSizeBounds = DEFAULT_MINI_CHAT_SIZE_BOUNDS,
) {
  const maxWidth = containerW > 0 ? Math.min(containerW, Math.max(bounds.minWidth, containerW - 2 * insets.gutter)) : 0;
  const maxHeight = containerH > 0
    ? Math.min(containerH, Math.max(bounds.minHeight, containerH - insets.topInset - insets.bottomInset))
    : 0;
  return { minWidth: Math.min(bounds.minWidth, maxWidth), maxWidth, minHeight: Math.min(bounds.minHeight, maxHeight), maxHeight };
}

export function layoutMiniChat(
  position: MiniChatPosition,
  containerW: number,
  containerH: number,
  panelW: number,
  panelH: number,
  insets: MiniChatInsets = DEFAULT_INSETS,
  bounds: MiniChatSizeBounds = DEFAULT_MINI_CHAT_SIZE_BOUNDS,
): MiniChatLayout {
  const limits = computeMiniChatSizeLimits(containerW, containerH, insets, bounds);
  const width = position.w !== undefined && limits.maxWidth > 0
    ? clamp(position.w * containerW, limits.minWidth, limits.maxWidth)
    : undefined;
  const height = position.h !== undefined && limits.maxHeight > 0
    ? clamp(position.h * containerH, limits.minHeight, limits.maxHeight)
    : undefined;
  const effectiveW = width ?? panelW;
  const effectiveH = height ?? panelH;
  const freeX = Math.max(0, containerW - effectiveW);
  const freeY = Math.max(0, containerH - effectiveH);
  const gutter = Math.min(insets.gutter, freeX / 2);
  const totalY = insets.topInset + insets.bottomInset;
  const insetScale = totalY > 0 ? Math.min(1, freeY / totalY) : 1;
  const topInset = insets.topInset * insetScale;
  const bottomInset = insets.bottomInset * insetScale;
  const travelX = freeX - 2 * gutter;
  const travelY = Math.max(0, freeY - (topInset + bottomInset));
  return {
    ready: containerW > 0 && containerH > 0 && effectiveW > 0 && effectiveH > 0,
    left: gutter + position.x * travelX,
    top: topInset + position.y * travelY,
    width, height, effectiveW, effectiveH,
    gutter, topInset, bottomInset, travelX, travelY,
  };
}

export function moveMiniChat(
  start: MiniChatPosition,
  { travelX, travelY }: Pick<MiniChatLayout, 'travelX' | 'travelY'>,
  dx: number,
  dy: number,
  snap = false,
): MiniChatPosition {
  const move = (value: number, delta: number, travel: number) => {
    if (travel <= 0) return value;
    const offset = Math.max(0, Math.min(travel, value * travel + delta));
    if (snap && Math.min(offset, travel - offset) <= SNAP_DISTANCE) {
      return offset < travel / 2 ? 0 : 1;
    }
    return delta === 0 ? value : offset / travel;
  };
  return { ...start, x: move(start.x, dx, travelX), y: move(start.y, dy, travelY) };
}

function resizeAxis(
  start: number,
  size: number,
  delta: number,
  movesStart: boolean,
  safeStart: number,
  safeEnd: number,
  minSize: number,
  maxSize: number,
  snap: boolean,
): [offset: number, size: number] {
  const end = start + size;
  const fits = start >= safeStart - RESIZE_EPSILON && end <= safeEnd + RESIZE_EPSILON;
  if (delta === 0 && fits && size <= maxSize) return [start, size];
  const staysSmall = movesStart ? delta >= 0 || start <= safeStart + RESIZE_EPSILON
    : delta <= 0 || end >= safeEnd - RESIZE_EPSILON;
  // 自动尺寸可能小于手动下限，只有向可用空间拉伸时才应用下限。
  if (size < minSize && fits && staysSmall) return [clamp(start, safeStart, safeEnd - size), size];

  if (movesStart) {
    const anchor = clamp(end, safeStart + minSize, safeEnd);
    const rawStart = start + delta;
    const nextStart = snap && Math.abs(rawStart - safeStart) <= SNAP_DISTANCE ? safeStart : rawStart;
    const fittedSize = clamp(anchor - nextStart, minSize, Math.min(maxSize, anchor - safeStart));
    return [anchor - fittedSize, fittedSize];
  }
  const anchor = clamp(start, safeStart, safeEnd - minSize);
  const rawEnd = end + delta;
  const nextEnd = snap && Math.abs(safeEnd - rawEnd) <= SNAP_DISTANCE ? safeEnd : rawEnd;
  return [anchor, clamp(nextEnd - anchor, minSize, Math.min(maxSize, safeEnd - anchor))];
}

function normalizeEdge(value: number): number {
  if (value < RESIZE_EPSILON) return 0;
  if (value > 1 - RESIZE_EPSILON) return 1;
  return value;
}

export function resizeMiniChat(
  start: MiniChatPosition,
  startRect: MiniChatRect,
  edge: MiniChatResizeEdge,
  containerW: number,
  containerH: number,
  dx: number,
  dy: number,
  snap = false,
  insets: MiniChatInsets = DEFAULT_INSETS,
  bounds: MiniChatSizeBounds = DEFAULT_MINI_CHAT_SIZE_BOUNDS,
): { position: MiniChatPosition; rect: MiniChatRect } {
  const { minWidth, maxWidth, minHeight, maxHeight } = computeMiniChatSizeLimits(containerW, containerH, insets, bounds);
  const safeLeft = Math.min(insets.gutter, Math.max(0, (containerW - maxWidth) / 2));
  const safeRight = containerW - safeLeft;
  const totalY = insets.topInset + insets.bottomInset;
  const freeAtMaxH = Math.max(0, containerH - maxHeight);
  const insetScaleY = totalY > 0 ? Math.min(1, freeAtMaxH / totalY) : 1;
  const safeTop = insets.topInset * insetScaleY;
  const safeBottom = containerH - insets.bottomInset * insetScaleY;
  const movesLeft = edge.includes('w');
  const movesTop = edge.includes('n');
  const resizingX = movesLeft || edge.includes('e');
  const resizingY = movesTop || edge.includes('s');
  const [left, width] = resizingX
    ? resizeAxis(startRect.left, startRect.width, dx, movesLeft, safeLeft, safeRight, minWidth, maxWidth, snap)
    : [startRect.left, Math.min(startRect.width, maxWidth)];
  const [top, height] = resizingY
    ? resizeAxis(startRect.top, startRect.height, dy, movesTop, safeTop, safeBottom, minHeight, maxHeight, snap)
    : [startRect.top, Math.min(startRect.height, maxHeight)];
  const changedX = resizingX &&
    (Math.abs(width - startRect.width) > RESIZE_EPSILON || Math.abs(left - startRect.left) > RESIZE_EPSILON);
  const changedY = resizingY &&
    (Math.abs(height - startRect.height) > RESIZE_EPSILON || Math.abs(top - startRect.top) > RESIZE_EPSILON);
  const w = changedX && containerW > 0 ? clamp(width / containerW, 1e-4, 1) : start.w;
  const h = changedY && containerH > 0 ? clamp(height / containerH, 1e-4, 1) : start.h;
  const position = { x: start.x, y: start.y, ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}) };
  const nextLayout = layoutMiniChat(position, containerW, containerH, width, height, insets, bounds);
  if (changedX && nextLayout.travelX > 0) position.x = normalizeEdge((left - nextLayout.gutter) / nextLayout.travelX);
  if (changedY && nextLayout.travelY > 0) position.y = normalizeEdge((top - nextLayout.topInset) / nextLayout.travelY);
  return {
    position,
    rect: {
      left: changedX ? left : nextLayout.left,
      top: changedY ? top : nextLayout.top,
      width: nextLayout.effectiveW,
      height: nextLayout.effectiveH,
    },
  };
}

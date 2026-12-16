export interface MiniChatPosition {
  x: number;
  y: number;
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
  travelX: number;
  travelY: number;
}

export const DEFAULT_MINI_CHAT_POSITION: Readonly<MiniChatPosition> = { x: 0, y: 1 };
export const MINI_CHAT_POSITIONS_STORAGE_KEY = 'yourownlive:mini-chat-positions:v1';
export const MAX_STORED_MINI_CHAT_ROOMS = 200;

const DEFAULT_INSETS: MiniChatInsets = { gutter: 10, topInset: 46, bottomInset: 56 };
const SNAP_DISTANCE = 8;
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

export function isDefaultMiniChatPosition({ x, y }: MiniChatPosition): boolean {
  return x === DEFAULT_MINI_CHAT_POSITION.x && y === DEFAULT_MINI_CHAT_POSITION.y;
}

export function parseMiniChatPosition(value: unknown): MiniChatPosition | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { x, y } = value as Partial<MiniChatPosition>;
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1 ||
      typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 1) return undefined;
  return { x, y };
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

export function layoutMiniChat(
  position: MiniChatPosition,
  containerW: number,
  containerH: number,
  panelW: number,
  panelH: number,
  insets: MiniChatInsets = DEFAULT_INSETS,
): MiniChatLayout {
  const freeX = Math.max(0, containerW - panelW);
  const freeY = Math.max(0, containerH - panelH);
  const gutter = Math.min(insets.gutter, freeX / 2);
  const totalY = insets.topInset + insets.bottomInset;
  const insetScale = totalY > 0 ? Math.min(1, freeY / totalY) : 1;
  const topInset = insets.topInset * insetScale;
  const bottomInset = insets.bottomInset * insetScale;
  const travelX = freeX - 2 * gutter;
  const travelY = Math.max(0, freeY - (topInset + bottomInset));
  return {
    ready: containerW > 0 && containerH > 0 && panelW > 0 && panelH > 0,
    left: gutter + position.x * travelX,
    top: topInset + position.y * travelY,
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
  return { x: move(start.x, dx, travelX), y: move(start.y, dy, travelY) };
}

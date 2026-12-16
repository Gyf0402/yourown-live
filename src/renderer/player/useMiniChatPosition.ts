import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import {
  DEFAULT_MINI_CHAT_POSITION,
  MINI_CHAT_POSITIONS_STORAGE_KEY,
  getMiniChatPositionForRoom,
  isDefaultMiniChatPosition,
  layoutMiniChat,
  migrateMiniChatPositionAlias,
  moveMiniChat,
  normalizeMiniChatRoomKey,
  setMiniChatPositionForRoom,
  subscribeMiniChatPositions,
  type MiniChatLayout,
  type MiniChatPosition,
} from '../../shared/mini-chat-position';

const DRAG_DEADZONE = 4;
const activeAdjusters = new WeakMap<Document, () => void>();
const ARROW_DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

interface DragStroke {
  id: number;
  panel: HTMLDivElement;
  clientX: number;
  clientY: number;
  scaleX: number;
  scaleY: number;
  start: MiniChatPosition;
  bounds: MiniChatLayout;
  moved: boolean;
}

interface Options {
  playerRef: RefObject<HTMLDivElement | null>;
  roomKey?: string;
  aliasKey?: string;
  positionEnabled: boolean;
  chatVisible: boolean;
  touchLocked: boolean;
  isObscured: boolean;
  stageInert: boolean;
  onAdjustingChange?: (adjusting: boolean) => void;
}

function previewPixels(
  position: MiniChatPosition,
  bounds: MiniChatLayout,
  freeX: number,
  freeY: number,
) {
  return {
    left: Math.min(freeX, bounds.gutter + position.x * bounds.travelX),
    top: Math.min(freeY, bounds.topInset + position.y * bounds.travelY),
  };
}

function getStorage() {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function useMiniChatPosition({
  playerRef,
  roomKey,
  aliasKey,
  positionEnabled,
  chatVisible,
  touchLocked,
  isObscured,
  stageInert,
  onAdjustingChange,
}: Options) {
  const key = normalizeMiniChatRoomKey(roomKey);
  const alias = normalizeMiniChatRoomKey(aliasKey);
  const canAdjust = positionEnabled && chatVisible && !isObscured && !touchLocked && !stageInert && Boolean(key);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragStroke | undefined>(undefined);
  const [adjustingRoom, setAdjustingRoom] = useState<string>();
  const [saved, setSaved] = useState<{ key: string; position: MiniChatPosition }>();
  const [draft, setDraft] = useState<{ position: MiniChatPosition; bounds: MiniChatLayout }>();
  const [size, setSize] = useState({ containerW: 0, containerH: 0, panelW: 0, panelH: 0 });
  const adjusting = canAdjust && adjustingRoom === key;
  const savedPosition = saved && saved.key === key ? saved.position : DEFAULT_MINI_CHAT_POSITION;
  const preview = adjusting ? draft : undefined;
  const position = preview?.position ?? savedPosition;
  const { containerW, containerH, panelW, panelH } = size;
  const freeX = Math.max(0, containerW - panelW);
  const freeY = Math.max(0, containerH - panelH);
  const previewPixelsAt = (next: MiniChatPosition, bounds: MiniChatLayout) => previewPixels(next, bounds, freeX, freeY);
  const layout = layoutMiniChat(position, containerW, containerH, panelW, panelH);

  useLayoutEffect(() => {
    if (positionEnabled && key && alias && key !== alias) migrateMiniChatPositionAlias(getStorage(), key, alias);
  }, [key, alias, positionEnabled]);

  useLayoutEffect(() => {
    if (!key || !positionEnabled || !chatVisible) return;
    const storage = getStorage();
    const load = (touch: boolean) => {
      const next = getMiniChatPositionForRoom(storage, key, undefined, touch);
      setSaved(current => current?.key === key && current.position.x === next.x && current.position.y === next.y
        ? current
        : { key, position: next });
    };
    load(true);
    const unsubscribe = subscribeMiniChatPositions(() => load(false));
    const onStorage = (event: StorageEvent) => {
      if (event.key === MINI_CHAT_POSITIONS_STORAGE_KEY || event.key === null) load(false);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [key, positionEnabled, chatVisible]);

  const measure = useCallback(() => {
    const player = playerRef.current;
    const panel = panelRef.current;
    if (!player || !panel) return;
    const next = {
      containerW: player.clientWidth, containerH: player.clientHeight,
      panelW: panel.offsetWidth, panelH: panel.offsetHeight,
    };
    setSize(current => current.containerW === next.containerW && current.containerH === next.containerH &&
      current.panelW === next.panelW && current.panelH === next.panelH ? current : next);
  }, [playerRef]);

  useLayoutEffect(() => {
    if (positionEnabled && chatVisible) measure();
  }, [adjusting, positionEnabled, chatVisible, measure]);

  // 父组件 DirectPlayer 的 containerRef 在自底向上提交完 layout effect 后才挂载，
  // 因此在 useEffect 中绑定 ResizeObserver 并补测一次，确保首次挂载与刷新立即应用已保存位置。
  useEffect(() => {
    const player = playerRef.current;
    const panel = panelRef.current;
    if (!positionEnabled || !chatVisible || !player || !panel) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(player);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [playerRef, positionEnabled, chatVisible, measure]);

  const clearDrag = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = undefined;
    if (drag.panel.hasPointerCapture(drag.id)) drag.panel.releasePointerCapture(drag.id);
    setDraft(undefined);
  }, []);

  const finish = useCallback(function close() {
    if (activeAdjusters.get(document) === close) activeAdjusters.delete(document);
    clearDrag();
    setAdjustingRoom(undefined);
  }, [clearDrag]);

  const start = useCallback(() => {
    if (!canAdjust || panelRef.current?.closest('[inert]')) return;
    const active = activeAdjusters.get(document);
    if (active !== finish) active?.();
    activeAdjusters.set(document, finish);
    setAdjustingRoom(key);
  }, [canAdjust, key, finish]);

  useLayoutEffect(() => {
    if (!adjusting) {
      finish();
      return;
    }
    return () => {
      if (activeAdjusters.get(document) === finish) activeAdjusters.delete(document);
      clearDrag();
    };
  }, [adjusting, key, finish, clearDrag]);

  useLayoutEffect(() => {
    if (!adjusting) return;
    onAdjustingChange?.(true);
    return () => onAdjustingChange?.(false);
  }, [adjusting, onAdjustingChange]);

  const save = useCallback((next: MiniChatPosition) => {
    if (!key) return;
    setSaved({ key, position: next });
    setMiniChatPositionForRoom(getStorage(), key, next, alias);
  }, [key, alias]);

  useLayoutEffect(() => {
    if (!adjusting) return;
    const handleKey = (event: KeyboardEvent) => {
      if (activeAdjusters.get(document) !== finish) return;
      const panel = panelRef.current;
      const focused = document.activeElement;
      if (!panel || panel.closest('[inert]') ||
          (focused instanceof Node && focused !== document.body && !panel.contains(focused))) {
        finish();
        return;
      }
      if (event.isComposing) return;
      if (event.key === 'Enter' && event.target instanceof Element &&
          event.target.closest('.danmaku-chat-adjust-bar button')) return;
      const exit = event.key === 'Escape' || event.key === 'Enter';
      const direction = Object.hasOwn(ARROW_DIRECTIONS, event.key) ? ARROW_DIRECTIONS[event.key] : undefined;
      if (!exit && !direction) return;
      event.preventDefault();
      event.stopPropagation();
      if (exit) {
        finish();
      } else if (direction && layout.ready) {
        const step = event.shiftKey ? 4 : 16;
        clearDrag();
        save(moveMiniChat(position, layout, direction[0] * step, direction[1] * step));
      }
    };
    const handleOutsidePointer = (event: globalThis.PointerEvent) => {
      if (!dragRef.current && event.target instanceof Node && !panelRef.current?.contains(event.target)) finish();
    };
    const handleFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)) finish();
    };
    document.addEventListener('keydown', handleKey, true);
    document.addEventListener('pointerdown', handleOutsidePointer, true);
    document.addEventListener('focusin', handleFocus, true);
    return () => {
      document.removeEventListener('keydown', handleKey, true);
      document.removeEventListener('pointerdown', handleOutsidePointer, true);
      document.removeEventListener('focusin', handleFocus, true);
    };
  }, [adjusting, position, layout.ready, layout.travelX, layout.travelY, finish, clearDrag, save]);

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (!adjusting || !layout.ready || dragRef.current || !e.isPrimary ||
        (e.pointerType === 'mouse' && e.button !== 0) ||
        (e.target instanceof Element && e.target.closest('.danmaku-chat-adjust-bar button'))) return;
    const rect = playerRef.current?.getBoundingClientRect();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      id: e.pointerId, panel: e.currentTarget,
      clientX: e.clientX, clientY: e.clientY,
      scaleX: rect?.width ? containerW / rect.width : 1,
      scaleY: rect?.height ? containerH / rect.height : 1,
      start: position, bounds: layout, moved: false,
    };
    setDraft({ position, bounds: layout });
  }

  function update(e: PointerEvent<HTMLDivElement>, ending: boolean) {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.clientX;
    const dy = e.clientY - drag.clientY;
    if (Math.hypot(dx, dy) >= DRAG_DEADZONE) drag.moved = true;
    if (drag.moved) {
      const next = moveMiniChat(drag.start, drag.bounds, dx * drag.scaleX, dy * drag.scaleY);
      if (ending) {
        const { left, top } = previewPixelsAt(next, drag.bounds);
        const origin = { x: layout.travelX > 0 ? 0 : drag.start.x, y: layout.travelY > 0 ? 0 : drag.start.y };
        save(moveMiniChat(origin, layout, left - layout.gutter, top - layout.topInset, true));
      } else {
        setDraft({ position: next, bounds: drag.bounds });
      }
    }
    if (ending) clearDrag();
  }

  function cancel(e: PointerEvent<HTMLDivElement>) {
    if (dragRef.current?.id === e.pointerId) clearDrag();
  }

  const style = positionEnabled && layout.ready ? {
    // 拖动过程中固定坐标原点和行程，面板变化时只约束到画面边界。
    ...(preview ? previewPixelsAt(position, preview.bounds) : { left: layout.left, top: layout.top }),
    bottom: 'auto',
  } : undefined;

  return {
    panelRef, style, canAdjust, adjusting, dragging: Boolean(preview),
    isDefault: isDefaultMiniChatPosition(position),
    start,
    finish,
    reset: () => {
      clearDrag();
      save(DEFAULT_MINI_CHAT_POSITION);
    },
    handlers: adjusting ? {
      onPointerDown: begin,
      onPointerMove: (e: PointerEvent<HTMLDivElement>) => update(e, false),
      onPointerUp: (e: PointerEvent<HTMLDivElement>) => update(e, true),
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
    } : undefined,
  };
}

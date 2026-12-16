import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from 'react';
import {
  DEFAULT_MINI_CHAT_POSITION,
  MINI_CHAT_POSITIONS_STORAGE_KEY,
  MINI_CHAT_RESIZE_EDGES,
  getMiniChatPositionForRoom,
  isDefaultMiniChatPosition,
  isSameMiniChatPosition,
  layoutMiniChat,
  migrateMiniChatPositionAlias,
  moveMiniChat,
  normalizeMiniChatRoomKey,
  resizeMiniChat,
  setMiniChatPositionForRoom,
  subscribeMiniChatPositions,
  type MiniChatLayout,
  type MiniChatPosition,
  type MiniChatRect,
  type MiniChatResizeEdge,
} from '../../shared/mini-chat-position';

const DRAG_DEADZONE = 4;
const activeAdjusters = new WeakMap<Document, () => void>();
const ARROW_DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

type DragStroke = {
  id: number;
  panel: HTMLDivElement;
  clientX: number;
  clientY: number;
  scaleX: number;
  scaleY: number;
  start: MiniChatPosition;
  moved: boolean;
} & (
  | { kind: 'move'; bounds: MiniChatLayout }
  | { kind: 'resize'; edge: MiniChatResizeEdge; startRect: MiniChatRect; containerW: number; containerH: number }
);

type DragDraft =
  | { kind: 'move'; position: MiniChatPosition; bounds: MiniChatLayout }
  | { kind: 'resize'; edge: MiniChatResizeEdge; position: MiniChatPosition; rect: MiniChatRect };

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
  const keyboardResize = useRef<{ key: string; edge: MiniChatResizeEdge } | undefined>(undefined);
  const [adjustingRoom, setAdjustingRoom] = useState<string>();
  const [saved, setSaved] = useState<{ key: string; position: MiniChatPosition }>();
  const [draft, setDraft] = useState<DragDraft>();
  const [size, setSize] = useState({ containerW: 0, containerH: 0, panelW: 0, panelH: 0 });
  const adjusting = canAdjust && adjustingRoom === key;
  const savedPosition = saved && saved.key === key ? saved.position : DEFAULT_MINI_CHAT_POSITION;
  const preview = adjusting ? draft : undefined;
  const position = preview?.position ?? savedPosition;
  const { containerW, containerH, panelW, panelH } = size;
  const layout = useMemo(() => layoutMiniChat(position, containerW, containerH, panelW, panelH),
    [position, containerW, containerH, panelW, panelH]);
  const { effectiveW, effectiveH } = layout;
  const panelRect = { left: layout.left, top: layout.top, width: effectiveW, height: effectiveH };
  const freeX = Math.max(0, containerW - effectiveW);
  const freeY = Math.max(0, containerH - effectiveH);
  const previewPixelsAt = (next: MiniChatPosition, bounds: MiniChatLayout) => previewPixels(next, bounds, freeX, freeY);
  const resizingEdge = preview?.kind === 'resize' ? preview.edge : undefined;

  useLayoutEffect(() => {
    if (positionEnabled && key && alias && key !== alias) migrateMiniChatPositionAlias(getStorage(), key, alias);
  }, [key, alias, positionEnabled]);

  useLayoutEffect(() => {
    if (!key || !positionEnabled || !chatVisible) return;
    const storage = getStorage();
    const load = (touch: boolean) => {
      const next = getMiniChatPositionForRoom(storage, key, undefined, touch);
      setSaved(current => current?.key === key && isSameMiniChatPosition(current.position, next)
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
  }, [adjusting, positionEnabled, chatVisible, savedPosition.w, savedPosition.h, resizingEdge, measure]);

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

  useLayoutEffect(() => {
    const drag = dragRef.current;
    if (drag?.kind === 'resize' && (drag.containerW !== containerW || drag.containerH !== containerH)) clearDrag();
  }, [containerW, containerH, clearDrag]);

  const finish = useCallback(function close() {
    if (activeAdjusters.get(document) === close) activeAdjusters.delete(document);
    clearDrag();
    keyboardResize.current = undefined;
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
      if (direction && (event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      event.stopPropagation();
      if (exit) {
        finish();
      } else if (direction && layout.ready) {
        const step = event.shiftKey ? 4 : 16;
        clearDrag();
        const [x, y] = direction;
        if (event.altKey) {
          const previous = keyboardResize.current;
          const dockedEdge = x !== 0 ? (position.x >= 1 - 1e-6 ? 'w' : 'e')
            : (position.y >= 1 - 1e-6 ? 'n' : 's');
          // 按住方向键触及边缘后，继续沿同一条边缩放。
          const edge = event.repeat && previous?.key === event.key ? previous.edge : dockedEdge;
          keyboardResize.current = { key: event.key, edge };
          const dx = x * step * (edge === 'w' ? -1 : 1);
          const dy = y * step * (edge === 'n' ? -1 : 1);
          const rect = { left: layout.left, top: layout.top, width: effectiveW, height: effectiveH };
          const next = resizeMiniChat(position, rect, edge, containerW, containerH, dx, dy).position;
          if (!isSameMiniChatPosition(position, next)) save(next);
        } else {
          keyboardResize.current = undefined;
          save(moveMiniChat(position, layout, x * step, y * step));
        }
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
  }, [adjusting, position, layout, containerW, containerH, effectiveW, effectiveH, finish, clearDrag, save]);

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (e.target instanceof Element && e.target.closest('.danmaku-chat-adjust-bar button')) return;
    if (!adjusting || !layout.ready || dragRef.current || !e.isPrimary || e.button !== 0) return;
    const resizeEl = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-resize-edge]') : null;
    const edge = MINI_CHAT_RESIZE_EDGES.find(edge => edge === resizeEl?.getAttribute('data-resize-edge'));
    const rect = playerRef.current?.getBoundingClientRect();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const stroke = {
      id: e.pointerId, panel: e.currentTarget,
      clientX: e.clientX, clientY: e.clientY,
      scaleX: rect?.width ? containerW / rect.width : 1,
      scaleY: rect?.height ? containerH / rect.height : 1,
      start: position, moved: false,
    };
    if (edge) {
      dragRef.current = { ...stroke, kind: 'resize', edge, startRect: panelRect, containerW, containerH };
    } else {
      dragRef.current = { ...stroke, kind: 'move', bounds: layout };
      setDraft({ kind: 'move', position, bounds: layout });
    }
  }

  function update(e: PointerEvent<HTMLDivElement>, ending: boolean) {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.clientX;
    const dy = e.clientY - drag.clientY;
    const edge = drag.kind === 'resize' ? drag.edge : undefined;
    const distance = edge === 'e' || edge === 'w' ? Math.abs(dx)
      : edge === 'n' || edge === 's' ? Math.abs(dy) : Math.hypot(dx, dy);
    if (distance >= DRAG_DEADZONE) drag.moved = true;
    if (!drag.moved) {
      if (ending) clearDrag();
      return;
    }
    if (drag.kind === 'resize') {
      const result = resizeMiniChat(drag.start, drag.startRect, drag.edge, drag.containerW, drag.containerH,
        dx * drag.scaleX, dy * drag.scaleY, ending);
      if (!ending) {
        setDraft({ kind: 'resize', edge: drag.edge, ...result });
      } else if (!isSameMiniChatPosition(result.position, drag.start)) {
        const next: MiniChatPosition = { ...savedPosition };
        const { x, y, w, h } = result.position;
        if (x !== drag.start.x || w !== drag.start.w) {
          next.x = x;
          if (w !== undefined) next.w = w;
          else delete next.w;
        }
        if (y !== drag.start.y || h !== drag.start.h) {
          next.y = y;
          if (h !== undefined) next.h = h;
          else delete next.h;
        }
        save(next);
      }
    } else {
      const next = moveMiniChat(drag.start, drag.bounds, dx * drag.scaleX, dy * drag.scaleY);
      if (!ending) {
        setDraft({ kind: 'move', position: next, bounds: drag.bounds });
      } else {
        const { left, top } = previewPixelsAt(next, drag.bounds);
        const { w, h } = savedPosition;
        const merged: MiniChatPosition = {
          x: drag.start.x, y: drag.start.y,
          ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}),
        };
        const commitLayout = layoutMiniChat(merged, containerW, containerH, panelW, panelH);
        const origin = {
          ...merged,
          x: commitLayout.travelX > 0 ? 0 : merged.x,
          y: commitLayout.travelY > 0 ? 0 : merged.y,
        };
        save(moveMiniChat(origin, commitLayout, left - commitLayout.gutter, top - commitLayout.topInset, true));
      }
    }
    if (ending) clearDrag();
  }

  function cancel(e: PointerEvent<HTMLDivElement>) {
    if (dragRef.current?.id === e.pointerId) clearDrag();
  }

  let { left, top, width, height } = layout;
  if (preview?.kind === 'move') {
    // 移动过程中固定坐标原点和行程，面板变化时只约束到画面边界。
    ({ left, top } = previewPixelsAt(position, preview.bounds));
  } else if (preview?.kind === 'resize') {
    if (width !== undefined && (preview.edge.includes('w') || preview.edge.includes('e'))) ({ left, width } = preview.rect);
    if (height !== undefined && (preview.edge.includes('n') || preview.edge.includes('s'))) ({ top, height } = preview.rect);
  }
  const style = positionEnabled && layout.ready ? {
    left, top, bottom: 'auto',
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height, maxHeight: 'none' } : {}),
  } : undefined;

  return {
    panelRef, style, canAdjust, adjusting, dragging: preview?.kind === 'move', resizingEdge,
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

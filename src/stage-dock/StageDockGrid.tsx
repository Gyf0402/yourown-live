import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Plus } from 'lucide-react';
import { MAX_STAGE_DOCK_SLOTS } from '../shared/pane-limits';
import {
  STAGE_DRAG_MIME,
  extractCrossWindowDragIdStrict,
  type StageDockDropTarget,
  type StageDockSlotProjection,
  type StageDockSnapshot,
} from '../shared/stage-dock-protocol';
import type { LiveRoomStatus } from '../shared/types';
import type { ActiveCrossWindowDrag } from './useStageDockConnection';
import { StageDockTile } from './StageDockTile';

export interface StageDockGridProps {
  snapshot: StageDockSnapshot;
  liveStatuses: Readonly<Record<string, LiveRoomStatus | undefined>>;
  pageIndex: number;
  pageSlots: ReadonlyArray<number>;
  liveSlotSet: ReadonlySet<number>;
  pinnedSlotSet: ReadonlySet<number>;
  manualSlotSet: ReadonlySet<number>;
  hoveredSlot: number | null;
  slotMap: ReadonlyMap<number, StageDockSlotProjection>;
  activeDragSession: ActiveCrossWindowDrag | null;
  flashSlotIndex: number | null;
  dockSuspended: boolean;
  leaseRecoveryEpoch: number;
  onPromote: (slotIndex: number, bindingGeneration: number) => void;
  onRequestPreview: (slotIndex: number) => void;
  onTogglePin: (slotIndex: number) => void;
  onToggleMute: (slotIndex: number) => void;
  onReload: (slotIndex: number) => void;
  onRemove: (slotIndex: number) => void;
  onReorder: (fromSlot: number, toSlot: number | 'tail', side: 'before' | 'after') => void;
  onOpenPicker: (target: { kind: 'slot'; slotIndex: number } | { kind: 'virtual'; dockPosition: number }) => void;
  onHoverChange: (slotIndex: number | null) => void;
  onResolvedOfflineChange: (slotIndex: number, roomKey: string | null, offline: boolean) => void;
  onCrossWindowDrop: (dragId: string, target: StageDockDropTarget) => void;
}

interface DropHighlight {
  target: StageDockDropTarget;
  label: string;
  rect: { left: number; top: number; width: number; height: number } | null;
}

function readDragIdFromEvent(dt: DataTransfer): string | null {
  let customMime: string | null = null;
  let textPlain: string | null = null;
  try {
    customMime = dt.getData(STAGE_DRAG_MIME);
  } catch {
    // Fall through
  }
  try {
    textPlain = dt.getData('text/plain');
  } catch {
    // Ignore
  }
  return extractCrossWindowDragIdStrict({ customMime, textPlain });
}

export function StageDockGrid({
  snapshot,
  liveStatuses,
  pageIndex,
  pageSlots,
  liveSlotSet,
  pinnedSlotSet,
  manualSlotSet,
  hoveredSlot,
  slotMap,
  activeDragSession,
  flashSlotIndex,
  dockSuspended,
  leaseRecoveryEpoch,
  onPromote,
  onRequestPreview,
  onTogglePin,
  onToggleMute,
  onReload,
  onRemove,
  onReorder,
  onOpenPicker,
  onHoverChange,
  onResolvedOfflineChange,
  onCrossWindowDrop,
}: StageDockGridProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [internalDragSlot, setInternalDragSlot] = useState<number | null>(null);
  const [dropHighlight, setDropHighlight] = useState<DropHighlight | null>(null);
  const dragOverRafRef = useRef<number | null>(null);

  const { rows, cols } = snapshot.grid;
  const pageCapacity = Math.max(1, rows * cols);
  const pageOffset = pageIndex * pageCapacity;
  const pageTag = `dock:page:${pageIndex}`;
  const canRemove = snapshot.dockOrder.length > 1;
  const suspended = dockSuspended || snapshot.bossHidden || snapshot.miniActive || snapshot.lifecycle !== 'ready';

  useEffect(() => {
    if (!activeDragSession && internalDragSlot === null) {
      setDropHighlight(null);
    }
  }, [activeDragSession, internalDragSlot]);

  useEffect(() => {
    return () => {
      if (dragOverRafRef.current !== null) window.cancelAnimationFrame(dragOverRafRef.current);
    };
  }, []);

  const hitTestTile = useCallback(
    (
      clientX: number,
      clientY: number,
      mode: 'cross-channel' | 'internal-reorder'
    ): DropHighlight | null => {
      const container = containerRef.current;
      if (!container) return null;
      const containerRect = container.getBoundingClientRect();
      const tiles = container.querySelectorAll<HTMLElement>('.sd-tile[data-dock-position]');
      for (const tile of tiles) {
        const r = tile.getBoundingClientRect();
        if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) {
          continue;
        }
        const relX = r.width > 0 ? (clientX - r.left) / r.width : 0.5;
        const slotAttr = tile.dataset.slotIndex;
        const pos = Number(tile.dataset.dockPosition);
        const left = r.left - containerRect.left;
        const top = r.top - containerRect.top;

        if (slotAttr !== undefined && slotAttr !== '') {
          const slotIndex = Number(slotAttr);
          if (mode === 'internal-reorder') {
            if (slotIndex === internalDragSlot) return null;
            const side: 'before' | 'after' = relX < 0.5 ? 'before' : 'after';
            return {
              target: { kind: 'slot', slotIndex, edge: side === 'before' ? 'left' : 'right' },
              label: side === 'before' ? '移到此格左侧' : '移到此格右侧',
              rect:
                side === 'before'
                  ? { left, top, width: Math.max(18, r.width * 0.28), height: r.height }
                  : {
                      left: left + r.width * 0.72,
                      top,
                      width: Math.max(18, r.width * 0.28),
                      height: r.height,
                    },
            };
          }

          const slot = slotMap.get(slotIndex);
          const occupied = Boolean(slot && (slot.platform || slot.channelId || slot.roomId));
          if (!occupied) {
            return {
              target: { kind: 'slot', slotIndex, edge: 'center' },
              label: `在此格打开「${activeDragSession?.displayName || '直播间'}」`,
              rect: { left, top, width: r.width, height: r.height },
            };
          }
          const edge: 'left' | 'right' | 'center' =
            relX <= 0.22 ? 'left' : relX >= 0.78 ? 'right' : 'center';
          return {
            target: { kind: 'slot', slotIndex, edge },
            label:
              edge === 'left'
                ? '在左侧插入新副屏'
                : edge === 'right'
                  ? '在右侧插入新副屏'
                  : `替换为「${activeDragSession?.displayName || '直播间'}」`,
            rect:
              edge === 'left'
                ? { left, top, width: Math.max(24, r.width * 0.35), height: r.height }
                : edge === 'right'
                  ? {
                      left: left + r.width * 0.65,
                      top,
                      width: Math.max(24, r.width * 0.35),
                      height: r.height,
                    }
                  : { left, top, width: r.width, height: r.height },
          };
        }

        // Virtual empty cell
        if (mode === 'internal-reorder') {
          return {
            target: { kind: 'append' },
            label: '移到副屏末尾',
            rect: { left, top, width: r.width, height: r.height },
          };
        }
        if (pos >= MAX_STAGE_DOCK_SLOTS) {
          return null;
        }
        return {
          target: { kind: 'virtual-cell', dockPosition: pos },
          label: `放置到第 ${pos + 1} 格`,
          rect: { left, top, width: r.width, height: r.height },
        };
      }
      return null;
    },
    [activeDragSession?.displayName, internalDragSlot, slotMap]
  );

  const handleShieldDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = internalDragSlot !== null ? 'move' : 'copy';
      const { clientX, clientY } = e;
      if (dragOverRafRef.current !== null) return;
      dragOverRafRef.current = window.requestAnimationFrame(() => {
        dragOverRafRef.current = null;
        const hit = hitTestTile(
          clientX,
          clientY,
          internalDragSlot !== null ? 'internal-reorder' : 'cross-channel'
        );
        setDropHighlight(hit);
      });
    },
    [hitTestTile, internalDragSlot]
  );

  const handleShieldDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const mode = internalDragSlot !== null ? 'internal-reorder' : 'cross-channel';
      const hit = hitTestTile(e.clientX, e.clientY, mode);
      setDropHighlight(null);

      if (mode === 'internal-reorder' && internalDragSlot !== null) {
        const fromSlot = internalDragSlot;
        setInternalDragSlot(null);
        if (!hit) return;
        if (hit.target.kind === 'append') {
          onReorder(fromSlot, 'tail', 'after');
        } else if (hit.target.kind === 'slot') {
          onReorder(fromSlot, hit.target.slotIndex, hit.target.edge === 'left' ? 'before' : 'after');
        }
        return;
      }

      // Strictly extract dragId from DataTransfer (MIME or text/plain token) — never accept unrelated drops!
      const dragId = readDragIdFromEvent(e.dataTransfer);
      if (!dragId) return;
      if (activeDragSession && dragId !== activeDragSession.dragId) return;
      const target: StageDockDropTarget = hit?.target ?? { kind: 'append' };
      onCrossWindowDrop(dragId, target);
    },
    [activeDragSession, hitTestTile, internalDragSlot, onCrossWindowDrop, onReorder]
  );

  const handleAppendDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDropHighlight(null);
      if (internalDragSlot !== null) {
        const from = internalDragSlot;
        setInternalDragSlot(null);
        onReorder(from, 'tail', 'after');
        return;
      }
      const dragId = readDragIdFromEvent(e.dataTransfer);
      if (!dragId) return;
      if (activeDragSession && dragId !== activeDragSession.dragId) return;
      onCrossWindowDrop(dragId, { kind: 'append' });
    },
    [activeDragSession, internalDragSlot, onCrossWindowDrop, onReorder]
  );

  const handleEarlyStageDrop = useCallback(
    (e: React.DragEvent<HTMLElement>) => {
      // Catch legitimate native cross-window drops arriving before `drag-session` IPC broadcast finishes
      const dragId = readDragIdFromEvent(e.dataTransfer);
      if (!dragId) return;
      e.preventDefault();
      e.stopPropagation();
      const hit = hitTestTile(e.clientX, e.clientY, 'cross-channel');
      setDropHighlight(null);
      onCrossWindowDrop(dragId, hit?.target ?? { kind: 'append' });
    },
    [hitTestTile, onCrossWindowDrop]
  );

  const gridStyle: CSSProperties = {
    gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
    gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
  };

  // Show exact `rows * cols` cells on every page; cells beyond dockOrder render as virtual empty cells
  const cells = Array.from({ length: pageCapacity }, (_, cellIdx) => {
    const slotIndex = pageSlots[cellIdx];
    const slot = slotIndex !== undefined ? (slotMap.get(slotIndex) ?? null) : null;
    return {
      dockPosition: pageOffset + cellIdx,
      badgeNumber: cellIdx < 9 ? cellIdx + 1 : undefined,
      slot,
    };
  });

  const showDropShield = Boolean(activeDragSession || internalDragSlot !== null);

  return (
    <main
      ref={containerRef}
      className="sd-grid-stage"
      onDragOver={(e) => {
        // Also catch OS drags (MIME or text/plain token) entering before IPC broadcast finishes
        if (
          !showDropShield &&
          (e.dataTransfer.types.includes(STAGE_DRAG_MIME) || e.dataTransfer.types.includes('text/plain'))
        ) {
          e.preventDefault();
        }
      }}
      onDrop={!showDropShield ? handleEarlyStageDrop : undefined}
    >
      <div className="sd-grid" style={gridStyle}>
        {cells.map(({ dockPosition, badgeNumber, slot }) => (
          <StageDockTile
            key={slot ? `slot-${slot.slotIndex}` : `virtual-${dockPosition}`}
            dockPosition={dockPosition}
            badgeNumber={badgeNumber}
            slot={slot}
            isLive={slot ? liveSlotSet.has(slot.slotIndex) : false}
            isPinned={slot ? pinnedSlotSet.has(slot.slotIndex) : false}
            isManualPriority={slot ? manualSlotSet.has(slot.slotIndex) : false}
            isHovered={slot ? hoveredSlot === slot.slotIndex : false}
            isFlashing={slot ? flashSlotIndex === slot.slotIndex : false}
            isDraggingSelf={slot ? internalDragSlot === slot.slotIndex : false}
            sessionId={snapshot.sessionId}
            pageTag={pageTag}
            previewHeight={snapshot.effectivePreviewHeight}
            compactFlvBuffer={snapshot.effectiveCompactFlvBuffer}
            suspended={suspended}
            leaseRecoveryEpoch={leaseRecoveryEpoch}
            canRemove={canRemove}
            liveStatus={slot?.channelId ? liveStatuses[slot.channelId] : undefined}
            onPromote={onPromote}
            onRequestPreview={onRequestPreview}
            onTogglePin={onTogglePin}
            onToggleMute={onToggleMute}
            onReload={onReload}
            onRemove={onRemove}
            onOpenPicker={onOpenPicker}
            onHoverChange={onHoverChange}
            onResolvedOfflineChange={onResolvedOfflineChange}
            onInternalDragStart={(slotIndex) => setInternalDragSlot(slotIndex)}
            onInternalDragEnd={() => {
              setInternalDragSlot(null);
              setDropHighlight(null);
            }}
          />
        ))}
      </div>

      {/* Full-coverage transparent shield mounted during cross-window or internal drags */}
      {showDropShield && (
        <div
          className="sd-drop-shield"
          onDragOver={handleShieldDragOver}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDropHighlight(null);
          }}
          onDrop={handleShieldDrop}
        >
          {dropHighlight?.rect && (
            <div
              className="sd-drop-preview-box"
              style={{
                left: dropHighlight.rect.left,
                top: dropHighlight.rect.top,
                width: dropHighlight.rect.width,
                height: dropHighlight.rect.height,
              }}
            >
              <span className="sd-drop-preview-label">{dropHighlight.label}</span>
            </div>
          )}

          <div
            className="sd-append-drop-pill"
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = internalDragSlot !== null ? 'move' : 'copy';
              setDropHighlight({
                target: { kind: 'append' },
                label: internalDragSlot !== null ? '移到副屏末尾' : '追加到副屏末尾',
                rect: null,
              });
            }}
            onDrop={handleAppendDrop}
          >
            <Plus size={14} />
            <span>{internalDragSlot !== null ? '移到末尾' : '追加到末尾'}</span>
          </div>
        </div>
      )}
    </main>
  );
}

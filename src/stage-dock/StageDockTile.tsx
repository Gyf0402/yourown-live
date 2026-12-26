import { memo } from 'react';
import { Plus } from 'lucide-react';
import { MAX_STAGE_DOCK_SLOTS } from '../shared/pane-limits';
import type { StageDockSlotProjection } from '../shared/stage-dock-protocol';
import type { LiveRoomStatus } from '../shared/types';
import { StageStatusCard } from '../renderer/components/StageStatusCard';
import { StagePreviewPlayer } from './StagePreviewPlayer';

export interface StageDockTileProps {
  /** 0-based position in the full dockOrder (may be >= dockOrder.length for virtual empty grid cells). */
  dockPosition: number;
  /** 1..9 hotkey badge on the current page. */
  badgeNumber?: number;
  slot: StageDockSlotProjection | null;
  isLive: boolean;
  isPinned: boolean;
  isManualPriority: boolean;
  isHovered: boolean;
  isFlashing: boolean;
  isDraggingSelf: boolean;
  sessionId: string;
  pageTag: string;
  previewHeight?: 480 | 720;
  compactFlvBuffer: boolean;
  suspended: boolean;
  leaseRecoveryEpoch: number;
  canRemove: boolean;
  liveStatus?: LiveRoomStatus;
  onPromote: (slotIndex: number, bindingGeneration: number) => void;
  onRequestPreview: (slotIndex: number) => void;
  onTogglePin: (slotIndex: number) => void;
  onToggleMute: (slotIndex: number) => void;
  onReload: (slotIndex: number) => void;
  onRemove: (slotIndex: number) => void;
  onOpenPicker: (target: { kind: 'slot'; slotIndex: number } | { kind: 'virtual'; dockPosition: number }) => void;
  onHoverChange: (slotIndex: number | null) => void;
  onResolvedOfflineChange: (slotIndex: number, roomKey: string | null, offline: boolean) => void;
  onInternalDragStart: (slotIndex: number) => void;
  onInternalDragEnd: () => void;
}

export const StageDockTile = memo(function StageDockTile({
  dockPosition,
  badgeNumber,
  slot,
  isLive,
  isPinned,
  isManualPriority,
  isHovered,
  isFlashing,
  isDraggingSelf,
  sessionId,
  pageTag,
  previewHeight,
  compactFlvBuffer,
  suspended,
  leaseRecoveryEpoch,
  canRemove,
  liveStatus,
  onPromote,
  onRequestPreview,
  onTogglePin,
  onToggleMute,
  onReload,
  onRemove,
  onOpenPicker,
  onHoverChange,
  onResolvedOfflineChange,
  onInternalDragStart,
  onInternalDragEnd,
}: StageDockTileProps) {
  const occupied = Boolean(slot && (slot.platform || slot.channelId || slot.roomId));

  // Last-page cells beyond MAX_STAGE_DOCK_SLOTS (81) are non-interactive inert placeholders
  if (!slot && dockPosition >= MAX_STAGE_DOCK_SLOTS) {
    return <div className="sd-tile is-overflow-placeholder" aria-hidden="true" />;
  }

  // Virtual empty cell OR allocated empty slot -> quick channel picker trigger
  if (!slot || !occupied) {
    return (
      <div
        className={`sd-tile is-empty${isFlashing ? ' is-flash' : ''}`}
        data-dock-position={dockPosition}
        data-slot-index={slot ? slot.slotIndex : undefined}
        role="button"
        tabIndex={0}
        onClick={() =>
          onOpenPicker(
            slot
              ? { kind: 'slot', slotIndex: slot.slotIndex }
              : { kind: 'virtual', dockPosition }
          )
        }
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpenPicker(
              slot
                ? { kind: 'slot', slotIndex: slot.slotIndex }
                : { kind: 'virtual', dockPosition }
            );
          }
        }}
        title="点击选择直播间，或从主窗口侧栏直接拖入"
      >
        <div className="sd-empty-tile-inner">
          <Plus size={20} />
          <span>添加直播间</span>
          {badgeNumber !== undefined && <span className="sd-empty-index">#{badgeNumber}</span>}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`sd-tile${isLive ? ' is-live' : ' is-card'}${isFlashing ? ' is-flash' : ''}${
        isDraggingSelf ? ' is-dragging' : ''
      }`}
      data-dock-position={dockPosition}
      data-slot-index={slot.slotIndex}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-livehub-dock-slot', String(slot.slotIndex));
        e.dataTransfer.effectAllowed = 'move';
        onInternalDragStart(slot.slotIndex);
      }}
      onDragEnd={onInternalDragEnd}
      onMouseEnter={() => {
        if (!isLive && slot.directEligible && !slot.paused && !slot.castSuspended) {
          onHoverChange(slot.slotIndex);
        }
      }}
      onMouseLeave={() => onHoverChange(null)}
    >
      {isLive ? (
        <StagePreviewPlayer
          slot={slot}
          sessionId={sessionId}
          pageTag={pageTag}
          badgeNumber={badgeNumber}
          previewHeight={previewHeight}
          compactFlvBuffer={compactFlvBuffer}
          priority={isManualPriority ? 'manual' : isHovered ? 'hover' : 'page'}
          suspended={suspended}
          leaseRecoveryEpoch={leaseRecoveryEpoch}
          liveStatus={liveStatus}
          isPinned={isPinned}
          canRemove={canRemove}
          onPromote={onPromote}
          onToggleMute={onToggleMute}
          onTogglePin={onTogglePin}
          onReload={onReload}
          onRemove={onRemove}
          onResolvedOfflineChange={onResolvedOfflineChange}
        />
      ) : (
        <StageStatusCard
          slotIndex={slot.slotIndex}
          badgeNumber={badgeNumber}
          platform={slot.platform}
          title={slot.title}
          mode={slot.mode}
          liveStatus={liveStatus}
          muted={slot.effectiveMuted}
          paused={slot.paused}
          castSuspended={slot.castSuspended}
          canLoadPreview={slot.directEligible && !slot.paused && !slot.castSuspended}
          isPinned={isPinned}
          onPromote={(idx) => onPromote(idx, slot.bindingGeneration)}
          onLoadPreview={onRequestPreview}
          onTogglePin={onTogglePin}
          onToggleMute={onToggleMute}
          onRemove={canRemove ? onRemove : undefined}
        />
      )}
    </div>
  );
});

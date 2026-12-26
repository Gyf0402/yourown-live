import type { MouseEvent } from 'react';
import { Globe, MonitorPlay, Pin, PinOff, Play, Tv, Volume2, VolumeX, X } from 'lucide-react';
import { getChannelPlatformMeta } from '../../shared/platforms';
import type { ChannelPlatform, LiveRoomStatus, PaneViewMode } from '../../shared/types';

export interface StageStatusCardProps {
  slotIndex: number;
  badgeNumber?: number;
  platform: ChannelPlatform | null;
  title: string;
  mode: PaneViewMode;
  liveStatus?: LiveRoomStatus;
  muted?: boolean;
  paused?: boolean;
  castSuspended?: boolean;
  /** True when the slot can be loaded into live preview (i.e. over decode budget, not web/cast). */
  canLoadPreview?: boolean;
  isPinned?: boolean;
  compact?: boolean;
  onPromote: (slotIndex: number) => void;
  onLoadPreview?: (slotIndex: number) => void;
  onTogglePin?: (slotIndex: number) => void;
  onToggleMute?: (slotIndex: number) => void;
  onRemove?: (slotIndex: number) => void;
}

function resolveStatusChip(
  platform: ChannelPlatform | null,
  mode: PaneViewMode,
  liveStatus: LiveRoomStatus | undefined,
  paused: boolean,
  castSuspended: boolean
): { label: string; tone: 'live' | 'replay' | 'offline' | 'web' | 'cast' | 'paused' | 'idle' } {
  if (castSuspended) return { label: '电视播放中', tone: 'cast' };
  if (platform === 'web' || mode === 'full') return { label: '网页模式', tone: 'web' };
  if (paused) return { label: '已暂停', tone: 'paused' };
  if (!liveStatus || liveStatus.status === 'unknown') return { label: '待机状态卡', tone: 'idle' };
  if (liveStatus.status === 'live') {
    return { label: liveStatus.stale ? '直播中(缓存)' : '直播中', tone: 'live' };
  }
  if (liveStatus.status === 'replay') return { label: '轮播中', tone: 'replay' };
  return { label: '未开播', tone: 'offline' };
}

/**
 * Lightweight status card for stage dock tiles that are outside the active decode cap,
 * in web/full mode, paused, or cast-suspended. Clicking the card promotes directly to Main.
 */
export function StageStatusCard({
  slotIndex,
  badgeNumber,
  platform,
  title,
  mode,
  liveStatus,
  muted = true,
  paused = false,
  castSuspended = false,
  canLoadPreview = false,
  isPinned = false,
  compact = false,
  onPromote,
  onLoadPreview,
  onTogglePin,
  onToggleMute,
  onRemove,
}: StageStatusCardProps) {
  const platformMeta = platform ? getChannelPlatformMeta(platform) : null;
  const chip = resolveStatusChip(platform, mode, liveStatus, paused, castSuspended);
  const displayName = liveStatus?.anchorName?.trim() || title || `画面 ${slotIndex + 1}`;
  const roomSubtitle =
    liveStatus?.title?.trim() && liveStatus.title.trim() !== displayName
      ? liveStatus.title.trim()
      : platform === 'web' || mode === 'full'
        ? '点击切到主屏以网页打开'
        : castSuspended
          ? '点击切到主屏查看投屏状态'
          : '点击直接切到主屏播放';

  const stopAnd = (fn?: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    fn?.();
  };

  return (
    <div
      className={`stage-status-card tone-${chip.tone}${compact ? ' is-compact' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => onPromote(slotIndex)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPromote(slotIndex);
        }
      }}
      title={`点击将「${displayName}」切到主画面`}
    >
      <div className="stage-status-card-head">
        <div className="stage-status-card-badges">
          {badgeNumber !== undefined && (
            <span className="stage-status-index" title={`快捷键 ${badgeNumber}`}>
              {badgeNumber}
            </span>
          )}
          <span className={`stage-status-chip tone-${chip.tone}`}>
            {chip.tone === 'web' && <Globe size={11} />}
            {chip.tone === 'cast' && <Tv size={11} />}
            <span>{chip.label}</span>
          </span>
        </div>

        <div className="stage-status-card-meta-right">
          {platformMeta && (
            <span
              className="stage-status-platform"
              style={{ color: platformMeta.color }}
            >
              {platformMeta.shortName}
            </span>
          )}
          {onToggleMute && !castSuspended && (
            <button
              type="button"
              className="stage-status-icon-btn"
              title={muted ? '取消静音' : '静音'}
              onClick={stopAnd(() => onToggleMute(slotIndex))}
            >
              {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
            </button>
          )}
          {onRemove && (
            <button
              type="button"
              className="stage-status-icon-btn is-danger"
              title="移除此副屏"
              onClick={stopAnd(() => onRemove(slotIndex))}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="stage-status-card-body">
        <div className="stage-status-card-title" title={displayName}>
          {displayName}
        </div>
        <div className="stage-status-card-subtitle" title={roomSubtitle}>
          {roomSubtitle}
        </div>
      </div>

      <div className="stage-status-card-actions">
        {canLoadPreview && onLoadPreview && (
          <button
            type="button"
            className="stage-status-action-btn"
            onClick={stopAnd(() => onLoadPreview(slotIndex))}
            title="申请并发预览名额加载实时画面"
          >
            <Play size={11} />
            <span>加载预览</span>
          </button>
        )}
        {canLoadPreview && onTogglePin && (
          <button
            type="button"
            className={`stage-status-icon-btn${isPinned ? ' is-active' : ''}`}
            onClick={stopAnd(() => onTogglePin(slotIndex))}
            title={isPinned ? '取消固定预览' : '固定保留在解码预算中'}
          >
            {isPinned ? <PinOff size={12} /> : <Pin size={12} />}
          </button>
        )}
        <button
          type="button"
          className="stage-status-action-btn is-primary"
          onClick={stopAnd(() => onPromote(slotIndex))}
          title="切换到主画面"
        >
          <MonitorPlay size={11} />
          <span>切主屏</span>
        </button>
      </div>
    </div>
  );
}

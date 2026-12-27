import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Loader2,
  MonitorPlay,
  Pin,
  PinOff,
  RefreshCw,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { getChannelPlatformMeta, isLivePlatform } from '../shared/platforms';
import { getStreamerWatchKey } from '../shared/watch-stats';
import type { StageDockSlotProjection } from '../shared/stage-dock-protocol';
import type { DirectStreamRequest, LiveRoomStatus, PlatformId } from '../shared/types';
import { DirectPlayer } from '../renderer/components/DirectPlayer';
import { useDirectStreamResolver } from '../renderer/playback/useDirectStreamResolver';
import { usePlaybackLease, type PlaybackLeaseBridge } from '../renderer/playback/usePlaybackLease';

export interface StagePreviewPlayerProps {
  slot: StageDockSlotProjection;
  sessionId: string;
  pageTag: string;
  badgeNumber?: number;
  previewHeight?: 480 | 720;
  compactFlvBuffer: boolean;
  priority: 'manual' | 'page' | 'hover';
  suspended: boolean;
  leaseRecoveryEpoch: number;
  liveStatus?: LiveRoomStatus;
  isPinned: boolean;
  canRemove: boolean;
  onPromote: (slotIndex: number, bindingGeneration: number) => void;
  onToggleMute: (slotIndex: number) => void;
  onTogglePin: (slotIndex: number) => void;
  onReload: (slotIndex: number) => void;
  onRemove: (slotIndex: number) => void;
  onResolvedOfflineChange?: (slotIndex: number, roomKey: string | null, offline: boolean) => void;
}

export const StagePreviewPlayer = memo(function StagePreviewPlayer({
  slot,
  sessionId,
  pageTag,
  badgeNumber,
  previewHeight,
  compactFlvBuffer,
  priority,
  suspended,
  leaseRecoveryEpoch,
  liveStatus,
  isPinned,
  canRemove,
  onPromote,
  onToggleMute,
  onTogglePin,
  onReload,
  onRemove,
  onResolvedOfflineChange,
}: StagePreviewPlayerProps) {
  const [playError, setPlayError] = useState<string | null>(null);
  const [isActivelyPlaying, setIsActivelyPlaying] = useState(false);
  const [fallbackResetSeq, setFallbackResetSeq] = useState(0);
  const [leaseRetryEpoch, setLeaseRetryEpoch] = useState(0);
  const heartbeatWatchdogRef = useRef<number | null>(null);
  const platform: PlatformId | null =
    slot.platform && isLivePlatform(slot.platform) ? slot.platform : null;
  const roomId = slot.roomId ?? null;
  const roomKey = platform && roomId ? getStreamerWatchKey(platform, roomId) : null;

  const clearHeartbeatWatchdog = useCallback(() => {
    if (heartbeatWatchdogRef.current !== null) {
      window.clearTimeout(heartbeatWatchdogRef.current);
      heartbeatWatchdogRef.current = null;
    }
  }, []);

  const bumpPlayingHeartbeat = useCallback(() => {
    setIsActivelyPlaying(true);
    setPlayError(null);
    clearHeartbeatWatchdog();
    // Same 4s heartbeat timeout protection as Main Window LivePane: stops WatchStats when stalled/ended
    heartbeatWatchdogRef.current = window.setTimeout(() => {
      heartbeatWatchdogRef.current = null;
      setIsActivelyPlaying(false);
    }, 4000);
  }, [clearHeartbeatWatchdog]);

  useEffect(() => () => clearHeartbeatWatchdog(), [clearHeartbeatWatchdog]);

  const dockLeaseBridge = useMemo<PlaybackLeaseBridge | null>(() => {
    const api = typeof window !== 'undefined' ? window.stageDock : undefined;
    if (!api) return null;
    return {
      acquire: (req) => api.acquirePlaybackLease(req),
      release: (leaseId) => api.releasePlaybackLease(leaseId),
      subscribeRevoke: (listener) => api.onRevokeLeases(listener),
    };
  }, []);

  const leaseEnabled = Boolean(
    !suspended && !slot.paused && !slot.castSuspended && slot.directEligible && roomKey && sessionId
  );

  const lease = usePlaybackLease({
    enabled: leaseEnabled,
    slotIndex: slot.slotIndex,
    roomKey,
    bindingGeneration: slot.bindingGeneration,
    sessionId,
    recoveryEpoch: leaseRecoveryEpoch + slot.reloadTick + leaseRetryEpoch,
    bridge: dockLeaseBridge,
    onRevoked: () => {
      clearHeartbeatWatchdog();
      setIsActivelyPlaying(false);
    },
  });

  const leaseIdRef = useRef<string | null>(null);
  leaseIdRef.current = lease.leaseId;

  const resolvePreviewFn = useCallback(
    async (req: DirectStreamRequest) => {
      const api = window.stageDock;
      const curLeaseId = leaseIdRef.current;
      if (!api || !curLeaseId) {
        return {
          ok: false,
          platform: req.platform,
          roomId: req.roomId,
          status: 'error' as const,
          referer: '',
          qualities: [],
          lines: [],
          error: 'PREVIEW_CANCELLED',
        };
      }
      return api.requestPreviewStream({
        leaseId: curLeaseId,
        slotIndex: slot.slotIndex,
        previewHeight: req.previewHeight,
        priority,
        supportsHevc: req.supportsHevc,
        supportedCodecs: req.supportedCodecs,
        supportedContainers: req.supportedContainers,
        pageTag,
      });
    },
    [slot.slotIndex, priority, pageTag]
  );

  const resolver = useDirectStreamResolver({
    enabled: Boolean(lease.leaseId && !suspended && !slot.paused && !slot.castSuspended),
    platform,
    roomId,
    previewHeight,
    reloadTick: slot.reloadTick,
    platformReloadEpoch: slot.platformReloadEpoch,
    resolveFn: resolvePreviewFn,
  });

  useEffect(() => {
    clearHeartbeatWatchdog();
    setPlayError(null);
    setIsActivelyPlaying(false);
  }, [lease.leaseId, roomKey, slot.reloadTick, clearHeartbeatWatchdog]);

  // Report resolved offline/replay status back to StageDockApp so offline rooms yield auto-decode slots
  useEffect(() => {
    if (!onResolvedOfflineChange || !roomKey || !resolver.stream) return;
    if (!resolver.stream.ok && (resolver.stream.status === 'offline' || resolver.stream.status === 'replay')) {
      onResolvedOfflineChange(slot.slotIndex, roomKey, true);
    } else if (resolver.stream.ok) {
      onResolvedOfflineChange(slot.slotIndex, roomKey, false);
    }
  }, [onResolvedOfflineChange, roomKey, resolver.stream, slot.slotIndex]);

  // Report watch stats strictly gated by active dock lease & active video playback
  useEffect(() => {
    const api = window.stageDock;
    const activeLeaseId = lease.leaseId;
    if (!api || !activeLeaseId || !platform || !roomId) return;

    const eligible =
      isActivelyPlaying &&
      !suspended &&
      !slot.paused &&
      !slot.castSuspended &&
      Boolean(resolver.stream?.ok) &&
      !playError;

    if (!eligible) {
      void api.reportWatchStats(activeLeaseId, slot.slotIndex, null).catch(() => {});
      return;
    }

    void api
      .reportWatchStats(activeLeaseId, slot.slotIndex, {
        slotIndex: slot.slotIndex,
        platform,
        roomId,
        hostId: resolver.stream?.hostId,
        channelId: slot.channelId,
        displayName: resolver.stream?.anchorName || slot.title,
        title: resolver.stream?.title || liveStatus?.title,
        category: resolver.stream?.category || liveStatus?.category,
        unmuted: !slot.effectiveMuted,
        solo: false,
      })
      .catch(() => {});

    return () => {
      void api.reportWatchStats(activeLeaseId, slot.slotIndex, null).catch(() => {});
    };
  }, [
    lease.leaseId,
    isActivelyPlaying,
    suspended,
    slot.paused,
    slot.castSuspended,
    slot.slotIndex,
    slot.channelId,
    slot.title,
    slot.effectiveMuted,
    platform,
    roomId,
    resolver.stream?.ok,
    resolver.stream?.hostId,
    resolver.stream?.anchorName,
    resolver.stream?.title,
    resolver.stream?.category,
    liveStatus?.title,
    liveStatus?.category,
    playError,
  ]);

  const platformMeta = slot.platform ? getChannelPlatformMeta(slot.platform) : null;
  const displayName = liveStatus?.anchorName || resolver.stream?.anchorName || slot.title;

  const handlePlaying = useCallback(() => {
    bumpPlayingHeartbeat();
  }, [bumpPlayingHeartbeat]);

  const handlePlaybackSample = useCallback(
    (sample: { paused: boolean; readyState: number }) => {
      // Do NOT pump heartbeat here: DirectPlayer fires onPlaybackSample even while stalled!
      // Only clear WatchStats immediately when paused/unready; onPlaying is sole heartbeat pumper.
      if (sample.paused || sample.readyState < 2) {
        clearHeartbeatWatchdog();
        setIsActivelyPlaying(false);
      }
    },
    [clearHeartbeatWatchdog]
  );

  const handlePlayerError = useCallback(
    (reason: string) => {
      clearHeartbeatWatchdog();
      setIsActivelyPlaying(false);
      setPlayError(reason);
    },
    [clearHeartbeatWatchdog]
  );

  const handleAutoReconnect = useCallback(() => {
    clearHeartbeatWatchdog();
    setIsActivelyPlaying(false);
    setFallbackResetSeq((s) => s + 1);
    resolver.retry();
  }, [clearHeartbeatWatchdog, resolver]);

  const stopAnd = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  return (
    <div
      className="sd-preview-player"
      onClick={() => onPromote(slot.slotIndex, slot.bindingGeneration)}
      title={`点击将「${displayName}」切到主画面`}
    >
      {lease.leaseId && resolver.stream?.ok && platform && roomId ? (
        <DirectPlayer
          slotIndex={slot.slotIndex}
          platform={platform}
          roomId={roomId}
          anchorName={resolver.stream.anchorName || displayName}
          roomTitle={resolver.stream.title}
          avatarUrl={resolver.stream.avatarUrl}
          coverUrl={resolver.stream.coverUrl}
          streamKey={`${slot.slotIndex}:${roomKey}:${resolver.streamSeq}`}
          flvUrl={resolver.stream.flvUrl}
          flvFallbackUrl={resolver.stream.flvFallbackUrl}
          hlsUrl={resolver.stream.hlsUrl}
          compactFlvBuffer={compactFlvBuffer}
          streamCodec={resolver.stream.flvCodec ?? resolver.stream.hlsCodec}
          compactDock
          previewMode
          muted={slot.effectiveMuted}
          volume={slot.volume}
          fitMode="contain"
          isObscured={suspended}
          isPriorityPane={false}
          suspended={suspended || !lease.leaseId}
          reloadToken={slot.reloadTick + resolver.streamSeq}
          fallbackResetToken={fallbackResetSeq}
          danmakuEnabled={false}
          onToggleMute={() => onToggleMute(slot.slotIndex)}
          onReload={() => onReload(slot.slotIndex)}
          onAutoReconnect={handleAutoReconnect}
          onPlaying={handlePlaying}
          onPlaybackSample={handlePlaybackSample}
          onError={handlePlayerError}
        />
      ) : (
        <div className="sd-preview-placeholder">
          {lease.status === 'acquiring' || resolver.loading ? (
            <>
              <Loader2 size={18} className="sd-spin" />
              <span>{lease.status === 'acquiring' ? '切换播放通道…' : '加载预览中…'}</span>
            </>
          ) : (
            <>
              <span className="sd-preview-error-text">
                {playError || resolver.error || (lease.deniedReason === 'cast-suspended' ? '电视端播放中' : '等待预览流')}
              </span>
              <button
                type="button"
                className="sd-mini-retry-btn"
                onClick={stopAnd(() => {
                  setPlayError(null);
                  setLeaseRetryEpoch((n) => n + 1);
                  resolver.retry();
                })}
              >
                <RefreshCw size={11} />
                <span>重试</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Compact top overlay HUD */}
      <div className="sd-tile-hud-top">
        <div className="sd-tile-hud-left">
          {badgeNumber !== undefined && (
            <span className="sd-tile-hotkey" title={`数字键 ${badgeNumber} 速切主屏`}>
              {badgeNumber}
            </span>
          )}
          {platformMeta && (
            <span className="sd-tile-plat" style={{ color: platformMeta.color }}>
              {platformMeta.shortName}
            </span>
          )}
          <span className="sd-tile-title">{displayName}</span>
        </div>

        <div className="sd-tile-hud-actions">
          <button
            type="button"
            className={`sd-hud-btn${isPinned ? ' active' : ''}`}
            title={isPinned ? '取消固定预览' : '固定在解码预算中'}
            onClick={stopAnd(() => onTogglePin(slot.slotIndex))}
          >
            {isPinned ? <PinOff size={12} /> : <Pin size={12} />}
          </button>
          <button
            type="button"
            className="sd-hud-btn"
            title={slot.effectiveMuted ? '取消静音' : '静音'}
            onClick={stopAnd(() => onToggleMute(slot.slotIndex))}
          >
            {slot.effectiveMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
          </button>
          <button
            type="button"
            className="sd-hud-btn"
            title="刷新预览流"
            onClick={stopAnd(() => onReload(slot.slotIndex))}
          >
            <RefreshCw size={12} />
          </button>
          {canRemove && (
            <button
              type="button"
              className="sd-hud-btn is-danger"
              title="移除此副屏"
              onClick={stopAnd(() => onRemove(slot.slotIndex))}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Subtle hover cue */}
      <div className="sd-tile-promote-pill" aria-hidden="true">
        <MonitorPlay size={12} />
        <span>切到主屏</span>
      </div>
    </div>
  );
});

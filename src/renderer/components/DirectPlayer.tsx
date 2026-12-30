import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AudioLines,
  Camera,
  Globe,
  KeyRound,
  Maximize2,
  MessageSquare,
  MessageSquareOff,
  Minimize2,
  MoreHorizontal,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Scan,
  Send,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import Hls, { type LevelDetails } from 'hls.js';
import mpegts from 'mpegts.js';
import { DOUYU_LIVE_RANGE_UNSUPPORTED, DouyuFlvLoader } from '../player/douyu-flv-loader';
import { HuyaHevcLoader } from '../player/huya-hevc-loader';
import {
  estimateFlvDefaultBufferSeconds,
  getBufferedDelayTarget,
  getRoomPlaybackDelaySeconds,
} from '../../shared/room-playback-delay';
import { PlaybackDanmakuQueue } from '../../shared/playback-danmaku-queue';
import { flvBackBuffer, startupTimeoutTicks } from '../../shared/playback-policy';
import { getStreamerWatchKey } from '../../shared/watch-stats';
import { normalizeMiniChatRoomKey } from '../../shared/mini-chat-position';
import {
  PLATFORMS,
  getChannelPlatformMeta,
  getDirectDanmakuMaxLength,
  isUniformBlankVideoFrame,
  supportsDirectDanmaku,
  supportsDirectDanmakuSend,
} from '../../shared/platforms';
import { resolveMiniControlDensity } from '../../shared/mini-window';
import {
  VOLUME_MAX_PERCENT,
  clampVolume,
  formatVolumePercent,
  isVolumeBoosted,
  needsVolumeBoostConfirm,
  stepVolumeByDelta,
  toNativeMediaVolume,
  toVolumeBoostGain,
} from '../../shared/volume';
import type {
  CastStreamLoaderType,
  ChannelPlatform,
  DanmakuArea,
  DanmakuMode,
  DanmakuStatusEvent,
  PlatformAuthInfo,
  PlatformId,
  SendDanmakuResult,
  StreamOptionItem,
  SuperChatEvent,
  SuperChatSnapshot,
  VideoFitMode,
} from '../../shared/types';
import { DanmakuOverlay, type DanmakuBatchSubscriber, type DanmakuSendState } from './DanmakuOverlay';
import { DanmakuSettingsPopover } from './DanmakuSettingsPopover';
import { SuperChatPanel } from './SuperChatPanel';
import { VolumeBoostConfirmDialog, VolumeBoostPopover } from './VolumeBoostPopover';

interface MiniSwitchablePaneOption {
  slotIndex: number;
  title: string;
  platform: ChannelPlatform | null;
}

type AudioRoutingMode = 'disconnected' | 'bypass' | 'normalize' | 'boost' | 'normalize+boost';

interface VideoAudioNodes {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  agcGain: GainNode;
  boostGain: GainNode;
  compressor: DynamicsCompressorNode;
  sampleBuf: Float32Array<ArrayBuffer>;
  currentGain: number;
  routingMode: AudioRoutingMode;
}

let sharedAudioCtx: AudioContext | null = null;
const videoAudioMap = new WeakMap<HTMLVideoElement, VideoAudioNodes>();

function resolveAudioRoutingMode(
  volumeNormalize: boolean,
  volume: number
): Exclude<AudioRoutingMode, 'disconnected'> {
  const boosted = isVolumeBoosted(volume);
  if (volumeNormalize && boosted) return 'normalize+boost';
  if (volumeNormalize) return 'normalize';
  if (boosted) return 'boost';
  return 'bypass';
}

function getOrCreateSharedAudioContext(): AudioContext | null {
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new Ctor();
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

function applyCompressorParams(compressor: DynamicsCompressorNode, boosted: boolean): void {
  if (boosted) {
    compressor.threshold.value = -2;
    compressor.knee.value = 6;
    compressor.ratio.value = 12;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.12;
  } else {
    compressor.threshold.value = -10;
    compressor.knee.value = 12;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.2;
  }
}

function getOrAttachAudioNodes(video: HTMLVideoElement, ctx: AudioContext): VideoAudioNodes | null {
  const existing = videoAudioMap.get(video);
  if (existing && existing.ctx.state !== 'closed') return existing;
  try {
    // Prepare all auxiliary nodes BEFORE the one-shot createMediaElementSource(video) call
    // so an initialization failure never strands an unconnected MediaElementAudioSourceNode.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const agcGain = ctx.createGain();
    agcGain.gain.value = 1;
    const boostGain = ctx.createGain();
    boostGain.gain.value = 1;
    const compressor = ctx.createDynamicsCompressor();
    applyCompressorParams(compressor, false);
    const sampleBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));

    // CRITICAL: createMediaElementSource can only be called ONCE per <video> element lifetime
    const source = ctx.createMediaElementSource(video);
    const nodes: VideoAudioNodes = {
      ctx,
      source,
      analyser,
      agcGain,
      boostGain,
      compressor,
      sampleBuf,
      currentGain: 1,
      routingMode: 'disconnected',
    };
    videoAudioMap.set(video, nodes);
    try {
      source.connect(ctx.destination);
      nodes.routingMode = 'bypass';
    } catch {
      // Leave disconnected for setAudioRouting to establish routing
    }
    return nodes;
  } catch {
    return null;
  }
}

function resetLoudnessGain(nodes: VideoAudioNodes): void {
  nodes.currentGain = 1;
  try {
    nodes.agcGain.gain.cancelScheduledValues(nodes.ctx.currentTime);
    nodes.agcGain.gain.setValueAtTime(1, nodes.ctx.currentTime);
  } catch {
    nodes.agcGain.gain.value = 1;
  }
}

function resetBoostGain(nodes: VideoAudioNodes): void {
  try {
    nodes.boostGain.gain.cancelScheduledValues(nodes.ctx.currentTime);
    nodes.boostGain.gain.setValueAtTime(1, nodes.ctx.currentTime);
  } catch {
    nodes.boostGain.gain.value = 1;
  }
}

function applyBoostGain(nodes: VideoAudioNodes, volume: number): void {
  const gain = toVolumeBoostGain(volume);
  try {
    if (typeof nodes.boostGain.gain.setTargetAtTime === 'function') {
      nodes.boostGain.gain.setTargetAtTime(gain, nodes.ctx.currentTime, 0.015);
      return;
    }
  } catch {
    // Fall back to direct value assignment
  }
  nodes.boostGain.gain.value = gain;
}

function disconnectAudioNodes(nodes: VideoAudioNodes): void {
  try {
    nodes.source.disconnect();
    nodes.analyser.disconnect();
    nodes.agcGain.disconnect();
    nodes.boostGain.disconnect();
    nodes.compressor.disconnect();
  } catch {
    // Ignore disconnect errors
  }
  nodes.routingMode = 'disconnected';
}

function setAudioRouting(
  nodes: VideoAudioNodes,
  nextMode: Exclude<AudioRoutingMode, 'disconnected'>,
  volume: number,
  resetAgc = false
): void {
  const prevMode = nodes.routingMode;
  if (nextMode === 'bypass') {
    if (prevMode !== 'bypass') {
      disconnectAudioNodes(nodes);
      resetLoudnessGain(nodes);
      resetBoostGain(nodes);
      nodes.source.connect(nodes.ctx.destination);
      nodes.routingMode = 'bypass';
    }
    return;
  }

  const enableNormalize = nextMode === 'normalize' || nextMode === 'normalize+boost';
  const enableBoost = nextMode === 'boost' || nextMode === 'normalize+boost';
  const wasNormalize = prevMode === 'normalize' || prevMode === 'normalize+boost';
  const needsTopologyChange =
    prevMode === 'disconnected' ||
    prevMode === 'bypass' ||
    (prevMode === 'boost' && enableNormalize) ||
    (wasNormalize && nextMode === 'boost');

  if (needsTopologyChange) {
    disconnectAudioNodes(nodes);
    try {
      if (enableNormalize) {
        nodes.source.connect(nodes.analyser);
      }
      nodes.source.connect(nodes.agcGain);
      nodes.agcGain.connect(nodes.boostGain);
      nodes.boostGain.connect(nodes.compressor);
      nodes.compressor.connect(nodes.ctx.destination);
    } catch {
      disconnectAudioNodes(nodes);
      try {
        nodes.source.connect(nodes.ctx.destination);
        nodes.routingMode = 'bypass';
      } catch {
        // Ignore fallback error
      }
      return;
    }
  }

  if (!enableNormalize || !wasNormalize || resetAgc) {
    resetLoudnessGain(nodes);
  }
  applyCompressorParams(nodes.compressor, enableBoost);
  if (enableBoost) {
    applyBoostGain(nodes, volume);
  } else {
    resetBoostGain(nodes);
  }
  nodes.routingMode = nextMode;
}

interface DirectPlayerProps {
  slotIndex: number;
  platform?: PlatformId;
  roomId?: string;
  anchorName?: string;
  roomTitle?: string;
  avatarUrl?: string;
  coverUrl?: string;
  isPlatformLoggedIn?: boolean;
  danmakuAuth?: PlatformAuthInfo['danmakuAuth'];
  streamKey?: string;
  flvUrl?: string;
  flvFallbackUrl?: string;
  hlsUrl?: string;
  playbackDelaySeconds?: number;
  compactFlvBuffer?: boolean;
  positionRoomKey?: string;
  positionRoomAliasKey?: string;
  loaderType?: 'auto' | CastStreamLoaderType;
  tvMode?: boolean;
  padMode?: boolean;
  stageInert?: boolean;
  touchLocked?: boolean;
  onToggleTouchLock?: () => void;
  canControlVolume?: boolean;
  mediaEpoch?: number;
  onSendDanmaku?: (platform: PlatformId, roomId: string, text: string) => Promise<SendDanmakuResult>;
  onScreenshotDataUrl?: (dataUrl: string) => Promise<boolean>;
  superChatSubscribe?: (slotIndex: number, listener: (event: SuperChatEvent) => void) => () => void;
  superChatLoadSnapshot?: (slotIndex: number) => Promise<SuperChatSnapshot | null>;
  superChatResyncToken?: number;
  danmakuDeliveryRoomKey?: string;
  externalPaused?: boolean;
  onUserPausedChange?: (paused: boolean) => void;
  streamCodec?: 'avc' | 'hevc' | 'av1';
  onPadControlsChange?: (visible: boolean) => void;
  compactDock?: boolean;
  /** Lightweight preview mode for high-density StageDock tiles (no danmaku/SC/controls/window.livehub). */
  previewMode?: boolean;
  muted: boolean;
  volume?: number;
  volumeSyncSeq?: number;
  volumeNormalize?: boolean;
  fitMode?: VideoFitMode;
  isObscured?: boolean;
  isPriorityPane?: boolean;
  suspended?: boolean;
  reloadToken: number;
  navigationGeneration?: number;
  getNavigationGeneration?: () => number;
  fallbackResetToken?: number;
  danmakuEnabled?: boolean;
  danmakuArea?: DanmakuArea;
  danmakuOpacity?: number;
  danmakuFontSize?: number;
  danmakuFontScale?: number;
  danmakuSpeed?: number;
  danmakuMode?: DanmakuMode;
  danmakuBlockKeywords?: string[];
  danmakuShowSuperChat?: boolean;
  danmakuStatus?: DanmakuStatusEvent | null;
  danmakuSubscribeBatch?: DanmakuBatchSubscriber;
  onLoginPlatform?: (platform: PlatformId) => void;
  onSwitchToWebMode?: () => void;
  onReconnectDanmaku?: () => void;
  onChangeVolume?: (volume: number) => void;
  onToggleFitMode?: () => void;
  onToggleDanmaku?: () => void;
  onChangeDanmakuArea?: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity?: (opacity: number) => void;
  onChangeDanmakuFontSize?: (size: number) => void;
  onChangeDanmakuSpeed?: (speed: number) => void;
  onChangeDanmakuMode?: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords?: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat?: (show: boolean) => void;
  onToggleMute: () => void;
  onReload: () => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  miniMode?: boolean;
  miniAlwaysOnTop?: boolean;
  miniSwitchablePanes?: ReadonlyArray<MiniSwitchablePaneOption>;
  miniQualities?: ReadonlyArray<StreamOptionItem>;
  miniActiveQualityId?: string;
  renderMiniTopBar?: (opts: {
    width: number;
    idleHidden: boolean;
    onControlsHoverChange: (hovered: boolean) => void;
  }) => React.ReactNode;
  onEnterMiniMode?: () => void;
  onExitMiniMode?: () => void;
  onToggleMiniAlwaysOnTop?: () => void;
  onSwitchMiniSlot?: (slotIndex: number) => void;
  onSelectMiniQuality?: (qualityId: string) => void;
  onAutoReconnect?: (reason?: string, mediaEpoch?: number) => void;
  onFlvFallback?: () => void;
  onPlaying?: () => void;
  onStats?: (stats: { protocol: 'FLV' | 'HLS'; latencySec: number | null; resolution?: string }) => void;
  onPlaybackSample?: (sample: {
    currentTime: number;
    paused: boolean;
    muted: boolean;
    readyState: number;
    videoWidth: number;
    videoHeight: number;
    protocol: 'FLV' | 'HLS';
    latencySec: number | null;
  }) => void;
  paneIdleManaged?: boolean;
  panePointerIdleRef?: React.RefObject<boolean>;
  paneHoveredRef?: React.RefObject<boolean>;
  paneWakeSeq?: number;
  onWindowedControlsLockChange?: (locked: boolean) => void;
  onError?: (reason: string, mediaEpoch?: number) => void;
}

export function DirectPlayer({
  slotIndex,
  platform,
  roomId,
  anchorName,
  roomTitle,
  avatarUrl,
  coverUrl,
  isPlatformLoggedIn = false,
  danmakuAuth,
  streamKey = '',
  flvUrl,
  flvFallbackUrl,
  hlsUrl,
  playbackDelaySeconds = 0,
  compactFlvBuffer = false,
  positionRoomKey,
  positionRoomAliasKey,
  loaderType = 'auto',
  tvMode = false,
  padMode = false,
  stageInert = false,
  touchLocked = false,
  onToggleTouchLock,
  canControlVolume = true,
  onSendDanmaku,
  onScreenshotDataUrl,
  superChatSubscribe,
  superChatLoadSnapshot,
  superChatResyncToken,
  danmakuDeliveryRoomKey,
  externalPaused,
  onUserPausedChange,
  streamCodec,
  onPadControlsChange,
  compactDock = false,
  previewMode = false,
  muted,
  volume: controlledVolume = 1,
  volumeSyncSeq = 0,
  volumeNormalize = false,
  fitMode = 'contain',
  isObscured = false,
  isPriorityPane = true,
  suspended = false,
  reloadToken,
  mediaEpoch = reloadToken,
  fallbackResetToken = 0,
  danmakuEnabled = true,
  danmakuArea = 'half',
  danmakuOpacity = 0.85,
  danmakuFontSize = 18,
  danmakuFontScale,
  danmakuSpeed = 1,
  danmakuMode = 'scroll',
  danmakuBlockKeywords = [],
  danmakuShowSuperChat = true,
  danmakuStatus = null,
  danmakuSubscribeBatch,
  onLoginPlatform,
  onSwitchToWebMode,
  onReconnectDanmaku,
  onChangeVolume,
  onToggleFitMode,
  onToggleDanmaku,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  onToggleMute,
  onReload,
  isFullscreen: controlledFullscreen,
  onToggleFullscreen,
  miniMode = false,
  miniAlwaysOnTop = true,
  miniSwitchablePanes,
  miniQualities,
  miniActiveQualityId,
  renderMiniTopBar,
  onEnterMiniMode,
  onExitMiniMode,
  onToggleMiniAlwaysOnTop,
  onSwitchMiniSlot,
  onSelectMiniQuality,
  onAutoReconnect,
  onFlvFallback,
  onPlaying,
  onStats,
  onPlaybackSample,
  onError,
  navigationGeneration,
  getNavigationGeneration,
  paneIdleManaged = false,
  panePointerIdleRef,
  paneHoveredRef,
  paneWakeSeq = 0,
  onWindowedControlsLockChange,
}: DirectPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const controlsHoveredRef = useRef(false);
  const controlsFocusedRef = useRef(false);
  const controlsBarRef = useRef<HTMLDivElement | null>(null);
  const [useHlsFallback, setUseHlsFallback] = useState(false);
  const [useFlvFallback, setUseFlvFallback] = useState(false);
  const [disableFlvWorker, setDisableFlvWorker] = useState(false);
  const [localPaused, setIsPaused] = useState(false);
  const isPaused = externalPaused ?? localPaused;
  const [padControlsOpen, setPadControlsOpen] = useState(false);
  const [chatAdjusting, setChatAdjusting] = useState(false);
  const [adjustRequestToken, setAdjustRequestToken] = useState(0);
  const [pauseSuspended, setPauseSuspended] = useState(false);
  const pauseSuspendedRef = useRef(false);
  pauseSuspendedRef.current = pauseSuspended;
  const pauseSuspendTimerRef = useRef<number | null>(null);
  const pausedAtRef = useRef<number | null>(null);
  const isObscuredRef = useRef(isObscured);
  isObscuredRef.current = isObscured;
  // Buffer limits belong to a media instance. Changing preferences must not interrupt playback.
  const compactBufferRef = useRef(compactFlvBuffer);
  compactBufferRef.current = compactFlvBuffer;
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const isFullscreen = onToggleFullscreen ? Boolean(controlledFullscreen) : localFullscreen;
  const isPaneIdleManaged = Boolean(
    paneIdleManaged &&
      !isFullscreen &&
      !miniMode &&
      !padMode &&
      !tvMode &&
      !compactDock &&
      !previewMode
  );
  const isPaneIdleManagedRef = useRef(isPaneIdleManaged);
  isPaneIdleManagedRef.current = isPaneIdleManaged;
  const panePointerIdleRefProp = useRef(panePointerIdleRef);
  panePointerIdleRefProp.current = panePointerIdleRef;
  const paneHoveredRefProp = useRef(paneHoveredRef);
  paneHoveredRefProp.current = paneHoveredRef;
  const [controlsIdle, setControlsIdle] = useState(false);
  const [liveBadge, setLiveBadge] = useState<string>('FLV');
  const [videoReady, setVideoReady] = useState(false);
  const effectiveCompactDock = compactDock || previewMode;
  const delaySeconds = tvMode || previewMode ? 0 : getRoomPlaybackDelaySeconds(playbackDelaySeconds);
  const [delayStatus, setDelayStatus] = useState<string | null>(null);
  const delayIsBuffering = delaySeconds > 0 && delayStatus !== null;
  const [isDelayPlaybackHeld, setIsDelayPlaybackHeld] = useState(false);
  const [delayFreezeFrame, setDelayFreezeFrame] = useState<string | null>(null);
  const resumeDelayedPlaybackRef = useRef<(() => void) | null>(null);
  const nextPlaybackRef = useRef({ streamKey, delaySeconds });
  nextPlaybackRef.current = { streamKey, delaySeconds };
  const [isAudioOnlyStage, setIsAudioOnlyStage] = useState(false);
  const isAudioOnlyStageRef = useRef(false);
  isAudioOnlyStageRef.current = isAudioOnlyStage;
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);
  const deliveryRoomKey = padMode ? danmakuDeliveryRoomKey : (
    !tvMode && platform && roomId ? getStreamerWatchKey(platform, roomId) : undefined
  );
  const chatPositionFallback = platform && roomId ? getStreamerWatchKey(platform, roomId) : streamKey;
  const chatPositionRoomKey = positionRoomKey ?? danmakuDeliveryRoomKey ?? chatPositionFallback;
  const chatPositionAliasKey = positionRoomAliasKey ??
    (chatPositionFallback !== chatPositionRoomKey ? chatPositionFallback : undefined);
  const sendDanmakuFn = previewMode ? undefined : (onSendDanmaku ?? window.livehub?.sendDanmaku);
  const loginHint = '请在电脑端登录该平台后即可在平板直连发弹幕';
  const blankProbeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const blankFrameStreakRef = useRef(0);
  const lastSampledVideoTimeRef = useRef<number>(-1);
  const lastStreamKeyRef = useRef(streamKey);
  const lastFallbackResetRef = useRef(fallbackResetToken);
  const [dmPanelOpen, setDmPanelOpen] = useState(false);
  const [scDrawerOpen, setScDrawerOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [miniMoreOpen, setMiniMoreOpen] = useState(false);
  const [volumePopoverOpen, setVolumePopoverOpen] = useState(false);
  const [pendingBoostConfirm, setPendingBoostConfirm] = useState<{
    targetVolume: number;
    clampedNotice?: boolean;
    slotIndex: number;
    streamKey: string;
    miniMode: boolean;
    navigationGeneration?: number;
  } | null>(null);
  const [videoAudioResetKey, setVideoAudioResetKey] = useState(0);
  const [audioNodesVersion, setAudioNodesVersion] = useState(0);
  const [miniWidth, setMiniWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 480));
  const miniMoreRef = useRef<HTMLDivElement | null>(null);
  const volumeBoxRef = useRef<HTMLDivElement | null>(null);
  const volumeNormalizeRef = useRef(volumeNormalize);
  volumeNormalizeRef.current = volumeNormalize;
  const attachedAudioVideoRef = useRef<HTMLVideoElement | null>(null);
  const lastAgcStreamKeyRef = useRef(streamKey);
  const [composerText, setComposerText] = useState('');
  const [danmakuSendState, setDanmakuSendState] = useState<DanmakuSendState>('idle');
  const [danmakuLoginRequiredAt, setDanmakuLoginRequiredAt] = useState<number | null>(null);
  const danmakuAuthRevision = danmakuAuth?.revision ?? 0;
  const canSendWithLogin = (danmakuAuth?.ready ?? isPlatformLoggedIn)
    && (danmakuLoginRequiredAt === null || danmakuAuthRevision > danmakuLoginRequiredAt);
  const danmakuSendRoomRef = useRef<{ state: DanmakuSendState; cooldownTimer?: number }>({ state: 'idle' });
  const [hudToast, setHudToast] = useState<string | null>(null);
  const [autoplayAudioBlocked, setAutoplayAudioBlocked] = useState(false);
  const autoplayBlockedRef = useRef(false);
  const mediaInstanceRef = useRef<object | null>(null);
  const unlockingInstanceRef = useRef<object | null>(null);
  const latestEpochRef = useRef<number | undefined>(mediaEpoch);
  useLayoutEffect(() => {
    latestEpochRef.current = mediaEpoch;
    return () => { latestEpochRef.current = undefined; };
  }, [mediaEpoch]);
  const updateAutoplayBlock = useCallback((blocked: boolean) => {
    autoplayBlockedRef.current = blocked;
    setAutoplayAudioBlocked(blocked);
  }, []);
  const tvUnmuteBtnRef = useRef<HTMLButtonElement | null>(null);
  const dmPanelRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const volumeCommitTimerRef = useRef<number | null>(null);
  const pendingVolumeCommitRef = useRef<{
    value: number;
    miniMode: boolean;
    slotIndex: number;
    streamKey: string;
    commit: ((volume: number) => void) | undefined;
    navigationGeneration?: number;
  } | null>(null);
  const miniModeRef = useRef(miniMode);
  miniModeRef.current = miniMode;
  const slotIndexRef = useRef(slotIndex);
  slotIndexRef.current = slotIndex;
  const streamKeyRef = useRef(streamKey);
  streamKeyRef.current = streamKey;
  const playerHoveredRef = useRef(false);
  const latestBadgeTextRef = useRef<string>('FLV');

  const propVolume = clampVolume(controlledVolume, 1);
  const prevPropVolumeRef = useRef(propVolume);
  const prevVolumeSyncSeqRef = useRef(volumeSyncSeq);
  const lastCommittedVolumeRef = useRef<number | null>(null);
  const [localVolume, setLocalVolume] = useState(propVolume);
  const volume = localVolume;
  const effectiveMutedUi = muted || ((padMode || tvMode) && autoplayAudioBlocked);
  const displayVolume = effectiveMutedUi ? 0 : volume;
  const volumePercent = formatVolumePercent(displayVolume);
  const sliderVolume = toNativeMediaVolume(displayVolume);
  const isBoosted = !effectiveMutedUi && isVolumeBoosted(volume);
  const mutedRef = useRef(muted);
  const volumeRef = useRef(volume);
  const dmPanelOpenRef = useRef(dmPanelOpen);
  const composerOpenRef = useRef(composerOpen);
  const controlsPopupOpenRef = useRef(false);
  const externalPausedRef = useRef(externalPaused);
  externalPausedRef.current = externalPaused;
  const userPausedRef = useRef(false);
  if (externalPaused !== undefined) userPausedRef.current = externalPaused;
  const onPlayingRef = useRef(onPlaying);
  const onStatsRef = useRef(onStats);
  const onPlaybackSampleRef = useRef(onPlaybackSample);
  const onErrorRef = useRef(onError);
  const onAutoReconnectRef = useRef(onAutoReconnect);
  const onFlvFallbackRef = useRef(onFlvFallback);
  const onChangeVolumeRef = useRef(onChangeVolume);
  const prevVolumeScopeRef = useRef({ miniMode, slotIndex, streamKey, navigationGeneration });
  const volumeScopeChanged =
    prevVolumeScopeRef.current.miniMode !== miniMode ||
    prevVolumeScopeRef.current.slotIndex !== slotIndex ||
    prevVolumeScopeRef.current.streamKey !== streamKey ||
    prevVolumeScopeRef.current.navigationGeneration !== navigationGeneration;
  mutedRef.current = muted;
  volumeRef.current = volumeScopeChanged ? propVolume : volume;
  dmPanelOpenRef.current = dmPanelOpen;
  composerOpenRef.current = composerOpen;
  controlsPopupOpenRef.current = Boolean(
    dmPanelOpen ||
      composerOpen ||
      scDrawerOpen ||
      miniMoreOpen ||
      volumePopoverOpen ||
      pendingBoostConfirm
  );
  onPlayingRef.current = onPlaying;
  onStatsRef.current = onStats;
  onPlaybackSampleRef.current = onPlaybackSample;
  onErrorRef.current = onError;
  onAutoReconnectRef.current = onAutoReconnect;
  onFlvFallbackRef.current = onFlvFallback;
  onChangeVolumeRef.current = onChangeVolume;

  const navigationGenerationRef = useRef(navigationGeneration);
  // Keep refs current during render so unmount cleanup or pending timers always observe the latest generation.
  navigationGenerationRef.current = navigationGeneration;
  const getNavigationGenerationRef = useRef(getNavigationGeneration);
  getNavigationGenerationRef.current = getNavigationGeneration;
  const getCurrentNavigationGeneration = useCallback(
    () => (getNavigationGenerationRef.current ? getNavigationGenerationRef.current() : navigationGenerationRef.current),
    []
  );
  const resumeAudioContextIfNeeded = useCallback(
    (video: HTMLVideoElement | null) => {
      if (!canControlVolume) return;
      const existing = video ? videoAudioMap.get(video) : undefined;
      if (existing) {
        if (existing.ctx.state === 'closed') {
          if (video) videoAudioMap.delete(video);
          disconnectAudioNodes(existing);
          setVideoAudioResetKey((k) => k + 1);
          return;
        }
        if (existing.ctx.state === 'suspended') {
          void existing.ctx.resume?.()?.catch?.(() => {});
        }
        return;
      }
      if (
        sharedAudioCtx?.state === 'suspended' &&
        (volumeNormalizeRef.current || isVolumeBoosted(volumeRef.current))
      ) {
        void sharedAudioCtx.resume?.()?.catch?.(() => {});
      }
    },
    [canControlVolume]
  );

  const syncVideoVolume = useCallback(
    (video: HTMLVideoElement | null, nextVol: number, fromUserGesture = false) => {
      if (!video || !canControlVolume) return;
      const clamped = clampVolume(nextVol, 1);
      video.volume = toNativeMediaVolume(clamped);
      const existing = videoAudioMap.get(video);
      const wantAudioGraph = volumeNormalizeRef.current || isVolumeBoosted(clamped);
      if (existing) {
        if (existing.ctx.state === 'closed') {
          videoAudioMap.delete(video);
          disconnectAudioNodes(existing);
          setVideoAudioResetKey((k) => k + 1);
          return;
        }
        attachedAudioVideoRef.current = video;
        const mode = resolveAudioRoutingMode(volumeNormalizeRef.current, clamped);
        setAudioRouting(existing, mode, clamped, false);
        // Even in bypass mode, an already-attached <video> routes through existing.ctx, so resume whenever suspended!
        if ((fromUserGesture || !video.muted) && existing.ctx.state === 'suspended') {
          void existing.ctx.resume?.()?.catch?.(() => {});
        }
        return;
      }
      if (fromUserGesture && wantAudioGraph) {
        const ctx = getOrCreateSharedAudioContext();
        if (!ctx) return;
        if (ctx.state === 'running') {
          const nodes = getOrAttachAudioNodes(video, ctx);
          if (nodes) {
            attachedAudioVideoRef.current = video;
            const mode = resolveAudioRoutingMode(volumeNormalizeRef.current, clamped);
            setAudioRouting(nodes, mode, clamped, false);
            setAudioNodesVersion((v) => v + 1);
          }
        } else if (ctx.state === 'suspended') {
          void ctx.resume?.()?.catch?.(() => {});
        }
      }
    },
    [canControlVolume]
  );

  useEffect(() => {
    const scopeChanged =
      prevVolumeScopeRef.current.miniMode !== miniMode ||
      prevVolumeScopeRef.current.slotIndex !== slotIndex ||
      prevVolumeScopeRef.current.streamKey !== streamKey ||
      prevVolumeScopeRef.current.navigationGeneration !== navigationGeneration;
    prevVolumeScopeRef.current = { miniMode, slotIndex, streamKey, navigationGeneration };

    const externalPropChanged = !Object.is(prevPropVolumeRef.current, propVolume);
    prevPropVolumeRef.current = propVolume;
    const externalSyncSeqChanged = prevVolumeSyncSeqRef.current !== volumeSyncSeq;
    prevVolumeSyncSeqRef.current = volumeSyncSeq;

    if (scopeChanged) {
      if (volumeCommitTimerRef.current !== null) {
        window.clearTimeout(volumeCommitTimerRef.current);
        volumeCommitTimerRef.current = null;
      }
      pendingVolumeCommitRef.current = null;
      lastCommittedVolumeRef.current = null;
      setVolumePopoverOpen(false);
      setPendingBoostConfirm(null);
      setLocalVolume(propVolume);
      volumeRef.current = propVolume;
      syncVideoVolume(videoRef.current, propVolume);
      return;
    }

    if (externalSyncSeqChanged) {
      if (volumeCommitTimerRef.current !== null) {
        window.clearTimeout(volumeCommitTimerRef.current);
        volumeCommitTimerRef.current = null;
      }
      pendingVolumeCommitRef.current = null;
      lastCommittedVolumeRef.current = null;
      setLocalVolume(propVolume);
      volumeRef.current = propVolume;
      syncVideoVolume(videoRef.current, propVolume);
      return;
    }

    if (externalPropChanged) {
      if (lastCommittedVolumeRef.current !== null && Object.is(propVolume, lastCommittedVolumeRef.current)) {
        lastCommittedVolumeRef.current = null;
        if (volumeCommitTimerRef.current === null) {
          setLocalVolume(propVolume);
          volumeRef.current = propVolume;
          syncVideoVolume(videoRef.current, propVolume);
        }
        return;
      }
      // Newer external update (e.g. mobile remote volume-down) supersedes any pending local 240ms debounce
      if (volumeCommitTimerRef.current !== null) {
        window.clearTimeout(volumeCommitTimerRef.current);
        volumeCommitTimerRef.current = null;
      }
      pendingVolumeCommitRef.current = null;
      lastCommittedVolumeRef.current = null;
      setLocalVolume(propVolume);
      volumeRef.current = propVolume;
      syncVideoVolume(videoRef.current, propVolume);
      return;
    }

    if (volumeCommitTimerRef.current === null) {
      setLocalVolume(propVolume);
      volumeRef.current = propVolume;
      syncVideoVolume(videoRef.current, propVolume);
    }
  }, [propVolume, volumeSyncSeq, miniMode, slotIndex, streamKey, navigationGeneration, canControlVolume, syncVideoVolume]);

  const flushPendingVolumeCommit = useCallback(() => {
    if (volumeCommitTimerRef.current !== null) {
      window.clearTimeout(volumeCommitTimerRef.current);
      volumeCommitTimerRef.current = null;
    }
    const pending = pendingVolumeCommitRef.current;
    pendingVolumeCommitRef.current = null;
    if (
      pending &&
      pending.miniMode === miniModeRef.current &&
      pending.slotIndex === slotIndexRef.current &&
      pending.streamKey === streamKeyRef.current &&
      pending.navigationGeneration === getCurrentNavigationGeneration()
    ) {
      lastCommittedVolumeRef.current = Object.is(pending.value, prevPropVolumeRef.current)
        ? null
        : pending.value;
      pending.commit?.(pending.value);
    }
  }, [getCurrentNavigationGeneration]);
  const flushPendingVolumeCommitRef = useRef(flushPendingVolumeCommit);
  flushPendingVolumeCommitRef.current = flushPendingVolumeCommit;

  const commitVolumeSmooth = useCallback((next: number, options?: { immediate?: boolean }) => {
    if (!canControlVolume) return;
    const clamped = clampVolume(next, 1);
    setLocalVolume(clamped);
    volumeRef.current = clamped;
    syncVideoVolume(videoRef.current, clamped, true);
    if (miniModeRef.current || options?.immediate) {
      // Mini mode writes only to in-memory runtime audio overlay; explicit boost presets/confirm commit immediately
      if (volumeCommitTimerRef.current !== null) {
        window.clearTimeout(volumeCommitTimerRef.current);
        volumeCommitTimerRef.current = null;
      }
      pendingVolumeCommitRef.current = null;
      lastCommittedVolumeRef.current = Object.is(clamped, prevPropVolumeRef.current)
        ? null
        : clamped;
      onChangeVolumeRef.current?.(clamped);
      return;
    }
    const capturedCommit = onChangeVolumeRef.current;
    const capturedMini = miniModeRef.current;
    const capturedSlot = slotIndexRef.current;
    const capturedStreamKey = streamKeyRef.current;
    pendingVolumeCommitRef.current = {
      value: clamped,
      miniMode: capturedMini,
      slotIndex: capturedSlot,
      streamKey: capturedStreamKey,
      commit: capturedCommit,
      navigationGeneration: getCurrentNavigationGeneration(),
    };
    if (volumeCommitTimerRef.current !== null) {
      window.clearTimeout(volumeCommitTimerRef.current);
    }
    volumeCommitTimerRef.current = window.setTimeout(() => {
      volumeCommitTimerRef.current = null;
      const pending = pendingVolumeCommitRef.current;
      pendingVolumeCommitRef.current = null;
      if (
        pending &&
        pending.miniMode === miniModeRef.current &&
        pending.slotIndex === slotIndexRef.current &&
        pending.streamKey === streamKeyRef.current &&
        pending.navigationGeneration === getCurrentNavigationGeneration()
      ) {
        lastCommittedVolumeRef.current = Object.is(pending.value, prevPropVolumeRef.current)
          ? null
          : pending.value;
        pending.commit?.(pending.value);
      }
    }, 240);
  }, [canControlVolume, getCurrentNavigationGeneration, syncVideoVolume]);

  const showHud = useCallback((msg: string) => {
    setHudToast(msg);
    if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => {
      hudTimerRef.current = null;
      setHudToast(null);
    }, 1500);
  }, []);

  const hasOpenSelectInControls = useCallback(() => {
    const bar = controlsBarRef.current;
    if (!bar) return false;
    try {
      return Boolean(bar.querySelector('select:open'));
    } catch {
      return false;
    }
  }, []);

  const hasVisibleControlFocus = useCallback(() => {
    const bar = controlsBarRef.current;
    if (bar && typeof document !== 'undefined') {
      const active = document.activeElement as HTMLElement | null;
      if (active && bar.contains(active)) {
        if (typeof active.matches === 'function') {
          try {
            return active.matches(':focus-visible, input, textarea');
          } catch {
            return true;
          }
        }
        return true;
      }
      return false;
    }
    return controlsFocusedRef.current;
  }, []);

  const scheduleIdleHide = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if ((!isFullscreen && !miniMode) || padMode || chatAdjusting) {
      setControlsIdle(false);
      return;
    }
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      if (hasOpenSelectInControls()) {
        scheduleIdleHide();
        return;
      }
      if (!controlsHoveredRef.current && !hasVisibleControlFocus()) {
        setControlsIdle(true);
      }
    }, miniMode ? 1800 : 2200);
  }, [isFullscreen, miniMode, padMode, chatAdjusting, hasOpenSelectInControls, hasVisibleControlFocus]);

  const wakeControls = useCallback(() => {
    setControlsIdle(false);
    scheduleIdleHide();
  }, [scheduleIdleHide]);

  const windowedControlsLocked = Boolean(
    isPaneIdleManaged &&
      (dmPanelOpen ||
        composerOpen ||
        scDrawerOpen ||
        volumePopoverOpen ||
        Boolean(pendingBoostConfirm) ||
        chatAdjusting)
  );
  const onWindowedControlsLockChangeRef = useRef(onWindowedControlsLockChange);
  onWindowedControlsLockChangeRef.current = onWindowedControlsLockChange;

  useEffect(() => {
    onWindowedControlsLockChangeRef.current?.(windowedControlsLocked);
  }, [windowedControlsLocked]);

  useEffect(() => {
    return () => {
      onWindowedControlsLockChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (!isPaneIdleManaged || !paneWakeSeq) return;
    const latest = latestBadgeTextRef.current;
    setLiveBadge((prev) => (prev === latest ? prev : latest));
  }, [isPaneIdleManaged, paneWakeSeq]);

  useEffect(() => {
    if ((!isFullscreen && !miniMode) || padMode) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      controlsHoveredRef.current = false;
      setControlsIdle(false);
      return;
    }
    controlsHoveredRef.current = false;
    if (
      isPaused ||
      dmPanelOpen ||
      composerOpen ||
      miniMoreOpen ||
      volumePopoverOpen ||
      Boolean(pendingBoostConfirm) ||
      chatAdjusting
    ) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      setControlsIdle(false);
      return;
    }
    scheduleIdleHide();
    return () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [
    isFullscreen,
    miniMode,
    padMode,
    isPaused,
    dmPanelOpen,
    composerOpen,
    miniMoreOpen,
    volumePopoverOpen,
    pendingBoostConfirm,
    chatAdjusting,
    scheduleIdleHide,
  ]);

  useEffect(() => {
    if (miniMode) {
      setDmPanelOpen(false);
      setComposerOpen(false);
    } else {
      setMiniMoreOpen(false);
    }
  }, [miniMode]);

  useEffect(() => {
    if (!miniMode) return;
    const node = containerRef.current;
    if (!node) return;
    const updateWidth = () => {
      const nextW = Math.round(node.clientWidth || window.innerWidth);
      if (nextW > 0) setMiniWidth(nextW);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, [miniMode]);

  useEffect(() => {
    if (!miniMoreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (miniMoreRef.current && !miniMoreRef.current.contains(e.target as Node)) {
        setMiniMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [miniMoreOpen]);

  useEffect(() => {
    if (!touchLocked) return;
    setPadControlsOpen(false);
    setComposerOpen(false);
    setDmPanelOpen(false);
    setScDrawerOpen(false);
    setVolumePopoverOpen(false);
    setPendingBoostConfirm(null);
  }, [touchLocked]);

  useEffect(() => {
    if (canControlVolume && !compactDock) return;
    setVolumePopoverOpen(false);
    setPendingBoostConfirm(null);
  }, [canControlVolume, compactDock]);

  useEffect(() => {
    if (!volumePopoverOpen || pendingBoostConfirm) return;
    const onDown = (e: MouseEvent) => {
      if (volumeBoxRef.current && !volumeBoxRef.current.contains(e.target as Node)) {
        setVolumePopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [volumePopoverOpen, pendingBoostConfirm]);

  const padControlsVisible = padMode && !touchLocked &&
    (padControlsOpen || isPaused || dmPanelOpen || composerOpen || scDrawerOpen || volumePopoverOpen || Boolean(pendingBoostConfirm) || chatAdjusting);
  useEffect(() => {
    onPadControlsChange?.(padControlsVisible);
  }, [onPadControlsChange, padControlsVisible]);

  useEffect(() => {
    if (!padControlsOpen || touchLocked || isPaused || dmPanelOpen || composerOpen || scDrawerOpen || volumePopoverOpen || Boolean(pendingBoostConfirm) || chatAdjusting) return;
    const timer = window.setTimeout(() => setPadControlsOpen(false), 4500);
    return () => window.clearTimeout(timer);
  }, [padControlsOpen, touchLocked, isPaused, dmPanelOpen, composerOpen, scDrawerOpen, volumePopoverOpen, pendingBoostConfirm, chatAdjusting]);

  useEffect(() => {
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      if (pauseSuspendTimerRef.current !== null) {
        window.clearTimeout(pauseSuspendTimerRef.current);
      }
      flushPendingVolumeCommitRef.current();
      const targetVideo = videoRef.current ?? attachedAudioVideoRef.current;
      attachedAudioVideoRef.current = null;
      if (targetVideo) {
        const nodes = videoAudioMap.get(targetVideo);
        if (nodes) {
          disconnectAudioNodes(nodes);
        }
      }
    };
  }, []);

  useLayoutEffect(() => {
    const room = danmakuSendRoomRef.current;
    setDanmakuSendState('idle');
    setDanmakuLoginRequiredAt(null);
    return () => {
      window.clearTimeout(room.cooldownTimer);
      danmakuSendRoomRef.current = { state: 'idle' };
    };
  }, [streamKey]);

  const handleSendDanmaku = useCallback(
    async (rawText: string): Promise<SendDanmakuResult> => {
      const clean = rawText.replace(/\s+/g, ' ').trim();
      if (touchLocked) return { ok: false };
      if (!clean) {
        return { ok: false, error: '请输入弹幕内容' };
      }
      if (!platform || !roomId || !supportsDirectDanmakuSend(platform) || !sendDanmakuFn) {
        return { ok: false, error: '当前直播间暂无法发送弹幕' };
      }
      if (!canSendWithLogin) {
        return { ok: false, needsLogin: true, error: padMode ? loginHint : '请登录后再发送弹幕' };
      }
      const room = danmakuSendRoomRef.current;
      if (room.state !== 'idle') {
        return { ok: false, error: '请稍候再发弹幕' };
      }
      room.state = 'sending';
      setDanmakuSendState(room.state);
      const res = await sendDanmakuFn(platform, roomId, clean).catch((): SendDanmakuResult => ({
        ok: false,
        error: '发送弹幕失败，请稍后重试',
      }));
      // 换房后，上一间直播间的回执不更新当前分屏。
      if (danmakuSendRoomRef.current !== room) return { ok: false };
      if (res.needsLogin) setDanmakuLoginRequiredAt(danmakuAuthRevision);
      room.state = res.ok ? 'cooldown' : 'idle';
      setDanmakuSendState(room.state);
      if (res.ok) {
        showHud('弹幕已发送');
        room.cooldownTimer = window.setTimeout(() => {
          room.state = 'idle';
          setDanmakuSendState(room.state);
        }, 1500);
      } else if (res.error) {
        showHud(res.error);
      }
      return res;
    },
    [platform, roomId, canSendWithLogin, danmakuAuthRevision, showHud, sendDanmakuFn, padMode, loginHint, touchLocked]
  );

  const submitFloatingComposer = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (danmakuSendState !== 'idle' || !composerText.trim()) return;
      const res = await handleSendDanmaku(composerText);
      if (res.ok) setComposerText('');
      window.setTimeout(() => composerInputRef.current?.focus(), 0);
    },
    [danmakuSendState, composerText, handleSendDanmaku]
  );

  useEffect(() => {
    setComposerText('');
    setVolumePopoverOpen(false);
    setPendingBoostConfirm(null);
  }, [streamKey]);

  useEffect(() => {
    if (!tvMode || !autoplayAudioBlocked) return;
    const timer = window.setTimeout(() => {
      tvUnmuteBtnRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [tvMode, autoplayAudioBlocked]);

  useEffect(() => {
    if (!composerOpen) return;
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
    const onDown = (e: MouseEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        const target = e.target as HTMLElement | null;
        const toggle = target?.closest('[data-dm-composer-toggle="1"]');
        if (!toggle || (padMode && !containerRef.current?.contains(toggle))) {
          setComposerOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [composerOpen, padMode]);

  const handleScreenshot = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      showHud('画面尚未就绪，暂无法截图');
      return;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');
      const copyScreenshot = onScreenshotDataUrl ?? (previewMode ? undefined : window.livehub?.copyScreenshot);
      if (copyScreenshot) {
        const ok = await copyScreenshot(dataUrl);
        showHud(ok ? '已复制截图到剪贴板' : '截图复制失败');
      } else {
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = 'yourown-live-screenshot.png';
        document.body.append(link);
        link.click();
        link.remove();
        showHud('已开始下载截图');
      }
    } catch {
      showHud('截图失败');
    }
  }, [onScreenshotDataUrl, showHud]);

  const unblockAutoplayOnGesture = useCallback(() => {
    if (!(padMode || tvMode) || !autoplayBlockedRef.current) return;
    updateAutoplayBlock(false);
    if (videoRef.current && !mutedRef.current) {
      videoRef.current.muted = false;
      void videoRef.current.play().catch(() => {});
    }
  }, [padMode, tvMode, updateAutoplayBlock]);

  const applyCommittedVolume = useCallback(
    (targetVol: number, options?: { immediate?: boolean; clampedNotice?: boolean }) => {
      if (!canControlVolume) return;
      const clamped = clampVolume(targetVol, 1);
      if (clamped > 0) {
        unblockAutoplayOnGesture();
      }
      commitVolumeSmooth(clamped, { immediate: options?.immediate });
      if (clamped > 0 && mutedRef.current) {
        onToggleMute();
      } else if (clamped === 0 && !mutedRef.current) {
        onToggleMute();
      }
      const pct = formatVolumePercent(clamped);
      if (clamped === 0) {
        showHud('已静音');
      } else if (options?.clampedNotice && pct >= VOLUME_MAX_PERCENT) {
        showHud(`音量 ${VOLUME_MAX_PERCENT}% · 已达安全上限`);
      } else if (isVolumeBoosted(clamped)) {
        showHud(`音量 ${pct}% · 增强`);
      } else {
        showHud(`音量 ${pct}%`);
      }
    },
    [canControlVolume, commitVolumeSmooth, onToggleMute, showHud, unblockAutoplayOnGesture]
  );

  const requestVolumeChange = useCallback(
    (targetVol: number, options?: { immediate?: boolean; clampedNotice?: boolean }) => {
      if (!canControlVolume) return;
      const clamped = clampVolume(targetVol, 1);
      const effectiveCurrentMuted =
        mutedRef.current || ((padMode || tvMode) && autoplayBlockedRef.current);
      if (needsVolumeBoostConfirm(volumeRef.current, clamped, effectiveCurrentMuted)) {
        setPendingBoostConfirm({
          targetVolume: clamped,
          clampedNotice: options?.clampedNotice,
          slotIndex: slotIndexRef.current,
          streamKey: streamKeyRef.current,
          miniMode: miniModeRef.current,
          navigationGeneration: getCurrentNavigationGeneration(),
        });
        return;
      }
      applyCommittedVolume(clamped, options);
    },
    [canControlVolume, applyCommittedVolume, getCurrentNavigationGeneration, padMode, tvMode]
  );

  const handleConfirmBoost = useCallback(() => {
    const pending = pendingBoostConfirm;
    if (!pending) return;
    setPendingBoostConfirm(null);
    if (
      pending.slotIndex !== slotIndexRef.current ||
      pending.streamKey !== streamKeyRef.current ||
      pending.miniMode !== miniModeRef.current ||
      pending.navigationGeneration !== getCurrentNavigationGeneration()
    ) {
      return;
    }
    applyCommittedVolume(pending.targetVolume, {
      immediate: true,
      clampedNotice: pending.clampedNotice,
    });
  }, [pendingBoostConfirm, applyCommittedVolume, getCurrentNavigationGeneration]);

  const applyVolumeDelta = useCallback(
    (direction: 1 | -1) => {
      if (!canControlVolume) return;
      const effectiveCurrentMuted =
        mutedRef.current || ((padMode || tvMode) && autoplayBlockedRef.current);
      const base = effectiveCurrentMuted ? 0 : volumeRef.current;
      const next = stepVolumeByDelta(base, direction);
      if (next > 0) {
        unblockAutoplayOnGesture();
      }
      commitVolumeSmooth(next);
      if (next > 0 && mutedRef.current) {
        onToggleMute();
      } else if (next === 0 && !mutedRef.current) {
        onToggleMute();
      }
      const pct = formatVolumePercent(next);
      if (next === 0) {
        showHud('已静音');
      } else if (isVolumeBoosted(next)) {
        showHud(`音量 ${pct}% · 增强`);
      } else {
        showHud(`音量 ${pct}%`);
      }
    },
    [canControlVolume, commitVolumeSmooth, onToggleMute, padMode, showHud, tvMode, unblockAutoplayOnGesture]
  );

  const captureFreezePoster = useCallback(() => {
    const v = videoRef.current;
    if (!v || v.videoWidth <= 0 || v.videoHeight <= 0) return;
    try {
      const snap = document.createElement('canvas');
      snap.width = v.videoWidth;
      snap.height = v.videoHeight;
      const sctx = snap.getContext('2d');
      if (sctx) {
        sctx.drawImage(v, 0, 0, snap.width, snap.height);
        v.poster = snap.toDataURL('image/jpeg', 0.85);
      return v.poster;
      }
    } catch {
      // Ignore frame capture errors
    }
  }, []);

  useEffect(() => {
    const isSameStream = Boolean(streamKey) && lastStreamKeyRef.current === streamKey;
    const resetRequested = lastFallbackResetRef.current !== fallbackResetToken;
    lastStreamKeyRef.current = streamKey;
    lastFallbackResetRef.current = fallbackResetToken;
    if (externalPausedRef.current === undefined) {
      userPausedRef.current = false;
      onUserPausedChange?.(false);
    }
    if (pauseSuspendTimerRef.current !== null) {
      window.clearTimeout(pauseSuspendTimerRef.current);
      pauseSuspendTimerRef.current = null;
    }
    setPauseSuspended(false);
    setUseHlsFallback(false);
    setDisableFlvWorker(false);
    if (externalPausedRef.current === undefined) setIsPaused(false);
    if (externalPausedRef.current === true && !padMode) {
      pausedAtRef.current = Date.now();
      pauseSuspendTimerRef.current = window.setTimeout(() => {
        pauseSuspendTimerRef.current = null;
        if (!userPausedRef.current) return;
        captureFreezePoster();
        setPauseSuspended(true);
      }, 10_000);
    } else {
      pausedAtRef.current = null;
    }
    if (!isSameStream && padMode) updateAutoplayBlock(false);
    blankFrameStreakRef.current = 0;
    lastSampledVideoTimeRef.current = -1;
    if (isSameStream) {
      if (resetRequested) {
        setUseFlvFallback(false);
        setIsAudioOnlyStage(false);
      }
      // Same-room seamless reconnect (e.g. CDN periodic EOF / token refresh / quality switch):
      // Keep last decoded frame frozen on poster and keep videoReady=true so the screen NEVER flashes black!
      captureFreezePoster();
    } else {
      setUseFlvFallback(false);
      setVideoReady(false);
      setDelayFreezeFrame(null);
      setIsAudioOnlyStage(false);
      setAvatarFailed(false);
      setCoverFailed(false);
      if (videoRef.current) {
        videoRef.current.removeAttribute('poster');
      }
    }
  }, [streamKey, fallbackResetToken, flvUrl, flvFallbackUrl, hlsUrl, reloadToken, captureFreezePoster, padMode, updateAutoplayBlock]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [avatarUrl]);

  useEffect(() => {
    setCoverFailed(false);
  }, [coverUrl]);

  const probeBlankAudioCanvas = useCallback(
    (v: HTMLVideoElement) => {
      if (platform !== 'xiaohongshu') return;
      if (v.paused || v.readyState < 2 || v.videoWidth <= 0 || v.videoHeight <= 0) return;
      const SAMPLE_SIZE = 24;
      try {
        let canvas = blankProbeCanvasRef.current;
        if (!canvas) {
          canvas = document.createElement('canvas');
          canvas.width = SAMPLE_SIZE;
          canvas.height = SAMPLE_SIZE;
          blankProbeCanvasRef.current = canvas;
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        ctx.drawImage(v, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const img = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const curTime = v.currentTime;
        const timeAdvanced =
          Number.isFinite(curTime) &&
          (lastSampledVideoTimeRef.current < 0 ||
            Math.abs(curTime - lastSampledVideoTimeRef.current) >= 0.12);
        if (isUniformBlankVideoFrame(img.data, SAMPLE_SIZE, SAMPLE_SIZE)) {
          if (timeAdvanced) {
            lastSampledVideoTimeRef.current = curTime;
            blankFrameStreakRef.current += 1;
            if (blankFrameStreakRef.current >= 2) {
              setIsAudioOnlyStage((cur) => (cur ? cur : true));
            }
          }
        } else {
          if (Number.isFinite(curTime)) {
            lastSampledVideoTimeRef.current = curTime;
          }
          blankFrameStreakRef.current = 0;
          setIsAudioOnlyStage((cur) => (cur ? false : cur));
        }
      } catch {
        // Ignore transient decode or cross-origin canvas read errors
      }
    },
    [platform]
  );

  useEffect(() => {
    if (platform !== 'xiaohongshu' || !videoReady || isPaused || isObscured || suspended) {
      return;
    }
    const t1 = window.setTimeout(() => {
      if (videoRef.current) probeBlankAudioCanvas(videoRef.current);
    }, 320);
    const t2 = window.setTimeout(() => {
      if (videoRef.current) probeBlankAudioCanvas(videoRef.current);
    }, 760);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [platform, videoReady, isPaused, isObscured, suspended, streamKey, probeBlankAudioCanvas]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (muted && !padMode) updateAutoplayBlock(false);
    video.muted = muted || ((padMode || tvMode) && autoplayBlockedRef.current);
    syncVideoVolume(video, volumeRef.current);
    if (!video.muted) {
      resumeAudioContextIfNeeded(video);
    }
  }, [muted, volume, padMode, tvMode, canControlVolume, updateAutoplayBlock, syncVideoVolume, resumeAudioContextIfNeeded]);

  const unlockAutoplayAudio = useCallback(async () => {
    const video = videoRef.current;
    if (!video || touchLocked) return;
    if (padMode) {
      if (mutedRef.current || userPausedRef.current || suspended) return;
      const instance = mediaInstanceRef.current;
      if (!instance || unlockingInstanceRef.current === instance) return;
      unlockingInstanceRef.current = instance;
      video.muted = false;
      try {
        await video.play();
        if (instance === mediaInstanceRef.current && mediaEpoch === latestEpochRef.current) {
          video.muted = mutedRef.current;
          syncVideoVolume(video, volumeRef.current, true);
          resumeAudioContextIfNeeded(video);
          updateAutoplayBlock(false);
        }
      } catch {
        if (instance === mediaInstanceRef.current && mediaEpoch === latestEpochRef.current) video.muted = true;
      } finally {
        if (unlockingInstanceRef.current === instance) unlockingInstanceRef.current = null;
      }
      return;
    }
    updateAutoplayBlock(false);
    video.muted = false;
    syncVideoVolume(video, Math.max(0.1, volumeRef.current), true);
    if (mutedRef.current) onToggleMute();
    resumeAudioContextIfNeeded(video);
    void video.play().catch(() => {});
  }, [mediaEpoch, onToggleMute, padMode, resumeAudioContextIfNeeded, suspended, syncVideoVolume, touchLocked, updateAutoplayBlock]);

  // Effect 1: Web Audio node lifecycle, routing, boostGain, and suspended/closed context recovery
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const existing = videoAudioMap.get(video);
    if (existing && existing.ctx.state === 'closed') {
      videoAudioMap.delete(video);
      disconnectAudioNodes(existing);
      setVideoAudioResetKey((k) => k + 1);
      return;
    }

    const wantWebAudio = canControlVolume && (volumeNormalize || isVolumeBoosted(volume));
    if (!wantWebAudio) {
      if (existing) {
        setAudioRouting(existing, 'bypass', 1, false);
        if (!mutedRef.current && existing.ctx.state === 'suspended') {
          void existing.ctx.resume?.()?.catch?.(() => {});
        }
      }
      return;
    }

    let cancelled = false;
    let removeStateListener: (() => void) | null = null;

    const attachAndRoute = (ctx: AudioContext) => {
      if (cancelled || ctx.state === 'closed') return;
      const hadExisting = Boolean(videoAudioMap.get(video));
      const nodes = getOrAttachAudioNodes(video, ctx);
      if (!nodes) return;
      attachedAudioVideoRef.current = video;
      const liveVol = volumeRef.current;
      const mode = resolveAudioRoutingMode(volumeNormalize, liveVol);
      const resetAgc = volumeNormalize && lastAgcStreamKeyRef.current !== streamKey;
      lastAgcStreamKeyRef.current = streamKey;
      setAudioRouting(nodes, mode, liveVol, resetAgc);
      if (!hadExisting) {
        setAudioNodesVersion((v) => v + 1);
      }
    };

    if (existing) {
      attachedAudioVideoRef.current = video;
      const mode = resolveAudioRoutingMode(volumeNormalize, volume);
      const resetAgc = volumeNormalize && lastAgcStreamKeyRef.current !== streamKey;
      lastAgcStreamKeyRef.current = streamKey;
      setAudioRouting(existing, mode, volume, resetAgc);
      if (!mutedRef.current && existing.ctx.state === 'suspended') {
        void existing.ctx.resume?.()?.catch?.(() => {});
      }
    } else {
      const ctx = getOrCreateSharedAudioContext();
      if (ctx) {
        if (ctx.state === 'running') {
          attachAndRoute(ctx);
        } else {
          // Defer createMediaElementSource until AudioContext is running so non-Electron browsers never go silent
          const handleStateChange = () => {
            if (cancelled || ctx.state !== 'running') return;
            removeStateListener?.();
            removeStateListener = null;
            attachAndRoute(ctx);
          };
          if (typeof ctx.addEventListener === 'function') {
            ctx.addEventListener('statechange', handleStateChange);
            removeStateListener = () => {
              ctx.removeEventListener('statechange', handleStateChange);
            };
          }
          try {
            const resumePromise = ctx.resume?.();
            if (resumePromise && typeof resumePromise.then === 'function') {
              void resumePromise.then(() => handleStateChange()).catch(() => {});
            } else {
              handleStateChange();
            }
          } catch {
            // Wait for user gesture to resume AudioContext
          }
        }
      }
    }

    return () => {
      cancelled = true;
      removeStateListener?.();
      removeStateListener = null;
    };
  }, [volumeNormalize, volume, streamKey, canControlVolume, videoAudioResetKey]);

  // Effect 2: Stable 260ms AGC sampling loop decoupled from continuous volume changes
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !volumeNormalize || !canControlVolume) return;
    const nodes = videoAudioMap.get(video);
    if (!nodes || nodes.ctx.state === 'closed') return;

    // Smooth loudness leveling (target ~ -18 dBFS, silence gate ~ -48 dBFS, compensated for user volume slider)
    const TARGET_RMS = 0.126;
    const SILENCE_GATE_RMS = 0.004;
    const agcTimer = window.setInterval(() => {
      if (video.paused || video.muted || video.readyState < 2) return;
      if (nodes.ctx.state === 'closed') {
        videoAudioMap.delete(video);
        disconnectAudioNodes(nodes);
        setVideoAudioResetKey((k) => k + 1);
        return;
      }
      if (nodes.ctx.state === 'suspended') {
        void nodes.ctx.resume?.()?.catch?.(() => {});
        return;
      }
      const vVol = video.volume;
      if (vVol < 0.05) return;
      nodes.analyser.getFloatTimeDomainData(nodes.sampleBuf);
      let sumSq = 0;
      const buf = nodes.sampleBuf;
      for (let i = 0; i < buf.length; i++) {
        const s = buf[i];
        sumSq += s * s;
      }
      const measuredRms = Math.sqrt(sumSq / buf.length);
      const intrinsicRms = measuredRms / vVol;
      if (!Number.isFinite(intrinsicRms) || intrinsicRms < SILENCE_GATE_RMS) return;

      const desiredGain = Math.max(0.28, Math.min(2.6, TARGET_RMS / intrinsicRms));
      // Fast attack (0.16s) when taming sudden loud peaks, gentle release (1.6s) when lifting quiet talkers
      const alpha = desiredGain < nodes.currentGain ? 0.45 : 0.14;
      nodes.currentGain += (desiredGain - nodes.currentGain) * alpha;
      try {
        if (typeof nodes.agcGain.gain.setTargetAtTime === 'function') {
          nodes.agcGain.gain.setTargetAtTime(nodes.currentGain, nodes.ctx.currentTime, 0.18);
        } else {
          nodes.agcGain.gain.value = nodes.currentGain;
        }
      } catch {
        nodes.agcGain.gain.value = nodes.currentGain;
      }
    }, 260);

    return () => {
      window.clearInterval(agcTimer);
    };
  }, [volumeNormalize, canControlVolume, audioNodesVersion, videoAudioResetKey]);

  useEffect(() => {
    if (onToggleFullscreen) return;
    const handleFsChange = () => {
      const container = containerRef.current;
      const video = videoRef.current;
      const fsEl = document.fullscreenElement;
      setLocalFullscreen(Boolean(fsEl && (fsEl === container || fsEl === video)));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, [onToggleFullscreen]);

  const danmakuDelayQueue = useMemo(() => (
    delaySeconds > 0 && danmakuEnabled && !suspended && !pauseSuspended
      ? new PlaybackDanmakuQueue(delaySeconds * 1000)
      : undefined
  ), [
    delaySeconds, danmakuEnabled, suspended, pauseSuspended, streamKey, reloadToken,
    flvUrl, flvFallbackUrl, hlsUrl, useFlvFallback, useHlsFallback, disableFlvWorker,
  ]);
  const danmakuDelayQueueRef = useRef(danmakuDelayQueue);
  danmakuDelayQueueRef.current = danmakuDelayQueue;
  useEffect(() => {
    const video = videoRef.current;
    if (danmakuDelayQueue && video && !video.paused && !video.seeking &&
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      danmakuDelayQueue.setPlaying(true);
    }
    return () => danmakuDelayQueue?.reset();
  }, [danmakuDelayQueue]);

  const applyPadPause = useCallback(
    (video: HTMLVideoElement) => {
      captureFreezePoster();
      video.pause();
    },
    [captureFreezePoster]
  );

  const applyPadResume = useCallback(
    (video: HTMLVideoElement) => {
      if (suspended) return;
      video.muted = mutedRef.current || autoplayBlockedRef.current;
      const instance = mediaInstanceRef.current;
      void video.play().catch((error: unknown) => {
        if (instance !== mediaInstanceRef.current || mediaEpoch !== latestEpochRef.current) return;
        if (error instanceof Error && error.name === 'NotAllowedError' && !mutedRef.current && !userPausedRef.current) {
          updateAutoplayBlock(true);
          video.muted = true;
          void video.play().catch(() => {});
        }
      });
    },
    [mediaEpoch, suspended, updateAutoplayBlock]
  );

  const applyDesktopPause = useCallback(() => {
    userPausedRef.current = true;
    pausedAtRef.current = Date.now();
    const video = videoRef.current;
    if (video) {
      video.playbackRate = 1;
      video.pause();
    }
    setIsPaused(true);
    // After 10s paused, capture current frame as poster and unload live stream so it stops
    // downloading full bitrate in background while keeping the exact paused frame visible
    if (pauseSuspendTimerRef.current !== null) {
      window.clearTimeout(pauseSuspendTimerRef.current);
    }
    pauseSuspendTimerRef.current = window.setTimeout(() => {
      pauseSuspendTimerRef.current = null;
      if (!userPausedRef.current) return;
      captureFreezePoster();
      setPauseSuspended(true);
    }, 10_000);
  }, [captureFreezePoster]);

  const applyDesktopResume = useCallback((): boolean => {
    if (pauseSuspendTimerRef.current !== null) {
      window.clearTimeout(pauseSuspendTimerRef.current);
      pauseSuspendTimerRef.current = null;
    }
    const wasSuspended = pauseSuspendedRef.current;
    if (wasSuspended && pausedAtRef.current === null) return false;
    const pausedMs = pausedAtRef.current ? Date.now() - pausedAtRef.current : 0;
    userPausedRef.current = false;
    pausedAtRef.current = null;
    setIsPaused(false);
    if (wasSuspended) {
      if (pausedMs > 60_000 && onAutoReconnectRef.current) {
        // Keep the old address detached until the refreshed stream resets pauseSuspended.
        onAutoReconnectRef.current('resume-from-pause', mediaEpoch);
      } else {
        setPauseSuspended(false);
      }
      return true;
    }
    if (resumeDelayedPlaybackRef.current) {
      resumeDelayedPlaybackRef.current();
      return true;
    }
    const video = videoRef.current;
    if (!video) return true;
    // Jump to live edge on resume so latency does not accumulate while paused
    if (video.buffered && video.buffered.length > 0) {
      try {
        const lastIdx = video.buffered.length - 1;
        const lastStart = video.buffered.start(lastIdx);
        const lastEnd = video.buffered.end(lastIdx);
        const span = lastEnd - lastStart;
        if (Number.isFinite(lastEnd) && span >= 0.8 && lastEnd - video.currentTime > 2.5) {
          const desired = lastEnd - Math.min(1.2, span * 0.45);
          const target = Math.max(lastStart + 0.15, Math.min(lastEnd - 0.25, desired));
          if (target > video.currentTime + 0.5) {
            video.currentTime = target;
          }
        }
      } catch {
        // Ignore seek errors
      }
    }
    video.playbackRate = 1;
    video.muted = mutedRef.current;
    syncVideoVolume(video, volumeRef.current);
    void video.play().catch(() => {});
    return true;
  }, [mediaEpoch, syncVideoVolume]);

  const appliedExternalPausedRef = useRef<boolean | undefined>(externalPaused);
  useEffect(() => {
    if (externalPaused === undefined) {
      appliedExternalPausedRef.current = undefined;
      return;
    }
    const prev = appliedExternalPausedRef.current;
    appliedExternalPausedRef.current = externalPaused;
    if (padMode) {
      const video = videoRef.current;
      if (!video) return;
      if (externalPaused) {
        if (prev !== true || !video.paused) applyPadPause(video);
      } else if (prev === true) {
        applyPadResume(video);
      }
      return;
    }
    if (externalPaused) {
      if (prev !== true || pausedAtRef.current === null) {
        applyDesktopPause();
      }
    } else if (prev === true) {
      applyDesktopResume();
    }
  }, [externalPaused, padMode, applyPadPause, applyPadResume, applyDesktopPause, applyDesktopResume]);

  const togglePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (!video || touchLocked) return;
    if (padMode) {
      const paused = !userPausedRef.current && (!video.paused || suspended);
      userPausedRef.current = paused;
      if (externalPaused !== undefined) appliedExternalPausedRef.current = paused;
      onUserPausedChange?.(paused);
      if (externalPaused === undefined) setIsPaused(paused);
      if (paused) {
        applyPadPause(video);
      } else {
        applyPadResume(video);
      }
      return;
    }
    if (userPausedRef.current || (video.paused && !resumeDelayedPlaybackRef.current)) {
      if (!applyDesktopResume()) return;
      if (externalPaused !== undefined) appliedExternalPausedRef.current = false;
      onUserPausedChange?.(false);
    } else {
      applyDesktopPause();
      if (externalPaused !== undefined) appliedExternalPausedRef.current = true;
      onUserPausedChange?.(true);
    }
  }, [applyDesktopPause, applyDesktopResume, applyPadPause, applyPadResume, externalPaused, onUserPausedChange, padMode, suspended, touchLocked]);

  const toggleFullscreen = useCallback(() => {
    if (touchLocked) return;
    if (onToggleFullscreen) {
      onToggleFullscreen();
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void container.requestFullscreen().catch(() => {
        // Fallback to video element fullscreen if container fails
        void videoRef.current?.requestFullscreen().catch(() => {});
      });
    }
  }, [onToggleFullscreen, touchLocked]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (suspended || pauseSuspended) {
      return;
    }

    const activeFlvUrl = useFlvFallback && flvFallbackUrl ? flvFallbackUrl : flvUrl;
    const shouldUseFlv = Boolean(activeFlvUrl) && !useHlsFallback && mpegts.isSupported();
    const canFallbackToHls = Boolean(flvUrl && hlsUrl && !useHlsFallback);
    const activeProtocol: 'FLV' | 'HLS' = shouldUseFlv ? 'FLV' : 'HLS';
    const rawTargetUrl = shouldUseFlv ? activeFlvUrl : hlsUrl;

    if (!rawTargetUrl) {
      onErrorRef.current?.('当前清晰度暂无可用直连流地址', mediaEpoch);
      return;
    }

    // Resolve root-relative paths (`/cast/media/...`) to absolute same-origin URLs so
    // `mpegts.js` and `hls.js` Blob Workers (`blob:http://...`) can `self.fetch()` them reliably.
    const targetUrl =
      rawTargetUrl.startsWith('/') && typeof window !== 'undefined' && window.location?.origin
        ? `${window.location.origin}${rawTargetUrl}`
        : rawTargetUrl;

    const instance = {};
    mediaInstanceRef.current = instance;
    let disposed = false;
    const isCurrent = () => !disposed && latestEpochRef.current === mediaEpoch;
    const applyAudio = () => {
      video.muted = mutedRef.current || ((padMode || tvMode) && autoplayBlockedRef.current && unlockingInstanceRef.current !== instance);
      syncVideoVolume(video, volumeRef.current);
    };
    const handleAutoplayError = (error: unknown) => {
      if (!isCurrent() || userPausedRef.current || !(error instanceof Error) || error.name !== 'NotAllowedError') return;
      if (!mutedRef.current) updateAutoplayBlock(true);
      video.muted = true;
      void video.play().catch(() => {});
    };
    let flvPlayer: mpegts.Player | null = null;
    let hlsPlayer: Hls | null = null;
    let recoverTries = 0;
    let reconnectTriggered = false;
    let autoResumeTimer: number | null = null;
    let lastObservedTime = -1;
    let stalledTicks = 0;
    let startupTicks = 0;
    let startupBufferedEnd = 0;
    let lastProgressTick = 0;
    let playedOnce = false;
    let healthyTicks = 0;
    let delayPrepared = delaySeconds === 0;
    let delayUnavailable = false;
    let delayStartedAt = performance.now();
    let bufferAdvancedAt = delayStartedAt;
    let observedBufferEnd = -1;
    let hlsDetails: LevelDetails | null = null;
    let hlsTargetLatency = 0;
    let hlsBaselineAdjustment = 0;
    let delayHasPlayed = false;
    let flvInputEnded = false;
    let defaultPlaybackStart: { mediaTime: number; startedAt: number } | null = null;
    let flvDefaultBufferSeconds: number | null = null;
    const delayBufferingText = `正在建立 ${delaySeconds} 秒延迟`;

    setDelayStatus(delaySeconds ? delayBufferingText : null);
    setIsDelayPlaybackHeld(delaySeconds > 0);
    applyAudio();
    latestBadgeTextRef.current = activeProtocol;
    setLiveBadge(activeProtocol);

    const triggerSeamlessReconnect = (reason: string) => {
      if (!isCurrent() || reconnectTriggered || userPausedRef.current) return;
      reconnectTriggered = true;
      // Preserve last live frame on poster immediately so reconnect transition never flashes black
      captureFreezePoster();
      if (onAutoReconnectRef.current) {
        onAutoReconnectRef.current(reason, mediaEpoch);
      } else {
        onErrorRef.current?.(`直播流连接已断开（${reason}），正在重连`, mediaEpoch);
      }
    };

    const tryFlvFallback = () => {
      if (
        padMode || !flvFallbackUrl ||
        useFlvFallback ||
        disposed ||
        userPausedRef.current ||
        !mpegts.isSupported()
      ) {
        return false;
      }
      // Some drivers report HEVC/AV1 support but fail to decode, or primary HLS fMP4 HEVC fails.
      // Switch to compatible H.264 FLV for this room until room/quality/manual reload changes.
      reconnectTriggered = true;
      captureFreezePoster();
      setUseHlsFallback(false);
      setUseFlvFallback(true);
      onFlvFallbackRef.current?.();
      return true;
    };

    const preferPadFallback = (codecError: boolean) => {
      if (!padMode) return false;
      if (codecError && (streamCodec === 'hevc' || loaderType === 'huya-annexb-hevc')) {
        triggerSeamlessReconnect('hevc-decode-error');
        return true;
      }
      if (activeProtocol === 'FLV' && (Hls.isSupported() || video.canPlayType('application/vnd.apple.mpegurl'))) {
        triggerSeamlessReconnect('prefer-hls');
        return true;
      }
      return false;
    };

    const handleMediaError = () => {
      if (!isCurrent() || reconnectTriggered) return;
      const code = video.error?.code;
      if (
        code === MediaError.MEDIA_ERR_DECODE ||
        code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
      ) {
        if (preferPadFallback(true) || tryFlvFallback()) return;
        if (tvMode && !useFlvFallback && (loaderType === 'huya-annexb-hevc' || streamCodec === 'hevc')) {
          triggerSeamlessReconnect('hevc-decode-error');
          return;
        }
      }
      // Native HLS (<video src="...m3u8"> without hls.js) reports network/expired errors via MediaError
      if (!hlsPlayer && !flvPlayer && code) {
        triggerSeamlessReconnect('hls-error');
      }
    };

    const estimatedHlsEdge = () => hlsDetails
      ? hlsDetails.edge + Math.min(hlsDetails.age, 3 * hlsDetails.targetduration)
      : NaN;

    const setHlsDelayTarget = (details: LevelDetails) => {
      if (!hlsPlayer) return;
      const target = Math.max(details.targetduration, 3 * details.targetduration + hlsBaselineAdjustment) +
        delaySeconds;
      if (target === hlsTargetLatency) return;
      hlsTargetLatency = target;
      hlsPlayer.targetLatency = target;
      hlsPlayer.config.liveMaxLatencyDuration = target + 7 * details.targetduration;
      hlsPlayer.config.maxBufferLength = Math.max(30, target + 2 * details.targetduration);
    };

    const captureDefaultPlaybackStart = () => {
      if (defaultPlaybackStart || video.seeking || !video.buffered.length ||
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
      const mediaTime = Math.max(video.currentTime, video.buffered.start(0));
      defaultPlaybackStart = { mediaTime, startedAt: performance.now() };
      if (hlsDetails) {
        // 先沿用 HLS 的默认选片，再以足以正常起播的那一刻建立额外延迟。
        hlsBaselineAdjustment = estimatedHlsEdge() - mediaTime - 3 * hlsDetails.targetduration;
        setHlsDelayTarget(hlsDetails);
      }
    };

    const delayedTargetTime = (defaultBufferSeconds = flvDefaultBufferSeconds) => {
      if (activeProtocol === 'FLV') {
        return defaultBufferSeconds !== null && video.buffered.length
          ? video.buffered.end(video.buffered.length - 1) - defaultBufferSeconds - delaySeconds
          : NaN;
      }
      return estimatedHlsEdge() - hlsTargetLatency;
    };

    const isHlsAheadOfDelayTarget = () => {
      if (activeProtocol !== 'HLS' || !hlsDetails) return false;
      const tolerance = Math.max(0.85, Math.min(2, hlsDetails.targetduration / 2));
      return video.currentTime - delayedTargetTime() > tolerance;
    };

    const updateDanmakuPlaybackLag = () => {
      if (delaySeconds > 0 && !flvInputEnded) {
        const lag = delayedTargetTime() - video.currentTime;
        danmakuDelayQueueRef.current?.setPlaybackLag(lag * 1000);
      }
    };

    const setDelayedDanmakuPlaying = (playing: boolean) => {
      if (delaySeconds === 0) return;
      if (playing) updateDanmakuPlaybackLag();
      danmakuDelayQueueRef.current?.setPlaying(playing);
      setIsDelayPlaybackHeld(!playing);
    };

    const delayCannotStart = (description: string) => {
      delayUnavailable = true;
      setDelayedDanmakuPlaying(false);
      setDelayStatus(description);
    };

    const tryStartDelayedPlayback = () => {
      if (disposed || delayPrepared || delayUnavailable || reconnectTriggered || userPausedRef.current) return;
      const ranges = video.buffered;
      const now = performance.now();
      const bufferEnd = ranges.length ? ranges.end(ranges.length - 1) : NaN;
      if (bufferEnd > observedBufferEnd + 0.05) {
        observedBufferEnd = bufferEnd;
        bufferAdvancedAt = now;
      }

      captureDefaultPlaybackStart();
      const elapsed = defaultPlaybackStart ? (now - defaultPlaybackStart.startedAt) / 1000 : -1;
      let defaultBufferSeconds = flvDefaultBufferSeconds;
      if (activeProtocol === 'FLV' && defaultBufferSeconds === null && defaultPlaybackStart) {
        defaultBufferSeconds = estimateFlvDefaultBufferSeconds(
          bufferEnd - defaultPlaybackStart.mediaTime,
          elapsed,
          delaySeconds
        );
      }
      const calibratingHls = activeProtocol === 'HLS' && !delayHasPlayed;
      const desiredTime = calibratingHls
        ? (defaultPlaybackStart && elapsed >= delaySeconds
            ? defaultPlaybackStart.mediaTime + elapsed - delaySeconds : NaN)
        : delayedTargetTime(defaultBufferSeconds);
      const target = getBufferedDelayTarget(ranges, desiredTime);
      let positioned = false;
      if (target !== null && video.readyState >= HTMLMediaElement.HAVE_METADATA && !video.seeking) {
        try {
          if (activeProtocol === 'HLS') {
            // 等待跳转落定再开播。滑动列表更新时库可能先把播放头移回窗口内。
            if (Math.abs(video.currentTime - target) > 0.25) {
              video.currentTime = target;
              return;
            }
            positioned = video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
          } else {
            if (Math.abs(video.currentTime - target) > 0.1) video.currentTime = target;
            positioned = true;
          }
        } catch {
          // 缓冲可能在更新，下一次采样重新判断位置。
        }
      }
      if (positioned) {
        if (calibratingHls && hlsDetails) {
          hlsBaselineAdjustment = estimatedHlsEdge() - (desiredTime + delaySeconds) -
            3 * hlsDetails.targetduration;
          setHlsDelayTarget(hlsDetails);
        }
        flvDefaultBufferSeconds = defaultBufferSeconds;
        delayPrepared = true;
        video.playbackRate = 1;
        applyAudio();
        void video.play().catch(handleAutoplayError);
        return;
      }

      const playlistSeconds = hlsDetails?.targetduration ?? 0;
      const bufferTimeout = Math.max(12, 3 * playlistSeconds) * 1000;
      if (now - bufferAdvancedAt >= bufferTimeout) {
        if (tryFlvFallback()) return;
        if (!padMode && canFallbackToHls) {
          setUseHlsFallback(true);
          return;
        }
        setDelayStatus(`缓冲未增长，正在重新建立 ${delaySeconds} 秒延迟`);
        triggerSeamlessReconnect(delayHasPlayed ? 'stall-watchdog' : 'startup-timeout');
      } else if (now - delayStartedAt >= (delaySeconds + Math.max(18, 4 * playlistSeconds)) * 1000) {
        setDelayStatus(`当前直播流的连续缓冲不足，正在尝试建立 ${delaySeconds} 秒延迟`);
      }
    };

    const resumeDelayedPlayback = () => {
      if (delayUnavailable || reconnectTriggered || userPausedRef.current) return;
      if (flvInputEnded) {
        void video.play().catch(() => {});
        return;
      }
      delayPrepared = false;
      delayStartedAt = performance.now();
      bufferAdvancedAt = delayStartedAt;
      observedBufferEnd = -1;
      startupTicks = 0;
      stalledTicks = 0;
      lastObservedTime = -1;
      setDelayedDanmakuPlaying(false);
      setDelayStatus(delayBufferingText);
      if (!video.paused) {
        const frame = delayHasPlayed ? captureFreezePoster() : undefined;
        if (frame) setDelayFreezeFrame(frame);
        video.pause();
      }
      tryStartDelayedPlayback();
    };
    if (delaySeconds > 0) resumeDelayedPlaybackRef.current = resumeDelayedPlayback;

    const jumpToLiveEdgeAndPlay = (v: HTMLVideoElement) => {
      if (delaySeconds > 0) {
        resumeDelayedPlayback();
        return;
      }
      if (v.buffered && v.buffered.length > 0) {
        try {
          const firstStart = v.buffered.start(0);
          const lastIdx = v.buffered.length - 1;
          const lastStart = v.buffered.start(lastIdx);
          const lastEnd = v.buffered.end(lastIdx);
          const span = lastEnd - lastStart;
          // CRITICAL: target must be strictly inside the last buffered range [lastStart, lastEnd).
          // Seeking into an unbuffered gap between two ranges causes mpegts.js SeekingHandler to flush
          // the entire MSE SourceBuffer and abort the live stream!
          if (Number.isFinite(lastEnd) && span >= 0.8) {
            const desired = lastEnd - Math.min(1.2, span * 0.45);
            const target = Math.max(lastStart + 0.15, Math.min(lastEnd - 0.25, desired));
            const fellBehindBuffer = v.currentTime < firstStart - 0.05;
            const stuckBeforeGap = v.buffered.length > 1 && v.currentTime < lastStart - 0.05;
            if ((fellBehindBuffer || stuckBeforeGap || target > v.currentTime + 1.5) && target > v.currentTime) {
              v.currentTime = target;
            }
          }
        } catch {
          // Ignore seek errors
        }
      }
      v.playbackRate = 1;
      applyAudio();
      void v.play().catch(() => {});
    };

    const handlePlaying = () => {
      if (isCurrent() && delayPrepared && (delaySeconds === 0 || !userPausedRef.current)) {
        if (delaySeconds > 0) {
          if (isHlsAheadOfDelayTarget()) {
            resumeDelayedPlayback();
            return;
          }
          delayHasPlayed = true;
          setDelayedDanmakuPlaying(true);
          setDelayStatus(null);
        }
        setDelayFreezeFrame(null);
        playedOnce = true;
        stalledTicks = 0;
        if (!userPausedRef.current) {
          setIsPaused(false);
        }
        if (video.poster) {
          video.removeAttribute('poster');
        }
        setVideoReady(true);
        applyAudio();
        if (!video.muted) {
          resumeAudioContextIfNeeded(video);
        }
        if (!userPausedRef.current) onPlayingRef.current?.();
      }
    };
    const handlePause = () => {
      if (disposed) return;
      if (userPausedRef.current) {
        setIsPaused(true);
        return;
      }
      if (!delayPrepared || delayUnavailable) return;
      // System/browser/MSE unexpected auto-pause (e.g. audio device change, window occlusion, buffer underrun):
      // Do NOT leave the live stream stuck paused — attempt immediate auto-resume!
      if (autoResumeTimer !== null) window.clearTimeout(autoResumeTimer);
      autoResumeTimer = window.setTimeout(() => {
        autoResumeTimer = null;
        if (!isCurrent() || userPausedRef.current) return;
        const v = video;
        if (v.paused) {
          if (delaySeconds > 0 ||
            (v.buffered.length > 0 && v.currentTime < v.buffered.start(0) - 0.05)) {
            jumpToLiveEdgeAndPlay(v);
          } else {
            applyAudio();
            void v.play().catch(() => {});
          }
        }
      }, 280);
    };
    const handleEnded = () => {
      if (!disposed && !userPausedRef.current) {
        triggerSeamlessReconnect(flvInputEnded ? 'flv-eof' : healthyTicks < 4 ? 'early-eof' : 'video-ended');
      }
    };
    const handleVisibility = () => {
      if (
        isCurrent() &&
        delayPrepared &&
        !document.hidden &&
        !userPausedRef.current &&
        video.paused
      ) {
        jumpToLiveEdgeAndPlay(video);
      }
    };
    const pauseDanmakuDelivery = () => setDelayedDanmakuPlaying(false);
    const resumeDanmakuAfterSeek = () => {
      if (!delayPrepared || userPausedRef.current) return;
      if (isHlsAheadOfDelayTarget()) {
        resumeDelayedPlayback();
      } else if (!video.paused && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        setDelayedDanmakuPlaying(true);
      }
    };
    if (delaySeconds > 0) {
      video.addEventListener('waiting', pauseDanmakuDelivery);
      video.addEventListener('seeking', pauseDanmakuDelivery);
      video.addEventListener('pause', pauseDanmakuDelivery);
      video.addEventListener('seeked', resumeDanmakuAfterSeek);
      video.addEventListener('canplay', captureDefaultPlaybackStart);
    }
    video.addEventListener('playing', handlePlaying);
    if (delaySeconds === 0) {
      video.addEventListener('loadeddata', handlePlaying);
      video.addEventListener('canplay', handlePlaying);
    }
    video.addEventListener('pause', handlePause);
    video.addEventListener('ended', handleEnded);
    video.addEventListener('error', handleMediaError);
    document.addEventListener('visibilitychange', handleVisibility);

    if (shouldUseFlv) {
      const useHuyaHevcLoader =
        loaderType === 'huya-annexb-hevc'
          ? !useFlvFallback
          : loaderType === 'standard'
            ? false
            : Boolean(platform === 'huya' && flvUrl && flvFallbackUrl && !useFlvFallback);
      const useDouyuFlvLoader =
        platform === 'douyu' &&
        !useHuyaHevcLoader &&
        typeof DouyuFlvLoader?.isSupported === 'function' &&
        DouyuFlvLoader.isSupported();
      const customLoader = useHuyaHevcLoader
        ? HuyaHevcLoader
        : useDouyuFlvLoader
          ? DouyuFlvLoader
          : undefined;
      // mpegts.js Worker clones config over postMessage; keep customLoader inline on main thread
      const wantWorker =
        typeof Worker !== 'undefined' && !disableFlvWorker && !customLoader;
      try {
        flvPlayer = mpegts.createPlayer(
          {
            type: 'flv',
            isLive: true,
            url: targetUrl,
            cors: true,
          },
          {
            enableWorker: wantWorker,
            ...(customLoader ? { customLoader } : {}),
            enableStashBuffer: true,
            stashInitialSize: 128 * 1024,
            // Critical for continuous live FLV: prevent mpegts.js LoadingController from pausing/aborting HTTP stream
            lazyLoad: false,
            // Disable aggressive hard-seek latency chasing so a stable stream never jumps/skips frames
            liveBufferLatencyChasing: false,
            autoCleanupSourceBuffer: true,
            ...flvBackBuffer(compactBufferRef.current, delaySeconds, useHuyaHevcLoader),
          }
        );

        flvPlayer.attachMediaElement(video);
        flvPlayer.load();
        const playPromise = delaySeconds === 0 && !userPausedRef.current ? flvPlayer.play() : undefined;
        if (playPromise && typeof playPromise.catch === 'function') {
          void playPromise.catch(handleAutoplayError);
        }

        // Critical for long playback: CDNs periodically close chunked HTTP-FLV connections (EOF)
        // which fires LOADING_COMPLETE rather than ERROR — reconnect seamlessly with a fresh URL!
        // Do NOT downgrade codec on network EOF; mark early closes as 'early-eof' so LivePane switches CDN line.
        flvPlayer.on(mpegts.Events.LOADING_COMPLETE, () => {
          if (!isCurrent() || reconnectTriggered) return;
          // 延迟播放仍有可呈现的画面，先播放本地缓冲再刷新线路。
          if (delaySeconds > 0 && delayPrepared && delayHasPlayed) {
            flvInputEnded = true;
            return;
          }
          if (!userPausedRef.current) {
            triggerSeamlessReconnect(healthyTicks < 4 ? 'early-eof' : 'flv-eof');
          }
        });

        flvPlayer.on(
          mpegts.Events.ERROR,
          (errType: string, errDetail: string, errInfo?: { code?: number; msg?: string }) => {
            if (!isCurrent() || reconnectTriggered) return;
            const isDouyuRangeReset =
              useDouyuFlvLoader &&
              errDetail === mpegts.ErrorDetails.NETWORK_EXCEPTION &&
              typeof errInfo?.msg === 'string' &&
              errInfo.msg.includes(DOUYU_LIVE_RANGE_UNSUPPORTED);
            if (isDouyuRangeReset && !userPausedRef.current) {
              triggerSeamlessReconnect('flv-error');
              return;
            }
            if (healthyTicks < 4) {
              const isCodecOrVariantFailure =
                errType !== mpegts.ErrorTypes.NETWORK_ERROR ||
                errDetail === mpegts.ErrorDetails.NETWORK_STATUS_CODE_INVALID ||
                (useHuyaHevcLoader && errDetail === mpegts.ErrorDetails.NETWORK_EXCEPTION);
              if (isCodecOrVariantFailure && (preferPadFallback(true) || tryFlvFallback())) return;
              if (
                !isCodecOrVariantFailure &&
                !userPausedRef.current &&
                (errDetail === mpegts.ErrorDetails.NETWORK_UNRECOVERABLE_EARLY_EOF ||
                  errDetail === mpegts.ErrorDetails.NETWORK_TIMEOUT)
              ) {
                triggerSeamlessReconnect('early-eof');
                return;
              }
            }
          // After healthy long playback, an FLV error is usually a CDN edge reset or expired signed URL.
          // NEVER fall back to the stale hlsUrl captured 30-60 minutes ago (which is also expired -> 403 loop)!
          // Instead fetch a fresh signed FLV URL immediately for zero-black-screen seamless resume.
          if (healthyTicks >= 4 && !userPausedRef.current) {
            triggerSeamlessReconnect('flv-error');
            return;
          }
          // If Worker demux failed before first healthy frame on a non-network error, retry once inline!
          if (wantWorker && healthyTicks === 0 && errType !== mpegts.ErrorTypes.NETWORK_ERROR) {
            setDisableFlvWorker(true);
            return;
          }
          if (healthyTicks < 4 && (preferPadFallback(false) || tryFlvFallback())) return;
          if (!padMode && canFallbackToHls) {
            captureFreezePoster();
            setUseHlsFallback(true);
            return;
          }
          onErrorRef.current?.(`FLV 播放中断 (${errType}: ${errDetail})`, mediaEpoch);
        });
      } catch (e) {
        if (preferPadFallback(true)) {
          // 平板由服务端统一选择兼容管线。
        } else if (wantWorker) {
          setDisableFlvWorker(true);
        } else if (tryFlvFallback()) {
          // Retry the compatible FLV before changing protocols.
        } else if (!padMode && canFallbackToHls) {
          setUseHlsFallback(true);
        } else {
          onErrorRef.current?.(e instanceof Error ? e.message : 'FLV 播放器初始化失败', mediaEpoch);
        }
      }
    } else if (Hls.isSupported()) {
      hlsPlayer = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startFragPrefetch: true,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 10,
        maxLiveSyncPlaybackRate: 1.08,
        backBufferLength: 15,
      });
      if (delaySeconds > 0) {
        hlsPlayer.on(Hls.Events.LEVEL_UPDATED, (_event, { details }) => {
          if (!details.live) {
            if (!hlsDetails) delayCannotStart('当前播放列表为回放，无法设置直播延迟');
            return;
          }
          hlsDetails = details;
          if (defaultPlaybackStart) setHlsDelayTarget(details);
        });
      }
      hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!isCurrent() || delaySeconds > 0 || userPausedRef.current) return;
        applyAudio();
        void video.play().catch(handleAutoplayError);
      });
      hlsPlayer.on(Hls.Events.ERROR, (_event, data) => {
        if (!isCurrent() || reconnectTriggered || !data.fatal) return;
        const httpCode = (data as { response?: { code?: number } }).response?.code;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && healthyTicks === 0 && (preferPadFallback(true) || tryFlvFallback())) {
          return;
        }
        // Expired signed HLS URL (HTTP 401/403/404/410, e.g. Bilibili ~1h token expiry):
        // Do NOT waste 4-8s retrying the same dead URL — immediately fetch a fresh signed URL!
        if (httpCode === 401 || httpCode === 403 || httpCode === 404 || httpCode === 410) {
          if (healthyTicks === 0 && tryFlvFallback()) return;
          triggerSeamlessReconnect('hls-expired');
          return;
        }
        if (recoverTries < 2) {
          recoverTries += 1;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hlsPlayer?.startLoad();
            return;
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hlsPlayer?.recoverMediaError();
            return;
          }
        }
        if (healthyTicks < 4 && tryFlvFallback()) {
          return;
        }
        if (healthyTicks >= 4 && !userPausedRef.current) {
          triggerSeamlessReconnect('hls-error');
          return;
        }
        onErrorRef.current?.(`HLS 播放中断 (${data.details || data.type})`, mediaEpoch);
      });
      hlsPlayer.loadSource(targetUrl);
      hlsPlayer.attachMedia(video);
    } else if (delaySeconds > 0) {
      delayCannotStart('当前播放器无法建立直播延迟，可设为 0 秒继续播放');
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = targetUrl;
      if (!userPausedRef.current) void video.play().catch(handleAutoplayError);
    } else {
      onErrorRef.current?.('当前环境不支持直连 MSE 解码', mediaEpoch);
    }

    const delayTimer = delaySeconds > 0 ? window.setInterval(tryStartDelayedPlayback, 200) : null;
    const statsTimer = window.setInterval(() => {
      if (!isCurrent() || (padMode && reconnectTriggered)) return;
      const v = video;
      if (!delayPrepared || delayUnavailable) return;
      if (flvInputEnded && v.ended) {
        triggerSeamlessReconnect('flv-eof');
        return;
      }
      let latencySec: number | null = null;
      let hasBuffer = false;
      let bufEnd = 0;

      if (delaySeconds > 0 && !flvInputEnded && !v.paused && !v.seeking && !userPausedRef.current) {
        const lag = delayedTargetTime() - v.currentTime;
        updateDanmakuPlaybackLag();
        const segment = activeProtocol === 'HLS' ? hlsDetails?.targetduration ?? 1 : 1;
        const tolerance = Math.max(1.4, segment);
        const seekThreshold = activeProtocol === 'FLV' ? 6 : Math.max(5, tolerance * 2);
        if (lag > seekThreshold || lag < -3.5 || isHlsAheadOfDelayTarget()) {
          resumeDelayedPlayback();
          return;
        }
        if (stalledTicks === 0 && lag > tolerance) {
          v.playbackRate = lag > tolerance * 2 ? 1.08 : 1.04;
        } else if (lag < tolerance * 0.65 || stalledTicks > 0) {
          v.playbackRate = 1;
        }
      }

      if (v.buffered && v.buffered.length > 0) {
        hasBuffer = true;
        const firstStart = v.buffered.start(0);
        const lastIdx = v.buffered.length - 1;
        const lastStart = v.buffered.start(lastIdx);
        bufEnd = v.buffered.end(lastIdx);
        const drift = bufEnd - v.currentTime;

        // Rescue only if currentTime fell behind cleaned SourceBuffer range (buffer gap stall)
        if (!flvInputEnded && !userPausedRef.current && v.currentTime < firstStart - 0.05) {
          jumpToLiveEdgeAndPlay(v);
        } else if (Number.isFinite(drift) && drift >= 0) {
          latencySec = Math.round(drift * 10) / 10;
          // Stability-first FLV latency control:
          // Never hard-jump a healthy stream; only apply imperceptible playbackRate catch-up if drift grows large,
          // and only hard-seek on extreme backlog (>24s, e.g. system sleep resume) strictly inside the last range.
          if (activeProtocol === 'FLV' && delaySeconds === 0 && !v.paused && !userPausedRef.current) {
            if (drift > 24 && bufEnd - lastStart >= 1.2) {
              try {
                v.playbackRate = 1;
                v.currentTime = Math.max(lastStart + 0.2, bufEnd - 1.8);
              } catch {
                // Ignore seek errors
              }
            } else if (stalledTicks === 0 && drift > 12.0) {
              if (v.playbackRate !== 1.08) v.playbackRate = 1.08;
            } else if (stalledTicks === 0 && drift > 8.5) {
              if (v.playbackRate !== 1.04) v.playbackRate = 1.04;
            } else if (drift <= 4.5 || stalledTicks > 0) {
              if (v.playbackRate !== 1) v.playbackRate = 1;
            }
          }
        }
      }

      // Watchdog for long playback: detect unexpected pause or truly frozen frames while user did NOT pause.
      // Never falsely trigger stall reconnect while the window or pane is hidden (minimized / boss-key / maximize-hidden).
      const isPaneHidden = document.hidden || Boolean(isObscuredRef.current) || v.offsetParent === null;
      if (!userPausedRef.current && !isPaneHidden) {
        if (v.paused && hasBuffer && v.readyState >= 2) {
          if (delaySeconds > 0) {
            resumeDelayedPlayback();
            return;
          }
          void v.play().catch(() => {});
        }

        const hasAudioOnlyProgress =
          v.readyState >= 2 &&
          v.videoWidth === 0 &&
          ((!v.paused &&
            v.currentTime > 0.25 &&
            (lastObservedTime < 0 || v.currentTime - lastObservedTime >= 0.08)) ||
            isAudioOnlyStageRef.current);

        if (hasAudioOnlyProgress && !isAudioOnlyStageRef.current) {
          setIsAudioOnlyStage(true);
        }

        if (v.readyState >= 2 && (v.videoWidth > 0 || hasAudioOnlyProgress)) {
          startupTicks = 0;
          lastProgressTick = 0;
          if (lastObservedTime >= 0 && Math.abs(v.currentTime - lastObservedTime) < 0.05) {
            stalledTicks += 1;
            setDelayedDanmakuPlaying(false);
            healthyTicks = 0;
            if (v.playbackRate !== 1) {
              v.playbackRate = 1;
            }
            // Jump quickly if there is an actual disjoint buffer gap (v.buffered.length > 1) and a playable range ahead;
            // on a normal single-range network pause, NEVER seek (seeking triggers mpegts flush!) — wait briefly then reconnect cleanly.
            if (!flvInputEnded && stalledTicks === 2 && hasBuffer && v.buffered.length > 1) {
              jumpToLiveEdgeAndPlay(v);
            } else if (stalledTicks >= 6) {
              // Hard stall (~9s completely frozen): TCP socket stalled or signed URL expired -> reconnect cleanly
              triggerSeamlessReconnect(flvInputEnded ? 'flv-eof' : 'stall-watchdog');
              return;
            }
          } else {
            stalledTicks = 0;
            healthyTicks += 1;
            if (!v.paused && !v.seeking && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
              setDelayedDanmakuPlaying(true);
            }
            // After ~15s of continuous healthy playback, reset transient HLS recover budget
            if (healthyTicks >= 10 && recoverTries > 0) {
              recoverTries = 0;
            }
          }
          lastObservedTime = v.currentTime;
        } else {
          // Stream has not decoded its first frame or audio progress yet: guard against blackhole CDN nodes
          startupTicks += 1;
          const stats = flvPlayer?.statisticsInfo;
          // mpegts.js reports KiB/s. The initial FLV header alone registers a small nonzero speed.
          const advancing = v.seeking || bufEnd > startupBufferedEnd + 0.05 ||
            (stats && 'speed' in stats && (stats.speed ?? 0) >= 1);
          if (advancing) lastProgressTick = startupTicks;
          startupBufferedEnd = bufEnd;
          if (startupTicks >= startupTimeoutTicks({
            flv: activeProtocol === 'FLV', played: playedOnce,
            delaySeconds, lastProgressTick,
          })) {
            startupTicks = 0;
            lastProgressTick = 0;
            if (preferPadFallback(false) || tryFlvFallback()) return;
            if (!padMode && canFallbackToHls) {
              setUseHlsFallback(true);
              return;
            }
            triggerSeamlessReconnect('startup-timeout');
            return;
          }
        }
      } else {
        stalledTicks = 0;
        startupTicks = 0;
        lastProgressTick = 0;
        if (userPausedRef.current && v.playbackRate !== 1) {
          v.playbackRate = 1;
        }
      }

      if ((delaySeconds === 0 || delayHasPlayed) &&
        v.readyState >= 2 && (v.videoWidth > 0 || isAudioOnlyStageRef.current || v.currentTime > 0.25)) {
        if (v.videoWidth > 0) {
          setVideoReady(true);
        }
        if (stalledTicks === 0 && !v.paused) {
          onPlayingRef.current?.();
        }
      }
      if (isPaneHidden) return;
      probeBlankAudioCanvas(v);

      const resolution =
        v.videoWidth && v.videoHeight ? `${v.videoWidth}×${v.videoHeight}` : undefined;
      const resTag = v.videoHeight ? `${Math.min(v.videoWidth, v.videoHeight)}P` : '';
      const roundedLatency = latencySec !== null ? Math.round(latencySec) : null;
      const nextBadge = [resTag, activeProtocol, roundedLatency !== null ? `${roundedLatency}s` : '']
        .filter(Boolean)
        .join(' · ');
      latestBadgeTextRef.current = nextBadge;
      const effectiveHovered = isPaneIdleManagedRef.current
        ? Boolean(paneHoveredRefProp.current?.current ?? playerHoveredRef.current)
        : playerHoveredRef.current;
      const paneIdleHidden =
        isPaneIdleManagedRef.current && Boolean(panePointerIdleRefProp.current?.current);
      const controlsVisible =
        (effectiveHovered && !paneIdleHidden) ||
        userPausedRef.current ||
        controlsPopupOpenRef.current;
      if (controlsVisible) {
        setLiveBadge((prev) => (prev === nextBadge ? prev : nextBadge));
      }
      onStatsRef.current?.({ protocol: activeProtocol, latencySec: roundedLatency, resolution });
      onPlaybackSampleRef.current?.({
        currentTime: v.currentTime,
        paused: v.paused || userPausedRef.current,
        muted: v.muted,
        readyState: v.readyState,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        protocol: activeProtocol,
        latencySec: roundedLatency,
      });
    }, 1500);

    return () => {
      if (nextPlaybackRef.current.streamKey === streamKey && (!video.paused || delayHasPlayed) &&
        (delaySeconds > 0 || nextPlaybackRef.current.delaySeconds > 0)) {
        const frame = captureFreezePoster();
        if (frame) setDelayFreezeFrame(frame);
      }
      disposed = true;
      if (mediaInstanceRef.current === instance) mediaInstanceRef.current = null;
      resumeDelayedPlaybackRef.current = null;
      if (delayTimer !== null) window.clearInterval(delayTimer);
      window.clearInterval(statsTimer);
      if (autoResumeTimer !== null) window.clearTimeout(autoResumeTimer);
      video.removeEventListener('waiting', pauseDanmakuDelivery);
      video.removeEventListener('seeking', pauseDanmakuDelivery);
      video.removeEventListener('pause', pauseDanmakuDelivery);
      video.removeEventListener('seeked', resumeDanmakuAfterSeek);
      video.removeEventListener('canplay', captureDefaultPlaybackStart);
      video.removeEventListener('playing', handlePlaying);
      video.removeEventListener('loadeddata', handlePlaying);
      video.removeEventListener('canplay', handlePlaying);
      video.removeEventListener('pause', handlePause);
      video.removeEventListener('ended', handleEnded);
      video.removeEventListener('error', handleMediaError);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (flvPlayer) {
        try {
          flvPlayer.pause();
        } catch {
          // Continue teardown steps independently
        }
        try {
          flvPlayer.unload();
        } catch {
          // Continue teardown steps independently
        }
        try {
          flvPlayer.detachMediaElement();
        } catch {
          // Continue teardown steps independently
        }
        try {
          flvPlayer.destroy();
        } catch {
          // Ignore teardown errors
        }
      }
      if (hlsPlayer) {
        try {
          hlsPlayer.destroy();
        } catch {
          // Ignore teardown errors
        }
      }
      video.playbackRate = 1;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // Ignore
      }
    };
  }, [
    platform,
    flvUrl,
    flvFallbackUrl,
    hlsUrl,
    loaderType,
    tvMode,
    padMode,
    streamCodec,
    canControlVolume,
    syncVideoVolume,
    resumeAudioContextIfNeeded,
    videoAudioResetKey,
    mediaEpoch,
    updateAutoplayBlock,
    useFlvFallback,
    useHlsFallback,
    disableFlvWorker,
    reloadToken,
    suspended,
    pauseSuspended,
    probeBlankAudioCanvas,
    delaySeconds,
    captureFreezePoster,
    streamKey,
  ]);

  useEffect(() => {
    if (touchLocked || effectiveCompactDock || !isPriorityPane || isObscured || (suspended && !isPaused)) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (composerOpenRef.current) return;
      if (document.querySelector('.modal-backdrop, [role="dialog"], [role="alertdialog"], .dm-style-popover')) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && containerRef.current?.contains(target)) return;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        tag === 'button' ||
        tag === 'a' ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        target?.closest(
          'button, a[href], [role="button"], [role="slider"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"], [role="tab"], [contenteditable="true"]'
        )
      ) {
        return;
      }
      e.preventDefault();
      if (!e.repeat) {
        togglePlayPause();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [compactDock, isPriorityPane, isObscured, suspended, isPaused, touchLocked, togglePlayPause]);

  useEffect(() => {
    if (!dmPanelOpen || padMode) return;
    const onDown = (e: MouseEvent) => {
      if (dmPanelRef.current && !dmPanelRef.current.contains(e.target as Node)) {
        setDmPanelOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [dmPanelOpen, padMode]);

  const isIdleHidden =
    (isFullscreen || miniMode) &&
    controlsIdle &&
    !isPaused &&
    !dmPanelOpen &&
    !composerOpen &&
    !scDrawerOpen &&
    !chatAdjusting &&
    !miniMoreOpen &&
    !volumePopoverOpen &&
    !pendingBoostConfirm;
  const miniDensity = resolveMiniControlDensity(miniWidth);
  const canDirectSend = supportsDirectDanmakuSend(platform) && Boolean(sendDanmakuFn);
  const platformName = platform ? PLATFORMS[platform].shortName : '';
  const placeComposer = (composer: React.ReactNode) => padMode
    ? createPortal(composer, document.fullscreenElement ?? document.body)
    : composer;

  const danmakuVisible = !previewMode && danmakuEnabled && (padMode || !suspended) && (delaySeconds === 0 || !pauseSuspended);
  const danmakuObscured = Boolean(isObscured || effectiveCompactDock);
  const canAdjustChatPosition = !previewMode && danmakuVisible && danmakuMode === 'chat' && !danmakuObscured &&
    !touchLocked && !miniMode && !tvMode && !stageInert && Boolean(normalizeMiniChatRoomKey(chatPositionRoomKey));
  const dmSettings = !previewMode && dmPanelOpen && !touchLocked && !effectiveCompactDock &&
    onChangeDanmakuArea && onChangeDanmakuOpacity && onChangeDanmakuFontSize &&
    onChangeDanmakuSpeed && onChangeDanmakuMode && onChangeDanmakuBlockKeywords ? (
    <DanmakuSettingsPopover
      variant={padMode ? 'pad' : 'player'}
      area={danmakuArea}
      opacity={danmakuOpacity}
      fontSize={danmakuFontSize}
      speed={danmakuSpeed}
      mode={danmakuMode}
      blockKeywords={danmakuBlockKeywords}
      showSuperChat={danmakuShowSuperChat}
      onChangeArea={onChangeDanmakuArea}
      onChangeOpacity={onChangeDanmakuOpacity}
      onChangeFontSize={onChangeDanmakuFontSize}
      onChangeSpeed={onChangeDanmakuSpeed}
      onChangeMode={onChangeDanmakuMode}
      onChangeBlockKeywords={onChangeDanmakuBlockKeywords}
      onChangeShowSuperChat={onChangeDanmakuShowSuperChat}
      onAdjustChatPosition={canAdjustChatPosition ? () => {
        setDmPanelOpen(false);
        setAdjustRequestToken(token => token + 1);
      } : undefined}
    />
  ) : null;

  return (
    <div
      ref={containerRef}
      className={`direct-player-root ${isPaused ? 'is-paused' : ''} ${isFullscreen ? 'is-fullscreen' : ''} ${
        miniMode ? 'is-mini-mode' : ''
      } ${
        isPaneIdleManaged ? 'is-pane-idle-managed' : ''
      } ${
        isIdleHidden ? 'is-idle' : ''
      } ${!compactDock && (dmPanelOpen || composerOpen || scDrawerOpen || miniMoreOpen || volumePopoverOpen || Boolean(pendingBoostConfirm)) ? 'dm-menu-open' : ''} ${
        compactDock ? 'is-compact-dock' : ''
      }`}
      data-pad-controls={padMode ? (padControlsVisible ? 'open' : 'closed') : undefined}
      data-touch-locked={touchLocked || undefined}
      tabIndex={compactDock || touchLocked ? -1 : 0}
      onClick={(event) => {
        const target = event.target;
        if (!padMode || touchLocked || !(target instanceof Element) ||
          target.closest('button, input, .danmaku-chat-panel, .sc-overlay-anchor, [role="dialog"]') ||
          (target !== event.currentTarget && !target.closest('.direct-video, .direct-audio-stage'))) return;
        const latest = latestBadgeTextRef.current;
        setLiveBadge((current) => current === latest ? current : latest);
        setPadControlsOpen((visible) => !visible);
      }}
      onMouseEnter={() => {
        playerHoveredRef.current = true;
        const latest = latestBadgeTextRef.current;
        setLiveBadge((prev) => (prev === latest ? prev : latest));
      }}
      onMouseLeave={() => {
        playerHoveredRef.current = false;
      }}
      onMouseMove={() => {
        if ((isFullscreen || miniMode) && !padMode && !touchLocked) wakeControls();
      }}
      onMouseDown={() => {
        if ((isFullscreen || miniMode) && !padMode && !touchLocked) wakeControls();
        if (!mutedRef.current) {
          resumeAudioContextIfNeeded(videoRef.current);
        }
      }}
      onWheel={(e) => {
        if (compactDock || touchLocked || !canControlVolume) return;
        if ((isFullscreen || miniMode) && !padMode && !touchLocked) wakeControls();
        const target = e.target as HTMLElement | null;
        if (target?.closest('.dm-style-popover, .volume-boost-popover, .danmaku-chat-panel, .mini-popover-menu')) return;
        if (Math.abs(e.deltaY) < 4) return;
        e.preventDefault();
        applyVolumeDelta(e.deltaY < 0 ? 1 : -1);
      }}
      onKeyDown={(e) => {
        if (compactDock || touchLocked) return;
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (pendingBoostConfirm) {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setPendingBoostConfirm(null);
            containerRef.current?.focus();
          }
          return;
        }
        if (e.key === 'Escape' && volumePopoverOpen) {
          e.stopPropagation();
          setVolumePopoverOpen(false);
          containerRef.current?.focus();
          return;
        }
        if (e.key === 'Escape' && miniMoreOpen) {
          e.stopPropagation();
          setMiniMoreOpen(false);
          containerRef.current?.focus();
          return;
        }
        if (e.key === 'Escape' && composerOpen) {
          e.stopPropagation();
          setComposerOpen(false);
          containerRef.current?.focus();
          return;
        }
        if (e.key === 'Escape' && dmPanelOpen) {
          e.stopPropagation();
          setDmPanelOpen(false);
          return;
        }
        if (e.nativeEvent.isComposing) return;
        if (
          target?.closest(
            'button, a[href], [role="button"], [role="slider"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"], [role="tab"]'
          ) ||
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          target?.isContentEditable
        ) {
          return;
        }
        if (e.key === 'Enter' && tvMode) {
          e.preventDefault();
          e.stopPropagation();
          if (autoplayAudioBlocked) {
            unlockAutoplayAudio();
          } else {
            wakeControls();
          }
          return;
        }
        if (e.key === 'Enter' && platform && !miniMode) {
          e.preventDefault();
          e.stopPropagation();
          setComposerOpen(true);
          return;
        }
        if (e.code === 'Space') {
          if (
            e.ctrlKey ||
            e.metaKey ||
            e.altKey ||
            !isPriorityPane ||
            isObscured ||
            (suspended && !isPaused) ||
            composerOpen ||
            document.querySelector('.modal-backdrop, [role="dialog"], [role="alertdialog"], .dm-style-popover')
          ) {
            return;
          }
          e.preventDefault();
          if (!e.repeat) {
            togglePlayPause();
          }
        } else if (e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          toggleFullscreen();
        } else if (e.key === 'ArrowUp' && canControlVolume) {
          e.preventDefault();
          applyVolumeDelta(1);
        } else if (e.key === 'ArrowDown' && canControlVolume) {
          e.preventDefault();
          applyVolumeDelta(-1);
        }
      }}
    >
      <video
        key={videoAudioResetKey}
        ref={videoRef}
        className={`direct-video ${videoReady && !delayIsBuffering ? 'is-ready' : ''} ${fitMode === 'cover' ? 'fit-cover' : ''}`}
        style={delayIsBuffering ? { visibility: 'hidden' } : undefined}
        crossOrigin={tvMode ? undefined : 'anonymous'}
        autoPlay={!padMode && delaySeconds === 0 && !isPaused}
        playsInline
        muted={muted || ((padMode || tvMode) && autoplayAudioBlocked)}
        onClick={() => {
          if (tvMode && autoplayAudioBlocked) {
            unlockAutoplayAudio();
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (miniMode && onExitMiniMode) {
            onExitMiniMode();
          } else {
            toggleFullscreen();
          }
        }}
      />

      {miniMode &&
        renderMiniTopBar?.({
          width: miniWidth,
          idleHidden: isIdleHidden,
          onControlsHoverChange: (hovered) => {
            controlsHoveredRef.current = hovered;
            if (hovered) {
              if (idleTimerRef.current !== null) {
                window.clearTimeout(idleTimerRef.current);
                idleTimerRef.current = null;
              }
              setControlsIdle(false);
            } else if (miniMode) {
              scheduleIdleHide();
            }
          },
        })}

      {delayFreezeFrame && (
        <img
          className={`direct-delay-freeze ${fitMode === 'cover' ? 'fit-cover' : ''}`}
          src={delayFreezeFrame}
          alt=""
          draggable={false}
        />
      )}
      {delayStatus && (
        <div className="direct-delay-status">
          <span className="pane-loading-pill" role="status">{delayStatus}</span>
        </div>
      )}

      {!touchLocked && autoplayAudioBlocked && (tvMode || (padMode && !muted && !isPaused && !suspended)) && (
        <button
          ref={tvUnmuteBtnRef}
          type="button"
          className={padMode ? 'pad-unmute-banner' : 'tv-unmute-banner'}
          onClick={(e) => {
            e.stopPropagation();
            unlockAutoplayAudio();
          }}
        >
          <Volume2 size={20} />
          <span>{padMode ? '轻触开启声音' : '浏览器已静音自动起播 · 按遥控器【确定 / OK】键或点此开启声音'}</span>
        </button>
      )}

      {isAudioOnlyStage && platform === 'xiaohongshu' && (
        <div
          className={`direct-audio-stage ${isPaused || muted || volume === 0 ? 'is-quiet' : ''}`}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (miniMode && onExitMiniMode) {
              onExitMiniMode();
            } else {
              toggleFullscreen();
            }
          }}
        >
          {(coverUrl && !coverFailed) || (avatarUrl && !avatarFailed) ? (
            <img
              className="direct-audio-stage-bg"
              src={!coverFailed && coverUrl ? coverUrl : avatarUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              onError={() => {
                if (!coverFailed && coverUrl) setCoverFailed(true);
                else setAvatarFailed(true);
              }}
            />
          ) : null}
          <div className="direct-audio-stage-scrim" aria-hidden="true" />
          <div className="direct-audio-stage-card">
            <div className="direct-audio-avatar-wrap">
              <span className="direct-audio-ring r1" aria-hidden="true" />
              <span className="direct-audio-ring r2" aria-hidden="true" />
              {avatarUrl && !avatarFailed ? (
                <img
                  className="direct-audio-avatar"
                  src={avatarUrl}
                  alt={anchorName || '主播头像'}
                  draggable={false}
                  onError={() => setAvatarFailed(true)}
                />
              ) : (
                <div className="direct-audio-avatar-fallback" aria-hidden="true">
                  <AudioLines size={28} />
                </div>
              )}
            </div>

            <div className="direct-audio-pill">
              <span className="direct-audio-eq" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
              </span>
              <span>语音 / 电台直播 · 极速音频直连中</span>
            </div>

            <div className="direct-audio-title">{anchorName || '小红书语音直播间'}</div>
            {roomTitle && roomTitle !== anchorName && (
              <div className="direct-audio-subtitle">{roomTitle}</div>
            )}
            <div className="direct-audio-note">
              该房间视频流为纯色占位底图，连麦麦位与实时评论由网页端渲染
            </div>

            {!padMode && onSwitchToWebMode && (
              <button
                type="button"
                className="direct-audio-web-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onSwitchToWebMode();
                }}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                <Globe size={13} />
                <span>切换网页舞台（看连麦麦位 / 评论）</span>
              </button>
            )}
          </div>
        </div>
      )}

      {!previewMode && (
        <DanmakuOverlay
          playerRef={containerRef}
          slotIndex={slotIndex}
          platform={platform}
          isPlatformLoggedIn={canSendWithLogin}
          streamKey={streamKey}
          enabled={danmakuVisible}
          paused={isPaused || (delaySeconds > 0 && isDelayPlaybackHeld)}
          isObscured={danmakuObscured}
          isPriorityPane={isPriorityPane}
          area={danmakuArea}
          opacity={danmakuOpacity}
          fontSize={danmakuFontSize}
          fontScale={danmakuFontScale}
          speed={danmakuSpeed}
          mode={danmakuMode}
          blockKeywords={danmakuBlockKeywords}
          showSuperChat={danmakuShowSuperChat}
          subscribeBatch={danmakuSubscribeBatch}
          subscribeSuperChat={superChatSubscribe}
          superChatResyncToken={superChatResyncToken}
          touchLocked={touchLocked}
          miniMode={miniMode}
          padMode={padMode}
          tvMode={tvMode}
          stageInert={stageInert}
          adjustRequestToken={adjustRequestToken}
          positionRoomKey={chatPositionRoomKey}
          positionRoomAliasKey={chatPositionAliasKey}
          onChatAdjustingChange={setChatAdjusting}
          loginHint={padMode ? loginHint : undefined}
          delayQueue={danmakuDelayQueue}
          deliveryRoomKey={deliveryRoomKey}
          sendState={danmakuSendState}
          onSendDanmaku={tvMode || (padMode && !canDirectSend) ? undefined : handleSendDanmaku}
          onLoginPlatform={tvMode || padMode ? undefined : onLoginPlatform}
          onSwitchToWebMode={tvMode || padMode ? undefined : onSwitchToWebMode}
        />
      )}

      {!tvMode && !previewMode && (
        <SuperChatPanel
          padMode={padMode}
          miniMode={miniMode}
          playerRef={containerRef}
          slotIndex={slotIndex}
          platform={platform}
          streamKey={streamKey}
          enabled={danmakuEnabled && (padMode || !suspended) && (delaySeconds === 0 || !pauseSuspended)}
          showSuperChat={danmakuShowSuperChat}
          delayQueue={danmakuDelayQueue}
          paused={delaySeconds > 0 && isDelayPlaybackHeld}
          deliveryRoomKey={deliveryRoomKey}
          isObscured={Boolean(isObscured || effectiveCompactDock)}
          blockKeywords={danmakuBlockKeywords}
          onDrawerOpenChange={setScDrawerOpen}
          touchLocked={touchLocked}
          subscribeEvent={superChatSubscribe}
          loadSnapshot={superChatLoadSnapshot}
          resyncToken={superChatResyncToken}
        />
      )}

      {!previewMode && !touchLocked && composerOpen && platform && placeComposer(
        <div
          ref={composerRef}
          className={`direct-dm-composer${padMode ? ' pad-floating-composer' : ''}`}
          onPointerDown={(event) => {
            if (padMode && event.target instanceof Element && event.target.closest('button') &&
              document.activeElement === composerInputRef.current) event.preventDefault();
          }}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
        >
          {canDirectSend ? (
            canSendWithLogin ? (
              <form className="direct-dm-composer-form" onSubmit={(e) => void submitFloatingComposer(e)}>
                <input
                  ref={composerInputRef}
                  className="direct-dm-composer-input"
                  value={composerText}
                  maxLength={getDirectDanmakuMaxLength(platform)}
                  onChange={(e) => setComposerText(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Escape') {
                      setComposerOpen(false);
                      containerRef.current?.focus();
                    }
                  }}
                  placeholder={danmakuSendState === 'cooldown' ? '稍候再发弹幕' : `发送${platformName}弹幕（Enter）`}
                  disabled={danmakuSendState === 'sending'}
                />
                <button
                  type="submit"
                  className="direct-dm-composer-send"
                  disabled={danmakuSendState !== 'idle' || !composerText.trim()}
                  title="发送弹幕 (Enter)"
                >
                  <Send size={12} />
                  <span>{danmakuSendState === 'sending' ? '发送中' : '发送'}</span>
                </button>
                <button
                  type="button"
                  className="direct-dm-composer-close"
                  onClick={() => setComposerOpen(false)}
                  title="关闭输入框 (Esc)"
                >
                  <X size={13} />
                </button>
              </form>
            ) : (
              <div className="direct-dm-composer-notice">
                <span>{padMode ? loginHint : `登录${platformName}后可在直连模式发弹幕`}</span>
                <div className="direct-dm-composer-actions">
                  {!padMode && (
                    <button type="button" className="direct-dm-composer-action-btn primary"
                      onClick={() => {
                        setComposerOpen(false);
                        onLoginPlatform?.(platform);
                      }}
                    >
                      <KeyRound size={12} />
                      <span>登录{platformName}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="direct-dm-composer-close"
                    onClick={() => setComposerOpen(false)}
                    title="关闭"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            )
          ) : (
            <div className="direct-dm-composer-notice">
              <span>{padMode ? '当前平台暂不支持直连发弹幕' : '当前平台可切换到网页模式发弹幕'}</span>
              <div className="direct-dm-composer-actions">
                {!padMode && onSwitchToWebMode && (
                  <button
                    type="button"
                    className="direct-dm-composer-action-btn primary"
                    onClick={() => {
                      setComposerOpen(false);
                      onSwitchToWebMode();
                    }}
                  >
                    <Globe size={12} />
                    <span>切网页发弹幕</span>
                  </button>
                )}
                <button
                  type="button"
                  className="direct-dm-composer-close"
                  onClick={() => setComposerOpen(false)}
                  title="关闭"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {hudToast && <div className="direct-hud-toast">{hudToast}</div>}

      {!previewMode && !touchLocked && isPaused && (
        <button
          type="button"
          className="direct-playback-center"
          aria-label="继续播放直播"
          title="继续播放直播 (Space)"
          onClick={(e) => {
            e.stopPropagation();
            togglePlayPause();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Play size={30} fill="currentColor" style={{ marginLeft: 3 }} />
        </button>
      )}

      {touchLocked && onToggleTouchLock && (
        <button type="button" className="pad-unlock" onClick={onToggleTouchLock}>解除触控锁</button>
      )}
      {!previewMode && !touchLocked && <div
        ref={controlsBarRef}
        className="direct-controls-bar"
        inert={padMode && !padControlsVisible}
        onMouseEnter={() => {
          controlsHoveredRef.current = true;
          if (idleTimerRef.current !== null) {
            window.clearTimeout(idleTimerRef.current);
            idleTimerRef.current = null;
          }
          setControlsIdle(false);
        }}
        onMouseLeave={() => {
          controlsHoveredRef.current = false;
          if (isFullscreen || miniMode) scheduleIdleHide();
        }}
        onFocus={(e) => {
          const target = e.target as HTMLElement | null;
          let isKeyboardOrTextFocus = true;
          if (target && typeof target.matches === 'function') {
            try {
              isKeyboardOrTextFocus = target.matches(':focus-visible, input, textarea');
            } catch {
              isKeyboardOrTextFocus = true;
            }
          }
          controlsFocusedRef.current = isKeyboardOrTextFocus;
          if (isKeyboardOrTextFocus) {
            if (idleTimerRef.current !== null) {
              window.clearTimeout(idleTimerRef.current);
              idleTimerRef.current = null;
            }
            setControlsIdle(false);
          }
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            controlsFocusedRef.current = false;
            if (isFullscreen || miniMode) scheduleIdleHide();
          }
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {miniMode ? (
          <>
            <div className="direct-controls-group">
              <button
                type="button"
                className="direct-ctrl-btn"
                onClick={togglePlayPause}
                aria-label={isPaused ? '继续播放直播' : '暂停直播'}
                title={isPaused ? '继续播放直播 (Space)' : '暂停直播 (Space)'}
              >
                {isPaused ? (
                  <Play size={13} fill="currentColor" style={{ marginLeft: 1 }} />
                ) : (
                  <Pause size={13} fill="currentColor" />
                )}
              </button>

              {miniDensity === 'wide' && (
                <button
                  type="button"
                  className="direct-ctrl-btn"
                  onClick={onReload}
                  title="刷新直播流 / 追帧 (R)"
                >
                  <RefreshCw size={13} />
                </button>
              )}

              <div className="direct-volume-box" ref={volumeBoxRef}>
                <button
                  type="button"
                  className="direct-ctrl-btn"
                  onClick={() => {
                    if ((padMode || tvMode) && autoplayAudioBlocked && !muted) {
                      void unlockAutoplayAudio();
                    } else {
                      onToggleMute();
                    }
                  }}
                  title={effectiveMutedUi ? '取消静音 (M)' : '静音 (M)'}
                >
                  {effectiveMutedUi || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
                </button>
                {canControlVolume && miniDensity !== 'compact' && (
                  <input
                    type="range"
                    className={isBoosted ? 'direct-volume-slider is-boosted' : 'direct-volume-slider'}
                    min={0}
                    max={1}
                    step={0.05}
                    value={sliderVolume}
                    style={{ '--val': `${Math.round(sliderVolume * 100)}%` } as React.CSSProperties}
                    title={
                      isBoosted
                        ? `音量 ${volumePercent}%（已增强，点击右侧百分比调节或滚轮微调）`
                        : `音量 ${volumePercent}%（滚轮也可微调）`
                    }
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      if (next > 0) unblockAutoplayOnGesture();
                      commitVolumeSmooth(next);
                      if (next > 0 && muted) {
                        onToggleMute();
                      } else if (next === 0 && !muted) {
                        onToggleMute();
                      }
                    }}
                    onMouseUp={flushPendingVolumeCommit}
                    onTouchEnd={flushPendingVolumeCommit}
                    onKeyUp={flushPendingVolumeCommit}
                  />
                )}
                {canControlVolume && (
                  <button
                    type="button"
                    className={`direct-volume-boost-btn${isBoosted ? ' is-boosted' : ''}${volumePopoverOpen ? ' active' : ''}`}
                    aria-label={`音量 ${volumePercent}%，点击打开音量增强面板`}
                    aria-haspopup="dialog"
                    aria-expanded={volumePopoverOpen}
                    title={
                      isBoosted
                        ? `音量增强 ${volumePercent}%（点击调整或还原 100%）`
                        : `当前音量 ${volumePercent}%（点击开启音量增强，最高 ${VOLUME_MAX_PERCENT}%）`
                    }
                    onClick={() => {
                      setMiniMoreOpen(false);
                      setVolumePopoverOpen((open) => !open);
                    }}
                  >
                    {volumePercent}%
                  </button>
                )}
                {canControlVolume && volumePopoverOpen && (
                  <VolumeBoostPopover
                    volume={volume}
                    muted={effectiveMutedUi}
                    onSelectVolume={(nextVol, opts) =>
                      requestVolumeChange(nextVol, { immediate: true, clampedNotice: opts?.clampedNotice })
                    }
                    onClose={() => setVolumePopoverOpen(false)}
                  />
                )}
              </div>
            </div>

            <div className="direct-controls-group">
              {miniDensity === 'medium' && (
                <button
                  type="button"
                  className="direct-ctrl-btn"
                  onClick={onReload}
                  title="刷新直播流 / 追帧 (R)"
                >
                  <RefreshCw size={13} />
                </button>
              )}

              {onToggleDanmaku && (
                <button
                  type="button"
                  className={`direct-ctrl-btn ${danmakuEnabled ? 'dm-active' : ''}`}
                  onClick={onToggleDanmaku}
                  title={danmakuEnabled ? '关闭此画面弹幕' : '开启此画面弹幕'}
                >
                  {danmakuEnabled ? <MessageSquare size={14} /> : <MessageSquareOff size={14} />}
                </button>
              )}

              {miniDensity === 'wide' &&
                miniQualities &&
                miniQualities.length > 0 &&
                onSelectMiniQuality && (
                  <select
                    className="mini-quality-select"
                    value={miniActiveQualityId ?? ''}
                    onPointerDown={(e) => {
                      e.currentTarget.dataset.blurOnChange = '1';
                    }}
                    onChange={(e) => {
                      onSelectMiniQuality(e.target.value);
                      if (e.currentTarget.dataset.blurOnChange === '1') {
                        delete e.currentTarget.dataset.blurOnChange;
                        e.currentTarget.blur();
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        delete e.currentTarget.dataset.blurOnChange;
                        e.currentTarget.blur();
                      } else if (e.key !== 'Enter') {
                        delete e.currentTarget.dataset.blurOnChange;
                      }
                    }}
                    onBlur={(e) => {
                      delete e.currentTarget.dataset.blurOnChange;
                    }}
                    title="切换直播画质"
                  >
                    {miniQualities.map((q) => (
                      <option key={q.id} value={q.id}>
                        {q.label}
                        {q.locked ? ' (需登录)' : ''}
                      </option>
                    ))}
                  </select>
                )}

              <div className="mini-more-wrap" ref={miniMoreRef}>
                <button
                  type="button"
                  className={`direct-ctrl-btn ${miniMoreOpen ? 'dm-active' : ''}`}
                  onClick={() => setMiniMoreOpen((v) => !v)}
                  title="更多小窗选项"
                  aria-label="更多小窗选项"
                  aria-expanded={miniMoreOpen}
                >
                  <MoreHorizontal size={14} />
                </button>

                {miniMoreOpen && (
                  <div className="mini-popover-menu" role="menu">
                    {miniSwitchablePanes && miniSwitchablePanes.length > 1 && onSwitchMiniSlot && (
                      <>
                        <div className="mini-popover-section">切换已打开画面</div>
                        {miniSwitchablePanes.map((item) => {
                          const meta = item.platform ? getChannelPlatformMeta(item.platform) : null;
                          const active = item.slotIndex === slotIndex;
                          return (
                            <button
                              key={item.slotIndex}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              className={`mini-popover-item ${active ? 'is-active' : ''}`}
                              onClick={() => {
                                setMiniMoreOpen(false);
                                onSwitchMiniSlot(item.slotIndex);
                              }}
                            >
                              {meta && <span style={{ color: meta.color }}>{meta.shortName}</span>}
                              <span className="mini-popover-item-title">{item.title}</span>
                            </button>
                          );
                        })}
                        <div className="mini-popover-sep" />
                      </>
                    )}

                    {miniDensity !== 'wide' &&
                      miniQualities &&
                      miniQualities.length > 0 &&
                      onSelectMiniQuality && (
                        <>
                          <div className="mini-popover-section">清晰度</div>
                          {miniQualities.map((q) => (
                            <button
                              key={q.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={q.id === miniActiveQualityId}
                              className={`mini-popover-item ${q.id === miniActiveQualityId ? 'is-active' : ''}`}
                              onClick={() => {
                                setMiniMoreOpen(false);
                                onSelectMiniQuality(q.id);
                              }}
                            >
                              <span className="mini-popover-item-title">
                                {q.label}
                                {q.locked ? ' (需登录)' : ''}
                              </span>
                            </button>
                          ))}
                          <div className="mini-popover-sep" />
                        </>
                      )}

                    {miniDensity === 'compact' && (
                      <button
                        type="button"
                        role="menuitem"
                        className="mini-popover-item"
                        onClick={() => {
                          setMiniMoreOpen(false);
                          onReload();
                        }}
                      >
                        <span>刷新直播流</span>
                      </button>
                    )}

                    {miniDensity === 'compact' && onToggleMiniAlwaysOnTop && (
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={miniAlwaysOnTop}
                        className={`mini-popover-item ${miniAlwaysOnTop ? 'is-active' : ''}`}
                        onClick={() => {
                          setMiniMoreOpen(false);
                          onToggleMiniAlwaysOnTop();
                        }}
                      >
                        <span>{miniAlwaysOnTop ? '取消小窗置顶' : '开启小窗置顶'}</span>
                      </button>
                    )}

                    {onToggleFitMode && (
                      <button
                        type="button"
                        role="menuitem"
                        className="mini-popover-item"
                        onClick={() => {
                          setMiniMoreOpen(false);
                          onToggleFitMode();
                          showHud(fitMode === 'cover' ? '画面：等比完整' : '画面：铺满去黑边');
                        }}
                      >
                        <span>{fitMode === 'cover' ? '画面：等比完整' : '画面：铺满裁切'}</span>
                      </button>
                    )}

                    {onChangeDanmakuMode && (
                      <button
                        type="button"
                        role="menuitem"
                        className="mini-popover-item"
                        onClick={() => {
                          setMiniMoreOpen(false);
                          onChangeDanmakuMode(danmakuMode === 'scroll' ? 'chat' : 'scroll');
                        }}
                      >
                        <span>{danmakuMode === 'scroll' ? '切至迷你聊天流' : '切至滚动弹幕'}</span>
                      </button>
                    )}

                    {onExitMiniMode && (
                      <>
                        <div className="mini-popover-sep" />
                        <button
                          type="button"
                          role="menuitem"
                          className="mini-popover-item"
                          onClick={() => {
                            setMiniMoreOpen(false);
                            onExitMiniMode();
                          }}
                        >
                          <span>返回主窗口</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </>
        ) : (
        <>
        <div className="direct-controls-group">
          <button
            type="button"
            className="direct-ctrl-btn"
            onClick={togglePlayPause}
            aria-label={isPaused ? '继续播放直播' : '暂停直播'}
            title={isPaused ? '继续播放直播 (Space)' : '暂停直播 (Space)'}
          >
            {isPaused ? (
              <Play size={13} fill="currentColor" style={{ marginLeft: 1 }} />
            ) : (
              <Pause size={13} fill="currentColor" />
            )}
          </button>

          <button
            className="direct-ctrl-btn"
            onClick={onReload}
            title="刷新直播流 / 追帧 (R)"
          >
            <RefreshCw size={13} />
          </button>

          <div className="direct-volume-box" ref={volumeBoxRef}>
            <button
              className="direct-ctrl-btn"
              onClick={() => {
                if ((padMode || tvMode) && autoplayAudioBlocked && !muted) {
                  void unlockAutoplayAudio();
                } else {
                  onToggleMute();
                }
              }}
              title={effectiveMutedUi ? '取消静音 (M)' : '静音 (M)'}
            >
              {effectiveMutedUi || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>
            {canControlVolume && <input
              type="range"
              className={isBoosted ? 'direct-volume-slider is-boosted' : 'direct-volume-slider'}
              min={0}
              max={1}
              step={0.05}
              value={sliderVolume}
              style={{ '--val': `${Math.round(sliderVolume * 100)}%` } as React.CSSProperties}
              title={
                isBoosted
                  ? `音量 ${volumePercent}%（已增强，点击右侧百分比调节或滚轮微调）`
                  : `音量 ${volumePercent}%（滚轮也可微调）`
              }
              onChange={(e) => {
                const next = Number(e.target.value);
                if (next > 0) unblockAutoplayOnGesture();
                commitVolumeSmooth(next);
                if (next > 0 && muted) {
                  onToggleMute();
                } else if (next === 0 && !muted) {
                  onToggleMute();
                }
              }}
              onMouseUp={flushPendingVolumeCommit}
              onTouchEnd={flushPendingVolumeCommit}
              onKeyUp={flushPendingVolumeCommit}
            />}
            {canControlVolume && (
              <button
                type="button"
                className={`direct-volume-boost-btn${isBoosted ? ' is-boosted' : ''}${volumePopoverOpen ? ' active' : ''}`}
                aria-label={`音量 ${volumePercent}%，点击打开音量增强面板`}
                aria-haspopup="dialog"
                aria-expanded={volumePopoverOpen}
                title={
                  isBoosted
                    ? `音量增强 ${volumePercent}%（点击调整或还原 100%）`
                    : `当前音量 ${volumePercent}%（点击开启音量增强，最高 ${VOLUME_MAX_PERCENT}%）`
                }
                onClick={() => {
                  setDmPanelOpen(false);
                  setComposerOpen(false);
                  setVolumePopoverOpen((open) => !open);
                }}
              >
                {volumePercent}%
              </button>
            )}
            {canControlVolume && volumePopoverOpen && (
              <VolumeBoostPopover
                volume={volume}
                muted={effectiveMutedUi}
                padMode={padMode}
                onSelectVolume={(nextVol, opts) =>
                  requestVolumeChange(nextVol, { immediate: true, clampedNotice: opts?.clampedNotice })
                }
                onClose={() => setVolumePopoverOpen(false)}
              />
            )}
          </div>
        </div>

        <div className="direct-controls-group">
          <span className="direct-live-tag">
            <span className="direct-live-dot" />
            {liveBadge}
          </span>

          {danmakuEnabled &&
            platform &&
            !supportsDirectDanmaku(platform) &&
            !padMode && onSwitchToWebMode && (
              <button
                type="button"
                className="direct-dm-status-pill"
                onClick={() => onSwitchToWebMode()}
                title="小红书暂不支持直连弹幕，点击切换网页模式查看与发送评论"
              >
                网页可看评论
              </button>
            )}

          {danmakuEnabled &&
            (!platform || supportsDirectDanmaku(platform)) &&
            danmakuStatus &&
            (danmakuStatus.state === 'reconnecting' || danmakuStatus.state === 'error') && (
              <button
                type="button"
                className="direct-dm-status-pill"
                onClick={() => onReconnectDanmaku?.()}
                title={danmakuStatus.message || '弹幕连接异常，点击立即重连'}
              >
                {danmakuStatus.state === 'reconnecting' ? '弹幕重连中' : '弹幕断开·点此重连'}
              </button>
            )}

          {onToggleFitMode && (
            <button
              className={`direct-ctrl-btn ${fitMode === 'cover' ? 'dm-active' : ''}`}
              onClick={() => {
                onToggleFitMode();
                showHud(fitMode === 'cover' ? '画面：等比完整' : '画面：铺满去黑边');
              }}
              title={fitMode === 'cover' ? '当前：铺满裁切（点击切换等比完整）' : '当前：等比完整（点击铺满去黑边）'}
            >
              <Scan size={13} />
            </button>
          )}

          {!tvMode && (
            <button
              className="direct-ctrl-btn"
              onClick={() => void handleScreenshot()}
              title={padMode && !onScreenshotDataUrl ? '下载截图' : '一键截图并复制到剪贴板'}
            >
              <Camera size={13} />
            </button>
          )}

          {!tvMode && platform && (
            <button
              type="button"
              data-dm-composer-toggle="1"
              className={`direct-ctrl-btn ${composerOpen ? 'dm-active' : ''}`}
              onClick={() => {
                setDmPanelOpen(false);
                setComposerOpen((v) => !v);
              }}
              title={
                canDirectSend
                  ? canSendWithLogin
                    ? `发送${platformName}弹幕（Enter）`
                    : padMode ? loginHint : `登录${platformName}后可在直连模式发弹幕`
                  : padMode ? '当前平台暂不支持直连发弹幕' : '发弹幕（当前平台可一键切网页发送）'
              }
            >
              <Send size={13} />
            </button>
          )}

          {onToggleDanmaku && (
            <button
              className={`direct-ctrl-btn ${danmakuEnabled ? 'dm-active' : ''}`}
              onClick={onToggleDanmaku}
              title={danmakuEnabled ? '关闭此画面弹幕' : '开启此画面弹幕'}
            >
              {danmakuEnabled ? <MessageSquare size={14} /> : <MessageSquareOff size={14} />}
            </button>
          )}

          {onChangeDanmakuArea &&
            onChangeDanmakuOpacity &&
            onChangeDanmakuFontSize &&
            onChangeDanmakuSpeed &&
            onChangeDanmakuMode &&
            onChangeDanmakuBlockKeywords && (
              <div className="direct-dm-settings-wrap" ref={dmPanelRef}>
                <button
                  className={`direct-ctrl-btn ${dmPanelOpen ? 'dm-active' : ''}`}
                  onClick={() => setDmPanelOpen((v) => !v)}
                  title="弹幕样式：模式 / 区域 / 透明度 / 字号 / 速度 / 屏蔽词"
                >
                  <SlidersHorizontal size={13} />
                </button>

                {dmSettings && (padMode ? createPortal(
                  <div className="pad-sheet-backdrop" onClick={(event) => {
                    event.stopPropagation();
                    if (event.target === event.currentTarget) setDmPanelOpen(false);
                  }}>
                    <div className="pad-sheet pad-danmaku-sheet" role="dialog" aria-modal="true" aria-label="弹幕设置">
                      <div className="pad-sheet-head">
                        <strong>弹幕设置</strong>
                        <button type="button" className="pad-icon-btn" aria-label="关闭弹幕设置"
                          onClick={() => setDmPanelOpen(false)}><X size={20} /></button>
                      </div>
                      {dmSettings}
                    </div>
                  </div>,
                  document.fullscreenElement ?? document.body,
                ) : dmSettings)}
              </div>
            )}

          {!tvMode && !padMode && !compactDock && onEnterMiniMode && (
            <button
              type="button"
              className="direct-ctrl-btn"
              onClick={(e) => {
                e.currentTarget.blur();
                onEnterMiniMode();
              }}
              title="小窗播放 (P)"
              aria-label="小窗播放"
            >
              <PictureInPicture2 size={14} />
            </button>
          )}

          <button
            type="button"
            className="direct-ctrl-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              toggleFullscreen();
            }}
            title={isFullscreen ? '退出全屏 (Esc / F)' : '全屏观看 (双击画面 / F)'}
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
        </>
        )}
      </div>}

      {!touchLocked && !compactDock && !volumeScopeChanged && canControlVolume && pendingBoostConfirm && (
        <VolumeBoostConfirmDialog
          targetVolume={pendingBoostConfirm.targetVolume}
          clampedNotice={pendingBoostConfirm.clampedNotice}
          onConfirm={handleConfirmBoost}
          onCancel={() => setPendingBoostConfirm(null)}
        />
      )}
    </div>
  );
}

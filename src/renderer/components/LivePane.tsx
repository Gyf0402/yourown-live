import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpLeft,
  Clock3,
  ExternalLink,
  Globe,
  GripVertical,
  Headphones,
  KeyRound,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorPlay,
  PictureInPicture2,
  Plus,
  PowerOff,
  RefreshCw,
  SlidersHorizontal,
  Smartphone,
  Tv,
  Volume2,
  VolumeX,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  PLATFORM_LIST,
  PLATFORMS,
  QUICK_WEB_PRESETS,
  createUniqueChannelId,
  detectPlatformFromUrl,
  formatWebUrlLabel,
  getChannelPlatformMeta,
  isLivePlatform,
  normalizeWebDedupUrl,
  normalizeWebUrl,
  parseLiveInput,
  supportsDirectDanmaku,
} from '../../shared/platforms';
import { sanitizeLiveWebviewUrl, type LivePaneUrlSnapshot } from '../../shared/stage-layout';
import {
  isDirectStreamTargetEligible,
  resolveParsedPlaybackTarget,
} from '../../shared/playback-target';
import { usePlaybackLease, type PlaybackLeaseBridge } from '../playback/usePlaybackLease';
import type {
  AuthStatusMap,
  Channel,
  ChannelPlatform,
  ChannelQuickOption,
  DanmakuArea,
  DanmakuMode,
  DanmakuStatusEvent,
  DirectStreamRequest,
  DirectStreamResult,
  LibraryOperationResult,
  PaneSlot,
  PaneViewMode,
  PlatformId,
  StageQualityMode,
  StreamOptionsInfo,
  VideoFitMode,
  WebUserAgentMode,
  WebviewPointerActivityPayload,
  WebviewPurifyConfig,
} from '../../shared/types';
import type { WebviewElement } from '../env';
import { matchesPanePlayback, matchesWebviewBookmarkTarget } from '../../shared/pane-navigation';
import {
  buildWebviewHasPlayingMediaScript,
  buildWebviewPauseMediaScript,
  buildWebviewResumeMediaScript,
  parseWebviewPauseMediaResult,
} from '../../shared/global-playback';
import { getClientFlvCodecCapabilities, supportsMseHevc } from '../codec-probe';
import { getStreamerWatchKey, resolveTrackedLiveTarget } from '../../shared/watch-stats';
import {
  getRoomPlaybackDelaySeconds,
  MAX_ROOM_PLAYBACK_DELAY_SECONDS,
  type RoomPlaybackDelayUpdate,
} from '../../shared/room-playback-delay';
import { watchStatsTracker } from '../watch-stats-tracker';
import { DirectPlayer } from './DirectPlayer';
import { MiniWindowControls, type MiniSwitchablePaneItem } from './MiniWindowControls';
import { hasPaneInteractiveDomLock, usePanePointerIdle } from '../hooks/usePanePointerIdle';

// Singleton O(1) webview pointer activity dispatcher (1 IPC listener across all panes)
type WebviewPointerListener = (payload: WebviewPointerActivityPayload) => void;
const webviewPointerListeners = new Set<WebviewPointerListener>();
let sharedWebviewPointerUnsub: (() => void) | null = null;

function subscribeWebviewPointerActivity(listener: WebviewPointerListener): () => void {
  webviewPointerListeners.add(listener);
  if (
    !sharedWebviewPointerUnsub &&
    typeof window !== 'undefined' &&
    typeof window.livehub?.onWebviewPointerActivity === 'function'
  ) {
    sharedWebviewPointerUnsub = window.livehub.onWebviewPointerActivity((payload) => {
      for (const cb of webviewPointerListeners) {
        cb(payload);
      }
    });
  }
  return () => {
    webviewPointerListeners.delete(listener);
    if (webviewPointerListeners.size === 0 && sharedWebviewPointerUnsub) {
      sharedWebviewPointerUnsub();
      sharedWebviewPointerUnsub = null;
    }
  };
}

// Singleton O(1) danmaku status dispatcher (1 IPC listener total across all 4 panes)
const slotStatusListeners = new Map<number, (ev: DanmakuStatusEvent) => void>();
let sharedStatusUnsub: (() => void) | null = null;

function subscribeSlotDanmakuStatus(
  slotIndex: number,
  listener: (ev: DanmakuStatusEvent) => void
): () => void {
  slotStatusListeners.set(slotIndex, listener);
  if (!sharedStatusUnsub && typeof window.livehub?.onDanmakuStatus === 'function') {
    sharedStatusUnsub = window.livehub.onDanmakuStatus((ev) => {
      slotStatusListeners.get(ev.slotIndex)?.(ev);
    });
  }
  return () => {
    if (slotStatusListeners.get(slotIndex) === listener) {
      slotStatusListeners.delete(slotIndex);
    }
    if (slotStatusListeners.size === 0 && sharedStatusUnsub) {
      sharedStatusUnsub();
      sharedStatusUnsub = null;
    }
  };
}

const WEB_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';

const WEB_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1';

// React 19 drops boolean `allowpopups={true}` on Electron <webview> (not a standard HTML boolean attr),
// which silently blocks all `target="_blank"` & `window.open()` clicks (like Bilibili video cards).
// Passing string `'true'` ensures the DOM attribute is emitted before Chromium attaches the guest view.
const WEBVIEW_ALLOW_POPUPS = { allowpopups: 'true' } as unknown as { allowpopups: boolean };

const FREE_WEB_POLISH_CSS = `
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, 0.36); border-radius: 99px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(128, 128, 128, 0.56); }
`;

// Lightweight, non-intrusive HD preference helper for Douyin / Bilibili video web pages:
// scopes strictly to the currently active visible video player, wakes lazy clarity menus if needed,
// and upgrades default blurry "智能 / 540P / 720P" to the highest free unlocked tier (e.g. 1080P)
// once per session while skipping VIP/login-locked tiers and never fighting manual user changes.
const FREE_WEB_HD_SCRIPT = `(() => {
  try {
    const host = (location.hostname || '').toLowerCase();
    const scoreLabel = (txt) => {
      if (!txt) return -1;
      if (/vip|会员|大会员|登录|专享|限免|付费|扫码/i.test(txt)) return -1;
      if (/4k|2160/i.test(txt)) return 500;
      if (/2k|1440/i.test(txt)) return 400;
      if (/1080.*60|60.*1080/i.test(txt)) return 350;
      if (/1080|原画|蓝光/i.test(txt)) return 300;
      if (/720.*60|60.*720/i.test(txt)) return 220;
      if (/720|超清/i.test(txt)) return 200;
      if (/高清/i.test(txt)) return 150;
      if (/540|480|360|标清|流畅|极速|智能|自动/i.test(txt)) return 50;
      return -1;
    };

    const pickBestUnlocked = (items, minScore) => {
      let bestEl = null;
      let bestScore = minScore;
      for (const item of items) {
        const cls = String(item.className || '').toLowerCase();
        if (cls.includes('disabled') || cls.includes('lock') || cls.includes('vip') || cls.includes('login')) continue;
        if (item.querySelector && item.querySelector('.bpx-player-ctrl-quality-badge-bigvip, .bpx-player-ctrl-quality-badge-login')) continue;
        const txt = (item.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!txt || txt.length > 24) continue;
        const sc = scoreLabel(txt);
        if (sc > bestScore) {
          bestScore = sc;
          bestEl = item;
        }
      }
      return bestEl && bestScore >= 200 ? bestEl : null;
    };

    if (host.includes('douyin.com') && !host.startsWith('live.')) {
      if (window.__livehubDouyinBoostUntil && Date.now() < window.__livehubDouyinBoostUntil) return;
      const activeVideo = Array.from(document.querySelectorAll('video'))
        .find((v) => !v.paused && v.readyState >= 2 && v.offsetParent !== null);
      const activeScope =
        document.querySelector('[data-e2e="feed-active-video"]') ||
        activeVideo?.closest('.xgplayer, [data-e2e="feed-video"], [class*="player"]') ||
        document;
      const clarityRoot =
        activeScope.querySelector('.xgplayer-clarity, .xgplayer-definition, [data-e2e="video-player-clarity"], .gear') ||
        document.querySelector('[data-e2e="feed-active-video"] .gear');
      if (!clarityRoot) return;
      // Build a quality-invariant video identity so switching 720P -> 1080P/4K (which swaps currentSrc
      // and fires media-started-playing) never re-opens the clarity menu on the same video
      const feedId =
        activeScope.getAttribute?.('data-aweme-id') ||
        activeScope.getAttribute?.('data-vid') ||
        activeScope.querySelector?.('[data-aweme-id]')?.getAttribute?.('data-aweme-id') ||
        '';
      const descSnippet = (
        activeScope.querySelector?.('[data-e2e="video-desc"], [class*="video-info"], [class*="title"]')?.textContent ||
        ''
      )
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 40);
      const videoKey =
        feedId ||
        (descSnippet ? location.pathname + '|' + descSnippet : '') ||
        activeVideo?.currentSrc ||
        activeVideo?.src ||
        location.pathname;
      if (clarityRoot.__livehubCheckedKey === videoKey || window.__livehubDouyinHdKey === videoKey) return;
      const btnText = (clarityRoot.querySelector('.btn, .gear-btn, span')?.textContent || '').trim();
      const curScore = scoreLabel(btnText);
      // Only early-exit at 500 (4K/2160p) so default 1080P (300) can still upgrade to 1080P60 (350) / 2K (400) / 4K (500)
      if (curScore >= 500) {
        clarityRoot.__livehubCheckedKey = videoKey;
        window.__livehubDouyinHdKey = videoKey;
        return;
      }
      const tryPick = () => {
        const items = Array.from(clarityRoot.querySelectorAll('.item, li, [role="menuitem"], .virtual > div')).filter(
          (el) => scoreLabel((el.textContent || '').replace(/\\s+/g, ' ').trim()) > 0
        );
        if (items.length === 0) return false;
        const bestEl = pickBestUnlocked(items, Math.max(curScore, 100));
        // Always mark checked once real clarity items were inspected — even when 1080P is the video's max —
        // so 1080P-max videos never repeatedly pop open the clarity menu!
        clarityRoot.__livehubCheckedKey = videoKey;
        window.__livehubDouyinHdKey = videoKey;
        if (bestEl) {
          window.__livehubDouyinBoostUntil = Date.now() + 2200;
          bestEl.click();
        }
        return true;
      };
      if (!tryPick()) {
        clarityRoot.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        clarityRoot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        setTimeout(() => {
          if (!tryPick()) {
            clarityRoot.__livehubCheckedKey = videoKey;
            window.__livehubDouyinHdKey = videoKey;
          }
          clarityRoot.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        }, 160);
      }
    } else if (host.includes('bilibili.com') && location.pathname.startsWith('/video/')) {
      const key = location.pathname + location.search;
      if (window.__livehubBiliHdPath === key) return;
      const curEl = document.querySelector('.bpx-player-ctrl-quality-result');
      const curScore = scoreLabel((curEl?.textContent || '').trim());
      if (curScore >= 500) {
        window.__livehubBiliHdPath = key;
        return;
      }
      const items = Array.from(document.querySelectorAll('.bpx-player-ctrl-quality-menu-item'));
      if (items.length === 0) return;
      const bestEl = pickBestUnlocked(items, Math.max(curScore, 100));
      window.__livehubBiliHdPath = key;
      if (bestEl) {
        bestEl.click();
      }
    }
  } catch {}
})();`;

function adaptUrlForUaMode(
  rawUrl: string,
  targetMode: WebUserAgentMode,
  fallbackUrl?: string | null
): string {
  if (!rawUrl) return fallbackUrl || '';
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (targetMode === 'desktop') {
      if (host === 'm.bilibili.com') {
        parsed.hostname = 'www.bilibili.com';
        return parsed.toString();
      }
      if (host === 'm.weibo.cn' || host === 'm.weibo.com') {
        parsed.hostname = 'weibo.com';
        return parsed.toString();
      }
      if (host === 'm.douyin.com' || host === 'iesdouyin.com') {
        parsed.hostname = 'www.douyin.com';
        return parsed.toString();
      }
      if (host === 'm.xiaohongshu.com') {
        parsed.hostname = 'www.xiaohongshu.com';
        return parsed.toString();
      }
      if (host === 'm.zhihu.com') {
        parsed.hostname = 'www.zhihu.com';
        return parsed.toString();
      }
      if (host === 'm.hupu.com') {
        parsed.hostname = 'www.hupu.com';
        return parsed.toString();
      }
      if (host === 'm.youtube.com') {
        parsed.hostname = 'www.youtube.com';
        return parsed.toString();
      }
      if (host.startsWith('m.') && fallbackUrl) {
        try {
          const fb = new URL(fallbackUrl);
          const fbHost = fb.hostname.toLowerCase();
          const bareMobile = host.slice(2);
          if (fbHost === bareMobile || fbHost === `www.${bareMobile}`) {
            parsed.hostname = fb.hostname;
            return parsed.toString();
          }
        } catch {
          // Ignore malformed fallback URL
        }
      }
    } else {
      if ((host === 'weibo.com' || host === 'www.weibo.com') && (parsed.pathname === '/' || parsed.pathname === '')) {
        parsed.hostname = 'm.weibo.cn';
        return parsed.toString();
      }
      if (host === 'www.bilibili.com' && (parsed.pathname === '/' || parsed.pathname === '')) {
        parsed.hostname = 'm.bilibili.com';
        return parsed.toString();
      }
    }
  } catch {
    // Keep rawUrl
  }
  return rawUrl;
}

const WEBVIEW_INITIAL_PAUSE_WINDOW_MS = 8_000;
const WEBVIEW_POST_PAUSE_VERIFY_WINDOW_MS = 400;

export interface PaneRoomBinding {
  slotIndex: number;
  navigationGeneration: number;
  channelId: string;
  expectedUrl: string;
  platform: PlatformId;
  roomId: string;
}

export type BookmarkFromPane = (
  channel: Channel, slotIndex: number, canBind: () => boolean
) => Promise<Pick<LibraryOperationResult, 'ok' | 'persisted' | 'error'>>;

interface LivePaneProps {
  pane: PaneSlot;
  paneStyle?: CSSProperties;
  visualIndex?: number;
  visualFirstSlot?: number;
  customLeafId?: string;
  isCustomLayout?: boolean;
  canRemovePane?: boolean;
  removePaneTitle?: string;
  onRemovePane?: (slotIndex: number) => void;
  isFocusFlash?: boolean;
  onPaneDragStart?: (slotIndex: number) => void;
  onPaneDragEnd?: () => void;
  stageRole?: 'main' | 'dock';
  stageDockColumn?: number;
  stageMultiscreenActive?: boolean;
  stageLeaseRecoveryEpoch?: number;
  stageSessionId?: string;
  onPromoteStageMain?: (slotIndex: number) => void;
  isActive: boolean;
  isSolo: boolean;
  isMaximized: boolean;
  canMaximize: boolean;
  isHiddenByMaximize: boolean;
  isMiniTarget?: boolean;
  isHiddenByMini?: boolean;
  miniAlwaysOnTop?: boolean;
  miniVolumeOverride?: number | null;
  miniSwitchablePanes?: ReadonlyArray<MiniSwitchablePaneItem>;
  onEnterMiniMode?: (slotIndex: number) => void;
  onExitMiniMode?: () => void;
  onToggleMiniAlwaysOnTop?: () => void;
  onSwitchMiniSlot?: (slotIndex: number) => void;
  onMiniToggleMute?: () => void;
  onMiniChangeVolume?: (volume: number) => void;
  isObscured?: boolean;
  bossHidden?: boolean;
  isPlayerFullscreen: boolean;
  effectiveMuted: boolean;
  isPlatformLoggedIn: boolean;
  platformReloadEpoch: number;
  authStatus: AuthStatusMap;
  reloadEpochs: Record<PlatformId, number>;
  slotReloadTick: number;
  volumeSyncSeq: number;
  channelOptions: ReadonlyArray<ChannelQuickOption>;
  webviewPreloadPath: string;
  autoHighestQuality: boolean;
  stageQualityMode?: StageQualityMode;
  compactFlvBuffer?: boolean;
  hideGiftEffects: boolean;
  volumeNormalize?: boolean;
  danmakuEnabled: boolean;
  danmakuArea: DanmakuArea;
  danmakuOpacity: number;
  danmakuFontSize: number;
  danmakuSpeed: number;
  danmakuMode: DanmakuMode;
  danmakuBlockKeywords: string[];
  danmakuShowSuperChat: boolean;
  onChangeDanmakuArea: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity: (opacity: number) => void;
  onChangeDanmakuFontSize: (size: number) => void;
  onChangeDanmakuSpeed: (speed: number) => void;
  onChangeDanmakuMode: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat: (show: boolean) => void;
  roomPlaybackDelays?: Record<string, number>;
  onChangeRoomPlaybackDelay: (update: RoomPlaybackDelayUpdate) => void;
  onUpdatePanePrefs: (
    slotIndex: number,
    patch: Partial<
      Pick<
        PaneSlot,
        | 'volume'
        | 'fitMode'
        | 'preferredQualityId'
        | 'preferredLineId'
        | 'danmakuEnabled'
        | 'webZoom'
        | 'webUserAgentMode'
      >
    >
  ) => void;
  onToggleMaximize: (slotIndex: number) => void;
  onToggleFullscreen: (slotIndex: number) => void;
  onWebviewHtmlFullscreenChange: (slotIndex: number, entering: boolean) => void;
  onDetectedCategory?: (binding: PaneRoomBinding, result: DirectStreamResult) => void;
  onBookmarkFromPane?: BookmarkFromPane;
  getPaneNavigationGeneration: (slotIndex: number) => number;
  registerPaneLiveSnapshotReader?: (
    slotIndex: number,
    reader: () => LivePaneUrlSnapshot | null
  ) => () => void;
  onSelectPane: (slotIndex: number) => void;
  onLoadUrlInPane: (
    slotIndex: number,
    url: string,
    title?: string,
    channelId?: string | null,
    explicitPlatform?: ChannelPlatform | null,
    modeOverride?: PaneViewMode
  ) => void;
  onLoadChannelInPane: (slotIndex: number, channel: Channel) => void;
  onSelectChannelId: (slotIndex: number, channelId: string) => void;
  onToggleMute: (slotIndex: number) => void;
  onToggleSolo: (slotIndex: number) => void;
  onToggleMode: (slotIndex: number, mode: PaneViewMode) => void;
  isPaused?: boolean;
  onPausedChange?: (slotIndex: number, paused: boolean) => void;
  onUpdateTitle: (slotIndex: number, title: string) => void;
  onClearPane: (slotIndex: number) => void;
  onSwapPanes: (fromSlot: number, toSlot: number) => void;
  onLoginPlatform: (platform: PlatformId) => void;
  isCastTarget?: boolean;
  isCastSuspended?: boolean;
  castDeviceLabel?: string;
  castMetricsText?: string;
  onOpenCastModal?: () => void;
  onResumeLocalFromCast?: () => void;
  onStopAllCasting?: () => void;
}

export const LivePane = memo(function LivePane({
  pane,
  paneStyle,
  visualIndex,
  visualFirstSlot = 0,
  customLeafId,
  isCustomLayout = false,
  canRemovePane = false,
  removePaneTitle,
  onRemovePane,
  isFocusFlash = false,
  onPaneDragStart,
  onPaneDragEnd,
  stageRole,
  stageDockColumn,
  stageMultiscreenActive = false,
  stageLeaseRecoveryEpoch = 0,
  stageSessionId,
  onPromoteStageMain,
  isActive,
  isSolo,
  isMaximized,
  canMaximize,
  isHiddenByMaximize,
  isMiniTarget = false,
  isHiddenByMini = false,
  miniAlwaysOnTop = true,
  miniVolumeOverride = null,
  miniSwitchablePanes,
  onEnterMiniMode,
  onExitMiniMode,
  onToggleMiniAlwaysOnTop,
  onSwitchMiniSlot,
  onMiniToggleMute,
  onMiniChangeVolume,
  isObscured = false,
  bossHidden = false,
  isPlayerFullscreen,
  effectiveMuted,
  isPlatformLoggedIn,
  platformReloadEpoch,
  authStatus,
  reloadEpochs,
  slotReloadTick,
  volumeSyncSeq,
  channelOptions,
  webviewPreloadPath,
  autoHighestQuality,
  stageQualityMode = 'quality',
  compactFlvBuffer,
  hideGiftEffects,
  volumeNormalize = false,
  danmakuEnabled,
  danmakuArea,
  danmakuOpacity,
  danmakuFontSize,
  danmakuSpeed,
  danmakuMode,
  danmakuBlockKeywords,
  danmakuShowSuperChat,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  onUpdatePanePrefs,
  roomPlaybackDelays,
  onChangeRoomPlaybackDelay,
  onToggleMaximize,
  onToggleFullscreen,
  onWebviewHtmlFullscreenChange,
  onDetectedCategory,
  onBookmarkFromPane,
  getPaneNavigationGeneration,
  registerPaneLiveSnapshotReader,
  onSelectPane,
  onLoadUrlInPane,
  onSelectChannelId,
  onToggleMute,
  onToggleSolo,
  onToggleMode,
  isPaused: controlledPaused,
  onPausedChange,
  onUpdateTitle,
  onClearPane,
  onSwapPanes,
  onLoginPlatform,
  isCastTarget = false,
  isCastSuspended = false,
  castDeviceLabel,
  castMetricsText,
  onOpenCastModal,
  onResumeLocalFromCast,
  onStopAllCasting,
}: LivePaneProps) {
  const paneWrapperRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(0);
  const [domReady, setDomReady] = useState(false);
  const [isLoading, setIsLoading] = useState(Boolean(pane.url));
  const [mountReady, setMountReady] = useState((visualIndex ?? pane.slotIndex) === 0);
  const [quickInput, setQuickInput] = useState('');
  const [quickPendingRoomId, setQuickPendingRoomId] = useState<string | null>(null);
  const [quickResolving, setQuickResolving] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [webUaResume, setWebUaResume] = useState<{ baseUrl: string; targetUrl: string } | null>(null);
  const [webCurrentUrl, setWebCurrentUrl] = useState(pane.url || '');
  const [webAddressInput, setWebAddressInput] = useState(pane.url || '');
  const [webAddressFocused, setWebAddressFocused] = useState(false);
  const [webCanGoBack, setWebCanGoBack] = useState(false);
  const [webCanGoForward, setWebCanGoForward] = useState(false);
  const [webLoadError, setWebLoadError] = useState<{ code: number; desc: string; url: string } | null>(null);
  const webAddressFocusedRef = useRef(false);
  webAddressFocusedRef.current = webAddressFocused;
  const lastAppliedZoomRef = useRef<number | null>(null);
  const [streamOptions, setStreamOptions] = useState<StreamOptionsInfo>({
    qualities: [],
    lines: [],
  });
  const [probing, setProbing] = useState(false);
  const [paneHint, setPaneHint] = useState<string | null>(null);
  const [resolvedStream, setDirectStream] = useState<DirectStreamResult | null>(null);
  const [directReloadTick, setDirectReloadTick] = useState(0);
  const [directStreamSeq, setDirectStreamSeq] = useState(0);
  const [fallbackResetSeq, setFallbackResetSeq] = useState(0);
  const fallbackQualityIdRef = useRef<string | null>(null);
  const silentReconnectRef = useRef(false);
  const [directStats, setDirectStats] = useState<{
    protocol: 'FLV' | 'HLS';
    latencySec: number | null;
    resolution?: string;
  } | null>(null);
  const [directPlayError, setDirectPlayError] = useState<string | null>(null);
  const directPlayErrorRef = useRef<string | null>(directPlayError);
  directPlayErrorRef.current = directPlayError;
  const [danmakuStatus, setDanmakuStatus] = useState<DanmakuStatusEvent | null>(null);
  const [hiddenSuspended, setHiddenSuspended] = useState(false);
  const [localUserPaused, setLocalUserPaused] = useState(false);
  const controlledPausedRef = useRef(controlledPaused);
  controlledPausedRef.current = controlledPaused;
  const userPaused = controlledPaused ?? localUserPaused;
  const userPausedRef = useRef(userPaused);
  userPausedRef.current = userPaused;
  const onPausedChangeRef = useRef(onPausedChange);
  onPausedChangeRef.current = onPausedChange;
  const setUserPaused = useCallback(
    (paused: boolean) => {
      if (controlledPausedRef.current === undefined) {
        setLocalUserPaused(paused);
      }
      onPausedChangeRef.current?.(pane.slotIndex, paused);
    },
    [pane.slotIndex]
  );
  const setUserPausedRef = useRef(setUserPaused);
  setUserPausedRef.current = setUserPaused;
  const [webviewDocEpoch, setWebviewDocEpoch] = useState(0);
  const webviewDocEpochRef = useRef(0);
  const domReadyDocEpochRef = useRef(-1);
  const webviewPauseOpSeqRef = useRef(0);
  const activeWebviewPauseOpIdRef = useRef<number | null>(null);
  const webviewPauseInFlightOpIdRef = useRef<number | null>(null);
  const webviewPauseSettledAtRef = useRef(0);
  const webviewPendingInitialPauseRef = useRef<{
    opId: number;
    docEpoch: number;
    deadline: number;
    onlyPendingAutoplay: boolean;
  } | null>(null);
  const webviewDomReadyAtRef = useRef(0);
  const webviewMediaSeenInDocRef = useRef(false);
  const webviewMediaPlayDuringPauseRef = useRef(false);
  const resetWebviewPauseTracking = useCallback((resetDocState = false) => {
    activeWebviewPauseOpIdRef.current = null;
    webviewPauseInFlightOpIdRef.current = null;
    webviewPauseSettledAtRef.current = 0;
    webviewPendingInitialPauseRef.current = null;
    webviewMediaPlayDuringPauseRef.current = false;
    if (resetDocState) {
      webviewDocEpochRef.current += 1;
      webviewDomReadyAtRef.current = 0;
      webviewMediaSeenInDocRef.current = false;
    }
  }, []);
  const runWebviewPauseCommand = useCallback(
    (
      el: WebviewElement,
      opId: number,
      docEpoch: number,
      opts: {
        onlyPendingAutoplay: boolean;
        mediaSeenBeforePause: boolean;
        allowCompensationRetry: boolean;
        onManualPlayDetected?: () => void;
      }
    ) => {
      webviewPauseInFlightOpIdRef.current = opId;
      webviewMediaPlayDuringPauseRef.current = false;
      const promise = el.executeJavaScript?.(
        buildWebviewPauseMediaScript(opId, { onlyPendingAutoplay: opts.onlyPendingAutoplay })
      );
      if (!promise) {
        if (
          activeWebviewPauseOpIdRef.current === opId &&
          webviewDocEpochRef.current === docEpoch
        ) {
          webviewPauseInFlightOpIdRef.current = null;
        }
        return;
      }
      void promise
        .then((res) => {
          if (
            activeWebviewPauseOpIdRef.current !== opId ||
            webviewDocEpochRef.current !== docEpoch ||
            !userPausedRef.current
          ) {
            return;
          }
          webviewPauseInFlightOpIdRef.current = null;
          const parsed = parseWebviewPauseMediaResult(res);
          const playSeenWhileInFlight = webviewMediaPlayDuringPauseRef.current;
          webviewMediaPlayDuringPauseRef.current = false;

          if (
            parsed.pausedCount > 0 ||
            parsed.adoptedCount > 0 ||
            parsed.alreadyPausedCount > 0 ||
            parsed.playingCount > 0
          ) {
            webviewMediaSeenInDocRef.current = true;
          }

          if (opts.onlyPendingAutoplay && parsed.pausedCount === 0 && parsed.playingCount > 0) {
            activeWebviewPauseOpIdRef.current = null;
            webviewPendingInitialPauseRef.current = null;
            webviewPauseSettledAtRef.current = 0;
            setUserPausedRef.current(false);
            opts.onManualPlayDetected?.();
            return;
          }

          if (parsed.pausedCount > 0 || parsed.adoptedCount > 0) {
            webviewPendingInitialPauseRef.current = null;
            webviewPauseSettledAtRef.current = Date.now();
            if (playSeenWhileInFlight) {
              const checkPromise = el.executeJavaScript?.(buildWebviewHasPlayingMediaScript());
              if (checkPromise) {
                void checkPromise
                  .then((isPlaying) => {
                    if (
                      activeWebviewPauseOpIdRef.current !== opId ||
                      webviewDocEpochRef.current !== docEpoch ||
                      !userPausedRef.current
                    ) {
                      return;
                    }
                    if (Boolean(isPlaying)) {
                      activeWebviewPauseOpIdRef.current = null;
                      webviewPendingInitialPauseRef.current = null;
                      webviewPauseSettledAtRef.current = 0;
                      setUserPausedRef.current(false);
                      opts.onManualPlayDetected?.();
                    }
                  })
                  .catch(() => {});
              }
            }
            return;
          }

          webviewPauseSettledAtRef.current = 0;
          const now = Date.now();
          const hasExplicitPendingAutoplay = parsed.pendingAutoplayCount > 0;
          const emptyDocDeadline = webviewDomReadyAtRef.current + WEBVIEW_INITIAL_PAUSE_WINDOW_MS;
          const canCatchEmptyDocAutoplay =
            !hasExplicitPendingAutoplay &&
            parsed.alreadyPausedCount === 0 &&
            !opts.mediaSeenBeforePause &&
            webviewDomReadyAtRef.current > 0 &&
            now <= emptyDocDeadline;

          if (opts.allowCompensationRetry && (hasExplicitPendingAutoplay || canCatchEmptyDocAutoplay)) {
            const deadline = hasExplicitPendingAutoplay
              ? now + WEBVIEW_INITIAL_PAUSE_WINDOW_MS
              : emptyDocDeadline;
            const nextOnlyPendingAutoplay = hasExplicitPendingAutoplay;
            if (playSeenWhileInFlight) {
              runWebviewPauseCommand(el, opId, docEpoch, {
                onlyPendingAutoplay: nextOnlyPendingAutoplay,
                mediaSeenBeforePause: opts.mediaSeenBeforePause,
                allowCompensationRetry: false,
                onManualPlayDetected: opts.onManualPlayDetected,
              });
              return;
            }
            webviewPendingInitialPauseRef.current = {
              opId,
              docEpoch,
              deadline,
              onlyPendingAutoplay: nextOnlyPendingAutoplay,
            };
            return;
          }

          webviewPendingInitialPauseRef.current = null;
          if (playSeenWhileInFlight) {
            const checkPromise = el.executeJavaScript?.(buildWebviewHasPlayingMediaScript());
            if (checkPromise) {
              void checkPromise
                .then((isPlaying) => {
                  if (
                    activeWebviewPauseOpIdRef.current !== opId ||
                    webviewDocEpochRef.current !== docEpoch ||
                    !userPausedRef.current
                  ) {
                    return;
                  }
                  if (Boolean(isPlaying)) {
                    activeWebviewPauseOpIdRef.current = null;
                    webviewPauseSettledAtRef.current = 0;
                    setUserPausedRef.current(false);
                    opts.onManualPlayDetected?.();
                  }
                })
                .catch(() => {});
            }
          }
        })
        .catch(() => {
          if (
            activeWebviewPauseOpIdRef.current === opId &&
            webviewDocEpochRef.current === docEpoch
          ) {
            webviewPauseInFlightOpIdRef.current = null;
            webviewPauseSettledAtRef.current = 0;
          }
        });
    },
    []
  );
  const playbackSuspended = hiddenSuspended || isCastSuspended;
  const autoRetryCountRef = useRef(0);
  const recentFailTimestampsRef = useRef<number[]>([]);
  const triedLinesRef = useRef<Set<string>>(new Set());
  const stableLineIdRef = useRef<string | null>(null);
  const playingSinceRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const pendingQualityRef = useRef<{ id: string; label: string } | null>(null);
  const onUpdateTitleRef = useRef(onUpdateTitle);
  onUpdateTitleRef.current = onUpdateTitle;
  const onDetectedCategoryRef = useRef(onDetectedCategory);
  onDetectedCategoryRef.current = onDetectedCategory;
  const onWebviewHtmlFullscreenChangeRef = useRef(onWebviewHtmlFullscreenChange);
  onWebviewHtmlFullscreenChangeRef.current = onWebviewHtmlFullscreenChange;
  const onSelectPaneRef = useRef(onSelectPane);
  onSelectPaneRef.current = onSelectPane;
  const lastEpochRef = useRef(platformReloadEpoch);
  const lastSlotReloadRef = useRef(slotReloadTick);
  const isMediaActivelyPlayingRef = useRef(false);
  const liveGuestUrlRef = useRef(pane.url || '');
  const guestNavigationRef = useRef(0);
  const liveGuestTitleRef = useRef('');
  const staleGuestTitleRef = useRef<{ normUrl: string; title: string } | null>(null);
  const [guestLiveRoom, setGuestLiveRoom] = useState<{
    platform: PlatformId;
    roomId: string;
    url: string;
  } | null>(null);
  const [bookmarkingRoom, setBookmarkingRoom] = useState(false);
  const directHeartbeatWatchdogRef = useRef<number | null>(null);
  const syncWatchTrackerRef = useRef<() => void>(() => {});

  const directQualityId = pane.preferredQualityId;
  const directLineId = pane.preferredLineId;
  const supportsHevc = useMemo(() => supportsMseHevc(), []);
  const localDanmakuOn = pane.danmakuEnabled ?? danmakuEnabled;
  const purifyConfigRef = useRef<WebviewPurifyConfig>({
    mode: pane.mode,
    autoHighestQuality,
    hideGiftEffects,
    danmakuEnabled: localDanmakuOn,
  });
  purifyConfigRef.current = {
    mode: pane.mode,
    autoHighestQuality,
    hideGiftEffects,
    danmakuEnabled: localDanmakuOn,
  };
  const paneVolume = isMiniTarget && typeof miniVolumeOverride === 'number' ? miniVolumeOverride : (pane.volume ?? 1);
  const paneFitMode: VideoFitMode = pane.fitMode ?? 'contain';
  const webUaMode: WebUserAgentMode = pane.webUserAgentMode ?? 'desktop';
  const webZoomSetting = pane.webZoom ?? 'auto';
  const isWebPane = Boolean(pane.url && pane.platform === 'web');
  const dockPreview = stageRole === 'dock' && !isMaximized && !isPlayerFullscreen;
  const compactDock = dockPreview && !isMiniTarget;
  const isDockInteractiveSwitch = compactDock && Boolean(pane.url);
  const isDockInteractiveSwitchRef = useRef(isDockInteractiveSwitch);
  isDockInteractiveSwitchRef.current = isDockInteractiveSwitch;

  const platformMeta = pane.platform ? getChannelPlatformMeta(pane.platform) : null;

  const parsedTarget = useMemo(() => {
    if (!pane.url || isWebPane) return null;
    return resolveParsedPlaybackTarget(pane.url, pane.platform);
  }, [pane.url, pane.platform, isWebPane]);

  const useDirectStream = Boolean(
    isDirectStreamTargetEligible({
      url: pane.url,
      platform: pane.platform,
      mode: pane.mode,
    }) &&
      typeof window !== 'undefined' &&
      typeof window.livehub?.resolveStream === 'function'
  );
  const requestedDelayKey = useDirectStream && parsedTarget
    ? getStreamerWatchKey(parsedTarget.platform, parsedTarget.roomId)
    : null;
  // A channel switch renders before the old state is cleared. Never start media or chat for
  // the next room using the previous room's successful resolution.
  const directStream = parsedTarget && resolvedStream?.platform === parsedTarget.platform &&
    resolvedStream.roomId.trim().toLowerCase() === parsedTarget.roomId.trim().toLowerCase()
    ? resolvedStream : null;
  const roomDelayKey = requestedDelayKey && parsedTarget && directStream?.canonicalRoomId
    ? getStreamerWatchKey(parsedTarget.platform, directStream.canonicalRoomId)
    : requestedDelayKey;
  const delayAliasKey = requestedDelayKey && requestedDelayKey !== roomDelayKey ? requestedDelayKey : undefined;
  const aliasDelay = delayAliasKey ? roomPlaybackDelays?.[delayAliasKey] : undefined;
  const playbackDelaySeconds = getRoomPlaybackDelaySeconds(
    roomDelayKey ? roomPlaybackDelays?.[roomDelayKey] ?? aliasDelay : undefined
  );
  useEffect(() => {
    if (roomDelayKey && delayAliasKey && aliasDelay !== undefined) {
      onChangeRoomPlaybackDelay({ roomKey: roomDelayKey, aliasKey: delayAliasKey });
    }
  }, [roomDelayKey, delayAliasKey, aliasDelay, onChangeRoomPlaybackDelay]);

  const [delayEditorRoom, setDelayEditorRoom] = useState<string | null>(null);
  const delayButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setDelayEditorRoom(null);
  }, [requestedDelayKey]);

  useEffect(() => {
    if (!isActive || !requestedDelayKey) return;
    const openDelayEditor = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing ||
        e.key.toLowerCase() !== 'd' || !delayButtonRef.current?.getClientRects().length) return;
      const target = e.target;
      if ((target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable="true"]')) ||
        document.querySelector('.modal-backdrop, [role="dialog"]')) return;
      e.preventDefault();
      setDelayEditorRoom(requestedDelayKey);
    };
    window.addEventListener('keydown', openDelayEditor);
    return () => window.removeEventListener('keydown', openDelayEditor);
  }, [isActive, requestedDelayKey]);

  const paneBinding = useMemo(() => ({
    slotIndex: pane.slotIndex,
    url: pane.url,
    channelId: pane.channelId,
    platform: pane.platform,
    mode: pane.mode,
  }), [pane.slotIndex, pane.url, pane.channelId, pane.platform, pane.mode]);
  const paneBindingRef = useRef(paneBinding);
  useLayoutEffect(() => {
    paneBindingRef.current = paneBinding;
  }, [paneBinding]);
  const directStreamRef = useRef(directStream);
  directStreamRef.current = directStream;
  const lastDirectTargetKeyRef = useRef<string | null>(null);
  const lastWebTargetKeyRef = useRef<string | null>(null);
  const streamRequestRef = useRef<DirectStreamRequest | null>(null);
  const resolvedRequest = useRef<{ request: DirectStreamRequest; previewHeight?: number } | null>(null);

  const webCookiePlatform = useMemo(() => {
    if (!isWebPane) return null;
    return detectPlatformFromUrl(webCurrentUrl || pane.url || '');
  }, [isWebPane, webCurrentUrl, pane.url]);

  const effectivePlatformLoggedIn = isWebPane
    ? webCookiePlatform
      ? Boolean(authStatus[webCookiePlatform]?.loggedIn)
      : true
    : isPlatformLoggedIn;

  const effectivePlatformReloadEpoch = isWebPane
    ? webCookiePlatform
      ? reloadEpochs[webCookiePlatform] ?? 0
      : 0
    : platformReloadEpoch;

  const effectiveWebZoom = useMemo(() => {
    if (!isWebPane) return 1;
    if (typeof webZoomSetting === 'number' && Number.isFinite(webZoomSetting)) {
      return Math.max(0.35, Math.min(1.5, Math.round(webZoomSetting * 20) / 20));
    }
    const w = paneWidth;
    if (w <= 0) return 1;
    if (webUaMode === 'mobile') {
      if (w >= 390) return 1;
      return Math.max(0.65, Math.round((w / 390) * 20) / 20);
    }
    // Balance layout fit and text/video crispness:
    // - Fluid sites (Douyin 720px, Xiaohongshu 780px) stay at 100% native pixels in typical split panes.
    // - Wide fixed desktop sites (Bilibili / Weibo) target 980px with a 65% readability floor so Chinese
    //   text never shrinks to blurry 5-7px (users can still manually zoom down to 35% or switch to Mobile).
    const activeUrl = (
      webCurrentUrl && /^https?:/i.test(webCurrentUrl) ? webCurrentUrl : pane.url || ''
    ).toLowerCase();
    const isDouyinMainSite =
      activeUrl.includes('douyin.com') && !activeUrl.includes('live.douyin.com');
    const isXhsSite = activeUrl.includes('xiaohongshu.com');
    const desktopTargetW = isDouyinMainSite ? 720 : isXhsSite ? 780 : 980;
    if (w >= desktopTargetW) return 1;
    return Math.max(0.65, Math.min(1, Math.round((w / desktopTargetW) * 20) / 20));
  }, [isWebPane, webZoomSetting, webUaMode, paneWidth, webCurrentUrl, pane.url]);

  const effectiveWebZoomRef = useRef(effectiveWebZoom);
  effectiveWebZoomRef.current = effectiveWebZoom;
  const effectiveMutedRef = useRef(effectiveMuted);
  effectiveMutedRef.current = effectiveMuted;
  const autoHighestQualityRef = useRef(autoHighestQuality);
  autoHighestQualityRef.current = autoHighestQuality;

  const stopMediaWatchTracking = useCallback(() => {
    if (directHeartbeatWatchdogRef.current !== null) {
      window.clearTimeout(directHeartbeatWatchdogRef.current);
      directHeartbeatWatchdogRef.current = null;
    }
    isMediaActivelyPlayingRef.current = false;
    watchStatsTracker.updateSlot(pane.slotIndex, null);
  }, [pane.slotIndex]);

  syncWatchTrackerRef.current = () => {
    // Exclude obscured + muted panes immediately in BOTH Direct and Webview modes (independent of 8s suspend delay)
    const isMutedWhileObscured = Boolean(isObscured && effectiveMuted);
    const activeCandidateUrl = useDirectStream
      ? pane.url
      : liveGuestUrlRef.current || pane.url;
    const trackedTarget = resolveTrackedLiveTarget(
      activeCandidateUrl,
      pane.url,
      pane.platform
    );

    const eligible =
      isMediaActivelyPlayingRef.current &&
      !isWebPane &&
      !bossHidden &&
      !hiddenSuspended &&
      !isCastSuspended &&
      !isMutedWhileObscured &&
      trackedTarget !== null &&
      (!useDirectStream || Boolean(directStream?.ok && !directPlayError));

    if (!eligible || !trackedTarget) {
      watchStatsTracker.updateSlot(pane.slotIndex, null);
      return;
    }

    const sameRoomAsPane = useDirectStream || trackedTarget.sameAsInitial;
    const normTrackedRoom = trackedTarget.roomId.trim().toLowerCase();
    const directStreamMatchesTarget = Boolean(
      useDirectStream &&
        directStream &&
        directStream.platform === trackedTarget.platform &&
        directStream.roomId.trim().toLowerCase() === normTrackedRoom
    );
    const boundChannelCandidate =
      sameRoomAsPane && pane.channelId
        ? channelOptions.find((c) => c.id === pane.channelId)
        : undefined;
    const matchedChannel =
      boundChannelCandidate &&
      boundChannelCandidate.platform === trackedTarget.platform &&
      (boundChannelCandidate.roomId || '').trim().toLowerCase() === normTrackedRoom
        ? boundChannelCandidate
        : channelOptions.find(
            (c) =>
              c.platform === trackedTarget.platform &&
              (c.roomId || '').trim().toLowerCase() === normTrackedRoom
          );
    const bookmarkedName = matchedChannel?.name;
    const titleSource = sameRoomAsPane
      ? directStreamMatchesTarget
        ? pane.title || ''
        : matchedChannel?.name || ''
      : liveGuestTitleRef.current || '';
    const titleHead = titleSource.split(' · ')[0]?.trim();
    const displayName =
      bookmarkedName ||
      (directStreamMatchesTarget ? directStream?.anchorName?.trim() : undefined) ||
      titleHead ||
      undefined;

    watchStatsTracker.updateSlot(pane.slotIndex, {
      slotIndex: pane.slotIndex,
      platform: trackedTarget.platform,
      roomId: trackedTarget.roomId,
      hostId: directStreamMatchesTarget
        ? directStream?.hostId || matchedChannel?.hostId
        : matchedChannel?.hostId,
      channelId: matchedChannel?.id ?? (sameRoomAsPane ? pane.channelId : null),
      displayName,
      title: directStreamMatchesTarget
        ? directStream?.title
        : !useDirectStream
          ? liveGuestTitleRef.current || undefined
          : undefined,
      category: directStreamMatchesTarget ? directStream?.category : undefined,
      url: trackedTarget.url,
      unmuted: !effectiveMuted,
      solo: isMiniTarget || isSolo || !canMaximize,
    });
  };

  useEffect(() => {
    syncWatchTrackerRef.current();
  }, [
    isWebPane,
    isMiniTarget,
    isObscured,
    bossHidden,
    hiddenSuspended,
    isCastSuspended,
    useDirectStream,
    parsedTarget?.platform,
    parsedTarget?.roomId,
    directStream?.ok,
    directStream?.hostId,
    directStream?.anchorName,
    directStream?.title,
    directStream?.category,
    directPlayError,
    pane.channelId,
    pane.title,
    pane.platform,
    pane.url,
    channelOptions,
    effectiveMuted,
    isSolo,
    canMaximize,
  ]);

  // Observe pane container width (rAF-throttled) for responsive toolbar & adaptive webpage zoom
  useEffect(() => {
    const node = paneWrapperRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const updateWidth = () => {
      rafId = null;
      const nextW = Math.round(node.clientWidth);
      // Ignore 0px when this pane is hidden via display:none during another pane's maximize
      if (nextW <= 0) return;
      setPaneWidth((cur) => (cur === 0 || Math.abs(cur - nextW) >= 4 ? nextW : cur));
    };
    updateWidth();
    const ro = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateWidth);
    });
    ro.observe(node);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const showTempHint = useCallback((msg: string, durationMs = 2600) => {
    setPaneHint(msg);
    window.setTimeout(() => {
      setPaneHint((cur) => (cur === msg ? null : cur));
    }, durationMs);
  }, []);

  // Stagger initial multi-pane webview mounts with a bounded cap so high slot indices never stall
  useEffect(() => {
    if (mountReady) return;
    const delayMs = Math.min(visualIndex ?? pane.slotIndex, 4) * 180;
    const timer = window.setTimeout(() => setMountReady(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [mountReady, visualIndex, pane.slotIndex]);

  const navigationGeneration = getPaneNavigationGeneration(pane.slotIndex);
  const getSlotNavigationGeneration = useCallback(
    () => getPaneNavigationGeneration(pane.slotIndex),
    [getPaneNavigationGeneration, pane.slotIndex]
  );

  const windowedPointerIdleEnabled = Boolean(
    !isWebPane &&
      pane.url &&
      !isMiniTarget &&
      !isPlayerFullscreen &&
      !isObscured &&
      !isHiddenByMaximize &&
      !isHiddenByMini &&
      !isCastSuspended
  );
  const [paneWakeSeq, setPaneWakeSeq] = useState(0);
  const handlePointerControlsReveal = useCallback(() => {
    setPaneWakeSeq((seq) => seq + 1);
  }, []);
  const hasLivePaneDynamicLock = useCallback(
    () =>
      hasPaneInteractiveDomLock(
        paneWrapperRef.current,
        '.pane-toolbar, .direct-controls-bar, .stage-dock-switch-overlay'
      ),
    []
  );
  const pointerIdleResetKey = [
    pane.slotIndex,
    pane.url || '',
    pane.platform || '',
    pane.mode,
    navigationGeneration,
    webviewDocEpoch,
    guestLiveRoom ? `${guestLiveRoom.platform}:${guestLiveRoom.roomId}` : '',
    visualIndex ?? '',
    stageRole ?? '',
    stageDockColumn ?? '',
    customLeafId ?? '',
    isMaximized ? '1' : '0',
    isSolo ? '1' : '0',
  ].join('|');

  const pointerIdle = usePanePointerIdle({
    containerRef: paneWrapperRef,
    enabled: windowedPointerIdleEnabled,
    resetKey: pointerIdleResetKey,
    hasDynamicLock: hasLivePaneDynamicLock,
    onControlsReveal: handlePointerControlsReveal,
  });

  const delayEditorOpen = Boolean(requestedDelayKey && delayEditorRoom === requestedDelayKey);
  useEffect(() => {
    pointerIdle.setLock('delay-editor', delayEditorOpen);
  }, [delayEditorOpen, pointerIdle.setLock]);

  const handleDirectControlsLockChange = useCallback(
    (locked: boolean) => {
      pointerIdle.setLock('direct-player', locked);
    },
    [pointerIdle.setLock]
  );

  useEffect(() => {
    if (!windowedPointerIdleEnabled || isWebPane || useDirectStream || isCastSuspended) {
      return;
    }
    return subscribeWebviewPointerActivity((payload) => {
      const el = webviewRef.current;
      if (!el) return;
      let currentWcId: number | null = null;
      try {
        currentWcId = el.getWebContentsId();
      } catch {
        return;
      }
      if (currentWcId !== payload.webContentsId) return;
      pointerIdle.notifyExternalActivity({
        kind: payload.kind,
        screenX: payload.screenX,
        screenY: payload.screenY,
        movementX: payload.movementX,
        movementY: payload.movementY,
      });
    });
  }, [
    windowedPointerIdleEnabled,
    isWebPane,
    useDirectStream,
    isCastSuspended,
    pointerIdle.notifyExternalActivity,
  ]);
  // Reset transient state when the actual playback/webview source changes.
  // Same-room direct restores and same-URL webview restores keep active media/DOM ready state intact.
  useEffect(() => {
    const nextDirectKey =
      useDirectStream && parsedTarget
        ? `${parsedTarget.platform}:${parsedTarget.roomId.trim().toLowerCase()}`
        : null;
    const isSameDirectTarget = Boolean(
      nextDirectKey && lastDirectTargetKeyRef.current === nextDirectKey
    );
    lastDirectTargetKeyRef.current = nextDirectKey;

    const nextWebKey =
      !useDirectStream && pane.url
        ? isWebPane
          ? `web:${pane.slotIndex}:${pane.url}:${webUaMode}`
          : `liveweb:${pane.slotIndex}:${pane.platform ?? ''}:${pane.url}`
        : null;
    const isSameWebTarget = Boolean(
      nextWebKey && lastWebTargetKeyRef.current === nextWebKey
    );
    lastWebTargetKeyRef.current = nextWebKey;

    if (isSameDirectTarget) {
      setWebCurrentUrl(pane.url || '');
      setWebAddressInput(pane.url || '');
      liveGuestUrlRef.current = pane.url || '';
      // If stream extraction was still pending or had failed (e.g. stale token or invalidated in-flight request),
      // re-extract with the updated URL/generation; if already resolved (`ok: true`) for the current streamRequest,
      // keep playback running with zero interruption!
      if (
        !playbackSuspended &&
        (!directStreamRef.current?.ok ||
          Boolean(directPlayErrorRef.current) ||
          (streamRequestRef.current !== null && resolvedRequest.current?.request !== streamRequestRef.current))
      ) {
        autoRetryCountRef.current = 0;
        setDirectPlayError(null);
        setDirectReloadTick((n) => n + 1);
      }
      return;
    }

    if (isSameWebTarget) {
      setPaneHint(null);
      setBookmarkingRoom(false);
      return;
    }

    resolvedRequest.current = null;
    setDomReady(false);
    setIsLoading(Boolean(pane.url));
    setProbing(false);
    setPaneHint(null);
    setWebUaResume(null);
    setWebCurrentUrl(pane.url || '');
    setWebAddressInput(pane.url || '');
    liveGuestUrlRef.current = pane.url || '';
    liveGuestTitleRef.current = '';
    staleGuestTitleRef.current = null;
    setGuestLiveRoom(null);
    setBookmarkingRoom(false);
    setWebAddressFocused(false);
    setWebCanGoBack(false);
    setWebCanGoForward(false);
    setWebLoadError(null);
    lastAppliedZoomRef.current = null;
    setStreamOptions({ qualities: [], lines: [] });
    setDirectStream(null);
    setDirectStats(null);
    setDirectPlayError(null);
    setDanmakuStatus(null);
    resetWebviewPauseTracking(true);
    setUserPaused(false);
    autoRetryCountRef.current = 0;
    recentFailTimestampsRef.current = [];
    triedLinesRef.current = new Set();
    stableLineIdRef.current = null;
    playingSinceRef.current = null;
    silentReconnectRef.current = false;
    fallbackQualityIdRef.current = null;
    pendingQualityRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    stopMediaWatchTracking();
  }, [pane.url, useDirectStream, pane.platform, navigationGeneration, stopMediaWatchTracking]);

  const previousNavigation = useRef({ generation: navigationGeneration, url: pane.url, webUaMode });
  const quickResolveReqRef = useRef(0);
  const pendingEntryRestoreRef = useRef<{ generation: number; url: string } | null>(null);
  const isWebviewAtEntryTarget = useCallback(
    (currentUrl: string, entryUrl: string) => {
      if (!currentUrl) return true;
      try {
        if (currentUrl === new URL(entryUrl).href) return true;
      } catch {
        if (currentUrl === entryUrl) return true;
      }
      if (!isWebPane && parsedTarget && parsedTarget.roomId !== 'home') {
        const live = parseLiveInput(currentUrl, parsedTarget.platform);
        if (
          live.ok &&
          live.platform === parsedTarget.platform &&
          live.roomId.trim().toLowerCase() === parsedTarget.roomId.trim().toLowerCase()
        ) {
          return true;
        }
      }
      return false;
    },
    [isWebPane, parsedTarget]
  );
  useEffect(() => {
    const previous = previousNavigation.current;
    previousNavigation.current = { generation: navigationGeneration, url: pane.url, webUaMode };
    if (previous.generation === navigationGeneration) return;
    quickResolveReqRef.current += 1;
    setQuickResolving(false);
    setQuickError(null);
    setQuickPendingRoomId(null);
    // 分组保存的是入口地址。若网页内部已跳转而入口没变，React 不会重新设置 webview 的 src。
    setWebUaResume(null);
    if (!pane.url || pane.url !== previous.url || useDirectStream || (isWebPane && webUaMode !== previous.webUaMode)) {
      pendingEntryRestoreRef.current = null;
      return;
    }
    if (!domReady || !webviewRef.current) {
      pendingEntryRestoreRef.current = { generation: navigationGeneration, url: pane.url };
      return;
    }
    pendingEntryRestoreRef.current = null;
    const guest = webviewRef.current;
    try {
      const current = guest.getURL();
      if (isWebviewAtEntryTarget(current, pane.url)) return;
      if (isWebPane && webUaResume?.baseUrl === pane.url && webUaResume.targetUrl !== pane.url) {
        setWebUaResume(null);
      } else {
        void guest.loadURL(pane.url).catch(() => {});
      }
    } catch {
      // 网页切换过程中旧 webview 可能已经卸载。
    }
  }, [navigationGeneration, pane.url, useDirectStream, domReady, isWebPane, webUaMode, webUaResume, isWebviewAtEntryTarget]);
  useEffect(() => {
    const pending = pendingEntryRestoreRef.current;
    if (!pending || !domReady || useDirectStream || pending.generation !== navigationGeneration ||
        pending.url !== pane.url || !webviewRef.current) return;
    pendingEntryRestoreRef.current = null;
    try {
      const current = webviewRef.current.getURL();
      if (current && pane.url && !isWebviewAtEntryTarget(current, pane.url)) {
        void webviewRef.current.loadURL(pane.url).catch(() => {});
      }
    } catch {
      // Ignore a webview which is being replaced.
    }
  }, [domReady, navigationGeneration, pane.url, useDirectStream, isWebviewAtEntryTarget]);

  useEffect(() => {
    if (!useDirectStream) {
      lastDirectTargetKeyRef.current = null;
    }
    stopMediaWatchTracking();
  }, [useDirectStream, stopMediaWatchTracking]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
      }
      resetWebviewPauseTracking(true);
      stopMediaWatchTracking();
    };
  }, [resetWebviewPauseTracking, stopMediaWatchTracking]);

  // Respond to keyboard-triggered slot reload
  useEffect(() => {
    if (slotReloadTick === lastSlotReloadRef.current) return;
    lastSlotReloadRef.current = slotReloadTick;
    if (!pane.url) return;
    resetWebviewPauseTracking(true);
    setUserPaused(false);
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      recentFailTimestampsRef.current = [];
      triedLinesRef.current = new Set();
      stableLineIdRef.current = null;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      fallbackQualityIdRef.current = null;
      setFallbackResetSeq((s) => s + 1);
      setDirectPlayError(null);
      setDirectReloadTick((n) => n + 1);
    } else if (webviewRef.current) {
      try {
        webviewRef.current.reload();
      } catch {
        // Ignore
      }
    }
  }, [slotReloadTick, pane.url, useDirectStream]);

  // 手动暂停由播放器自己的计时器处理，避免窗口恢复时把暂停变成播放；已处于遮挡静音挂起的隐藏分屏不因全局暂停而被唤醒。
  const shouldSuspendHidden = Boolean(
    useDirectStream &&
      isObscured &&
      (effectiveMuted || bossHidden) &&
      (!userPaused || hiddenSuspended)
  );
  useEffect(() => {
    if (!shouldSuspendHidden) {
      setHiddenSuspended(false);
      return;
    }
    const timer = window.setTimeout(() => setHiddenSuspended(true), 8000);
    return () => window.clearTimeout(timer);
  }, [shouldSuspendHidden]);

  useEffect(() => {
    if (!playbackSuspended) return;
    stopMediaWatchTracking();
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    // 释放旧的签名地址。恢复只触发下方的解析 effect，避免先用旧地址再重建一次播放器。
    if (useDirectStream) {
      silentReconnectRef.current = false;
      setDirectStream(null);
      setDirectPlayError(null);
      setIsLoading(true);
    } else if (isCastSuspended && !isWebPane) {
      // 投屏挂起会卸载 WebView。保留入口标识，避免恢复本机同看后把同房分组误判为换房。
      resetWebviewPauseTracking(true);
      setDomReady(false);
      setIsLoading(Boolean(pane.url));
    }
  }, [playbackSuspended, isCastSuspended, useDirectStream, isWebPane, pane.url, resetWebviewPauseTracking, stopMediaWatchTracking]);

  // Shallow-compare stats updates so LivePane does not re-render when badge text is unchanged
  const handleDirectStats = useCallback(
    (next: { protocol: 'FLV' | 'HLS'; latencySec: number | null; resolution?: string }) => {
      const roundedLatency = next.latencySec !== null ? Math.round(next.latencySec) : null;
      setDirectStats((prev) => {
        if (
          prev &&
          prev.protocol === next.protocol &&
          prev.latencySec === roundedLatency &&
          prev.resolution === next.resolution
        ) {
          return prev;
        }
        return {
          protocol: next.protocol,
          latencySec: roundedLatency,
          resolution: next.resolution,
        };
      });
    },
    []
  );

  // Manage native main-process WebSocket danmaku lifecycle & status for this slot
  // (DanmakuOverlay subscribes directly to batch IPC so danmaku bursts never re-render LivePane!)
  useEffect(() => {
    if (
      !useDirectStream ||
      !localDanmakuOn ||
      !directStream?.ok ||
      !parsedTarget ||
      hiddenSuspended ||
      isCastSuspended ||
      typeof window.livehub?.startDanmaku !== 'function'
    ) {
      setDanmakuStatus(null);
      if (typeof window.livehub?.stopDanmaku === 'function') {
        void window.livehub.stopDanmaku(pane.slotIndex);
      }
      return;
    }

    if (!supportsDirectDanmaku(parsedTarget.platform)) {
      setDanmakuStatus({
        slotIndex: pane.slotIndex,
        state: 'disconnected',
        platform: parsedTarget.platform,
        message: '小红书暂不支持直连弹幕，切网页模式可看/发评论',
      });
      if (typeof window.livehub?.stopDanmaku === 'function') {
        void window.livehub.stopDanmaku(pane.slotIndex);
      }
      return;
    }

    const unsubStatus = subscribeSlotDanmakuStatus(pane.slotIndex, (ev) => {
      setDanmakuStatus(ev);
    });

    void window.livehub.startDanmaku(pane.slotIndex, parsedTarget.platform, parsedTarget.roomId);

    return () => {
      unsubStatus();
      setDanmakuStatus(null);
      void window.livehub.stopDanmaku(pane.slotIndex);
    };
  }, [
    useDirectStream,
    localDanmakuOn,
    directStream?.ok,
    hiddenSuspended,
    isCastSuspended,
    parsedTarget?.platform,
    parsedTarget?.roomId,
    pane.slotIndex,
  ]);

  // Background couch auto-recovery: if all initial retries failed due to a temporary network/Wi-Fi drop
  // (while the room is NOT offline), gently re-attempt every 12s so playback recovers hands-free
  useEffect(() => {
    const isErrorState =
      useDirectStream &&
      !playbackSuspended &&
      !isLoading &&
      Boolean(pane.url) &&
      (Boolean(directPlayError) ||
        (directStream !== null &&
          !directStream.ok &&
          directStream.status !== 'offline' &&
          directStream.status !== 'replay'));
    if (!isErrorState) return;

    const timer = window.setTimeout(() => {
      autoRetryCountRef.current = 0;
      setDirectPlayError(null);
      if (!trySwitchFallbackLine('正在尝试备用线路自动恢复')) {
        setDirectReloadTick((n) => n + 1);
      }
    }, 12000);
    return () => window.clearTimeout(timer);
  }, [useDirectStream, playbackSuspended, isLoading, pane.url, directPlayError, directStream]);

  // Cross-window playback lease arbitration: when Stage multiscreen is active, the Main pane
  // acquires a 'main' lease from StagePlaybackCoordinator before starting stream extraction,
  // guaranteeing the dock's DirectPlayer for the same room is revoked & torn down first.
  const mainLeaseBridge = useMemo<PlaybackLeaseBridge | null>(() => {
    const msApi = typeof window !== 'undefined' ? window.livehub?.stageMultiscreen : undefined;
    if (!msApi) return null;
    return {
      acquire: (req) => msApi.acquirePlaybackLease(req),
      release: (leaseId) => msApi.releasePlaybackLease(leaseId),
      subscribeRevoke: (listener) => msApi.onRevokeLeases(listener),
    };
  }, []);
  const needMainPlaybackLease = Boolean(
    stageMultiscreenActive &&
      useDirectStream &&
      !playbackSuspended &&
      !bossHidden &&
      stageSessionId &&
      mainLeaseBridge
  );
  const mainPlaybackLease = usePlaybackLease({
    enabled: needMainPlaybackLease,
    slotIndex: pane.slotIndex,
    roomKey: parsedTarget?.roomKey ?? null,
    bindingGeneration: navigationGeneration,
    sessionId: stageSessionId ?? '',
    recoveryEpoch: stageLeaseRecoveryEpoch + directReloadTick,
    bridge: mainLeaseBridge,
    onRevoked: () => {
      setDirectStream(null);
      setIsLoading(true);
    },
  });
  // When turning multiscreen ON/OFF while the Main pane stays mounted on the exact same live room,
  // don't tear down & reload the already-playing stream during the brief background lease registration.
  // Freshly mounted / promoted / revoked panes strictly wait for mainPlaybackLease.leaseId!
  const alreadyPlayingCurrentTarget = Boolean(
    directStream?.ok &&
      parsedTarget &&
      directStream.platform === parsedTarget.platform &&
      directStream.roomId.toLowerCase() === parsedTarget.roomId.toLowerCase() &&
      mainPlaybackLease.status !== 'revoked' &&
      mainPlaybackLease.status !== 'denied'
  );
  const waitingForMainLease =
    needMainPlaybackLease && !mainPlaybackLease.leaseId && !alreadyPlayingCurrentTarget;

  // A role change should not interrupt a stream while the user is switching between previews.
  // Keep the regular reload/line/credential generation separate from the dock's soft target.
  const previewHeight = dockPreview && !directQualityId
    ? stageQualityMode === 'balanced' ? 720 : stageQualityMode === 'economy' ? 480 : undefined
    : undefined;
  // Don't replace an audible background stream or a floating window for a pending role change.
  const holdAutoQuality = userPaused || isMiniTarget || isObscured;
  const streamRequest = useMemo<DirectStreamRequest | null>(() => {
    if (!useDirectStream || !parsedTarget || playbackSuspended || waitingForMainLease) return null;
    return {
      platform: parsedTarget.platform, roomId: parsedTarget.roomId, qualityId: directQualityId,
      lineId: directLineId, autoHighestQuality, supportsHevc,
    };
  }, [useDirectStream, parsedTarget?.platform, parsedTarget?.roomId, directQualityId, directLineId,
    autoHighestQuality, supportsHevc, directReloadTick, platformReloadEpoch, pane.slotIndex, playbackSuspended, waitingForMainLease]);
  streamRequestRef.current = streamRequest;

  useEffect(() => {
    if (!streamRequest || !parsedTarget) return;
    const adjusting = resolvedRequest.current?.request === streamRequest;
    if (adjusting && (holdAutoQuality || resolvedRequest.current?.previewHeight === previewHeight)) return;
    let cancelled = false;
    const isSilent = adjusting || silentReconnectRef.current;
    silentReconnectRef.current = false;
    if (!isSilent) {
      setIsLoading(true);
    }
    setDirectPlayError(null);

    const timer = window.setTimeout(() => {
      const binding = paneBindingRef.current;
      const slotIndex = binding.slotIndex;
      const expectedUrl = binding.url;
      if (cancelled || !expectedUrl || slotIndex !== pane.slotIndex) return;
      const target = parseLiveInput(expectedUrl, binding.platform ?? undefined);
      if (!target.ok || target.roomId !== parsedTarget.roomId || target.platform !== parsedTarget.platform) return;
      const requestNavigationGeneration = getPaneNavigationGeneration(slotIndex);
      const isCurrentPlayback = () => !cancelled &&
        getPaneNavigationGeneration(slotIndex) === requestNavigationGeneration &&
        matchesPanePlayback(paneBindingRef.current, binding);
      void window.livehub
        .resolveStream({
          ...streamRequest,
          previewHeight,
          ...(parsedTarget.platform === 'xiaohongshu' ? { roomUrl: expectedUrl } : {}),
          ...(binding.channelId ? { playerBinding: { channelId: binding.channelId, expectedUrl } } : {}),
          lineId: streamRequest.lineId || stableLineIdRef.current || undefined,
          supportedCodecs: getClientFlvCodecCapabilities(),
        })
        .then((res) => {
          if (!isCurrentPlayback()) return;
          if (adjusting && !res.ok && res.status !== 'offline' && res.status !== 'replay') return;
          resolvedRequest.current = res.ok ? { request: streamRequest, previewHeight } : null;
          if (adjusting && res.ok) {
            const current = directStreamRef.current?.qualities.find(q => q.active);
            if (current && current.id === res.qualities.find(q => q.active)?.id) return;
          }
          setDirectStream(res);
          setDirectStreamSeq((s) => s + 1);
          const fbId = fallbackQualityIdRef.current;
          const preserveFallbackActive = Boolean(
            fbId &&
              res.flvFallbackUrl &&
              res.flvFallbackQualityId === fbId &&
              (res.qualities || []).some((q) => q.id === fbId)
          );
          if (!preserveFallbackActive) {
            fallbackQualityIdRef.current = null;
          }
          const effectiveQualities = preserveFallbackActive
            ? (res.qualities || []).map((q) => ({ ...q, active: q.id === fbId }))
            : res.qualities || [];
          setStreamOptions({ qualities: effectiveQualities, lines: res.lines || [] });
          const stillBound = paneBindingRef.current === binding &&
            getPaneNavigationGeneration(slotIndex) === requestNavigationGeneration;
          if (stillBound && (res.anchorName || res.title)) {
            const displayTitle = res.anchorName
              ? res.title && res.title !== res.anchorName
                ? `${res.anchorName} · ${res.title}`
                : res.anchorName
              : res.title || '';
            if (displayTitle) {
              onUpdateTitleRef.current(pane.slotIndex, displayTitle);
            }
          }
          if (stillBound && binding.channelId &&
              (res.category || res.hostId || res.anchorName || res.status === 'offline' || res.status === 'replay' || res.status === 'live')) {
            onDetectedCategoryRef.current?.({
              channelId: binding.channelId,
              expectedUrl,
              slotIndex,
              navigationGeneration: requestNavigationGeneration,
              platform: parsedTarget.platform,
              roomId: parsedTarget.roomId,
            }, res);
          }
          const pendingQ = pendingQualityRef.current;
          pendingQualityRef.current = null;
          const actualActiveQ = (res.qualities || []).find((q) => q.active);
          if (res.ok && pendingQ && actualActiveQ && actualActiveQ.id !== pendingQ.id) {
            onUpdatePanePrefs(pane.slotIndex, { preferredQualityId: undefined });
            showTempHint(
              !isPlatformLoggedIn
                ? `「${pendingQ.label}」受平台限制未能切到，已保持「${actualActiveQ.label}」（请先登录解锁）`
                : `平台限制未能切到「${pendingQ.label}」，已自动保持「${actualActiveQ.label}」（可切「网页」模式尝试）`,
              4600
            );
          } else if (res.ok && !isPlatformLoggedIn && (res.qualities || []).some((q) => q.locked)) {
            const lockedFirst = (res.qualities || []).find((q) => q.locked);
            const pName = PLATFORMS[res.platform]?.shortName || '';
            const curLabel = actualActiveQ?.label || '当前画质';
            showTempHint(
              `${pName}未登录仅限${curLabel}，点「登录解锁蓝光」可解锁${lockedFirst?.label || '更高画质'}`,
              4500
            );
          }
          if (!res.ok) {
            if (res.status !== 'offline' && res.status !== 'replay' && autoRetryCountRef.current < 3) {
              autoRetryCountRef.current += 1;
              const delayMs = autoRetryCountRef.current * 1200;
              showTempHint(`拉流重试中 (${autoRetryCountRef.current}/3)...`);
              if (retryTimerRef.current !== null) {
                window.clearTimeout(retryTimerRef.current);
              }
              retryTimerRef.current = window.setTimeout(() => {
                retryTimerRef.current = null;
                setDirectReloadTick((n) => n + 1);
              }, delayMs);
              return;
            }
            setIsLoading(false);
          }
        })
        .catch((err) => {
          if (!isCurrentPlayback() || adjusting) return;
          if (autoRetryCountRef.current < 3) {
            autoRetryCountRef.current += 1;
            const delayMs = autoRetryCountRef.current * 1200;
            showTempHint(`网络波动，正在重试拉流 (${autoRetryCountRef.current}/3)...`);
            if (retryTimerRef.current !== null) {
              window.clearTimeout(retryTimerRef.current);
            }
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              setDirectReloadTick((n) => n + 1);
            }, delayMs);
            return;
          }
          setDirectStream({
            ok: false,
            platform: parsedTarget.platform,
            roomId: parsedTarget.roomId,
            status: 'error',
            referer: '',
            qualities: [],
            lines: [],
            error: err instanceof Error ? err.message : '抓流请求失败',
          });
          setIsLoading(false);
        });
    }, adjusting ? 1800 : 60);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [streamRequest, previewHeight, holdAutoQuality, getPaneNavigationGeneration]);

  // Attach Electron webview lifecycle & IPC listeners (both live Web mode and Free-Web mode)
  useEffect(() => {
    const el = webviewRef.current;
    if (isCastSuspended || useDirectStream || !el || !pane.url || !mountReady) return;
    if (!isWebPane && !webviewPreloadPath) return;

    const pendingTimers = new Set<number>();
    const scheduleTimer = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        pendingTimers.delete(id);
        fn();
      }, ms);
      pendingTimers.add(id);
      return id;
    };
    let inHtmlFullscreen = false;

    const syncFreeWebNav = () => {
      if (!isWebPane) return;
      try {
        const nextBack = Boolean(el.canGoBack?.());
        const nextFwd = Boolean(el.canGoForward?.());
        setWebCanGoBack((cur) => (cur === nextBack ? cur : nextBack));
        setWebCanGoForward((cur) => (cur === nextFwd ? cur : nextFwd));
        const curUrl = el.getURL?.();
        if (curUrl && sanitizeLiveWebviewUrl(curUrl)) {
          setWebCurrentUrl((cur) => (cur === curUrl ? cur : curUrl));
          if (!webAddressFocusedRef.current) {
            setWebAddressInput((cur) => (cur === curUrl ? cur : curUrl));
          }
        }
      } catch {
        // Ignore transient navigation errors
      }
    };

    const registerFreeWeb = () => {
      if (!isWebPane || typeof window.livehub?.registerFreeWebContents !== 'function') return;
      try {
        const wcId = el.getWebContentsId();
        if (wcId) {
          void window.livehub.registerFreeWebContents(wcId);
        }
      } catch {
        // Not ready yet
      }
    };

    const applyFreeWebAdaptation = () => {
      if (!isWebPane) return;
      const z = effectiveWebZoomRef.current;
      try {
        let actualZoom: number | null = null;
        try {
          actualZoom = el.getZoomFactor();
        } catch {
          actualZoom = null;
        }
        if (actualZoom !== null && Math.abs(actualZoom - z) < 0.005) {
          lastAppliedZoomRef.current = z;
          return;
        }
        el.setZoomFactor(z);
        lastAppliedZoomRef.current = z;
      } catch {
        // Ignore if guest is not attached yet
      }
    };

    const handleStartLoading = () => {
      setIsLoading(true);
      setWebLoadError(null);
      if (!isWebPane) {
        isMediaActivelyPlayingRef.current = false;
        syncWatchTrackerRef.current();
      }
      registerFreeWeb();
    };

    const handleStopLoading = () => {
      setIsLoading(false);
      syncFreeWebNav();
    };

    const handleFailLoad = (event: Event) => {
      setIsLoading(false);
      if (!isWebPane) {
        const failSub = event as CustomEvent & { isMainFrame?: boolean; errorCode?: number };
        if (failSub.isMainFrame !== false && failSub.errorCode !== -3) {
          isMediaActivelyPlayingRef.current = false;
          syncWatchTrackerRef.current();
        }
        return;
      }
      const failEv = event as CustomEvent & {
        errorCode?: number;
        errorDescription?: string;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      // Ignore benign aborted loads (-3, e.g. redirects / SPA route changes) and sub-frame failures
      if (failEv.isMainFrame === false || failEv.errorCode === -3) return;
      setWebLoadError({
        code: failEv.errorCode ?? -1,
        desc: failEv.errorDescription || '页面加载失败',
        url: failEv.validatedURL || pane.url || '',
      });
    };

    const handleFinishLoad = () => {
      setIsLoading(false);
      setWebLoadError(null);
      syncFreeWebNav();
      applyFreeWebAdaptation();
    };

    const tryBoostFreeWebVideoQuality = () => {
      if (!isWebPane || !autoHighestQualityRef.current) return;
      try {
        const href = (el.getURL?.() || pane.url || '').toLowerCase();
        if (!href.includes('douyin.com') && !href.includes('bilibili.com/video/')) return;
        void el.executeJavaScript?.(FREE_WEB_HD_SCRIPT)?.catch(() => {});
      } catch {
        // Ignore if guest is navigating
      }
    };

    const handleDomReady = () => {
      if (domReadyDocEpochRef.current === webviewDocEpochRef.current) {
        resetWebviewPauseTracking(true);
      }
      domReadyDocEpochRef.current = webviewDocEpochRef.current;
      webviewDomReadyAtRef.current = Date.now();
      setDomReady(true);
      setWebviewDocEpoch(webviewDocEpochRef.current);
      setIsLoading(false);
      try {
        el.setAudioMuted(effectiveMutedRef.current);
        if (isWebPane) {
          registerFreeWeb();
          applyFreeWebAdaptation();
          syncFreeWebNav();
          void el.insertCSS?.(FREE_WEB_POLISH_CSS)?.catch(() => {});
          scheduleTimer(tryBoostFreeWebVideoQuality, 1600);
        } else {
          el.send('livehub:config', purifyConfigRef.current);
          scheduleTimer(() => {
            try {
              const rect = el.getBoundingClientRect();
              void window.livehub.wakeWebview(el.getWebContentsId(), rect.width, rect.height);
            } catch {
              // Ignore
            }
          }, 1600);
        }
      } catch {
        // Ignore transient webview attach errors
      }
    };

    const handleLiveGuestUrlChange = (nextUrl: string, isFullDocumentNav: boolean) => {
      if (nextUrl !== liveGuestUrlRef.current || isFullDocumentNav) guestNavigationRef.current += 1;
      if (!nextUrl || nextUrl === 'about:blank') return;
      const prevResolved = resolveTrackedLiveTarget(
        liveGuestUrlRef.current || pane.url,
        pane.url,
        pane.platform
      );
      const nextResolved = resolveTrackedLiveTarget(nextUrl, pane.url, pane.platform);
      const roomChanged = (prevResolved?.key ?? null) !== (nextResolved?.key ?? null);

      const parsedGuest = parseLiveInput(nextUrl, pane.platform ?? undefined);
      if (parsedGuest.ok && isLivePlatform(parsedGuest.platform) && parsedGuest.roomId !== 'home') {
        const guestPlatform: PlatformId = parsedGuest.platform;
        const guestRoomId = parsedGuest.roomId;
        const guestUrl = parsedGuest.url;
        setGuestLiveRoom((cur) =>
          cur &&
          cur.platform === guestPlatform &&
          cur.roomId === guestRoomId &&
          cur.url === guestUrl
            ? cur
            : {
                platform: guestPlatform,
                roomId: guestRoomId,
                url: guestUrl,
              }
        );
      } else {
        setGuestLiveRoom(null);
      }

      const prevUrl = liveGuestUrlRef.current;
      const urlChanged = nextUrl !== prevUrl;
      const normChanged = normalizeWebDedupUrl(nextUrl) !== normalizeWebDedupUrl(prevUrl);
      liveGuestUrlRef.current = nextUrl;
      if (roomChanged || (isFullDocumentNav && urlChanged) || (!nextResolved && normChanged)) {
        const invalidatedTitle = liveGuestTitleRef.current.trim() || staleGuestTitleRef.current?.title || '';
        const nextNormUrl = normalizeWebDedupUrl(nextUrl);
        staleGuestTitleRef.current =
          invalidatedTitle && nextNormUrl
            ? { normUrl: nextNormUrl, title: invalidatedTitle }
            : null;
        liveGuestTitleRef.current = '';
      }
      if (isFullDocumentNav || roomChanged) {
        // Settle previous room immediately; new room must confirm active playback before accruing time
        isMediaActivelyPlayingRef.current = false;
        syncWatchTrackerRef.current();
        if (!isFullDocumentNav && roomChanged && nextResolved) {
          // For SPA room switches that reuse an audible <video> element without re-emitting media-started-playing
          scheduleTimer(() => {
            try {
              if (
                liveGuestUrlRef.current === nextUrl &&
                !isMediaActivelyPlayingRef.current &&
                Boolean(el.isCurrentlyAudible?.())
              ) {
                isMediaActivelyPlayingRef.current = true;
                syncWatchTrackerRef.current();
              }
            } catch {
              // Ignore if guest detached
            }
          }, 900);
        }
      }
    };

    const handleStartNavigation = (event: Event) => {
      const navigation = event as Event & { isMainFrame?: boolean };
      if (!isWebPane && navigation.isMainFrame) guestNavigationRef.current += 1;
    };

    const handleNavigate = (event: Event) => {
      const navEv = event as CustomEvent & { url?: string; isMainFrame?: boolean };
      if (navEv.isMainFrame !== false) {
        resetWebviewPauseTracking(true);
      }
      if (!isWebPane) {
        if (navEv.isMainFrame !== false && navEv.url) {
          handleLiveGuestUrlChange(navEv.url, true);
        }
        return;
      }
      if (navEv.url && sanitizeLiveWebviewUrl(navEv.url)) {
        const nextUrl = navEv.url;
        setWebCurrentUrl((cur) => (cur === nextUrl ? cur : nextUrl));
        if (!webAddressFocusedRef.current) {
          setWebAddressInput((cur) => (cur === nextUrl ? cur : nextUrl));
        }
      }
      syncFreeWebNav();
      // Re-verify actual Chromium zoom on document navigation (no-op if already matched)
      applyFreeWebAdaptation();
    };

    const handleNavigateInPage = (event: Event) => {
      const navEv = event as CustomEvent & { url?: string; isMainFrame?: boolean };
      if (navEv.isMainFrame === false) return;
      if (!isWebPane) {
        if (navEv.url) {
          handleLiveGuestUrlChange(navEv.url, false);
        }
        return;
      }
      if (navEv.url && sanitizeLiveWebviewUrl(navEv.url)) {
        const nextUrl = navEv.url;
        setWebCurrentUrl((cur) => (cur === nextUrl ? cur : nextUrl));
        if (!webAddressFocusedRef.current) {
          setWebAddressInput((cur) => (cur === nextUrl ? cur : nextUrl));
        }
      }
      try {
        const nextBack = Boolean(el.canGoBack?.());
        const nextFwd = Boolean(el.canGoForward?.());
        setWebCanGoBack((cur) => (cur === nextBack ? cur : nextBack));
        setWebCanGoForward((cur) => (cur === nextFwd ? cur : nextFwd));
      } catch {
        // Ignore
      }
      scheduleTimer(tryBoostFreeWebVideoQuality, 900);
    };

    const finalizeWebviewMediaPlay = () => {
      if (!isWebPane) {
        isMediaActivelyPlayingRef.current = true;
        syncWatchTrackerRef.current();
      }
      try {
        el.setAudioMuted(effectiveMutedRef.current);
        if (isWebPane) {
          scheduleTimer(tryBoostFreeWebVideoQuality, 500);
        }
      } catch {
        // Ignore
      }
    };

    const handleMediaPlay = () => {
      setIsLoading(false);
      webviewMediaSeenInDocRef.current = true;
      if (userPausedRef.current) {
        const activeOpId = activeWebviewPauseOpIdRef.current;
        const currentDocEpoch = webviewDocEpochRef.current;
        if (webviewPauseInFlightOpIdRef.current !== null) {
          webviewMediaPlayDuringPauseRef.current = true;
          return;
        }
        const pendingInitial = webviewPendingInitialPauseRef.current;
        if (
          pendingInitial &&
          activeOpId !== null &&
          pendingInitial.opId === activeOpId &&
          pendingInitial.docEpoch === currentDocEpoch &&
          Date.now() <= pendingInitial.deadline
        ) {
          webviewPendingInitialPauseRef.current = null;
          runWebviewPauseCommand(el, activeOpId, currentDocEpoch, {
            onlyPendingAutoplay: pendingInitial.onlyPendingAutoplay,
            mediaSeenBeforePause: false,
            allowCompensationRetry: false,
            onManualPlayDetected: finalizeWebviewMediaPlay,
          });
          return;
        }
        webviewPendingInitialPauseRef.current = null;
        if (
          activeOpId !== null &&
          webviewPauseSettledAtRef.current > 0 &&
          Date.now() - webviewPauseSettledAtRef.current < WEBVIEW_POST_PAUSE_VERIFY_WINDOW_MS
        ) {
          const checkPromise = el.executeJavaScript?.(buildWebviewHasPlayingMediaScript());
          if (checkPromise) {
            void checkPromise
              .then((isPlaying) => {
                if (
                  activeWebviewPauseOpIdRef.current !== activeOpId ||
                  webviewDocEpochRef.current !== currentDocEpoch ||
                  !userPausedRef.current
                ) {
                  return;
                }
                if (Boolean(isPlaying)) {
                  activeWebviewPauseOpIdRef.current = null;
                  webviewPauseSettledAtRef.current = 0;
                  setUserPausedRef.current(false);
                  finalizeWebviewMediaPlay();
                }
              })
              .catch(() => {});
            return;
          }
        }
        activeWebviewPauseOpIdRef.current = null;
        webviewPauseSettledAtRef.current = 0;
        setUserPausedRef.current(false);
      }
      finalizeWebviewMediaPlay();
    };

    const handleMediaPaused = () => {
      if (!isWebPane) {
        isMediaActivelyPlayingRef.current = false;
        syncWatchTrackerRef.current();
      }
    };

    const handleEnterHtmlFullscreen = () => {
      inHtmlFullscreen = true;
      onWebviewHtmlFullscreenChangeRef.current(pane.slotIndex, true);
    };

    const handleLeaveHtmlFullscreen = () => {
      inHtmlFullscreen = false;
      onWebviewHtmlFullscreenChangeRef.current(pane.slotIndex, false);
    };

    const handleIpcMessage = (event: Event) => {
      if (isWebPane) return;
      const ipcEvent = event as CustomEvent & { channel?: string; args?: unknown[] };
      if (ipcEvent.channel === 'livehub:meta' && Array.isArray(ipcEvent.args) && ipcEvent.args[0]) {
        const meta = ipcEvent.args[0] as { title?: string; url?: string; hasVideo?: boolean };
        if (meta.url && meta.url !== liveGuestUrlRef.current) {
          handleLiveGuestUrlChange(meta.url, false);
        }
        const cleanMetaTitle = meta.title?.trim() || '';
        const isPlazaOrGenericFallback =
          (pane.platform === 'douyin' &&
            parsedTarget?.roomId !== 'home' &&
            /^(抖音直播广场|抖音直播|直播广场|抖音-记录美好生活)$/i.test(cleanMetaTitle)) ||
          (pane.platform === 'xiaohongshu' &&
            /^(小红书|小红书直播|小红书直播广场|小红书\s*-\s*你的生活指南)$/i.test(
              cleanMetaTitle
            ));
        if (cleanMetaTitle && !isPlazaOrGenericFallback) {
          liveGuestTitleRef.current = cleanMetaTitle;
          staleGuestTitleRef.current = null;
          syncWatchTrackerRef.current();
          onUpdateTitleRef.current(pane.slotIndex, cleanMetaTitle);
        }
        if (meta.hasVideo) {
          setIsLoading(false);
        }
      } else if (
        ipcEvent.channel === 'livehub:stream-options' &&
        Array.isArray(ipcEvent.args) &&
        ipcEvent.args[0]
      ) {
        const info = ipcEvent.args[0] as StreamOptionsInfo;
        const qualities = Array.isArray(info.qualities) ? info.qualities : [];
        const lines = Array.isArray(info.lines) ? info.lines : [];
        setStreamOptions({ qualities, lines });
        setProbing(false);
        if (qualities.length > 0 || lines.length > 0) {
          setPaneHint(null);
        }
      }
    };

    const handleWebviewFocus = () => {
      if (!isDockInteractiveSwitchRef.current) {
        onSelectPaneRef.current(pane.slotIndex);
      }
    };

    el.addEventListener('focus', handleWebviewFocus);
    el.addEventListener('did-start-loading', handleStartLoading);
    el.addEventListener('did-stop-loading', handleStopLoading);
    el.addEventListener('did-finish-load', handleFinishLoad);
    el.addEventListener('did-fail-load', handleFailLoad);
    el.addEventListener('dom-ready', handleDomReady);
    el.addEventListener('did-start-navigation', handleStartNavigation);
    el.addEventListener('did-navigate', handleNavigate);
    el.addEventListener('did-navigate-in-page', handleNavigateInPage);
    el.addEventListener('media-started-playing', handleMediaPlay);
    el.addEventListener('media-paused', handleMediaPaused);
    el.addEventListener('enter-html-full-screen', handleEnterHtmlFullscreen);
    el.addEventListener('leave-html-full-screen', handleLeaveHtmlFullscreen);
    el.addEventListener('ipc-message', handleIpcMessage);

    return () => {
      resetWebviewPauseTracking(true);
      pendingTimers.forEach((id) => window.clearTimeout(id));
      pendingTimers.clear();
      if (inHtmlFullscreen) {
        onWebviewHtmlFullscreenChangeRef.current(pane.slotIndex, false);
      }
      el.removeEventListener('focus', handleWebviewFocus);
      el.removeEventListener('did-start-loading', handleStartLoading);
      el.removeEventListener('did-stop-loading', handleStopLoading);
      el.removeEventListener('did-finish-load', handleFinishLoad);
      el.removeEventListener('did-fail-load', handleFailLoad);
      el.removeEventListener('dom-ready', handleDomReady);
      el.removeEventListener('did-start-navigation', handleStartNavigation);
      el.removeEventListener('did-navigate', handleNavigate);
      el.removeEventListener('did-navigate-in-page', handleNavigateInPage);
      el.removeEventListener('media-started-playing', handleMediaPlay);
      el.removeEventListener('media-paused', handleMediaPaused);
      el.removeEventListener('enter-html-full-screen', handleEnterHtmlFullscreen);
      el.removeEventListener('leave-html-full-screen', handleLeaveHtmlFullscreen);
      el.removeEventListener('ipc-message', handleIpcMessage);
    };
  }, [
    isCastSuspended,
    useDirectStream,
    isWebPane,
    pane.url,
    pane.slotIndex,
    webviewPreloadPath,
    mountReady,
    webUaMode,
    resetWebviewPauseTracking,
    runWebviewPauseCommand,
  ]);

  // Keep adaptive/manual zoom factor synced smoothly (debounced during auto-resize to prevent OOPIF thrashing)
  useEffect(() => {
    const el = webviewRef.current;
    if (!isWebPane || !el || !domReady) return;
    let currentActual: number | null = null;
    try {
      currentActual = el.getZoomFactor();
    } catch {
      currentActual = lastAppliedZoomRef.current;
    }
    if (
      currentActual !== null &&
      Math.abs(currentActual - effectiveWebZoom) < 0.005 &&
      lastAppliedZoomRef.current !== null &&
      Math.abs(lastAppliedZoomRef.current - effectiveWebZoom) < 0.005
    ) {
      return;
    }
    const apply = () => {
      try {
        el.setZoomFactor(effectiveWebZoom);
        lastAppliedZoomRef.current = effectiveWebZoom;
      } catch {
        // Ignore if guest is navigating
      }
    };
    if (webZoomSetting === 'auto') {
      const timer = window.setTimeout(apply, 95);
      return () => window.clearTimeout(timer);
    }
    apply();
  }, [isWebPane, effectiveWebZoom, webZoomSetting, domReady]);

  // Keep mute state synced after domReady
  useEffect(() => {
    const el = webviewRef.current;
    if (!el || !domReady) return;
    try {
      el.setAudioMuted(effectiveMuted);
    } catch {
      // Ignore if guest is navigating
    }
  }, [effectiveMuted, domReady]);

  // Sync global pause / play into webview media elements (live webview & free web panes)
  useEffect(() => {
    const el = webviewRef.current;
    if (useDirectStream || !pane.url || !el || !domReady) return;
    if (userPaused) {
      if (activeWebviewPauseOpIdRef.current !== null) return;
      const opId = ++webviewPauseOpSeqRef.current;
      const docEpoch = webviewDocEpochRef.current;
      const mediaSeenBeforePause = webviewMediaSeenInDocRef.current;
      activeWebviewPauseOpIdRef.current = opId;
      webviewPauseSettledAtRef.current = 0;
      webviewPendingInitialPauseRef.current = null;
      runWebviewPauseCommand(el, opId, docEpoch, {
        onlyPendingAutoplay: false,
        mediaSeenBeforePause,
        allowCompensationRetry: true,
        onManualPlayDetected: () => {
          if (!isWebPane) {
            isMediaActivelyPlayingRef.current = true;
            syncWatchTrackerRef.current();
          }
          try {
            el.setAudioMuted(effectiveMutedRef.current);
          } catch {
            // Ignore
          }
        },
      });
    } else if (activeWebviewPauseOpIdRef.current !== null) {
      const opId = activeWebviewPauseOpIdRef.current;
      activeWebviewPauseOpIdRef.current = null;
      webviewPauseInFlightOpIdRef.current = null;
      webviewPauseSettledAtRef.current = 0;
      webviewPendingInitialPauseRef.current = null;
      webviewMediaPlayDuringPauseRef.current = false;
      void el.executeJavaScript?.(buildWebviewResumeMediaScript(opId))?.catch(() => {});
    }
  }, [useDirectStream, isWebPane, pane.url, domReady, webviewDocEpoch, userPaused, runWebviewPauseCommand]);

  // Keep purification config synced after domReady (live webviews only)
  useEffect(() => {
    const el = webviewRef.current;
    if (isWebPane || !el || !domReady) return;
    try {
      const cfg: WebviewPurifyConfig = {
        mode: pane.mode,
        autoHighestQuality,
        hideGiftEffects,
        danmakuEnabled: localDanmakuOn,
      };
      el.send('livehub:config', cfg);
    } catch {
      // Ignore
    }
  }, [isWebPane, pane.mode, autoHighestQuality, hideGiftEffects, localDanmakuOn, domReady]);

  // Auto-reload webview when platform login status changes or manual refresh triggered
  const lastEpochPlatformRef = useRef<PlatformId | null>(webCookiePlatform);
  useEffect(() => {
    const activePlat = isWebPane ? webCookiePlatform : isLivePlatform(pane.platform) ? pane.platform : null;
    if (lastEpochPlatformRef.current !== activePlat) {
      // Switching to a different site in the address bar updates the baseline without spuriously reloading
      lastEpochPlatformRef.current = activePlat;
      lastEpochRef.current = effectivePlatformReloadEpoch;
      return;
    }
    if (effectivePlatformReloadEpoch === lastEpochRef.current) return;
    lastEpochRef.current = effectivePlatformReloadEpoch;
    const el = webviewRef.current;
    if (el && pane.url && domReady) {
      try {
        el.reload();
      } catch {
        // Ignore
      }
    }
  }, [effectivePlatformReloadEpoch, isWebPane, webCookiePlatform, pane.platform, pane.url, domReady]);

  const handleQuickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (quickResolving) return;
    const syncRes = parseLiveInput(quickInput);
    if (syncRes.ok) {
      const needsEnrich =
        (syncRes.platform === 'douyu' ||
          (syncRes.platform === 'xiaohongshu' && syncRes.roomId !== 'home')) &&
        typeof window.livehub?.resolveLiveInput === 'function';
      if (needsEnrich) {
        const reqId = ++quickResolveReqRef.current;
        setQuickResolving(true);
        setQuickError(
          syncRes.platform === 'douyu' ? '正在解析斗鱼真实房间号...' : '正在获取小红书直播间信息...'
        );
        try {
          const navGen = getPaneNavigationGeneration(pane.slotIndex);
          const resolved = await window.livehub.resolveLiveInput(quickInput);
          if (getPaneNavigationGeneration(pane.slotIndex) !== navGen || quickResolveReqRef.current !== reqId) return;
          if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
            setQuickError(null);
            setQuickPendingRoomId(null);
            setQuickInput('');
            onLoadUrlInPane(
              pane.slotIndex,
              resolved.url,
              resolved.suggestedName ||
                `${getChannelPlatformMeta(resolved.platform).shortName} ${resolved.roomId}`,
              null,
              resolved.platform
            );
            return;
          }
        } finally {
          if (quickResolveReqRef.current === reqId) setQuickResolving(false);
        }
      }
      setQuickError(null);
      setQuickPendingRoomId(null);
      setQuickInput('');
      onLoadUrlInPane(
        pane.slotIndex,
        syncRes.url,
        syncRes.suggestedName ||
          (syncRes.platform === 'web'
            ? formatWebUrlLabel(syncRes.url)
            : `${getChannelPlatformMeta(syncRes.platform).shortName} ${syncRes.roomId}`),
        null,
        syncRes.platform
      );
      return;
    }

    if (syncRes.needsShortResolve && window.livehub?.resolveLiveInput) {
      const reqId = ++quickResolveReqRef.current;
      setQuickResolving(true);
      setQuickError(syncRes.reason);
      try {
        const navGen = getPaneNavigationGeneration(pane.slotIndex);
        const resolved = await window.livehub.resolveLiveInput(quickInput);
        if (getPaneNavigationGeneration(pane.slotIndex) !== navGen || quickResolveReqRef.current !== reqId) return;
        if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
          setQuickError(null);
          setQuickPendingRoomId(null);
          setQuickInput('');
          onLoadUrlInPane(
            pane.slotIndex,
            resolved.url,
            resolved.suggestedName ||
              (resolved.platform === 'web'
                ? formatWebUrlLabel(resolved.url)
                : `${getChannelPlatformMeta(resolved.platform).shortName} ${resolved.roomId}`),
            null,
            resolved.platform
          );
          return;
        }
        if (resolved.needsPlatform && resolved.roomId) {
          setQuickPendingRoomId(resolved.roomId);
        }
        setQuickError(resolved.reason || '无法识别该链接');
      } finally {
        if (quickResolveReqRef.current === reqId) setQuickResolving(false);
      }
      return;
    }

    if (syncRes.needsPlatform && syncRes.roomId) {
      setQuickPendingRoomId(syncRes.roomId);
      setQuickError(syncRes.reason);
      return;
    }
    setQuickPendingRoomId(null);
    setQuickError(syncRes.reason);
  };

  const handleQuickPickPlatform = async (platform: PlatformId) => {
    if (!quickPendingRoomId || quickResolving) return;
    if (platform === 'xiaohongshu') {
      const check = parseLiveInput(quickPendingRoomId, 'xiaohongshu');
      if (!check.ok) {
        setQuickError(check.reason);
        return;
      }
    }
    if (
      (platform === 'douyu' || platform === 'xiaohongshu') &&
      typeof window.livehub?.resolveLiveInput === 'function'
    ) {
      const reqId = ++quickResolveReqRef.current;
      setQuickResolving(true);
      setQuickError(
        platform === 'douyu' ? '正在解析斗鱼真实房间号...' : '正在获取小红书直播间信息...'
      );
      try {
        const navGen = getPaneNavigationGeneration(pane.slotIndex);
        const resolved = await window.livehub.resolveLiveInput(quickPendingRoomId, platform);
        if (getPaneNavigationGeneration(pane.slotIndex) !== navGen || quickResolveReqRef.current !== reqId) return;
        if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
          setQuickError(null);
          setQuickPendingRoomId(null);
          setQuickInput('');
          onLoadUrlInPane(
            pane.slotIndex,
            resolved.url,
            resolved.suggestedName ||
              `${getChannelPlatformMeta(resolved.platform).shortName} ${resolved.roomId}`,
            null,
            resolved.platform
          );
          return;
        }
      } finally {
        if (quickResolveReqRef.current === reqId) setQuickResolving(false);
      }
    }
    const res = parseLiveInput(quickPendingRoomId, platform);
    if (res.ok) {
      setQuickError(null);
      setQuickPendingRoomId(null);
      setQuickInput('');
      onLoadUrlInPane(
        pane.slotIndex,
        res.url,
        `${getChannelPlatformMeta(res.platform).shortName} ${res.roomId}`,
        null,
        res.platform
      );
    } else {
      setQuickError(res.reason);
    }
  };

  const freeWebDetectedLiveRoom = useMemo(() => {
    if (!isWebPane || !webCurrentUrl) return null;
    const p = parseLiveInput(webCurrentUrl);
    if (p.ok && isLivePlatform(p.platform) && p.roomId !== 'home') {
      return { platform: p.platform, roomId: p.roomId, url: p.url };
    }
    return null;
  }, [isWebPane, webCurrentUrl]);

  const isPlazaPane = parsedTarget?.roomId === 'home';
  const activeNavigatedGuestRoom =
    !isWebPane &&
    !useDirectStream &&
    guestLiveRoom &&
    (isPlazaPane || guestLiveRoom.roomId !== parsedTarget?.roomId)
      ? guestLiveRoom
      : null;

  const handleBookmarkNavigatedRoom = async () => {
    if (!activeNavigatedGuestRoom || !onBookmarkFromPane || bookmarkingRoom) return;
    const targetSnap = activeNavigatedGuestRoom;
    const getGuestUrl = () => {
      try {
        return webviewRef.current?.getURL() ?? '';
      } catch {
        return '';
      }
    };
    const guestUrl = getGuestUrl();
    if (!matchesWebviewBookmarkTarget(guestUrl, targetSnap)) return;
    const initialBinding = paneBindingRef.current;
    const slotIndex = initialBinding.slotIndex;
    const slotGeneration = getPaneNavigationGeneration(slotIndex);
    const guestGeneration = guestNavigationRef.current;
    const isSameNavigation = () => guestNavigationRef.current === guestGeneration &&
      getPaneNavigationGeneration(slotIndex) === slotGeneration;
    const canBind = () => paneBindingRef.current === initialBinding && isSameNavigation() && getGuestUrl() === guestUrl;
    const titleSnap = liveGuestTitleRef.current;
    setBookmarkingRoom(true);
    try {
      let hostId: string | undefined;
      let suggestedName: string | undefined;
      let finalUrl = targetSnap.url;
      if (typeof window.livehub?.resolveLiveInput === 'function') {
        const resolved = await window.livehub
          .resolveLiveInput(targetSnap.url, targetSnap.platform)
          .catch(() => null);
        if (resolved?.ok && resolved.url) {
          finalUrl = resolved.url;
          hostId = resolved.hostId;
          suggestedName = resolved.suggestedName;
        }
      }
      if (!canBind()) return;
      const cleanGuestTitle = titleSnap
        .replace(/的小红书直播间$|的抖音直播间$|\s*-\s*小红书$/g, '')
        .trim();
      const meta = getChannelPlatformMeta(targetSnap.platform);
      const displayName =
        suggestedName ||
        cleanGuestTitle ||
        `${meta.shortName} ${targetSnap.roomId}`;
      const existingIds = new Set(channelOptions.map((c) => c.id));
      const newCh: Channel = {
        id: createUniqueChannelId(
          targetSnap.platform,
          targetSnap.roomId,
          existingIds
        ),
        platform: targetSnap.platform,
        roomId: targetSnap.roomId,
        ...(hostId ? { hostId } : {}),
        name: displayName,
        group: '综合',
        url: finalUrl,
        pinned: false,
        remarkLocked: false,
        groupLocked: false,
        createdAt: Date.now(),
      };
      const result = await onBookmarkFromPane(newCh, slotIndex, canBind);
      if (isSameNavigation()) {
        showTempHint(result.ok
          ? result.persisted === false ? `已添加「${displayName}」，正在重试保存` : `已收藏「${displayName}」`
          : result.error || '收藏失败，请重试');
      }
    } finally {
      setBookmarkingRoom(false);
    }
  };

  const handleReload = () => {
    resetWebviewPauseTracking(true);
    setUserPaused(false);
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      recentFailTimestampsRef.current = [];
      triedLinesRef.current = new Set();
      stableLineIdRef.current = null;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      fallbackQualityIdRef.current = null;
      setFallbackResetSeq((s) => s + 1);
      setDirectPlayError(null);
      setDirectReloadTick((n) => n + 1);
      return;
    }
    const el = webviewRef.current;
    if (el) {
      const retryUrl = isWebPane ? webLoadError?.url || webCurrentUrl || pane.url : null;
      setWebLoadError(null);
      try {
        if (isWebPane && retryUrl && (!domReady || webLoadError)) {
          void el.loadURL(retryUrl).catch(() => {});
        } else {
          el.reload();
        }
      } catch {
        if (retryUrl) {
          try {
            void el.loadURL(retryUrl).catch(() => {});
          } catch {
            // Ignore
          }
        }
      }
    }
  };

  const trySwitchFallbackLine = (customReason?: string): boolean => {
    const lines = streamOptions.lines;
    if (!lines || lines.length <= 1) return false;
    const currentId =
      lines.find((l) => l.active)?.id || directLineId || stableLineIdRef.current || lines[0]?.id;
    const currentIdx = Math.max(
      0,
      lines.findIndex((l) => l.id === currentId)
    );
    if (currentId) triedLinesRef.current.add(currentId);

    // Search circularly from currentIdx + 1 for the next untried line
    let nextLine = null;
    for (let offset = 1; offset < lines.length; offset++) {
      const candidate = lines[(currentIdx + offset) % lines.length];
      if (candidate && !triedLinesRef.current.has(candidate.id)) {
        nextLine = candidate;
        break;
      }
    }

    // If all lines were already tried in this session, wrap around circularly to the next line
    // so line failover never gets permanently stuck on long watching sessions
    if (!nextLine) {
      triedLinesRef.current = new Set(currentId ? [currentId] : []);
      nextLine = lines[(currentIdx + 1) % lines.length] || null;
    }
    if (!nextLine || nextLine.id === currentId) return false;

    triedLinesRef.current.add(nextLine.id);
    stableLineIdRef.current = null;
    playingSinceRef.current = null;
    recentFailTimestampsRef.current = [];
    silentReconnectRef.current = true;
    showTempHint(`${customReason || '当前线路不稳定'}，已自动切换至「${nextLine.label}」...`, 3200);
    if (directLineId === nextLine.id) {
      setDirectReloadTick((n) => n + 1);
    } else {
      onUpdatePanePrefs(pane.slotIndex, { preferredLineId: nextLine.id });
    }
    return true;
  };

  const handleProbeStreamOptions = async () => {
    if (useDirectStream) {
      setDirectReloadTick((n) => n + 1);
      return;
    }
    const el = webviewRef.current;
    if (!el || !domReady) {
      showTempHint('页面加载中，请稍候再试');
      return;
    }
    setProbing(true);
    try {
      const rect = el.getBoundingClientRect();
      await window.livehub.wakeWebview(el.getWebContentsId(), rect.width, rect.height);
      await new Promise((r) => window.setTimeout(r, 150));
      el.send('livehub:probe-options');
    } catch {
      // Ignore
    }
    window.setTimeout(() => {
      setProbing(false);
      setStreamOptions((cur) => {
        if (cur.qualities.length === 0 && cur.lines.length === 0) {
          showTempHint('未探测到菜单（未开播或请切「网页」调）');
        }
        return cur;
      });
    }, 1100);
  };

  const handleSelectQuality = (labelOrId: string) => {
    const chosen = streamOptions.qualities.find((q) => q.id === labelOrId);
    if (chosen?.locked && !isPlatformLoggedIn && isLivePlatform(pane.platform)) {
      showTempHint(`「${chosen.label}」需登录${platformMeta?.shortName || ''}账号后解锁，正在打开登录...`);
      onLoginPlatform(pane.platform);
      return;
    }
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      triedLinesRef.current = new Set();
      stableLineIdRef.current = null;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      fallbackQualityIdRef.current = null;
      setFallbackResetSeq((s) => s + 1);
      if (!labelOrId) {
        pendingQualityRef.current = null;
        onUpdatePanePrefs(pane.slotIndex, { preferredQualityId: undefined });
        return;
      }
      pendingQualityRef.current = chosen
        ? { id: chosen.id, label: chosen.label }
        : { id: labelOrId, label: labelOrId };
      onUpdatePanePrefs(pane.slotIndex, { preferredQualityId: labelOrId });
      if (directQualityId === labelOrId) {
        setDirectReloadTick((n) => n + 1);
      }
      setStreamOptions((prev) => ({
        ...prev,
        qualities: prev.qualities.map((q) => ({ ...q, active: q.id === labelOrId })),
      }));
      return;
    }
    const el = webviewRef.current;
    if (!el || !domReady) return;
    setStreamOptions((prev) => ({
      ...prev,
      qualities: prev.qualities.map((q) => ({ ...q, active: q.id === labelOrId })),
    }));
    try {
      el.send('livehub:select-quality', labelOrId);
    } catch {
      // Ignore
    }
  };

  const handleSelectLine = (labelOrId: string) => {
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      triedLinesRef.current = new Set([labelOrId]);
      stableLineIdRef.current = labelOrId;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      onUpdatePanePrefs(pane.slotIndex, { preferredLineId: labelOrId });
      setStreamOptions((prev) => ({
        ...prev,
        lines: prev.lines.map((l) => ({ ...l, active: l.id === labelOrId })),
      }));
      return;
    }
    const el = webviewRef.current;
    if (!el || !domReady) return;
    setStreamOptions((prev) => ({
      ...prev,
      lines: prev.lines.map((l) => ({ ...l, active: l.id === labelOrId })),
    }));
    try {
      el.send('livehub:select-line', labelOrId);
    } catch {
      // Ignore
    }
  };

  const activeQualityValue =
    streamOptions.qualities.find((q) => q.active)?.id ??
    streamOptions.qualities[0]?.id ??
    '';
  const activeLineValue =
    streamOptions.lines.find((l) => l.active)?.id ??
    streamOptions.lines[0]?.id ??
    '';

  const handleWebAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = webAddressInput.trim();
    if (!raw) return;
    const normalized =
      normalizeWebUrl(raw) ?? `https://www.baidu.com/s?wd=${encodeURIComponent(raw)}`;
    setWebCurrentUrl(normalized);
    setWebAddressInput(normalized);
    const el = webviewRef.current;
    if (el && domReady) {
      try {
        void el.loadURL(normalized).catch(() => {});
      } catch {
        // Fallback to reloading slot url
        onLoadUrlInPane(pane.slotIndex, normalized, undefined, pane.channelId, 'web');
      }
    } else {
      onLoadUrlInPane(pane.slotIndex, normalized, undefined, pane.channelId, 'web');
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  };

  const handleWebGoBack = () => {
    const el = webviewRef.current;
    if (el && domReady && el.canGoBack?.()) {
      try {
        el.goBack();
      } catch {
        // Ignore
      }
    }
  };

  const handleWebGoForward = () => {
    const el = webviewRef.current;
    if (el && domReady && el.canGoForward?.()) {
      try {
        el.goForward();
      } catch {
        // Ignore
      }
    }
  };

  const compactWebBar = paneWidth === 0 || paneWidth < 820;
  const ultraCompactWebBar = paneWidth === 0 || paneWidth < 600;
  const microCompactWebBar = paneWidth > 0 && paneWidth < 420;
  const nanoCompactWebBar = paneWidth > 0 && paneWidth < 290;
  const tinyCompactWebBar = paneWidth > 0 && paneWidth < 260;
  const compactStageWebBar = isDockInteractiveSwitch && (paneWidth === 0 || paneWidth < 380);

  const handleStepWebZoom = (delta: number) => {
    const next = Math.max(0.35, Math.min(1.5, Math.round((effectiveWebZoom + delta) * 20) / 20));
    onUpdatePanePrefs(pane.slotIndex, { webZoom: next });
  };

  const handleResetOrCycleWebZoom = () => {
    if (ultraCompactWebBar) {
      // Compact mode (step buttons hidden): cycle auto -> 50% -> 75% -> 100% -> auto
      if (webZoomSetting === 'auto') {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 0.5 });
      } else if (webZoomSetting < 0.72) {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 0.75 });
      } else if (webZoomSetting < 0.98) {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 1 });
      } else {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 'auto' });
      }
      return;
    }
    onUpdatePanePrefs(pane.slotIndex, { webZoom: webZoomSetting === 'auto' ? 1 : 'auto' });
  };

  const handleToggleWebUaMode = () => {
    const nextMode: WebUserAgentMode = webUaMode === 'desktop' ? 'mobile' : 'desktop';
    const currentHref = webCurrentUrl || pane.url || '';
    const adaptedHref = adaptUrlForUaMode(currentHref, nextMode, pane.url);
    if (adaptedHref && pane.url) {
      setWebUaResume({ baseUrl: pane.url, targetUrl: adaptedHref });
      setWebCurrentUrl(adaptedHref);
      setWebAddressInput(adaptedHref);
    }
    lastAppliedZoomRef.current = null;
    lastWebTargetKeyRef.current = pane.url ? `web:${pane.slotIndex}:${pane.url}:${nextMode}` : null;
    resetWebviewPauseTracking(true);
    setDomReady(false);
    setIsLoading(true);
    onUpdatePanePrefs(pane.slotIndex, {
      webUserAgentMode: nextMode,
      webZoom: 'auto',
    });
  };

  const handleOpenWebExternal = () => {
    const target = webCurrentUrl || pane.url;
    if (target && typeof window.livehub?.openExternalUrl === 'function') {
      void window.livehub.openExternalUrl(target);
    }
  };

  const resolvedWebSrc =
    pane.url && webUaResume && webUaResume.baseUrl === pane.url
      ? webUaResume.targetUrl
      : pane.url || '';

  const liveSnapshotStateRef = useRef({
    paneUrl: pane.url,
    isWebPane,
    useDirectStream,
    isCastSuspended,
    webCurrentUrl,
    resolvedWebSrc,
  });
  liveSnapshotStateRef.current = {
    paneUrl: pane.url,
    isWebPane,
    useDirectStream,
    isCastSuspended,
    webCurrentUrl,
    resolvedWebSrc,
  };

  useEffect(() => {
    if (!registerPaneLiveSnapshotReader) return;
    const reader = (): LivePaneUrlSnapshot | null => {
      const state = liveSnapshotStateRef.current;
      if (!state.paneUrl || state.useDirectStream || state.isCastSuspended) return null;
      let guestUrl: string | null = null;
      let guestTitle: string | null = null;
      const el = webviewRef.current;
      if (el) {
        try {
          guestUrl = sanitizeLiveWebviewUrl(el.getURL?.());
        } catch {
          guestUrl = null;
        }
        try {
          const rawTitle = typeof el.getTitle === 'function' ? el.getTitle() : '';
          if (typeof rawTitle === 'string') {
            const trimmedTitle = rawTitle.trim();
            if (trimmedTitle && trimmedTitle.toLowerCase() !== 'about:blank') {
              guestTitle = trimmedTitle;
            }
          }
        } catch {
          guestTitle = null;
        }
      }
      if (state.isWebPane) {
        const url =
          guestUrl ??
          sanitizeLiveWebviewUrl(state.webCurrentUrl) ??
          sanitizeLiveWebviewUrl(state.resolvedWebSrc);
        if (!url) return null;
        return { url, title: guestTitle };
      }
      const fallbackUrl = sanitizeLiveWebviewUrl(liveGuestUrlRef.current);
      const url = guestUrl ?? fallbackUrl;
      if (!url) return null;
      const normUrl = normalizeWebDedupUrl(url);
      const trackedTitle =
        fallbackUrl && normUrl && normUrl === normalizeWebDedupUrl(fallbackUrl)
          ? liveGuestTitleRef.current.trim() || null
          : null;
      const staleGuestTitle = staleGuestTitleRef.current;
      const safeGuestTitle =
        !trackedTitle &&
        guestTitle &&
        normUrl &&
        staleGuestTitle &&
        staleGuestTitle.normUrl === normUrl &&
        guestTitle === staleGuestTitle.title
          ? null
          : guestTitle;
      return {
        url,
        title: trackedTitle ?? safeGuestTitle,
      };
    };
    return registerPaneLiveSnapshotReader(pane.slotIndex, reader);
  }, [pane.slotIndex, registerPaneLiveSnapshotReader]);

  const livePlatformForAuth: PlatformId | null = isLivePlatform(pane.platform)
    ? pane.platform
    : webCookiePlatform;

  const displayNumber = (visualIndex ?? pane.slotIndex) + 1;
  const shortcutSuffix = displayNumber >= 1 && displayNumber <= 9 ? `（快捷键 ${displayNumber}）` : '';

  const handleMakeMain = () => {
    if (stageRole === 'dock') onPromoteStageMain?.(pane.slotIndex);
    else onSwapPanes(pane.slotIndex, visualFirstSlot);
  };
  const showMakeMain =
    !isCustomLayout &&
    (isDockInteractiveSwitch || (!stageRole && (visualIndex ?? pane.slotIndex) > 0 && !isMaximized));
  const mergedWrapperStyle: CSSProperties | undefined =
    compactDock && stageDockColumn
      ? { ...paneStyle, gridColumn: stageDockColumn }
      : paneStyle;
  const handleCloseButton = () => {
    if (canRemovePane && onRemovePane) onRemovePane(pane.slotIndex);
    else onClearPane(pane.slotIndex);
  };
  const closeButtonTitle = canRemovePane ? (removePaneTitle || '关闭并移除此分屏') : '关闭此画面';
  const hasInteractiveStatus = isCastSuspended || (!isLoading && (
    (useDirectStream && (!directStream?.ok || Boolean(directPlayError))) ||
    (isWebPane && Boolean(webLoadError))
  ));
  const stageDockSwitchOverlay = isDockInteractiveSwitch && !hasInteractiveStatus && (
    <div
      className="stage-dock-switch-overlay"
      role="button"
      tabIndex={0}
      aria-label={`将 ${pane.title} 切为主屏`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onPromoteStageMain?.(pane.slotIndex);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) onPromoteStageMain?.(pane.slotIndex);
      }}
    >
      <span className="stage-dock-pill" aria-hidden="true"><ArrowUpLeft size={13} /> 切为主屏</span>
      <span className="stage-dock-caption" aria-hidden="true">
        {platformMeta && (
          <span className="platform-badge" style={{ color: platformMeta.color, background: platformMeta.bgTint }}>
            {platformMeta.shortName}
          </span>
        )}
        <span className="stage-dock-title">{pane.title}</span>
        <span className="stage-dock-audio" title={effectiveMuted ? '已静音' : '声音已开启'}>
          {effectiveMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </span>
      </span>
    </div>
  );

  const hasDirectMiniVideo = Boolean(
    pane.url && useDirectStream && directStream?.ok && !directPlayError && !isCastSuspended
  );

  return (
    <div
      ref={paneWrapperRef}
      data-pane-slot={pane.slotIndex}
      data-custom-leaf-id={customLeafId}
      className={`pane-wrapper ${isActive ? 'active-pane' : ''} ${!pane.url ? 'empty' : ''} ${
        isWebPane ? 'is-web-pane' : ''
      } ${isFocusFlash ? 'is-focus-flash' : ''} ${isMaximized ? 'is-maximized' : ''} ${
        isHiddenByMaximize ? 'is-hidden-by-max' : ''
      } ${isMiniTarget ? 'is-mini-target' : ''} ${
        isHiddenByMini ? 'is-hidden-by-mini' : ''
      } ${isPlayerFullscreen ? 'is-player-fullscreen' : ''} ${stageRole ? `is-stage-${stageRole}` : ''} ${
        windowedPointerIdleEnabled ? 'has-pointer-idle' : ''
      } ${windowedPointerIdleEnabled && pointerIdle.isIdle ? 'is-pointer-idle' : ''}`}
      style={mergedWrapperStyle}
      onMouseDown={() => onSelectPane(pane.slotIndex)}
      onMouseEnter={pointerIdle.handlers.onMouseEnter}
      onMouseLeave={pointerIdle.handlers.onMouseLeave}
      onMouseMove={pointerIdle.handlers.onMouseMove}
      onPointerDownCapture={pointerIdle.handlers.onPointerDownCapture}
      onWheelCapture={pointerIdle.handlers.onWheelCapture}
      onFocusCapture={pointerIdle.handlers.onFocusCapture}
      onBlurCapture={pointerIdle.handlers.onBlurCapture}
      onKeyDownCapture={pointerIdle.handlers.onKeyDownCapture}
    >
      {isMiniTarget && !hasDirectMiniVideo && onExitMiniMode && onToggleMiniAlwaysOnTop && (
        <MiniWindowControls
          variant="web"
          width={paneWidth || (typeof window !== 'undefined' ? window.innerWidth : 480)}
          title={pane.title}
          platform={pane.platform}
          alwaysOnTop={miniAlwaysOnTop}
          muted={effectiveMuted}
          switchablePanes={miniSwitchablePanes}
          currentSlotIndex={pane.slotIndex}
          onExitMiniMode={onExitMiniMode}
          onToggleAlwaysOnTop={onToggleMiniAlwaysOnTop}
          onToggleMute={() => (onMiniToggleMute ? onMiniToggleMute() : onToggleMute(pane.slotIndex))}
          onReload={handleReload}
          onSwitchSlot={onSwitchMiniSlot}
        />
      )}
      {isWebPane ? (
        <div
          className={`pane-toolbar web-docked-bar ${compactWebBar ? 'is-compact' : ''} ${
            ultraCompactWebBar ? 'is-ultra-compact' : ''
          } ${microCompactWebBar ? 'is-micro-compact' : ''} ${
            nanoCompactWebBar ? 'is-nano-compact' : ''
          } ${tinyCompactWebBar ? 'is-tiny-compact' : ''}`}
          onMouseDown={isDockInteractiveSwitch ? (e) => e.stopPropagation() : undefined}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="web-bar-left">
            <div
              className="pane-drag-handle web-drag-handle"
              draggable={!isMaximized && !isPlayerFullscreen}
              onDragStart={(e) => {
                if (isMaximized || isPlayerFullscreen) return;
                e.dataTransfer.setData('application/x-livehub-pane', String(pane.slotIndex));
                e.dataTransfer.effectAllowed = 'move';
                onPaneDragStart?.(pane.slotIndex);
              }}
              onDragEnd={() => onPaneDragEnd?.()}
              onDoubleClick={(e) => {
                if (!canMaximize) return;
                e.stopPropagation();
                onToggleMaximize(pane.slotIndex);
              }}
              title={
                canMaximize
                  ? '拖拽与其他分屏互换位置，双击临时放大/还原'
                  : '拖拽与其他分屏互换位置'
              }
            >
              <GripVertical size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              {!ultraCompactWebBar && platformMeta && (
                <span
                  className="platform-badge"
                  style={{ color: platformMeta.color, background: platformMeta.bgTint }}
                >
                  {platformMeta.shortName}
                </span>
              )}
            </div>

            {!tinyCompactWebBar && (!nanoCompactWebBar || webCanGoBack) && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleWebGoBack}
                disabled={!webCanGoBack}
                title="后退"
              >
                <ArrowLeft size={12} />
              </button>
            )}
            {!microCompactWebBar && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleWebGoForward}
                disabled={!webCanGoForward}
                title="前进"
              >
                <ArrowRight size={12} />
              </button>
            )}
            <button
              className="pane-btn web-icon-btn"
              onClick={handleReload}
              title="刷新网页 (R)"
            >
              <RefreshCw size={12} className={isLoading ? 'spin-icon' : ''} />
            </button>
          </div>

          <form className="web-address-form" onSubmit={handleWebAddressSubmit}>
            <Globe size={12} className="web-address-icon" />
            <input
              className="web-url-input"
              value={webAddressFocused ? webAddressInput : formatWebUrlLabel(webCurrentUrl || pane.url || '')}
              onFocus={(e) => {
                setWebAddressFocused(true);
                setWebAddressInput(webCurrentUrl || pane.url || '');
                window.setTimeout(() => e.target.select(), 0);
              }}
              onBlur={() => {
                setWebAddressFocused(false);
                setWebAddressInput(webCurrentUrl || pane.url || '');
              }}
              onChange={(e) => setWebAddressInput(e.target.value)}
              placeholder="输入网址或关键词回车跳转..."
              title={webCurrentUrl || pane.url || ''}
            />
          </form>

          <div className="web-bar-right">
            {livePlatformForAuth && !effectivePlatformLoggedIn && !nanoCompactWebBar && (
              <button
                className={`pane-btn login-hint ${compactWebBar ? 'web-icon-btn' : ''}`}
                onClick={() => onLoginPlatform(livePlatformForAuth)}
                title={`点击登录${PLATFORMS[livePlatformForAuth].name}，Cookie 将自动同步至此网页`}
              >
                <KeyRound size={12} />
                {!compactWebBar && <span>登录同步</span>}
              </button>
            )}

            {!compactStageWebBar && !nanoCompactWebBar && (
              <div className="web-zoom-group">
                {!ultraCompactWebBar && (
                  <button
                    className="pane-btn web-icon-btn"
                    onClick={() => handleStepWebZoom(-0.1)}
                    disabled={effectiveWebZoom <= 0.35}
                    title="缩小网页显示比例"
                  >
                    <ZoomOut size={12} />
                  </button>
                )}
                <button
                  className={`pane-btn web-zoom-pill ${webZoomSetting === 'auto' ? 'is-auto' : ''}`}
                  onClick={handleResetOrCycleWebZoom}
                  title={
                    ultraCompactWebBar
                      ? webZoomSetting === 'auto'
                        ? `当前宽度自适应 (${Math.round(effectiveWebZoom * 100)}%)，点击循环切换 50% / 75% / 100% / 自适应`
                        : `当前手动缩放 ${Math.round(effectiveWebZoom * 100)}%，点击循环切换或恢复自适应`
                      : webZoomSetting === 'auto'
                        ? `当前已开启宽度自适应缩放 (${Math.round(effectiveWebZoom * 100)}%)，点击切换 100%`
                        : `当前手动缩放 ${Math.round(effectiveWebZoom * 100)}%，点击恢复宽度自适应`
                  }
                >
                  <span>
                    {webZoomSetting === 'auto'
                      ? `${ultraCompactWebBar ? '' : '适配 '}${Math.round(effectiveWebZoom * 100)}%`
                      : `${Math.round(effectiveWebZoom * 100)}%`}
                  </span>
                </button>
                {!ultraCompactWebBar && (
                  <button
                    className="pane-btn web-icon-btn"
                    onClick={() => handleStepWebZoom(0.1)}
                    disabled={effectiveWebZoom >= 1.5}
                    title="放大网页显示比例"
                  >
                    <ZoomIn size={12} />
                  </button>
                )}
              </div>
            )}

            {freeWebDetectedLiveRoom && !compactStageWebBar && !tinyCompactWebBar && (
              <button
                className="pane-btn direct-badge"
                onClick={() =>
                  onLoadUrlInPane(
                    pane.slotIndex,
                    freeWebDetectedLiveRoom.url,
                    undefined,
                    null,
                    freeWebDetectedLiveRoom.platform,
                    'pure'
                  )
                }
                title="检测到当前页面为直播间，点击一键切换为纯净无广告直连拉流"
              >
                <Zap size={11} />
                {!microCompactWebBar && <span>切直连</span>}
              </button>
            )}

            {!compactStageWebBar && !nanoCompactWebBar && (
              <button
                className={`pane-btn ${compactWebBar ? 'web-icon-btn' : ''} ${
                  webUaMode === 'mobile' ? 'web-ua-mobile' : ''
                }`}
                onClick={handleToggleWebUaMode}
                title={
                  webUaMode === 'mobile'
                    ? '当前：手机版排版（适合窄屏刷B站/微博），点击切回桌面版'
                    : '当前：桌面版排版，点击切换手机版以适配窄屏'
                }
              >
                {webUaMode === 'mobile' ? <Smartphone size={12} /> : <Monitor size={12} />}
                {!compactWebBar && <span>{webUaMode === 'mobile' ? '手机' : '桌面'}</span>}
              </button>
            )}

            {(!microCompactWebBar || isDockInteractiveSwitch) && !tinyCompactWebBar && (
              <button
                className={`pane-btn ${compactWebBar ? 'web-icon-btn' : ''} ${
                  isSolo ? 'solo-active' : ''
                }`}
                onClick={() => onToggleSolo(pane.slotIndex)}
                title={isSolo ? '取消独听' : `独听此网页${shortcutSuffix}`}
              >
                <Headphones size={12} />
                {!compactWebBar && <span>{isSolo ? '独听中' : '独听'}</span>}
              </button>
            )}

            <button
              className={`pane-btn web-icon-btn ${effectiveMuted ? 'muted-active' : ''}`}
              onClick={() => onToggleMute(pane.slotIndex)}
              title={effectiveMuted ? '取消静音 (M)' : '静音此网页 (M)'}
            >
              {effectiveMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
            </button>

            {onEnterMiniMode && !isMiniTarget && !nanoCompactWebBar && (
              <button
                className="pane-btn web-icon-btn"
                onClick={() => onEnterMiniMode(pane.slotIndex)}
                title="小窗播放 (P)"
                aria-label="小窗播放"
              >
                <PictureInPicture2 size={12} />
              </button>
            )}

            {canMaximize && !nanoCompactWebBar && (
              <button
                className={`pane-btn web-icon-btn ${isMaximized ? 'solo-active' : ''}`}
                onClick={() => onToggleMaximize(pane.slotIndex)}
                title={isMaximized ? '还原分屏布局 (Esc)' : '临时单屏放大'}
              >
                {isMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            )}

            {showMakeMain && !tinyCompactWebBar && (isDockInteractiveSwitch || !ultraCompactWebBar) && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleMakeMain}
                title={isDockInteractiveSwitch ? '切为主屏' : '切为主屏（与 1 号画面互换）'}
              >
                <ArrowUpLeft size={12} />
              </button>
            )}

            {!ultraCompactWebBar && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleOpenWebExternal}
                title="在系统默认浏览器中打开当前网址"
              >
                <ExternalLink size={12} />
              </button>
            )}

            <button
              className="pane-btn web-icon-btn"
              onClick={handleCloseButton}
              title={closeButtonTitle}
              aria-label={closeButtonTitle}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      ) : (
        <div
          className={`pane-toolbar ${isSolo || isMaximized ? 'pinned-bar' : ''}`}
          onMouseDown={isDockInteractiveSwitch ? (e) => e.stopPropagation() : undefined}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pane-toolbar-left">
            <div
              className="pane-drag-handle"
              draggable={!isMaximized && !isPlayerFullscreen}
              onDragStart={(e) => {
                if (isMaximized || isPlayerFullscreen) return;
                e.dataTransfer.setData('application/x-livehub-pane', String(pane.slotIndex));
                e.dataTransfer.effectAllowed = 'move';
                pointerIdle.setDragLocked(true);
                onPaneDragStart?.(pane.slotIndex);
              }}
              onDragEnd={() => {
                pointerIdle.setDragLocked(false);
                onPaneDragEnd?.();
              }}
              onDoubleClick={(e) => {
                if (!canMaximize) return;
                e.stopPropagation();
                onToggleMaximize(pane.slotIndex);
              }}
              title={
                canMaximize
                  ? '拖拽互换位置，双击标题栏临时放大/还原分屏'
                  : '拖拽与其他分屏互换位置'
              }
            >
              <GripVertical size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              {platformMeta && (
                <span
                  className="platform-badge"
                  style={{ color: platformMeta.color, background: platformMeta.bgTint }}
                >
                  {platformMeta.shortName}
                </span>
              )}
              <span className="pane-title">
                {pane.url ? pane.title : `画面 ${displayNumber}（空闲）`}
              </span>
              {isCastTarget && (
                <button
                  type="button"
                  className="pane-cast-pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCastModal?.();
                  }}
                  title="该画面已绑定电视大屏投屏，点击管理"
                >
                  <Tv size={11} />
                  <span>{isCastSuspended ? '大屏省流' : 'TV 投屏'}</span>
                </button>
              )}
            </div>
          </div>

          <div className="pane-toolbar-right">
            {channelOptions.length > 0 && (
              <select
                className="pane-btn pane-channel-select"
                value={pane.channelId ?? ''}
                onPointerDown={(e) => {
                  e.currentTarget.dataset.blurOnChange = '1';
                }}
                onChange={(e) => {
                  if (e.target.value) {
                    onSelectChannelId(pane.slotIndex, e.target.value);
                  }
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
                title="快速切换收藏主播或网页"
              >
                <option value="" disabled>
                  切换收藏
                </option>
                {channelOptions.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    [{getChannelPlatformMeta(ch.platform).shortName}] {ch.name}
                  </option>
                ))}
              </select>
            )}

            {pane.url && (
              <>
                {livePlatformForAuth && !isPlatformLoggedIn && (
                  <button
                    className="pane-btn login-hint"
                    onClick={() => onLoginPlatform(livePlatformForAuth)}
                    title={
                      livePlatformForAuth === 'xiaohongshu'
                        ? '当前未登录小红书，点击登录可同步直播广场关注列表与网页评论互动'
                        : `当前未登录${PLATFORMS[livePlatformForAuth].name}，点击扫码登录解锁蓝光/原画高画质`
                    }
                  >
                    <KeyRound size={12} />
                    <span>
                      {livePlatformForAuth === 'xiaohongshu' ? '登录看关注' : '登录解锁蓝光'}
                    </span>
                  </button>
                )}

                {roomDelayKey && requestedDelayKey && (
                  <div
                    className="pane-delay-control"
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget)) setDelayEditorRoom(null);
                    }}
                  >
                    <button
                      ref={delayButtonRef}
                      type="button"
                      className="pane-btn"
                      aria-expanded={delayEditorRoom === requestedDelayKey}
                      aria-keyshortcuts="D"
                      aria-label={`延迟 ${playbackDelaySeconds} 秒`}
                      title={`播放延迟 ${playbackDelaySeconds} 秒（D）`}
                      onClick={() => setDelayEditorRoom((current) => current === requestedDelayKey ? null : requestedDelayKey)}
                    >
                      <Clock3 size={12} />
                      <span>延迟 {playbackDelaySeconds} 秒</span>
                    </button>
                    {delayEditorRoom === requestedDelayKey && (
                      <form
                        className="pane-delay-editor"
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            delayButtonRef.current?.focus();
                            setDelayEditorRoom(null);
                          }
                        }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const value = new FormData(e.currentTarget).get('seconds');
                          if (typeof value === 'string' && value !== '') {
                            onChangeRoomPlaybackDelay({
                              roomKey: roomDelayKey,
                              seconds: Number(value),
                              aliasKey: delayAliasKey,
                            });
                          }
                          delayButtonRef.current?.focus();
                          setDelayEditorRoom(null);
                        }}
                      >
                        <label>
                          额外延迟（秒）
                          <input
                            name="seconds"
                            type="number"
                            inputMode="numeric"
                            min={0}
                            max={MAX_ROOM_PLAYBACK_DELAY_SECONDS}
                            step={1}
                            required
                            autoFocus
                            defaultValue={playbackDelaySeconds}
                            onFocus={(e) => e.currentTarget.select()}
                          />
                        </label>
                        <button type="submit" className="pane-btn">确定</button>
                      </form>
                    )}
                  </div>
                )}

                {streamOptions.qualities.length > 0 ? (
                  <select
                    className="pane-btn pane-select"
                    value={useDirectStream && !directQualityId ? '' : activeQualityValue}
                    onPointerDown={(e) => {
                      e.currentTarget.dataset.blurOnChange = '1';
                    }}
                    onChange={(e) => {
                      handleSelectQuality(e.target.value);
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
                    title="切换直播画质（原画 / 蓝光 / 超清 / 高清）"
                  >
                    {useDirectStream && (
                      <option value="">{directQualityId ? '恢复自动画质' :
                        `自动 · ${streamOptions.qualities.find(q => q.active)?.label ?? '跟随画面偏好'}`}</option>
                    )}
                    {streamOptions.qualities.map((q) => (
                      <option key={q.id} value={q.id}>
                        画质: {q.label}{q.locked ? ' (需登录)' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <button
                    className="pane-btn"
                    onClick={() => void handleProbeStreamOptions()}
                    title="探测当前播放器画质与线路选项"
                  >
                    <SlidersHorizontal size={12} />
                    <span>{probing ? '探测中...' : '画质/线路'}</span>
                  </button>
                )}

                {streamOptions.lines.length > 0 && (
                  <select
                    className="pane-btn pane-select"
                    value={activeLineValue}
                    onPointerDown={(e) => {
                      e.currentTarget.dataset.blurOnChange = '1';
                    }}
                    onChange={(e) => {
                      handleSelectLine(e.target.value);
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
                    title="切换 CDN 播放线路"
                  >
                    {streamOptions.lines.map((l) => (
                      <option key={l.id} value={l.id}>
                        线路: {l.label}
                      </option>
                    ))}
                  </select>
                )}

                {(streamOptions.qualities.length > 0 || streamOptions.lines.length > 0) && (
                  <button
                    className="pane-btn hud-optional"
                    onClick={() => void handleProbeStreamOptions()}
                    title="重新探测画质与线路"
                  >
                    <SlidersHorizontal size={12} />
                  </button>
                )}

                {paneHint && (
                  <span className="pane-btn login-hint" style={{ pointerEvents: 'none' }}>
                    {paneHint}
                  </span>
                )}

                <button
                  className={`pane-btn stage-dock-control ${isSolo ? 'solo-active' : ''}`}
                  onClick={() => onToggleSolo(pane.slotIndex)}
                  title={isSolo ? '取消独听' : `独听${shortcutSuffix}`}
                >
                  <Headphones size={12} />
                  <span>{isSolo ? '独听中' : '独听'}</span>
                </button>

                <button
                  className={`pane-btn stage-dock-control ${effectiveMuted ? 'muted-active' : ''}`}
                  onClick={() => onToggleMute(pane.slotIndex)}
                  title={effectiveMuted ? '取消静音 (M)' : '静音此画面 (M)'}
                >
                  {effectiveMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                </button>

                {useDirectStream && directStats && (
                  <span
                    className="pane-btn direct-badge"
                    title={
                      directStats.resolution
                        ? `极速直连 ${directStats.protocol} · 分辨率 ${directStats.resolution}`
                        : `极速直连 ${directStats.protocol}`
                    }
                  >
                    <Zap size={11} />
                    <span>
                      {directStats.protocol}
                      {directStats.latencySec !== null ? ` ${directStats.latencySec}s` : ''}
                    </span>
                  </span>
                )}

                {activeNavigatedGuestRoom && onBookmarkFromPane && (
                  <button
                    className="pane-btn"
                    disabled={bookmarkingRoom}
                    onClick={() => void handleBookmarkNavigatedRoom()}
                    title="收藏当前进入的直播间（同主播会自动续接更新）"
                  >
                    <Plus size={12} />
                    <span>{bookmarkingRoom ? '收藏中' : '收藏'}</span>
                  </button>
                )}

                {activeNavigatedGuestRoom ? (
                  <button
                    className="pane-btn mode-full"
                    onClick={() =>
                      onLoadUrlInPane(
                        pane.slotIndex,
                        activeNavigatedGuestRoom.url,
                        liveGuestTitleRef.current || undefined,
                        null,
                        activeNavigatedGuestRoom.platform,
                        'pure'
                      )
                    }
                    title="将当前打开的直播间切换为极速纯净直连播放"
                  >
                    <Zap size={12} />
                    <span>切直连</span>
                  </button>
                ) : isPlazaPane ? (
                  <span
                    className="pane-btn direct-badge"
                    style={{ pointerEvents: 'none' }}
                    title="当前在直播广场，点击任意直播卡片进入房间后即可一键切纯净直连或收藏"
                  >
                    <Globe size={11} />
                    <span>广场</span>
                  </span>
                ) : (
                  <button
                    className={`pane-btn ${pane.mode === 'full' ? 'mode-full' : ''}`}
                    onClick={() =>
                      onToggleMode(pane.slotIndex, pane.mode === 'pure' ? 'full' : 'pure')
                    }
                    title="切换极速直连（超低延迟无广告） / 完整网页模式（发弹幕、看重播）"
                  >
                    {pane.mode === 'pure' ? <Zap size={12} /> : <Globe size={12} />}
                    <span>{pane.mode === 'pure' ? '直连' : '网页'}</span>
                  </button>
                )}

                {onEnterMiniMode && !isMiniTarget && !isCastSuspended && (
                  <button
                    className="pane-btn stage-dock-control"
                    onClick={() => onEnterMiniMode(pane.slotIndex)}
                    title="小窗播放 (P)"
                    aria-label="小窗播放"
                  >
                    <PictureInPicture2 size={12} />
                  </button>
                )}

                {canMaximize && (
                  <button
                    className={`pane-btn stage-dock-control ${isMaximized ? 'solo-active' : ''}`}
                    onClick={() => onToggleMaximize(pane.slotIndex)}
                    title={isMaximized ? '还原分屏布局 (Esc)' : '临时单屏放大（不破坏当前分屏布局）'}
                  >
                    {isMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                  </button>
                )}

                {showMakeMain && (
                  <button
                    className={`pane-btn ${isDockInteractiveSwitch ? 'stage-dock-control' : 'hud-optional'}`}
                    onClick={handleMakeMain}
                    title={isDockInteractiveSwitch ? '切为主屏' : '切为主屏（与 1 号主画面互换）'}
                  >
                    <ArrowUpLeft size={12} />
                  </button>
                )}

                <button className="pane-btn stage-dock-control" onClick={handleReload} title="刷新该直播间 (R)">
                  <RefreshCw size={12} />
                </button>

                <button
                  className="pane-btn stage-dock-control pane-close-btn"
                  onClick={handleCloseButton}
                  title={closeButtonTitle}
                  aria-label={closeButtonTitle}
                >
                  <X size={12} />
                </button>
              </>
            )}
            {!pane.url && canRemovePane && (
              <button
                className="pane-btn stage-dock-control pane-close-btn"
                onClick={handleCloseButton}
                title={closeButtonTitle}
                aria-label={closeButtonTitle}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {pane.url && useDirectStream ? (
        <div
          className="direct-stage"
          onPauseCapture={(e) => {
            if (e.target instanceof HTMLVideoElement) {
              if (directHeartbeatWatchdogRef.current !== null) {
                window.clearTimeout(directHeartbeatWatchdogRef.current);
                directHeartbeatWatchdogRef.current = null;
              }
              isMediaActivelyPlayingRef.current = false;
              syncWatchTrackerRef.current();
            }
          }}
          onEndedCapture={(e) => {
            if (e.target instanceof HTMLVideoElement) {
              if (directHeartbeatWatchdogRef.current !== null) {
                window.clearTimeout(directHeartbeatWatchdogRef.current);
                directHeartbeatWatchdogRef.current = null;
              }
              isMediaActivelyPlayingRef.current = false;
              syncWatchTrackerRef.current();
            }
          }}
        >
          {directStream?.ok && !directPlayError ? (
            <DirectPlayer
              slotIndex={pane.slotIndex}
              compactDock={compactDock}
              paneIdleManaged={windowedPointerIdleEnabled}
              panePointerIdleRef={pointerIdle.isIdleRef}
              paneHoveredRef={pointerIdle.isHoveredRef}
              paneWakeSeq={paneWakeSeq}
              onWindowedControlsLockChange={handleDirectControlsLockChange}
              platform={parsedTarget?.platform}
              roomId={parsedTarget?.roomId}
              anchorName={directStream.anchorName}
              roomTitle={directStream.title}
              avatarUrl={directStream.avatarUrl}
              coverUrl={directStream.coverUrl}
              isPlatformLoggedIn={isPlatformLoggedIn}
              danmakuAuth={parsedTarget && isLivePlatform(parsedTarget.platform)
                ? authStatus[parsedTarget.platform].danmakuAuth
                : undefined}
              streamKey={parsedTarget ? `${parsedTarget.platform}:${parsedTarget.roomId}` : pane.url || ''}
              playbackDelaySeconds={playbackDelaySeconds}
              compactFlvBuffer={compactFlvBuffer}
              positionRoomKey={roomDelayKey ?? undefined}
              positionRoomAliasKey={delayAliasKey}
              flvUrl={directStream.flvUrl}
              flvFallbackUrl={directStream.flvFallbackUrl}
              hlsUrl={directStream.hlsUrl}
              muted={effectiveMuted}
              volume={paneVolume}
              volumeSyncSeq={isMiniTarget ? 0 : volumeSyncSeq}
              volumeNormalize={volumeNormalize}
              fitMode={paneFitMode}
              isObscured={isObscured}
              isPriorityPane={isMiniTarget || isActive || isMaximized || isPlayerFullscreen || !canMaximize}
              suspended={playbackSuspended}
              navigationGeneration={navigationGeneration}
              getNavigationGeneration={getSlotNavigationGeneration}
              externalPaused={userPaused}
              onUserPausedChange={setUserPaused}
              reloadToken={directStreamSeq}
              fallbackResetToken={fallbackResetSeq}
              danmakuEnabled={localDanmakuOn}
              danmakuArea={danmakuArea}
              danmakuOpacity={danmakuOpacity}
              danmakuFontSize={danmakuFontSize}
              danmakuSpeed={danmakuSpeed}
              danmakuMode={danmakuMode}
              danmakuBlockKeywords={danmakuBlockKeywords}
              danmakuShowSuperChat={danmakuShowSuperChat}
              danmakuStatus={danmakuStatus}
              onLoginPlatform={onLoginPlatform}
              onSwitchToWebMode={() => onToggleMode(pane.slotIndex, 'full')}
              onReconnectDanmaku={() => {
                if (parsedTarget && typeof window.livehub?.startDanmaku === 'function') {
                  void window.livehub.startDanmaku(
                    pane.slotIndex,
                    parsedTarget.platform,
                    parsedTarget.roomId,
                    true
                  );
                }
              }}
              onChangeVolume={(vol) =>
                isMiniTarget && onMiniChangeVolume
                  ? onMiniChangeVolume(vol)
                  : onUpdatePanePrefs(pane.slotIndex, { volume: vol })
              }
              onToggleFitMode={() =>
                onUpdatePanePrefs(pane.slotIndex, {
                  fitMode: paneFitMode === 'contain' ? 'cover' : 'contain',
                })
              }
              onToggleDanmaku={() =>
                onUpdatePanePrefs(pane.slotIndex, { danmakuEnabled: !localDanmakuOn })
              }
              onChangeDanmakuArea={onChangeDanmakuArea}
              onChangeDanmakuOpacity={onChangeDanmakuOpacity}
              onChangeDanmakuFontSize={onChangeDanmakuFontSize}
              onChangeDanmakuSpeed={onChangeDanmakuSpeed}
              onChangeDanmakuMode={onChangeDanmakuMode}
              onChangeDanmakuBlockKeywords={onChangeDanmakuBlockKeywords}
              onChangeDanmakuShowSuperChat={onChangeDanmakuShowSuperChat}
              onToggleMute={() =>
                isMiniTarget && onMiniToggleMute
                  ? onMiniToggleMute()
                  : onToggleMute(pane.slotIndex)
              }
              onReload={handleReload}
              isFullscreen={isPlayerFullscreen}
              onToggleFullscreen={() => onToggleFullscreen(pane.slotIndex)}
              miniMode={isMiniTarget}
              miniAlwaysOnTop={miniAlwaysOnTop}
              miniSwitchablePanes={miniSwitchablePanes}
              miniQualities={streamOptions.qualities}
              miniActiveQualityId={activeQualityValue}
              renderMiniTopBar={
                isMiniTarget && onExitMiniMode && onToggleMiniAlwaysOnTop
                  ? ({ width, idleHidden, onControlsHoverChange }) => (
                      <MiniWindowControls
                        variant="direct"
                        width={width}
                        title={pane.title || directStream.anchorName || directStream.title || `画面 ${pane.slotIndex + 1}`}
                        platform={parsedTarget?.platform ?? pane.platform}
                        alwaysOnTop={miniAlwaysOnTop}
                        idleHidden={idleHidden}
                        currentSlotIndex={pane.slotIndex}
                        onExitMiniMode={onExitMiniMode}
                        onToggleAlwaysOnTop={onToggleMiniAlwaysOnTop}
                        onControlsHoverChange={onControlsHoverChange}
                      />
                    )
                  : undefined
              }
              onEnterMiniMode={
                onEnterMiniMode && !isCastSuspended
                  ? () => onEnterMiniMode(pane.slotIndex)
                  : undefined
              }
              onExitMiniMode={onExitMiniMode}
              onToggleMiniAlwaysOnTop={onToggleMiniAlwaysOnTop}
              onSwitchMiniSlot={onSwitchMiniSlot}
              onSelectMiniQuality={handleSelectQuality}
              onFlvFallback={() => {
                const fbId = directStream.flvFallbackQualityId;
                if (fbId && streamOptions.qualities.some((q) => q.id === fbId)) {
                  fallbackQualityIdRef.current = fbId;
                  const fbLabel =
                    streamOptions.qualities.find((q) => q.id === fbId)?.label || fbId;
                  setStreamOptions((prev) => ({
                    ...prev,
                    qualities: prev.qualities.map((q) => ({ ...q, active: q.id === fbId })),
                  }));
                  showTempHint(`当前硬解异常，已自动切换兼容画质「${fbLabel}」`, 3200);
                } else {
                  showTempHint('当前硬解异常，已自动切换兼容 H.264 流', 3000);
                }
              }}
              onAutoReconnect={(reason) => {
                if (directHeartbeatWatchdogRef.current !== null) {
                  window.clearTimeout(directHeartbeatWatchdogRef.current);
                  directHeartbeatWatchdogRef.current = null;
                }
                isMediaActivelyPlayingRef.current = false;
                syncWatchTrackerRef.current();
                if (reason === 'resume-from-pause') {
                  if (retryTimerRef.current !== null) {
                    window.clearTimeout(retryTimerRef.current);
                    retryTimerRef.current = null;
                  }
                  silentReconnectRef.current = true;
                  setDirectPlayError(null);
                  setDirectReloadTick((n) => n + 1);
                  return;
                }
                if (retryTimerRef.current !== null) return;
                playingSinceRef.current = null;
                const now = Date.now();
                // Routine long-playback CDN EOF or signed URL expiry on a previously stable stream
                // should refresh the current fast line immediately without falsely blaming the CDN line
                const isRoutineRefresh =
                  reason === 'flv-eof' || reason === 'flv-error' || reason === 'hls-expired';
                const isHardDisconnect =
                  reason === 'early-eof' || reason === 'startup-timeout' || reason === 'stall-watchdog';
                recentFailTimestampsRef.current = [
                  ...recentFailTimestampsRef.current.filter((ts) => now - ts < 45000),
                  now,
                ];
                const recentDisconnectCount = recentFailTimestampsRef.current.length;

                // Immediately switch to fallback CDN line if:
                // 1) Current line failed during startup or closed within <6s ('early-eof' / 'startup-timeout'), OR
                // 2) Current line disconnected/stalled >= 2 times within 45s (even if it briefly played a few frames in between), OR
                // 3) Consecutive autoRetryCount >= 2
                if (
                  (reason === 'early-eof' ||
                    reason === 'startup-timeout' ||
                    (isHardDisconnect && recentDisconnectCount >= 2) ||
                    recentDisconnectCount >= 3 ||
                    autoRetryCountRef.current >= 2) &&
                  trySwitchFallbackLine(
                    reason === 'startup-timeout'
                      ? '当前线路响应超时'
                      : reason === 'early-eof'
                        ? '当前线路连接中断'
                        : '当前线路频繁波动'
                  )
                ) {
                  autoRetryCountRef.current = 0;
                  setDirectPlayError(null);
                  return;
                }
                if (autoRetryCountRef.current >= 4) {
                  setDirectPlayError('直播流长时间无响应，正在后台等待自动恢复（也可点击立即重试）');
                  setIsLoading(false);
                  return;
                }
                autoRetryCountRef.current += 1;
                const delayMs = isRoutineRefresh
                  ? 120
                  : Math.min(4500, autoRetryCountRef.current * 900);
                if (!isRoutineRefresh) {
                  showTempHint('流连接刷新中，自动续播...');
                }
                retryTimerRef.current = window.setTimeout(() => {
                  retryTimerRef.current = null;
                  silentReconnectRef.current = true;
                  setDirectPlayError(null);
                  setDirectReloadTick((n) => n + 1);
                }, delayMs);
              }}
              onPlaying={() => {
                setIsLoading(false);
                isMediaActivelyPlayingRef.current = true;
                if (directHeartbeatWatchdogRef.current !== null) {
                  window.clearTimeout(directHeartbeatWatchdogRef.current);
                }
                directHeartbeatWatchdogRef.current = window.setTimeout(() => {
                  directHeartbeatWatchdogRef.current = null;
                  isMediaActivelyPlayingRef.current = false;
                  syncWatchTrackerRef.current();
                }, 4000);
                syncWatchTrackerRef.current();
                const now = Date.now();
                if (playingSinceRef.current === null) {
                  playingSinceRef.current = now;
                } else if (now - playingSinceRef.current >= 12000) {
                  // Only reset retry & failure counters after >= 12s of genuinely continuous playback!
                  // Never reset on the very first frame, otherwise a flaky line that plays 2s and drops will loop forever.
                  autoRetryCountRef.current = 0;
                  recentFailTimestampsRef.current = [];
                  const currentActiveLine =
                    streamOptions.lines.find((l) => l.active)?.id || directLineId || null;
                  if (currentActiveLine) {
                    stableLineIdRef.current = currentActiveLine;
                  }
                  triedLinesRef.current = new Set();
                }
              }}
              onStats={handleDirectStats}
              onError={(reason) => {
                if (directHeartbeatWatchdogRef.current !== null) {
                  window.clearTimeout(directHeartbeatWatchdogRef.current);
                  directHeartbeatWatchdogRef.current = null;
                }
                isMediaActivelyPlayingRef.current = false;
                syncWatchTrackerRef.current();
                playingSinceRef.current = null;
                const now = Date.now();
                recentFailTimestampsRef.current = [
                  ...recentFailTimestampsRef.current.filter((ts) => now - ts < 45000),
                  now,
                ];
                if (
                  (autoRetryCountRef.current >= 1 || recentFailTimestampsRef.current.length >= 2) &&
                  trySwitchFallbackLine('当前线路拉流异常')
                ) {
                  autoRetryCountRef.current = 0;
                  setDirectPlayError(null);
                  return;
                }
                if (autoRetryCountRef.current < 3) {
                  autoRetryCountRef.current += 1;
                  const delayMs = autoRetryCountRef.current * 1000;
                  showTempHint('线路波动，自动重连中...');
                  if (retryTimerRef.current !== null) {
                    window.clearTimeout(retryTimerRef.current);
                  }
                  retryTimerRef.current = window.setTimeout(() => {
                    retryTimerRef.current = null;
                    silentReconnectRef.current = true;
                    setDirectReloadTick((n) => n + 1);
                  }, delayMs);
                  return;
                }
                setDirectPlayError(reason);
                setIsLoading(false);
              }}
            />
          ) : (
            !isLoading &&
            !isCastSuspended && (
              <div className="direct-status-wrap">
                <div className="direct-status-card">
                  <div className="pane-empty-title">
                    {!directStream?.ok && directStream?.status === 'offline'
                      ? `${directStream.anchorName ? `${directStream.anchorName} · ` : ''}暂未开播`
                      : !directStream?.ok && directStream?.status === 'replay'
                        ? `${directStream.anchorName ? `${directStream.anchorName} · ` : ''}正在轮播`
                        : '直连拉流暂未成功'}
                  </div>
                  <div className="pane-empty-sub">
                    {directPlayError || directStream?.error || '未能解析到实时流地址'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                    <button className="primary-btn" onClick={handleReload}>
                      <RefreshCw size={12} />
                      <span>重试直连</span>
                    </button>
                    <button
                      className="icon-btn"
                      onClick={() => onToggleMode(pane.slotIndex, 'full')}
                    >
                      <Globe size={12} />
                      <span>切网页模式</span>
                    </button>
                  </div>
                </div>
              </div>
            )
          )}
          {isCastSuspended && (
            <div className="cast-suspend-overlay">
              <div className="cast-suspend-card">
                <div className="cast-suspend-icon" aria-hidden="true">
                  <Tv size={22} />
                </div>
                <div className="cast-suspend-title">
                  正在 {castDeviceLabel || '电视大屏'} 纯净播放
                </div>
                {castMetricsText && (
                  <div className="cast-suspend-metrics">{castMetricsText}</div>
                )}
                <div className="cast-suspend-desc">
                  已确认电视首帧出画，电脑本机已自动省流挂起（大屏弹幕同屏与观看时长持续运行中；电视断开后自动恢复）
                </div>
                <div className="cast-suspend-actions">
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={onResumeLocalFromCast}
                  >
                    <MonitorPlay size={12} />
                    <span>恢复本机同看</span>
                  </button>
                  {isMiniTarget && onExitMiniMode && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={onExitMiniMode}
                    >
                      <PictureInPicture2 size={12} />
                      <span>返回主窗口</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onOpenCastModal}
                  >
                    <Tv size={12} />
                    <span>投屏管理</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onStopAllCasting}
                  >
                    <PowerOff size={12} />
                    <span>停止投屏</span>
                  </button>
                </div>
              </div>
            </div>
          )}
          {isLoading && !isCastSuspended && !(playbackDelaySeconds > 0 && directStream?.ok && !directPlayError) && (
            <div className="pane-loading-overlay">
              <div
                className="stream-loader-card"
                style={
                  {
                    '--loader-accent': platformMeta?.color || '#007aff',
                  } as React.CSSProperties
                }
              >
                <div className="stream-loader-orb" aria-hidden="true">
                  <span className="stream-loader-ripple r1" />
                  <span className="stream-loader-ripple r2" />
                  <span className="stream-loader-ring" />
                  <span className="stream-loader-core">
                    <Zap size={16} strokeWidth={2.3} />
                  </span>
                </div>
                <div className="stream-loader-body">
                  <div className="stream-loader-title">
                    <span>{platformMeta ? `${platformMeta.shortName} · ` : ''}极速直连拉流中</span>
                    <span className="stream-loader-bars" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                      <i />
                    </span>
                  </div>
                  <div className="stream-loader-track" aria-hidden="true">
                    <span className="stream-loader-beam" />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : isWebPane && pane.url ? (
        <div className="web-pane-stage">
          {mountReady && (
            <webview
              key={`web-${pane.slotIndex}-${pane.url}-${webUaMode}`}
              ref={(node) => {
                webviewRef.current = node as WebviewElement | null;
              }}
              className="pane-webview is-free-web"
              src={resolvedWebSrc}
              partition="persist:livehub"
              useragent={webUaMode === 'mobile' ? WEB_MOBILE_UA : WEB_DESKTOP_UA}
              {...WEBVIEW_ALLOW_POPUPS}
            />
          )}
          {(isLoading || !mountReady) && (
            <div className="web-loading-bar" aria-hidden="true">
              <span className="web-loading-bar-beam" />
            </div>
          )}
          {webLoadError && !isLoading && (
            <div className="pane-loading-overlay">
              <div className="direct-status-card">
                <div className="pane-empty-title">网页暂时无法打开</div>
                <div className="pane-empty-sub">
                  {webLoadError.desc} ({webLoadError.code})
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button
                    className="primary-btn"
                    onClick={() => {
                      setWebLoadError(null);
                      handleReload();
                    }}
                  >
                    <RefreshCw size={12} />
                    <span>重新加载</span>
                  </button>
                  <button className="icon-btn" onClick={handleOpenWebExternal}>
                    <ExternalLink size={12} />
                    <span>浏览器打开</span>
                  </button>
                </div>
              </div>
            </div>
          )}
          {stageDockSwitchOverlay}
        </div>
      ) : pane.url && webviewPreloadPath ? (
        isCastSuspended ? (
          <div className="direct-stage">
            <div className="cast-suspend-overlay">
              <div className="cast-suspend-card">
                <div className="cast-suspend-icon" aria-hidden="true">
                  <Tv size={22} />
                </div>
                <div className="cast-suspend-title">
                  正在 {castDeviceLabel || '电视大屏'} 纯净播放
                </div>
                {castMetricsText && (
                  <div className="cast-suspend-metrics">{castMetricsText}</div>
                )}
                <div className="cast-suspend-desc">
                  已确认电视首帧出画，电脑本机已自动省流挂起（大屏弹幕同屏与观看时长持续运行中）
                </div>
                <div className="cast-suspend-actions">
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={onResumeLocalFromCast}
                  >
                    <MonitorPlay size={12} />
                    <span>恢复本机同看</span>
                  </button>
                  {isMiniTarget && onExitMiniMode && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={onExitMiniMode}
                    >
                      <PictureInPicture2 size={12} />
                      <span>返回主窗口</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onOpenCastModal}
                  >
                    <Tv size={12} />
                    <span>投屏管理</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onStopAllCasting}
                  >
                    <PowerOff size={12} />
                    <span>停止投屏</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
            {mountReady && (
              <webview
                key={`${pane.slotIndex}-${pane.url}`}
                ref={(node) => {
                  webviewRef.current = node as WebviewElement | null;
                }}
                className="pane-webview"
                src={pane.url}
                partition="persist:livehub"
                preload={webviewPreloadPath}
                {...WEBVIEW_ALLOW_POPUPS}
              />
            )}
            {(isLoading || !mountReady) && (
              <div className="pane-loading-overlay">
                <div className="pane-loading-pill">
                  <span className="pane-spinner" />
                  <span>正在加载 {platformMeta?.shortName || ''} 直播间...</span>
                </div>
              </div>
            )}
          </>
        )
      ) : (
        <div className="pane-empty">
          <div className="pane-empty-card">
            <div className="pane-empty-icon" aria-hidden="true">
              <MonitorPlay size={22} strokeWidth={1.8} />
            </div>
            <div className="pane-empty-title">画面 {pane.slotIndex + 1}</div>
            <div className="pane-empty-sub">
              点击或拖拽左侧主播到这里，也可以直接粘贴直播间链接或任意网址
            </div>
            <form className="pane-quick-form" onSubmit={(e) => void handleQuickSubmit(e)}>
              <input
                className="text-input"
                value={quickInput}
                onChange={(e) => {
                  setQuickInput(e.target.value);
                  setQuickPendingRoomId(null);
                  setQuickError(null);
                }}
                placeholder="粘贴直播间链接 / 任意网址 (douyin.com, bilibili.com)"
              />
              <button type="submit" className="primary-btn" disabled={quickResolving}>
                {quickResolving ? '解析中' : '打开'}
              </button>
            </form>
            {quickPendingRoomId && (
              <div className="platform-picker">
                {PLATFORM_LIST.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="platform-chip"
                    style={{ color: p.color, background: p.bgTint }}
                    onClick={() => handleQuickPickPlatform(p.id)}
                  >
                    {p.shortName}
                  </button>
                ))}
              </div>
            )}
            {quickError && <div className="form-hint">{quickError}</div>}
            {channelOptions.length > 0 && (
              <div className="pane-quick-chips">
                {channelOptions.slice(0, 6).map((ch) => {
                  const meta = getChannelPlatformMeta(ch.platform);
                  return (
                    <button
                      key={ch.id}
                      className="quick-channel-chip"
                      onClick={() => onSelectChannelId(pane.slotIndex, ch.id)}
                    >
                      <span style={{ color: meta.color }}>{meta.shortName}</span>
                      <span>{ch.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="pane-empty-web-row">
              <span className="pane-empty-web-label">边看边刷</span>
              {QUICK_WEB_PRESETS.map((site) => (
                <button
                  key={site.url}
                  type="button"
                  className="quick-channel-chip quick-web-chip"
                  onClick={() =>
                    onLoadUrlInPane(pane.slotIndex, site.url, site.name, null, 'web')
                  }
                  title={`在此窗格打开 ${site.name}（复用已登录 Cookie）`}
                >
                  <Globe size={11} style={{ color: '#6366f1' }} />
                  <span>{site.name}</span>
                </button>
              ))}
              <button
                type="button"
                className="quick-channel-chip"
                onClick={() =>
                  onLoadUrlInPane(
                    pane.slotIndex,
                    PLATFORMS.xiaohongshu.homeUrl,
                    '小红书直播广场',
                    null,
                    'xiaohongshu',
                    'full'
                  )
                }
                title="打开小红书直播广场（登录后可看关注开播列表，进房可一键切纯净直连）"
              >
                <span style={{ color: PLATFORMS.xiaohongshu.color }}>小红书</span>
                <span>直播广场</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {!isWebPane && stageDockSwitchOverlay}
    </div>
  );
});

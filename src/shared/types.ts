export type PlatformId = 'huya' | 'douyu' | 'bilibili' | 'douyin' | 'xiaohongshu';

export type ChannelPlatform = PlatformId | 'web';

export type WebUserAgentMode = 'desktop' | 'mobile';

export type LayoutMode = '1x1' | '1x2' | '2x1' | '1+2' | '2x2';

export type PaneViewMode = 'pure' | 'full';

export type DanmakuArea = 'third' | 'half' | 'full';

export type DanmakuMode = 'scroll' | 'chat';

export type ThemeMode = 'light' | 'dark' | 'system';

export type VideoFitMode = 'contain' | 'cover';

export type ChannelSortMode = 'live' | 'watch' | 'custom';

export interface SplitRatios {
  col: number; // 20..80 percentage
  row: number; // 20..80 percentage
}

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DanmakuStatusEvent {
  slotIndex: number;
  state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';
  platform?: PlatformId;
  message?: string;
}

export interface DiagnosticLogEntry {
  id: string;
  ts: number;
  level: 'info' | 'warn' | 'error';
  source: 'stream' | 'danmaku' | 'window' | 'auth' | 'system';
  message: string;
}

export interface Channel {
  id: string;
  platform: ChannelPlatform;
  roomId: string;
  hostId?: string;
  name: string;
  group: string;
  url: string;
  pinned?: boolean;
  remarkLocked?: boolean;
  groupLocked?: boolean;
  createdAt: number;
}

export interface ChannelQuickOption {
  id: string;
  platform: ChannelPlatform;
  name: string;
  roomId?: string;
  hostId?: string;
}

export interface PaneSlot {
  slotIndex: number;
  channelId: string | null;
  url: string | null;
  platform: ChannelPlatform | null;
  title: string;
  muted: boolean;
  mode: PaneViewMode;
  volume?: number;
  fitMode?: VideoFitMode;
  preferredQualityId?: string;
  preferredLineId?: string;
  danmakuEnabled?: boolean;
  webZoom?: number | 'auto';
  webUserAgentMode?: WebUserAgentMode;
}

export interface AppSettings {
  layout: LayoutMode;
  sidebarCollapsed: boolean;
  alwaysOnTop: boolean;
  globalMuted: boolean;
  soloSlotIndex: number | null;
  autoHighestQuality: boolean;
  hideGiftEffects: boolean;
  volumeNormalize?: boolean;
  danmakuEnabled: boolean;
  danmakuArea?: DanmakuArea;
  danmakuOpacity?: number;
  danmakuFontSize?: number;
  danmakuSpeed?: number;
  danmakuMode?: DanmakuMode;
  danmakuBlockKeywords?: string[];
  theme?: ThemeMode;
  channelSortMode?: ChannelSortMode;
  customGroups?: string[];
  hiddenDefaultGroups?: string[];
  ignoredUpdateVersion?: string;
  splitRatios?: SplitRatios;
  windowBounds?: WindowBounds;
  bossKeyShortcut: string;
  panes: PaneSlot[];
}

export interface PersistedState {
  channels: Channel[];
  settings: AppSettings;
}

export interface WebviewPurifyConfig {
  mode: PaneViewMode;
  autoHighestQuality: boolean;
  hideGiftEffects: boolean;
  danmakuEnabled: boolean;
}

export interface StreamOptionItem {
  id: string;
  label: string;
  active: boolean;
  locked?: boolean;
}

export interface StreamOptionsInfo {
  qualities: StreamOptionItem[];
  lines: StreamOptionItem[];
}

export interface CodecProbeResult {
  h264: boolean;
  hevc: boolean;
  av1: boolean;
  mseH264: boolean;
  mseHevc: boolean;
  mseAv1: boolean;
  workerMse: boolean;
  userAgent: string;
}

export interface ClientCodecCapabilities {
  hevcFlv?: boolean;
  av1Flv?: boolean;
}

export interface RustCoreStatus {
  active: boolean;
  name: string;
  version?: string;
  arch?: string;
  capabilities: string[];
  addonFile?: string;
}

export interface CoreBenchmarkComparison {
  rustActive: boolean;
  iterations: number;
  totalPackets: number;
  decodedMessages: number;
  rustMs: number | null;
  jsMs: number;
  speedup: number | null;
}

export interface PlatformAuthInfo {
  loggedIn: boolean;
  accountHint?: string;
}

export type AuthStatusMap = Record<PlatformId, PlatformAuthInfo>;

export interface ResolvedLiveInput {
  ok: boolean;
  platform?: ChannelPlatform;
  roomId?: string;
  hostId?: string;
  url?: string;
  suggestedName?: string;
  suggestedCategory?: string;
  needsPlatform?: boolean;
  reason?: string;
}

export interface DirectStreamRequest {
  platform: PlatformId;
  roomId: string;
  roomUrl?: string;
  qualityId?: string;
  lineId?: string;
  autoHighestQuality?: boolean;
  supportsHevc?: boolean;
  supportedCodecs?: ClientCodecCapabilities;
}

export interface DirectStreamResult {
  ok: boolean;
  platform: PlatformId;
  roomId: string;
  hostId?: string;
  status: 'live' | 'offline' | 'error';
  title?: string;
  anchorName?: string;
  avatarUrl?: string;
  coverUrl?: string;
  category?: string;
  flvUrl?: string;
  flvFallbackUrl?: string;
  flvFallbackQualityId?: string;
  hlsUrl?: string;
  referer: string;
  qualities: StreamOptionItem[];
  lines: StreamOptionItem[];
  error?: string;
}

export interface DanmakuMessage {
  id: string;
  slotIndex: number;
  platform: PlatformId;
  user: string;
  text: string;
  color?: string;
  ts: number;
}

export interface SendDanmakuResult {
  ok: boolean;
  error?: string;
  needsLogin?: boolean;
  unsupportedPlatform?: boolean;
}

export type LiveStatusState = 'live' | 'replay' | 'offline' | 'unknown';

export interface LiveStatusCheckItem {
  id: string;
  platform: PlatformId;
  roomId: string;
  roomUrl?: string;
}

export interface LiveRoomStatus {
  status: LiveStatusState;
  roomId?: string;
  hostId?: string;
  title?: string;
  anchorName?: string;
  category?: string;
  checkedAt: number;
}

export type UpdateDownloadChannel = 'direct' | 'mirror';

export interface UpdateAssetInfo {
  name: string;
  url: string;
  size: number;
  sha256?: string;
}

export interface UpdateDownloadOptions {
  channel?: UpdateDownloadChannel;
  expectedSha256?: string;
  checksumsUrl?: string;
}

export interface AppUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  releaseUrl: string;
  installerAsset?: UpdateAssetInfo;
  portableAsset?: UpdateAssetInfo;
  checksumsUrl?: string;
  isPortableInstall?: boolean;
  error?: string;
}

export interface UpdateDownloadProgress {
  phase: 'idle' | 'downloading' | 'verifying' | 'completed' | 'cancelled' | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  fileName?: string;
  filePath?: string;
  channel?: UpdateDownloadChannel;
  sourceLabel?: string;
  verifiedSha256?: boolean;
  error?: string;
}

export type WatchStatsPeriod = 'today' | '7d' | '30d' | 'all';

export type WatchLeaderboardSort = 'duration' | 'unmuted' | 'recent' | 'sessions';

export interface StreamerWatchRecord {
  key: string;
  platform: PlatformId;
  roomId: string;
  hostId?: string;
  displayName: string;
  lastTitle?: string;
  category?: string;
  url: string;
  totalSeconds: number;
  unmutedSeconds: number;
  soloSeconds: number;
  sessionCount: number;
  longestSessionSeconds: number;
  firstWatchedAt: number;
  lastWatchedAt: number;
}

export interface DailyWatchBucket {
  date: string; // YYYY-MM-DD in local timezone
  wallClockSeconds: number;
  streamSeconds: number;
  unmutedSeconds: number;
  byStreamer: Record<string, number>;
  byStreamerUnmuted?: Record<string, number>;
  byPlatform: Partial<Record<PlatformId, number>>;
  hourlyWallSeconds?: number[];
  /**
   * Compact co-watch slice ledger keyed by `"<hour>|<streamerKey>@<1|0>,..."` -> seconds.
   * Enables exact reconstruction of wall-clock, audible, and hourly totals when deleting a streamer.
   */
  slices?: Record<string, number>;
}

export interface WatchStatsTotals {
  wallClockSeconds: number;
  streamSeconds: number;
  unmutedSeconds: number;
  hourlyWallSeconds: number[];
  archivedActiveDays?: number;
  archivedLongestStreakDays?: number;
  archivedTailDate?: string;
  archivedTailStreakDays?: number;
  archivedStreamerActiveDays?: Record<string, number>;
  archivedGroupOverlapSeconds?: Record<string, number>;
  archivedGroupOverlapUnmuted?: Record<string, number>;
  archivedGroupActiveDays?: Record<string, number>;
}

export interface WatchStatsLoadResult {
  store: WatchStatsStore;
  readError?: string;
}

export interface WatchStatsSaveOptions {
  forceReplace?: boolean;
}

export interface WatchStatsSaveResult {
  ok: boolean;
  error?: string;
  recoveredStore?: WatchStatsStore;
}

export interface WatchStatsStore {
  version: 1;
  updatedAt: number;
  totals: WatchStatsTotals;
  streamers: Record<string, StreamerWatchRecord>;
  daily: Record<string, DailyWatchBucket>;
}

export type TrayAction = 'toggle-mute' | 'open-settings' | 'open-watch-stats';

export interface LiveHubAPI {
  platform: NodeJS.Platform;
  loadState: () => Promise<PersistedState>;
  saveState: (state: PersistedState) => Promise<void>;
  loadWatchStats: () => Promise<WatchStatsLoadResult>;
  saveWatchStats: (
    stats: WatchStatsStore,
    options?: WatchStatsSaveOptions
  ) => Promise<WatchStatsSaveResult>;
  ackBeforeClose: () => Promise<void>;
  setAlwaysOnTop: (flag: boolean) => Promise<boolean>;
  setWindowFullScreen: (flag: boolean) => Promise<boolean>;
  toggleBossHide: () => Promise<boolean>;
  setBossKeyShortcut: (shortcut: string) => Promise<{ ok: boolean; error?: string }>;
  openPlatformLogin: (platform: PlatformId) => Promise<void>;
  getAuthStatus: () => Promise<AuthStatusMap>;
  clearPlatformCookies: (platform?: PlatformId) => Promise<AuthStatusMap>;
  getWebviewPreloadPath: () => Promise<string>;
  wakeWebview: (webContentsId: number, width?: number, height?: number) => Promise<void>;
  registerFreeWebContents: (webContentsId: number) => Promise<void>;
  resolveLiveInput: (rawInput: string, fallbackPlatform?: ChannelPlatform) => Promise<ResolvedLiveInput>;
  resolveStream: (req: DirectStreamRequest) => Promise<DirectStreamResult>;
  checkLiveStatuses: (
    items: LiveStatusCheckItem[]
  ) => Promise<Record<string, LiveRoomStatus>>;
  startDanmaku: (
    slotIndex: number,
    platform: PlatformId,
    roomId: string,
    forceReconnect?: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  stopDanmaku: (slotIndex: number) => Promise<void>;
  sendDanmaku: (
    platform: PlatformId,
    roomId: string,
    text: string
  ) => Promise<SendDanmakuResult>;
  setWindowTheme: (isDark: boolean) => Promise<void>;
  copyScreenshot: (dataUrl: string) => Promise<boolean>;
  getDiagnostics: () => Promise<DiagnosticLogEntry[]>;
  clearDiagnostics: () => Promise<void>;
  getAppInfo: () => Promise<{
    version: string;
    electron: string;
    chrome: string;
    userDataPath: string;
    rustCore: RustCoreStatus;
  }>;
  runCoreBenchmark: (iterations?: number) => Promise<CoreBenchmarkComparison>;
  checkForUpdates: () => Promise<AppUpdateCheckResult>;
  downloadUpdate: (
    url: string,
    fileName: string,
    options?: UpdateDownloadOptions
  ) => Promise<{
    ok: boolean;
    filePath?: string;
    cancelled?: boolean;
    verifiedSha256?: boolean;
    error?: string;
  }>;
  cancelUpdateDownload: () => Promise<void>;
  installDownloadedUpdate: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
  openExternalUrl: (url: string) => Promise<boolean>;
  openReleasePage: () => Promise<boolean>;
  onBossKeyTriggered: (callback: (hidden: boolean) => void) => () => void;
  onWindowVisibilityChanged: (
    callback: (payload: { hidden: boolean; bossHidden: boolean }) => void
  ) => () => void;
  onAuthStatusChanged: (
    callback: (payload: { status: AuthStatusMap; changedPlatform?: PlatformId }) => void
  ) => () => void;
  onDanmakuBatch: (callback: (batch: DanmakuMessage[]) => void) => () => void;
  onDanmakuStatus: (callback: (ev: DanmakuStatusEvent) => void) => () => void;
  onDiagnosticLog: (callback: (entry: DiagnosticLogEntry) => void) => () => void;
  onTrayAction: (callback: (action: TrayAction) => void) => () => void;
  onBeforeWindowClose: (callback: () => void) => () => void;
  onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => () => void;
  onUpdateDownloadProgress: (callback: (progress: UpdateDownloadProgress) => void) => () => void;
}

import { MAX_DESKTOP_PANE_SLOTS } from './pane-limits';
import { isLivePlatform, parseLiveInput } from './platforms';
import {
  resolveEffectiveStageDockPlaybackPrefs,
  sanitizeStageDecodeCap,
  sanitizeStageGridSize,
  sanitizeStageQualityModeOptional,
} from './stage-dock-settings';
import { resolveStageDockOrder, resolveStageMainSlotIndex } from './stage-layout';
import type {
  AppSettings,
  Channel,
  ChannelPlatform,
  DirectStreamRequest,
  DirectStreamResult,
  LayoutMode,
  LiveRoomStatus,
  PaneViewMode,
  PlatformId,
  StageDecodeCap,
  StageGridSize,
  StageQualityMode,
} from './types';

export const STAGE_DOCK_PROTOCOL_VERSION = 1;
export const STAGE_DRAG_MIME = 'application/x-livehub-channel';
export const STAGE_DRAG_TEXT_PREFIX = 'livehub-channel:';

export interface StageDockSlotProjection {
  slotIndex: number;
  bindingGeneration: number;
  channelId: string | null;
  platform: ChannelPlatform | null;
  roomId?: string;
  title: string;
  muted: boolean;
  effectiveMuted: boolean;
  volume: number;
  paused: boolean;
  castSuspended: boolean;
  reloadTick: number;
  platformReloadEpoch: number;
  mode: PaneViewMode;
  directEligible: boolean;
}

export interface StageDockSnapshot {
  protocolVersion: 1;
  sessionId: string;
  sequence: number;
  stateRevision: number;
  layoutRevision: number;
  libraryRevision: number;
  layout: LayoutMode;
  mainSlotIndex: number;
  mainTitle: string;
  mainPlatform: ChannelPlatform | null;
  dockOrder: number[];
  slots: StageDockSlotProjection[];
  grid: StageGridSize;
  decodeCap: StageDecodeCap;
  preferredQuality?: StageQualityMode;
  compactFlvBuffer?: boolean;
  effectiveQuality: StageQualityMode;
  effectivePreviewHeight?: 480 | 720;
  effectiveCompactFlvBuffer: boolean;
  globalMuted: boolean;
  allVisiblePaused: boolean;
  theme: 'light' | 'dark';
  bossHidden: boolean;
  miniActive: boolean;
  castTargetSlotIndex: number | null;
  castSuspendedSlotIndex: number | null;
  lifecycle: 'ready' | 'suspended' | 'reconnecting';
}

export interface StageDockChannelSummary {
  id: string;
  platform: ChannelPlatform;
  roomId: string;
  name: string;
  group: string;
  pinned: boolean;
}

export interface StageDockLibrarySnapshot {
  libraryRevision: number;
  channels: StageDockChannelSummary[];
  groups: string[];
}

export interface StageDockLiveStatusPatch {
  statusSeq: number;
  statuses: Record<string, LiveRoomStatus>;
}

export type StageDockDropTarget =
  | { kind: 'slot'; slotIndex: number; edge: 'left' | 'right' | 'center' }
  | { kind: 'virtual-cell'; dockPosition: number }
  | { kind: 'append' };

export type StageDockCommand =
  | { type: 'promote'; slotIndex: number }
  | { type: 'toggle-mute'; slotIndex: number }
  | { type: 'toggle-global-mute' }
  | { type: 'toggle-global-pause' }
  | { type: 'reload'; slotIndex: number }
  | { type: 'clear'; slotIndex: number }
  | { type: 'remove'; slotIndex: number }
  | { type: 'open-channel'; slotIndex: number; channelId: string }
  | { type: 'open-channel-at-position'; dockPosition: number; channelId: string }
  | { type: 'append-channel'; channelId: string }
  | { type: 'reorder'; fromSlot: number; toSlot: number | 'tail'; side: 'before' | 'after' }
  | { type: 'drop-channel'; dragId: string; channelId: string; target: StageDockDropTarget }
  | { type: 'bulk-fill'; group?: string }
  | { type: 'set-grid'; rows: number; cols: number }
  | { type: 'set-decode-cap'; cap: StageDecodeCap }
  | { type: 'set-dock-quality'; quality?: StageQualityMode }
  | { type: 'disable-multiscreen' };

export interface StageCommandEnvelope {
  sessionId: string;
  commandId: string;
  expectedLayoutRevision: number;
  expectedBindingGeneration?: number;
  command: StageDockCommand;
}

export interface StageCommandResult {
  ok: boolean;
  error?: string;
  notice?: string;
  highlightSlotIndex?: number;
  scrollToSlotIndex?: number;
  layoutRevision?: number;
  stateRevision?: number;
}

export type StageDockDragSessionEvent =
  | {
      type: 'started';
      dragId: string;
      channelId: string;
      displayName: string;
      platform: ChannelPlatform;
    }
  | {
      type: 'ended';
      dragId: string;
    };

export interface StageDisplayInfo {
  id: number;
  label: string;
  isPrimary: boolean;
  isMainWindowDisplay: boolean;
  isCurrentDockDisplay: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

export type StageDockWindowCommand =
  | { type: 'set-fullscreen'; flag: boolean }
  | { type: 'toggle-fullscreen' }
  | { type: 'set-always-on-top'; flag: boolean }
  | { type: 'move-to-display'; displayId: number }
  | { type: 'focus-main' }
  | { type: 'close' };

export interface StageDockPreviewStreamRequest {
  leaseId: string;
  slotIndex: number;
  previewHeight?: 480 | 720;
  priority?: 'manual' | 'page' | 'hover';
  supportsHevc?: boolean;
  supportedCodecs?: DirectStreamRequest['supportedCodecs'];
  supportedContainers?: DirectStreamRequest['supportedContainers'];
  pageTag?: string;
}

export interface StageDockWindowStateInfo {
  state: string;
  visible: boolean;
  enabled: boolean;
  alwaysOnTop: boolean;
  fullScreen: boolean;
  displayId: number | null;
  displayCount: number;
  crashCount: number;
  error?: string;
}

export interface StageDockBridgeAPI {
  platform: NodeJS.Platform;
  ready: () => Promise<{
    snapshot: StageDockSnapshot | null;
    library: StageDockLibrarySnapshot | null;
    liveStatuses: StageDockLiveStatusPatch | null;
    windowState: StageDockWindowStateInfo;
  }>;
  onSnapshot: (listener: (snapshot: StageDockSnapshot) => void) => () => void;
  onLibrarySync: (listener: (library: StageDockLibrarySnapshot) => void) => () => void;
  onLiveStatusesSync: (listener: (packet: StageDockLiveStatusPatch) => void) => () => void;
  onWindowStateChanged: (listener: (state: StageDockWindowStateInfo) => void) => () => void;
  dispatch: (envelope: StageCommandEnvelope) => Promise<StageCommandResult>;
  acquirePlaybackLease: (req: {
    slotIndex: number;
    roomKey: string;
    bindingGeneration: number;
    sessionId: string;
  }) => Promise<{ ok: true; leaseId: string } | { ok: false; reason?: string }>;
  releasePlaybackLease: (leaseId: string) => Promise<void>;
  onRevokeLeases: (listener: (leaseIds: string[], reason: string) => void) => () => void;
  requestPreviewStream: (req: StageDockPreviewStreamRequest) => Promise<DirectStreamResult>;
  cancelPreviewTag: (tag: string) => Promise<void>;
  reportWatchStats: (
    leaseId: string,
    slotIndex: number,
    payload: {
      slotIndex: number;
      platform: PlatformId;
      roomId: string;
      hostId?: string;
      channelId?: string | null;
      displayName?: string;
      title?: string;
      category?: string;
      url?: string;
      unmuted: boolean;
      solo?: boolean;
    } | null
  ) => Promise<void>;
  onDragSession: (listener: (event: StageDockDragSessionEvent) => void) => () => void;
  commitCrossWindowDrop: (payload: {
    dragId: string;
    target: StageDockDropTarget;
    expectedLayoutRevision: number;
    sessionId: string;
  }) => Promise<StageCommandResult>;
  listDisplays: () => Promise<StageDisplayInfo[]>;
  controlWindow: (command: StageDockWindowCommand) => Promise<{ ok: boolean; error?: string }>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidSlotIndex(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < MAX_DESKTOP_PANE_SLOTS
  );
}

function isNonEmptyString(value: unknown, maxLen = 160): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

export function isValidStageDockDropTarget(raw: unknown): raw is StageDockDropTarget {
  if (!isPlainRecord(raw)) return false;
  if (raw.kind === 'append') return true;
  if (raw.kind === 'virtual-cell') {
    return (
      typeof raw.dockPosition === 'number' &&
      Number.isInteger(raw.dockPosition) &&
      raw.dockPosition >= 0 &&
      raw.dockPosition < MAX_DESKTOP_PANE_SLOTS - 1
    );
  }
  if (raw.kind === 'slot') {
    return (
      isValidSlotIndex(raw.slotIndex) &&
      (raw.edge === 'left' || raw.edge === 'right' || raw.edge === 'center')
    );
  }
  return false;
}

export function isValidStageDockCommand(raw: unknown): raw is StageDockCommand {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') return false;
  switch (raw.type) {
    case 'promote':
    case 'toggle-mute':
    case 'reload':
    case 'clear':
    case 'remove':
      return isValidSlotIndex(raw.slotIndex);
    case 'toggle-global-mute':
    case 'toggle-global-pause':
    case 'disable-multiscreen':
      return true;
    case 'open-channel':
      return isValidSlotIndex(raw.slotIndex) && isNonEmptyString(raw.channelId);
    case 'open-channel-at-position':
      return (
        typeof raw.dockPosition === 'number' &&
        Number.isInteger(raw.dockPosition) &&
        raw.dockPosition >= 0 &&
        raw.dockPosition < MAX_DESKTOP_PANE_SLOTS - 1 &&
        isNonEmptyString(raw.channelId)
      );
    case 'append-channel':
      return isNonEmptyString(raw.channelId);
    case 'reorder':
      return (
        isValidSlotIndex(raw.fromSlot) &&
        (raw.toSlot === 'tail' || isValidSlotIndex(raw.toSlot)) &&
        (raw.side === 'before' || raw.side === 'after')
      );
    case 'drop-channel':
      return (
        isNonEmptyString(raw.dragId) &&
        isNonEmptyString(raw.channelId) &&
        isValidStageDockDropTarget(raw.target)
      );
    case 'bulk-fill':
      return raw.group === undefined || (typeof raw.group === 'string' && raw.group.length <= 64);
    case 'set-grid':
      return (
        typeof raw.rows === 'number' &&
        Number.isInteger(raw.rows) &&
        raw.rows >= 1 &&
        raw.rows <= 9 &&
        typeof raw.cols === 'number' &&
        Number.isInteger(raw.cols) &&
        raw.cols >= 1 &&
        raw.cols <= 9
      );
    case 'set-decode-cap':
      return raw.cap === 9 || raw.cap === 16 || raw.cap === 25 || raw.cap === 'unlimited';
    case 'set-dock-quality':
      return raw.quality === undefined || sanitizeStageQualityModeOptional(raw.quality) !== undefined;
    default:
      return false;
  }
}

export function isValidStageCommandEnvelope(raw: unknown): raw is StageCommandEnvelope {
  if (!isPlainRecord(raw)) return false;
  if (!isNonEmptyString(raw.sessionId, 128) || !isNonEmptyString(raw.commandId, 128)) {
    return false;
  }
  if (
    typeof raw.expectedLayoutRevision !== 'number' ||
    !Number.isSafeInteger(raw.expectedLayoutRevision) ||
    raw.expectedLayoutRevision < 0
  ) {
    return false;
  }
  if (
    raw.expectedBindingGeneration !== undefined &&
    (typeof raw.expectedBindingGeneration !== 'number' ||
      !Number.isSafeInteger(raw.expectedBindingGeneration) ||
      raw.expectedBindingGeneration < 0)
  ) {
    return false;
  }
  return isValidStageDockCommand(raw.command);
}

export function isValidStageDockWindowCommand(raw: unknown): raw is StageDockWindowCommand {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') return false;
  switch (raw.type) {
    case 'set-fullscreen':
    case 'set-always-on-top':
      return typeof raw.flag === 'boolean';
    case 'toggle-fullscreen':
    case 'focus-main':
    case 'close':
      return true;
    case 'move-to-display':
      return typeof raw.displayId === 'number' && Number.isSafeInteger(raw.displayId);
    default:
      return false;
  }
}

export interface BuildStageDockSnapshotInput {
  sessionId: string;
  sequence: number;
  stateRevision: number;
  libraryRevision: number;
  settings: AppSettings;
  stageDockOrder?: ReadonlyArray<number>;
  getBindingGeneration: (slotIndex: number) => number;
  pausedSlots: ReadonlySet<number>;
  allVisiblePaused: boolean;
  slotReloadTicks: Readonly<Record<number, number>>;
  reloadEpochs: Readonly<Record<PlatformId, number>>;
  effectiveTheme: 'light' | 'dark';
  bossHidden: boolean;
  miniActive: boolean;
  castTargetSlotIndex: number | null;
  castSuspendedSlotIndex: number | null;
  lifecycle?: 'ready' | 'suspended' | 'reconnecting';
}

/**
 * Builds a minimal, sanitized read-only projection for the StageDock window.
 * Explicitly omits cookies, `layoutPresets`, diagnostics, and raw/signed room URLs.
 */
export function buildStageDockSnapshot(input: BuildStageDockSnapshotInput): StageDockSnapshot {
  const { settings } = input;
  const mainSlotIndex = resolveStageMainSlotIndex(settings);
  const dockOrder = resolveStageDockOrder(settings, input.stageDockOrder);
  const prefs = resolveEffectiveStageDockPlaybackPrefs(settings);
  const mainPane = settings.panes[mainSlotIndex];

  const slots: StageDockSlotProjection[] = dockOrder.map((slotIndex) => {
    const pane = settings.panes[slotIndex];
    const url = pane?.url ?? null;
    const platform = pane?.platform ?? null;
    let roomId: string | undefined;
    let directEligible = false;

    if (url && platform && platform !== 'web') {
      const parsed = parseLiveInput(url, platform);
      if (parsed.ok && isLivePlatform(parsed.platform)) {
        roomId = parsed.roomId;
        directEligible =
          pane.mode === 'pure' &&
          parsed.roomId !== 'home' &&
          !(parsed.platform !== 'xiaohongshu' && url.includes('/user/'));
      }
    }

    const muted = Boolean(pane?.muted ?? true);
    const effectiveMuted =
      input.bossHidden ||
      settings.globalMuted ||
      (settings.soloSlotIndex !== null ? settings.soloSlotIndex !== slotIndex : muted);
    const rawVol = pane?.volume;
    const volume =
      typeof rawVol === 'number' && Number.isFinite(rawVol)
        ? Math.max(0, Math.min(1, rawVol))
        : 1;
    const reloadEpoch =
      platform && isLivePlatform(platform) ? (input.reloadEpochs[platform] ?? 0) : 0;

    return {
      slotIndex,
      bindingGeneration: input.getBindingGeneration(slotIndex),
      channelId: pane?.channelId ?? null,
      platform,
      ...(roomId ? { roomId } : {}),
      title: pane?.title ?? `画面 ${slotIndex + 1}`,
      muted,
      effectiveMuted,
      volume,
      paused: input.pausedSlots.has(slotIndex),
      castSuspended: input.castSuspendedSlotIndex === slotIndex,
      reloadTick: input.slotReloadTicks[slotIndex] ?? 0,
      platformReloadEpoch: reloadEpoch,
      mode: pane?.mode === 'full' ? 'full' : 'pure',
      directEligible,
    };
  });

  return {
    protocolVersion: STAGE_DOCK_PROTOCOL_VERSION,
    sessionId: input.sessionId,
    sequence: input.sequence,
    stateRevision: input.stateRevision,
    layoutRevision: settings.layoutRevision ?? 0,
    libraryRevision: input.libraryRevision,
    layout: settings.layout,
    mainSlotIndex,
    mainTitle: mainPane?.title ?? `画面 ${mainSlotIndex + 1}`,
    mainPlatform: mainPane?.platform ?? null,
    dockOrder: [...dockOrder],
    slots,
    grid: sanitizeStageGridSize(settings.stageMultiscreen?.grid),
    decodeCap: sanitizeStageDecodeCap(settings.stageMultiscreen?.decodeCap),
    ...(settings.stageMultiscreen?.preferredQuality !== undefined
      ? { preferredQuality: settings.stageMultiscreen.preferredQuality }
      : {}),
    ...(settings.stageMultiscreen?.compactFlvBuffer !== undefined
      ? { compactFlvBuffer: settings.stageMultiscreen.compactFlvBuffer }
      : {}),
    effectiveQuality: prefs.qualityMode,
    ...(prefs.previewHeight !== undefined ? { effectivePreviewHeight: prefs.previewHeight } : {}),
    effectiveCompactFlvBuffer: prefs.compactFlvBuffer,
    globalMuted: Boolean(settings.globalMuted),
    allVisiblePaused: input.allVisiblePaused,
    theme: input.effectiveTheme,
    bossHidden: input.bossHidden,
    miniActive: input.miniActive,
    castTargetSlotIndex: input.castTargetSlotIndex,
    castSuspendedSlotIndex: input.castSuspendedSlotIndex,
    lifecycle: input.lifecycle ?? (input.bossHidden || input.miniActive ? 'suspended' : 'ready'),
  };
}

/**
 * Extracts a safe hostname-only display identifier for `web` channels so StageDock never receives
 * private paths, query strings, or signed `xsec_token` fragments stored in `buildWebRoomId`.
 */
export function sanitizeSafeWebHostLabel(rawRoomId: string): string {
  const trimmed = String(rawRoomId || '').trim();
  if (!trimmed) return 'web';
  try {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(candidate);
    return parsed.hostname.replace(/^www\./i, '') || 'web';
  } catch {
    const hostPart = trimmed.split(/[/?#]/)[0]?.replace(/^www\./i, '').trim();
    return hostPart || 'web';
  }
}

/**
 * Strictly extracts a cross-window drag token (`dragId`) from DataTransfer MIME or `text/plain`
 * fallback without ever falling back to unrelated active session state.
 */
export function extractCrossWindowDragIdStrict(input: {
  customMime?: string | null;
  textPlain?: string | null;
}): string | null {
  if (typeof input.customMime === 'string' && input.customMime.trim()) {
    try {
      const parsed = JSON.parse(input.customMime) as { version?: unknown; dragId?: unknown };
      if (parsed && parsed.version === 1 && typeof parsed.dragId === 'string') {
        const clean = parsed.dragId.trim();
        if (clean.length > 0 && clean.length <= 128) return clean;
      }
    } catch {
      // Fall through to text/plain
    }
  }
  if (typeof input.textPlain === 'string' && input.textPlain.startsWith(STAGE_DRAG_TEXT_PREFIX)) {
    const token = input.textPlain.slice(STAGE_DRAG_TEXT_PREFIX.length).trim();
    if (token.length > 0 && token.length <= 128) return token;
  }
  return null;
}

/**
 * Projects a minimal channel library catalog for the StageDock search picker & group bulk-fill.
 * Explicitly omits raw `url` (preventing signed xsec_token leakage) and strips web path/query params.
 */
export function buildStageDockLibrarySnapshot(
  libraryRevision: number,
  channels: ReadonlyArray<Channel>,
  groups: ReadonlyArray<string>
): StageDockLibrarySnapshot {
  return {
    libraryRevision,
    channels: channels.map((ch) => ({
      id: ch.id,
      platform: ch.platform,
      roomId: ch.platform === 'web' ? sanitizeSafeWebHostLabel(ch.roomId) : ch.roomId,
      name: ch.name,
      group: ch.group,
      pinned: Boolean(ch.pinned),
    })),
    groups: [...groups],
  };
}

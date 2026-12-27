import type {
  AppSettings,
  CastRemoteControlCommand,
  Channel,
  ChannelLibraryOperation,
  ChannelMetaEnrichment,
  LibraryOperationResult,
  LibrarySyncSnapshot,
  PaneSlot,
  DanmakuArea,
  DanmakuMode,
  PersistedState,
  SlotMigrationStep,
} from './types';
import {
  createUniqueChannelId, DEFAULT_GROUPS, findMatchingLiveChannel, getChannelPlatformMeta,
  getFallbackGroup, getVisibleGroups, getChannelDedupKey, isLivePlatform, isSafeChannelId, matchChannelGroup, mergeImportedChannels,
  parseLiveInput, sanitizeXiaohongshuHostId,
} from './platforms';
import {
  BASE_PANE_SLOTS,
  MAX_DESKTOP_PANE_SLOTS,
  ensurePaneSlots,
  sanitizeLayoutRevision,
} from './stage-layout';
import { sanitizeLayoutPresetsRevision } from './layout-presets';
import { clampVolume } from './volume';

const VALID_AREAS = new Set<DanmakuArea>(['third', 'half', 'full']);
const VALID_MODES = new Set<DanmakuMode>(['scroll', 'chat']);

function hasSignedXiaohongshuRoomUrl(rawUrl: string, roomId: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (!url.searchParams.get('xsec_token')?.trim()) return false;
    const parsed = parseLiveInput(url.href);
    return parsed.ok && parsed.platform === 'xiaohongshu' && parsed.roomId === roomId;
  } catch {
    return false;
  }
}

export function isSameRemoteStreamTarget(a: Pick<PaneSlot, 'mode' | 'platform' | 'url'>, b: Pick<PaneSlot, 'mode' | 'platform' | 'url'>): boolean {
  if (typeof a.url !== 'string' || typeof b.url !== 'string' || !a.url.trim() || !b.url.trim() || a.mode !== b.mode || a.platform !== b.platform) return false;
  if (a.platform === 'web') {
    try {
      return getChannelDedupKey({ platform: 'web', roomId: a.url, url: a.url }) ===
        getChannelDedupKey({ platform: 'web', roomId: b.url, url: b.url });
    } catch { return false; }
  }
  if (!isLivePlatform(a.platform)) return false;
  const left = parseLiveInput(a.url, a.platform);
  const right = parseLiveInput(b.url, a.platform);
  return left.ok && right.ok && left.platform === right.platform &&
    left.roomId.trim().toLowerCase() === right.roomId.trim().toLowerCase();
}

function isAllocatedSlot(settings: Pick<AppSettings, 'panes'>, slotIndex: unknown): slotIndex is number {
  return (
    typeof slotIndex === 'number' &&
    Number.isInteger(slotIndex) &&
    slotIndex >= 0 &&
    slotIndex < Math.min(MAX_DESKTOP_PANE_SLOTS, settings.panes.length)
  );
}

function resolveValidatedCommandSlot(
  settings: Pick<AppSettings, 'panes'>,
  cmd: CastRemoteControlCommand
): number | null {
  if (cmd.slotIndex === undefined) return 0;
  return isAllocatedSlot(settings, cmd.slotIndex) ? cmd.slotIndex : null;
}

export function applyCastRemoteCommandToSettings(
  prev: AppSettings,
  channels: ReadonlyArray<Channel>,
  cmd: CastRemoteControlCommand
): AppSettings {
  const slotIndex = resolveValidatedCommandSlot(prev, cmd);
  if (slotIndex === null && cmd.type !== 'update-danmaku-prefs' && cmd.type !== 'reload-stream') {
    return prev;
  }
  const targetSlot = slotIndex ?? 0;

  switch (cmd.type) {
    case 'select-slot': {
      if (prev.castTargetSlotIndex === targetSlot) return prev;
      return {
        ...prev,
        castTargetSlotIndex: targetSlot,
      };
    }

    case 'select-channel': {
      if (!cmd.channelId) return prev;
      const chosen = channels.find((c) => c.id === cmd.channelId && c.platform !== 'web');
      if (!chosen) return prev;
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === targetSlot
            ? {
                ...p,
                url: chosen.url,
                channelId: chosen.id,
                platform: chosen.platform,
                title: chosen.name,
                preferredQualityId: undefined,
                preferredLineId: undefined,
              }
            : p
        ),
      };
    }

    case 'select-quality': {
      if (typeof cmd.qualityId !== 'string') return prev;
      const nextQ = cmd.qualityId.trim() || undefined;
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === targetSlot ? { ...p, preferredQualityId: nextQ } : p
        ),
      };
    }

    case 'select-line': {
      if (typeof cmd.lineId !== 'string') return prev;
      const nextL = cmd.lineId.trim() || undefined;
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === targetSlot ? { ...p, preferredLineId: nextL } : p
        ),
      };
    }

    case 'toggle-mute': {
      // Never clear globalMuted here so Alt+X Boss Key keeps desktop PC silent while TV audio toggles cleanly
      if (prev.soloSlotIndex === targetSlot) {
        return {
          ...prev,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === targetSlot ? { ...p, muted: true } : p
          ),
        };
      }
      if (prev.soloSlotIndex !== null && prev.soloSlotIndex !== targetSlot) {
        return {
          ...prev,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === targetSlot ? { ...p, muted: false } : p
          ),
        };
      }
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === targetSlot ? { ...p, muted: !p.muted } : p
        ),
      };
    }

    case 'set-volume': {
      if (typeof cmd.volume !== 'number' || !Number.isFinite(cmd.volume)) return prev;
      const vol = clampVolume(cmd.volume, 1);
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === targetSlot
            ? {
                ...p,
                volume: vol,
                ...(vol > 0 && p.muted ? { muted: false } : {}),
              }
            : p
        ),
      };
    }

    case 'toggle-danmaku': {
      return {
        ...prev,
        panes: prev.panes.map((p) => {
          if (p.slotIndex !== targetSlot) return p;
          const cur = p.danmakuEnabled ?? prev.danmakuEnabled;
          return { ...p, danmakuEnabled: !cur };
        }),
      };
    }

    case 'update-danmaku-prefs': {
      let next = prev;
      if (cmd.danmakuArea && VALID_AREAS.has(cmd.danmakuArea)) {
        next = { ...next, danmakuArea: cmd.danmakuArea };
      }
      if (typeof cmd.danmakuOpacity === 'number' && Number.isFinite(cmd.danmakuOpacity)) {
        const op = Math.max(0.15, Math.min(1, Math.round(cmd.danmakuOpacity * 100) / 100));
        next = { ...next, danmakuOpacity: op };
      }
      if (typeof cmd.danmakuFontSize === 'number' && Number.isFinite(cmd.danmakuFontSize)) {
        const fs = Math.max(12, Math.min(28, Math.round(cmd.danmakuFontSize)));
        next = { ...next, danmakuFontSize: fs };
      }
      if (typeof cmd.danmakuSpeed === 'number' && Number.isFinite(cmd.danmakuSpeed)) {
        const sp = Math.max(0.4, Math.min(1.6, Math.round(cmd.danmakuSpeed * 10) / 10));
        next = { ...next, danmakuSpeed: sp };
      }
      if (cmd.danmakuMode && VALID_MODES.has(cmd.danmakuMode)) {
        next = { ...next, danmakuMode: cmd.danmakuMode };
      }
      if (typeof cmd.danmakuScale === 'number' && Number.isFinite(cmd.danmakuScale)) {
        const sc = Math.max(0.8, Math.min(2.4, Math.round(cmd.danmakuScale * 100) / 100));
        next = { ...next, castDanmakuScale: sc };
      }
      return next;
    }

    default:
      return prev;
  }
}

export function applyCastRemoteCommand(
  prev: PersistedState,
  cmd: CastRemoteControlCommand
): PersistedState {
  const nextSettings = applyCastRemoteCommandToSettings(prev.settings, prev.channels, cmd);
  if (nextSettings === prev.settings) return prev;
  return {
    ...prev,
    settings: nextSettings,
  };
}

export function mergeCastRemoteSettings(
  local: AppSettings, authority: AppSettings, cmd: CastRemoteControlCommand
): AppSettings {
  if (cmd.type === 'select-slot') return { ...local, castTargetSlotIndex: authority.castTargetSlotIndex };
  if (cmd.type === 'update-danmaku-prefs') {
    return {
      ...local,
      ...(cmd.danmakuArea !== undefined ? { danmakuArea: authority.danmakuArea } : {}),
      ...(cmd.danmakuOpacity !== undefined ? { danmakuOpacity: authority.danmakuOpacity } : {}),
      ...(cmd.danmakuFontSize !== undefined ? { danmakuFontSize: authority.danmakuFontSize } : {}),
      ...(cmd.danmakuSpeed !== undefined ? { danmakuSpeed: authority.danmakuSpeed } : {}),
      ...(cmd.danmakuMode !== undefined ? { danmakuMode: authority.danmakuMode } : {}),
      ...(cmd.danmakuScale !== undefined ? { castDanmakuScale: authority.castDanmakuScale } : {}),
    };
  }
  const slotIndex = cmd.slotIndex ?? 0;
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= MAX_DESKTOP_PANE_SLOTS) return local;
  const source = authority.panes.find((pane) => pane.slotIndex === slotIndex);
  if (!source || cmd.type === 'reload-stream') return local;
  const localPanes = slotIndex >= local.panes.length
    ? ensurePaneSlots(local.panes, Math.max(local.panes.length, authority.panes.length, slotIndex + 1))
    : local.panes;
  const localPane = localPanes.find((pane) => pane.slotIndex === slotIndex);
  let patch: Partial<PaneSlot>;
  switch (cmd.type) {
    case 'select-channel':
      patch = {
        channelId: source.channelId, url: source.url, platform: source.platform, title: source.title,
        preferredQualityId: source.preferredQualityId, preferredLineId: source.preferredLineId,
      };
      break;
    case 'select-quality':
      if (!isSameRemoteStreamTarget(localPane ?? { mode: 'pure', platform: null, url: null }, source)) return local;
      patch = { preferredQualityId: source.preferredQualityId }; break;
    case 'select-line':
      if (!isSameRemoteStreamTarget(localPane ?? { mode: 'pure', platform: null, url: null }, source)) return local;
      patch = { preferredLineId: source.preferredLineId }; break;
    case 'toggle-mute': patch = { muted: source.muted }; break;
    case 'set-volume':
      patch = { volume: source.volume, ...((source.volume ?? 0) > 0 ? { muted: source.muted } : {}) };
      break;
    case 'toggle-danmaku': patch = { danmakuEnabled: source.danmakuEnabled }; break;
  }
  return {
    ...local,
    ...(cmd.type === 'toggle-mute' ? { soloSlotIndex: authority.soloSlotIndex } : {}),
    panes: localPanes.map((pane) => pane.slotIndex === slotIndex ? { ...pane, ...patch } : pane),
  };
}

function isPlaceholderChannelName(channel: Channel): boolean {
  if (channel.platform === 'web') return false;
  const { shortName } = getChannelPlatformMeta(channel.platform);
  const { roomId, platform } = channel;
  return [roomId, `${shortName} ${roomId}`, `${platform} ${roomId}`].includes(channel.name.trim());
}

export function enrichLibraryChannel(
  target: Channel | undefined, entry: ChannelMetaEnrichment, visibleGroups: string[]
): Channel | null {
  if (!target || target.platform !== entry.expectedPlatform || target.roomId !== entry.expectedRoomId ||
      (entry.expectedUrl !== undefined && target.url !== entry.expectedUrl)) return null;

  const anchorName = entry.anchorName?.trim();
  const name = anchorName && !target.remarkLocked && isPlaceholderChannelName(target) ? anchorName : target.name;
  const group = !target.groupLocked && (entry.category !== undefined || entry.liveTitle !== undefined)
    ? matchChannelGroup({ category: entry.category, title: entry.liveTitle, anchorName: anchorName || name }, visibleGroups)
      ?? target.group
    : target.group;
  const hostId = target.hostId ?? (target.platform === 'xiaohongshu' ? sanitizeXiaohongshuHostId(entry.hostId) : undefined);
  const roomId = entry.nextRoomId?.trim() || target.roomId;
  const url = entry.nextUrl?.trim() || target.url;
  if (name === target.name && group === target.group && hostId === target.hostId &&
      roomId === target.roomId && url === target.url) return target;
  return { ...target, name, group, hostId, roomId, url };
}

function migrateChannelIds(state: PersistedState): PersistedState {
  const reserved = new Set(state.channels.filter((channel) => isSafeChannelId(channel.id)).map(({ id }) => id));
  const used = new Set<string>();
  const byPreviousId = new Map<string, Channel[]>();
  const channels = state.channels.map((channel) => {
    let { id } = channel;
    if (!isSafeChannelId(id) || used.has(id)) {
      id = createUniqueChannelId(channel.platform, channel.roomId, reserved);
      reserved.add(id);
    }
    used.add(id);
    const migrated = id === channel.id ? channel : { ...channel, id };
    const candidates = byPreviousId.get(channel.id) ?? [];
    candidates.push(migrated);
    byPreviousId.set(channel.id, candidates);
    return migrated;
  });
  const panes = state.settings.panes.map((pane) => {
    if (!pane.channelId) return pane;
    const candidates = byPreviousId.get(pane.channelId) ?? [];
    let matches = candidates.length <= 1 ? candidates : candidates.filter((channel) =>
      channel.url === pane.url && channel.platform === pane.platform);
    if (!matches.length && candidates.length > 1 && pane.url && isLivePlatform(pane.platform)) {
      const target = parseLiveInput(pane.url, pane.platform);
      if (target.ok) matches = candidates.filter((channel) =>
        channel.platform === target.platform && channel.roomId.toLowerCase() === target.roomId.toLowerCase());
    }
    const channelId = matches.length === 1 ? matches[0].id : null;
    return pane.channelId === channelId ? pane : { ...pane, channelId };
  });
  return { ...state, channels, settings: { ...state.settings, panes } };
}

export function reconcileLibraryPanes(
  panes: PaneSlot[], previous: readonly Channel[], channels: readonly Channel[],
  renamedChannelIds?: ReadonlySet<string>
): PaneSlot[] {
  const before = new Map(previous.map((channel) => [channel.id, channel]));
  const after = new Map(channels.map((channel) => [channel.id, channel]));
  return panes.map((pane) => {
    if (!pane.channelId) return pane;
    const current = after.get(pane.channelId);
    if (!current) return { ...pane, channelId: null };
    const forceTitle = renamedChannelIds?.has(pane.channelId);
    const old = before.get(pane.channelId);
    if (!old) {
      return forceTitle && current.name !== pane.title ? { ...pane, title: current.name } : pane;
    }
    const roomChanged = old.roomId !== current.roomId || old.platform !== current.platform;
    if (pane.url && (roomChanged || old.url !== current.url)) {
      const parsed = parseLiveInput(pane.url, pane.platform ?? undefined);
      if (pane.url === old.url || (
        isLivePlatform(old.platform) && parsed.ok && parsed.platform === old.platform &&
        parsed.roomId.toLowerCase() === old.roomId.toLowerCase()
      )) {
        return {
          ...pane, platform: current.platform, url: current.url, title: current.name,
          ...(roomChanged ? { preferredQualityId: undefined, preferredLineId: undefined } : {}),
        };
      }
    }
    return (forceTitle || old.name !== current.name) && current.name !== pane.title
      ? { ...pane, title: current.name } : pane;
  });
}

function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Main-process monotonic state coordinator that prevents delayed/debounced desktop
 * `saveState` snapshots (including window-close flushes) from clobbering newer
 * mobile-remote mutations while still accepting unrelated desktop changes.
 */
function validateSlotMigrationEntries(
  entries: ReadonlyArray<{ from: number; to: number }> | undefined,
  maxSlots: number
): Map<number, number> | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const map = new Map<number, number>();
  const seenFrom = new Set<number>();
  const seenTo = new Set<number>();
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.from !== 'number' ||
      typeof entry.to !== 'number' ||
      !Number.isInteger(entry.from) ||
      !Number.isInteger(entry.to) ||
      entry.from < 0 ||
      entry.from >= maxSlots ||
      entry.to < 0 ||
      entry.to >= maxSlots ||
      seenFrom.has(entry.from) ||
      seenTo.has(entry.to)
    ) {
      return null;
    }
    seenFrom.add(entry.from);
    seenTo.add(entry.to);
    map.set(entry.from, entry.to);
  }
  return map;
}

/**
 * Compose only the unapplied slot-migration transitions whose layoutRevision window lies strictly
 * between `baseLayoutRev` (already applied on the receiver) and `targetLayoutRev`.
 */
export function composeApplicableSlotMigration(
  steps: ReadonlyArray<SlotMigrationStep> | undefined,
  baseLayoutRev: number,
  targetLayoutRev: number,
  maxSlots: number
): Map<number, number> {
  const result = new Map<number, number>();
  if (!Array.isArray(steps) || steps.length === 0 || targetLayoutRev <= baseLayoutRev) {
    return result;
  }
  const applicable: Array<{ fromRev: number; toRev: number; map: Map<number, number> }> = [];
  for (const step of steps) {
    if (!step) continue;
    const fromRev = sanitizeLayoutRevision(step.fromLayoutRevision);
    const toRev = sanitizeLayoutRevision(step.toLayoutRevision);
    if (fromRev >= toRev || fromRev < baseLayoutRev || toRev > targetLayoutRev) continue;
    const stepMap = validateSlotMigrationEntries(step.map, maxSlots);
    if (!stepMap) continue;
    applicable.push({ fromRev, toRev, map: stepMap });
  }
  if (applicable.length === 0) return result;
  applicable.sort((a, b) => a.fromRev - b.fromRev || a.toRev - b.toRev);

  let cursor = baseLayoutRev;
  const composed = new Map<number, number>();
  for (const step of applicable) {
    if (step.fromRev < cursor) continue;
    cursor = step.toRev;
    const keys = new Set<number>([...composed.keys(), ...step.map.keys()]);
    const next = new Map<number, number>();
    for (const orig of keys) {
      const mid = composed.get(orig) ?? orig;
      const dest = step.map.get(mid) ?? mid;
      if (dest !== orig) next.set(orig, dest);
    }
    composed.clear();
    for (const [k, v] of next.entries()) composed.set(k, v);
  }
  return composed;
}

export class VersionedStateAuthority {
  private currentState: PersistedState;
  private revision: number;
  private libraryRevision: number;
  private channelLifecycleRevisions = new Map<string, number>();
  private libraryReplay = new Map<string, Omit<LibraryOperationResult, 'snapshot'>>();
  private libraryPaneRevisions = new Map<string, { revision: number; previous: Channel; forceTitle: boolean }[]>();
  private remoteSoloRevision = 0;
  private remoteSlotRevisions = new Map<number, number>();
  private remoteSlotFieldRevisions = new Map<number, {
    volume: number;
    muted: number;
    danmakuEnabled: number;
    preferredQualityId: number;
    preferredLineId: number;
  }>();
  private remoteCastTargetRevision = 0;
  private desktopCastTargetRevision = 0;
  private desktopMultiscreenRevision = 0;
  private remoteDanmakuPrefsRevision = 0;

  constructor(initialState: PersistedState) {
    const rev =
      typeof initialState.revision === 'number' &&
      Number.isFinite(initialState.revision) &&
      initialState.revision >= 1
        ? Math.floor(initialState.revision)
        : 1;
    this.revision = rev;
    const libraryRevision = initialState.libraryRevision ?? 1;
    this.libraryRevision = Number.isSafeInteger(libraryRevision) && libraryRevision > 0 ? libraryRevision : 1;
    this.currentState = { ...migrateChannelIds(initialState), revision: rev, libraryRevision: this.libraryRevision };
  }

  public getState(): PersistedState {
    return this.currentState;
  }

  public getRevision(): number {
    return this.revision;
  }

  public getLibrarySnapshot(): LibrarySyncSnapshot {
    const { channels, settings } = this.currentState;
    return {
      libraryRevision: this.libraryRevision,
      revision: this.revision,
      channels,
      customGroups: settings.customGroups ?? [],
      hiddenDefaultGroups: settings.hiddenDefaultGroups ?? [],
    };
  }

  public getLibraryOperationReplay(opId: string): LibraryOperationResult | undefined {
    const replay = this.libraryReplay.get(opId);
    return replay && { ...replay, snapshot: this.getLibrarySnapshot() };
  }

  public applyLibraryOperation(op: ChannelLibraryOperation): LibraryOperationResult {
    const opId = op.type === 'enrich-channel-meta' || op.type === 'enrich-channels-meta-batch' ? undefined : op.opId;
    const replay = opId && this.getLibraryOperationReplay(opId);
    if (replay) return replay;

    const before = this.getLibrarySnapshot();
    let { channels, customGroups, hiddenDefaultGroups } = before;
    let channel: Channel | undefined;
    let error: string | undefined;
    let clearedChannelIds: string[] | undefined;
    let renamedChannelId: string | undefined;
    const ensureGroup = (name?: string) => {
      if (!name || name === '全部') return;
      if (DEFAULT_GROUPS.includes(name)) {
        hiddenDefaultGroups = hiddenDefaultGroups.filter((group) => group !== name);
      } else if (!customGroups.includes(name)) {
        customGroups = [...customGroups, name];
      }
    };
    const target = 'channelId' in op ? channels.find((item) => item.id === op.channelId) : undefined;
    const replace = (next: Channel) => {
      channel = next;
      channels = channels.map((item) => item === target ? next : item);
    };

    switch (op.type) {
      case 'add-channel': {
        const incoming = op.channel;
        const existing = findMatchingLiveChannel(channels, incoming);
        const hostId = incoming.platform === 'xiaohongshu' ? sanitizeXiaohongshuHostId(incoming.hostId) : undefined;
        const chooseGroup = (name: string, locked?: boolean) => !locked && hiddenDefaultGroups.includes(name)
          ? getFallbackGroup(getVisibleGroups(customGroups, hiddenDefaultGroups, channels).filter((g) => g !== '全部'))
          : name;
        if (existing) {
          const keepSignedUrl = existing.platform === 'xiaohongshu' && existing.roomId === incoming.roomId &&
            hasSignedXiaohongshuRoomUrl(existing.url, incoming.roomId) &&
            !hasSignedXiaohongshuRoomUrl(incoming.url, incoming.roomId);
          const merged = {
            ...existing,
            roomId: incoming.roomId,
            url: keepSignedUrl ? existing.url : incoming.url,
            hostId: hostId ?? existing.hostId,
            name: incoming.remarkLocked || (!existing.remarkLocked && !isPlaceholderChannelName(incoming))
              ? incoming.name : existing.name,
            group: incoming.groupLocked ? incoming.group : chooseGroup(existing.group, existing.groupLocked),
            remarkLocked: existing.remarkLocked || incoming.remarkLocked,
            groupLocked: existing.groupLocked || incoming.groupLocked,
          };
          const changed = Object.keys(merged).some((key) => {
            const field = key as keyof Channel;
            return merged[field] !== existing[field];
          });
          channel = changed ? merged : existing;
          if (changed) channels = channels.map((item) => item === existing ? merged : item);
        } else {
          const id = createUniqueChannelId(incoming.platform, incoming.roomId, new Set(channels.map((c) => c.id)), incoming.id);
          const group = chooseGroup(incoming.group, incoming.groupLocked);
          channel = { ...incoming, id, hostId, group };
          channels = [channel, ...channels];
        }
        if (incoming.groupLocked || !hiddenDefaultGroups.includes(channel.group)) ensureGroup(channel.group);
        const requestedGroup = op.customGroupToEnsure?.trim();
        if (requestedGroup && (incoming.groupLocked || !hiddenDefaultGroups.includes(requestedGroup))) {
          ensureGroup(requestedGroup);
        }
        break;
      }
      case 'rename-channel': {
        if (!target) { error = '频道已删除'; break; }
        const name = op.name.trim();
        if (!name) { error = '频道名称不能为空'; break; }
        if (name === target.name) renamedChannelId = target.id;
        const group = op.group?.trim();
        ensureGroup(group);
        const nextGroup = group && group !== '全部' ? group : target.group;
        if (name !== target.name || nextGroup !== target.group) {
          replace({
            ...target, name, group: nextGroup,
            remarkLocked: name !== target.name ? true : target.remarkLocked,
            groupLocked: nextGroup !== target.group ? true : target.groupLocked,
          });
        }
        break;
      }
      case 'set-pinned':
        if (!target) { error = '频道已删除'; break; }
        if (Boolean(target.pinned) !== op.pinned) replace({ ...target, pinned: op.pinned });
        break;
      case 'delete-channel':
        if (target) {
          channels = channels.filter((item) => item !== target);
          clearedChannelIds = [target.id];
        }
        break;
      case 'move-channel': {
        const anchor = channels.find((item) => item.id === op.targetChannelId);
        if (!target || !anchor || target === anchor) break;
        channels = channels.filter((item) => item !== target);
        channels.splice(channels.indexOf(anchor) + (op.position === 'after' ? 1 : 0), 0, target);
        break;
      }
      case 'enrich-channel-meta': {
        const next = enrichLibraryChannel(target, op, getVisibleGroups(customGroups, hiddenDefaultGroups, channels));
        if (!next) error = '频道直播目标已变更';
        else if (next !== target) replace(next);
        break;
      }
      case 'enrich-channels-meta-batch': {
        const visibleGroups = getVisibleGroups(customGroups, hiddenDefaultGroups, channels);
        const entries = new Map(op.entries.map((entry) => [entry.channelId, entry]));
        channels = channels.map((current) => {
          const entry = entries.get(current.id);
          return entry ? enrichLibraryChannel(current, entry, visibleGroups) ?? current : current;
        });
        break;
      }
      case 'create-group':
        ensureGroup(op.name.trim().slice(0, 12));
        break;
      case 'delete-group': {
        const { name } = op;
        if (!name || name === '全部') break;
        if (DEFAULT_GROUPS.includes(name)) hiddenDefaultGroups = [...new Set([...hiddenDefaultGroups, name])];
        customGroups = customGroups.filter((group) => group !== name);
        const remaining = getVisibleGroups(customGroups, hiddenDefaultGroups, channels.filter((item) => item.group !== name));
        const fallback = getFallbackGroup(remaining.filter((group) => group !== '全部'));
        channels = channels.map((item) => item.group === name ? { ...item, group: fallback } : item);
        break;
      }
      case 'rename-group': {
        const { oldName } = op;
        const newName = op.newName.trim().slice(0, 12);
        if (!oldName || oldName === '全部' || !newName || newName === '全部' || oldName === newName) break;
        if (DEFAULT_GROUPS.includes(oldName)) {
          hiddenDefaultGroups = [...new Set([...hiddenDefaultGroups, oldName])];
          ensureGroup(newName);
        } else if (DEFAULT_GROUPS.includes(newName)) {
          customGroups = customGroups.filter((group) => group !== oldName);
          ensureGroup(newName);
        } else if (customGroups.includes(oldName)) {
          customGroups = [...new Set(customGroups.map((group) => group === oldName ? newName : group))];
        } else {
          ensureGroup(newName);
        }
        channels = channels.map((item) => item.group === oldName ? { ...item, group: newName } : item);
        break;
      }
      case 'restore-default-groups':
        hiddenDefaultGroups = [];
        break;
      case 'import-channels': {
        const { toAdd, added, skipped } = mergeImportedChannels(channels, op.channels);
        const extraGroups = [...(op.customGroups ?? []), ...toAdd.map((item) => item.group)];
        customGroups = [...new Set([...customGroups, ...extraGroups.filter((g) => g && !DEFAULT_GROUPS.includes(g))])];
        hiddenDefaultGroups = [...new Set([
          ...hiddenDefaultGroups, ...(op.hiddenDefaultGroups ?? []).filter((g) => g !== '全部' && DEFAULT_GROUPS.includes(g)),
        ])];
        channels = [...toAdd, ...channels];
        const result = this.commitLibrary(before, channels, customGroups, hiddenDefaultGroups);
        return this.rememberLibraryResult(opId, { ok: true, importCounts: { added, skipped } }, result);
      }
    }

    const snapshot = this.commitLibrary(before, channels, customGroups, hiddenDefaultGroups, renamedChannelId);
    return this.rememberLibraryResult(
      opId, error ? { ok: false, error } : { ok: true, ...(channel ? { channel } : {}) },
      clearedChannelIds ? { ...snapshot, clearedChannelIds } : snapshot
    );
  }

  private rememberLibraryResult(
    opId: string | undefined, result: Omit<LibraryOperationResult, 'snapshot'>, snapshot: LibrarySyncSnapshot
  ): LibraryOperationResult {
    if (opId) {
      this.libraryReplay.set(opId, result);
      if (this.libraryReplay.size > 256) {
        const oldest = this.libraryReplay.keys().next().value;
        if (oldest !== undefined) this.libraryReplay.delete(oldest);
      }
    }
    return { ...result, snapshot };
  }

  private commitLibrary(
    before: LibrarySyncSnapshot, channels: Channel[], customGroups: string[], hiddenDefaultGroups: string[],
    renamedChannelId?: string
  ): LibrarySyncSnapshot {
    const oldPanes = this.currentState.settings.panes;
    const panes = reconcileLibraryPanes(
      oldPanes, before.channels, channels, renamedChannelId ? new Set([renamedChannelId]) : undefined
    );
    if (sameList(before.channels, channels) && sameList(before.customGroups, customGroups) &&
        sameList(before.hiddenDefaultGroups, hiddenDefaultGroups) && sameList(oldPanes, panes)) return before;

    const revision = ++this.revision;
    const libraryRevision = ++this.libraryRevision;
    const oldById = new Map(before.channels.map((item) => [item.id, item]));
    const nextIds = new Set(channels.map((item) => item.id));
    for (const id of oldById.keys()) {
      if (!nextIds.has(id)) this.channelLifecycleRevisions.set(id, revision);
    }
    for (const id of nextIds) {
      if (!oldById.has(id)) this.channelLifecycleRevisions.set(id, revision);
    }
    for (const id of this.libraryPaneRevisions.keys()) {
      if (!nextIds.has(id)) this.libraryPaneRevisions.delete(id);
    }
    for (const item of channels) {
      const old = oldById.get(item.id);
      const forceTitle = renamedChannelId === item.id;
      if (!old || (!forceTitle && old.name === item.name && old.roomId === item.roomId &&
          old.url === item.url && old.platform === item.platform)) continue;
      const entries = this.libraryPaneRevisions.get(item.id) ?? [];
      entries.push({ revision, previous: old, forceTitle });
      if (entries.length > 16) entries.shift();
      this.libraryPaneRevisions.set(item.id, entries);
    }
    this.currentState = {
      channels, revision, libraryRevision,
      settings: { ...this.currentState.settings, panes, customGroups, hiddenDefaultGroups },
    };
    const snapshot = this.getLibrarySnapshot();
    return renamedChannelId ? { ...snapshot, renamedChannelId } : snapshot;
  }

  public applyRemoteCommand(cmd: CastRemoteControlCommand): {
    changed: boolean;
    ok: boolean;
    error?: string;
    state: PersistedState;
    revision: number;
  } {
    if (cmd.type !== 'update-danmaku-prefs' && cmd.type !== 'reload-stream') {
      const targetSlot = resolveValidatedCommandSlot(this.currentState.settings, cmd);
      if (targetSlot === null) {
        return { changed: false, ok: false, error: '无效的画面槽位', state: this.currentState, revision: this.revision };
      }
    }
    if (cmd.type === 'select-channel' &&
        !this.currentState.channels.some((channel) => channel.id === cmd.channelId && channel.platform !== 'web')) {
      return { changed: false, ok: false, error: '频道已删除', state: this.currentState, revision: this.revision };
    }
    const updated = applyCastRemoteCommand(this.currentState, cmd);
    if (updated === this.currentState && cmd.type !== 'select-slot') {
      return { changed: false, ok: true, state: this.currentState, revision: this.revision };
    }
    this.revision += 1;
    const slotIndex = resolveValidatedCommandSlot(this.currentState.settings, cmd) ?? 0;

    if (cmd.type === 'select-slot') {
      this.remoteCastTargetRevision = this.revision;
    } else if (cmd.type === 'update-danmaku-prefs') {
      this.remoteDanmakuPrefsRevision = this.revision;
    } else if (
      cmd.type === 'set-volume' ||
      cmd.type === 'toggle-mute' ||
      cmd.type === 'toggle-danmaku' ||
      cmd.type === 'select-quality' ||
      cmd.type === 'select-line'
    ) {
      // 精细化记录仅修改槽位局部字段的遥控指令，避免并发桌面换房/应用看播分组时被旧房间整槽覆盖。
      const fields = this.remoteSlotFieldRevisions.get(slotIndex) ?? {
        volume: 0,
        muted: 0,
        danmakuEnabled: 0,
        preferredQualityId: 0,
        preferredLineId: 0,
      };
      if (cmd.type === 'set-volume') {
        fields.volume = this.revision;
        if ((updated.settings.panes[slotIndex]?.volume ?? 0) > 0) fields.muted = this.revision;
      } else if (cmd.type === 'toggle-mute') {
        fields.muted = this.revision;
      } else if (cmd.type === 'toggle-danmaku') {
        fields.danmakuEnabled = this.revision;
      } else if (cmd.type === 'select-quality') {
        fields.preferredQualityId = this.revision;
      } else if (cmd.type === 'select-line') {
        fields.preferredLineId = this.revision;
      }
      this.remoteSlotFieldRevisions.set(slotIndex, fields);
    } else {
      this.remoteSlotRevisions.set(slotIndex, this.revision);
    }

    if (cmd.type === 'toggle-mute' || updated.settings.soloSlotIndex !== this.currentState.settings.soloSlotIndex) {
      this.remoteSoloRevision = this.revision;
    }
    this.currentState = { ...updated, revision: this.revision };
    return { changed: true, ok: true, state: this.currentState, revision: this.revision };
  }

  public acceptDesktopSnapshot(
    incoming: PersistedState,
    options?: { explicitCastTarget?: boolean }
  ): {
    state: PersistedState;
    revision: number;
    reconciledStale: boolean;
  } {
    const incomingRev =
      typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)
        ? Math.floor(incoming.revision)
        : 0;

    const incomingPanes = incoming.settings.panes.map((pane) => {
      const lifecycleRevision = pane.channelId ? this.channelLifecycleRevisions.get(pane.channelId) : undefined;
      return lifecycleRevision !== undefined && incomingRev < lifecycleRevision ? { ...pane, channelId: null } : pane;
    });
    let reconciledStale = !sameList(incomingPanes, incoming.settings.panes);
    let mergedSettings = reconciledStale ? { ...incoming.settings, panes: incomingPanes } : incoming.settings;

    const authSettings = this.currentState.settings;
    const authLayoutRev = sanitizeLayoutRevision(authSettings.layoutRevision);
    const incomingLayoutRev = sanitizeLayoutRevision(mergedSettings.layoutRevision);
    const staleLayoutSnapshot = incomingLayoutRev < authLayoutRev;
    const truncatedPanes = mergedSettings.panes.length < authSettings.panes.length;

    const authMsRev = sanitizeLayoutRevision(authSettings.stageMultiscreen?.multiscreenRevision);
    const incomingMsRev = sanitizeLayoutRevision(mergedSettings.stageMultiscreen?.multiscreenRevision);
    const staleMultiscreenSnapshot =
      incomingMsRev < authMsRev ||
      (incomingMsRev === authMsRev &&
        (staleLayoutSnapshot || incomingRev < this.desktopMultiscreenRevision));
    const multiscreenChanged =
      !staleMultiscreenSnapshot &&
      JSON.stringify(mergedSettings.stageMultiscreen ?? null) !==
        JSON.stringify(authSettings.stageMultiscreen ?? null);

    if (staleLayoutSnapshot) {
      reconciledStale = true;
      mergedSettings = {
        ...mergedSettings,
        layout: authSettings.layout,
        layoutRevision: authSettings.layoutRevision,
        customLayout: authSettings.customLayout,
        dualSplitReversed: authSettings.dualSplitReversed,
        stageDockCount: authSettings.stageDockCount,
        stageMainSlotIndex: authSettings.stageMainSlotIndex,
        stageDockOrder: authSettings.stageDockOrder,
        stageMultiscreen: staleMultiscreenSnapshot ? authSettings.stageMultiscreen : mergedSettings.stageMultiscreen,
        lastStageSnapshot: authSettings.lastStageSnapshot,
        splitRatios: authSettings.splitRatios,
        panes: authSettings.panes,
        soloSlotIndex: authSettings.soloSlotIndex,
        castTargetSlotIndex: authSettings.castTargetSlotIndex,
      };
    } else {
      mergedSettings = {
        ...mergedSettings,
        layoutRevision: incomingLayoutRev,
        ...(staleMultiscreenSnapshot ? { stageMultiscreen: authSettings.stageMultiscreen } : {}),
      };
      if (staleMultiscreenSnapshot) {
        reconciledStale = true;
      }
    }

    if (truncatedPanes && !staleLayoutSnapshot) {
      reconciledStale = true;
      const expanded = ensurePaneSlots(mergedSettings.panes, authSettings.panes.length);
      const nextPanes = expanded.map((pane, idx) =>
        idx >= mergedSettings.panes.length && authSettings.panes[idx] ? authSettings.panes[idx] : pane
      );
      mergedSettings = { ...mergedSettings, panes: nextPanes };
    } else if (mergedSettings.panes.length < BASE_PANE_SLOTS) {
      reconciledStale = true;
      mergedSettings = { ...mergedSettings, panes: ensurePaneSlots(mergedSettings.panes, BASE_PANE_SLOTS) };
    }

    if (incomingRev < this.revision) {
      // If desktop migrated physical slots (e.g. sparse custom [5,1,3] -> 1x2 [0,1]),
      // remap concurrent remote mutations from source slots to their migrated destination slots
      // so mobile channel/volume/mute/cast-target changes follow the migrated room.
      const maxSlots = Math.max(mergedSettings.panes.length, authSettings.panes.length);
      let migrationMap = new Map<number, number>();
      if (incomingLayoutRev > authLayoutRev) {
        if (Array.isArray(incoming.slotMigrationSteps) && incoming.slotMigrationSteps.length > 0) {
          migrationMap = composeApplicableSlotMigration(
            incoming.slotMigrationSteps,
            authLayoutRev,
            incomingLayoutRev,
            maxSlots
          );
        } else if (Array.isArray(incoming.slotMigration) && incoming.slotMigration.length > 0) {
          migrationMap = validateSlotMigrationEntries(incoming.slotMigration, maxSlots) ?? new Map();
        }
      }
      const remapSlot = (slot: number): number => migrationMap.get(slot) ?? slot;

      let effectiveAuthPanes = authSettings.panes;
      let effectiveAuthSolo = authSettings.soloSlotIndex;
      let effectiveAuthCastTarget = authSettings.castTargetSlotIndex;
      if (migrationMap.size > 0) {
        const nextRemoteSlotRevisions = new Map<number, number>();
        for (const [oldSlot, rev] of this.remoteSlotRevisions.entries()) {
          nextRemoteSlotRevisions.set(remapSlot(oldSlot), rev);
        }
        this.remoteSlotRevisions = nextRemoteSlotRevisions;

        const nextRemoteFieldRevisions = new Map<
          number,
          { volume: number; muted: number; danmakuEnabled: number; preferredQualityId: number; preferredLineId: number }
        >();
        for (const [oldSlot, fields] of this.remoteSlotFieldRevisions.entries()) {
          nextRemoteFieldRevisions.set(remapSlot(oldSlot), fields);
        }
        this.remoteSlotFieldRevisions = nextRemoteFieldRevisions;

        const remappedPanes = ensurePaneSlots(authSettings.panes, maxSlots).slice();
        for (let oldIdx = 0; oldIdx < authSettings.panes.length; oldIdx += 1) {
          const authPane = authSettings.panes[oldIdx];
          if (!authPane) continue;
          const destIdx = remapSlot(oldIdx);
          remappedPanes[destIdx] = destIdx === oldIdx ? authPane : { ...authPane, slotIndex: destIdx };
        }
        effectiveAuthPanes = remappedPanes;
        if (effectiveAuthSolo !== null) {
          effectiveAuthSolo = remapSlot(effectiveAuthSolo);
        }
        if (effectiveAuthCastTarget !== undefined) {
          effectiveAuthCastTarget = remapSlot(effectiveAuthCastTarget);
        }
      }

      // Preserve any pane slots mutated by mobile remote after incomingRev
      let panesChanged = false;
      const basePanes = mergedSettings.panes.length < maxSlots
        ? ensurePaneSlots(mergedSettings.panes, maxSlots)
        : mergedSettings.panes;
      const nextPanes = basePanes.map((incomingPane, idx) => {
        const slotRev = this.remoteSlotRevisions.get(idx) ?? 0;
        const authPane = effectiveAuthPanes[idx];
        if (slotRev > incomingRev && authPane) {
          panesChanged = true;
          reconciledStale = true;
          const fields = this.remoteSlotFieldRevisions.get(idx);
          const next = {
            ...incomingPane,
            channelId: authPane.channelId, url: authPane.url, platform: authPane.platform, title: authPane.title,
            preferredQualityId: authPane.preferredQualityId, preferredLineId: authPane.preferredLineId,
            slotIndex: idx,
          };
          if (fields && fields.volume > incomingRev) next.volume = authPane.volume;
          if (fields && fields.muted > incomingRev) next.muted = authPane.muted;
          if (fields && fields.danmakuEnabled > incomingRev) next.danmakuEnabled = authPane.danmakuEnabled;
          return next;
        }
        // 仅有局部偏好（声音/静音/弹幕/同房画质线路）变更时，保留桌面刚应用的看播分组房间。
        const fields = this.remoteSlotFieldRevisions.get(idx);
        if (fields && authPane) {
          const sameStreamTarget = isSameRemoteStreamTarget(incomingPane, authPane);
          const patch: Partial<PaneSlot> = {};
          if (fields.volume > incomingRev) patch.volume = authPane.volume;
          if (fields.muted > incomingRev) patch.muted = authPane.muted;
          if (fields.danmakuEnabled > incomingRev) patch.danmakuEnabled = authPane.danmakuEnabled;
          if (sameStreamTarget && fields.preferredQualityId > incomingRev) {
            patch.preferredQualityId = authPane.preferredQualityId;
          }
          if (sameStreamTarget && fields.preferredLineId > incomingRev) {
            patch.preferredLineId = authPane.preferredLineId;
          }
          if (Object.keys(patch).length > 0) {
            panesChanged = true;
            reconciledStale = true;
            return { ...incomingPane, ...patch };
          }
        }
        return incomingPane;
      });
      if (panesChanged) {
        mergedSettings = { ...mergedSettings, panes: nextPanes };
      }

      if (this.remoteSoloRevision > incomingRev) {
        reconciledStale = true;
        mergedSettings = { ...mergedSettings, soloSlotIndex: effectiveAuthSolo };
      }

      const protectCastTarget =
        this.remoteCastTargetRevision > incomingRev ||
        (!options?.explicitCastTarget && this.desktopCastTargetRevision > incomingRev);
      if (protectCastTarget) {
        reconciledStale = true;
        mergedSettings = {
          ...mergedSettings,
          castTargetSlotIndex: effectiveAuthCastTarget,
        };
      }

      if (this.remoteDanmakuPrefsRevision > incomingRev) {
        reconciledStale = true;
        mergedSettings = {
          ...mergedSettings,
          danmakuArea: authSettings.danmakuArea,
          danmakuOpacity: authSettings.danmakuOpacity,
          danmakuFontSize: authSettings.danmakuFontSize,
          danmakuSpeed: authSettings.danmakuSpeed,
          danmakuMode: authSettings.danmakuMode,
          castDanmakuScale: authSettings.castDanmakuScale,
        };
      }
    }

    const { channels, settings: authoritativeSettings } = this.currentState;
    // 桌面延迟保存可能已拿到新的全局版本，但仍携带旧分组。显式空数组表示删除全部分组。
    const authPresetRev = sanitizeLayoutPresetsRevision(authoritativeSettings.layoutPresetsRevision);
    const incomingPresetRev = sanitizeLayoutPresetsRevision(mergedSettings.layoutPresetsRevision);
    if (!Array.isArray(mergedSettings.layoutPresets) || incomingPresetRev < authPresetRev) {
      if (mergedSettings.layoutPresets !== authoritativeSettings.layoutPresets ||
          mergedSettings.layoutPresetsRevision !== authoritativeSettings.layoutPresetsRevision) {
        reconciledStale = true;
        mergedSettings = {
          ...mergedSettings,
          layoutPresets: authoritativeSettings.layoutPresets,
          layoutPresetsRevision: authoritativeSettings.layoutPresetsRevision,
        };
      }
    } else {
      mergedSettings = { ...mergedSettings, layoutPresetsRevision: incomingPresetRev };
    }

    const olderChannels: Channel[] = [];
    const renamedIds = new Set<string>();
    for (const pane of mergedSettings.panes) {
      if (!pane.channelId) continue;
      const edits = this.libraryPaneRevisions.get(pane.channelId);
      if (!edits) continue;
      const first = edits.find((entry) => entry.revision > incomingRev);
      if (first) olderChannels.push(first.previous);
      if (edits.some((entry) => entry.revision > incomingRev && entry.forceTitle)) renamedIds.add(pane.channelId);
    }
    const reconciledPanes = reconcileLibraryPanes(mergedSettings.panes, olderChannels, channels, renamedIds);
    const panes = reconciledPanes.map((pane) => {
      if (pane.volume === undefined) return pane;
      const safeVolume = clampVolume(pane.volume, 1);
      return Object.is(safeVolume, pane.volume) ? pane : { ...pane, volume: safeVolume };
    });
    if (Array.isArray(mergedSettings.layoutPresets)) {
      let presetsChanged = false;
      const clampedPresets = mergedSettings.layoutPresets.map((preset) => {
        if (!preset || !Array.isArray(preset.slots)) return preset;
        let slotsChanged = false;
        const slots = preset.slots.map((slot) => {
          if (!slot) return slot;
          const safeVolume = clampVolume(slot.volume, 1);
          if (Object.is(safeVolume, slot.volume)) return slot;
          slotsChanged = true;
          return { ...slot, volume: safeVolume };
        });
        if (!slotsChanged) return preset;
        presetsChanged = true;
        return { ...preset, slots };
      });
      if (presetsChanged) {
        mergedSettings = { ...mergedSettings, layoutPresets: clampedPresets };
      }
    }
    if (!sameList(panes, mergedSettings.panes)) reconciledStale = true;
    this.revision += 1;
    if (multiscreenChanged) {
      this.desktopMultiscreenRevision = this.revision;
    }
    if (
      options?.explicitCastTarget &&
      !staleLayoutSnapshot &&
      this.remoteCastTargetRevision <= incomingRev &&
      mergedSettings.castTargetSlotIndex !== undefined
    ) {
      this.desktopCastTargetRevision = this.revision;
    }
    this.currentState = {
      channels,
      settings: {
        ...mergedSettings,
        customGroups: authoritativeSettings.customGroups,
        hiddenDefaultGroups: authoritativeSettings.hiddenDefaultGroups,
        panes,
      },
      revision: this.revision,
      libraryRevision: this.libraryRevision,
    };
    return {
      state: this.currentState,
      revision: this.revision,
      reconciledStale,
    };
  }
}

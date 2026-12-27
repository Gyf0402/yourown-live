import {
  canonicalizeCustomLayout,
  customLayoutStructureKey,
  customLayoutsStructurallyEqual,
  getCustomLayoutSlots,
  sanitizeCustomLayout,
} from './custom-layout';
import {
  buildCanonicalUrl, buildWebRoomId, getChannelDedupKey, isLivePlatform,
  isSafeChannelId, isValidLayoutMode, isValidLiveRoomId, LAYOUT_CONFIGS, parseLiveInput,
  sanitizeXiaohongshuHostId,
} from './platforms';
import {
  BASE_PANE_SLOTS,
  MAX_DESKTOP_PANE_SLOTS,
  bumpLayoutRevision,
  clampStageDockCount,
  clampStageRowRatio,
  createEmptyPane,
  getVisibleSlotCount,
  getVisualSlotOrder,
  resolveStageDockOrder,
  resolveStageMainSlotIndex,
  sanitizeStageDockOrder,
  syncStageDockOrder,
} from './stage-layout';
import { clampVolume } from './volume';
import {
  DEFAULT_STAGE_GRID,
  sanitizeStageGridSizeOptional,
  sanitizeStageMultiscreenSettings,
} from './stage-dock-settings';
import type {
  AppSettings, Channel, CustomLayoutNode, LayoutMode, LayoutPreset, LayoutPresetSlot, LiveRoomStatus, PaneSlot, PlatformId, SplitRatios,
} from './types';

export const MAX_LAYOUT_PRESETS = 30;
export const MAX_LAYOUT_PRESET_NAME_LENGTH = 24;
export const LAYOUT_PRESET_VERSION = 1;

function cleanName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

function shortenName(name: string, limit: number): string {
  return Array.from(name).slice(0, limit).join('').trimEnd();
}

export function normalizeLayoutPresetName(raw: string): string {
  return shortenName(cleanName(raw), MAX_LAYOUT_PRESET_NAME_LENGTH);
}

export function validateLayoutPresetName(
  rawName: string, existingPresets: ReadonlyArray<LayoutPreset>, excludeId?: string
): { ok: true; name: string } | {
  ok: false; reason: 'empty' | 'too-long' | 'duplicate'; message: string; duplicatePresetId?: string;
} {
  const name = cleanName(rawName);
  if (!name) return { ok: false, reason: 'empty', message: '请输入看播分组名称' };
  if (Array.from(name).length > MAX_LAYOUT_PRESET_NAME_LENGTH) {
    return { ok: false, reason: 'too-long', message: `看播分组名称最多 ${MAX_LAYOUT_PRESET_NAME_LENGTH} 个字符` };
  }
  const duplicate = existingPresets.find((p) => p.id !== excludeId && cleanName(p.name).toLowerCase() === name.toLowerCase());
  if (duplicate) {
    return { ok: false, reason: 'duplicate', message: '已有同名看播分组', duplicatePresetId: duplicate.id };
  }
  return { ok: true, name };
}

function uniqueName(raw: string, existing: ReadonlyArray<LayoutPreset>): string {
  const names = new Set(existing.map((p) => cleanName(p.name).toLowerCase()));
  const base = normalizeLayoutPresetName(raw);
  let name = base;
  for (let n = 2; names.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = shortenName(base, MAX_LAYOUT_PRESET_NAME_LENGTH - suffix.length) + suffix;
  }
  return name;
}

function uniqueId(raw: unknown, used: ReadonlySet<string>, now: number): string {
  if (isSafeChannelId(raw) && !used.has(raw)) return raw;
  const base = `preset-${now.toString(36)}`;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

function nonNegativeInteger(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0
    ? Math.min(raw, Number.MAX_SAFE_INTEGER - 1024) : fallback;
}

export function sanitizeLayoutPresetsRevision(raw: unknown): number {
  return nonNegativeInteger(raw, 0);
}

export function normalizeWebZoom(raw: unknown): number | 'auto' | undefined {
  if (raw === 'auto') return 'auto';
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(0.35, Math.min(1.5, Math.round(raw * 20) / 20));
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function splitRatios(layout: LayoutMode, raw: unknown): SplitRatios {
  const ratios = isRecord(raw) ? raw : {};
  return {
    col: clamp(ratios.col, 20, 80, layout === '1+2' ? 64 : 50),
    row: layout === 'stage' ? clampStageRowRatio(ratios.row) : clamp(ratios.row, 20, 80, 50),
  };
}

type LayoutFields = Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'stageDockOrder'> & {
  panes?: ReadonlyArray<PaneSlot>;
};

function stageFields(settings: LayoutFields, order: ReadonlyArray<number> = []) {
  const stageDockCount = clampStageDockCount(settings.stageDockCount);
  const stageMainSlotIndex = resolveStageMainSlotIndex(settings);
  const stageDockOrder = syncStageDockOrder(order, getVisibleSlotCount({
    layout: 'stage',
    stageDockCount,
    stageMainSlotIndex,
  }), stageMainSlotIndex);
  return { stageDockCount, stageMainSlotIndex, stageDockOrder };
}

function isSparseStageInput(
  rawDockOrder: unknown,
  rawMain: unknown,
  rawDockCount: number,
  slotsLength: number
): rawDockOrder is number[] {
  if (!Array.isArray(rawDockOrder) || rawDockOrder.length !== rawDockCount) return false;
  if (typeof rawMain !== 'number' || !Number.isInteger(rawMain) || rawMain < 0 || rawMain >= slotsLength) return false;
  const maxSlots = Math.min(MAX_DESKTOP_PANE_SLOTS, slotsLength);
  if (rawMain >= maxSlots) return false;
  const seen = new Set<number>();
  for (const s of rawDockOrder) {
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 0 || s >= maxSlots || s === rawMain || seen.has(s)) {
      return false;
    }
    seen.add(s);
  }
  const denseLimit = 1 + rawDockCount;
  return rawMain >= denseLimit || rawDockOrder.some((s) => s >= denseLimit);
}

function validSolo(index: unknown, slots: ReadonlyArray<LayoutPresetSlot | null>): number | null {
  return typeof index === 'number' && Number.isInteger(index) && slots[index] ? index : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validRoom(platform: PlatformId, roomId: unknown): roomId is string {
  if (roomId === 'home') return platform === 'xiaohongshu' || platform === 'douyin';
  if (!isValidLiveRoomId(platform, roomId) || roomId === '.' || roomId === '..') return false;
  return !new Set(['directory', 'topic', 'h5', 'blanc']).has(roomId.toLowerCase());
}

function isHttpUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    return !!new URL(url).hostname;
  } catch {
    return false;
  }
}

function readTarget(raw: Record<string, unknown>) {
  const platform = raw.platform as Channel['platform'];
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (platform === 'web') {
    // 显式网页即使指向直播域名，也必须保留完整的查询参数和片段。
    return isHttpUrl(url) ? { platform, roomId: buildWebRoomId(url), url } as const : null;
  }
  if (!isLivePlatform(platform)) return null;
  const parsed = parseLiveInput(url, platform);
  const parsedRoomId = parsed.ok && parsed.platform === platform ? parsed.roomId : null;
  const roomId = validRoom(platform, raw.roomId) ? raw.roomId : parsedRoomId;
  if (!validRoom(platform, roomId)) return null;
  // 存档房号有效时，冲突或损坏的链接只能退回该房间的规范地址，并排除 directory/topic 等非直播间保留路径。
  const aligned = parsed.ok && parsedRoomId?.toLowerCase() === roomId.toLowerCase();
  const canonicalUrl = aligned ? parsed.url : buildCanonicalUrl(platform, roomId);
  const verified = parseLiveInput(canonicalUrl, platform);
  if (!verified.ok || verified.platform !== platform || verified.roomId.toLowerCase() !== roomId.toLowerCase()) {
    return null;
  }
  return {
    platform, roomId,
    hostId: platform === 'xiaohongshu' && roomId !== 'home' ? sanitizeXiaohongshuHostId(raw.hostId) : undefined,
    url: canonicalUrl,
  };
}

function sanitizeSlot(raw: unknown, index: number): LayoutPresetSlot | null {
  if (!isRecord(raw)) return null;
  const target = readTarget(raw);
  if (!target) return null;
  const web = target.platform === 'web';
  const ua = raw.webUserAgentMode;
  const zoom = raw.webZoom;
  return {
    ...target,
    channelId: isSafeChannelId(raw.channelId) ? raw.channelId : null,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : target.roomId,
    mode: raw.mode === 'full' ? 'full' : 'pure',
    muted: typeof raw.muted === 'boolean' ? raw.muted : index !== 0,
    volume: clampVolume(raw.volume, 1),
    fitMode: raw.fitMode === 'cover' ? 'cover' : 'contain',
    danmakuEnabled: typeof raw.danmakuEnabled === 'boolean' ? raw.danmakuEnabled : undefined,
    webZoom: web ? normalizeWebZoom(zoom) : undefined,
    webUserAgentMode: web && (ua === 'desktop' || ua === 'mobile') ? ua : undefined,
  };
}

function sanitizePreset(raw: unknown, used: ReadonlySet<string>, now: number): LayoutPreset | null {
  if (!isRecord(raw) || raw.version !== LAYOUT_PRESET_VERSION || !isValidLayoutMode(raw.layout) ||
      typeof raw.name !== 'string' || !Array.isArray(raw.slots)) return null;
  const name = normalizeLayoutPresetName(raw.name);
  if (!name) return null;
  const { layout, slots: items } = raw;
  const createdAt = nonNegativeInteger(raw.createdAt, now);

  if (layout === 'custom') {
    const rawTree = sanitizeCustomLayout(raw.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (!rawTree) return null;
    const { tree, newToOld } = canonicalizeCustomLayout(rawTree);
    const slots = newToOld.map((oldSlot, newSlot) => sanitizeSlot(items[oldSlot], newSlot));
    if (!slots.some(Boolean)) return null;
    const rawSoloIdx = typeof raw.soloSlotIndex === 'number' && Number.isInteger(raw.soloSlotIndex)
      ? newToOld.indexOf(raw.soloSlotIndex)
      : -1;
    return {
      id: uniqueId(raw.id, used, now),
      name,
      version: LAYOUT_PRESET_VERSION,
      layout,
      splitRatios: splitRatios(layout, raw.splitRatios),
      customLayout: tree,
      soloSlotIndex: rawSoloIdx >= 0 && slots[rawSoloIdx] ? rawSoloIdx : null,
      slots,
      createdAt,
      updatedAt: nonNegativeInteger(raw.updatedAt, createdAt),
    };
  }

  if (layout === 'stage') {
    const dockCount = clampStageDockCount(raw.stageDockCount);
    const preferredStageGrid = sanitizeStageGridSizeOptional(raw.preferredStageGrid);
    if (isSparseStageInput(raw.stageDockOrder, raw.stageMainSlotIndex, dockCount, items.length)) {
      const order = [raw.stageMainSlotIndex as number, ...raw.stageDockOrder];
      const slots = order.map((oldSlot, newSlot) => sanitizeSlot(items[oldSlot], newSlot));
      if (!slots.some(Boolean)) return null;
      const rawSoloIdx = typeof raw.soloSlotIndex === 'number' && Number.isInteger(raw.soloSlotIndex)
        ? order.indexOf(raw.soloSlotIndex)
        : -1;
      return {
        id: uniqueId(raw.id, used, now),
        name,
        version: LAYOUT_PRESET_VERSION,
        layout,
        splitRatios: splitRatios(layout, raw.splitRatios),
        stageDockCount: dockCount,
        stageMainSlotIndex: 0,
        stageDockOrder: Array.from({ length: dockCount }, (_, i) => i + 1),
        ...(preferredStageGrid ? { preferredStageGrid } : {}),
        soloSlotIndex: rawSoloIdx >= 0 && slots[rawSoloIdx] ? rawSoloIdx : null,
        slots,
        createdAt,
        updatedAt: nonNegativeInteger(raw.updatedAt, createdAt),
      };
    }
    const fields = {
      layout,
      stageDockCount: dockCount,
      stageMainSlotIndex: typeof raw.stageMainSlotIndex === 'number' ? raw.stageMainSlotIndex : undefined,
    };
    const slots = Array.from({ length: getVisibleSlotCount(fields) }, (_, i) => sanitizeSlot(items[i], i));
    if (!slots.some(Boolean)) return null;
    return {
      id: uniqueId(raw.id, used, now),
      name,
      version: LAYOUT_PRESET_VERSION,
      layout,
      splitRatios: splitRatios(layout, raw.splitRatios),
      ...stageFields(fields, Array.isArray(raw.stageDockOrder) ? raw.stageDockOrder : []),
      ...(preferredStageGrid ? { preferredStageGrid } : {}),
      soloSlotIndex: validSolo(raw.soloSlotIndex, slots),
      slots,
      createdAt,
      updatedAt: nonNegativeInteger(raw.updatedAt, createdAt),
    };
  }

  const slots = Array.from({ length: getVisibleSlotCount({ layout }) }, (_, i) => sanitizeSlot(items[i], i));
  if (!slots.some(Boolean)) return null;
  const dualSplitReversed = (layout === '1x2' || layout === '2x1') && raw.dualSplitReversed === true ? true : undefined;
  return {
    id: uniqueId(raw.id, used, now), name, version: LAYOUT_PRESET_VERSION, layout,
    splitRatios: splitRatios(layout, raw.splitRatios),
    ...(dualSplitReversed ? { dualSplitReversed } : {}),
    soloSlotIndex: validSolo(raw.soloSlotIndex, slots), slots,
    createdAt, updatedAt: nonNegativeInteger(raw.updatedAt, createdAt),
  };
}

export function sanitizeLayoutPresets(raw: unknown): LayoutPreset[] {
  if (!Array.isArray(raw)) return [];
  const result: LayoutPreset[] = [];
  const used = new Set<string>();
  for (const item of raw) {
    const preset = sanitizePreset(item, used, 0);
    if (!preset) continue;
    preset.name = uniqueName(preset.name, result);
    used.add(preset.id);
    result.push(preset);
    if (result.length === MAX_LAYOUT_PRESETS) break;
  }
  return result;
}

type Target = Pick<LayoutPresetSlot, 'channelId' | 'platform' | 'roomId' | 'hostId' | 'url' | 'title'>;
type Room = Pick<Target, 'platform' | 'roomId' | 'url'>;

function sameRoom(a: Room, b: Room): boolean {
  return a.platform === b.platform && getChannelDedupKey(a) === getChannelDedupKey(b);
}

function matchesBookmark(slot: Target, channel: Channel): boolean {
  if (sameRoom(slot, channel)) return true;
  if (slot.platform !== 'xiaohongshu' || channel.platform !== 'xiaohongshu' ||
      slot.roomId === 'home' || channel.roomId === 'home') return false;
  const hostId = sanitizeXiaohongshuHostId(slot.hostId);
  return !!hostId && hostId === sanitizeXiaohongshuHostId(channel.hostId);
}

// 旧收藏备份允许房号和网址独立写入，不能让错误链接绕过快照校验。
function hasConsistentUrl(channel: Channel): boolean {
  if (!isHttpUrl(channel.url)) return false;
  if (channel.platform === 'web') return true;
  const parsed = parseLiveInput(channel.url, channel.platform);
  return parsed.ok && sameRoom(parsed, channel) && validRoom(channel.platform, parsed.roomId);
}

function bookmarkTarget(channel: Channel): Target {
  return {
    channelId: channel.id, platform: channel.platform, roomId: channel.roomId,
    hostId: channel.platform === 'xiaohongshu' ? sanitizeXiaohongshuHostId(channel.hostId) : undefined,
    url: channel.url, title: channel.name,
  };
}

interface ChannelLookupIndex {
  byId: Map<string, Channel>;
  byDedupKey: Map<string, Channel>;
  byXhsHostId: Map<string, Channel>;
}

const channelIndexCache = new WeakMap<ReadonlyArray<Channel>, ChannelLookupIndex>();

function isResolvableChannel(channel: unknown): channel is Channel {
  return isRecord(channel) &&
    typeof channel.id === 'string' &&
    typeof channel.platform === 'string' &&
    (channel.platform === 'web' || isLivePlatform(channel.platform as Channel['platform'])) &&
    typeof channel.roomId === 'string' &&
    typeof channel.url === 'string' &&
    typeof channel.name === 'string';
}

function getChannelIndex(channels: ReadonlyArray<Channel>): ChannelLookupIndex {
  const cached = channelIndexCache.get(channels);
  if (cached) return cached;
  const byId = new Map<string, Channel>();
  const byDedupKey = new Map<string, Channel>();
  const byXhsHostId = new Map<string, Channel>();
  for (const channel of channels) {
    if (!isResolvableChannel(channel) || !hasConsistentUrl(channel)) continue;
    if (!byId.has(channel.id)) byId.set(channel.id, channel);
    const key = getChannelDedupKey(channel);
    if (!byDedupKey.has(key)) byDedupKey.set(key, channel);
    if (channel.platform === 'xiaohongshu' && channel.roomId.trim().toLowerCase() !== 'home') {
      const hostId = sanitizeXiaohongshuHostId(channel.hostId);
      if (hostId && !byXhsHostId.has(hostId)) byXhsHostId.set(hostId, channel);
    }
  }
  const index = { byId, byDedupKey, byXhsHostId };
  channelIndexCache.set(channels, index);
  return index;
}

function hasSignedXiaohongshuUrl(rawUrl: string, roomId: string): boolean {
  return getSignedXiaohongshuToken(rawUrl, roomId) !== null;
}

function getSignedXiaohongshuToken(rawUrl: string, roomId: string): string | null {
  try {
    const parsedUrl = new URL(rawUrl);
    const token = parsedUrl.searchParams.get('xsec_token')?.trim();
    if (!token) return null;
    const parsed = parseLiveInput(parsedUrl.href, 'xiaohongshu');
    return parsed.ok && parsed.platform === 'xiaohongshu' && parsed.roomId.toLowerCase() === roomId.toLowerCase()
      ? token : null;
  } catch {
    return null;
  }
}

export function resolvePresetSlot(
  slot: LayoutPresetSlot, channels: ReadonlyArray<Channel>
): Target & { matchedChannel: Channel | null; usedFallbackSnapshot: boolean } {
  const index = getChannelIndex(channels);
  const byId = slot.channelId ? index.byId.get(slot.channelId) : undefined;
  let matchedChannel: Channel | undefined = byId && matchesBookmark(slot, byId) ? byId : undefined;
  if (!matchedChannel) {
    matchedChannel = index.byDedupKey.get(getChannelDedupKey(slot));
  }
  if (!matchedChannel && slot.platform === 'xiaohongshu' && slot.roomId.trim().toLowerCase() !== 'home') {
    const hostId = sanitizeXiaohongshuHostId(slot.hostId);
    if (hostId) matchedChannel = index.byXhsHostId.get(hostId);
  }
  if (matchedChannel && hasConsistentUrl(matchedChannel)) {
    const target = bookmarkTarget(matchedChannel);
    if (
      target.platform === 'xiaohongshu' &&
      target.roomId.toLowerCase() === slot.roomId.toLowerCase() &&
      hasSignedXiaohongshuUrl(slot.url, target.roomId) &&
      !hasSignedXiaohongshuUrl(target.url, target.roomId)
    ) {
      target.url = slot.url;
    }
    return { ...target, matchedChannel, usedFallbackSnapshot: false };
  }
  const { platform, roomId, hostId, url, title } = slot;
  return { channelId: null, platform, roomId, hostId, url, title, matchedChannel: null, usedFallbackSnapshot: true };
}

function captureSlot(pane: PaneSlot, channels: ReadonlyArray<Channel>): LayoutPresetSlot | null {
  if (!pane?.url) return null;
  const slot = sanitizeSlot(pane, pane.slotIndex);
  if (!slot) return null;
  const { channelId, hostId, title } = resolvePresetSlot(slot, channels);
  // 快照保留当前入口，旧网页收藏的短房号及其他场次的签名地址不能覆盖它。
  return { ...slot, channelId, hostId, title };
}

export function suggestLayoutPresetName(
  settings: AppSettings, stageDockOrder: ReadonlyArray<number>, channels: ReadonlyArray<Channel>,
  existingPresets: ReadonlyArray<LayoutPreset>
): string {
  const order = getVisualSlotOrder(settings, stageDockOrder);
  const names = order.map((i) => settings.panes[i] && captureSlot(settings.panes[i], channels)?.title).filter(Boolean);
  return uniqueName(names.join(' / ') || LAYOUT_CONFIGS[settings.layout].label, existingPresets);
}

export function captureLayoutPreset({
  name, settings, stageDockOrder, channels, existingId, createdAt, now = Date.now(),
}: {
  name: string; settings: AppSettings; stageDockOrder: ReadonlyArray<number>; channels: ReadonlyArray<Channel>;
  existingId?: string; createdAt?: number; now?: number;
}): { ok: true; preset: LayoutPreset } | { ok: false; error: string } {
  const { layout, layoutPresets = [] } = settings;
  const checked = validateLayoutPresetName(name, layoutPresets, existingId);
  const presetId = uniqueId(existingId, new Set(layoutPresets.filter((p) => p.id !== existingId).map((p) => p.id)), now);

  if (layout === 'custom') {
    const sanitizedTree = sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (!sanitizedTree) {
      return { ok: false, error: '当前自定义布局结构异常，无法保存看播分组' };
    }
    const { tree, oldToNew, newToOld } = canonicalizeCustomLayout(sanitizedTree);
    const slots = newToOld.map((oldSlot) => {
      const pane = settings.panes[oldSlot];
      return pane ? captureSlot(pane, channels) : null;
    });
    if (!slots.some(Boolean)) {
      return { ok: false, error: '当前没有正在打开的直播间或网页，无法保存看播分组' };
    }
    if (!checked.ok) return { ok: false, error: checked.message };
    const mappedSolo = settings.soloSlotIndex === null ? null : (oldToNew.get(settings.soloSlotIndex) ?? null);
    return {
      ok: true,
      preset: {
        id: presetId,
        name: checked.name,
        version: LAYOUT_PRESET_VERSION,
        layout,
        splitRatios: splitRatios(layout, settings.splitRatios),
        customLayout: tree,
        soloSlotIndex: validSolo(mappedSolo, slots),
        slots,
        createdAt: createdAt ?? now,
        updatedAt: now,
      },
    };
  }

  if (layout === 'stage') {
    const main = resolveStageMainSlotIndex(settings);
    const dockOrder = resolveStageDockOrder(settings, stageDockOrder);
    const preferredStageGrid = sanitizeStageGridSizeOptional(settings.stageMultiscreen?.grid);
    const denseCount = 1 + dockOrder.length;
    const isSparse = main >= denseCount || dockOrder.some((s) => s >= denseCount);
    if (isSparse) {
      const visualOrder = [main, ...dockOrder];
      const oldToNew = new Map(visualOrder.map((oldSlot, newSlot) => [oldSlot, newSlot]));
      const slots = visualOrder.map((oldSlot) => {
        const pane = settings.panes[oldSlot];
        return pane ? captureSlot(pane, channels) : null;
      });
      if (!slots.some(Boolean)) {
        return { ok: false, error: '当前没有正在打开的直播间或网页，无法保存看播分组' };
      }
      if (!checked.ok) return { ok: false, error: checked.message };
      const mappedSolo = settings.soloSlotIndex === null ? null : (oldToNew.get(settings.soloSlotIndex) ?? null);
      return {
        ok: true,
        preset: {
          id: presetId,
          name: checked.name,
          version: LAYOUT_PRESET_VERSION,
          layout,
          splitRatios: splitRatios(layout, settings.splitRatios),
          stageDockCount: dockOrder.length,
          stageMainSlotIndex: 0,
          stageDockOrder: Array.from({ length: dockOrder.length }, (_, i) => i + 1),
          ...(preferredStageGrid ? { preferredStageGrid } : {}),
          soloSlotIndex: validSolo(mappedSolo, slots),
          slots,
          createdAt: createdAt ?? now,
          updatedAt: now,
        },
      };
    }
    const slots = Array.from({ length: denseCount }, (_, i) => {
      const pane = settings.panes[i];
      return pane ? captureSlot(pane, channels) : null;
    });
    if (!slots.some(Boolean)) {
      return { ok: false, error: '当前没有正在打开的直播间或网页，无法保存看播分组' };
    }
    if (!checked.ok) return { ok: false, error: checked.message };
    return {
      ok: true,
      preset: {
        id: presetId,
        name: checked.name,
        version: LAYOUT_PRESET_VERSION,
        layout,
        splitRatios: splitRatios(layout, settings.splitRatios),
        stageDockCount: dockOrder.length,
        stageMainSlotIndex: main,
        stageDockOrder: dockOrder,
        ...(preferredStageGrid ? { preferredStageGrid } : {}),
        soloSlotIndex: validSolo(settings.soloSlotIndex, slots),
        slots,
        createdAt: createdAt ?? now,
        updatedAt: now,
      },
    };
  }

  const slots = Array.from({ length: getVisibleSlotCount(settings) }, (_, i) => {
    const pane = settings.panes[i];
    return pane ? captureSlot(pane, channels) : null;
  });
  if (!slots.some(Boolean)) {
    return { ok: false, error: '当前没有正在打开的直播间或网页，无法保存看播分组' };
  }
  if (!checked.ok) return { ok: false, error: checked.message };
  const dualSplitReversed = (layout === '1x2' || layout === '2x1') && settings.dualSplitReversed === true ? true : undefined;
  return {
    ok: true,
    preset: {
      id: presetId,
      name: checked.name, version: LAYOUT_PRESET_VERSION, layout,
      splitRatios: splitRatios(layout, settings.splitRatios),
      ...(dualSplitReversed ? { dualSplitReversed } : {}),
      soloSlotIndex: validSolo(settings.soloSlotIndex, slots), slots,
      createdAt: createdAt ?? now, updatedAt: now,
    },
  };
}

export interface LayoutPresetApplyPlan {
  settings: AppSettings;
  stageDockOrder: number[];
  visibleSlotCount: number;
  activeSlotIndex: number;
  invalidatedSlots: number[];
  preservedPlaybackSlots: number[];
  fallbackSlotCount: number;
  castImpact: { affected: boolean; slotIndex: number; fromTitle: string; toTitle: string | null } | null;
}

function emptyPane(slotIndex: number): PaneSlot {
  return createEmptyPane(slotIndex, slotIndex !== 0);
}

export function buildLayoutPresetPlan({
  currentSettings, preset, channels, castTargetSlotIndex, castActive,
}: {
  currentSettings: AppSettings; currentStageDockOrder: ReadonlyArray<number>; preset: LayoutPreset;
  channels: ReadonlyArray<Channel>; castTargetSlotIndex?: number | null; castActive?: boolean;
}): LayoutPresetApplyPlan {
  const customTree: CustomLayoutNode | null = preset.layout === 'custom'
    ? sanitizeCustomLayout(preset.customLayout, MAX_DESKTOP_PANE_SLOTS)
    : null;
  const stage = preset.layout === 'stage'
    ? (() => {
        const dockCount = clampStageDockCount(preset.stageDockCount);
        const maxSlots = Math.min(MAX_DESKTOP_PANE_SLOTS, Math.max(1 + dockCount, preset.slots.length));
        const mainSlot = resolveStageMainSlotIndex({
          layout: 'stage',
          stageDockCount: dockCount,
          stageMainSlotIndex: preset.stageMainSlotIndex,
          stageDockOrder: preset.stageDockOrder,
          panes: Array.from({ length: maxSlots }, (_, i) => emptyPane(i)),
        });
        const dockOrder = preset.stageDockOrder && preset.stageDockOrder.length > 0
          ? sanitizeStageDockOrder(preset.stageDockOrder, maxSlots, mainSlot)
          : [];
        const resolvedDockOrder = dockOrder.length > 0
          ? dockOrder
          : stageFields({ layout: 'stage', stageDockCount: dockCount, stageMainSlotIndex: mainSlot }, []).stageDockOrder;
        return {
          stageDockCount: resolvedDockOrder.length,
          stageMainSlotIndex: mainSlot,
          stageDockOrder: resolvedDockOrder,
        };
      })()
    : null;

  const visualOrder = preset.layout === 'custom' && customTree
    ? getCustomLayoutSlots(customTree)
    : stage
      ? [stage.stageMainSlotIndex, ...stage.stageDockOrder]
      : getVisualSlotOrder(preset);
  const visibleSlotCount = visualOrder.length;
  const visibleSet = new Set(visualOrder);
  const requiredSlotCount = visualOrder.reduce((max, s) => Math.max(max, s + 1), 1);
  const totalSlots = Math.min(
    MAX_DESKTOP_PANE_SLOTS,
    Math.max(currentSettings.panes.length, BASE_PANE_SLOTS, requiredSlotCount)
  );

  const preservedPlaybackSlots: number[] = [];
  let fallbackSlotCount = 0;
  let castImpact: LayoutPresetApplyPlan['castImpact'] = null;
  const invalidatedSlots = Array.from({ length: totalSlots }, (_, i) => i);
  const panes = invalidatedSlots.map((slotIndex): PaneSlot => {
    const current = currentSettings.panes[slotIndex] ?? emptyPane(slotIndex);
    if (!visibleSet.has(slotIndex)) return current;
    const slot = preset.slots[slotIndex];
    const target = slot && resolvePresetSlot(slot, channels);
    // 主播可以续接新场次，但播放线路和投屏目标必须按实际房间判断。
    const previous = sanitizeSlot(current, slotIndex);
    const unchanged = target ? !!previous && sameRoom(previous, target) : !current.url;
    if (castActive && castTargetSlotIndex === slotIndex && !unchanged) {
      castImpact = { affected: true, slotIndex, fromTitle: current.title, toTitle: target?.title ?? null };
    }
    if (!slot || !target) return emptyPane(slotIndex);
    if (target.usedFallbackSnapshot) fallbackSlotCount++;
    const { channelId, url, platform, title } = target;
    const { mode, muted, volume, fitMode, danmakuEnabled, webZoom, webUserAgentMode } = slot;
    const pane: PaneSlot = {
      slotIndex, channelId, url, platform, title, mode, muted, volume: clampVolume(volume, 1), fitMode, danmakuEnabled, webZoom, webUserAgentMode,
    };
    const keepSignedXhsUrl = target.platform === 'xiaohongshu' && previous &&
      previous.roomId.toLowerCase() === target.roomId.toLowerCase() &&
      getSignedXiaohongshuToken(current.url ?? '', target.roomId) !== null;
    const effectiveUrl = keepSignedXhsUrl ? current.url! : url;
    pane.url = effectiveUrl;
    const samePlayback = unchanged && current.mode === mode &&
      (current.mode !== 'full' || current.url === effectiveUrl);
    if (samePlayback) {
      preservedPlaybackSlots.push(slotIndex);
      pane.preferredQualityId = current.preferredQualityId;
      pane.preferredLineId = current.preferredLineId;
    }
    return pane;
  });

  const validSoloSlot = typeof preset.soloSlotIndex === 'number' &&
    Number.isInteger(preset.soloSlotIndex) &&
    visibleSet.has(preset.soloSlotIndex) &&
    Boolean(preset.slots[preset.soloSlotIndex])
    ? preset.soloSlotIndex
    : null;

  const firstOccupiedVisual = visualOrder.find((s) => Boolean(panes[s]?.url));
  const activeSlotIndex = stage?.stageMainSlotIndex ?? firstOccupiedVisual ?? visualOrder[0] ?? 0;
  const preferredStageGrid = stage ? sanitizeStageGridSizeOptional(preset.preferredStageGrid) : undefined;
  const nextStageMultiscreen = preferredStageGrid
    ? {
        ...sanitizeStageMultiscreenSettings(currentSettings.stageMultiscreen),
        grid: preferredStageGrid,
      }
    : currentSettings.stageMultiscreen;

  return {
    settings: {
      ...currentSettings,
      layout: preset.layout,
      panes,
      splitRatios: splitRatios(preset.layout, preset.splitRatios),
      dualSplitReversed: (preset.layout === '1x2' || preset.layout === '2x1') && preset.dualSplitReversed === true
        ? true
        : undefined,
      customLayout: customTree ?? undefined,
      lastStageSnapshot: undefined,
      ...(stage && {
        stageDockCount: stage.stageDockCount,
        stageMainSlotIndex: stage.stageMainSlotIndex,
        stageDockOrder: stage.stageDockOrder,
      }),
      ...(nextStageMultiscreen !== undefined ? { stageMultiscreen: nextStageMultiscreen } : {}),
      soloSlotIndex: validSoloSlot,
      layoutRevision: bumpLayoutRevision(currentSettings),
    },
    stageDockOrder: stage?.stageDockOrder ?? [],
    visibleSlotCount,
    activeSlotIndex,
    invalidatedSlots,
    preservedPlaybackSlots,
    fallbackSlotCount,
    castImpact,
  };
}

const SPLIT_AXES: Record<LayoutMode, Array<keyof SplitRatios>> = {
  '1x1': [], '1x2': ['col'], '2x1': ['row'], '1+2': ['col', 'row'], '2x2': ['col', 'row'], stage: ['row'], custom: [],
};

export function matchesLayoutPreset(
  settings: AppSettings, stageDockOrder: ReadonlyArray<number>, preset: LayoutPreset, channels: ReadonlyArray<Channel>
): boolean {
  const { layout } = settings;
  if (layout !== preset.layout) return false;
  if ((layout === '1x2' || layout === '2x1') && Boolean(settings.dualSplitReversed) !== Boolean(preset.dualSplitReversed)) {
    return false;
  }
  if (layout === 'custom') {
    const curTree = sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS);
    const expTree = sanitizeCustomLayout(preset.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (!curTree || !expTree || !customLayoutsStructurallyEqual(curTree, expTree, 0.01)) return false;
    const curSlots = getCustomLayoutSlots(curTree);
    const expSlots = getCustomLayoutSlots(expTree);
    if (curSlots.length !== expSlots.length) return false;
    for (let i = 0; i < curSlots.length; i += 1) {
      const slot = preset.slots[expSlots[i]];
      const pane = settings.panes[curSlots[i]];
      if (!slot && !pane?.url) continue;
      const room = sanitizeSlot(pane, curSlots[i]);
      if (!slot || !room || !sameRoom(room, resolvePresetSlot(slot, channels))) return false;
    }
    return true;
  }
  if (layout === 'stage') {
    const curMain = resolveStageMainSlotIndex(settings);
    const hasOwnOrder = Array.isArray(settings.stageDockOrder) && settings.stageDockOrder.length > 0;
    const curDock = hasOwnOrder
      ? resolveStageDockOrder(settings)
      : stageFields(settings, stageDockOrder).stageDockOrder;
    const presetPaneLen = Math.max(BASE_PANE_SLOTS, preset.slots.length);
    const expMain = resolveStageMainSlotIndex({
      layout: 'stage',
      stageDockCount: preset.stageDockCount,
      stageMainSlotIndex: preset.stageMainSlotIndex,
      stageDockOrder: preset.stageDockOrder,
      panes: Array.from({ length: presetPaneLen }, (_, i) => emptyPane(i)),
    });
    const expDock = resolveStageDockOrder({
      layout: 'stage',
      stageDockCount: preset.stageDockCount,
      stageMainSlotIndex: expMain,
      stageDockOrder: preset.stageDockOrder,
      panes: Array.from({ length: presetPaneLen }, (_, i) => emptyPane(i)),
    });
    if (curDock.length !== expDock.length) return false;
    if (preset.preferredStageGrid) {
      const curGrid = sanitizeStageGridSizeOptional(settings.stageMultiscreen?.grid) ?? DEFAULT_STAGE_GRID;
      if (
        curGrid.rows !== preset.preferredStageGrid.rows ||
        curGrid.cols !== preset.preferredStageGrid.cols
      ) {
        return false;
      }
    }
    const currentRatios = splitRatios(layout, settings.splitRatios);
    const expectedRatios = splitRatios(layout, preset.splitRatios);
    if (Math.abs(currentRatios.row - expectedRatios.row) > 1) return false;
    const curOrder = [curMain, ...curDock];
    const expOrder = [expMain, ...expDock];
    for (let i = 0; i < curOrder.length; i += 1) {
      const slot = preset.slots[expOrder[i]];
      const pane = settings.panes[curOrder[i]];
      if (!slot && !pane?.url) continue;
      const room = sanitizeSlot(pane, curOrder[i]);
      if (!slot || !room || !sameRoom(room, resolvePresetSlot(slot, channels))) return false;
    }
    return true;
  }
  const current = splitRatios(layout, settings.splitRatios);
  const expected = splitRatios(layout, preset.splitRatios);
  if (SPLIT_AXES[layout].some((axis) => Math.abs(current[axis] - expected[axis]) > 1)) return false;
  for (let i = 0; i < getVisibleSlotCount(settings); i++) {
    const slot = preset.slots[i];
    const pane = settings.panes[i];
    if (!slot && !pane?.url) continue;
    const room = sanitizeSlot(pane, i);
    if (!slot || !room || !sameRoom(room, resolvePresetSlot(slot, channels))) return false;
  }
  return true;
}

export interface LayoutPresetSummary {
  titles: string[];
  stageMainTitle: string | null;
  roomCount: number;
  webCount: number;
  liveCount?: number;
  liveTotal?: number;
}

export function summarizeLayoutPreset(
  preset: LayoutPreset, channels: ReadonlyArray<Channel>, liveStatuses?: Record<string, LiveRoomStatus>
): LayoutPresetSummary {
  const targets = preset.slots.map((slot) => slot && resolvePresetSlot(slot, channels));
  const main = preset.layout === 'stage' ? resolveStageMainSlotIndex(preset) : null;
  const titles: string[] = [];
  let webCount = 0;
  let liveCount = 0;
  let known = true;
  for (const target of targets) {
    if (!target) continue;
    titles.push(target.title);
    if (target.platform === 'web') {
      webCount++;
      continue;
    }
    const status = target.channelId ? liveStatuses?.[target.channelId] : undefined;
    if (!status || status.stale || target.roomId === 'home' ||
        (status.roomId !== undefined && status.roomId.toLowerCase() !== target.roomId.toLowerCase())) known = false;
    else if (status.status === 'live' || status.status === 'replay') liveCount++;
    else if (status.status !== 'offline') known = false;
  }
  const liveTotal = titles.length - webCount;
  return {
    titles, stageMainTitle: main === null ? null : targets[main]?.title ?? null,
    roomCount: titles.length, webCount,
    ...(known && liveTotal > 0 ? { liveCount, liveTotal } : {}),
  };
}

function withPresets(settings: AppSettings, layoutPresets: LayoutPreset[]): AppSettings {
  const revision = sanitizeLayoutPresetsRevision(settings.layoutPresetsRevision);
  return {
    ...settings, layoutPresets,
    layoutPresetsRevision: revision >= Number.MAX_SAFE_INTEGER ? revision : revision + 1,
  };
}

export function upsertLayoutPreset(settings: AppSettings, preset: LayoutPreset): AppSettings {
  const existing = settings.layoutPresets ?? [];
  const previous = existing.find((p) => p.id === preset.id);
  if (!previous && existing.length >= MAX_LAYOUT_PRESETS) return settings;
  const checked = validateLayoutPresetName(preset.name, existing, preset.id);
  if (!checked.ok) return settings;
  const updated = { ...preset, name: checked.name, createdAt: previous?.createdAt ?? preset.createdAt };
  return withPresets(settings, [updated, ...existing.filter((p) => p.id !== preset.id)]);
}

export function renameLayoutPreset(settings: AppSettings, id: string, name: string, now = Date.now()): AppSettings {
  const preset = settings.layoutPresets?.find((p) => p.id === id);
  if (!preset || preset.name === cleanName(name)) return settings;
  return upsertLayoutPreset(settings, { ...preset, name, updatedAt: now });
}

export function deleteLayoutPreset(settings: AppSettings, id: string): AppSettings {
  const existing = settings.layoutPresets ?? [];
  const next = existing.filter((p) => p.id !== id);
  return next.length === existing.length ? settings : withPresets(settings, next);
}

// 导入按恢复结果去重。忽略分组名、收藏 ID、标题和时间，保留会影响恢复的槽位偏好。
function presetContentKey(preset: LayoutPreset, channels: ReadonlyArray<Channel>): string {
  const { layout } = preset;
  const customTree = layout === 'custom' ? sanitizeCustomLayout(preset.customLayout, MAX_DESKTOP_PANE_SLOTS) : null;
  const slots = preset.slots.map((slot) => slot && [
    getChannelDedupKey(resolvePresetSlot(slot, channels)), slot.mode, slot.muted, slot.volume,
    slot.fitMode, slot.danmakuEnabled, slot.webZoom ?? 'auto', slot.webUserAgentMode ?? 'desktop',
    slot.platform === 'xiaohongshu' ? getSignedXiaohongshuToken(resolvePresetSlot(slot, channels).url, slot.roomId) ?? '' : '',
  ]);
  return JSON.stringify([
    layout,
    SPLIT_AXES[layout].map((axis) => preset.splitRatios[axis]),
    (layout === '1x2' || layout === '2x1') && Boolean(preset.dualSplitReversed),
    layout === 'custom' && customTree ? customLayoutStructureKey(customTree) : false,
    layout === 'stage' && stageFields(preset, preset.stageDockOrder),
    layout === 'stage' && preset.preferredStageGrid
      ? [preset.preferredStageGrid.rows, preset.preferredStageGrid.cols]
      : null,
    preset.soloSlotIndex,
    slots,
  ]);
}

export function mergeImportedLayoutPresets(
  existing: ReadonlyArray<LayoutPreset>, rawImported: unknown, channels: ReadonlyArray<Channel>, now = Date.now()
): { presets: LayoutPreset[]; added: number; skipped: number; limitSkipped: number } {
  const presets = [...existing];
  const used = new Set(existing.map((p) => p.id));
  const keys = new Set(existing.map((p) => presetContentKey(p, channels)));
  let skipped = 0;
  let limitSkipped = 0;
  // 逐条清洗，避免提前截断导致重复项占用名额或遗漏超限计数。
  for (const raw of Array.isArray(rawImported) ? rawImported : []) {
    const preset = sanitizePreset(raw, used, now);
    if (!preset) {
      skipped++;
      continue;
    }
    const key = presetContentKey(preset, channels);
    if (keys.has(key)) {
      skipped++;
      continue;
    }
    if (presets.length >= MAX_LAYOUT_PRESETS) {
      limitSkipped++;
      continue;
    }
    preset.slots = preset.slots.map((slot) => {
      if (!slot) return null;
      const resolved = resolvePresetSlot(slot, channels);
      return { ...slot, channelId: resolved.channelId, hostId: resolved.hostId };
    });
    preset.name = uniqueName(preset.name, presets);
    used.add(preset.id);
    keys.add(key);
    presets.push(preset);
  }
  return { presets, added: presets.length - existing.length, skipped, limitSkipped };
}

export function applyImportedLayoutPresets(
  settings: AppSettings, rawImported: unknown, channels: ReadonlyArray<Channel>, now?: number
): { settings: AppSettings; added: number; skipped: number; limitSkipped: number } {
  const { presets, added, skipped, limitSkipped } = mergeImportedLayoutPresets(
    settings.layoutPresets ?? [], rawImported, channels, now
  );
  return { settings: added ? withPresets(settings, presets) : settings, added, skipped, limitSkipped };
}

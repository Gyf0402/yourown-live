import {
  PLATFORMS,
  PLATFORM_LIST,
  buildCanonicalUrl,
  getChannelDedupKey,
  getChannelPlatformMeta,
  isLivePlatform,
  isValidXiaohongshuRoomId,
  parseLiveInput,
  sanitizeXiaohongshuHostId,
} from './platforms';
import type {
  Channel,
  ChannelPlatform,
  DailyWatchBucket,
  LiveRoomStatus,
  LiveStatusState,
  PlatformId,
  StreamerWatchRecord,
  WatchLeaderboardSort,
  WatchStatsPeriod,
  WatchStatsStore,
  WatchStatsTotals,
} from './types';

export const WATCH_STATS_SCHEMA_VERSION = 1 as const;
export const WATCH_STATS_BACKUP_SCHEMA = 'yourown-live-watch-stats-v1' as const;
export const MAX_DAILY_BUCKET_RETENTION_DAYS = 366;
export const MAX_CONTINUOUS_TICK_SECONDS = 15;
export const SESSION_MERGE_GAP_MS = 5 * 60 * 1000;
export const MIN_SESSION_COUNT_SECONDS = 5;

export interface ActiveWatchPaneInput {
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
}

export interface ActiveWatchSessionState {
  lastSeenAt: number;
  currentSessionSeconds: number;
  countedInStore: boolean;
}

export interface WatchTrendBar {
  key: string;
  label: string;
  fullLabel: string;
  seconds: number;
  wallClockSeconds: number;
  byPlatform: Partial<Record<PlatformId, number>>;
  isToday?: boolean;
}

export interface PlatformWatchBreakdownItem {
  platform: PlatformId;
  name: string;
  shortName: string;
  color: string;
  bgTint: string;
  seconds: number;
  sharePct: number;
  streamerCount: number;
}

export interface WatchHabitPersona {
  id: 'night-owl' | 'early-bird' | 'lunch-break' | 'afternoon' | 'prime-time' | 'newcomer';
  label: string;
  windowLabel: string;
  peakHour: number | null;
}

export interface StreamerLeaderboardItem {
  key: string;
  memberKeys: string[];
  platform: PlatformId;
  roomId: string;
  hostId?: string;
  displayName: string;
  lastTitle?: string;
  category?: string;
  group?: string;
  url: string;
  channelId: string | null;
  isBookmarked: boolean;
  liveState: LiveStatusState;
  isCurrentlyWatching: boolean;
  currentSessionSeconds: number;
  periodSeconds: number;
  periodUnmutedSeconds: number;
  allTimeSeconds: number;
  allTimeUnmutedSeconds: number;
  audioFocusPct: number;
  sharePct: number;
  barRatio: number;
  sessionCount: number;
  longestSessionSeconds: number;
  activeDaysInPeriod: number;
  firstWatchedAt: number;
  lastWatchedAt: number;
}

export interface WatchStatsReport {
  period: WatchStatsPeriod;
  streamSeconds: number;
  wallClockSeconds: number;
  unmutedSeconds: number;
  multiScreenBonusSeconds: number;
  concurrencyMultiplier: number;
  watchedStreamerCount: number;
  allTimeStreamerCount: number;
  activeDaysInPeriod: number;
  allTimeActiveDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
  dailyAverageSeconds: number;
  previousPeriodStreamSeconds: number | null;
  periodDeltaPct: number | null;
  trendGranularity: 'hourly' | 'daily';
  trendBars: WatchTrendBar[];
  platformBreakdown: PlatformWatchBreakdownItem[];
  hourlySeconds: number[];
  persona: WatchHabitPersona;
  leaderboard: StreamerLeaderboardItem[];
}

export function createZeroHourlyArray(): number[] {
  return new Array<number>(24).fill(0);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function createEmptyWatchStatsStore(now = Date.now()): WatchStatsStore {
  return {
    version: WATCH_STATS_SCHEMA_VERSION,
    updatedAt: now,
    totals: {
      wallClockSeconds: 0,
      streamSeconds: 0,
      unmutedSeconds: 0,
      hourlyWallSeconds: createZeroHourlyArray(),
      archivedActiveDays: 0,
      archivedLongestStreakDays: 0,
      archivedTailDate: undefined,
      archivedTailStreakDays: 0,
      archivedStreamerActiveDays: {},
    },
    streamers: {},
    daily: {},
  };
}

export function getStreamerWatchKey(platform: PlatformId, roomId: string): string {
  return `${platform}:${roomId.trim().toLowerCase()}`;
}

export interface ResolvedTrackedLiveTarget {
  platform: PlatformId;
  roomId: string;
  url: string;
  key: string;
  sameAsInitial: boolean;
}

/**
 * Resolve the currently active live-streamer target for a pane, accounting for in-place
 * main-frame navigations inside a live `<webview>` (e.g. room A -> room B or room A -> plaza).
 */
export function resolveTrackedLiveTarget(
  activeUrl: string | null | undefined,
  initialUrl: string | null | undefined,
  initialPlatform?: ChannelPlatform | null
): ResolvedTrackedLiveTarget | null {
  const cleanActive = (activeUrl || '').trim();
  if (!cleanActive || initialPlatform === 'web') return null;

  const cleanInitial = (initialUrl || '').trim();
  const initialParsed = cleanInitial
    ? parseLiveInput(cleanInitial, initialPlatform ?? undefined)
    : null;
  const initialKey =
    initialParsed &&
    initialParsed.ok &&
    isLivePlatform(initialParsed.platform) &&
    initialParsed.roomId !== 'home'
      ? getStreamerWatchKey(initialParsed.platform, initialParsed.roomId)
      : null;

  // Only pass fallback platform when the URL has not navigated away from initialUrl
  const fallback = cleanActive === cleanInitial ? (initialPlatform ?? undefined) : undefined;
  const parsed = parseLiveInput(cleanActive, fallback);
  if (!parsed.ok || !isLivePlatform(parsed.platform)) return null;
  const roomId = parsed.roomId.trim();
  if (!roomId || roomId === 'home') return null;
  if (parsed.platform !== 'xiaohongshu' && cleanActive.includes('/user/')) return null;

  const key = getStreamerWatchKey(parsed.platform, roomId);
  return {
    platform: parsed.platform,
    roomId,
    url: parsed.url,
    key,
    sameAsInitial: initialKey !== null && key === initialKey,
  };
}

export function formatLocalDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function parseLocalDateKey(dateKey: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const d = new Date(year, month, day, 0, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day) {
    return null;
  }
  return d;
}

export function shiftLocalDateKey(baseDateKey: string, deltaDays: number): string {
  const base = parseLocalDateKey(baseDateKey);
  if (!base) return baseDateKey;
  base.setDate(base.getDate() + deltaDays);
  return formatLocalDateKey(base.getTime());
}

function sanitizeNonNegNumber(val: unknown, fallback = 0): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return fallback;
  return round2(val);
}

function asLivePlatform(val: unknown): PlatformId | null {
  return val === 'huya' ||
    val === 'douyu' ||
    val === 'bilibili' ||
    val === 'douyin' ||
    val === 'xiaohongshu'
    ? val
    : null;
}

function sanitizeHourlyArray(raw: unknown): number[] {
  const out = createZeroHourlyArray();
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < 24; i++) {
    out[i] = sanitizeNonNegNumber(raw[i], 0);
  }
  return out;
}

function isPlaceholderName(platform: PlatformId, roomId: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  const shortName = getChannelPlatformMeta(platform).shortName;
  return (
    trimmed.toLowerCase() === roomId.trim().toLowerCase() ||
    trimmed === `${shortName} ${roomId}` ||
    trimmed === `${platform} ${roomId}`
  );
}

interface ParsedSliceEntry {
  streamerKey: string;
  platform: PlatformId;
  audible: boolean;
}

function parseCoWatchSliceKey(
  rawSliceKey: string
): { hour: number; entries: ParsedSliceEntry[] } | null {
  const pipeIdx = rawSliceKey.indexOf('|');
  if (pipeIdx <= 0) return null;
  const hour = Number(rawSliceKey.slice(0, pipeIdx));
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const body = rawSliceKey.slice(pipeIdx + 1).trim();
  if (!body) return { hour, entries: [] };

  const dedup = new Map<string, ParsedSliceEntry>();
  for (const token of body.split(',')) {
    const atIdx = token.lastIndexOf('@');
    if (atIdx <= 0) continue;
    const rawKey = token.slice(0, atIdx).trim().toLowerCase();
    const flag = token.slice(atIdx + 1);
    if (flag !== '0' && flag !== '1') continue;
    const colonIdx = rawKey.indexOf(':');
    if (colonIdx <= 0) continue;
    const plat = asLivePlatform(rawKey.slice(0, colonIdx));
    const room = rawKey.slice(colonIdx + 1).trim();
    if (!plat || !room || room === 'home') continue;
    const canonKey = `${plat}:${room}`;
    const audible = flag === '1';
    const prev = dedup.get(canonKey);
    dedup.set(canonKey, {
      streamerKey: canonKey,
      platform: plat,
      audible: prev ? prev.audible || audible : audible,
    });
  }

  const entries = Array.from(dedup.values()).sort((a, b) =>
    a.streamerKey.localeCompare(b.streamerKey)
  );
  return { hour, entries };
}

function formatCoWatchSliceKey(hour: number, entries: ReadonlyArray<ParsedSliceEntry>): string {
  const encoded = [...entries]
    .sort((a, b) => a.streamerKey.localeCompare(b.streamerKey))
    .map((e) => `${e.streamerKey}@${e.audible ? '1' : '0'}`)
    .join(',');
  return `${hour}|${encoded}`;
}

function recomputeBucketFromSlices(
  dateKey: string,
  rawSlices: Record<string, number>
): DailyWatchBucket {
  let wallClockSeconds = 0;
  let streamSeconds = 0;
  let unmutedSeconds = 0;
  const hourlyWallSeconds = createZeroHourlyArray();
  const byStreamer: Record<string, number> = {};
  const byStreamerUnmuted: Record<string, number> = {};
  const byPlatform: Partial<Record<PlatformId, number>> = {};
  const slices: Record<string, number> = {};

  for (const [rawKey, rawSec] of Object.entries(rawSlices)) {
    const sec = sanitizeNonNegNumber(rawSec);
    if (sec <= 0) continue;
    const parsed = parseCoWatchSliceKey(rawKey);
    if (!parsed || parsed.entries.length === 0) continue;

    const canonKey = formatCoWatchSliceKey(parsed.hour, parsed.entries);
    slices[canonKey] = round2((slices[canonKey] ?? 0) + sec);

    wallClockSeconds = round2(wallClockSeconds + sec);
    hourlyWallSeconds[parsed.hour] = round2(hourlyWallSeconds[parsed.hour] + sec);
    if (parsed.entries.some((e) => e.audible)) {
      unmutedSeconds = round2(unmutedSeconds + sec);
    }
    streamSeconds = round2(streamSeconds + sec * parsed.entries.length);

    for (const entry of parsed.entries) {
      byStreamer[entry.streamerKey] = round2((byStreamer[entry.streamerKey] ?? 0) + sec);
      if (entry.audible) {
        byStreamerUnmuted[entry.streamerKey] = round2(
          (byStreamerUnmuted[entry.streamerKey] ?? 0) + sec
        );
      }
      byPlatform[entry.platform] = round2((byPlatform[entry.platform] ?? 0) + sec);
    }
  }

  return {
    date: dateKey,
    wallClockSeconds,
    streamSeconds,
    unmutedSeconds,
    byStreamer,
    byStreamerUnmuted,
    byPlatform,
    hourlyWallSeconds,
    slices,
  };
}

export function pruneOldDailyBuckets(
  daily: Record<string, DailyWatchBucket>,
  nowMs = Date.now(),
  maxRetentionDays = MAX_DAILY_BUCKET_RETENTION_DAYS
): Record<string, DailyWatchBucket> {
  const todayKey = formatLocalDateKey(nowMs);
  const cutoffKey = shiftLocalDateKey(todayKey, -(maxRetentionDays - 1));
  const next: Record<string, DailyWatchBucket> = {};
  for (const [k, bucket] of Object.entries(daily)) {
    if (k >= cutoffKey && parseLocalDateKey(k) !== null) {
      next[k] = bucket;
    }
  }
  return next;
}

function pruneDailyBucketsWithArchive(
  daily: Record<string, DailyWatchBucket>,
  prevTotals: Partial<WatchStatsTotals> | undefined,
  nowMs = Date.now(),
  maxRetentionDays = MAX_DAILY_BUCKET_RETENTION_DAYS,
  streamers?: Record<string, StreamerWatchRecord>
): {
  daily: Record<string, DailyWatchBucket>;
  archivedActiveDays: number;
  archivedLongestStreakDays: number;
  archivedTailDate?: string;
  archivedTailStreakDays: number;
  archivedStreamerActiveDays: Record<string, number>;
  archivedGroupOverlapSeconds: Record<string, number>;
  archivedGroupOverlapUnmuted: Record<string, number>;
  archivedGroupActiveDays: Record<string, number>;
} {
  const todayKey = formatLocalDateKey(nowMs);
  const cutoffKey = shiftLocalDateKey(todayKey, -(maxRetentionDays - 1));

  let archivedActiveDays = Math.max(
    0,
    Math.floor(sanitizeNonNegNumber(prevTotals?.archivedActiveDays))
  );
  let archivedLongestStreakDays = Math.max(
    0,
    Math.floor(sanitizeNonNegNumber(prevTotals?.archivedLongestStreakDays))
  );
  let archivedTailDate =
    typeof prevTotals?.archivedTailDate === 'string' &&
    parseLocalDateKey(prevTotals.archivedTailDate) !== null
      ? prevTotals.archivedTailDate
      : undefined;
  let archivedTailStreakDays = Math.max(
    0,
    Math.floor(sanitizeNonNegNumber(prevTotals?.archivedTailStreakDays))
  );
  const archivedStreamerActiveDays: Record<string, number> = {};
  if (isPlainObject(prevTotals?.archivedStreamerActiveDays)) {
    for (const [sk, count] of Object.entries(prevTotals.archivedStreamerActiveDays)) {
      const cleanCount = Math.floor(sanitizeNonNegNumber(count));
      if (cleanCount > 0) archivedStreamerActiveDays[sk.trim().toLowerCase()] = cleanCount;
    }
  }
  const archivedGroupOverlapSeconds: Record<string, number> = {};
  if (isPlainObject(prevTotals?.archivedGroupOverlapSeconds)) {
    for (const [gk, sec] of Object.entries(prevTotals.archivedGroupOverlapSeconds)) {
      const cleanSec = round2(sanitizeNonNegNumber(sec));
      if (cleanSec > 0) archivedGroupOverlapSeconds[gk.trim().toLowerCase()] = cleanSec;
    }
  }
  const archivedGroupOverlapUnmuted: Record<string, number> = {};
  if (isPlainObject(prevTotals?.archivedGroupOverlapUnmuted)) {
    for (const [gk, sec] of Object.entries(prevTotals.archivedGroupOverlapUnmuted)) {
      const cleanSec = round2(sanitizeNonNegNumber(sec));
      if (cleanSec > 0) archivedGroupOverlapUnmuted[gk.trim().toLowerCase()] = cleanSec;
    }
  }
  const archivedGroupActiveDays: Record<string, number> = {};
  if (isPlainObject(prevTotals?.archivedGroupActiveDays)) {
    for (const [gk, count] of Object.entries(prevTotals.archivedGroupActiveDays)) {
      const cleanCount = Math.floor(sanitizeNonNegNumber(count));
      if (cleanCount > 0) archivedGroupActiveDays[gk.trim().toLowerCase()] = cleanCount;
    }
  }

  const expiredKeys: string[] = [];
  for (const k of Object.keys(daily)) {
    if (k < cutoffKey && parseLocalDateKey(k) !== null) {
      expiredKeys.push(k);
    }
  }

  if (expiredKeys.length === 0) {
    return {
      daily,
      archivedActiveDays,
      archivedLongestStreakDays,
      archivedTailDate,
      archivedTailStreakDays,
      archivedStreamerActiveDays,
      archivedGroupOverlapSeconds,
      archivedGroupOverlapUnmuted,
      archivedGroupActiveDays,
    };
  }

  expiredKeys.sort();

  const retained: Record<string, DailyWatchBucket> = {};
  for (const [k, bucket] of Object.entries(daily)) {
    if (parseLocalDateKey(k) === null) continue;
    if (k >= cutoffKey) {
      retained[k] = bucket;
    }
  }

  const rawToHostGroup = new Map<string, string>();
  const hostGroupCounts = new Map<string, number>();
  if (streamers) {
    for (const [sk, rec] of Object.entries(streamers)) {
      if (rec.platform === 'xiaohongshu') {
        const cleanHost = sanitizeXiaohongshuHostId(rec.hostId);
        if (cleanHost) {
          const gKey = `xiaohongshu:host:${cleanHost}`;
          const normSk = sk.trim().toLowerCase();
          rawToHostGroup.set(normSk, gKey);
          hostGroupCounts.set(gKey, (hostGroupCounts.get(gKey) ?? 0) + 1);
        }
      }
    }
  }
  const multiHostGroups = new Set<string>();
  for (const [gKey, cnt] of hostGroupCounts.entries()) {
    if (cnt > 1) multiHostGroups.add(gKey);
  }

  const expiredBuckets: DailyWatchBucket[] = [];
  // Advance archived streak state chronologically across newly expired buckets
  for (const k of expiredKeys) {
    const bucket = daily[k];
    if (!bucket) continue;
    expiredBuckets.push(bucket);
    const isActive = bucket.streamSeconds > 0 || bucket.wallClockSeconds > 0;
    if (isActive) {
      archivedActiveDays += 1;
      if (archivedTailDate && shiftLocalDateKey(archivedTailDate, 1) === k) {
        archivedTailStreakDays += 1;
      } else {
        archivedTailStreakDays = 1;
      }
      archivedTailDate = k;
      if (archivedTailStreakDays > archivedLongestStreakDays) {
        archivedLongestStreakDays = archivedTailStreakDays;
      }
    }
    const groupsActiveOnDay = new Set<string>();
    for (const [sk, sec] of Object.entries(bucket.byStreamer)) {
      if (sec > 0) {
        const normSk = sk.trim().toLowerCase();
        archivedStreamerActiveDays[normSk] = (archivedStreamerActiveDays[normSk] ?? 0) + 1;
        const gKey = rawToHostGroup.get(normSk);
        if (gKey) groupsActiveOnDay.add(gKey);
      }
    }
    for (const gKey of groupsActiveOnDay) {
      archivedGroupActiveDays[gKey] = (archivedGroupActiveDays[gKey] ?? 0) + 1;
    }
  }

  if (multiHostGroups.size > 0 && expiredBuckets.length > 0) {
    const { overlapSecByGroup, overlapUnmutedByGroup } = computeGroupOverlapDeductions(
      expiredBuckets,
      rawToHostGroup,
      multiHostGroups
    );
    for (const [gKey, sec] of overlapSecByGroup.entries()) {
      if (sec > 0) {
        archivedGroupOverlapSeconds[gKey] = round2((archivedGroupOverlapSeconds[gKey] ?? 0) + sec);
      }
    }
    for (const [gKey, sec] of overlapUnmutedByGroup.entries()) {
      if (sec > 0) {
        archivedGroupOverlapUnmuted[gKey] = round2((archivedGroupOverlapUnmuted[gKey] ?? 0) + sec);
      }
    }
  }

  return {
    daily: retained,
    archivedActiveDays,
    archivedLongestStreakDays,
    archivedTailDate,
    archivedTailStreakDays,
    archivedStreamerActiveDays,
    archivedGroupOverlapSeconds,
    archivedGroupOverlapUnmuted,
    archivedGroupActiveDays,
  };
}

export function sanitizeWatchStatsStore(raw: unknown, now = Date.now()): WatchStatsStore {
  if (!isPlainObject(raw)) {
    return createEmptyWatchStatsStore(now);
  }
  const obj = raw as Partial<WatchStatsStore>;

  const streamers: Record<string, StreamerWatchRecord> = {};
  if (isPlainObject(obj.streamers)) {
    for (const [rawKey, item] of Object.entries(obj.streamers)) {
      if (!isPlainObject(item)) continue;
      const rec = item as Partial<StreamerWatchRecord>;
      if (!isLivePlatform(rec.platform) || typeof rec.roomId !== 'string') continue;
      const roomId = rec.roomId.trim();
      if (!roomId || roomId === 'home') continue;
      const key = getStreamerWatchKey(rec.platform, roomId);
      const totalSeconds = sanitizeNonNegNumber(rec.totalSeconds);
      if (totalSeconds <= 0 && !rawKey) continue;
      const firstWatchedAt =
        typeof rec.firstWatchedAt === 'number' && Number.isFinite(rec.firstWatchedAt)
          ? rec.firstWatchedAt
          : now;
      const lastWatchedAt =
        typeof rec.lastWatchedAt === 'number' && Number.isFinite(rec.lastWatchedAt)
          ? rec.lastWatchedAt
          : firstWatchedAt;
      const displayName =
        typeof rec.displayName === 'string' && rec.displayName.trim()
          ? rec.displayName.trim()
          : `${PLATFORMS[rec.platform].shortName} ${roomId}`;

      // Preserve explicit 0 sessionCount (e.g. <5s debounced peek); only fallback for legacy records lacking field
      const sessionCount =
        typeof rec.sessionCount === 'number' && Number.isFinite(rec.sessionCount) && rec.sessionCount >= 0
          ? Math.floor(rec.sessionCount)
          : totalSeconds >= MIN_SESSION_COUNT_SECONDS
            ? 1
            : 0;

      const cleanHostId =
        rec.platform === 'xiaohongshu' ? sanitizeXiaohongshuHostId(rec.hostId) : undefined;

      streamers[key] = {
        key,
        platform: rec.platform,
        roomId,
        ...(cleanHostId ? { hostId: cleanHostId } : {}),
        displayName,
        ...(typeof rec.lastTitle === 'string' && rec.lastTitle.trim()
          ? { lastTitle: rec.lastTitle.trim() }
          : {}),
        ...(typeof rec.category === 'string' && rec.category.trim()
          ? { category: rec.category.trim() }
          : {}),
        url:
          typeof rec.url === 'string' && rec.url.trim()
            ? rec.url.trim()
            : buildCanonicalUrl(rec.platform, roomId),
        totalSeconds,
        unmutedSeconds: Math.min(totalSeconds, sanitizeNonNegNumber(rec.unmutedSeconds)),
        soloSeconds: Math.min(totalSeconds, sanitizeNonNegNumber(rec.soloSeconds)),
        sessionCount,
        longestSessionSeconds: Math.min(
          totalSeconds,
          sanitizeNonNegNumber(rec.longestSessionSeconds)
        ),
        firstWatchedAt,
        lastWatchedAt,
      };
    }
  }

  const rawDaily: Record<string, DailyWatchBucket> = {};
  if (isPlainObject(obj.daily)) {
    for (const [dateKey, val] of Object.entries(obj.daily)) {
      if (!isPlainObject(val) || parseLocalDateKey(dateKey) === null) continue;
      const b = val as Partial<DailyWatchBucket>;

      let cleanSlices: Record<string, number> | undefined;
      if (isPlainObject(b.slices)) {
        const parsedSlices: Record<string, number> = {};
        for (const [sk, sec] of Object.entries(b.slices)) {
          const cleanSec = sanitizeNonNegNumber(sec);
          if (cleanSec > 0 && parseCoWatchSliceKey(sk)?.entries.length) {
            parsedSlices[sk] = cleanSec;
          }
        }
        if (Object.keys(parsedSlices).length > 0) {
          cleanSlices = parsedSlices;
        }
      }

      if (cleanSlices) {
        rawDaily[dateKey] = recomputeBucketFromSlices(dateKey, cleanSlices);
        continue;
      }

      const byStreamer: Record<string, number> = {};
      if (isPlainObject(b.byStreamer)) {
        for (const [sk, sec] of Object.entries(b.byStreamer)) {
          const cleanSec = sanitizeNonNegNumber(sec);
          if (cleanSec > 0) byStreamer[sk.trim().toLowerCase()] = cleanSec;
        }
      }
      const byStreamerUnmuted: Record<string, number> = {};
      if (isPlainObject(b.byStreamerUnmuted)) {
        for (const [sk, sec] of Object.entries(b.byStreamerUnmuted)) {
          const cleanSec = sanitizeNonNegNumber(sec);
          if (cleanSec > 0) byStreamerUnmuted[sk.trim().toLowerCase()] = cleanSec;
        }
      }
      const byPlatform: Partial<Record<PlatformId, number>> = {};
      if (isPlainObject(b.byPlatform)) {
        for (const [pid, sec] of Object.entries(b.byPlatform)) {
          const validPid = asLivePlatform(pid);
          if (!validPid) continue;
          const cleanSec = sanitizeNonNegNumber(sec);
          if (cleanSec > 0) byPlatform[validPid] = cleanSec;
        }
      }
      const streamSec = sanitizeNonNegNumber(b.streamSeconds);
      const wallSec = Math.min(streamSec, sanitizeNonNegNumber(b.wallClockSeconds));
      rawDaily[dateKey] = {
        date: dateKey,
        wallClockSeconds: wallSec,
        streamSeconds: streamSec,
        unmutedSeconds: Math.min(wallSec, sanitizeNonNegNumber(b.unmutedSeconds)),
        byStreamer,
        byStreamerUnmuted,
        byPlatform,
        hourlyWallSeconds: sanitizeHourlyArray(b.hourlyWallSeconds),
      };
    }
  }

  const archived = pruneDailyBucketsWithArchive(
    rawDaily,
    obj.totals,
    now,
    MAX_DAILY_BUCKET_RETENTION_DAYS,
    streamers
  );
  const sumStreamersTotal = round2(
    Object.values(streamers).reduce((acc, s) => acc + s.totalSeconds, 0)
  );
  const rawTotals = obj.totals;
  const totalStreamSeconds =
    Object.keys(streamers).length === 0
      ? 0
      : Math.max(
          sumStreamersTotal,
          sanitizeNonNegNumber(rawTotals?.streamSeconds, sumStreamersTotal)
        );
  const totalWallSeconds = Math.min(
    totalStreamSeconds,
    sanitizeNonNegNumber(rawTotals?.wallClockSeconds)
  );

  return {
    version: WATCH_STATS_SCHEMA_VERSION,
    updatedAt:
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : now,
    totals: {
      wallClockSeconds: totalWallSeconds,
      streamSeconds: totalStreamSeconds,
      unmutedSeconds: Math.min(totalWallSeconds, sanitizeNonNegNumber(rawTotals?.unmutedSeconds)),
      hourlyWallSeconds:
        totalStreamSeconds === 0
          ? createZeroHourlyArray()
          : sanitizeHourlyArray(rawTotals?.hourlyWallSeconds),
      archivedActiveDays: totalStreamSeconds === 0 ? 0 : archived.archivedActiveDays,
      archivedLongestStreakDays:
        totalStreamSeconds === 0 ? 0 : archived.archivedLongestStreakDays,
      archivedTailDate: totalStreamSeconds === 0 ? undefined : archived.archivedTailDate,
      archivedTailStreakDays:
        totalStreamSeconds === 0 ? 0 : archived.archivedTailStreakDays,
      archivedStreamerActiveDays:
        totalStreamSeconds === 0 ? {} : archived.archivedStreamerActiveDays,
      archivedGroupOverlapSeconds:
        totalStreamSeconds === 0 ? {} : archived.archivedGroupOverlapSeconds,
      archivedGroupOverlapUnmuted:
        totalStreamSeconds === 0 ? {} : archived.archivedGroupOverlapUnmuted,
      archivedGroupActiveDays:
        totalStreamSeconds === 0 ? {} : archived.archivedGroupActiveDays,
    },
    streamers,
    daily: archived.daily,
  };
}

export type ValidatedWatchStatsBackupResult =
  | {
      ok: true;
      store: WatchStatsStore;
      streamerCount: number;
      activeDays: number;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Strictly validate an imported JSON payload before permitting any state replacement.
 * - Rejects partial/corrupt objects (e.g. `{"totals":{"streamSeconds":1}}`) and mismatched aggregates.
 * - Accepts valid empty backups (`version: 1`, zeroed totals, empty `streamers` & `daily`).
 */
export function validateWatchStatsBackup(
  rawInput: unknown,
  now = Date.now()
): ValidatedWatchStatsBackupResult {
  if (!isPlainObject(rawInput)) {
    return { ok: false, error: '备份文件格式无效：根节点必须是 JSON 对象' };
  }

  let candidate: Record<string, unknown>;
  if ('schema' in rawInput || 'stats' in rawInput) {
    if (rawInput.schema !== WATCH_STATS_BACKUP_SCHEMA) {
      return { ok: false, error: '不支持的统计备份协议头（schema 不匹配）' };
    }
    if (!isPlainObject(rawInput.stats)) {
      return { ok: false, error: '备份文件缺少有效的 stats 数据段' };
    }
    candidate = rawInput.stats;
  } else {
    candidate = rawInput;
  }

  if (candidate.version !== WATCH_STATS_SCHEMA_VERSION) {
    return { ok: false, error: '统计备份缺少有效的版本号（需 version: 1）' };
  }
  if (
    !isPlainObject(candidate.totals) ||
    !isPlainObject(candidate.streamers) ||
    !isPlainObject(candidate.daily)
  ) {
    return { ok: false, error: '统计备份结构不完整：必须同时包含 totals、streamers 与 daily' };
  }

  const rawTotals = candidate.totals;
  for (const field of ['wallClockSeconds', 'streamSeconds', 'unmutedSeconds'] as const) {
    const val = rawTotals[field];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      return { ok: false, error: `统计汇总字段 totals.${field} 无效` };
    }
  }
  if (
    rawTotals.hourlyWallSeconds !== undefined &&
    (!Array.isArray(rawTotals.hourlyWallSeconds) ||
      rawTotals.hourlyWallSeconds.length !== 24 ||
      rawTotals.hourlyWallSeconds.some(
        (v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0
      ))
  ) {
    return { ok: false, error: '统计汇总字段 totals.hourlyWallSeconds 必须为 24 项非负数组' };
  }

  const totalStream = rawTotals.streamSeconds as number;
  const totalWall = rawTotals.wallClockSeconds as number;
  const totalUnmuted = rawTotals.unmutedSeconds as number;
  if (totalWall > totalStream + 1 || totalUnmuted > totalWall + 1) {
    return { ok: false, error: '统计汇总时长自相矛盾（真实用时或有声时长超出总观看时长）' };
  }

  let sumStreamerSeconds = 0;
  const validStreamerTotals = new Map<string, number>();

  for (const [rawKey, item] of Object.entries(candidate.streamers)) {
    if (!isPlainObject(item)) {
      return { ok: false, error: `主播记录 ${rawKey} 格式无效` };
    }
    const plat = asLivePlatform(item.platform);
    const roomId = typeof item.roomId === 'string' ? item.roomId.trim() : '';
    if (!plat || !roomId || roomId === 'home') {
      return { ok: false, error: `主播记录 ${rawKey} 平台或房间号无效` };
    }
    if (plat === 'xiaohongshu' && !isValidXiaohongshuRoomId(roomId)) {
      return { ok: false, error: `主播记录 ${rawKey} 的小红书房间号无效（需为 12–21 位数字）` };
    }
    const canonKey = getStreamerWatchKey(plat, roomId);
    if (rawKey.trim().toLowerCase() !== canonKey) {
      return { ok: false, error: `主播记录键名 ${rawKey} 与平台房间号 ${canonKey} 不一致` };
    }
    if (item.hostId !== undefined) {
      if (
        plat !== 'xiaohongshu' ||
        typeof item.hostId !== 'string' ||
        !sanitizeXiaohongshuHostId(item.hostId)
      ) {
        return { ok: false, error: `主播记录 ${canonKey} 的 hostId 字段格式无效` };
      }
    }
    const tSec = item.totalSeconds;
    const uSec = item.unmutedSeconds ?? 0;
    const sSec = item.soloSeconds ?? 0;
    const lSec = item.longestSessionSeconds ?? 0;
    const sc = item.sessionCount ?? 0;
    if (
      typeof tSec !== 'number' ||
      !Number.isFinite(tSec) ||
      tSec < 0 ||
      typeof uSec !== 'number' ||
      !Number.isFinite(uSec) ||
      uSec < 0 ||
      uSec > tSec + 1 ||
      typeof sSec !== 'number' ||
      !Number.isFinite(sSec) ||
      sSec < 0 ||
      sSec > tSec + 1 ||
      typeof lSec !== 'number' ||
      !Number.isFinite(lSec) ||
      lSec < 0 ||
      lSec > tSec + 1 ||
      typeof sc !== 'number' ||
      !Number.isInteger(sc) ||
      sc < 0
    ) {
      return { ok: false, error: `主播记录 ${canonKey} 的时长或场次数值异常` };
    }
    validStreamerTotals.set(canonKey, tSec);
    sumStreamerSeconds += tSec;
  }

  let sumDailyStreamSeconds = 0;
  for (const [dateKey, bucketVal] of Object.entries(candidate.daily)) {
    if (parseLocalDateKey(dateKey) === null || !isPlainObject(bucketVal)) {
      return { ok: false, error: `单日记录 ${dateKey} 日期或格式无效` };
    }
    const bStream = bucketVal.streamSeconds;
    const bWall = bucketVal.wallClockSeconds;
    const bUnmuted = bucketVal.unmutedSeconds ?? 0;
    if (
      typeof bStream !== 'number' ||
      !Number.isFinite(bStream) ||
      bStream < 0 ||
      typeof bWall !== 'number' ||
      !Number.isFinite(bWall) ||
      bWall < 0 ||
      bWall > bStream + 1 ||
      typeof bUnmuted !== 'number' ||
      !Number.isFinite(bUnmuted) ||
      bUnmuted < 0 ||
      bUnmuted > bWall + 1 ||
      !isPlainObject(bucketVal.byStreamer)
    ) {
      return { ok: false, error: `单日记录 ${dateKey} 的时长汇总异常` };
    }

    let dayStreamerSum = 0;
    for (const [sk, sec] of Object.entries(bucketVal.byStreamer)) {
      if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) {
        return { ok: false, error: `单日记录 ${dateKey} 中 ${sk} 的时长数值无效` };
      }
      const normSk = sk.trim().toLowerCase();
      if (sec > 0 && !validStreamerTotals.has(normSk)) {
        return { ok: false, error: `单日记录 ${dateKey} 引用了不存在的主播 ${normSk}` };
      }
      dayStreamerSum += sec;
    }

    if (Math.abs(dayStreamerSum - bStream) > Math.max(2, bStream * 0.02)) {
      return { ok: false, error: `单日记录 ${dateKey} 的各主播时长之和与单日总计不一致` };
    }
    sumDailyStreamSeconds += bStream;
  }

  if (validStreamerTotals.size === 0) {
    if (totalStream > 0 || totalWall > 0 || totalUnmuted > 0 || sumDailyStreamSeconds > 0) {
      return { ok: false, error: '备份中无任何主播记录，但汇总时长不为零，拒绝导入' };
    }
  } else {
    const tolerance = Math.max(2, sumStreamerSeconds * 0.01);
    if (Math.abs(totalStream - sumStreamerSeconds) > tolerance) {
      return { ok: false, error: '汇总观看总时长与各主播累计时长之和不一致，备份可能已损坏' };
    }
    if (sumDailyStreamSeconds > totalStream + tolerance) {
      return { ok: false, error: '单日累计时长之和超出历史总时长，备份数据异常' };
    }
  }

  const sanitized = sanitizeWatchStatsStore(candidate, now);
  const todayKey = formatLocalDateKey(now);
  const streaks = computeWatchStreaks(sanitized.daily, todayKey, sanitized.totals);

  return {
    ok: true,
    store: sanitized,
    streamerCount: countDistinctLogicalStreamers(sanitized.streamers),
    activeDays: streaks.allTimeActiveDays,
  };
}

function applyWatchSliceAtTimestamp(
  store: WatchStatsStore,
  dedupedPanes: ReadonlyArray<ActiveWatchPaneInput>,
  sliceSeconds: number,
  tsMs: number,
  sessionMap?: Map<string, ActiveWatchSessionState>
): void {
  if (sliceSeconds <= 0 || dedupedPanes.length === 0) return;

  const dateKey = formatLocalDateKey(tsMs);
  const localHour = new Date(tsMs).getHours();
  const anyUnmuted = dedupedPanes.some((p) => p.unmuted);

  let bucket = store.daily[dateKey];
  if (!bucket) {
    // Archive & prune expired daily buckets (>366d) on day rollover so long-running sessions stay bounded
    const archived = pruneDailyBucketsWithArchive(
      store.daily,
      store.totals,
      tsMs,
      MAX_DAILY_BUCKET_RETENTION_DAYS,
      store.streamers
    );
    store.daily = archived.daily;
    store.totals.archivedActiveDays = archived.archivedActiveDays;
    store.totals.archivedLongestStreakDays = archived.archivedLongestStreakDays;
    store.totals.archivedTailDate = archived.archivedTailDate;
    store.totals.archivedTailStreakDays = archived.archivedTailStreakDays;
    store.totals.archivedStreamerActiveDays = archived.archivedStreamerActiveDays;
    store.totals.archivedGroupOverlapSeconds = archived.archivedGroupOverlapSeconds;
    store.totals.archivedGroupOverlapUnmuted = archived.archivedGroupOverlapUnmuted;
    store.totals.archivedGroupActiveDays = archived.archivedGroupActiveDays;

    bucket = {
      date: dateKey,
      wallClockSeconds: 0,
      streamSeconds: 0,
      unmutedSeconds: 0,
      byStreamer: {},
      byStreamerUnmuted: {},
      byPlatform: {},
      hourlyWallSeconds: createZeroHourlyArray(),
      slices: {},
    };
    store.daily[dateKey] = bucket;
  }
  if (!bucket.hourlyWallSeconds || bucket.hourlyWallSeconds.length !== 24) {
    bucket.hourlyWallSeconds = sanitizeHourlyArray(bucket.hourlyWallSeconds);
  }
  if (!bucket.byStreamerUnmuted) {
    bucket.byStreamerUnmuted = {};
  }
  if (!bucket.slices) {
    bucket.slices = {};
  }

  const sliceEntries: ParsedSliceEntry[] = dedupedPanes.map((p) => ({
    streamerKey: getStreamerWatchKey(p.platform, p.roomId.trim()),
    platform: p.platform,
    audible: Boolean(p.unmuted),
  }));
  const sliceKey = formatCoWatchSliceKey(localHour, sliceEntries);
  bucket.slices[sliceKey] = round2((bucket.slices[sliceKey] ?? 0) + sliceSeconds);

  const totalStreamSlice = round2(sliceSeconds * dedupedPanes.length);

  bucket.wallClockSeconds = round2(bucket.wallClockSeconds + sliceSeconds);
  bucket.streamSeconds = round2(bucket.streamSeconds + totalStreamSlice);
  if (anyUnmuted) {
    bucket.unmutedSeconds = round2(bucket.unmutedSeconds + sliceSeconds);
  }
  bucket.hourlyWallSeconds[localHour] = round2(bucket.hourlyWallSeconds[localHour] + sliceSeconds);

  store.totals.wallClockSeconds = round2(store.totals.wallClockSeconds + sliceSeconds);
  store.totals.streamSeconds = round2(store.totals.streamSeconds + totalStreamSlice);
  if (anyUnmuted) {
    store.totals.unmutedSeconds = round2(store.totals.unmutedSeconds + sliceSeconds);
  }
  if (!store.totals.hourlyWallSeconds || store.totals.hourlyWallSeconds.length !== 24) {
    store.totals.hourlyWallSeconds = sanitizeHourlyArray(store.totals.hourlyWallSeconds);
  }
  store.totals.hourlyWallSeconds[localHour] = round2(
    store.totals.hourlyWallSeconds[localHour] + sliceSeconds
  );

  for (const pane of dedupedPanes) {
    const roomId = pane.roomId.trim();
    const key = getStreamerWatchKey(pane.platform, roomId);
    const incomingName = (pane.displayName || '').trim();
    const fallbackName = `${PLATFORMS[pane.platform].shortName} ${roomId}`;
    const cleanHostId =
      pane.platform === 'xiaohongshu' ? sanitizeXiaohongshuHostId(pane.hostId) : undefined;

    let rec = store.streamers[key];
    if (!rec) {
      rec = {
        key,
        platform: pane.platform,
        roomId,
        ...(cleanHostId ? { hostId: cleanHostId } : {}),
        displayName: incomingName || fallbackName,
        url: pane.url?.trim() || buildCanonicalUrl(pane.platform, roomId),
        totalSeconds: 0,
        unmutedSeconds: 0,
        soloSeconds: 0,
        sessionCount: 0,
        longestSessionSeconds: 0,
        firstWatchedAt: tsMs,
        lastWatchedAt: tsMs,
      };
      store.streamers[key] = rec;
    } else {
      if (cleanHostId && !rec.hostId) {
        rec.hostId = cleanHostId;
      }
      if (
        incomingName &&
        (!isPlaceholderName(pane.platform, roomId, incomingName) ||
          isPlaceholderName(pane.platform, roomId, rec.displayName))
      ) {
        rec.displayName = incomingName;
      }
      if (pane.url?.trim()) {
        rec.url = pane.url.trim();
      }
    }

    if (pane.title?.trim()) {
      rec.lastTitle = pane.title.trim();
    }
    if (pane.category?.trim()) {
      rec.category = pane.category.trim();
    }

    rec.totalSeconds = round2(rec.totalSeconds + sliceSeconds);
    if (pane.unmuted) {
      rec.unmutedSeconds = round2(rec.unmutedSeconds + sliceSeconds);
    }
    if (pane.solo) {
      rec.soloSeconds = round2(rec.soloSeconds + sliceSeconds);
    }
    rec.lastWatchedAt = Math.max(rec.lastWatchedAt, tsMs);

    if (sessionMap) {
      let sess = sessionMap.get(key);
      if (!sess || tsMs - sess.lastSeenAt > SESSION_MERGE_GAP_MS) {
        sess = {
          lastSeenAt: tsMs,
          currentSessionSeconds: 0,
          countedInStore: false,
        };
        sessionMap.set(key, sess);
      }
      sess.lastSeenAt = tsMs;
      sess.currentSessionSeconds = round2(sess.currentSessionSeconds + sliceSeconds);
      if (!sess.countedInStore && sess.currentSessionSeconds >= MIN_SESSION_COUNT_SECONDS) {
        rec.sessionCount += 1;
        sess.countedInStore = true;
      }
      if (sess.currentSessionSeconds > rec.longestSessionSeconds) {
        rec.longestSessionSeconds = sess.currentSessionSeconds;
      }
    } else {
      if (rec.sessionCount === 0 && rec.totalSeconds >= MIN_SESSION_COUNT_SECONDS) {
        rec.sessionCount = 1;
      }
      if (sliceSeconds > rec.longestSessionSeconds) {
        rec.longestSessionSeconds = sliceSeconds;
      }
    }

    bucket.byStreamer[key] = round2((bucket.byStreamer[key] ?? 0) + sliceSeconds);
    if (pane.unmuted) {
      bucket.byStreamerUnmuted[key] = round2(
        (bucket.byStreamerUnmuted[key] ?? 0) + sliceSeconds
      );
    }
    bucket.byPlatform[pane.platform] = round2(
      (bucket.byPlatform[pane.platform] ?? 0) + sliceSeconds
    );
  }

  store.updatedAt = tsMs;
}

/**
 * Record elapsed watch duration across all currently active live panes (mutates `store` in place for zero GC churn).
 * - Deduplicates multiple panes watching the exact same room simultaneously.
 * - Guards against laptop sleep / OS hibernation jumps (> 15s gap clamps to 1s wake tick).
 * - Automatically splits intervals that cross local midnight into yesterday's and today's daily buckets.
 */
export function recordWatchElapsed(
  store: WatchStatsStore,
  activePanes: ReadonlyArray<ActiveWatchPaneInput>,
  rawElapsedSeconds: number,
  nowMs = Date.now(),
  sessionMap?: Map<string, ActiveWatchSessionState>
): boolean {
  if (!Number.isFinite(rawElapsedSeconds) || rawElapsedSeconds <= 0 || activePanes.length === 0) {
    return false;
  }

  const byKey = new Map<string, ActiveWatchPaneInput>();
  for (const p of activePanes) {
    if (!isLivePlatform(p.platform)) continue;
    const cleanRoom = p.roomId.trim();
    if (!cleanRoom || cleanRoom === 'home') continue;
    const key = getStreamerWatchKey(p.platform, cleanRoom);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...p, roomId: cleanRoom });
    } else {
      byKey.set(key, {
        ...existing,
        hostId: existing.hostId || p.hostId,
        unmuted: existing.unmuted || p.unmuted,
        solo: Boolean(existing.solo || p.solo),
        displayName: existing.displayName || p.displayName,
        title: p.title || existing.title,
        category: p.category || existing.category,
      });
    }
  }

  const deduped = Array.from(byKey.values());
  if (deduped.length === 0) return false;

  const effectiveSeconds =
    rawElapsedSeconds > MAX_CONTINUOUS_TICK_SECONDS ? 1 : round2(rawElapsedSeconds);
  if (effectiveSeconds <= 0) return false;

  const startMs = nowMs - effectiveSeconds * 1000;
  const startDateKey = formatLocalDateKey(startMs);
  const endDateKey = formatLocalDateKey(nowMs);

  if (startDateKey !== endDateKey) {
    const endDayMidnight = parseLocalDateKey(endDateKey);
    if (endDayMidnight) {
      const midnightMs = endDayMidnight.getTime();
      const beforeSec = Math.max(0, round2((midnightMs - startMs) / 1000));
      const afterSec = Math.max(0, round2(effectiveSeconds - beforeSec));
      if (beforeSec > 0) {
        applyWatchSliceAtTimestamp(store, deduped, beforeSec, midnightMs - 1, sessionMap);
      }
      if (afterSec > 0) {
        applyWatchSliceAtTimestamp(store, deduped, afterSec, nowMs, sessionMap);
      }
      return true;
    }
  }

  applyWatchSliceAtTimestamp(store, deduped, effectiveSeconds, nowMs, sessionMap);
  return true;
}

export function resolveStreamerMemberKeys(
  store: WatchStatsStore,
  streamerKey: string,
  explicitMemberKeys?: Iterable<string>,
  channels?: readonly Pick<Channel, 'platform' | 'roomId' | 'url' | 'hostId'>[]
): Set<string> {
  const normalizedKey = streamerKey.trim().toLowerCase();
  const out = new Set<string>();
  let targetHostId: string | undefined;

  if (explicitMemberKeys) {
    for (const rawMember of explicitMemberKeys) {
      const clean = rawMember.trim().toLowerCase();
      if (clean && !clean.startsWith('xiaohongshu:host:')) {
        out.add(clean);
        const rec = store.streamers[clean];
        if (!targetHostId && rec?.platform === 'xiaohongshu') {
          targetHostId = sanitizeXiaohongshuHostId(rec.hostId);
        }
      }
    }
  }

  const channelHostByRawKey = new Map<string, string>();
  if (channels) {
    for (const ch of channels) {
      if (ch.platform === 'xiaohongshu' && ch.roomId.trim().toLowerCase() !== 'home') {
        const cleanHost = sanitizeXiaohongshuHostId(ch.hostId);
        if (cleanHost) {
          channelHostByRawKey.set(getChannelDedupKey(ch), cleanHost);
        }
      }
    }
  }

  if (normalizedKey.startsWith('xiaohongshu:host:')) {
    targetHostId =
      sanitizeXiaohongshuHostId(normalizedKey.slice('xiaohongshu:host:'.length)) || targetHostId;
  } else {
    out.add(normalizedKey);
    const rec = store.streamers[normalizedKey];
    if (rec?.platform === 'xiaohongshu') {
      targetHostId =
        sanitizeXiaohongshuHostId(rec.hostId) ||
        channelHostByRawKey.get(normalizedKey) ||
        targetHostId;
    }
  }

  if (targetHostId) {
    for (const [k, rec] of Object.entries(store.streamers)) {
      if (rec.platform !== 'xiaohongshu') continue;
      const effectiveHost =
        sanitizeXiaohongshuHostId(rec.hostId) || channelHostByRawKey.get(k);
      if (effectiveHost === targetHostId) {
        out.add(k);
      }
    }
    for (const [k, hId] of channelHostByRawKey.entries()) {
      if (hId === targetHostId && (k in store.streamers || Object.values(store.daily).some((b) => (b.byStreamer[k] ?? 0) > 0))) {
        out.add(k);
      }
    }
  }
  return out;
}

function countDistinctLogicalStreamers(
  streamers: Record<string, StreamerWatchRecord>,
  channelHostByRawKey?: ReadonlyMap<string, string>
): number {
  const seen = new Set<string>();
  for (const [k, rec] of Object.entries(streamers)) {
    if (rec.totalSeconds <= 0) continue;
    const hostId =
      rec.platform === 'xiaohongshu'
        ? sanitizeXiaohongshuHostId(rec.hostId) || channelHostByRawKey?.get(k)
        : undefined;
    seen.add(hostId ? `xiaohongshu:host:${hostId}` : k);
  }
  return seen.size;
}

/**
 * Compute exact co-watch overlap excess (total & audible) for logical groups that merge
 * multiple raw room keys (e.g. two sessions of the same Xiaohongshu `hostId` open simultaneously).
 */
function computeGroupOverlapDeductions(
  buckets: Iterable<DailyWatchBucket>,
  rawToGroup: ReadonlyMap<string, string>,
  multiMemberGroups: ReadonlySet<string>
): {
  overlapSecByGroup: Map<string, number>;
  overlapUnmutedByGroup: Map<string, number>;
} {
  const overlapSecByGroup = new Map<string, number>();
  const overlapUnmutedByGroup = new Map<string, number>();
  if (multiMemberGroups.size === 0) {
    return { overlapSecByGroup, overlapUnmutedByGroup };
  }

  for (const b of buckets) {
    if (!b.slices) continue;
    for (const [rawSliceKey, rawSec] of Object.entries(b.slices)) {
      const sliceSec = sanitizeNonNegNumber(rawSec);
      if (sliceSec <= 0) continue;
      const parsed = parseCoWatchSliceKey(rawSliceKey);
      if (!parsed || parsed.entries.length < 2) continue;

      const groupCounts = new Map<string, { total: number; audible: number }>();
      for (const entry of parsed.entries) {
        const gKey = rawToGroup.get(entry.streamerKey);
        if (!gKey || !multiMemberGroups.has(gKey)) continue;
        const cur = groupCounts.get(gKey) ?? { total: 0, audible: 0 };
        cur.total += 1;
        if (entry.audible) cur.audible += 1;
        groupCounts.set(gKey, cur);
      }

      for (const [gKey, cnt] of groupCounts.entries()) {
        if (cnt.total > 1) {
          overlapSecByGroup.set(
            gKey,
            (overlapSecByGroup.get(gKey) ?? 0) + (cnt.total - 1) * sliceSec
          );
        }
        if (cnt.audible > 1) {
          overlapUnmutedByGroup.set(
            gKey,
            (overlapUnmutedByGroup.get(gKey) ?? 0) + (cnt.audible - 1) * sliceSec
          );
        }
      }
    }
  }

  return { overlapSecByGroup, overlapUnmutedByGroup };
}

/**
 * Remove a single streamer's history cleanly while recomputing exact wall-clock, audible,
 * and hourly overlap totals from co-watch slices.
 */
export function removeStreamerFromWatchStats(
  store: WatchStatsStore,
  streamerKey: string,
  nowMs = Date.now(),
  explicitMemberKeys?: Iterable<string>,
  channels?: readonly Pick<Channel, 'platform' | 'roomId' | 'url' | 'hostId'>[]
): WatchStatsStore {
  const keysToRemove = resolveStreamerMemberKeys(
    store,
    streamerKey,
    explicitMemberKeys,
    channels
  );
  if (keysToRemove.size === 0) {
    return store;
  }

  const removedRecords: StreamerWatchRecord[] = [];
  const removedGroupKeys = new Set<string>();
  const normInputKey = streamerKey.trim().toLowerCase();
  if (normInputKey.startsWith('xiaohongshu:host:')) {
    removedGroupKeys.add(normInputKey);
  }
  let fallbackPlatform: PlatformId | null = null;
  for (const k of keysToRemove) {
    const rec = store.streamers[k];
    if (rec) {
      removedRecords.push(rec);
      if (!fallbackPlatform) fallbackPlatform = rec.platform;
      if (rec.platform === 'xiaohongshu') {
        const cleanHost = sanitizeXiaohongshuHostId(rec.hostId);
        if (cleanHost) removedGroupKeys.add(`xiaohongshu:host:${cleanHost}`);
      }
    } else if (!fallbackPlatform) {
      fallbackPlatform = asLivePlatform(k.split(':')[0]);
    }
  }

  const nextStreamers = { ...store.streamers };
  for (const k of keysToRemove) {
    delete nextStreamers[k];
  }

  const remainingStreamersList = Object.values(nextStreamers);
  if (remainingStreamersList.length === 0) {
    return createEmptyWatchStatsStore(nowMs);
  }

  let deltaStreamSum = 0;
  let deltaWallSum = 0;
  let deltaUnmutedSum = 0;
  let retainedRemovedStreamSum = 0;
  let retainedRemovedUnmutedSum = 0;
  let retainedTotalWallBefore = 0;
  let retainedTotalUnmutedBefore = 0;
  let retainedTotalWallAfter = 0;
  let retainedTotalUnmutedAfter = 0;
  const deltaHourly = createZeroHourlyArray();

  const nextDaily: Record<string, DailyWatchBucket> = {};
  for (const [dateKey, bucket] of Object.entries(store.daily)) {
    retainedTotalWallBefore = round2(retainedTotalWallBefore + bucket.wallClockSeconds);
    retainedTotalUnmutedBefore = round2(retainedTotalUnmutedBefore + bucket.unmutedSeconds);

    let removedSecInBucket = 0;
    let removedUnmutedInBucket = 0;
    for (const k of keysToRemove) {
      removedSecInBucket += bucket.byStreamer[k] ?? 0;
      removedUnmutedInBucket += bucket.byStreamerUnmuted?.[k] ?? 0;
    }
    retainedRemovedStreamSum = round2(retainedRemovedStreamSum + removedSecInBucket);
    retainedRemovedUnmutedSum = round2(retainedRemovedUnmutedSum + removedUnmutedInBucket);

    const hasSliceRef =
      bucket.slices &&
      Object.keys(bucket.slices).some((sk) => {
        for (const k of keysToRemove) {
          if (sk.includes(`${k}@0`) || sk.includes(`${k}@1`)) return true;
        }
        return false;
      });

    if (removedSecInBucket <= 0 && removedUnmutedInBucket <= 0 && !hasSliceRef) {
      nextDaily[dateKey] = bucket;
      retainedTotalWallAfter = round2(retainedTotalWallAfter + bucket.wallClockSeconds);
      retainedTotalUnmutedAfter = round2(retainedTotalUnmutedAfter + bucket.unmutedSeconds);
      continue;
    }

    if (bucket.slices && Object.keys(bucket.slices).length > 0) {
      const filteredSlices: Record<string, number> = {};
      for (const [rawSliceKey, rawSec] of Object.entries(bucket.slices)) {
        const sliceSec = sanitizeNonNegNumber(rawSec);
        if (sliceSec <= 0) continue;
        const parsed = parseCoWatchSliceKey(rawSliceKey);
        if (!parsed) continue;
        const kept = parsed.entries.filter((e) => !keysToRemove.has(e.streamerKey));
        if (kept.length === 0) continue;
        const nextKey = formatCoWatchSliceKey(parsed.hour, kept);
        filteredSlices[nextKey] = round2((filteredSlices[nextKey] ?? 0) + sliceSec);
      }

      const rebuilt = recomputeBucketFromSlices(dateKey, filteredSlices);
      deltaStreamSum = round2(deltaStreamSum + (bucket.streamSeconds - rebuilt.streamSeconds));
      deltaWallSum = round2(deltaWallSum + (bucket.wallClockSeconds - rebuilt.wallClockSeconds));
      deltaUnmutedSum = round2(
        deltaUnmutedSum + (bucket.unmutedSeconds - rebuilt.unmutedSeconds)
      );
      const oldHourly = bucket.hourlyWallSeconds ?? createZeroHourlyArray();
      const newHourly = rebuilt.hourlyWallSeconds ?? createZeroHourlyArray();
      for (let h = 0; h < 24; h++) {
        deltaHourly[h] = round2(deltaHourly[h] + ((oldHourly[h] ?? 0) - (newHourly[h] ?? 0)));
      }

      if (rebuilt.streamSeconds > 0 || rebuilt.wallClockSeconds > 0) {
        nextDaily[dateKey] = rebuilt;
        retainedTotalWallAfter = round2(retainedTotalWallAfter + rebuilt.wallClockSeconds);
        retainedTotalUnmutedAfter = round2(retainedTotalUnmutedAfter + rebuilt.unmutedSeconds);
      }
      continue;
    }

    // Legacy bucket fallback (when `slices` was absent)
    const nextByStreamer = { ...bucket.byStreamer };
    const nextByStreamerUnmuted = { ...(bucket.byStreamerUnmuted ?? {}) };
    for (const k of keysToRemove) {
      delete nextByStreamer[k];
      delete nextByStreamerUnmuted[k];
    }
    const remainingKeys = Object.keys(nextByStreamer);

    if (remainingKeys.length === 0) {
      deltaStreamSum = round2(deltaStreamSum + bucket.streamSeconds);
      deltaWallSum = round2(deltaWallSum + bucket.wallClockSeconds);
      deltaUnmutedSum = round2(deltaUnmutedSum + bucket.unmutedSeconds);
      const oldHourly = bucket.hourlyWallSeconds ?? createZeroHourlyArray();
      for (let h = 0; h < 24; h++) {
        deltaHourly[h] = round2(deltaHourly[h] + (oldHourly[h] ?? 0));
      }
      continue;
    }

    const nextByPlatform = { ...bucket.byPlatform };
    if (fallbackPlatform && nextByPlatform[fallbackPlatform]) {
      const rem = Math.max(0, round2((nextByPlatform[fallbackPlatform] ?? 0) - removedSecInBucket));
      if (rem > 0) nextByPlatform[fallbackPlatform] = rem;
      else delete nextByPlatform[fallbackPlatform];
    }
    const nextStreamSeconds = Math.max(0, round2(bucket.streamSeconds - removedSecInBucket));
    const nextWallClock = Math.min(bucket.wallClockSeconds, nextStreamSeconds);
    const remainingAudibleSum = Object.values(nextByStreamerUnmuted).reduce((a, b) => a + b, 0);
    const nextUnmuted = Math.min(bucket.unmutedSeconds, nextWallClock, remainingAudibleSum);

    deltaStreamSum = round2(deltaStreamSum + (bucket.streamSeconds - nextStreamSeconds));
    deltaWallSum = round2(deltaWallSum + (bucket.wallClockSeconds - nextWallClock));
    deltaUnmutedSum = round2(deltaUnmutedSum + (bucket.unmutedSeconds - nextUnmuted));

    nextDaily[dateKey] = {
      ...bucket,
      streamSeconds: nextStreamSeconds,
      wallClockSeconds: nextWallClock,
      unmutedSeconds: nextUnmuted,
      byStreamer: nextByStreamer,
      byStreamerUnmuted: nextByStreamerUnmuted,
      byPlatform: nextByPlatform,
    };
    retainedTotalWallAfter = round2(retainedTotalWallAfter + nextWallClock);
    retainedTotalUnmutedAfter = round2(retainedTotalUnmutedAfter + nextUnmuted);
  }

  // Same-basis split between retained (<=366d) and archived (>366d) periods so co-watch overlap
  // in retained buckets is NEVER mistaken for archived audible seconds!
  const targetAllTimeSec =
    removedRecords.length > 0
      ? round2(removedRecords.reduce((acc, r) => acc + r.totalSeconds, 0))
      : retainedRemovedStreamSum;
  const archivedExcessSec = Math.max(0, round2(targetAllTimeSec - retainedRemovedStreamSum));

  const removedAllTimeUnmuted =
    removedRecords.length > 0
      ? round2(removedRecords.reduce((acc, r) => acc + r.unmutedSeconds, 0))
      : retainedRemovedUnmutedSum;
  let archivedRemovedOverlapUnmuted = 0;
  for (const gKey of removedGroupKeys) {
    archivedRemovedOverlapUnmuted += store.totals.archivedGroupOverlapUnmuted?.[gKey] ?? 0;
  }
  const archivedRemovedUnmuted = Math.max(
    0,
    round2(removedAllTimeUnmuted - retainedRemovedUnmutedSum - archivedRemovedOverlapUnmuted)
  );
  const archivedGlobalUnmutedBefore = Math.max(
    0,
    round2(store.totals.unmutedSeconds - retainedTotalUnmutedBefore)
  );
  const targetArchivedUnmuted = Math.min(archivedGlobalUnmutedBefore, archivedRemovedUnmuted);

  const sumRemainingStreamers = round2(
    remainingStreamersList.reduce((acc, s) => acc + s.totalSeconds, 0)
  );
  const sumRemainingUnmuted = round2(
    remainingStreamersList.reduce((acc, s) => acc + s.unmutedSeconds, 0)
  );

  const nextTotalStreamSeconds = Math.max(
    sumRemainingStreamers,
    round2(store.totals.streamSeconds - deltaStreamSum - archivedExcessSec)
  );
  const nextTotalWallClock = Math.max(
    retainedTotalWallAfter,
    Math.min(
      nextTotalStreamSeconds,
      round2(store.totals.wallClockSeconds - deltaWallSum)
    )
  );
  const nextTotalUnmuted = Math.max(
    retainedTotalUnmutedAfter,
    Math.min(
      nextTotalWallClock,
      sumRemainingUnmuted,
      round2(store.totals.unmutedSeconds - deltaUnmutedSum - targetArchivedUnmuted)
    )
  );

  const nextHourly = createZeroHourlyArray();
  for (let h = 0; h < 24; h++) {
    nextHourly[h] = Math.max(
      0,
      round2((store.totals.hourlyWallSeconds[h] ?? 0) - deltaHourly[h])
    );
  }

  const nextArchivedStreamerDays = { ...(store.totals.archivedStreamerActiveDays ?? {}) };
  for (const k of keysToRemove) {
    delete nextArchivedStreamerDays[k];
  }

  const remainingHostGroups = new Set<string>();
  for (const rec of remainingStreamersList) {
    if (rec.platform === 'xiaohongshu') {
      const cleanHost = sanitizeXiaohongshuHostId(rec.hostId);
      if (cleanHost) remainingHostGroups.add(`xiaohongshu:host:${cleanHost}`);
    }
  }
  const nextArchivedGroupOverlapSec = { ...(store.totals.archivedGroupOverlapSeconds ?? {}) };
  const nextArchivedGroupOverlapUnm = { ...(store.totals.archivedGroupOverlapUnmuted ?? {}) };
  const nextArchivedGroupDays = { ...(store.totals.archivedGroupActiveDays ?? {}) };
  for (const gKey of removedGroupKeys) {
    if (!remainingHostGroups.has(gKey)) {
      delete nextArchivedGroupOverlapSec[gKey];
      delete nextArchivedGroupOverlapUnm[gKey];
      delete nextArchivedGroupDays[gKey];
    }
  }

  return {
    version: WATCH_STATS_SCHEMA_VERSION,
    updatedAt: nowMs,
    totals: {
      wallClockSeconds: nextTotalWallClock,
      streamSeconds: nextTotalStreamSeconds,
      unmutedSeconds: nextTotalUnmuted,
      hourlyWallSeconds: nextHourly,
      archivedActiveDays: store.totals.archivedActiveDays ?? 0,
      archivedLongestStreakDays: store.totals.archivedLongestStreakDays ?? 0,
      archivedTailDate: store.totals.archivedTailDate,
      archivedTailStreakDays: store.totals.archivedTailStreakDays ?? 0,
      archivedStreamerActiveDays: nextArchivedStreamerDays,
      archivedGroupOverlapSeconds: nextArchivedGroupOverlapSec,
      archivedGroupOverlapUnmuted: nextArchivedGroupOverlapUnm,
      archivedGroupActiveDays: nextArchivedGroupDays,
    },
    streamers: nextStreamers,
    daily: nextDaily,
  };
}

function computeWatchStreaksRaw(
  daily: Record<string, DailyWatchBucket>,
  todayKey: string,
  archivedTailDate?: string,
  archivedTailStreakDays = 0
): { allTimeActiveDays: number; currentStreakDays: number; longestStreakDays: number } {
  const activeDates = Object.values(daily)
    .filter((b) => b.streamSeconds > 0 || b.wallClockSeconds > 0)
    .map((b) => b.date)
    .sort();

  if (activeDates.length === 0) {
    const yesterdayKey = shiftLocalDateKey(todayKey, -1);
    const tailStillCurrent =
      archivedTailStreakDays > 0 &&
      (archivedTailDate === todayKey || archivedTailDate === yesterdayKey);
    return {
      allTimeActiveDays: 0,
      currentStreakDays: tailStillCurrent ? archivedTailStreakDays : 0,
      longestStreakDays: archivedTailStreakDays,
    };
  }

  const activeSet = new Set(activeDates);
  const bridgesWithArchive =
    Boolean(archivedTailDate) &&
    archivedTailStreakDays > 0 &&
    shiftLocalDateKey(archivedTailDate!, 1) === activeDates[0];

  let run = bridgesWithArchive ? archivedTailStreakDays + 1 : 1;
  let longest = Math.max(archivedTailStreakDays, run);
  for (let i = 1; i < activeDates.length; i++) {
    if (shiftLocalDateKey(activeDates[i - 1], 1) === activeDates[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const yesterdayKey = shiftLocalDateKey(todayKey, -1);
  let cursor: string | null = activeSet.has(todayKey)
    ? todayKey
    : activeSet.has(yesterdayKey)
      ? yesterdayKey
      : null;
  let current = 0;
  let earliestInCurrentRun: string | null = null;
  while (cursor && activeSet.has(cursor)) {
    current += 1;
    earliestInCurrentRun = cursor;
    cursor = shiftLocalDateKey(cursor, -1);
  }
  if (
    current > 0 &&
    bridgesWithArchive &&
    earliestInCurrentRun === activeDates[0]
  ) {
    current += archivedTailStreakDays;
  }

  return {
    allTimeActiveDays: activeDates.length,
    currentStreakDays: current,
    longestStreakDays: Math.max(longest, current),
  };
}

export function computeWatchStreaks(
  daily: Record<string, DailyWatchBucket>,
  todayKey: string,
  totals?: Partial<WatchStatsTotals>
): { allTimeActiveDays: number; currentStreakDays: number; longestStreakDays: number } {
  const archivedDays = Math.max(
    0,
    Math.floor(sanitizeNonNegNumber(totals?.archivedActiveDays))
  );
  const archivedLongest = Math.max(
    0,
    Math.floor(sanitizeNonNegNumber(totals?.archivedLongestStreakDays))
  );
  const archivedTailDate =
    typeof totals?.archivedTailDate === 'string' ? totals.archivedTailDate : undefined;
  const archivedTailStreak = Math.max(
    0,
    Math.floor(sanitizeNonNegNumber(totals?.archivedTailStreakDays))
  );
  const raw = computeWatchStreaksRaw(
    daily,
    todayKey,
    archivedTailDate,
    archivedTailStreak
  );
  return {
    allTimeActiveDays: raw.allTimeActiveDays + archivedDays,
    currentStreakDays: raw.currentStreakDays,
    longestStreakDays: Math.max(raw.longestStreakDays, archivedLongest),
  };
}

export function deriveWatchHabitPersona(hourlySeconds: ReadonlyArray<number>): WatchHabitPersona {
  let total = 0;
  let peakHour = 0;
  let peakVal = 0;
  for (let h = 0; h < 24; h++) {
    const v = hourlySeconds[h] ?? 0;
    total += v;
    if (v > peakVal) {
      peakVal = v;
      peakHour = h;
    }
  }

  if (total < 60) {
    return {
      id: 'newcomer',
      label: '初探看播台',
      windowLabel: '等待积累时段偏好',
      peakHour: null,
    };
  }

  const sumRange = (startInclusive: number, endExclusive: number) => {
    let s = 0;
    for (let h = startInclusive; h < endExclusive; h++) {
      s += hourlySeconds[h] ?? 0;
    }
    return s;
  };

  const buckets: Array<{
    id: WatchHabitPersona['id'];
    label: string;
    windowLabel: string;
    score: number;
  }> = [
    {
      id: 'night-owl',
      label: '深夜修仙档',
      windowLabel: '00:00 – 05:00 最活跃',
      score: sumRange(0, 5) / 5,
    },
    {
      id: 'early-bird',
      label: '清晨早鸟档',
      windowLabel: '05:00 – 11:00 最活跃',
      score: sumRange(5, 11) / 6,
    },
    {
      id: 'lunch-break',
      label: '午间下饭档',
      windowLabel: '11:00 – 14:00 最活跃',
      score: sumRange(11, 14) / 3,
    },
    {
      id: 'afternoon',
      label: '下午摸鱼档',
      windowLabel: '14:00 – 18:00 最活跃',
      score: sumRange(14, 18) / 4,
    },
    {
      id: 'prime-time',
      label: '黄金晚间档',
      windowLabel: '18:00 – 24:00 最活跃',
      score: sumRange(18, 24) / 6,
    },
  ];

  buckets.sort((a, b) => b.score - a.score);
  const top = buckets[0];
  return {
    id: top.id,
    label: top.label,
    windowLabel: `${String(peakHour).padStart(2, '0')}:00 前后最常看`,
    peakHour,
  };
}

interface CachedPastAggregate {
  cacheKey: string;
  pastStreamSeconds: number;
  pastWallClockSeconds: number;
  pastUnmutedSeconds: number;
  pastActiveDaysInPeriod: number;
  pastHourlySeconds: number[];
  pastStreamerSeconds: Map<string, number>;
  pastStreamerUnmuted: Map<string, number>;
  pastStreamerDays: Map<string, number>;
  pastPlatformSeconds: Record<PlatformId, number>;
  previousPeriodStreamSeconds: number | null;
  pastDailyTrendBars: WatchTrendBar[];
  streaksWithoutToday: {
    allTimeActiveDays: number;
    currentStreakDays: number;
    longestStreakDays: number;
  };
  streaksWithToday: {
    allTimeActiveDays: number;
    currentStreakDays: number;
    longestStreakDays: number;
  };
}

export interface WatchReportCache {
  entry: CachedPastAggregate | null;
}

export function createWatchReportCache(): WatchReportCache {
  return { entry: null };
}

function buildPastAggregateForCache(
  store: WatchStatsStore,
  period: WatchStatsPeriod,
  todayKey: string,
  cacheKey: string
): CachedPastAggregate {
  const dailyWithoutToday: Record<string, DailyWatchBucket> = {};
  for (const [k, b] of Object.entries(store.daily)) {
    if (k !== todayKey) {
      dailyWithoutToday[k] = b;
    }
  }
  const syntheticTodayBucket: DailyWatchBucket = {
    date: todayKey,
    wallClockSeconds: 1,
    streamSeconds: 1,
    unmutedSeconds: 0,
    byStreamer: {},
    byPlatform: {},
  };

  const streaksWithoutToday = computeWatchStreaks(dailyWithoutToday, todayKey, store.totals);
  const streaksWithToday = computeWatchStreaks(
    { ...dailyWithoutToday, [todayKey]: syntheticTodayBucket },
    todayKey,
    store.totals
  );

  const periodDaysCount = period === 'today' ? 1 : period === '7d' ? 7 : period === '30d' ? 30 : 0;
  let pastStreamSeconds = 0;
  let pastWallClockSeconds = 0;
  let pastUnmutedSeconds = 0;
  let pastActiveDaysInPeriod = 0;
  const pastHourlySeconds = createZeroHourlyArray();
  const pastStreamerSeconds = new Map<string, number>();
  const pastStreamerUnmuted = new Map<string, number>();
  const pastStreamerDays = new Map<string, number>();
  const pastPlatformSeconds: Record<PlatformId, number> = {
    huya: 0,
    douyu: 0,
    bilibili: 0,
    douyin: 0,
    xiaohongshu: 0,
  };

  if (period === 'all') {
    if (store.totals.archivedStreamerActiveDays) {
      for (const [sk, dCount] of Object.entries(store.totals.archivedStreamerActiveDays)) {
        if (dCount > 0) {
          pastStreamerDays.set(sk, dCount);
        }
      }
    }
    for (const [dk, bucket] of Object.entries(dailyWithoutToday)) {
      if (!dk) continue;
      for (const [sk, sec] of Object.entries(bucket.byStreamer)) {
        if (sec > 0) {
          pastStreamerDays.set(sk, (pastStreamerDays.get(sk) ?? 0) + 1);
        }
      }
    }
  } else if (periodDaysCount > 1) {
    for (let i = periodDaysCount - 1; i >= 1; i--) {
      const dk = shiftLocalDateKey(todayKey, -i);
      const b = dailyWithoutToday[dk];
      if (!b) continue;
      if (b.streamSeconds > 0 || b.wallClockSeconds > 0) {
        pastActiveDaysInPeriod += 1;
      }
      pastStreamSeconds += b.streamSeconds;
      pastWallClockSeconds += b.wallClockSeconds;
      pastUnmutedSeconds += b.unmutedSeconds;
      if (b.hourlyWallSeconds) {
        for (let h = 0; h < 24; h++) {
          pastHourlySeconds[h] += b.hourlyWallSeconds[h] ?? 0;
        }
      }
      for (const [sk, sec] of Object.entries(b.byStreamer)) {
        if (sec <= 0) continue;
        pastStreamerSeconds.set(sk, (pastStreamerSeconds.get(sk) ?? 0) + sec);
        pastStreamerDays.set(sk, (pastStreamerDays.get(sk) ?? 0) + 1);
        const rec = store.streamers[sk];
        const plat: PlatformId | null = rec?.platform ?? asLivePlatform(sk.split(':')[0]);
        if (plat) pastPlatformSeconds[plat] += sec;
      }
      if (b.byStreamerUnmuted) {
        for (const [sk, sec] of Object.entries(b.byStreamerUnmuted)) {
          if (sec <= 0) continue;
          pastStreamerUnmuted.set(sk, (pastStreamerUnmuted.get(sk) ?? 0) + sec);
        }
      }
    }
  }

  let previousPeriodStreamSeconds: number | null = null;
  if (periodDaysCount > 0) {
    let prevSum = 0;
    for (let i = periodDaysCount * 2 - 1; i >= periodDaysCount; i--) {
      const prevKey = shiftLocalDateKey(todayKey, -i);
      prevSum += dailyWithoutToday[prevKey]?.streamSeconds ?? 0;
    }
    previousPeriodStreamSeconds = Math.round(prevSum);
  }

  const pastDailyTrendBars: WatchTrendBar[] = [];
  if (period !== 'today') {
    const chartDayCount = period === '7d' ? 7 : period === '30d' ? 30 : 14;
    for (let i = chartDayCount - 1; i >= 1; i--) {
      const dk = shiftLocalDateKey(todayKey, -i);
      const b = dailyWithoutToday[dk];
      const monthDay = dk.slice(5).replace('-', '/');
      const showTick =
        chartDayCount <= 7
          ? true
          : chartDayCount <= 14
            ? i % 2 === 0
            : i % 5 === 0;
      pastDailyTrendBars.push({
        key: dk,
        label: showTick ? monthDay : '',
        fullLabel: dk,
        seconds: Math.round(b?.streamSeconds ?? 0),
        wallClockSeconds: Math.round(b?.wallClockSeconds ?? 0),
        byPlatform: b?.byPlatform ? { ...b.byPlatform } : {},
        isToday: false,
      });
    }
  }

  return {
    cacheKey,
    pastStreamSeconds,
    pastWallClockSeconds,
    pastUnmutedSeconds,
    pastActiveDaysInPeriod,
    pastHourlySeconds,
    pastStreamerSeconds,
    pastStreamerUnmuted,
    pastStreamerDays,
    pastPlatformSeconds,
    previousPeriodStreamSeconds,
    pastDailyTrendBars,
    streaksWithoutToday,
    streaksWithToday,
  };
}

export interface BuildWatchStatsReportOptions {
  period: WatchStatsPeriod;
  channels?: ReadonlyArray<Channel>;
  liveStatuses?: Record<string, LiveRoomStatus>;
  activeStreamerKeys?: ReadonlySet<string>;
  activeSessionSecondsByKey?: ReadonlyMap<string, number>;
  sortBy?: WatchLeaderboardSort;
  platformFilter?: PlatformId | 'all';
  searchQuery?: string;
  nowMs?: number;
  historyRevision?: number;
  cache?: WatchReportCache;
}

export function buildWatchStatsReport(
  store: WatchStatsStore,
  options: BuildWatchStatsReportOptions
): WatchStatsReport {
  const {
    period,
    channels = [],
    liveStatuses = {},
    activeStreamerKeys = new Set<string>(),
    activeSessionSecondsByKey = new Map<string, number>(),
    sortBy = 'duration',
    platformFilter = 'all',
    searchQuery = '',
    nowMs = Date.now(),
    historyRevision,
    cache,
  } = options;

  const todayKey = formatLocalDateKey(nowMs);
  const channelByKey = new Map<string, Channel>();
  const channelByXhsHostId = new Map<string, Channel>();
  const channelHostByRawKey = new Map<string, string>();
  for (const ch of channels) {
    if (isLivePlatform(ch.platform)) {
      const dedupKey = getChannelDedupKey(ch);
      channelByKey.set(dedupKey, ch);
      if (ch.platform === 'xiaohongshu' && ch.roomId.trim().toLowerCase() !== 'home') {
        const cleanHost = sanitizeXiaohongshuHostId(ch.hostId);
        if (cleanHost) {
          channelByXhsHostId.set(cleanHost, ch);
          channelHostByRawKey.set(dedupKey, cleanHost);
        }
      }
    }
  }

  let cachedPast: CachedPastAggregate;
  if (cache && typeof historyRevision === 'number') {
    const expectedKey = `${period}|${todayKey}|${historyRevision}`;
    if (!cache.entry || cache.entry.cacheKey !== expectedKey) {
      cache.entry = buildPastAggregateForCache(store, period, todayKey, expectedKey);
    }
    cachedPast = cache.entry;
  } else {
    cachedPast = buildPastAggregateForCache(store, period, todayKey, '');
  }

  const todayBucket = store.daily[todayKey];
  const todayActive = Boolean(
    todayBucket && (todayBucket.streamSeconds > 0 || todayBucket.wallClockSeconds > 0)
  );
  const streaks = todayActive ? cachedPast.streaksWithToday : cachedPast.streaksWithoutToday;

  const periodDaysCount = period === 'today' ? 1 : period === '7d' ? 7 : period === '30d' ? 30 : 0;

  let streamSeconds = 0;
  let wallClockSeconds = 0;
  let unmutedSeconds = 0;
  let activeDaysInPeriod = 0;
  const hourlySeconds = createZeroHourlyArray();
  const periodStreamerSeconds = new Map<string, number>();
  const periodStreamerUnmuted = new Map<string, number>();
  const periodStreamerDays = new Map<string, number>(cachedPast.pastStreamerDays);
  const periodPlatformSeconds: Record<PlatformId, number> = {
    huya: cachedPast.pastPlatformSeconds.huya,
    douyu: cachedPast.pastPlatformSeconds.douyu,
    bilibili: cachedPast.pastPlatformSeconds.bilibili,
    douyin: cachedPast.pastPlatformSeconds.douyin,
    xiaohongshu: cachedPast.pastPlatformSeconds.xiaohongshu,
  };

  if (period === 'all') {
    streamSeconds = store.totals.streamSeconds;
    wallClockSeconds = store.totals.wallClockSeconds;
    unmutedSeconds = store.totals.unmutedSeconds;
    activeDaysInPeriod = streaks.allTimeActiveDays;
    for (let h = 0; h < 24; h++) {
      hourlySeconds[h] = store.totals.hourlyWallSeconds[h] ?? 0;
    }
    if (todayBucket) {
      for (const [sk, sec] of Object.entries(todayBucket.byStreamer)) {
        if (sec > 0) {
          periodStreamerDays.set(sk, (periodStreamerDays.get(sk) ?? 0) + 1);
        }
      }
    }
    for (const rec of Object.values(store.streamers)) {
      if (rec.totalSeconds > 0) {
        periodStreamerSeconds.set(rec.key, rec.totalSeconds);
        periodStreamerUnmuted.set(rec.key, rec.unmutedSeconds);
        periodPlatformSeconds[rec.platform] += rec.totalSeconds;
      }
    }
  } else {
    streamSeconds = cachedPast.pastStreamSeconds + (todayBucket?.streamSeconds ?? 0);
    wallClockSeconds = cachedPast.pastWallClockSeconds + (todayBucket?.wallClockSeconds ?? 0);
    unmutedSeconds = cachedPast.pastUnmutedSeconds + (todayBucket?.unmutedSeconds ?? 0);
    activeDaysInPeriod = cachedPast.pastActiveDaysInPeriod + (todayActive ? 1 : 0);

    for (let h = 0; h < 24; h++) {
      hourlySeconds[h] =
        cachedPast.pastHourlySeconds[h] + (todayBucket?.hourlyWallSeconds?.[h] ?? 0);
    }
    for (const [sk, sec] of cachedPast.pastStreamerSeconds.entries()) {
      periodStreamerSeconds.set(sk, sec);
    }
    for (const [sk, sec] of cachedPast.pastStreamerUnmuted.entries()) {
      periodStreamerUnmuted.set(sk, sec);
    }
    if (todayBucket) {
      for (const [sk, sec] of Object.entries(todayBucket.byStreamer)) {
        if (sec <= 0) continue;
        periodStreamerSeconds.set(sk, (periodStreamerSeconds.get(sk) ?? 0) + sec);
        periodStreamerDays.set(sk, (periodStreamerDays.get(sk) ?? 0) + 1);
        const rec = store.streamers[sk];
        const plat: PlatformId | null = rec?.platform ?? asLivePlatform(sk.split(':')[0]);
        if (plat) {
          periodPlatformSeconds[plat] += sec;
        }
      }
      if (todayBucket.byStreamerUnmuted) {
        for (const [sk, sec] of Object.entries(todayBucket.byStreamerUnmuted)) {
          if (sec <= 0) continue;
          periodStreamerUnmuted.set(sk, (periodStreamerUnmuted.get(sk) ?? 0) + sec);
        }
      }
    }
  }

  const previousPeriodStreamSeconds = cachedPast.previousPeriodStreamSeconds;
  let periodDeltaPct: number | null = null;
  if (
    periodDaysCount > 0 &&
    previousPeriodStreamSeconds !== null &&
    previousPeriodStreamSeconds >= 60
  ) {
    periodDeltaPct = Math.round(
      ((streamSeconds - previousPeriodStreamSeconds) / previousPeriodStreamSeconds) * 100
    );
  }

  const trendBars: WatchTrendBar[] = [];
  let trendGranularity: 'hourly' | 'daily' = 'daily';
  if (period === 'today') {
    trendGranularity = 'hourly';
    const hourly = todayBucket?.hourlyWallSeconds ?? createZeroHourlyArray();
    const curHour = new Date(nowMs).getHours();
    for (let h = 0; h < 24; h++) {
      const sec = Math.round(hourly[h] ?? 0);
      trendBars.push({
        key: `h-${h}`,
        label: h % 3 === 0 ? `${String(h).padStart(2, '0')}时` : '',
        fullLabel: `今日 ${String(h).padStart(2, '0')}:00 – ${String(h).padStart(2, '0')}:59`,
        seconds: sec,
        wallClockSeconds: sec,
        byPlatform: {},
        isToday: h === curHour,
      });
    }
  } else {
    trendBars.push(...cachedPast.pastDailyTrendBars, {
      key: todayKey,
      label: '今日',
      fullLabel: todayKey,
      seconds: Math.round(todayBucket?.streamSeconds ?? 0),
      wallClockSeconds: Math.round(todayBucket?.wallClockSeconds ?? 0),
      byPlatform: todayBucket?.byPlatform ? { ...todayBucket.byPlatform } : {},
      isToday: true,
    });
  }

  // Aggregate raw per-room entries by permanent streamer identity (Xiaohongshu `hostId` when available)
  const rawToGroup = new Map<string, string>();
  const groupToMembers = new Map<string, string[]>();
  const groupHostId = new Map<string, string>();

  const registerLogicalMember = (sk: string) => {
    if (rawToGroup.has(sk)) return;
    const rec = store.streamers[sk];
    const ch = channelByKey.get(sk);
    const platform: PlatformId | null =
      rec?.platform ??
      (ch && isLivePlatform(ch.platform) ? ch.platform : null) ??
      asLivePlatform(sk.split(':')[0]);
    const xhsHost =
      platform === 'xiaohongshu'
        ? sanitizeXiaohongshuHostId(rec?.hostId) || sanitizeXiaohongshuHostId(ch?.hostId)
        : undefined;
    const gKey = xhsHost ? `xiaohongshu:host:${xhsHost}` : sk;
    rawToGroup.set(sk, gKey);
    if (xhsHost) groupHostId.set(gKey, xhsHost);
    const list = groupToMembers.get(gKey);
    if (list) list.push(sk);
    else groupToMembers.set(gKey, [sk]);
  };

  for (const [sk, sec] of periodStreamerSeconds.entries()) {
    if (sec > 0) registerLogicalMember(sk);
  }
  for (const [sk, rec] of Object.entries(store.streamers)) {
    if (rec.totalSeconds > 0) registerLogicalMember(sk);
  }

  const multiMemberGroups = new Set<string>();
  for (const [gKey, members] of groupToMembers.entries()) {
    if (members.length > 1) multiMemberGroups.add(gKey);
  }

  const periodBuckets: DailyWatchBucket[] = [];
  if (period === 'all') {
    for (const b of Object.values(store.daily)) periodBuckets.push(b);
  } else {
    for (let i = periodDaysCount - 1; i >= 0; i--) {
      const dk = i === 0 ? todayKey : shiftLocalDateKey(todayKey, -i);
      const b = store.daily[dk];
      if (b) periodBuckets.push(b);
    }
  }

  const periodOverlap = computeGroupOverlapDeductions(
    periodBuckets,
    rawToGroup,
    multiMemberGroups
  );
  const allTimeOverlap =
    period === 'all'
      ? periodOverlap
      : computeGroupOverlapDeductions(
          Object.values(store.daily),
          rawToGroup,
          multiMemberGroups
        );

  const streamerCountByPlatform: Record<PlatformId, number> = {
    huya: 0,
    douyu: 0,
    bilibili: 0,
    douyin: 0,
    xiaohongshu: 0,
  };
  const activePeriodGroups = new Set<string>();
  for (const [sk, sec] of periodStreamerSeconds.entries()) {
    if (sec <= 0) continue;
    const gKey = rawToGroup.get(sk) ?? sk;
    if (activePeriodGroups.has(gKey)) continue;
    activePeriodGroups.add(gKey);
    const rec = store.streamers[sk];
    const plat: PlatformId | null = rec?.platform ?? asLivePlatform(sk.split(':')[0]);
    if (plat) streamerCountByPlatform[plat] += 1;
  }

  const totalPlatformSec = PLATFORM_LIST.reduce(
    (acc, p) => acc + periodPlatformSeconds[p.id],
    0
  );
  const platformBreakdown: PlatformWatchBreakdownItem[] = PLATFORM_LIST.map((p) => {
    const sec = Math.round(periodPlatformSeconds[p.id]);
    const sharePct =
      totalPlatformSec > 0
        ? Math.round((periodPlatformSeconds[p.id] / totalPlatformSec) * 1000) / 10
        : 0;
    return {
      platform: p.id,
      name: p.name,
      shortName: p.shortName,
      color: p.color,
      bgTint: p.bgTint,
      seconds: sec,
      sharePct,
      streamerCount: streamerCountByPlatform[p.id],
    };
  }).sort((a, b) => b.seconds - a.seconds);

  const rawLeaderboard: StreamerLeaderboardItem[] = [];
  for (const gKey of activePeriodGroups) {
    const members = groupToMembers.get(gKey) ?? [gKey];
    let rawPeriodSum = 0;
    let rawPeriodUnmutedSum = 0;
    let rawAllTimeSum = 0;
    let rawAllTimeUnmutedSum = 0;
    let sessionCount = 0;
    let longestSessionMax = 0;
    let firstWatchedMin = Number.POSITIVE_INFINITY;
    let lastWatchedMax = 0;
    let isCurrentlyWatching = false;
    let currentSessionSeconds = 0;
    let latestRec: StreamerWatchRecord | undefined;

    for (const sk of members) {
      const pSec = periodStreamerSeconds.get(sk) ?? 0;
      const pUnm = periodStreamerUnmuted.get(sk) ?? 0;
      rawPeriodSum += pSec;
      rawPeriodUnmutedSum += pUnm;

      const rec = store.streamers[sk];
      if (rec) {
        rawAllTimeSum += rec.totalSeconds;
        rawAllTimeUnmutedSum += rec.unmutedSeconds;
        sessionCount +=
          typeof rec.sessionCount === 'number'
            ? rec.sessionCount
            : rec.totalSeconds >= MIN_SESSION_COUNT_SECONDS
              ? 1
              : 0;
        longestSessionMax = Math.max(longestSessionMax, rec.longestSessionSeconds);
        firstWatchedMin = Math.min(firstWatchedMin, rec.firstWatchedAt);
        lastWatchedMax = Math.max(lastWatchedMax, rec.lastWatchedAt);
        if (!latestRec || rec.lastWatchedAt >= latestRec.lastWatchedAt) {
          latestRec = rec;
        }
      } else {
        rawAllTimeSum += pSec;
        rawAllTimeUnmutedSum += pUnm;
        if (pSec >= MIN_SESSION_COUNT_SECONDS) sessionCount += 1;
      }

      if (activeStreamerKeys.has(sk)) {
        isCurrentlyWatching = true;
      }
      const curSess = Math.round(activeSessionSecondsByKey.get(sk) ?? 0);
      if (curSess > currentSessionSeconds) {
        currentSessionSeconds = curSess;
      }
    }

    const archivedOverlapSec = store.totals.archivedGroupOverlapSeconds?.[gKey] ?? 0;
    const archivedOverlapUnm = store.totals.archivedGroupOverlapUnmuted?.[gKey] ?? 0;
    const dedupPeriodSec = Math.max(
      0,
      rawPeriodSum -
        (periodOverlap.overlapSecByGroup.get(gKey) ?? 0) -
        (period === 'all' ? archivedOverlapSec : 0)
    );
    if (dedupPeriodSec <= 0) continue;
    const dedupPeriodUnmuted = Math.max(
      0,
      Math.min(
        dedupPeriodSec,
        rawPeriodUnmutedSum -
          (periodOverlap.overlapUnmutedByGroup.get(gKey) ?? 0) -
          (period === 'all' ? archivedOverlapUnm : 0)
      )
    );
    const dedupAllTimeSec = Math.max(
      dedupPeriodSec,
      rawAllTimeSum -
        (allTimeOverlap.overlapSecByGroup.get(gKey) ?? 0) -
        archivedOverlapSec
    );
    const dedupAllTimeUnmuted = Math.max(
      0,
      Math.min(
        dedupAllTimeSec,
        rawAllTimeUnmutedSum -
          (allTimeOverlap.overlapUnmutedByGroup.get(gKey) ?? 0) -
          archivedOverlapUnm
      )
    );

    const hostId = groupHostId.get(gKey);
    const primaryKey = latestRec?.key ?? members[0];
    const ch =
      (hostId ? channelByXhsHostId.get(hostId) : undefined) ??
      members.map((k) => channelByKey.get(k)).find((c): c is Channel => Boolean(c));
    const platFromKey = primaryKey.split(':')[0];
    const roomFromKey = primaryKey.includes(':')
      ? primaryKey.slice(primaryKey.indexOf(':') + 1)
      : '';
    const platform: PlatformId | null =
      latestRec?.platform ??
      (ch && isLivePlatform(ch.platform) ? ch.platform : null) ??
      asLivePlatform(platFromKey);
    if (!platform) continue;
    const roomId = ch?.roomId || latestRec?.roomId || roomFromKey;
    if (!roomId || roomId === 'home') continue;

    // Pick best non-placeholder display name across bookmark & merged session records
    let displayName =
      latestRec?.displayName || `${PLATFORMS[platform].shortName} ${roomId}`;
    if (members.length > 1 && isPlaceholderName(platform, latestRec?.roomId || roomId, displayName)) {
      for (const sk of members) {
        const r = store.streamers[sk];
        if (r && !isPlaceholderName(platform, r.roomId, r.displayName)) {
          displayName = r.displayName;
          break;
        }
      }
    }
    if (ch && (!isPlaceholderName(platform, ch.roomId, ch.name) || !latestRec?.displayName)) {
      displayName = ch.name;
    }

    let activeDaysCount = 1;
    if (members.length === 1) {
      activeDaysCount = Math.max(1, periodStreamerDays.get(members[0]) ?? 1);
    } else {
      const distinctDates = new Set<string>();
      for (const b of periodBuckets) {
        if (members.some((k) => (b.byStreamer[k] ?? 0) > 0)) {
          distinctDates.add(b.date);
        }
      }
      let archivedDaysCount = 0;
      if (period === 'all') {
        const archivedGroupDays = store.totals.archivedGroupActiveDays?.[gKey];
        if (typeof archivedGroupDays === 'number' && archivedGroupDays > 0) {
          archivedDaysCount = archivedGroupDays;
        } else if (store.totals.archivedStreamerActiveDays) {
          for (const k of members) {
            archivedDaysCount = Math.max(
              archivedDaysCount,
              store.totals.archivedStreamerActiveDays[k] ?? 0
            );
          }
        }
      }
      activeDaysCount = Math.max(1, distinctDates.size + archivedDaysCount);
    }

    const liveInfo = ch ? liveStatuses[ch.id] : undefined;
    const liveState: LiveStatusState = liveInfo?.status ?? 'unknown';
    const periodSeconds = Math.round(dedupPeriodSec);
    const periodUnmuted = Math.min(periodSeconds, Math.round(dedupPeriodUnmuted));
    const allTimeSeconds = Math.max(periodSeconds, Math.round(dedupAllTimeSec));
    const allTimeUnmutedSeconds = Math.min(allTimeSeconds, Math.round(dedupAllTimeUnmuted));
    const audioFocusPct =
      periodSeconds > 0 ? Math.min(100, Math.round((periodUnmuted / periodSeconds) * 100)) : 0;
    const sharePct =
      streamSeconds > 0
        ? Math.min(100, Math.round((dedupPeriodSec / streamSeconds) * 1000) / 10)
        : 0;
    const longestSessionSeconds = Math.max(Math.round(longestSessionMax), currentSessionSeconds);

    rawLeaderboard.push({
      key: gKey,
      memberKeys: [...members],
      platform,
      roomId,
      ...(hostId ? { hostId } : {}),
      displayName,
      lastTitle: liveInfo?.title || latestRec?.lastTitle,
      category: liveInfo?.category || latestRec?.category,
      group: ch?.group,
      url: ch?.url || latestRec?.url || buildCanonicalUrl(platform, roomId),
      channelId: ch?.id ?? null,
      isBookmarked: Boolean(ch),
      liveState,
      isCurrentlyWatching,
      currentSessionSeconds,
      periodSeconds,
      periodUnmutedSeconds: periodUnmuted,
      allTimeSeconds,
      allTimeUnmutedSeconds,
      audioFocusPct,
      sharePct,
      barRatio: 0,
      sessionCount,
      longestSessionSeconds,
      activeDaysInPeriod: activeDaysCount,
      firstWatchedAt: Number.isFinite(firstWatchedMin) ? firstWatchedMin : nowMs,
      lastWatchedAt: lastWatchedMax > 0 ? lastWatchedMax : nowMs,
    });
  }

  const watchedStreamerCount = rawLeaderboard.length;

  const q = searchQuery.trim().toLowerCase();
  const filteredLeaderboard = rawLeaderboard.filter((item) => {
    if (platformFilter !== 'all' && item.platform !== platformFilter) return false;
    if (!q) return true;
    return (
      item.displayName.toLowerCase().includes(q) ||
      item.roomId.toLowerCase().includes(q) ||
      (item.category || '').toLowerCase().includes(q) ||
      (item.group || '').toLowerCase().includes(q) ||
      (item.lastTitle || '').toLowerCase().includes(q) ||
      PLATFORMS[item.platform].name.toLowerCase().includes(q)
    );
  });

  filteredLeaderboard.sort((a, b) => {
    if (sortBy === 'unmuted') {
      if (b.periodUnmutedSeconds !== a.periodUnmutedSeconds) {
        return b.periodUnmutedSeconds - a.periodUnmutedSeconds;
      }
    } else if (sortBy === 'recent') {
      if (a.isCurrentlyWatching !== b.isCurrentlyWatching) {
        return a.isCurrentlyWatching ? -1 : 1;
      }
      if (b.lastWatchedAt !== a.lastWatchedAt) {
        return b.lastWatchedAt - a.lastWatchedAt;
      }
    } else if (sortBy === 'sessions') {
      if (b.sessionCount !== a.sessionCount) {
        return b.sessionCount - a.sessionCount;
      }
    }
    if (b.periodSeconds !== a.periodSeconds) {
      return b.periodSeconds - a.periodSeconds;
    }
    return b.lastWatchedAt - a.lastWatchedAt;
  });

  const maxMetric = filteredLeaderboard.reduce((max, item) => {
    const val = sortBy === 'unmuted' ? item.periodUnmutedSeconds : item.periodSeconds;
    return val > max ? val : max;
  }, 0);

  for (const item of filteredLeaderboard) {
    const val = sortBy === 'unmuted' ? item.periodUnmutedSeconds : item.periodSeconds;
    item.barRatio = maxMetric > 0 ? Math.max(0.03, Math.min(1, val / maxMetric)) : 0;
  }

  const roundedStreamSec = Math.round(streamSeconds);
  const roundedWallSec = Math.min(roundedStreamSec, Math.round(wallClockSeconds));
  const multiScreenBonusSeconds = Math.max(0, roundedStreamSec - roundedWallSec);
  const concurrencyMultiplier =
    roundedWallSec >= 30
      ? Math.max(1, Math.round((roundedStreamSec / roundedWallSec) * 100) / 100)
      : 1;

  const divisorDays =
    period === 'today'
      ? 1
      : period === '7d'
        ? 7
        : period === '30d'
          ? 30
          : Math.max(1, streaks.allTimeActiveDays);

  return {
    period,
    streamSeconds: roundedStreamSec,
    wallClockSeconds: roundedWallSec,
    unmutedSeconds: Math.min(roundedWallSec, Math.round(unmutedSeconds)),
    multiScreenBonusSeconds,
    concurrencyMultiplier,
    watchedStreamerCount,
    allTimeStreamerCount: countDistinctLogicalStreamers(store.streamers, channelHostByRawKey),
    activeDaysInPeriod,
    allTimeActiveDays: streaks.allTimeActiveDays,
    currentStreakDays: streaks.currentStreakDays,
    longestStreakDays: streaks.longestStreakDays,
    dailyAverageSeconds: Math.round(roundedStreamSec / divisorDays),
    previousPeriodStreamSeconds,
    periodDeltaPct,
    trendGranularity,
    trendBars,
    platformBreakdown,
    hourlySeconds: hourlySeconds.map((v) => Math.round(v)),
    persona: deriveWatchHabitPersona(hourlySeconds),
    leaderboard: filteredLeaderboard,
  };
}

/**
 * Build a lightweight map of `streamerKey -> allTimeSeconds` for Sidebar badges & sorting.
 */
export function buildStreamerSecondsLookup(store: WatchStatsStore): Record<string, number> {
  const map: Record<string, number> = {};
  const rawToHostGroup = new Map<string, string>();
  const hostGroupMembers = new Map<string, string[]>();
  const rawHostSum = new Map<string, number>();

  for (const [key, rec] of Object.entries(store.streamers)) {
    const sec = Math.round(rec.totalSeconds);
    if (sec > 0) {
      map[key] = sec;
      if (rec.platform === 'xiaohongshu') {
        const cleanHost = sanitizeXiaohongshuHostId(rec.hostId);
        if (cleanHost) {
          const gKey = `xiaohongshu:host:${cleanHost}`;
          rawToHostGroup.set(key, gKey);
          rawHostSum.set(gKey, (rawHostSum.get(gKey) ?? 0) + rec.totalSeconds);
          const list = hostGroupMembers.get(gKey);
          if (list) list.push(key);
          else hostGroupMembers.set(gKey, [key]);
        }
      }
    }
  }

  if (hostGroupMembers.size > 0) {
    const multiGroups = new Set<string>();
    for (const [gKey, members] of hostGroupMembers.entries()) {
      if (members.length > 1) multiGroups.add(gKey);
    }
    const { overlapSecByGroup } = computeGroupOverlapDeductions(
      Object.values(store.daily),
      rawToHostGroup,
      multiGroups
    );
    for (const [gKey, sumSec] of rawHostSum.entries()) {
      const archivedOverlap = store.totals.archivedGroupOverlapSeconds?.[gKey] ?? 0;
      const dedup = Math.max(
        0,
        Math.round(sumSec - (overlapSecByGroup.get(gKey) ?? 0) - archivedOverlap)
      );
      if (dedup > 0) {
        map[gKey] = dedup;
      }
    }
  }

  return map;
}

/**
 * Merge newly recorded session stats onto a base disk store (used if a transient startup read lock
 * later clears before saving, so historical disk data is never lost).
 */
export function mergeWatchStatsStores(
  diskBase: WatchStatsStore,
  sessionOverlay: WatchStatsStore,
  now = Date.now()
): WatchStatsStore {
  const merged = sanitizeWatchStatsStore(diskBase, now);
  const overlay = sanitizeWatchStatsStore(sessionOverlay, now);

  merged.totals.wallClockSeconds = round2(
    merged.totals.wallClockSeconds + overlay.totals.wallClockSeconds
  );
  merged.totals.streamSeconds = round2(
    merged.totals.streamSeconds + overlay.totals.streamSeconds
  );
  merged.totals.unmutedSeconds = round2(
    merged.totals.unmutedSeconds + overlay.totals.unmutedSeconds
  );
  for (let h = 0; h < 24; h++) {
    merged.totals.hourlyWallSeconds[h] = round2(
      (merged.totals.hourlyWallSeconds[h] ?? 0) + (overlay.totals.hourlyWallSeconds[h] ?? 0)
    );
  }

  for (const [sk, rec] of Object.entries(overlay.streamers)) {
    const prev = merged.streamers[sk];
    if (!prev) {
      merged.streamers[sk] = { ...rec };
    } else {
      const mergedHostId =
        prev.platform === 'xiaohongshu'
          ? sanitizeXiaohongshuHostId(rec.hostId) || sanitizeXiaohongshuHostId(prev.hostId)
          : undefined;
      merged.streamers[sk] = {
        ...prev,
        ...(mergedHostId ? { hostId: mergedHostId } : {}),
        displayName: !isPlaceholderName(rec.platform, rec.roomId, rec.displayName)
          ? rec.displayName
          : prev.displayName,
        lastTitle: rec.lastTitle || prev.lastTitle,
        category: rec.category || prev.category,
        url: rec.url || prev.url,
        totalSeconds: round2(prev.totalSeconds + rec.totalSeconds),
        unmutedSeconds: round2(prev.unmutedSeconds + rec.unmutedSeconds),
        soloSeconds: round2(prev.soloSeconds + rec.soloSeconds),
        sessionCount: prev.sessionCount + rec.sessionCount,
        longestSessionSeconds: Math.max(prev.longestSessionSeconds, rec.longestSessionSeconds),
        firstWatchedAt: Math.min(prev.firstWatchedAt, rec.firstWatchedAt),
        lastWatchedAt: Math.max(prev.lastWatchedAt, rec.lastWatchedAt),
      };
    }
  }

  for (const [dk, b] of Object.entries(overlay.daily)) {
    const prev = merged.daily[dk];
    if (!prev) {
      merged.daily[dk] = b;
      continue;
    }
    if (prev.slices && b.slices) {
      const combinedSlices = { ...prev.slices };
      for (const [sliceKey, sec] of Object.entries(b.slices)) {
        combinedSlices[sliceKey] = round2((combinedSlices[sliceKey] ?? 0) + sec);
      }
      merged.daily[dk] = recomputeBucketFromSlices(dk, combinedSlices);
      continue;
    }
    const nextByStreamer = { ...prev.byStreamer };
    for (const [sk, sec] of Object.entries(b.byStreamer)) {
      nextByStreamer[sk] = round2((nextByStreamer[sk] ?? 0) + sec);
    }
    const nextByStreamerUnmuted = { ...(prev.byStreamerUnmuted ?? {}) };
    for (const [sk, sec] of Object.entries(b.byStreamerUnmuted ?? {})) {
      nextByStreamerUnmuted[sk] = round2((nextByStreamerUnmuted[sk] ?? 0) + sec);
    }
    const nextByPlatform = { ...prev.byPlatform };
    for (const [pid, sec] of Object.entries(b.byPlatform)) {
      const validPid = asLivePlatform(pid);
      if (validPid && sec) {
        nextByPlatform[validPid] = round2((nextByPlatform[validPid] ?? 0) + sec);
      }
    }
    const nextHourly = createZeroHourlyArray();
    for (let h = 0; h < 24; h++) {
      nextHourly[h] = round2(
        (prev.hourlyWallSeconds?.[h] ?? 0) + (b.hourlyWallSeconds?.[h] ?? 0)
      );
    }
    merged.daily[dk] = {
      date: dk,
      wallClockSeconds: round2(prev.wallClockSeconds + b.wallClockSeconds),
      streamSeconds: round2(prev.streamSeconds + b.streamSeconds),
      unmutedSeconds: round2(prev.unmutedSeconds + b.unmutedSeconds),
      byStreamer: nextByStreamer,
      byStreamerUnmuted: nextByStreamerUnmuted,
      byPlatform: nextByPlatform,
      hourlyWallSeconds: nextHourly,
    };
  }

  merged.updatedAt = now;
  return merged;
}

export function escapeCsvCell(value: string): string {
  // 主播名来自平台，CSV 双引号本身无法阻止表格软件将名称识别为公式。
  const text = /^\s*[=+@-]/.test(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

export function formatWatchDuration(
  rawSeconds: number,
  style: 'full' | 'compact' | 'badge' = 'full'
): string {
  const totalSec = Math.max(0, Math.floor(Number.isFinite(rawSeconds) ? rawSeconds : 0));

  if (style === 'badge') {
    if (totalSec < 60) return '<1m';
    if (totalSec < 3600) return `${Math.floor(totalSec / 60)}m`;
    const hours = totalSec / 3600;
    return hours >= 100 ? `${Math.round(hours)}h` : `${hours.toFixed(1).replace(/\.0$/, '')}h`;
  }

  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (style === 'compact') {
    if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    if (mins > 0) return `${mins}m`;
    return `${secs}s`;
  }

  if (hours > 0) {
    return mins > 0 ? `${hours}小时 ${mins}分` : `${hours}小时`;
  }
  if (mins > 0) {
    return secs > 0 && mins < 10 ? `${mins}分 ${secs}秒` : `${mins}分钟`;
  }
  return `${secs}秒`;
}

export function formatRelativeWatchTime(ts: number, nowMs = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '未知';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;

  const todayKey = formatLocalDateKey(nowMs);
  const targetKey = formatLocalDateKey(ts);
  const d = new Date(ts);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

  if (targetKey === todayKey) {
    return `今天 ${hhmm}`;
  }
  if (targetKey === shiftLocalDateKey(todayKey, -1)) {
    return `昨天 ${hhmm}`;
  }
  const diffDays = Math.floor(diffSec / 86400);
  if (diffDays < 7) {
    return `${diffDays} 天前`;
  }
  const sameYear = d.getFullYear() === new Date(nowMs).getFullYear();
  if (sameYear) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

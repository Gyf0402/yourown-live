import type {
  AppSettings,
  StageDecodeCap,
  StageDockWindowPreferences,
  StageGridSize,
  StageMultiscreenSettings,
  StageQualityMode,
} from './types';

export const MIN_STAGE_GRID_DIM = 1;
export const MAX_STAGE_GRID_DIM = 9;
export const DEFAULT_STAGE_GRID: Readonly<StageGridSize> = Object.freeze({ rows: 3, cols: 3 });
export const DEFAULT_STAGE_DECODE_CAP: StageDecodeCap = 16;
export const DENSE_STAGE_GRID_THRESHOLD = 9;

export interface StageGridPresetItem {
  id: string;
  label: string;
  rows: number;
  cols: number;
}

export const STAGE_GRID_PRESETS: ReadonlyArray<StageGridPresetItem> = Object.freeze([
  { id: '2x2', label: '2×2', rows: 2, cols: 2 },
  { id: '3x3', label: '3×3', rows: 3, cols: 3 },
  { id: '4x4', label: '4×4', rows: 4, cols: 4 },
  { id: '5x5', label: '5×5', rows: 5, cols: 5 },
]);

export interface StageDecodeCapOption {
  value: StageDecodeCap;
  label: string;
  warn?: boolean;
}

export const STAGE_DECODE_CAP_OPTIONS: ReadonlyArray<StageDecodeCapOption> = Object.freeze([
  { value: 9, label: '9 路' },
  { value: 16, label: '16 路' },
  { value: 25, label: '25 路' },
  { value: 'unlimited', label: '不限', warn: true },
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampGridDim(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(MIN_STAGE_GRID_DIM, Math.min(MAX_STAGE_GRID_DIM, Math.trunc(raw)));
}

export function sanitizeStageGridSize(
  raw: unknown,
  fallback: StageGridSize = DEFAULT_STAGE_GRID
): StageGridSize {
  if (!isPlainRecord(raw)) {
    return { rows: fallback.rows, cols: fallback.cols };
  }
  return {
    rows: clampGridDim(raw.rows, fallback.rows),
    cols: clampGridDim(raw.cols, fallback.cols),
  };
}

export function sanitizeStageGridSizeOptional(raw: unknown): StageGridSize | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (
    typeof raw.rows !== 'number' ||
    !Number.isFinite(raw.rows) ||
    typeof raw.cols !== 'number' ||
    !Number.isFinite(raw.cols)
  ) {
    return undefined;
  }
  return {
    rows: clampGridDim(raw.rows, DEFAULT_STAGE_GRID.rows),
    cols: clampGridDim(raw.cols, DEFAULT_STAGE_GRID.cols),
  };
}

export function sanitizeStageDecodeCap(
  raw: unknown,
  fallback: StageDecodeCap = DEFAULT_STAGE_DECODE_CAP
): StageDecodeCap {
  if (raw === 9 || raw === 16 || raw === 25 || raw === 'unlimited') return raw;
  return fallback;
}

export function sanitizeStageQualityModeOptional(raw: unknown): StageQualityMode | undefined {
  if (raw === 'quality' || raw === 'balanced' || raw === 'economy') return raw;
  return undefined;
}

export function sanitizeStageDockWindowPreferences(
  raw: unknown
): StageDockWindowPreferences | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: StageDockWindowPreferences = {};
  if (typeof raw.displayId === 'number' && Number.isSafeInteger(raw.displayId)) {
    out.displayId = raw.displayId;
  }
  if (isPlainRecord(raw.bounds)) {
    const { x, y, width, height } = raw.bounds;
    if (
      typeof x === 'number' && Number.isFinite(x) &&
      typeof y === 'number' && Number.isFinite(y) &&
      typeof width === 'number' && Number.isFinite(width) && width > 0 &&
      typeof height === 'number' && Number.isFinite(height) && height > 0
    ) {
      out.bounds = {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      };
    }
  }
  if (typeof raw.maximized === 'boolean') out.maximized = raw.maximized;
  if (typeof raw.alwaysOnTop === 'boolean') out.alwaysOnTop = raw.alwaysOnTop;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createDefaultStageMultiscreenSettings(): StageMultiscreenSettings {
  return {
    enabled: false,
    grid: { rows: DEFAULT_STAGE_GRID.rows, cols: DEFAULT_STAGE_GRID.cols },
    decodeCap: DEFAULT_STAGE_DECODE_CAP,
  };
}

export function sanitizeStageMultiscreenRevision(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

export function bumpStageMultiscreenRevision(ms?: StageMultiscreenSettings): number {
  return sanitizeStageMultiscreenRevision(ms?.multiscreenRevision) + 1;
}

export function sanitizeStageMultiscreenSettings(raw: unknown): StageMultiscreenSettings {
  if (!isPlainRecord(raw)) return createDefaultStageMultiscreenSettings();
  const preferredQuality = sanitizeStageQualityModeOptional(raw.preferredQuality);
  const compactFlvBuffer = typeof raw.compactFlvBuffer === 'boolean' ? raw.compactFlvBuffer : undefined;
  const danmakuEnabled = typeof raw.danmakuEnabled === 'boolean' ? raw.danmakuEnabled : undefined;
  const window = sanitizeStageDockWindowPreferences(raw.window);
  const multiscreenRevision = sanitizeStageMultiscreenRevision(raw.multiscreenRevision);
  return {
    enabled: raw.enabled === true,
    ...(multiscreenRevision > 0 ? { multiscreenRevision } : {}),
    grid: sanitizeStageGridSize(raw.grid, DEFAULT_STAGE_GRID),
    decodeCap: sanitizeStageDecodeCap(raw.decodeCap, DEFAULT_STAGE_DECODE_CAP),
    ...(preferredQuality !== undefined ? { preferredQuality } : {}),
    ...(compactFlvBuffer !== undefined ? { compactFlvBuffer } : {}),
    ...(danmakuEnabled !== undefined ? { danmakuEnabled } : {}),
    ...(window !== undefined ? { window } : {}),
  };
}

export interface EffectiveStageDockPlaybackPrefs {
  grid: StageGridSize;
  pageCapacity: number;
  dense: boolean;
  decodeCap: StageDecodeCap;
  qualityMode: StageQualityMode;
  previewHeight: 480 | 720 | undefined;
  compactFlvBuffer: boolean;
  danmakuEnabled: boolean;
}

/**
 * Computes effective dock playback settings without mutating any pane's saved
 * `preferredQualityId`, `preferredLineId`, or `danmakuEnabled`.
 * When `rows * cols >= 9` and the user did not explicitly override, automatically
 * enables economy (480p), compact FLV buffers, and disables dock danmaku.
 */
export function resolveEffectiveStageDockPlaybackPrefs(
  settings: Pick<AppSettings, 'stageQualityMode' | 'compactFlvBuffer' | 'stageMultiscreen'>
): EffectiveStageDockPlaybackPrefs {
  const ms = sanitizeStageMultiscreenSettings(settings.stageMultiscreen);
  const pageCapacity = ms.grid.rows * ms.grid.cols;
  const dense = pageCapacity >= DENSE_STAGE_GRID_THRESHOLD;
  const qualityMode: StageQualityMode =
    ms.preferredQuality ?? (dense ? 'economy' : (settings.stageQualityMode ?? 'quality'));
  const previewHeight: 480 | 720 | undefined =
    qualityMode === 'economy' ? 480 : qualityMode === 'balanced' ? 720 : undefined;
  const compactFlvBuffer = ms.compactFlvBuffer ?? (dense ? true : Boolean(settings.compactFlvBuffer));
  const danmakuEnabled = ms.danmakuEnabled ?? false;

  return {
    grid: ms.grid,
    pageCapacity,
    dense,
    decodeCap: ms.decodeCap,
    qualityMode,
    previewHeight,
    compactFlvBuffer,
    danmakuEnabled,
  };
}

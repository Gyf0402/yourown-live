const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  DEFAULT_STAGE_DECODE_CAP,
  DEFAULT_STAGE_GRID,
  STAGE_DECODE_CAP_OPTIONS,
  STAGE_GRID_PRESETS,
  createDefaultStageMultiscreenSettings,
  resolveEffectiveStageDockPlaybackPrefs,
  sanitizeStageDecodeCap,
  sanitizeStageDockWindowPreferences,
  sanitizeStageGridSize,
  sanitizeStageGridSizeOptional,
  sanitizeStageMultiscreenSettings,
} = require('../dist-electron/shared/stage-dock-settings.js');

test('网格尺寸、解码上限与多屏偏好清洗处理所有非法与边界输入', () => {
  assert.deepEqual(DEFAULT_STAGE_GRID, { rows: 3, cols: 3 });
  assert.equal(DEFAULT_STAGE_DECODE_CAP, 16);
  assert.equal(STAGE_GRID_PRESETS.length, 4);
  assert.equal(STAGE_DECODE_CAP_OPTIONS.length, 4);

  assert.deepEqual(sanitizeStageGridSize(null), { rows: 3, cols: 3 });
  assert.deepEqual(sanitizeStageGridSize({ rows: 0, cols: 12 }), { rows: 1, cols: 9 });
  assert.deepEqual(sanitizeStageGridSize({ rows: 4.8, cols: 5.2 }), { rows: 4, cols: 5 });
  assert.deepEqual(sanitizeStageGridSize({ rows: NaN, cols: Infinity }), { rows: 3, cols: 3 });

  assert.equal(sanitizeStageGridSizeOptional(undefined), undefined);
  assert.equal(sanitizeStageGridSizeOptional({ rows: '3', cols: 3 }), undefined);
  assert.deepEqual(sanitizeStageGridSizeOptional({ rows: 9, cols: 9 }), { rows: 9, cols: 9 });

  for (const valid of [9, 16, 25, 'unlimited']) {
    assert.equal(sanitizeStageDecodeCap(valid), valid);
  }
  for (const invalid of [0, 4, 12, 81, '16', null, undefined, NaN]) {
    assert.equal(sanitizeStageDecodeCap(invalid), 16);
  }

  assert.equal(sanitizeStageDockWindowPreferences(null), undefined);
  assert.deepEqual(
    sanitizeStageDockWindowPreferences({
      displayId: 42,
      bounds: { x: -1920.4, y: 10.6, width: 1200, height: 800 },
      maximized: true,
      alwaysOnTop: false,
    }),
    {
      displayId: 42,
      bounds: { x: -1920, y: 11, width: 1200, height: 800 },
      maximized: true,
      alwaysOnTop: false,
    }
  );
  assert.equal(
    sanitizeStageDockWindowPreferences({ bounds: { x: 0, y: 0, width: -10, height: 100 } }),
    undefined
  );

  assert.deepEqual(sanitizeStageMultiscreenSettings(undefined), createDefaultStageMultiscreenSettings());
  assert.deepEqual(
    sanitizeStageMultiscreenSettings({
      enabled: true,
      grid: { rows: 6, cols: 6 },
      decodeCap: 25,
      preferredQuality: 'balanced',
      compactFlvBuffer: false,
      danmakuEnabled: true,
    }),
    {
      enabled: true,
      grid: { rows: 6, cols: 6 },
      decodeCap: 25,
      preferredQuality: 'balanced',
      compactFlvBuffer: false,
      danmakuEnabled: true,
    }
  );
});

test('网格容量 >= 9 时自动启用节能 480p、精简缓存并关闭副屏弹幕，允许显式覆盖', () => {
  // Default 3x3 (9 cells >= 9): auto economy + compact buffer + danmaku false
  const denseDefault = resolveEffectiveStageDockPlaybackPrefs({
    stageQualityMode: 'quality',
    compactFlvBuffer: false,
    stageMultiscreen: { enabled: true, grid: { rows: 3, cols: 3 }, decodeCap: 16 },
  });
  assert.equal(denseDefault.dense, true);
  assert.equal(denseDefault.pageCapacity, 9);
  assert.equal(denseDefault.qualityMode, 'economy');
  assert.equal(denseDefault.previewHeight, 480);
  assert.equal(denseDefault.compactFlvBuffer, true);
  assert.equal(denseDefault.danmakuEnabled, false);

  // Low density 2x2 (4 cells < 9): inherits global stageQualityMode / compactFlvBuffer
  const sparseDefault = resolveEffectiveStageDockPlaybackPrefs({
    stageQualityMode: 'quality',
    compactFlvBuffer: false,
    stageMultiscreen: { enabled: true, grid: { rows: 2, cols: 2 }, decodeCap: 16 },
  });
  assert.equal(sparseDefault.dense, false);
  assert.equal(sparseDefault.qualityMode, 'quality');
  assert.equal(sparseDefault.previewHeight, undefined);
  assert.equal(sparseDefault.compactFlvBuffer, false);
  assert.equal(sparseDefault.danmakuEnabled, false);

  // Explicit user override on dense 4x4 honored without touching global settings
  const denseOverride = resolveEffectiveStageDockPlaybackPrefs({
    stageQualityMode: 'economy',
    compactFlvBuffer: true,
    stageMultiscreen: {
      enabled: true,
      grid: { rows: 4, cols: 4 },
      decodeCap: 25,
      preferredQuality: 'balanced',
      compactFlvBuffer: false,
      danmakuEnabled: false,
    },
  });
  assert.equal(denseOverride.qualityMode, 'balanced');
  assert.equal(denseOverride.previewHeight, 720);
  assert.equal(denseOverride.compactFlvBuffer, false);
});

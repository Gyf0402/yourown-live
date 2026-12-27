const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  BASE_PANE_SLOTS,
  LEGACY_EXTENDED_PANE_SLOTS,
  MAX_CUSTOM_DEPTH,
  MAX_CUSTOM_LEAVES,
  MAX_CUSTOM_NODES,
  MAX_DESKTOP_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
} = require('../dist-electron/shared/pane-limits.js');
const {
  countCustomLeaves,
  createCustomTemplateTree,
  getCustomLayoutSlots,
  sanitizeCustomLayout,
} = require('../dist-electron/shared/custom-layout.js');
const {
  allocatePaneSlot,
  changeLayoutInSettings,
  createEmptyPane,
  getVisualSlotOrder,
  promoteStageMainInSettings,
  resizeStageDockInSettings,
} = require('../dist-electron/shared/stage-layout.js');
const {
  buildLayoutPresetPlan,
  captureLayoutPreset,
  matchesLayoutPreset,
  sanitizeLayoutPresets,
} = require('../dist-electron/shared/layout-presets.js');
const { VersionedStateAuthority } = require('../dist-electron/shared/cast-command.js');
const { isValidMiniSlot, resolveMiniTargetSlot } = require('../dist-electron/shared/mini-window.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');

function makeChannel(index) {
  const roomId = String(10000 + index);
  return {
    id: `ch-${index}`,
    platform: 'huya',
    roomId,
    name: `主播 ${index}`,
    group: '综合',
    url: buildCanonicalUrl('huya', roomId),
    createdAt: 1 + index,
  };
}

function makeStageSettings(slotCount, overrides = {}) {
  const panes = Array.from({ length: slotCount }, (_, i) => ({
    slotIndex: i,
    channelId: `ch-${i}`,
    platform: 'huya',
    url: buildCanonicalUrl('huya', String(10000 + i)),
    title: `主播 ${i}`,
    muted: i !== 0,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  }));
  return {
    layout: 'stage',
    layoutRevision: 1,
    stageMainSlotIndex: 0,
    stageDockCount: Math.max(1, slotCount - 1),
    stageDockOrder: Array.from({ length: Math.max(1, slotCount - 1) }, (_, i) => i + 1),
    globalMuted: false,
    soloSlotIndex: null,
    splitRatios: { col: 50, row: 74 },
    panes,
    ...overrides,
  };
}

test('pane-limits 常量定义正确且 custom BSP 支持高索引槽 81 同时维持 16 叶上限', () => {
  assert.equal(BASE_PANE_SLOTS, 4);
  assert.equal(LEGACY_EXTENDED_PANE_SLOTS, 24);
  assert.equal(MAX_DESKTOP_PANE_SLOTS, 82);
  assert.equal(MAX_STAGE_DOCK_SLOTS, 81);
  assert.equal(MAX_CUSTOM_LEAVES, 16);
  assert.equal(MAX_CUSTOM_DEPTH, 8);
  assert.equal(MAX_CUSTOM_NODES, 31);

  const highTree = createCustomTemplateTree('top-1-bottom-2', [0, 40, 81]);
  const sanitized = sanitizeCustomLayout(highTree);
  assert.ok(sanitized);
  assert.deepEqual(getCustomLayoutSlots(sanitized), [0, 40, 81]);

  // Explicit legacy maxSlots=24 still rejects slot 24+
  assert.equal(sanitizeCustomLayout(highTree, 24), null);
  // Out of bounds slot 82 rejected even with higher arg
  assert.equal(sanitizeCustomLayout({ type: 'leaf', id: 'l82', slotIndex: 82 }, 100), null);
});

test('82 槽导播台：主画面可位于槽 81，81 个副屏连续切主屏不丢失槽位且无重复', () => {
  const base = makeStageSettings(MAX_DESKTOP_PANE_SLOTS);
  assert.equal(base.panes.length, 82);
  assert.equal(base.stageDockOrder.length, 81);

  // Promote slot 81 to main
  const first = promoteStageMainInSettings(base, 81);
  assert.equal(first.promoted, true);
  assert.equal(first.settings.stageMainSlotIndex, 81);
  assert.equal(first.settings.stageDockOrder.length, 81);
  assert.equal(first.settings.stageDockOrder[80], 0);
  assert.equal(first.settings.stageDockOrder.includes(81), false);
  assert.equal(new Set([81, ...first.settings.stageDockOrder]).size, 82);
  assert.equal(first.settings.panes[81].muted, false);
  assert.equal(first.settings.panes[0].muted, true);

  // Repeated promote cycle across 30 slots preserves invariants
  let current = first.settings;
  for (let i = 0; i < 30; i += 1) {
    const target = current.stageDockOrder[i % current.stageDockOrder.length];
    const next = promoteStageMainInSettings(current, target);
    assert.equal(next.promoted, true);
    current = next.settings;
    const visual = getVisualSlotOrder(current);
    assert.equal(visual.length, 82);
    assert.equal(new Set(visual).size, 82);
    assert.equal(current.stageDockOrder.includes(current.stageMainSlotIndex), false);
  }
});

test('allocatePaneSlot 支持禁止覆写隐藏已占用槽位（供一键填入安全扩容）', () => {
  const full82 = makeStageSettings(MAX_DESKTOP_PANE_SLOTS, {
    layout: '1x2',
    stageMainSlotIndex: 0,
    stageDockOrder: [1, 2, 3],
  });
  // With default allowReuseOccupiedHiddenSlot=true, reuses lowest unreferenced slot (2)
  const reuseOk = allocatePaneSlot(full82);
  assert.ok(reuseOk);
  assert.equal(reuseOk.slotIndex, 2);
  assert.equal(reuseOk.reusedOccupied, true);

  // With allowReuseOccupiedHiddenSlot=false, refuses to overwrite occupied hidden slot
  const noOverwrite = allocatePaneSlot(full82, { allowReuseOccupiedHiddenSlot: false });
  assert.equal(noOverwrite, null);

  // Once an unreferenced slot is empty, allowReuseOccupiedHiddenSlot=false reuses it safely
  const withOneEmpty = {
    ...full82,
    panes: full82.panes.map((p) => (p.slotIndex === 50 ? createEmptyPane(50, true) : p)),
  };
  const emptyReuse = allocatePaneSlot(withOneEmpty, { allowReuseOccupiedHiddenSlot: false });
  assert.ok(emptyReuse);
  assert.equal(emptyReuse.slotIndex, 50);
  assert.equal(emptyReuse.reusedOccupied, false);
});

test('82 槽导播台切往 16 叶自定义分屏后再返回导播台，无损恢复完整 82 槽编排', () => {
  const stage82 = makeStageSettings(82, {
    stageMainSlotIndex: 81,
    stageDockCount: 81,
    stageDockOrder: Array.from({ length: 81 }, (_, i) => i),
  });
  const toCustom = changeLayoutInSettings(stage82, 'custom', { activeSlotIndex: 81 });
  assert.equal(toCustom.truncatedToMaxCustomLeaves, true);
  assert.equal(countCustomLeaves(toCustom.settings.customLayout), MAX_CUSTOM_LEAVES);
  assert.ok(toCustom.settings.lastStageSnapshot);
  assert.equal(toCustom.settings.lastStageSnapshot.mainSlotIndex, 81);
  assert.equal(toCustom.settings.lastStageSnapshot.dockOrder.length, 81);

  const backStage = changeLayoutInSettings(toCustom.settings, 'stage', { activeSlotIndex: 5 });
  assert.equal(backStage.settings.layout, 'stage');
  assert.equal(backStage.settings.stageMainSlotIndex, 5);
  assert.equal(backStage.settings.stageDockOrder.length, 81);
  assert.equal(backStage.settings.stageDockOrder[5], 81);
  assert.equal(backStage.settings.lastStageSnapshot, undefined);
  assert.equal(getVisualSlotOrder(backStage.settings).length, 82);
  for (let i = 0; i < 82; i += 1) {
    assert.equal(backStage.settings.panes[i].url, stage82.panes[i].url);
  }
});

test('LayoutPreset 支持 82 槽与 preferredStageGrid，且不覆盖设备相关多屏窗口/预算设置', () => {
  const channels = Array.from({ length: 82 }, (_, i) => makeChannel(i));
  const stage82 = makeStageSettings(82, {
    stageMultiscreen: {
      enabled: true,
      grid: { rows: 5, cols: 5 },
      decodeCap: 25,
      window: { displayId: 2, alwaysOnTop: true },
    },
  });
  const captured = captureLayoutPreset({
    name: '82路全览',
    settings: stage82,
    stageDockOrder: stage82.stageDockOrder,
    channels,
    now: 1000,
  });
  assert.equal(captured.ok, true);
  assert.equal(captured.preset.slots.length, 82);
  assert.deepEqual(captured.preset.preferredStageGrid, { rows: 5, cols: 5 });

  const [sanitized] = sanitizeLayoutPresets(JSON.parse(JSON.stringify([captured.preset])));
  assert.ok(sanitized);
  assert.equal(sanitized.slots.length, 82);
  assert.deepEqual(sanitized.preferredStageGrid, { rows: 5, cols: 5 });

  const targetSettings = makeStageSettings(4, {
    stageMultiscreen: {
      enabled: false,
      grid: { rows: 3, cols: 3 },
      decodeCap: 9,
      window: { displayId: 7, alwaysOnTop: false },
    },
  });
  const applied = buildLayoutPresetPlan({
    currentSettings: targetSettings,
    currentStageDockOrder: targetSettings.stageDockOrder,
    preset: sanitized,
    channels,
  });
  assert.equal(applied.visibleSlotCount, 82);
  assert.equal(applied.settings.panes.length, 82);
  assert.deepEqual(applied.settings.stageMultiscreen.grid, { rows: 5, cols: 5 });
  // Device-local multiscreen preferences remain intact
  assert.equal(applied.settings.stageMultiscreen.enabled, false);
  assert.equal(applied.settings.stageMultiscreen.decodeCap, 9);
  assert.deepEqual(applied.settings.stageMultiscreen.window, { displayId: 7, alwaysOnTop: false });
  assert.equal(matchesLayoutPreset(applied.settings, applied.stageDockOrder, sanitized, channels), true);
});

test('VersionedStateAuthority 保护过期布局快照不回退 stageMultiscreen 网格偏好', () => {
  const channels = Array.from({ length: 10 }, (_, i) => makeChannel(i));
  const initial = makeStageSettings(10, {
    layoutRevision: 10,
    stageMultiscreen: { enabled: true, grid: { rows: 5, cols: 5 }, decodeCap: 16 },
  });
  const authority = new VersionedStateAuthority({ channels, settings: initial });
  const stale = {
    channels,
    revision: 1,
    settings: {
      ...initial,
      layoutRevision: 8,
      stageMultiscreen: { enabled: true, grid: { rows: 3, cols: 3 }, decodeCap: 16 },
    },
  };
  const merged = authority.acceptDesktopSnapshot(stale);
  assert.equal(merged.reconciledStale, true);
  assert.deepEqual(merged.state.settings.stageMultiscreen.grid, { rows: 5, cols: 5 });
});

test('mini-window 与 resizeStageDock 完整兼容 82 槽（含 slot 81）', () => {
  assert.equal(isValidMiniSlot(81), true);
  assert.equal(isValidMiniSlot(82), false);
  const stage82 = makeStageSettings(82, {
    stageMainSlotIndex: 81,
    stageDockOrder: Array.from({ length: 81 }, (_, i) => i),
  });
  const target = resolveMiniTargetSlot(stage82, { requestedSlotIndex: 81 });
  assert.deepEqual(target, { slotIndex: 81 });

  const shrunk = resizeStageDockInSettings(stage82, 40, stage82.stageDockOrder);
  assert.equal(shrunk.dockOrder.length, 40);
  assert.equal(shrunk.settings.stageMainSlotIndex, 81);
});

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isValidLayoutMode, LAYOUT_CONFIGS } = require('../dist-electron/shared/platforms.js');
const {
  DEFAULT_STAGE_DOCK_SLOTS,
  DEFAULT_STAGE_ROW_RATIO,
  MAX_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
  MAX_STAGE_ROW_RATIO,
  MIN_STAGE_DOCK_SLOTS,
  MIN_STAGE_ROW_RATIO,
  changeLayoutInSettings,
  clampStageDockCount,
  clampStageRowRatio,
  getVisibleSlotCount,
  promoteStageMainInSettings,
  resizeStageDockInSettings,
  resolveSingleLayoutTargetSlot,
  resolveStageMainSlotIndex,
  syncStageDockOrder,
} = require('../dist-electron/shared/stage-layout.js');

function createSettings(overrides = {}) {
  return {
    layout: 'stage',
    stageDockCount: 3,
    stageMainSlotIndex: 0,
    globalMuted: false,
    soloSlotIndex: null,
    panes: Array.from({ length: MAX_PANE_SLOTS }, (_, slotIndex) => ({
      slotIndex,
      channelId: `channel-${slotIndex}`,
      url: `https://example.com/${slotIndex}`,
      title: `画面 ${slotIndex + 1}`,
      muted: slotIndex !== 0,
    })),
    ...overrides,
  };
}

test('只接受已注册的布局，可见槽数始终在四槽范围内', () => {
  const fixedLayouts = { '1x1': 1, '1x2': 2, '2x1': 2, '1+2': 3, '2x2': 4 };
  for (const [layout, count] of Object.entries(fixedLayouts)) {
    assert.equal(isValidLayoutMode(layout), true);
    assert.equal(getVisibleSlotCount({ layout, stageDockCount: 1 }), count);
  }
  assert.equal(isValidLayoutMode('stage'), true);
  assert.deepEqual(LAYOUT_CONFIGS.stage, {
    label: '导播台', count: 4, description: '主副导播台（上主下多小屏 · 点击秒切）',
  });
  for (const layout of ['toString', '__proto__', 'STAGE', '', 4, null, undefined, {}]) {
    assert.equal(isValidLayoutMode(layout), false);
    assert.equal(getVisibleSlotCount({ layout }), 2);
  }
  assert.equal(MAX_PANE_SLOTS, 4);
  assert.equal(getVisibleSlotCount({ layout: 'stage' }), 4);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 1 }), 2);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 2 }), 3);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 6 }), 4);
});

test('副屏数量和主屏行高限制在各自范围内，异常值使用默认配置', () => {
  assert.deepEqual([MIN_STAGE_DOCK_SLOTS, MAX_STAGE_DOCK_SLOTS, DEFAULT_STAGE_DOCK_SLOTS], [1, 3, 3]);
  assert.deepEqual([MIN_STAGE_ROW_RATIO, MAX_STAGE_ROW_RATIO, DEFAULT_STAGE_ROW_RATIO], [45, 85, 74]);
  for (const value of [undefined, null, '2', false, {}, NaN, Infinity, -Infinity]) {
    assert.equal(clampStageDockCount(value), 3);
    assert.equal(clampStageRowRatio(value), 74);
  }
  assert.deepEqual([-4, 1, 2.8, 3, 99].map(clampStageDockCount), [1, 1, 2, 3, 3]);
  assert.deepEqual([0, 45, 64.5, 85, 100].map(clampStageRowRatio), [45, 45, 64.5, 85, 85]);
});

test('主屏槽位必须是可见的整数槽位', () => {
  for (const stageMainSlotIndex of [undefined, null, '1', NaN, Infinity, -1, 1.2, 2, 3]) {
    assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageDockCount: 1, stageMainSlotIndex }), 0);
  }
  assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageDockCount: 1, stageMainSlotIndex: 1 }), 1);
  assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageMainSlotIndex: 3 }), 3);
  assert.equal(resolveStageMainSlotIndex({ layout: '1+2', stageMainSlotIndex: 2 }), 2);
  assert.equal(resolveStageMainSlotIndex({ layout: '1x2', stageMainSlotIndex: 2 }), 0);
});

test('单屏启动时仍按导播台的可见范围恢复保存的主屏槽位', () => {
  const savedSettings = createSettings({ layout: '1x1', stageDockCount: 3, stageMainSlotIndex: 3 });
  const { stageDockCount, stageMainSlotIndex } = savedSettings;
  assert.equal(getVisibleSlotCount(savedSettings), 1);
  assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageDockCount, stageMainSlotIndex }), 3);
});

test('副屏顺序去重并排除无效槽位，按槽号补齐缺失项', () => {
  const prevOrder = Object.freeze([3, -1, 3, 1, 0, 1.5, NaN, 6]);
  assert.deepEqual(syncStageDockOrder(prevOrder, 4, 0), [3, 1, 2]);
  assert.deepEqual(syncStageDockOrder(prevOrder, 3, 1), [0, 2]);
  assert.deepEqual(syncStageDockOrder([], 4, 2), [0, 1, 3]);
  assert.deepEqual(syncStageDockOrder([3, 1], 4, 2, 0), [3, 1, 0]);
  for (const invalidSwap of [-1, 4, 1.5, 1, NaN]) {
    assert.deepEqual(syncStageDockOrder([3, 1, 2], 4, 1, invalidSwap), [3, 2, 0]);
  }
  assert.deepEqual(syncStageDockOrder([0, 3, 1, 2], 4, 1, 0), [3, 0, 2]);
});

test('切主屏时旧主屏补到目标副屏的原位置，其余副屏原地保留', () => {
  for (const [main, dockOrder] of [[0, [3, 1, 2]], [1, [2, 3, 0]], [2, [1, 0, 3]], [3, [1, 2, 0]]]) {
    const prev = createSettings({ stageMainSlotIndex: main });
    for (const [index, target] of dockOrder.entries()) {
      const result = promoteStageMainInSettings(prev, target);
      assert.equal(result.promoted, true);
      assert.equal(result.prevMain, main);
      assert.equal(result.nextMain, target);
      assert.equal(result.settings.stageMainSlotIndex, target);
      assert.deepEqual(result.settings.panes.map(({ slotIndex, url }) => ({ slotIndex, url })),
        prev.panes.map(({ slotIndex, url }) => ({ slotIndex, url })));
      assert.deepEqual(syncStageDockOrder(dockOrder, 4, target, main),
        dockOrder.map((slot, column) => (column === index ? main : slot)));
    }
  }
});

test('切主屏跟随静音和独听状态，保留全局静音及其他槽位', () => {
  for (const globalMuted of [true, false]) {
    for (const soloSlotIndex of [null, 0, 1]) {
      const prev = createSettings({ globalMuted, soloSlotIndex });
      const { settings } = promoteStageMainInSettings(prev, 2);
      assert.equal(settings.globalMuted, globalMuted);
      assert.equal(settings.soloSlotIndex, soloSlotIndex === null ? null : 2);
      assert.deepEqual(settings.panes.map((pane) => pane.muted), [true, true, false, true]);
      assert.deepEqual(prev.panes.map((pane) => pane.muted), [false, true, true, true]);
      assert.equal(settings.panes[1], prev.panes[1]);
      assert.equal(settings.panes[3], prev.panes[3]);
    }
  }
});

test('无效目标、已是主屏或常规布局时切换保持原设置对象', () => {
  const prev = createSettings({ stageDockCount: 1, stageMainSlotIndex: 1 });
  for (const slot of [1, 2, 3, 4, -1, 0.5, NaN, '0', undefined]) {
    const result = promoteStageMainInSettings(prev, slot);
    assert.deepEqual(result, { settings: prev, promoted: false, prevMain: 1, nextMain: 1 });
    assert.equal(result.settings, prev);
  }
  const nonStage = createSettings({ layout: '2x2' });
  const result = promoteStageMainInSettings(nonStage, 1);
  assert.deepEqual(result, { settings: nonStage, promoted: false, prevMain: 0, nextMain: 0 });
  assert.equal(result.settings, nonStage);
});

test('增加副屏只在底部顺序末尾追加槽位', () => {
  const prev = createSettings({ stageDockCount: 1, stageMainSlotIndex: 1, soloSlotIndex: 1 });
  const three = resizeStageDockInSettings(prev, 2, [0]);
  const four = resizeStageDockInSettings(three.settings, 9, three.dockOrder);
  assert.deepEqual(three.dockOrder, [0, 2]);
  assert.deepEqual(four.dockOrder, [0, 2, 3]);
  for (const [result, visible] of [[three, 3], [four, 4]]) {
    assert.equal(result.nextVisibleCount, visible);
    assert.equal(result.migratedSlots, null);
    assert.equal(result.settings.stageDockCount, visible - 1);
    assert.equal(result.settings.stageMainSlotIndex, 1);
    assert.equal(result.settings.panes, prev.panes);
    assert.equal(result.settings.soloSlotIndex, 1);
  }
});

test('缩减副屏时保留仍可见的主屏与独听，清理隐藏的独听', () => {
  for (const soloSlotIndex of [null, 0, 3]) {
    const prev = createSettings({ stageMainSlotIndex: 2, soloSlotIndex });
    const result = resizeStageDockInSettings(prev, 2, [1, 3, 0]);
    assert.equal(result.nextVisibleCount, 3);
    assert.equal(result.migratedSlots, null);
    assert.equal(result.settings.stageMainSlotIndex, 2);
    assert.equal(result.settings.soloSlotIndex, soloSlotIndex === 3 ? null : soloSlotIndex);
    assert.equal(result.settings.panes, prev.panes);
    assert.deepEqual(result.dockOrder, [1, 0]);
  }
});

test('主屏所属槽位即将隐藏时，优先迁移到第一个可见空槽', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 3, globalMuted: true });
  prev.panes[1] = { ...prev.panes[1], url: null, channelId: null };
  prev.panes[2] = { ...prev.panes[2], url: null, channelId: null };
  const result = resizeStageDockInSettings(prev, 2, [2, 0, 1]);
  assert.equal(result.nextVisibleCount, 3);
  assert.deepEqual(result.migratedSlots, { from: 3, to: 1 });
  assert.equal(result.settings.stageMainSlotIndex, 1);
  assert.equal(result.settings.soloSlotIndex, 1);
  assert.equal(result.settings.globalMuted, true);
  assert.deepEqual(result.dockOrder, [2, 0]);
  assert.deepEqual(result.settings.panes, [
    prev.panes[0], { ...prev.panes[3], slotIndex: 1 }, prev.panes[2], { ...prev.panes[1], slotIndex: 3 },
  ]);
  assert.equal(prev.panes[1].url, null);
  assert.equal(prev.panes[3].url, 'https://example.com/3');
});

test('可见槽已满时与最后一个保留的副屏交换，取消被移到隐藏槽的独听', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 0 });
  const result = resizeStageDockInSettings(prev, 2, [2, 1, 0]);
  assert.deepEqual(result.migratedSlots, { from: 3, to: 0 });
  assert.equal(result.settings.stageMainSlotIndex, 0);
  assert.equal(result.settings.soloSlotIndex, null);
  assert.deepEqual(result.dockOrder, [2, 1]);
  assert.deepEqual(result.settings.panes, [
    { ...prev.panes[3], slotIndex: 0 }, prev.panes[1], prev.panes[2], { ...prev.panes[0], slotIndex: 3 },
  ]);
});

test('缺少可用副屏顺序时迁移到槽 0，保留其他可见槽的独听', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 1 });
  const result = resizeStageDockInSettings(prev, -1, [3, 2, -1, 0.5]);
  assert.equal(result.nextVisibleCount, 2);
  assert.deepEqual(result.migratedSlots, { from: 3, to: 0 });
  assert.equal(result.settings.stageDockCount, 1);
  assert.equal(result.settings.stageMainSlotIndex, 0);
  assert.equal(result.settings.soloSlotIndex, 1);
  assert.deepEqual(result.dockOrder, [1]);
  assert.equal(result.settings.panes[0].url, prev.panes[3].url);
  assert.equal(result.settings.panes[3].url, prev.panes[0].url);
});

test('左右双屏及其他分屏切回单屏时，未选中或选中空槽默认回退第一个直播间', () => {
  for (const layout of ['1x2', '2x1', '1+2', '2x2']) {
    const prev = createSettings({ layout, soloSlotIndex: 0 });
    const defaultResult = changeLayoutInSettings(prev, '1x1', { activeSlotIndex: 0 });
    assert.equal(defaultResult.settings.layout, '1x1');
    assert.equal(defaultResult.nextVisibleCount, 1);
    assert.equal(defaultResult.nextActiveSlot, 0);
    assert.equal(defaultResult.migratedSlots, null);
    assert.equal(defaultResult.settings.panes, prev.panes);
    assert.equal(defaultResult.settings.soloSlotIndex, 0);

    const noSelection = changeLayoutInSettings(prev, '1x1', { activeSlotIndex: null });
    assert.equal(noSelection.migratedSlots, null);
    assert.equal(noSelection.settings.panes[0].url, prev.panes[0].url);
  }

  // 选中的槽 1 为空时，回退到第一个直播间（槽 0）
  const emptySelected = createSettings({ layout: '1x2' });
  emptySelected.panes[1] = { ...emptySelected.panes[1], url: null, channelId: null };
  const fallbackToFirst = changeLayoutInSettings(emptySelected, '1x1', { activeSlotIndex: 1 });
  assert.equal(fallbackToFirst.migratedSlots, null);
  assert.equal(fallbackToFirst.settings.panes[0].url, 'https://example.com/0');

  // 槽 0 为空、槽 1 有直播间且未选中槽 1 时，回退到首个有直播间的槽 1
  const firstEmpty = createSettings({ layout: '1x2' });
  firstEmpty.panes[0] = { ...firstEmpty.panes[0], url: null, channelId: null };
  const pickFirstOccupied = changeLayoutInSettings(firstEmpty, '1x1', { activeSlotIndex: 0 });
  assert.deepEqual(pickFirstOccupied.migratedSlots, { from: 1, to: 0 });
  assert.equal(pickFirstOccupied.settings.panes[0].url, 'https://example.com/1');
  assert.equal(pickFirstOccupied.settings.panes[1].url, null);

  // 所有可见槽均为空时，保持槽 0 不交换
  const allEmpty = createSettings({ layout: '1x2' });
  allEmpty.panes[0] = { ...allEmpty.panes[0], url: null, channelId: null };
  allEmpty.panes[1] = { ...allEmpty.panes[1], url: null, channelId: null };
  const stayEmpty = changeLayoutInSettings(allEmpty, '1x1', { activeSlotIndex: 1 });
  assert.equal(stayEmpty.migratedSlots, null);
  assert.equal(stayEmpty.settings.panes[0].url, null);
});

test('所有分屏样式选中非首槽直播间后切回单屏，迁移该直播间到单屏并保留原首槽', () => {
  const cases = [
    ['1x2', 1],
    ['2x1', 1],
    ['1+2', 2],
    ['2x2', 3],
  ];
  for (const [layout, selectedSlot] of cases) {
    const prev = createSettings({ layout, soloSlotIndex: selectedSlot });
    const result = changeLayoutInSettings(prev, '1x1', { activeSlotIndex: selectedSlot });
    assert.equal(result.settings.layout, '1x1');
    assert.equal(result.nextVisibleCount, 1);
    assert.equal(result.nextActiveSlot, 0);
    assert.deepEqual(result.migratedSlots, { from: selectedSlot, to: 0 });
    assert.equal(result.settings.panes[0].slotIndex, 0);
    assert.equal(result.settings.panes[0].url, prev.panes[selectedSlot].url);
    assert.equal(result.settings.panes[selectedSlot].slotIndex, selectedSlot);
    assert.equal(result.settings.panes[selectedSlot].url, prev.panes[0].url);
    assert.equal(result.settings.soloSlotIndex, 0);
    // 原 settings 对象保持不可变
    assert.equal(prev.panes[0].url, 'https://example.com/0');
    assert.equal(prev.panes[selectedSlot].url, `https://example.com/${selectedSlot}`);
  }

  // 非目标槽的独听在切单屏迁移后应清空
  const prevSoloOther = createSettings({ layout: '2x2', soloSlotIndex: 0 });
  const soloCleared = changeLayoutInSettings(prevSoloOther, '1x1', { activeSlotIndex: 2 });
  assert.equal(soloCleared.settings.soloSlotIndex, null);
  assert.equal(soloCleared.settings.panes[0].url, 'https://example.com/2');
});

test('导播台布局切回单屏时保留选中直播间或当前主屏，并同步主屏槽位映射', () => {
  // 导播台当前主屏在槽 2，选中态也在槽 2 -> 迁移槽 2 到单屏并把 stageMainSlotIndex 对调到 0
  const stagePrev = createSettings({ layout: 'stage', stageDockCount: 3, stageMainSlotIndex: 2, soloSlotIndex: 2 });
  const stageResult = changeLayoutInSettings(stagePrev, '1x1', { activeSlotIndex: 2 });
  assert.deepEqual(stageResult.migratedSlots, { from: 2, to: 0 });
  assert.equal(stageResult.settings.panes[0].url, 'https://example.com/2');
  assert.equal(stageResult.settings.panes[2].url, 'https://example.com/0');
  assert.equal(stageResult.settings.stageMainSlotIndex, 0);
  assert.equal(stageResult.settings.soloSlotIndex, 0);

  // 导播台选中了空副屏槽 3，优先回退到当前导播台主屏槽 2（而非副屏槽 0）
  const stageEmptySelected = createSettings({ layout: 'stage', stageDockCount: 3, stageMainSlotIndex: 2 });
  stageEmptySelected.panes[3] = { ...stageEmptySelected.panes[3], url: null, channelId: null };
  assert.equal(resolveSingleLayoutTargetSlot(stageEmptySelected, { activeSlotIndex: 3 }), 2);
  const stageFallback = changeLayoutInSettings(stageEmptySelected, '1x1', { activeSlotIndex: 3 });
  assert.deepEqual(stageFallback.migratedSlots, { from: 2, to: 0 });
  assert.equal(stageFallback.settings.panes[0].url, 'https://example.com/2');
  assert.equal(stageFallback.settings.stageMainSlotIndex, 0);

  // 导播台 1+1（仅 0、1 可见），不可见的槽 2 即使有 url 也不会被选中
  const compactStage = createSettings({ layout: 'stage', stageDockCount: 1, stageMainSlotIndex: 1 });
  assert.equal(resolveSingleLayoutTargetSlot(compactStage, { activeSlotIndex: 2 }), 1);

  // 全屏或临时放大态优先于普通 activeSlotIndex
  const fourGrid = createSettings({ layout: '2x2' });
  assert.equal(resolveSingleLayoutTargetSlot(fourGrid, { activeSlotIndex: 0, maximizedSlotIndex: 3 }), 3);
  assert.equal(
    resolveSingleLayoutTargetSlot(fourGrid, { activeSlotIndex: 0, maximizedSlotIndex: 3, fullscreenSlotIndex: 2 }),
    2
  );
});

test('单屏幂等切单屏不改动状态，切往其他多屏布局保持原有规则', () => {
  const single = createSettings({ layout: '1x1', stageMainSlotIndex: 0 });
  const noop = changeLayoutInSettings(single, '1x1', { activeSlotIndex: 0 });
  assert.equal(noop.settings, single);
  assert.equal(noop.migratedSlots, null);

  const dual = createSettings({ layout: '1x2', stageDockCount: 2, stageMainSlotIndex: 0 });
  const toStage = changeLayoutInSettings(dual, 'stage', { activeSlotIndex: 1 });
  assert.equal(toStage.settings.layout, 'stage');
  assert.equal(toStage.settings.stageMainSlotIndex, 1);
  assert.equal(toStage.settings.splitRatios.row, DEFAULT_STAGE_ROW_RATIO);
  assert.equal(toStage.nextVisibleCount, 3);
  assert.equal(toStage.nextActiveSlot, 1);

  const toOnePlusTwo = changeLayoutInSettings(dual, '1+2', { activeSlotIndex: 1 });
  assert.equal(toOnePlusTwo.settings.layout, '1+2');
  assert.deepEqual(toOnePlusTwo.settings.splitRatios, { col: 64, row: 50 });
  assert.equal(toOnePlusTwo.nextVisibleCount, 3);
  assert.equal(toOnePlusTwo.nextActiveSlot, 1);
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');
const { isValidLayoutMode, LAYOUT_CONFIGS } = require('../dist-electron/shared/platforms.js');
const {
  DEFAULT_STAGE_DOCK_SLOTS,
  DEFAULT_STAGE_ROW_RATIO,
  MAX_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
  MAX_STAGE_ROW_RATIO,
  MIN_STAGE_DOCK_SLOTS,
  MIN_STAGE_ROW_RATIO,
  applyLiveSnapshotToPane,
  bumpLayoutRevision,
  changeLayoutInSettings,
  clampStageDockCount,
  clampStageRowRatio,
  getVisibleSlotCount,
  getVisualSlotOrder,
  promoteStageMainInSettings,
  resizeStageDockInSettings,
  resolveSingleLayoutTargetSlot,
  resolveStageMainSlotIndex,
  sanitizeLayoutRevision,
  sanitizeLiveWebviewUrl,
  sanitizePersistedLayoutRevision,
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
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 6 }), 7);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 23 }), 24);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 99 }), 82);
  assert.equal(isValidLayoutMode('custom'), true);
});

test('副屏数量和主屏行高限制在各自范围内，异常值使用默认配置', () => {
  assert.deepEqual([MIN_STAGE_DOCK_SLOTS, MAX_STAGE_DOCK_SLOTS, DEFAULT_STAGE_DOCK_SLOTS], [1, 81, 3]);
  assert.deepEqual([MIN_STAGE_ROW_RATIO, MAX_STAGE_ROW_RATIO, DEFAULT_STAGE_ROW_RATIO], [45, 85, 74]);
  for (const value of [undefined, null, '2', false, {}, NaN, Infinity, -Infinity]) {
    assert.equal(clampStageDockCount(value), 3);
    assert.equal(clampStageRowRatio(value), 74);
  }
  assert.deepEqual([-4, 1, 2.8, 3, 23, 81, 99].map(clampStageDockCount), [1, 1, 2, 3, 23, 81, 81]);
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

test('增加副屏优先复用空未引用槽，隐藏槽有内容时动态扩容且零重载', () => {
  const emptyHidden = createSettings({ stageDockCount: 1, stageMainSlotIndex: 1, soloSlotIndex: 1 });
  emptyHidden.panes[2] = { ...emptyHidden.panes[2], url: null, channelId: null };
  emptyHidden.panes[3] = { ...emptyHidden.panes[3], url: null, channelId: null };
  const three = resizeStageDockInSettings(emptyHidden, 2, [0]);
  const four = resizeStageDockInSettings(three.settings, 3, three.dockOrder);
  assert.deepEqual(three.dockOrder, [0, 2]);
  assert.deepEqual(four.dockOrder, [0, 2, 3]);
  for (const [result, visible] of [[three, 3], [four, 4]]) {
    assert.equal(result.nextVisibleCount, visible);
    assert.equal(result.migratedSlots, null);
    assert.equal(result.settings.stageDockCount, visible - 1);
    assert.equal(result.settings.stageMainSlotIndex, 1);
    assert.equal(result.settings.soloSlotIndex, 1);
    assert.equal(result.settings.panes.length, 4);
  }

  // 隐藏槽仍有内容（如电视投屏占用）时绝不劫持，改为动态追加新槽位
  const occupiedHidden = createSettings({ stageDockCount: 1, stageMainSlotIndex: 1, soloSlotIndex: 1 });
  const expanded = resizeStageDockInSettings(occupiedHidden, 2, [0]);
  assert.deepEqual(expanded.dockOrder, [0, 4]);
  assert.equal(expanded.settings.panes.length, 5);
  assert.equal(expanded.settings.panes[2].url, 'https://example.com/2');
  assert.equal(expanded.settings.panes[4].url, null);
  assert.equal(expanded.settings.panes[4].muted, true);

  // 可继续扩容超过旧 3/23 副屏限制，最多 81 副屏（82 总槽）
  const sevenDock = resizeStageDockInSettings(occupiedHidden, 7, [0]);
  assert.equal(sevenDock.dockOrder.length, 7);
  assert.equal(sevenDock.settings.stageDockCount, 7);
  const cappedDock = resizeStageDockInSettings(occupiedHidden, 99, [0]);
  assert.equal(cappedDock.dockOrder.length, MAX_STAGE_DOCK_SLOTS);
  assert.equal(cappedDock.settings.panes.length, 82);
});

test('缩减副屏严格按视觉尾部移除，保留主屏与可见独听且零重载', () => {
  for (const soloSlotIndex of [null, 0, 3]) {
    const prev = createSettings({ stageMainSlotIndex: 2, soloSlotIndex });
    const result = resizeStageDockInSettings(prev, 2, [1, 3, 0]);
    assert.equal(result.nextVisibleCount, 3);
    assert.equal(result.migratedSlots, null);
    assert.equal(result.settings.stageMainSlotIndex, 2);
    assert.equal(result.settings.soloSlotIndex, soloSlotIndex === 0 ? null : soloSlotIndex);
    assert.equal(result.settings.panes, prev.panes);
    assert.deepEqual(result.dockOrder, [1, 3]);
    assert.deepEqual(result.removedSlots, [0]);
  }
});

test('稀疏副屏缩减时主屏即使位于高编号槽位也原地保留，不触发迁移或重载', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 3, globalMuted: true });
  const result = resizeStageDockInSettings(prev, 2, [2, 0, 1]);
  assert.equal(result.nextVisibleCount, 3);
  assert.equal(result.migratedSlots, null);
  assert.equal(result.settings.stageMainSlotIndex, 3);
  assert.equal(result.settings.soloSlotIndex, 3);
  assert.equal(result.settings.globalMuted, true);
  assert.deepEqual(result.dockOrder, [2, 0]);
  assert.deepEqual(result.removedSlots, [1]);
  assert.equal(result.settings.panes, prev.panes);
});

test('移除视觉尾部副屏时清理对应独听，保留主屏和其他副屏对象引用不变', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 0 });
  const result = resizeStageDockInSettings(prev, 2, [2, 1, 0]);
  assert.equal(result.migratedSlots, null);
  assert.equal(result.settings.stageMainSlotIndex, 3);
  assert.equal(result.settings.soloSlotIndex, null);
  assert.deepEqual(result.dockOrder, [2, 1]);
  assert.deepEqual(result.removedSlots, [0]);
  assert.equal(result.settings.panes, prev.panes);
});

test('副屏顺序异常时安全排除主屏及非法值，按剩余顺序缩减至目标数量', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 1 });
  const result = resizeStageDockInSettings(prev, -1, [3, 2, -1, 0.5]);
  assert.equal(result.nextVisibleCount, 2);
  assert.equal(result.migratedSlots, null);
  assert.equal(result.settings.stageDockCount, 1);
  assert.equal(result.settings.stageMainSlotIndex, 3);
  assert.equal(result.settings.soloSlotIndex, null);
  assert.deepEqual(result.dockOrder, [2]);
  assert.equal(result.settings.panes, prev.panes);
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

test('sanitizeLiveWebviewUrl 仅接受安全的 HTTP(S) 主框架地址', () => {
  assert.equal(sanitizeLiveWebviewUrl('https://live.bilibili.com/3999'), 'https://live.bilibili.com/3999');
  assert.equal(sanitizeLiveWebviewUrl('http://127.0.0.1:41234/3999'), 'http://127.0.0.1:41234/3999');
  for (const invalid of [
    '',
    '   ',
    null,
    undefined,
    'about:blank',
    'chrome-error://chromewebdata/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'douyin://live/3999',
    'https://user:pass@example.com/3999',
    'not-a-url',
  ]) {
    assert.equal(sanitizeLiveWebviewUrl(invalid), null);
  }
});

test('切回单屏时保留页内导航后的地址，跨房不误绑原收藏，异常地址安全回退', () => {
  const channels = [
    {
      id: 'ch-3001',
      platform: 'bilibili',
      roomId: '3001',
      name: '收藏房 3001',
      group: '综合',
      url: 'https://live.bilibili.com/3001',
      createdAt: 1,
    },
    {
      id: 'ch-3002',
      platform: 'bilibili',
      roomId: '3002',
      name: '收藏房 3002',
      group: '综合',
      url: 'https://live.bilibili.com/3002',
      createdAt: 2,
    },
    {
      id: 'ch-3999',
      platform: 'bilibili',
      roomId: '3999',
      name: '收藏房 3999',
      group: '综合',
      url: 'https://live.bilibili.com/3999',
      createdAt: 3,
    },
  ];

  // 1) 直播网页模式跨房到未收藏房间 -> 保留 /3998，清空原 /3002 收藏绑定及线路偏好
  const liveDual = createSettings({
    layout: '1x2',
    panes: [
      {
        slotIndex: 0,
        channelId: 'ch-3001',
        url: 'https://live.bilibili.com/3001',
        platform: 'bilibili',
        title: '收藏房 3001',
        muted: false,
        mode: 'full',
      },
      {
        slotIndex: 1,
        channelId: 'ch-3002',
        url: 'https://live.bilibili.com/3002',
        platform: 'bilibili',
        title: '收藏房 3002',
        muted: true,
        mode: 'full',
        preferredQualityId: '10000',
        preferredLineId: 'line-a',
      },
      { slotIndex: 2, channelId: null, url: null, platform: null, title: '画面 3', muted: true, mode: 'pure' },
      { slotIndex: 3, channelId: null, url: null, platform: null, title: '画面 4', muted: true, mode: 'pure' },
    ],
  });

  const crossedUnbookmarked = changeLayoutInSettings(liveDual, '1x1', {
    activeSlotIndex: 1,
    channels,
    slotLiveSnapshots: {
      0: { url: 'https://live.bilibili.com/3001?spm_id_from=333', title: '收藏房 3001' },
      1: { url: 'https://live.bilibili.com/3998?from=rec', title: '新主播 3998' },
    },
  });
  assert.equal(crossedUnbookmarked.settings.panes[0].url, 'https://live.bilibili.com/3998');
  assert.equal(crossedUnbookmarked.settings.panes[0].platform, 'bilibili');
  assert.equal(crossedUnbookmarked.settings.panes[0].mode, 'full');
  assert.equal(crossedUnbookmarked.settings.panes[0].channelId, null);
  assert.equal(crossedUnbookmarked.settings.panes[0].title, '新主播 3998');
  assert.equal(crossedUnbookmarked.settings.panes[0].preferredQualityId, undefined);
  assert.equal(crossedUnbookmarked.settings.panes[0].preferredLineId, undefined);
  // 原首槽同房带 query 参数应保持原收藏与规范地址
  assert.equal(crossedUnbookmarked.settings.panes[1].url, 'https://live.bilibili.com/3001');
  assert.equal(crossedUnbookmarked.settings.panes[1].channelId, 'ch-3001');

  // 2) 跨房到已收藏房间 /3999 -> 自动改绑目标收藏，而非原 /3002 收藏
  const crossedBookmarked = changeLayoutInSettings(liveDual, '1x1', {
    activeSlotIndex: 1,
    channels,
    slotLiveSnapshots: {
      1: { url: 'https://live.bilibili.com/3999', title: '临时标题' },
    },
  });
  assert.equal(crossedBookmarked.settings.panes[0].url, 'https://live.bilibili.com/3999');
  assert.equal(crossedBookmarked.settings.panes[0].channelId, 'ch-3999');
  assert.equal(crossedBookmarked.settings.panes[0].title, '收藏房 3999');

  // 3) 直播广场（mode: 'pure' 但运行在 webview）跳入房间 -> 保持网页模式且清空广场收藏绑定
  const plazaPane = {
    slotIndex: 1,
    channelId: 'sample-douyin-home',
    url: 'https://live.douyin.com',
    platform: 'douyin',
    title: '抖音直播广场',
    muted: false,
    mode: 'pure',
  };
  const plazaToRoom = applyLiveSnapshotToPane(plazaPane, { url: 'https://live.douyin.com/8899', title: '抖音新房' }, channels);
  assert.equal(plazaToRoom.url, 'https://live.douyin.com/8899');
  assert.equal(plazaToRoom.mode, 'full');
  assert.equal(plazaToRoom.channelId, null);
  assert.equal(plazaToRoom.title, '抖音新房');

  // 4) 异常/非 HTTP(S) URL 校验失败时回退原 pane
  const invalidRes = applyLiveSnapshotToPane(liveDual.panes[1], { url: 'chrome-error://chromewebdata/' }, channels);
  assert.equal(invalidRes, liveDual.panes[1]);

  // 5) 小红书同房迁移：仅接受唯一非空 xsec_token 升级，拒绝缺参/空值/空白/畸形重复覆盖原有效 token
  const xhsSigned = {
    slotIndex: 1,
    channelId: 'ch-xhs',
    url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=keepme',
    platform: 'xiaohongshu',
    title: '小红书主播',
    muted: false,
    mode: 'full',
  };
  for (const unsafeUrl of [
    'https://www.xiaohongshu.com/livestream/5705123456789012',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=%20',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=+',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123&xsec_token=',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=&xsec_token=fresh123',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=tokA&xsec_token=tokB',
    'https://www.xiaohongshu.com/livestream/5705123456789012?XSEC_TOKEN=fresh123',
    'https://www.xiaohongshu.com/livestream/5705123456789012#?xsec_token=fresh123',
  ]) {
    assert.equal(
      applyLiveSnapshotToPane(xhsSigned, { url: unsafeUrl }, channels),
      xhsSigned,
      `旧链接带有效 xsec_token 时不应被 ${unsafeUrl} 覆盖`
    );
  }
  const xhsRefreshed = applyLiveSnapshotToPane(
    xhsSigned,
    { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123' },
    channels
  );
  assert.equal(xhsRefreshed.url, 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123');
  assert.equal(xhsRefreshed.channelId, 'ch-xhs');

  // 旧链接含混合重复参数（仍含有效 token）时，同样不被缺参或空值降级，但允许升级为干净新 token
  for (const mixedOldUrl of [
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=keepme&xsec_token=',
    'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=&xsec_token=keepme',
  ]) {
    const xhsMixed = { ...xhsSigned, url: mixedOldUrl };
    assert.equal(
      applyLiveSnapshotToPane(xhsMixed, { url: 'https://www.xiaohongshu.com/livestream/5705123456789012' }, channels),
      xhsMixed
    );
    assert.equal(
      applyLiveSnapshotToPane(xhsMixed, { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=' }, channels),
      xhsMixed
    );
    const upgradedMixed = applyLiveSnapshotToPane(
      xhsMixed,
      { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=clean456' },
      channels
    );
    assert.equal(upgradedMixed.url, 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=clean456');
  }

  // 旧链接省略协议但含非空 token 时，同样受空值保护
  const xhsSchemelessSigned = { ...xhsSigned, url: 'www.xiaohongshu.com/livestream/5705123456789012?xsec_token=keepme' };
  assert.equal(
    applyLiveSnapshotToPane(xhsSchemelessSigned, { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=' }, channels),
    xhsSchemelessSigned
  );

  // 同房 URL 末尾标点与自定义端口原样保留，不因分享文本清洗截断 token 或改写协议
  const xhsTrailingDot = { ...xhsSigned, url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=abc.' };
  assert.equal(
    applyLiveSnapshotToPane(xhsTrailingDot, { url: xhsTrailingDot.url }, channels),
    xhsTrailingDot
  );
  const xhsUpgradedDot = applyLiveSnapshotToPane(
    xhsTrailingDot,
    { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh.' },
    channels
  );
  assert.equal(xhsUpgradedDot.url, 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh.');
  const xhsCustomPort = { ...xhsSigned, url: 'http://www.xiaohongshu.com:8080/livestream/5705123456789012?xsec_token=old' };
  assert.equal(
    applyLiveSnapshotToPane(xhsCustomPort, { url: xhsCustomPort.url }, channels),
    xhsCustomPort
  );
  const xhsCustomPortRefreshed = applyLiveSnapshotToPane(
    xhsCustomPort,
    { url: 'http://www.xiaohongshu.com:8080/livestream/5705123456789012?xsec_token=fresh' },
    channels
  );
  assert.equal(xhsCustomPortRefreshed.url, 'http://www.xiaohongshu.com:8080/livestream/5705123456789012?xsec_token=fresh');

  // 旧链接无 token 或为空 token：不被显式空 token 污染；无参落地页可更新；非空 token 可正常升级
  const xhsUnsigned = { ...xhsSigned, url: 'https://www.xiaohongshu.com/livestream/5705123456789012' };
  assert.equal(
    applyLiveSnapshotToPane(xhsUnsigned, { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=' }, channels),
    xhsUnsigned
  );
  const xhsUnsignedAlias = applyLiveSnapshotToPane(
    xhsUnsigned,
    { url: 'https://www.xiaohongshu.com/livestream/alias1/5705123456789012?xsec_source=pc_live' },
    channels
  );
  assert.equal(xhsUnsignedAlias.url, 'https://www.xiaohongshu.com/livestream/alias1/5705123456789012?xsec_source=pc_live');
  const xhsUpgraded = applyLiveSnapshotToPane(
    xhsUnsigned,
    { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123' },
    channels
  );
  assert.equal(xhsUpgraded.url, 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123');
  assert.equal(xhsUpgraded.channelId, 'ch-xhs');
  const xhsEmptyOld = { ...xhsSigned, url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=' };
  const xhsEmptyUpgraded = applyLiveSnapshotToPane(
    xhsEmptyOld,
    { url: 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123' },
    channels
  );
  assert.equal(xhsEmptyUpgraded.url, 'https://www.xiaohongshu.com/livestream/5705123456789012?xsec_token=fresh123');
  assert.equal(xhsEmptyUpgraded.channelId, 'ch-xhs');

  // 原 settings 对象保持不可变
  assert.equal(liveDual.panes[0].url, 'https://live.bilibili.com/3001');
  assert.equal(liveDual.panes[1].url, 'https://live.bilibili.com/3002');
  assert.equal(liveDual.panes[1].channelId, 'ch-3002');
});

function loadLivePaneModule(hooks, fakeWindow) {
  const repoRoot = path.resolve(__dirname, '..');
  const filePath = path.join(repoRoot, 'src', 'renderer/components/LivePane.tsx');
  const source = fs.readFileSync(filePath, 'utf8');
  const localRequire = createRequire(filePath);
  const mod = { exports: {} };
  const { outputText } = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const replacements = {
    react: hooks,
    '../codec-probe': { getClientFlvCodecCapabilities: () => ['avc'], supportsMseHevc: () => false },
    '../watch-stats-tracker': { watchStatsTracker: { clearSlot: () => {}, updateSlot: () => {} } },
    '../playback/usePlaybackLease': {
      usePlaybackLease: () => ({ leaseId: null, status: 'idle', deniedReason: null, releaseNow: () => {} }),
    },
    '../hooks/usePanePointerIdle': {
      hasPaneInteractiveDomLock: () => false,
      usePanePointerIdle: () => ({
        isIdle: false,
        isIdleRef: { current: false },
        isHoveredRef: { current: false },
        setLock: () => {},
        setDragLocked: () => {},
        notifyExternalActivity: () => {},
        handlers: {
          onMouseEnter: () => {},
          onMouseLeave: () => {},
          onMouseMove: () => {},
          onPointerDownCapture: () => {},
          onWheelCapture: () => {},
          onFocusCapture: () => {},
          onBlurCapture: () => {},
          onKeyDownCapture: () => {},
        },
      }),
    },
    './DirectPlayer': { DirectPlayer: () => null },
    './MiniWindowControls': { MiniWindowControls: () => null },
  };
  const scopedRequire = (id) => {
    if (Object.hasOwn(replacements, id)) return replacements[id];
    if (id.startsWith('../shared/') || id.startsWith('../../shared/')) {
      return require(path.join(repoRoot, 'dist-electron', 'shared', path.basename(id) + '.js'));
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', 'window', 'document', outputText)(
    scopedRequire,
    mod,
    mod.exports,
    fakeWindow,
    { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} }
  );
  return mod.exports.LivePane;
}

function collectElements(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  if (node.props && node.props.children !== undefined) {
    collectElements(node.props.children, pred, out);
  }
  return out;
}

function createSlotHarness(fakeWindow) {
  let hookIdx = 0;
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  const layoutEffects = [];
  let dirty = false;

  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((d, idx) => !Object.is(d, prev[idx]));

  const hooks = {
    memo: (fn) => fn,
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [
        states[i],
        (next) => {
          const value = typeof next === 'function' ? next(states[i]) : next;
          if (!Object.is(states[i], value)) {
            states[i] = value;
            dirty = true;
          }
        },
      ];
    },
    useRef: (init) => {
      const i = hookIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useMemo: (fn, deps) => {
      const i = hookIdx++;
      if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useCallback: (fn, deps) => {
      const i = hookIdx++;
      if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
        memos[i] = { value: fn, deps };
      }
      return memos[i].value;
    },
    useLayoutEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = layoutEffects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        layoutEffects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    useEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = effects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
  };

  const LivePane = loadLivePaneModule(hooks, fakeWindow);
  let webview = null;
  let lastWebviewKey = null;

  function makeFakeWebview(initialUrl) {
    let currentUrl = initialUrl;
    let currentTitle = '';
    const listeners = new Map();
    const loadCalls = [];
    return {
      src: initialUrl,
      loadCalls,
      setUrl(url, title = '') {
        currentUrl = url;
        currentTitle = title;
      },
      getURL() {
        return currentUrl;
      },
      getTitle() {
        return currentTitle;
      },
      loadURL(url) {
        loadCalls.push(url);
        currentUrl = url;
        return Promise.resolve();
      },
      setAudioMuted() {},
      getZoomFactor() {
        return 1;
      },
      setZoomFactor() {},
      canGoBack() {
        return false;
      },
      canGoForward() {
        return false;
      },
      getWebContentsId() {
        return 100;
      },
      insertCSS() {
        return Promise.resolve();
      },
      send() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, payload = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) {
          fn(payload);
        }
      },
    };
  }

  function runEffectList(list) {
    for (const entry of list) {
      if (!entry || !entry.pending) continue;
      entry.pending = false;
      if (typeof entry.cleanup === 'function') entry.cleanup();
      const cleanup = entry.fn();
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function render(props) {
    let tree = null;
    for (let pass = 0; pass < 12; pass++) {
      dirty = false;
      hookIdx = 0;
      tree = LivePane(props);
      const els = collectElements(tree, (el) => el.type === 'webview');
      if (els.length > 0) {
        if (webview === null || els[0].key !== lastWebviewKey) {
          webview = makeFakeWebview(els[0].props.src);
        }
        lastWebviewKey = els[0].key;
        if (typeof els[0].props?.ref === 'function') els[0].props.ref(webview);
      } else {
        webview = null;
        lastWebviewKey = null;
      }
      runEffectList(layoutEffects);
      runEffectList(effects);
      if (!dirty) break;
    }
    return { tree, webview };
  }

  function unmount() {
    for (const list of [layoutEffects, effects]) {
      for (const entry of list) {
        if (typeof entry?.cleanup === 'function') entry.cleanup();
        if (entry) entry.cleanup = undefined;
      }
    }
  }

  return { render, unmount, getWebview: () => webview };
}

function makeLivePaneTestProps(overrides) {
  const noop = () => {};
  return {
    isActive: false,
    isMaximized: false,
    isHiddenByMaximize: false,
    isMiniTarget: false,
    isHiddenByMini: false,
    isPlayerFullscreen: false,
    effectiveMuted: false,
    isPlatformLoggedIn: false,
    platformReloadEpoch: 0,
    isObscured: false,
    canMaximize: true,
    bossHidden: false,
    authStatus: {
      huya: { loggedIn: false },
      bilibili: { loggedIn: false },
      douyu: { loggedIn: false },
      douyin: { loggedIn: false },
      xiaohongshu: { loggedIn: false },
    },
    reloadEpochs: { huya: 0, bilibili: 0, douyu: 0, douyin: 0, xiaohongshu: 0 },
    slotReloadTick: 0,
    channelOptions: [],
    webviewPreloadPath: '/fake/preload.js',
    autoHighestQuality: true,
    hideGiftEffects: true,
    danmakuEnabled: false,
    danmakuArea: 'half',
    danmakuOpacity: 0.85,
    danmakuFontSize: 18,
    danmakuSpeed: 1,
    danmakuMode: 'scroll',
    danmakuBlockKeywords: [],
    danmakuShowSuperChat: true,
    globalMuted: false,
    isSolo: false,
    hasSolo: false,
    onSelectPane: noop,
    onToggleMaximize: noop,
    onToggleFullscreen: noop,
    onWebviewHtmlFullscreenChange: noop,
    onDetectedCategory: noop,
    onBookmarkFromPane: noop,
    getPaneNavigationGeneration: () => 1,
    onLoadUrlInPane: noop,
    onLoadChannelInPane: noop,
    onSelectChannelId: noop,
    onToggleMute: noop,
    onToggleSolo: noop,
    onToggleMode: noop,
    onUpdateTitle: noop,
    onUpdatePanePrefs: noop,
    onChangeRoomPlaybackDelay: noop,
    onClearPane: noop,
    onSwapPanes: noop,
    onLoginPlatform: noop,
    ...overrides,
  };
}

test('回归：直播网页模式与自由网页模式在右侧窗格页内跳转后切单屏保留新地址，且切回双屏保留原首槽', () => {
  const scenarios = [
    {
      label: '直播网页模式（真实直播域名 · did-navigate）',
      platform: 'bilibili',
      mode: 'full',
      navEvent: 'did-navigate',
      leftUrl: 'https://live.bilibili.com/3001',
      rightEntryUrl: 'https://live.bilibili.com/3002',
      rightNavigatedUrl: 'https://live.bilibili.com/3999',
      rightNavigatedTitle: '直播间 3999',
    },
    {
      label: '直播网页模式（本地模拟页面 · did-navigate-in-page + getURL 不可用回退）',
      platform: 'bilibili',
      mode: 'full',
      navEvent: 'did-navigate-in-page',
      fallbackOnly: true,
      leftUrl: 'http://127.0.0.1:41234/3001',
      rightEntryUrl: 'http://127.0.0.1:41234/3002',
      rightNavigatedUrl: 'http://127.0.0.1:41234/3999',
      rightNavigatedTitle: '本地直播页 3999',
    },
    {
      label: '自由网页模式（本地模拟页面 · did-navigate）',
      platform: 'web',
      mode: 'pure',
      navEvent: 'did-navigate',
      leftUrl: 'http://127.0.0.1:41234/3001',
      rightEntryUrl: 'http://127.0.0.1:41234/3002',
      rightNavigatedUrl: 'http://127.0.0.1:41234/3999',
      rightNavigatedTitle: '自由网页 3999',
    },
    {
      label: '自由网页模式（本地模拟页面 · did-navigate-in-page + getURL 不可用回退）',
      platform: 'web',
      mode: 'pure',
      navEvent: 'did-navigate-in-page',
      fallbackOnly: true,
      leftUrl: 'http://127.0.0.1:41234/3001',
      rightEntryUrl: 'http://127.0.0.1:41234/3002',
      rightNavigatedUrl: 'http://127.0.0.1:41234/3999',
      rightNavigatedTitle: '自由网页 SPA 3999',
    },
  ];

  for (const sc of scenarios) {
    const timers = new Map();
    let nextTimerId = 1;
    const fakeWindow = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      livehub: {
        wakeWebview: () => Promise.resolve(),
        registerFreeWebContents: () => Promise.resolve(),
      },
    };
    const flushTimers = () => {
      for (const [id, fn] of [...timers.entries()]) {
        timers.delete(id);
        fn();
      }
    };

    const channels = [
      {
        id: 'fav-3001',
        platform: sc.platform,
        roomId: sc.platform === 'web' ? '127.0.0.1:41234/3001' : '3001',
        name: '首槽收藏 3001',
        group: '综合',
        url: sc.leftUrl,
        createdAt: 1,
      },
      {
        id: 'fav-3002',
        platform: sc.platform,
        roomId: sc.platform === 'web' ? '127.0.0.1:41234/3002' : '3002',
        name: '右槽收藏 3002',
        group: '综合',
        url: sc.rightEntryUrl,
        createdAt: 2,
      },
    ];

    let settings = {
      layout: '1x2',
      stageDockCount: 3,
      stageMainSlotIndex: 0,
      globalMuted: false,
      soloSlotIndex: null,
      panes: [
        {
          slotIndex: 0,
          channelId: 'fav-3001',
          url: sc.leftUrl,
          platform: sc.platform,
          title: '首槽收藏 3001',
          muted: false,
          mode: sc.mode,
          volume: 1,
          webUserAgentMode: 'desktop',
        },
        {
          slotIndex: 1,
          channelId: 'fav-3002',
          url: sc.rightEntryUrl,
          platform: sc.platform,
          title: '右槽收藏 3002',
          muted: true,
          mode: sc.mode,
          volume: 1,
          webUserAgentMode: 'desktop',
        },
        { slotIndex: 2, channelId: null, url: null, platform: null, title: '画面 3', muted: true, mode: 'pure' },
        { slotIndex: 3, channelId: null, url: null, platform: null, title: '画面 4', muted: true, mode: 'pure' },
      ],
    };

    const navGens = [1, 1, 1, 1];
    let activeSlotIndex = 0;
    const readers = new Map();
    const disposeCalls = new Map();
    const registerReader = (slotIndex, reader) => {
      readers.set(slotIndex, reader);
      disposeCalls.set(reader, 0);
      return () => {
        disposeCalls.set(reader, (disposeCalls.get(reader) ?? 0) + 1);
        if (readers.get(slotIndex) === reader) readers.delete(slotIndex);
      };
    };

    const slot0 = createSlotHarness(fakeWindow);
    let slot1 = createSlotHarness(fakeWindow);
    const renderSlot = (harness, slotIndex) =>
      harness.render(
        makeLivePaneTestProps({
          pane: settings.panes[slotIndex],
          isActive: activeSlotIndex === slotIndex,
          getPaneNavigationGeneration: (slot) => navGens[slot],
          registerPaneLiveSnapshotReader: registerReader,
          onSelectPane: (slot) => {
            activeSlotIndex = slot;
          },
        })
      );

    // 1) 双屏挂载，等待槽 1 stagger 定时器就绪并完成 dom-ready
    renderSlot(slot0, 0);
    renderSlot(slot1, 1);
    flushTimers();
    renderSlot(slot1, 1);
    slot0.getWebview().emit('dom-ready');
    slot1.getWebview().emit('dom-ready');
    renderSlot(slot0, 0);
    renderSlot(slot1, 1);

    assert.equal(slot0.getWebview().getURL(), sc.leftUrl, sc.label);
    assert.equal(slot1.getWebview().getURL(), sc.rightEntryUrl, sc.label);

    // 2) 点击右侧窗格 WebView 并通过页内链接跳转到 /3999
    slot1.getWebview().emit('focus');
    assert.equal(activeSlotIndex, 1, `${sc.label}: focus 应选中右侧窗格`);
    if (sc.fallbackOnly) {
      // 模拟 guest.getURL() 暂不可用（返回 about:blank），强制验证 LivePane 真实导航监听器写入的 liveGuestUrlRef / webCurrentUrl
      slot1.getWebview().setUrl('about:blank', sc.rightNavigatedTitle);
      slot1.getWebview().emit(sc.navEvent, { url: sc.rightNavigatedUrl, isMainFrame: true });
      renderSlot(slot1, 1);
      assert.equal(slot1.getWebview().getURL(), 'about:blank', sc.label);
    } else {
      slot1.getWebview().setUrl(sc.rightNavigatedUrl, sc.rightNavigatedTitle);
      slot1.getWebview().emit(sc.navEvent, { url: sc.rightNavigatedUrl, isMainFrame: true });
      renderSlot(slot1, 1);
      assert.equal(slot1.getWebview().getURL(), sc.rightNavigatedUrl, sc.label);
    }

    // 3) 点击顶栏「单屏」：读取当前主框架快照并执行布局切换
    const prevSettingsRef = settings;
    const targetSlot = resolveSingleLayoutTargetSlot(settings, { activeSlotIndex });
    assert.equal(targetSlot, 1, sc.label);
    const slotLiveSnapshots = {
      [targetSlot]: readers.get(targetSlot)?.(),
      0: readers.get(0)?.(),
    };
    const toSingle = changeLayoutInSettings(settings, '1x1', {
      activeSlotIndex,
      slotLiveSnapshots,
      channels,
    });
    settings = toSingle.settings;
    activeSlotIndex = toSingle.nextActiveSlot;
    navGens[1] += 1;
    navGens[0] += 1;
    assert.equal(prevSettingsRef.panes[1].url, sc.rightEntryUrl, `${sc.label}: 原 settings 保持不可变`);

    // 槽 1 卸载，槽 0 按迁移后的 pane 重建 WebView；同时验证旧 cleanup 确实执行且不会误删新注册的 reader
    const staleReader = readers.get(1);
    const replacementReader = () => ({ url: sc.rightNavigatedUrl });
    const disposeReplacement = registerReader(1, replacementReader);
    slot1.unmount();
    assert.notEqual(staleReader, replacementReader);
    assert.equal(disposeCalls.get(staleReader), 1, `${sc.label}: 卸载槽 1 应实际执行旧 reader disposer`);
    assert.equal(readers.get(1), replacementReader, `${sc.label}: 旧 reader cleanup 不应误删新注册 reader`);
    disposeReplacement();
    assert.equal(readers.has(1), false, `${sc.label}: 注销新 reader 后槽 1 应清空`);
    const singleRender = renderSlot(slot0, 0);
    const singleWebviewEls = collectElements(singleRender.tree, (el) => el.type === 'webview');
    assert.equal(singleWebviewEls.length, 1, sc.label);
    assert.equal(
      singleWebviewEls[0].props.src,
      sc.rightNavigatedUrl,
      `${sc.label}: 切单屏后 WebView 实际加载地址应为页内跳转后的 /3999`
    );
    assert.equal(slot0.getWebview().getURL(), sc.rightNavigatedUrl, sc.label);
    assert.equal(
      settings.panes[0].channelId,
      null,
      `${sc.label}: 跨房/跳转后不应将新页面误绑到原 /3002 收藏`
    );

    // 4) 切回双屏：槽 0 保持 /3999，槽 1 恢复原首槽 /3001 及其原收藏绑定
    const backToDual = changeLayoutInSettings(settings, '1x2', { activeSlotIndex });
    settings = backToDual.settings;
    slot1 = createSlotHarness(fakeWindow);
    const dualLeft = renderSlot(slot0, 0);
    renderSlot(slot1, 1);
    flushTimers();
    const dualRight = renderSlot(slot1, 1);

    assert.equal(
      collectElements(dualLeft.tree, (el) => el.type === 'webview')[0].props.src,
      sc.rightNavigatedUrl,
      `${sc.label}: 切回双屏后槽 0 仍为 /3999`
    );
    assert.equal(
      collectElements(dualRight.tree, (el) => el.type === 'webview')[0].props.src,
      sc.leftUrl,
      `${sc.label}: 切回双屏后原首槽房间 /3001 仍在`
    );
    assert.equal(settings.panes[1].channelId, 'fav-3001', `${sc.label}: 原首槽收藏绑定应保持完整`);

    slot0.unmount();
    slot1.unmount();
    assert.equal(readers.size, 0, `${sc.label}: 卸载未替换槽位后应清空全部快照读取器`);
  }
});

test('回归：自由网页忽略子框架导航与 about:blank 回写，直播网页 SPA 跳转清空滞后旧标题', () => {
  const makeEnv = () => {
    const timers = new Map();
    let nextTimerId = 1;
    const fakeWindow = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      livehub: {
        wakeWebview: () => Promise.resolve(),
        registerFreeWebContents: () => Promise.resolve(),
      },
    };
    const flushTimers = () => {
      for (const [id, fn] of [...timers.entries()]) {
        timers.delete(id);
        fn();
      }
    };
    const readers = new Map();
    const registerReader = (slotIndex, reader) => {
      readers.set(slotIndex, reader);
      return () => {
        if (readers.get(slotIndex) === reader) readers.delete(slotIndex);
      };
    };
    return { fakeWindow, flushTimers, readers, registerReader };
  };

  // 1) 自由网页：主框架 did-navigate-in-page 后收到子框架导航（isMainFrame=false）不得污染快照
  {
    const { fakeWindow, flushTimers, readers, registerReader } = makeEnv();
    const pane = {
      slotIndex: 1,
      channelId: 'fav-web',
      url: 'http://127.0.0.1:41234/3002',
      platform: 'web',
      title: '自由网页 3002',
      muted: true,
      mode: 'pure',
      volume: 1,
      webUserAgentMode: 'desktop',
    };
    const slot = createSlotHarness(fakeWindow);
    const render = () => slot.render(makeLivePaneTestProps({ pane, registerPaneLiveSnapshotReader: registerReader }));
    render();
    flushTimers();
    render();
    slot.getWebview().emit('dom-ready');
    render();

    slot.getWebview().setUrl('about:blank', '自由网页 3999');
    slot.getWebview().emit('did-navigate-in-page', { url: 'http://127.0.0.1:41234/3999', isMainFrame: true });
    render();
    slot.getWebview().emit('did-navigate-in-page', { url: 'https://ads.example.com/iframe', isMainFrame: false });
    render();
    assert.equal(readers.get(1)?.()?.url, 'http://127.0.0.1:41234/3999');
    slot.unmount();
    assert.equal(readers.size, 0);
  }

  // 2) 自由网页：did-navigate 后同步 syncFreeWebNav 与 did-stop-loading 时 getURL 为 about:blank 不得覆盖已记录新地址
  {
    const { fakeWindow, flushTimers, readers, registerReader } = makeEnv();
    const pane = {
      slotIndex: 1,
      channelId: 'fav-web',
      url: 'http://127.0.0.1:41234/3002',
      platform: 'web',
      title: '自由网页 3002',
      muted: true,
      mode: 'pure',
      volume: 1,
      webUserAgentMode: 'desktop',
    };
    const slot = createSlotHarness(fakeWindow);
    const render = () => slot.render(makeLivePaneTestProps({ pane, registerPaneLiveSnapshotReader: registerReader }));
    render();
    flushTimers();
    render();
    slot.getWebview().emit('dom-ready');
    render();

    slot.getWebview().setUrl('about:blank', '自由网页 3999');
    slot.getWebview().emit('did-navigate', { url: 'http://127.0.0.1:41234/3999', isMainFrame: true });
    render();
    slot.getWebview().emit('did-stop-loading');
    render();
    assert.equal(readers.get(1)?.()?.url, 'http://127.0.0.1:41234/3999');
    slot.unmount();
    assert.equal(readers.size, 0);
  }

  // 3) 直播网页模式：非直播间 SPA 跳转清空 liveGuestTitleRef，且在新标题更新前不回填滞后的旧 getTitle
  {
    const { fakeWindow, flushTimers, readers, registerReader } = makeEnv();
    const pane = {
      slotIndex: 1,
      channelId: 'fav-live',
      url: 'http://127.0.0.1:41234/3002',
      platform: 'bilibili',
      title: '旧直播页收藏 3002',
      muted: true,
      mode: 'full',
      volume: 1,
      webUserAgentMode: 'desktop',
    };
    const slot = createSlotHarness(fakeWindow);
    const render = () => slot.render(makeLivePaneTestProps({ pane, registerPaneLiveSnapshotReader: registerReader }));
    render();
    flushTimers();
    render();
    slot.getWebview().emit('dom-ready');
    render();

    slot.getWebview().emit('ipc-message', {
      channel: 'livehub:meta',
      args: [{ url: 'http://127.0.0.1:41234/3002', title: '旧页面标题 3002' }],
    });
    // SPA 跳至非直播间 /3999，此时 getURL 暂为 about:blank 且 getTitle 仍滞留旧标题
    slot.getWebview().setUrl('about:blank', '旧页面标题 3002');
    slot.getWebview().emit('did-navigate-in-page', { url: 'http://127.0.0.1:41234/3999', isMainFrame: true });
    render();
    const staleSnap = readers.get(1)?.();
    assert.equal(staleSnap?.url, 'http://127.0.0.1:41234/3999');
    assert.equal(staleSnap?.title, null);
    const migrated = applyLiveSnapshotToPane(pane, staleSnap, []);
    assert.equal(migrated.url, 'http://127.0.0.1:41234/3999');
    assert.notEqual(migrated.title, '旧页面标题 3002');

    // 新页面随后更新 document.title 后应正常读取新标题
    slot.getWebview().setUrl('http://127.0.0.1:41234/3999', '新页面标题 3999');
    const freshSnap = readers.get(1)?.();
    assert.equal(freshSnap?.title, '新页面标题 3999');
    slot.unmount();
    assert.equal(readers.size, 0);
  }
});

test('R-03/R-10/R-11/R-16/R-20: 超大导播台转自定义截断、单叶自定义转导播台保房、导播台往返与切主屏持久化、layoutRevision 单调性', () => {
  // R-03: 20-pane stage (1+19) -> custom truncates safely to 16 leaves, computes removedSlots & clears removed solo
  const panes20 = Array.from({ length: 20 }, (_, i) => ({
    slotIndex: i,
    channelId: `ch-${i}`,
    url: `https://example.com/${i}`,
    platform: 'web',
    title: `画面 ${i + 1}`,
    muted: i !== 0,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  }));
  const stage20 = createSettings({
    layout: 'stage',
    stageMainSlotIndex: 0,
    stageDockCount: 19,
    stageDockOrder: Array.from({ length: 19 }, (_, i) => i + 1),
    soloSlotIndex: 18,
    panes: panes20,
  });
  const toCustom = changeLayoutInSettings(stage20, 'custom', { activeSlotIndex: 18 });
  assert.equal(toCustom.truncatedToMaxCustomLeaves, true);
  assert.equal(toCustom.nextVisibleCount, 16);
  assert.deepEqual(toCustom.removedSlots, [16, 17, 18, 19]);
  assert.equal(toCustom.settings.soloSlotIndex, null);
  assert.equal(toCustom.nextActiveSlot, 0);

  // R-10: Single-leaf custom on high slot [5] -> stage keeps slot 5 as main & respects protectedCastSlotIndex
  const singleHighCustom = createSettings({
    layout: 'custom',
    customLayout: { type: 'leaf', id: 'leaf-5', slotIndex: 5 },
    panes: Array.from({ length: 6 }, (_, i) => ({
      slotIndex: i,
      channelId: i === 5 ? 'ch-5' : null,
      url: i === 5 ? 'https://example.com/5' : null,
      platform: i === 5 ? 'web' : null,
      title: `画面 ${i + 1}`,
      muted: i !== 5,
      mode: 'pure',
      volume: 1,
      fitMode: 'contain',
    })),
  });
  const custom1ToStage = changeLayoutInSettings(singleHighCustom, 'stage', {
    activeSlotIndex: 5,
    protectedCastSlotIndex: 0,
  });
  assert.equal(custom1ToStage.settings.stageMainSlotIndex, 5);
  assert.deepEqual(custom1ToStage.settings.stageDockOrder, [1]);
  assert.equal(custom1ToStage.settings.panes[5].url, 'https://example.com/5');

  // R-11: Sparse stage -> 1x2 -> stage round-trip preserves all 4 rooms & exact dock count
  const sparseStage = createSettings({
    layout: 'stage',
    stageMainSlotIndex: 5,
    stageDockCount: 3,
    stageDockOrder: [1, 3, 4],
    panes: panes20.slice(0, 6),
  });
  const toDual = changeLayoutInSettings(sparseStage, '1x2', { activeSlotIndex: 5 });
  assert.equal(toDual.settings.panes[0].url, 'https://example.com/5');
  assert.equal(toDual.settings.stageMainSlotIndex, 0);
  assert.deepEqual(toDual.settings.stageDockOrder, [1, 3, 4]);
  const backToStage = changeLayoutInSettings(toDual.settings, 'stage', { activeSlotIndex: 1 });
  assert.equal(backToStage.settings.stageMainSlotIndex, 1);
  assert.deepEqual(backToStage.settings.stageDockOrder, [0, 3, 4]);
  assert.equal(backToStage.settings.stageDockCount, 3);

  // R-11: Stage -> 1x1 (swapping dock slot 3 into slot 0) -> stage preserves all rooms
  const stage5 = createSettings({
    layout: 'stage',
    stageMainSlotIndex: 0,
    stageDockCount: 4,
    stageDockOrder: [1, 2, 3, 4],
    panes: panes20.slice(0, 5),
  });
  const to1x1 = changeLayoutInSettings(stage5, '1x1', { activeSlotIndex: 3 });
  assert.equal(to1x1.settings.stageMainSlotIndex, 3);
  assert.deepEqual(to1x1.settings.stageDockOrder, [1, 2, 0, 4]);
  const returnStage = changeLayoutInSettings(to1x1.settings, 'stage', { activeSlotIndex: 0 });
  assert.equal(returnStage.settings.stageMainSlotIndex, 0);
  assert.deepEqual(returnStage.settings.stageDockOrder, [1, 2, 3, 4]);
  assert.equal(returnStage.settings.panes[0].url, 'https://example.com/3');

  // R-16: Legacy 4-slot stage without stageDockOrder persists swapped order on promote
  const legacyStage = createSettings({
    layout: 'stage',
    stageMainSlotIndex: 0,
    stageDockCount: 3,
    stageDockOrder: undefined,
  });
  const promoted = promoteStageMainInSettings(legacyStage, 3);
  assert.equal(promoted.promoted, true);
  assert.deepEqual(promoted.settings.stageDockOrder, [1, 2, 0]);
  assert.deepEqual(getVisualSlotOrder(promoted.settings), [3, 1, 2, 0]);

  // R-20: layoutRevision bumps monotonically past old cap; persisted abnormal values near MAX_SAFE_INTEGER reset to 0
  const nearCap = Number.MAX_SAFE_INTEGER - 1024;
  assert.equal(sanitizeLayoutRevision(nearCap), nearCap);
  assert.equal(bumpLayoutRevision({ layoutRevision: nearCap }), nearCap + 1);
  assert.equal(sanitizeLayoutRevision(nearCap + 1), nearCap + 1);
  assert.equal(sanitizePersistedLayoutRevision(Number.MAX_SAFE_INTEGER), 0);
  assert.equal(sanitizePersistedLayoutRevision(nearCap), 0);
  assert.equal(sanitizePersistedLayoutRevision(42), 42);

  // F2-3: Switching from 4-slot 1x2 with saved stageDockCount=7 into stage expands panes to 8 with zero missing slots
  const fourSlotDualWithBigStage = createSettings({
    layout: '1x2',
    stageDockCount: 7,
    stageMainSlotIndex: 0,
    stageDockOrder: undefined,
    panes: panes20.slice(0, 4),
  });
  const enterBigStage = changeLayoutInSettings(fourSlotDualWithBigStage, 'stage', { activeSlotIndex: 0 });
  assert.equal(enterBigStage.settings.panes.length, 8);
  const bigStageVisual = getVisualSlotOrder(enterBigStage.settings);
  assert.deepEqual(bigStageVisual, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(bigStageVisual.every((slot) => Boolean(enterBigStage.settings.panes[slot])), true);

  // F3-05: Reversed dual split ([1, 0]) -> custom -> 1x2/2x1 keeps dualSplitReversed with zero physical swap
  for (const dualLayout of ['1x2', '2x1']) {
    const revDual = createSettings({
      layout: dualLayout,
      dualSplitReversed: true,
      panes: panes20.slice(0, 4),
    });
    assert.deepEqual(getVisualSlotOrder(revDual), [1, 0]);
    const toCust = changeLayoutInSettings(revDual, 'custom', { activeSlotIndex: 1 });
    assert.deepEqual(getVisualSlotOrder(toCust.settings), [1, 0]);
    const backDual = changeLayoutInSettings(toCust.settings, dualLayout, { activeSlotIndex: 1 });
    assert.equal(backDual.settings.dualSplitReversed, true);
    assert.deepEqual(backDual.migratedSlotMap, []);
    assert.deepEqual(getVisualSlotOrder(backDual.settings), [1, 0]);
    assert.equal(backDual.settings.panes[0].url, 'https://example.com/0');
    assert.equal(backDual.settings.panes[1].url, 'https://example.com/1');
  }
});

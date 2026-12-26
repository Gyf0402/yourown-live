const assert = require('node:assert/strict');
const { test } = require('node:test');

const { buildStageBulkFillResult } = require('../dist-electron/shared/stage-bulk-fill.js');
const { MAX_DESKTOP_PANE_SLOTS, MAX_STAGE_DOCK_SLOTS } = require('../dist-electron/shared/pane-limits.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');

function ch(id, platform, roomId, name, group = '游戏', extra = {}) {
  return {
    id,
    platform,
    roomId,
    name,
    group,
    url: buildCanonicalUrl(platform, roomId),
    createdAt: 1,
    ...extra,
  };
}

function makeStageSettings(panes, dockOrder, mainSlotIndex = 0) {
  return {
    layout: 'stage',
    layoutRevision: 3,
    stageMainSlotIndex: mainSlotIndex,
    stageDockCount: dockOrder.length,
    stageDockOrder: dockOrder,
    globalMuted: false,
    soloSlotIndex: null,
    panes,
  };
}

function emptyPane(slotIndex) {
  return {
    slotIndex,
    channelId: null,
    url: null,
    platform: null,
    title: `画面 ${slotIndex + 1}`,
    muted: slotIndex !== 0,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  };
}

test('一键填入：按开播状态过滤、排除离线/过期/网页/广场、跨主副屏与小红书 hostId 去重、优先清空槽再追加', () => {
  const xhsHost = '6ad62b400000000005007c00';
  const cMain = ch('c-main', 'huya', '100', '主屏主播', '游戏');
  const cDockDupUrl = ch('c-dock-dup', 'douyu', '200', '已在副屏不同ID', '游戏');
  const cXhsOpened = ch('c-xhs-1', 'xiaohongshu', '570501740524334550', '小红书旧场', '生活', { hostId: xhsHost });
  const cXhsSameHost = ch('c-xhs-2', 'xiaohongshu', '570576144839352149', '小红书新场', '生活', { hostId: xhsHost });
  const cNew1 = ch('c-new-1', 'bilibili', '301', '开播B1', '游戏');
  const cNew2 = ch('c-new-2', 'douyin', '302', '开播D2', '音乐');
  const cStale = ch('c-stale', 'huya', '303', '过期状态', '游戏');
  const cOffline = ch('c-off', 'huya', '304', '未开播', '游戏');
  const cWeb = { id: 'c-web', platform: 'web', roomId: 'web-1', name: '网页', group: '游戏', url: 'https://example.com', createdAt: 1 };
  const cPlaza = ch('c-plaza', 'douyin', 'home', '抖音广场', '游戏');

  const channels = [cMain, cDockDupUrl, cXhsOpened, cXhsSameHost, cNew1, cNew2, cStale, cOffline, cWeb, cPlaza];
  const liveStatuses = {
    'c-main': { status: 'live', checkedAt: 10 },
    'c-dock-dup': { status: 'live', checkedAt: 10 },
    'c-xhs-1': { status: 'live', checkedAt: 10 },
    'c-xhs-2': { status: 'live', checkedAt: 10 },
    'c-new-1': { status: 'live', checkedAt: 10 },
    'c-new-2': { status: 'live', checkedAt: 10 },
    'c-stale': { status: 'live', stale: true, checkedAt: 1 },
    'c-off': { status: 'offline', checkedAt: 10 },
  };

  const panes = [
    { ...emptyPane(0), channelId: 'c-main', platform: 'huya', url: cMain.url, title: cMain.name, muted: false },
    { ...emptyPane(1), channelId: 'other-id', platform: 'douyu', url: cDockDupUrl.url, title: '已有斗鱼200', muted: true },
    emptyPane(2), // empty dock slot -> should be filled FIRST
    { ...emptyPane(3), channelId: 'c-xhs-1', platform: 'xiaohongshu', url: cXhsOpened.url, title: cXhsOpened.name, muted: true },
  ];
  const settings = makeStageSettings(panes, [1, 2, 3], 0);

  const res = buildStageBulkFillResult({ settings, channels, liveStatuses });
  assert.equal(res.addedCount, 2);
  assert.equal(res.skippedDuplicateCount, 4); // cMain, cDockDupUrl, cXhsOpened, cXhsSameHost
  assert.equal(res.skippedCapacityCount, 0);
  assert.deepEqual(res.addedSlots, [2, 4]);
  assert.equal(res.settings.panes[2].channelId, 'c-new-1');
  assert.equal(res.settings.panes[4].channelId, 'c-new-2');
  assert.deepEqual(res.dockOrder, [1, 2, 3, 4]);
  assert.equal(res.settings.layoutRevision, 4);

  // Group-scoped bulk fill only includes matching group
  const groupRes = buildStageBulkFillResult({ settings, channels, liveStatuses, group: '音乐' });
  assert.equal(groupRes.addedCount, 1);
  assert.deepEqual(groupRes.addedSlots, [2]);
  assert.equal(groupRes.settings.panes[2].channelId, 'c-new-2');
});

test('一键填入容量不足时部分成功，绝不覆写隐藏已占用槽或突破 81 副屏上限', () => {
  // Construct 82 panes where slot 0 is main, slots 1..79 are dock (occupied), and slots 80..81 are hidden occupied!
  const panes = Array.from({ length: MAX_DESKTOP_PANE_SLOTS }, (_, i) => ({
    ...emptyPane(i),
    channelId: `opened-${i}`,
    platform: 'huya',
    url: buildCanonicalUrl('huya', String(5000 + i)),
    title: `已占 ${i}`,
    muted: i !== 0,
  }));
  const dockOrder = Array.from({ length: 79 }, (_, i) => i + 1);
  const settings = makeStageSettings(panes, dockOrder, 0);

  const newChannels = [
    ch('n1', 'bilibili', '9001', '新1'),
    ch('n2', 'bilibili', '9002', '新2'),
  ];
  const liveStatuses = {
    n1: { status: 'live', checkedAt: 10 },
    n2: { status: 'live', checkedAt: 10 },
  };

  // Hidden slots 80 and 81 are occupied -> allowReuseOccupiedHiddenSlot=false refuses to overwrite them!
  const blocked = buildStageBulkFillResult({ settings, channels: newChannels, liveStatuses });
  assert.equal(blocked.addedCount, 0);
  assert.equal(blocked.skippedCapacityCount, 2);
  assert.equal(blocked.settings.panes[80].channelId, 'opened-80');
  assert.equal(blocked.settings.panes[81].channelId, 'opened-81');

  // If 90 live channels are filled from a fresh 4-slot stage, stops cleanly at 81 dock slots
  const freshPanes = Array.from({ length: 4 }, (_, i) => emptyPane(i));
  freshPanes[0] = { ...emptyPane(0), channelId: 'main-ch', platform: 'huya', url: buildCanonicalUrl('huya', '1'), title: '主', muted: false };
  const freshStage = makeStageSettings(freshPanes, [1, 2, 3], 0);
  const manyChannels = Array.from({ length: 90 }, (_, i) => ch(`m-${i}`, 'bilibili', String(7000 + i), `主播${i}`));
  const manyStatuses = Object.fromEntries(manyChannels.map((c) => [c.id, { status: 'live', checkedAt: 10 }]));
  const filled = buildStageBulkFillResult({ settings: freshStage, channels: manyChannels, liveStatuses: manyStatuses });
  assert.equal(filled.addedCount, MAX_STAGE_DOCK_SLOTS);
  assert.equal(filled.skippedCapacityCount, 9);
  assert.equal(filled.dockOrder.length, MAX_STAGE_DOCK_SLOTS);
  assert.equal(filled.settings.panes.length, MAX_DESKTOP_PANE_SLOTS);
});

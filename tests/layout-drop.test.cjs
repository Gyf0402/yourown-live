const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');
const {
  commitDropPlan,
  detectPaneDropEdge,
  resolveDropPlan,
} = require('../dist-electron/shared/layout-drop.js');
const { getVisualSlotOrder, getRenderSlotOrder } = require('../dist-electron/shared/stage-layout.js');

function ch(id, platform, roomId, name) {
  return {
    id,
    platform,
    roomId,
    name,
    group: '综合',
    url: buildCanonicalUrl(platform, roomId),
    createdAt: 1,
  };
}

const A = ch('ch-a', 'huya', '101', '主播A');
const B = ch('ch-b', 'huya', '102', '主播B');
const C = ch('ch-c', 'douyu', '103', '主播C');
const D = ch('ch-d', 'bilibili', '104', '主播D');
const E = ch('ch-e', 'douyin', '105', '主播E');
const F = ch('ch-f', 'huya', '106', '主播F');
const channels = [A, B, C, D, E, F];

function makeSettings(rooms = [], overrides = {}) {
  const panes = Array.from({ length: Math.max(4, rooms.length) }, (_, slotIndex) => {
    const r = rooms[slotIndex];
    return {
      slotIndex,
      channelId: r?.id ?? null,
      platform: r?.platform ?? null,
      url: r?.url ?? null,
      title: r?.name ?? `画面 ${slotIndex + 1}`,
      muted: slotIndex !== 0,
      mode: 'pure',
      volume: 1,
      fitMode: 'contain',
    };
  });
  return {
    layout: '1x1',
    layoutRevision: 0,
    globalMuted: false,
    soloSlotIndex: null,
    splitRatios: { col: 50, row: 50 },
    panes,
    ...overrides,
  };
}

test('detectPaneDropEdge 准确判定四边与中心区域，无死区', () => {
  assert.equal(detectPaneDropEdge(0.1, 0.5, ['left', 'right', 'top', 'bottom']), 'left');
  assert.equal(detectPaneDropEdge(0.9, 0.5, ['left', 'right', 'top', 'bottom']), 'right');
  assert.equal(detectPaneDropEdge(0.5, 0.1, ['left', 'right', 'top', 'bottom']), 'top');
  assert.equal(detectPaneDropEdge(0.5, 0.9, ['left', 'right', 'top', 'bottom']), 'bottom');
  assert.equal(detectPaneDropEdge(0.5, 0.5, ['left', 'right', 'top', 'bottom']), 'center');
  assert.equal(detectPaneDropEdge(0.05, 0.1, ['left', 'right', 'top', 'bottom']), 'left');
  assert.equal(detectPaneDropEdge(0.5, 0.05, ['left', 'right']), 'center');
});

test('单屏四向贴边零重载拆分（dualSplitReversed 保持原房间留在槽 0）及投屏槽保护', () => {
  const single = makeSettings([A], { layout: '1x1' });
  const cases = [
    ['left', 0.08, 0.5, '1x2', true, [1, 0]],
    ['right', 0.92, 0.5, '1x2', undefined, [0, 1]],
    ['top', 0.5, 0.08, '2x1', true, [1, 0]],
    ['bottom', 0.5, 0.92, '2x1', undefined, [0, 1]],
  ];
  for (const [, relX, relY, nextLayout, reversed, expectedVisual] of cases) {
    const res = commitDropPlan(
      { settings: single, channels, containerSize: { width: 1000, height: 700 } },
      { kind: 'channel', channelId: B.id },
      { kind: 'pane', slotIndex: 0, relX, relY }
    );
    assert.equal(res.ok, true);
    assert.equal(res.plan.action, 'split-dual');
    assert.equal(res.settings.layout, nextLayout);
    assert.equal(res.settings.dualSplitReversed, reversed);
    assert.equal(res.settings.panes[0].url, A.url);
    assert.equal(res.settings.panes[1].url, B.url);
    assert.deepEqual(getVisualSlotOrder(res.settings), expectedVisual);
    assert.deepEqual(getRenderSlotOrder(res.settings), [0, 1]);
    assert.equal(res.settings.layoutRevision, 1);
  }

  // Hidden slot 1 is actively cast-protected -> lossless upgrade to custom allocating empty slot 2 (keeping 4-slot compact)
  const castProtected = makeSettings([A, C], { layout: '1x1' });
  const up = commitDropPlan(
    { settings: castProtected, channels, castActive: true, castTargetSlotIndex: 1, containerSize: { width: 1000, height: 700 } },
    { kind: 'channel', channelId: B.id },
    { kind: 'pane', slotIndex: 0, relX: 0.92, relY: 0.5 }
  );
  assert.equal(up.ok, true);
  assert.equal(up.plan.action, 'split-custom');
  assert.equal(up.settings.layout, 'custom');
  assert.equal(up.settings.panes[1].url, C.url);
  assert.equal(up.settings.panes[2].url, B.url);
  assert.deepEqual(getVisualSlotOrder(up.settings), [0, 2]);

  // When all 4 base slots are occupied and slot 1 is cast-protected -> expands dynamically to slot 4
  const fullCastProtected = makeSettings([A, C, D, E], { layout: '1x1' });
  const upExpand = commitDropPlan(
    { settings: fullCastProtected, channels, castActive: true, castTargetSlotIndex: 1, containerSize: { width: 1000, height: 700 } },
    { kind: 'channel', channelId: B.id },
    { kind: 'pane', slotIndex: 0, relX: 0.92, relY: 0.5 }
  );
  assert.equal(upExpand.ok, true);
  assert.equal(upExpand.settings.panes[1].url, C.url);
  assert.equal(upExpand.settings.panes[4].url, B.url);
  assert.deepEqual(getVisualSlotOrder(upExpand.settings), [0, 4]);
});

test('上下双屏拖到底部窗格右侧自动无损升级自定义上1下2，重复拖入已在播房间仅聚焦不重复打开', () => {
  const dualV = makeSettings([A, B], { layout: '2x1' });
  const up = commitDropPlan(
    { settings: dualV, channels, containerSize: { width: 1000, height: 700 } },
    { kind: 'channel', channelId: C.id },
    { kind: 'pane', slotIndex: 1, relX: 0.92, relY: 0.5 }
  );
  assert.equal(up.ok, true);
  assert.equal(up.settings.layout, 'custom');
  assert.equal(up.settings.panes[0].url, A.url);
  assert.equal(up.settings.panes[1].url, B.url);
  assert.equal(up.settings.panes[2].url, C.url);
  assert.deepEqual(getVisualSlotOrder(up.settings), [0, 1, 2]);

  // Duplicate room dragged onto edge of pane 0 -> ONLY focus-existing!
  const dup = resolveDropPlan(
    { settings: up.settings, channels, containerSize: { width: 1000, height: 700 } },
    { kind: 'channel', channelId: C.id },
    { kind: 'pane', slotIndex: 0, relX: 0.05, relY: 0.5 }
  );
  assert.equal(dup.action, 'focus-existing');
  assert.equal(dup.targetSlotIndex, 2);
  assert.equal(dup.label, '已在画面 3 播放 · 松手聚焦');
  const dupCommit = commitDropPlan(
    { settings: up.settings, channels, containerSize: { width: 1000, height: 700 } },
    { kind: 'channel', channelId: C.id },
    { kind: 'pane', slotIndex: 0, relX: 0.05, relY: 0.5 }
  );
  assert.equal(dupCommit.ok, true);
  assert.equal(dupCommit.layoutChanged, false);
  assert.equal(dupCommit.settings, up.settings);
  assert.equal(dupCommit.focusSlotIndex, 2);
});

test('自定义布局互换与重停靠零重载，空间不足拒绝拆分且不降级误替换', () => {
  const base = makeSettings([A, B], { layout: '2x1' });
  const custom = commitDropPlan(
    { settings: base, channels, containerSize: { width: 640, height: 500 } },
    { kind: 'channel', channelId: C.id },
    { kind: 'pane', slotIndex: 1, relX: 0.9, relY: 0.5 }
  ).settings;

  // Swap pane 0 and pane 2 keeps physical slot URLs intact
  const swapRes = commitDropPlan(
    { settings: custom, channels, containerSize: { width: 640, height: 500 } },
    { kind: 'pane', slotIndex: 0 },
    { kind: 'pane', slotIndex: 2, relX: 0.5, relY: 0.5 }
  );
  assert.equal(swapRes.ok, true);
  assert.equal(swapRes.plan.action, 'swap');
  assert.equal(swapRes.settings.panes[0].url, A.url);
  assert.equal(swapRes.settings.panes[2].url, C.url);
  assert.deepEqual(getVisualSlotOrder(swapRes.settings), [2, 1, 0]);

  // Narrow width 500px cannot fit 3 columns (min 556px) -> blocked, never replaces!
  const blocked = resolveDropPlan(
    { settings: custom, channels, containerSize: { width: 500, height: 500 } },
    { kind: 'channel', channelId: D.id },
    { kind: 'pane', slotIndex: 1, relX: 0.95, relY: 0.5 }
  );
  assert.equal(blocked.action, 'blocked');
});

test('导播台拖到副屏边缘插入与尾部追加突破 3 副屏限制，并支持零重载重排', () => {
  let state = makeSettings([A, B, C, D], {
    layout: 'stage',
    stageMainSlotIndex: 0,
    stageDockCount: 3,
    stageDockOrder: [1, 2, 3],
  });

  // Append 4th dock (channel E -> slot 4, muted)
  const addE = commitDropPlan(
    { settings: state, channels },
    { kind: 'channel', channelId: E.id },
    { kind: 'stage-append' }
  );
  assert.equal(addE.ok, true);
  assert.equal(addE.plan.action, 'stage-append');
  assert.equal(addE.settings.stageDockCount, 4);
  assert.deepEqual(addE.settings.stageDockOrder, [1, 2, 3, 4]);
  assert.equal(addE.settings.panes[4].url, E.url);
  assert.equal(addE.settings.panes[4].muted, true);
  assert.equal(addE.scrollToStageSlot, 4);
  state = addE.settings;

  // Insert 5th dock to the LEFT of slot 2
  const addF = commitDropPlan(
    { settings: state, channels },
    { kind: 'channel', channelId: F.id },
    { kind: 'pane', slotIndex: 2, relX: 0.1, relY: 0.5 }
  );
  assert.equal(addF.ok, true);
  assert.equal(addF.plan.action, 'stage-insert');
  assert.deepEqual(addF.settings.stageDockOrder, [1, 5, 2, 3, 4]);
  assert.equal(addF.settings.panes[5].muted, true);
  state = addF.settings;

  // Reorder slot 4 to the LEFT of slot 1
  const reorder = commitDropPlan(
    { settings: state, channels },
    { kind: 'pane', slotIndex: 4 },
    { kind: 'pane', slotIndex: 1, relX: 0.1, relY: 0.5 }
  );
  assert.equal(reorder.ok, true);
  assert.equal(reorder.plan.action, 'stage-reorder');
  assert.deepEqual(reorder.settings.stageDockOrder, [4, 1, 5, 2, 3]);
  assert.equal(reorder.settings.panes[4].url, E.url);
});

test('频道拖动期间被删除、放大态、全屏态、小窗态均严格拦截非法拖放', () => {
  const custom = commitDropPlan(
    { settings: makeSettings([A, B], { layout: '1x2' }), channels },
    { kind: 'channel', channelId: C.id },
    { kind: 'pane', slotIndex: 1, relX: 0.9, relY: 0.5 }
  ).settings;

  assert.equal(
    resolveDropPlan({ settings: custom, channels: [A, B] }, { kind: 'channel', channelId: C.id }, { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }).action,
    'blocked'
  );
  assert.equal(
    resolveDropPlan({ settings: custom, channels, maximizedSlotIndex: 0 }, { kind: 'channel', channelId: D.id }, { kind: 'pane', slotIndex: 0, relX: 0.9, relY: 0.5 }).action,
    'blocked'
  );
  assert.equal(
    resolveDropPlan({ settings: custom, channels, maximizedSlotIndex: 0 }, { kind: 'channel', channelId: D.id }, { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }).action,
    'replace'
  );
  assert.equal(
    resolveDropPlan({ settings: custom, channels, fullscreenSlotIndex: 0 }, { kind: 'channel', channelId: D.id }, { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }).action,
    'blocked'
  );
  assert.equal(
    resolveDropPlan({ settings: custom, channels, miniActive: true }, { kind: 'channel', channelId: D.id }, { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }).action,
    'blocked'
  );
});

test('R-07/R-08/R-09: 实时页内跳转去重、多平台异形链接/小红书 hostId 去重、空投屏目标槽保护', () => {
  // R-07: Pane 0 initially opened A, navigated in-page to B -> dragging B focuses pane 0, dragging A does NOT
  const navSettings = makeSettings([A], { layout: '1x2' });
  const liveSnap = { 0: { url: B.url, title: B.name } };
  const dragB = resolveDropPlan(
    { settings: navSettings, channels, slotLiveSnapshots: liveSnap },
    { kind: 'channel', channelId: B.id },
    { kind: 'pane', slotIndex: 1, relX: 0.5, relY: 0.5 }
  );
  assert.equal(dragB.action, 'focus-existing');
  assert.equal(dragB.targetSlotIndex, 0);

  const dragA = resolveDropPlan(
    { settings: navSettings, channels, slotLiveSnapshots: liveSnap },
    { kind: 'channel', channelId: A.id },
    { kind: 'pane', slotIndex: 1, relX: 0.5, relY: 0.5 }
  );
  assert.equal(dragA.action, 'replace');
  assert.equal(dragA.targetSlotIndex, 1);

  // R-08: Douyu topic ?rid=, Douyin ?web_rid=, Xiaohongshu /hina/livestream/ & same-hostId rotation
  const xhsHostId = '6ad62b400000000005007c00';
  const xhsRoom1 = {
    id: 'xhs-1',
    platform: 'xiaohongshu',
    roomId: '570501740524334550',
    hostId: xhsHostId,
    name: '小红书主播(旧)',
    group: '综合',
    url: 'https://www.xiaohongshu.com/livestream/570501740524334550?xsec_token=t1',
    createdAt: 1,
  };
  const xhsRoom2 = {
    id: 'xhs-2',
    platform: 'xiaohongshu',
    roomId: '570576144839352149',
    hostId: xhsHostId,
    name: '小红书主播(新)',
    group: '综合',
    url: 'https://www.xiaohongshu.com/livestream/570576144839352149?xsec_token=t2',
    createdAt: 2,
  };
  const extendedChannels = [...channels, xhsRoom1, xhsRoom2];

  const exoticSettings = makeSettings([], { layout: '2x2' });
  exoticSettings.panes[0] = { ...exoticSettings.panes[0], platform: 'douyu', url: 'https://www.douyu.com/topic/lpl?rid=103', title: '斗鱼专题' };
  exoticSettings.panes[1] = { ...exoticSettings.panes[1], platform: 'douyin', url: 'https://live.douyin.com/?web_rid=105', title: '抖音查询' };
  exoticSettings.panes[2] = { ...exoticSettings.panes[2], platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/hina/livestream/570501740524334550?xsec_token=abc', title: '小红书Hina' };
  exoticSettings.panes[3] = { ...exoticSettings.panes[3], channelId: xhsRoom1.id, platform: 'xiaohongshu', url: xhsRoom1.url, title: xhsRoom1.name };

  assert.equal(
    resolveDropPlan({ settings: exoticSettings, channels: extendedChannels }, { kind: 'channel', channelId: C.id }, { kind: 'pane', slotIndex: 1, relX: 0.5, relY: 0.5 }).targetSlotIndex,
    0
  );
  assert.equal(
    resolveDropPlan({ settings: exoticSettings, channels: extendedChannels }, { kind: 'channel', channelId: E.id }, { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }).targetSlotIndex,
    1
  );
  const xhsHinaMatch = resolveDropPlan(
    { settings: exoticSettings, channels: extendedChannels },
    { kind: 'channel', channelId: xhsRoom1.id },
    { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }
  );
  assert.equal(xhsHinaMatch.action, 'focus-existing');
  assert.equal(xhsHinaMatch.targetSlotIndex, 2);

  // Rotating XHS roomId matches via hostId even when pane 2 has no channelId (resolved via roomId -> hostId)
  const xhsHostMatch = resolveDropPlan(
    { settings: exoticSettings, channels: extendedChannels },
    { kind: 'channel', channelId: xhsRoom2.id },
    { kind: 'pane', slotIndex: 0, relX: 0.5, relY: 0.5 }
  );
  assert.equal(xhsHostMatch.action, 'focus-existing');
  assert.equal(xhsHostMatch.targetSlotIndex, 2);

  // R-09: Empty hidden slot 1 targeted by active cast MUST still be protected on 1x1 edge drop
  const singleEmptyCast = makeSettings([A], { layout: '1x1' });
  assert.equal(singleEmptyCast.panes[1].url, null);
  const protectedSplit = commitDropPlan(
    { settings: singleEmptyCast, channels, castActive: true, castTargetSlotIndex: 1, containerSize: { width: 1000, height: 700 } },
    { kind: 'channel', channelId: B.id },
    { kind: 'pane', slotIndex: 0, relX: 0.92, relY: 0.5 }
  );
  assert.equal(protectedSplit.ok, true);
  assert.equal(protectedSplit.plan.action, 'split-custom');
  assert.equal(protectedSplit.settings.layout, 'custom');
  assert.equal(protectedSplit.settings.panes[1].url, null);
  assert.equal(protectedSplit.settings.panes[2].url, B.url);
  assert.deepEqual(getVisualSlotOrder(protectedSplit.settings), [0, 2]);
});

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  STAGE_DOCK_PROTOCOL_VERSION,
  buildStageDockLibrarySnapshot,
  buildStageDockSnapshot,
  isValidStageCommandEnvelope,
  isValidStageDockWindowCommand,
} = require('../dist-electron/shared/stage-dock-protocol.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');

test('StageDockSnapshot 投影裁剪敏感字段（无 Cookie/预设/日志/签名直连 URL），正确计算直连资格与有效画质', () => {
  const signedXhsUrl = 'https://www.xiaohongshu.com/livestream/570501740524334550?xsec_token=SECRET_TOKEN_XYZ';
  const settings = {
    layout: 'stage',
    layoutRevision: 12,
    layoutPresets: [{ id: 'p1', name: '敏感预设' }],
    stageMainSlotIndex: 0,
    stageDockCount: 3,
    stageDockOrder: [1, 2, 3],
    stageMultiscreen: {
      enabled: true,
      grid: { rows: 3, cols: 3 },
      decodeCap: 16,
    },
    globalMuted: false,
    soloSlotIndex: null,
    panes: [
      { slotIndex: 0, channelId: 'c0', platform: 'huya', url: buildCanonicalUrl('huya', '100'), title: '主屏', muted: false, mode: 'pure' },
      { slotIndex: 1, channelId: 'c1', platform: 'xiaohongshu', url: signedXhsUrl, title: '小红书副屏', muted: true, mode: 'pure' },
      { slotIndex: 2, channelId: 'c2', platform: 'web', url: 'https://news.example.com/secret?token=1', title: '网页', muted: true, mode: 'full' },
      { slotIndex: 3, channelId: 'c3', platform: 'bilibili', url: buildCanonicalUrl('bilibili', '300'), title: 'B站全页', muted: true, mode: 'full' },
    ],
  };

  const snap = buildStageDockSnapshot({
    sessionId: 'sess-abc',
    sequence: 5,
    stateRevision: 42,
    libraryRevision: 7,
    settings,
    getBindingGeneration: (s) => s + 10,
    pausedSlots: new Set([1]),
    allVisiblePaused: false,
    slotReloadTicks: { 1: 2 },
    reloadEpochs: { huya: 0, douyu: 0, bilibili: 1, douyin: 0, xiaohongshu: 3 },
    effectiveTheme: 'dark',
    bossHidden: false,
    miniActive: false,
    castTargetSlotIndex: 2,
    castSuspendedSlotIndex: null,
  });

  assert.equal(snap.protocolVersion, STAGE_DOCK_PROTOCOL_VERSION);
  assert.equal(snap.sessionId, 'sess-abc');
  assert.equal(snap.sequence, 5);
  assert.equal(snap.layoutRevision, 12);
  assert.equal(snap.effectiveQuality, 'economy');
  assert.equal(snap.effectivePreviewHeight, 480);
  assert.equal(snap.effectiveCompactFlvBuffer, true);
  assert.equal(snap.slots.length, 3);
  assert.equal(snap.slots[0].directEligible, true);
  assert.equal(snap.slots[0].paused, true);
  assert.equal(snap.slots[0].platformReloadEpoch, 3);
  assert.equal(snap.slots[1].directEligible, false);
  assert.equal(snap.slots[2].directEligible, false);

  // Serialized snapshot MUST NOT contain signed xsec_token, raw URLs, or layoutPresets
  const json = JSON.stringify(snap);
  assert.equal(json.includes('SECRET_TOKEN_XYZ'), false);
  assert.equal(json.includes('news.example.com'), false);
  assert.equal(json.includes('layoutPresets'), false);

  // Library snapshot omits raw signed channel URLs
  const lib = buildStageDockLibrarySnapshot(
    7,
    [{ id: 'c1', platform: 'xiaohongshu', roomId: '570501740524334550', name: '小红书', group: '生活', url: signedXhsUrl, createdAt: 1 }],
    ['全部', '生活']
  );
  assert.equal(JSON.stringify(lib).includes('SECRET_TOKEN_XYZ'), false);
  assert.equal(lib.channels[0].id, 'c1');
});

test('StageCommandEnvelope 与 StageDockWindowCommand 运行时校验拒绝非法指令与越界槽位', () => {
  assert.equal(
    isValidStageCommandEnvelope({
      sessionId: 'sess-1',
      commandId: 'cmd-1',
      expectedLayoutRevision: 5,
      command: { type: 'promote', slotIndex: 81 },
    }),
    true
  );
  assert.equal(
    isValidStageCommandEnvelope({
      sessionId: 'sess-1',
      commandId: 'cmd-2',
      expectedLayoutRevision: 5,
      command: { type: 'promote', slotIndex: 82 },
    }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({
      sessionId: 'sess-1',
      commandId: 'cmd-3',
      expectedLayoutRevision: 5,
      command: { type: 'set-grid', rows: 9, cols: 9 },
    }),
    true
  );
  assert.equal(
    isValidStageCommandEnvelope({
      sessionId: 'sess-1',
      commandId: 'cmd-4',
      expectedLayoutRevision: 5,
      command: { type: 'set-grid', rows: 10, cols: 3 },
    }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({
      sessionId: '',
      commandId: 'cmd-5',
      expectedLayoutRevision: 0,
      command: { type: 'disable-multiscreen' },
    }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({
      sessionId: 'sess-1',
      commandId: 'cmd-6',
      expectedLayoutRevision: 1,
      command: { type: 'save-state' },
    }),
    false
  );

  assert.equal(isValidStageDockWindowCommand({ type: 'set-fullscreen', flag: true }), true);
  assert.equal(isValidStageDockWindowCommand({ type: 'move-to-display', displayId: 42 }), true);
  assert.equal(isValidStageDockWindowCommand({ type: 'move-to-display', displayId: 1.5 }), false);
  assert.equal(isValidStageDockWindowCommand({ type: 'eval' }), false);
});

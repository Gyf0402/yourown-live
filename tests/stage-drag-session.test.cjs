const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  StageDragSessionManager,
  extractCrossWindowDragId,
} = require('../dist-electron/main/stage-drag-session.js');
const { STAGE_DRAG_MIME, STAGE_DRAG_TEXT_PREFIX } = require('../dist-electron/shared/stage-dock-protocol.js');

test('extractCrossWindowDragId 优先读取自定义 MIME，缺失时安全回退 text/plain token', () => {
  const withCustom = {
    getData: (fmt) =>
      fmt === STAGE_DRAG_MIME
        ? JSON.stringify({ version: 1, dragId: 'drag-123' })
        : `${STAGE_DRAG_TEXT_PREFIX}drag-123`,
  };
  assert.equal(extractCrossWindowDragId(withCustom), 'drag-123');

  // OS stripped custom MIME -> falls back to text/plain
  const plainOnly = {
    getData: (fmt) => (fmt === 'text/plain' ? `${STAGE_DRAG_TEXT_PREFIX}drag-plain-456` : ''),
  };
  assert.equal(extractCrossWindowDragId(plainOnly), 'drag-plain-456');

  // Unrelated plain text (e.g. user dragging URL from browser) returns null
  const unrelated = {
    getData: (fmt) => (fmt === 'text/plain' ? 'https://live.bilibili.com/123' : ''),
  };
  assert.equal(extractCrossWindowDragId(unrelated), null);
});

test('StageDragSessionManager 支持 dragend/drop 乱序宽限、一次性消费去重、会话隔离与过期清理', async () => {
  const events = [];
  let clock = 1000;
  const manager = new StageDragSessionManager({
    dragEndGraceMs: 50,
    hardTtlMs: 500,
    onBroadcastEvent: (ev) => events.push(ev),
    now: () => clock,
  });

  assert.equal(
    manager.startSession({
      dragId: 'd1',
      channelId: 'ch-1',
      displayName: '主播A',
      platform: 'huya',
      sourceSessionId: 'sess-1',
    }),
    true
  );
  assert.equal(events.at(-1).type, 'started');

  // Source window fires dragend slightly BEFORE cross-window drop IPC arrives
  manager.markSourceDragEnded('d1');

  // Wrong session rejected
  assert.deepEqual(manager.consumeSession('d1', 'sess-other'), { ok: false, reason: 'session-mismatch' });

  // Valid consume within grace window succeeds ONCE
  const consumed = manager.consumeSession('d1', 'sess-1');
  assert.equal(consumed.ok, true);
  assert.equal(consumed.session.channelId, 'ch-1');
  assert.equal(events.at(-1).type, 'ended');

  // Replay rejected
  assert.deepEqual(manager.consumeSession('d1', 'sess-1'), { ok: false, reason: 'missing' });

  // Grace timeout cleans abandoned drag
  manager.startSession({
    dragId: 'd2',
    channelId: 'ch-2',
    displayName: '主播B',
    platform: 'bilibili',
    sourceSessionId: 'sess-1',
  });
  manager.markSourceDragEnded('d2');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(manager.getActiveSession(), null);

  // Hard TTL expires stale drag
  manager.startSession({
    dragId: 'd3',
    channelId: 'ch-3',
    displayName: '主播C',
    platform: 'douyu',
    sourceSessionId: 'sess-1',
  });
  clock += 600;
  assert.deepEqual(manager.consumeSession('d3', 'sess-1'), { ok: false, reason: 'expired' });
  manager.dispose();
});

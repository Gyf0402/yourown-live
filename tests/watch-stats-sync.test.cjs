const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');
const {
  buildWatchStatsReport, createEmptyWatchStatsStore, createWatchReportCache,
  recordWatchElapsed, sanitizeWatchStatsStore,
} = require('../dist-electron/shared/watch-stats.js');

// Run the renderer bridge with an isolated preload boundary. Clone both ways like Electron IPC.
async function setup(t, startTime = new Date().setHours(12, 0, 0, 0)) {
  let now = startTime;
  const active = { slotIndex: 0, platform: 'bilibili', roomId: '100', unmuted: true };
  const history = createEmptyWatchStatsStore(now);
  for (let day = 30; day > 0; day--) {
    recordWatchElapsed(history, [{ ...active, roomId: String(day) }], 10, now - day * 86_400_000);
  }
  const tracker = new WatchStatsTracker({
    nowFn: () => now, loadStats: async () => history, summaryBroadcastIntervalMs: 3000,
  });
  t.after(() => tracker.dispose());
  await tracker.hydrate();
  const sent = [];
  let receive, reads = 0;
  const snapshot = () => structuredClone(tracker.getSyncSnapshot());
  const api = {
    reportDesktopWatchSlot() {},
    onWatchStatsUpdated(fn) { receive = fn; },
    async getWatchStatsSnapshot() { reads++; return snapshot(); },
  };
  const file = path.resolve(__dirname, '../src/renderer/watch-stats-tracker.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'window', 'require', js)(exports, { livehub: api },
    id => require('../dist-electron/shared/' + path.basename(id) + '.js'));
  const bridge = exports.watchStatsTracker;
  await bridge.hydrate();
  tracker.subscribeRealtime(update => sent.push(structuredClone(update)));
  tracker.updateSlot(0, active);
  receive(sent.at(-1));
  const tick = (ms = 1000) => {
    now += ms;
    tracker.stepTickForTest(now);
    return sent.at(-1);
  };
  return { tracker, bridge, tick, receive, snapshot, sent, reads: () => reads, active, api };
}

test('日常秒级增量只传当前主播和今天，历史不重建，侧栏按摘要周期更新', async t => {
  const { bridge, tracker, tick, receive, snapshot } = await setup(t);
  receive(tick());
  const oldRecord = bridge.getStore().streamers['bilibili:1'];
  const message = tick();
  assert.equal('store' in message, false);
  assert.equal('lookup' in message, false);
  assert.ok(JSON.stringify(message).length < JSON.stringify(snapshot()).length / 4);
  receive(message);
  assert.equal(bridge.getStore().streamers['bilibili:1'], oldRecord);
  assert.equal(bridge.getActiveSnapshot().activeSessionSecondsByKey.get('bilibili:100'), 2);
  receive(tick());
  assert.equal(bridge.getLookup()['bilibili:100'], 3);
  assert.deepEqual(bridge.getStore(), sanitizeWatchStatsStore(tracker.getStore()));
});

test('增量丢失只补一次完整快照，迟到的旧更新不能覆盖清空结果', async t => {
  const { tracker, bridge, sent, tick, receive, reads } = await setup(t);
  receive(tick());
  const older = tick();
  const newer = tick();
  receive(newer);
  receive(newer);
  await new Promise(setImmediate);
  assert.equal(reads(), 2);
  assert.equal(bridge.getStore().streamers['bilibili:100'].totalSeconds, 3);
  await tracker.clearAllAsync();
  receive(sent.at(-1));
  receive(older);
  receive(sent[0]);
  assert.equal(bridge.getStore().totals.wallClockSeconds, 0);
  assert.deepEqual(bridge.getStore().streamers, {});
});

test('补同步等待期间到达的新一秒不会被迟到的快照覆盖', async t => {
  const { api, tracker, bridge, receive, tick, snapshot } = await setup(t);
  receive(tick());
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const read = api.getWatchStatsSnapshot;
  let calls = 0;
  api.getWatchStatsSnapshot = () => ++calls === 1 ? pending : read();
  tick(); // lose an IPC update
  receive(tick());
  const delayed = snapshot();
  receive(tick());
  resolve(delayed);
  await new Promise(setImmediate);
  assert.equal(bridge.getStore().streamers['bilibili:100'].totalSeconds, 4);
  assert.deepEqual(bridge.getStore(), sanitizeWatchStatsStore(tracker.getStore()));
});

test('跨午夜、切换画面、电视与桌面同房时增量结果与权威统计一致', async t => {
  const day = new Date();
  day.setDate(day.getDate() - 1);
  const { tracker, bridge, active, tick, receive, sent } = await setup(t, day.setHours(23, 59, 58, 500));
  tracker.updateExternalLease('tv:one', active, 30000);
  receive(sent.at(-1));
  receive(tick());
  const rollover = tick();
  assert.ok(rollover.store);
  receive(rollover);
  tracker.updateSlot(0, { ...active, roomId: '101' });
  receive(sent.at(-1));
  receive(tick());
  assert.equal(bridge.getStore().streamers['bilibili:100'].totalSeconds, 3);
  assert.equal(bridge.getStore().streamers['bilibili:101'].totalSeconds, 1);
  assert.deepEqual(bridge.getStore(), sanitizeWatchStatsStore(tracker.getStore()));
});

test('最小化后只累计有声桌面和电视，恢复快照与随后增量可直接更新统计页', async t => {
  const { tracker, bridge, active, tick, receive, sent, reads } = await setup(t);
  const caches = new Map(['today', '7d', '30d', 'all'].map(period => [period, createWatchReportCache()]));
  const compareReports = () => {
    for (const [period, cache] of caches) {
      const opts = { period, nowMs: tracker.getStore().updatedAt };
      const rendered = buildWatchStatsReport(bridge.getStore(), {
        ...opts, ...bridge.getActiveSnapshot(), historyRevision: bridge.getHistoryRevision(), cache,
      });
      const authoritative = buildWatchStatsReport(tracker.getStore(), { ...opts, ...tracker.getActiveSnapshot() });
      assert.deepEqual(rendered, authoritative, period);
    }
  };
  tracker.updateSlot(1, { ...active, slotIndex: 1, roomId: '101', unmuted: false });
  tracker.updateExternalLease('tv:one', { ...active, roomId: '102' }, 30000);
  receive(sent.at(-1));
  receive(tick());
  compareReports();
  // The main process skips IPC while hidden, including when the boss key changes.
  tracker.setWindowVisibility({ hidden: true });
  tick();
  tracker.setWindowVisibility({ hidden: true, bossHidden: true });
  tick();
  const count = sent.length;
  tracker.setWindowVisibility({ hidden: false, bossHidden: false });
  tracker.setWindowVisibility({ hidden: false, bossHidden: false });
  assert.equal(sent.length, count + 1);
  assert.ok(sent.at(-1).store);
  receive(sent.at(-1));
  compareReports();
  receive(tick());
  assert.equal(reads(), 1);
  const records = bridge.getStore().streamers;
  assert.deepEqual(['100', '101', '102'].map(id => records['bilibili:' + id].totalSeconds), [3, 2, 4]);
  compareReports();
});

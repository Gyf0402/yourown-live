const assert = require('node:assert/strict');
const { test } = require('node:test');

const { StagePlaybackCoordinator } = require('../dist-electron/main/stage-playback-coordinator.js');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');

test('多屏看播统计：静音可见副窗计入统计，状态卡/未持租约槽位不计入，翻页精准清理且切主屏后旧副窗晚到清理不误清主屏', async (t) => {
  let now = new Date('2026-12-26T12:00:00.000Z').getTime();
  const tracker = new WatchStatsTracker({
    nowFn: () => now,
    loadStats: async () => null,
    summaryBroadcastIntervalMs: 3000,
  });
  t.after(() => tracker.dispose());
  await tracker.hydrate();

  const revocations = [];
  const coordinator = new StagePlaybackCoordinator({
    revokeTimeoutMs: 120,
    onRevokeLeases: (owner, leaseIds, reason) => {
      revocations.push({ owner, leaseIds, reason });
      // Auto-ack synchronously on next microtask
      queueMicrotask(() => {
        for (const id of leaseIds) {
          coordinator.releaseLease(id, owner);
        }
      });
    },
    onWatchStatsSlotUpdate: (slotIndex, payload) => {
      tracker.updateSlot(slotIndex, payload);
    },
  });

  await coordinator.updateGlobalState({ dockVisible: true });

  // Main watches slot 0 (room 1000, audible)
  const main0 = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 0,
    roomKey: 'huya:1000',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(main0.ok, true);
  tracker.updateSlot(0, {
    slotIndex: 0,
    platform: 'huya',
    roomId: '1000',
    displayName: '主播0',
    unmuted: true,
  });

  // Dock plays muted visible previews on slots 7 and 8 (slot 9 is a status card -> never acquires lease)
  const dock7 = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 7,
    roomKey: 'bilibili:7007',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  const dock8 = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 8,
    roomKey: 'douyu:8008',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(dock7.ok, true);
  assert.equal(dock8.ok, true);

  // Report stats through coordinator (dock IPC path)
  assert.equal(
    coordinator.reportWatchStats('dock', dock7.lease.leaseId, 7, {
      slotIndex: 7,
      platform: 'bilibili',
      roomId: '7007',
      displayName: '主播7',
      unmuted: false,
    }),
    true
  );
  assert.equal(
    coordinator.reportWatchStats('dock', dock8.lease.leaseId, 8, {
      slotIndex: 8,
      platform: 'douyu',
      roomId: '8008',
      displayName: '主播8',
      unmuted: false,
    }),
    true
  );

  // Forged / spoofed status-card slot 9 (no valid lease) or mismatched slotIndex MUST be rejected
  assert.equal(
    coordinator.reportWatchStats('dock', dock7.lease.leaseId, 9, {
      slotIndex: 9,
      platform: 'huya',
      roomId: '9999',
      displayName: '状态卡9',
      unmuted: false,
    }),
    false
  );
  assert.equal(
    coordinator.reportWatchStats('dock', 'nonexistent-lease', 9, {
      slotIndex: 9,
      platform: 'huya',
      roomId: '9999',
      displayName: '状态卡9',
      unmuted: false,
    }),
    false
  );

  // Tick 3 seconds: slots 0, 7, 8 count; status card 9 does NOT
  for (let i = 0; i < 3; i++) {
    now += 1000;
    tracker.stepTickForTest(now);
  }
  assert.equal(tracker.getStore().streamers['huya:1000'].totalSeconds, 3);
  assert.equal(tracker.getStore().streamers['bilibili:7007'].totalSeconds, 3);
  assert.equal(tracker.getStore().streamers['douyu:8008'].totalSeconds, 3);
  assert.equal(tracker.getStore().streamers['huya:9999'], undefined);

  // Page flip releases ONLY slot 8 (evicted), while slot 7 stays active
  coordinator.releaseLease(dock8.lease.leaseId, 'dock');
  now += 1000;
  tracker.stepTickForTest(now);
  assert.equal(tracker.getStore().streamers['douyu:8008'].totalSeconds, 3, '被翻页释放的槽位 8 停止累计');
  assert.equal(tracker.getStore().streamers['bilibili:7007'].totalSeconds, 4, '仍在当前页的槽位 7 继续累计');

  // Promote slot 7 (bilibili:7007) to Main:
  // Main acquires lease for slot 7 (which revokes dock7) and reports Main watch stats on slot 7
  const main7 = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 7,
    roomKey: 'bilibili:7007',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(main7.ok, true);
  tracker.updateSlot(7, {
    slotIndex: 7,
    platform: 'bilibili',
    roomId: '7007',
    displayName: '主播7',
    unmuted: true,
  });

  // Late unmount cleanup from old dock7 arrives with null -> MUST BE REJECTED and MUST NOT clear Main's slot 7!
  assert.equal(coordinator.reportWatchStats('dock', dock7.lease.leaseId, 7, null), false);

  now += 2000;
  tracker.stepTickForTest(now);
  assert.equal(
    tracker.getStore().streamers['bilibili:7007'].totalSeconds,
    6,
    '旧副窗晚到清理不可清除已提升至主屏的槽位 7 统计'
  );
  assert.equal(tracker.getStore().streamers['bilibili:7007'].unmutedSeconds, 2);
});

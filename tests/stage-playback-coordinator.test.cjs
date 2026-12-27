const assert = require('node:assert/strict');
const { test } = require('node:test');

const { StagePlaybackCoordinator } = require('../dist-electron/main/stage-playback-coordinator.js');

test('单房单主租约交接：切主屏先撤销旧副窗并等待释放 ACK 后才授予主窗播放权', async () => {
  const events = [];
  let coordinator;
  coordinator = new StagePlaybackCoordinator({
    revokeTimeoutMs: 500,
    onRevokeLeases: (owner, leaseIds, reason) => {
      events.push({ type: 'revoke', owner, leaseIds, reason });
      // Simulate async renderer DirectPlayer teardown + ACK
      setTimeout(() => {
        for (const id of leaseIds) {
          events.push({ type: 'teardown-ack', owner, id });
          coordinator.releaseLease(id, owner);
        }
      }, 15);
    },
  });
  await coordinator.updateGlobalState({ dockVisible: true });

  // Dock plays room B on slot 7
  const dockLease = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 7,
    roomKey: 'bilibili:2002',
    bindingGeneration: 1,
    sessionId: 'sess-1',
  });
  assert.equal(dockLease.ok, true);
  assert.equal(coordinator.getDiagnostics().activeDockPlaybackLeases, 1);

  // Swap slot 7 to main -> must revoke dockLease and wait for ACK before granting mainLease
  const mainLease = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 7,
    roomKey: 'bilibili:2002',
    bindingGeneration: 1,
    sessionId: 'sess-1',
  });
  assert.equal(mainLease.ok, true);
  assert.equal(mainLease.lease.owner, 'main');
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'revoke');
  assert.equal(events[0].owner, 'dock');
  assert.equal(events[1].type, 'teardown-ack');
  assert.equal(coordinator.getDiagnostics().activeDesktopPlaybackLeases, 1);
  assert.equal(coordinator.getDiagnostics().activeMainPlaybackLeases, 1);
  assert.equal(coordinator.getDiagnostics().activeDockPlaybackLeases, 0);
  coordinator.dispose();
});

test('旧副窗卡死未 ACK 撤销时：先触发不可响应恢复，未恢复则拒绝双路并行拉流', async () => {
  // Case 1: unresponsive dock fails recovery -> fail-closed (no duplicate stream!)
  const failClosed = new StagePlaybackCoordinator({
    revokeTimeoutMs: 60,
    onRevokeLeases: () => {
      // Intentionally never ACK
    },
    onOwnerUnresponsive: async () => false,
  });
  await failClosed.updateGlobalState({ dockVisible: true });
  const l1 = await failClosed.acquireLease({
    owner: 'dock',
    slotIndex: 3,
    roomKey: 'huya:100',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(l1.ok, true);
  const blocked = await failClosed.acquireLease({
    owner: 'main',
    slotIndex: 3,
    roomKey: 'huya:100',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'revocation-failed');
  failClosed.dispose();

  // Case 2: unresponsive dock destroyed/recovered by controller -> new main lease succeeds
  let destroyedOwner = null;
  const recoverable = new StagePlaybackCoordinator({
    revokeTimeoutMs: 60,
    onRevokeLeases: () => {},
    onOwnerUnresponsive: async (owner) => {
      destroyedOwner = owner;
      return true;
    },
  });
  await recoverable.updateGlobalState({ dockVisible: true });
  await recoverable.acquireLease({
    owner: 'dock',
    slotIndex: 3,
    roomKey: 'huya:100',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  const granted = await recoverable.acquireLease({
    owner: 'main',
    slotIndex: 3,
    roomKey: 'huya:100',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(destroyedOwner, 'dock');
  assert.equal(granted.ok, true);
  assert.equal(recoverable.getDiagnostics().forcedTimeoutRecoveries, 1);
  recoverable.dispose();
});

test('投屏挂起、老板键、Mini 模式强约束与 WatchStats 跨窗租约校验防误清', async () => {
  const watchUpdates = [];
  let coordinator;
  coordinator = new StagePlaybackCoordinator({
    revokeTimeoutMs: 200,
    onRevokeLeases: (owner, ids) => {
      for (const id of ids) coordinator.releaseLease(id, owner);
    },
    onWatchStatsSlotUpdate: (slotIndex, payload) => {
      watchUpdates.push({ slotIndex, payload });
    },
  });
  await coordinator.updateGlobalState({ dockVisible: true });

  // Cast suspended slot 7 cannot acquire lease even in main window
  await coordinator.updateGlobalState({ castSuspendedSlotIndex: 7 });
  const castBlocked = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 7,
    roomKey: 'douyu:777',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(castBlocked.ok, false);
  assert.equal(castBlocked.reason, 'cast-suspended');
  await coordinator.updateGlobalState({ castSuspendedSlotIndex: null });

  // Dock acquires slot 7 and reports watch stats
  const dock7 = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 7,
    roomKey: 'douyu:777',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(dock7.ok, true);
  assert.equal(
    coordinator.reportWatchStats('dock', dock7.lease.leaseId, 7, {
      slotIndex: 7,
      platform: 'douyu',
      roomId: '777',
      unmuted: false,
    }),
    true
  );

  // Promote slot 7 to main -> dock7 revoked, main7 reports watch stats
  const main7 = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 7,
    roomKey: 'douyu:777',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(main7.ok, true);
  assert.equal(
    coordinator.reportWatchStats('main', main7.lease.leaseId, 7, {
      slotIndex: 7,
      platform: 'douyu',
      roomId: '777',
      unmuted: true,
    }),
    true
  );

  // Late stale dock unmount trying to clear slot 7 MUST be rejected!
  const beforeLen = watchUpdates.length;
  assert.equal(coordinator.reportWatchStats('dock', dock7.lease.leaseId, 7, null), false);
  assert.equal(watchUpdates.length, beforeLen);

  // Boss key revokes all active leases & clears watch stats
  await coordinator.updateGlobalState({ bossHidden: true });
  assert.equal(coordinator.getDiagnostics().activeDesktopPlaybackLeases, 0);
  assert.equal(watchUpdates[watchUpdates.length - 1].payload, null);

  // Entering Mini mode blocks dock leases while allowing main lease
  await coordinator.updateGlobalState({ bossHidden: false, miniActive: true });
  const dockDuringMini = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 2,
    roomKey: 'huya:222',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(dockDuringMini.ok, false);
  assert.equal(dockDuringMini.reason, 'dock-suspended');
  const mainDuringMini = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 2,
    roomKey: 'huya:222',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(mainDuringMini.ok, true);
  coordinator.dispose();
});

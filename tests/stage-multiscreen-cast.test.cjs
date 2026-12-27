const assert = require('node:assert/strict');
const { test } = require('node:test');

const { VersionedStateAuthority } = require('../dist-electron/shared/cast-command.js');
const { StagePlaybackCoordinator } = require('../dist-electron/main/stage-playback-coordinator.js');
const { MAX_DESKTOP_PANE_SLOTS } = require('../dist-electron/shared/pane-limits.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');
const { promoteStageMainInSettings } = require('../dist-electron/shared/stage-layout.js');

function make82SlotState() {
  const panes = Array.from({ length: MAX_DESKTOP_PANE_SLOTS }, (_, i) => ({
    slotIndex: i,
    channelId: `ch-${i}`,
    platform: 'bilibili',
    url: buildCanonicalUrl('bilibili', String(5000 + i)),
    title: `主播 ${i}`,
    muted: i !== 0,
    mode: 'pure',
  }));
  return {
    channels: panes.map((p) => ({
      id: p.channelId,
      platform: 'bilibili',
      roomId: String(5000 + p.slotIndex),
      name: p.title,
      group: '综合',
      url: p.url,
      createdAt: 1,
    })),
    settings: {
      layout: 'stage',
      layoutRevision: 3,
      stageDockCount: MAX_DESKTOP_PANE_SLOTS - 1,
      stageMainSlotIndex: 0,
      stageDockOrder: Array.from({ length: MAX_DESKTOP_PANE_SLOTS - 1 }, (_, i) => i + 1),
      castTargetSlotIndex: 81,
      globalMuted: false,
      soloSlotIndex: null,
      stageMultiscreen: {
        enabled: true,
        grid: { rows: 5, cols: 5 },
        decodeCap: 16,
      },
      lastStageSnapshot: {
        mainSlotIndex: 0,
        dockOrder: Array.from({ length: MAX_DESKTOP_PANE_SLOTS - 1 }, (_, i) => i + 1),
      },
      panes,
    },
  };
}

test('VersionedStateAuthority 支持 82 槽与 slot 81 投屏目标，过期桌面保存不覆盖远端切换也不丢失 stageMultiscreen', () => {
  const initial = make82SlotState();
  const authority = new VersionedStateAuthority(initial);
  assert.equal(authority.getState().settings.panes.length, 82);
  assert.equal(authority.getState().settings.castTargetSlotIndex, 81);

  // Remote mutates slot 81 channel (and also selects slot 81)
  const remoteRes = authority.applyRemoteCommand({
    type: 'select-channel',
    slotIndex: 81,
    channelId: 'ch-5',
  });
  assert.equal(remoteRes.changed, true);
  assert.equal(remoteRes.state.settings.panes[81].channelId, 'ch-5');

  // Stale desktop debounced save arrives with old revision (0 < remoteRes.revision)
  // trying to revert slot 81 back to ch-81 while updating stageMultiscreen & globalMuted
  const staleDesktop = structuredClone(initial);
  staleDesktop.settings.globalMuted = true;
  staleDesktop.settings.stageMultiscreen = {
    enabled: true,
    grid: { rows: 4, cols: 4 },
    decodeCap: 25,
  };
  staleDesktop.settings.panes[81].channelId = 'ch-81'; // stale!

  const accepted = authority.acceptDesktopSnapshot(staleDesktop, 0);
  // Authoritative slot 81 stays at ch-5 (remote mutation preserved), while stageMultiscreen & globalMuted merge cleanly
  assert.equal(accepted.state.settings.panes[81].channelId, 'ch-5');
  assert.equal(accepted.state.settings.globalMuted, true);
  assert.equal(accepted.state.settings.stageMultiscreen.grid.rows, 4);
  assert.equal(accepted.state.settings.stageMultiscreen.decodeCap, 25);
  assert.equal(accepted.state.settings.panes.length, 82);
});

test('投屏挂起槽位提升为主画面后保持本机挂起保护，恢复本机播放后立即允许主画面获取租约', async () => {
  const coordinator = new StagePlaybackCoordinator({
    revokeTimeoutMs: 100,
    onRevokeLeases: () => {},
  });

  // Slot 81 is currently cast-suspended (playing on TV)
  await coordinator.updateGlobalState({
    castSuspendedSlotIndex: 81,
    dockVisible: true,
  });

  // Promoting slot 81 to main works in layout state, but local playback MUST stay suspended!
  const denied = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 81,
    roomKey: 'bilibili:5081',
    bindingGeneration: 1,
    sessionId: 'sess-cast',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'cast-suspended');

  // Other dock slots remain playable
  const dockOk = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 1,
    roomKey: 'bilibili:5001',
    bindingGeneration: 1,
    sessionId: 'sess-cast',
  });
  assert.equal(dockOk.ok, true);

  // User clicks "恢复本机播放" -> castSuspendedSlotIndex clears -> main immediately acquires lease
  await coordinator.updateGlobalState({ castSuspendedSlotIndex: null });
  const restored = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 81,
    roomKey: 'bilibili:5081',
    bindingGeneration: 1,
    sessionId: 'sess-cast',
  });
  assert.equal(restored.ok, true);
});

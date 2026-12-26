const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  StageDockWindowController,
  shouldShowStageDock,
} = require('../dist-electron/main/stage-dock-window-controller.js');

function createHarness() {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
  ];
  const revocations = [];
  const createdWindows = [];
  let userClosedCount = 0;
  let lastSavedPrefs = null;
  let clock = 1000;

  const controller = new StageDockWindowController({
    getDisplays: () => displays,
    getPrimaryDisplayId: () => 1,
    getMainWindowBounds: () => ({ x: 50, y: 50, width: 1400, height: 900 }),
    focusMainWindow: () => {},
    onRevokeDockLeases: (reason, force) => {
      revocations.push({ reason, force: Boolean(force) });
    },
    onUserClosedDock: () => {
      userClosedCount += 1;
    },
    onDockPreferencesChanged: (prefs) => {
      lastSavedPrefs = prefs;
    },
    now: () => clock,
    createWindow: (opts) => {
      let destroyed = false;
      let visible = false;
      let maximized = false;
      let fullScreen = false;
      let alwaysOnTop = opts.alwaysOnTop;
      let audioMuted = false;
      let bounds = { ...opts.bounds };
      const handle = {
        opts,
        isDestroyed: () => destroyed,
        isVisible: () => visible,
        isMinimized: () => false,
        isMaximized: () => maximized,
        isFullScreen: () => fullScreen,
        getBounds: () => ({ ...bounds }),
        setBounds: (b) => { bounds = { ...b }; },
        maximize: () => { maximized = true; },
        unmaximize: () => { maximized = false; },
        setFullScreen: (f) => { fullScreen = f; },
        setAlwaysOnTop: (f) => { alwaysOnTop = f; },
        setAudioMuted: (m) => { audioMuted = m; },
        show: () => { visible = true; },
        hide: () => { visible = false; },
        focus: () => {},
        destroy: () => { destroyed = true; visible = false; },
        getAudioMuted: () => audioMuted,
        getAlwaysOnTop: () => alwaysOnTop,
      };
      createdWindows.push(handle);
      return handle;
    },
  });

  return {
    controller,
    displays,
    revocations,
    createdWindows,
    getUserClosedCount: () => userClosedCount,
    getLastSavedPrefs: () => lastSavedPrefs,
    advanceClock: (ms) => { clock += ms; },
  };
}

test('StageDockWindowController 统一可见性公式、老板键/Mini/离开Stage/拔屏不误show 与用户关闭回退', async () => {
  assert.equal(
    shouldShowStageDock({
      enabled: true, stageActive: true, mainReady: true, mainVisible: true,
      bossHidden: false, miniActive: false, quitting: false,
    }),
    true
  );
  assert.equal(
    shouldShowStageDock({
      enabled: true, stageActive: true, mainReady: true, mainVisible: true,
      bossHidden: true, miniActive: false, quitting: false,
    }),
    false
  );

  const h = createHarness();
  // Enable multiscreen in Stage mode -> creates window on secondary display 2
  await h.controller.updateContext({ enabled: true, stageActive: true, mainReady: true, mainVisible: true });
  assert.equal(h.createdWindows.length, 1);
  const win1 = h.createdWindows[0];
  assert.equal(win1.isVisible(), true);
  assert.equal(h.controller.getState(), 'connecting');
  h.controller.markDockReady();
  assert.equal(h.controller.getState(), 'visible');
  assert.equal(h.controller.getStateInfo().displayId, 2);

  // Boss key immediately mutes, hides, and revokes leases
  await h.controller.applyBossHiddenImmediate(true);
  assert.equal(win1.isVisible(), false);
  assert.equal(win1.getAudioMuted(), true);
  assert.equal(h.controller.getState(), 'suspended');
  assert.equal(h.revocations.at(-1).reason, 'boss-hidden');

  // Unplugging display 2 while boss-hidden migrates bounds to display 1 WITHOUT showing window!
  h.displays.splice(1, 1);
  await h.controller.handleDisplayTopologyChanged();
  assert.equal(win1.isVisible(), false);
  assert.equal(h.controller.getStateInfo().displayId, 1);
  assert.ok(win1.getBounds().x < 1920);

  // Boss key restore brings window back cleanly
  await h.controller.applyBossHiddenImmediate(false);
  assert.equal(win1.isVisible(), true);
  assert.equal(win1.getAudioMuted(), false);

  // Entering Mini mode suspends & hides dock and revokes dock leases
  await h.controller.updateContext({ miniActive: true });
  assert.equal(win1.isVisible(), false);
  assert.equal(h.revocations.at(-1).reason, 'mini-active');

  // Exiting Mini mode restores dock
  await h.controller.updateContext({ miniActive: false });
  assert.equal(win1.isVisible(), true);

  // User clicks close on dock -> disables multiscreen and notifies main
  win1.opts.onUserClose();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.controller.getState(), 'disabled');
  assert.equal(h.getUserClosedCount(), 1);
  assert.equal(win1.isDestroyed(), true);
});

test('副窗崩溃自动恢复受次数上限保护（30s 内最多 2 次后进入 failed），退出时禁止重建', async () => {
  const h = createHarness();
  await h.controller.updateContext({ enabled: true, stageActive: true, mainReady: true, mainVisible: true });
  h.controller.markDockReady();
  assert.equal(h.createdWindows.length, 1);

  // Crash #1 -> auto recovers (creates window #2)
  h.createdWindows[0].opts.onRenderProcessGone('crashed');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.createdWindows.length, 2);

  // Crash #2 -> auto recovers (creates window #3)
  h.createdWindows[1].opts.onRenderProcessGone('crashed');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.createdWindows.length, 3);

  // Crash #3 within 30s -> halts auto-recovery and enters failed state
  h.createdWindows[2].opts.onRenderProcessGone('oom');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.createdWindows.length, 3);
  assert.equal(h.controller.getState(), 'failed');

  // Re-enabling explicitly clears crash budget
  await h.controller.updateContext({ enabled: false });
  await h.controller.updateContext({ enabled: true });
  assert.equal(h.createdWindows.length, 4);

  // Shutdown destroys window and prevents further creation
  await h.controller.shutdown();
  assert.equal(h.createdWindows[3].isDestroyed(), true);
  assert.equal(h.controller.getState(), 'disabled');
});

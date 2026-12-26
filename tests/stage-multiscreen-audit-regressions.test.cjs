const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { StagePlaybackCoordinator } = require('../dist-electron/main/stage-playback-coordinator.js');
const {
  StreamResolutionCancelledError,
  StreamResolutionPriority,
  StreamResolutionScheduler,
} = require('../dist-electron/main/stream-resolution-scheduler.js');
const { StageDockWindowController } = require('../dist-electron/main/stage-dock-window-controller.js');
const { StageDockMainService } = require('../dist-electron/main/stage-dock-ipc.js');
const {
  createIpcAuthorization,
  defaultIsTrustedDesktopUrl,
} = require('../dist-electron/main/ipc-authorization.js');
const {
  PRE_MULTISCREEN_BACKUP_NAME,
  StatePersistence,
  createPreExtendedLayoutBackupHook,
} = require('../dist-electron/main/state-persistence.js');
const { createTarGzBuffer } = require('../dist-electron/main/hot-update-archive.js');
const { installHotUpdateArchive } = require('../dist-electron/main/hot-update-store.js');
const {
  buildStageDockLibrarySnapshot,
  buildStageDockSnapshot,
  extractCrossWindowDragIdStrict,
} = require('../dist-electron/shared/stage-dock-protocol.js');
const { computeStagePreviewPlan } = require('../dist-electron/shared/stage-preview-plan.js');
const { VersionedStateAuthority } = require('../dist-electron/shared/cast-command.js');
const { captureLayoutPreset, matchesLayoutPreset } = require('../dist-electron/shared/layout-presets.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');

test('F-03 & F-13: 规范房号别名仲裁阻止同房双租约；重叠重复申请签发独立 leaseId 防止旧清理误杀新租约', async () => {
  const revocations = [];
  const coordinator = new StagePlaybackCoordinator({
    revokeTimeoutMs: 100,
    onRevokeLeases: (owner, leaseIds, reason) => {
      revocations.push({ owner, leaseIds, reason });
      queueMicrotask(() => {
        for (const id of leaseIds) coordinator.releaseLease(id, owner);
      });
    },
  });
  await coordinator.updateGlobalState({ dockVisible: true });

  // F-13: Overlapping re-acquire (React StrictMode) mints distinct leaseIds
  const d1 = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 1,
    roomKey: 'bilibili:123000',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  const d2 = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 1,
    roomKey: 'bilibili:123000',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  assert.notEqual(d1.lease.leaseId, d2.lease.leaseId);
  // Old cancelled effect releasing d1 MUST NOT release active d2!
  assert.equal(coordinator.releaseLease(d1.lease.leaseId, 'dock'), false);
  assert.equal(coordinator.getLease(d2.lease.leaseId)?.state, 'active');

  // F-03: Main acquires short roomId bilibili:123 while dock holds bilibili:123000
  const m1 = await coordinator.acquireLease({
    owner: 'main',
    slotIndex: 0,
    roomKey: 'bilibili:123',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(m1.ok, true);
  // When stream extractor discovers canonical room 123000 for Main, coordinator revokes Dock's 123000 lease!
  const boundMain = await coordinator.bindCanonicalRoom(m1.lease.leaseId, 'bilibili:123000');
  assert.equal(boundMain.ok, true);
  assert.equal(coordinator.getLease(d2.lease.leaseId), null, '副窗冲突别名租约必须被撤销');
  assert.equal(coordinator.getActiveLeases().length, 1);

  // Reverse direction: Dock opens short alias bilibili:456 while Main holds bilibili:123000 ->
  // if Dock resolves to canonical 123000, Main wins and Dock lease is denied & removed!
  const dAlias = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 2,
    roomKey: 'bilibili:456',
    bindingGeneration: 1,
    sessionId: 's1',
  });
  assert.equal(dAlias.ok, true);
  const boundDock = await coordinator.bindCanonicalRoom(dAlias.lease.leaseId, 'bilibili:123000');
  assert.equal(boundDock.ok, false);
  assert.equal(boundDock.reason, 'conflict-with-main');
  assert.equal(coordinator.getLease(dAlias.lease.leaseId), null);
});

test('F-04 & F-06: 撤销超时不引发窗口队列自等待死锁；IPC 发送抛错与窗口销毁失败均 fail-closed', async () => {
  // 1) Self-deadlock regression: unresponsive dock during destroyWindowInternal must resolve cleanly
  let destroyShouldThrowAndStayAlive = false;
  let winHandle = null;
  let controller;
  const coordinator = new StagePlaybackCoordinator({
    revokeTimeoutMs: 50,
    onRevokeLeases: () => {
      // Deliberately never ACK!
    },
    onOwnerUnresponsive: async (owner) => {
      if (owner === 'dock') return controller.forceDestroyForUnresponsiveRecovery();
      return false;
    },
  });

  controller = new StageDockWindowController({
    getDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
    getPrimaryDisplayId: () => 1,
    getMainWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    focusMainWindow: () => {},
    onRevokeDockLeases: (reason, force) =>
      coordinator.revokeAllForOwner('dock', reason, { immediateForce: Boolean(force) }),
    onUserClosedDock: () => {},
    onDockPreferencesChanged: () => {},
    readyTimeoutMs: 0,
    createWindow: (opts) => {
      let destroyed = false;
      let visible = false;
      winHandle = {
        opts,
        isDestroyed: () => destroyed,
        isVisible: () => visible,
        isMinimized: () => false,
        isMaximized: () => false,
        isFullScreen: () => false,
        getBounds: () => ({ ...opts.bounds }),
        setBounds: () => {},
        maximize: () => {},
        unmaximize: () => {},
        setFullScreen: () => {},
        setAlwaysOnTop: () => {},
        setAudioMuted: () => {},
        show: () => { visible = true; },
        hide: () => { visible = false; },
        focus: () => {},
        destroy: () => {
          if (destroyShouldThrowAndStayAlive) throw new Error('destroy failed');
          destroyed = true;
          visible = false;
        },
      };
      return winHandle;
    },
  });

  await controller.updateContext({ enabled: true, stageActive: true, mainReady: true, mainVisible: true });
  controller.markDockReady();
  await coordinator.updateGlobalState({ dockVisible: true });
  const dockLease = await coordinator.acquireLease({
    owner: 'dock',
    slotIndex: 1,
    roomKey: 'huya:1001',
    bindingGeneration: 1,
    sessionId: 's-deadlock',
  });
  assert.equal(dockLease.ok, true);

  // Closing dock triggers revokeAllForOwner -> 50ms timeout -> forceDestroyForUnresponsiveRecovery -> MUST NOT DEADLOCK!
  const disableResult = await Promise.race([
    controller.updateContext({ enabled: false }).then(() => 'completed'),
    new Promise((r) => setTimeout(() => r('deadlocked'), 400)),
  ]);
  assert.equal(disableResult, 'completed', '撤销超时绝不可导致 opQueue 自等待死锁');
  assert.equal(winHandle.isDestroyed(), true);
  assert.equal(controller.getState(), 'disabled');
  assert.equal(coordinator.getActiveLeases().length, 0);

  // 2) Fail-closed when IPC delivery throws AND window destroy fails
  destroyShouldThrowAndStayAlive = true;
  const coordinator2 = new StagePlaybackCoordinator({
    revokeTimeoutMs: 50,
    onRevokeLeases: () => {
      throw new Error('IPC send failed');
    },
    onOwnerUnresponsive: async () => controller.forceDestroyForUnresponsiveRecovery(),
  });
  await controller.updateContext({ enabled: true });
  controller.markDockReady();
  await coordinator2.updateGlobalState({ dockVisible: true });
  const dl2 = await coordinator2.acquireLease({
    owner: 'dock',
    slotIndex: 1,
    roomKey: 'huya:2002',
    bindingGeneration: 1,
    sessionId: 's-failclosed',
  });
  assert.equal(dl2.ok, true);
  const mainTry = await coordinator2.acquireLease({
    owner: 'main',
    slotIndex: 1,
    roomKey: 'huya:2002',
    bindingGeneration: 1,
    sessionId: 's-failclosed',
  });
  assert.equal(mainTry.ok, false, 'IPC 抛错且旧窗未销毁时必须 fail-closed 拒绝重复授权');
  assert.equal(mainTry.reason, 'revocation-failed');
  destroyShouldThrowAndStayAlive = false;
  await controller.shutdown();
});

test('F-07 & F-20 & F-21: 调度器清除过期任务不误删后续任务、已中止在途任务不再被新请求合并、authEpoch 变更作废旧结果', async () => {
  const gates = [];
  const started = [];
  const scheduler = new StreamResolutionScheduler({
    maxDesktopConcurrency: 1,
    maxDockConcurrency: 1,
    maxPerPlatformConcurrency: 1,
    perPlatformStaggerMs: 0,
    executor: (req, signal) =>
      new Promise((resolve) => {
        started.push({ req, signal });
        gates.push({ resolve });
      }),
  });

  // F-07: Submit 3 jobs with concurrency=1; invalidate job 2; complete job 1 -> job 3 MUST execute!
  let job2Valid = true;
  const p1 = scheduler.schedule(
    { platform: 'huya', roomId: '1' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }
  );
  const p2 = scheduler.schedule(
    { platform: 'huya', roomId: '2' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO, isStillValid: () => job2Valid }
  );
  const p3 = scheduler.schedule(
    { platform: 'huya', roomId: '3' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }
  );
  job2Valid = false;
  gates[0].resolve({ ok: true, platform: 'huya', roomId: '1', status: 'live', referer: '', qualities: [], lines: [] });
  await p1;
  await assert.rejects(p2, StreamResolutionCancelledError);
  assert.equal(started.length, 2, '任务 3 必须被正常调度执行而非被二次 splice 误删');
  assert.equal(started[1].req.roomId, '3');
  gates[1].resolve({ ok: true, platform: 'huya', roomId: '3', status: 'live', referer: '', qualities: [], lines: [] });
  const r3 = await p3;
  assert.equal(r3.ok, true);

  // F-20: Aborted running job is immediately detached from coalescing map so a new caller starts fresh
  const pRun = scheduler.schedule(
    { platform: 'douyu', roomId: '900' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO, tags: ['page:1'] }
  );
  assert.equal(started.length, 3);
  scheduler.cancelByTag('page:1');
  await assert.rejects(pRun, StreamResolutionCancelledError);
  assert.equal(started[2].signal.aborted, true);

  // Finish aborted job gate later; meanwhile new caller for douyu:900 MUST NOT coalesce onto aborted job!
  const pFresh = scheduler.schedule(
    { platform: 'douyu', roomId: '900' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }
  );
  gates[2].resolve({ ok: true, platform: 'douyu', roomId: '900', status: 'live', referer: '', qualities: [], lines: [] });
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 4, '新请求绝不可合并到已中止的在途任务');
  assert.equal(started[3].signal.aborted, false);
  gates[3].resolve({ ok: true, platform: 'douyu', roomId: '900', status: 'live', referer: '', qualities: [], lines: [] });
  assert.equal((await pFresh).ok, true);

  scheduler.dispose();
});

test('F-08, F-09, F-12, F-19, F-25: 副窗 IPC 禁止抢占主槽/伪造统计/绕过拖拽会话/解除老板键，且小红书优先有效签名 URL', async () => {
  const handlers = new Map();
  const mockIpcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  let focusMainCalls = 0;
  let capturedResolveReqs = [];
  const watchStatsUpdates = [];

  const signedXhs =
    'https://www.xiaohongshu.com/livestream/alias/570501740524334550?xsec_token=FRESH_TOKEN_999&xsec_source=pc_live';
  const unsignedXhs = 'https://www.xiaohongshu.com/livestream/alias/570501740524334550';

  const authState = {
    channels: [
      {
        id: 'ch-xhs',
        platform: 'xiaohongshu',
        roomId: '570501740524334550',
        name: '小红书主播',
        group: '综合',
        url: signedXhs,
        createdAt: 1,
      },
    ],
    settings: {
      layout: 'stage',
      stageMainSlotIndex: 0,
      stageDockCount: 2,
      stageDockOrder: [1, 2],
      globalMuted: false,
      soloSlotIndex: null,
      panes: [
        { slotIndex: 0, channelId: 'ch-0', platform: 'huya', url: 'https://www.huya.com/100', title: '主0', muted: false, mode: 'pure' },
        { slotIndex: 1, channelId: 'ch-xhs', platform: 'xiaohongshu', url: unsignedXhs, title: '副1', muted: true, mode: 'pure' },
        { slotIndex: 2, channelId: 'ch-2', platform: 'bilibili', url: 'https://live.bilibili.com/200', title: '副2', muted: true, mode: 'pure' },
      ],
    },
  };

  const mainFrame = { url: 'file:///app/dist/index.html' };
  const dockFrame = { url: 'file:///app/dist/stage-dock.html' };
  const mainWc = { mainFrame, isDestroyed: () => false, send: () => {} };
  const dockWc = { mainFrame: dockFrame, isDestroyed: () => false, send: () => {} };
  const mainWin = { isDestroyed: () => false, webContents: mainWc };
  const dockWin = { isDestroyed: () => false, webContents: dockWc };
  const mainEv = { sender: mainWc, senderFrame: mainFrame };
  const dockEv = { sender: dockWc, senderFrame: dockFrame };

  const service = new StageDockMainService({
    isMac: true,
    getMainWindow: () => mainWin,
    focusMainWindow: () => { focusMainCalls += 1; },
    getDevServerUrl: () => undefined,
    getWindowIcon: () => undefined,
    getIsDarkTheme: () => true,
    applyWindowChrome: () => {},
    getAuthoritativeState: () => authState,
    resolveDirectStreamRaw: async (req) => {
      capturedResolveReqs.push(req);
      return {
        ok: true,
        platform: req.platform,
        roomId: req.roomId,
        status: 'live',
        referer: 'https://www.xiaohongshu.com/',
        flvUrl: 'https://cdn.example/live.flv',
        qualities: [],
        lines: [],
      };
    },
    registerStreamHost: () => {},
    updateWatchStatsSlot: (slotIndex, payload) => watchStatsUpdates.push({ slotIndex, payload }),
    recordDiagnostic: () => {},
  });

  const auth = createIpcAuthorization({
    getMainWindow: () => mainWin,
    getStageDockWindow: () => dockWin,
    isTrustedUrl: (url, role) =>
      defaultIsTrustedDesktopUrl(url, role, undefined, {
        main: 'file:///app/dist/index.html',
        stageDock: 'file:///app/dist/stage-dock.html',
      }),
  });
  service.registerIpcHandlers(mockIpcMain, auth);
  await service.playbackCoordinator.updateGlobalState({ dockVisible: true });

  // Push snapshot with dockOrder=[1,2], mainSlotIndex=0
  const snap = buildStageDockSnapshot({
    sessionId: 'sess-sec',
    sequence: 1,
    stateRevision: 1,
    libraryRevision: 1,
    settings: authState.settings,
    stageDockOrder: [1, 2],
    getBindingGeneration: () => 5,
    pausedSlots: new Set(),
    allVisiblePaused: false,
    slotReloadTicks: {},
    reloadEpochs: { huya: 0, bilibili: 0, douyu: 0, douyin: 0, xiaohongshu: 0 },
    effectiveTheme: 'dark',
    bossHidden: false,
    miniActive: false,
    castTargetSlotIndex: null,
    castSuspendedSlotIndex: null,
  });
  await handlers.get('livehub:stage-multiscreen-push-snapshot')(mainEv, snap);

  // F-08: Dock cannot acquire lease on Main slot 0!
  const stealMain = await handlers.get('stage-dock:acquire-lease')(dockEv, {
    slotIndex: 0,
    roomKey: 'huya:100',
    bindingGeneration: 5,
    sessionId: 'sess-sec',
  });
  assert.equal(stealMain.ok, false);
  assert.equal(stealMain.reason, 'not-dock-slot');

  // F-09: Dock cannot bypass drag session via direct drop-channel dispatch!
  const bypassDrop = await handlers.get('stage-dock:dispatch')(dockEv, {
    sessionId: 'sess-sec',
    commandId: 'cmd-bypass',
    expectedLayoutRevision: 0,
    command: { type: 'drop-channel', dragId: 'fake', channelId: 'ch-xhs', target: { kind: 'append' } },
  });
  assert.equal(bypassDrop.ok, false);

  // F-19: CastServer castSuspendedSlotIndex=2 cannot be overwritten by stale main snapshot with null!
  service.onCastSuspendedSlotChanged(2);
  await handlers.get('livehub:stage-multiscreen-push-snapshot')(mainEv, { ...snap, sequence: 2, castSuspendedSlotIndex: null });
  const castBlocked = await handlers.get('stage-dock:acquire-lease')(dockEv, {
    slotIndex: 2,
    roomKey: 'bilibili:200',
    bindingGeneration: 5,
    sessionId: 'sess-sec',
  });
  assert.equal(castBlocked.ok, false);
  assert.equal(castBlocked.reason, 'cast-suspended');

  // F-25 & F-08: Xiaohongshu slot 1 prefers channel's signed xsec_token URL over unsigned authPane URL,
  // AND forged WatchStats roomId='9999' is replaced with authoritative slot 1 binding!
  const lease1 = await handlers.get('stage-dock:acquire-lease')(dockEv, {
    slotIndex: 1,
    roomKey: 'xiaohongshu:570501740524334550',
    bindingGeneration: 5,
    sessionId: 'sess-sec',
  });
  assert.equal(lease1.ok, true);
  const previewRes = await handlers.get('stage-dock:request-preview-stream')(dockEv, {
    leaseId: lease1.leaseId,
    slotIndex: 1,
    priority: 'page',
  });
  assert.equal(previewRes.ok, true);
  assert.equal(capturedResolveReqs[0].roomUrl, signedXhs, '小红书预览必须优先选用含 xsec_token 的有效签名 URL');

  handlers.get('stage-dock:report-watch-stats')(dockEv, lease1.leaseId, 1, {
    slotIndex: 1,
    platform: 'huya',
    roomId: '9999', // forged!
    displayName: '伪造主播',
    unmuted: true, // forged!
  });
  assert.equal(watchStatsUpdates.at(-1).payload.platform, 'xiaohongshu');
  assert.equal(watchStatsUpdates.at(-1).payload.roomId, '570501740524334550');
  assert.equal(watchStatsUpdates.at(-1).payload.unmuted, false);

  // F-12: focus-main is rejected while Boss Key is hidden!
  service.onBossHiddenChanged(true);
  const focusRes = await handlers.get('stage-dock:control-window')(dockEv, { type: 'focus-main' });
  assert.equal(focusRes.ok, false);
  assert.equal(focusMainCalls, 0);

  await service.shutdown();
});

test('F-10, F-11, F-23, F-26, F-28, F-29, F-30, F-31, F-32, F-37 全面回归校验', async (t) => {
  // F-10: Web channel roomId strips path/query/xsec_token
  const lib = buildStageDockLibrarySnapshot(
    1,
    [
      {
        id: 'web-1',
        platform: 'web',
        roomId: 'example.org/private?xsec_token=SECRET',
        name: '私密网页',
        group: '综合',
        url: 'https://example.org/private?xsec_token=SECRET',
        createdAt: 1,
      },
    ],
    ['综合']
  );
  assert.equal(lib.channels[0].roomId, 'example.org');
  assert.equal(JSON.stringify(lib).includes('SECRET'), false);

  // F-11: Exact file:// entry path rejects spoofed sibling directory index.html
  assert.equal(
    defaultIsTrustedDesktopUrl('file:///other/index.html', 'main', undefined, {
      main: 'file:///app/dist/index.html',
      stageDock: 'file:///app/dist/stage-dock.html',
    }),
    false
  );
  assert.equal(
    defaultIsTrustedDesktopUrl('file:///app/dist/index.html', 'main', undefined, {
      main: 'file:///app/dist/index.html',
      stageDock: 'file:///app/dist/stage-dock.html',
    }),
    true
  );

  // F-23: Same layoutRevision stale desktop save cannot roll back newer stageMultiscreen
  const baseState = {
    channels: [],
    revision: 1,
    settings: {
      layout: 'stage',
      layoutRevision: 6,
      stageDockCount: 3,
      stageMainSlotIndex: 0,
      globalMuted: false,
      soloSlotIndex: null,
      stageMultiscreen: { enabled: false, grid: { rows: 3, cols: 3 }, decodeCap: 16 },
      panes: Array.from({ length: 4 }, (_, i) => ({ slotIndex: i, channelId: null, platform: null, url: '', title: '', muted: true, mode: 'pure' })),
    },
  };
  const authority = new VersionedStateAuthority(baseState);
  const enabledState = structuredClone(baseState);
  enabledState.settings.stageMultiscreen = { enabled: true, multiscreenRevision: 1, grid: { rows: 3, cols: 3 }, decodeCap: 16 };
  authority.acceptDesktopSnapshot(enabledState, 1);
  const staleRes = authority.acceptDesktopSnapshot(baseState, 1);
  assert.equal(staleRes.state.settings.stageMultiscreen.enabled, true, '相同 layoutRevision 的旧快照不可回滚已开启的多屏开关');

  // F-26: Single-window viewport override prioritizes visible slots [40..47] over historical offscreen [1..16]
  const dock81 = Array.from({ length: 81 }, (_, i) => i + 1);
  const slotMeta = new Map(dock81.map((s) => [s, { slotIndex: s, occupied: true, directPlayable: true }]));
  const plan = computeStagePreviewPlan({
    dockOrder: dock81,
    pageSize: 81,
    pageIndex: 0,
    decodeCap: 16,
    slots: slotMeta,
    previousLiveSlots: Array.from({ length: 16 }, (_, i) => i + 1),
    visibleSlotsOverride: [40, 41, 42, 43, 44, 45, 46, 47],
  });
  for (const vis of [40, 41, 42, 43, 44, 45, 46, 47]) {
    assert.equal(plan.liveSlots.includes(vis), true, `单窗回退滚动到可视区槽位 ${vis} 必须优先进入解码预算`);
  }

  // F-28: Volume preserved in StageDockSlotProjection
  const snapVol = buildStageDockSnapshot({
    sessionId: 'sv',
    sequence: 1,
    stateRevision: 1,
    libraryRevision: 1,
    settings: {
      ...baseState.settings,
      panes: baseState.settings.panes.map((p, i) => ({ ...p, volume: i === 1 ? 0.15 : 1 })),
    },
    stageDockOrder: [1, 2, 3],
    getBindingGeneration: () => 1,
    pausedSlots: new Set(),
    allVisiblePaused: false,
    slotReloadTicks: {},
    reloadEpochs: { huya: 0, bilibili: 0, douyu: 0, douyin: 0, xiaohongshu: 0 },
    effectiveTheme: 'dark',
    bossHidden: false,
    miniActive: false,
    castTargetSlotIndex: null,
    castSuspendedSlotIndex: null,
  });
  assert.equal(snapVol.slots[0].volume, 0.15);

  // F-29: Fullscreen dock on surviving monitor stays fullscreen across display topology change!
  let setFullScreenCalls = 0;
  const fsController = new StageDockWindowController({
    getDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 } },
      { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 25, width: 1920, height: 1055 } },
    ],
    getPrimaryDisplayId: () => 1,
    getMainWindowBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }),
    focusMainWindow: () => {},
    onRevokeDockLeases: () => {},
    onUserClosedDock: () => {},
    onDockPreferencesChanged: () => {},
    readyTimeoutMs: 0,
    createWindow: () => ({
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => true,
      getBounds: () => ({ x: -1920, y: 0, width: 1920, height: 1080 }),
      setBounds: () => {},
      maximize: () => {},
      unmaximize: () => {},
      setFullScreen: () => { setFullScreenCalls += 1; },
      setAlwaysOnTop: () => {},
      setAudioMuted: () => {},
      show: () => {},
      hide: () => {},
      focus: () => {},
      destroy: () => {},
    }),
  });
  await fsController.updateContext({ enabled: true, stageActive: true, mainReady: true, mainVisible: true });
  fsController.markDockReady();
  await fsController.handleDisplayTopologyChanged();
  assert.equal(setFullScreenCalls, 0, '全屏副窗所在显示器仍在时绝不可误退全屏');

  // F-30: Strict drag token extractor rejects empty DataTransfer (never returns fallback)
  assert.equal(extractCrossWindowDragIdStrict({ customMime: '', textPlain: '' }), null);
  assert.equal(extractCrossWindowDragIdStrict({ customMime: null, textPlain: 'unrelated text' }), null);
  assert.equal(extractCrossWindowDragIdStrict({ customMime: null, textPlain: 'livehub-channel:tok-42' }), 'tok-42');

  // F-31: Backup hook preserves legacy 24-slot state even if one pane has malformed channelId=123
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-f31-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'livehub-state.json');
  const legacyBadField = {
    channels: [],
    settings: {
      layout: 'stage',
      stageDockCount: 23,
      stageMainSlotIndex: 0,
      globalMuted: false,
      soloSlotIndex: null,
      panes: Array.from({ length: 24 }, (_, i) => ({
        slotIndex: i,
        channelId: i === 5 ? 12345 : `ch-${i}`, // one malformed non-string channelId
        platform: 'huya',
        url: buildCanonicalUrl('huya', String(1000 + i)),
        title: `P${i}`,
        muted: i !== 0,
        mode: 'pure',
      })),
    },
  };
  await fsp.writeFile(stateFile, JSON.stringify(legacyBadField), 'utf-8');
  const persistence = new StatePersistence({
    getFilePath: () => stateFile,
    getLatestState: () => ({
      ...legacyBadField,
      settings: {
        ...legacyBadField.settings,
        stageDockCount: 29,
        panes: Array.from({ length: 30 }, (_, i) => ({
          slotIndex: i, channelId: `ch-${i}`, platform: 'huya', url: buildCanonicalUrl('huya', String(1000 + i)), title: `P${i}`, muted: i !== 0, mode: 'pure',
        })),
      },
    }),
    getWindowBounds: () => undefined,
    beforeOverwrite: createPreExtendedLayoutBackupHook(),
  });
  assert.equal(await persistence.saveLatest(), true);
  const bak = JSON.parse(await fsp.readFile(path.join(dir, PRE_MULTISCREEN_BACKUP_NAME), 'utf-8'));
  assert.equal(bak.settings.panes.length, 24);

  // F-32: Hot-update rejects bundle with stageMultiscreen=true missing BOTH entries, AND missing transitive chunk
  const huRoot = path.join(dir, 'hu');
  const baseCompat = { schemaVersion: 1, baseVersion: '0.1.25', electronMajor: 45, nativeCoreHash: 'a'.repeat(64), mainDepsHash: 'b'.repeat(64) };
  const mkManifest = (v, extra = {}) => JSON.stringify({
    schemaVersion: 1, version: v, releaseTag: `v${v}`, builtAt: '2026-12-26T12:00:00.000Z',
    minBaseVersion: '0.1.25', electronMajor: 45, nativeCoreHash: 'a'.repeat(64), mainDepsHash: 'b'.repeat(64),
    requireFullUpdate: false, entry: 'dist-electron/main/main.js', ...extra,
  });
  const missingBothPath = path.join(dir, 'missing-both.tar.gz');
  await fsp.writeFile(missingBothPath, createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(mkManifest('0.1.30', { stageMultiscreen: true })) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('1') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('') },
  ]));
  await assert.rejects(
    installHotUpdateArchive({ hotUpdatesRoot: huRoot, baseVersion: '0.1.25', baseCompat, expectedVersion: '0.1.30', archivePath: missingBothPath, activateMode: 'staged' }),
    /stage-dock|热更新文件无效|ENOENT/
  );

  const missingTransitivePath = path.join(dir, 'missing-trans.tar.gz');
  await fsp.writeFile(missingTransitivePath, createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(mkManifest('0.1.31', { stageMultiscreen: true })) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('1') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist-electron/main/stage-dock-preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('') },
    { path: 'dist/stage-dock.html', data: Buffer.from('<script type="module" src="./assets/stageDock-1.js"></script>') },
    { path: 'dist/assets/stageDock-1.js', data: Buffer.from('import "./missing-dep.js";') },
  ]));
  await assert.rejects(
    installHotUpdateArchive({ hotUpdatesRoot: huRoot, baseVersion: '0.1.25', baseCompat, expectedVersion: '0.1.31', archivePath: missingTransitivePath, activateMode: 'staged' }),
    /missing-dep\.js|热更新文件无效|ENOENT/
  );

  // F-37: matchesLayoutPreset checks preferredStageGrid when captured on preset
  const presetSettings = {
    ...baseState.settings,
    stageDockOrder: [1, 2, 3],
    stageMultiscreen: { enabled: true, grid: { rows: 5, cols: 5 }, decodeCap: 16 },
    panes: baseState.settings.panes.map((p, i) =>
      i === 0
        ? { ...p, channelId: 'ch-p0', platform: 'huya', url: buildCanonicalUrl('huya', '7777'), title: '主播7777', muted: false }
        : p
    ),
  };
  const cap = captureLayoutPreset({ name: '5x5方案', settings: presetSettings, stageDockOrder: [1, 2, 3], channels: [], now: 100 });
  assert.equal(cap.ok, true);
  assert.equal(matchesLayoutPreset(presetSettings, [1, 2, 3], cap.preset, []), true);
  assert.equal(
    matchesLayoutPreset(
      { ...presetSettings, stageMultiscreen: { enabled: true, grid: { rows: 3, cols: 3 }, decodeCap: 16 } },
      [1, 2, 3],
      cap.preset,
      []
    ),
    false,
    '当预设携带 preferredStageGrid=5x5 时，当前 3x3 网格不应被匹配为同一方案'
  );
});

test('Round 2 回归锁死: NEW-02 控制器主动 hide 后可正常恢复 show、F-16 挂起态单次崩溃不永久 failed、F-03 canonicalRoomId 仲裁与 F-08 非 stage 布局拒签', async () => {
  // NEW-02 & F-16: Real Electron emits `hide` -> `onVisibilityChanged(false, false)` synchronously inside `win.hide()`!
  let createdCount = 0;
  let lastWin = null;
  const ctrl = new StageDockWindowController({
    getDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    ],
    getPrimaryDisplayId: () => 1,
    getMainWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    focusMainWindow: () => {},
    onRevokeDockLeases: () => {},
    onUserClosedDock: () => {},
    onDockPreferencesChanged: () => {},
    readyTimeoutMs: 0,
    createWindow: (opts) => {
      createdCount += 1;
      let destroyed = false;
      let visible = false;
      let minimized = false;
      lastWin = {
        opts,
        isDestroyed: () => destroyed,
        isVisible: () => visible,
        isMinimized: () => minimized,
        isMaximized: () => false,
        isFullScreen: () => false,
        getBounds: () => ({ ...opts.bounds }),
        setBounds: () => {},
        maximize: () => {},
        unmaximize: () => {},
        setFullScreen: () => {},
        setAlwaysOnTop: () => {},
        setAudioMuted: () => {},
        show: () => {
          visible = true;
          opts.onVisibilityChanged?.(minimized, true);
        },
        hide: () => {
          visible = false;
          // Mirror real Electron `win.on('hide')` firing when controller hides the window!
          opts.onVisibilityChanged?.(minimized, false);
        },
        focus: () => {},
        destroy: () => {
          destroyed = true;
          visible = false;
        },
      };
      return lastWin;
    },
  });

  await ctrl.updateContext({ enabled: true, stageActive: true, mainReady: true, mainVisible: true });
  ctrl.markDockReady();
  assert.equal(ctrl.getStateInfo().visible, true);

  // Boss key triggers controller win.hide() -> fires onVisibilityChanged(false, false)
  await ctrl.applyBossHiddenImmediate(true);
  assert.equal(lastWin.isVisible(), false);
  assert.equal(ctrl.getState(), 'suspended');

  // Exiting Boss key MUST call win.show() and restore visible === true (NEW-02 regression!)
  await ctrl.applyBossHiddenImmediate(false);
  assert.equal(lastWin.isVisible(), true, '控制器主动 hide 恢复后必须重新调用 win.show()');
  assert.equal(ctrl.getStateInfo().visible, true);

  // F-16: Single crash while Boss-hidden (suspended) stays 'suspended' (NOT 'failed') and recreates on resume!
  await ctrl.applyBossHiddenImmediate(true);
  lastWin.opts.onRenderProcessGone('crashed');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getState(), 'suspended', '挂起期间单次崩溃不应永久锁定为 failed');

  await ctrl.applyBossHiddenImmediate(false);
  assert.equal(createdCount, 2, '恢复显示后应当自动重建副屏窗');
  ctrl.markDockReady();
  assert.equal(ctrl.getStateInfo().visible, true);
  await ctrl.shutdown();

  // F-03 (canonicalRoomId) & F-08 (snap.layout !== 'stage') in real StageDockMainService
  const handlers = new Map();
  const mockIpcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const mainFrame = { url: 'file:///app/dist/index.html' };
  const dockFrame = { url: 'file:///app/dist/stage-dock.html' };
  const mainWc = { mainFrame, isDestroyed: () => false, send: () => {} };
  const dockWc = { mainFrame: dockFrame, isDestroyed: () => false, send: () => {} };
  const mainWin = { isDestroyed: () => false, webContents: mainWc };
  const dockWin = { isDestroyed: () => false, webContents: dockWc };
  const mainEv = { sender: mainWc, senderFrame: mainFrame };
  const dockEv = { sender: dockWc, senderFrame: dockFrame };

  const authState = {
    channels: [],
    settings: {
      layout: 'stage',
      stageMainSlotIndex: 0,
      stageDockCount: 1,
      stageDockOrder: [1],
      globalMuted: false,
      soloSlotIndex: null,
      panes: [
        { slotIndex: 0, channelId: 'c0', platform: 'bilibili', url: 'https://live.bilibili.com/123000', title: '主', muted: false, mode: 'pure' },
        { slotIndex: 1, channelId: 'c1', platform: 'bilibili', url: 'https://live.bilibili.com/123', title: '副短号', muted: true, mode: 'pure' },
      ],
    },
  };

  const service = new StageDockMainService({
    isMac: true,
    getMainWindow: () => mainWin,
    focusMainWindow: () => {},
    getDevServerUrl: () => undefined,
    getWindowIcon: () => undefined,
    getIsDarkTheme: () => true,
    applyWindowChrome: () => {},
    getAuthoritativeState: () => authState,
    resolveDirectStreamRaw: async (req) => ({
      ok: true,
      platform: req.platform,
      roomId: req.roomId, // stays '123' just like extractBilibili!
      canonicalRoomId: '123000',
      status: 'live',
      referer: 'https://live.bilibili.com/',
      flvUrl: 'https://cdn.example/123000.flv',
      qualities: [],
      lines: [],
    }),
    registerStreamHost: () => {},
    updateWatchStatsSlot: () => {},
    recordDiagnostic: () => {},
  });

  const auth = createIpcAuthorization({
    getMainWindow: () => mainWin,
    getStageDockWindow: () => dockWin,
    isTrustedUrl: (url, role) =>
      defaultIsTrustedDesktopUrl(url, role, undefined, {
        main: 'file:///app/dist/index.html',
        stageDock: 'file:///app/dist/stage-dock.html',
      }),
  });
  service.registerIpcHandlers(mockIpcMain, auth);
  await service.playbackCoordinator.updateGlobalState({ dockVisible: true });

  const snapStage = buildStageDockSnapshot({
    sessionId: 'sess-r2',
    sequence: 1,
    stateRevision: 1,
    libraryRevision: 1,
    settings: authState.settings,
    stageDockOrder: [1],
    getBindingGeneration: () => 1,
    pausedSlots: new Set(),
    allVisiblePaused: false,
    slotReloadTicks: {},
    reloadEpochs: { huya: 0, bilibili: 0, douyu: 0, douyin: 0, xiaohongshu: 0 },
    effectiveTheme: 'dark',
    bossHidden: false,
    miniActive: false,
    castTargetSlotIndex: null,
    castSuspendedSlotIndex: null,
  });
  await handlers.get('livehub:stage-multiscreen-push-snapshot')(mainEv, snapStage);

  // Main owns canonical bilibili:123000; Dock tries short bilibili:123 -> canonicalRoomId='123000' conflicts with Main -> denied!
  const mainLease = await handlers.get('livehub:stage-multiscreen-acquire-lease')(mainEv, {
    slotIndex: 0,
    roomKey: 'bilibili:123000',
    bindingGeneration: 1,
    sessionId: 'sess-r2',
  });
  assert.equal(mainLease.ok, true);

  const dockLease = await handlers.get('stage-dock:acquire-lease')(dockEv, {
    slotIndex: 1,
    roomKey: 'bilibili:123',
    bindingGeneration: 1,
    sessionId: 'sess-r2',
  });
  assert.equal(dockLease.ok, true);

  const preview = await handlers.get('stage-dock:request-preview-stream')(dockEv, {
    leaseId: dockLease.leaseId,
    slotIndex: 1,
    priority: 'page',
  });
  assert.equal(preview.ok, false, 'canonicalRoomId=123000 与主画面冲突时必须拒绝副屏预览流');
  assert.equal(service.playbackCoordinator.getLease(dockLease.leaseId), null);

  // F-08: When snapshot switches to non-stage layout ('2x2'), Dock acquire-lease MUST be rejected!
  await handlers.get('livehub:stage-multiscreen-push-snapshot')(mainEv, {
    ...snapStage,
    sequence: 2,
    layout: '2x2',
  });
  const nonStageDock = await handlers.get('stage-dock:acquire-lease')(dockEv, {
    slotIndex: 1,
    roomKey: 'bilibili:123',
    bindingGeneration: 1,
    sessionId: 'sess-r2',
  });
  assert.equal(nonStageDock.ok, false);
  assert.equal(nonStageDock.reason, 'not-dock-slot');

  await service.shutdown();
});

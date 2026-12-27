const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');
const { VersionedStateAuthority, composeApplicableSlotMigration, mergeCastRemoteSettings } = require('../dist-electron/shared/cast-command.js');
const { createCustomTemplateTree } = require('../dist-electron/shared/custom-layout.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');
const {
  isValidMiniSlot,
  resolveActiveSlotAfterOverlayExit,
  resolveMiniTargetSlot,
} = require('../dist-electron/shared/mini-window.js');
const { pickChannelOpenSlot } = require('../dist-electron/shared/pane-navigation.js');
const {
  allocatePaneSlot,
  addStageDockChannelInSettings,
  changeLayoutInSettings,
  getRenderSlotOrder,
  getVisualSlotOrder,
  isSlotVisible,
  removeStageDockSlotInSettings,
  reorderStageDockInSettings,
} = require('../dist-electron/shared/stage-layout.js');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');
const {
  StatePersistence,
  createPreExtendedLayoutBackupHook,
  finishStateSaveForQuit,
} = require('../dist-electron/main/state-persistence.js');
const { CastServer } = require('../dist-electron/main/cast-server.js');

function ch(id, roomId, name) {
  return {
    id,
    platform: 'huya',
    roomId,
    name,
    group: '综合',
    url: buildCanonicalUrl('huya', roomId),
    createdAt: 1,
  };
}

function makeSixSlotSettings(overrides = {}) {
  return {
    layout: 'stage',
    layoutRevision: 5,
    stageDockCount: 5,
    stageMainSlotIndex: 0,
    stageDockOrder: [1, 2, 3, 4, 5],
    globalMuted: false,
    soloSlotIndex: null,
    splitRatios: { col: 50, row: 74 },
    panes: Array.from({ length: 6 }, (_, i) => ({
      slotIndex: i,
      channelId: `c-${i}`,
      platform: 'huya',
      url: buildCanonicalUrl('huya', String(200 + i)),
      title: `画面 ${i + 1}`,
      muted: i !== 0,
      mode: 'pure',
      volume: 1,
      fitMode: 'contain',
    })),
    ...overrides,
  };
}

test('F-01: layoutRevision 阻止迟到旧短快照截断动态槽位及等长旧快照回退布局', () => {
  const channels = Array.from({ length: 6 }, (_, i) => ch(`c-${i}`, String(200 + i), `主播${i}`));
  const authority = new VersionedStateAuthority({ channels, settings: makeSixSlotSettings() });
  const prior = authority.getState();

  // Remote selects slot 5 and sets volume 0.14
  const sel = authority.applyRemoteCommand({ type: 'select-slot', slotIndex: 5 });
  assert.equal(sel.ok, true);
  const volCmd = { type: 'set-volume', slotIndex: 5, volume: 0.14 };
  const vol = authority.applyRemoteCommand(volCmd);
  assert.equal(vol.ok, true);

  // Stale 4-slot desktop snapshot with older layoutRevision arrives
  const staleShort = {
    ...prior,
    settings: {
      ...prior.settings,
      layout: '2x2',
      layoutRevision: 2,
      stageDockOrder: undefined,
      panes: prior.settings.panes.slice(0, 4),
    },
  };
  const mergedAuth = authority.acceptDesktopSnapshot(staleShort);
  assert.equal(mergedAuth.reconciledStale, true);
  assert.equal(mergedAuth.state.settings.panes.length, 6);
  assert.equal(mergedAuth.state.settings.layout, 'stage');
  assert.equal(mergedAuth.state.settings.layoutRevision, 5);
  assert.equal(mergedAuth.state.settings.castTargetSlotIndex, 5);
  assert.equal(mergedAuth.state.settings.panes[5].volume, 0.14);

  // mergeCastRemoteSettings pads short local array cleanly
  const mergedLocal = mergeCastRemoteSettings(staleShort.settings, vol.state.settings, volCmd);
  assert.equal(mergedLocal.panes.length, 6);
  assert.equal(mergedLocal.panes[5].volume, 0.14);

  // Equal-length stale snapshot cannot revert custom/2x2 back to old stage
  const customTree = createCustomTemplateTree('top-1-bottom-2', [0, 1, 2]);
  authority.acceptDesktopSnapshot({
    ...mergedAuth.state,
    settings: {
      ...mergedAuth.state.settings,
      layout: 'custom',
      customLayout: customTree,
      layoutRevision: 6,
    },
  });
  const staleSameLen = authority.acceptDesktopSnapshot({
    ...mergedAuth.state,
    settings: {
      ...mergedAuth.state.settings,
      layout: 'stage',
      customLayout: undefined,
      layoutRevision: 5,
    },
  });
  assert.equal(staleSameLen.reconciledStale, true);
  assert.equal(staleSameLen.state.settings.layout, 'custom');
  assert.equal(staleSameLen.state.settings.layoutRevision, 6);
});

test('F-02: 遥控选槽严格校验已分配整数槽位，未分配或浮点槽位返回失败 ACK', () => {
  const four = makeSixSlotSettings({ panes: makeSixSlotSettings().panes.slice(0, 4), stageDockCount: 3, stageDockOrder: [1, 2, 3] });
  const auth = new VersionedStateAuthority({ channels: [ch('c-0', '200', 'A')], settings: four });
  assert.equal(auth.applyRemoteCommand({ type: 'select-slot', slotIndex: 5 }).ok, false);
  assert.equal(auth.applyRemoteCommand({ type: 'select-slot', slotIndex: 1.5 }).ok, false);
  assert.equal(auth.applyRemoteCommand({ type: 'select-slot', slotIndex: -1 }).ok, false);
  assert.equal(auth.applyRemoteCommand({ type: 'select-slot', slotIndex: 3 }).ok, true);
  assert.equal(auth.getState().settings.castTargetSlotIndex, 3);
});

test('F-05/F-06/F-07: 稀疏槽位分配、任意副屏移除、小窗成员校验、导航选槽与精准统计清理', async (t) => {
  const custom = makeSixSlotSettings({
    layout: 'custom',
    customLayout: createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]),
    soloSlotIndex: 5,
  });
  assert.deepEqual(getVisualSlotOrder(custom), [5, 1, 3]);
  assert.deepEqual(getRenderSlotOrder(custom), [1, 3, 5]);
  assert.equal(isSlotVisible(custom, 5), true);
  assert.equal(isSlotVisible(custom, 0), false);
  assert.equal(isValidMiniSlot(5, 6), true);
  assert.equal(resolveMiniTargetSlot(custom, { activeSlotIndex: 5 }).slotIndex, 5);
  assert.equal(resolveMiniTargetSlot(custom, { requestedSlotIndex: 0 }).slotIndex, null);
  assert.equal(resolveActiveSlotAfterOverlayExit(1, 5, getVisualSlotOrder(custom)), 5);
  assert.equal(resolveActiveSlotAfterOverlayExit(1, 0, getVisualSlotOrder(custom)), 1);
  assert.equal(pickChannelOpenSlot(custom, 0), 5);

  // custom -> fixed 1x2 yields complete migration map placing [5, 1] into [0, 1]
  const toDual = changeLayoutInSettings(custom, '1x2', { activeSlotIndex: 5 });
  assert.equal(toDual.settings.panes[0].url, custom.panes[5].url);
  assert.equal(toDual.settings.panes[1].url, custom.panes[1].url);
  assert.ok(toDual.migratedSlotMap.some((m) => m.from === 5 && m.to === 0));
  assert.equal(toDual.settings.soloSlotIndex, 0);

  // Sparse stage arbitrary removal & cast-protected allocation
  let stage = makeSixSlotSettings();
  const rm = removeStageDockSlotInSettings(stage, 2);
  assert.equal(rm.removed, true);
  assert.deepEqual(rm.settings.stageDockOrder, [1, 3, 4, 5]);
  assert.equal(rm.settings.panes[1].url, stage.panes[1].url);
  assert.equal(rm.settings.panes[5].url, stage.panes[5].url);
  const reordered = reorderStageDockInSettings(rm.settings, 5, 1, 'before');
  assert.deepEqual(reordered.dockOrder, [5, 1, 3, 4]);
  const added = addStageDockChannelInSettings(reordered.settings, ch('new', '999', '新主播'), { kind: 'after', targetSlot: 1 }, { protectedCastSlotIndex: 2 });
  assert.equal(added.ok, true);
  assert.notEqual(added.slotIndex, 2);

  // allocatePaneSlot protects active cast target slot
  const alloc = allocatePaneSlot(
    makeSixSlotSettings({ layout: '1x1', panes: makeSixSlotSettings().panes.slice(0, 4).map((p, i) => (i === 1 ? { ...p, url: null } : p)) }),
    { protectedCastSlotIndex: 1 }
  );
  assert.notEqual(alloc.slotIndex, 1);

  // WatchStatsTracker selective updateSlot(removed, null) retains sparse slot 5
  const tracker = new WatchStatsTracker({
    persistence: { load: async () => ({ store: { version: 1, updatedAt: 0, totals: { wallClockSeconds: 0, streamSeconds: 0, unmutedSeconds: 0, hourlyWallSeconds: Array(24).fill(0) }, streamers: {}, daily: {} } }), save: async () => ({ ok: true }) },
  });
  t.after(() => tracker.dispose());
  await tracker.hydrate();
  tracker.updateSlot(0, { slotIndex: 0, platform: 'huya', roomId: '200', unmuted: true });
  tracker.updateSlot(5, { slotIndex: 5, platform: 'huya', roomId: '205', unmuted: false });
  tracker.updateSlot(0, null);
  const snap = tracker.getSyncSnapshot();
  assert.deepEqual(snap.activePanes.map((p) => p.slotIndex), [5]);
  assert.deepEqual(snap.activeStreamerKeys, ['huya:205']);
  tracker.dispose();
});

test('F-14: cast-server DEV_PROXY_ALLOW_PREFIXES 包含新增共享模块', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'cast-server.ts'), 'utf8');
  assert.ok(src.includes("'/src/shared/custom-layout'"));
  assert.ok(src.includes("'/src/shared/layout-drop'"));
});

function loadTsxModule(relPath, mocks = {}) {
  const filePath = path.join(__dirname, '..', 'src', relPath);
  const source = fs.readFileSync(filePath, 'utf8');
  const compiled = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = createRequire(filePath);
  const jsxFactory = (type, props, key) => ({ type, props: props ?? {}, key: key ?? null });
  const customRequire = (spec) => {
    if (Object.hasOwn(mocks, spec)) return mocks[spec];
    if (spec === 'react/jsx-runtime' || spec === 'react/jsx-dev-runtime') {
      return { Fragment: 'Fragment', jsx: jsxFactory, jsxs: jsxFactory, jsxDEV: jsxFactory };
    }
    if (spec === 'lucide-react') {
      return new Proxy({}, { get: (_, name) => (props) => ({ type: String(name), props }) });
    }
    if (spec.startsWith('../../shared/')) {
      return localRequire(path.join(__dirname, '..', 'dist-electron', 'shared', `${spec.slice('../../shared/'.length)}.js`));
    }
    return localRequire(spec);
  };
  new Function('exports', 'require', 'module', '__filename', '__dirname', compiled)(
    mod.exports,
    customRequire,
    mod,
    filePath,
    path.dirname(filePath)
  );
  return mod.exports;
}

function collectNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && 'children' in node.props) collectNodes(node.props.children, predicate, out);
  return out;
}

test('R-04 & R-05: 过期 layoutRevision 快照保护全量布局关联字段，且并发遥控修改跟随 slotMigration 迁至新槽', () => {
  const channels = Array.from({ length: 7 }, (_, i) => ch(`c-${i}`, String(200 + i), `主播${i}`));
  const initialCustom = makeSixSlotSettings({
    layout: 'custom',
    layoutRevision: 5,
    customLayout: createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]),
    soloSlotIndex: 5,
    splitRatios: { col: 62, row: 70 },
    castTargetSlotIndex: 5,
  });
  const authority = new VersionedStateAuthority({ channels, settings: initialCustom });
  const beforeRemote = authority.getState();

  // R-04: Stale layoutRevision must not overwrite panes, soloSlotIndex, splitRatios, castTargetSlotIndex,
  // while still accepting unrelated preferences like theme
  const staleRes = authority.acceptDesktopSnapshot({
    ...beforeRemote,
    settings: {
      ...beforeRemote.settings,
      layout: '1x2',
      layoutRevision: 3,
      customLayout: undefined,
      soloSlotIndex: 0,
      splitRatios: { col: 50, row: 50 },
      castTargetSlotIndex: 0,
      theme: 'dark',
      panes: beforeRemote.settings.panes.map((p, i) => (i === 5 ? { ...p, url: null, title: '旧空' } : p)),
    },
  });
  assert.equal(staleRes.reconciledStale, true);
  assert.equal(staleRes.state.settings.layout, 'custom');
  assert.equal(staleRes.state.settings.soloSlotIndex, 5);
  assert.deepEqual(staleRes.state.settings.splitRatios, { col: 62, row: 70 });
  assert.equal(staleRes.state.settings.castTargetSlotIndex, 5);
  assert.equal(staleRes.state.settings.panes[5].url, initialCustom.panes[5].url);
  assert.equal(staleRes.state.settings.theme, 'dark');

  // R-05: Remote concurrently switches channel & volume on slot 5, then desktop sends custom [5,1,3] -> 1x2 [0,1] migration
  const desktopBase = authority.getState();
  assert.equal(authority.applyRemoteCommand({ type: 'select-channel', slotIndex: 5, channelId: 'c-6' }).ok, true);
  assert.equal(authority.applyRemoteCommand({ type: 'set-volume', slotIndex: 5, volume: 0.35 }).ok, true);
  assert.equal(authority.applyRemoteCommand({ type: 'select-slot', slotIndex: 5 }).ok, true);

  const migrated = changeLayoutInSettings(desktopBase.settings, '1x2', { activeSlotIndex: 5 });
  assert.ok(migrated.migratedSlotMap.some((m) => m.from === 5 && m.to === 0));
  const accepted = authority.acceptDesktopSnapshot({
    channels,
    settings: migrated.settings,
    revision: desktopBase.revision,
    slotMigration: migrated.migratedSlotMap,
  });
  assert.equal(accepted.reconciledStale, true);
  assert.equal(accepted.state.settings.layout, '1x2');
  assert.equal(accepted.state.settings.panes[0].channelId, 'c-6');
  assert.equal(accepted.state.settings.panes[0].volume, 0.35);
  assert.equal(accepted.state.settings.castTargetSlotIndex, 0);
  // F2-2: Re-submitting the exact same migration snapshot (duplicate save / unload race)
  // must NOT apply slotMigration a second time or bounce newly selected channel back to hidden slot 5!
  assert.equal(authority.applyRemoteCommand({ type: 'select-channel', slotIndex: 0, channelId: 'c-2' }).ok, true);
  const replayed = authority.acceptDesktopSnapshot({
    channels,
    settings: migrated.settings,
    revision: desktopBase.revision,
    slotMigration: migrated.migratedSlotMap,
  });
  assert.equal(replayed.state.settings.panes[0].channelId, 'c-2');
  assert.equal(replayed.state.settings.panes[5].channelId, 'c-0');

  // F2-2 part 2: CastServer.notifyDesktopStateChanged syncs targetSlotIndex when authority remaps castTargetSlotIndex
  const castAuth = new VersionedStateAuthority({
    channels,
    settings: makeSixSlotSettings({
      layout: 'custom',
      layoutRevision: 5,
      customLayout: createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]),
      castTargetSlotIndex: 1,
    }),
  });
  const castBase = castAuth.getState();
  const castServer = new CastServer({
    getPersistedState: () => castAuth.getState(),
    resolveDirectStream: async () => ({ ok: false }),
    danmakuManager: { setCastCallbacks() {}, setCastExtraForwarder() {}, subscribe() {}, unsubscribe() {} },
    onRemoteCommand: (cmd) => castAuth.applyRemoteCommand(cmd),
  });
  castServer.enabled = true;
  castServer.httpServer = {};
  castServer.broadcastTvSettings = () => {};
  castServer.syncTargetSlotStream = async () => {};
  castAuth.applyRemoteCommand({ type: 'select-slot', slotIndex: 5 });
  castServer.targetSlotIndex = 5;
  const castMigrated = changeLayoutInSettings(castBase.settings, '1x2', { activeSlotIndex: 5 });
  const castAccepted = castAuth.acceptDesktopSnapshot({
    channels,
    settings: castMigrated.settings,
    revision: castBase.revision,
    slotMigration: castMigrated.migratedSlotMap,
  });
  assert.equal(castAccepted.state.settings.castTargetSlotIndex, 0);
  castServer.notifyDesktopStateChanged(castAccepted.state);
  assert.equal(castServer.targetSlotIndex, 0);
  assert.equal(castServer.buildRemoteStateMessage().targetSlotIndex, 0);
});

test('R-06: StatePersistence 串行队列内执行扩展前自动备份，且首次 ENOENT 不永久禁用后续迁移备份', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'livehub-state.json');
  const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');

  const fourSlot = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: '2x2',
      stageDockCount: 3,
      stageDockOrder: undefined,
      panes: makeSixSlotSettings().panes.slice(0, 4),
    }),
  };
  const sixSlot = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings(),
  };

  let latest = fourSlot;
  const persistence = new StatePersistence({
    getFilePath: () => stateFile,
    getLatestState: () => latest,
    getWindowBounds: () => undefined,
    beforeOverwrite: createPreExtendedLayoutBackupHook(),
  });

  // Queue 4-slot write, wait for it, then write 6-slot extended state
  assert.equal(await persistence.saveLatest(), true);
  assert.equal(fs.existsSync(backupFile), false);
  latest = sixSlot;
  assert.equal(await persistence.saveLatest(), true);
  assert.equal(fs.existsSync(backupFile), true);
  const backedUp = JSON.parse(await fsp.readFile(backupFile, 'utf-8'));
  assert.equal(backedUp.settings.panes.length, 4);
  assert.equal(backedUp.settings.layout, '2x2');
  const current = JSON.parse(await fsp.readFile(stateFile, 'utf-8'));
  assert.equal(current.settings.panes.length, 6);

  // Case 2: First write is extended when stateFile does not exist (ENOENT) -> hook stays armed for future 4-slot -> extended
  const dir2 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak2-'));
  t.after(() => fsp.rm(dir2, { recursive: true, force: true }));
  const stateFile2 = path.join(dir2, 'livehub-state.json');
  const backupFile2 = path.join(dir2, 'livehub-state.pre-extended-layout.bak.json');
  const hook2 = createPreExtendedLayoutBackupHook();
  await hook2(stateFile2, sixSlot); // ENOENT -> must not lock out future backup
  assert.equal(fs.existsSync(backupFile2), false);
  await fsp.writeFile(stateFile2, JSON.stringify(fourSlot), 'utf-8');
  await hook2(stateFile2, sixSlot);
  assert.equal(fs.existsSync(backupFile2), true);

  // F2-5: Sparse 4-slot stage removal (stageDockOrder: [2, 3]) also triggers pre-extended backup
  const dir3 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak3-'));
  t.after(() => fsp.rm(dir3, { recursive: true, force: true }));
  const stateFile3 = path.join(dir3, 'livehub-state.json');
  const backupFile3 = path.join(dir3, 'livehub-state.pre-extended-layout.bak.json');
  const legacyStage4 = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: 'stage',
      stageDockCount: 3,
      stageMainSlotIndex: 0,
      stageDockOrder: undefined,
      panes: makeSixSlotSettings().panes.slice(0, 4),
    }),
  };
  await fsp.writeFile(stateFile3, JSON.stringify(legacyStage4), 'utf-8');
  const sparse4 = removeStageDockSlotInSettings(legacyStage4.settings, 1).settings;
  assert.deepEqual(sparse4.stageDockOrder, [2, 3]);
  const hook3 = createPreExtendedLayoutBackupHook();
  await hook3(stateFile3, { channels: legacyStage4.channels, settings: sparse4 });
  assert.equal(fs.existsSync(backupFile3), true);

  // F3-03: 4-slot stage with high-index main slot (main=3, dock=[0,1,2] -> remove 2 -> main=3, dock=[0,1]) MUST trigger backup
  const dir4 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak4-'));
  t.after(() => fsp.rm(dir4, { recursive: true, force: true }));
  const stateFile4 = path.join(dir4, 'livehub-state.json');
  const backupFile4 = path.join(dir4, 'livehub-state.pre-extended-layout.bak.json');
  const highMainLegacy4 = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: 'stage',
      stageDockCount: 3,
      stageMainSlotIndex: 3,
      stageDockOrder: [0, 1, 2],
      panes: makeSixSlotSettings().panes.slice(0, 4),
    }),
  };
  await fsp.writeFile(stateFile4, JSON.stringify(highMainLegacy4), 'utf-8');
  const highMainSparse = removeStageDockSlotInSettings(highMainLegacy4.settings, 2).settings;
  assert.equal(highMainSparse.stageMainSlotIndex, 3);
  assert.deepEqual(highMainSparse.stageDockOrder, [0, 1]);
  let latest4 = { channels: highMainLegacy4.channels, settings: highMainSparse };
  const persistence4 = new StatePersistence({
    getFilePath: () => stateFile4,
    getLatestState: () => latest4,
    getWindowBounds: () => undefined,
    beforeOverwrite: createPreExtendedLayoutBackupHook(),
  });
  assert.equal(await persistence4.saveLatest(), true);
  assert.equal(fs.existsSync(backupFile4), true);
  assert.deepEqual(JSON.parse(await fsp.readFile(backupFile4, 'utf-8')).settings.stageDockOrder, [0, 1, 2]);

  // F3-04: Transient EIO on first migration must abort before overwriting original 4-slot state,
  // and retry succeeds backing up original [0,1,2,3] rather than already-extended [0,2,3]
  const dir5 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak5-'));
  t.after(() => fsp.rm(dir5, { recursive: true, force: true }));
  const stateFile5 = path.join(dir5, 'livehub-state.json');
  const backupFile5 = path.join(dir5, 'livehub-state.pre-extended-layout.bak.json');
  await fsp.writeFile(stateFile5, JSON.stringify(legacyStage4), 'utf-8');
  let failOnce = true;
  let latest5 = { channels: legacyStage4.channels, settings: sparse4 };
  const hook5 = createPreExtendedLayoutBackupHook({
    ...fsp,
    readFile: async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error('transient EIO'), { code: 'EIO' });
      }
      return fsp.readFile(...args);
    },
  });
  const persistence5 = new StatePersistence({
    getFilePath: () => stateFile5,
    getLatestState: () => latest5,
    getWindowBounds: () => undefined,
    retryDelayMs: 60_000,
    beforeOverwrite: hook5,
  });
  t.after(() => persistence5.pauseRetries());
  assert.equal(await persistence5.saveLatest(), false);
  // Original 4-slot file must still be untouched on disk!
  assert.equal(JSON.parse(await fsp.readFile(stateFile5, 'utf-8')).settings.stageDockCount, 3);
  assert.equal(fs.existsSync(backupFile5), false);
  // Second save retries backup cleanly and backs up original 3-dock state
  assert.equal(await persistence5.saveLatest(), true);
  assert.equal(fs.existsSync(backupFile5), true);
  assert.equal(JSON.parse(await fsp.readFile(backupFile5, 'utf-8')).settings.stageDockCount, 3);
  assert.deepEqual(JSON.parse(await fsp.readFile(stateFile5, 'utf-8')).settings.stageDockOrder, [2, 3]);

  // F4-01: Non-ENOENT error on access(backupFile) must retry and NEVER overwrite an existing valid backup
  const dir6 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak6-'));
  t.after(() => fsp.rm(dir6, { recursive: true, force: true }));
  const stateFile6 = path.join(dir6, 'livehub-state.json');
  const backupFile6 = path.join(dir6, 'livehub-state.pre-extended-layout.bak.json');
  const sentinelBackup = JSON.stringify({ sentinel: 'original-backup', settings: legacyStage4.settings });
  await fsp.writeFile(stateFile6, JSON.stringify(legacyStage4), 'utf-8');
  await fsp.writeFile(backupFile6, sentinelBackup, 'utf-8');
  let accessFailOnce = true;
  let latest6 = { channels: legacyStage4.channels, settings: sparse4 };
  const hook6 = createPreExtendedLayoutBackupHook({
    ...fsp,
    access: async (...args) => {
      if (accessFailOnce) {
        accessFailOnce = false;
        throw Object.assign(new Error('access EIO'), { code: 'EIO' });
      }
      return fsp.access(...args);
    },
  });
  const persistence6 = new StatePersistence({
    getFilePath: () => stateFile6,
    getLatestState: () => latest6,
    getWindowBounds: () => undefined,
    retryDelayMs: 60_000,
    beforeOverwrite: hook6,
  });
  t.after(() => persistence6.pauseRetries());
  assert.equal(await persistence6.saveLatest(), false);
  assert.equal(await fsp.readFile(backupFile6, 'utf-8'), sentinelBackup);
  assert.equal(await persistence6.saveLatest(), true);
  assert.equal(await fsp.readFile(backupFile6, 'utf-8'), sentinelBackup);
});

test('R-06 持续失败回归：首次迁移备份持续失败时绝不覆盖原四窗格文件，重试多次后原文件逐字节不变，恢复后补写完整备份', async (t) => {
  const fourSlot = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: '2x2',
      stageDockCount: 3,
      stageDockOrder: undefined,
      panes: makeSixSlotSettings().panes.slice(0, 4),
    }),
  };
  const sixSlot = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings(),
  };

  // Case 1: Persistent EACCES on backup rename (manual retries + flushForQuit + recovery)
  const dir1 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak-persist-rename-'));
  t.after(() => fsp.rm(dir1, { recursive: true, force: true }));
  const stateFile1 = path.join(dir1, 'livehub-state.json');
  const backupFile1 = path.join(dir1, 'livehub-state.pre-extended-layout.bak.json');
  const originalRaw1 = `${JSON.stringify(fourSlot, null, 2)}\n`;
  await fsp.writeFile(stateFile1, originalRaw1, 'utf-8');
  const originalBytes1 = await fsp.readFile(stateFile1);

  let failRename = true;
  let renameAttempts = 0;
  const hook1 = createPreExtendedLayoutBackupHook({
    ...fsp,
    rename: async (from, to) => {
      renameAttempts += 1;
      if (failRename) {
        throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
      }
      return fsp.rename(from, to);
    },
  });
  const persistence1 = new StatePersistence({
    getFilePath: () => stateFile1,
    getLatestState: () => sixSlot,
    getWindowBounds: () => undefined,
    retryDelayMs: 60_000,
    beforeOverwrite: hook1,
  });
  t.after(() => persistence1.pauseRetries());

  // Repeated explicit saves beyond any previous transient retry threshold must all fail closed
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(await persistence1.saveLatest(), false, `第 ${i} 次保存应因备份 rename EACCES 而中止`);
    assert.equal(persistence1.hasFailed, true);
    assert.equal(fs.existsSync(backupFile1), false);
    assert.deepEqual(await fsp.readFile(stateFile1), originalBytes1);
  }
  assert.equal(renameAttempts, 5);

  // Quit flush must also fail closed without overwriting original 4-slot file
  assert.equal(await persistence1.flushForQuit(2000), 'failed');
  assert.equal(renameAttempts, 6);
  assert.equal(fs.existsSync(backupFile1), false);
  assert.deepEqual(await fsp.readFile(stateFile1), originalBytes1);

  // Once EACCES clears, next save writes exact byte-for-byte backup before committing 6-slot state
  failRename = false;
  assert.equal(await persistence1.saveLatest(), true);
  assert.equal(persistence1.hasFailed, false);
  assert.equal(fs.existsSync(backupFile1), true);
  assert.deepEqual(await fsp.readFile(backupFile1), originalBytes1);
  assert.equal(JSON.parse(await fsp.readFile(stateFile1, 'utf-8')).settings.panes.length, 6);

  // Case 2: Persistent EACCES on backup writeFile, state readFile, and backup access must all fail closed
  for (const fault of ['writeFile', 'readFile', 'access']) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-bak-persist-${fault}-`));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, originalRaw1, 'utf-8');
    const originalBytes = await fsp.readFile(stateFile);

    const fileOps = {
      ...fsp,
      [fault]: async () => {
        throw Object.assign(new Error(`EACCES on ${fault}`), { code: 'EACCES' });
      },
    };
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlot,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook(fileOps),
    });
    try {
      for (let i = 1; i <= 4; i += 1) {
        assert.equal(await persistence.saveLatest(), false, `${fault} 持续 EACCES 第 ${i} 次应失败`);
        assert.equal(fs.existsSync(backupFile), false);
        assert.deepEqual(await fsp.readFile(stateFile), originalBytes);
      }
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // Case 2b: Persistent readFile EACCES specifically on an existing backup file must fail closed and keep both files untouched
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak-persist-bakread-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, originalRaw1, 'utf-8');
    await fsp.writeFile(backupFile, originalRaw1, 'utf-8');
    const originalBytes = await fsp.readFile(stateFile);
    const originalBackupBytes = await fsp.readFile(backupFile);

    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlot,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        readFile: async (target, ...rest) => {
          if (String(target) === backupFile) {
            throw Object.assign(new Error('EACCES reading backupFile'), { code: 'EACCES' });
          }
          return fsp.readFile(target, ...rest);
        },
      }),
    });
    try {
      for (let i = 1; i <= 4; i += 1) {
        assert.equal(await persistence.saveLatest(), false);
        assert.deepEqual(await fsp.readFile(stateFile), originalBytes);
        assert.deepEqual(await fsp.readFile(backupFile), originalBackupBytes);
      }
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // Case 3: Scheduled auto-retry loop under persistent rename EACCES never falls through to overwrite
  const dir3 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-bak-persist-timer-'));
  t.after(() => fsp.rm(dir3, { recursive: true, force: true }));
  const stateFile3 = path.join(dir3, 'livehub-state.json');
  const backupFile3 = path.join(dir3, 'livehub-state.pre-extended-layout.bak.json');
  await fsp.writeFile(stateFile3, originalRaw1, 'utf-8');
  const originalBytes3 = await fsp.readFile(stateFile3);
  let timerRenameAttempts = 0;
  let resolveEnoughRetries;
  const enoughRetries = new Promise((resolve) => {
    resolveEnoughRetries = resolve;
  });
  const persistence3 = new StatePersistence({
    getFilePath: () => stateFile3,
    getLatestState: () => sixSlot,
    getWindowBounds: () => undefined,
    retryDelayMs: 5,
    beforeOverwrite: createPreExtendedLayoutBackupHook({
      ...fsp,
      rename: async () => {
        timerRenameAttempts += 1;
        if (timerRenameAttempts >= 4) resolveEnoughRetries();
        throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
      },
    }),
  });
  let retryWaitTimer;
  try {
    assert.equal(await persistence3.saveLatest(), false);
    await Promise.race([
      enoughRetries,
      new Promise((_, reject) => {
        retryWaitTimer = setTimeout(() => reject(new Error('定时自动重试未在限定时间内触发')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(retryWaitTimer);
    persistence3.pauseRetries();
    await persistence3.waitForIdle();
  }
  assert.ok(timerRenameAttempts >= 4);
  assert.equal(persistence3.hasFailed, true);
  assert.equal(fs.existsSync(backupFile3), false);
  assert.deepEqual(await fsp.readFile(stateFile3), originalBytes3);
});

test('R-06 审计加固回归：覆盖全部旧版六种布局(R-01)、首次扩展回切四槽(F-01)、无效/不可解码备份(F-02/R-04)、已迁移不阻断(F-03)、扩展分组与四槽来源(F-04/R-02)、导播台跨版本残留(F-05/R-03)、退出放弃竞态(F-06)、失联备份重建(R-06)、宽松四槽来源(R-07)、字节保真/异常JSON(F-08)及同引用恢复(F-09)', async (t) => {
  const fourSlot2x2 = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: '2x2',
      stageDockCount: 3,
      stageDockOrder: undefined,
      panes: makeSixSlotSettings().panes.slice(0, 4),
    }),
  };
  const fourSlotCustom = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: 'custom',
      customLayout: createCustomTemplateTree('top-1-bottom-2', [0, 1, 2]),
      stageDockCount: 3,
      stageDockOrder: undefined,
      panes: makeSixSlotSettings().panes.slice(0, 4),
    }),
  };
  const fiveSlotCustom = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings({
      layout: 'custom',
      customLayout: createCustomTemplateTree('grid-2x2', [0, 1, 2, 4]),
      stageDockCount: 3,
      stageDockOrder: undefined,
      panes: makeSixSlotSettings().panes.slice(0, 5),
    }),
  };
  const sixSlotStage = {
    channels: [ch('c-0', '200', 'A')],
    settings: makeSixSlotSettings(),
  };

  // R-01: All 6 v0.1.24/origin/main legacy layouts (including 1+2) must be protected on disk AND accepted as valid backups
  for (const legacyLayout of ['1x1', '1x2', '2x1', '1+2', '2x2', 'stage']) {
    const legacyState = {
      channels: [ch('c-0', '200', 'A')],
      settings: makeSixSlotSettings({
        layout: legacyLayout,
        stageDockCount: 3,
        stageDockOrder: undefined,
        panes: makeSixSlotSettings().panes.slice(0, 4),
      }),
    };

    // Part A: On-disk legacy layout must block under EACCES and create byte-for-byte backup once recovered
    const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-r01-src-${legacyLayout.replace('+', 'p')}-`));
    t.after(() => fsp.rm(dirA, { recursive: true, force: true }));
    const stateFileA = path.join(dirA, 'livehub-state.json');
    const backupFileA = path.join(dirA, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFileA, JSON.stringify(legacyState, null, 2), 'utf-8');
    const origBytesA = await fsp.readFile(stateFileA);
    let blockRenameA = true;
    let renameCallsA = 0;
    const persistenceA = new StatePersistence({
      getFilePath: () => stateFileA,
      getLatestState: () => fiveSlotCustom,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        rename: async (from, to) => {
          renameCallsA += 1;
          if (blockRenameA) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fsp.rename(from, to);
        },
      }),
    });
    try {
      assert.equal(await persistenceA.saveLatest(), false, `旧版 ${legacyLayout} 在备份 EACCES 时必须阻断覆盖`);
      assert.equal(renameCallsA, 1);
      assert.equal(fs.existsSync(backupFileA), false);
      assert.deepEqual(await fsp.readFile(stateFileA), origBytesA);

      blockRenameA = false;
      assert.equal(await persistenceA.saveLatest(), true);
      assert.deepEqual(await fsp.readFile(backupFileA), origBytesA);
      assert.equal(JSON.parse(await fsp.readFile(stateFileA, 'utf-8')).settings.panes.length, 5);
    } finally {
      persistenceA.pauseRetries();
      await persistenceA.waitForIdle();
    }

    // Part B: Pre-existing valid backup of any of the 6 legacy layouts must be accepted without overwriting the backup
    const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-r01-bak-${legacyLayout.replace('+', 'p')}-`));
    t.after(() => fsp.rm(dirB, { recursive: true, force: true }));
    const stateFileB = path.join(dirB, 'livehub-state.json');
    const backupFileB = path.join(dirB, 'livehub-state.pre-extended-layout.bak.json');
    const backupPayloadB = JSON.stringify({ ...legacyState, sentinel: `bak-${legacyLayout}` }, null, 2);
    await fsp.writeFile(stateFileB, JSON.stringify(fourSlot2x2, null, 2), 'utf-8');
    await fsp.writeFile(backupFileB, backupPayloadB, 'utf-8');
    const persistenceB = new StatePersistence({
      getFilePath: () => stateFileB,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook(),
    });
    try {
      assert.equal(await persistenceB.saveLatest(), true, `已有合法 ${legacyLayout} 备份应放行首次迁移`);
      assert.equal(await fsp.readFile(backupFileB, 'utf-8'), backupPayloadB);
      assert.equal(JSON.parse(await fsp.readFile(stateFileB, 'utf-8')).settings.panes.length, 6);
    } finally {
      persistenceB.pauseRetries();
      await persistenceB.waitForIdle();
    }
  }

  // F-01: Fresh install saves 4-slot custom twice -> switches to 2x2 -> expands to 6-slot stage; plus direct 2x2 -> 4-slot custom
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-f01-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    let latest = fourSlotCustom;
    let blockRename = true;
    let backupRenameCalls = 0;
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => latest,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        rename: async (from, to) => {
          backupRenameCalls += 1;
          if (blockRename) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fsp.rename(from, to);
        },
      }),
    });
    try {
      assert.equal(await persistence.saveLatest(), true);
      latest = { ...fourSlotCustom, settings: { ...fourSlotCustom.settings, globalMuted: true } };
      assert.equal(await persistence.saveLatest(), true);
      assert.equal(fs.existsSync(backupFile), false);

      latest = fourSlot2x2;
      assert.equal(await persistence.saveLatest(), true);
      const fourSlotDiskBytes = await fsp.readFile(stateFile);

      // Direct 4-slot 2x2 -> 4-slot custom must also trigger backup protection
      latest = fourSlotCustom;
      assert.equal(await persistence.saveLatest(), false);
      assert.equal(backupRenameCalls, 1);
      assert.deepEqual(await fsp.readFile(stateFile), fourSlotDiskBytes);

      latest = sixSlotStage;
      assert.equal(await persistence.saveLatest(), false);
      assert.equal(backupRenameCalls, 2);
      assert.equal(fs.existsSync(backupFile), false);
      assert.deepEqual(await fsp.readFile(stateFile), fourSlotDiskBytes);

      blockRename = false;
      assert.equal(await persistence.saveLatest(), true);
      assert.equal(fs.existsSync(backupFile), true);
      assert.deepEqual(await fsp.readFile(backupFile), fourSlotDiskBytes);
      assert.equal(JSON.parse(await fsp.readFile(stateFile, 'utf-8')).settings.panes.length, 6);
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // F-02 & R-04: Invalid/unbootable pre-existing backup files must block overwrite and keep both files intact
  for (const [label, invalidBackupContent] of [
    ['empty', ''],
    ['corrupt', '{'],
    ['null', 'null'],
    ['six-slot', JSON.stringify(sixSlotStage)],
    ['custom-4-slot', JSON.stringify(fourSlotCustom)],
    ['null-channel', JSON.stringify({ channels: [null], settings: { layout: '2x2', panes: [{}, {}, {}, {}] } })],
    ['empty-channel', JSON.stringify({ channels: [{}], settings: { layout: '2x2', panes: [{}, {}, {}, {}] } })],
  ]) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-f02-${label}-`));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, JSON.stringify(fourSlot2x2, null, 2), 'utf-8');
    await fsp.writeFile(backupFile, invalidBackupContent, 'utf-8');
    const stateBytes = await fsp.readFile(stateFile);
    const backupBytes = await fsp.readFile(backupFile);

    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook(),
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        assert.equal(await persistence.saveLatest(), false, `无效备份(${label})应阻止覆盖原四窗格文件`);
        assert.deepEqual(await fsp.readFile(stateFile), stateBytes);
        assert.deepEqual(await fsp.readFile(backupFile), backupBytes);
      }
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // F-03: Already-migrated 6-slot state file is NOT blocked when backup path persistently fails with EPERM
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-f03-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, JSON.stringify(sixSlotStage, null, 2), 'utf-8');
    await fsp.writeFile(backupFile, JSON.stringify(fourSlot2x2, null, 2), 'utf-8');

    const updatedSixSlot = {
      ...sixSlotStage,
      settings: { ...sixSlotStage.settings, globalMuted: true },
    };
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => updatedSixSlot,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        access: async () => {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        },
      }),
    });
    try {
      assert.equal(await persistence.saveLatest(), true);
      assert.equal(persistence.hasFailed, false);
      assert.equal(JSON.parse(await fsp.readFile(stateFile, 'utf-8')).settings.globalMuted, true);
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // F-04 & R-02: Extended layoutPresets (custom preset and 5-slot stage preset) block under EACCES, recover cleanly,
  // AND an existing 4-slot file already containing an extended preset is STILL protected before expanding to 5-slot
  {
    const makePresetSlot = (roomId) => ({
      channelId: 'c-0',
      platform: 'huya',
      roomId,
      url: buildCanonicalUrl('huya', roomId),
      title: `R-${roomId}`,
      mode: 'pure',
      muted: false,
      volume: 1,
      fitMode: 'contain',
    });
    const customPreset = {
      id: 'preset-1',
      name: '自定义分组',
      version: 1,
      layout: 'custom',
      customLayout: createCustomTemplateTree('top-1-bottom-2', [0, 1, 2]),
      splitRatios: { col: 50, row: 50 },
      soloSlotIndex: null,
      slots: [makePresetSlot('200'), null, null],
      createdAt: 1,
      updatedAt: 2,
    };
    const fiveSlotStagePreset = {
      id: 'preset-stage-5',
      name: '五槽导播分组',
      version: 1,
      layout: 'stage',
      stageDockCount: 4,
      stageMainSlotIndex: 0,
      stageDockOrder: [1, 2, 3, 4],
      splitRatios: { col: 50, row: 74 },
      soloSlotIndex: null,
      slots: [makePresetSlot('200'), makePresetSlot('201'), makePresetSlot('202'), makePresetSlot('203'), makePresetSlot('204')],
      createdAt: 1,
      updatedAt: 2,
    };

    for (const [label, extPreset] of [['custom', customPreset], ['stage-5', fiveSlotStagePreset]]) {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-f04-${label}-`));
      t.after(() => fsp.rm(dir, { recursive: true, force: true }));
      const stateFile = path.join(dir, 'livehub-state.json');
      const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
      await fsp.writeFile(stateFile, JSON.stringify(fourSlot2x2, null, 2), 'utf-8');
      const originalBytes = await fsp.readFile(stateFile);

      const twoByTwoWithExtPreset = {
        ...fourSlot2x2,
        settings: { ...fourSlot2x2.settings, layoutPresets: [extPreset] },
      };
      let failRename = true;
      const persistence = new StatePersistence({
        getFilePath: () => stateFile,
        getLatestState: () => twoByTwoWithExtPreset,
        getWindowBounds: () => undefined,
        retryDelayMs: 60_000,
        beforeOverwrite: createPreExtendedLayoutBackupHook({
          ...fsp,
          rename: async (from, to) => {
            if (failRename) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            return fsp.rename(from, to);
          },
        }),
      });
      try {
        for (let i = 0; i < 3; i += 1) {
          assert.equal(await persistence.saveLatest(), false, `扩展分组(${label})在 EACCES 时应阻断`);
          assert.equal(fs.existsSync(backupFile), false);
          assert.deepEqual(await fsp.readFile(stateFile), originalBytes);
        }
        failRename = false;
        assert.equal(await persistence.saveLatest(), true);
        assert.deepEqual(await fsp.readFile(backupFile), originalBytes);
        assert.equal(JSON.parse(await fsp.readFile(stateFile, 'utf-8')).settings.layoutPresets[0].id, extPreset.id);
      } finally {
        persistence.pauseRetries();
        await persistence.waitForIdle();
      }
    }

    // R-02: Existing 4-slot 2x2 file carrying an extended preset (no backup yet) must STILL be backed up before 5-slot write
    const dirR02 = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-r02-'));
    t.after(() => fsp.rm(dirR02, { recursive: true, force: true }));
    const stateFileR02 = path.join(dirR02, 'livehub-state.json');
    const backupFileR02 = path.join(dirR02, 'livehub-state.pre-extended-layout.bak.json');
    const fourSlotWithCustomPreset = {
      ...fourSlot2x2,
      settings: { ...fourSlot2x2.settings, layoutPresets: [customPreset] },
    };
    await fsp.writeFile(stateFileR02, JSON.stringify(fourSlotWithCustomPreset, null, 2), 'utf-8');
    const origR02Bytes = await fsp.readFile(stateFileR02);
    let failR02 = true;
    const persistenceR02 = new StatePersistence({
      getFilePath: () => stateFileR02,
      getLatestState: () => fiveSlotCustom,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        rename: async (from, to) => {
          if (failR02) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fsp.rename(from, to);
        },
      }),
    });
    try {
      assert.equal(await persistenceR02.saveLatest(), false);
      assert.equal(fs.existsSync(backupFileR02), false);
      assert.deepEqual(await fsp.readFile(stateFileR02), origR02Bytes);

      failR02 = false;
      assert.equal(await persistenceR02.saveLatest(), true);
      assert.deepEqual(await fsp.readFile(backupFileR02), origR02Bytes);
      assert.equal(JSON.parse(await fsp.readFile(stateFileR02, 'utf-8')).settings.panes.length, 5);
    } finally {
      persistenceR02.pauseRetries();
      await persistenceR02.waitForIdle();
    }
  }

  // F-05 & R-03: Downgraded v0.1.24 4-slot files (fixed 2x2 or stage) retaining cross-version stageDockOrder are still backed up
  for (const [label, downgradedSettings] of [
    ['2x2-leftover-sparse', { ...fourSlot2x2.settings, layout: '2x2', stageDockOrder: [2, 3] }],
    ['stage-leftover-main3-dock12', { ...fourSlot2x2.settings, layout: 'stage', stageDockCount: 3, stageMainSlotIndex: 3, stageDockOrder: [1, 2] }],
    ['stage-leftover-6dock-order', { ...fourSlot2x2.settings, layout: 'stage', stageDockCount: 3, stageMainSlotIndex: 0, stageDockOrder: [1, 2, 3, 4, 5] }],
  ]) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-r03-${label}-`));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, JSON.stringify({ channels: fourSlot2x2.channels, settings: downgradedSettings }, null, 2), 'utf-8');
    const originalBytes = await fsp.readFile(stateFile);

    let failRename = true;
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        rename: async (from, to) => {
          if (failRename) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fsp.rename(from, to);
        },
      }),
    });
    try {
      assert.equal(await persistence.saveLatest(), false, `跨版本残留(${label})在备份 EACCES 时应阻断覆盖`);
      assert.deepEqual(await fsp.readFile(stateFile), originalBytes);

      failRename = false;
      assert.equal(await persistence.saveLatest(), true);
      assert.equal(fs.existsSync(backupFile), true);
      assert.deepEqual(await fsp.readFile(backupFile), originalBytes);
      assert.equal(JSON.parse(await fsp.readFile(stateFile, 'utf-8')).settings.panes.length, 6);
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // F-06: Deterministic two-promise barrier ensures quit timeout occurs INSIDE backup rename and abandoning skips main commit
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-f06-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    await fsp.writeFile(stateFile, JSON.stringify(fourSlot2x2, null, 2), 'utf-8');
    const originalBytes = await fsp.readFile(stateFile);

    let markEnteredRename;
    const enteredRename = new Promise((resolve) => {
      markEnteredRename = resolve;
    });
    let releaseRename;
    const renameBlocked = new Promise((resolve) => {
      releaseRename = resolve;
    });
    let backupRenameCalls = 0;
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        rename: async (from, to) => {
          backupRenameCalls += 1;
          markEnteredRename();
          await renameBlocked;
          return fsp.rename(from, to);
        },
      }),
    });
    persistence.pauseRetries();
    const reasons = [];
    let enterTimer;
    try {
      const quitPromise = finishStateSaveForQuit(
        persistence,
        () => undefined,
        async (reason) => {
          reasons.push(reason);
          return false; // User chooses "放弃改动并退出"
        },
        100
      );
      await Promise.race([
        enteredRename,
        new Promise((_, reject) => {
          enterTimer = setTimeout(() => reject(new Error('测试未进入备份 rename 阻塞点')), 2000);
        }),
      ]);
      await quitPromise;
      assert.equal(backupRenameCalls, 1);
      assert.deepEqual(reasons, ['timeout']);
    } finally {
      clearTimeout(enterTimer);
      releaseRename();
      await persistence.waitForIdle();
    }
    // Main state file must still be untouched 4-slot bytes after user abandoned pending save
    assert.deepEqual(await fsp.readFile(stateFile), originalBytes);
  }

  // R-06: If main rename fails after backup succeeded and external cleanup removes backup, retry re-creates backup before commit
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-r06-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, JSON.stringify(fourSlot2x2, null, 2), 'utf-8');
    const originalBytes = await fsp.readFile(stateFile);

    let failMainRenameOnce = true;
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook(),
      files: {
        ...fsp,
        rename: async (from, to) => {
          if (failMainRenameOnce) {
            failMainRenameOnce = false;
            throw Object.assign(new Error('main rename EIO'), { code: 'EIO' });
          }
          return fsp.rename(from, to);
        },
      },
    });
    try {
      assert.equal(await persistence.saveLatest(), false);
      assert.equal(fs.existsSync(backupFile), true);
      assert.deepEqual(await fsp.readFile(stateFile), originalBytes);

      // External tool removes backup before main save retries
      await fsp.rm(backupFile);
      assert.equal(fs.existsSync(backupFile), false);

      assert.equal(await persistence.saveLatest(), true);
      assert.equal(fs.existsSync(backupFile), true);
      assert.deepEqual(await fsp.readFile(backupFile), originalBytes);
      assert.equal(JSON.parse(await fsp.readFile(stateFile, 'utf-8')).settings.panes.length, 6);
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // R-07: On-disk 4-slot file with a null pane entry or unknown non-custom layout string is still backed up
  for (const [label, quirkySettings] of [
    ['null-pane', { ...fourSlot2x2.settings, panes: [fourSlot2x2.settings.panes[0], null, fourSlot2x2.settings.panes[2], fourSlot2x2.settings.panes[3]] }],
    ['unknown-layout', { ...fourSlot2x2.settings, layout: 'legacy-unknown' }],
  ]) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-r07-${label}-`));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    await fsp.writeFile(stateFile, JSON.stringify({ channels: fourSlot2x2.channels, settings: quirkySettings }, null, 2), 'utf-8');
    const originalBytes = await fsp.readFile(stateFile);
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook(),
    });
    try {
      assert.equal(await persistence.saveLatest(), true);
      assert.deepEqual(await fsp.readFile(backupFile), originalBytes);
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }

  // F-08: Raw Buffer backup preserves invalid UTF-8 bytes byte-for-byte, and mid-session BOM/truncated JSON fails closed
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-f08-raw-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    const backupFile = path.join(dir, 'livehub-state.pre-extended-layout.bak.json');
    const marker = 'RAW_BYTE_MARKER';
    const jsonBuf = Buffer.from(
      JSON.stringify({
        ...fourSlot2x2,
        settings: {
          ...fourSlot2x2.settings,
          panes: fourSlot2x2.settings.panes.map((p, idx) => (idx === 0 ? { ...p, title: marker } : p)),
        },
      }),
      'utf-8'
    );
    const idx = jsonBuf.indexOf(marker);
    assert.ok(idx !== -1);
    jsonBuf[idx] = 0x80; // Raw invalid UTF-8 byte inside title string
    await fsp.writeFile(stateFile, jsonBuf);

    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => sixSlotStage,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook(),
    });
    try {
      assert.equal(await persistence.saveLatest(), true);
      assert.deepEqual(await fsp.readFile(backupFile), jsonBuf);
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }

    // Mid-session BOM or truncated JSON must fail closed (both with and without a pre-existing valid backup)
    for (const [label, badPayload] of [
      ['bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(fourSlot2x2), 'utf-8')])],
      ['truncated', Buffer.from('{"settings":{"panes":[', 'utf-8')],
    ]) {
      for (const withExistingBackup of [false, true]) {
        const badDir = await fsp.mkdtemp(path.join(os.tmpdir(), `yourown-live-audit-f08-${label}-${withExistingBackup ? 'bak' : 'nobak'}-`));
        t.after(() => fsp.rm(badDir, { recursive: true, force: true }));
        const badStateFile = path.join(badDir, 'livehub-state.json');
        const badBackupFile = path.join(badDir, 'livehub-state.pre-extended-layout.bak.json');
        const validBackupRaw = JSON.stringify(fourSlot2x2, null, 2);
        await fsp.writeFile(badStateFile, badPayload);
        if (withExistingBackup) {
          await fsp.writeFile(badBackupFile, validBackupRaw, 'utf-8');
        }
        const badPersistence = new StatePersistence({
          getFilePath: () => badStateFile,
          getLatestState: () => sixSlotStage,
          getWindowBounds: () => undefined,
          retryDelayMs: 60_000,
          beforeOverwrite: createPreExtendedLayoutBackupHook(),
        });
        try {
          assert.equal(await badPersistence.saveLatest(), false, `运行期 ${label} 文件应阻断覆盖`);
          if (withExistingBackup) {
            assert.equal(await fsp.readFile(badBackupFile, 'utf-8'), validBackupRaw);
          } else {
            assert.equal(fs.existsSync(badBackupFile), false);
          }
          assert.deepEqual(await fsp.readFile(badStateFile), badPayload);
        } finally {
          badPersistence.pauseRetries();
          await badPersistence.waitForIdle();
        }
      }
    }
  }

  // F-09: Reverting to the exact previously flushed object reference clears failed status instead of sticking forever
  {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-audit-f09-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, 'livehub-state.json');
    let latest = fourSlot2x2;
    const persistence = new StatePersistence({
      getFilePath: () => stateFile,
      getLatestState: () => latest,
      getWindowBounds: () => undefined,
      retryDelayMs: 60_000,
      beforeOverwrite: createPreExtendedLayoutBackupHook({
        ...fsp,
        rename: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      }),
    });
    try {
      assert.equal(await persistence.saveLatest(), true);
      assert.equal(persistence.hasFailed, false);

      latest = sixSlotStage;
      assert.equal(await persistence.saveLatest(), false);
      assert.equal(persistence.hasFailed, true);

      // Revert to exact same object reference A
      latest = fourSlot2x2;
      assert.equal(await persistence.saveLatest(), true);
      assert.equal(persistence.hasFailed, false);
      assert.equal(await persistence.flushForQuit(2000), 'saved');
    } finally {
      persistence.pauseRetries();
      await persistence.waitForIdle();
    }
  }
});

test('R-02 & R-18: SplitGrid 不清空固定分屏/导播台内联轨道样式，且自定义分隔条拖动耐受 resize 并支持 Escape 取消', () => {
  const states = [];
  const refs = [];
  const effects = [];
  let hookIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let rerenderCount = 0;

  const stubReact = {
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const setState = (next) => {
        states[i] = typeof next === 'function' ? next(states[i]) : next;
        rerenderCount += 1;
      };
      return [states[i], setState];
    },
    useRef: (init) => {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useLayoutEffect: () => {},
    useEffect: (fn, deps) => {
      const i = effectIdx++;
      effects[i] = { fn, deps, prev: effects[i] };
    },
  };

  const listeners = new Map();
  const prevWindow = globalThis.window;
  const prevCss = globalThis.CSS;
  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.window = {
    addEventListener: (type, fn) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: (type, fn) => {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((x) => x !== fn));
    },
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };

  try {
    const { SplitGrid } = loadTsxModule('renderer/components/SplitGrid.tsx', {
      react: stubReact,
      './LivePane': { LivePane: () => null },
      './StageStatusCard': { StageStatusCard: () => null },
    });

    const fakeGridStyle = { gridTemplateColumns: '64fr 36fr', gridTemplateRows: '70fr 30fr' };
    const fakeLeafEls = new Map();
    const fakeGrid = {
      style: fakeGridStyle,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }),
      querySelector: (sel) => {
        if (!fakeLeafEls.has(sel)) fakeLeafEls.set(sel, { style: {} });
        return fakeLeafEls.get(sel);
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    let committed = null;
    const render = (settingsOverride) => {
      hookIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      const tree = SplitGrid({
        settings: settingsOverride,
        channels: [],
        stageMainSlotIndex: 0,
        stageDockOrder: [1, 2, 3, 4],
        onPromoteStageMain: () => {},
        bossHidden: false,
        windowHidden: false,
        authStatus: { huya: { loggedIn: true } },
        reloadEpochs: { huya: 0, douyu: 0, bilibili: 0, douyin: 0, xiaohongshu: 0 },
        slotReloadTicks: {},
        volumeSyncSeqs: {},
        channelOptions: [],
        activeSlotIndex: 0,
        maximizedSlotIndex: null,
        fullscreenSlotIndex: null,
        miniSlotIndex: null,
        miniAlwaysOnTop: false,
        miniAudioOverride: null,
        onEnterMiniMode: () => {},
        onExitMiniMode: () => {},
        onToggleMiniAlwaysOnTop: () => {},
        onSwitchMiniSlot: () => {},
        onMiniToggleMute: () => {},
        onMiniChangeVolume: () => {},
        webviewPreloadPath: '',
        onSelectPane: () => {},
        onToggleMaximize: () => {},
        onToggleFullscreen: () => {},
        onWebviewHtmlFullscreenChange: () => {},
        onDetectedCategory: () => {},
        onBookmarkFromPane: async () => ({ ok: true }),
        getPaneNavigationGeneration: () => 0,
        onChangeSplitRatios: () => {},
        onUpdateCustomSplitRatio: (splitId, ratio) => {
          committed = { splitId, ratio };
        },
        onLoadUrlInPane: () => {},
        onLoadChannelInPane: () => {},
        onSelectChannelId: () => {},
        onToggleMute: () => {},
        onToggleSolo: () => {},
        onToggleMode: () => {},
        onUpdateTitle: () => {},
        onUpdatePanePrefs: () => {},
        onChangeRoomPlaybackDelay: () => {},
        onClearPane: () => {},
        onSwapPanes: () => {},
        onLoginPlatform: () => {},
        onChangeDanmakuArea: () => {},
        onChangeDanmakuOpacity: () => {},
        onChangeDanmakuFontSize: () => {},
        onChangeDanmakuSpeed: () => {},
        onChangeDanmakuMode: () => {},
        onChangeDanmakuBlockKeywords: () => {},
        onChangeDanmakuShowSuperChat: () => {},
      });
      // Attach fakeGrid to gridRef (index 1: stageRef=0, gridRef=1)
      refs[1].current = fakeGrid;
      for (const eff of effects) {
        if (!eff) continue;
        const prev = eff.prev;
        const depsChanged =
          !prev ||
          !eff.deps ||
          !prev.deps ||
          eff.deps.length !== prev.deps.length ||
          eff.deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
        if (depsChanged) {
          prev?.cleanup?.();
          eff.cleanup = eff.fn();
        } else {
          eff.cleanup = prev?.cleanup;
        }
      }
      return tree;
    };

    // R-02: Stage layout keeps repeat(4, minmax(210px, 1fr)) and effects NEVER clear grid.style
    const stageSettings = makeSixSlotSettings({ layout: 'stage', stageDockCount: 4, stageDockOrder: [1, 2, 3, 4], splitRatios: { col: 50, row: 70 } });
    const stageTree = render(stageSettings);
    const gridEl = collectNodes(stageTree, (n) => n.type === 'div' && String(n.props?.className || '').includes('split-grid'))[0];
    assert.equal(gridEl.props.style.gridTemplateColumns, 'repeat(4, minmax(210px, 1fr))');
    assert.equal(gridEl.props.style.gridTemplateRows, '70fr 30fr');
    assert.equal(fakeGridStyle.gridTemplateColumns, '64fr 36fr');
    assert.equal(fakeGridStyle.gridTemplateRows, '70fr 30fr');

    // R-18: Custom divider drag survives mid-drag containerSize update and commits on mouseup
    const customTree = createCustomTemplateTree('cols-3', [0, 1, 2]);
    const customSettings = makeSixSlotSettings({ layout: 'custom', customLayout: customTree });
    // Seed containerSize state (state index 3: draggingAxis=0, customDividerDrag=1, stageTrackInset=2, containerSize=3)
    states[3] = { width: 1000, height: 600 };
    const renderedCustom = render(customSettings);
    const firstDiv = collectNodes(renderedCustom, (n) => String(n.props?.className || '').includes('split-divider-custom'))[0];
    assert.ok(firstDiv, '应渲染自定义分隔条');
    firstDiv.props.onMouseDown({ preventDefault: () => {} });
    render(customSettings);
    // Simulate mousemove
    for (const fn of listeners.get('mousemove') ?? []) fn({ clientX: 460, clientY: 300 });
    // Simulate ResizeObserver changing containerSize mid-drag!
    states[3] = { width: 1200, height: 600 };
    render(customSettings);
    // Mouseup must still commit instead of losing dirty flag!
    for (const fn of [...(listeners.get('mouseup') ?? [])]) fn({});
    assert.ok(committed, 'resize 中途不应丢失自定义分隔条拖动提交');
    assert.equal(committed.splitId, customTree.id);
    assert.ok(committed.ratio > 0.35 && committed.ratio < 0.65);

    // Escape cancels drag without committing
    committed = null;
    firstDiv.props.onMouseDown({ preventDefault: () => {} });
    render(customSettings);
    for (const fn of listeners.get('mousemove') ?? []) fn({ clientX: 520, clientY: 300 });
    for (const fn of [...(listeners.get('keydown') ?? [])]) fn({ key: 'Escape' });
    assert.equal(committed, null);
    assert.ok(rerenderCount > 0);
  } finally {
    globalThis.window = prevWindow;
    globalThis.CSS = prevCss;
  }
});

test('R-13: CastServer 遥控状态与 CastModal 按桌面视觉顺序映射画面编号并标注隐藏槽', () => {
  const custom = makeSixSlotSettings({
    layout: 'custom',
    customLayout: createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]),
  });
  // Make slot 2 empty hidden, slot 0 occupied hidden, slot 4 empty hidden cast target
  custom.panes[2] = { ...custom.panes[2], url: null, channelId: null, platform: null };
  custom.panes[4] = { ...custom.panes[4], url: null, channelId: null, platform: null };
  const server = new CastServer({
    getPersistedState: () => ({ channels: [], settings: custom }),
    resolveDirectStream: async () => ({ ok: false }),
    danmakuManager: {
      setCastCallbacks: () => {},
      setCastExtraForwarder: () => {},
      subscribe: () => {},
      unsubscribe: () => {},
    },
    onRemoteCommand: () => ({ ok: true }),
  });
  server.targetSlotIndex = 4;
  const msg = server.buildRemoteStateMessage();
  // Visible slots first in exact visual order [5, 1, 3], then hidden occupied slot 0 and hidden cast target slot 4
  assert.deepEqual(
    msg.panes.map((p) => ({ slotIndex: p.slotIndex, visualIndex: p.visualIndex, isVisible: p.isVisible })),
    [
      { slotIndex: 5, visualIndex: 0, isVisible: true },
      { slotIndex: 1, visualIndex: 1, isVisible: true },
      { slotIndex: 3, visualIndex: 2, isVisible: true },
      { slotIndex: 0, visualIndex: null, isVisible: false },
      { slotIndex: 4, visualIndex: null, isVisible: false },
    ]
  );

  // Render real CastModal and verify button text -> physical slotIndex binding
  const prevWin = globalThis.window;
  globalThis.window = { livehub: { platform: 'darwin' } };
  try {
    const stubReact = {
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useRef: (init) => ({ current: init }),
      useMemo: (fn) => fn(),
      useEffect: () => {},
    };
    const { CastModal } = loadTsxModule('renderer/components/CastModal.tsx', { react: stubReact });
    const picked = [];
    const tree = CastModal({
      status: {
        enabled: true,
        listening: true,
        port: 19527,
        actualPort: 19527,
        bindAddress: '127.0.0.1',
        interfaces: [],
        targetSlotIndex: 4,
        tvDanmakuScale: 1.45,
        localSuspendOnPlaying: true,
        localSuspendActive: false,
        pairedDevices: [],
        pendingPairings: [],
        tvUrl: 'http://127.0.0.1:19527/tv.html',
        remotePairingUrl: null,
        padPairingUrl: null,
        activeTvDevice: null,
      },
      panes: custom.panes,
      visualSlotOrder: [5, 1, 3],
      onClose: () => {},
      onUpdateConfig: async (patch) => {
        picked.push(patch);
      },
      onRefreshRemoteQr: async () => {},
      onRespondPairing: async () => {},
      onRevokeDevice: async () => {},
      onStopAll: async () => {},
    });
    const slotGroup = collectNodes(
      tree,
      (n) => n.props && n.props['aria-label'] === '选择投送到电视的画面槽位'
    )[0];
    assert.ok(slotGroup);
    const buttons = collectNodes(slotGroup, (n) => n.type === 'button');
    assert.deepEqual(
      buttons.map((b) => b.props.children),
      ['画面 1', '画面 2', '画面 3', '隐藏槽 1', '隐藏槽 5']
    );
    buttons[0].props.onClick();
    buttons[3].props.onClick();
    assert.deepEqual(picked, [{ targetSlotIndex: 5 }, { targetSlotIndex: 0 }]);
  } finally {
    globalThis.window = prevWin;
  }
});

test('R-01/R-12/R-14/R-17/R-19/R-22/R-23: 冒泡顺序、导播台快照、窄工具栏防裁切、双屏切主屏与恢复槽数护栏', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  const livePaneSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'LivePane.tsx'), 'utf8');
  const stageCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles', 'stage.css'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.ts'), 'utf8');

  // R-01: window drop cleanup MUST be bubble phase (false), never capture phase (true)
  assert.ok(appSrc.includes("window.addEventListener('drop', onEnd, false)"));
  assert.ok(!appSrc.includes("window.addEventListener('drop', onEnd, true)"));

  // R-12: handleChangeLayout collects live webview snapshots for stage -> fixed switches too
  assert.ok(appSrc.includes("current.layout === 'custom' || current.layout === 'stage'"));

  // R-14: narrow 180px web toolbar collapses secondary controls and allows address bar min-width: 0
  assert.ok(livePaneSrc.includes('const tinyCompactWebBar = paneWidth > 0 && paneWidth < 260;'));
  assert.ok(stageCss.includes('.pane-toolbar.web-docked-bar.is-tiny-compact .web-address-form'));

  // R-17: LivePane uses visualFirstSlot and App handleSwapPanes toggles dualSplitReversed on 1x2/2x1
  assert.ok(livePaneSrc.includes('onSwapPanes(pane.slotIndex, visualFirstSlot)'));
  assert.ok(appSrc.includes("if ((current.layout === '1x2' || current.layout === '2x1')"));
  assert.ok(appSrc.includes('if (dockSlot !== null && isSlotVisible(current, dockSlot))'));

  // R-19: handleChangeSplitRatios bumps layoutRevision
  const splitRatiosFn = appSrc.slice(appSrc.indexOf('const handleChangeSplitRatios'), appSrc.indexOf('const handleChangeDanmakuArea'));
  assert.ok(splitRatiosFn.includes('bumpLayoutRevision(prev)'));

  // R-22 & F3-01: handleUpdateCastConfig attaches desktopSettings when targetSlotIndex is updated directly,
  // optimistically updates local targetSlotIndex, and syncs authoritative stateRevision
  const updateCastFn = appSrc.slice(appSrc.indexOf('const handleUpdateCastConfig'), appSrc.indexOf('const exitSlotFullscreen'));
  assert.ok(updateCastFn.includes('patch.targetSlotIndex !== undefined'));
  assert.ok(updateCastFn.includes('isDirectTargetSwitch'));
  assert.ok(updateCastFn.includes('next.stateRevision'));

  // R-23 & F2-3: readPersistedState validates stageDockOrder excluding stageMainSlotIndex before expanding panes
  assert.ok(mainSrc.includes("layout === 'stage' && validExplicitStageOrder.length === 0 && parsed.settings?.stageDockCount !== undefined"));

  // F3-06: custom toolbar button & popover CSS rules have higher specificity and appear AFTER generic rules
  const shellCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles', 'shell.css'), 'utf8');
  const genericPillIdx = shellCss.lastIndexOf('.topbar .layout-group .layout-pill');
  const customTplBtnIdx = shellCss.indexOf('.topbar .custom-layout-toolbar .layout-pill.custom-tb-tpl-btn');
  const genericPopoverIdx = shellCss.indexOf('.menu-popover {');
  const customPopoverIdx = shellCss.indexOf('.menu-popover.custom-template-popover');
  assert.ok(customTplBtnIdx > genericPillIdx, '自定义模板按钮规则必须位于通用 layout-pill 规则之后');
  assert.ok(customPopoverIdx > genericPopoverIdx, '自定义模板菜单规则必须位于通用 menu-popover 规则之后');
});

test('F3-01 行为回归：手动切投屏目标槽位与旧自动保存交错时绝不回退，快速二次切槽与新遥控选槽均正确收敛', async () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  const start = appSrc.indexOf('const handleUpdateCastConfig = useCallback(');
  const end = appSrc.indexOf('  }, [setSettings]);', start);
  assert.ok(start !== -1 && end !== -1);
  const block = `${appSrc.slice(start, end)}  }, []);\nreturn handleUpdateCastConfig;`;
  const compiled = ts.transpileModule(block, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const channels = Array.from({ length: 6 }, (_, i) => ch(`c-${i}`, String(200 + i), `主播${i}`));
  const base = makeSixSlotSettings({ castTargetSlotIndex: 0 });
  const authority = new VersionedStateAuthority({ channels, settings: base });
  const staleAutosavePayload = authority.getState(); // rev=1, castTargetSlotIndex=0

  const castServer = new CastServer({
    getPersistedState: () => authority.getState(),
    resolveDirectStream: async () => ({ ok: false }),
    danmakuManager: { setCastCallbacks() {}, setCastExtraForwarder() {}, subscribe() {}, unsubscribe() {} },
    onRemoteCommand: (cmd) => authority.applyRemoteCommand(cmd),
  });
  castServer.enabled = true;
  castServer.httpServer = {};
  castServer.targetSlotIndex = 0;
  castServer.broadcastTvSettings = () => {};
  castServer.syncTargetSlotStream = async () => {};

  const settingsRef = { current: base };
  const channelsRef = { current: channels };
  const persistableSnapshotRef = { current: staleAutosavePayload };
  const stateRevisionRef = { current: staleAutosavePayload.revision };
  const pendingSlotMigrationsRef = { current: [] };
  const setCastStatus = () => {};
  const setSettings = (updater) => {
    settingsRef.current = typeof updater === 'function' ? updater(settingsRef.current) : updater;
  };
  let interleaveStaleSave = true;
  const fakeWindow = {
    livehub: {
      updateCastConfig: async (patch, desktopState) => {
        const res = authority.acceptDesktopSnapshot(desktopState, {
          explicitCastTarget: patch?.targetSlotIndex !== undefined,
        });
        castServer.targetSlotIndex = res.state.settings.castTargetSlotIndex;
        // Simulate stale autosave arriving BEFORE updateCastConfig disk flush returns!
        if (interleaveStaleSave) {
          interleaveStaleSave = false;
          const staleMerged = authority.acceptDesktopSnapshot(staleAutosavePayload);
          castServer.notifyDesktopStateChanged(staleMerged.state);
        }
        return {
          port: 19527,
          targetSlotIndex: castServer.targetSlotIndex,
          stateRevision: res.revision,
          localSuspendOnPlaying: true,
          tvDanmakuScale: 1.45,
        };
      },
    },
  };

  const handleUpdateCastConfig = new Function(
    'useCallback',
    'window',
    'settingsRef',
    'channelsRef',
    'persistableSnapshotRef',
    'stateRevisionRef',
    'pendingSlotMigrationsRef',
    'sanitizeLayoutRevision',
    'setCastStatus',
    'setSettings',
    compiled
  )(
    (fn) => fn,
    fakeWindow,
    settingsRef,
    channelsRef,
    persistableSnapshotRef,
    stateRevisionRef,
    pendingSlotMigrationsRef,
    require('../dist-electron/shared/stage-layout.js').sanitizeLayoutRevision,
    setCastStatus,
    setSettings
  );

  await handleUpdateCastConfig({ targetSlotIndex: 5 });
  assert.equal(authority.getState().settings.castTargetSlotIndex, 5);
  assert.equal(castServer.targetSlotIndex, 5);
  assert.equal(settingsRef.current.castTargetSlotIndex, 5);
  const nextSave = authority.acceptDesktopSnapshot({
    channels,
    settings: settingsRef.current,
    revision: stateRevisionRef.current,
  });
  assert.equal(nextSave.state.settings.castTargetSlotIndex, 5);

  // Rapid second manual switch from 5 -> 4 also succeeds cleanly
  await handleUpdateCastConfig({ targetSlotIndex: 4 });
  assert.equal(authority.getState().settings.castTargetSlotIndex, 4);
  assert.equal(settingsRef.current.castTargetSlotIndex, 4);
});

test('F3-02 行为回归：连续布局迁移中仅重放未接受步骤，中间版本遥控换台准确落到新槽且后续调比例不误重放', () => {
  const channels = Array.from({ length: 7 }, (_, i) => ch(`c-${i}`, String(200 + i), `主播${i}`));
  const baseCustom = makeSixSlotSettings({
    layout: 'custom',
    layoutRevision: 5,
    customLayout: createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]),
  });
  const authority = new VersionedStateAuthority({ channels, settings: baseCustom });
  const revAt5 = authority.getState().revision;

  // Step 1: custom [5,1,3] (layoutRev 5) -> 1x2 (layoutRev 6, 5<->0)
  const step1Res = changeLayoutInSettings(baseCustom, '1x2', { activeSlotIndex: 5 });
  const step1 = { fromLayoutRevision: 5, toLayoutRevision: 6, map: step1Res.migratedSlotMap };
  // Main accepts Step 1 (authLayoutRev becomes 6), ack hasn't reached renderer yet
  authority.acceptDesktopSnapshot({
    channels,
    settings: step1Res.settings,
    revision: revAt5,
    slotMigrationSteps: [step1],
  });
  assert.equal(authority.getState().settings.layoutRevision, 6);

  // Step 2: Renderer selects slot 1 and switches 1x2 -> 1x1 (layoutRev 7, 1<->0)
  const step2Res = changeLayoutInSettings(step1Res.settings, '1x1', { activeSlotIndex: 1 });
  const step2 = { fromLayoutRevision: 6, toLayoutRevision: 7, map: step2Res.migratedSlotMap };
  const pendingSteps = [step1, step2];

  // Meanwhile, remote sends select-channel on slot 0 (which at layoutRev 6 holds original slot 5's room!)
  const remoteRes = authority.applyRemoteCommand({ type: 'select-channel', slotIndex: 0, channelId: 'c-6' });
  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.state.settings.layoutRevision, 6);

  // Renderer side: only steps >= authLayoutRev (6) apply -> step2 (0->1, 1->0), NOT step1 (0->5)!
  const rendererMap = composeApplicableSlotMigration(pendingSteps, 6, 7, 6);
  assert.equal(rendererMap.get(0), 1);
  assert.equal(rendererMap.get(1), 0);
  assert.equal(rendererMap.has(5), false);

  // Authority side: receives Step 2 snapshot carrying [step1, step2] while at authLayoutRev 6
  const acceptedStep2 = authority.acceptDesktopSnapshot({
    channels,
    settings: step2Res.settings,
    revision: revAt5,
    slotMigrationSteps: pendingSteps,
  });
  // Remote channel c-6 MUST land on slot 1 (migrated from 0 via step2), NOT hidden slot 5!
  assert.equal(acceptedStep2.state.settings.panes[1].channelId, 'c-6');
  assert.equal(acceptedStep2.state.settings.panes[5].channelId, 'c-0');
  assert.equal(acceptedStep2.state.settings.panes[0].channelId, 'c-1');
  assert.equal('slotMigrationSteps' in acceptedStep2.state, false);

  // Subsequent non-migration layoutRevision bump (e.g. split ratio drag 7 -> 8) carrying stale pendingSteps
  // MUST NOT replay step1 or step2!
  const ratioRev8 = authority.acceptDesktopSnapshot({
    channels,
    settings: { ...acceptedStep2.state.settings, splitRatios: { col: 60, row: 50 }, layoutRevision: 8 },
    revision: revAt5,
    slotMigrationSteps: pendingSteps,
  });
  assert.equal(ratioRev8.state.settings.panes[1].channelId, 'c-6');
  assert.equal(ratioRev8.state.settings.panes[5].channelId, 'c-0');

  // F4-02: 35 consecutive unconfirmed swaps keep exact parity without dropping early steps
  const manySteps = Array.from({ length: 35 }, (_, i) => ({
    fromLayoutRevision: 10 + i,
    toLayoutRevision: 11 + i,
    map: [{ from: 0, to: 1 }, { from: 1, to: 0 }],
  }));
  const composedOdd = composeApplicableSlotMigration(manySteps, 10, 45, 6);
  assert.equal(composedOdd.get(0), 1);
  assert.equal(composedOdd.get(1), 0);
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  assert.equal(appSrc.includes('nextQueue.slice(-32)'), false);
});

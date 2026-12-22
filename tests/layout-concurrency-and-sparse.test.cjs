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
const { StatePersistence, createPreExtendedLayoutBackupHook } = require('../dist-electron/main/state-persistence.js');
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

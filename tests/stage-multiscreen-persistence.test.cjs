const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  PRE_EXTENDED_LAYOUT_BACKUP_NAME,
  PRE_MULTISCREEN_BACKUP_NAME,
  StatePersistence,
  createPreExtendedLayoutBackupHook,
  isExtendedLayoutSettings,
  isMultiscreenLayoutSettings,
} = require('../dist-electron/main/state-persistence.js');
const { MAX_DESKTOP_PANE_SLOTS } = require('../dist-electron/shared/pane-limits.js');
const {
  MAX_LAYOUT_PRESETS,
  captureLayoutPreset,
  sanitizeLayoutPresets,
} = require('../dist-electron/shared/layout-presets.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');
const { createTarGzBuffer } = require('../dist-electron/main/hot-update-archive.js');
const { installHotUpdateArchive } = require('../dist-electron/main/hot-update-store.js');

function makeState(paneCount, overrides = {}) {
  const panes = Array.from({ length: paneCount }, (_, i) => ({
    slotIndex: i,
    channelId: `ch-${i}`,
    platform: 'huya',
    url: buildCanonicalUrl('huya', String(1000 + i)),
    title: `主播 ${i}`,
    muted: i !== 0,
    mode: 'pure',
    volume: 1,
    fitMode: 'contain',
  }));
  return {
    channels: [
      {
        id: 'ch-0',
        platform: 'huya',
        roomId: '1000',
        name: '主播 0',
        group: '综合',
        url: buildCanonicalUrl('huya', '1000'),
        createdAt: 1,
      },
    ],
    settings: {
      layout: paneCount > 4 ? 'stage' : '2x2',
      stageDockCount: Math.max(1, paneCount - 1),
      stageMainSlotIndex: 0,
      stageDockOrder: paneCount > 4 ? Array.from({ length: paneCount - 1 }, (_, i) => i + 1) : undefined,
      globalMuted: false,
      soloSlotIndex: null,
      panes,
      ...overrides,
    },
  };
}

test('24 槽旧状态首次写入 >24 槽多屏状态前自动生成 pre-multiscreen 原子备份且保留旧 4 槽备份', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-ms-bak-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const stateFile = path.join(dir, 'livehub-state.json');
  const extBackup = path.join(dir, PRE_EXTENDED_LAYOUT_BACKUP_NAME);
  const msBackup = path.join(dir, PRE_MULTISCREEN_BACKUP_NAME);

  const state24 = makeState(24);
  const state40 = makeState(40);
  assert.equal(isExtendedLayoutSettings(state24.settings), true);
  assert.equal(isMultiscreenLayoutSettings(state24.settings), false);
  assert.equal(isMultiscreenLayoutSettings(state40.settings), true);

  await fsp.writeFile(stateFile, JSON.stringify(state24, null, 2), 'utf-8');

  let latest = state40;
  const persistence = new StatePersistence({
    getFilePath: () => stateFile,
    getLatestState: () => latest,
    getWindowBounds: () => undefined,
    beforeOverwrite: createPreExtendedLayoutBackupHook(),
  });

  const saved = await persistence.saveLatest();
  assert.equal(saved, true);

  // pre-multiscreen backup created with exact 24-slot snapshot; pre-extended-layout not created since source wasn't 4-slot
  const msRaw = JSON.parse(await fsp.readFile(msBackup, 'utf-8'));
  assert.equal(msRaw.settings.panes.length, 24);
  await assert.rejects(fsp.access(extBackup), { code: 'ENOENT' });

  // Subsequent 82-slot write keeps original 24-slot pre-multiscreen backup untouched
  latest = makeState(MAX_DESKTOP_PANE_SLOTS);
  assert.equal(await persistence.saveLatest(), true);
  const msAfter = JSON.parse(await fsp.readFile(msBackup, 'utf-8'));
  assert.equal(msAfter.settings.panes.length, 24);
  const diskFinal = JSON.parse(await fsp.readFile(stateFile, 'utf-8'));
  assert.equal(diskFinal.settings.panes.length, 82);
});

test('4 槽直接升级到 >24 槽时同时创建两份兼容备份；损坏的 pre-multiscreen 备份阻止覆盖原状态', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-ms-bak2-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const stateFile = path.join(dir, 'livehub-state.json');
  const extBackup = path.join(dir, PRE_EXTENDED_LAYOUT_BACKUP_NAME);
  const msBackup = path.join(dir, PRE_MULTISCREEN_BACKUP_NAME);

  const state4 = makeState(4);
  await fsp.writeFile(stateFile, JSON.stringify(state4, null, 2), 'utf-8');

  const persistence = new StatePersistence({
    getFilePath: () => stateFile,
    getLatestState: () => makeState(30),
    getWindowBounds: () => undefined,
    beforeOverwrite: createPreExtendedLayoutBackupHook(),
  });

  assert.equal(await persistence.saveLatest(), true);
  assert.equal(JSON.parse(await fsp.readFile(extBackup, 'utf-8')).settings.panes.length, 4);
  assert.equal(JSON.parse(await fsp.readFile(msBackup, 'utf-8')).settings.panes.length, 4);

  // Corrupt pre-multiscreen backup blocks overwrite of valid 24-slot state
  const dirBad = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-ms-bak-bad-'));
  t.after(() => fsp.rm(dirBad, { recursive: true, force: true }));
  const badStateFile = path.join(dirBad, 'livehub-state.json');
  const badMsBackup = path.join(dirBad, PRE_MULTISCREEN_BACKUP_NAME);
  await fsp.writeFile(badStateFile, JSON.stringify(makeState(20), null, 2), 'utf-8');
  await fsp.writeFile(badMsBackup, '{not-valid-json', 'utf-8');

  const blocked = new StatePersistence({
    getFilePath: () => badStateFile,
    getLatestState: () => makeState(30),
    getWindowBounds: () => undefined,
    beforeOverwrite: createPreExtendedLayoutBackupHook(),
    retryDelayMs: 60_000,
  });
  assert.equal(await blocked.saveLatest(), false);
  blocked.abandonPendingSaves();
  assert.equal(JSON.parse(await fsp.readFile(badStateFile, 'utf-8')).settings.panes.length, 20);
});

test('82 槽 × 30 看播分组序列化与清洗往返无损', () => {
  const channels = Array.from({ length: MAX_DESKTOP_PANE_SLOTS }, (_, i) => ({
    id: `ch-${i}`,
    platform: 'huya',
    roomId: String(1000 + i),
    name: `主播 ${i}`,
    group: '综合',
    url: buildCanonicalUrl('huya', String(1000 + i)),
    createdAt: 1 + i,
  }));
  const fullState = makeState(MAX_DESKTOP_PANE_SLOTS, {
    stageMultiscreen: { enabled: true, grid: { rows: 9, cols: 9 }, decodeCap: 16 },
  });
  const presets = [];
  for (let p = 0; p < MAX_LAYOUT_PRESETS; p += 1) {
    const res = captureLayoutPreset({
      name: `导播方案 ${p + 1}`,
      settings: fullState.settings,
      stageDockOrder: fullState.settings.stageDockOrder,
      channels,
      now: 1000 + p,
    });
    assert.equal(res.ok, true);
    presets.push(res.preset);
  }
  const serialized = JSON.stringify({ ...fullState, settings: { ...fullState.settings, layoutPresets: presets } });
  const parsed = JSON.parse(serialized);
  const cleaned = sanitizeLayoutPresets(parsed.settings.layoutPresets);
  assert.equal(cleaned.length, MAX_LAYOUT_PRESETS);
  assert.equal(cleaned[0].slots.length, MAX_DESKTOP_PANE_SLOTS);
  assert.deepEqual(cleaned[0].preferredStageGrid, { rows: 9, cols: 9 });
});

test('热更新包完整性校验：兼容旧版回滚包，新版校验 stage-dock.html + stage-dock-preload.js + HTML 引用资源成对完整', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'yourown-live-ms-hotupdate-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const baseVersion = '0.1.25';
  const baseCompat = {
    schemaVersion: 1,
    baseVersion,
    electronMajor: 45,
    nativeCoreHash: 'a'.repeat(64),
    mainDepsHash: 'b'.repeat(64),
  };
  const makeManifest = (version) =>
    JSON.stringify({
      schemaVersion: 1,
      version,
      releaseTag: `v${version}`,
      builtAt: '2026-12-26T12:00:00.000Z',
      minBaseVersion: baseVersion,
      electronMajor: 45,
      nativeCoreHash: baseCompat.nativeCoreHash,
      mainDepsHash: baseCompat.mainDepsHash,
      requireFullUpdate: false,
      entry: 'dist-electron/main/main.js',
    });

  const hotUpdatesRoot = path.join(root, 'hot-updates');
  const archivePath = path.join(root, 'bundle.tar.gz');

  // 1) Legacy bundle without stage-dock files remains valid for clean rollback compatibility
  const legacyBuf = createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(makeManifest('0.1.26')) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('module.exports = 1;') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('<title>legacy</title>') },
  ]);
  await fsp.writeFile(archivePath, legacyBuf);
  await installHotUpdateArchive({
    hotUpdatesRoot,
    baseVersion,
    baseCompat,
    expectedVersion: '0.1.26',
    archivePath,
    activateMode: 'staged',
  });

  // 2) New bundle with stage-dock.html + stage-dock-preload.js + referenced JS/CSS assets succeeds
  const validMsBuf = createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(makeManifest('0.1.27')) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('module.exports = 1;') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist-electron/main/stage-dock-preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('<title>main</title>') },
    {
      path: 'dist/stage-dock.html',
      data: Buffer.from(
        '<script type="module" src="./assets/stageDock-123.js"></script><link rel="stylesheet" href="./assets/stageDock-123.css">'
      ),
    },
    { path: 'dist/assets/stageDock-123.js', data: Buffer.from('console.log(1);') },
    { path: 'dist/assets/stageDock-123.css', data: Buffer.from('body{}') },
  ]);
  await fsp.writeFile(archivePath, validMsBuf);
  await installHotUpdateArchive({
    hotUpdatesRoot,
    baseVersion,
    baseCompat,
    expectedVersion: '0.1.27',
    archivePath,
    activateMode: 'staged',
  });

  // 3) Broken bundle missing stage-dock-preload.js is rejected
  const missingPreloadBuf = createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(makeManifest('0.1.28')) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('module.exports = 1;') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('<title>main</title>') },
    { path: 'dist/stage-dock.html', data: Buffer.from('<title>dock</title>') },
  ]);
  await fsp.writeFile(archivePath, missingPreloadBuf);
  await assert.rejects(
    installHotUpdateArchive({
      hotUpdatesRoot,
      baseVersion,
      baseCompat,
      expectedVersion: '0.1.28',
      archivePath,
      activateMode: 'staged',
    }),
    /stage-dock-preload\.js|热更新文件无效|ENOENT/
  );

  // 4) Broken bundle missing referenced asset chunk in stage-dock.html is rejected
  const missingAssetBuf = createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(makeManifest('0.1.29')) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('module.exports = 1;') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist-electron/main/stage-dock-preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('<title>main</title>') },
    {
      path: 'dist/stage-dock.html',
      data: Buffer.from('<script type="module" src="./assets/missing-chunk.js"></script>'),
    },
  ]);
  await fsp.writeFile(archivePath, missingAssetBuf);
  await assert.rejects(
    installHotUpdateArchive({
      hotUpdatesRoot,
      baseVersion,
      baseCompat,
      expectedVersion: '0.1.29',
      archivePath,
      activateMode: 'staged',
    }),
    /missing-chunk\.js|热更新文件无效|ENOENT/
  );
});

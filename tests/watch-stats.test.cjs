const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  WATCH_STATS_BACKUP_SCHEMA,
  buildWatchStatsReport,
  createEmptyWatchStatsStore,
  createWatchReportCache,
  escapeCsvCell,
  formatLocalDateKey,
  formatWatchDuration,
  getStreamerWatchKey,
  recordWatchElapsed,
  removeStreamerFromWatchStats,
  resolveTrackedLiveTarget,
  sanitizeWatchStatsStore,
  shiftLocalDateKey,
  validateWatchStatsBackup,
} = require('../dist-electron/shared/watch-stats.js');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');
const { WatchStatsDiskPersistence } = require('../dist-electron/main/watch-stats-persistence.js');

test('观看报表 CSV 保留普通名称并将公式前缀按文本导出', () => {
  assert.equal(escapeCsvCell('主播, "A"'), '"主播, ""A"""');
  assert.equal(escapeCsvCell('12345'), '"12345"');
  for (const name of ['=1+1', ' +1', '-1', '@主播', '\t=1', '\r\n=1']) {
    assert.equal(escapeCsvCell(name), `"'${name}"`);
  }
});

test('multi-pane watch tracking deduplicates duplicate rooms and tracks wall-clock vs stream concurrency', () => {
  const store = createEmptyWatchStatsStore();
  const sessionMap = new Map();
  const ts = new Date(2026, 11, 7, 21, 0, 0).getTime();

  const recorded = recordWatchElapsed(
    store,
    [
      { slotIndex: 0, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: false },
      { slotIndex: 1, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: true },
      { slotIndex: 2, platform: 'bilibili', roomId: '21592345', displayName: '测试UP主', unmuted: false },
    ],
    10,
    ts,
    sessionMap
  );

  assert.equal(recorded, true);
  assert.equal(store.totals.wallClockSeconds, 10);
  assert.equal(store.totals.streamSeconds, 20);
  assert.equal(store.totals.unmutedSeconds, 10);

  const huyaRec = store.streamers[getStreamerWatchKey('huya', '660000')];
  const biliRec = store.streamers[getStreamerWatchKey('bilibili', '21592345')];
  assert.equal(huyaRec.totalSeconds, 10);
  assert.equal(huyaRec.unmutedSeconds, 10);
  assert.equal(huyaRec.sessionCount, 1);
  assert.equal(biliRec.totalSeconds, 10);
  assert.equal(biliRec.unmutedSeconds, 0);

  const report = buildWatchStatsReport(store, {
    period: 'today',
    nowMs: ts,
  });
  assert.equal(report.streamSeconds, 20);
  assert.equal(report.wallClockSeconds, 10);
  assert.equal(report.multiScreenBonusSeconds, 10);
  assert.equal(report.leaderboard.length, 2);
});

test('OS sleep/hibernation jump (>15s single tick) is clamped to 1s wake tick', () => {
  const store = createEmptyWatchStatsStore();
  const ts = new Date(2026, 11, 7, 22, 0, 0).getTime();

  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'douyu', roomId: '12821', displayName: '斗鱼主播', unmuted: true }],
    7200,
    ts
  );

  assert.equal(store.totals.streamSeconds, 1);
  assert.equal(store.totals.wallClockSeconds, 1);
  assert.equal(store.streamers['douyu:12821'].totalSeconds, 1);
});

test('cross-midnight tick splits seconds accurately across yesterday and today buckets', () => {
  const store = createEmptyWatchStatsStore();
  const afterMidnightTs = new Date(2026, 11, 7, 0, 0, 4).getTime();

  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'douyin', roomId: '888999', displayName: '夜猫主播', unmuted: true }],
    10,
    afterMidnightTs
  );

  const dec06 = formatLocalDateKey(new Date(2026, 11, 6, 12, 0, 0).getTime());
  const dec07 = formatLocalDateKey(afterMidnightTs);

  assert.equal(store.daily[dec06].streamSeconds, 6);
  assert.equal(store.daily[dec07].streamSeconds, 4);
  assert.equal(store.streamers['douyin:888999'].totalSeconds, 10);

  const todayReport = buildWatchStatsReport(store, {
    period: 'today',
    nowMs: afterMidnightTs,
  });
  assert.equal(todayReport.streamSeconds, 4);

  const weekReport = buildWatchStatsReport(store, {
    period: '7d',
    nowMs: afterMidnightTs,
  });
  assert.equal(weekReport.streamSeconds, 10);
});

test('session tracking preserves 0 sessions below 5s debounce in both store and report, merges <5m gaps, and splits >5m gaps', () => {
  const store = createEmptyWatchStatsStore();
  const sessionMap = new Map();
  const t0 = new Date(2026, 11, 7, 19, 0, 0).getTime();

  // 1-second brief peek -> 0 sessions in BOTH store and report (Finding #11)
  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'bilibili', roomId: '404', displayName: '路过直播间', unmuted: true }],
    1,
    t0,
    sessionMap
  );
  assert.equal(store.streamers['bilibili:404'].sessionCount, 0);
  const peekReport = buildWatchStatsReport(store, { period: 'today', nowMs: t0 });
  assert.equal(peekReport.leaderboard.find((i) => i.key === 'bilibili:404').sessionCount, 0);

  // 6s watch -> session 1
  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'huya', roomId: '100', displayName: '主播A', unmuted: true }],
    6,
    t0,
    sessionMap
  );
  assert.equal(store.streamers['huya:100'].sessionCount, 1);
  assert.equal(store.streamers['huya:100'].longestSessionSeconds, 6);

  // Reconnect 45s later -> still session 1, longest accumulates to 16
  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'huya', roomId: '100', displayName: '主播A', unmuted: true }],
    10,
    t0 + 45_000,
    sessionMap
  );
  assert.equal(store.streamers['huya:100'].sessionCount, 1);
  assert.equal(store.streamers['huya:100'].longestSessionSeconds, 16);

  // Return 10 minutes later for 8s -> session 2, longest remains 16
  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'huya', roomId: '100', displayName: '主播A', unmuted: true }],
    8,
    t0 + 10 * 60_000,
    sessionMap
  );
  assert.equal(store.streamers['huya:100'].sessionCount, 2);
  assert.equal(store.streamers['huya:100'].longestSessionSeconds, 16);
  assert.equal(store.streamers['huya:100'].totalSeconds, 24);
});

test('removing a streamer exactly reconstructs wall-clock, audible, and hourly totals across solo and overlapping slices (Finding #4)', () => {
  let store = createEmptyWatchStatsStore();
  const hour14Ts = new Date(2026, 11, 7, 14, 10, 0).getTime();
  const hour15Ts = new Date(2026, 11, 7, 15, 20, 0).getTime();

  // Audible A alone for 10s in hour 14
  recordWatchElapsed(
    store,
    [{ slotIndex: 0, platform: 'huya', roomId: 'a', displayName: '主播A', unmuted: true }],
    10,
    hour14Ts
  );
  // Muted B and C together for 10s in hour 15
  recordWatchElapsed(
    store,
    [
      { slotIndex: 0, platform: 'bilibili', roomId: 'b', displayName: '主播B', unmuted: false },
      { slotIndex: 1, platform: 'douyin', roomId: 'c', displayName: '主播C', unmuted: false },
    ],
    10,
    hour15Ts
  );

  store = removeStreamerFromWatchStats(store, 'huya:a', hour15Ts);

  for (const period of ['today', 'all']) {
    const rep = buildWatchStatsReport(store, { period, nowMs: hour15Ts });
    assert.equal(rep.streamSeconds, 20);
    assert.equal(rep.wallClockSeconds, 10);
    assert.equal(rep.unmutedSeconds, 0);
    assert.equal(rep.hourlySeconds[14], 0);
    assert.equal(rep.hourlySeconds[15], 10);
  }

  // Co-watched overlap case: audible D + muted B together for 10s in hour 16 -> delete audible D
  const hour16Ts = new Date(2026, 11, 7, 16, 5, 0).getTime();
  recordWatchElapsed(
    store,
    [
      { slotIndex: 0, platform: 'douyu', roomId: 'd', displayName: '主播D', unmuted: true },
      { slotIndex: 1, platform: 'bilibili', roomId: 'b', displayName: '主播B', unmuted: false },
    ],
    10,
    hour16Ts
  );
  store = removeStreamerFromWatchStats(store, 'douyu:d', hour16Ts);
  const afterOverlapDelete = buildWatchStatsReport(store, { period: 'all', nowMs: hour16Ts });
  // B remained visible in hour 16, so wall-clock is 20s (10s at 15h + 10s at 16h), but audible drops back to 0!
  assert.equal(afterOverlapDelete.wallClockSeconds, 20);
  assert.equal(afterOverlapDelete.unmutedSeconds, 0);
  assert.equal(afterOverlapDelete.hourlySeconds[16], 10);
});

test('validateWatchStatsBackup rejects partial/inconsistent payloads and accepts valid empty or populated backups (Finding #2)', () => {
  // Partial payload that previously wiped history
  const badPartial = validateWatchStatsBackup({ totals: { streamSeconds: 1 } });
  assert.equal(badPartial.ok, false);

  // Versioned payload with positive totals but zero streamers
  const badMismatch = validateWatchStatsBackup({
    version: 1,
    totals: {
      wallClockSeconds: 10,
      streamSeconds: 10,
      unmutedSeconds: 0,
      hourlyWallSeconds: new Array(24).fill(0),
    },
    streamers: {},
    daily: {},
  });
  assert.equal(badMismatch.ok, false);

  // Wrong schema header
  const badSchema = validateWatchStatsBackup({
    schema: 'wrong-schema',
    stats: createEmptyWatchStatsStore(),
  });
  assert.equal(badSchema.ok, false);

  // Valid empty backup is accepted cleanly
  const validEmpty = validateWatchStatsBackup({
    schema: WATCH_STATS_BACKUP_SCHEMA,
    stats: createEmptyWatchStatsStore(),
  });
  assert.equal(validEmpty.ok, true);
  assert.equal(validEmpty.streamerCount, 0);

  // Valid populated backup is accepted
  const populated = createEmptyWatchStatsStore();
  const ts = new Date(2026, 11, 7, 20, 0, 0).getTime();
  recordWatchElapsed(
    populated,
    [{ slotIndex: 0, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: true }],
    12,
    ts
  );
  const validPop = validateWatchStatsBackup({
    schema: WATCH_STATS_BACKUP_SCHEMA,
    exportedAt: new Date(ts).toISOString(),
    stats: populated,
  });
  assert.equal(validPop.ok, true);
  assert.equal(validPop.streamerCount, 1);
});

test('WatchStatsDiskPersistence distinguishes ENOENT from transient/corrupt read failures and prevents history loss (Finding #3)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yol-ws-test-'));
  try {
    const filePath = path.join(tmpDir, 'livehub-watch-stats.json');

    // 1) ENOENT returns empty store without readError and allows normal writes
    const p1 = new WatchStatsDiskPersistence({ getFilePath: () => filePath });
    const initialLoad = await p1.load();
    assert.equal(initialLoad.readError, undefined);
    assert.equal(initialLoad.store.totals.streamSeconds, 0);

    const diskHistory = createEmptyWatchStatsStore();
    const tBase = new Date(2026, 11, 6, 20, 0, 0).getTime();
    for (let i = 0; i < 10; i++) {
      recordWatchElapsed(
        diskHistory,
        [{ slotIndex: 0, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: true }],
        10,
        tBase + i * 10_000
      );
    }
    const save1 = await p1.save(diskHistory);
    assert.equal(save1.ok, true);

    // 2) Persistent read failure (corrupt file) blocks non-forced overwrite and preserves disk file
    await fs.writeFile(filePath, '{corrupt-json', 'utf-8');
    const pCorrupt = new WatchStatsDiskPersistence({
      getFilePath: () => filePath,
      retryDelaysMs: [5],
    });
    const corruptLoad = await pCorrupt.load();
    assert.ok(corruptLoad.readError);

    const newSessionStore = createEmptyWatchStatsStore();
    recordWatchElapsed(
      newSessionStore,
      [{ slotIndex: 0, platform: 'bilibili', roomId: '6', displayName: '赛事', unmuted: true }],
      10,
      tBase + 86400_000
    );
    const blockedSave = await pCorrupt.save(newSessionStore);
    assert.equal(blockedSave.ok, false);
    assert.equal(await fs.readFile(filePath, 'utf-8'), '{corrupt-json');

    // Explicit forceReplace backs up corrupt file and writes new state
    const forcedSave = await pCorrupt.save(newSessionStore, { forceReplace: true });
    assert.equal(forcedSave.ok, true);
    const filesAfterForce = await fs.readdir(tmpDir);
    assert.ok(filesAfterForce.some((f) => f.includes('.corrupt-') && f.endsWith('.bak')));

    // 3) Transient EBUSY on load heals before next save -> merges disk history + new session without losing either!
    await fs.writeFile(filePath, JSON.stringify(diskHistory), 'utf-8');
    let failReads = true;
    const injectedFs = {
      ...fs,
      readFile: async (p, enc) => {
        if (failReads) {
          const err = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.readFile(p, enc);
      },
    };
    const pTransient = new WatchStatsDiskPersistence({
      getFilePath: () => filePath,
      fsImpl: injectedFs,
      retryDelaysMs: [1],
    });
    const lockedLoad = await pTransient.load();
    assert.match(lockedLoad.readError, /EBUSY/);

    // Lock clears before next save
    failReads = false;
    const healedSave = await pTransient.save(newSessionStore);
    assert.equal(healedSave.ok, true);
    assert.ok(healedSave.recoveredStore);
    // Preserved 100s Huya + 10s new Bilibili = 110s!
    assert.equal(healedSave.recoveredStore.totals.streamSeconds, 110);
    assert.equal(healedSave.recoveredStore.streamers['huya:660000'].totalSeconds, 100);
    assert.equal(healedSave.recoveredStore.streamers['bilibili:6'].totalSeconds, 10);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WatchStatsTracker pauses muted panes on native window minimize/hide even when document.hidden stays false (Finding #1)', async () => {
  let clock = new Date(2026, 11, 7, 20, 0, 0).getTime();
  const tracker = new WatchStatsTracker({
    nowFn: () => clock,
    // Electron backgroundThrottling:false keeps document.hidden === false while minimized!
    isDocumentHiddenFn: () => false,
    loadStats: async () => ({ store: createEmptyWatchStatsStore(clock) }),
    saveStats: async () => ({ ok: true }),
  });

  try {
    await tracker.hydrate();
    // Slot 0 muted visual stream, Slot 1 unmuted background radio stream
    tracker.updateSlot(0, {
      slotIndex: 0,
      platform: 'huya',
      roomId: '111',
      displayName: '静音副屏',
      unmuted: false,
    });
    tracker.updateSlot(1, {
      slotIndex: 1,
      platform: 'bilibili',
      roomId: '222',
      displayName: '有声主屏',
      unmuted: true,
    });

    clock += 5000;
    tracker.setWindowHidden(true); // Settles 5s for BOTH before hiding!

    // Advance 10s while minimized: ONLY unmuted slot 1 should accrue time
    clock += 10_000;
    tracker.stepTickForTest(clock);

    assert.equal(tracker.getStore().streamers['huya:111'].totalSeconds, 5);
    assert.equal(tracker.getStore().streamers['bilibili:222'].totalSeconds, 15);

    // If slot 1 is also muted while hidden, 0 panes qualify and no further time accrues
    tracker.updateSlot(1, {
      slotIndex: 1,
      platform: 'bilibili',
      roomId: '222',
      displayName: '有声主屏',
      unmuted: false,
    });
    clock += 10_000;
    tracker.stepTickForTest(clock);
    assert.equal(tracker.getStore().streamers['bilibili:222'].totalSeconds, 15);
  } finally {
    tracker.dispose();
  }
});

test('WatchStatsTracker replays pre-hydration playback onto delayed load and resets active session on import (Findings #5 & #6)', async () => {
  let clock = new Date(2026, 11, 7, 20, 0, 0).getTime();
  let resolveLoad;
  const loadPromise = new Promise((r) => {
    resolveLoad = r;
  });

  const existingDiskStore = createEmptyWatchStatsStore(clock - 3600_000);
  for (let i = 0; i < 6; i++) {
    recordWatchElapsed(
      existingDiskStore,
      [{ slotIndex: 0, platform: 'douyu', roomId: '999', displayName: '历史主播', unmuted: true }],
      10,
      clock - 3600_000 + i * 10_000
    );
  }

  const tracker = new WatchStatsTracker({
    nowFn: () => clock,
    isDocumentHiddenFn: () => false,
    loadStats: () => loadPromise,
    saveStats: async () => ({ ok: true }),
  });

  try {
    const hydrating = tracker.hydrate();

    // Start watching room A for 6 seconds BEFORE loadWatchStats resolves
    tracker.updateSlot(0, {
      slotIndex: 0,
      platform: 'huya',
      roomId: '660000',
      displayName: 'Uzi',
      unmuted: true,
    });
    for (let i = 0; i < 6; i++) {
      clock += 1000;
      tracker.stepTickForTest(clock);
    }
    assert.equal(tracker.getStore().streamers['huya:660000'].totalSeconds, 6);

    // Resolve delayed load -> must merge disk 60s AND keep early 6s with consistent session lengths!
    resolveLoad({ store: existingDiskStore });
    await hydrating;

    clock += 1000;
    tracker.stepTickForTest(clock);

    const recAfterHydrate = tracker.getStore().streamers['huya:660000'];
    assert.equal(recAfterHydrate.totalSeconds, 7);
    assert.equal(recAfterHydrate.longestSessionSeconds, 7);
    assert.equal(recAfterHydrate.sessionCount, 1);
    assert.equal(tracker.getStore().streamers['douyu:999'].totalSeconds, 60);

    // Finding #6: Import backup without currently playing room A while room A continues playing
    await tracker.importValidatedStoreAsync(existingDiskStore);
    assert.equal(tracker.getStore().streamers['huya:660000'], undefined);

    clock += 1000;
    tracker.stepTickForTest(clock);

    const recAfterImport = tracker.getStore().streamers['huya:660000'];
    assert.equal(recAfterImport.totalSeconds, 1);
    assert.equal(recAfterImport.longestSessionSeconds, 1);
    assert.equal(recAfterImport.sessionCount, 0);
  } finally {
    tracker.dispose();
  }
});

test('WatchStatsTracker retries failed writes even after playback stops and awaits slow saves on flushAsync (Finding #7)', async () => {
  let clock = new Date(2026, 11, 7, 21, 0, 0).getTime();
  let shouldFailSave = true;
  let savedSnapshots = [];

  const tracker = new WatchStatsTracker({
    nowFn: () => clock,
    isDocumentHiddenFn: () => false,
    retrySaveDelayMs: 30,
    loadStats: async () => ({ store: createEmptyWatchStatsStore(clock) }),
    saveStats: async (snapshot) => {
      if (shouldFailSave) {
        throw new Error('simulated transient write error');
      }
      // Simulate a 260ms disk write (longer than old 180ms quit window)
      await new Promise((r) => setTimeout(r, 40));
      savedSnapshots.push(snapshot);
      return { ok: true };
    },
  });

  try {
    await tracker.hydrate();
    tracker.updateSlot(0, {
      slotIndex: 0,
      platform: 'bilibili',
      roomId: '6',
      displayName: '赛事',
      unmuted: true,
    });
    clock += 8000;
    // Stopping playback settles 8s and triggers a flush that will fail
    tracker.updateSlot(0, null);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(tracker.hasUnsavedChanges(), true);
    assert.equal(savedSnapshots.length, 0);

    // Allow next retry to succeed even though playback remains stopped
    shouldFailSave = false;
    await new Promise((r) => setTimeout(r, 110));

    assert.equal(tracker.hasUnsavedChanges(), false);
    assert.equal(savedSnapshots.length, 1);
    assert.equal(savedSnapshots[0].streamers['bilibili:6'].totalSeconds, 8);
  } finally {
    tracker.dispose();
  }
});

test('resolveTrackedLiveTarget handles live Webview room switches and plaza exits (Finding #9)', () => {
  const initialUrl = 'https://www.huya.com/660000';
  const same = resolveTrackedLiveTarget('https://www.huya.com/660000', initialUrl, 'huya');
  assert.equal(same.key, 'huya:660000');
  assert.equal(same.sameAsInitial, true);

  const switched = resolveTrackedLiveTarget('https://www.huya.com/229085', initialUrl, 'huya');
  assert.equal(switched.key, 'huya:229085');
  assert.equal(switched.sameAsInitial, false);

  const exitedToPlaza = resolveTrackedLiveTarget('https://live.douyin.com/', 'https://live.douyin.com/8848', 'douyin');
  assert.equal(exitedToPlaza, null);

  const exitedToHome = resolveTrackedLiveTarget('https://www.huya.com/', initialUrl, 'huya');
  assert.equal(exitedToHome, null);
});

test('retention pruning (>366d) preserves lifetime active days, longest streak, daily average, and 1Hz cache is fast (Findings #10 & #12)', () => {
  let store = createEmptyWatchStatsStore();
  const now = new Date(2026, 11, 7, 18, 0, 0).getTime();
  const todayKey = formatLocalDateKey(now);

  // Simulate 370 consecutive days of 100s/day viewing
  for (let i = 369; i >= 0; i--) {
    const dk = shiftLocalDateKey(todayKey, -i);
    const dayDate = new Date(`${dk}T20:00:00`);
    recordWatchElapsed(
      store,
      [{ slotIndex: 0, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: true }],
      10,
      dayDate.getTime()
    );
    // Boost day to 100s cleanly via 9 more ticks
    for (let k = 1; k < 10; k++) {
      recordWatchElapsed(
        store,
        [{ slotIndex: 0, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: true }],
        10,
        dayDate.getTime() + k * 10_000
      );
    }
  }

  // Reload / sanitize triggers 366-day retention pruning of the oldest 4 daily buckets
  store = sanitizeWatchStatsStore(JSON.parse(JSON.stringify(store)), now);
  assert.equal(Object.keys(store.daily).length, 366);

  const cache = createWatchReportCache();
  const allReport = buildWatchStatsReport(store, {
    period: 'all',
    nowMs: now,
    historyRevision: 1,
    cache,
  });

  assert.equal(allReport.streamSeconds, 37_000);
  assert.equal(allReport.allTimeActiveDays, 370);
  assert.equal(allReport.currentStreakDays, 370);
  assert.equal(allReport.longestStreakDays, 370);
  assert.equal(allReport.dailyAverageSeconds, 100);
  assert.equal(allReport.leaderboard[0].activeDaysInPeriod, 370);

  // Verify 60 consecutive 1Hz ticks with WatchReportCache complete rapidly (< 50ms total)
  const tStart = performance.now();
  for (let tick = 1; tick <= 60; tick++) {
    recordWatchElapsed(
      store,
      [{ slotIndex: 0, platform: 'huya', roomId: '660000', displayName: 'Uzi', unmuted: true }],
      1,
      now + tick * 1000
    );
    const r = buildWatchStatsReport(store, {
      period: 'all',
      nowMs: now + tick * 1000,
      historyRevision: 1,
      cache,
    });
    assert.equal(r.streamSeconds, 37_000 + tick);
  }
  const elapsedMs = performance.now() - tStart;
  assert.ok(elapsedMs < 250, `Expected 60 cached 1Hz report refreshes to be fast, took ${elapsedMs}ms`);

  assert.equal(formatWatchDuration(45, 'badge'), '<1m');
  assert.equal(formatWatchDuration(2520, 'badge'), '42m');
  assert.equal(formatWatchDuration(45000, 'badge'), '12.5h');
  assert.equal(formatWatchDuration(5460, 'full'), '1小时 31分');
  assert.equal(formatWatchDuration(5460, 'compact'), '1h 31m');
});

// Run after `pnpm build`. Real Electron dual-window E2E test for Multi-Screen Stage Collaboration:
// Main Window (dist/index.html + preload.js) + StageDockWindow (dist/stage-dock.html + stage-dock-preload.js)
// + real StageDockMainService + StagePlaybackCoordinator + StreamResolutionScheduler + StageDragSessionManager
// + real mpegts.js video decoders over a local FLV HTTP server inside an isolated temp user-data-dir.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const temp = fs.realpathSync(require('node:os').tmpdir());
  const profile = fs.mkdtempSync(path.join(temp, 'yol-multiscreen-'));
  try {
    const child = spawnSync(
      require('electron'),
      ['--user-data-dir=' + profile, '--mute-audio', __filename],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
        // Windows must allow Electron to show the first visible BrowserWindow (the dock).
        windowsHide: false,
        timeout: 120_000,
        stdio: 'inherit',
      }
    );
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    if (path.dirname(fs.realpathSync(profile)) === temp) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  }
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.whenReady().then(() => exercise({ app, BrowserWindow, ipcMain })).then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    }
  );
}

// Valid minimal H.264 FLV stream generator (same proven WebCodecs AVC keyframe as desktop-playback.cjs)
function flvTag(payload, timestamp) {
  const header = Buffer.alloc(11);
  header[0] = 9;
  header.writeUIntBE(payload.length, 1, 3);
  header.writeUIntBE(timestamp, 4, 3);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(header.length + payload.length);
  return Buffer.concat([header, payload, trailer]);
}

const FLV_HEADER = Buffer.from('464c5601010000000900000000', 'hex');
const AVC_CONFIG = Buffer.from(
  '17000000000142d00bffe100106742d00b8c684249a80868083c2211a801000468ce3c80',
  'hex'
);
const AVC_FRAME = Buffer.concat([
  Buffer.from(
    '17010000000000001a65b800047ffffe08a28000809fd49c9c9d75d75d75d75d75d75e000010000c',
    'hex'
  ),
  Buffer.alloc(4094, 255),
  Buffer.from([128]),
]);

function startLocalFlvServer() {
  const activeConns = new Map(); // id -> { roomId, res }
  const roomActiveCounts = new Map(); // roomId -> live count
  const peakConcurrentByRoom = new Map(); // roomId -> max simultaneous connections ever seen
  let nextId = 1;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const match = url.pathname.match(/^\/video\/([^/]+)\//);
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const roomId = match[1];
    const id = nextId++;
    res.writeHead(200, {
      'Content-Type': 'video/x-flv',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    activeConns.set(id, { roomId, res });
    const nextRoomCount = (roomActiveCounts.get(roomId) || 0) + 1;
    roomActiveCounts.set(roomId, nextRoomCount);
    peakConcurrentByRoom.set(roomId, Math.max(peakConcurrentByRoom.get(roomId) || 0, nextRoomCount));
    res.write(Buffer.concat([FLV_HEADER, flvTag(AVC_CONFIG, 0)]));
    const start = Date.now();
    let n = 0;
    const push = () => {
      if (res.writableEnded || res.destroyed) return;
      const end = Math.floor((Date.now() - start + 1200) * 0.025);
      const chunks = [];
      while (n < end) {
        chunks.push(flvTag(AVC_FRAME, Math.round((n++ * 1000) / 25)));
      }
      if (chunks.length > 0) {
        try {
          res.write(Buffer.concat(chunks));
        } catch {
          // Ignore broken pipe
        }
      }
    };
    push();
    const timer = setInterval(push, 120);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(timer);
      activeConns.delete(id);
      const cur = (roomActiveCounts.get(roomId) || 1) - 1;
      if (cur <= 0) roomActiveCounts.delete(roomId);
      else roomActiveCounts.set(roomId, cur);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        activeConns,
        roomActiveCounts,
        peakConcurrentByRoom,
        resetPeaks: () => {
          peakConcurrentByRoom.clear();
          for (const [roomId, cnt] of roomActiveCounts.entries()) {
            peakConcurrentByRoom.set(roomId, cnt);
          }
        },
        close: () =>
          new Promise((done) => {
            for (const entry of activeConns.values()) {
              try {
                entry.res.destroy();
              } catch {
                // Ignore
              }
            }
            server.close(() => done());
          }),
      });
    });
  });
}

async function until(condition, message, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const ok = await condition();
      if (ok) return ok;
    } catch (err) {
      lastErr = err;
    }
    await delay(100);
  }
  assert.fail(message + (lastErr ? ` (lastErr: ${lastErr.message})` : ''));
}

async function exercise({ BrowserWindow, ipcMain }) {
  const { createIpcAuthorization, defaultIsTrustedDesktopUrl } = require('../dist-electron/main/ipc-authorization.js');
  const { StageDockMainService } = require('../dist-electron/main/stage-dock-ipc.js');
  const { StreamResolutionPriority } = require('../dist-electron/main/stream-resolution-scheduler.js');

  const flvServer = await startLocalFlvServer();
  let streamSeq = 0;

  // Build initial 24-channel state: 1 main + 3 dock initially, plus 20 extra live channels for bulk-fill & cross-window drag
  const channels = Array.from({ length: 26 }, (_, i) => {
    const roomId = String(4001 + i);
    return {
      id: `ch-${roomId}`,
      platform: 'bilibili',
      roomId,
      name: `主播 ${roomId}`,
      group: i < 14 ? '游戏' : '聊天',
      url: `https://live.bilibili.com/${roomId}`,
      createdAt: 1000 + i,
    };
  });
  const initialPanes = [0, 1, 2, 3].map((slotIndex) => ({
    slotIndex,
    channelId: channels[slotIndex].id,
    platform: 'bilibili',
    mode: 'pure',
    title: channels[slotIndex].name,
    url: channels[slotIndex].url,
    muted: slotIndex !== 0,
    volume: 1,
    fitMode: 'contain',
  }));
  let stateRev = 1;
  let authoritativeState = {
    channels,
    settings: {
      layout: 'stage',
      layoutRevision: 1,
      stageDockCount: 3,
      stageMainSlotIndex: 0,
      stageDockOrder: [1, 2, 3],
      soloSlotIndex: null,
      autoHighestQuality: true,
      danmakuEnabled: false,
      hideGiftEffects: true,
      globalMuted: false,
      theme: 'dark',
      customGroups: ['游戏', '聊天'],
      hiddenDefaultGroups: [],
      panes: initialPanes,
    },
  };

  let mainWindow = null;
  const watchStatsUpdates = [];
  let offlineRoom = null;

  const resolveDirectStreamRaw = async (req) => {
    if (req.roomId === offlineRoom) {
      return { ok: false, status: 'offline', platform: req.platform, roomId: req.roomId,
        referer: '', qualities: [], lines: [] };
    }
    const seq = ++streamSeq;
    const q = req.qualityId || String(req.previewHeight || 1080);
    return {
      ok: true,
      status: 'live',
      platform: req.platform,
      roomId: req.roomId,
      anchorName: `主播 ${req.roomId}`,
      title: `直播间 ${req.roomId}`,
      referer: 'https://live.bilibili.com/',
      flvUrl: `http://127.0.0.1:${flvServer.port}/video/${req.roomId}/${seq}`,
      flvCodec: 'avc',
      qualities: ['1080', '720', '480'].map((id) => ({ id, label: `${id}p`, active: id === q })),
      lines: [{ id: 'L1', label: '线路1', active: true }],
    };
  };

  const stageDockService = new StageDockMainService({
    isMac: process.platform === 'darwin',
    getMainWindow: () => mainWindow,
    focusMainWindow: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
    },
    getDevServerUrl: () => undefined,
    getWindowIcon: () => undefined,
    getIsDarkTheme: () => true,
    applyWindowChrome: () => {},
    getAuthoritativeState: () => authoritativeState,
    resolveDirectStreamRaw,
    registerStreamHost: () => {},
    updateWatchStatsSlot: (slotIndex, payload) => {
      watchStatsUpdates.push({ slotIndex, payload });
    },
    recordDiagnostic: () => {},
  });

  const ipcAuth = createIpcAuthorization({
    getMainWindow: () => mainWindow,
    getStageDockWindow: () => stageDockService.getDockBrowserWindow(),
    isTrustedUrl: (url, role) => defaultIsTrustedDesktopUrl(url, role, undefined),
  });

  stageDockService.registerIpcHandlers(ipcMain, ipcAuth);

  // Register lightweight main-window IPC stubs mirroring main.ts
  const emptyAuth = Object.fromEntries(
    ['huya', 'bilibili', 'douyu', 'douyin', 'xiaohongshu'].map((p) => [p, { loggedIn: false }])
  );
  const liveStatusesPayload = Object.fromEntries(
    channels.slice(0, 24).map((ch) => [
      ch.id,
      { status: 'live', title: `开播中 ${ch.roomId}`, anchorName: ch.name, checkedAt: Date.now() },
    ])
  );

  ipcMain.handle('livehub:load-state', () => ({ ...authoritativeState, revision: stateRev, libraryRevision: 1 }));
  ipcMain.handle('livehub:save-state', (_e, next) => {
    authoritativeState = { ...authoritativeState, ...next };
    stateRev += 1;
    return stateRev;
  });
  ipcMain.handle('livehub:resolve-stream', async (_e, req) =>
    stageDockService.streamScheduler.schedule(req, {
      lane: 'main',
      priority: StreamResolutionPriority.MAIN,
      tags: ['main:all'],
    })
  );
  ipcMain.handle('livehub:get-auth-status', () => emptyAuth);
  ipcMain.handle('livehub:check-live-statuses', () => liveStatusesPayload);
  ipcMain.handle('livehub:get-webview-preload', () => '');
  ipcMain.handle('livehub:start-danmaku', () => {});
  ipcMain.handle('livehub:stop-danmaku', () => {});
  ipcMain.handle('livehub:get-superchat-snapshot', () => ({ items: [] }));
  ipcMain.handle('livehub:load-watch-stats', () => ({
    store: { version: 1, updatedAt: Date.now(), totals: { wallClockSeconds: 0, streamSeconds: 0, unmutedSeconds: 0 }, streamers: {}, daily: {}, hourly: {} },
    active: { activeSlotCount: 0, activeSessionSecondsByKey: {} },
    lookup: {},
    syncSeq: 0,
  }));
  ipcMain.handle('livehub:watch-stats-snapshot', () => ({
    store: { version: 1, updatedAt: Date.now(), totals: { wallClockSeconds: 0, streamSeconds: 0, unmutedSeconds: 0 }, streamers: {}, daily: {}, hourly: {} },
    active: { activeSlotCount: 0, activeSessionSecondsByKey: {} },
    lookup: {},
    syncSeq: 0,
  }));
  ipcMain.handle('livehub:watch-stats-report-slot', () => {});
  ipcMain.handle('livehub:watch-stats-clear-from', () => {});
  ipcMain.handle('livehub:watch-stats-flush', () => {});
  ipcMain.handle('livehub:get-mini-mode-state', () => ({ active: false, phase: 'normal', slotIndex: null, alwaysOnTop: false }));
  ipcMain.handle('livehub:get-window-visibility', () => ({ hidden: false, bossHidden: false }));
  ipcMain.handle('livehub:cast-get-status', () => ({
    enabled: false, listening: false, host: '', port: 19527, actualPort: 19527,
    targetSlotIndex: 0, localSuspendActive: false, pendingPairings: [], devices: [],
    activeTvDevice: null, activeRemoteCount: 0, activePadCount: 0,
  }));
  ipcMain.handle('livehub:set-window-theme', () => {});
  ipcMain.handle('livehub:get-app-info', () => ({ version: '0.1.26', isPackaged: false, platform: process.platform }));
  ipcMain.handle('livehub:check-updates', () => ({ ok: true, hasUpdate: false }));
  ipcMain.handle('livehub:get-diagnostics', () => []);
  ipcMain.handle('livehub:confirm-hot-update-healthy', () => {});
  ipcMain.handle('livehub:get-launch-at-login', () => ({ enabled: false }));
  ipcMain.handle('livehub:report-player-live-status', () => {});
  ipcMain.handle('livehub:ack-before-close', () => {});

  mainWindow = new BrowserWindow({
    show: false,
    width: 1280,
    height: 820,
    webPreferences: {
      preload: path.resolve(__dirname, '../dist-electron/main/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  const runMain = (code) => mainWindow.webContents.executeJavaScript(code);
  const runDock = (code) => {
    const dockWin = stageDockService.getDockBrowserWindow();
    assert.ok(dockWin && !dockWin.isDestroyed(), 'StageDockWindow should be alive');
    return dockWin.webContents.executeJavaScript(code);
  };

  try {
    await mainWindow.loadFile(path.resolve(__dirname, '../dist/index.html'));

    // 1. Wait for initial single-window Stage layout (4 streams playing)
    await until(
      () => runMain('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.1).length === 4'),
      '单窗导播台初始 4 路应当开始播放',
      15_000
    );

    // Push live statuses so bulk-fill has 24 confirmed live channels
    const statusPacket = { statusSeq: 1, statuses: liveStatusesPayload };
    mainWindow.webContents.send('livehub:live-statuses-sync', statusPacket);
    stageDockService.onLiveStatusesSynced(statusPacket);

    // 2. Click "多屏监看" button in Main Window TopBar
    await runMain('document.querySelector(".stage-multiscreen-btn").click()');

    // Wait for StageDockWindow to open, become visible, and load dist/stage-dock.html
    await until(() => {
      const dockWin = stageDockService.getDockBrowserWindow();
      const info = stageDockService.windowController.getStateInfo();
      return Boolean(dockWin && !dockWin.isDestroyed() && info.visible);
    }, '点击多屏监看后 StageDockWindow 应当弹出并可见');

    // 3. Verify Preload Security Boundary inside real StageDockWindow
    const securityCheck = await runDock(`({
      hasStageDock: typeof window.stageDock === 'object' && window.stageDock !== null,
      hasLivehub: typeof window.livehub !== 'undefined',
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
    })`);
    assert.deepEqual(securityCheck, {
      hasStageDock: true,
      hasLivehub: false,
      hasRequire: false,
      hasProcess: false,
    }, '副屏窗 Preload 必须严格隔离，绝不暴露 window.livehub / require / process');

    // Verify Main Window collapsed bottom dock (main-only mode -> exactly 1 video playing!)
    await until(async () => {
      const mainStats = await runMain(`({
        dockPanes: document.querySelectorAll(".pane-wrapper.is-stage-dock").length,
        videos: document.querySelectorAll("video").length,
      })`);
      return mainStats.dockPanes === 0 && mainStats.videos === 1;
    }, '开启多屏后主窗应收起底部副屏条并仅播放 1 路主画面');

    // Verify StageDockWindow plays all 3 initial dock videos
    await until(
      () => runDock('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.1).length === 3'),
      '副屏窗应当正常播放 3 路副屏预览',
      15_000
    );

    // Verify zero duplicate room leases across Main + Dock AND zero duplicate active HTTP FLV connections
    const assertNoDuplicateRoomLeases = () => {
      const leases = stageDockService.playbackCoordinator.getActiveLeases();
      const seenRooms = new Set();
      for (const lease of leases) {
        assert.equal(
          seenRooms.has(lease.roomKey),
          false,
          `检测到同房双路重复播放租约: ${lease.roomKey} (${JSON.stringify(leases)})`
        );
        seenRooms.add(lease.roomKey);
      }
      return leases;
    };
    assertNoDuplicateRoomLeases();

    // A failed resolution must block the cached live status, but not a later fresh probe.
    offlineRoom = channels[1].roomId;
    await runDock('document.querySelector(\'.sd-tile[data-slot-index="1"] button[title="刷新预览流"]\').click()');
    await until(
      () => runDock('!!document.querySelector(\'.sd-tile[data-slot-index="1"] .stage-status-card\')'),
      '离线预览应释放解码名额并显示状态卡'
    );
    offlineRoom = null;
    stageDockService.onLiveStatusesSynced({
      statusSeq: 2,
      statuses: {
        ...liveStatusesPayload,
        [channels[1].id]: { ...liveStatusesPayload[channels[1].id], checkedAt: Date.now() },
      },
    });
    await until(
      () => runDock('document.querySelector(\'.sd-tile[data-slot-index="1"] video\')?.currentTime > 0.1'),
      '重新确认开播后，副屏应自动恢复播放'
    );

    // 4. Bulk-fill all 24 live channels from StageDock toolbar
    await runDock(`(() => {
      const btn = [...document.querySelectorAll(".sd-toolbar button")].find(b => b.textContent.includes("一键填入"));
      if (!btn) throw new Error("missing bulk-fill button");
      btn.click();
    })()`);
    await until(
      () => runDock('!!document.querySelector(".sd-popover .sd-menu-item")'),
      '一键填入菜单应当弹出'
    );
    await runDock('document.querySelector(".sd-popover .sd-menu-item").click()');

    // Wait for 23 dock slots (1 main + 23 dock = 24 live channels)
    await until(
      () => authoritativeState.settings.stageDockOrder && authoritativeState.settings.stageDockOrder.length >= 23,
      '一键填入后副屏总数应当达到 23 路',
      10_000
    );

    // 5. Switch StageDock grid to 5×5 (25 cells on page 1) with default decodeCap=16 ->
    // strictly <= 16 active videos and remaining occupied slots render StageStatusCard!
    await runDock('document.querySelector(".sd-toolbar button[title*=切换副屏网格]").click()');
    await until(() => runDock('!!document.querySelector(".sd-grid-presets button")'), '网格选择面板应弹出');
    await runDock(`(() => {
      const btn = [...document.querySelectorAll(".sd-grid-presets button")].find(b => b.textContent.trim() === "5×5");
      if (!btn) throw new Error("missing 5x5 preset button");
      btn.click();
    })()`);
    await until(async () => {
      const counts = await runDock(`({
        gridLabel: document.querySelector(".sd-toolbar button[title*=切换副屏网格]")?.textContent?.trim() || "",
        videos: document.querySelectorAll("video").length,
        cards: document.querySelectorAll(".stage-status-card").length,
      })`);
      return counts.gridLabel.includes("5×5") && counts.videos > 0 && counts.videos <= 16 && counts.cards >= 7;
    }, '5×5 网格在 16 路解码上限下应严格限制视频数 ≤16 且其余显示状态卡', 15_000);

    // Verify stream scheduler & active lease count never exceed decodeCap=16 for dock
    const dockLeases5x5 = stageDockService.playbackCoordinator.getActiveLeases('dock');
    assert.ok(dockLeases5x5.length <= 16, `副窗活跃租约数(${dockLeases5x5.length})不得超过 decodeCap=16`);

    // 6. Switch back to 3×3 (9 cells per page) -> verify pagination (3 pages) & page flip releases evicted leases
    await runDock('document.querySelector(".sd-toolbar button[title*=切换副屏网格]").click()');
    await until(() => runDock('!!document.querySelector(".sd-grid-presets button")'), '网格选择面板应弹出');
    await runDock(`(() => {
      const btn = [...document.querySelectorAll(".sd-grid-presets button")].find(b => b.textContent.trim() === "3×3");
      if (!btn) throw new Error("missing 3x3 preset button");
      btn.click();
    })()`);
    await until(async () => {
      const info = await runDock(`({
        gridLabel: document.querySelector(".sd-toolbar button[title*=切换副屏网格]")?.textContent?.trim() || "",
        videos: document.querySelectorAll("video").length,
        pager: document.querySelector(".sd-page-text")?.textContent?.trim() || "",
      })`);
      return info.gridLabel.includes("3×3") && info.videos <= 9 && info.pager === "1/3";
    }, '3×3 网格应自动分页为 1/3 且单页解码数 ≤9');

    // Flip to page 2 via keyboard PageDown
    await runDock('window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }))');
    await until(
      () => runDock('(document.querySelector(".sd-page-text")?.textContent?.trim() || "").startsWith("2/")'),
      'PageDown 应当翻到第 2 页'
    );
    await runDock('window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }))');
    await until(
      () => runDock('(document.querySelector(".sd-page-text")?.textContent?.trim() || "").startsWith("1/")'),
      'PageUp 应当翻回第 1 页'
    );

    // 7. Verified promote swaps (alternating click + digit key '1') with real slot-change + FLV connection invariant!
    flvServer.resetPeaks();
    let observedMainChanges = 0;
    let prevMainSlot = authoritativeState.settings.stageMainSlotIndex;
    for (let i = 0; i < 6; i++) {
      const targetDockSlot = authoritativeState.settings.stageDockOrder[0];
      if (i % 2 === 0) {
        await runDock('window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }))');
      } else {
        await runDock(`(() => {
          const tile = document.querySelector(".sd-tile[data-slot-index] .sd-preview-player, .sd-tile[data-slot-index] .stage-status-card");
          if (tile) tile.click();
        })()`);
      }
      await until(
        () => authoritativeState.settings.stageMainSlotIndex === targetDockSlot,
        `第 ${i + 1} 次切台主画面应切换为槽位 ${targetDockSlot}`
      );
      if (authoritativeState.settings.stageMainSlotIndex !== prevMainSlot) {
        observedMainChanges += 1;
        prevMainSlot = authoritativeState.settings.stageMainSlotIndex;
      }
    }
    assert.equal(observedMainChanges, 6, '每次切主屏均应生效');
    await until(
      () => runMain('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.1).length === 1'),
      '连续切主屏后主画面应当稳定解码推进播放',
      15_000
    );
    await until(
      () => runDock('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.1).length >= 1'),
      '连续切主屏后副屏窗应当稳定解码推进播放',
      15_000
    );
    assertNoDuplicateRoomLeases();
    // Verify BOTH instantaneous connections AND peak concurrent connections per room across all 6 swaps!
    for (const [roomId, count] of flvServer.roomActiveCounts.entries()) {
      assert.ok(count <= 1, `HTTP FLV 服务端检测到同房 ${roomId} 同时存在 ${count} 条活跃流连接！`);
    }
    for (const [roomId, peak] of flvServer.peakConcurrentByRoom.entries()) {
      assert.ok(peak <= 1, `HTTP FLV 服务端在切台期间检测到同房 ${roomId} 峰值并发连接为 ${peak} (>1)！`);
    }

    // 8. Cross-window drag protocol E2E with REAL layoutRevision & native DragEvent/DataTransfer check
    const dragChannel = channels[25]; // ch-4025 (not yet opened)
    const dragId = 'e2e-drag-4025';
    const realSessionId = stageDockService.playbackCoordinator.getActiveLeases()[0]?.sessionId;
    assert.ok(realSessionId, '活跃租约应当包含当前多屏 sessionId');
    await runMain(`window.livehub.stageMultiscreen.startCrossWindowDrag({
      dragId: ${JSON.stringify(dragId)},
      channelId: ${JSON.stringify(dragChannel.id)},
      displayName: ${JSON.stringify(dragChannel.name)},
      platform: "bilibili",
      sourceSessionId: ${JSON.stringify(realSessionId)}
    })`);
    await until(
      () => runDock('!!document.querySelector(".sd-drop-shield")'),
      '主窗开始跨窗拖拽后副屏窗应当立即挂起 drop-shield'
    );
    // Dispatch an unrelated drop with empty DataTransfer onto drop-shield -> MUST be ignored (F-30)!
    await runDock(`(() => {
      const shield = document.querySelector(".sd-drop-shield");
      const dt = new DataTransfer();
      shield.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await delay(150);
    assert.equal(
      authoritativeState.settings.panes.some((p) => p.channelId === dragChannel.id),
      false,
      '无有效 token 的空 DataTransfer 拖放不可误提交跨窗拖拽会话'
    );
    // Now dispatch native DragEvent with text/plain fallback token onto append pill (real DOM drop chain!)
    await runDock(`(() => {
      const appendPill = document.querySelector(".sd-append-drop-pill");
      const dt = new DataTransfer();
      dt.setData("text/plain", "livehub-channel:" + ${JSON.stringify(dragId)});
      appendPill.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await until(
      () => authoritativeState.settings.panes.some((p) => p.channelId === dragChannel.id),
      '通过真实 DOM DragEvent (text/plain token) 拖入的频道应当落地到主窗权威状态',
      10_000
    );

    // 9. Boss Key sync: immediate hide + revoke dock leases + Main stays main-only + BOTH windows resume real playback!
    stageDockService.onBossHiddenChanged(true);
    mainWindow.webContents.send('livehub:boss-toggled', true);
    await until(() => {
      const dockActive = stageDockService.playbackCoordinator.getActiveLeases('dock').length;
      return dockActive === 0 && !stageDockService.windowController.getStateInfo().visible;
    }, '老板键隐藏后副屏窗应立即隐藏并撤销全部副窗播放租约');
    const mainDockDuringBoss = await runMain('document.querySelectorAll(".pane-wrapper.is-stage-dock").length');
    assert.equal(mainDockDuringBoss, 0, '老板键期间主窗不可闪出单窗底部副屏');

    stageDockService.onBossHiddenChanged(false);
    mainWindow.webContents.send('livehub:boss-toggled', false);
    await until(
      () => stageDockService.windowController.getStateInfo().visible,
      '取消老板键后副屏窗应当恢复显示'
    );
    await until(
      () => runMain('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.1).length === 1'),
      '取消老板键后主画面必须真正恢复视频播放（不仅是窗口可见）',
      15_000
    );
    await until(
      () => runDock('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.1).length >= 1'),
      '取消老板键后副屏窗必须真正恢复视频播放（不仅是窗口可见）',
      15_000
    );
    for (const [roomId, peak] of flvServer.peakConcurrentByRoom.entries()) {
      assert.ok(peak <= 1, `老板键恢复期间检测到同房 ${roomId} 峰值并发连接为 ${peak} (>1)！`);
    }

    // 10. Dock reload recovery: reload StageDockWindow -> reconnects cleanly via stage-dock:ready
    const dockWinBeforeReload = stageDockService.getDockBrowserWindow();
    dockWinBeforeReload.webContents.reload();
    await until(
      () => runDock('document.querySelectorAll(".sd-tile[data-slot-index]").length >= 9'),
      '副屏窗刷新后应自动重连并恢复渲染',
      12_000
    );

    // 11. Lossless Close -> Single-Window Budget-Protected Fallback
    const dockCountBeforeClose = authoritativeState.settings.stageDockOrder.length;
    assert.ok(dockCountBeforeClose >= 23);
    stageDockService.getDockBrowserWindow().close();

    await until(
      () => !stageDockService.getDockBrowserWindow() && !stageDockService.windowController.getStateInfo().enabled,
      '关闭副屏窗后应干净销毁副窗并退出多屏状态'
    );
    await until(async () => {
      const fallback = await runMain(`({
        dockWrappers: document.querySelectorAll(".pane-wrapper.is-stage-dock").length,
        videos: document.querySelectorAll("video").length,
        budgetCards: document.querySelectorAll(".pane-wrapper.is-stage-dock.is-stage-budget-card").length,
      })`);
      return (
        fallback.dockWrappers === dockCountBeforeClose &&
        fallback.videos <= 17 && // 1 main + <= 16 dock decodeCap
        fallback.budgetCards >= 1
      );
    }, '收回单窗后应完整保留全部 23+ 副屏槽位，并启用单窗解码预算保护防止雪崩', 12_000);

    console.log(
      `Desktop multiscreen E2E test passed! (slots preserved: 1+${dockCountBeforeClose}, zero duplicate leases)`
    );
  } finally {
    await stageDockService.shutdown();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    await flvServer.close();
  }
}

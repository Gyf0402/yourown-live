const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');

const { CastServer } = require('../dist-electron/main/cast-server.js');
const { DanmakuManager } = require('../dist-electron/main/danmaku-manager.js');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');
const {
  createIpcAuthorization,
  defaultIsTrustedDesktopUrl,
} = require('../dist-electron/main/ipc-authorization.js');

function httpGetStatus(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'] || '' }));
    });
    req.on('error', reject);
  });
}

function makeWindow(url, destroyed = false) {
  const mainFrame = { url };
  const subFrame = { url: 'https://evil.example/frame.html' };
  const wc = {
    mainFrame,
    isDestroyed: () => destroyed,
  };
  return {
    win: {
      isDestroyed: () => destroyed,
      webContents: wc,
    },
    mainEvent: { sender: wc, senderFrame: mainFrame },
    subFrameEvent: { sender: wc, senderFrame: subFrame },
  };
}

test('IPC 鉴权严格隔离主窗与副窗权限，拒绝子 frame、已销毁窗口与非法来源 URL', () => {
  const main = makeWindow('file:///app/dist/index.html');
  const dock = makeWindow('file:///app/dist/stage-dock.html');
  const destroyedDock = makeWindow('file:///app/dist/stage-dock.html', true);

  let currentDock = dock.win;
  const auth = createIpcAuthorization({
    getMainWindow: () => main.win,
    getStageDockWindow: () => currentDock,
    isTrustedUrl: (url, role) => defaultIsTrustedDesktopUrl(url, role, 'http://localhost:5173'),
  });

  // Main window passes main check, fails dock check
  assert.equal(auth.isMainWindowFrame(main.mainEvent), true);
  assert.equal(auth.isStageDockFrame(main.mainEvent), false);
  assert.equal(auth.isTrustedDesktopFrame(main.mainEvent), true);

  // StageDock window passes dock check, STRICTLY fails main check (cannot call saveState/cookies/updates!)
  assert.equal(auth.isStageDockFrame(dock.mainEvent), true);
  assert.equal(auth.isMainWindowFrame(dock.mainEvent), false);
  assert.throws(() => auth.assertMainWindowFrame(dock.mainEvent, 'save-state'), /Unauthorized/);

  // Sub-frame from either window is rejected
  assert.equal(auth.isMainWindowFrame(main.subFrameEvent), false);
  assert.equal(auth.isStageDockFrame(dock.subFrameEvent), false);

  // Destroyed window is rejected
  currentDock = destroyedDock.win;
  assert.equal(auth.isStageDockFrame(destroyedDock.mainEvent), false);

  // URL trust helper allows dev & packaged entries only for matching role
  assert.equal(defaultIsTrustedDesktopUrl('http://localhost:5173/', 'main', 'http://localhost:5173'), true);
  assert.equal(defaultIsTrustedDesktopUrl('http://localhost:5173/stage-dock.html', 'main', 'http://localhost:5173'), false);
  assert.equal(defaultIsTrustedDesktopUrl('http://localhost:5173/stage-dock.html', 'stage-dock', 'http://localhost:5173'), true);
  assert.equal(defaultIsTrustedDesktopUrl('http://localhost:5173/', 'stage-dock', 'http://localhost:5173'), false);
  assert.equal(defaultIsTrustedDesktopUrl('https://evil.example/stage-dock.html', 'stage-dock', 'http://localhost:5173'), false);
});

test('LAN CastServer 严格隔离 /stage-dock* 路由返回 404，同时保持 /tv.html /pad.html /remote.html 200', async (t) => {
  const distDir = path.resolve(__dirname, '../dist');
  // Ensure dist/stage-dock.html actually exists on disk so the test verifies real allowlist blocking
  assert.equal(fs.existsSync(path.join(distDir, 'stage-dock.html')), true);

  let state = {
    channels: [],
    settings: {
      layout: 'stage',
      stageDockCount: 3,
      stageMainSlotIndex: 0,
      globalMuted: false,
      soloSlotIndex: null,
      panes: Array.from({ length: 4 }, (_, i) => ({
        slotIndex: i,
        channelId: null,
        platform: null,
        url: '',
        title: `窗口 ${i + 1}`,
        muted: i !== 0,
        mode: 'pure',
      })),
    },
  };

  const watchStatsTracker = new WatchStatsTracker({ loadStats: async () => null });
  await watchStatsTracker.hydrate();
  const danmakuManager = new DanmakuManager({
    emitBatch: () => {},
    emitStatus: () => {},
    getSession: () => ({ cookies: { get: async () => [] } }),
  });

  const castServer = new CastServer({
    distDir,
    getPersistedState: () => state,
    mutatePersistedState: (mutator) => {
      state = mutator(state);
    },
    resolveStream: async () => ({
      ok: false,
      platform: 'huya',
      roomId: '',
      status: 'offline',
      referer: '',
      qualities: [],
      lines: [],
      error: 'offline',
    }),
    danmakuManager,
    watchStatsTracker,
    allowLoopbackBindForTest: true,
    proxyOptions: { allowLoopbackForTest: true },
  });

  t.after(async () => {
    await castServer.shutdown();
    danmakuManager.stopAll();
    watchStatsTracker.dispose();
  });

  const status = await castServer.updateConfig({
    enabled: true,
    bindAddress: '127.0.0.1',
    port: 29627,
  });
  assert.equal(status.listening, true);
  const port = status.actualPort;
  assert.ok(port > 0);

  // Allowed LAN cast entries return 200
  for (const allowedPath of ['/tv.html', '/pad.html', '/remote.html']) {
    const res = await httpGetStatus(port, allowedPath);
    assert.equal(res.status, 200, `Expected 200 for ${allowedPath}`);
  }

  // Desktop-only StageDock and Main entries MUST return 404 over LAN
  const stageDockHtml = fs.readFileSync(path.join(distDir, 'stage-dock.html'), 'utf-8');
  const stageDockJsMatch = stageDockHtml.match(/assets\/stageDock-[\w.-]+\.js/);
  const blockedPaths = [
    '/stage-dock',
    '/stage-dock.html',
    '/stage-dock/index.html',
    '/src/stage-dock/main.tsx',
    '/index.html',
    ...(stageDockJsMatch ? [`/${stageDockJsMatch[0]}`] : []),
  ];
  for (const blockedPath of blockedPaths) {
    const res = await httpGetStatus(port, blockedPath);
    assert.equal(res.status, 404, `Expected 404 for ${blockedPath}, got ${res.status}`);
  }
});

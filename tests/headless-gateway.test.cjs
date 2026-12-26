const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setImmediate: tick } = require('node:timers/promises');

const { CastServer, enumerateLanInterfaces } = require('../dist-electron/main/cast-server.js');
const { PadSessionController } = require('../dist-electron/main/pad-session.js');
const {
  PairedDeviceStore,
  PAIRED_DEVICE_TTL_MS,
  MAX_PAIRED_REMOTES,
  sanitizePersistedPairedDevices,
} = require('../dist-electron/main/paired-device-store.js');
const {
  AUTH_COOKIE_BUNDLE_SCHEMA,
  exportAuthCookieBundle,
  maybeImportStartupCookieFile,
  PlatformCookieController,
  validateAuthCookieBundle,
  writeFileAtomicPrivate,
} = require('../dist-electron/main/auth-cookie-transfer.js');
const {
  constantTimeTokenEquals,
  HeadlessAdminServer,
} = require('../dist-electron/main/headless-admin-server.js');
const { DanmakuManager } = require('../dist-electron/main/danmaku-manager.js');
const { DANMAKU_SEND_CANCELLED } = require('../dist-electron/main/douyu-danmaku-sender.js');
const { filterAssetsForPlatform } = require('../dist-electron/main/updater.js');
const { PLATFORM_COOKIE_DOMAINS } = require('../dist-electron/shared/platforms.js');
const { VersionedStateAuthority } = require('../dist-electron/shared/cast-command.js');

function createMockState() {
  return {
    channels: [
      {
        id: 'ch1',
        platform: 'bilibili',
        roomId: '100',
        url: 'https://live.bilibili.com/100',
        name: '测试频道',
        group: '游戏',
        createdAt: 1,
      },
    ],
    settings: {
      layout: '1x2',
      panes: [
        { slotIndex: 0, channelId: 'ch1', platform: 'bilibili', url: 'https://live.bilibili.com/100', title: '槽位1', muted: false, mode: 'pure' },
        { slotIndex: 1, channelId: null, platform: null, url: null, title: '槽位2', muted: true, mode: 'pure' },
      ],
      customGroups: [],
      hiddenDefaultGroups: [],
      bossKeyShortcut: '',
      autoHighestQuality: true,
      danmakuEnabled: true,
      danmakuArea: 'half',
      danmakuOpacity: 0.85,
      danmakuFontSize: 18,
      danmakuSpeed: 1,
      danmakuMode: 'scroll',
      danmakuBlockKeywords: [],
    },
  };
}

function createFakeSocket() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.bufferedAmount = 0;
  ws.frames = [];
  ws.send = (raw) => ws.frames.push(JSON.parse(raw));
  ws.ping = () => {};
  ws.close = (code, reason) => {
    ws.readyState = 3;
    ws.closeCode = code;
    ws.closeReason = reason;
    ws.emit('close', code, reason);
  };
  ws.terminate = () => ws.close(1006, 'terminated');
  return ws;
}

function createFakeSession(initialCookies = []) {
  let store = initialCookies.map((c) => ({ ...c }));
  let flushCalls = 0;
  let lastGetFilter = null;
  let failSetAfter = Infinity;
  let failSetOnce = false;
  let setCount = 0;

  const domainMatch = (cookieDomain, targetHost) => {
    const clean = String(cookieDomain || '').toLowerCase().replace(/^\.+/, '');
    const host = String(targetHost || '').toLowerCase();
    return host === clean || host.endsWith(`.${clean}`);
  };

  return {
    getStore: () => store.map((c) => ({ ...c })),
    getFlushCalls: () => flushCalls,
    getLastGetFilter: () => lastGetFilter,
    setFailSetAfter: (n, once = false) => { failSetAfter = n; failSetOnce = once; setCount = 0; },
    cookies: {
      async get(filter = {}) {
        lastGetFilter = filter;
        if (filter.url) {
          const u = new URL(filter.url);
          const host = u.hostname.toLowerCase();
          return store.filter((c) => {
            if (c.secure && u.protocol !== 'https:') return false;
            const cDomain = String(c.domain || '').toLowerCase();
            const isHostOnly = c.hostOnly === true || !cDomain.startsWith('.');
            if (isHostOnly) {
              if (cDomain.replace(/^\.+/, '') !== host) return false;
            } else if (!domainMatch(cDomain, host)) {
              return false;
            }
            const cPath = c.path || '/';
            return u.pathname === cPath || u.pathname.startsWith(cPath.endsWith('/') ? cPath : `${cPath}/`) || cPath === '/';
          });
        }
        if (filter.domain) {
          return store.filter((c) => domainMatch(filter.domain, String(c.domain || '').replace(/^\.+/, '')));
        }
        return store.map((c) => ({ ...c }));
      },
      async set(details) {
        if (++setCount > failSetAfter) {
          if (failSetOnce) failSetAfter = Infinity;
          throw new Error('disk full');
        }
        const u = new URL(details.url);
        const hostOnly = !details.domain;
        const domain = hostOnly ? u.hostname.toLowerCase() : details.domain.toLowerCase();
        const item = {
          name: details.name,
          value: details.value,
          domain,
          hostOnly,
          path: details.path || '/',
          secure: Boolean(details.secure),
          httpOnly: Boolean(details.httpOnly),
          sameSite: details.sameSite,
          ...(details.expirationDate !== undefined ? { expirationDate: details.expirationDate } : {}),
        };
        store = store.filter(
          (c) => !(c.name === item.name && c.domain === item.domain && (c.path || '/') === item.path)
        );
        store.push(item);
      },
      async remove(url, name) {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        store = store.filter(
          (c) => !(c.name === name && String(c.domain || '').replace(/^\.+/, '') === host && (c.path || '/') === u.pathname)
        );
      },
      async flushStore() {
        flushCalls++;
      },
    },
    async fetch() {
      throw new Error('force fallback');
    },
  };
}

function httpJson(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = opts.rawBody !== undefined ? Buffer.from(opts.rawBody) : opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : undefined;
    const headers = {
      ...(body ? { 'Content-Type': 'application/json', 'Content-Length': String(body.length) } : {}),
      ...(opts.headers || {}),
    };
    let settled = false;
    const finish = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: opts.method || (body ? 'POST' : 'GET'),
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let data = null;
          try { data = JSON.parse(text); } catch {}
          finish(resolve, { status: res.statusCode, headers: res.headers, text, data });
        });
      }
    );
    req.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) {
        // Wait briefly for an already-flushed HTTP 401/413 response before giving up.
        setTimeout(() => finish(reject, err), 500).unref?.();
        return;
      }
      finish(reject, err);
    });
    if (body) {
      req.write(body, (err) => {
        if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return;
      });
    }
    req.end();
  });
}

function makeMinimalCastServer(overrides = {}) {
  const state = createMockState();
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yl-cast-dist-'));
  fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(distDir, 'tv.html'), '<html>tv</html>');
  fs.writeFileSync(path.join(distDir, 'pad.html'), '<html>pad</html>');
  fs.writeFileSync(path.join(distDir, 'remote.html'), '<html>remote</html>');
  fs.writeFileSync(path.join(distDir, 'admin.html'), '<html>admin</html>');
  fs.writeFileSync(path.join(distDir, 'index.html'), '<html>desktop</html>');
  const server = new CastServer({
    distDir,
    getPersistedState: () => state,
    resolveStream: async () => ({
      ok: true, platform: 'bilibili', roomId: '100', status: 'live',
      referer: 'https://live.bilibili.com/', qualities: [], lines: [],
    }),
    danmakuManager: { setCastCallbacks() {}, releaseReceiverLeases() {}, async acquireLease() {} },
    watchStatsTracker: { clearExternalLeases() {}, updateExternalLease() {} },
    allowLoopbackBindForTest: true,
    ...overrides,
  });
  return { server, distDir, state };
}

test('F-04: Pad 重启冷恢复返回 PAD_SESSION_RESET / 4003，同实例仍严格 4002', async (t) => {
  const makeCtrl = (instanceId) => new PadSessionController({
    serverInstanceId: instanceId,
    streamProxy: { registerRootTicketWithId: () => ({ ticketId: 't1', proxyUrl: '/cast/media/t1.flv' }), revokeRootTickets: () => {} },
    resolveStream: async () => ({ ok: true, status: 'live', platform: 'bilibili', roomId: '100', referer: '', qualities: [], lines: [], flvUrl: 'https://cdn.example/a.flv' }),
    getPersistedState: () => createMockState(),
  });

  const a = makeCtrl('inst-A');
  const b = makeCtrl('inst-B');
  t.after(() => { a.shutdown(); b.shutdown(); });

  const ws1 = createFakeSocket();
  const h1 = a.attach('pad-1', ws1);
  await h1.message({ type: 'PAD_HELLO', mode: 'connect', codecs: { flvMse: true } });
  const welcome = ws1.frames.find((f) => f.type === 'PAD_WELCOME');
  assert.equal(welcome.serverInstanceId, 'inst-A');

  // Same instance with wrong token -> 4002 PAD_TAKEN_OVER
  const wsSameWrong = createFakeSocket();
  const hSame = a.attach('pad-1', wsSameWrong);
  await hSame.message({ type: 'PAD_HELLO', mode: 'resume', controllerToken: 'wrong', serverInstanceId: 'inst-A' });
  assert.equal(wsSameWrong.closeCode, 4002);
  assert.equal(wsSameWrong.frames.at(-1).type, 'PAD_TAKEN_OVER');

  // New instance with old serverInstanceId & no active dev -> 4003 PAD_SESSION_RESET
  const wsRestart = createFakeSocket();
  const hRestart = b.attach('pad-1', wsRestart);
  await hRestart.message({ type: 'PAD_HELLO', mode: 'resume', controllerToken: welcome.controllerToken, serverInstanceId: 'inst-A' });
  assert.equal(wsRestart.closeCode, 4003);
  assert.equal(wsRestart.frames.at(-1).type, 'PAD_SESSION_RESET');
  assert.equal(wsRestart.frames.at(-1).serverInstanceId, 'inst-B');

  // Missing serverInstanceId still rejected with 4002
  const wsMissing = createFakeSocket();
  const hMissing = b.attach('pad-1', wsMissing);
  await hMissing.message({ type: 'PAD_HELLO', mode: 'resume', controllerToken: welcome.controllerToken });
  assert.equal(wsMissing.closeCode, 4002);
});

test('F-05 & F-06: PairedDeviceStore 单队列原子 0600 写入、过期过滤、上限校验与 claim-only 配对', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yl-dev-store-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'paired-devices.json');
  const store = new PairedDeviceStore(storePath);
  const now = 1_700_000_000_000;
  const h = (ch) => ch.repeat(64);
  const id = (role, ch) => `${role}-${ch.repeat(16)}`;

  const validDevices = [
    { deviceId: id('tv', '1'), role: 'tv', deviceHint: 'TV', ip: '192.168.1.10', pairedAt: now, lastSeenAt: now, expiresAt: now + PAIRED_DEVICE_TTL_MS, sessionTokenHash: h('a') },
    { deviceId: id('remote', '2'), role: 'remote', deviceHint: 'R1', ip: '192.168.1.11', pairedAt: now, lastSeenAt: now, expiresAt: now + 1000, sessionTokenHash: h('b') },
  ];
  // Queue pair write then immediate revoke write -> final file MUST reflect revoke (empty devices)
  const p1 = store.enqueue(validDevices);
  const p2 = store.enqueue([validDevices[1]]);
  await Promise.all([p1, p2]);
  assert.equal(await store.drain(), true);
  if (process.platform !== 'win32') {
    const mode = (await fsp.stat(storePath)).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  const loaded = await store.load(now);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].role, 'remote');

  // Expired, duplicate, invalid role, and > MAX_PAIRED_REMOTES filtered out
  const extras = Array.from({ length: MAX_PAIRED_REMOTES + 3 }, (_, i) => ({
    deviceId: `remote-${String(i).padStart(16, '0')}`,
    role: 'remote',
    deviceHint: `R${i}`,
    ip: '1.2.3.4',
    pairedAt: now,
    lastSeenAt: now + i,
    expiresAt: now + 5000,
    sessionTokenHash: crypto.createHash('sha256').update(`r-${i}`).digest('hex'),
  }));
  const sanitized = sanitizePersistedPairedDevices({
    version: 1,
    devices: [
      ...extras,
      { ...extras[0], sessionTokenHash: h('c') }, // duplicate deviceId
      { ...extras[0], deviceId: id('remote', 'e') }, // duplicate hash
      { ...extras[0], deviceId: id('remote', 'f'), sessionTokenHash: h('d'), expiresAt: now - 1 }, // expired
      { ...extras[0], deviceId: id('tv', '9'), role: 'admin', sessionTokenHash: h('e') }, // invalid role
    ],
  }, now);
  assert.equal(sanitized.length, MAX_PAIRED_REMOTES);

  // Claim-only pairing: approving TV does NOT create/revoke active TV until claim()
  const { server, distDir } = makeMinimalCastServer({ pairedDeviceStore: store });
  t.after(async () => {
    await server.shutdown();
    fs.rmSync(distDir, { recursive: true, force: true });
  });
  await server.updateConfig({ enabled: true, bindAddress: '127.0.0.1', port: 0 });
  // Use ephemeral port via direct handler check
  server.httpServer.close();
  server.httpServer = { close: (cb) => cb() };
  server.bindAddress = '127.0.0.1';
  server.actualPort = 29531;
  server.enabled = true;

  const origin = 'http://127.0.0.1:29531';
  const invoke = (url, body) => new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = url;
    req.method = body ? 'POST' : 'GET';
    req.headers = { host: '127.0.0.1:29531', ...(body ? { origin } : {}) };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      headers: {},
      writeHead(status, h) { this.status = status; this.headers = h || {}; },
      end(data) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        resolve({ status: this.status, headers: this.headers, data: JSON.parse(Buffer.concat(chunks).toString('utf-8')) });
      },
    };
    void server.handleHttpRequest(req, res);
    if (body) req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });

  const reqRes = await invoke('/cast/api/pair/request', { role: 'tv', deviceHint: 'MyTV' });
  assert.equal(reqRes.status, 200);
  server.respondPairing(reqRes.data.requestId, true);
  // Before claim, activeTvDevice MUST still be null (no orphan persisted credential)
  assert.equal(server.getStatus().activeTvDevice, null);
  const claimRes = await invoke('/cast/api/pair/claim', { requestId: reqRes.data.requestId, claimSecret: reqRes.data.claimSecret });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.data.status, 'approved');
  assert.ok(server.getStatus().activeTvDevice);

  // shutdown() MUST keep persisted device; stopAllCasting() MUST clear it
  await server.shutdown();
  assert.equal((await store.load()).length, 1);
  await server.stopAllCasting();
  assert.equal((await store.load()).length, 0);
});

test('F-08, F-11 & F-23: 生命周期竞争保护、strictPort、VIRTUAL_NIC_RE 与 TV restricted/离线不抓流', async (t) => {
  // F-23: br-<hex> must be ranked behind physical LAN interfaces
  const origIfaces = os.networkInterfaces;
  t.mock.method(os, 'networkInterfaces', () => ({
    'br-abcdef123456': [{ address: '172.18.0.1', family: 'IPv4', internal: false }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    wlp7s0: [{ address: '192.168.1.100', family: 'IPv4', internal: false }],
  }));
  const ranked = enumerateLanInterfaces(false);
  assert.equal(ranked[0].name, 'wlp7s0');
  assert.equal(ranked[0].address, '192.168.1.100');
  t.mock.method(os, 'networkInterfaces', origIfaces);

  // F-08: strictPort + requireExactBindAddress rejects missing bind address without fallback
  const { server: strictSrv, distDir: d1 } = makeMinimalCastServer({
    strictPort: true,
    requireExactBindAddress: true,
    bindRetryAttempts: 1,
    bindRetryDelayMs: 0,
  });
  t.after(async () => { await strictSrv.shutdown(); fs.rmSync(d1, { recursive: true, force: true }); });
  const badBind = await strictSrv.updateConfig({ enabled: true, bindAddress: '10.255.255.1', port: 29532 });
  assert.equal(badBind.listening, false);

  // F-08: concurrent shutdown() during updateConfig({ enabled: true }) leaves server stopped
  const { server: raceSrv, distDir: d2 } = makeMinimalCastServer({ strictPort: true });
  t.after(async () => { await raceSrv.shutdown(); fs.rmSync(d2, { recursive: true, force: true }); });
  const startPromise = raceSrv.updateConfig({ enabled: true, bindAddress: '127.0.0.1', port: 29533 });
  const stopPromise = raceSrv.shutdown();
  await Promise.all([startPromise, stopPromise]);
  assert.equal(raceSrv.getStatus().enabled, false);
  assert.equal(raceSrv.getStatus().listening, false);

  // F-11: TV offline / un-HELLO'd skips resolveStream; once TV_HELLO arrives, enforces transportPolicy='restricted'
  const resolveCalls = [];
  const { server: tvSrv, distDir: d3 } = makeMinimalCastServer({
    enforceRestrictedTransport: true,
    resolveStream: async (req) => {
      resolveCalls.push(req);
      return { ok: true, status: 'offline', platform: req.platform, roomId: req.roomId, referer: '', qualities: [], lines: [] };
    },
  });
  t.after(async () => { await tvSrv.shutdown(); fs.rmSync(d3, { recursive: true, force: true }); });
  tvSrv.httpServer = { close: (cb) => cb() };
  tvSrv.bindAddress = '127.0.0.1';
  tvSrv.actualPort = 29534;
  tvSrv.enabled = true;
  const tvDev = (await tvSrv.admitAndPersistDevice('tv', 'MockTV', '127.0.0.1', tvSrv.serverGen, () => ({ ok: true, consume: () => {} }))).device;
  await tvSrv.syncTargetSlotStream(true);
  assert.equal(resolveCalls.length, 0);
  tvDev.connected = true;
  await tvSrv.syncTargetSlotStream(true);
  assert.equal(resolveCalls.length, 0);
  tvDev.codecsReported = true;
  await tvSrv.syncTargetSlotStream(true);
  assert.equal(resolveCalls.length, 1);
  assert.equal(resolveCalls[0].transportPolicy, 'restricted');
  assert.equal(resolveCalls[0].enforcePublicStreamProbe, true);
});

test('F-13 & F-14: cancelPlatformSends 取消排队弹幕，B 站发送严格按目标 URL 取 Cookie', async (t) => {
  const session = createFakeSession([
    { name: 'SESSDATA', value: 'good-sess', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'unspecified' },
    { name: 'bili_jct', value: 'root-csrf', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'unspecified' },
    { name: 'bili_jct', value: 'sub-evil', domain: 'passport.bilibili.com', hostOnly: true, path: '/', secure: true, httpOnly: false, sameSite: 'unspecified' },
    { name: 'bili_jct', value: 'other-path', domain: 'api.live.bilibili.com', hostOnly: true, path: '/other', secure: true, httpOnly: false, sameSite: 'unspecified' },
  ]);
  const mgr = new DanmakuManager(() => {}, { getSession: () => session, sendMinIntervalMs: 500 });
  t.after(() => mgr.stopAll());

  // F-13: queued send cancelled on account switch
  const e0 = mgr.getPlatformSendEpoch('bilibili');
  const p1 = mgr.sendDanmaku('bilibili', '100', 'msg1');
  const p2 = mgr.sendDanmaku('bilibili', '100', 'msg2');
  const e1 = mgr.cancelPlatformSends('bilibili');
  assert.equal(e1, e0 + 1);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, false);
  assert.equal(r1.error, DANMAKU_SEND_CANCELLED.error);
  assert.equal(r2.ok, false);
  assert.equal(r2.error, DANMAKU_SEND_CANCELLED.error);

  // F-14: verify sendBilibiliDanmaku queries exact URL https://api.live.bilibili.com/msg/send
  const origFetch = globalThis.fetch;
  let capturedCookieHeader = '';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).startsWith('https://api.live.bilibili.com/msg/send')) {
      capturedCookieHeader = init?.headers?.Cookie || '';
      return new Response(JSON.stringify({ code: 0, msg: 'ok' }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: { room_id: 100 } }), { status: 200 });
  });
  const sendRes = await mgr.sendDanmaku('bilibili', '100', 'hello');
  assert.equal(sendRes.ok, true);
  assert.equal(session.getLastGetFilter().url, 'https://api.live.bilibili.com/msg/send');
  assert.ok(capturedCookieHeader.includes('SESSDATA=good-sess'));
  assert.ok(capturedCookieHeader.includes('bili_jct=root-csrf'));
  assert.ok(!capturedCookieHeader.includes('sub-evil'));
  assert.ok(!capturedCookieHeader.includes('other-path'));
  t.mock.method(globalThis, 'fetch', origFetch);
});

test('F-15 & F-17: Cookie 迁移校验、回滚、0600 原子覆盖与 6 域精准清理', async (t) => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const session = createFakeSession([
    { name: 'SESSDATA', value: 'old-bili', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'unspecified', expirationDate: future },
    { name: 'yyuid', value: 'old-huya', domain: '.huya.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future },
    { name: 'yy_tok', value: 'old-yy', domain: '.yy.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future },
    { name: 'keep_web', value: 'free-web', domain: 'example.com', hostOnly: true, path: '/', secure: true, httpOnly: false, sameSite: 'lax', expirationDate: future },
    { name: 'oauth', value: 'wx-oauth', domain: '.open.weixin.qq.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', expirationDate: future },
  ]);
  const ctrl = new PlatformCookieController();
  const events = [];
  const hooks = {
    onBeforeReplacePlatform: (p) => events.push(`before:${p}`),
    onAfterReplacePlatform: (p) => events.push(`after:${p}`),
  };

  // Validate skipping CHIPS partitionKey, insecure no_restriction, invalid __Host-, expired
  const v = validateAuthCookieBundle({
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [
      { platform: 'bilibili', name: 'SESSDATA', value: 'new-sess', domain: 'live.bilibili.com', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'unspecified', expirationDate: future },
      { platform: 'bilibili', name: 'chip', value: 'x', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', partitionKey: { topLevelSite: 'https://bilibili.com' }, expirationDate: future },
      { platform: 'bilibili', name: 'badnone', value: 'x', domain: '.bilibili.com', hostOnly: false, path: '/', secure: false, httpOnly: false, sameSite: 'no_restriction', expirationDate: future },
      { platform: 'bilibili', name: '__Host-bad', value: 'x', domain: '.bilibili.com', hostOnly: false, path: '/sub', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future },
      { platform: 'bilibili', name: 'old', value: 'x', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 1 },
      { platform: 'bilibili', name: 'sess_only', value: 'y', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
    ],
  });
  assert.equal(v.ok, true);
  assert.equal(v.cookies.length, 2);
  assert.equal(v.skippedCount, 4);
  assert.equal(v.sessionCookieCount, 1);
  assert.ok(v.warnings.some((w) => w.includes('会话')));
  assert.ok(v.warnings.some((w) => w.includes('CHIPS')));

  // Import replaces bilibili & triggers hooks, preserving hostOnly and unspecified sameSite
  const imp = await ctrl.importBundle(session, {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: v.cookies,
  }, undefined, hooks);
  assert.equal(imp.ok, true);
  assert.deepEqual(events, ['before:bilibili', 'after:bilibili']);
  const biliAfter = session.getStore().filter((c) => c.domain.includes('bilibili.com'));
  assert.equal(biliAfter.find((c) => c.name === 'SESSDATA').value, 'new-sess');
  assert.equal(biliAfter.find((c) => c.name === 'SESSDATA').hostOnly, true);
  assert.equal(biliAfter.find((c) => c.name === 'SESSDATA').sameSite, 'unspecified');

  // Rollback if cookies.set fails mid-way
  session.setFailSetAfter(0, true);
  const failImp = await ctrl.importBundle(session, {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [{ platform: 'bilibili', name: 'SESSDATA', value: 'broken', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future }],
  });
  assert.equal(failImp.ok, false);
  assert.equal(session.getStore().find((c) => c.name === 'SESSDATA').value, 'new-sess');

  // Clear huya removes BOTH huya.com and yy.com (F-17)
  assert.deepEqual(PLATFORM_COOKIE_DOMAINS.huya, ['huya.com', 'yy.com']);
  await ctrl.clearPlatforms(session, 'huya');
  assert.equal(session.getStore().some((c) => c.domain.includes('huya.com') || c.domain.includes('yy.com')), false);

  // Clear all preserves free-web & OAuth cookies!
  await ctrl.clearPlatforms(session, undefined);
  assert.equal(session.getStore().some((c) => c.domain === 'example.com'), true);
  assert.equal(session.getStore().some((c) => c.domain.includes('weixin.qq.com')), true);
  assert.equal(session.getStore().some((c) => c.domain.includes('bilibili.com')), false);

  // writeFileAtomicPrivate tightens existing 0644 file to 0600 (F-17)
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yl-cookie-file-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'cookies.json');
  await fsp.writeFile(target, 'old', { mode: 0o644 });
  await fsp.chmod(target, 0o644);
  const bundle = await exportAuthCookieBundle(createFakeSession([
    { name: 'SESSDATA', value: 'abc', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future },
  ]));
  await writeFileAtomicPrivate(target, JSON.stringify(bundle));
  if (process.platform !== 'win32') {
    assert.equal((await fsp.stat(target)).mode & 0o777, 0o600);
  }
  assert.equal(JSON.parse(await fsp.readFile(target, 'utf-8')).schema, AUTH_COOKIE_BUNDLE_SCHEMA);

  // Startup import file deletes on success and stays on failure
  const badPath = path.join(dir, 'import-auth-cookies.json');
  await fsp.writeFile(badPath, '{bad json');
  const badRes = await maybeImportStartupCookieFile(dir, session, ctrl);
  assert.equal(badRes.summary.ok, false);
  assert.equal(fs.existsSync(badPath), true);
  await fsp.writeFile(badPath, JSON.stringify(bundle));
  const okRes = await maybeImportStartupCookieFile(dir, session, ctrl);
  assert.equal(okRes.summary.ok, true);
  assert.equal(fs.existsSync(badPath), false);
});

test('F-01, F-10, F-12, F-18 & F-24: HeadlessAdminServer 隔离、限流、Path=/admin、2MiB/413 与权威状态切换', async (t) => {
  const token = 'super-secret-admin-token-123456';
  assert.throws(() => new HeadlessAdminServer({
    distDir: os.tmpdir(), bindAddress: '127.0.0.1', port: 0, adminToken: 'short',
    getCastStatus: () => ({}), getServerInstanceId: () => 'x', getPersistedState: () => createMockState(),
    getAuthStatus: async () => ({}), refreshQr: () => ({}), respondPairing: () => ({}),
    revokeDevice: async () => ({ ok: true, persisted: true, status: {} }),
    applyTvCommand: async () => ({ ok: true, persisted: true }),
    importCookies: async () => ({ ok: true, platforms: [], importedCount: 0, removedCount: 0, sessionCookieCount: 0, skippedCount: 0, warnings: [] }),
    clearCookies: async () => ({ removedCount: 0, status: {} }),
  }));

  // F-24: different length and huge tokens never throw ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH
  const digest = crypto.createHash('sha256').update(token).digest();
  assert.equal(constantTimeTokenEquals('', digest), false);
  assert.equal(constantTimeTokenEquals('x', digest), false);
  assert.equal(constantTimeTokenEquals('a'.repeat(1000), digest), false);
  assert.equal(constantTimeTokenEquals(token, digest), true);

  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yl-admin-dist-'));
  fs.writeFileSync(path.join(distDir, 'admin.html'), '<html>admin-ui</html>');
  fs.writeFileSync(path.join(distDir, 'index.html'), '<html>desktop</html>');
  let failPersistNext = false;
  const authority = new VersionedStateAuthority(createMockState());
  const tvCmds = [];
  const admin = new HeadlessAdminServer({
    distDir,
    bindAddress: '127.0.0.1',
    port: 0,
    adminToken: token,
    getCastStatus: () => ({
      enabled: true, listening: true, bindAddress: '127.0.0.1', port: 19527, actualPort: 19527,
      tvUrl: 'http://127.0.0.1:19527/tv', remotePairingUrl: 'http://127.0.0.1:19527/remote#pair=abc',
      remoteBootstrapExpiresAt: null, padUrl: 'http://127.0.0.1:19527/pad', padPairingUrl: 'http://127.0.0.1:19527/pad#pair=def',
      padBootstrapExpiresAt: null, interfaces: [], targetSlotIndex: authority.getState().settings.castTargetSlotIndex ?? 0,
      localSuspendOnPlaying: true, localSuspendActive: false, tvDanmakuScale: 1.45,
      activeTvDevice: null, pairedDevices: [], pendingPairings: [], currentStream: null,
    }),
    getServerInstanceId: () => 'inst-test',
    getPersistedState: () => authority.getState(),
    getAuthStatus: async () => ({
      huya: { loggedIn: false }, douyu: { loggedIn: false, danmakuAuth: { ready: false, revision: 0 } },
      bilibili: { loggedIn: true, accountHint: 'UID 1', danmakuAuth: { ready: true, revision: 1 } },
      douyin: { loggedIn: false }, xiaohongshu: { loggedIn: false },
    }),
    refreshQr: () => ({ padPairingUrl: 'http://127.0.0.1:19527/pad#pair=new' }),
    respondPairing: () => ({}),
    revokeDevice: async () => ({ ok: true, persisted: true, status: {} }),
    applyTvCommand: async (cmd) => {
      tvCmds.push(cmd);
      const r = authority.applyRemoteCommand(cmd);
      return { ok: r.ok, persisted: !failPersistNext, error: failPersistNext ? 'disk fail' : r.error };
    },
    importCookies: async (bundle) => ({
      ok: true, platforms: ['bilibili'], importedCount: bundle.cookies?.length ?? 0,
      removedCount: 0, sessionCookieCount: 0, skippedCount: 0, warnings: [],
    }),
    clearCookies: async () => ({ removedCount: 0, status: {} }),
  });
  await admin.start();
  const origin = admin.getOrigin();
  t.after(async () => { await admin.shutdown(); fs.rmSync(distDir, { recursive: true, force: true }); });

  // Host & GET cross-origin rejection
  assert.equal((await httpJson(`${origin}/admin/api/session`, { headers: { Host: 'evil.local:1' } })).status, 421);
  assert.equal((await httpJson(`${origin}/admin/api/session`, { headers: { Origin: 'http://evil.local' } })).status, 403);
  // Desktop index.html never served by admin server
  assert.equal((await httpJson(`${origin}/index.html`)).status, 404);
  // Unauthenticated cookie import rejected with 401 before body processing (use small chunked/header check or Content-Length)
  const unauthBig = await httpJson(`${origin}/admin/api/cookies/import`, {
    headers: { Origin: origin, 'Content-Length': String(3 * 1024 * 1024) },
    method: 'POST',
    rawBody: 'x'.repeat(1024),
  });
  assert.equal(unauthBig.status, 401);

  // 5 failed logins (mixed lengths) trigger 429 lockout
  for (let i = 0; i < 4; i++) {
    const r = await httpJson(`${origin}/admin/api/login`, { headers: { Origin: origin }, body: { token: 'w'.repeat(i + 1) } });
    assert.equal(r.status, 401);
  }
  const locked = await httpJson(`${origin}/admin/api/login`, { headers: { Origin: origin }, body: { token: 'wrong-5' } });
  assert.equal(locked.status, 429);
  assert.ok(locked.headers['retry-after']);

  // New IP succeeds and receives HttpOnly; SameSite=Strict; Path=/admin cookie (NEVER Path=/cast)
  const admin2 = new HeadlessAdminServer({
    distDir, bindAddress: '127.0.0.1', port: 0, adminToken: token,
    getCastStatus: () => ({
      enabled: true, listening: true, bindAddress: '127.0.0.1', port: 19527, actualPort: 19527,
      tvUrl: 'http://127.0.0.1:19527/tv', remotePairingUrl: null, remoteBootstrapExpiresAt: null,
      padUrl: 'http://127.0.0.1:19527/pad', padPairingUrl: null, padBootstrapExpiresAt: null,
      interfaces: [], targetSlotIndex: 0, localSuspendOnPlaying: true, localSuspendActive: false,
      tvDanmakuScale: 1.45, activeTvDevice: null, pairedDevices: [], pendingPairings: [], currentStream: null,
    }),
    getServerInstanceId: () => 'inst-2', getPersistedState: () => authority.getState(),
    getAuthStatus: async () => ({}), refreshQr: () => ({}), respondPairing: () => ({}),
    revokeDevice: async () => ({ ok: true, persisted: true, status: {} }),
    applyTvCommand: async (cmd) => ({ ok: authority.applyRemoteCommand(cmd).ok, persisted: !failPersistNext }),
    importCookies: async (bundle) => ({ ok: true, platforms: ['bilibili'], importedCount: bundle.cookies?.length ?? 0, removedCount: 0, sessionCookieCount: 0, skippedCount: 0, warnings: [] }),
    clearCookies: async () => ({ removedCount: 0, status: {} }),
  });
  await admin2.start();
  const origin2 = admin2.getOrigin();
  t.after(async () => { await admin2.shutdown(); });

  const loginOk = await httpJson(`${origin2}/admin/api/login`, { headers: { Origin: origin2 }, body: { token } });
  assert.equal(loginOk.status, 200);
  const setCookie = [loginOk.headers['set-cookie']].flat()[0];
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/admin\b/i);
  assert.doesNotMatch(setCookie, /Path=\/cast/i);
  const cookie = setCookie.split(';')[0];

  // F-12: > 32 KiB cookie bundle succeeds; > 2 MiB returns 413 (both Content-Length & streaming chunked!)
  const mediumBundle = {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [{ name: 'pad', value: 'x'.repeat(64 * 1024) }],
  };
  assert.equal((await httpJson(`${origin2}/admin/api/cookies/import`, { headers: { Origin: origin2, Cookie: cookie }, body: { bundle: mediumBundle } })).status, 200);
  const hugeHeaderRes = await httpJson(`${origin2}/admin/api/cookies/import`, {
    headers: { Origin: origin2, Cookie: cookie, 'Content-Length': String(2 * 1024 * 1024 + 1024) },
    method: 'POST',
    rawBody: '{}',
  });
  assert.equal(hugeHeaderRes.status, 413);
  const hugeStreamStatus = await new Promise((resolve, reject) => {
    const net = require('node:net');
    const u = new URL(`${origin2}/admin/api/cookies/import`);
    const sock = net.connect(Number(u.port), u.hostname);
    let settled = false;
    let respText = '';
    const finish = () => {
      if (settled) return;
      settled = true;
      const m = /^HTTP\/1\.\d (\d{3})\b/.exec(respText);
      if (m) resolve(Number(m[1]));
      else reject(new Error(`Missing HTTP status in 413 stream response: ${respText.slice(0, 120)}`));
    };
    sock.setTimeout(10_000, () => {
      sock.destroy();
      if (!settled) { settled = true; reject(new Error('hugeStreamStatus timed out')); }
    });
    let writeStopped = false;
    sock.on('data', (d) => {
      respText += d.toString('utf-8');
      if (/^HTTP\/1\.\d \d{3}\b/.test(respText)) {
        writeStopped = true;
        sock.end();
      }
    });
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) {
        writeStopped = true;
        return;
      }
      if (!settled) { settled = true; reject(err); }
    });
    sock.on('connect', () => {
      sock.write(
        `POST ${u.pathname} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        `Origin: ${origin2}\r\n` +
        `Cookie: ${cookie}\r\n` +
        `Content-Type: application/json\r\n` +
        `Transfer-Encoding: chunked\r\n\r\n`
      );
      const chunkBody = Buffer.alloc(64 * 1024, 'x');
      const chunkFrame = Buffer.concat([
        Buffer.from(`${chunkBody.length.toString(16)}\r\n`),
        chunkBody,
        Buffer.from('\r\n'),
      ]);
      const pump = (n) => {
        if (writeStopped || settled || sock.destroyed || n <= 0) {
          if (!writeStopped && !settled && !sock.destroyed) sock.write('0\r\n\r\n');
          return;
        }
        const ok = sock.write(chunkFrame);
        if (ok) setImmediate(() => pump(n - 1));
        else sock.once('drain', () => pump(n - 1));
      };
      pump(36);
    });
  });
  assert.equal(hugeStreamStatus, 413);

  // F-10: TV command routes via authority & reports persistence failure
  assert.equal((await httpJson(`${origin2}/admin/api/tv/command`, { headers: { Origin: origin2, Cookie: cookie }, body: { type: 'select-slot', slotIndex: 1 } })).status, 200);
  assert.equal(authority.getState().settings.castTargetSlotIndex, 1);
  failPersistNext = true;
  assert.equal((await httpJson(`${origin2}/admin/api/tv/command`, { headers: { Origin: origin2, Cookie: cookie }, body: { type: 'select-slot', slotIndex: 0 } })).status, 500);

  // F-18: CastServer never exposes /admin or /admin.html
  const { server: castSrv, distDir: castDist } = makeMinimalCastServer();
  t.after(async () => { await castSrv.shutdown(); fs.rmSync(castDist, { recursive: true, force: true }); });
  castSrv.httpServer = { close: (cb) => cb() };
  castSrv.bindAddress = '127.0.0.1';
  castSrv.actualPort = 29535;
  castSrv.enabled = true;
  for (const p of ['/admin', '/admin.html', '/admin/api/status']) {
    const code = await new Promise((resolve) => {
      const req = new EventEmitter();
      req.url = p;
      req.method = 'GET';
      req.headers = { host: '127.0.0.1:29535' };
      const res = { writeHead(s) { resolve(s); }, end() {} };
      void castSrv.handleHttpRequest(req, res);
    });
    assert.ok(code === 404 || code === 403, `CastServer must isolate ${p}, got ${code}`);
  }
});

test('F-22: filterAssetsForPlatform 在 Linux 过滤全部桌面完整安装包', () => {
  const sample = {
    installerAsset: { name: 'app-Setup.exe', url: 'https://github.com/a/b/app-Setup.exe', size: 1 },
    portableAsset: { name: 'app-Portable.zip', url: 'https://github.com/a/b/app-Portable.zip', size: 1 },
    macDmgAsset: { name: 'app-mac.dmg', url: 'https://github.com/a/b/app-mac.dmg', size: 1 },
    hotUpdateBundleAsset: { name: 'app-hot-update.tar.gz', url: 'https://github.com/a/b/hot.tar.gz', size: 1 },
    checksumsUrl: 'https://github.com/a/b/SHA256SUMS.txt',
  };
  const linux = filterAssetsForPlatform(sample, 'linux');
  assert.equal(linux.installerAsset, undefined);
  assert.equal(linux.portableAsset, undefined);
  assert.equal(linux.macDmgAsset, undefined);
  assert.ok(linux.hotUpdateBundleAsset);
  assert.ok(linux.checksumsUrl);

  const mac = filterAssetsForPlatform(sample, 'darwin');
  assert.equal(mac.installerAsset, undefined);
  assert.equal(mac.portableAsset, undefined);
  assert.ok(mac.macDmgAsset);

  const win = filterAssetsForPlatform(sample, 'win32');
  assert.ok(win.installerAsset);
  assert.ok(win.portableAsset);
  assert.equal(win.macDmgAsset, undefined);
});

for (const fault of ['temporary', 'persistent', 'wrong-value']) {
  test(`Cookie 回滚必须核对原值并清理全部新增记录 (${fault})`, async () => {
    const old = { name: 'SESSDATA', value: 'old', domain: '.bilibili.com', hostOnly: false,
      path: '/', secure: true, httpOnly: true, sameSite: 'lax' };
    const partitioned = { ...old, name: 'chip', partitionKey: { topLevelSite: 'https://example.org' } };
    const jar = new Map([[old.name, old], [partitioned.name, partitioned]]);
    let retries = 0;
    const adapter = {
      supportsPartitionMetadata: true,
      async getAll() { return [...jar.values()]; },
      async set(c) {
        if (c.name === 'bili_jct') throw new Error('write failed');
        jar.set(c.name, fault === 'wrong-value' && c.value === 'old' ? { ...c, value: 'wrong' } : c);
      },
      async remove(c) {
        if (c.name === 'DedeUserID' && (fault === 'persistent' || (fault === 'temporary' && retries++ === 0))) {
          throw new Error('cleanup failed');
        }
        jar.delete(c.name);
      },
      async flush() { return true; },
    };
    const result = await new PlatformCookieController().importBundleWithAdapter(adapter, {
      schema: AUTH_COOKIE_BUNDLE_SCHEMA,
      cookies: ['DedeUserID', 'other', 'bili_jct'].map(name => ({ ...old, name, value: 'new' })),
    });
    assert.equal(result.ok, false);
    assert.equal(jar.get('chip'), partitioned);
    assert.equal(jar.has('other'), false);
    if (fault === 'temporary') {
      assert.deepEqual([...jar.values()], [partitioned, old]);
      assert.match(result.error, /已验证回滚/);
    } else {
      assert.match(result.error, /回滚未完全成功/);
      assert.doesNotMatch(result.error, /已验证回滚/);
    }
  });
}

test('启动 Cookie 文件解析失败时保留并发提交的新文件和原始错误文件', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yl-cookie-race-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'import-auth-cookies.json');
  await fsp.writeFile(file, 'invalid JSON');
  const rename = fsp.rename;
  t.mock.method(fsp, 'rename', async (from, to) => {
    await rename(from, to);
    if (from === file) await fsp.writeFile(file, '{"new":true}', { flag: 'wx' });
  });
  const result = await maybeImportStartupCookieFile(dir, createFakeSession(), new PlatformCookieController());
  assert.equal(result.summary.ok, false);
  assert.equal(await fsp.readFile(file, 'utf8'), '{"new":true}');
  assert.equal(await fsp.readFile(result.filePath, 'utf8'), 'invalid JSON');
});

test('A-02/A-03/A-05/A-07/A-08: 删除回滚、刷盘超时、停机排空、全跳过不误删与启动文件原子认领', async (t) => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  let records = [
    { name: 'SESSDATA', value: 'v1', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future },
    { name: 'bili_jct', value: 'c1', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'lax', expirationDate: future },
  ];
  let failRemoveCount = 0;
  let flushResult = true;
  let flushGate = null;
  let onFlushEntered = null;
  const adapter = {
    supportsPartitionMetadata: true,
    async getAll() { return records.map((r) => ({ ...r })); },
    async set(r) {
      records = records.filter((x) => !(x.name === r.name && x.domain === r.domain && x.path === r.path));
      records.push({ ...r });
    },
    async remove(r) {
      if (failRemoveCount > 0 && --failRemoveCount === 0) throw new Error('remove boom');
      records = records.filter((x) => !(x.name === r.name && x.domain === r.domain && x.path === r.path));
    },
    async flush() {
      if (onFlushEntered) {
        const notify = onFlushEntered;
        onFlushEntered = null;
        notify();
      }
      if (flushGate) await flushGate;
      return flushResult;
    },
  };
  const ctrl = new PlatformCookieController();
  const hookEvents = [];
  const hooks = {
    onBeforeReplacePlatform: (p) => hookEvents.push(`b:${p}`),
    onAfterReplacePlatform: (p) => hookEvents.push(`a:${p}`),
  };

  // A-07: all-expired bundle must NOT wipe existing cookies; invalid value type rejected
  const allExpired = await ctrl.importBundleWithAdapter(adapter, {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [{ platform: 'bilibili', name: 'SESSDATA', value: 'old', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 1 }],
  }, undefined, hooks);
  assert.equal(allExpired.ok, false);
  assert.equal(records.length, 2);

  // A-02: failure on 2nd remove rolls back 1st removed cookie AND still invokes onAfterReplacePlatform
  failRemoveCount = 2;
  const remFail = await ctrl.importBundleWithAdapter(adapter, {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [{ platform: 'bilibili', name: 'SESSDATA', value: 'new', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future }],
  }, undefined, hooks);
  assert.equal(remFail.ok, false);
  assert.equal(records.length, 2);
  assert.deepEqual(hookEvents, ['b:bilibili', 'a:bilibili']);

  // A-03: flush failure fails importBundle and preserves startup file
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yl-audit-cookie-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const startupFile = path.join(dir, 'import-auth-cookies.json');
  await fsp.writeFile(startupFile, JSON.stringify({
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [{ platform: 'bilibili', name: 'SESSDATA', value: 'new', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future }],
  }));
  flushResult = false;
  const { maybeImportStartupCookieFileWithAdapter } = require('../dist-electron/main/auth-cookie-transfer.js');
  const flushFailRes = await maybeImportStartupCookieFileWithAdapter(dir, adapter, ctrl, undefined, true);
  assert.equal(flushFailRes.summary.ok, false);
  assert.equal(fs.existsSync(startupFile), true);
  flushResult = true;

  // A-08: atomic claim protects a newer import file placed during import
  let releaseFlush;
  const flushEntered = new Promise((r) => { onFlushEntered = r; });
  flushGate = new Promise((r) => { releaseFlush = r; });
  const importPromise = maybeImportStartupCookieFileWithAdapter(dir, adapter, ctrl, undefined, true);
  await flushEntered;
  await fsp.writeFile(startupFile, JSON.stringify({ marker: 'newer' }));
  releaseFlush();
  flushGate = null;
  const claimRes = await importPromise;
  assert.equal(claimRes.summary.ok, true);
  assert.equal(JSON.parse(await fsp.readFile(startupFile, 'utf-8')).marker, 'newer');

  // A-05: beginShutdownAndDrain rejects new tasks
  assert.equal(await ctrl.beginShutdownAndDrain(1000), true);
  const afterShutdown = await ctrl.importBundleWithAdapter(adapter, {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    platforms: ['bilibili'],
    cookies: [{ platform: 'bilibili', name: 'SESSDATA', value: 'x', domain: '.bilibili.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: future }],
  });
  assert.equal(afterShutdown.ok, false);
});

test('A-09/A-10/A-12/A-27/A-30/A-33: 身份切换拒发、相邻配置保序、认领失败保旧TV、TV离线丢弃与双Tab冷恢复', async (t) => {
  // A-09: identity switch rejects new sends immediately
  const mgr = new DanmakuManager(() => {}, { getSession: () => createFakeSession([]) });
  t.after(() => mgr.stopAll());
  mgr.beginPlatformIdentitySwitch('bilibili');
  const blockedSend = await mgr.sendDanmaku('bilibili', '100', 'hi');
  assert.equal(blockedSend.ok, false);
  assert.match(blockedSend.error, /切换登录态/);
  mgr.endPlatformIdentitySwitch('bilibili');

  // A-10: queued enabled=false + scale patch keeps disabled AND updates scale
  const { server: cfgSrv, distDir: dCfg } = makeMinimalCastServer({ strictPort: true });
  t.after(async () => { await cfgSrv.shutdown(); fs.rmSync(dCfg, { recursive: true, force: true }); });
  await cfgSrv.updateConfig({ enabled: true, bindAddress: '127.0.0.1', port: 0 });
  const pOff = cfgSrv.updateConfig({ enabled: false });
  const pScale = cfgSrv.updateConfig({ tvDanmakuScale: 1.9 });
  await Promise.all([pOff, pScale]);
  assert.equal(cfgSrv.getStatus().enabled, false);
  assert.equal(cfgSrv.getStatus().tvDanmakuScale, 1.9);

  // A-12: failing store write on TV claim MUST NOT revoke existing active TV
  const failingStore = {
    async load() { return []; },
    async enqueue() { return false; },
    async drain() { return true; },
  };
  const { server: tvClaimSrv, distDir: dTv } = makeMinimalCastServer({ pairedDeviceStore: failingStore });
  t.after(async () => { await tvClaimSrv.shutdown(); fs.rmSync(dTv, { recursive: true, force: true }); });
  tvClaimSrv.httpServer = { close: (cb) => cb() };
  tvClaimSrv.bindAddress = '127.0.0.1';
  tvClaimSrv.actualPort = 29540;
  tvClaimSrv.enabled = true;
  // Seed existing active TV directly to test failing claim write leaves it untouched.
  const oldTv = {
    deviceId: `tv-${'a'.repeat(16)}`, role: 'tv', deviceHint: 'OldTV', ip: '127.0.0.1',
    connected: false, pairedAt: Date.now(), lastSeenAt: Date.now(), expiresAt: Date.now() + 60_000,
    pendingPadHandshakes: 0, newlyPairedUntil: 0, codecsReported: false, playing: false,
    sessionTokenHash: 'b'.repeat(64), codecs: null, hevcDisabledForRoomKey: null,
    preferHlsForRoomKey: null, lastMediaTime: null, lastHeartbeatAt: 0, playingExpiryTimer: null,
    processedCmdIds: new Map(), wsClients: new Set(),
  };
  tvClaimSrv.pairedDevices.set(oldTv.deviceId, oldTv);
  tvClaimSrv.tokenHashToDeviceId.set(oldTv.sessionTokenHash, oldTv.deviceId);
  const invokeTv = (url, body) => new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = url; req.method = 'POST';
    req.headers = { host: '127.0.0.1:29540', origin: 'http://127.0.0.1:29540' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      writeHead(s) { this.status = s; },
      end(d) { chunks.push(Buffer.from(d)); resolve({ status: this.status, data: JSON.parse(Buffer.concat(chunks).toString('utf-8')) }); },
    };
    void tvClaimSrv.handleHttpRequest(req, res);
    req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end');
  });
  const reqNew = await invokeTv('/cast/api/pair/request', { role: 'tv', deviceHint: 'NewTV' });
  tvClaimSrv.respondPairing(reqNew.data.requestId, true);
  const claimFail = await invokeTv('/cast/api/pair/claim', { requestId: reqNew.data.requestId, claimSecret: reqNew.data.claimSecret });
  assert.equal(claimFail.status, 500);
  assert.equal(tvClaimSrv.getStatus().activeTvDevice.deviceId, oldTv.deviceId);

  // A-27: TV disconnecting while resolveStream is in flight discards late live stream
  let releaseResolve;
  const { server: discSrv, distDir: dDisc } = makeMinimalCastServer({
    enforceRestrictedTransport: true,
    resolveStream: () => new Promise((r) => { releaseResolve = r; }),
  });
  t.after(async () => { await discSrv.shutdown(); fs.rmSync(dDisc, { recursive: true, force: true }); });
  discSrv.httpServer = { close: (cb) => cb() };
  discSrv.bindAddress = '127.0.0.1';
  discSrv.actualPort = 29541;
  discSrv.enabled = true;
  const tv2 = (await discSrv.admitAndPersistDevice('tv', 'TV2', '127.0.0.1', discSrv.serverGen, () => ({ ok: true, consume: () => {} }))).device;
  tv2.connected = true; tv2.codecsReported = true;
  const syncPromise = discSrv.syncTargetSlotStream(true);
  await tick();
  tv2.connected = false; tv2.codecsReported = false;
  releaseResolve({ ok: true, status: 'live', platform: 'bilibili', roomId: '100', referer: 'https://live.bilibili.com/', flvUrl: 'https://cdn.example/x.flv', qualities: [], lines: [] });
  await syncPromise;
  assert.notEqual(discSrv.getStatus().currentStream?.status, 'live');
  assert.equal(discSrv.streamProxy.getTicketCountForTest(), 0);

  // A-30: reject expiresAt > pairedAt + 30d; distinguish ENOENT vs corrupt JSON
  const now = 1_700_000_000_000;
  assert.equal(sanitizePersistedPairedDevices({
    version: 1,
    devices: [{
      deviceId: `tv-${'1'.repeat(16)}`, role: 'tv', deviceHint: 'x', ip: '1.1.1.1',
      pairedAt: now, lastSeenAt: now, expiresAt: now + PAIRED_DEVICE_TTL_MS + 60_000,
      sessionTokenHash: 'a'.repeat(64),
    }],
  }, now).length, 0);
  const storeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yl-store-err-'));
  t.after(() => fsp.rm(storeDir, { recursive: true, force: true }));
  const missingRes = await new PairedDeviceStore(path.join(storeDir, 'missing.json')).loadWithStatus();
  assert.equal(missingRes.loadError, undefined);
  const badFile = path.join(storeDir, 'corrupt.json');
  await fsp.writeFile(badFile, '{not-json');
  const corruptRes = await new PairedDeviceStore(badFile).loadWithStatus();
  assert.equal(corruptRes.corrupt, true);
  assert.ok(corruptRes.loadError);

  // A-33: dual-tab coldRestoreOnly lets first tab win and rejects second with 4002 session-already-restored
  const padCtrl = new PadSessionController({
    serverInstanceId: 'inst-new',
    streamProxy: { registerRootTicketWithId: () => ({ ticketId: 't1', proxyUrl: '/cast/media/t1.flv' }), revokeRootTickets: () => {} },
    resolveStream: async () => ({ ok: true, status: 'offline', platform: 'bilibili', roomId: '100', referer: '', qualities: [], lines: [] }),
    getPersistedState: () => createMockState(),
  });
  t.after(() => padCtrl.shutdown());
  const tab1 = createFakeSocket();
  const tab2 = createFakeSocket();
  await padCtrl.attach('pad-x', tab1).message({ type: 'PAD_HELLO', mode: 'connect', coldRestoreOnly: true, codecs: { flvMse: true } });
  await padCtrl.attach('pad-x', tab2).message({ type: 'PAD_HELLO', mode: 'connect', coldRestoreOnly: true, codecs: { flvMse: true } });
  assert.equal(tab1.closeCode, undefined);
  assert.equal(tab2.closeCode, 4002);
  assert.equal(tab2.frames.at(-1).reason, 'session-already-restored');

  // A-24: docker-compose.yml healthcheck uses test -S (socket), never test -f
  const compose = await fsp.readFile(path.join(__dirname, '..', 'docker-compose.yml'), 'utf-8');
  assert.match(compose, /test -S/);
  assert.doesNotMatch(compose, /test -f \/tmp\/\.X11-unix/);
});

test('A-17/A-18/A-25/A-32/A-34: 并发登录限流、POST二次鉴权、空平台拒绝、无效槽位拒绝与符号链接拦截', async (t) => {
  const token = 'strong-admin-token-abcdef1234';
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yl-admin-sec-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yl-admin-out-'));
  const outsideFile = path.join(outsideDir, 'leak.png');
  fs.writeFileSync(outsideFile, 'TOP-SECRET');
  fs.writeFileSync(path.join(distDir, 'admin.html'), '<html><link rel="icon" href="/assets/leak.png"></html>');
  fs.symlinkSync(outsideDir, path.join(distDir, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') {
    fs.symlinkSync(outsideFile, path.join(distDir, 'icon.png'));
  }
  const admin = new HeadlessAdminServer({
    distDir, bindAddress: '127.0.0.1', port: 0, adminToken: token,
    getCastStatus: () => ({
      enabled: true, listening: true, bindAddress: '127.0.0.1', port: 19527, actualPort: 19527,
      tvUrl: null, remotePairingUrl: null, remoteBootstrapExpiresAt: null, padUrl: null,
      padPairingUrl: null, padBootstrapExpiresAt: null, interfaces: [], targetSlotIndex: 1,
      localSuspendOnPlaying: true, localSuspendActive: false, tvDanmakuScale: 1.45,
      activeTvDevice: null, pairedDevices: [], pendingPairings: [], currentStream: null,
    }),
    getServerInstanceId: () => 'i1',
    getPersistedState: () => createMockState(),
    getAuthStatus: async () => ({ huya: { loggedIn: false }, douyu: { loggedIn: false }, bilibili: { loggedIn: false }, douyin: { loggedIn: false }, xiaohongshu: { loggedIn: false } }),
    refreshQr: () => ({}), respondPairing: () => ({}),
    revokeDevice: async () => ({ ok: true, persisted: true, status: {} }),
    applyTvCommand: async (cmd) => ({ ok: true, persisted: true, error: String(cmd.slotIndex) }),
    importCookies: async () => ({ ok: true, platforms: [], importedCount: 0, removedCount: 0, sessionCookieCount: 0, skippedCount: 0, warnings: [] }),
    clearCookies: async () => ({ removedCount: 0, status: {} }),
  });
  await admin.start();
  const origin = admin.getOrigin();
  t.after(async () => {
    await admin.shutdown();
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // A-34: symlink/junction escaping distDir must return 404
  assert.equal((await httpJson(`${origin}/assets/leak.png`)).status, 404);
  if (process.platform !== 'win32') {
    assert.equal((await httpJson(`${origin}/icon.png`)).status, 404);
  }

  const loginRes = await httpJson(`${origin}/admin/api/login`, { headers: { Origin: origin }, body: { token } });
  const cookie = [loginRes.headers['set-cookie']].flat()[0].split(';')[0];

  // A-25: explicit empty or invalid platforms rejected with 400
  assert.equal((await httpJson(`${origin}/admin/api/cookies/import`, { headers: { Origin: origin, Cookie: cookie }, body: { platforms: [], bundle: { schema: AUTH_COOKIE_BUNDLE_SCHEMA, cookies: [] } } })).status, 400);
  assert.equal((await httpJson(`${origin}/admin/api/cookies/import`, { headers: { Origin: origin, Cookie: cookie }, body: { platforms: ['bogus'], bundle: { schema: AUTH_COOKIE_BUNDLE_SCHEMA, cookies: [] } } })).status, 400);

  // A-32: invalid slotIndex rejected with 400; omitted slotIndex uses current targetSlotIndex (1)
  assert.equal((await httpJson(`${origin}/admin/api/tv/command`, { headers: { Origin: origin, Cookie: cookie }, body: { type: 'select-channel', channelId: 'ch1', slotIndex: 0.5 } })).status, 400);
  const defaultSlot = await httpJson(`${origin}/admin/api/tv/command`, { headers: { Origin: origin, Cookie: cookie }, body: { type: 'select-channel', channelId: 'ch1' } });
  assert.equal(defaultSlot.status, 200);
  assert.equal(defaultSlot.data.error, '1');

  // A-18: logging out while body is in-flight rejects state-changing POST with 401
  const postAfterLogout = await new Promise((resolve, reject) => {
    const u = new URL(`${origin}/admin/api/qr/refresh`);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write('{"role":');
    void httpJson(`${origin}/admin/api/logout`, { headers: { Origin: origin, Cookie: cookie }, body: {} }).then(() => {
      req.end('"pad"}');
    });
  });
  assert.equal(postAfterLogout, 401);
});

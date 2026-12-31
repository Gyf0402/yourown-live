// Run after pnpm build. Production React + mpegts.js, with a local media source and an isolated profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const temp = fs.realpathSync(require('node:os').tmpdir());
  const profile = fs.mkdtempSync(path.join(temp, 'yol-playback-'));
  try {
    const child = spawnSync(require('electron'), ['--user-data-dir=' + profile, '--mute-audio', __filename], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      windowsHide: true, timeout: 90000, stdio: 'inherit',
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    if (path.dirname(fs.realpathSync(profile)) === temp) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  }
} else {
  const { app, BrowserWindow } = require('electron');
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.whenReady().then(() => exercise(BrowserWindow)).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
  });
}

// One 64x64 solid-color AVC keyframe encoded with WebCodecs. Filler NALs keep
// the live FLV byte rate high enough to exercise the real player stash buffer.
function tag(payload, timestamp) {
  const header = Buffer.alloc(11);
  header[0] = 9;
  header.writeUIntBE(payload.length, 1, 3);
  header.writeUIntBE(timestamp, 4, 3);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(header.length + payload.length);
  return Buffer.concat([header, payload, trailer]);
}

function stream(signal, closed, stall) {
  const config = Buffer.from('17000000000142d00bffe100106742d00b8c684249a80868083c2211a801000468ce3c80', 'hex');
  const frame = Buffer.concat([
    Buffer.from('17010000000000001a65b800047ffffe08a28000809fd49c9c9d75d75d75d75d75d75e000010000c', 'hex'),
    Buffer.alloc(4094, 255), Buffer.from([128]),
  ]);
  let timer;
  const stop = () => { clearInterval(timer); closed(); };
  return new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.concat([Buffer.from('464c5601010000000900000000', 'hex'), tag(config, 0)]));
      signal.addEventListener('abort', stop, { once: true });
      if (stall) return;
      const start = Date.now();
      let n = 0;
      function push() {
        const end = Math.floor((Date.now() - start + 1500) * 0.03);
        while (n < end) controller.enqueue(tag(frame, Math.round(n++ * 1000 / 30)));
      }
      push();
      timer = setInterval(push, 100);
    },
    cancel: stop,
  });
}

function installBridge() {
  const handlers = {};
  const calls = window.requests = [];
  const panes = [0, 1, 2, 3].map(slotIndex => ({
    slotIndex, channelId: null, platform: 'bilibili', mode: 'pure', title: 'Test ' + slotIndex,
    volume: slotIndex === 0 ? 1.5 : 1,
    url: 'https://live.bilibili.com/' + (3001 + slotIndex), muted: slotIndex !== 0,
  }));
  const settings = {
    layout: 'stage', stageDockCount: 3, stageMainSlotIndex: 0, soloSlotIndex: null,
    autoHighestQuality: true, danmakuEnabled: true, hideGiftEffects: true,
    globalMuted: false, customGroups: [], hiddenDefaultGroups: [], panes,
  };
  window.visibility = hidden => handlers.onWindowVisibilityChanged({ hidden, bossHidden: false });
  window.restoreRemoteVolume = () => handlers.onCastRemoteCommand(
    { type: 'set-volume', slotIndex: 0, volume: 1.5 },
    { settings, channels: [], revision: 2 }
  );
  window.pushStatuses = (statusSeq, statuses) => handlers.onLiveStatusesSync({ statusSeq, statuses });
  window.mini = slotIndex => handlers.onMiniModeChanged({
    active: slotIndex !== null, phase: slotIndex === null ? 'normal' : 'mini', slotIndex, alwaysOnTop: false,
  });
  window.checks = 0;
  window.loginItemWrites = [];
  window.chatRooms = [];
  const interval = window.setInterval;
  window.setInterval = (fn, ms, ...args) => {
    if (ms === 60000) window.pollChannels = fn;
    return interval(fn, ms, ...args);
  };
  window.livehub = new Proxy({
    platform: 'win32',
    getLaunchAtLogin: async () => ({ enabled: window.loginItemWrites.at(-1) ?? false }),
    setLaunchAtLogin: async enabled => {
      window.loginItemWrites.push(enabled);
      return { enabled };
    },
    loadState: async () => ({ settings, channels: ['3001', '3005', '3006', '3007'].map(roomId => ({
      id: roomId, platform: 'bilibili', name: 'Test ' + roomId, roomId,
      url: 'https://live.bilibili.com/' + roomId, group: '综合',
    })) }),
    getWebviewPreloadPath: async () => '',
    saveState: async s => { window.saved = s.settings; return 1; },
    startDanmaku: async (_slot, _platform, roomId) => { window.chatRooms.push(roomId); },
    stopDanmaku: async () => {},
    checkLiveStatuses: async () => { window.checks++; return {}; },
    getAuthStatus: async () => Object.fromEntries(['huya', 'bilibili', 'douyu', 'douyin', 'xiaohongshu']
      .map(id => [id, { loggedIn: false }])),
    resolveStream: async req => {
      const sequence = calls.push(req);
      if (req.roomId === '3005') await new Promise(resolve => { window.finishOldRoom = resolve; });
      const id = req.qualityId || String(req.previewHeight || 1080);
      return {
        ok: true, status: 'live', platform: req.platform, roomId: req.roomId,
        flvUrl: 'https://playback.invalid/video/' + req.roomId + '/' + sequence, flvCodec: 'avc',
        qualities: ['1080', '720', '480'].map(q => ({ id: q, label: q + 'p', active: q === id })),
        lines: ['first', 'backup'].map(id => ({ id, label: id, active: id === (req.lineId || 'first') })),
      };
    },
  }, {
    get(api, key) {
      if (key in api) return api[key];
      if (key.startsWith('on')) return fn => { handlers[key] = fn; return () => delete handlers[key]; };
    },
  });
}

async function exercise(BrowserWindow) {
  const dist = path.join(__dirname, '../dist');
  const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8')
    .replace('<head>', '<head><script>(' + installBridge.toString() + ')()</script>');
  const win = new BrowserWindow({
    show: false, width: 1280, height: 800,
    webPreferences: { partition: 'offline-playback', backgroundThrottling: false, sandbox: true },
  });
  const contents = win.webContents;
  await require('./desktop-iframe-wheel.cjs')();
  const opened = [], active = new Set();
  const startupRequests = [];
  contents.session.protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'playback.invalid') return new Response(null, { status: 404 });
    if (url.pathname === '/') return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (url.pathname.startsWith('/video/')) {
      opened.push(url.pathname);
      active.add(request);
      const testStartup = url.pathname.startsWith('/video/3007/');
      if (testStartup) startupRequests.push(performance.now());
      const stall = testStartup && startupRequests.length === 1;
      return new Response(stream(request.signal, () => active.delete(request), stall), {
        headers: { 'content-type': 'video/x-flv', 'cache-control': 'no-store' },
      });
    }
    if (!/^\/(?:assets\/[\w.-]+|icon\.png)$/.test(url.pathname)) return new Response(null, { status: 404 });
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }[path.extname(url.pathname)];
    return new Response(fs.readFileSync(path.join(dist, url.pathname)), { headers: { 'content-type': type } });
  });
  const run = source => contents.executeJavaScript(source);
  async function until(condition, message, timeout = 8000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await delay(80);
    }
    assert.fail(message + ' ' + JSON.stringify(opened));
  }
  await win.loadURL('https://playback.invalid/');
  const playing = () => run('[...document.querySelectorAll("video")].filter(v => !v.paused && v.currentTime > 0.2).length');
  await until(async () => await playing() === 4, '四路应当开始播放');
  assert.equal(opened.length, 4);
  const mainVolume = () => run('document.querySelector(".direct-volume-boost-btn")?.textContent');
  assert.equal(await mainVolume(), '150%');
  await run('document.querySelector("video").dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }))');
  await until(async () => await mainVolume() === '160%', '滚轮应立即调高主画面音量');
  await run('window.restoreRemoteVolume()');
  await delay(350);
  assert.equal(await mainVolume(), '150%', '遥控器重设相同音量后，旧的本地防抖不得覆盖遥控指令');
  await run(`window.pushStatuses(1, {
    '3001': { status: 'live' }, '3005': { status: 'live', stale: true },
    '3006': { status: 'offline' }, '3007': { status: 'unknown' },
  })`);
  const badges = () => run('[...document.querySelectorAll(".channel-list .live-status-pill")].map(n => n.textContent).sort()');
  await until(async () => (await badges()).length === 4, '开播、过期、未开播和未确认应明确区分', 2000);
  assert.deepEqual(await badges(), ['LIVE', '上次在播', '未开播', '待确认'].sort());
  await run('document.querySelector(".live-filter-pill").click()');
  await until(async () => (await badges()).length === 2, '仅开播过滤保留刚刚确认过的房间');
  assert.deepEqual(await badges(), ['LIVE', '上次在播'].sort());
  await run(`window.pushStatuses(3, { '3001': { status: 'live' }, '3005': { status: 'offline' } });
    window.pushStatuses(2, { '3005': { status: 'live' } })`);
  await until(async () => (await badges()).length === 1, '确认下播后移出开播列表');
  assert.ok(await run('document.querySelector(".channel-list").textContent.includes("Test 3001")'),
    '旧状态包不能覆盖最新列表');
  await run('document.querySelector(".live-filter-pill").click()');
  const loginToggle = 'document.querySelector("input[name=launchAtLogin]:enabled")';
  await run('document.querySelector(".account-btn").click()');
  await until(() => run(loginToggle + '?.checked === false'), '开机自启默认不勾选');
  assert.deepEqual(await run('window.loginItemWrites'), [], '打开设置不应修改登录项');
  await run(loginToggle + '.click()');
  await until(() => run(loginToggle + '?.checked === true'), '勾选后应开启自启');
  await run('document.querySelector(".modal-header .mini-btn").click()');
  await until(() => run('!document.querySelector(".modal-card-wide")'), '设置应关闭');
  await run('document.querySelector(".account-btn").click()');
  await until(() => run(loginToggle + '?.checked === true'), '重新打开设置应读取系统状态');
  await run(loginToggle + '.click()');
  await until(() => run(loginToggle + '?.checked === false'), '取消勾选应关闭自启');
  assert.deepEqual(await run('window.loginItemWrites'), [true, false]);
  await run('document.querySelector(".modal-header .mini-btn").click()');
  await run('document.querySelector("button[aria-label=画面偏好]").click()');
  await until(() => run('!!document.querySelector("[data-quality-mode=balanced]")'), '画面偏好应当打开');
  await run('document.querySelector("[data-quality-mode=balanced]").click();document.querySelector("[data-compact-buffer]").click()');
  await until(() => run('window.saved?.stageQualityMode === "balanced" && window.saved.compactFlvBuffer'), '设置应保存');
  await until(async () => opened.length >= 7 && await playing() === 4, '三路副屏应切为均衡模式');
  assert.deepEqual(await run('window.requests.slice(4).map(r => r.previewHeight)'), [720, 720, 720]);
  await run('document.querySelector("button[aria-label=画面偏好]").click()');
  // The first dock and main pane trade roles, so an even number of clicks returns to the original layout.
  for (let i = 0; i < 10; i++) {
    await run('document.querySelector(".stage-dock-switch-overlay").click()');
    const slot = i % 2 === 0 ? 1 : 0;
    await until(() => run('!document.querySelectorAll("video")[' + slot + '].muted'), '主屏先切换声音');
  }
  await delay(2100);
  assert.equal(opened.length, 7, '快速切换回原主屏不应重复拉流');
  // A pending quality change must not spend bandwidth in a briefly hidden window.
  await run('document.querySelector(".stage-dock-switch-overlay").click()');
  await until(() => run('!document.querySelectorAll("video")[1].muted'), '新主屏先接管声音');
  await run('window.visibility(true)');
  await delay(2100);
  assert.equal(await run('window.requests.length'), 7, '最小化时不应为不可见的主副屏调档');
  await run('window.visibility(false)');
  await run('document.querySelector(".stage-dock-switch-overlay").click()');
  await until(() => run('!document.querySelectorAll("video")[0].muted'), '短暂隐藏后可以立刻切回主屏');
  assert.equal(opened.length, 7);
  const before = await run('window.checks');
  await run('window.visibility(true)');
  await delay(300);
  await run('window.pollChannels()');
  await delay(100);
  assert.equal(await run('window.checks'), before, '最小化后应停止桌面开播轮询');
  await until(() => active.size === 1, '静音副屏应休眠', 11000);
  assert.equal(await playing(), 1);
  await run('window.visibility(false)');
  await until(async () => await playing() === 4, '副屏应恢复');
  await delay(400);
  assert.equal(opened.length, 10, '恢复时每个副屏只应拉一次流');
  await run('document.querySelector(".direct-controls-group button[title*=Space]").click()');
  await until(() => active.size === 3, '暂停十秒后释放主屏', 14000);
  // Only advance the pause duration check. Keep network and media timers on the real clock.
  await run(`(() => {
    const now = Date.now;
    Date.now = () => now() + 70000;
    try { document.querySelector('.direct-controls-group button[title*=Space]').click(); }
    finally { Date.now = now; }
  })()`);
  await until(async () => await playing() === 4, '长暂停恢复应取得新地址');
  assert.equal(opened.length, 11, '主屏恢复只打开新地址');
  await run('window.mini(1)');
  await until(() => run('!!document.querySelector(".is-mini-target video")'), '副屏应成为小窗目标');
  await delay(2200);
  assert.equal(opened.length, 11, '进入小窗不应触发导播台自动换档');
  await until(() => active.size === 1, '小窗之外的静音画面应挂起', 9500);
  assert.ok(await run('document.querySelector(".is-mini-target video").currentTime > 8'), '小窗持续播放');
  await run('window.mini(null)');
  await until(async () => await playing() === 4, '退出小窗应恢复其余画面');
  await delay(2200);
  assert.equal(opened.length, 14, '退出小窗只恢复三个已挂起的分屏');
  const switchRoom = id => run(`(() => {
    const select = document.querySelector('.pane-channel-select');
    select.value = '${id}';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await switchRoom('3005');
  await until(() => run('!!window.finishOldRoom'), '旧直播间的解析应在等待中');
  await switchRoom('3006');
  await until(async () => opened.some(url => url.startsWith('/video/3006/')) && await playing() === 4,
    '不等旧请求完成即可切台');
  await run('window.finishOldRoom()');
  await delay(350);
  assert.equal(opened.length, 15, '切台不重开旧直播间，也不接受过期的解析结果。' + JSON.stringify(opened));
  assert.match(opened.at(-1), /^\/video\/3006\//);
  assert.deepEqual(await run('window.chatRooms.filter(id => id === "3005" || id === "3006")'),
    ['3006'], '切台时仅为当前已解析成功的直播间订阅弹幕');
  await switchRoom('3007');
  await until(async () => startupRequests.length >= 2 && await playing() === 4, '只有 FLV 头的线路应切到备线');
  assert.equal(await run('window.requests.at(-1).lineId'), 'backup');
  assert.ok(startupRequests[1] - startupRequests[0] < 5800, 'FLV 头不应推迟首帧超时');
  assert.equal(new Set(opened).size, opened.length, '不重新请求旧地址');
  console.log('Desktop playback smoke test passed');
}

// Run inside the isolated Electron profile used by desktop-playback.cjs.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { BrowserWindow, session } = require('electron');
const { attachWebviewWheel } = require('../dist-electron/main/webview-wheel.js');
const { createWebviewPointerActivityRelay } = require('../dist-electron/shared/pane-pointer-idle.js');

module.exports = async function exerciseIframeWheel() {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { webviewTag: true, sandbox: true, backgroundThrottling: false },
  });
  const host = win.webContents;
  const partition = 'offline-iframe-wheel';
  const guestSession = session.fromPartition(partition);
  const preload = pathToFileURL(path.resolve(__dirname, '../dist-electron/main/webview-preload.js')).href;
  guestSession.protocol.handle('https', ({ url }) => new Response(
    new URL(url).hostname === 'room.invalid'
      ? '<iframe style="width:500px;height:400px" src="https://player.test/video"></iframe>'
      : '<body style="height:300vh">local player</body>',
    { headers: { 'content-type': 'text/html' } }
  ));
  const signals = [];
  const relay = createWebviewPointerActivityRelay({ onEmit: event => signals.push(event.kind) });
  let guest, detach;
  host.once('did-attach-webview', (_, contents) => {
    guest = contents;
    detach = attachWebviewWheel(guest, input => relay.handleMouseEvent(input));
  });
  try {
    const html = `<webview partition="${partition}" preload="${preload}" style="width:640px;height:480px"
      src="https://room.invalid/room"></webview>`;
    await win.loadURL('data:text/html,' + encodeURIComponent(html));
    // Route through Chromium hit testing. Sending straight to the guest misses the child renderer.
    host.debugger.attach('1.3');
    const point = { x: 150, y: 150 };
    const players = ['https://player.test/video', 'https://other.invalid/replay'];
    for (const [index, url] of players.entries()) {
      if (index > 0) {
        await guest.executeJavaScript(`document.querySelector('iframe').src = ${JSON.stringify(url)}`);
        signals.length = 0;
      }
      for (let i = 0; i < 100; i++) {
        if (guest?.mainFrame.frames[0]?.url === url && !guest.isLoading()) break;
        await delay(50);
      }
      const child = guest?.mainFrame.frames[0];
      assert.equal(child?.url, url);
      assert.notEqual(child.processId, guest.mainFrame.processId, '必须使用独立进程的内嵌播放器');
      // A committed navigation can precede the compositor's hit-test update.
      // Wait for an actual move in the new child before sending the wheel.
      await child.executeJavaScript(`
        window.addEventListener('mousemove', () => { window.receivedMove = true; }, { once: true });
        window.dispatchEvent(new WheelEvent('wheel'));
      `);
      for (let i = 0; i < 50; i++) {
        point.x++;
        await host.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        await delay(50);
        if (await child.executeJavaScript('window.receivedMove')) break;
      }
      assert.ok(await child.executeJavaScript('window.receivedMove'), `鼠标未进入 ${url}`);
      await delay(150);
      assert.deepEqual(signals, [], '脚本合成事件不能唤醒控制栏');
      await host.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel', ...point, deltaX: 0, deltaY: 64,
      });
      for (let i = 0; i < 40; i++) {
        if (signals.length && await child.executeJavaScript('window.scrollY > 0')) break;
        await delay(50);
      }
      assert.ok(await child.executeJavaScript('window.scrollY > 0'), `滚轮必须实际滚动 ${url}`);
      assert.ok(signals.includes('wheel'), '跨进程 iframe 滚轮应通知宿主唤醒控制栏');
    }
    detach();
    detach = undefined;
    assert.equal(guest.ipc.listenerCount('livehub:frame-wheel'), 0, '停用后应解绑子页面滚轮监听');
  } finally {
    detach?.();
    relay.dispose();
    win.destroy();
    guestSession.protocol.unhandle('https');
  }
};

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createServer } = require('node:http');
const { CastServer } = require('../dist-electron/main/cast-server.js');

// Feed authenticated TV messages into the real resolver and ticket lifecycle without a LAN listener.
function tvFixture(t, result = {}) {
  const calls = [], frames = [];
  const state = {
    channels: [],
    settings: { panes: [{ slotIndex: 0, platform: 'bilibili', url: 'https://live.bilibili.com/1234' }] },
  };
  const server = new CastServer({
    getPersistedState: () => state,
    danmakuManager: { setCastCallbacks() {}, releaseReceiverLeases() {} },
    watchStatsTracker: { updateExternalLease() {}, clearExternalLeases() {} },
    async resolveStream(req) {
      calls.push(req);
      return {
        ok: true, status: 'live', platform: req.platform, roomId: req.roomId, qualities: [], lines: [],
        flvUrl: 'https://cdn.example.org/stream.flv', flvCodec: 'avc',
        referer: 'https://live.bilibili.com/', ...result,
      };
    },
  });
  server.enabled = true;
  server.httpServer = createServer();
  const ws = { readyState: 1, close() {}, send(text) { frames.push(JSON.parse(text)); } };
  const device = { role: 'tv', deviceId: 'tv', connected: true, wsClients: new Set([ws]) };
  server.pairedDevices.set(device.deviceId, device);
  t.after(() => server.shutdown());
  const send = msg => server.handleTvWsMessage(device, ws, msg);
  const stream = () => frames.filter(m => m.type === 'TV_STREAM').at(-1).stream;
  return {
    calls, server, stream,
    async hello(codecs) {
      send({ type: 'TV_HELLO', codecs });
      await new Promise(setImmediate);
    },
    reconnect(reason, epoch = stream().epoch) {
      send({ type: 'TV_RECONNECT_REQUEST', slotIndex: 0, epoch, reason });
    },
  };
}

test('电视只支持 FLV 时按实际管线选档，AV1 主流加 AVC 备用不会被标成 HEVC', async t => {
  const tv = tvFixture(t, {
    flvCodec: 'av1', flvFallbackUrl: 'https://cdn.example.org/avc.flv',
    hlsUrl: 'https://cdn.example.org/hd.m3u8',
  });
  await tv.hello({ mseH264: true, mseAv1: true, flvMse: true, nativeHls: false, hlsJs: false });
  assert.deepEqual(tv.calls[0].supportedContainers, { flv: true, hls: false });
  assert.equal(tv.stream().codec, 'av1');
  assert.ok(tv.stream().flvFallbackProxyUrl);
  assert.equal(tv.stream().hlsProxyUrl, undefined);
});

test('原生 HLS 电视忽略不能用的 FLV，未提供可用容器时不签发错误的票据', async t => {
  const tv = tvFixture(t, { hlsUrl: 'https://cdn.example.org/live.m3u8', hlsCodec: 'hevc' });
  await tv.hello({ mseH264: false, flvMse: false, nativeHls: true, hevc: true });
  assert.deepEqual(tv.calls[0].supportedContainers, { flv: false, hls: true });
  assert.equal(tv.calls[0].supportsHevc, true, '原生 HLS 接收端使用系统解码能力');
  assert.equal(tv.stream().container, 'hls');
  assert.equal(tv.stream().codec, 'hevc');
  assert.equal(tv.stream().flvProxyUrl, undefined);
  const unsupported = tvFixture(t);
  await unsupported.hello({ flvMse: false, nativeHls: true, hlsJs: false });
  assert.equal(unsupported.stream().status, 'error');
  assert.equal(unsupported.server.streamProxy.getTicketCountForTest(), 0);
});

test('电视无法解码 HLS 主流时只签发可用的 AVC 备流，HEVC 降级也覆盖原生 HLS', async t => {
  const hls = { flvUrl: undefined, hlsUrl: 'https://cdn.example.org/live.m3u8', hlsCodec: 'hevc' };
  const tv = tvFixture(t, { ...hls, flvFallbackUrl: 'https://cdn.example.org/avc.flv' });
  await tv.hello({ flvMse: true, hlsJs: true, mseH264: true, mseHevc: false, hevc: true });
  assert.equal(tv.stream().container, 'flv');
  assert.equal(tv.stream().codec, 'avc');
  assert.equal(tv.stream().hlsProxyUrl, undefined);
  assert.equal(tv.server.streamProxy.getTicketCountForTest(), 1);
  const native = tvFixture(t, hls);
  await native.hello({ flvMse: false, hlsJs: false, nativeHls: true, hevc: true });
  assert.equal(native.stream().codec, 'hevc');
  native.reconnect('hevc-decode-error');
  await new Promise(setImmediate);
  assert.equal(native.calls[1].supportsHevc, false);
  assert.equal(native.stream().status, 'error', '解析器仍返回不兼容流时不循环签发');
  assert.equal(native.server.streamProxy.getTicketCountForTest(), 0);
});

test('旧版电视不传管线能力时保留 HLS 备线，主流编码无需靠备用流推断', async t => {
  const tv = tvFixture(t, { flvCodec: 'hevc', hlsUrl: 'https://cdn.example.org/backup.m3u8' });
  await tv.hello({ mseH264: true, mseHevc: true });
  assert.equal(tv.stream().codec, 'hevc');
  assert.ok(tv.stream().flvProxyUrl && tv.stream().hlsProxyUrl);
});

test('新一代电视在节流窗口内再次断流，重复请求合并并在到期后重试一次', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const tv = tvFixture(t);
  await tv.hello({ mseH264: true, mseHevc: true });
  const first = tv.stream().epoch;
  tv.reconnect('flv-eof');
  await new Promise(setImmediate);
  t.mock.timers.tick(200);
  tv.reconnect('early-eof');
  tv.reconnect('hevc-decode-error');
  tv.reconnect('tv-player-error');
  t.mock.timers.tick(899);
  assert.equal(tv.calls.length, 2);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(tv.calls.length, 3);
  assert.equal(tv.calls[2].supportsHevc, false);
  tv.reconnect('manual-reload', first);
  t.mock.timers.tick(3000);
  assert.equal(tv.calls.length, 3);
});

test('新一轮解析或撤销电视权限都会取消待执行的重连和降级', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const tv = tvFixture(t);
  await tv.hello({ mseH264: true, mseHevc: true });
  tv.reconnect('flv-eof');
  await new Promise(setImmediate);
  tv.reconnect('hevc-decode-error');
  await tv.server.syncTargetSlotStream(true);
  t.mock.timers.tick(1500);
  assert.equal(tv.calls.length, 3);
  assert.equal(tv.calls[2].supportsHevc, true);
  tv.reconnect('flv-eof');
  await new Promise(setImmediate);
  tv.reconnect('early-eof');
  tv.server.revokeDevice('tv');
  t.mock.timers.tick(1500);
  assert.equal(tv.calls.length, 4);
  assert.equal(tv.server.currentStream, null);
});

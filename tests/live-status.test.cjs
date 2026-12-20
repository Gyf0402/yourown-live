const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkLiveStatuses, resolveDirectStream } = require('../dist-electron/main/stream-extractor.js');
const { LiveStatusCoordinator } = require('../dist-electron/main/live-status-coordinator.js');
const { CastServer } = require('../dist-electron/main/cast-server.js');
const { getLiveStatusLabel } = require('../dist-electron/shared/platforms.js');

function room(platform, roomId = '571920') {
  const hosts = { douyin: 'live.douyin.com', huya: 'www.huya.com', douyu: 'www.douyu.com', bilibili: 'live.bilibili.com' };
  return { id: platform + roomId, platform, roomId, url: 'https://' + hosts[platform] + '/' + roomId };
}

function transport(answer) {
  const calls = [];
  const options = {
    transportPolicy: 'restricted',
    async restrictedFetcher(input) {
      const url = new URL(input);
      if (url.hostname === 'live.douyin.com' && url.pathname === '/') {
        return new Response(null, { headers: { 'set-cookie': 'ttwid=anonymous; Path=/' } });
      }
      calls.push(url);
      const result = answer(url, calls.length);
      return result instanceof Response ? result : Response.json(result);
    },
  };
  return { options, calls };
}

const douyinRoom = status => ({
  status_code: 0, data: { data: [{
    status, title: '测试', stream_url: { flv_pull_url: { origin: 'https://live.example.org/room.flv' } },
  }] },
});

test('抖音空房间对象、非成功状态码及 HTTP 错误不作为主播下播证据', async () => {
  const target = room('douyin');
  for (const answer of [
    () => ({ data: { data: [] } }),
    () => ({ data: { data: [{ title: '缺状态' }] } }),
    () => ({ ...douyinRoom(4), status_code: 10002 }),
    () => Response.json(douyinRoom(4), { status: 503 }),
  ]) {
    const { options, calls } = transport(answer);
    assert.equal((await checkLiveStatuses([target], options))[target.id].status, 'unknown');
    assert.equal((await resolveDirectStream(target, {}, options)).status, 'error');
    assert.ok(calls.length <= 4, '状态查询与直连解析各最多重试一次');
  }
});

test('抖音残缺响应仅补查一次，明确已结束则立即生效', async () => {
  const target = room('douyin');
  for (const mode of ['probe', 'play']) {
    const { options, calls } = transport((_url, n) =>
      n === 1 ? { status_code: 0, data: {} } : douyinRoom('2'));
    const result = mode === 'probe' ? (await checkLiveStatuses([target], options))[target.id]
      : await resolveDirectStream(target, {}, options);
    assert.equal(result.status, 'live');
    assert.equal(calls.length, 2);
  }
  const { options, calls } = transport(() => douyinRoom(4));
  assert.equal((await checkLiveStatuses([target], options))[target.id].status, 'offline');
  assert.equal(calls.length, 1);
});

test('虎牙、斗鱼、B 站的缺失状态不能落入未开播，兼容字符型状态值', async () => {
  const targets = [room('huya'), room('douyu'), room('bilibili')];
  const check = async (huya, douyu, bili) => {
    const { options } = transport(url => {
      if (url.hostname === 'mp.huya.com') return { data: huya };
      if (url.hostname === 'www.douyu.com') return { room: { room_id: 571920, ...douyu } };
      return { code: 0, data: bili };
    });
    const statuses = await checkLiveStatuses(targets, options);
    return targets.map(target => statuses[target.id].status);
  };
  assert.deepEqual(await check({}, {}, {}), ['unknown', 'unknown', 'unknown']);
  assert.deepEqual(await check({ realLiveStatus: 'ON' }, { show_status: '1' }, { live_status: '1' }),
    ['live', 'live', 'live']);
  assert.deepEqual(await check({ liveStatus: 'REPLAY' }, { show_status: '1', videoLoop: '1' }, { live_status: '2' }),
    ['replay', 'replay', 'replay']);
  assert.deepEqual(await check({ liveStatus: 'OFF' }, { show_status: 2 }, { live_status: 0 }),
    ['offline', 'offline', 'offline']);
  const invalid = transport(() => ({ data: {} }));
  assert.equal((await resolveDirectStream(targets[0], {}, invalid.options)).status, 'error');
});

test('B 站批量检测缺少状态时只补查异常房间，保留已匹配短号的开播结果', async () => {
  const targets = [room('bilibili', '123'), room('bilibili', '456')];
  const { options, calls } = transport(url => url.pathname.endsWith('getRoomBaseInfo')
    ? { code: 0, data: { by_room_ids: {
      123000: { room_id: 123000, short_id: 123, live_status: '1' },
      456: { room_id: 456, live_status: null },
    } } }
    : { code: 0, data: { live_status: 1 } });
  const statuses = await checkLiveStatuses(targets, options);
  assert.deepEqual(targets.map(target => statuses[target.id].status), ['live', 'live']);
  assert.deepEqual(calls.map(url => url.searchParams.get('room_id')), [null, '456']);
});

test('检测偶发失败保留刚确认的直播，连续失败会过期，明确下播立即移出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const target = room('douyin');
  const binding = { ...target, channelId: target.id, expectedUrl: target.url };
  let status = 'unknown';
  const coordinator = new LiveStatusCoordinator(async () => ({
    [target.id]: { status, roomId: target.roomId, checkedAt: Date.now() },
  }), () => {});
  coordinator.setChannels([target], false);
  const refresh = async () => (await coordinator.refresh([target.id]))[target.id];
  const playing = () => coordinator.reportPlayerStatus({
    ...binding, observation: coordinator.capturePlayerObservation(binding), status: 'live', title: '正在播放',
  });
  assert.equal((await refresh()).status, 'unknown');
  playing();
  t.mock.timers.tick(60000);
  const stale = await refresh();
  assert.equal(stale.status, 'live');
  assert.equal(stale.stale, true);
  assert.equal(stale.checkedAt, 100000);
  assert.equal(stale.title, '正在播放');
  t.mock.timers.tick(60000);
  assert.equal((await refresh()).status, 'unknown');
  playing();
  assert.equal((await refresh()).stale, true);
  playing();
  assert.ok(!coordinator.getSnapshot().statuses[target.id].stale);
  status = 'offline';
  assert.equal((await refresh()).status, 'offline');
  status = 'unknown';
  assert.equal((await refresh()).status, 'unknown');
});

test('整批检测异常或漏掉房间时不会永久显示旧状态，换房后不继承旧徽标', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const target = room('huya');
  let call = 0;
  const coordinator = new LiveStatusCoordinator(async () => {
    if (++call === 1) return { [target.id]: { status: 'live', checkedAt: Date.now() } };
    if (call === 2) throw new Error('timeout');
    return {};
  }, () => {});
  const refresh = async () => (await coordinator.refresh([target.id]))[target.id];
  coordinator.setChannels([target], false);
  await refresh();
  t.mock.timers.tick(60000);
  assert.equal((await refresh()).stale, true);
  t.mock.timers.tick(60000);
  assert.equal((await refresh()).status, 'unknown');
  coordinator.setChannels([{ ...room('huya', '571921'), id: target.id }], false);
  assert.equal(coordinator.getSnapshot().statuses[target.id], undefined);
});

test('只有手机遥控器连接时也会刷新过期房间，与平板共用一次探测，断开后停止', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  let calls = 0;
  const target = room('huya');
  const coordinator = new LiveStatusCoordinator(async () => {
    calls++;
    return { [target.id]: { status: 'live', checkedAt: Date.now() } };
  }, () => {});
  coordinator.setChannels([target], false);
  const connect = async roles => {
    coordinator.updateReceiverPolling({ listening: true, pairedDevices: roles.map(role => ({ role, connected: true })) });
    await new Promise(setImmediate);
  };
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  await connect(['tv']);
  await advance(60000);
  assert.equal(calls, 0);
  await connect(['remote']);
  assert.equal(calls, 1);
  await connect(['remote', 'pad']);
  await advance(55000);
  assert.equal(calls, 1);
  await advance(5000);
  assert.equal(calls, 2);
  await connect(['pad']);
  await advance(60000);
  assert.equal(calls, 3);
  await connect([]);
  await advance(60000);
  assert.equal(calls, 3);
});

test('遥控器和平板可区分状态不明、已下播和上次在播，不会把过期状态标成正在直播', t => {
  const target = { ...room('douyin'), name: '直播间', group: '综合' };
  const live = { status: 'live', checkedAt: 123, stale: true };
  const server = new CastServer({
    getPersistedState: () => ({ channels: [target], settings: { panes: [] } }),
    getLiveStatuses: () => ({ [target.id]: live }),
    danmakuManager: { setCastCallbacks() {}, releaseReceiverLeases() {} },
    watchStatsTracker: { clearExternalLeases() {} },
  });
  t.after(() => server.shutdown());
  const remote = server.buildRemoteStateMessage().channels[0];
  const pad = server.padSessions.projectStatuses()[target.id];
  assert.equal(remote.liveStatusStale, true);
  assert.equal(pad.stale, true);
  assert.equal(getLiveStatusLabel(remote.liveStatus, remote.liveStatusStale), '上次在播');
  assert.equal(getLiveStatusLabel(pad.status, pad.stale), '上次在播');
  assert.equal(getLiveStatusLabel('unknown'), '待确认');
  assert.equal(getLiveStatusLabel('offline'), '未开播');
  assert.equal(getLiveStatusLabel('live'), '直播中');
});

test('抖音明确 room_status=2 且空房间列表直接判未开播；虎牙和 B 站轮播不覆盖为未开播', async () => {
  const dy = room('douyin', '88001');
  const dyT = transport(() => ({ status_code: 0, data: { room_status: 2, data: [], user: { nickname: '离线主播' } } }));
  const dyStatus = (await checkLiveStatuses([dy], dyT.options))[dy.id];
  assert.equal(dyStatus.status, 'offline');
  assert.equal(dyStatus.anchorName, '离线主播');
  assert.equal(dyT.calls.length, 1);

  const hy = room('huya', '88002');
  const hyT = transport(() => ({ data: { liveStatus: 'REPLAY', profileInfo: { nick: '轮播虎牙' } } }));
  const hyStream = await resolveDirectStream(hy, {}, hyT.options);
  assert.equal(hyStream.ok, false);
  assert.equal(hyStream.status, 'replay');

  const bl = room('bilibili', '88003');
  const blT = transport(url => url.pathname.includes('get_info')
    ? { code: 0, data: { room_id: 88003, uid: 1, live_status: 2, title: '轮播中' } }
    : { code: 0, data: { room_id: 88003, uid: 1, live_status: 2 } });
  const blSession = { cookies: { get: async () => [] } };
  const blStream = await resolveDirectStream(bl, blSession, blT.options);
  assert.equal(blStream.ok, false);
  assert.equal(blStream.status, 'replay');

  const coordinator = new LiveStatusCoordinator(async () => ({}), () => {});
  coordinator.setChannels([hy], false);
  const binding = { ...hy, channelId: hy.id, expectedUrl: hy.url };
  coordinator.reportPlayerStatus({
    ...binding, observation: coordinator.capturePlayerObservation(binding), status: 'replay', title: '轮播中',
  });
  assert.equal(coordinator.getSnapshot().statuses[hy.id].status, 'replay');
});

test('refresh(ids, maxAgeMs) 跳过近期已探测频道，且正在播放房间超过 90 秒仍保留上次在播', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 200000 });
  const target = room('douyin', '99001');
  let probes = 0;
  let nextStatus = 'live';
  let playing = true;
  const coordinator = new LiveStatusCoordinator(async () => {
    probes++;
    return { [target.id]: { status: nextStatus, roomId: target.roomId, checkedAt: Date.now() } };
  }, () => {}, (id) => playing && id === target.id);
  coordinator.setChannels([target], false);

  await coordinator.refresh([target.id], 45_000);
  assert.equal(probes, 1);
  t.mock.timers.tick(10_000);
  await coordinator.refresh([target.id], 45_000);
  assert.equal(probes, 1, '45 秒内重复自动轮询应直接复用结果');
  await coordinator.refresh([target.id]);
  assert.equal(probes, 2, '手动刷新不传 maxAgeMs 应立即探测');

  nextStatus = 'unknown';
  t.mock.timers.tick(120_000);
  const stillPlaying = (await coordinator.refresh([target.id]))[target.id];
  assert.equal(stillPlaying.status, 'live');
  assert.equal(stillPlaying.stale, true);

  playing = false;
  const afterStop = (await coordinator.refresh([target.id]))[target.id];
  assert.equal(afterStop.status, 'unknown');
});

test('投屏与平板 WebSocket 发送背压：超 256 KiB 丢弃弹幕批次，超 2 MiB 断开慢连接', async () => {
  const { PadSessionController } = require('../dist-electron/main/pad-session.js');
  const server = new CastServer({
    getPersistedState: () => ({ channels: [], settings: { panes: [] } }),
    danmakuManager: { setCastCallbacks() {}, releaseReceiverLeases() {} },
    watchStatsTracker: { clearExternalLeases() {}, updateExternalLease() {} },
  });
  const sent = [];
  let terminated = false;
  const slowWs = {
    readyState: 1,
    bufferedAmount: 300 * 1024,
    send(msg) { sent.push(msg); },
    terminate() { terminated = true; },
    close() { terminated = true; },
  };
  server.pairedDevices.set('tv-1', {
    deviceId: 'tv-1', role: 'tv', connected: true, wsClients: new Set([slowWs]),
  });
  server.currentStream = { status: 'live', platform: 'huya', roomId: '100' };
  server.handleCastDanmakuBatch('tv-1', 'huya:100', [{ id: '1', user: 'u', text: 'hi', ts: 1 }]);
  assert.equal(sent.length, 0, '高堆积时应丢弃可丢弃的弹幕批次');
  assert.equal(terminated, false);
  server.handleCastDanmakuStatus('tv-1', { slotIndex: 0, state: 'connected', platform: 'huya' });
  assert.equal(sent.length, 1, '未超硬上限时状态控制帧仍应发送');

  slowWs.bufferedAmount = 3 * 1024 * 1024;
  server.handleCastDanmakuStatus('tv-1', { slotIndex: 0, state: 'connected', platform: 'huya' });
  assert.equal(terminated, true, '超过 2 MiB 硬上限应断开假死连接');
  await server.shutdown();

  const padSent = [];
  let padTerminated = false;
  const padWs = {
    readyState: 1,
    bufferedAmount: 300 * 1024,
    send(msg) { padSent.push(msg); },
    terminate() { padTerminated = true; },
    close() { padTerminated = true; },
  };
  const pad = new PadSessionController({
    getPersistedState: () => ({ channels: [], settings: { panes: [] } }),
    getLiveStatuses: () => ({}),
    getAuthSummary: async () => ({ platforms: {} }),
    resolveStream: async () => ({ ok: false, status: 'error', qualities: [], lines: [], referer: '' }),
    streamProxy: { revokeTicketsForReceiver() {}, revokeRootTickets() {} },
    danmakuManager: { setLease() {}, releaseLease() {}, releaseReceiverLeases() {}, getSuperChatSnapshot() { return null; } },
    watchStatsTracker: { updateExternalLease() {}, clearExternalLeases() {} },
  });
  pad.devices.set('pad-1', {
    deviceId: 'pad-1', welcomed: true, activeWs: padWs, slots: [], roomRefs: new Map(),
  });
  pad.emitDanmakuFrame(pad.devices.get('pad-1'), { type: 'PAD_DANMAKU_BATCH', batch: [] });
  assert.equal(padSent.length, 0);
  pad.emitDanmakuFrame(pad.devices.get('pad-1'), { type: 'PAD_DANMAKU_STATUS', status: { state: 'connected' } });
  assert.equal(padSent.length, 1);
  padWs.bufferedAmount = 3 * 1024 * 1024;
  pad.emitDanmakuFrame(pad.devices.get('pad-1'), { type: 'PAD_DANMAKU_STATUS', status: { state: 'connected' } });
  assert.equal(padTerminated, true);
  pad.shutdown();
});

test('斗鱼与小红书可直连播放的轮播房保持 replay 状态，不误变为 live 或 offline', async () => {
  const douyuSession = { cookies: { get: async () => [] } };
  const douyuPlayable = room('douyu', '88011');
  const douyuPlayableT = transport((url) => {
    if (url.pathname === '/betard/88011') {
      return { room: { room_id: 88011, show_status: 1, videoLoop: 1, nickname: '斗鱼轮播主播', room_name: '精彩回放' } };
    }
    if (url.pathname === '/swf_api/homeH5Enc') {
      return { data: { room88011: 'function ub98484234(rid) { return "signedRid=" + rid; }' } };
    }
    if (url.pathname === '/lapi/live/getH5Play/88011') {
      return { error: 0, data: { rtmp_url: 'https://stream.example.test/live', rtmp_live: '88011.flv', rate: 0 } };
    }
    assert.fail(`未预期的斗鱼请求 ${url.href}`);
  });

  const initialStatuses = await checkLiveStatuses([douyuPlayable], douyuPlayableT.options);
  assert.equal(initialStatuses[douyuPlayable.id].status, 'replay');

  const coordinator = new LiveStatusCoordinator(async () => initialStatuses, () => {});
  coordinator.setChannels([douyuPlayable], false);
  await coordinator.refresh([douyuPlayable.id]);
  assert.equal(coordinator.getSnapshot().statuses[douyuPlayable.id].status, 'replay');

  const binding = { ...douyuPlayable, channelId: douyuPlayable.id, expectedUrl: douyuPlayable.url };
  const observation = coordinator.capturePlayerObservation(binding);
  const playableStream = await resolveDirectStream(douyuPlayable, douyuSession, douyuPlayableT.options);
  assert.equal(playableStream.ok, true);
  assert.equal(playableStream.status, 'replay');
  assert.equal(playableStream.flvUrl, 'https://stream.example.test/live/88011.flv');

  coordinator.reportPlayerStatus({
    ...binding,
    observation,
    status: playableStream.status,
    title: playableStream.title,
    anchorName: playableStream.anchorName,
  });
  assert.equal(coordinator.getSnapshot().statuses[douyuPlayable.id].status, 'replay');

  const douyuUnplayable = room('douyu', '88012');
  const douyuUnplayableT = transport((url) => {
    if (url.pathname === '/betard/88012') {
      return { room: { room_id: 88012, show_status: '1', videoLoop: '1', nickname: '斗鱼离线轮播', room_name: '录播中' } };
    }
    if (url.pathname === '/swf_api/homeH5Enc') {
      return { data: { room88012: 'function ub98484234(rid) { return "signedRid=" + rid; }' } };
    }
    if (url.pathname === '/lapi/live/getH5Play/88012') {
      return { error: -5, msg: '房间未开播' };
    }
    assert.fail(`未预期的斗鱼请求 ${url.href}`);
  });
  const unplayableStream = await resolveDirectStream(douyuUnplayable, douyuSession, douyuUnplayableT.options);
  assert.equal(unplayableStream.ok, false);
  assert.equal(unplayableStream.status, 'replay');
  assert.match(unplayableStream.error || '', /轮播/);

  const xhsRoomId = '570576144839352150';
  const xhsRoom = {
    id: `xiaohongshu${xhsRoomId}`,
    platform: 'xiaohongshu',
    roomId: xhsRoomId,
    url: `https://www.xiaohongshu.com/livestream/${xhsRoomId}`,
  };
  const xhsT = transport(() => {
    const state = {
      liveStream: {
        liveStatus: 'success',
        roomData: {
          hostInfo: { nickName: '小红书轮播' },
          roomInfo: {
            status: 2,
            roomId: xhsRoomId,
            roomTitle: '【重播】精选回放',
            pullConfig: JSON.stringify({
              h264: [{ quality_type: 'HD', quality_name: '原画', master_url: `https://live-source-play.xhscdn.com/live/${xhsRoomId}.flv` }],
            }),
          },
        },
      },
    };
    return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`, { status: 200 });
  });
  const xhsStream = await resolveDirectStream(xhsRoom, {}, xhsT.options);
  assert.equal(xhsStream.ok, true);
  assert.equal(xhsStream.status, 'replay');
  assert.equal(xhsStream.flvUrl, `https://live-source-play.xhscdn.com/live/${xhsRoomId}.flv`);
});

test('平板端对可播放的 replay 流正常放行播放，对不可播放的 replay 仍提示轮播离线', async (t) => {
  const { EventEmitter } = require('node:events');
  const { PadSessionController } = require('../dist-electron/main/pad-session.js');
  const { CastStreamProxy } = require('../dist-electron/main/cast-stream-proxy.js');
  const proxy = new CastStreamProxy();
  let mode = 'playable';
  const controller = new PadSessionController({
    streamProxy: proxy,
    getPersistedState: () => ({ channels: [], settings: { panes: [] } }),
    getLiveStatuses: () => ({}),
    getAuthSummary: async () => ({}),
    resolveStream: async (req) => mode === 'playable'
      ? {
          ok: true, platform: req.platform, roomId: req.roomId, status: 'replay',
          title: '斗鱼轮播', flvUrl: 'https://stream.example.test/live/88011.flv',
          referer: 'https://www.douyu.com/88011', qualities: [], lines: [],
        }
      : {
          ok: false, platform: req.platform, roomId: req.roomId, status: 'replay',
          title: '虎牙轮播', referer: 'https://www.huya.com/88002', qualities: [], lines: [],
          error: '主播当前正在轮播，可切换网页模式观看',
        },
    acquireDanmaku: () => {},
    releaseDanmaku: () => {},
  });
  t.after(() => controller.shutdown());

  const frames = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data) { frames.push(JSON.parse(data)); },
    close() {},
    terminate() {},
    ping() {},
  });
  const session = controller.attach('pad-replay', ws);
  await session.message({
    type: 'PAD_HELLO', mode: 'connect',
    codecs: { flvMse: true, hlsJs: true, nativeHls: false, mseHevc: false, mseAv1: false },
  });

  await session.message({
    type: 'PAD_OPEN_SLOT', slotIndex: 0, cmdId: 'open-playable',
    playRef: { kind: 'room', platform: 'douyu', roomId: '88011' },
  });
  const playableFrame = frames.findLast((f) => f.type === 'PAD_SLOT_STREAM')?.stream;
  assert.equal(playableFrame.status, 'live');
  assert.ok(playableFrame.flvProxyUrl);
  assert.equal(playableFrame.error, undefined);

  mode = 'unplayable';
  await session.message({
    type: 'PAD_OPEN_SLOT', slotIndex: 0, cmdId: 'open-unplayable',
    playRef: { kind: 'room', platform: 'huya', roomId: '88002' },
  });
  const unplayableFrame = frames.findLast((f) => f.type === 'PAD_SLOT_STREAM')?.stream;
  assert.equal(unplayableFrame.status, 'offline');
  assert.equal(unplayableFrame.flvProxyUrl, undefined);
  assert.equal(unplayableFrame.error, '主播当前正在轮播');
});

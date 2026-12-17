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

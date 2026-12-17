const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveDirectStream } = require('../dist-electron/main/stream-extractor.js');

function douyuSession(t, roomId, multirates) {
  const rates = [];
  const failures = new Map();
  t.mock.method(global, 'fetch', async () => Response.json({ room: { room_id: Number(roomId), show_status: 1 } }));
  const session = {
    cookies: { get: async () => [] },
    async fetch(url, init) {
      if (url.includes('/homeH5Enc')) {
        return Response.json({ data: { ['room' + roomId]: 'function ub98484234(){return "test=1"}' } });
      }
      const rate = Number(new URLSearchParams(init.body).get('rate'));
      rates.push(rate);
      if (failures.has(rate)) return Response.json({ error: failures.get(rate) });
      return Response.json({ error: 0, data: {
        rtmp_url: 'https://live.example.org', rtmp_live: rate + '.flv', rate,
        multirates,
      } });
    },
  };
  return { session, rates, failures };
}

test('斗鱼按本房间的多码率列表选择副屏档位，调档失败时沿用可用地址', async t => {
  const roomId = '812367';
  const { session, rates, failures } = douyuSession(t, roomId, [
    { name: '原画', rate: 0 }, { name: '720P', rate: 2 }, { name: '480P', rate: 91 },
  ]);
  const req = { platform: 'douyu', roomId, previewHeight: 480 };
  const preview = await resolveDirectStream(req, session);
  assert.equal(preview.flvUrl, 'https://live.example.org/91.flv');
  assert.equal(preview.qualities.find(q => q.id === '2').locked, false, '主动选择低档不会锁定可用的高档');
  failures.set(91, 2);
  assert.equal((await resolveDirectStream(req, session)).flvUrl, 'https://live.example.org/2.flv');
  assert.equal((await resolveDirectStream({ ...req, qualityId: '0' }, session)).flvUrl, 'https://live.example.org/0.flv');
  assert.deepEqual(rates, [2, 91, 2, 91, 0]);
});

test('斗鱼房间没有常见的 2 号档时先取得可用流，再按房间提供的标识选择副屏档', async t => {
  const roomId = '812368';
  const { session, rates, failures } = douyuSession(t, roomId, [
    { name: '原画', rate: 0 }, { name: '720P', rate: 93 },
  ]);
  failures.set(2, 2);
  const req = { platform: 'douyu', roomId, previewHeight: 720 };
  const result = await resolveDirectStream(req, session);
  assert.equal(result.flvUrl, 'https://live.example.org/93.flv');
  assert.deepEqual(rates, [2, 0, 93]);
  failures.set(2, -5);
  assert.equal((await resolveDirectStream(req, session)).status, 'offline');
  assert.deepEqual(rates, [2, 0, 93, 2]);
});

test('小红书副屏在可播放的档位中选取，手选原画继续生效', async t => {
  const roomId = '570576144839352149';
  const h264 = [['HD', '原画'], ['SD', '720P'], ['LD', '480P']].map(([quality_type, quality_type_name]) => ({
    quality_type, quality_type_name, master_url: 'https://live-source-play.xhscdn.com/live/' + quality_type + '.flv',
  }));
  const roomInfo = { status: 2, roomId, pullConfig: JSON.stringify({ h264 }) };
  const state = { liveStream: { liveStatus: 'success', roomData: { roomInfo } } };
  t.mock.method(global, 'fetch', async () => new Response('<script>window.__INITIAL_STATE__=' + JSON.stringify(state) + '</script>'));
  for (const [previewHeight, qualityId, expected] of [[720, undefined, 'SD'], [480, undefined, 'LD'], [480, 'HD', 'HD']]) {
    const result = await resolveDirectStream({ platform: 'xiaohongshu', roomId, previewHeight, qualityId }, {});
    assert.equal(result.flvUrl, 'https://live-source-play.xhscdn.com/live/' + expected + '.flv');
  }
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveDirectStream, checkLiveStatuses } = require('../dist-electron/main/stream-extractor.js');

const tick = () => new Promise(setImmediate);

test('B 站桌面抓流的两秒房间信息期限覆盖收到响应头后的正文读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let roomSignal, askedForPlayback = false;
  const session = {
    cookies: { get: async () => [] },
    fetch: async (url, { signal }) => {
      if (url.includes('Room/get_info')) {
        roomSignal = signal;
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(Buffer.from('{"code":'));
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        } }));
      }
      if (url.includes('getRoomPlayInfo')) askedForPlayback = true;
      return Response.json({ code: -1 });
    },
  };
  const request = resolveDirectStream({ platform: 'bilibili', roomId: '3036' }, session);
  await tick();
  t.mock.timers.tick(1999);
  assert.equal(roomSignal.aborted, false);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(roomSignal.aborted, true);
  assert.equal(askedForPlayback, true);
  assert.equal((await request).status, 'error');
});

test('普通抓流和状态查询中，无法读完 JSON 的响应也有截止时间', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  t.mock.method(global, 'fetch', async (_url, { signal }) => {
    signals.push(signal);
    return { ok: true, json: () => new Promise(() => {}) };
  });
  const direct = resolveDirectStream({ platform: 'huya', roomId: '36189' }, {});
  const statuses = checkLiveStatuses([{ id: 'a', platform: 'huya', roomId: '36189' }]);
  await tick();
  t.mock.timers.tick(8500);
  await tick();
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal((await direct).status, 'error');
  assert.equal((await statuses).a.status, 'unknown');
});

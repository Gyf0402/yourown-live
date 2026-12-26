const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  StreamResolutionCancelledError,
  StreamResolutionPriority,
  StreamResolutionScheduler,
} = require('../dist-electron/main/stream-resolution-scheduler.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okResult(platform, roomId) {
  return {
    ok: true,
    platform,
    roomId,
    status: 'live',
    flvUrl: `https://cdn.example/${platform}/${roomId}.flv`,
    referer: 'https://example.com',
    qualities: [{ id: '1', label: '原画', active: true }],
    lines: [{ id: 'l1', label: '主线', active: true }],
  };
}

test('并发配额、主屏专属快车道与优先级排队：3 路副窗占满时主屏仍立即直通执行', async () => {
  const inflight = [];
  let maxConcurrentDock = 0;
  let curDock = 0;
  let maxPerPlat = 0;
  const platCur = new Map();

  const scheduler = new StreamResolutionScheduler({
    maxDesktopConcurrency: 4,
    maxDockConcurrency: 3,
    maxPerPlatformConcurrency: 2,
    perPlatformStaggerMs: 0,
    executor: async (req) => {
      const d = deferred();
      const isDock = req.roomId.startsWith('dock');
      if (isDock) {
        curDock += 1;
        maxConcurrentDock = Math.max(maxConcurrentDock, curDock);
      }
      const pc = (platCur.get(req.platform) ?? 0) + 1;
      platCur.set(req.platform, pc);
      maxPerPlat = Math.max(maxPerPlat, pc);
      inflight.push({ req, d, isDock });
      try {
        return await d.promise;
      } finally {
        if (isDock) curDock -= 1;
        platCur.set(req.platform, (platCur.get(req.platform) ?? 1) - 1);
      }
    },
  });

  // Queue 6 dock tasks across platforms -> only 3 dock tasks run concurrently (max 2 per platform)
  const dockPromises = [
    scheduler.schedule({ platform: 'huya', roomId: 'dock-1' }, { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }),
    scheduler.schedule({ platform: 'huya', roomId: 'dock-2' }, { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }),
    scheduler.schedule({ platform: 'douyu', roomId: 'dock-3' }, { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }),
    scheduler.schedule({ platform: 'bilibili', roomId: 'dock-4' }, { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }),
    scheduler.schedule({ platform: 'huya', roomId: 'dock-5' }, { lane: 'dock', priority: StreamResolutionPriority.MANUAL_PREVIEW }),
  ];

  assert.equal(inflight.length, 3);
  assert.equal(maxConcurrentDock, 3);
  assert.equal(maxPerPlat, 2);

  // Main lane arrives while 3 dock lanes are full -> immediately starts in the reserved 4th slot!
  const mainPromise = scheduler.schedule(
    { platform: 'bilibili', roomId: 'main-room' },
    { lane: 'main', priority: StreamResolutionPriority.MAIN }
  );
  assert.equal(inflight.length, 4);
  assert.equal(inflight[3].req.roomId, 'main-room');

  // Resolve main and dock tasks
  inflight[3].d.resolve(okResult('bilibili', 'main-room'));
  assert.equal((await mainPromise).roomId, 'main-room');

  // Resolve huya dock-1 -> MANUAL_PREVIEW (dock-5) should jump ahead of PAGE_AUTO (dock-4)!
  inflight[0].d.resolve(okResult('huya', 'dock-1'));
  await new Promise((r) => setImmediate(r));
  assert.equal(inflight[4].req.roomId, 'dock-5');

  while (inflight.length > 0) {
    const item = inflight.shift();
    item.d.resolve(okResult(item.req.platform, item.req.roomId));
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(dockPromises);
  assert.equal(maxConcurrentDock, 3);
  assert.equal(maxPerPlat, 2);
  scheduler.dispose();
});

test('快速翻页标签取消零上游请求、在途合并去重不污染 playerObservation、authEpoch 隔离', async () => {
  const started = [];
  const gates = [];

  const scheduler = new StreamResolutionScheduler({
    maxDesktopConcurrency: 4,
    maxDockConcurrency: 2,
    maxPerPlatformConcurrency: 2,
    perPlatformStaggerMs: 0,
    executor: async (req, signal) => {
      const d = deferred();
      started.push({ req, signal });
      gates.push(d);
      return await d.promise;
    },
  });

  // Coalesce two callers for the same room with distinct playerObservation bindings
  const p1 = scheduler.schedule(
    { platform: 'bilibili', roomId: '1000', previewHeight: 480 },
    {
      lane: 'dock',
      priority: StreamResolutionPriority.PAGE_AUTO,
      tags: ['page:0'],
      cloneForCaller: (r) => ({ ...r, playerObservation: { targetVersion: 1, requestSeq: 1 } }),
    }
  );
  const p2 = scheduler.schedule(
    { platform: 'bilibili', roomId: '1000', previewHeight: 480 },
    {
      lane: 'dock',
      priority: StreamResolutionPriority.MANUAL_PREVIEW,
      tags: ['page:0'],
      cloneForCaller: (r) => ({ ...r, playerObservation: { targetVersion: 2, requestSeq: 9 } }),
    }
  );
  assert.equal(started.length, 1);
  assert.equal(scheduler.getDiagnostics().coalescedHits, 1);

  // Fill second slot + enqueue 3 more tasks on page:0
  const pFill = scheduler.schedule(
    { platform: 'douyu', roomId: '2000' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO, tags: ['page:0'] }
  );
  const pQueued1 = scheduler.schedule(
    { platform: 'huya', roomId: '3001' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO, tags: ['page:0'] }
  );
  const pQueued2 = scheduler.schedule(
    { platform: 'huya', roomId: '3002' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO, tags: ['page:0'] }
  );
  assert.equal(started.length, 2);

  // Resolve coalesced first job -> each caller gets isolated observation!
  gates[0].resolve(okResult('bilibili', '1000'));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1.playerObservation, { targetVersion: 1, requestSeq: 1 });
  assert.deepEqual(r2.playerObservation, { targetVersion: 2, requestSeq: 9 });

  // Now pQueued1 started, pQueued2 is still queued -> cancel page:0 drops pQueued2 with zero upstream call!
  const cancelled = scheduler.cancelByTag('page:0');
  assert.ok(cancelled >= 2);
  assert.equal(started[1].signal.aborted, true);
  await assert.rejects(pFill, StreamResolutionCancelledError);
  await assert.rejects(pQueued1, StreamResolutionCancelledError);
  await assert.rejects(pQueued2, StreamResolutionCancelledError);
  // huya 3002 was never sent upstream
  assert.equal(started.some((s) => s.req.roomId === '3002'), false);

  // Finish aborted running tasks cleanly
  for (const g of gates.slice(1)) g.resolve(okResult('douyu', '2000'));
  await new Promise((r) => setImmediate(r));

  // Auth epoch bump cancels pre-login in-flight request AND prevents coalescing with post-login request
  const preLogin = scheduler.schedule(
    { platform: 'bilibili', roomId: '8888' },
    { lane: 'main', priority: StreamResolutionPriority.MAIN }
  );
  scheduler.bumpAuthEpoch('bilibili');
  await assert.rejects(preLogin, StreamResolutionCancelledError);
  const postLogin = scheduler.schedule(
    { platform: 'bilibili', roomId: '8888' },
    { lane: 'main', priority: StreamResolutionPriority.MAIN }
  );
  const bili8888Starts = started.filter((s) => s.req.roomId === '8888');
  assert.equal(bili8888Starts.length, 2);
  assert.equal(bili8888Starts[0].signal.aborted, true);
  gates[gates.length - 2].resolve(okResult('bilibili', '8888'));
  gates[gates.length - 1].resolve(okResult('bilibili', '8888'));
  const postRes = await postLogin;
  assert.equal(postRes.ok, true);
  scheduler.dispose();
});

test('过期结果丢弃与 429 平台退避', async () => {
  let valid = true;
  let calls = 0;
  let clock = 1000;
  const scheduler = new StreamResolutionScheduler({
    maxDesktopConcurrency: 4,
    maxDockConcurrency: 3,
    maxPerPlatformConcurrency: 2,
    perPlatformStaggerMs: 0,
    rateLimitBackoffMs: 40,
    random: () => 0.5, // 1.0x backoff = 40ms
    now: () => clock,
    executor: async (req) => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          platform: req.platform,
          roomId: req.roomId,
          status: 'error',
          referer: '',
          qualities: [],
          lines: [],
          error: 'HTTP 429 Too Many Requests',
        };
      }
      return okResult(req.platform, req.roomId);
    },
  });

  // First call hits 429 -> arms 40ms backoff on douyin
  const res429 = await scheduler.schedule(
    { platform: 'douyin', roomId: '1' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }
  );
  assert.equal(res429.ok, false);

  // Second call on douyin is deferred until backoff elapses
  const p2 = scheduler.schedule(
    { platform: 'douyin', roomId: '2' },
    { lane: 'dock', priority: StreamResolutionPriority.PAGE_AUTO }
  );
  assert.equal(calls, 1);
  clock += 50;
  await new Promise((r) => setTimeout(r, 60));
  const res2 = await p2;
  assert.equal(res2.ok, true);
  assert.equal(calls, 2);

  // Stale result discarded when isStillValid becomes false before completion
  const gate = deferred();
  const staleScheduler = new StreamResolutionScheduler({
    perPlatformStaggerMs: 0,
    executor: () => gate.promise,
  });
  const stalePromise = staleScheduler.schedule(
    { platform: 'huya', roomId: '99' },
    {
      lane: 'dock',
      priority: StreamResolutionPriority.PAGE_AUTO,
      isStillValid: () => valid,
    }
  );
  valid = false;
  gate.resolve(okResult('huya', '99'));
  await assert.rejects(stalePromise, StreamResolutionCancelledError);
  assert.equal(staleScheduler.getDiagnostics().discardedStaleResults, 1);

  scheduler.dispose();
  staleScheduler.dispose();
});

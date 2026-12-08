const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  detectPlatformFromUrl,
  findMatchingLiveChannel,
  mergeImportedChannels,
  parseBackupChannels,
  parseLiveInput,
  supportsDirectDanmaku,
} = require('../dist-electron/shared/platforms.js');
const {
  buildStreamerSecondsLookup,
  buildWatchStatsReport,
  createEmptyWatchStatsStore,
  recordWatchElapsed,
  removeStreamerFromWatchStats,
  resolveTrackedLiveTarget,
  validateWatchStatsBackup,
} = require('../dist-electron/shared/watch-stats.js');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');
const {
  checkLiveStatuses,
  cleanupStreamExtractor,
  parseXiaohongshuInitialState,
  resolveDirectStream,
} = require('../dist-electron/main/stream-extractor.js');

test('Xiaohongshu input routing preserves xsec_token on rooms, separates plaza and free-web notes, and enforces domain boundaries', () => {
  const shareRoomUrl =
    'https://www.xiaohongshu.com/livestream/dynAlias99/570576144839352149?xsec_token=AbcQrLoginToken_123&xsec_source=pc_live';
  const parsedNewPath = parseLiveInput(`小红书直播分享 【淞淞的小红书直播间】 ${shareRoomUrl}`);
  assert.equal(parsedNewPath.ok, true);
  assert.equal(parsedNewPath.platform, 'xiaohongshu');
  assert.equal(parsedNewPath.roomId, '570576144839352149');
  assert.equal(parsedNewPath.suggestedName, '淞淞');
  assert.equal(parsedNewPath.url, shareRoomUrl);

  const reverseAlias = parseLiveInput(
    'http://www.xiaohongshu.com/livestream/570576144839352149/antiBlockAlias?xsec_token=tok2'
  );
  assert.equal(reverseAlias.ok, true);
  assert.equal(reverseAlias.platform, 'xiaohongshu');
  assert.equal(reverseAlias.roomId, '570576144839352149');
  assert.equal(
    reverseAlias.url,
    'https://www.xiaohongshu.com/livestream/570576144839352149/antiBlockAlias?xsec_token=tok2'
  );

  // Ambiguous two-numeric-segment path must NOT guess a roomId
  const ambiguous = parseLiveInput(
    'https://www.xiaohongshu.com/livestream/570501740524334550/570576144839352149'
  );
  assert.equal(ambiguous.ok, true);
  assert.equal(ambiguous.platform, 'web');

  // Plaza route
  const plaza = parseLiveInput('https://www.xiaohongshu.com/livelist');
  assert.equal(plaza.ok, true);
  assert.equal(plaza.platform, 'xiaohongshu');
  assert.equal(plaza.roomId, 'home');

  // Notes, profiles, and home feed stay on Free Web and accrue zero live watch stats
  for (const webUrl of [
    'https://www.xiaohongshu.com/explore/672a1b3c000000001a02b3c4?xsec_token=noteTok',
    'https://www.xiaohongshu.com/user/profile/6ad62b400000000005007c00',
    'https://www.xiaohongshu.com/',
  ]) {
    const res = parseLiveInput(webUrl);
    assert.equal(res.ok, true);
    assert.equal(res.platform, 'web');
    assert.equal(resolveTrackedLiveTarget(webUrl, webUrl, 'web'), null);
    assert.equal(resolveTrackedLiveTarget(webUrl, shareRoomUrl, 'xiaohongshu'), null);
  }

  // Plaza -> Room navigation inside live webview resolves active room target accurately
  const plazaToRoom = resolveTrackedLiveTarget(
    shareRoomUrl,
    'https://www.xiaohongshu.com/livelist',
    'xiaohongshu'
  );
  assert.ok(plazaToRoom);
  assert.equal(plazaToRoom.platform, 'xiaohongshu');
  assert.equal(plazaToRoom.roomId, '570576144839352149');
  assert.equal(plazaToRoom.url, shareRoomUrl);
  assert.equal(plazaToRoom.sameAsInitial, false);

  // Short link marks needsShortResolve with xiaohongshu hint
  const shortRes = parseLiveInput('来看看直播 https://xhslink.com/o/9iND1710iyA');
  assert.equal(shortRes.ok, false);
  assert.equal(shortRes.needsShortResolve, true);
  assert.equal(shortRes.platformHint, 'xiaohongshu');

  // Prefix & bare roomId validation rejects 24-char ObjectIds / non-digits
  assert.equal(parseLiveInput('xhs:570576144839352149').ok, true);
  assert.equal(parseLiveInput('小红书 6ad62b400000000005007c00').ok, false);
  assert.equal(parseLiveInput('12345', 'xiaohongshu').ok, false);

  // Strict hostname boundary in detectPlatformFromUrl (never matches query-param substrings)
  assert.equal(detectPlatformFromUrl('https://www.xiaohongshu.com/explore'), 'xiaohongshu');
  assert.equal(detectPlatformFromUrl('https://example.com/article?from=xiaohongshu.com'), null);
  assert.equal(detectPlatformFromUrl('https://evilxiaohongshu.com/livestream/570576144839352149'), null);
  assert.equal(supportsDirectDanmaku('xiaohongshu'), false);
  assert.equal(supportsDirectDanmaku('bilibili'), true);
});

test('Xiaohongshu SSR parser, H.264 stream extractor, line selection, and terminal ended-room cache work cleanly', async (t) => {
  cleanupStreamExtractor();

  // String-aware __INITIAL_STATE__ parser preserves "undefined" and braces inside string literals
  const trickyHtml = `<script>window.__INITIAL_STATE__={"liveStream":{"liveStatus":"success","emptyField":undefined,"nanVal":NaN,"roomData":{"hostInfo":{"nickName":"淞淞 {undefined}"},"roomInfo":{"roomTitle":"才艺 \\"undefined\\" 测试","pullConfig":undefined}}}}</script>`;
  const parsedState = parseXiaohongshuInitialState(trickyHtml);
  assert.ok(parsedState);
  assert.equal(parsedState.liveStream.emptyField, null);
  assert.equal(parsedState.liveStream.nanVal, null);
  assert.equal(parsedState.liveStream.roomData.hostInfo.nickName, '淞淞 {undefined}');
  assert.equal(parsedState.liveStream.roomData.roomInfo.roomTitle, '才艺 "undefined" 测试');

  const liveRoomId = '570576144839352149';
  const endedRoomId = '570501740524334550';
  const hostId = '6ad62b400000000005007c00';
  let endedFetchCount = 0;
  let cdnProbeCount = 0;

  t.mock.method(globalThis, 'fetch', async (url) => {
    const str = String(url);
    if (str.includes(`/livestream/${liveRoomId}`)) {
      const pullConfig = JSON.stringify({
        h265: [],
        h264: [
          {
            master_url: `http://live-source-play.xhscdn.com/live/${liveRoomId}.m3u8`,
            quality_type: 'HD',
            quality_type_name: '原画',
          },
          {
            master_url: `http://live-source-play-hw.xhscdn.com/live/${liveRoomId}.flv`,
            quality_type: 'HD',
            quality_type_name: '原画',
          },
          {
            master_url: `http://live-source-play-bak-hw.xhscdn.com/live/${liveRoomId}.flv`,
            quality_type: 'HD',
            quality_type_name: '原画',
          },
          {
            master_url: `http://live-source-play.xhscdn.com/live/${liveRoomId}_hcv5401.flv`,
            quality_type: 'SD',
            quality_type_name: '高清',
          },
        ],
      });
      const state = {
        liveStream: {
          liveStatus: 'success',
          roomData: {
            hostInfo: { nickName: '淞淞' },
            roomInfo: {
              status: 2,
              roomId: liveRoomId,
              roomTitle: '才艺（钻圈）',
              pullConfig,
              deeplink: `xhsdiscover://live_audience?room_id=${liveRoomId}&host_nickname=%E6%B7%9E%E6%B7%9E&host_id=${hostId}`,
            },
          },
        },
      };
      return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`, {
        status: 200,
      });
    }
    if (str.includes(`/livestream/${endedRoomId}`)) {
      endedFetchCount += 1;
      const state = {
        liveStream: {
          liveStatus: 'end',
          roomData: {
            hostInfo: { nickName: '第五人格赛事' },
            roomInfo: {
              status: 3,
              roomTitle: '【重播】24日 TE对阵Wolves',
            },
          },
        },
      };
      return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`, {
        status: 200,
      });
    }
    if (str.includes('xhscdn.com')) {
      cdnProbeCount += 1;
      return new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  });

  const liveRes = await resolveDirectStream(
    { platform: 'xiaohongshu', roomId: liveRoomId, autoHighestQuality: true },
    {}
  );
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.status, 'live');
  assert.equal(liveRes.hostId, hostId);
  assert.equal(liveRes.anchorName, '淞淞');
  assert.equal(liveRes.title, '才艺（钻圈）');
  assert.equal(liveRes.referer, '');
  assert.equal(liveRes.flvUrl, `https://live-source-play-hw.xhscdn.com/live/${liveRoomId}.flv`);
  assert.equal(liveRes.hlsUrl, `https://live-source-play.xhscdn.com/live/${liveRoomId}.m3u8`);
  // Phase 1 filters _hcv5401.flv HEVC variant cleanly
  assert.deepEqual(
    liveRes.qualities.map((q) => q.id),
    ['HD']
  );
  assert.deepEqual(
    liveRes.lines.map((l) => l.id),
    ['hw', 'bak-hw', 'hls']
  );

  // Explicit HLS line selection suppresses FLV and activates HLS
  const hlsRes = await resolveDirectStream(
    { platform: 'xiaohongshu', roomId: liveRoomId, lineId: 'hls' },
    {}
  );
  assert.equal(hlsRes.ok, true);
  assert.equal(hlsRes.flvUrl, undefined);
  assert.equal(hlsRes.hlsUrl, `https://live-source-play.xhscdn.com/live/${liveRoomId}.m3u8`);

  // Ended room (`liveStatus: 'end'` despite `【重播】` in title) is authoritative offline, 0 CDN probes, and cached for subsequent polls
  const endedStream = await resolveDirectStream(
    { platform: 'xiaohongshu', roomId: endedRoomId },
    {}
  );
  assert.equal(endedStream.ok, false);
  assert.equal(endedStream.status, 'offline');
  assert.equal(cdnProbeCount, 0);
  assert.equal(endedFetchCount, 1);

  const statuses = await checkLiveStatuses([
    { id: 'ch-live', platform: 'xiaohongshu', roomId: liveRoomId },
    { id: 'ch-ended', platform: 'xiaohongshu', roomId: endedRoomId },
  ]);
  assert.equal(statuses['ch-live'].status, 'live');
  assert.equal(statuses['ch-live'].hostId, hostId);
  assert.equal(statuses['ch-live'].roomId, liveRoomId);
  assert.equal(statuses['ch-ended'].status, 'offline');
  // Ended room cache prevents re-fetching ended single-session roomIds during 60s polls
  assert.equal(endedFetchCount, 1);

  cleanupStreamExtractor();
});

test('Xiaohongshu same-streamer hostId bookmark upsert, mid-session hostId backfill, co-watch overlap dedup, backup & deletion', async () => {
  const hostId = '6ad62b400000000005007c00';
  const roomA = '570501740524334550';
  const roomB = '570576144839352149';
  const urlA = `https://www.xiaohongshu.com/livestream/${roomA}?xsec_token=oldTok`;
  const urlB = `https://www.xiaohongshu.com/livestream/${roomB}?xsec_token=newTok`;

  const existingBookmarks = [
    {
      id: 'xhs-plaza',
      platform: 'xiaohongshu',
      roomId: 'home',
      name: '小红书直播广场',
      group: '综合',
      url: 'https://www.xiaohongshu.com/livelist',
      createdAt: 1,
    },
    {
      id: 'xhs-songsong',
      platform: 'xiaohongshu',
      roomId: roomA,
      hostId,
      name: '淞淞',
      group: '娱乐',
      url: urlA,
      pinned: true,
      createdAt: 2,
    },
  ];

  // Same hostId on new broadcast roomB matches existing streamer bookmark (and never touches plaza)
  const matched = findMatchingLiveChannel(existingBookmarks, {
    platform: 'xiaohongshu',
    roomId: roomB,
    hostId,
    url: urlB,
  });
  assert.ok(matched);
  assert.equal(matched.id, 'xhs-songsong');

  // Backup parse & merge preserves hostId and skips duplicate hostId cards
  const parsedBackup = parseBackupChannels(existingBookmarks);
  assert.equal(parsedBackup[1].hostId, hostId);
  const mergeRes = mergeImportedChannels(parsedBackup, [
    {
      id: 'xhs-songsong-new',
      platform: 'xiaohongshu',
      roomId: roomB,
      hostId,
      name: '淞淞',
      group: '娱乐',
      url: urlB,
      createdAt: 3,
    },
  ]);
  assert.equal(mergeRes.added, 0);
  assert.equal(mergeRes.skipped, 1);

  // End-to-end WatchStatsTracker test:
  // 1) Watch Session A (with hostId) for 10s audible
  // 2) Watch Session B initially WITHOUT hostId for 6s, then backfill hostId mid-session + watch 6s more
  // 3) Simultaneously open Session A + Session B in two panes for 10s (co-watch overlap!)
  let clock = new Date(2026, 11, 8, 20, 0, 0, 0).getTime();
  let persisted = createEmptyWatchStatsStore(clock);

  const tracker = new WatchStatsTracker({
    nowFn: () => clock,
    isDocumentHiddenFn: () => false,
    loadStats: async () => ({ store: persisted }),
    saveStats: async (s) => {
      persisted = JSON.parse(JSON.stringify(s));
      return { ok: true };
    },
  });
  await tracker.hydrate();

  // Phase 1: Session A solo for 10s
  tracker.updateSlot(0, {
    slotIndex: 0,
    platform: 'xiaohongshu',
    roomId: roomA,
    hostId,
    displayName: '淞淞',
    url: urlA,
    unmuted: true,
  });
  clock += 10_000;
  tracker.stepTickForTest(clock);
  tracker.updateSlot(0, null);

  // Phase 2: Next broadcast Session B starts without hostId for 6s, then enriches hostId mid-session for 6s
  clock += 10 * 60 * 1000; // >5m gap so Session B is a new session
  tracker.updateSlot(0, {
    slotIndex: 0,
    platform: 'xiaohongshu',
    roomId: roomB,
    displayName: `小红书 ${roomB}`,
    url: urlB,
    unmuted: true,
  });
  clock += 6_000;
  tracker.stepTickForTest(clock);

  // Mid-session hostId & anchorName enrichment arrives!
  tracker.updateSlot(0, {
    slotIndex: 0,
    platform: 'xiaohongshu',
    roomId: roomB,
    hostId,
    displayName: '淞淞',
    url: urlB,
    unmuted: true,
  });
  clock += 6_000;
  tracker.stepTickForTest(clock);
  tracker.updateSlot(0, null);

  // Phase 3: Both roomA (audible) and roomB (muted) + Bilibili room '6' (muted) co-watched for 10s
  tracker.updateSlot(0, {
    slotIndex: 0,
    platform: 'xiaohongshu',
    roomId: roomA,
    hostId,
    displayName: '淞淞',
    url: urlA,
    unmuted: true,
  });
  tracker.updateSlot(1, {
    slotIndex: 1,
    platform: 'xiaohongshu',
    roomId: roomB,
    hostId,
    displayName: '淞淞',
    url: urlB,
    unmuted: false,
  });
  tracker.updateSlot(2, {
    slotIndex: 2,
    platform: 'bilibili',
    roomId: '6',
    displayName: 'B站赛事',
    url: 'https://live.bilibili.com/6',
    unmuted: false,
  });
  clock += 10_000;
  tracker.stepTickForTest(clock);
  tracker.updateSlot(0, null);
  tracker.updateSlot(1, null);
  tracker.updateSlot(2, null);
  await tracker.flushAsync();

  const updatedBookmark = {
    ...existingBookmarks[1],
    roomId: roomB,
    url: urlB,
  };
  const report = buildWatchStatsReport(persisted, {
    period: 'all',
    channels: [existingBookmarks[0], updatedBookmark],
    nowMs: clock,
  });

  // Stream concurrency total = 10 (phase 1) + 12 (phase 2) + 3*10 (phase 3) = 52s
  // Wall clock = 10 + 12 + 10 = 32s
  assert.equal(report.streamSeconds, 52);
  assert.equal(report.wallClockSeconds, 32);
  // Distinct streamers = 2 ('淞淞' merged across roomA+roomB, and 'B站赛事')
  assert.equal(report.watchedStreamerCount, 2);
  assert.equal(report.allTimeStreamerCount, 2);

  const xhsRow = report.leaderboard.find((r) => r.platform === 'xiaohongshu');
  assert.ok(xhsRow);
  assert.equal(xhsRow.displayName, '淞淞');
  assert.equal(xhsRow.hostId, hostId);
  // Replay target uses latest real roomId & preserved xsec_token URL (never `host:...`)
  assert.equal(xhsRow.roomId, roomB);
  assert.equal(xhsRow.url, urlB);
  assert.equal(xhsRow.isBookmarked, true);
  assert.equal(xhsRow.channelId, 'xhs-songsong');
  // Deduplicated streamer accompaniment: 10s (phase 1) + 12s (phase 2) + 10s (phase 3 union of roomA+roomB, NOT 20s!) = 32s!
  assert.equal(xhsRow.periodSeconds, 32);
  assert.equal(xhsRow.allTimeSeconds, 32);
  assert.equal(xhsRow.periodUnmutedSeconds, 32);
  // Mid-session hostId enrichment did NOT fracture phase 2 of roomB (roomB stays 1 session; roomA had 2 sessions across >10m gap)
  assert.equal(persisted.streamers[`xiaohongshu:${roomB}`].sessionCount, 1);
  assert.equal(persisted.streamers[`xiaohongshu:${roomA}`].sessionCount, 2);
  assert.equal(xhsRow.sessionCount, 3);
  assert.equal(xhsRow.activeDaysInPeriod, 1);

  // Sidebar lookup provides exact deduplicated hostId total (32s)
  const lookup = buildStreamerSecondsLookup(persisted);
  assert.equal(lookup[`xiaohongshu:host:${hostId}`], 32);

  // Backup export -> strict validation -> round-trip preserves hostId & 2 logical streamers
  const backupCheck = validateWatchStatsBackup(persisted, clock);
  assert.equal(backupCheck.ok, true);
  assert.equal(backupCheck.streamerCount, 2);
  assert.equal(backupCheck.store.streamers[`xiaohongshu:${roomB}`].hostId, hostId);

  // Deleting aggregated Xiaohongshu row removes BOTH roomA and roomB and reconstructs exact remaining Bilibili 10s muted slice!
  const afterDelete = removeStreamerFromWatchStats(persisted, xhsRow.key, clock);
  assert.deepEqual(Object.keys(afterDelete.streamers), ['bilibili:6']);
  assert.equal(afterDelete.totals.streamSeconds, 10);
  assert.equal(afterDelete.totals.wallClockSeconds, 10);
  assert.equal(afterDelete.totals.unmutedSeconds, 0);
});

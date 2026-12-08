const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  detectPlatformFromUrl,
  findMatchingLiveChannel,
  isAuthenticatedXiaohongshuWebSession,
  isUniformBlankVideoFrame,
  mergeImportedChannels,
  parseBackupChannels,
  parseLiveInput,
  sanitizeXiaohongshuLiveRoomUrl,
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

  // Strict hostname boundary in detectPlatformFromUrl AND bare-domain / share-text parseLiveInput (P2-3)
  assert.equal(detectPlatformFromUrl('https://www.xiaohongshu.com/explore'), 'xiaohongshu');
  assert.equal(detectPlatformFromUrl('https://example.com/article?from=xiaohongshu.com'), null);
  assert.equal(detectPlatformFromUrl('https://evilxiaohongshu.com/livestream/570576144839352149'), null);
  for (const spoof of [
    'myxiaohongshu.com/livestream/570576144839352149',
    '分享链接 myxiaohongshu.com/livestream/570576144839352149',
    'myhuya.com/660000',
    'fakedouyu.com/288016',
    'fakelive.bilibili.com/6',
    'mydouyin.com/live/123456',
  ]) {
    const spoofParsed = parseLiveInput(spoof);
    if (spoofParsed.ok) {
      assert.equal(spoofParsed.platform, 'web', `Spoof domain must not match live platform: ${spoof}`);
    }
  }

  // `/livestream/user/{roomId}` valid alias is NOT rejected by `/user/` heuristics (P2-2)
  const userAliasRoomUrl =
    'https://www.xiaohongshu.com/livestream/user/570576144839352149?xsec_token=TokUserAlias';
  const trackedUserAlias = resolveTrackedLiveTarget(userAliasRoomUrl, userAliasRoomUrl, 'xiaohongshu');
  assert.ok(trackedUserAlias);
  assert.equal(trackedUserAlias.platform, 'xiaohongshu');
  assert.equal(trackedUserAlias.roomId, '570576144839352149');
  assert.equal(
    sanitizeXiaohongshuLiveRoomUrl(userAliasRoomUrl, '570576144839352149'),
    userAliasRoomUrl
  );
  assert.equal(
    sanitizeXiaohongshuLiveRoomUrl('https://evil.com/livestream/570576144839352149', '570576144839352149'),
    'https://www.xiaohongshu.com/livestream/570576144839352149'
  );

  assert.equal(supportsDirectDanmaku('xiaohongshu'), false);
  assert.equal(supportsDirectDanmaku('bilibili'), true);
});

test('Xiaohongshu SSR parser, H.264 stream extractor, line selection, and terminal ended-room cache work cleanly', async (t) => {
  cleanupStreamExtractor();

  // String-aware __INITIAL_STATE__ parser handles undefined, NaN, Infinity, -Infinity, +Infinity without breaking JSON (P2-11)
  const trickyHtml = `<script>window.__INITIAL_STATE__={"liveStream":{"liveStatus":"success","emptyField":undefined,"nanVal":NaN,"negInf":-Infinity,"posInf":+Infinity,"infVal":Infinity,"roomData":{"hostInfo":{"nickName":"淞淞 {undefined -Infinity}"},"roomInfo":{"roomTitle":"才艺 \\"undefined\\" 测试","pullConfig":undefined}}}}</script>`;
  const parsedState = parseXiaohongshuInitialState(trickyHtml);
  assert.ok(parsedState);
  assert.equal(parsedState.liveStream.emptyField, null);
  assert.equal(parsedState.liveStream.nanVal, null);
  assert.equal(parsedState.liveStream.negInf, null);
  assert.equal(parsedState.liveStream.posInf, null);
  assert.equal(parsedState.liveStream.infVal, null);
  assert.equal(parsedState.liveStream.roomData.hostInfo.nickName, '淞淞 {undefined -Infinity}');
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
            hostInfo: {
              nickName: '淞淞',
              avatar: 'http://sns-avatar-qc.xhscdn.com/avatar/1040g2jo31du8e4m?imageView2/2/w/80/format/jpg',
            },
            roomInfo: {
              status: 2,
              roomId: liveRoomId,
              roomTitle: '才艺（钻圈）',
              roomCover: 'http://sns-na-i1.xhscdn.com/alpha_image/1040g050328e?imageView2/2/w/640/format/webp',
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
  assert.equal(
    liveRes.avatarUrl,
    'https://sns-avatar-qc.xhscdn.com/avatar/1040g2jo31du8e4m?imageView2/2/w/80/format/jpg'
  );
  assert.equal(
    liveRes.coverUrl,
    'https://sns-na-i1.xhscdn.com/alpha_image/1040g050328e?imageView2/2/w/640/format/webp'
  );
  assert.equal(liveRes.referer, 'https://www.xiaohongshu.com/');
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

test('Xiaohongshu guest 0300 web_session filtering and voice-room blank dummy video frame classifier', () => {
  // Guest sessions minted by `/api/sns/web/v1/login/activate` start with `0300` and must NOT mark loggedIn=true
  assert.equal(isAuthenticatedXiaohongshuWebSession(''), false);
  assert.equal(isAuthenticatedXiaohongshuWebSession(undefined), false);
  assert.equal(isAuthenticatedXiaohongshuWebSession('030037ac2b478da9e84db555602c4a4fb6fefd'), false);
  assert.equal(isAuthenticatedXiaohongshuWebSession('040069b22b478da9e84db555602c4a4fb6fefd'), true);

  const W = 24;
  const H = 24;
  const makeSolidFrame = (r, g, b, a = 255) => {
    const buf = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = a;
    }
    return buf;
  };

  // 1) Unpainted transparent canvas -> false
  assert.equal(isUniformBlankVideoFrame(makeSolidFrame(0, 0, 0, 0), W, H), false);

  // 2) Xiaohongshu 9-mic voice room smooth dark diagonal gradient (`#27292f` -> `#31323a`, spread ~11, std ~2.75) -> true
  const voiceGradient = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const t = (x + y) / (W + H - 2);
      const idx = (y * W + x) * 4;
      voiceGradient[idx] = Math.round(39 + t * 10);
      voiceGradient[idx + 1] = Math.round(41 + t * 9);
      voiceGradient[idx + 2] = Math.round(47 + t * 11);
      voiceGradient[idx + 3] = 255;
    }
  }
  assert.equal(isUniformBlankVideoFrame(voiceGradient, W, H), true);

  // 2b) Dark screen with even a faint local UI/caption edge (adjacent jump > 9) -> false
  const darkWithCaption = new Uint8ClampedArray(voiceGradient);
  const capIdx = (12 * W + 12) * 4;
  darkWithCaption[capIdx] = 62;
  darkWithCaption[capIdx + 1] = 64;
  darkWithCaption[capIdx + 2] = 70;
  assert.equal(isUniformBlankVideoFrame(darkWithCaption, W, H), false);

  // 3) Pure black `#000000` opaque dummy stream -> true
  assert.equal(isUniformBlankVideoFrame(makeSolidFrame(0, 0, 0, 255), W, H), true);

  // 4) Bright white uniform frame -> false (not a dark blank canvas)
  assert.equal(isUniformBlankVideoFrame(makeSolidFrame(245, 245, 245, 255), W, H), false);

  // 5) Dim real camera stream with natural lighting gradient / subject silhouette -> false
  const dimCamera = makeSolidFrame(28, 30, 34, 255);
  for (let y = 6; y < 18; y++) {
    for (let x = 8; x < 16; x++) {
      const idx = (y * W + x) * 4;
      dimCamera[idx] = 68;
      dimCamera[idx + 1] = 56;
      dimCamera[idx + 2] = 52;
    }
  }
  assert.equal(isUniformBlankVideoFrame(dimCamera, W, H), false);
});

test('Xiaohongshu review hardening: empty tier non-shadowing, HEVC m3u8/deeplink filter, signed roomUrl pass-through, ended-cache TTL & live invalidation', async (t) => {
  cleanupStreamExtractor();

  const roomId = '570588888888888888';
  const signedUrl = `https://www.xiaohongshu.com/livestream/aliasX/${roomId}?xsec_token=SignedTok999`;
  let requestedUrls = [];
  let roomIsLive = false;
  let mockNow = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => mockNow);

  t.mock.method(globalThis, 'fetch', async (url) => {
    const str = String(url);
    requestedUrls.push(str);
    if (str.includes('xiaohongshu.com/livestream/')) {
      if (!roomIsLive) {
        const endedState = {
          liveStream: {
            liveStatus: 'end',
            roomData: {
              hostInfo: { nickName: '语音主播' },
              roomInfo: { status: 3, roomId, roomTitle: '已下播' },
            },
          },
        };
        return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(endedState)}</script>`, { status: 200 });
      }
      // ORIGIN tier only has an unplayable .mp4 + HEVC _hcv5401.m3u8; SD tier has a valid H.264 .flv (P2-5 & P2-6)
      const pullConfig = JSON.stringify({
        h264: [
          {
            master_url: `http://live-source-play.xhscdn.com/live/${roomId}.mp4`,
            quality_type: 'ORIGIN',
            quality_type_name: '真原画',
          },
          {
            master_url: `http://live-source-play.xhscdn.com/live/${roomId}_hcv5401.m3u8`,
            quality_type: 'ORIGIN',
            quality_type_name: '真原画',
          },
          {
            master_url: `http://live-source-play-tx.xhscdn.com/live/${roomId}.flv`,
            quality_type: 'SD',
            quality_type_name: '高清',
          },
        ],
      });
      const liveState = {
        liveStream: {
          liveStatus: 'success',
          roomData: {
            hostInfo: { nickName: '语音主播' },
            roomInfo: {
              status: 2,
              roomId,
              roomTitle: '深夜电台',
              pullConfig,
              deeplink: `xhsdiscover://live_audience?room_id=${roomId}&flvUrl=${encodeURIComponent(
                `http://live.xhscdn.com/live/${roomId}_hcv5401.flv`
              )}`,
            },
          },
        },
      };
      return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(liveState)}</script>`, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  });

  // 1) Initial ended room caches terminal offline state; even after 20s (>6s short cache), status poll uses ended-room cache (0 extra HTTP fetches!)
  const st1 = await checkLiveStatuses([{ id: 'c1', platform: 'xiaohongshu', roomId, roomUrl: signedUrl }]);
  assert.equal(st1.c1.status, 'offline');
  assert.equal(requestedUrls.length, 1);
  assert.equal(requestedUrls[0], signedUrl);

  mockNow += 20_000;
  const st2 = await checkLiveStatuses([{ id: 'c1', platform: 'xiaohongshu', roomId, roomUrl: signedUrl }]);
  assert.equal(st2.c1.status, 'offline');
  assert.equal(requestedUrls.length, 1);

  // 2) Direct stream check when room becomes live bypasses allowEndedFastPath, drops empty ORIGIN/.mp4/_hcv5401.m3u8 tier, selects playable SD FLV, AND invalidates ended-room cache!
  roomIsLive = true;
  const streamRes = await resolveDirectStream(
    { platform: 'xiaohongshu', roomId, roomUrl: signedUrl, autoHighestQuality: true },
    {}
  );
  assert.equal(streamRes.ok, true);
  assert.deepEqual(streamRes.qualities.map((q) => q.id), ['SD']);
  assert.equal(streamRes.flvUrl, `https://live-source-play-tx.xhscdn.com/live/${roomId}.flv`);
  assert.equal(streamRes.hlsUrl, undefined);

  // Subsequent status poll after >6s sees 'live' instead of stale ended-room 'offline' (P2-7)
  mockNow += 20_000;
  const st3 = await checkLiveStatuses([{ id: 'c1', platform: 'xiaohongshu', roomId, roomUrl: signedUrl }]);
  assert.equal(st3.c1.status, 'live');

  cleanupStreamExtractor();
});

test('Xiaohongshu WatchStats review hardening: 3-way audible co-watch deletion, bookmark-bridged deletion, >366d archived overlap/days, and strict backup hostId/roomId validation', () => {
  const hostId = '694a608b0000000037032cf1';
  const roomA = '570501740524334550';
  const roomB = '570575737974044724';
  const roomWebOnly = '570599999999999999';

  // A) 3-way ALL-AUDIBLE co-watch (P1-3): roomA (audible) + roomB (audible) + bilibili:6 (audible) for 10s
  const dayNow = new Date(2026, 11, 8, 21, 0, 0, 0).getTime();
  const audibleStore = createEmptyWatchStatsStore(dayNow);
  recordWatchElapsed(
    audibleStore,
    [
      { slotIndex: 0, platform: 'xiaohongshu', roomId: roomA, hostId, displayName: '主播E', unmuted: true },
      { slotIndex: 1, platform: 'xiaohongshu', roomId: roomB, hostId, displayName: '主播E', unmuted: true },
      { slotIndex: 2, platform: 'bilibili', roomId: '6', displayName: 'B站赛事', unmuted: true },
    ],
    10,
    dayNow
  );
  assert.equal(audibleStore.totals.streamSeconds, 30);
  assert.equal(audibleStore.totals.wallClockSeconds, 10);
  assert.equal(audibleStore.totals.unmutedSeconds, 10);

  const afterAudibleDel = removeStreamerFromWatchStats(
    audibleStore,
    `xiaohongshu:host:${hostId}`,
    dayNow
  );
  assert.deepEqual(Object.keys(afterAudibleDel.streamers), ['bilibili:6']);
  assert.equal(afterAudibleDel.totals.streamSeconds, 10);
  assert.equal(afterAudibleDel.totals.wallClockSeconds, 10);
  // Global audible duration MUST remain 10s for Bilibili (never wiped to 0s!)
  assert.equal(afterAudibleDel.totals.unmutedSeconds, 10);

  // B) Bookmark-bridged hostId deletion when raw record was captured in Webview without rec.hostId (P1-4)
  const webStore = createEmptyWatchStatsStore(dayNow);
  recordWatchElapsed(
    webStore,
    [{ slotIndex: 0, platform: 'xiaohongshu', roomId: roomWebOnly, displayName: '网页记录主播', unmuted: true }],
    15,
    dayNow
  );
  assert.equal(webStore.streamers[`xiaohongshu:${roomWebOnly}`].hostId, undefined);
  const bookmarks = [
    {
      id: 'ch-bridged',
      platform: 'xiaohongshu',
      roomId: roomWebOnly,
      hostId,
      name: '网页记录主播',
      group: '综合',
      url: `https://www.xiaohongshu.com/livestream/${roomWebOnly}`,
      createdAt: 1,
    },
  ];
  const bridgedReport = buildWatchStatsReport(webStore, {
    period: 'all',
    channels: bookmarks,
    nowMs: dayNow,
  });
  assert.equal(bridgedReport.leaderboard.length, 1);
  assert.equal(bridgedReport.leaderboard[0].key, `xiaohongshu:host:${hostId}`);
  assert.deepEqual(bridgedReport.leaderboard[0].memberKeys, [`xiaohongshu:${roomWebOnly}`]);

  const afterBridgedDel = removeStreamerFromWatchStats(
    webStore,
    bridgedReport.leaderboard[0].key,
    dayNow,
    bridgedReport.leaderboard[0].memberKeys
  );
  assert.deepEqual(Object.keys(afterBridgedDel.streamers), []);
  assert.equal(afterBridgedDel.totals.streamSeconds, 0);

  // C) >366d retention archiving preserves exact hostId overlap (10s, NOT 20s) AND date-union active days (2 days, NOT 1 day) (P2-10)
  const day1 = new Date(2025, 0, 10, 20, 0, 0, 0).getTime();
  const day2 = new Date(2025, 0, 11, 20, 0, 0, 0).getTime();
  const futureDay = new Date(2026, 5, 1, 20, 0, 0, 0).getTime(); // >500 days later -> archives Jan 2025!
  const archiveStore = createEmptyWatchStatsStore(day1);
  // Day 1: roomA + roomB co-watched simultaneously for 10s (dedup = 10s, raw sum = 20s)
  recordWatchElapsed(
    archiveStore,
    [
      { slotIndex: 0, platform: 'xiaohongshu', roomId: roomA, hostId, displayName: '主播E', unmuted: true },
      { slotIndex: 1, platform: 'xiaohongshu', roomId: roomB, hostId, displayName: '主播E', unmuted: true },
    ],
    10,
    day1
  );
  // Day 2: only roomB watched for 5s (distinct second day!)
  const roomC = '570511111111111111';
  recordWatchElapsed(
    archiveStore,
    [{ slotIndex: 0, platform: 'xiaohongshu', roomId: roomC, hostId, displayName: '主播E', unmuted: true }],
    5,
    day2
  );
  // Roll over >366d later with another streamer so Jan 2025 buckets are archived & pruned
  recordWatchElapsed(
    archiveStore,
    [{ slotIndex: 0, platform: 'bilibili', roomId: '6', displayName: 'B站赛事', unmuted: true }],
    8,
    futureDay
  );
  assert.equal(Object.keys(archiveStore.daily).length, 1); // Jan 2025 pruned!

  const postArchiveReport = buildWatchStatsReport(archiveStore, {
    period: 'all',
    channels: [],
    nowMs: futureDay,
  });
  const archivedXhsRow = postArchiveReport.leaderboard.find((r) => r.platform === 'xiaohongshu');
  assert.ok(archivedXhsRow);
  // Deduplicated duration remains 10s (day 1) + 5s (day 2) = 15s (NOT 25s!)
  assert.equal(archivedXhsRow.allTimeSeconds, 15);
  assert.equal(archivedXhsRow.allTimeUnmutedSeconds, 15);
  // Distinct active days across roomA/B (day 1) and roomC (day 2) remains 2 (NOT collapsed to 1!)
  assert.equal(archivedXhsRow.activeDaysInPeriod, 2);
  assert.equal(buildStreamerSecondsLookup(archiveStore)[`xiaohongshu:host:${hostId}`], 15);

  // D) Strict backup validation rejects invalid hostId or non-digit Xiaohongshu roomId, while allowing omitted hostId (P2-12)
  const legacyNoHostBackup = JSON.parse(JSON.stringify(webStore));
  assert.equal(validateWatchStatsBackup(legacyNoHostBackup, dayNow).ok, true);

  const corruptHostBackup = JSON.parse(JSON.stringify(webStore));
  corruptHostBackup.streamers[`xiaohongshu:${roomWebOnly}`].hostId = 'bad host!';
  assert.equal(validateWatchStatsBackup(corruptHostBackup, dayNow).ok, false);

  const corruptRoomBackup = createEmptyWatchStatsStore(dayNow);
  corruptRoomBackup.totals.streamSeconds = 10;
  corruptRoomBackup.totals.wallClockSeconds = 10;
  corruptRoomBackup.streamers['xiaohongshu:notdigits'] = {
    key: 'xiaohongshu:notdigits',
    platform: 'xiaohongshu',
    roomId: 'notdigits',
    displayName: '非法房间',
    url: 'https://www.xiaohongshu.com/livestream/notdigits',
    totalSeconds: 10,
    unmutedSeconds: 0,
    soloSeconds: 0,
    sessionCount: 1,
    longestSessionSeconds: 10,
    firstWatchedAt: dayNow,
    lastWatchedAt: dayNow,
  };
  assert.equal(validateWatchStatsBackup(corruptRoomBackup, dayNow).ok, false);
});

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveDirectStream } = require('../dist-electron/main/stream-extractor.js');

function createBilibiliSession({
  loggedIn = true,
  liveStatus = 1,
  playHandler,
} = {}) {
  const playCalls = [];
  const cookies = loggedIn
    ? [
        { name: 'SESSDATA', value: 'mock_sess' },
        { name: 'buvid3', value: 'mock_b3' },
        { name: 'LIVE_BUVID', value: 'mock_lb' },
      ]
    : [];

  const session = {
    cookies: {
      get: async () => cookies,
      set: async () => {},
    },
    fetch: async (url) => {
      if (url.includes('/x/web-interface/nav')) {
        return Response.json({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        });
      }
      if (url.includes('/room/v1/Room/get_info')) {
        return Response.json({
          code: 0,
          data: {
            room_id: 21592345,
            uid: 998877,
            title: 'B站画质测试直播间',
            live_status: liveStatus,
            area_name: '无畏契约',
          },
        });
      }
      if (url.includes('/xlive/web-room/v2/index/getRoomPlayInfo')) {
        const parsed = new URL(url);
        playCalls.push(parsed);
        return playHandler(parsed);
      }
      return Response.json({ code: 0, data: {} });
    },
  };

  return { session, playCalls };
}

function mockBiliGlobalFetch(t) {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const str = String(url);
    if (str.includes('/live_user/v1/Master/info')) {
      return Response.json({ code: 0, data: { info: { uname: '测试UP主' } } });
    }
    return new Response('ok', { status: 200 });
  });
}

test('B 站副屏优先选择匹配的可播档，不重新探测最高档或覆盖手选画质', async t => {
  mockBiliGlobalFetch(t);
  const { session, playCalls } = createBilibiliSession({ playHandler: () => {
    const stream = [[10000, 'flv'], [250, 'fmp4'], [150, 'flv']].map(([qn, format_name]) => ({
      format: [{ format_name, codec: [{
        codec_name: 'avc', current_qn: qn, accept_qn: [qn],
        base_url: '/room-' + qn, url_info: [{ host: 'https://cdn.example.org', extra: '' }],
      }] }],
    }));
    return Response.json({ code: 0, data: { live_status: 1, playurl_info: { playurl: { stream } } } });
  } });
  const request = { platform: 'bilibili', roomId: '3037', autoHighestQuality: true };
  const hd = await resolveDirectStream({ ...request, previewHeight: 720 }, session);
  assert.match(hd.hlsUrl, /room-250/);
  assert.equal(hd.flvUrl, undefined);
  const sd = await resolveDirectStream({ ...request, previewHeight: 480 }, session);
  assert.match(sd.flvUrl, /room-150/);
  const manual = await resolveDirectStream({ ...request, previewHeight: 480, qualityId: '10000' }, session);
  assert.match(manual.flvUrl, /room-10000/);
  assert.deepEqual(playCalls.map(url => url.searchParams.get('qn')), ['250', '150', '10000']);
});

test('B 站副屏缺少目标档时跨容器选择最接近的清晰度，忽略 HDR', async t => {
  mockBiliGlobalFetch(t);
  const { session } = createBilibiliSession({ playHandler: () => {
    const tiers = [[10000, 'fmp4', '原画'], [400, 'flv', '1080P'], [150, 'flv', '480P'], [250, 'fmp4', 'HDR']];
    const stream = tiers.map(([qn, format_name]) => ({
      format: [{ format_name, codec: [{
        codec_name: 'avc', current_qn: qn, accept_qn: [qn],
        base_url: '/room-' + qn, url_info: [{ host: 'https://cdn.example.org', extra: '' }],
      }] }],
    }));
    const g_qn_desc = tiers.map(([qn, , desc]) => ({ qn, desc, eotf: qn === 250 ? 1 : 0 }));
    return Response.json({ code: 0, data: { live_status: 1, playurl_info: { playurl: { stream, g_qn_desc } } } });
  } });
  const result = await resolveDirectStream({ platform: 'bilibili', roomId: '3601', previewHeight: 720 }, session);
  assert.equal(result.qualities.find(q => q.active)?.id, '150');
  assert.match(result.flvUrl, /room-150/);
});

test('B 站确认在播却拒绝建议画质时，可用常规档开播，离线和手选不额外请求', async t => {
  mockBiliGlobalFetch(t);
  const { session, playCalls } = createBilibiliSession({ playHandler(url) {
    const qn = url.searchParams.get('qn');
    if (qn === '150') return Response.json({ code: 0, data: { live_status: 0 } });
    if (qn !== '400') return Response.json({ code: -400, message: '该画质不可用' });
    const stream = [{ format: [{ format_name: 'flv', codec: [{
      codec_name: 'avc', current_qn: 400, accept_qn: [400],
      base_url: '/compatible.flv', url_info: [{ host: 'https://cdn.example.org', extra: '' }],
    }] }] }];
    return Response.json({ code: 0, data: { live_status: 1, playurl_info: { playurl: { stream } } } });
  } });
  const request = { platform: 'bilibili', roomId: '3602', previewHeight: 720 };
  assert.match((await resolveDirectStream(request, session)).flvUrl, /compatible\.flv/);
  assert.equal((await resolveDirectStream({ ...request, previewHeight: 480 }, session)).status, 'offline');
  assert.equal((await resolveDirectStream({ ...request, qualityId: '250' }, session)).status, 'error');
  assert.deepEqual(playCalls.map(u => u.searchParams.get('qn')), ['250', '400', '150', '250']);
});

test('Bilibili sends exact codec parameter matching MSE capabilities and strictly filters unsupported codecs', async (t) => {
  mockBiliGlobalFetch(t);
  for (const [supportedCodecs, expectedCodecParam] of [
    [{ h264Flv: true, hevcFlv: false, av1Flv: false }, '0'],
    [{ h264Flv: true, hevcFlv: true, av1Flv: false }, '0,1'],
    [{ h264Flv: true, hevcFlv: false, av1Flv: true }, '0,2'],
    [{ h264Flv: true, hevcFlv: true, av1Flv: true }, '0,1,2'],
  ]) {
    const { session, playCalls } = createBilibiliSession({
      playHandler: () =>
        Response.json({
          code: 0,
          data: {
            uid: 998877,
            live_status: 1,
            playurl_info: {
              playurl: {
                g_qn_desc: [{ qn: 10000, desc: '原画', eotf: 0 }],
                stream: [
                  {
                    protocol_name: 'http_stream',
                    format: [
                      {
                        format_name: 'flv',
                        codec: [
                          {
                            codec_name: 'hevc',
                            current_qn: 10000,
                            accept_qn: [10000],
                            base_url: '/live-bvc/hevc.flv',
                            url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com', extra: '?k=1' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          },
        }),
    });

    const res = await resolveDirectStream(
      { platform: 'bilibili', roomId: '1001', supportedCodecs },
      session
    );
    assert.equal(playCalls[0].searchParams.get('codec'), expectedCodecParam);
    if (supportedCodecs.hevcFlv) {
      assert.equal(res.ok, true);
      assert.match(res.flvUrl, /hevc\.flv/);
    } else {
      // Must NOT resurrect unplayable HEVC stream when H.264 is absent!
      assert.equal(res.ok, false);
      assert.equal(res.status, 'error');
    }
  }
});

test('Bilibili reports error (not offline) when get_info confirms live_status=1 but getRoomPlayInfo fails', async (t) => {
  mockBiliGlobalFetch(t);
  const { session } = createBilibiliSession({
    liveStatus: 1,
    playHandler: () => Response.json({ code: -412, message: '请求被拦截' }),
  });
  const res = await resolveDirectStream({ platform: 'bilibili', roomId: '1002' }, session);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'error');
  assert.match(res.error, /拦截|异常/);
});

test('Bilibili auto mode skips PQ HDR 30000 and retries highest SDR 20000 while keeping same-packet 10000 AVC FLV fallback', async (t) => {
  mockBiliGlobalFetch(t);
  const { session, playCalls } = createBilibiliSession({
    playHandler: (url) => {
      const qn = url.searchParams.get('qn');
      if (qn === '30000') {
        return Response.json({
          code: 0,
          data: {
            uid: 998877,
            live_status: 1,
            playurl_info: {
              playurl: {
                g_qn_desc: [
                  { qn: 30000, desc: '杜比', eotf: 1, hdr_type: 1 },
                  { qn: 20000, desc: '4K', eotf: 0 },
                  { qn: 10000, desc: '原画', eotf: 0 },
                ],
                stream: [
                  {
                    protocol_name: 'http_hls',
                    format: [
                      {
                        format_name: 'fmp4',
                        codec: [
                          {
                            codec_name: 'hevc',
                            current_qn: 30000,
                            accept_qn: [30000, 20000, 10000],
                            hdr_type: 1,
                            base_url: '/live-bvc/dolby30000.m3u8',
                            url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com', extra: '?hdr=1' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          },
        });
      }
      return Response.json({
        code: 0,
        data: {
          uid: 998877,
          live_status: 1,
          playurl_info: {
            playurl: {
              g_qn_desc: [
                { qn: 30000, desc: '杜比', eotf: 1, hdr_type: 1 },
                { qn: 20000, desc: '4K', eotf: 0 },
                { qn: 10000, desc: '原画', eotf: 0 },
              ],
              stream: [
                {
                  protocol_name: 'http_stream',
                  format: [
                    {
                      format_name: 'flv',
                      codec: [
                        {
                          codec_name: 'avc',
                          current_qn: 10000,
                          accept_qn: [10000],
                          base_url: '/live-bvc/avc10000.flv',
                          url_info: [{ host: 'https://d1--cn-gotcha208.bilivideo.com', extra: '?avc=1' }],
                        },
                      ],
                    },
                  ],
                },
                {
                  protocol_name: 'http_hls',
                  format: [
                    {
                      format_name: 'fmp4',
                      codec: [
                        {
                          codec_name: 'hevc',
                          current_qn: 20000,
                          accept_qn: [30000, 20000, 10000],
                          base_url: '/live-bvc/sdr20000.m3u8',
                          url_info: [
                            { host: 'https://d1--cn-gotcha208.bilivideo.com', extra: '?line=0' },
                            { host: 'https://d1--cn-gotcha04.bilivideo.com', extra: '?line=1' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    },
  });

  const res = await resolveDirectStream(
    {
      platform: 'bilibili',
      roomId: '1003',
      supportedCodecs: { h264Flv: true, hevcFlv: true, av1Flv: false },
    },
    session
  );
  assert.equal(res.ok, true);
  assert.deepEqual(
    playCalls.map((u) => u.searchParams.get('qn')),
    ['30000', '20000']
  );
  assert.equal(res.flvUrl, undefined);
  assert.match(res.hlsUrl, /sdr20000\.m3u8/);
  assert.match(res.flvFallbackUrl, /avc10000\.flv/);
  assert.equal(res.flvFallbackQualityId, '10000');
  assert.deepEqual(
    res.qualities.map((q) => ({ id: q.id, active: q.active })),
    [
      { id: '20000', active: true },
      { id: '10000', active: false },
    ]
  );
  assert.equal(res.lines.length, 2);
});

function mockDouyinEnter(t, enterData) {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const str = String(url);
    if (str.startsWith('https://live.douyin.com/webcast/room/web/enter/')) {
      return new Response(JSON.stringify({ status_code: 0, data: enterData }), { status: 200 });
    }
    return new Response('', {
      status: 200,
      headers: { 'set-cookie': 'ttwid=mock_ttwid_123; Path=/' },
    });
  });
}

test('抖音副屏按竖屏短边选档，跳过禁用档位且不会干扰手动选择', async t => {
  const qualities = [
    { sdk_key: 'top', name: '原画', resolution: '1080x1920', level: 4 },
    { sdk_key: 'locked', name: '超清', resolution: '720x1280', level: 3, disable: 1 },
    { sdk_key: 'middle', name: '清晰', resolution: '720x1280', level: 2 },
    { sdk_key: 'low', name: '普通', resolution: '854x480', level: 1 },
  ];
  const data = Object.fromEntries(qualities.map(q => [q.sdk_key, {
    main: { flv: 'https://cdn.example.org/' + q.sdk_key + '.flv', sdk_params: '{"VCodec":"h264"}' },
  }]));
  const pull_data = { stream_data: JSON.stringify({ data }), options: { qualities } };
  mockDouyinEnter(t, { data: [{ status: 2, stream_url: { live_core_sdk_data: { pull_data } } }] });
  const req = { platform: 'douyin', roomId: '81456', autoHighestQuality: true };
  for (const [previewHeight, qualityId, expected] of [[720, undefined, 'middle'], [480, undefined, 'low'], [480, 'top', 'top']]) {
    const result = await resolveDirectStream({ ...req, previewHeight, qualityId }, {});
    assert.equal(result.flvUrl, 'https://cdn.example.org/' + expected + '.flv');
  }
});

test('Douyin honors disable=1, exact 50/60fps labels, HEVC->AVC flvFallbackUrl, and stale lineId=hls safety on FLV-only tiers', async (t) => {
  const sdkStreamData = {
    data: {
      uhd_hdr: {
        main: {
          flv: 'http://pull.douyin.test/live/hdr.flv',
          sdk_params: JSON.stringify({ VCodec: 'h265', vbitrate: 15000000 }),
        },
      },
      origin: {
        main: {
          flv: 'http://pull.douyin.test/live/origin_hevc.flv',
          sdk_params: JSON.stringify({ VCodec: 'h265', vbitrate: 10000000 }),
        },
      },
      uhd: {
        main: {
          flv: 'http://pull.douyin.test/live/uhd_avc.flv',
          sdk_params: JSON.stringify({ VCodec: 'h264', vbitrate: 6000000 }),
        },
      },
      hd: {
        main: {
          flv: 'http://pull.douyin.test/live/hd_avc.flv',
          hls: 'http://pull.douyin.test/live/hd_avc.m3u8',
          sdk_params: JSON.stringify({ VCodec: 'h264', vbitrate: 3000000 }),
        },
      },
    },
  };

  mockDouyinEnter(t, {
    user: { nickname: '抖音测试主播' },
    data: [
      {
        status: 2,
        title: '抖音画质测试',
        stream_url: {
          live_core_sdk_data: {
            pull_data: {
              stream_data: JSON.stringify(sdkStreamData),
              options: {
                qualities: [
                  { name: 'HDR', sdk_key: 'uhd_hdr', level: 5, fps: 60, disable: 1 },
                  { name: '原画', sdk_key: 'origin', level: 4, fps: 60, disable: 0 },
                  { name: '蓝光', sdk_key: 'uhd', level: 3, fps: 50, disable: 0 },
                  { name: '超清', sdk_key: 'hd', level: 2, fps: 30, disable: 0 },
                ],
              },
            },
          },
        },
      },
    ],
  });

  const hevcRes = await resolveDirectStream(
    {
      platform: 'douyin',
      roomId: '88801',
      lineId: 'hls',
      supportedCodecs: { h264Flv: true, hevcFlv: true, av1Flv: false },
    },
    {}
  );
  assert.equal(hevcRes.ok, true);
  assert.deepEqual(
    hevcRes.qualities.map((q) => ({ id: q.id, label: q.label, active: q.active })),
    [
      { id: 'origin', label: '原画 60帧', active: true },
      { id: 'uhd', label: '蓝光 50帧', active: false },
      { id: 'hd', label: '超清', active: false },
    ]
  );
  // Stale `lineId: 'hls'` must NOT blank out FLV-only `origin` tier!
  assert.equal(hevcRes.flvUrl, 'https://pull.douyin.test/live/origin_hevc.flv');
  assert.equal(hevcRes.hlsUrl, undefined);
  assert.equal(hevcRes.flvFallbackUrl, 'https://pull.douyin.test/live/uhd_avc.flv');
  assert.equal(hevcRes.flvFallbackQualityId, 'uhd');

  // H.264-only client excludes HEVC-only `origin` and selects `uhd` H.264 cleanly
  const avcOnlyRes = await resolveDirectStream(
    {
      platform: 'douyin',
      roomId: '88801',
      supportedCodecs: { h264Flv: true, hevcFlv: false, av1Flv: false },
    },
    {}
  );
  assert.equal(avcOnlyRes.ok, true);
  assert.equal(avcOnlyRes.qualities[0].id, 'uhd');
  assert.equal(avcOnlyRes.flvUrl, 'https://pull.douyin.test/live/uhd_avc.flv');
  assert.equal(avcOnlyRes.flvFallbackUrl, undefined);
});

test('Douyin pure-HEVC room on H.264-only client does not leak unplayable legacy flv_pull_url streams', async (t) => {
  mockDouyinEnter(t, {
    user: { nickname: '纯HEVC直播间' },
    data: [
      {
        status: 2,
        title: 'HEVC Only',
        stream_url: {
          flv_pull_url: { FULL_HD1: 'http://pull.douyin.test/live/legacy_hevc.flv' },
          hls_pull_url_map: { FULL_HD1: 'http://pull.douyin.test/live/legacy_hevc.m3u8' },
          live_core_sdk_data: {
            pull_data: {
              stream_data: JSON.stringify({
                data: {
                  origin: {
                    main: {
                      flv: 'http://pull.douyin.test/live/origin_hevc.flv',
                      hls: 'http://pull.douyin.test/live/origin_hevc.m3u8',
                      sdk_params: JSON.stringify({ VCodec: 'h265' }),
                    },
                  },
                },
              }),
              options: { qualities: [{ name: '原画', sdk_key: 'origin', level: 4 }] },
            },
          },
        },
      },
    ],
  });

  const res = await resolveDirectStream(
    {
      platform: 'douyin',
      roomId: '88802',
      supportedCodecs: { h264Flv: true, hevcFlv: false, av1Flv: false },
    },
    {}
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'error');
  assert.match(res.error, /编码格式/);
});

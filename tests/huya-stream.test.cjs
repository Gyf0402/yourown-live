const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveDirectStream } = require('../dist-electron/main/stream-extractor.js');

const cdn = (name = 'test-stream-imgplus', type = 'AL') => ({
  sCdnType: type,
  sStreamName: name,
  sFlvUrl: 'http://stream.example.test/live',
  sFlvUrlSuffix: 'flv',
  sFlvAntiCode: 'fm=' + encodeURIComponent(Buffer.from('test_$0_$1_$2_$3').toString('base64')),
  sHlsUrl: 'http://stream.example.test/live',
  sHlsUrlSuffix: 'm3u8',
  sHlsAntiCode: 'fm=' + encodeURIComponent(Buffer.from('test_$0_$1_$2_$3').toString('base64')),
});
const mobileRates = [
  { iBitRate: 8000, sDisplayName: '蓝光8M' },
  { iBitRate: 4000, sDisplayName: '蓝光4M' },
  { iBitRate: 2000, sDisplayName: '超清' },
];
const desktopRates = [
  { iBitRate: 0, sDisplayName: '蓝光30M', iCodecType: 0, iHEVCBitRate: 0 },
  { iBitRate: 20000, sDisplayName: '蓝光20M', iCodecType: 0, iHEVCBitRate: -1 },
  ...mobileRates,
];
function mobileResponse(rates = mobileRates, liveStatus = 'ON') {
  return {
    data: {
      liveStatus,
      profileInfo: { nick: 'DANK1NG' },
      liveData: { introduction: 'test room', gameFullName: 'CS2' },
      stream: { baseSteamInfoList: [cdn('mobile-imgplus')], flv: { rateArray: rates } },
    },
  };
}
function desktopPage(rates = desktopRates, cdns = [cdn()]) {
  return `<script>var hyPlayerConfig = { html5: 1, stream: ${JSON.stringify({
    data: [{ gameLiveInfo: { introduction: 'title with } and "quotes"' }, gameStreamInfoList: cdns }],
    vMultiStreamInfo: rates,
  }, null, 2)} }; throw new Error('page scripts must not run');</script>`;
}
function mockSources(t, { mobile = mobileResponse(), desktop = desktopPage(), desktopStatus = 200, desktopError } = {}) {
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.match(url, /^https:\/\/mp\.huya\.com\/cache\.php\?/);
    return Response.json(mobile);
  });
  const calls = [];
  const session = { fetch: async (url, init) => {
    calls.push({ url, init });
    if (desktopError) throw new Error(desktopError);
    return new Response(desktop, { status: desktopStatus });
  } };
  return { session, calls };
}
const request = { platform: 'huya', roomId: '10188' };

test('虎牙副屏从公布的实际码率选择画质，保留用户手选原画', async t => {
  const { session } = mockSources(t, { desktop: desktopPage([...desktopRates,
    { iBitRate: 1137, sDisplayName: '480P' },
  ]) });
  for (const [previewHeight, qualityId, expected] of [[720, undefined, '2000'], [480, undefined, '1137'], [480, '0', '0']]) {
    const result = await resolveDirectStream({ ...request, previewHeight, qualityId }, session);
    assert.equal(result.qualities.find(q => q.active)?.id, expected);
    assert.equal(new URL(result.flvUrl).searchParams.get('ratio') ?? '0', expected);
  }
});

test('desktop config restores origin label and PC-only tiers using the login session', async (t) => {
  const { session, calls } = mockSources(t);
  const result = await resolveDirectStream(request, session);
  assert.equal(result.ok, true);
  assert.deepEqual(result.qualities.map(({ id, label }) => ({ id, label })), desktopRates.map(r => ({ id: String(r.iBitRate), label: r.sDisplayName })));
  assert.equal(result.qualities.find(q => q.active).label, '蓝光30M');
  assert.equal(result.anchorName, 'DANK1NG');
  assert.equal(calls[0].url, 'https://www.huya.com/10188');
  assert.equal(calls[0].init.credentials, 'include');
  assert.match(calls[0].init.headers['User-Agent'], /Windows NT/);
  assert.equal(new URL(result.flvUrl).pathname, '/live/test-stream.flv');
  assert.equal(new URL(result.hlsUrl).pathname, '/live/test-stream.m3u8');
  assert.equal(new URL(result.flvUrl).searchParams.has('ratio'), false);
});

test('manual 20M and CDN choices reach both FLV and HLS URLs', async (t) => {
  const { session } = mockSources(t, { desktop: desktopPage(desktopRates, [cdn(), cdn('backup-imgplus', 'TX')]) });
  const result = await resolveDirectStream({ ...request, qualityId: '20000', lineId: 'TX' }, session);
  assert.equal(result.qualities.find(q => q.active).id, '20000');
  assert.equal(result.lines.find(l => l.active).id, 'TX');
  for (const url of [result.flvUrl, result.hlsUrl]) {
    assert.match(new URL(url).pathname, /backup-imgplus\./);
    assert.equal(new URL(url).searchParams.get('ratio'), '20000');
    assert.equal(new URL(url).searchParams.get('codec'), '264');
  }
});

test('HEVC-capable clients keep the desktop imgplus stream and an H.264 fallback', async (t) => {
  const { session } = mockSources(t);
  const result = await resolveDirectStream({ ...request, supportsHevc: true }, session);
  assert.equal(result.ok, true);
  assert.equal(result.qualities.find(q => q.active).label, '蓝光30M');
  assert.equal(new URL(result.flvUrl).pathname, '/live/test-stream-imgplus.flv');
  assert.equal(new URL(result.flvUrl).searchParams.get('codec'), '265');
  assert.equal(new URL(result.flvUrl).searchParams.has('ratio'), false);
  assert.equal(new URL(result.flvFallbackUrl).pathname, '/live/test-stream.flv');
  assert.equal(new URL(result.flvFallbackUrl).searchParams.get('codec'), '264');
  assert.equal(new URL(result.hlsUrl).searchParams.get('codec'), '264');
});

test('HEVC quality mapping uses the advertised HEVC bitrate on the selected CDN', async (t) => {
  const rates = [...desktopRates, { iBitRate: 6000, iHEVCBitRate: 4000, sDisplayName: '蓝光6M' }];
  const { session } = mockSources(t, { desktop: desktopPage(rates, [cdn(), cdn('backup-imgplus', 'TX')]) });
  const result = await resolveDirectStream({ ...request, supportsHevc: true, qualityId: '6000', lineId: 'TX' }, session);
  assert.equal(result.qualities.find(q => q.active).id, '6000');
  assert.equal(new URL(result.flvUrl).pathname, '/live/backup-imgplus.flv');
  assert.equal(new URL(result.flvUrl).searchParams.get('ratio'), '4000');
  assert.equal(new URL(result.flvFallbackUrl).searchParams.get('ratio'), '6000');
});

test('qualities without an HEVC variant stay on H.264 even on capable clients', async (t) => {
  const { session } = mockSources(t);
  for (const qualityId of ['20000', '8000']) {
    const result = await resolveDirectStream({ ...request, supportsHevc: true, qualityId }, session);
    assert.equal(new URL(result.flvUrl).searchParams.get('codec'), '264');
    assert.equal(new URL(result.flvUrl).searchParams.get('ratio'), qualityId);
    assert.equal(result.flvFallbackUrl, undefined);
  }
});

test('clients without HEVC support retain full-bitrate H.264 origin', async (t) => {
  const { session } = mockSources(t);
  const result = await resolveDirectStream({ ...request, supportsHevc: false }, session);
  assert.equal(new URL(result.flvUrl).pathname, '/live/test-stream.flv');
  assert.equal(new URL(result.flvUrl).searchParams.get('codec'), '264');
  assert.equal(result.flvFallbackUrl, undefined);
});

test('mobile fallback does not guess an HEVC variant', async (t) => {
  const { session } = mockSources(t, { desktop: '' });
  const result = await resolveDirectStream({ ...request, supportsHevc: true }, session);
  assert.equal(new URL(result.flvUrl).searchParams.get('codec'), '264');
  assert.equal(result.flvFallbackUrl, undefined);
});

test('H.264 playback does not advertise HEVC-only tiers or duplicate bitrate IDs', async (t) => {
  const { session } = mockSources(t, { desktop: desktopPage([
    { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1 },
    ...desktopRates, desktopRates[1],
  ]) });
  const result = await resolveDirectStream(request, session);
  assert.equal(result.qualities.length, desktopRates.length);
  assert.equal(result.qualities[0].label, '蓝光30M');
});

test('an obsolete requested quality falls back to the available origin', async (t) => {
  const { session } = mockSources(t);
  const result = await resolveDirectStream({ ...request, qualityId: '30000' }, session);
  assert.equal(result.qualities.find(q => q.active).id, '0');
});

test('disabling auto-highest keeps the existing second-tier selection behavior', async (t) => {
  const { session } = mockSources(t);
  const result = await resolveDirectStream({ ...request, autoHighestQuality: false }, session);
  assert.equal(result.qualities.find(q => q.active).id, '20000');
});

for (const [name, options] of [
  ['network failure', { desktopError: 'timeout' }],
  ['HTTP failure', { desktopStatus: 503 }],
  ['missing config', { desktop: '<html>unavailable</html>' }],
  ['malformed JSON', { desktop: 'var hyPlayerConfig = { stream: { invalid } };' }],
  ['empty rates', { desktop: desktopPage([]) }],
  ['empty CDNs', { desktop: desktopPage(desktopRates, []) }],
]) {
  test(`desktop ${name} preserves mobile playback`, async (t) => {
    const { session } = mockSources(t, options);
    const result = await resolveDirectStream(request, session);
    assert.equal(result.ok, true);
    assert.equal(result.qualities[0].label, '原画');
    assert.equal(result.qualities.length, mobileRates.length + 1);
    assert.equal(new URL(result.flvUrl).pathname, '/live/mobile.flv');
  });
}

test('low-bitrate mobile fallback preserves the boosted imgplus stream', async (t) => {
  const { session } = mockSources(t, { desktop: '', mobile: mobileResponse([{ iBitRate: 2000, sDisplayName: '超清' }]) });
  const result = await resolveDirectStream(request, session);
  assert.equal(new URL(result.flvUrl).pathname, '/live/mobile-imgplus.flv');
});

test('offline rooms do not request a desktop player config', async (t) => {
  const { session, calls } = mockSources(t, { mobile: mobileResponse([], 'OFF') });
  const result = await resolveDirectStream(request, session);
  assert.equal(result.status, 'offline');
  assert.deepEqual(result.qualities, []);
  assert.equal(calls.length, 0);
});

const tournamentRates = [
  { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1, iCompatibleFlag: 24576, iHEVCBitRate: 14100 },
  { iBitRate: 14000, sDisplayName: '2K', iCodecType: 1, iCompatibleFlag: 0, iHEVCBitRate: 14000 },
  { iBitRate: 0, sDisplayName: '蓝光10M', iCodecType: 0, iCompatibleFlag: 0, iHEVCBitRate: 0 },
  { iBitRate: 8000, sDisplayName: '蓝光8M', iCodecType: 0, iCompatibleFlag: 0, iHEVCBitRate: -1 },
  { iBitRate: 4000, sDisplayName: '蓝光4M', iCodecType: 0, iCompatibleFlag: 0, iHEVCBitRate: -1 },
];

test('HEVC-capable clients unlock tournament SDR 2K above 蓝光10M while excluding HDR and keeping clean AVC fallback', async (t) => {
  const { session } = mockSources(t, { desktop: desktopPage(tournamentRates) });
  const result = await resolveDirectStream({ ...request, supportsHevc: true }, session);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.qualities.map((q) => ({ id: q.id, label: q.label, active: q.active })),
    [
      { id: '14000', label: '2K', active: true },
      { id: '0', label: '蓝光10M', active: false },
      { id: '8000', label: '蓝光8M', active: false },
      { id: '4000', label: '蓝光4M', active: false },
    ]
  );
  assert.equal(new URL(result.flvUrl).pathname, '/live/test-stream-imgplus.flv');
  assert.equal(new URL(result.flvUrl).searchParams.get('codec'), '265');
  assert.equal(new URL(result.flvUrl).searchParams.get('ratio'), '14000');

  assert.equal(result.flvFallbackQualityId, '0');
  assert.equal(new URL(result.flvFallbackUrl).pathname, '/live/test-stream.flv');
  assert.equal(new URL(result.flvFallbackUrl).searchParams.get('codec'), '264');
  assert.equal(new URL(result.flvFallbackUrl).searchParams.has('ratio'), false);

  assert.equal(new URL(result.hlsUrl).pathname, '/live/test-stream.m3u8');
  assert.equal(new URL(result.hlsUrl).searchParams.get('codec'), '264');
  assert.equal(new URL(result.hlsUrl).searchParams.has('ratio'), false);
});

test('tournament rooms respect autoHighestQuality=false and explicit 蓝光10M selection', async (t) => {
  const { session } = mockSources(t, { desktop: desktopPage(tournamentRates) });
  const secondTier = await resolveDirectStream(
    { ...request, supportsHevc: true, autoHighestQuality: false },
    session
  );
  assert.equal(secondTier.qualities.find((q) => q.active).id, '0');
  assert.equal(secondTier.qualities.find((q) => q.active).label, '蓝光10M');
  assert.equal(secondTier.flvFallbackQualityId, undefined);
  assert.equal(new URL(secondTier.flvUrl).searchParams.get('codec'), '265');
  assert.equal(new URL(secondTier.flvUrl).searchParams.has('ratio'), false);

  const explicitOrigin = await resolveDirectStream(
    { ...request, supportsHevc: true, qualityId: '0' },
    session
  );
  assert.equal(explicitOrigin.qualities.find((q) => q.active).id, '0');
  assert.equal(new URL(explicitOrigin.flvFallbackUrl).pathname, '/live/test-stream.flv');
});

test('incompatible or incomplete iCodecType=1 entries are excluded even on HEVC-capable clients', async (t) => {
  const { session } = mockSources(t, {
    desktop: desktopPage([
      { iBitRate: 14100, sDisplayName: '2K HDR', iCodecType: 1, iCompatibleFlag: 24576, iHEVCBitRate: 14100 },
      { iBitRate: 14200, sDisplayName: '未知兼容标志', iCodecType: 1, iHEVCBitRate: 14200 },
      { iBitRate: 14300, sDisplayName: '无效码率', iCodecType: 1, iCompatibleFlag: 0, iHEVCBitRate: 0 },
      ...desktopRates,
    ]),
  });
  const result = await resolveDirectStream({ ...request, supportsHevc: true }, session);
  assert.deepEqual(
    result.qualities.map((q) => q.id),
    desktopRates.map((r) => String(r.iBitRate))
  );
});

test('HLS-only CDN node succeeds without throwing when FLV fields are empty', async (t) => {
  const hlsOnlyCdn = {
    ...cdn(),
    sFlvUrl: '',
    sFlvUrlSuffix: '',
    sFlvAntiCode: '',
  };
  const { session } = mockSources(t, { desktop: desktopPage(tournamentRates, [hlsOnlyCdn]) });
  const result = await resolveDirectStream({ ...request, supportsHevc: true }, session);
  assert.equal(result.ok, true);
  assert.equal(result.flvUrl, undefined);
  assert.equal(result.flvFallbackUrl, undefined);
  assert.equal(new URL(result.hlsUrl).pathname, '/live/test-stream.m3u8');
  assert.equal(new URL(result.hlsUrl).searchParams.get('codec'), '264');
});

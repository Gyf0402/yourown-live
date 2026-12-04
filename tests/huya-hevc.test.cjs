const assert = require('node:assert/strict');
const { before, test } = require('node:test');
const path = require('node:path');
const Module = require('node:module');

let HuyaHevcFlv, HuyaHevcLoader;
before(async () => {
  // Use the same bundler as the renderer, including mpegts.js's pinned helpers.
  const { build } = await import('vite');
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: { entry: path.join(__dirname, 'huya-hevc-entry.ts'), formats: ['cjs'] },
      rollupOptions: { external: ['events'] },
    },
  });
  globalThis.self = globalThis;
  const mod = new Module(__filename, module);
  mod._compile(result[0].output.find(item => item.type === 'chunk').code, __filename);
  ({ HuyaHevcFlv, HuyaHevcLoader } = mod.exports);
});

// Parameter sets and one black 64x64 frame generated with ffmpeg/libx265:
// ffmpeg -f lavfi -i color=black:size=64x64:rate=30 -frames:v 1 -c:v libx265 -f hevc fixture.h265
const sets = [
  '40010c01ffff01600000030090000003000003001e959809',
  '42010101600000030090000003000003001ea020810596566924caf0168080000003008000000f04',
  '4401c172b42240',
].map(hex => Buffer.from(hex, 'hex'));
const frame = Buffer.from('2801af0860f929e3ffecb5958ba0', 'hex');
const annexB = nalus => Buffer.concat(nalus.flatMap((nalu, i) => [
  Buffer.from(i % 2 ? [0, 0, 1] : [0, 0, 0, 1]), nalu,
]));
const header = Buffer.from('464c5601050000000900000000', 'hex');
function tag(type, data, timestamp = 0) {
  const result = Buffer.alloc(11 + data.length + 4);
  result[0] = type;
  result.writeUIntBE(data.length, 1, 3);
  result.writeUIntBE(timestamp & 0xffffff, 4, 3);
  result[7] = timestamp >>> 24;
  data.copy(result, 11);
  result.writeUInt32BE(data.length + 11, result.length - 4);
  return result;
}
const sequence = tag(9, Buffer.concat([Buffer.from([0x1c, 0, 0, 0, 0]), annexB(sets)]));
const coded = tag(9, Buffer.concat([Buffer.from([0x1c, 1, 0xff, 0xff, 0xf0]), annexB([frame])]), 0x12345678);
const audio = tag(8, Buffer.from([0xaf, 1, 1, 2, 3]), 77);
const metadata = tag(18, Buffer.from([2, 0, 1, 65]));
const input = Buffer.concat([header, metadata, sequence, audio, coded]);
function parseTags(data) {
  const tags = [];
  for (let offset = 13; offset < data.length;) {
    const size = data.readUIntBE(offset + 1, 3);
    assert.equal(data.readUInt32BE(offset + 11 + size), 11 + size);
    tags.push(data.subarray(offset, offset + 11 + size + 4));
    offset += 11 + size + 4;
  }
  return tags;
}

test('remuxes HEVC without changing NAL payloads, audio, metadata or timestamps', () => {
  const converter = new HuyaHevcFlv();
  const output = Buffer.from(converter.push(input));
  converter.finish();
  const tags = parseTags(output);
  assert.deepEqual(output.subarray(0, 13), header);
  assert.deepEqual(tags[0], metadata);
  assert.deepEqual(tags[2], audio);
  const hvcc = tags[1].subarray(16, -4);
  assert.equal(hvcc[0], 1); // configurationVersion
  assert.equal(hvcc[1] & 31, 1); // Main profile
  assert.equal(hvcc[21] & 3, 3); // 4-byte NAL length
  assert.equal(hvcc[22], 3);
  let offset = 23;
  sets.forEach((set, i) => {
    assert.equal(hvcc[offset] & 63, 32 + i);
    assert.equal(hvcc.readUInt16BE(offset + 1), 1);
    const size = hvcc.readUInt16BE(offset + 3);
    assert.deepEqual(hvcc.subarray(offset + 5, offset + 5 + size), set);
    offset += size + 5;
  });
  assert.deepEqual(tags[3].subarray(4, 16), coded.subarray(4, 16));
  assert.equal(tags[3].readUInt32BE(16), frame.length);
  assert.deepEqual(tags[3].subarray(20, -4), frame);
});

test('handles every network split, including partial headers, tags and start codes', () => {
  const expected = new HuyaHevcFlv().push(input);
  for (let split = 0; split <= input.length; split++) {
    const converter = new HuyaHevcFlv();
    const output = Buffer.concat([converter.push(input.subarray(0, split)), converter.push(input.subarray(split))]);
    converter.finish();
    assert.deepEqual(output, Buffer.from(expected));
  }
  const converter = new HuyaHevcFlv();
  assert.deepEqual(Buffer.concat([...input].map(byte => converter.push(Uint8Array.of(byte)))), Buffer.from(expected));
  converter.finish();
});

test('passes standard HEVC and AVC unchanged, including after a format change', () => {
  const standard = Buffer.from(new HuyaHevcFlv().push(input));
  const avc = tag(9, Buffer.from([0x17, 0, 0, 0, 0, 1, 100, 0, 31]));
  const converter = new HuyaHevcFlv();
  assert.deepEqual(Buffer.from(converter.push(standard)), standard);
  assert.deepEqual(Buffer.from(converter.push(avc)), avc);
  const switched = new HuyaHevcFlv();
  switched.push(input);
  assert.deepEqual(Buffer.from(switched.push(standard.subarray(13))), standard.subarray(13));
});

test('rejects invalid headers, missing parameter sets and truncated input', () => {
  assert.throws(() => new HuyaHevcFlv().push(Buffer.alloc(13)), /header/);
  const partial = new HuyaHevcFlv();
  partial.push(input.subarray(0, -1));
  assert.throws(() => partial.finish(), /Truncated/);
  const missingSets = Buffer.concat([header, tag(9, Buffer.concat([Buffer.from([0x1c, 0, 0, 0, 0]), annexB([sets[0]])]))]);
  assert.throws(() => new HuyaHevcFlv().push(missingSets), /parameter sets/);
});

test('loader reports converted offsets and completion and resets on abort', () => {
  const loader = new HuyaHevcLoader({}, {});
  const chunks = [];
  let length = 0, complete;
  loader.onDataArrival = (buffer, start, total) => {
    assert.equal(start, length);
    length += buffer.byteLength;
    assert.equal(total, length);
    chunks.push(Buffer.from(buffer));
  };
  loader.onComplete = (from, to) => { complete = { from, to }; };
  loader.onContentLengthKnown = () => assert.fail('original Content-Length must not be forwarded');
  for (const part of [input.subarray(0, 20), input.subarray(20)]) {
    loader.onDataArrival(Uint8Array.from(part).buffer, 0, input.length);
  }
  loader.onComplete(0, input.length - 1);
  assert.equal(loader.onContentLengthKnown, null);
  assert.deepEqual(complete, { from: 0, to: length - 1 });
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(new HuyaHevcFlv().push(input)));
  loader.abort();
  length = 0;
  chunks.length = 0;
  loader.onDataArrival(Uint8Array.from(input).buffer, 0, input.length);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(new HuyaHevcFlv().push(input)));
  loader.destroy();
});

test('malformed HEVC reports an error and closes the fetch when the player falls back', async (t) => {
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    signal = init.signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(13)); },
    }));
  });
  const loader = new HuyaHevcLoader({ getConfig: url => ({ url, headers: {} }) }, {});
  loader.onDataArrival = () => assert.fail('Invalid FLV must not reach the demuxer');
  const error = new Promise(resolve => { loader.onError = (type, info) => resolve({ type, info }); });
  loader.open({ url: 'https://stream.example.test/live.flv' }, { from: 0, to: -1 });
  const result = await error;
  assert.equal(result.type, 'Exception');
  assert.match(result.info.msg, /Invalid Huya FLV/);
  assert.equal(loader.isWorking(), false);
  loader.destroy();
  assert.equal(signal.aborted, true);
});

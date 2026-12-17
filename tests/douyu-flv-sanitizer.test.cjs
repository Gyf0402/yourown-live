const assert = require('node:assert/strict');
const { before, test } = require('node:test');
const path = require('node:path');
const Module = require('node:module');

let DouyuFlvSanitizer, isNonAudioAacMetadataBlock, DouyuFlvLoader;
before(async () => {
  const { build } = await import('vite');
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: { entry: path.join(__dirname, 'douyu-flv-sanitizer-entry.ts'), formats: ['cjs'] },
      rollupOptions: { external: ['events'] },
    },
  });
  globalThis.self = globalThis;
  const mod = new Module(__filename, module);
  mod._compile(result[0].output.find((item) => item.type === 'chunk').code, __filename);
  ({ DouyuFlvSanitizer, isNonAudioAacMetadataBlock, DouyuFlvLoader } = mod.exports);
});

class BitWriter {
  constructor() {
    this.bits = [];
  }
  writeBits(val, count) {
    for (let i = count - 1; i >= 0; i--) {
      this.bits.push((val >>> i) & 1);
    }
  }
  alignByte() {
    while (this.bits.length % 8 !== 0) {
      this.bits.push(0);
    }
  }
  writeBytes(buf) {
    for (const b of buf) this.writeBits(b, 8);
  }
  toBuffer() {
    this.alignByte();
    const out = Buffer.alloc(this.bits.length / 8);
    for (let i = 0; i < this.bits.length; i++) {
      if (this.bits[i]) out[i >>> 3] |= 1 << (7 - (i & 7));
    }
    return out;
  }
}

function buildAacFilEnd(jsonBytes) {
  const bw = new BitWriter();
  bw.writeBits(6, 3); // ID_FIL
  if (jsonBytes.length < 15) {
    bw.writeBits(jsonBytes.length, 4);
  } else {
    bw.writeBits(15, 4);
    bw.writeBits(jsonBytes.length - 14, 8);
  }
  bw.writeBytes(jsonBytes);
  bw.writeBits(7, 3); // ID_END
  return bw.toBuffer();
}

function buildAacDseEnd(dataBytes, aligned = true) {
  const bw = new BitWriter();
  bw.writeBits(4, 3); // ID_DSE
  bw.writeBits(0, 4); // element_instance_tag
  bw.writeBits(aligned ? 1 : 0, 1); // data_byte_align_flag
  if (dataBytes.length < 255) {
    bw.writeBits(dataBytes.length, 8);
  } else {
    bw.writeBits(255, 8);
    bw.writeBits(dataBytes.length - 255, 8);
  }
  if (aligned) bw.alignByte();
  bw.writeBytes(dataBytes);
  bw.writeBits(7, 3); // ID_END
  return bw.toBuffer();
}

function buildAacFilThenSceEnd(fillBytes, sceBytes) {
  const bw = new BitWriter();
  bw.writeBits(6, 3); // ID_FIL
  bw.writeBits(fillBytes.length, 4);
  bw.writeBytes(fillBytes);
  bw.writeBits(0, 3); // ID_SCE
  bw.writeBytes(sceBytes);
  bw.writeBits(7, 3); // ID_END
  return bw.toBuffer();
}

const flvHeader = Buffer.from('464c5601050000000900000000', 'hex');

function flvTag(type, data, timestamp = 0) {
  const result = Buffer.alloc(11 + data.length + 4);
  result[0] = type;
  result.writeUIntBE(data.length, 1, 3);
  result.writeUIntBE(timestamp & 0xffffff, 4, 3);
  result[7] = timestamp >>> 24;
  data.copy(result, 11);
  result.writeUInt32BE(data.length + 11, result.length - 4);
  return result;
}

function parseFlvTags(data) {
  const tags = [];
  for (let offset = 13; offset < data.length;) {
    const size = data.readUIntBE(offset + 1, 3);
    assert.equal(data.readUInt32BE(offset + 11 + size), 11 + size, 'PreviousTagSize must match tag length');
    tags.push(data.subarray(offset, offset + 11 + size + 4));
    offset += 11 + size + 4;
  }
  return tags;
}

test('isNonAudioAacMetadataBlock identifies pure ID_FIL/ID_DSE metadata blocks and preserves real AAC audio', () => {
  const fakeJson = Buffer.from('{"x":0.015625,"y":0.03125,"ts":123456}', 'utf-8');
  const filPayload = buildAacFilEnd(fakeJson);
  assert.equal(filPayload[0], 0xde);
  assert.equal(isNonAudioAacMetadataBlock(filPayload), true);

  const smallFil = buildAacFilEnd(Buffer.from('{"a":1}', 'utf-8'));
  assert.equal(isNonAudioAacMetadataBlock(smallFil), true);

  const dseAligned = buildAacDseEnd(Buffer.from('douyu-meta'), true);
  const dseUnaligned = buildAacDseEnd(Buffer.from('douyu-meta'), false);
  assert.equal(isNonAudioAacMetadataBlock(dseAligned), true);
  assert.equal(isNonAudioAacMetadataBlock(dseUnaligned), true);

  // Real AAC audio frames (SCE, CPE, and leading ID_FIL + ID_SCE)
  const sceFrame = Buffer.from([0x01, 0x20, 0x33, 0x44, 0x55]); // top 3 bits = 0 (ID_SCE)
  const cpeFrame = Buffer.from([0x21, 0x08, 0xaa, 0xbb]); // top 3 bits = 1 (ID_CPE)
  const filWithSce = buildAacFilThenSceEnd(Buffer.from([0x50, 0x01, 0x02]), Buffer.from([0x11, 0x22]));
  assert.equal(isNonAudioAacMetadataBlock(sceFrame), false);
  assert.equal(isNonAudioAacMetadataBlock(cpeFrame), false);
  assert.equal(isNonAudioAacMetadataBlock(filWithSce), false);

  // F-03: trailing whole bytes after ID_END (e.g. c1 c0 or 81 00 e0 prefix before real audio) MUST NOT be dropped
  const filEndThenAudio = Buffer.concat([Buffer.from([0xc1, 0xc0]), sceFrame]);
  const dseEndThenAudio = Buffer.concat([Buffer.from([0x81, 0x00, 0xe0]), sceFrame]);
  assert.equal(isNonAudioAacMetadataBlock(filEndThenAudio), false);
  assert.equal(isNonAudioAacMetadataBlock(dseEndThenAudio), false);

  // Fail-open on truncated ID_FIL or empty buffer
  assert.equal(isNonAudioAacMetadataBlock(Buffer.alloc(0)), false);
  assert.equal(isNonAudioAacMetadataBlock(filPayload.subarray(0, filPayload.length - 4)), false);
});

test('DouyuFlvSanitizer strips fake AAC metadata tags across arbitrary splits while keeping valid FLV untouched', () => {
  const scriptTag = flvTag(18, Buffer.from([0x02, 0x00, 0x0a, 0x6f, 0x6e, 0x4d, 0x65, 0x74, 0x61]), 0);
  const aacSeqHdr = flvTag(8, Buffer.from([0xaf, 0x00, 0x12, 0x10]), 0);
  // Even if an AAC SequenceHeader payload starts with 0xde, aacPacketType=0 MUST NEVER be dropped
  const aacSeqHdr0xde = flvTag(8, Buffer.concat([Buffer.from([0xaf, 0x00]), buildAacFilEnd(Buffer.from('{"fake":1}'))]), 0);
  const videoKeyTag = flvTag(9, Buffer.from([0x17, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x65]), 40);
  const realAudio1 = flvTag(8, Buffer.from([0xaf, 0x01, 0x21, 0x10, 0x04, 0x60]), 23);
  const fakeFilTag = flvTag(
    8,
    Buffer.concat([Buffer.from([0xaf, 0x01]), buildAacFilEnd(Buffer.from('{"x":0.015625,"y":0.5,"z":1}', 'utf-8'))]),
    23
  );
  const fakeDseTag = flvTag(
    8,
    Buffer.concat([Buffer.from([0xaf, 0x01]), buildAacDseEnd(Buffer.from('{"meta":true}', 'utf-8'), true)]),
    46
  );
  const realAudioWithLeadingFil = flvTag(
    8,
    Buffer.concat([Buffer.from([0xaf, 0x01]), buildAacFilThenSceEnd(Buffer.from([0x50, 0x01]), Buffer.from([0x22, 0x33]))]),
    46
  );
  const mp3AudioTag = flvTag(8, Buffer.from([0x2f, 0x01, 0xde, 0x01, 0x02]), 69);

  const input = Buffer.concat([
    flvHeader,
    scriptTag,
    aacSeqHdr,
    aacSeqHdr0xde,
    videoKeyTag,
    realAudio1,
    fakeFilTag,
    fakeDseTag,
    realAudioWithLeadingFil,
    mp3AudioTag,
  ]);

  const expectedTags = [
    scriptTag,
    aacSeqHdr,
    aacSeqHdr0xde,
    videoKeyTag,
    realAudio1,
    realAudioWithLeadingFil,
    mp3AudioTag,
  ];
  const expected = Buffer.concat([flvHeader, ...expectedTags]);

  const sanitizer = new DouyuFlvSanitizer();
  const singleOut = Buffer.from(sanitizer.push(input));
  assert.deepEqual(singleOut, expected);
  const tags = parseFlvTags(singleOut);
  assert.equal(tags.length, expectedTags.length);

  // Every 2-way split boundary must match single-chunk output
  for (let split = 0; split <= input.length; split++) {
    const s = new DouyuFlvSanitizer();
    const out = Buffer.concat([
      s.push(input.subarray(0, split)),
      s.push(input.subarray(split)),
      s.finish(),
    ]);
    assert.deepEqual(out, expected);
  }

  // Byte-by-byte streaming must match single-chunk output
  const byteByByte = new DouyuFlvSanitizer();
  const streamed = Buffer.concat([...input].map((b) => byteByByte.push(Uint8Array.of(b))));
  assert.deepEqual(Buffer.concat([streamed, byteByByte.finish()]), expected);

  // Non-FLV stream passes through transparently so mpegts.js reports errors normally
  const nonFlv = Buffer.from('HTTP/1.1 403 Forbidden\r\n');
  const pass = new DouyuFlvSanitizer();
  const passOut = Buffer.concat([
    pass.push(nonFlv.subarray(0, 2)),
    pass.push(nonFlv.subarray(2, 10)),
    pass.push(nonFlv.subarray(10)),
    pass.finish(),
  ]);
  assert.deepEqual(passOut, nonFlv);

  // V-09: FLV header with unsupported version != 1 or non-zero PreviousTagSize0 enters permanent passthrough immediately
  const badVerHeader = Buffer.from('464c56020500100000', 'hex'); // version=2, DataOffset=1 MiB
  const badVerSan = new DouyuFlvSanitizer();
  assert.deepEqual(Buffer.from(badVerSan.push(badVerHeader)), badVerHeader);

  const badPrev0 = Buffer.from('464c5601050000000900000001', 'hex'); // PreviousTagSize0 = 1
  const badPrev0Input = Buffer.concat([badPrev0, fakeFilTag]);
  const badPrev0San = new DouyuFlvSanitizer();
  assert.deepEqual(Buffer.from(badPrev0San.push(badPrev0Input)), badPrev0Input);

  // F-14 & R-09: corrupted StreamID (even with huge 16 MiB DataSize) or mismatched PreviousTagSize
  // immediately enters permanent passthrough so subsequent bytes are never dropped or stalled
  const bogusHugeStreamId = Buffer.alloc(11);
  bogusHugeStreamId[0] = 9;
  bogusHugeStreamId.writeUIntBE(0xffffff, 1, 3); // 16 MiB bogus size
  bogusHugeStreamId[10] = 1; // invalid non-zero StreamID
  const streamIdCorruptInput = Buffer.concat([flvHeader, bogusHugeStreamId, fakeFilTag]);
  const streamIdSan = new DouyuFlvSanitizer();
  assert.deepEqual(Buffer.from(streamIdSan.push(streamIdCorruptInput)), streamIdCorruptInput);

  const badPrevSizeTag = Buffer.from(flvTag(9, Buffer.alloc(0), 0));
  badPrevSizeTag.writeUInt32BE(0xdeadbeef, badPrevSizeTag.length - 4);
  const desyncInput = Buffer.concat([flvHeader, badPrevSizeTag, fakeFilTag]);
  const desyncSan = new DouyuFlvSanitizer();
  assert.deepEqual(Buffer.from(desyncSan.push(desyncInput)), desyncInput);

  const truncatedTail = Buffer.concat([flvHeader, realAudio1.subarray(0, realAudio1.length - 1)]);
  const truncSan = new DouyuFlvSanitizer();
  assert.deepEqual(Buffer.concat([truncSan.push(truncatedTail), truncSan.finish()]), truncatedTail);

  // F-15 & R-10: 64 KiB video tag fed 1 byte at a time must stay strictly O(N) (no Array.shift stall)
  const bigVideoTag = flvTag(9, Buffer.alloc(64 * 1024, 0x7a), 1000);
  const bigInput = Buffer.concat([flvHeader, bigVideoTag, fakeFilTag, realAudio1]);
  const bigExpected = Buffer.concat([flvHeader, bigVideoTag, realAudio1]);
  const bigSan = new DouyuFlvSanitizer();
  const t0 = Date.now();
  const bigParts = [];
  for (let off = 0; off < bigInput.length; off++) {
    const out = bigSan.push(bigInput.subarray(off, off + 1));
    if (out.length) bigParts.push(out);
  }
  const tail = bigSan.finish();
  if (tail.length) bigParts.push(tail);
  assert.deepEqual(Buffer.concat(bigParts), bigExpected);
  assert.ok(Date.now() - t0 < 1000, 'Byte-by-byte 64 KiB video tag must finish in O(N) time');
});

test('DouyuFlvLoader isolates per-open requests, handles non-zero range via onError, and suppresses stale abort callbacks', async (t) => {
  const realAudio = flvTag(8, Buffer.from([0xaf, 0x01, 0x21, 0x10, 0x04]), 23);
  const fakeFil = flvTag(
    8,
    Buffer.concat([Buffer.from([0xaf, 0x01]), buildAacFilEnd(Buffer.from('{"x":0.015625,"pts":99}', 'utf-8'))]),
    23
  );
  const input = Buffer.concat([flvHeader, realAudio, fakeFil]);
  const expected = Buffer.concat([flvHeader, realAudio]);

  // F-04: non-zero range.from reports LoaderErrors.EXCEPTION via onError instead of throwing synchronously
  const seekLoader = new DouyuFlvLoader({ getConfig: (url) => ({ url, headers: {} }) }, {});
  let seekErr = null;
  seekLoader.onError = (type, info) => {
    seekErr = { type, info };
  };
  seekLoader.open({ url: 'https://douyu.example.test/live.flv' }, { from: 1200, to: -1 });
  assert.ok(seekErr);
  assert.equal(seekErr.type, 'Exception');
  assert.match(seekErr.info.msg, /DOUYU_LIVE_RANGE_UNSUPPORTED/);
  assert.equal(seekLoader.isWorking(), false);
  seekLoader.destroy();

  // R-02: real abort-rejecting ReadableStream + same-tick open(A)->abort()->open(B) must NEVER emit
  // Exception/20, late onComplete, or pollute B's FLV header with A's bytes
  const controllers = [];
  const signals = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    signals.push(init.signal);
    return new Response(new ReadableStream({
      start(controller) {
        controllers.push(controller);
        init.signal.addEventListener('abort', () => {
          const err = new DOMException('Aborted', 'AbortError');
          try { controller.error(err); } catch {}
        }, { once: true });
      },
    }));
  });

  const loader = new DouyuFlvLoader(
    { getConfig: (url) => ({ url, headers: {} }), removeURLParameters: (url) => url },
    {}
  );
  const received = [];
  const errors = [];
  let length = 0;
  let completed = [];
  loader.onContentLengthKnown = () => assert.fail('original Content-Length must not be forwarded');
  assert.equal(loader.onContentLengthKnown, null);
  loader.onDataArrival = (buf, start, total) => {
    assert.equal(start, length);
    length += buf.byteLength;
    assert.equal(total, length);
    received.push(Buffer.from(buf));
  };
  loader.onComplete = (from, to) => {
    completed.push({ from, to });
  };
  loader.onError = (type, info) => {
    errors.push({ type, info });
  };

  // Start stream A, buffer 5 bytes, then queue A's close + IMMEDIATELY abort() and open(B) in same tick
  loader.open({ url: 'https://douyu.example.test/a.flv' }, { from: 0, to: -1 });
  await new Promise((r) => setTimeout(r, 15));
  controllers[0].enqueue(Uint8Array.from(flvHeader.subarray(0, 5)));
  await new Promise((r) => setTimeout(r, 15));
  // Queue extra bytes / EOF on A and immediately abort + reopen B in the SAME event-loop turn
  try { controllers[0].enqueue(Uint8Array.from(flvHeader.subarray(5, 10))); } catch {}
  loader.abort();
  loader.open({ url: 'https://douyu.example.test/b.flv' }, { from: 0, to: -1 });
  assert.equal(signals[0].aborted, true);

  await new Promise((r) => setTimeout(r, 15));
  controllers[1].enqueue(Uint8Array.from(input.subarray(0, 18)));
  controllers[1].enqueue(Uint8Array.from(input.subarray(18)));
  controllers[1].close();
  await new Promise((r) => setTimeout(r, 25));

  assert.deepEqual(errors, [], 'Aborted stream A must not emit Exception/20 error');
  assert.deepEqual(completed, [{ from: 0, to: expected.length - 1 }]);
  assert.deepEqual(Buffer.concat(received), expected);
  loader.destroy();
});

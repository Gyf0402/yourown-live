// Pure TypeScript port of Douyin web API `a_bogus` request signing (GB/T 32905-2016 SM3 + BDMS frame).
// IMPORTANT: The header browser-band byte (0..39) encodes Chrome, so callers MUST send DOUYIN_WEB_UA
// (pure Chrome UA without an `Edg/` suffix) and matching `browser_name=Chrome&browser_version=136.0.0.0`.

export const DOUYIN_WEB_BROWSER_VERSION = '136.0.0.0';
export const DOUYIN_WEB_UA =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DOUYIN_WEB_BROWSER_VERSION} Safari/537.36`;

const SALT = 'dhzx';
const PAYLOAD_KEY = 0xd3;
const PAGE_ID = 6241;
const AID = 6383;
const FORTNIGHT_EPOCH = 1_721_836_800_000;
const FORTNIGHT_MS = 1000 * 60 * 60 * 24 * 14;

const ALPHABET_S3 = 'ckdp1h4ZKsUB80/Mfvw36XIgR25+WQAlEi7NLboqYTOPuzmFjJnryx9HVGDaStCe';
const ALPHABET_S4 = 'Dkdpgh2ZmsQB80/MfvV36XI1R45-WUAlEixNLwoqYTOPuzKFjJnry79HbGcaStCe';

export const DEFAULT_BROWSER_INFO = '1920|947|1920|1032|1920|1032|1920|1080|Win32';

const NOISE_MASKS = [0x91, 0x42, 0x2c] as const;
const DATA_MASKS = [0x6e, 0xbd, 0xd3] as const;

const FIELD_ORDER = [
  34, 44, 56, 61, 73, 29, 70, 45, 35, 49, 38, 66, 51, 68, 28, 48, 64, 47, 30, 71,
  26, 55, 31, 69, 59, 40, 62, 63, 27, 72, 41, 74, 57, 52, 42, 39, 33, 67, 53, 43,
  65, 46, 36, 24, 60, 32, 79, 80, 84, 85,
] as const;

function rotl32(x: number, k: number): number {
  const n = k & 31;
  return n === 0 ? x >>> 0 : (((x << n) | (x >>> (32 - n))) >>> 0);
}

export function sm3(msg: Uint8Array): Uint8Array {
  const state = new Uint32Array([
    0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
    0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
  ]);

  const rem = (msg.length + 1) % 64;
  const zeroPad = rem <= 56 ? 56 - rem : 64 - rem + 56;
  const padded = new Uint8Array(msg.length + 1 + zeroPad + 8);
  padded.set(msg, 0);
  padded[msg.length] = 0x80;

  const bitLen = BigInt(msg.length) * 8n;
  const dv = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  dv.setBigUint64(padded.length - 8, bitLen, false);

  const w = new Uint32Array(68);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let j = 16; j < 68; j++) {
      const x = (w[j - 16] ^ w[j - 9] ^ rotl32(w[j - 3], 15)) >>> 0;
      const p1 = (x ^ rotl32(x, 15) ^ rotl32(x, 23)) >>> 0;
      w[j] = (p1 ^ rotl32(w[j - 13], 7) ^ w[j - 6]) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let j = 0; j < 64; j++) {
      const t = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const ff = j < 16 ? ((a ^ b ^ c) >>> 0) : (((a & b) | (a & c) | (b & c)) >>> 0);
      const gg = j < 16 ? ((e ^ f ^ g) >>> 0) : (((e & f) | ((~e >>> 0) & g)) >>> 0);

      const a12 = rotl32(a, 12);
      const ss1 = rotl32((a12 + e + rotl32(t, j)) >>> 0, 7);
      const ss2 = (ss1 ^ a12) >>> 0;
      const tt1 = (ff + d + ss2 + ((w[j] ^ w[j + 4]) >>> 0)) >>> 0;
      const tt2 = (gg + h + ss1 + w[j]) >>> 0;

      d = c;
      c = rotl32(b, 9);
      b = a;
      a = tt1;
      h = g;
      g = rotl32(f, 19);
      f = e;
      e = (tt2 ^ rotl32(tt2, 9) ^ rotl32(tt2, 17)) >>> 0;
    }

    state[0] = (state[0] ^ a) >>> 0;
    state[1] = (state[1] ^ b) >>> 0;
    state[2] = (state[2] ^ c) >>> 0;
    state[3] = (state[3] ^ d) >>> 0;
    state[4] = (state[4] ^ e) >>> 0;
    state[5] = (state[5] ^ f) >>> 0;
    state[6] = (state[6] ^ g) >>> 0;
    state[7] = (state[7] ^ h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    outDv.setUint32(i * 4, state[i], false);
  }
  return out;
}

function jsBytes(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    if ((u & 0xff00) !== 0) {
      out.push((u >>> 8) & 0xff);
    }
    out.push(u & 0xff);
  }
  return Uint8Array.from(out);
}

function rc4Variant(key: Uint8Array, data: Uint8Array): Uint8Array {
  const box = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    box[255 - i] = i;
  }
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j * box[i] + j + key[i % key.length]) % 256;
    const tmp = box[i];
    box[i] = box[j];
    box[j] = tmp;
  }
  const out = new Uint8Array(data.length);
  let ii = 0;
  let jj = 0;
  for (let n = 0; n < data.length; n++) {
    ii = (ii + 1) % 256;
    jj = (jj + box[ii]) % 256;
    const tmp = box[ii];
    box[ii] = box[jj];
    box[jj] = tmp;
    out[n] = (data[n] ^ box[(box[ii] + box[jj]) % 256]) & 0xff;
  }
  return out;
}

function customBase64(data: Uint8Array, alphabet: string): string {
  const shifts = [18, 12, 6, 0];
  let out = '';
  for (let off = 0; off < data.length; off += 3) {
    const chunkLen = Math.min(3, data.length - off);
    const b0 = data[off] ?? 0;
    const b1 = chunkLen > 1 ? data[off + 1] : 0;
    const b2 = chunkLen > 2 ? data[off + 2] : 0;
    const v = (b0 << 16) | (b1 << 8) | b2;
    for (let i = 0; i < 4; i++) {
      if (i <= chunkLen) {
        out += alphabet[(v >>> shifts[i]) & 0x3f];
      }
    }
  }
  while (out.length % 4 !== 0) {
    out += '=';
  }
  return out;
}

function digestTwice(text: string): Uint8Array {
  const first = sm3(Buffer.from(text + SALT, 'utf-8'));
  return sm3(first);
}

function canaryOf(d: Uint8Array, sentinel: number, offset: number, fallback: number): number {
  for (let i = offset; i < d.length; i++) {
    if (d[i] !== sentinel) {
      return d[i];
    }
  }
  return fallback & 0xff;
}

function randInt(maxExclusive: number): number {
  return Math.floor(Math.random() * maxExclusive);
}

function probeNoise(): number {
  let v = randInt(240);
  if (v > 109) {
    v += (v % 2) + 1;
  }
  return v & 0xff;
}

function maskPair(a: number, b: number, low = -1, high = -1): number[] {
  const noise = randInt(65535);
  const l = (low < 0 ? noise & 0xff : low) & 0xff;
  const h = (high < 0 ? (noise >>> 8) & 0xff : high) & 0xff;
  return [
    (l & 0xaa) | (a & 0x55),
    (l & 0x55) | (a & 0xaa),
    (h & 0xaa) | (b & 0x55),
    (h & 0x55) | (b & 0xaa),
  ];
}

function expandNoise(body: Uint8Array): number[] {
  const out: number[] = [];
  for (let off = 0; off < body.length; off += 3) {
    const rem = body.length - off;
    if (rem < 3) {
      out.push(body[off]);
      if (rem > 1 && body[off + 1] !== 0) {
        out.push(body[off + 1]);
      }
      continue;
    }
    const g0 = body[off];
    const g1 = body[off + 1];
    const g2 = body[off + 2];
    const noise = randInt(1000) & 0xff;
    out.push((noise & NOISE_MASKS[0]) | (g0 & DATA_MASKS[0]));
    out.push((noise & NOISE_MASKS[1]) | (g1 & DATA_MASKS[1]));
    out.push((noise & NOISE_MASKS[2]) | (g2 & DATA_MASKS[2]));
    out.push((g0 & NOISE_MASKS[0]) | (g1 & NOISE_MASKS[1]) | (g2 & NOISE_MASKS[2]));
  }
  return out;
}

export function buildDouyinAbogusFields(
  query: string,
  body: string,
  nowMs: number,
  userAgent = DOUYIN_WEB_UA,
  browserInfo = DEFAULT_BROWSER_INFO
): Map<number, number> {
  const qd = digestTwice(query);
  const bd = digestTwice(body);
  const uaSealed = rc4Variant(new Uint8Array([0, 1, 14]), jsBytes(userAgent.trim()));
  const ud = sm3(Buffer.from(customBase64(uaSealed, ALPHABET_S3), 'utf-8'));

  const infoBytes = jsBytes(browserInfo);
  const tailBytes = jsBytes(`${(nowMs + 3) & 0xff},`);

  const f = new Map<number, number>([
    [24, 41],
    [26, Math.floor((nowMs - FORTNIGHT_EPOCH) / FORTNIGHT_MS) & 0xff],
    [27, 6],
    [28, 3],
    [35, 1],
    [36, 0],
    [38, 0x21],
    [39, 0],
    [66, 3],
    [79, infoBytes.length & 0xff],
    [80, (infoBytes.length >>> 8) & 0xff],
    [84, tailBytes.length & 0xff],
    [85, (tailBytes.length >>> 8) & 0xff],
  ]);

  const setLE = (first: number, val: number, byteCount: number) => {
    let big = BigInt(Math.trunc(val));
    for (let i = 0; i < byteCount; i++) {
      f.set(first + i, Number(big & 0xffn));
      big >>= 8n;
    }
  };

  setLE(29, nowMs, 6);
  setLE(44, 14, 4);
  setLE(40, 0, 4);
  setLE(60, nowMs - 1, 6);
  setLE(67, PAGE_ID, 4);
  setLE(71, AID, 4);

  const chain = (
    d: Uint8Array,
    slots: readonly [number, number, number],
    i0: number,
    i1: number,
    canary: readonly [number, number, number]
  ) => {
    f.set(slots[0], d[i0]);
    f.set(slots[1], d[i1]);
    f.set(slots[2], canaryOf(d, canary[1], canary[0], canary[2]));
  };

  chain(qd, [48, 49, 51], 9, 18, [3, 11, 12]);
  chain(bd, [52, 53, 55], 10, 19, [4, 8, 9]);
  chain(ud, [56, 57, 59], 11, 21, [5, 12, 13]);

  return f;
}

export function signDouyinAbogus(
  query: string,
  body = '',
  userAgent = DOUYIN_WEB_UA,
  browserInfo = DEFAULT_BROWSER_INFO,
  nowMs = Date.now()
): string {
  const f = buildDouyinAbogusFields(query, body, nowMs, userAgent, browserInfo);

  const version = [
    ...maskPair(1, 0, -1, -1),
    ...maskPair(1, 0, probeNoise(), (randInt(255) & 0x4d) | 0xb2),
  ];

  let checksum = 0;
  for (const b of version) {
    checksum ^= b;
  }

  const plain: number[] = [];
  for (const n of FIELD_ORDER) {
    const val = (f.get(n) ?? 0) & 0xff;
    checksum ^= val;
    plain.push(val);
  }

  for (const b of jsBytes(browserInfo)) {
    plain.push(b);
  }
  for (const b of jsBytes(`${(nowMs + 3) & 0xff},`)) {
    plain.push(b);
  }
  plain.push(checksum & 0xff);

  // Header second byte 0..39 identifies Chrome
  const header = maskPair(3, 82, -1, randInt(40));
  const frame = expandNoise(Uint8Array.from(plain));
  const sealed = rc4Variant(
    new Uint8Array([PAYLOAD_KEY]),
    Uint8Array.from([...version, ...frame])
  );
  const combined = new Uint8Array(header.length + sealed.length);
  combined.set(header, 0);
  combined.set(sealed, header.length);
  return customBase64(combined, ALPHABET_S4);
}

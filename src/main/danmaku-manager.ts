import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { BrowserWindow, type Session } from 'electron';

const inflateAsync = promisify(zlib.inflate);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);
const gunzipAsync = promisify(zlib.gunzip);
import WebSocket from 'ws';
import type {
  DanmakuMessage,
  DanmakuStatusEvent,
  PlatformId,
  SendDanmakuResult,
} from '../shared/types';
import {
  getDirectDanmakuMaxLength,
  supportsDirectDanmaku,
  supportsDirectDanmakuSend,
} from '../shared/platforms';
import { recordDiagnostic } from './diagnostics';
import { DouyuDanmakuSender } from './douyu-danmaku-sender';
import { getNativeCore } from './native-core';
import { resolveDouyuRealRid } from './stream-extractor';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const BILI_WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
  28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
  54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const DOUYU_COLORS: Record<string, string> = {
  '1': '#ff4d4f',
  '2': '#38bdf8',
  '3': '#4ade80',
  '4': '#fb923c',
  '5': '#c084fc',
  '6': '#f472b6',
};

// Pre-allocated byte signatures to skip non-chat frames (gifts/likes/joins) before UTF-8/JSON/Protobuf decoding
const DOUYU_CHAT_SIG = Buffer.from('chatmsg/');
const BILI_DANMU_SIG = Buffer.from('"DANMU_MSG');
const BILI_SC_SIG = Buffer.from('"SUPER_CHAT_MESSAGE');
const DOUYIN_CHAT_SIG = Buffer.from('WebcastChatMessage');
const MAX_PER_SLOT_BATCH = 20;
const BILI_MAX_INFLATED_BYTES = 4 * 1024 * 1024;
const BILI_MAX_PACKET_DEPTH = 4;

function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 7000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ==================== Minimal Protobuf Wire Codec (Douyin) ====================
interface ProtoField {
  fieldNum: number;
  wireType: number;
  val?: bigint;
  buf?: Buffer;
}

function readVarint(buf: Buffer, offset: number): { val: bigint; next: number } {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return { val, next: pos };
}

function parseProtoFields(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (tagRes.next <= pos) break;
    pos = tagRes.next;
    const fieldNum = Number(tagRes.val >> 3n);
    const wireType = Number(tagRes.val & 7n);
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      if (v.next <= pos) break;
      pos = v.next;
      fields.push({ fieldNum, wireType, val: v.val });
    } else if (wireType === 1) {
      fields.push({ fieldNum, wireType, buf: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const l = readVarint(buf, pos);
      pos = l.next;
      const len = Number(l.val);
      if (len < 0 || pos + len > buf.length) break;
      fields.push({ fieldNum, wireType, buf: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      fields.push({ fieldNum, wireType, buf: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function encodeVarint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function encodeProtoBytes(fieldNum: number, bytes: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint((BigInt(fieldNum) << 3n) | 2n),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

function encodeProtoVarint(fieldNum: number, val: number | bigint): Buffer {
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 0n), encodeVarint(val)]);
}

// ==================== Minimal Tars Wire Codec (Huya) ====================
function tarsWriteHead(type: number, tag: number): Buffer {
  if (tag < 15) return Buffer.from([(tag << 4) | type]);
  return Buffer.from([(15 << 4) | type, tag]);
}

function tarsWriteInt(tag: number, val: number | bigint): Buffer {
  const n = BigInt(val);
  if (n === 0n) return tarsWriteHead(12, tag);
  if (n >= -128n && n <= 127n) {
    const b = Buffer.alloc(1);
    b.writeInt8(Number(n));
    return Buffer.concat([tarsWriteHead(0, tag), b]);
  }
  if (n >= -32768n && n <= 32767n) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(Number(n));
    return Buffer.concat([tarsWriteHead(1, tag), b]);
  }
  if (n >= -2147483648n && n <= 2147483647n) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Number(n));
    return Buffer.concat([tarsWriteHead(2, tag), b]);
  }
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(n);
  return Buffer.concat([tarsWriteHead(3, tag), b]);
}

function tarsWriteString(tag: number, s: string): Buffer {
  const buf = Buffer.from(s, 'utf-8');
  if (buf.length < 256) {
    return Buffer.concat([tarsWriteHead(6, tag), Buffer.from([buf.length]), buf]);
  }
  const l = Buffer.alloc(4);
  l.writeUInt32BE(buf.length);
  return Buffer.concat([tarsWriteHead(7, tag), l, buf]);
}

function tarsWriteBytes(tag: number, buf: Buffer): Buffer {
  return Buffer.concat([
    tarsWriteHead(13, tag),
    tarsWriteHead(0, 0),
    tarsWriteInt(0, buf.length),
    buf,
  ]);
}

function tarsWriteList(tag: number, items: Buffer[]): Buffer {
  return Buffer.concat([tarsWriteHead(9, tag), tarsWriteInt(0, items.length), ...items]);
}

function tarsReadFields(
  buf: Buffer,
  start = 0,
  end = buf.length
): Map<number, bigint | string | Buffer> {
  const map = new Map<number, bigint | string | Buffer>();
  let pos = start;

  const readHead = () => {
    if (pos >= end) return { type: 11, tag: 0 };
    const b = buf[pos++];
    const type = b & 0x0f;
    let tag = (b & 0xf0) >> 4;
    if (tag === 15) {
      if (pos >= end) return { type: 11, tag: 0 };
      tag = buf[pos++];
    }
    return { type, tag };
  };

  const readIntVal = (type: number): bigint => {
    if (type === 12) return 0n;
    if (type === 0) {
      if (pos + 1 > end) {
        pos = end;
        return 0n;
      }
      return BigInt(buf.readInt8(pos++));
    }
    if (type === 1) {
      if (pos + 2 > end) {
        pos = end;
        return 0n;
      }
      const v = BigInt(buf.readInt16BE(pos));
      pos += 2;
      return v;
    }
    if (type === 2) {
      if (pos + 4 > end) {
        pos = end;
        return 0n;
      }
      const v = BigInt(buf.readInt32BE(pos));
      pos += 4;
      return v;
    }
    if (type === 3) {
      if (pos + 8 > end) {
        pos = end;
        return 0n;
      }
      const v = buf.readBigInt64BE(pos);
      pos += 8;
      return v;
    }
    pos = end;
    return 0n;
  };

  const skipField = (type: number, depth = 0) => {
    if (pos >= end || depth > 16) {
      pos = end;
      return;
    }
    if (type === 12) return;
    if (type === 0) pos += 1;
    else if (type === 1) pos += 2;
    else if (type === 2 || type === 4) pos += 4;
    else if (type === 3 || type === 5) pos += 8;
    else if (type === 6) {
      if (pos >= end) {
        pos = end;
        return;
      }
      const l = buf[pos++];
      pos += l;
    } else if (type === 7) {
      if (pos + 4 > end) {
        pos = end;
        return;
      }
      const l = buf.readUInt32BE(pos);
      if (l > end - pos - 4) {
        pos = end;
        return;
      }
      pos += 4 + l;
    } else if (type === 8) {
      const cnt = Number(readIntVal(readHead().type));
      if (cnt < 0 || cnt > 2048) {
        pos = end;
        return;
      }
      for (let i = 0; i < cnt * 2 && pos < end; i++) skipField(readHead().type, depth + 1);
    } else if (type === 9) {
      const cnt = Number(readIntVal(readHead().type));
      if (cnt < 0 || cnt > 2048) {
        pos = end;
        return;
      }
      for (let i = 0; i < cnt && pos < end; i++) skipField(readHead().type, depth + 1);
    } else if (type === 10) {
      let guard = 0;
      while (pos < end && ++guard <= 2048) {
        const h = readHead();
        if (h.type === 11) break;
        skipField(h.type, depth + 1);
      }
    } else if (type === 13) {
      readHead();
      const cnt = Number(readIntVal(readHead().type));
      if (cnt < 0 || cnt > end - pos) {
        pos = end;
        return;
      }
      pos += cnt;
    } else {
      pos = end;
    }
  };

  let topGuard = 0;
  while (pos < end && ++topGuard <= 2048) {
    const { type, tag } = readHead();
    if (type === 11) break;
    if (type === 0 || type === 1 || type === 2 || type === 3 || type === 12) {
      map.set(tag, readIntVal(type));
    } else if (type === 6) {
      if (pos >= end) break;
      const l = buf[pos++];
      if (l < 0 || pos + l > end) break;
      map.set(tag, buf.subarray(pos, pos + l).toString('utf-8'));
      pos += l;
    } else if (type === 7) {
      if (pos + 4 > end) break;
      const l = buf.readUInt32BE(pos);
      pos += 4;
      if (l > end - pos) break;
      map.set(tag, buf.subarray(pos, pos + l).toString('utf-8'));
      pos += l;
    } else if (type === 13) {
      readHead();
      const l = Number(readIntVal(readHead().type));
      if (l < 0 || l > end - pos) break;
      map.set(tag, buf.subarray(pos, pos + l));
      pos += l;
    } else if (type === 10) {
      const subStart = pos;
      let depth = 1;
      let structGuard = 0;
      while (pos < end && depth > 0 && ++structGuard <= 2048) {
        const h = readHead();
        if (h.type === 10) depth++;
        else if (h.type === 11) depth--;
        else skipField(h.type, 1);
      }
      if (pos - 1 >= subStart && pos - 1 <= end) {
        map.set(tag, buf.subarray(subStart, pos - 1));
      }
    } else {
      skipField(type, 0);
    }
  }
  return map;
}

// ==================== Douyin Ephemeral Webmssdk Signer ====================
let cachedDouyinSdk: { ttwid: string; sdkCode: string; expiresAt: number } | null = null;
let signerWin: BrowserWindow | null = null;
let signerReadyPromise: Promise<BrowserWindow> | null = null;
let signerIdleTimer: NodeJS.Timeout | null = null;

function destroyDouyinSigner(): void {
  if (signerIdleTimer) {
    clearTimeout(signerIdleTimer);
    signerIdleTimer = null;
  }
  if (signerWin && !signerWin.isDestroyed()) {
    try {
      signerWin.destroy();
    } catch {
      // Ignore
    }
    signerWin = null;
  }
}

function touchDouyinSignerIdle(delayMs = 12_000): void {
  if (signerIdleTimer) clearTimeout(signerIdleTimer);
  signerIdleTimer = setTimeout(() => {
    destroyDouyinSigner();
  }, delayMs);
}

async function ensureDouyinSdkInfo(): Promise<{ ttwid: string; sdkCode: string }> {
  const now = Date.now();
  if (cachedDouyinSdk && now < cachedDouyinSdk.expiresAt) {
    return cachedDouyinSdk;
  }
  const homeResp = await fetchWithTimeout('https://live.douyin.com/', {
    headers: { 'User-Agent': DESKTOP_UA },
  });
  const setCookies = homeResp.headers.getSetCookie ? homeResp.headers.getSetCookie() : [];
  const ttwid =
    setCookies
      .map((c) => c.split(';')[0])
      .find((c) => c.startsWith('ttwid=')) || '';
  const html = await homeResp.text();
  const sdkMatch = html.match(/(?:https?:)?\/\/[^"'>\s]*webmssdk[^"'>\s]*\.js/);
  const sdkUrl = sdkMatch
    ? sdkMatch[0].startsWith('//')
      ? `https:${sdkMatch[0]}`
      : sdkMatch[0]
    : 'https://lf-c-flwb.bytetos.com/obj/rc-client-security/c-webmssdk/1.0.0.53/webmssdk.es5.js';

  const sdkCode = await fetchWithTimeout(sdkUrl, {
    headers: { 'User-Agent': DESKTOP_UA },
  }).then((r) => r.text());

  cachedDouyinSdk = { ttwid, sdkCode, expiresAt: now + 30 * 60 * 1000 };
  return cachedDouyinSdk;
}

async function getDouyinSignerWindow(sdkCode: string): Promise<BrowserWindow> {
  if (signerWin && !signerWin.isDestroyed()) {
    touchDouyinSignerIdle();
    return signerWin;
  }
  if (signerReadyPromise) return signerReadyPromise;

  signerReadyPromise = (async () => {
    const win = new BrowserWindow({
      width: 120,
      height: 120,
      show: false,
      webPreferences: {
        partition: 'douyin-signer',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        images: false,
        backgroundThrottling: true,
      },
    });
    win.webContents.setUserAgent(DESKTOP_UA);
    try {
      await win.loadURL('https://live.douyin.com/robots.txt');
      await win.webContents.executeJavaScript(`(() => { ${sdkCode}; return true; })()`);
    } catch {
      try {
        await win.loadURL('about:blank');
        await win.webContents.executeJavaScript(`(() => { ${sdkCode}; return true; })()`);
      } catch (err) {
        try {
          if (!win.isDestroyed()) win.destroy();
        } catch {
          // Ignore
        }
        throw err;
      }
    }
    win.on('closed', () => {
      if (signerWin === win) signerWin = null;
    });
    signerWin = win;
    touchDouyinSignerIdle();
    return win;
  })().finally(() => {
    signerReadyPromise = null;
  });

  return signerReadyPromise;
}

async function signDouyinWsStub(
  roomId: string,
  userUniqueId: string
): Promise<{ signature: string; ttwid: string }> {
  const { ttwid, sdkCode } = await ensureDouyinSdkInfo();
  const win = await getDouyinSignerWindow(sdkCode);
  touchDouyinSignerIdle();
  const rawParams =
    `live_id=1,aid=6383,version_code=180800,webcast_sdk_version=1.0.14-beta.0,` +
    `room_id=${roomId},sub_room_id=,sub_channel_id=,did_rule=3,user_unique_id=${userUniqueId},` +
    `device_platform=web,device_type=,ac=,identity=audience`;
  const stub = md5(rawParams);
  const sigObj = (await win.webContents.executeJavaScript(`(() => {
    const ac = window.byted_acrawler || window.BDMS;
    if (!ac || typeof ac.frontierSign !== 'function') return null;
    return ac.frontierSign({ "X-MS-STUB": ${JSON.stringify(stub)} });
  })()`)) as Record<string, string> | null;
  return { signature: sigObj?.['X-Bogus'] || '', ttwid };
}

// ==================== Bilibili WBI Cache ====================
let cachedBiliWbi: { imgKey: string; subKey: string; buvid3: string; expiresAt: number } | null =
  null;

async function getBiliWbiInfo(): Promise<{ imgKey: string; subKey: string; buvid3: string }> {
  const now = Date.now();
  if (cachedBiliWbi && now < cachedBiliWbi.expiresAt) return cachedBiliWbi;

  const [nav, spi] = await Promise.all([
    fetchWithTimeout('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'User-Agent': DESKTOP_UA },
    }).then((r) => r.json()) as Promise<{
      data?: { wbi_img?: { img_url?: string; sub_url?: string } };
    }>,
    fetchWithTimeout('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': DESKTOP_UA },
    }).then((r) => r.json()) as Promise<{ data?: { b_3?: string } }>,
  ]);

  const imgKey = (nav?.data?.wbi_img?.img_url || '').split('/').pop()?.split('.')[0] || '';
  const subKey = (nav?.data?.wbi_img?.sub_url || '').split('/').pop()?.split('.')[0] || '';
  const buvid3 = spi?.data?.b_3 || '';
  cachedBiliWbi = { imgKey, subKey, buvid3, expiresAt: now + 30 * 60 * 1000 };
  return cachedBiliWbi;
}

function wbiSignQuery(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string
): string {
  const raw = imgKey + subKey;
  const mixinKey = BILI_WBI_MIXIN.map((i) => raw[i] || '')
    .join('')
    .slice(0, 32);
  const wts = Math.floor(Date.now() / 1000);
  const all: Record<string, string | number> = { ...params, wts };
  const query = Object.keys(all)
    .sort()
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`
    )
    .join('&');
  return `${query}&w_rid=${md5(query + mixinKey)}`;
}

// ==================== Manager State ====================
export interface DanmakuLeaseDescriptor {
  leaseId: string;
  kind: 'desktop' | 'cast';
  slotIndex: number;
  receiverId?: string;
}

interface ActiveRoomDanmaku {
  roomKey: string;
  platform: PlatformId;
  roomId: string;
  token: number;
  ws: WebSocket | null;
  heartbeatTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  retries: number;
  stopped: boolean;
  lastState: DanmakuStatusEvent['state'];
  lastMessage?: string;
  leases: Map<string, DanmakuLeaseDescriptor>;
}

function buildDanmakuRoomKey(platform: PlatformId, roomId: string): string {
  return `${platform}:${roomId.trim().toLowerCase()}`;
}

export class DanmakuManager {
  private rooms = new Map<string, ActiveRoomDanmaku>();
  private douyuSender = new DouyuDanmakuSender();
  private localAuthorUids: Partial<Record<PlatformId, string>> = {};
  private leaseToRoomKey = new Map<string, string>();
  private biliRealRidCache = new Map<string, number>();
  private seq = 0;
  private msgSeq = 0;
  private pendingByLease = new Map<
    string,
    { lease: DanmakuLeaseDescriptor; roomKey: string; messages: DanmakuMessage[] }
  >();
  private flushTimer: NodeJS.Timeout | null = null;
  private rendererHidden = false;
  private emitBatch: (batch: DanmakuMessage[]) => void;
  private emitStatus?: (ev: DanmakuStatusEvent) => void;
  private emitCastBatch?: (receiverId: string, roomKey: string, batch: DanmakuMessage[]) => void;
  private emitCastStatus?: (receiverId: string, ev: DanmakuStatusEvent) => void;
  private getSession?: () => Session;

  constructor(
    emitBatchOrOpts:
      | ((batch: DanmakuMessage[]) => void)
      | {
          emitBatch: (batch: DanmakuMessage[]) => void;
          emitStatus?: (ev: DanmakuStatusEvent) => void;
          emitCastBatch?: (receiverId: string, roomKey: string, batch: DanmakuMessage[]) => void;
          emitCastStatus?: (receiverId: string, ev: DanmakuStatusEvent) => void;
          getSession?: () => Session;
        },
    options?: {
      emitStatus?: (ev: DanmakuStatusEvent) => void;
      emitCastBatch?: (receiverId: string, roomKey: string, batch: DanmakuMessage[]) => void;
      emitCastStatus?: (receiverId: string, ev: DanmakuStatusEvent) => void;
      getSession?: () => Session;
    }
  ) {
    if (typeof emitBatchOrOpts === 'function') {
      this.emitBatch = emitBatchOrOpts;
      this.emitStatus = options?.emitStatus;
      this.emitCastBatch = options?.emitCastBatch;
      this.emitCastStatus = options?.emitCastStatus;
      this.getSession = options?.getSession;
    } else {
      this.emitBatch = emitBatchOrOpts.emitBatch;
      this.emitStatus = emitBatchOrOpts.emitStatus;
      this.emitCastBatch = emitBatchOrOpts.emitCastBatch;
      this.emitCastStatus = emitBatchOrOpts.emitCastStatus;
      this.getSession = emitBatchOrOpts.getSession;
    }
  }

  public setCastCallbacks(callbacks: {
    emitCastBatch?: (receiverId: string, roomKey: string, batch: DanmakuMessage[]) => void;
    emitCastStatus?: (receiverId: string, ev: DanmakuStatusEvent) => void;
  }): void {
    this.emitCastBatch = callbacks.emitCastBatch;
    this.emitCastStatus = callbacks.emitCastStatus;
  }

  public setLocalAuthorUid(platform: 'douyu' | 'bilibili', uid?: string): void {
    this.localAuthorUids[platform] = uid && /^[1-9]\d{0,19}$/.test(uid) ? uid : undefined;
  }

  public setRendererHidden(hidden: boolean): void {
    const next = Boolean(hidden);
    if (this.rendererHidden === next) return;
    this.rendererHidden = next;
    if (next) {
      for (const [leaseId, bucket] of Array.from(this.pendingByLease.entries())) {
        if (bucket.lease.kind === 'desktop') {
          this.pendingByLease.delete(leaseId);
        }
      }
      if (this.pendingByLease.size === 0 && this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
    }
  }

  private isRoomActive(entry: ActiveRoomDanmaku, ws?: WebSocket): boolean {
    return (
      !entry.stopped &&
      (!ws || entry.ws === ws) &&
      this.rooms.get(entry.roomKey)?.token === entry.token
    );
  }

  private shouldDecodeRoom(entry: ActiveRoomDanmaku): boolean {
    for (const lease of entry.leases.values()) {
      if (lease.kind === 'cast') return true;
      if (lease.kind === 'desktop' && !this.rendererHidden) return true;
    }
    return false;
  }

  private notifyLeaseStatus(
    lease: DanmakuLeaseDescriptor,
    state: DanmakuStatusEvent['state'],
    platform?: PlatformId,
    message?: string
  ): void {
    const ev: DanmakuStatusEvent = {
      slotIndex: lease.slotIndex,
      state,
      platform,
      message,
    };
    if (lease.kind === 'desktop') {
      this.emitStatus?.(ev);
    } else if (lease.receiverId) {
      this.emitCastStatus?.(lease.receiverId, ev);
    }
  }

  private notifyRoomStatus(
    entry: ActiveRoomDanmaku,
    state: DanmakuStatusEvent['state'],
    message?: string
  ): void {
    entry.lastState = state;
    entry.lastMessage = message;
    for (const lease of entry.leases.values()) {
      this.notifyLeaseStatus(lease, state, entry.platform, message);
    }
  }

  private enqueueRoom(
    entry: ActiveRoomDanmaku,
    user: string,
    text: string,
    color?: string,
    authorUid?: unknown
  ): void {
    if (!this.shouldDecodeRoom(entry)) return;
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const cleanUser = user.trim();
    const cleanText = clean.slice(0, 80);
    const localUid = this.localAuthorUids[entry.platform];
    const isSelf = localUid !== undefined && (
      authorUid === localUid ||
      (typeof authorUid === 'number' && Number.isSafeInteger(authorUid) && String(authorUid) === localUid)
    );
    const ts = Date.now();
    this.msgSeq += 1;
    const seqId = this.msgSeq;
    let queuedAny = false;

    for (const lease of entry.leases.values()) {
      if (lease.kind === 'desktop' && this.rendererHidden) continue;
      let bucket = this.pendingByLease.get(lease.leaseId);
      if (!bucket) {
        bucket = { lease, roomKey: entry.roomKey, messages: [] };
        this.pendingByLease.set(lease.leaseId, bucket);
      }
      if (bucket.messages.length >= MAX_PER_SLOT_BATCH) {
        bucket.messages.splice(0, bucket.messages.length - MAX_PER_SLOT_BATCH + 1);
      }
      bucket.messages.push({
        id: `dm-${lease.slotIndex}-${seqId}`,
        slotIndex: lease.slotIndex,
        platform: entry.platform,
        user: cleanUser,
        text: cleanText,
        color,
        ...(isSelf && lease.kind === 'desktop' ? { isSelf: true } : {}),
        ts,
      });
      queuedAny = true;
    }

    if (queuedAny && !this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (this.pendingByLease.size === 0) return;

        const desktopBatch: DanmakuMessage[] = [];
        const castByReceiverRoom = new Map<
          string,
          { receiverId: string; roomKey: string; messages: DanmakuMessage[] }
        >();

        for (const { lease, roomKey, messages } of this.pendingByLease.values()) {
          if (messages.length === 0) continue;
          if (lease.kind === 'desktop') {
            if (!this.rendererHidden) {
              desktopBatch.push(...messages);
            }
          } else if (lease.receiverId) {
            const key = `${lease.receiverId}|${roomKey}`;
            let group = castByReceiverRoom.get(key);
            if (!group) {
              group = { receiverId: lease.receiverId, roomKey, messages: [] };
              castByReceiverRoom.set(key, group);
            }
            group.messages.push(...messages);
          }
        }
        this.pendingByLease.clear();

        if (desktopBatch.length > 0) {
          this.emitBatch(desktopBatch);
        }
        if (this.emitCastBatch) {
          for (const { receiverId, roomKey, messages } of castByReceiverRoom.values()) {
            if (messages.length > 0) {
              this.emitCastBatch(receiverId, roomKey, messages);
            }
          }
        }
      }, 120);
    }
  }

  private safeTerminateWs(ws: WebSocket | null): void {
    if (!ws) return;
    try {
      ws.removeAllListeners();
      // Keep a no-op error listener: ws.terminate() on a CONNECTING socket asynchronously emits 'error'
      ws.on('error', () => {});
      ws.terminate();
    } catch {
      // Ignore
    }
  }

  private safeSendWs(ws: WebSocket, payload: Buffer): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(payload);
    } catch {
      // Ignore send errors on closing/broken sockets
    }
  }

  private destroyRoomEntry(entry: ActiveRoomDanmaku): void {
    entry.stopped = true;
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    this.safeTerminateWs(entry.ws);
    entry.ws = null;
    if (this.rooms.get(entry.roomKey) === entry) {
      this.rooms.delete(entry.roomKey);
    }
    const hasDouyin = Array.from(this.rooms.values()).some((r) => r.platform === 'douyin');
    if (!hasDouyin && signerWin && !signerWin.isDestroyed()) {
      touchDouyinSignerIdle(3_000);
    }
  }

  public releaseLease(leaseId: string): void {
    const cleanId = leaseId.trim();
    const roomKey = this.leaseToRoomKey.get(cleanId);
    this.leaseToRoomKey.delete(cleanId);
    this.pendingByLease.delete(cleanId);
    if (!roomKey) return;

    const room = this.rooms.get(roomKey);
    if (!room) return;
    const lease = room.leases.get(cleanId);
    room.leases.delete(cleanId);
    if (lease) {
      this.notifyLeaseStatus(lease, 'disconnected', room.platform);
    }
    if (room.leases.size === 0) {
      this.destroyRoomEntry(room);
    }
  }

  public releaseReceiverLeases(receiverId: string): void {
    for (const room of Array.from(this.rooms.values())) {
      for (const lease of Array.from(room.leases.values())) {
        if (lease.kind === 'cast' && lease.receiverId === receiverId) {
          this.releaseLease(lease.leaseId);
        }
      }
    }
  }

  public releaseDesktopLeases(): void {
    for (const room of Array.from(this.rooms.values())) {
      for (const lease of Array.from(room.leases.values())) {
        if (lease.kind === 'desktop') {
          this.releaseLease(lease.leaseId);
        }
      }
    }
  }

  public async acquireLease(
    lease: DanmakuLeaseDescriptor,
    platform: PlatformId,
    roomId: string,
    forceReconnect = false
  ): Promise<{ ok: boolean; error?: string }> {
    const targetRoomKey = buildDanmakuRoomKey(platform, roomId);
    const prevRoomKey = this.leaseToRoomKey.get(lease.leaseId);

    if (prevRoomKey && prevRoomKey !== targetRoomKey) {
      this.releaseLease(lease.leaseId);
    }

    if (!supportsDirectDanmaku(platform)) {
      this.releaseLease(lease.leaseId);
      this.notifyLeaseStatus(
        lease,
        'disconnected',
        platform,
        '小红书暂不支持直连弹幕，切网页模式可看/发评论'
      );
      return { ok: true };
    }

    const existingRoom = this.rooms.get(targetRoomKey);
    if (existingRoom && !existingRoom.stopped && !forceReconnect) {
      existingRoom.leases.set(lease.leaseId, lease);
      this.leaseToRoomKey.set(lease.leaseId, targetRoomKey);
      this.notifyLeaseStatus(
        lease,
        existingRoom.lastState,
        existingRoom.platform,
        existingRoom.lastMessage
      );
      return { ok: true };
    }

    const carriedLeases = new Map<string, DanmakuLeaseDescriptor>();
    if (existingRoom) {
      for (const [id, l] of existingRoom.leases.entries()) {
        carriedLeases.set(id, l);
      }
      this.destroyRoomEntry(existingRoom);
    }
    carriedLeases.set(lease.leaseId, lease);

    const token = ++this.seq;
    const entry: ActiveRoomDanmaku = {
      roomKey: targetRoomKey,
      platform,
      roomId,
      token,
      ws: null,
      heartbeatTimer: null,
      reconnectTimer: null,
      retries: 0,
      stopped: false,
      lastState: 'connecting',
      lastMessage: '正在连接弹幕...',
      leases: carriedLeases,
    };
    this.rooms.set(targetRoomKey, entry);
    for (const id of carriedLeases.keys()) {
      this.leaseToRoomKey.set(id, targetRoomKey);
    }
    this.notifyRoomStatus(entry, 'connecting', '正在连接弹幕...');

    try {
      await this.connectEntry(entry);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '弹幕连接失败';
      recordDiagnostic('warn', 'danmaku', `[${platform}#${roomId}] ${msg}`);
      this.notifyRoomStatus(entry, 'error', msg);
      this.scheduleReconnect(entry);
      return { ok: false, error: msg };
    }
  }

  public stopSlot(slotIndex: number): void {
    this.releaseLease(`desktop:slot-${slotIndex}`);
  }

  public stopAll(): void {
    for (const entry of Array.from(this.rooms.values())) {
      for (const lease of entry.leases.values()) {
        this.notifyLeaseStatus(lease, 'disconnected', entry.platform);
      }
      this.destroyRoomEntry(entry);
    }
    this.rooms.clear();
    this.leaseToRoomKey.clear();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingByLease.clear();
    this.douyuSender.dispose();
    destroyDouyinSigner();
  }

  public async startSlot(
    slotIndex: number,
    platform: PlatformId,
    roomId: string,
    forceReconnect = false
  ): Promise<{ ok: boolean; error?: string }> {
    return this.acquireLease(
      {
        leaseId: `desktop:slot-${slotIndex}`,
        kind: 'desktop',
        slotIndex,
      },
      platform,
      roomId,
      forceReconnect
    );
  }

  private scheduleReconnect(entry: ActiveRoomDanmaku): void {
    if (!this.isRoomActive(entry) || entry.leases.size === 0) return;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.retries >= 20) {
      recordDiagnostic(
        'error',
        'danmaku',
        `[${entry.platform}#${entry.roomId}] 弹幕重连达上限，已停止`
      );
      this.notifyRoomStatus(entry, 'error', '弹幕多次重连失败，点击重试');
      return;
    }
    entry.retries += 1;
    const delay = Math.min(30_000, Math.round(3000 * Math.pow(1.6, Math.min(entry.retries - 1, 5))));
    this.notifyRoomStatus(entry, 'reconnecting', `弹幕重连中 (${entry.retries})...`);
    entry.reconnectTimer = setTimeout(() => {
      if (!this.isRoomActive(entry) || entry.leases.size === 0) return;
      void this.connectEntry(entry).catch((err) => {
        const msg = err instanceof Error ? err.message : '重连异常';
        recordDiagnostic(
          'warn',
          'danmaku',
          `[${entry.platform}#${entry.roomId}] 弹幕重连失败：${msg}`
        );
        this.scheduleReconnect(entry);
      });
    }, delay);
  }

  private async connectEntry(entry: ActiveRoomDanmaku): Promise<void> {
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    this.safeTerminateWs(entry.ws);
    entry.ws = null;

    switch (entry.platform) {
      case 'douyu':
        await this.connectDouyu(entry);
        break;
      case 'bilibili':
        await this.connectBilibili(entry);
        break;
      case 'huya':
        await this.connectHuya(entry);
        break;
      case 'douyin':
        await this.connectDouyin(entry);
        break;
      case 'xiaohongshu':
        return;
    }
  }

  // ---------------- 1. Douyu STT ----------------
  private async connectDouyu(entry: ActiveRoomDanmaku): Promise<void> {
    const resolved = await resolveDouyuRealRid(entry.roomId);
    const rid = resolved.rid || entry.roomId;
    if (entry.stopped) return;

    const native = getNativeCore();
    const nativeHasAuthorUid = native?.getCoreInfo().capabilities.includes('danmaku-author-uid');
    const pack = (str: string) => {
      if (native) return native.encodeDouyuStt(str);
      const body = Buffer.from(`${str}\0`, 'utf-8');
      const head = Buffer.alloc(12);
      head.writeUInt32LE(body.length + 8, 0);
      head.writeUInt32LE(body.length + 8, 4);
      head.writeUInt16LE(689, 8);
      return Buffer.concat([head, body]);
    };

    const ws = new WebSocket('wss://danmuproxy.douyu.com:8506/');
    entry.ws = ws;

    ws.on('open', () => {
      if (!this.isRoomActive(entry, ws)) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[douyu#${rid}] 弹幕已连接${native ? ' · Rust Core' : ''}`
      );
      this.safeSendWs(ws, pack(`type@=loginreq/roomid@=${rid}/`));
      this.safeSendWs(ws, pack(`type@=joingroup/rid@=${rid}/gid@=-9999/`));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        this.safeSendWs(ws, pack('type@=mrkl/'));
      }, 45000);
    });

    ws.on('message', (data) => {
      if (!this.isRoomActive(entry, ws) || !this.shouldDecodeRoom(entry)) {
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (native && (nativeHasAuthorUid || !this.localAuthorUids.douyu)) {
        const items = native.decodeDouyuFrame(buf);
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          this.enqueueRoom(entry, it.user, it.text, it.color, it.uid);
        }
        return;
      }
      let off = 0;
      while (off + 12 <= buf.length) {
        const len = buf.readUInt32LE(off);
        if (len < 8 || off + 4 + len > buf.length) break;
        const rawSlice = buf.subarray(off + 12, off + 4 + len - 1);
        off += 4 + len;
        if (!rawSlice.includes(DOUYU_CHAT_SIG)) continue;
        const txt = rawSlice.toString('utf-8');
        if (txt.includes('type@=chatmsg/') || txt.includes('type@=comm_chatmsg/')) {
          const isSc = txt.includes('type@=comm_chatmsg/');
          const nick = (txt.match(/\/nn@=([^/]*)/)?.[1] || '')
            .replace(/@S/g, '/')
            .replace(/@A/g, '@');
          const content = (
            txt.match(/\/txt@=([^/]*)/)?.[1] ||
            txt.match(/\/content@=([^/]*)/)?.[1] ||
            ''
          )
            .replace(/@S/g, '/')
            .replace(/@A/g, '@');
          const colCode = txt.match(/\/col@=([^/]*)/)?.[1] || '';
          const uid = txt.match(/(?:^|\/)uid@=(\d+)\//)?.[1];
          if (content) {
            this.enqueueRoom(
              entry,
              nick,
              isSc ? `[SC] ${content}` : content,
              isSc ? '#fbbf24' : DOUYU_COLORS[colCode],
              uid
            );
          }
        }
      }
    });

    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ---------------- 2. Bilibili WBI + Brotli/Zlib ----------------
  private async connectBilibili(entry: ActiveRoomDanmaku): Promise<void> {
    let authCookieHeader = '';
    let authUid = 0;
    let authBuvid3 = '';
    if (this.getSession) {
      try {
        const cookies = await this.getSession().cookies.get({ domain: 'bilibili.com' });
        const allow = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'buvid4', 'b_nut', 'LIVE_BUVID']);
        const dedup = new Map<string, string>();
        for (const c of cookies) {
          if (!allow.has(c.name) || !c.value) continue;
          if (!dedup.has(c.name) || (c.domain || '').startsWith('.')) {
            dedup.set(c.name, c.value);
          }
        }
        if (dedup.size > 0) {
          authCookieHeader = Array.from(dedup.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
        }
        const uidVal = dedup.get('DedeUserID');
        if (uidVal && /^\d+$/.test(uidVal)) authUid = Number(uidVal);
        authBuvid3 = dedup.get('buvid3') || '';
      } catch {
        // Fallback to anonymous WBI
      }
    }

    const liveSession = this.getSession?.();
    const biliFetchJson = async (url: string, headers: Record<string, string>) => {
      if (liveSession) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6500);
        try {
          const resp = await liveSession.fetch(url, {
            credentials: 'include',
            signal: controller.signal,
          });
          return await resp.json();
        } catch {
          // Fall back to direct fetch with explicit cookie header
        } finally {
          clearTimeout(timer);
        }
      }
      const resp = await fetchWithTimeout(url, { headers });
      return resp.json();
    };

    const [wbi, roomInfo] = await Promise.all([
      getBiliWbiInfo(),
      biliFetchJson(
        `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(entry.roomId)}`,
        {
          'User-Agent': DESKTOP_UA,
          Referer: `https://live.bilibili.com/${entry.roomId}`,
          Origin: 'https://live.bilibili.com',
          ...(authCookieHeader ? { Cookie: authCookieHeader } : {}),
        }
      ).catch(() => null) as Promise<{ data?: { room_id?: number } } | null>,
    ]);
    if (entry.stopped) return;

    const effectiveBuvid3 = authBuvid3 || wbi.buvid3;
    const cookieForDanmu = authCookieHeader
      ? authBuvid3
        ? authCookieHeader
        : effectiveBuvid3
          ? `${authCookieHeader}; buvid3=${effectiveBuvid3}`
          : authCookieHeader
      : effectiveBuvid3
        ? `buvid3=${effectiveBuvid3}`
        : '';

    const realRid = Number(roomInfo?.data?.room_id || entry.roomId);
    if (Number.isFinite(realRid) && realRid > 0) {
      this.biliRealRidCache.set(entry.roomId, realRid);
    }
    const native = getNativeCore();
    const nativeHasAuthorUid = native?.getCoreInfo().capabilities.includes('danmaku-author-uid');
    const qs = native
      ? native.signBilibiliWbi(
          { id: String(realRid), type: '0' },
          wbi.imgKey,
          wbi.subKey,
          Math.floor(Date.now() / 1000)
        )
      : wbiSignQuery({ id: realRid, type: 0 }, wbi.imgKey, wbi.subKey);
    const dmInfo = (await biliFetchJson(
      `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${qs}`,
      {
        'User-Agent': DESKTOP_UA,
        Referer: `https://live.bilibili.com/${realRid}`,
        Origin: 'https://live.bilibili.com',
        ...(cookieForDanmu ? { Cookie: cookieForDanmu } : {}),
      }
    )) as {
      data?: { token?: string; host_list?: Array<{ host: string; wss_port: number }> };
    };
    if (entry.stopped) return;

    const hostObj = dmInfo?.data?.host_list?.[0];
    const wsUrl = hostObj
      ? `wss://${hostObj.host}:${hostObj.wss_port}/sub`
      : 'wss://broadcastlv.chat.bilibili.com:443/sub';
    const token = dmInfo?.data?.token || '';

    const pack = (op: number, body: Buffer) => {
      if (native) return native.encodeBilibiliPacket(op, body);
      const head = Buffer.alloc(16);
      head.writeUInt32BE(16 + body.length, 0);
      head.writeUInt16BE(16, 4);
      head.writeUInt16BE(1, 6);
      head.writeUInt32BE(op, 8);
      head.writeUInt32BE(1, 12);
      return Buffer.concat([head, body]);
    };

    const isEntryActive = () => this.isRoomActive(entry, ws);

    const unpack = async (
      buf: Buffer,
      depth = 0,
      budget = { remaining: BILI_MAX_INFLATED_BYTES }
    ): Promise<void> => {
      let off = 0;
      while (off + 16 <= buf.length) {
        if (!isEntryActive()) return;
        const plen = buf.readUInt32BE(off);
        const hlen = buf.readUInt16BE(off + 4);
        const ver = buf.readUInt16BE(off + 6);
        const op = buf.readUInt32BE(off + 8);
        if (plen < 16 || hlen < 16 || plen < hlen || off + plen > buf.length) break;
        const body = buf.subarray(off + hlen, off + plen);
        off += plen;
        if (op !== 5) continue;
        if (ver === 2 || ver === 3) {
          if (depth >= BILI_MAX_PACKET_DEPTH || budget.remaining <= 0) continue;
          try {
            const decompress = ver === 2 ? inflateAsync : brotliDecompressAsync;
            const decompressed = await decompress(body, { maxOutputLength: budget.remaining });
            budget.remaining -= decompressed.length;
            if (isEntryActive()) await unpack(decompressed, depth + 1, budget);
          } catch {
            // 忽略无效或超出解压预算的数据包。
          }
          continue;
        }
        if (!body.includes(BILI_DANMU_SIG) && !body.includes(BILI_SC_SIG)) continue;
        try {
          const j = JSON.parse(body.toString('utf-8')) as {
            cmd?: string;
            info?: unknown[];
            data?: {
              message?: string;
              price?: number;
              uid?: string | number;
              user_info?: { uname?: string };
            };
          };
          const cmd = String(j.cmd || '');
          if (cmd.startsWith('DANMU_MSG') && Array.isArray(j.info)) {
            const text = String(j.info[1] || '');
            const userArr = Array.isArray(j.info[2]) ? j.info[2] : [];
            const metaArr = Array.isArray(j.info[0]) ? j.info[0] : [];
            const nick = String(userArr[1] || '');
            const decColor = Number(metaArr[3] || 0);
            const hexColor =
              decColor && decColor !== 16777215
                ? `#${decColor.toString(16).padStart(6, '0')}`
                : undefined;
            this.enqueueRoom(entry, nick, text, hexColor, userArr[0]);
          } else if (cmd.startsWith('SUPER_CHAT_MESSAGE') && j.data?.message) {
            const nick = String(j.data.user_info?.uname || '');
            const priceTag = j.data.price ? `¥${j.data.price} ` : '';
            this.enqueueRoom(entry, nick, `[SC ${priceTag}] ${j.data.message}`, '#fbbf24', j.data.uid);
          }
        } catch {
          // 忽略无法解析的 JSON 数据。
        }
      }
    };

    const ws = new WebSocket(wsUrl, {
      headers: { 'User-Agent': DESKTOP_UA, Origin: 'https://live.bilibili.com' },
    });
    entry.ws = ws;

    ws.on('open', () => {
      if (!isEntryActive()) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[bilibili#${realRid}] 弹幕已连接（${authUid ? `UID ${authUid}` : '游客模式'}${native ? ' · Rust Core' : ''}）`
      );
      const auth = Buffer.from(
        JSON.stringify({
          uid: authUid,
          roomid: realRid,
          protover: 3,
          buvid: effectiveBuvid3,
          platform: 'web',
          type: 2,
          key: token,
        })
      );
      this.safeSendWs(ws, pack(7, auth));
      this.safeSendWs(ws, pack(2, Buffer.alloc(0)));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        this.safeSendWs(ws, pack(2, Buffer.alloc(0)));
      }, 30000);
    });

    ws.on('message', (data) => {
      if (!isEntryActive() || !this.shouldDecodeRoom(entry)) return;
      const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (native && (nativeHasAuthorUid || !this.localAuthorUids.bilibili)) {
        const items = native.decodeBilibiliPacket(rawBuf);
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          this.enqueueRoom(entry, it.user, it.text, it.color, it.uid);
        }
        return;
      }
      void unpack(rawBuf);
    });
    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ---------------- 3. Huya Tars WS ----------------
  private async connectHuya(entry: ActiveRoomDanmaku): Promise<void> {
    let numericRid = entry.roomId;
    if (!/^\d+$/.test(numericRid)) {
      const html = await fetchWithTimeout(
        `https://m.huya.com/${encodeURIComponent(numericRid)}`,
        { headers: { 'User-Agent': MOBILE_UA, Referer: 'https://m.huya.com/' } }
      ).then((r) => r.text());
      const m = html.match(/"lProfileRoom"\s*:\s*(\d+)/) || html.match(/"lp"\s*:\s*(\d+)/);
      if (m?.[1]) numericRid = m[1];
    }
    const profile = (await fetchWithTimeout(
      `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(numericRid)}`,
      { headers: { 'User-Agent': MOBILE_UA, Referer: 'https://m.huya.com/' } }
    ).then((r) => r.json())) as {
      data?: { liveData?: { uid?: number | string }; profileInfo?: { uid?: number | string } };
    };
    if (entry.stopped) return;

    const ayyuid = profile?.data?.liveData?.uid || profile?.data?.profileInfo?.uid;
    if (!ayyuid) {
      throw new Error('未获取到虎牙主播 UID');
    }

    const native = getNativeCore();
    const ws = new WebSocket('wss://cdnws.api.huya.com/');
    entry.ws = ws;

    ws.on('open', () => {
      if (!this.isRoomActive(entry, ws)) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[huya#${numericRid}] 弹幕已连接${native ? ' · Rust Core' : ''}`
      );
      if (native) {
        this.safeSendWs(ws, native.encodeHuyaJoin(String(ayyuid)));
        const hbPayload = native.encodeHuyaHb();
        if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = setInterval(() => {
          this.safeSendWs(ws, hbPayload);
        }, 55000);
        return;
      }
      const groupReq = Buffer.concat([
        tarsWriteList(0, [tarsWriteString(0, `live:${ayyuid}`), tarsWriteString(0, `chat:${ayyuid}`)]),
        tarsWriteString(1, ''),
      ]);
      this.safeSendWs(ws, Buffer.concat([tarsWriteInt(0, 16), tarsWriteBytes(1, groupReq)]));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        this.safeSendWs(ws, Buffer.concat([tarsWriteInt(0, 1), tarsWriteBytes(1, Buffer.alloc(0))]));
      }, 55000);
    });

    ws.on('message', (data) => {
      if (!this.isRoomActive(entry, ws) || !this.shouldDecodeRoom(entry)) {
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (native) {
        const items = native.decodeHuyaFrame(buf);
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          this.enqueueRoom(entry, it.user, it.text, it.color);
        }
        return;
      }
      void (async () => {
        try {
          const cf = tarsReadFields(buf);
          const cmdType = Number(cf.get(0) ?? -1);
          const vData = cf.get(1);
          if ((cmdType === 7 || cmdType === 22) && Buffer.isBuffer(vData)) {
            const pf = tarsReadFields(vData);
            const uri = Number(pf.get(1) ?? 0);
            let payload = pf.get(2);
            const protocolType = Number(pf.get(4) ?? 0);
            if (uri === 1400 && Buffer.isBuffer(payload)) {
              if (protocolType === 1) {
                try {
                  payload = await inflateAsync(payload);
                } catch {
                  // Ignore
                }
                if (!this.isRoomActive(entry, ws)) {
                  return;
                }
              }
              const notice = tarsReadFields(payload);
              const userBuf = notice.get(0);
              const content = notice.get(3);
              const formatBuf = notice.get(6);
              let nick = '';
              if (Buffer.isBuffer(userBuf)) {
                try {
                  nick = String(tarsReadFields(userBuf).get(2) || '');
                } catch {
                  nick = '';
                }
              }
              let color: string | undefined;
              if (Buffer.isBuffer(formatBuf)) {
                try {
                  const fontColor = Number(tarsReadFields(formatBuf).get(0) ?? -1);
                  if (fontColor > 0 && fontColor !== 16777215) {
                    color = `#${fontColor.toString(16).padStart(6, '0')}`;
                  }
                } catch {
                  color = undefined;
                }
              }
              if (typeof content === 'string' && content && nick !== '系统消息') {
                this.enqueueRoom(entry, nick, content, color);
              }
            }
          }
        } catch {
          // Ignore malformed Tars frame
        }
      })();
    });

    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ---------------- 4. Douyin Signed Protobuf WS ----------------
  private async connectDouyin(entry: ActiveRoomDanmaku): Promise<void> {
    const { ttwid } = await ensureDouyinSdkInfo();
    const ck = ttwid
      ? `${ttwid}; __ac_nonce=0123407cc00a9e438deb4`
      : '__ac_nonce=0123407cc00a9e438deb4';

    const enterUrl =
      'https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1' +
      '&device_platform=web&language=zh-CN&enter_from=web_live&cookie_enabled=true' +
      '&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32' +
      `&browser_name=Edge&browser_version=136.0.0.0&web_rid=${encodeURIComponent(entry.roomId)}`;

    const enterText = await fetchWithTimeout(enterUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Referer: `https://live.douyin.com/${entry.roomId}`,
        Cookie: ck,
      },
    }).then((r) => r.text());
    if (entry.stopped) return;
    if (!enterText) throw new Error('抖音弹幕房间信息为空');

    const enterJson = JSON.parse(enterText) as {
      data?: { data?: Array<{ id_str?: string; status?: number }> };
    };
    const room = enterJson?.data?.data?.[0];
    if (!room?.id_str || room.status !== 2) {
      throw new Error('抖音直播间未开播或房间号无效');
    }

    const realRoomId = room.id_str;
    const userUniqueId = String(7319000000000000000n + BigInt(Math.floor(Math.random() * 999999999)));
    const { signature, ttwid: signedTtwid } = await signDouyinWsStub(realRoomId, userUniqueId);
    if (entry.stopped) return;
    if (!signature) throw new Error('抖音弹幕签名生成失败');

    const now = Date.now();
    const wssUrl =
      `wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?app_name=douyin_web&version_code=180800` +
      `&webcast_sdk_version=1.0.14-beta.0&update_version_code=1.0.14-beta.0&compress=gzip&device_platform=web` +
      `&cookie_enabled=true&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32` +
      `&browser_name=Mozilla&browser_version=5.0&browser_online=true&tz_name=Asia/Shanghai` +
      `&cursor=t-${now}_r-1_d-1_u-1_fh-7392091211001140287` +
      `&internal_ext=internal_src:dim|wss_push_room_id:${realRoomId}|wss_push_did:${userUniqueId}|first_req_ms:${now}|fetch_time:${now}|seq:1|wss_info:0-${now}-0-0` +
      `&host=https://live.douyin.com&aid=6383&live_id=1&did_rule=3&endpoint=live_pc&support_wrds=1` +
      `&user_unique_id=${userUniqueId}&im_path=/webcast/im/fetch/&identity=audience&need_persist_msg_count=4` +
      `&insert_task_id=&live_reason=&room_id=${realRoomId}&heartbeatDuration=0&signature=${encodeURIComponent(signature)}`;

    const native = getNativeCore();
    const ws = new WebSocket(wssUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Cookie: signedTtwid || ttwid,
        Origin: 'https://live.douyin.com',
      },
    });
    entry.ws = ws;

    ws.on('open', () => {
      if (!this.isRoomActive(entry, ws)) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[douyin#${entry.roomId}] 弹幕已连接${native ? ' · Rust Core' : ''}`
      );
      const hbFrame = native ? native.encodeDouyinHb() : encodeProtoBytes(7, Buffer.from('hb'));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(hbFrame);
          } catch {
            // Ignore
          }
        }
      }, 10000);
    });

    ws.on('message', (data) => {
      if (!this.isRoomActive(entry, ws)) {
        return;
      }
      const decodeMsgs = this.shouldDecodeRoom(entry);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (native) {
        const res = native.decodeDouyinFrame(buf, decodeMsgs);
        if (res.ackFrame && ws.readyState === WebSocket.OPEN) {
          this.safeSendWs(ws, res.ackFrame);
        }
        if (decodeMsgs) {
          for (let i = 0; i < res.messages.length; i++) {
            const it = res.messages[i];
            this.enqueueRoom(entry, it.user, it.text, it.color);
          }
        }
        return;
      }
      void (async () => {
        try {
          const frameFields = parseProtoFields(buf);
          const logId = frameFields.find((f) => f.fieldNum === 2)?.val ?? 0n;
          const rawPayload = frameFields.find((f) => f.fieldNum === 8)?.buf;
          if (!rawPayload) return;

          let unzipped = rawPayload;
          // Only attempt gunzip when magic header matches gzip (0x1f 0x8b) to avoid wasted decompression errors
          if (rawPayload.length >= 2 && rawPayload[0] === 0x1f && rawPayload[1] === 0x8b) {
            try {
              unzipped = await gunzipAsync(rawPayload);
            } catch {
              // Payload may be uncompressed
            }
            if (!this.isRoomActive(entry, ws)) {
              return;
            }
          }

          const respFields = parseProtoFields(unzipped);
          const internalExt = respFields.find((f) => f.fieldNum === 5)?.buf;
          const needAck = respFields.find((f) => f.fieldNum === 9)?.val;
          if (needAck && needAck !== 0n && internalExt && ws.readyState === WebSocket.OPEN) {
            const ack = Buffer.concat([
              encodeProtoVarint(2, logId),
              encodeProtoBytes(7, Buffer.from('ack')),
              encodeProtoBytes(8, internalExt),
            ]);
            try {
              ws.send(ack);
            } catch {
              // Ignore
            }
          }

          if (!this.shouldDecodeRoom(entry)) return;

          for (const f of respFields) {
            if (f.fieldNum === 1 && f.buf && f.buf.includes(DOUYIN_CHAT_SIG)) {
              const mf = parseProtoFields(f.buf);
              const method = mf.find((x) => x.fieldNum === 1)?.buf?.toString('utf-8') || '';
              const payload = mf.find((x) => x.fieldNum === 2)?.buf;
              if (method === 'WebcastChatMessage' && payload) {
                const cf = parseProtoFields(payload);
                const userBuf = cf.find((x) => x.fieldNum === 2)?.buf;
                const content = cf.find((x) => x.fieldNum === 3)?.buf?.toString('utf-8') || '';
                let nick = '';
                if (userBuf) {
                  nick =
                    parseProtoFields(userBuf).find((x) => x.fieldNum === 3)?.buf?.toString('utf-8') ||
                    '';
                }
                if (content) {
                  this.enqueueRoom(entry, nick, content);
                }
              }
            }
          }
        } catch {
          // Ignore malformed Protobuf frame
        }
      })();
    });

    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ==================== Direct Danmaku Sending ====================
  public async sendDanmaku(
    platform: PlatformId,
    roomId: string,
    rawText: string
  ): Promise<SendDanmakuResult> {
    const text = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      return { ok: false, error: '弹幕内容不能为空' };
    }
    if (!supportsDirectDanmakuSend(platform)) {
      return {
        ok: false,
        unsupportedPlatform: true,
        error: '当前平台可切换到网页模式发弹幕',
      };
    }
    const maxLength = getDirectDanmakuMaxLength(platform);
    if (text.length > maxLength) {
      return { ok: false, error: `单条弹幕长度不能超过 ${maxLength} 字` };
    }

    const liveSession = this.getSession?.();
    if (!liveSession) {
      return { ok: false, error: '会话未就绪，请重试' };
    }
    if (platform === 'douyu') {
      return this.douyuSender.send(liveSession, roomId, text);
    }

    try {
      const cookies = await liveSession.cookies.get({ domain: 'bilibili.com' });
      const dedup = new Map<string, string>();
      for (const c of cookies) {
        if (!c.name || !c.value) continue;
        if (!dedup.has(c.name) || (c.domain || '').startsWith('.')) {
          dedup.set(c.name, c.value);
        }
      }
      const sessdata = dedup.get('SESSDATA') || '';
      const biliJct = dedup.get('bili_jct') || '';
      if (!sessdata || !biliJct) {
        return {
          ok: false,
          needsLogin: true,
          error: '请先登录 B站账号后再发送弹幕',
        };
      }

      // Resolve real long room_id (short IDs like 6 must be mapped before calling /msg/send)
      let realRid = this.biliRealRidCache.get(roomId) ?? 0;
      if (!realRid) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4500);
          try {
            const infoResp = await liveSession.fetch(
              `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(roomId)}`,
              { credentials: 'include', signal: controller.signal }
            );
            const infoJson = (await infoResp.json()) as { data?: { room_id?: number } };
            if (infoJson?.data?.room_id) {
              realRid = Number(infoJson.data.room_id);
              this.biliRealRidCache.set(roomId, realRid);
            }
          } finally {
            clearTimeout(timer);
          }
        } catch {
          // Fall back to raw roomId if numeric
        }
      }
      if (!realRid) {
        realRid = Number(roomId);
      }
      if (!Number.isFinite(realRid) || realRid <= 0) {
        return { ok: false, error: '无效的 B站房间号' };
      }

      const wbi = await getBiliWbiInfo().catch(() => null);
      const sendUrl =
        wbi && wbi.imgKey && wbi.subKey
          ? `https://api.live.bilibili.com/msg/send?${wbiSignQuery(
              { web_location: '444.8' },
              wbi.imgKey,
              wbi.subKey
            )}`
          : 'https://api.live.bilibili.com/msg/send';

      const buildFormData = () => {
        const fd = new FormData();
        fd.append('bubble', '0');
        fd.append('msg', text);
        fd.append('color', '16777215');
        fd.append('mode', '1');
        fd.append('room_type', '0');
        fd.append('jumpfrom', '0');
        fd.append('reply_mid', '0');
        fd.append('reply_attr', '0');
        fd.append('replay_dmid', '');
        fd.append('statistics', JSON.stringify({ appId: 100, platform: 5 }));
        fd.append('reply_type', '0');
        fd.append('reply_uname', '');
        fd.append('data_extend', JSON.stringify({ trackid: '-99998' }));
        fd.append('fontsize', '25');
        fd.append('rnd', String(Math.floor(Date.now() / 1000)));
        fd.append('roomid', String(realRid));
        fd.append('csrf', biliJct);
        fd.append('csrf_token', biliJct);
        return fd;
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6500);
      let respJson: { code?: number; message?: string; msg?: string } | null = null;
      try {
        try {
          // NOTE: Do NOT pass forbidden Fetch headers (Referer/Origin) directly into session.fetch,
          // otherwise Chromium aborts with net::ERR_BLOCKED_BY_CLIENT. main.ts injects Referer/Origin
          // for api.live.bilibili.com via liveSession.webRequest.onBeforeSendHeaders automatically.
          const resp = await liveSession.fetch(sendUrl, {
            method: 'POST',
            credentials: 'include',
            signal: controller.signal,
            body: buildFormData(),
          });
          respJson = (await resp.json()) as { code?: number; message?: string; msg?: string };
        } catch {
          const cookieHeader = Array.from(dedup.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
          const resp = await fetchWithTimeout(
            sendUrl,
            {
              method: 'POST',
              headers: {
                'User-Agent': DESKTOP_UA,
                Referer: `https://live.bilibili.com/${realRid}`,
                Origin: 'https://live.bilibili.com',
                Cookie: cookieHeader,
              },
              body: buildFormData(),
            },
            6500
          );
          respJson = (await resp.json()) as { code?: number; message?: string; msg?: string };
        }
      } finally {
        clearTimeout(timer);
      }

      const code = respJson?.code;
      const msg = (respJson?.msg || respJson?.message || '').trim();
      if (code === 0) {
        if (msg === 'f' || msg === 'k' || msg === 'fire') {
          return { ok: false, error: '弹幕包含直播间屏蔽词，未能上屏' };
        }
        if (msg && msg !== 'ok' && msg !== '0') {
          return { ok: false, error: msg };
        }
        recordDiagnostic('info', 'danmaku', `[bilibili#${realRid}] 直连发送弹幕成功`);
        return { ok: true };
      }
      if (code === -101 || code === -111) {
        return { ok: false, needsLogin: true, error: 'B站登录态已过期，请重新扫码登录' };
      }
      const errText = msg || `发送失败 (code=${code ?? 'unknown'})`;
      recordDiagnostic('warn', 'danmaku', `[bilibili#${realRid}] 发送弹幕失败：${errText}`);
      return { ok: false, error: errText };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '网络异常，发送失败';
      recordDiagnostic('warn', 'danmaku', `[bilibili#${roomId}] 发送弹幕异常：${errMsg}`);
      return { ok: false, error: errMsg };
    }
  }
}

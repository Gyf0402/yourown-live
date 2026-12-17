const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');

const {
  decodeDouyuFrameWithSc,
  decodeBilibiliPacketWithSc,
  decodeHuyaFrameWithSc,
  decodeHuyaMessageBoardWupResponse,
  encodeHuyaMessageBoardWupRequest,
  parseBilibiliSuperChatListResponse,
  tarsReadFieldsExtended,
} = require('../dist-electron/main/superchat-decoder.js');

const {
  MAX_ROOM_SUPER_CHAT_TOMBSTONES,
  applySuperChatEvent,
  applySuperChatSnapshot,
  clearRendererSuperChatCursor,
  createEmptyRendererSuperChatState,
  formatSuperChatPriceLabel,
  getVisibleRendererSuperChats,
  normalizeSuperChatText,
  resolveSuperChatPalette,
} = require('../dist-electron/shared/superchat.js');

const { DanmakuManager } = require('../dist-electron/main/danmaku-manager.js');
const { getNativeCore, getRustCoreStatus } = require('../dist-electron/main/native-core.js');

// Exercise the same wire fixtures through actual N-API entry points when available.
function checkNative(platform, method, packet, expected) {
  if (!getRustCoreStatus().decoders[platform]) return;
  const actual = getNativeCore()[method](packet);
  const normalize = batch => ({
    messages: batch.messages.map(({ text, user, color, uid }) => ({ text, user, color, uid: uid?.toString() })),
    superChats: batch.superChats.map(({ id, text, user, price, durationSec, uid, isJpn }) =>
      ({ id, text, user, price, durationSec, uid: uid?.toString(), isJpn: !!isJpn })),
    deleted: batch.deletedSuperChatIds,
    refresh: !!batch.huyaBoardRefreshHint,
  });
  assert.deepEqual(normalize(actual), normalize(expected), method);
}

function packDouyuStt(bodyStr) {
  const body = Buffer.from(`${bodyStr}\0`, 'utf-8');
  const len = body.length + 8;
  const buf = Buffer.allocUnsafe(12 + body.length);
  buf.writeUInt32LE(len, 0);
  buf.writeUInt32LE(len, 4);
  buf.writeUInt16LE(689, 8);
  buf.writeUInt16LE(0, 10);
  body.copy(buf, 12);
  return buf;
}

function packBili(op, body, ver = 1) {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16 + body.length, 0);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(ver, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, body]);
}

function tarsHead(type, tag) {
  return tag < 15 ? Buffer.from([(tag << 4) | (type & 0x0f)]) : Buffer.from([(15 << 4) | (type & 0x0f), tag]);
}

function tarsInt(tag, val) {
  const big = BigInt(val);
  if (big === 0n) return tarsHead(12, tag);
  if (big >= -128n && big <= 127n) {
    const b = Buffer.alloc(1);
    b.writeInt8(Number(big));
    return Buffer.concat([tarsHead(0, tag), b]);
  }
  if (big >= -32768n && big <= 32767n) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(Number(big));
    return Buffer.concat([tarsHead(1, tag), b]);
  }
  if (big >= -2147483648n && big <= 2147483647n) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Number(big));
    return Buffer.concat([tarsHead(2, tag), b]);
  }
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(big);
  return Buffer.concat([tarsHead(3, tag), b]);
}

function tarsStr(tag, str) {
  const sb = Buffer.from(str, 'utf-8');
  if (sb.length < 256) {
    return Buffer.concat([tarsHead(6, tag), Buffer.from([sb.length]), sb]);
  }
  const lb = Buffer.alloc(4);
  lb.writeUInt32BE(sb.length);
  return Buffer.concat([tarsHead(7, tag), lb, sb]);
}

function tarsBytes(tag, buf) {
  return Buffer.concat([tarsHead(13, tag), Buffer.from([0]), tarsInt(0, buf.length), buf]);
}

function tarsStruct(tag, body) {
  return Buffer.concat([tarsHead(10, tag), body, tarsHead(11, 0)]);
}

function tarsList(tag, itemBuffers) {
  return Buffer.concat([tarsHead(9, tag), tarsInt(0, itemBuffers.length), ...itemBuffers]);
}

test('Douyu decoder extracts nested comm_chatmsg, decimal cprice, and double-escaped voice_trlt list', () => {
  const nestedChat = 'nn@A=斗鱼老哥@Stxt@A=恭喜夺冠@AS666@Scid@A=9001@Suid@A=456@S';
  const pkt1 = packDouyuStt(
    `type@=comm_chatmsg/now@=1700000000000/cet@=120/cprice@=990/chatmsg@=${nestedChat}/`
  );
  const escapeStt = (s) => s.replace(/@/g, '@A').replace(/\//g, '@S');
  const voiceItemInner =
    'id@=vt77/un@=语音水友/content@=支持主播/realPrice@=5000/acptime@=1700000010/etime@=1700000130/';
  const voiceListEncoded = escapeStt(`${escapeStt(voiceItemInner)}/`);
  const pkt2 = packDouyuStt(`type@=voice_trlt/list@=${voiceListEncoded}/`);
  const pkt3 = packDouyuStt('type@=chatmsg/nn@=路人/txt@=普通弹幕/col@=2/uid@=123/');

  const packet = Buffer.concat([pkt1, pkt2, pkt3]);
  const res = decodeDouyuFrameWithSc(packet, 1700000000000);
  checkNative('douyu', 'decodeDouyuFrameV2', packet, res);
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].text, '普通弹幕');
  assert.equal(res.messages[0].color, '#38bdf8');
  assert.equal(res.messages[0].uid, '123');

  assert.equal(res.superChats.length, 2);
  assert.equal(res.superChats[0].id, 'douyu:9001');
  assert.equal(res.superChats[0].user, '斗鱼老哥');
  assert.equal(res.superChats[0].text, '恭喜夺冠/666');
  assert.equal(res.superChats[0].price, 9.9);
  assert.equal(res.superChats[0].durationSec, 120);
  assert.equal(res.superChats[0].uid, '456');

  assert.equal(res.superChats[1].id, 'douyu:vt:vt77');
  assert.equal(res.superChats[1].user, '语音水友');
  assert.equal(res.superChats[1].text, '支持主播');
  assert.equal(res.superChats[1].price, 50);
  assert.equal(res.superChats[1].durationSec, 120);
});

test('Bilibili decoder handles Brotli SC, _JPN precedence, _DELETE, and HTTP snapshot list', async () => {
  const scOrig = Buffer.from(
    JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE',
      data: {
        id: 778899,
        uid: 789,
        message: '长醒目留言'.repeat(30),
        price: 100,
        time: 300,
        start_time: 1700000000,
        end_time: 1700000300,
        background_bottom_color: '#E2B52B',
        user_info: { uname: '阿B观众' },
      },
    })
  );
  const scJpn = Buffer.from(
    JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE_JPN',
      data: {
        id: 778899,
        message: '翻訳テスト',
        price: 100,
        time: 300,
        user_info: { uname: '阿B观众' },
      },
    })
  );
  const scDel = Buffer.from(
    JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE_DELETE',
      data: { ids: [778899, '889900'] },
    })
  );

  const chat = Buffer.from(JSON.stringify({ cmd: 'DANMU_MSG', info: [[], '普通弹幕', [123, '观众']] }));
  const inner = Buffer.concat([packBili(5, scOrig), packBili(5, scJpn), packBili(5, scDel), packBili(5, chat)]);
  const brotliBody = zlib.brotliCompressSync(inner);
  const outer = packBili(5, brotliBody, 3);

  const res = await decodeBilibiliPacketWithSc(outer, 1700000005000);
  checkNative('bilibili', 'decodeBilibiliPacketV2', outer, res);
  assert.equal(res.superChats.length, 2);
  assert.equal(res.superChats[0].id, 'bili:778899');
  assert.equal(res.superChats[0].text.length, 150);
  assert.equal(res.superChats[0].isJpn, false);
  assert.equal(res.superChats[0].uid, 789);
  assert.equal(res.messages[0].uid, 123);
  assert.equal(res.superChats[1].isJpn, true);
  assert.deepEqual(res.deletedSuperChatIds, ['bili:778899', 'bili:889900']);

  const listItems = parseBilibiliSuperChatListResponse({
    code: 0,
    data: {
      list: [
        {
          id: 555,
          message: '进房补拉SC',
          price: 30,
          time: 60,
          start_time: 1700000000,
          end_time: 1700000060,
          user_info: { uname: '老粉' },
        },
      ],
    },
  });
  assert.equal(listItems.length, 1);
  assert.equal(listItems[0].id, 'bili:555');
  assert.equal(listItems[0].price, 30);
});

test('Huya decoder parses exact protocol cmd=22 (HYPushMessageV2 tag 0=groupId, tag 1=items[tag 0=uri, tag 1=msg]), cmd=7 zlib, and 2001314 refresh hint', async () => {
  // 1. cmd=22 batch with uri=1400 + uri=2001314 panel
  const dmNotice = Buffer.concat([
    tarsStruct(0, tarsStr(2, '虎牙普通观众')),
    tarsStr(3, '这波操作秀'),
    tarsStruct(6, tarsInt(0, 0x38bdf8)),
  ]);
  const msgItemDm = tarsStruct(
    0,
    Buffer.concat([tarsInt(0, 1400), tarsBytes(1, dmNotice), tarsInt(2, 1001)])
  );

  const boardItem1 = tarsStruct(
    0,
    Buffer.concat([
      tarsStruct(0, tarsStr(1, '虎牙大哥')),
      tarsStr(1, '虎牙付费醒目留言'),
      tarsInt(2, 100),
      tarsInt(4, 180),
      tarsInt(5, 150),
      tarsInt(9, 9876543210123n),
    ])
  );
  const boardItem2 = tarsStruct(
    0,
    Buffer.concat([
      tarsStruct(0, tarsStr(1, '虎牙小哥')),
      tarsStr(1, '分转元价格兜底'),
      tarsInt(2, 0),
      tarsInt(4, 60),
      tarsInt(5, 45),
      tarsInt(9, 9876543210124n),
      tarsInt(12, 1990),
    ])
  );
  const panel = tarsList(1, [boardItem1, boardItem2]);
  const msgItemSc = tarsStruct(
    0,
    Buffer.concat([tarsInt(0, 2001314), tarsBytes(1, panel), tarsInt(2, 1002)])
  );

  const pushV2 = Buffer.concat([tarsStr(0, 'live:333393123'), tarsList(1, [msgItemDm, msgItemSc])]);
  const outerV2 = Buffer.concat([tarsInt(0, 22), tarsBytes(1, pushV2)]);

  const resV2 = await decodeHuyaFrameWithSc(outerV2, 1700000000000);
  checkNative('huya', 'decodeHuyaFrameV2', outerV2, resV2);
  assert.equal(resV2.messages.length, 1);
  assert.equal(resV2.messages[0].user, '虎牙普通观众');
  assert.equal(resV2.messages[0].text, '这波操作秀');

  assert.equal(resV2.superChats.length, 2);
  assert.equal(resV2.superChats[0].id, 'huya:9876543210123');
  assert.equal(resV2.superChats[0].user, '虎牙大哥');
  assert.equal(resV2.superChats[0].price, 100);
  assert.equal(resV2.superChats[0].durationSec, 180);
  assert.equal(resV2.superChats[0].expiresAt, 1700000000000 + 150 * 1000);
  assert.equal(resV2.superChats[1].id, 'huya:9876543210124');
  assert.equal(resV2.superChats[1].price, 19.9);

  // 2. cmd=7 zlib-compressed uri=2001314 notification-only payload (no tag 1 list -> refresh hint)
  const notifyPayload = zlib.deflateSync(tarsInt(0, 1));
  const pushV1 = Buffer.concat([tarsInt(1, 2001314), tarsBytes(2, notifyPayload), tarsInt(3, 1)]);
  const outerV1 = Buffer.concat([tarsInt(0, 7), tarsBytes(1, pushV1)]);
  const resNotify = await decodeHuyaFrameWithSc(outerV1, 1700000000000);
  checkNative('huya', 'decodeHuyaFrameV2', outerV1, resNotify);
  assert.equal(resNotify.superChats.length, 0);
  assert.equal(resNotify.huyaBoardRefreshHint, true);

  // 3. Truncated Tars list (declares 2 items, supplies 1) must be rejected cleanly
  const truncatedList = Buffer.concat([tarsHead(9, 1), tarsInt(0, 2), boardItem1]);
  const parsedTrunc = tarsReadFieldsExtended(truncatedList);
  assert.equal(parsedTrunc.has(1), false);

  // 4. Huya WUP request/response codec for getHeadLineMessageBoard
  const wupReq = encodeHuyaMessageBoardWupRequest('333393123');
  assert.equal(wupReq.readUInt32BE(0), wupReq.length);
  const rspStruct = tarsStruct(0, tarsStruct(1, panel));
  const wupMap = Buffer.concat([tarsHead(8, 0), tarsInt(0, 1), tarsStr(0, 'tRsp'), tarsBytes(1, rspStruct)]);
  const wupPkt = Buffer.concat([tarsInt(1, 3), tarsBytes(7, wupMap)]);
  const wupFrame = Buffer.alloc(4 + wupPkt.length);
  wupFrame.writeUInt32BE(wupFrame.length, 0);
  wupPkt.copy(wupFrame, 4);
  const wupItems = decodeHuyaMessageBoardWupResponse(wupFrame, 1700000000000);
  assert.equal(wupItems.length, 2);
  assert.equal(wupItems[0].id, 'huya:9876543210123');
  assert.equal(wupItems[0].price, 100);
  assert.equal(wupItems[1].price, 19.9);
});

test('DanmakuManager: same-batch add+delete convergence, tombstone cap, alias room broadcast, hide/restore resync, and flood safety', async () => {
  const desktopBatches = [];
  const scEvents = [];
  const castBatches = [];

  const manager = new DanmakuManager({
    emitBatch: (batch) => desktopBatches.push(batch),
    emitSuperChat: (ev) => scEvents.push(ev),
    emitCastBatch: (receiver, roomKey, batch) => castBatches.push({ receiver, roomKey, batch }),
  });

  const lease0 = { leaseId: 'desktop:slot-0', kind: 'desktop', slotIndex: 0 };
  const lease1 = { leaseId: 'desktop:slot-1', kind: 'desktop', slotIndex: 1 };
  const castLease = { leaseId: 'cast:tv-1', kind: 'cast', slotIndex: 0, receiverId: 'tv-1' };

  // Two separate room entries (short ID '6' on slot 0 + TV, long ID '21452505' on slot 1) sharing canonical room!
  const roomShort = {
    roomKey: 'bilibili:6',
    canonicalRoomKey: 'bilibili:21452505',
    platform: 'bilibili',
    roomId: '6',
    realRoomId: '21452505',
    token: 1,
    ws: null,
    heartbeatTimer: null,
    reconnectTimer: null,
    retries: 0,
    stopped: false,
    lastState: 'connected',
    leases: new Map([
      [lease0.leaseId, lease0],
      [castLease.leaseId, castLease],
    ]),
  };
  const roomLong = {
    roomKey: 'bilibili:21452505',
    canonicalRoomKey: 'bilibili:21452505',
    platform: 'bilibili',
    roomId: '21452505',
    realRoomId: '21452505',
    token: 2,
    ws: null,
    heartbeatTimer: null,
    reconnectTimer: null,
    retries: 0,
    stopped: false,
    lastState: 'connected',
    leases: new Map([[lease1.leaseId, lease1]]),
  };
  manager.rooms.set(roomShort.roomKey, roomShort);
  manager.rooms.set(roomLong.roomKey, roomLong);
  manager.leaseToRoomKey.set(lease0.leaseId, roomShort.roomKey);
  manager.leaseToRoomKey.set(castLease.leaseId, roomShort.roomKey);
  manager.leaseToRoomKey.set(lease1.leaseId, roomLong.roomKey);
  manager.leaseGenerationById.set(lease0.leaseId, 1);
  manager.leaseGenerationById.set(lease1.leaseId, 1);

  // 1. Same-batch add + delete must NOT project revoked SC to desktop or TV
  manager.applyDecodedSuperChats(
    roomShort,
    [{ id: 'bili:revoked-now', user: '撤回人', text: '不该投影', price: 30, ts: 1700000001000 }],
    ['bili:revoked-now'],
    { projectToDanmaku: true }
  );

  // 2. Deleting > 120 unknown IDs still enforces tombstone cap
  const manyUnknownDeletes = Array.from({ length: 150 }, (_, i) => `bili:unk-${i}`);
  manager.applyDecodedSuperChats(roomShort, [], manyUnknownDeletes, { projectToDanmaku: false });
  const storeAfterDeletes = manager.roomSuperChats.get('bilibili:21452505');
  assert.ok(storeAfterDeletes.deletedIds.size <= MAX_ROOM_SUPER_CHAT_TOMBSTONES);

  // 3. Real SC arrives on roomShort -> must broadcast to BOTH slot 0 AND slot 1 (alias roomLong)
  manager.setLocalAuthorUid('bilibili', '789');
  manager.applyDecodedSuperChats(
    roomShort,
    [{ id: 'bili:ok-1', user: '真粉', text: '正常SC', uid: 789, price: 50, ts: 1700000002000 }],
    [],
    { projectToDanmaku: true }
  );

  // 4. Flood 35 normal messages in the same batch window; SC projection survives on desktop & TV
  for (let i = 0; i < 35; i++) {
    manager.enqueueRoom(roomShort, `u${i}`, `刷屏弹幕 ${i}`);
  }

  await new Promise((r) => setTimeout(r, 180));

  const allDesktopMsgs = desktopBatches.flat();
  assert.equal(allDesktopMsgs.find((m) => m.superChat?.id === 'bili:ok-1')?.isSelf, true);
  assert.equal(
    allDesktopMsgs.some((m) => m.text === '不该投影'),
    false,
    'Same-batch deleted SC must not be projected to desktop'
  );
  const allCastMsgs = castBatches.flatMap((c) => c.batch);
  assert.equal(
    allCastMsgs.some((m) => m.text.includes('不该投影')),
    false,
    'Same-batch deleted SC must not be projected to TV'
  );
  const tvScMsg = allCastMsgs.find((m) => m.text.includes('[SC ¥50]'));
  assert.ok(tvScMsg, 'TV cast should receive surviving SC text under flood');
  assert.equal(tvScMsg.superChat, undefined);
  assert.equal(tvScMsg.isSelf, undefined);

  assert.ok(scEvents.some((e) => e.slotIndex === 0 && e.upserts?.some((u) => u.id === 'bili:ok-1')));
  assert.ok(scEvents.some((e) => e.slotIndex === 1 && e.upserts?.some((u) => u.id === 'bili:ok-1')));

  // 5. Hide desktop while TV keeps room alive -> SC arrives while hidden -> restore desktop triggers resyncRequired
  scEvents.length = 0;
  manager.setRendererHidden(true);
  manager.applyDecodedSuperChats(
    roomShort,
    [{ id: 'bili:while-hidden', user: '隐藏期SC', text: '恢复后同步', price: 100, ts: 1700000005000 }],
    [],
    { projectToDanmaku: true }
  );
  manager.setRendererHidden(false);
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(
    scEvents.some((e) => e.slotIndex === 0 && e.resyncRequired === true),
    'Restoring hidden renderer must emit resyncRequired for desktop slot'
  );

  // 6. stopSlot -> re-acquire advances desktop leaseGeneration monotonically (1 -> 2), while cast lease cleans up
  manager.releaseLease(castLease.leaseId);
  assert.equal(manager.leaseGenerationById.has(castLease.leaseId), false);
  manager.releaseLease(lease0.leaseId);
  assert.equal(manager.leaseGenerationById.get(lease0.leaseId), 1);
  // Simulate LivePane stopSlot -> startSlot on a different room (unsupported xhs avoids real WS while bumping gen)
  await manager.startSlot(0, 'xiaohongshu', 'note-1');
  assert.equal(manager.leaseGenerationById.get(lease0.leaseId), 2);

  manager.stopAll();
});

test('Renderer SC state reducer rejects cross-room stale generation and uses receive-order clear cursor', () => {
  let state = createEmptyRendererSuperChatState();
  const item1 = {
    id: 'bili:1',
    platform: 'bilibili',
    roomKey: 'bilibili:100',
    user: 'A',
    text: '第一条',
    price: 30,
    priceLabel: '¥30',
    receivedSeq: 1,
    ts: 5000,
    expiresAt: 65000,
  };
  const item2EarlierPlatformTs = {
    id: 'bili:2',
    platform: 'bilibili',
    roomKey: 'bilibili:100',
    user: 'B',
    text: '延迟到达但平台时间更早的SC',
    price: 100,
    priceLabel: '¥100',
    receivedSeq: 2,
    ts: 2000, // platform clock earlier than item1!
    expiresAt: 122000,
  };

  state = applySuperChatSnapshot(state, {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '100',
    roomKey: 'bilibili:100',
    leaseGeneration: 2,
    revision: 5,
    items: [item1],
  });

  // Cross-room stale event from generation 1 MUST be rejected
  const staleCrossRoom = applySuperChatEvent(state, {
    slotIndex: 0,
    platform: 'douyu',
    roomKey: 'douyu:999',
    leaseGeneration: 1,
    revision: 99,
    upserts: [{ ...item1, id: 'douyu:old', roomKey: 'douyu:999' }],
  });
  assert.equal(staleCrossRoom.state, state);

  // Cross-room stale snapshot from generation 1 MUST be rejected
  const staleSnap = applySuperChatSnapshot(state, {
    slotIndex: 0,
    platform: 'douyu',
    roomId: '999',
    roomKey: 'douyu:999',
    leaseGeneration: 1,
    revision: 99,
    items: [],
  });
  assert.equal(staleSnap, state);

  // Per-pane clear cursor uses receivedSeq (not platform ts), so late-arriving item2 is visible & newlyAdded!
  state = clearRendererSuperChatCursor(state);
  assert.equal(getVisibleRendererSuperChats(state).length, 0);

  const evRes = applySuperChatEvent(state, {
    slotIndex: 0,
    platform: 'bilibili',
    roomKey: 'bilibili:100',
    leaseGeneration: 2,
    revision: 6,
    upserts: [item2EarlierPlatformTs],
  });
  state = evRes.state;
  assert.equal(evRes.needsResync, false);
  assert.equal(evRes.newlyAdded.length, 1);
  assert.equal(getVisibleRendererSuperChats(state).length, 1);
  assert.equal(getVisibleRendererSuperChats(state)[0].id, 'bili:2');

  // Unicode 240-char truncation & price formatting
  const emoji250 = '😀'.repeat(250);
  assert.equal(Array.from(normalizeSuperChatText(emoji250)).length, 240);
  assert.equal(formatSuperChatPriceLabel(9.9), '¥9.9');
  assert.equal(formatSuperChatPriceLabel(30), '¥30');
  assert.equal(formatSuperChatPriceLabel(undefined), 'SC');
  assert.equal(resolveSuperChatPalette(1000).headerColor, '#b91c1c');
});

test('CastServer dev proxy allowlist includes SuperChatPanel and shared superchat module', () => {
  const castSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'cast-server.ts'), 'utf-8');
  assert.ok(castSource.includes("'/src/renderer/components/SuperChatPanel'"));
  assert.ok(castSource.includes("'/src/shared/superchat'"));
});

test('Douyu voice_trlt + comm_chatmsg sharing vrId/vrid merge into 1 SC and pandora zero-price fakes are dropped', async () => {
  const escapeStt = (s) => s.replace(/@/g, '@A').replace(/\//g, '@S');
  const vtInner =
    'vrId@=2133241813819998208/un@=水友A/content@=斗鱼醒目留言测试/realPrice@=10000/acptime@=1700000010/stime@=300/';
  const vtList = escapeStt(`${escapeStt(vtInner)}/`);
  const vtPkt = packDouyuStt(`type@=voice_trlt/list@=${vtList}/`);

  const nestedVr = 'nn@A=水友A@Stxt@A=斗鱼醒目留言测试@Scid@A=8BEF2DA9@S';
  const commPkt = packDouyuStt(
    `type@=comm_chatmsg/btype@=voiceDanmu/vrid@=2133241813819998208/now@=1700000010126/cet@=300/cprice@=10000/crealPrice@=10000/chatmsg@=${nestedVr}/`
  );

  const pandoraPkt = packDouyuStt(
    'type@=comm_chatmsg/btype@=pandora/cprice@=0/crealPrice@=0/cet@=0/chatmsg@=nn@A=宝箱播报@Stxt@A=-@S/'
  );
  const zeroPricePkt = packDouyuStt(
    'type@=comm_chatmsg/cprice@=0/crealPrice@=0/cet@=0/chatmsg@=nn@A=免费系统@Stxt@A=-@S/'
  );

  // 1. TypeScript decoder
  const tsBatch = decodeDouyuFrameWithSc(
    Buffer.concat([vtPkt, commPkt, pandoraPkt, zeroPricePkt]),
    1700000010000
  );
  assert.equal(tsBatch.superChats.length, 2);
  assert.equal(tsBatch.superChats[0].id, 'douyu:vr:2133241813819998208');
  assert.equal(tsBatch.superChats[0].price, 100);
  assert.equal(tsBatch.superChats[0].durationSec, 300);
  assert.equal(tsBatch.superChats[1].id, 'douyu:vr:2133241813819998208');
  assert.equal(tsBatch.superChats[1].price, 100);

  // 2. Native Rust decoder (when built on host)
  const native = getNativeCore();
  if (native && typeof native.decodeDouyuFrameV2 === 'function') {
    const rustBatch = native.decodeDouyuFrameV2(
      Buffer.concat([vtPkt, commPkt, pandoraPkt, zeroPricePkt])
    );
    assert.equal(rustBatch.superChats.length, 2);
    assert.equal(rustBatch.superChats[0].id, 'douyu:vr:2133241813819998208');
    assert.equal(rustBatch.superChats[0].price, 100);
    assert.equal(rustBatch.superChats[0].durationSec, 300);
    assert.equal(rustBatch.superChats[1].id, 'douyu:vr:2133241813819998208');
  }

  // 3. Full DanmakuManager deduplication & projection pipeline
  const desktopBatches = [];
  const scEvents = [];
  const manager = new DanmakuManager({
    emitBatch: (batch) => desktopBatches.push(batch),
    emitSuperChat: (ev) => scEvents.push(ev),
  });
  const lease = { leaseId: 'desktop:slot-0', kind: 'desktop', slotIndex: 0 };
  const room = {
    roomKey: 'douyu:138243',
    canonicalRoomKey: 'douyu:138243',
    platform: 'douyu',
    roomId: '138243',
    realRoomId: '138243',
    token: 1,
    ws: null,
    heartbeatTimer: null,
    reconnectTimer: null,
    retries: 0,
    stopped: false,
    lastState: 'connected',
    leases: new Map([[lease.leaseId, lease]]),
  };
  manager.rooms.set(room.roomKey, room);
  manager.leaseToRoomKey.set(lease.leaseId, room.roomKey);
  manager.leaseGenerationById.set(lease.leaseId, 1);

  // Sequential packets: voice_trlt then 126ms later comm_chatmsg with same vrId
  // Flush between calls to verify jitter suppression directly (not event-queue coalescing)
  manager.applyDecodedSuperChats(room, [tsBatch.superChats[0]], [], { projectToDanmaku: true });
  manager.flushSuperChatEvents();
  const storeRef = manager.roomSuperChats.get('douyu:138243');
  const revAfterFirst = storeRef.revision;
  const expiresAfterFirst = storeRef.items.get('douyu:vr:2133241813819998208').item.expiresAt;
  const eventsAfterFirst = scEvents.length;

  manager.applyDecodedSuperChats(room, [tsBatch.superChats[1]], [], { projectToDanmaku: true });
  manager.flushSuperChatEvents();
  assert.equal(storeRef.revision, revAfterFirst, '126ms jitter must not bump revision');
  assert.equal(
    storeRef.items.get('douyu:vr:2133241813819998208').item.expiresAt,
    expiresAfterFirst,
    '126ms jitter must not mutate expiresAt'
  );
  assert.equal(scEvents.length, eventsAfterFirst, '126ms jitter must not emit duplicate SC event');

  // F-05: follow-up packet on same vrId missing cet & price (or old-.node 60s default) must NOT shorten expiry or wipe price
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:2133241813819998208', user: '水友A', text: '斗鱼醒目留言测试', ts: 1700000010200 }],
    [],
    { projectToDanmaku: true }
  );
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:2133241813819998208', user: '水友A', text: '斗鱼醒目留言测试', price: 100, ts: 1700000010200, durationSec: 60, expiresAt: 1700000070200 }],
    [],
    { projectToDanmaku: true }
  );
  const preservedItem = storeRef.items.get('douyu:vr:2133241813819998208').item;
  assert.equal(preservedItem.price, 100);
  assert.equal(preservedItem.durationSec, 300);
  assert.equal(preservedItem.expiresAt, expiresAfterFirst);

  // Legacy Windows .node fallback: mismatched complementary IDs within 15s for identical user/text/price
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:syn:1700000020:50:老粉:跨事件兜底', user: '老粉', text: '跨事件兜底', uid: 'u1', price: 50, ts: 1700000020000, durationSec: 120 }],
    [],
    { projectToDanmaku: true, nowMs: 1700000020000 }
  );
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:LEGACYCID1', user: '老粉', text: '跨事件兜底', uid: 'u1', price: 50, ts: 1700000020180, durationSec: 120 }],
    [],
    { projectToDanmaku: true, nowMs: 1700000020180 }
  );

  // V-01: voice_trlt(vr=123) -> unrelated comm_chatmsg(cid=B, no vr) -> real comm_chatmsg(cid=A, vr=123)
  // must preserve BOTH SCs (never swallow B into vr=123 or bind wrong CID B!)
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:123', user: '连刷哥', text: '冲冲冲', uid: 'u7', price: 50, ts: 1700000025000, durationSec: 120, douyuSource: 'voice_trlt' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000025000 }
  );
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:cid-B', user: '连刷哥', text: '冲冲冲', uid: 'u7', price: 50, ts: 1700000025100, durationSec: 120, douyuSource: 'comm_chatmsg', douyuCid: 'cid-B' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000025100 }
  );
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:123', user: '连刷哥', text: '冲冲冲', uid: 'u7', price: 50, ts: 1700000025200, durationSec: 120, douyuSource: 'comm_chatmsg', douyuCid: 'cid-A' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000025200 }
  );

  // R-01: two comm_chatmsg from same UID within 1s with DIFFERENT cids (cid=a vs cid=b,vrid=202) must NOT merge
  manager.applyDecodedSuperChats(
    room,
    [
      { id: 'douyu:cid-a', user: '同源连发', text: '加油', uid: 'u99', price: 30, ts: 1700000027000, durationSec: 60, douyuSource: 'comm_chatmsg', douyuCid: 'cid-a' },
      { id: 'douyu:vr:202', user: '同源连发', text: '加油', uid: 'u99', price: 30, ts: 1700000027500, durationSec: 60, douyuSource: 'comm_chatmsg', douyuCid: 'cid-b' },
    ],
    [],
    { projectToDanmaku: true, nowMs: 1700000027500 }
  );

  // R-05 & V-04: explicit etime (including 60s!) updates expiresAt, while replaying stime=300 without etime never overwrites explicit etime
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:303', user: '计时粉', text: '计时测试', price: 50, ts: 1700000050000, durationSec: 300, expiresAt: 1700000350000, douyuSource: 'voice_trlt' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000050000 }
  );
  // Explicit etime = start + 90s (no durationSec) -> MUST shorten to 90s
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:303', user: '计时粉', text: '计时测试', price: 50, expiresAt: 1700000140000, douyuSource: 'voice_trlt' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000080000 }
  );
  assert.equal(storeRef.items.get('douyu:vr:303').item.expiresAt, 1700000140000);
  assert.equal(storeRef.items.get('douyu:vr:303').item.durationSec, 90);
  // Replay with only stime=300 (no etime) -> MUST NOT overwrite explicit absolute etime (90s)
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:303', user: '计时粉', text: '计时测试', price: 50, durationSec: 300, douyuSource: 'voice_trlt' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000081000 }
  );
  assert.equal(storeRef.items.get('douyu:vr:303').item.expiresAt, 1700000140000);
  // Explicit etime = start + 60s from new decoder -> MUST shorten to 60s (not blocked as legacy default)
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:vr:303', user: '计时粉', text: '计时测试', price: 50, ts: 1700000050000, durationSec: 60, expiresAt: 1700000110000, douyuSource: 'voice_trlt' }],
    [],
    { projectToDanmaku: true, nowMs: 1700000082000 }
  );
  assert.equal(storeRef.items.get('douyu:vr:303').item.expiresAt, 1700000110000);
  assert.equal(storeRef.items.get('douyu:vr:303').item.durationSec, 60);

  // F-01: same nickname with different UIDs must NOT merge
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:syn:1700000028:30:同名:一样的话', user: '同名', text: '一样的话', uid: 'uidA', price: 30, ts: 1700000028000, durationSec: 60 }],
    [],
    { projectToDanmaku: true, nowMs: 1700000028000 }
  );
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:cid-other-uid', user: '同名', text: '一样的话', uid: 'uidB', price: 30, ts: 1700000028200, durationSec: 60 }],
    [],
    { projectToDanmaku: true, nowMs: 1700000028200 }
  );

  // Two genuinely separate SCs with identical content/price but DIFFERENT vrIds must NOT merge
  manager.applyDecodedSuperChats(
    room,
    [
      { id: 'douyu:vr:90001', user: '连刷水友', text: '再来一条', price: 30, ts: 1700000030000 },
      { id: 'douyu:vr:90002', user: '连刷水友', text: '再来一条', price: 30, ts: 1700000031000 },
    ],
    [],
    { projectToDanmaku: true, nowMs: 1700000031000 }
  );

  // Legacy pandora leak fallback (`text === '-'` and `price === undefined`) must be filtered
  manager.applyDecodedSuperChats(
    room,
    [{ id: 'douyu:pandora-leak', user: '宝箱', text: '-', ts: 1700000040000 }],
    [],
    { projectToDanmaku: true, nowMs: 1700000040000 }
  );

  await new Promise((r) => setTimeout(r, 150));

  const store = manager.roomSuperChats.get('douyu:138243');
  assert.equal(store.items.size, 11);
  assert.equal(store.items.has('douyu:vr:2133241813819998208'), true);
  assert.equal(store.items.has('douyu:vr:123'), true);
  assert.equal(store.items.get('douyu:vr:123').douyuCid, 'cid-A');
  assert.equal(store.items.has('douyu:cid-B'), true);
  assert.equal(store.items.has('douyu:cid-a'), true);
  assert.equal(store.items.has('douyu:vr:202'), true);
  assert.equal(store.items.has('douyu:vr:303'), true);
  assert.equal(store.items.has('douyu:cid-other-uid'), true);
  assert.equal(store.items.has('douyu:vr:90001'), true);
  assert.equal(store.items.has('douyu:vr:90002'), true);
  assert.equal(store.items.has('douyu:pandora-leak'), false);

  const projected = desktopBatches.flat().filter((m) => Boolean(m.superChat));
  assert.equal(projected.filter((m) => m.text === '斗鱼醒目留言测试').length, 1);
  assert.equal(projected.filter((m) => m.text === '跨事件兜底').length, 1);
  assert.equal(projected.filter((m) => m.text === '冲冲冲').length, 2);
  assert.equal(projected.filter((m) => m.text === '加油').length, 2);
  assert.equal(projected.filter((m) => m.text === '一样的话').length, 2);
  assert.equal(projected.filter((m) => m.text === '再来一条').length, 2);
  assert.equal(projected.some((m) => m.text === '-'), false);

  manager.stopAll();
});

test('Douyu TS and Rust decoders match on float zero, nested zero, invalid crealPrice fallback, whitespace vrId, decimal stime, and expired etime', () => {
  const escapeStt = (s) => s.replace(/@/g, '@A').replace(/\//g, '@S');
  const floatZeroPkt = packDouyuStt(
    'type@=comm_chatmsg/cprice@=0.0/chatmsg@=nn@A=系统@Stxt@A=系统播报@S/'
  );
  const nestedZeroPkt = packDouyuStt(
    'type@=comm_chatmsg/chatmsg@=nn@A=系统@Stxt@A=系统播报@Scprice@A=0@S/'
  );
  const fallbackPricePkt = packDouyuStt(
    'type@=comm_chatmsg/vrid@= /vrId@=5566/crealPrice@=abc/cprice@=10000/chatmsg@=nn@A=水友B@Stxt@A=价格回退@S/'
  );
  const expiredVtInner =
    'vrId@=7788/un@=老粉/content@=历史回放/realPrice@=3000/etime@=1700000000/stime@=60/';
  const expiredVtPkt = packDouyuStt(
    `type@=voice_trlt/list@=${escapeStt(`${escapeStt(expiredVtInner)}/`)}/`
  );
  // R-12: non-integer decimal stime=0.5 must be rejected identically by TS and Rust
  const decimalStimeInner =
    'vrId@=8899/un@=小数粉/content@=小数时长/realPrice@=3000/acptime@=1700000010/stime@=0.5/';
  const decimalStimePkt = packDouyuStt(
    `type@=voice_trlt/list@=${escapeStt(`${escapeStt(decimalStimeInner)}/`)}/`
  );

  const combined = Buffer.concat([
    floatZeroPkt,
    nestedZeroPkt,
    fallbackPricePkt,
    expiredVtPkt,
    decimalStimePkt,
  ]);
  const tsRes = decodeDouyuFrameWithSc(combined, 1700000005000);
  assert.equal(tsRes.superChats.length, 3);
  assert.equal(tsRes.superChats[0].id, 'douyu:vr:5566');
  assert.equal(tsRes.superChats[0].price, 100);
  assert.equal(tsRes.superChats[0].durationSec, undefined);
  assert.equal(tsRes.superChats[1].id, 'douyu:vr:7788');
  assert.equal(tsRes.superChats[1].ts, undefined);
  assert.equal(tsRes.superChats[1].durationSec, 60);
  assert.equal(tsRes.superChats[1].expiresAt, 1700000000000);
  assert.equal(tsRes.superChats[2].id, 'douyu:vr:8899');
  assert.equal(tsRes.superChats[2].durationSec, undefined);
  assert.equal(tsRes.superChats[2].expiresAt, undefined);

  const native = getNativeCore();
  if (native && typeof native.decodeDouyuFrameV2 === 'function') {
    const rustRes = native.decodeDouyuFrameV2(combined);
    assert.equal(rustRes.superChats.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(rustRes.superChats[i].id, tsRes.superChats[i].id);
      assert.equal(rustRes.superChats[i].price, tsRes.superChats[i].price);
      assert.equal(rustRes.superChats[i].ts, tsRes.superChats[i].ts);
      assert.equal(rustRes.superChats[i].durationSec, tsRes.superChats[i].durationSec);
      assert.equal(rustRes.superChats[i].expiresAt, tsRes.superChats[i].expiresAt);
    }
  }
});

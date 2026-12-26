const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  computeStagePreviewPlan,
  findStageDockPageForSlot,
} = require('../dist-electron/shared/stage-preview-plan.js');

function makeMetaMap(slots, overrides = {}) {
  const map = new Map();
  for (const s of slots) {
    map.set(s, {
      slotIndex: s,
      directPlayable: true,
      occupied: true,
      ...(overrides[s] ?? {}),
    });
  }
  return map;
}

test('分页、页码钳制、非当前页不分配解码、空格与网页槽不浪费预算', () => {
  const dockOrder = Array.from({ length: 30 }, (_, i) => i + 1);
  // Make slots 1, 2 empty and slot 3 web-only (occupied but not directPlayable)
  const slots = makeMetaMap(dockOrder, {
    1: { directPlayable: false, occupied: false },
    2: { directPlayable: false, occupied: false },
    3: { directPlayable: false, occupied: true },
  });

  const plan = computeStagePreviewPlan({
    dockOrder,
    pageSize: 16,
    pageIndex: 0,
    decodeCap: 9,
    slots,
  });

  assert.equal(plan.pageIndex, 0);
  assert.equal(plan.pageCount, 2);
  assert.equal(plan.pageSlots.length, 16);
  // Empty slots 1,2 and web slot 3 do NOT consume budget -> 9 direct playable slots (4..12) go live!
  assert.deepEqual(plan.liveSlots, [4, 5, 6, 7, 8, 9, 10, 11, 12]);
  // Card slots include web slot 3 + overflow slots 13..16 (empty slots 1,2 excluded from cardSlots)
  assert.deepEqual(plan.cardSlots, [3, 13, 14, 15, 16]);

  // Page index out of bounds is clamped cleanly
  const clamped = computeStagePreviewPlan({
    dockOrder,
    pageSize: 16,
    pageIndex: 99,
    decodeCap: 16,
    slots,
  });
  assert.equal(clamped.pageIndex, 1);
  assert.deepEqual(clamped.pageSlots, dockOrder.slice(16));
  assert.equal(clamped.liveSlots.length, 14);
  assert.equal(clamped.liveSlots.some((s) => s <= 16), false);

  assert.equal(findStageDockPageForSlot(dockOrder, 17, 16), 1);
  assert.equal(findStageDockPageForSlot(dockOrder, 999, 16), null);
});

test('LRU 淘汰先撤销最久未交互的非固定槽，固定槽不可突破页限制与预算上限', () => {
  const dockOrder = Array.from({ length: 25 }, (_, i) => i + 1); // 5x5 on 1 page
  const slots = makeMetaMap(dockOrder);
  const initialLive = dockOrder.slice(0, 16); // slots 1..16
  const lruTimestamps = {};
  initialLive.forEach((s, idx) => {
    lruTimestamps[s] = 1000 + idx * 10; // slot 1 is oldest (1000), slot 16 newest (1150)
  });

  // Pin slot 1 (oldest) so slot 2 (1010) becomes the oldest unpinned candidate!
  // Request manual preview on slot 23 with timestamp 2000
  const next = computeStagePreviewPlan({
    dockOrder,
    pageSize: 25,
    pageIndex: 0,
    decodeCap: 16,
    slots,
    previousLiveSlots: initialLive,
    pinnedSlots: [1],
    manualPreviewSlots: [23],
    lruTimestamps: { ...lruTimestamps, 23: 2000 },
  });

  assert.equal(next.liveSlots.length, 16);
  assert.equal(next.liveSlots.includes(1), true);
  assert.equal(next.liveSlots.includes(23), true);
  assert.equal(next.liveSlots.includes(2), false);
  assert.deepEqual(next.evictedSlots, [2]);
  assert.equal(next.blockedByAllPinned, false);

  // When all 9 slots of cap=9 are pinned, manual preview on slot 20 is blocked and reported
  const allPinned = computeStagePreviewPlan({
    dockOrder,
    pageSize: 25,
    pageIndex: 0,
    decodeCap: 9,
    slots,
    pinnedSlots: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], // 10 pinned -> clamped to 9
    manualPreviewSlots: [20],
    lruTimestamps: { 20: 5000 },
  });
  assert.equal(allPinned.liveSlots.length, 9);
  assert.equal(allPinned.effectivePinnedSlots.length, 9);
  assert.equal(allPinned.liveSlots.includes(20), false);
  assert.equal(allPinned.blockedByAllPinned, true);

  // Pinned slot on page 1 never leaks into page 0 liveSlots
  const crossPagePin = computeStagePreviewPlan({
    dockOrder,
    pageSize: 9,
    pageIndex: 0,
    decodeCap: 9,
    slots,
    pinnedSlots: [20],
  });
  assert.equal(crossPagePin.liveSlots.includes(20), false);
});

test('9x9 unlimited 允许全部 81 路，单窗横向回退 viewport override 保留全部槽位且严格限制解码数', () => {
  const dockOrder = Array.from({ length: 81 }, (_, i) => i + 1);
  const slots = makeMetaMap(dockOrder);

  const unlimited = computeStagePreviewPlan({
    dockOrder,
    pageSize: 81,
    pageIndex: 0,
    decodeCap: 'unlimited',
    slots,
  });
  assert.equal(unlimited.liveSlots.length, 81);
  assert.equal(unlimited.cardSlots.length, 0);

  // Single-window horizontal fallback with 81 slots and viewport showing slots 40..47
  const viewportVisible = [40, 41, 42, 43, 44, 45, 46, 47];
  const fallback = computeStagePreviewPlan({
    dockOrder,
    pageSize: 81,
    pageIndex: 0,
    decodeCap: 16,
    slots,
    visibleSlotsOverride: viewportVisible,
  });
  assert.equal(fallback.pageSlots.length, 81);
  assert.equal(fallback.liveSlots.length, 16);
  for (const vis of viewportVisible) {
    assert.equal(fallback.liveSlots.includes(vis), true, `viewport slot ${vis} must be prioritized`);
  }
  assert.equal(fallback.cardSlots.length, 65);
});

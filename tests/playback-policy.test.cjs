const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startupTimeoutTicks, flvBackBuffer } = require('../dist-electron/shared/playback-policy.js');

test('仅无首帧、无数据的普通 FLV 在第三个 1.5 秒采样就换线', () => {
  const startup = { flv: true, played: false, delaySeconds: 0, lastProgressTick: 0 };
  assert.equal(startupTimeoutTicks(startup), 3);
  assert.equal(startupTimeoutTicks({ ...startup, flv: false }), 5);
  assert.equal(startupTimeoutTicks({ ...startup, played: true }), 5);
  assert.equal(startupTimeoutTicks({ ...startup, delaySeconds: 15 }), 5);
});

test('首帧前间歇收包后重新给满三个采样周期，持续无首帧至多等待 18 秒', () => {
  const startup = { flv: true, played: false, delaySeconds: 0 };
  assert.equal(startupTimeoutTicks({ ...startup, lastProgressTick: 2 }), 5);
  assert.equal(startupTimeoutTicks({ ...startup, lastProgressTick: 4 }), 7);
  assert.equal(startupTimeoutTicks({ ...startup, lastProgressTick: 11 }), 12);
  assert.equal(startupTimeoutTicks({ ...startup, lastProgressTick: 12 }), 12);
  assert.equal(startupTimeoutTicks({ ...startup, lastProgressTick: 4, flv: false }), 5);
});

test('精简已播缓存保留长关键帧余量，延迟播放和特殊解码仍使用原设置', () => {
  const normal = { autoCleanupMaxBackwardDuration: 45, autoCleanupMinBackwardDuration: 25 };
  assert.deepEqual(flvBackBuffer(false, 0, false), normal);
  assert.deepEqual(flvBackBuffer(true, 30, false), normal);
  assert.deepEqual(flvBackBuffer(true, 1, false), normal);
  assert.deepEqual(flvBackBuffer(true, 0, true), normal);
  const compact = flvBackBuffer(true, 0, false);
  assert.ok(compact.autoCleanupMinBackwardDuration > 16);
  assert.ok(compact.autoCleanupMaxBackwardDuration <= 32);
  assert.ok(compact.autoCleanupMaxBackwardDuration - compact.autoCleanupMinBackwardDuration >= 10);
});

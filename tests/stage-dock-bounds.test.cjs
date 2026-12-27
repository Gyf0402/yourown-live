const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  STAGE_DOCK_MIN_HEIGHT,
  STAGE_DOCK_MIN_WIDTH,
  resolveStageDockBoundsAfterDisplayChange,
  resolveStageDockBoundsForDisplay,
  resolveStageDockInitialBounds,
} = require('../dist-electron/shared/stage-dock-bounds.js');

const primaryDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 25, width: 1920, height: 1015 },
  scaleFactor: 2,
};

const leftNegativeDisplay = {
  id: 2,
  bounds: { x: -2560, y: 0, width: 2560, height: 1440 },
  workArea: { x: -2560, y: 0, width: 2560, height: 1400 },
  scaleFactor: 1.5,
};

const verticalTopDisplay = {
  id: 3,
  bounds: { x: 0, y: -1080, width: 1920, height: 1080 },
  workArea: { x: 0, y: -1080, width: 1920, height: 1040 },
  scaleFactor: 1,
};

test('多显示器自动定位副屏（支持负坐标、纵向布局、HiDPI），单屏回退错位独立窗口', () => {
  // Dual monitor with secondary on negative X coordinates
  const dual = resolveStageDockInitialBounds({
    displays: [primaryDisplay, leftNegativeDisplay],
    primaryDisplayId: 1,
    mainWindowBounds: { x: 100, y: 100, width: 1480, height: 920 },
  });
  assert.equal(dual.displayId, 2);
  assert.equal(dual.usedSecondaryDisplay, true);
  assert.ok(dual.bounds.x >= -2560 && dual.bounds.x + dual.bounds.width <= 0);
  assert.ok(dual.bounds.width >= STAGE_DOCK_MIN_WIDTH);
  assert.ok(dual.bounds.height >= STAGE_DOCK_MIN_HEIGHT);

  // Saved displayId=3 (vertical negative Y) restores clamped inside display 3
  const savedVert = resolveStageDockInitialBounds({
    displays: [primaryDisplay, leftNegativeDisplay, verticalTopDisplay],
    primaryDisplayId: 1,
    mainWindowBounds: { x: 100, y: 100, width: 1480, height: 920 },
    saved: {
      displayId: 3,
      bounds: { x: 20, y: -1060, width: 1600, height: 900 },
      maximized: true,
    },
  });
  assert.equal(savedVert.displayId, 3);
  assert.equal(savedVert.maximized, true);
  assert.ok(savedVert.bounds.y >= -1080);

  // Single monitor fallback creates offset independent window inside workArea
  const single = resolveStageDockInitialBounds({
    displays: [primaryDisplay],
    primaryDisplayId: 1,
    mainWindowBounds: { x: 100, y: 100, width: 1480, height: 920 },
  });
  assert.equal(single.displayId, 1);
  assert.equal(single.usedSecondaryDisplay, false);
  assert.ok(single.bounds.x >= primaryDisplay.workArea.x);
  assert.ok(single.bounds.x + single.bounds.width <= primaryDisplay.workArea.x + primaryDisplay.workArea.width);
  assert.ok(single.bounds.y + single.bounds.height <= primaryDisplay.workArea.y + primaryDisplay.workArea.height);
});

test('拔掉副显示器后将屏幕外副窗安全迁回可用显示器，并钳制超大尺寸', () => {
  // Dock was on display 2 (-2400, 100, 2400x1300), then display 2 is unplugged
  const recovered = resolveStageDockBoundsAfterDisplayChange({
    currentBounds: { x: -2400, y: 100, width: 2400, height: 1300 },
    displays: [primaryDisplay],
    primaryDisplayId: 1,
    mainWindowBounds: { x: 100, y: 100, width: 1480, height: 920 },
  });
  assert.equal(recovered.migrated, true);
  assert.equal(recovered.displayId, 1);
  assert.ok(recovered.bounds.x >= primaryDisplay.workArea.x);
  assert.ok(recovered.bounds.y >= primaryDisplay.workArea.y);
  assert.ok(recovered.bounds.width <= primaryDisplay.workArea.width);
  assert.ok(recovered.bounds.height <= primaryDisplay.workArea.height);

  // Explicit move to display 3 centers with clamped size
  const moved = resolveStageDockBoundsForDisplay(verticalTopDisplay, { width: 3000, height: 2000 });
  assert.equal(moved.width, verticalTopDisplay.workArea.width);
  assert.equal(moved.height, verticalTopDisplay.workArea.height);
  assert.equal(moved.y, verticalTopDisplay.workArea.y);
});

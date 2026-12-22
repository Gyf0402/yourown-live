const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  CUSTOM_MIN_LEAF_HEIGHT,
  CUSTOM_MIN_LEAF_WIDTH,
  CUSTOM_SPLIT_GAP_PX,
  MAX_CUSTOM_DEPTH,
  MAX_CUSTOM_LEAVES,
  canSplitCustomLeaf,
  canonicalizeCustomLayout,
  computeCustomLayoutGeometry,
  computeCustomMinSize,
  computeFeasibleRatioBounds,
  countCustomLeaves,
  createCustomLayoutFromPreset,
  createCustomTemplateTree,
  customLayoutStructureKey,
  customLayoutsStructurallyEqual,
  findCustomLeafBySlot,
  getCustomLayoutSlots,
  getDefaultSplitRatio,
  moveCustomLeaf,
  removeCustomLeaf,
  resetCustomSplitRatios,
  sanitizeCustomLayout,
  splitCustomLeaf,
  swapCustomLeaves,
  updateCustomSplitRatio,
} = require('../dist-electron/shared/custom-layout.js');

function evalCoord(coord, containerDim) {
  return coord.pct * containerDim + coord.px;
}

test('sanitizeCustomLayout 拒绝环、共享引用、超深度、重复槽号、越界槽号和非法比例', () => {
  // Valid tree clones cleanly without sharing references
  const valid = createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]);
  const sanitized = sanitizeCustomLayout(valid, 24);
  assert.deepEqual(getCustomLayoutSlots(sanitized), [5, 1, 3]);
  assert.notEqual(sanitized, valid);
  assert.notEqual(sanitized.first, valid.first);

  // Cycle detection
  const cyclic = { type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, first: { type: 'leaf', id: 'l1', slotIndex: 0 } };
  cyclic.second = cyclic;
  assert.equal(sanitizeCustomLayout(cyclic, 24), null);

  // Shared DAG subtree rejected
  const sharedLeaf = { type: 'leaf', id: 'l1', slotIndex: 0 };
  assert.equal(sanitizeCustomLayout({ type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, first: sharedLeaf, second: sharedLeaf }, 24), null);

  // Depth overflow (> MAX_CUSTOM_DEPTH)
  let deep = { type: 'leaf', id: 'leaf-base', slotIndex: 0 };
  for (let i = 1; i <= MAX_CUSTOM_DEPTH + 1; i += 1) {
    deep = {
      type: 'split',
      id: `s-${i}`,
      direction: 'horizontal',
      ratio: 0.5,
      first: deep,
      second: { type: 'leaf', id: `l-${i}`, slotIndex: i },
    };
  }
  assert.equal(sanitizeCustomLayout(deep, 24), null);

  // Duplicate ID, duplicate slotIndex, out-of-range slotIndex, float slotIndex, bad ratio/direction
  assert.equal(sanitizeCustomLayout({
    type: 'split', id: 'dup', direction: 'horizontal', ratio: 0.5,
    first: { type: 'leaf', id: 'dup', slotIndex: 0 },
    second: { type: 'leaf', id: 'l2', slotIndex: 1 },
  }, 24), null);
  assert.equal(sanitizeCustomLayout({
    type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5,
    first: { type: 'leaf', id: 'l1', slotIndex: 1 },
    second: { type: 'leaf', id: 'l2', slotIndex: 1 },
  }, 24), null);
  assert.equal(sanitizeCustomLayout({ type: 'leaf', id: 'l1', slotIndex: 24 }, 24), null);
  assert.equal(sanitizeCustomLayout({ type: 'leaf', id: 'l1', slotIndex: 1.5 }, 24), null);
  assert.equal(sanitizeCustomLayout({
    type: 'split', id: 's1', direction: 'diagonal', ratio: 0.5,
    first: { type: 'leaf', id: 'l1', slotIndex: 0 },
    second: { type: 'leaf', id: 'l2', slotIndex: 1 },
  }, 24), null);
  for (const badRatio of [0, 1, -0.2, 1.5, NaN, Infinity]) {
    assert.equal(sanitizeCustomLayout({
      type: 'split', id: 's1', direction: 'horizontal', ratio: badRatio,
      first: { type: 'leaf', id: 'l1', slotIndex: 0 },
      second: { type: 'leaf', id: 'l2', slotIndex: 1 },
    }, 24), null);
  }
});

test('所有内置模板（含 2x3 与 3x3）在最小窗口尺寸下无负宽且严丝合缝', () => {
  const minStage = { width: 704, height: 552 }; // 980x620 window with sidebar open
  const cases = [
    ['top-1-bottom-2', 3],
    ['top-2-bottom-1', 3],
    ['left-1-right-2', 3],
    ['left-2-right-1', 3],
    ['grid-2x2', 4],
    ['cols-3', 3],
    ['grid-2x3', 6],
    ['grid-3x3', 9],
  ];
  for (const [id, count] of cases) {
    const slots = Array.from({ length: count }, (_, i) => i);
    const tree = createCustomTemplateTree(id, slots);
    assert.equal(countCustomLeaves(tree), count, id);
    const geom = computeCustomLayoutGeometry(tree, minStage);
    assert.equal(geom.leaves.length, count, id);
    assert.equal(geom.dividers.length, count - 1, id);
    for (const leaf of geom.leaves) {
      const w = evalCoord(leaf.width, minStage.width);
      const h = evalCoord(leaf.height, minStage.height);
      assert.ok(w >= CUSTOM_MIN_LEAF_WIDTH - 0.1, `${id} leaf width ${w}`);
      assert.ok(h >= CUSTOM_MIN_LEAF_HEIGHT - 0.1, `${id} leaf height ${h}`);
    }
    // Check total area equals container minus gaps
    const leafArea = geom.leaves.reduce(
      (sum, l) => sum + evalCoord(l.width, minStage.width) * evalCoord(l.height, minStage.height),
      0
    );
    const divArea = geom.dividers.reduce(
      (sum, d) => sum + evalCoord(d.width, minStage.width) * evalCoord(d.height, minStage.height),
      0
    );
    assert.ok(Math.abs(leafArea + divArea - minStage.width * minStage.height) < 1, `${id} area conservation`);
  }
});

test('极端缩窗和 F-09 640px 连续拆分反例：拒绝不可行拆分且渲染绝不产生负宽', () => {
  // F-09 counterexample: 640px width fits at most 3 horizontal leaves (3*180 + 2*8 = 556 <= 640, 4*180 + 3*8 = 744 > 640)
  const narrow = { width: 640, height: 480 };
  let tree = createCustomLayoutFromPreset('1x2');
  const firstSplit = splitCustomLeaf(tree, findCustomLeafBySlot(tree, 1).id, 2, 'horizontal', 'after', { containerSize: narrow });
  assert.equal(firstSplit.ok, true);
  tree = firstSplit.tree;
  const blocked = canSplitCustomLeaf(tree, findCustomLeafBySlot(tree, 2).id, 'horizontal', narrow);
  assert.equal(blocked.ok, false);

  // Even when a valid 3x3 tree is shrunk far below its min size, geometry degrades gracefully with >= 0 dimensions
  const grid3x3 = createCustomTemplateTree('grid-3x3', [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const tiny = computeCustomLayoutGeometry(grid3x3, { width: 200, height: 150 });
  for (const leaf of tiny.leaves) {
    assert.ok(evalCoord(leaf.width, 200) >= 0);
    assert.ok(evalCoord(leaf.height, 150) >= 0);
  }
  assert.equal(computeFeasibleRatioBounds(grid3x3, 200).feasible, false);

  // 16-leaf cap enforced via balanced splits (depth 4 <= MAX_CUSTOM_DEPTH)
  let maxTree = createCustomLayoutFromPreset('1x1');
  let nextSlot = 1;
  while (countCustomLeaves(maxTree) < MAX_CUSTOM_LEAVES) {
    const currentSlots = getCustomLayoutSlots(maxTree);
    for (const s of currentSlots) {
      if (countCustomLeaves(maxTree) >= MAX_CUSTOM_LEAVES) break;
      const leaf = findCustomLeafBySlot(maxTree, s);
      const res = splitCustomLeaf(maxTree, leaf.id, nextSlot++, nextSlot % 2 === 0 ? 'vertical' : 'horizontal', 'after');
      assert.equal(res.ok, true);
      maxTree = res.tree;
    }
  }
  assert.equal(countCustomLeaves(maxTree), MAX_CUSTOM_LEAVES);
  assert.equal(canSplitCustomLeaf(maxTree, findCustomLeafBySlot(maxTree, 0).id, 'horizontal').ok, false);
});

test('叶子移除折叠、互换零重载、同父节点移动、比例重置和结构规范化往返', () => {
  const initial = createCustomTemplateTree('top-1-bottom-2', [5, 1, 3]);
  // Swap preserves node IDs
  const swapped = swapCustomLeaves(initial, 5, 3);
  assert.deepEqual(getCustomLayoutSlots(swapped), [3, 1, 5]);
  assert.equal(swapped.first.id, initial.first.id);
  assert.equal(swapped.second.second.id, initial.second.second.id);

  // Move same-parent siblings (1 -> left of 3) succeeds cleanly without stale target ID
  const movedSibling = moveCustomLeaf(initial, 1, findCustomLeafBySlot(initial, 3).id, 'horizontal', 'after');
  assert.equal(movedSibling.ok, true);
  assert.deepEqual(getCustomLayoutSlots(movedSibling.tree), [5, 3, 1]);

  // Self move returns ok: false
  assert.equal(moveCustomLeaf(initial, 1, findCustomLeafBySlot(initial, 1).id, 'horizontal', 'after').ok, false);

  // Remove collapses parent split to sibling subtree
  const removed = removeCustomLeaf(initial, findCustomLeafBySlot(initial, 1).id);
  assert.equal(removed.type, 'split');
  assert.deepEqual(getCustomLayoutSlots(removed), [5, 3]);
  const single = removeCustomLeaf(removed, findCustomLeafBySlot(removed, 5).id);
  assert.equal(single.type, 'leaf');
  assert.equal(single.slotIndex, 3);
  assert.equal(removeCustomLeaf(single, single.id), null);

  // Equal-weight reset on 1x3 yields 1/3 outer split and 1/2 inner split
  const cols3 = createCustomTemplateTree('cols-3', [0, 1, 2]);
  assert.ok(Math.abs(getDefaultSplitRatio(cols3) - 0.3333) < 0.001);
  const tweaked = updateCustomSplitRatio(cols3, cols3.id, 0.7);
  const reset = resetCustomSplitRatios(tweaked);
  assert.ok(Math.abs(reset.ratio - 0.3333) < 0.001);
  assert.equal(reset.second.ratio, 0.5);

  // Canonicalization & structural equality ignore random node IDs
  const canon = canonicalizeCustomLayout(initial);
  assert.deepEqual(getCustomLayoutSlots(canon.tree), [0, 1, 2]);
  assert.equal(canon.oldToNew.get(5), 0);
  assert.equal(canon.oldToNew.get(1), 1);
  assert.equal(canon.oldToNew.get(3), 2);
  const clonedWithNewIds = createCustomTemplateTree('top-1-bottom-2', [8, 9, 10]);
  assert.equal(customLayoutsStructurallyEqual(initial, clonedWithNewIds), true);
  assert.equal(customLayoutStructureKey(initial), customLayoutStructureKey(clonedWithNewIds));
  assert.notEqual(
    customLayoutStructureKey(initial),
    customLayoutStructureKey(createCustomTemplateTree('top-2-bottom-1', [5, 1, 3]))
  );
  assert.deepEqual(computeCustomMinSize(createCustomTemplateTree('cols-3', [0, 1, 2])), {
    width: CUSTOM_MIN_LEAF_WIDTH * 3 + CUSTOM_SPLIT_GAP_PX * 2,
    height: CUSTOM_MIN_LEAF_HEIGHT,
  });
});

test('R-03 & R-21: 1..23 副屏导播台转自定义均生成平衡合法树，极小/极大比例首次校验即拒绝且幂等', () => {
  for (let dockCount = 1; dockCount <= 23; dockCount += 1) {
    const dockOrder = Array.from({ length: dockCount }, (_, i) => i + 1);
    const tree = createCustomLayoutFromPreset('stage', { row: 74 }, {
      stageMainSlotIndex: 0,
      stageDockOrder: dockOrder,
    });
    const sanitized = sanitizeCustomLayout(tree, 24);
    assert.ok(sanitized, `stage dockCount=${dockCount} 应生成合法自定义树`);
    assert.equal(countCustomLeaves(sanitized), Math.min(MAX_CUSTOM_LEAVES, 1 + dockCount));
    const slots = getCustomLayoutSlots(sanitized);
    assert.equal(slots[0], 0);
    assert.deepEqual(slots.slice(1), dockOrder.slice(0, MAX_CUSTOM_LEAVES - 1));

    // Verify balanced geometry & readable multi-row layout on 1200x720 stage
    const reset = resetCustomSplitRatios(sanitized);
    if (dockCount <= 4) {
      const geomNoGap = computeCustomLayoutGeometry(reset, { width: 3200, height: 1200 }, 0);
      const dockWidthsNoGap = geomNoGap.leaves.slice(1).map((l) => evalCoord(l.width, 3200));
      const maxDiffNoGap = Math.max(...dockWidthsNoGap) - Math.min(...dockWidthsNoGap);
      assert.ok(maxDiffNoGap < 1.5, `dockCount=${dockCount} 零间隙重置后副屏列宽应均分，实际差值 ${maxDiffNoGap}`);
    } else {
      // Multi-row dock wrap keeps every leaf comfortably above CUSTOM_MIN_LEAF_WIDTH on a 1200px stage
      const geom1200 = computeCustomLayoutGeometry(sanitized, { width: 1200, height: 720 });
      for (const l of geom1200.leaves.slice(1)) {
        const w = evalCoord(l.width, 1200);
        assert.ok(w >= CUSTOM_MIN_LEAF_WIDTH, `dockCount=${dockCount} 1200px 宽度下副屏不应被压扁，实际宽度 ${w}`);
      }
    }
    const geom = computeCustomLayoutGeometry(reset, { width: 3200, height: 1200 });
    for (const l of geom.leaves) {
      assert.ok(evalCoord(l.width, 3200) >= CUSTOM_MIN_LEAF_WIDTH - 0.1);
    }
  }

  // R-21: Ratios that round to 0 or 1 at 4 decimal places must be rejected on first pass
  for (const edgeRatio of [0.00001, 0.00004, 0.99996, 0.99999]) {
    assert.equal(
      sanitizeCustomLayout({
        type: 'split',
        id: 's1',
        direction: 'horizontal',
        ratio: edgeRatio,
        first: { type: 'leaf', id: 'l1', slotIndex: 0 },
        second: { type: 'leaf', id: 'l2', slotIndex: 1 },
      }, 24),
      null
    );
  }
  const okMin = sanitizeCustomLayout({
    type: 'split',
    id: 's1',
    direction: 'horizontal',
    ratio: 0.0001,
    first: { type: 'leaf', id: 'l1', slotIndex: 0 },
    second: { type: 'leaf', id: 'l2', slotIndex: 1 },
  }, 24);
  assert.ok(okMin);
  assert.deepEqual(sanitizeCustomLayout(okMin, 24), okMin);
});

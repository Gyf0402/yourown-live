const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const {
  buildStageDockLibrarySnapshot,
  buildStageDockSnapshot,
  isValidStageCommandEnvelope,
} = require('../dist-electron/shared/stage-dock-protocol.js');

test('StageDockSnapshot 与 StageDockLibrarySnapshot 严格裁剪敏感字段（无原始签名 URL/xsec_token/cookie/presets）', () => {
  const signedXhsUrl =
    'https://www.xiaohongshu.com/livestream/dynAlias99/570576144839352149?xsec_token=SECRET_TOKEN_XYZ&xsec_source=pc_live';
  const settings = {
    layout: 'stage',
    layoutRevision: 9,
    stageDockCount: 2,
    stageMainSlotIndex: 0,
    stageDockOrder: [1, 2],
    globalMuted: false,
    soloSlotIndex: null,
    stageMultiscreen: {
      enabled: true,
      grid: { rows: 4, cols: 4 },
      decodeCap: 16,
    },
    layoutPresets: [{ id: 'p1', name: 'Secret Preset', layout: 'stage', panes: [] }],
    panes: [
      {
        slotIndex: 0,
        channelId: 'ch-0',
        platform: 'huya',
        url: 'https://www.huya.com/991111?secret=1',
        title: '主屏主播',
        muted: false,
        mode: 'pure',
      },
      {
        slotIndex: 1,
        channelId: 'ch-1',
        platform: 'xiaohongshu',
        url: signedXhsUrl,
        title: '小红书主播',
        volume: 1.5,
        muted: true,
        mode: 'pure',
      },
      {
        slotIndex: 2,
        channelId: 'ch-2',
        platform: 'web',
        url: 'https://private.internal/secret-doc?token=abc',
        title: '自由网页',
        volume: 3,
        muted: true,
        mode: 'full',
      },
    ],
  };

  const snap = buildStageDockSnapshot({
    sessionId: 'sess-proj-1',
    sequence: 42,
    stateRevision: 10,
    libraryRevision: 5,
    settings,
    stageDockOrder: [1, 2],
    getBindingGeneration: (s) => s + 100,
    pausedSlots: new Set([2]),
    allVisiblePaused: false,
    slotReloadTicks: { 1: 2 },
    reloadEpochs: { huya: 0, bilibili: 1, douyu: 0, douyin: 0, xiaohongshu: 3 },
    effectiveTheme: 'dark',
    bossHidden: false,
    miniActive: false,
    castTargetSlotIndex: 1,
    castSuspendedSlotIndex: null,
  });

  const snapJson = JSON.stringify(snap);
  assert.equal(snapJson.includes('SECRET_TOKEN_XYZ'), false, '绝不可泄露 xsec_token');
  assert.equal(snapJson.includes('secret=1'), false, '绝不可泄露查询串');
  assert.equal(snapJson.includes('private.internal'), false, '绝不可泄露网页原始 URL');
  assert.equal(snapJson.includes('layoutPresets'), false, '绝不可包含完整 presets');
  assert.equal(snap.slots.length, 2, 'StageDockSnapshot 仅包含副屏槽位，不包含主屏槽位');
  assert.equal(snap.slots[0].slotIndex, 1);
  assert.equal(snap.slots[0].volume, 1.5, '副屏应保留增强音量');
  assert.equal(snap.slots[1].volume, 2, '副屏音量不得超过 200%');
  assert.equal(snap.slots[0].directEligible, true);
  assert.equal(snap.slots[0].roomId, '570576144839352149');
  assert.equal(snap.slots[0].platformReloadEpoch, 3);
  assert.equal(snap.slots[1].slotIndex, 2);
  assert.equal(snap.slots[1].directEligible, false);
  assert.equal(snap.slots[1].paused, true);

  const lib = buildStageDockLibrarySnapshot(
    5,
    [
      {
        id: 'ch-1',
        platform: 'xiaohongshu',
        roomId: '570576144839352149',
        hostId: 'host-99',
        name: '小红书主播',
        group: '综合',
        url: signedXhsUrl,
        createdAt: 1,
      },
    ],
    ['综合']
  );
  const libJson = JSON.stringify(lib);
  assert.equal(libJson.includes('SECRET_TOKEN_XYZ'), false, '频道库投影绝不可包含签名 URL');
  assert.equal(lib.channels[0].roomId, '570576144839352149');
  assert.equal('url' in lib.channels[0], false);
});

test('isValidStageCommandEnvelope 校验所有合法命令并拒绝越界/畸形负载', () => {
  const base = { sessionId: 's1', commandId: 'c1', expectedLayoutRevision: 1 };
  assert.equal(
    isValidStageCommandEnvelope({ ...base, command: { type: 'promote', slotIndex: 81 } }),
    true
  );
  assert.equal(
    isValidStageCommandEnvelope({ ...base, command: { type: 'promote', slotIndex: 82 } }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({ ...base, command: { type: 'promote', slotIndex: -1 } }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({
      ...base,
      command: { type: 'set-grid', rows: 9, cols: 9 },
    }),
    true
  );
  assert.equal(
    isValidStageCommandEnvelope({
      ...base,
      command: { type: 'set-grid', rows: 10, cols: 3 },
    }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({
      ...base,
      command: { type: 'open-channel-at-position', dockPosition: 80, channelId: 'ch-1' },
    }),
    true
  );
  assert.equal(
    isValidStageCommandEnvelope({
      ...base,
      command: { type: 'open-channel-at-position', dockPosition: 81, channelId: 'ch-1' },
    }),
    false
  );
  assert.equal(
    isValidStageCommandEnvelope({
      ...base,
      command: { type: 'unknown-cmd' },
    }),
    false
  );
});

test('useStageDockHotkeys 仅在副窗内响应 1-9 当前页速切、PageUp/PageDown 与 Esc，忽略输入框/IME/修饰键/repeat', () => {
  const filePath = path.resolve(__dirname, '../src/stage-dock/useStageDockHotkeys.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(filePath, 'utf-8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });

  let registeredHandler = null;
  class FakeElement {
    constructor(tagName = 'DIV', editable = false) {
      this.tagName = tagName;
      this.isContentEditable = editable;
    }
    closest() {
      return null;
    }
  }
  class FakeHTMLElement extends FakeElement {}

  const fakeWindow = {
    addEventListener: (ev, fn) => {
      if (ev === 'keydown') registeredHandler = fn;
    },
    removeEventListener: (ev, fn) => {
      if (ev === 'keydown' && registeredHandler === fn) registeredHandler = null;
    },
  };

  const mod = { exports: {} };
  const fakeReact = {
    useEffect: (fn) => {
      fn();
    },
  };
  new Function('require', 'module', 'exports', 'window', 'Element', 'HTMLElement', outputText)(
    (id) => (id === 'react' ? fakeReact : require(id)),
    mod,
    mod.exports,
    fakeWindow,
    FakeElement,
    FakeHTMLElement
  );

  const promoted = [];
  const pages = [];
  let closedOverlay = 0;
  let exitedFs = 0;

  const slotMap = new Map([
    [10, { slotIndex: 10, platform: 'huya', roomId: '100', channelId: 'c10', bindingGeneration: 7 }],
    [11, { slotIndex: 11, platform: null, roomId: null, channelId: null, bindingGeneration: 1 }], // empty
  ]);

  const runHook = (overrides = {}) => {
    mod.exports.useStageDockHotkeys({
      enabled: true,
      pageSlots: [10, 11],
      slotMap,
      pageIndex: 1,
      pageCount: 3,
      pickerOpen: false,
      fullScreen: false,
      onPromoteSlot: (slot, gen) => promoted.push([slot, gen]),
      onChangePage: (p) => pages.push(p),
      onCloseOverlay: () => closedOverlay++,
      onExitFullScreen: () => exitedFs++,
      ...overrides,
    });
  };

  runHook();
  assert.ok(registeredHandler);

  const fire = (ev) => {
    let prevented = false;
    registeredHandler({
      key: '',
      defaultPrevented: false,
      isComposing: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      target: new FakeElement('DIV'),
      preventDefault: () => {
        prevented = true;
      },
      ...ev,
    });
    return prevented;
  };

  // Key '1' promotes pageSlots[0] = slot 10 with bindingGeneration 7
  assert.equal(fire({ key: '1' }), true);
  assert.deepEqual(promoted, [[10, 7]]);

  // Key '2' points to empty slot 11 -> ignored
  assert.equal(fire({ key: '2' }), false);

  // Repeat, modifiers, IME composing, or INPUT target -> all ignored
  assert.equal(fire({ key: '1', repeat: true }), false);
  assert.equal(fire({ key: '1', ctrlKey: true }), false);
  assert.equal(fire({ key: '1', isComposing: true }), false);
  assert.equal(fire({ key: '1', target: new FakeElement('INPUT') }), false);
  assert.equal(promoted.length, 1);

  // PageUp / PageDown flip page
  assert.equal(fire({ key: 'PageUp' }), true);
  assert.equal(fire({ key: 'PageDown' }), true);
  assert.deepEqual(pages, [0, 2]);

  // Escape dismisses picker first, or exits fullscreen
  runHook({ pickerOpen: true, fullScreen: true });
  assert.equal(fire({ key: 'Escape' }), true);
  assert.equal(closedOverlay, 1);
  assert.equal(exitedFs, 0);

  runHook({ pickerOpen: false, fullScreen: true });
  assert.equal(fire({ key: 'Escape' }), true);
  assert.equal(exitedFs, 1);
});

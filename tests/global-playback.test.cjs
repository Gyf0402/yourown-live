const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const {
  getPadVisiblePlayableSlotIndices,
  getVisiblePlayableSlotIndices,
  prunePausedSlots,
  prunePausedSlotsForSlots,
  resolveGlobalPlaybackState,
  resolveGlobalPlaybackStateForSlots,
  setSlotPaused,
  toggleGlobalPausedSlots,
  toggleGlobalPausedSlotsForSlots,
} = require('../dist-electron/shared/global-playback.js');

function makePane(slotIndex, url = null) {
  return {
    slotIndex,
    channelId: url ? `ch-${slotIndex}` : null,
    url,
    platform: url ? 'bilibili' : null,
    title: `画面 ${slotIndex + 1}`,
    muted: slotIndex !== 0,
    mode: 'pure',
  };
}

function makeSettings(overrides = {}) {
  return {
    layout: '2x2',
    stageDockCount: 2,
    panes: [0, 1, 2, 3].map((i) => makePane(i, null)),
    ...overrides,
  };
}

test('桌面端无可见可播画面或仅剩投屏挂起槽位时，全局暂停按钮禁用', () => {
  const empty = makeSettings();
  const emptyState = resolveGlobalPlaybackState(empty, new Set());
  assert.deepEqual(emptyState.playableSlotIndices, []);
  assert.equal(emptyState.canToggleGlobalPause, false);
  assert.equal(emptyState.allVisiblePaused, false);
  assert.equal(toggleGlobalPausedSlots(empty, new Set()).size, 0);

  // 槽位 0 正在投屏本机省流挂起，槽位 1 在 1x1 下不可见
  const castOnly = makeSettings({
    layout: '1x1',
    panes: [
      makePane(0, 'https://live.bilibili.com/100'),
      makePane(1, 'https://live.bilibili.com/200'),
      makePane(2, null),
      makePane(3, null),
    ],
  });
  const castState = resolveGlobalPlaybackState(castOnly, new Set(), 0);
  assert.deepEqual(castState.playableSlotIndices, []);
  assert.equal(castState.canToggleGlobalPause, false);
  assert.equal(castState.allVisiblePaused, false);
});

test('桌面端多屏一键全局暂停与一键全局恢复，仅作用于当前可见有内容槽位', () => {
  const settings = makeSettings({
    layout: '1x2',
    panes: [
      makePane(0, 'https://live.bilibili.com/100'),
      makePane(1, 'https://www.douyu.com/200'),
      makePane(2, 'https://www.huya.com/300'), // 1x2 不可见
      makePane(3, null),
    ],
  });

  assert.deepEqual(getVisiblePlayableSlotIndices(settings), [0, 1]);

  // 首次点击：暂停全部可见可播槽位
  const afterPause = toggleGlobalPausedSlots(settings, new Set());
  assert.deepEqual([...afterPause], [0, 1]);
  const pausedState = resolveGlobalPlaybackState(settings, afterPause);
  assert.equal(pausedState.canToggleGlobalPause, true);
  assert.equal(pausedState.allVisiblePaused, true);

  // 再次点击：全部恢复播放
  const afterResume = toggleGlobalPausedSlots(settings, afterPause);
  assert.equal(afterResume.size, 0);
  const resumedState = resolveGlobalPlaybackState(settings, afterResume);
  assert.equal(resumedState.canToggleGlobalPause, true);
  assert.equal(resumedState.allVisiblePaused, false);
});

test('全局暂停后手动恢复单个画面时，其余画面保持暂停且顶栏自动切回可暂停态', () => {
  const settings = makeSettings({
    layout: '2x2',
    panes: [
      makePane(0, 'https://live.bilibili.com/100'),
      makePane(1, 'https://www.douyu.com/200'),
      makePane(2, null),
      makePane(3, 'https://www.huya.com/400'),
    ],
  });

  let paused = toggleGlobalPausedSlots(settings, new Set());
  assert.deepEqual([...paused], [0, 1, 3]);

  // 用户手动恢复槽位 1
  paused = setSlotPaused(paused, 1, false);
  assert.deepEqual([...paused], [0, 3]);
  const partialState = resolveGlobalPlaybackState(settings, paused);
  assert.equal(partialState.canToggleGlobalPause, true);
  assert.equal(partialState.allVisiblePaused, false);

  // 此时再点一次全局按钮：统一暂停全部可见可播槽位（含刚恢复的槽位 1）
  paused = toggleGlobalPausedSlots(settings, paused);
  assert.deepEqual([...paused], [0, 1, 3]);
  assert.equal(resolveGlobalPlaybackState(settings, paused).allVisiblePaused, true);
});

test('逐个手动暂停全部可见画面后，顶栏识别为全部已暂停并支持一键恢复', () => {
  const settings = makeSettings({
    layout: 'stage',
    stageDockCount: 2,
    panes: [
      makePane(0, 'https://live.bilibili.com/100'),
      makePane(1, 'https://www.douyu.com/200'),
      makePane(2, null),
      makePane(3, null),
    ],
  });

  let paused = new Set();
  paused = setSlotPaused(paused, 0, true);
  assert.equal(resolveGlobalPlaybackState(settings, paused).allVisiblePaused, false);

  // 重复设置同一状态保持引用不变，避免多余重渲染
  const sameRef = setSlotPaused(paused, 0, true);
  assert.equal(sameRef, paused);

  paused = setSlotPaused(paused, 1, true);
  assert.equal(resolveGlobalPlaybackState(settings, paused).allVisiblePaused, true);

  const resumed = toggleGlobalPausedSlots(settings, paused);
  assert.equal(resumed.size, 0);
});

test('缩小布局、清空槽位或进入投屏挂起时，自动修剪失效的暂停槽位', () => {
  const full = makeSettings({
    layout: '2x2',
    panes: [
      makePane(0, 'https://live.bilibili.com/100'),
      makePane(1, 'https://www.douyu.com/200'),
      makePane(2, 'https://www.huya.com/300'),
      makePane(3, null),
    ],
  });

  const paused = new Set([0, 1, 2]);
  // 无失效槽位时保持原 Set 引用
  assert.equal(prunePausedSlots(full, paused, null), paused);

  // 切到 1x2，槽位 2 被隐藏应被修剪
  const shrunk = { ...full, layout: '1x2' };
  assert.deepEqual([...prunePausedSlots(shrunk, paused, null)], [0, 1]);

  // 槽位 0 进入投屏本机挂起，应被修剪
  assert.deepEqual([...prunePausedSlots(shrunk, paused, 0)], [1]);
});

test('Pad 端仅将可见且处于开播态（含省流挂起）的槽位纳入全局暂停与播放联动', () => {
  const slots = {
    0: { status: 'live', platform: 'bilibili', roomId: '100', playbackIntent: 'active' },
    1: { status: 'live', platform: 'douyu', roomId: '200', playbackIntent: 'suspended' },
    2: { status: 'offline', platform: 'huya', roomId: '300', playbackIntent: 'active' },
  };

  // 导播 1+2 可见 3 路，其中 0 和 1 有效，2 已下播
  const playable = getPadVisiblePlayableSlotIndices(3, slots);
  assert.deepEqual(playable, [0, 1]);

  let paused = toggleGlobalPausedSlotsForSlots(playable, new Set());
  assert.deepEqual([...paused], [0, 1]);
  assert.equal(resolveGlobalPlaybackStateForSlots(playable, paused).allVisiblePaused, true);

  // 单屏恢复槽位 0
  paused = setSlotPaused(paused, 0, false);
  assert.deepEqual([...paused], [1]);
  assert.equal(resolveGlobalPlaybackStateForSlots(playable, paused).allVisiblePaused, false);

  // 切到单屏（仅槽位 0 可见）：修剪掉不可见的槽位 1
  const singlePlayable = getPadVisiblePlayableSlotIndices(1, slots);
  assert.deepEqual(singlePlayable, [0]);
  paused = prunePausedSlotsForSlots(singlePlayable, paused);
  assert.equal(paused.size, 0);
});

function loadTsxModule(relPath, mocks) {
  const fullPath = path.join(__dirname, '..', 'src', relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', outputText);
  fn((spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
    throw new Error(`Unexpected require(${spec}) in ${relPath}`);
  }, mod, mod.exports);
  return mod.exports;
}

function createJsxMock() {
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
  return { jsx, jsxs: jsx, Fragment: Symbol('Fragment') };
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && 'children' in node.props) {
    findElements(node.props.children, predicate, out);
  }
  return out;
}

test('桌面端 TopBar 与 Pad 端 PadTopBar 均在全局静音旁渲染全局暂停/播放按钮并响应状态', () => {
  const jsxRuntime = createJsxMock();
  const iconStubs = new Proxy({}, { get: (_target, prop) => String(prop) });
  const reactMock = {
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  };

  global.window = { livehub: { platform: 'darwin' } };
  try {
    const { TopBar } = loadTsxModule('renderer/components/TopBar.tsx', {
      'react/jsx-runtime': jsxRuntime,
      react: reactMock,
      'lucide-react': iconStubs,
      '../../shared/platforms': {
        LAYOUT_CONFIGS: new Proxy({}, { get: () => ({ description: '布局' }) }),
        PLATFORM_LIST: [],
        formatBossKeyShortcut: () => '',
      },
      '../../shared/stage-layout': {
        MAX_STAGE_DOCK_SLOTS: 3,
        MIN_STAGE_DOCK_SLOTS: 1,
        clampStageDockCount: (v) => v ?? 2,
      },
      './DanmakuSettingsPopover': { DANMAKU_AREA_OPTIONS: [], DanmakuSettingsPopover: 'DanmakuSettingsPopover' },
      './LayoutGlyph': { LayoutGlyph: 'LayoutGlyph' },
      './LayoutPresetMenu': { LayoutPresetMenu: 'LayoutPresetMenu' },
      '../assets/app-icon.png': 'app-icon.png',
    });

    let toggledDesktop = 0;
    const desktopBaseProps = {
      settings: {
        layout: '1x2',
        sidebarCollapsed: false,
        alwaysOnTop: false,
        globalMuted: false,
        soloSlotIndex: null,
        autoHighestQuality: true,
        hideGiftEffects: true,
        danmakuEnabled: true,
        bossKeyShortcut: '',
        panes: [],
      },
      presetMenu: {},
      authStatus: {},
      onToggleSidebar: () => {},
      onChangeLayout: () => {},
      onChangeStageDockCount: () => {},
      onToggleGlobalPause: () => { toggledDesktop += 1; },
      onToggleGlobalMute: () => {},
      onToggleAlwaysOnTop: () => {},
      onEnterMiniMode: () => {},
      onToggleAutoQuality: () => {},
      onChangeStageQuality: () => {},
      onToggleCompactBuffer: () => {},
      onToggleHideGifts: () => {},
      onToggleVolumeNormalize: () => {},
      onToggleDanmaku: () => {},
      onChangeDanmakuArea: () => {},
      onChangeDanmakuOpacity: () => {},
      onChangeDanmakuFontSize: () => {},
      onChangeDanmakuSpeed: () => {},
      onChangeDanmakuMode: () => {},
      onChangeDanmakuBlockKeywords: () => {},
      onChangeDanmakuShowSuperChat: () => {},
      onCycleTheme: () => {},
      onBossHide: () => {},
      onOpenWatchStats: () => {},
      onOpenCastModal: () => {},
      onOpenLoginModal: () => {},
      onOpenUpdateModal: () => {},
    };

    const desktopTree = TopBar({
      ...desktopBaseProps,
      globalPaused: false,
      canToggleGlobalPause: true,
    });
    const topbarRight = findElements(desktopTree, (el) => el.props?.className === 'topbar-right')[0];
    assert.ok(topbarRight);
    const rightChildren = topbarRight.props.children.filter(Boolean);
    assert.equal(rightChildren[0].props['aria-label'], '全局暂停播放');
    assert.equal(rightChildren[0].props.disabled, false);
    assert.equal(rightChildren[0].props['aria-pressed'], false);
    assert.equal(rightChildren[1].props['aria-label'], '全局一键静音 / 恢复声音');
    rightChildren[0].props.onClick();
    assert.equal(toggledDesktop, 1);

    const desktopPausedTree = TopBar({
      ...desktopBaseProps,
      globalPaused: true,
      canToggleGlobalPause: true,
    });
    const pausedBtn = findElements(desktopPausedTree, (el) => el.props?.['aria-label'] === '全局恢复播放')[0];
    assert.ok(pausedBtn);
    assert.equal(pausedBtn.props['aria-pressed'], true);
    assert.match(pausedBtn.props.className, /\bactive\b/);

    const desktopDisabledTree = TopBar({
      ...desktopBaseProps,
      globalPaused: false,
      canToggleGlobalPause: false,
    });
    const disabledBtn = findElements(desktopDisabledTree, (el) => el.props?.['aria-label'] === '全局暂停播放')[0];
    assert.equal(disabledBtn.props.disabled, true);
  } finally {
    delete global.window;
  }

  const { PadTopBar } = loadTsxModule('pad/PadTopBar.tsx', {
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': iconStubs,
  });

  let toggledPad = 0;
  const padTree = PadTopBar({
    workspace: { layout: 'split-h', stageDockCount: 1, globalMuted: false },
    liveCount: 2,
    phase: 'connected',
    globalPaused: true,
    canTogglePause: true,
    onLibrary: () => {},
    onLayout: () => {},
    onTogglePause: () => { toggledPad += 1; },
    onMute: () => {},
    onLock: () => {},
    onImmersive: () => {},
  });
  const padActions = findElements(padTree, (el) => el.props?.className === 'pad-topbar-actions')[0];
  assert.ok(padActions);
  const actionChildren = padActions.props.children.filter(Boolean);
  assert.equal(actionChildren[1].props['aria-label'], '全局恢复播放');
  assert.equal(actionChildren[1].props['aria-pressed'], true);
  assert.equal(actionChildren[1].props.disabled, false);
  assert.equal(actionChildren[2].props['aria-label'], '全局静音');
  actionChildren[1].props.onClick();
  assert.equal(toggledPad, 1);
});

test('CastServer 开发态代理白名单放行 /src/shared/global-playback 供 Pad 端加载', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'cast-server.ts'), 'utf8');
  assert.match(source, /'\/src\/shared\/global-playback'/);
});

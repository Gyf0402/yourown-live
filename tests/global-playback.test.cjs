const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const {
  buildWebviewHasPlayingMediaScript,
  buildWebviewPauseMediaScript,
  buildWebviewResumeMediaScript,
  getPadVisiblePlayableSlotIndices,
  getVisiblePlayableSlotIndices,
  parseWebviewPauseMediaResult,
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

test('自定义分屏与稀疏槽位导播台按真实可见槽位顺序计算并修剪全局暂停集合', () => {
  const panes = [0, 1, 2, 3, 4, 5].map((i) =>
    makePane(i, [0, 1, 4, 5].includes(i) ? `https://live.bilibili.com/${100 + i}` : null)
  );
  // 自定义分屏仅显示稀疏槽位 0 与 5（槽位 1、4 有内容但不在自定义树中）
  const customSettings = {
    layout: 'custom',
    stageDockCount: 2,
    panes,
    customLayout: {
      type: 'split',
      id: 'root',
      direction: 'horizontal',
      ratio: 0.5,
      first: { type: 'leaf', id: 'l0', slotIndex: 0 },
      second: { type: 'leaf', id: 'l5', slotIndex: 5 },
    },
  };
  assert.deepEqual(getVisiblePlayableSlotIndices(customSettings), [0, 5]);
  const customPaused = toggleGlobalPausedSlots(customSettings, new Set());
  assert.deepEqual([...customPaused], [0, 5]);
  assert.equal(resolveGlobalPlaybackState(customSettings, customPaused).allVisiblePaused, true);
  assert.deepEqual([...prunePausedSlots(customSettings, new Set([0, 1, 4, 5]))], [0, 5]);

  // 导播台稀疏 stageDockOrder：主屏 4 + 副屏 [0, 5]，槽位 1 不可见
  const stageSettings = {
    layout: 'stage',
    stageDockCount: 2,
    stageMainSlotIndex: 4,
    stageDockOrder: [0, 5],
    panes,
  };
  assert.deepEqual(getVisiblePlayableSlotIndices(stageSettings), [4, 0, 5]);
  assert.deepEqual([...prunePausedSlots(stageSettings, new Set([0, 1, 4, 5]))], [0, 4, 5]);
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
      '../../shared/custom-layout': {
        CUSTOM_LAYOUT_TEMPLATES: [],
      },
      '../../shared/platforms': {
        LAYOUT_CONFIGS: new Proxy({}, { get: () => ({ description: '布局' }) }),
        PLATFORM_LIST: [],
        formatBossKeyShortcut: () => '',
      },
      '../../shared/stage-layout': {
        MAX_STAGE_DOCK_SLOTS: 23,
        MIN_STAGE_DOCK_SLOTS: 1,
        resolveStageDockOrder: () => [1, 2],
      },
      './DanmakuSettingsPopover': { DANMAKU_AREA_OPTIONS: [], DanmakuSettingsPopover: 'DanmakuSettingsPopover' },
      './LayoutGlyph': { CustomTemplateGlyph: 'CustomTemplateGlyph', LayoutGlyph: 'LayoutGlyph' },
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

function createMockMediaElement(options = {}) {
  const listeners = new Map();
  const attrs = {};
  if (typeof options.srcAttr === 'string') attrs.src = options.srcAttr;
  else if (typeof options.src === 'string') attrs.src = options.src;

  const media = {
    tagName: (options.tagName || 'VIDEO').toUpperCase(),
    paused: options.paused ?? false,
    ended: options.ended ?? false,
    readyState: options.readyState ?? 4,
    autoplay: options.autoplay ?? false,
    currentTime: options.currentTime ?? 0,
    played: options.played ?? { length: options.currentTime > 0 ? 1 : 0 },
    currentSrc: options.currentSrc ?? options.src ?? '',
    src: options.src ?? '',
    srcObject: options.srcObject ?? null,
    pauseCalls: 0,
    playCalls: 0,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    setAttribute(name, val) {
      attrs[name] = String(val);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn({ type, target: media });
      }
    },
    pause() {
      media.pauseCalls += 1;
      const wasPlaying = !media.paused;
      media.paused = true;
      if (wasPlaying && options.syncPauseEvent !== false) {
        media.dispatchEvent('pause');
      }
    },
    play() {
      media.playCalls += 1;
      media.paused = false;
      media.ended = false;
      if (options.syncPlayEvent !== false) {
        media.dispatchEvent('play');
      }
      return Promise.resolve();
    },
  };
  return media;
}

function createMockDocument({ media = [], iframes = [] } = {}) {
  return {
    media,
    iframes,
    querySelectorAll(selector) {
      if (selector === 'iframe') return [...this.iframes];
      if (selector === 'video, audio') return [...this.media];
      return [];
    },
  };
}

function runInMockDoc(doc, script) {
  return vm.runInNewContext(script, { document: doc });
}

test('WebView 原本就处于暂停的视频在全局暂停与全局恢复后不会被误播（PR #26 审核回归）', () => {
  const pausedVideo = createMockMediaElement({
    tagName: 'VIDEO',
    paused: true,
    readyState: 4,
    src: 'https://example.com/vod.mp4',
  });
  const doc = createMockDocument({ media: [pausedVideo] });

  const pauseRes = parseWebviewPauseMediaResult(runInMockDoc(doc, buildWebviewPauseMediaScript(1)));
  assert.deepEqual(pauseRes, {
    pausedCount: 0,
    adoptedCount: 0,
    alreadyPausedCount: 1,
    pendingAutoplayCount: 0,
    playingCount: 0,
  });
  assert.equal(pausedVideo.pauseCalls, 0);
  assert.equal(pausedVideo.paused, true);

  const resumed = runInMockDoc(doc, buildWebviewResumeMediaScript(1));
  assert.equal(resumed, 0);
  assert.equal(pausedVideo.playCalls, 0);
  assert.equal(pausedVideo.paused, true);
});

test('WebView 准确区分 preload=none、待自动播放与已播过再暂停的 autoplay 媒体', () => {
  const preloadNone = createMockMediaElement({
    paused: true,
    readyState: 0,
    autoplay: false,
    src: 'https://example.com/lazy.mp4',
  });
  const bufferingAutoplay = createMockMediaElement({
    paused: true,
    readyState: 1,
    autoplay: true,
    currentTime: 0,
    played: { length: 0 },
    src: 'https://example.com/live.flv',
  });
  const userPausedAutoplay = createMockMediaElement({
    paused: true,
    readyState: 4,
    autoplay: true,
    currentTime: 18.2,
    src: 'https://example.com/watched-live.flv',
  });
  const doc = createMockDocument({
    media: [preloadNone, bufferingAutoplay, userPausedAutoplay],
  });

  const pauseRes = parseWebviewPauseMediaResult(runInMockDoc(doc, buildWebviewPauseMediaScript(1)));
  assert.equal(pauseRes.pausedCount, 0);
  assert.equal(pauseRes.alreadyPausedCount, 2);
  assert.equal(pauseRes.pendingAutoplayCount, 1);

  assert.equal(runInMockDoc(doc, buildWebviewResumeMediaScript(1)), 0);
  assert.equal(preloadNone.playCalls, 0);
  assert.equal(bufferingAutoplay.playCalls, 0);
  assert.equal(userPausedAutoplay.playCalls, 0);
});

test('WebView 混合媒体与嵌套同源/跨源 iframe 仅暂停与恢复本次操作暂停的媒体', () => {
  const playingVideo = createMockMediaElement({ paused: false, src: 'https://example.com/main.mp4' });
  const originallyPausedVideo = createMockMediaElement({ paused: true, src: 'https://example.com/paused.mp4' });
  const endedVideo = createMockMediaElement({ paused: true, ended: true, src: 'https://example.com/ended.mp4' });
  const nestedPlayingAudio = createMockMediaElement({
    tagName: 'AUDIO',
    paused: false,
    src: 'https://example.com/bgm.mp3',
  });
  const nestedPausedVideo = createMockMediaElement({ paused: true, src: 'https://example.com/sub.mp4' });

  const nestedDoc = createMockDocument({ media: [nestedPlayingAudio, nestedPausedVideo] });
  const middleDoc = createMockDocument({ iframes: [{ contentDocument: nestedDoc }] });
  const crossOriginIframe = {
    get contentDocument() {
      throw new Error('SecurityError');
    },
  };
  const mainDoc = createMockDocument({
    media: [playingVideo, originallyPausedVideo, endedVideo],
    iframes: [{ contentDocument: middleDoc }, crossOriginIframe],
  });
  // 注入循环引用验证 collectDocs 不会死循环
  nestedDoc.iframes.push({ contentDocument: mainDoc });

  const pauseRes = parseWebviewPauseMediaResult(runInMockDoc(mainDoc, buildWebviewPauseMediaScript(1)));
  assert.equal(pauseRes.pausedCount, 2);
  assert.equal(pauseRes.alreadyPausedCount, 2);
  assert.equal(playingVideo.pauseCalls, 1);
  assert.equal(nestedPlayingAudio.pauseCalls, 1);
  assert.equal(originallyPausedVideo.pauseCalls, 0);
  assert.equal(endedVideo.pauseCalls, 0);
  assert.equal(nestedPausedVideo.pauseCalls, 0);
  assert.equal(runInMockDoc(mainDoc, buildWebviewHasPlayingMediaScript()), false);

  const resumed = runInMockDoc(mainDoc, buildWebviewResumeMediaScript(1));
  assert.equal(resumed, 2);
  assert.equal(playingVideo.playCalls, 1);
  assert.equal(nestedPlayingAudio.playCalls, 1);
  assert.equal(originallyPausedVideo.playCalls, 0);
  assert.equal(endedVideo.playCalls, 0);
  assert.equal(nestedPausedVideo.playCalls, 0);
  assert.equal(runInMockDoc(mainDoc, buildWebviewHasPlayingMediaScript()), true);
});

test('WebView 同页双媒体部分手动恢复后再次全局暂停应保留另一路归属并一同恢复', () => {
  const mediaA = createMockMediaElement({ paused: false, src: 'https://example.com/a.mp4' });
  const mediaB = createMockMediaElement({ paused: false, src: 'https://example.com/b.mp4' });
  const doc = createMockDocument({ media: [mediaA, mediaB] });

  assert.equal(parseWebviewPauseMediaResult(runInMockDoc(doc, buildWebviewPauseMediaScript(1))).pausedCount, 2);
  // 用户手动恢复 A，B 仍保持全局暂停态
  mediaA.play();
  assert.equal(mediaA.paused, false);
  assert.equal(mediaB.paused, true);

  // 再次全局暂停：暂停 A，并继承 B 的全局暂停归属到 op2
  const pause2 = parseWebviewPauseMediaResult(runInMockDoc(doc, buildWebviewPauseMediaScript(2)));
  assert.equal(pause2.pausedCount, 1);
  assert.equal(pause2.adoptedCount, 1);
  assert.equal(pause2.alreadyPausedCount, 0);

  // 最终全局恢复：A 和 B 均应恢复
  assert.equal(runInMockDoc(doc, buildWebviewResumeMediaScript(2)), 2);
  assert.equal(mediaA.paused, false);
  assert.equal(mediaB.paused, false);
});

test('WebView 媒体元素复用换源、事件队列顺序与乱序 resume 均严格隔离归属标记', () => {
  // 1) SPA 复用同一 <video> 切换资源（emptied 与 srcObject 变化）
  const reused = createMockMediaElement({ paused: false, src: 'https://example.com/room-a.flv' });
  const doc1 = createMockDocument({ media: [reused] });
  assert.equal(parseWebviewPauseMediaResult(runInMockDoc(doc1, buildWebviewPauseMediaScript(1))).pausedCount, 1);
  reused.src = 'https://example.com/room-b.flv';
  reused.currentSrc = 'https://example.com/room-b.flv';
  reused.setAttribute('src', 'https://example.com/room-b.flv');
  reused.dispatchEvent('emptied');
  assert.equal(runInMockDoc(doc1, buildWebviewResumeMediaScript(1)), 0);
  assert.equal(reused.playCalls, 0);

  // 无 emptied 事件仅变更 srcObject 时也应拒绝继承与恢复
  const mse = createMockMediaElement({ paused: false, srcObject: { id: 'stream-a' } });
  const doc2 = createMockDocument({ media: [mse] });
  assert.equal(parseWebviewPauseMediaResult(runInMockDoc(doc2, buildWebviewPauseMediaScript(1))).pausedCount, 1);
  mse.srcObject = { id: 'stream-b' };
  const pause2 = parseWebviewPauseMediaResult(runInMockDoc(doc2, buildWebviewPauseMediaScript(2)));
  assert.equal(pause2.adoptedCount, 0);
  assert.equal(pause2.alreadyPausedCount, 1);
  assert.equal(runInMockDoc(doc2, buildWebviewResumeMediaScript(2)), 0);

  // 2) 事件顺序：暂停前已排队的 play 在 pause 事件前到达不应清标记；pause 事件之后 play->pause 应清标记
  const queued = createMockMediaElement({
    paused: false,
    src: 'https://example.com/q.mp4',
    syncPauseEvent: false,
    syncPlayEvent: false,
  });
  const doc3 = createMockDocument({ media: [queued] });
  assert.equal(parseWebviewPauseMediaResult(runInMockDoc(doc3, buildWebviewPauseMediaScript(1))).pausedCount, 1);
  // 模拟暂停前排队的旧 play 在 pause 之前送达（此时 paused === true 且未收到 own pause）
  queued.dispatchEvent('play');
  queued.dispatchEvent('pause');
  assert.equal(runInMockDoc(doc3, buildWebviewResumeMediaScript(1)), 1);
  assert.equal(queued.playCalls, 1);

  // 再次全局暂停并完成 own pause 事件，随后页面立即 play() + pause()，排队 play 到达时 paused 虽为 true 仍应撤销标记
  assert.equal(parseWebviewPauseMediaResult(runInMockDoc(doc3, buildWebviewPauseMediaScript(2))).pausedCount, 1);
  queued.dispatchEvent('pause');
  queued.paused = false;
  queued.paused = true;
  queued.dispatchEvent('play');
  assert.equal(runInMockDoc(doc3, buildWebviewResumeMediaScript(2)), 0);

  // 3) 乱序旧 resume(1) 不能删掉 op2 的有效标记
  const ordered = createMockMediaElement({ paused: false, src: 'https://example.com/o.mp4' });
  const doc4 = createMockDocument({ media: [ordered] });
  assert.equal(parseWebviewPauseMediaResult(runInMockDoc(doc4, buildWebviewPauseMediaScript(2))).pausedCount, 1);
  assert.equal(runInMockDoc(doc4, buildWebviewResumeMediaScript(1)), 0);
  assert.equal(runInMockDoc(doc4, buildWebviewResumeMediaScript(2)), 1);
  assert.equal(ordered.playCalls, 1);
});

const repoRoot = path.resolve(__dirname, '..');

function loadLivePaneModule(replacements = {}, globals = {}) {
  const file = path.join(repoRoot, 'src', 'renderer', 'components', 'LivePane.tsx');
  const localRequire = createRequire(file);
  const mod = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const scopedRequire = (id) => {
    if (Object.hasOwn(replacements, id)) return replacements[id];
    if (id === '../playback/usePlaybackLease') {
      return {
        usePlaybackLease: () => ({ leaseId: null, granted: true, waiting: false, blockedReason: null }),
      };
    }
    if (id === '../hooks/usePanePointerIdle') {
      return {
        hasPaneInteractiveDomLock: () => false,
        usePanePointerIdle: () => ({
          isIdle: false,
          isIdleRef: { current: false },
          isHoveredRef: { current: false },
          setLock: () => {},
          setDragLocked: () => {},
          notifyExternalActivity: () => {},
          handlers: {
            onMouseEnter: () => {},
            onMouseLeave: () => {},
            onMouseMove: () => {},
            onPointerDownCapture: () => {},
            onWheelCapture: () => {},
            onFocusCapture: () => {},
            onBlurCapture: () => {},
            onKeyDownCapture: () => {},
          },
        }),
      };
    }
    if (id.startsWith('../shared/') || id.startsWith('../../shared/')) {
      return require(path.join(repoRoot, 'dist-electron', 'shared', `${path.basename(id)}.js`));
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(
    scopedRequire,
    mod,
    mod.exports,
    ...Object.values(globals)
  );
  return mod.exports;
}

function createComponentHarness() {
  let hookIdx = 0;
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  const layoutEffects = [];
  let dirty = false;

  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((d, idx) => !Object.is(d, prev[idx]));

  const hooks = {
    memo: (fn) => fn,
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [
        states[i],
        (next) => {
          const value = typeof next === 'function' ? next(states[i]) : next;
          if (!Object.is(states[i], value)) {
            states[i] = value;
            dirty = true;
          }
        },
      ];
    },
    useRef: (init) => {
      const i = hookIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useMemo: (fn, deps) => {
      const i = hookIdx++;
      if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useCallback: (fn, deps) => {
      const i = hookIdx++;
      if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
        memos[i] = { value: fn, deps };
      }
      return memos[i].value;
    },
    useLayoutEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = layoutEffects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        layoutEffects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    useEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = effects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
  };

  function runEffectList(list) {
    for (const entry of list) {
      if (!entry || !entry.pending) continue;
      entry.pending = false;
      if (typeof entry.cleanup === 'function') entry.cleanup();
      const cleanup = entry.fn();
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function render(Component, props, onTree) {
    let tree = null;
    for (let pass = 0; pass < 12; pass += 1) {
      dirty = false;
      hookIdx = 0;
      tree = Component(props);
      if (onTree) onTree(tree);
      runEffectList(layoutEffects);
      runEffectList(effects);
      if (!dirty) break;
    }
    return tree;
  }

  function unmount() {
    for (const list of [layoutEffects, effects]) {
      for (const entry of list) {
        if (typeof entry?.cleanup === 'function') entry.cleanup();
        if (entry) entry.cleanup = undefined;
      }
    }
  }

  return { hooks, render, unmount };
}

function makeScriptableWebview(initialUrl, initialDoc) {
  let currentUrl = initialUrl;
  let currentDoc = initialDoc;
  const listeners = new Map();
  const pendingScripts = [];
  const executedScripts = [];
  let deferScripts = false;
  let reloadCalls = 0;

  return {
    executedScripts,
    pendingScripts,
    get reloadCalls() {
      return reloadCalls;
    },
    setDeferScripts(flag) {
      deferScripts = flag;
    },
    setDocument(doc) {
      currentDoc = doc;
    },
    flushNextScript() {
      const next = pendingScripts.shift();
      if (!next) return false;
      next.run();
      return true;
    },
    flushAllScripts() {
      while (pendingScripts.length > 0) {
        pendingScripts.shift().run();
      }
    },
    getURL() {
      return currentUrl;
    },
    loadURL(url) {
      currentUrl = url;
      return Promise.resolve();
    },
    reload() {
      reloadCalls += 1;
    },
    setAudioMuted() {},
    getZoomFactor() {
      return 1;
    },
    setZoomFactor() {},
    canGoBack() {
      return false;
    },
    canGoForward() {
      return false;
    },
    getWebContentsId() {
      return 77;
    },
    getBoundingClientRect() {
      return { width: 800, height: 450 };
    },
    insertCSS() {
      return Promise.resolve();
    },
    send() {},
    executeJavaScript(code) {
      executedScripts.push(code);
      const targetDoc = currentDoc;
      if (!deferScripts) {
        return Promise.resolve(runInMockDoc(targetDoc, code));
      }
      return new Promise((resolve, reject) => {
        pendingScripts.push({
          code,
          run() {
            try {
              resolve(runInMockDoc(targetDoc, code));
            } catch (err) {
              reject(err);
            }
          },
        });
      });
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, payload = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(payload);
      }
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createLivePaneTestSession({ paneOverrides = {}, initialDoc, initialPaused = false } = {}) {
  const harness = createComponentHarness();
  let fakeNow = 1_000_000;
  const origNow = Date.now;
  Date.now = () => fakeNow;

  const fakeWindow = {
    innerWidth: 1280,
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    livehub: {
      registerFreeWebContents: () => Promise.resolve(),
      wakeWebview: () => Promise.resolve(),
      stopDanmaku: () => Promise.resolve(),
    },
  };

  const { LivePane } = loadLivePaneModule(
    {
      react: harness.hooks,
      '../codec-probe': { getClientFlvCodecCapabilities: () => ['avc'], supportsMseHevc: () => false },
      '../watch-stats-tracker': { watchStatsTracker: { clearSlot: () => {}, updateSlot: () => {} } },
      './DirectPlayer': { DirectPlayer: () => null },
      './MiniWindowControls': { MiniWindowControls: () => null },
    },
    {
      window: fakeWindow,
      document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    }
  );

  const pausedChanges = [];
  const panePrefUpdates = [];
  let isPaused = initialPaused;
  let webview = makeScriptableWebview(paneOverrides.url || 'https://example.com/', initialDoc);
  let lastWebviewKey = null;
  let nextDocFactory = null;

  const attachWebviewRef = (tree) => {
    const els = findElements(tree, (el) => el.type === 'webview');
    if (els.length > 0) {
      if (lastWebviewKey !== null && els[0].key !== lastWebviewKey) {
        const doc = nextDocFactory ? nextDocFactory() : createMockDocument();
        webview = makeScriptableWebview(els[0].props.src, doc);
      }
      lastWebviewKey = els[0].key;
      if (typeof els[0].props?.ref === 'function') els[0].props.ref(webview);
    }
  };

  const noop = () => {};
  let props = {
    pane: {
      slotIndex: 0,
      channelId: 'web-0',
      url: 'https://example.com/',
      platform: 'web',
      title: '测试网页',
      muted: false,
      mode: 'full',
      volume: 1,
      webUserAgentMode: 'desktop',
      ...paneOverrides,
    },
    isActive: true,
    isMaximized: false,
    isHiddenByMaximize: false,
    isMiniTarget: false,
    isHiddenByMini: false,
    isPlayerFullscreen: false,
    effectiveMuted: false,
    isPlatformLoggedIn: false,
    platformReloadEpoch: 0,
    isObscured: false,
    canMaximize: false,
    bossHidden: false,
    authStatus: {
      huya: { loggedIn: false },
      bilibili: { loggedIn: false },
      douyu: { loggedIn: false },
      douyin: { loggedIn: false },
      xiaohongshu: { loggedIn: false },
    },
    reloadEpochs: { huya: 0, bilibili: 0, douyu: 0, douyin: 0, xiaohongshu: 0 },
    slotReloadTick: 0,
    channelOptions: [],
    webviewPreloadPath: '/fake/preload.js',
    autoHighestQuality: true,
    hideGiftEffects: true,
    danmakuEnabled: false,
    danmakuArea: 'half',
    danmakuOpacity: 0.85,
    danmakuFontSize: 18,
    danmakuSpeed: 'normal',
    danmakuMode: 'scroll',
    danmakuBlockKeywords: [],
    danmakuShowSuperChat: true,
    globalMuted: false,
    isSolo: false,
    hasSolo: false,
    isPaused,
    onPausedChange: (slotIndex, nextPaused) => {
      pausedChanges.push([slotIndex, nextPaused]);
      isPaused = nextPaused;
      props = { ...props, isPaused };
    },
    onSelectPane: noop,
    onToggleMaximize: noop,
    onToggleFullscreen: noop,
    onWebviewHtmlFullscreenChange: noop,
    onDetectedCategory: noop,
    onBookmarkFromPane: noop,
    getPaneNavigationGeneration: () => 1,
    onLoadUrlInPane: noop,
    onLoadChannelInPane: noop,
    onSelectChannelId: noop,
    onToggleMute: noop,
    onToggleSolo: noop,
    onToggleMode: noop,
    onUpdateTitle: noop,
    onUpdatePanePrefs: (slotIndex, patch) => {
      panePrefUpdates.push([slotIndex, patch]);
      props = { ...props, pane: { ...props.pane, ...patch } };
    },
    onChangeRoomPlaybackDelay: noop,
    onClearPane: noop,
    onSwapPanes: noop,
    onLoginPlatform: noop,
    onChangeDanmakuArea: noop,
    onChangeDanmakuOpacity: noop,
    onChangeDanmakuFontSize: noop,
    onChangeDanmakuSpeed: noop,
    onChangeDanmakuMode: noop,
    onChangeDanmakuBlockKeywords: noop,
    onChangeDanmakuShowSuperChat: noop,
  };

  let lastTree = null;
  const render = (patch = {}) => {
    props = { ...props, ...patch };
    if ('isPaused' in patch) isPaused = patch.isPaused;
    lastTree = harness.render(LivePane, props, attachWebviewRef);
    return lastTree;
  };

  return {
    get webview() {
      return webview;
    },
    get isPaused() {
      return isPaused;
    },
    get tree() {
      return lastTree;
    },
    pausedChanges,
    panePrefUpdates,
    setNextDocFactory(fn) {
      nextDocFactory = fn;
    },
    advanceTime(ms) {
      fakeNow += ms;
    },
    render,
    cleanup() {
      harness.unmount();
      Date.now = origNow;
    },
  };
}

test('LivePane 状态机：原本暂停视频（含 preload=none）不被误播且手动播放不被劫持', async () => {
  const lazyVideo = createMockMediaElement({
    paused: true,
    readyState: 0,
    autoplay: false,
    src: 'https://example.com/lazy.mp4',
  });
  const doc = createMockDocument({ media: [lazyVideo] });
  const session = createLivePaneTestSession({ initialDoc: doc });
  try {
    session.render();
    session.webview.emit('dom-ready');
    session.render();

    // 全局暂停 -> 全局恢复：不触发播放
    session.render({ isPaused: true });
    await flushMicrotasks();
    assert.equal(lazyVideo.pauseCalls, 0);

    session.render({ isPaused: false });
    await flushMicrotasks();
    assert.equal(lazyVideo.playCalls, 0);
    assert.equal(lazyVideo.paused, true);

    // 再次全局暂停，1 秒后用户手动点击播放：不应被重新暂停，且同步取消槽位暂停
    session.render({ isPaused: true });
    await flushMicrotasks();
    session.advanceTime(1000);
    lazyVideo.play();
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    session.render();

    assert.equal(lazyVideo.pauseCalls, 0);
    assert.equal(lazyVideo.paused, false);
    assert.deepEqual(session.pausedChanges.at(-1), [0, false]);
  } finally {
    session.cleanup();
  }

  // 边界 2：文档已加载 21 秒且尚无媒体元素，0/0 暂停 IPC 未返回前收到手动播放，不得绕过 8 秒窗口重新暂停
  const lateDoc = createMockDocument({ media: [] });
  const lateSession = createLivePaneTestSession({ initialDoc: lateDoc });
  try {
    lateSession.render();
    lateSession.webview.emit('dom-ready');
    lateSession.render();

    lateSession.advanceTime(21_000);
    lateSession.webview.setDeferScripts(true);
    lateSession.render({ isPaused: true });
    assert.equal(lateSession.webview.pendingScripts.length, 1);

    const lateVideo = createMockMediaElement({ paused: false, src: 'https://example.com/late.mp4' });
    // 先释放 0/0 暂停（在 lateVideo 尚未插入时执行），但在其回调落地前用户已插入并手动播放 lateVideo
    lateSession.webview.emit('media-started-playing');
    assert.equal(lateSession.webview.flushNextScript(), true); // 执行旧空文档上的 pause(1) -> 0/0
    lateDoc.media = [lateVideo];
    await flushMicrotasks();
    // 应进入 hasPlaying 核验而非重试 pause(1)
    assert.equal(lateSession.webview.flushNextScript(), true);
    await flushMicrotasks();
    lateSession.render();

    assert.equal(lateVideo.pauseCalls, 0);
    assert.equal(lateVideo.paused, false);
    assert.equal(lateSession.isPaused, false);
    assert.deepEqual(lateSession.pausedChanges.at(-1), [0, false]);
  } finally {
    lateSession.cleanup();
  }
});

test('LivePane 状态机：待自动播放媒体定向拦截，不影响同页原本暂停视频的手动播放', async () => {
  const manualVideo = createMockMediaElement({
    paused: true,
    readyState: 4,
    autoplay: false,
    src: 'https://example.com/vod.mp4',
  });
  const autoVideo = createMockMediaElement({
    paused: true,
    readyState: 1,
    autoplay: true,
    currentTime: 0,
    played: { length: 0 },
    src: 'https://example.com/live.flv',
  });
  const doc = createMockDocument({ media: [manualVideo, autoVideo] });
  const session = createLivePaneTestSession({ initialDoc: doc });
  try {
    session.render();
    session.webview.emit('dom-ready');
    session.render();

    // 场景 A：全局暂停后 autoplay 缓冲完成自动起播 -> 被定向暂停，随后全局恢复仅播放 autoVideo
    session.render({ isPaused: true });
    await flushMicrotasks();
    session.advanceTime(900);
    autoVideo.play();
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    session.render();
    assert.equal(autoVideo.paused, true);
    assert.equal(autoVideo.pauseCalls, 1);
    assert.equal(session.isPaused, true);

    session.render({ isPaused: false });
    await flushMicrotasks();
    assert.equal(autoVideo.paused, false);
    assert.equal(manualVideo.paused, true);
    assert.equal(manualVideo.playCalls, 0);

    // 场景 B：重置 autoVideo 为未播放待自动播放态；全局暂停期间用户手动播 manualVideo -> 尊重用户播放
    const autoVideo2 = createMockMediaElement({
      paused: true,
      readyState: 1,
      autoplay: true,
      currentTime: 0,
      played: { length: 0 },
      src: 'https://example.com/live2.flv',
    });
    doc.media = [manualVideo, autoVideo2];
    session.render({ isPaused: true });
    await flushMicrotasks();
    session.advanceTime(500);
    manualVideo.play();
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    session.render();

    assert.equal(manualVideo.paused, false);
    assert.equal(manualVideo.pauseCalls, 0);
    assert.equal(session.isPaused, false);
    assert.deepEqual(session.pausedChanges.at(-1), [0, false]);
  } finally {
    session.cleanup();
  }
});

test('LivePane 状态机：同页双媒体部分手动播放、快速手动播放与慢速暂停 IPC 均保持状态一致', async () => {
  const mediaA = createMockMediaElement({ paused: false, src: 'https://example.com/a.mp4' });
  const mediaB = createMockMediaElement({ paused: false, src: 'https://example.com/b.mp4' });
  const doc = createMockDocument({ media: [mediaA, mediaB] });
  const session = createLivePaneTestSession({ initialDoc: doc });
  try {
    session.render();
    session.webview.emit('dom-ready');
    session.render();

    // 1) 暂停完成后仅 180ms 用户快速手动播放 A -> 通过 hasPlaying 核验立即同步未暂停，再全局暂停+恢复两路均恢复
    session.render({ isPaused: true });
    await flushMicrotasks();
    assert.equal(mediaA.paused, true);
    assert.equal(mediaB.paused, true);

    session.advanceTime(180);
    mediaA.play();
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    session.render();
    assert.equal(session.isPaused, false);
    assert.deepEqual(session.pausedChanges.at(-1), [0, false]);

    session.render({ isPaused: true });
    await flushMicrotasks();
    assert.equal(mediaA.paused, true);
    assert.equal(mediaB.paused, true);

    session.render({ isPaused: false });
    await flushMicrotasks();
    assert.equal(mediaA.paused, false);
    assert.equal(mediaB.paused, false);

    // 2) 暂停完成后 20ms 收到暂停前的旧 media-started-playing（此时实际已暂停）-> 不误取消暂停
    session.render({ isPaused: true });
    await flushMicrotasks();
    session.advanceTime(20);
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    session.render();
    assert.equal(session.isPaused, true);
    session.render({ isPaused: false });
    await flushMicrotasks();

    // 3) 慢速暂停 IPC（650ms）：期间 610ms 收到旧播放事件不应清空暂停态，暂停完成后仍保持暂停并可恢复
    session.webview.setDeferScripts(true);
    session.render({ isPaused: true });
    session.advanceTime(610);
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    assert.equal(session.isPaused, true);

    session.advanceTime(40);
    assert.equal(session.webview.flushNextScript(), true); // pause IPC 完成
    await flushMicrotasks();
    assert.equal(session.webview.flushNextScript(), true); // hasPlaying 核验完成（返回 false）
    await flushMicrotasks();
    session.render();
    assert.equal(mediaA.paused, true);
    assert.equal(mediaB.paused, true);
    assert.equal(session.isPaused, true);

    session.webview.setDeferScripts(false);
    session.render({ isPaused: false });
    await flushMicrotasks();
    assert.equal(mediaA.paused, false);
    assert.equal(mediaB.paused, false);
  } finally {
    session.cleanup();
  }
});

test('LivePane 状态机：登录刷新与晚到旧文档回调按文档代次隔离，UA 切换保留全局暂停意图', async () => {
  // 1) 登录态变更触发 el.reload()（pane.url 不变且 domReady 原已为 true）与旧文档 0/0 晚到回调
  const oldDoc = createMockDocument({ media: [] });
  const session = createLivePaneTestSession({
    paneOverrides: {
      url: 'https://live.bilibili.com/3001',
      platform: 'bilibili',
      mode: 'full',
    },
    initialDoc: oldDoc,
  });
  try {
    session.render();
    session.webview.emit('dom-ready');
    session.render();

    // 开启延迟执行，模拟旧文档 pause(1) 仍在路上时发生登录刷新
    session.webview.setDeferScripts(true);
    session.render({ isPaused: true });
    assert.equal(session.webview.pendingScripts.length, 1);

    // platformReloadEpoch 递增触发 reload -> 新文档加载（含一个播放中视频与一个原本暂停视频）
    const newPlaying = createMockMediaElement({ paused: false, src: 'https://live.bilibili.com/live.flv' });
    const newPaused = createMockMediaElement({ paused: true, readyState: 4, src: 'https://live.bilibili.com/preview.mp4' });
    const newDoc = createMockDocument({ media: [newPlaying, newPaused] });
    session.render({
      platformReloadEpoch: 1,
      reloadEpochs: { huya: 0, bilibili: 1, douyu: 0, douyin: 0, xiaohongshu: 0 },
    });
    assert.equal(session.webview.reloadCalls, 1);

    session.webview.setDocument(newDoc);
    session.webview.emit('did-navigate', { isMainFrame: true, url: 'https://live.bilibili.com/3001' });
    session.webview.emit('dom-ready');
    session.render();

    // 先释放旧文档晚到的 0/0 回调，再释放新文档的暂停脚本
    assert.equal(session.webview.flushNextScript(), true);
    await flushMicrotasks();
    assert.equal(session.webview.flushNextScript(), true);
    await flushMicrotasks();
    session.render();

    assert.equal(newPlaying.paused, true);
    assert.equal(newPaused.pauseCalls, 0);
    assert.equal(session.isPaused, true);

    // 新文档的原本暂停视频被手动播放时不被旧回调劫持
    session.webview.setDeferScripts(false);
    session.advanceTime(500);
    newPaused.play();
    session.webview.emit('media-started-playing');
    await flushMicrotasks();
    session.render();
    assert.equal(newPaused.pauseCalls, 0);
    assert.equal(session.isPaused, false);
  } finally {
    session.cleanup();
  }

  // 2) 自由网页切换 UA：保留全局暂停意图，新 WebView dom-ready 后自动同步暂停
  const desktopVideo = createMockMediaElement({ paused: false, src: 'https://example.com/desktop.mp4' });
  const mobileVideo = createMockMediaElement({ paused: false, src: 'https://example.com/mobile.mp4' });
  const uaSession = createLivePaneTestSession({
    paneOverrides: {
      url: 'https://example.com/',
      platform: 'web',
      webUserAgentMode: 'desktop',
    },
    initialDoc: createMockDocument({ media: [desktopVideo] }),
  });
  try {
    uaSession.setNextDocFactory(() => createMockDocument({ media: [mobileVideo] }));
    uaSession.render();
    uaSession.webview.emit('dom-ready');
    uaSession.render();

    uaSession.render({ isPaused: true });
    await flushMicrotasks();
    assert.equal(desktopVideo.paused, true);

    const changesBeforeToggle = uaSession.pausedChanges.length;
    const uaBtn = findElements(
      uaSession.tree,
      (el) => el.type === 'button' && typeof el.props?.title === 'string' && el.props.title.includes('手机版')
    )[0];
    assert.ok(uaBtn, '应能找到自由网页 UA 切换按钮');
    uaBtn.props.onClick();
    uaSession.render();

    // 不应取消全局暂停态
    assert.deepEqual(uaSession.pausedChanges.slice(changesBeforeToggle), []);
    assert.equal(uaSession.isPaused, true);

    // 重建后的手机版 WebView 触发 dom-ready 后应继续暂停
    uaSession.webview.emit('dom-ready');
    uaSession.render();
    await flushMicrotasks();
    assert.equal(mobileVideo.paused, true);
    assert.equal(mobileVideo.pauseCalls, 1);

    uaSession.render({ isPaused: false });
    await flushMicrotasks();
    assert.equal(mobileVideo.paused, false);
    assert.equal(mobileVideo.playCalls, 1);
  } finally {
    uaSession.cleanup();
  }
});

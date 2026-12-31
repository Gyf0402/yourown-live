const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const ts = require('typescript');

const {
  LIVE_PANE_POINTER_IDLE_MS,
  createPanePointerIdleController,
  createWebviewPointerActivityRelay,
} = require('../dist-electron/shared/pane-pointer-idle.js');

const repoRoot = path.resolve(__dirname, '..');

function createFakeClock() {
  let currentNow = 0;
  let nextId = 1;
  let scheduledCount = 0;
  const tasks = new Map();

  const host = {
    now: () => currentNow,
    setTimer: (callback, delayMs) => {
      const id = nextId++;
      scheduledCount += 1;
      tasks.set(id, { id, runAt: currentNow + delayMs, callback });
      return id;
    },
    clearTimer: (handle) => {
      tasks.delete(handle);
    },
  };

  function advanceBy(ms) {
    const target = currentNow + ms;
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (
          task.runAt <= target &&
          (!earliest ||
            task.runAt < earliest.runAt ||
            (task.runAt === earliest.runAt && task.id < earliest.id))
        ) {
          earliest = task;
        }
      }
      if (!earliest) break;
      tasks.delete(earliest.id);
      currentNow = earliest.runAt;
      earliest.callback();
    }
    currentNow = target;
  }

  return {
    host,
    advanceBy,
    get now() {
      return currentNow;
    },
    get activeTimerCount() {
      return tasks.size;
    },
    get scheduledCount() {
      return scheduledCount;
    },
  };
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
    useCallback: (fn, deps) => hooks.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = effects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    useLayoutEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = layoutEffects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        layoutEffects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
  };

  function flushEffects(list) {
    for (const item of list) {
      if (!item?.pending) continue;
      item.pending = false;
      if (typeof item.cleanup === 'function') item.cleanup();
      item.cleanup = item.fn();
    }
  }

  function render(Component, props, afterRender) {
    let tree;
    let guard = 0;
    do {
      dirty = false;
      hookIdx = 0;
      tree = Component(props);
      if (typeof afterRender === 'function') afterRender(tree);
      flushEffects(layoutEffects);
      flushEffects(effects);
      guard += 1;
    } while (dirty && guard < 12);
    return tree;
  }

  function cleanupAll() {
    for (const item of [...layoutEffects, ...effects]) {
      if (typeof item?.cleanup === 'function') {
        item.cleanup();
        item.cleanup = undefined;
      }
    }
  }

  function remountEffectsStrictMode() {
    for (const item of effects) {
      if (!item) continue;
      if (typeof item.cleanup === 'function') {
        item.cleanup();
        item.cleanup = undefined;
      }
    }
    for (const item of effects) {
      if (!item) continue;
      item.cleanup = item.fn();
    }
  }

  return { hooks, render, cleanupAll, remountEffectsStrictMode };
}

function transpileTsModule(relPath, replacements = {}, globals = {}) {
  const filePath = path.join(repoRoot, 'src', relPath);
  const source = fs.readFileSync(filePath, 'utf8');
  const localRequire = createRequire(filePath);
  const mod = { exports: {} };
  const { outputText } = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const scopedRequire = (id) => {
    if (Object.hasOwn(replacements, id)) return replacements[id];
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

function collectElements(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  if (node.props && node.props.children !== undefined) {
    collectElements(node.props.children, pred, out);
  }
  return out;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.props && node.props.children !== undefined) {
    return textOf(node.props.children);
  }
  return '';
}

function createFakeEventWindow() {
  const listeners = new Map();
  let rafSeq = 1;
  const rafQueue = new Map();
  const addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  const removeEventListener = (type, fn) => {
    listeners.get(type)?.delete(fn);
  };
  const dispatch = (type, event = {}) => {
    for (const fn of [...(listeners.get(type) || [])]) {
      fn(event);
    }
  };
  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of entries) fn();
  };
  return {
    innerWidth: 1280,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    requestAnimationFrame: (fn) => {
      const id = rafSeq++;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => {
      rafQueue.delete(id);
    },
    addEventListener,
    removeEventListener,
    dispatch,
    flushRaf,
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
  };
}

function makeBaseLivePaneProps(overrides = {}) {
  return {
    pane: {
      slotIndex: 0,
      channelId: 'ch-1',
      url: 'https://live.bilibili.com/3001',
      platform: 'bilibili',
      title: '测试直播间',
      muted: false,
      mode: 'full',
      volume: 0.8,
    },
    visualIndex: 0,
    isActive: true,
    isSolo: false,
    isMaximized: false,
    canMaximize: true,
    isHiddenByMaximize: false,
    isMiniTarget: false,
    isHiddenByMini: false,
    isObscured: false,
    isCastSuspended: false,
    isPlayerFullscreen: false,
    effectiveMuted: false,
    isPlatformLoggedIn: true,
    platformReloadEpoch: 0,
    authStatus: {
      huya: { loggedIn: false },
      douyu: { loggedIn: false },
      bilibili: { loggedIn: true },
      douyin: { loggedIn: false },
      xiaohongshu: { loggedIn: false },
    },
    reloadEpochs: { huya: 0, douyu: 0, bilibili: 0, douyin: 0, xiaohongshu: 0 },
    slotReloadTick: 0,
    volumeSyncSeq: 0,
    channelOptions: [],
    webviewPreloadPath: 'file:///fake/webview-preload.js',
    autoHighestQuality: true,
    hideGiftEffects: true,
    danmakuEnabled: true,
    danmakuArea: 'half',
    danmakuOpacity: 0.9,
    danmakuFontSize: 20,
    danmakuSpeed: 1,
    danmakuMode: 'scroll',
    danmakuBlockKeywords: [],
    danmakuShowSuperChat: true,
    onChangeDanmakuArea: () => {},
    onChangeDanmakuOpacity: () => {},
    onChangeDanmakuFontSize: () => {},
    onChangeDanmakuSpeed: () => {},
    onChangeDanmakuMode: () => {},
    onChangeDanmakuBlockKeywords: () => {},
    onChangeDanmakuShowSuperChat: () => {},
    onChangeRoomPlaybackDelay: () => {},
    onUpdatePanePrefs: () => {},
    onToggleMaximize: () => {},
    onToggleFullscreen: () => {},
    onWebviewHtmlFullscreenChange: () => {},
    getPaneNavigationGeneration: () => 1,
    onSelectPane: () => {},
    onLoadUrlInPane: () => {},
    onLoadChannelInPane: () => {},
    onSelectChannelId: () => {},
    onToggleMute: () => {},
    onToggleSolo: () => {},
    onToggleMode: () => {},
    onUpdateTitle: () => {},
    onClearPane: () => {},
    onSwapPanes: () => {},
    onLoginPlatform: () => {},
    ...overrides,
  };
}

// ============================================================================
// 1. Pure state machine tests (deterministic fake clock)
// ============================================================================

test('PanePointerIdleController: 9999ms stays awake, 10000ms hides, move at 9999ms grants full 10s with single timer', () => {
  const clock = createFakeClock();
  const transitions = [];
  let wakeCount = 0;

  const ctrl = createPanePointerIdleController({
    ...clock.host,
    onIdleChange: (idle) => transitions.push({ at: clock.now, idle }),
    onWake: () => {
      wakeCount += 1;
    },
  });

  ctrl.setEnabled(true, false);
  ctrl.handlePointerEnter({ x: 100, y: 100 });
  assert.equal(ctrl.isIdle(), false);
  assert.equal(clock.activeTimerCount, 1);
  assert.equal(clock.scheduledCount, 1);

  // Continuous pointer moves while awake must not churn timers or emit React state transitions
  clock.advanceBy(3000);
  ctrl.handlePointerMove({ x: 110, y: 100 });
  clock.advanceBy(3000);
  ctrl.handlePointerMove({ x: 120, y: 100 });
  clock.advanceBy(3999); // t = 9999
  ctrl.handlePointerMove({ x: 130, y: 100 });

  assert.equal(ctrl.isIdle(), false);
  assert.equal(transitions.length, 0);
  assert.equal(wakeCount, 0);
  assert.equal(clock.scheduledCount, 1, 'must reuse single deadline timer while awake');

  // At t = 10000 original timer fires and reschedules remaining 9999ms
  clock.advanceBy(1);
  assert.equal(ctrl.isIdle(), false);
  assert.equal(clock.scheduledCount, 2);

  // At t = 19998 still awake
  clock.advanceBy(9998);
  assert.equal(ctrl.isIdle(), false);

  // At t = 19999 transitions to idle
  clock.advanceBy(1);
  assert.equal(ctrl.isIdle(), true);
  assert.deepEqual(transitions, [{ at: 19999, idle: true }]);
  assert.equal(clock.activeTimerCount, 0);

  // Move >= 1px wakes immediately
  ctrl.handlePointerMove({ x: 131, y: 100 });
  assert.equal(ctrl.isIdle(), false);
  assert.equal(wakeCount, 1);
  assert.deepEqual(transitions, [
    { at: 19999, idle: true },
    { at: 19999, idle: false },
  ]);
  ctrl.dispose();
});

test('PanePointerIdleController: same-coordinate & null-anchor zero-delta synthetic moves do not wake; fractional >= 1px wakes (F-06)', () => {
  const clock = createFakeClock();
  let wakeCount = 0;

  const ctrl = createPanePointerIdleController({
    ...clock.host,
    onWake: () => {
      wakeCount += 1;
    },
  });

  // F-06: Mounted already hovered with NO initial anchor point
  ctrl.setEnabled(true, true);
  clock.advanceBy(LIVE_PANE_POINTER_IDLE_MS);
  assert.equal(ctrl.isIdle(), true);

  // First layout-boundary synthetic mousemove (zero delta / no delta) only initializes anchor, must NOT wake
  ctrl.handlePointerMove({ x: 200, y: 300 }, { dx: 0, dy: 0 });
  assert.equal(ctrl.isIdle(), true);
  assert.equal(wakeCount, 0);

  // Same coordinate mousemove & mouseenter do not wake
  ctrl.handlePointerMove({ x: 200, y: 300 });
  ctrl.handlePointerEnter({ x: 200, y: 300 });
  ctrl.handlePointerEnter();
  ctrl.handlePointerMove({ x: NaN, y: 300 });
  ctrl.handlePointerMove({ x: 200, y: Infinity });
  assert.equal(ctrl.isIdle(), true);
  assert.equal(wakeCount, 0);

  // Sub-pixel jitter accumulated below 1px stays idle
  ctrl.handlePointerMove({ x: 200.4, y: 300 });
  ctrl.handlePointerMove({ x: 200.8, y: 300 });
  assert.equal(ctrl.isIdle(), true);
  assert.equal(wakeCount, 0);

  // Fractional displacement reaching >= 1px from anchor (200, 300) wakes!
  ctrl.handlePointerMove({ x: 201.1, y: 300 });
  assert.equal(ctrl.isIdle(), false);
  assert.equal(wakeCount, 1);

  // Null-anchor + proven non-zero delta wakes on the very first move frame
  ctrl.resetForContextChange(true, null);
  clock.advanceBy(LIVE_PANE_POINTER_IDLE_MS);
  assert.equal(ctrl.isIdle(), true);
  ctrl.handlePointerMove({ x: 205, y: 300 }, { dx: 2, dy: 0 });
  assert.equal(ctrl.isIdle(), false);
  assert.equal(wakeCount, 2);

  // Click/wheel at identical coordinates wakes unconditionally
  clock.advanceBy(LIVE_PANE_POINTER_IDLE_MS);
  assert.equal(ctrl.isIdle(), true);
  ctrl.handlePointerActivity({ x: 205, y: 300 });
  assert.equal(ctrl.isIdle(), false);
  assert.equal(wakeCount, 3);

  ctrl.dispose();
});

test('PanePointerIdleController: syncDynamicLock handles pre-deadline focusin/focusout and wakes from idle on Tab (F-04)', () => {
  const clock = createFakeClock();
  let dynamicLocked = false;
  let wakeCount = 0;

  const ctrl = createPanePointerIdleController({
    ...clock.host,
    hasDynamicLock: () => dynamicLocked,
    onWake: () => {
      wakeCount += 1;
    },
  });

  // Scenario 1 (F-04): Enter at t=0, focus toolbar at t=2s, blur at t=9s -> MUST get full 10s until t=19s!
  ctrl.setEnabled(true, true, { x: 50, y: 50 });
  clock.advanceBy(2000);
  dynamicLocked = true;
  ctrl.syncDynamicLock();

  clock.advanceBy(7000); // t = 9000
  dynamicLocked = false;
  ctrl.syncDynamicLock();

  clock.advanceBy(1000); // t = 10000 (old deadline) — must NOT hide!
  assert.equal(ctrl.isIdle(), false, 'releasing dynamic lock at 9s must not hide at 10s');

  clock.advanceBy(8999); // t = 18999
  assert.equal(ctrl.isIdle(), false);
  clock.advanceBy(1); // t = 19000 (exact 10s after 9s release)
  assert.equal(ctrl.isIdle(), true);

  // Scenario 2 (F-04): Already idle -> user Tabs onto control -> syncDynamicLock wakes immediately!
  dynamicLocked = true;
  ctrl.syncDynamicLock();
  assert.equal(ctrl.isIdle(), false, 'Tab focusing control while idle must wake controller');
  assert.equal(wakeCount, 1);

  clock.advanceBy(5000);
  assert.equal(ctrl.isIdle(), false);

  // Blur control -> grants full fresh 10s
  dynamicLocked = false;
  ctrl.syncDynamicLock();
  clock.advanceBy(9999);
  assert.equal(ctrl.isIdle(), false);
  clock.advanceBy(1);
  assert.equal(ctrl.isIdle(), true);

  // Static locks still behave identically
  ctrl.setLock('delay-editor', true);
  assert.equal(ctrl.isIdle(), false);
  ctrl.setLock('direct-player', true);
  clock.advanceBy(20_000);
  assert.equal(ctrl.isIdle(), false);
  ctrl.setLock('delay-editor', false);
  clock.advanceBy(15_000);
  assert.equal(ctrl.isIdle(), false);
  ctrl.setLock('direct-player', false);
  clock.advanceBy(9999);
  assert.equal(ctrl.isIdle(), false);
  clock.advanceBy(1);
  assert.equal(ctrl.isIdle(), true);

  ctrl.dispose();
});

test('PanePointerIdleController: multi-pane isolation, slot context reset, stale timer & dispose safety', () => {
  const clock = createFakeClock();
  const eventsA = [];
  const eventsB = [];

  const paneA = createPanePointerIdleController({
    ...clock.host,
    onIdleChange: (idle) => eventsA.push(idle),
  });
  const paneB = createPanePointerIdleController({
    ...clock.host,
    onIdleChange: (idle) => eventsB.push(idle),
  });

  paneA.setEnabled(true, true, { x: 10, y: 10 });
  paneB.setEnabled(true, true, { x: 500, y: 10 });

  clock.advanceBy(6000);
  paneA.handlePointerMove({ x: 20, y: 10 });

  clock.advanceBy(4000);
  assert.equal(paneA.isIdle(), false);
  assert.equal(paneB.isIdle(), true);

  paneB.resetForContextChange(true, { x: 500, y: 10 });
  assert.equal(paneB.isIdle(), false);
  clock.advanceBy(9999);
  assert.equal(paneB.isIdle(), false);
  clock.advanceBy(1);
  assert.equal(paneB.isIdle(), true);

  paneB.syncHoverPresence(true, { x: 500, y: 10 });
  assert.equal(paneB.isIdle(), true);

  const prevLenA = eventsA.length;
  paneA.dispose();
  clock.advanceBy(30_000);
  assert.equal(eventsA.length, prevLenA);

  paneB.dispose();
});

// ============================================================================
// 2. Main-process webview pointer relay tests (F-01, F-02, F-03, F-05, F-10)
// ============================================================================

test('WebviewPointerActivityRelay: scoped wake-webview suppression (F-10), mouseLeave cancels trailing (F-01), wheel & movementX/Y coalescing (F-03/R-04), Math.floor DPI quantization (F-05)', () => {
  const clock = createFakeClock();
  const emitted = [];

  const relay = createWebviewPointerActivityRelay({
    ...clock.host,
    throttleMs: 100,
    onEmit: (ev) => emitted.push({ at: clock.now, ...ev }),
  });

  // F-10: Scoped synchronous suppression — if sendInputEvent fires synchronously it is suppressed;
  // if sendInputEvent throws/returns without dispatching, endInjectedMove revokes immediately so real moves pass!
  const t1 = relay.beginInjectedMove(400, 250);
  assert.equal(
    relay.handleMouseEvent({ type: 'mouseMove', x: 400, y: 250, globalX: 0, globalY: 0 }),
    false
  );
  relay.endInjectedMove(t1);

  const failedToken = relay.beginInjectedMove(400, 250);
  relay.endInjectedMove(failedToken);
  assert.equal(
    relay.handleMouseEvent({
      type: 'mouseMove',
      x: 401,
      y: 251,
      globalX: -3.2,
      globalY: 206.8,
      movementX: 2,
      movementY: 1,
    }),
    true,
    'F-10: revoked failed injection must NOT swallow real user move near target'
  );
  // F-05 + R-04: Negative fractional DPI (-3.2, 206.8) -> Math.floor (-4, 206) with movementX/Y preserved!
  assert.deepEqual(emitted[0], { at: 0, kind: 'move', screenX: -4, screenY: 206, movementX: 2, movementY: 1 });

  // F-01: Queued trailing move is cancelled by mouseLeave so departed pointer never re-arms pane 100ms later
  clock.advanceBy(16);
  relay.handleMouseEvent({ type: 'mouseMove', x: 130, y: 125, globalX: 630, globalY: 425, movementX: 3, movementY: 0 });
  clock.advanceBy(10);
  assert.equal(relay.handleMouseEvent({ type: 'mouseLeave', x: 130, y: 125 }), false);
  clock.advanceBy(200);
  assert.equal(emitted.length, 1, 'F-01: mouseLeave must cancel pending trailing move');

  // R-04: Rapid trailing moves accumulate movementX/movementY
  clock.advanceBy(10);
  relay.handleMouseEvent({ type: 'mouseMove', x: 140, y: 130, globalX: 640, globalY: 430, movementX: 1, movementY: 0 });
  clock.advanceBy(20);
  relay.handleMouseEvent({ type: 'mouseMove', x: 142, y: 131, globalX: 642, globalY: 431, movementX: 2, movementY: 1 });
  clock.advanceBy(20);
  relay.handleMouseEvent({ type: 'mouseMove', x: 145, y: 133, globalX: 645, globalY: 433, movementX: 3, movementY: 2 });
  clock.advanceBy(80);
  assert.deepEqual(emitted[2], { at: 336, kind: 'move', screenX: 645, screenY: 433, movementX: 5, movementY: 3 });

  // mouseDown / mouseUp emit immediately
  relay.handleMouseEvent({ type: 'mouseDown', x: 150, y: 140, globalX: 650, globalY: 440 });
  assert.equal(emitted.at(-1).kind, 'down');
  relay.handleMouseEvent({ type: 'mouseUp', x: 150, y: 140, globalX: 650, globalY: 440 });
  assert.equal(emitted.at(-1).kind, 'up');

  // F-03: mouseWheel and gestureScrollUpdate map to throttled wheel events
  clock.advanceBy(10);
  assert.equal(
    relay.handleMouseEvent({ type: 'mouseWheel', globalX: 650.9, globalY: 440.7 }),
    true
  );
  assert.deepEqual(emitted.at(-1), { at: 366, kind: 'wheel', screenX: 650, screenY: 440 });
  clock.advanceBy(20);
  assert.equal(
    relay.handleMouseEvent({ type: 'gestureScrollUpdate', globalX: 650.9, globalY: 440.7 }),
    false,
    'rapid scroll events within 100ms are throttled'
  );
  clock.advanceBy(80);
  assert.equal(
    relay.handleMouseEvent({ type: 'gestureScrollUpdate', globalX: 651.2, globalY: 441.3 }),
    true
  );
  assert.equal(emitted.at(-1).kind, 'wheel');

  relay.dispose();
});

// ============================================================================
// 3. Hook & DOM dynamic lock tests (F-01, F-02, F-04, F-06, F-07, F-12)
// ============================================================================

test('hasPaneInteractiveDomLock: locks on select:open, text input, keyboard focus-visible; ignores clicked range/button', () => {
  const fakeWindow = createFakeEventWindow();
  let activeElement = null;
  const fakeDocument = {
    get activeElement() {
      return activeElement;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const { hasPaneInteractiveDomLock } = transpileTsModule(
    'renderer/hooks/usePanePointerIdle.ts',
    { react: createComponentHarness().hooks },
    { window: fakeWindow, document: fakeDocument }
  );

  let hasOpenSelect = false;
  const container = {
    querySelector: (sel) => (sel === 'select:open' && hasOpenSelect ? {} : null),
    contains: (node) => Boolean(node && node._inside),
  };

  hasOpenSelect = true;
  assert.equal(hasPaneInteractiveDomLock(container, '.pane-toolbar, .direct-controls-bar'), true);
  hasOpenSelect = false;

  activeElement = {
    _inside: true,
    closest: () => ({}),
    matches: (sel) => sel === ':focus' || sel === 'input[type="range"]',
  };
  assert.equal(hasPaneInteractiveDomLock(container, '.pane-toolbar, .direct-controls-bar'), false);

  activeElement = {
    _inside: true,
    closest: (sel) => (sel.includes('.direct-controls-bar') ? {} : null),
    matches: (sel) => sel === ':focus-visible',
  };
  assert.equal(hasPaneInteractiveDomLock(container, '.pane-toolbar, .direct-controls-bar'), true);

  activeElement = {
    _inside: true,
    closest: () => null,
    matches: (sel) => sel.includes('textarea'),
  };
  assert.equal(hasPaneInteractiveDomLock(container, '.pane-toolbar, .direct-controls-bar'), true);

  activeElement = {
    _inside: true,
    closest: () => ({}),
    matches: () => false,
  };
  assert.equal(hasPaneInteractiveDomLock(container, '.pane-toolbar, .direct-controls-bar'), false);
});

test('usePanePointerIdle: StrictMode, F-01 leave guard, F-02 press reset, F-04 focusin/blur, F-07 pointerId isolation, real drag lock (F-12)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const fakeWindow = createFakeEventWindow();
  let dynamicFocused = false;
  const fakeDocument = {
    visibilityState: 'visible',
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const harness = createComponentHarness();
  const { usePanePointerIdle } = transpileTsModule(
    'renderer/hooks/usePanePointerIdle.ts',
    { react: harness.hooks },
    { window: fakeWindow, document: fakeDocument }
  );

  let hovered = true;
  const containerRef = {
    current: {
      matches: (sel) => (sel === ':hover' ? hovered : false),
    },
  };

  let latestResult = null;
  function Probe(props) {
    latestResult = usePanePointerIdle({
      containerRef,
      enabled: props.enabled,
      resetKey: props.resetKey,
      hasDynamicLock: () => dynamicFocused,
    });
    return null;
  }

  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  fakeWindow.flushRaf();

  // StrictMode double mount preserves active business lock
  latestResult.setLock('delay-editor', true);
  harness.remountEffectsStrictMode();
  fakeWindow.flushRaf();

  t.mock.timers.tick(15_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdleRef.current, false);
  assert.equal(latestResult.isIdle, false, 'active lock survives StrictMode remount');

  latestResult.setLock('delay-editor', false);
  t.mock.timers.tick(10_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true);

  // F-04: Focus while idle wakes immediately via onFocusCapture; blur grants full 10s
  dynamicFocused = true;
  latestResult.handlers.onFocusCapture();
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, false);
  dynamicFocused = false;
  latestResult.handlers.onBlurCapture();
  await Promise.resolve();
  t.mock.timers.tick(9999);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, false);
  t.mock.timers.tick(1);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true);

  // F-07 + R-05: pointerId & pointerType isolation — touch pointerId=2 stays locked across mouse buttons===0 move!
  latestResult.handlers.onPointerDownCapture({ screenX: 250.8, screenY: 180.8, pointerId: 2, pointerType: 'touch' });
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, false);

  fakeWindow.dispatch('pointerup', { type: 'pointerup', pointerId: 1, pointerType: 'mouse' });
  latestResult.handlers.onMouseMove({ screenX: 252, screenY: 180, movementX: 2, movementY: 0, buttons: 0 });
  t.mock.timers.tick(15_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdleRef.current, false, 'R-05: mouse buttons===0 move must NOT release active touch hold');
  assert.equal(latestResult.isIdle, false);

  // Releasing matching touch pointerId=2 releases lock -> hides after 10s
  fakeWindow.dispatch('pointerup', { type: 'pointerup', pointerId: 2, pointerType: 'touch' });
  t.mock.timers.tick(10_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true);

  // R-03: Host PointerEvent fractional (20.8, 10.8) floored to (20, 10) matches guest floored (20, 10) -> NO spurious wake!
  latestResult.handlers.onPointerDownCapture({ screenX: 20.8, screenY: 10.8, pointerId: 3, pointerType: 'mouse' });
  fakeWindow.dispatch('pointerup', { type: 'pointerup', pointerId: 3, pointerType: 'mouse' });
  t.mock.timers.tick(10_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true);
  latestResult.notifyExternalActivity({ kind: 'move', screenX: 20, screenY: 10 });
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true, 'R-03: matching floored host/guest coords must not wake');

  // R-07: Host onWheelCapture wakes immediately from idle at identical coordinates, then hides again after 10s
  latestResult.handlers.onWheelCapture({ screenX: 20, screenY: 10 });
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, false, 'R-07: host wheel wakes from idle');
  t.mock.timers.tick(10_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true);

  // R-01: Cross-origin iframe lost mouseUp never deadlocks — down wakes & resets 10s, then hides cleanly if no up arrives!
  latestResult.notifyExternalActivity({ kind: 'down', screenX: 260, screenY: 180 });
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, false, 'R-01: webview down wakes immediately');
  t.mock.timers.tick(9999);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, false);
  t.mock.timers.tick(1);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-a' });
  assert.equal(latestResult.isIdle, true, 'R-01: missing mouseUp in cross-origin iframe never permanently deadlocks');

  // R-04: True null-anchor idle (fresh mount while hovered with no prior screen point) + first real webview move carrying movementX/Y wakes on frame 1!
  harness.cleanupAll();
  const freshHarness = createComponentHarness();
  const { usePanePointerIdle: freshHook } = transpileTsModule(
    'renderer/hooks/usePanePointerIdle.ts',
    { react: freshHarness.hooks },
    { window: fakeWindow, document: fakeDocument }
  );
  let freshResult = null;
  function FreshProbe(props) {
    freshResult = freshHook({
      containerRef,
      enabled: props.enabled,
      resetKey: props.resetKey,
    });
    return null;
  }
  freshHarness.render(FreshProbe, { enabled: true, resetKey: 'fresh-null-anchor' });
  fakeWindow.flushRaf();
  t.mock.timers.tick(10_000);
  freshHarness.render(FreshProbe, { enabled: true, resetKey: 'fresh-null-anchor' });
  assert.equal(freshResult.isIdle, true);
  freshResult.notifyExternalActivity({ kind: 'move', screenX: 260, screenY: 180, movementX: 3, movementY: 0 });
  freshHarness.render(FreshProbe, { enabled: true, resetKey: 'fresh-null-anchor' });
  assert.equal(freshResult.isIdle, false, 'R-04: first real webview move with movementX/Y wakes from null-anchor idle');
  freshHarness.cleanupAll();

  // Re-mount main Probe for remaining assertions
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  fakeWindow.flushRaf();

  // R-07: External webview wheel wakes immediately from idle!
  t.mock.timers.tick(10_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  assert.equal(latestResult.isIdle, true);
  latestResult.notifyExternalActivity({ kind: 'wheel', screenX: 260, screenY: 180 });
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  assert.equal(latestResult.isIdle, false, 'R-07: webview wheel wakes from idle');

  // F-12: Real drag lock check (re-render AFTER tick, not stale snapshot!)
  latestResult.handlers.onMouseMove({ screenX: 270, screenY: 180, buttons: 0 });
  latestResult.setDragLocked(true);
  t.mock.timers.tick(15_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  assert.equal(latestResult.isIdleRef.current, false, 'drag lock prevents idle after 15s');
  assert.equal(latestResult.isIdle, false);
  latestResult.handlers.onMouseMove({ screenX: 275, screenY: 180, buttons: 0 });
  t.mock.timers.tick(10_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  assert.equal(latestResult.isIdle, true);

  // F-01: Delayed trailing webview move arriving AFTER pointer left MUST NOT re-arm pane or trigger idle!
  hovered = false;
  latestResult.handlers.onMouseLeave();
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  assert.equal(latestResult.isIdle, false);
  latestResult.notifyExternalActivity({ kind: 'move', screenX: 280, screenY: 180 });
  t.mock.timers.tick(15_000);
  harness.render(Probe, { enabled: true, resetKey: 'slot-0|room-b' });
  assert.equal(latestResult.isIdle, false, 'F-01: delayed webview move after leave must not re-arm pane');
  assert.equal(latestResult.isHoveredRef.current, false);

  harness.cleanupAll();
  assert.equal(fakeWindow.listenerCount('pointerup'), 0);
  assert.equal(fakeWindow.listenerCount('blur'), 0);
});

// ============================================================================
// 4. Component integration tests (LivePane webview + direct, DirectPlayer runtime, StageDockTile)
// ============================================================================

test('LivePane webview mode: solo/maximized idle, SPA room switch resets idle (F-08), cast-suspend disabled, webview routing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const fakeWindow = createFakeEventWindow();
  let webviewActivityCallback = null;
  fakeWindow.livehub = {
    resolveStream: () => new Promise(() => {}),
    startDanmaku: () => Promise.resolve(),
    stopDanmaku: () => Promise.resolve(),
    onDanmakuStatus: () => () => {},
    onWebviewPointerActivity: (cb) => {
      webviewActivityCallback = cb;
      return () => {
        if (webviewActivityCallback === cb) webviewActivityCallback = null;
      };
    },
  };
  const fakeDocument = {
    visibilityState: 'visible',
    activeElement: null,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const harness = createComponentHarness();
  const realHookMod = transpileTsModule(
    'renderer/hooks/usePanePointerIdle.ts',
    { react: harness.hooks },
    { window: fakeWindow, document: fakeDocument }
  );

  const { LivePane } = transpileTsModule(
    'renderer/components/LivePane.tsx',
    {
      react: harness.hooks,
      '../codec-probe': { getClientFlvCodecCapabilities: () => ['avc'], supportsMseHevc: () => false },
      '../watch-stats-tracker': { watchStatsTracker: { clearSlot: () => {}, updateSlot: () => {} } },
      '../playback/usePlaybackLease': {
        usePlaybackLease: () => ({ leaseId: null, status: 'idle', deniedReason: null, releaseNow: () => {} }),
      },
      '../hooks/usePanePointerIdle': realHookMod,
      './DirectPlayer': { DirectPlayer: () => null },
      './MiniWindowControls': { MiniWindowControls: () => null },
    },
    { window: fakeWindow, document: fakeDocument }
  );

  const baseProps = makeBaseLivePaneProps({ isSolo: true, isMaximized: true });
  const fakeWrapper = {
    matches: (sel) => sel === ':hover',
    querySelector: () => null,
    contains: () => false,
    clientWidth: 960,
  };
  const webviewListeners = new Map();
  const fakeWebview = {
    getWebContentsId: () => 42,
    addEventListener: (ev, fn) => {
      if (!webviewListeners.has(ev)) webviewListeners.set(ev, new Set());
      webviewListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => webviewListeners.get(ev)?.delete(fn),
    getURL: () => 'https://live.bilibili.com/3001',
    emit: (ev, payload) => {
      for (const fn of [...(webviewListeners.get(ev) || [])]) fn(payload);
    },
  };

  const attachRefs = (tree) => {
    if (tree?.props?.ref && typeof tree.props.ref === 'object') {
      tree.props.ref.current = fakeWrapper;
    }
    const wvs = collectElements(tree, (el) => el.type === 'webview');
    if (wvs[0] && typeof wvs[0].props?.ref === 'function') {
      wvs[0].props.ref(fakeWebview);
    }
  };

  // 1) Solo + maximized live webview pane participates in 10s pointer-idle
  let tree = harness.render(LivePane, baseProps, attachRefs);
  fakeWindow.flushRaf();
  assert.match(tree.props.className, /\bhas-pointer-idle\b/);
  tree.props.onMouseEnter({ screenX: 300, screenY: 300, buttons: 0 });
  t.mock.timers.tick(10_000);
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.match(tree.props.className, /\bis-pointer-idle\b/);

  // 2) F-08: SPA did-navigate-in-page to another room (3002) resets idle and starts fresh 10s!
  fakeWebview.emit('did-navigate-in-page', { url: 'https://live.bilibili.com/3002', isMainFrame: true });
  tree = harness.render(LivePane, baseProps, attachRefs);
  fakeWindow.flushRaf();
  assert.doesNotMatch(tree.props.className, /\bis-pointer-idle\b/, 'F-08: SPA room change must reset idle');
  t.mock.timers.tick(10_000);
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.match(tree.props.className, /\bis-pointer-idle\b/);

  // 3) Matching webContentsId wakes on down/wheel/move; mismatched id ignored; missing mouseUp never deadlocks (R-01/R-07)
  assert.equal(typeof webviewActivityCallback, 'function');
  webviewActivityCallback({ webContentsId: 99, kind: 'move', screenX: 350, screenY: 300 });
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.match(tree.props.className, /\bis-pointer-idle\b/);

  webviewActivityCallback({ webContentsId: 42, kind: 'wheel', screenX: 350, screenY: 300 });
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.doesNotMatch(tree.props.className, /\bis-pointer-idle\b/, 'R-07: webview wheel wakes idle pane');

  t.mock.timers.tick(10_000);
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.match(tree.props.className, /\bis-pointer-idle\b/);

  webviewActivityCallback({ webContentsId: 42, kind: 'down', screenX: 350, screenY: 300 });
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.doesNotMatch(tree.props.className, /\bis-pointer-idle\b/, 'webview down wakes idle pane');

  // Even without mouseUp (e.g. cross-origin iframe lost mouseUp), pane hides cleanly after 10s (R-01)
  t.mock.timers.tick(10_000);
  tree = harness.render(LivePane, baseProps, attachRefs);
  assert.match(tree.props.className, /\bis-pointer-idle\b/, 'R-01: lost mouseUp never deadlocks webview pane');

  // 4) Disabled in fullscreen, mini, obscured, hidden, cast-suspended, empty, and free-web
  for (const override of [
    { isPlayerFullscreen: true },
    { isMiniTarget: true },
    { isObscured: true },
    { isHiddenByMaximize: true },
    { isHiddenByMini: true },
    { isCastSuspended: true },
    { pane: { ...baseProps.pane, url: '', platform: null } },
    { pane: { ...baseProps.pane, url: 'https://example.com', platform: 'web' } },
  ]) {
    const disabledTree = harness.render(LivePane, { ...baseProps, ...override }, attachRefs);
    assert.doesNotMatch(disabledTree.props.className, /\bhas-pointer-idle\b/);
    assert.doesNotMatch(disabledTree.props.className, /\bis-pointer-idle\b/);
  }

  harness.cleanupAll();
});

test('LivePane direct-stream mode wires DirectPlayer props, lock callback, paneHoveredRef, and paneWakeSeq (F-12)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const fakeWindow = createFakeEventWindow();
  fakeWindow.livehub = {
    resolveStream: () =>
      Promise.resolve({
        ok: true,
        platform: 'bilibili',
        roomId: '3001',
        status: 'live',
        referer: 'https://live.bilibili.com/',
        flvUrl: 'https://stream.test/3001.flv',
        qualities: [{ id: '1080', label: '原画', active: true }],
        lines: [{ id: 'l1', label: '线路1', active: true }],
      }),
    startDanmaku: () => Promise.resolve(),
    stopDanmaku: () => Promise.resolve(),
    onDanmakuStatus: () => () => {},
  };
  const fakeDocument = {
    visibilityState: 'visible',
    activeElement: null,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const harness = createComponentHarness();
  const realHookMod = transpileTsModule(
    'renderer/hooks/usePanePointerIdle.ts',
    { react: harness.hooks },
    { window: fakeWindow, document: fakeDocument }
  );

  let directProps = null;
  function DirectPlayerSpy(props) {
    directProps = props;
    return null;
  }

  const { LivePane } = transpileTsModule(
    'renderer/components/LivePane.tsx',
    {
      react: harness.hooks,
      '../codec-probe': { getClientFlvCodecCapabilities: () => ['avc'], supportsMseHevc: () => false },
      '../watch-stats-tracker': { watchStatsTracker: { clearSlot: () => {}, updateSlot: () => {} } },
      '../playback/usePlaybackLease': {
        usePlaybackLease: () => ({ leaseId: null, status: 'idle', deniedReason: null, releaseNow: () => {} }),
      },
      '../hooks/usePanePointerIdle': realHookMod,
      './DirectPlayer': { DirectPlayer: DirectPlayerSpy },
      './MiniWindowControls': { MiniWindowControls: () => null },
    },
    { window: fakeWindow, document: fakeDocument }
  );

  const props = makeBaseLivePaneProps({
    pane: {
      slotIndex: 0,
      channelId: 'ch-1',
      url: 'https://live.bilibili.com/3001',
      platform: 'bilibili',
      title: '直连主播',
      muted: false,
      mode: 'pure',
      volume: 0.8,
    },
  });

  const fakeWrapper = {
    matches: (sel) => sel === ':hover',
    querySelector: () => null,
    contains: () => false,
    clientWidth: 960,
  };
  const attachRef = (tree) => {
    if (tree?.props?.ref && typeof tree.props.ref === 'object') {
      tree.props.ref.current = fakeWrapper;
    }
  };

  let tree = harness.render(LivePane, props, attachRef);
  t.mock.timers.tick(80);
  await Promise.resolve();
  await Promise.resolve();
  tree = harness.render(LivePane, props, attachRef);
  fakeWindow.flushRaf();

  const getDirectProps = (root) => {
    const found = collectElements(root, (el) => el.type === DirectPlayerSpy);
    return found[0]?.props ?? null;
  };
  let dp = getDirectProps(tree);

  // DirectPlayer MUST actually be rendered in the JSX tree and receive all pointer-idle props!
  assert.ok(dp, 'F-12: DirectPlayer must render in direct-stream mode');
  assert.equal(dp.paneIdleManaged, true);
  assert.equal(dp.panePointerIdleRef.current, false);
  assert.equal(dp.paneHoveredRef.current, true);
  assert.equal(typeof dp.onWindowedControlsLockChange, 'function');

  // DirectPlayer reporting an open popover locks LivePane idle
  dp.onWindowedControlsLockChange(true);
  t.mock.timers.tick(15_000);
  tree = harness.render(LivePane, props, attachRef);
  dp = getDirectProps(tree);
  assert.equal(dp.panePointerIdleRef.current, false);
  assert.doesNotMatch(tree.props.className, /\bis-pointer-idle\b/);

  // Releasing lock grants full 10s then hides
  dp.onWindowedControlsLockChange(false);
  t.mock.timers.tick(10_000);
  tree = harness.render(LivePane, props, attachRef);
  dp = getDirectProps(tree);
  assert.equal(dp.panePointerIdleRef.current, true);
  assert.match(tree.props.className, /\bis-pointer-idle\b/);

  // Moving wakes and increments paneWakeSeq!
  const seqBeforeWake = dp.paneWakeSeq;
  tree.props.onMouseMove({ screenX: 400, screenY: 400, movementX: 5, movementY: 0, buttons: 0 });
  tree = harness.render(LivePane, props, attachRef);
  dp = getDirectProps(tree);
  assert.equal(dp.panePointerIdleRef.current, false);
  assert.ok(dp.paneWakeSeq > seqBeforeWake, 'waking must bump paneWakeSeq for DirectPlayer');

  harness.cleanupAll();
});

test('DirectPlayer runtime: is-pane-idle-managed, F-09 wrapper hover badge updates, F-10 idle badge skip & wake sync, lock reporting (F-12)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const fakeWindow = createFakeEventWindow();
  const fakeDocument = {
    body: { tagName: 'BODY' },
    fullscreenElement: null,
    activeElement: null,
    hidden: false,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const harness = createComponentHarness();
  const videoListeners = new Map();
  const fakeVideo = {
    paused: false,
    muted: false,
    volume: 0.8,
    readyState: 4,
    currentTime: 5,
    videoWidth: 854,
    videoHeight: 480,
    buffered: { length: 1, start: () => 0, end: () => 7 },
    src: '',
    play: () => Promise.resolve(),
    pause: () => {},
    load: () => {},
    removeAttribute: () => {},
    addEventListener: (ev, fn) => {
      if (!videoListeners.has(ev)) videoListeners.set(ev, new Set());
      videoListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => videoListeners.get(ev)?.delete(fn),
  };

  const { DirectPlayer } = transpileTsModule(
    'renderer/components/DirectPlayer.tsx',
    {
      react: harness.hooks,
      'react-dom': { createPortal: (node) => node },
      'mpegts.js': {
        isSupported: () => true,
        Events: { ERROR: 'error', STATISTICS_INFO: 'stats' },
        createPlayer: () => ({
          attachMediaElement: () => {},
          load: () => {},
          play: () => Promise.resolve(),
          pause: () => {},
          unload: () => {},
          detachMediaElement: () => {},
          destroy: () => {},
          on: () => {},
        }),
      },
      'hls.js': { isSupported: () => false, Events: {} },
      '../player/douyu-flv-loader': { DouyuFlvLoader: { isSupported: () => false }, DOUYU_LIVE_RANGE_UNSUPPORTED: 'range' },
      '../player/huya-hevc-loader': {},
      './DanmakuOverlay': { DanmakuOverlay: () => null },
      './DanmakuSettingsPopover': { DanmakuSettingsPopover: () => null },
      './VolumeBoostPopover': { VolumeBoostPopover: () => null, VolumeBoostConfirmDialog: () => null },
      './SuperChatPanel': { SuperChatPanel: () => null },
    },
    {
      window: fakeWindow,
      document: fakeDocument,
      HTMLElement: function HTMLElement() {},
      HTMLMediaElement: { HAVE_NOTHING: 0, HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: 4 },
    }
  );

  const attachVideoRef = (tree) => {
    const videos = collectElements(tree, (el) => el.type === 'video');
    if (videos[0]?.props?.ref && typeof videos[0].props.ref === 'object') {
      videos[0].props.ref.current = fakeVideo;
    }
  };

  const panePointerIdleRef = { current: false };
  const paneHoveredRef = { current: true };
  const lockEvents = [];
  const baseProps = {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '3001',
    streamKey: 'bilibili:3001',
    flvUrl: 'https://stream.test/3001.flv',
    muted: false,
    volume: 0.8,
    reloadToken: 1,
    paneIdleManaged: true,
    panePointerIdleRef,
    paneHoveredRef,
    paneWakeSeq: 0,
    onWindowedControlsLockChange: (locked) => lockEvents.push(locked),
    onToggleMute: () => {},
    onReload: () => {},
  };

  let tree = harness.render(DirectPlayer, baseProps, attachVideoRef);
  assert.match(tree.props.className, /\bis-pane-idle-managed\b/);

  // F-09: Even without DirectPlayer.onMouseEnter (simulating pointer on sibling top .pane-toolbar),
  // paneHoveredRef.current === true keeps liveBadge updating from 480P -> 1080P!
  t.mock.timers.tick(1500);
  tree = harness.render(DirectPlayer, baseProps, attachVideoRef);
  const liveTag1 = collectElements(tree, (el) => el.props?.className === 'direct-live-tag')[0];
  assert.match(textOf(liveTag1), /480P/);

  fakeVideo.videoWidth = 1920;
  fakeVideo.videoHeight = 1080;
  t.mock.timers.tick(1500);
  tree = harness.render(DirectPlayer, baseProps, attachVideoRef);
  const liveTag2 = collectElements(tree, (el) => el.props?.className === 'direct-live-tag')[0];
  assert.match(textOf(liveTag2), /1080P/, 'F-09: wrapper hover keeps liveBadge fresh while pointer is on top toolbar');

  // F-10: While idle-hidden, 1.5s interval updates latestBadgeTextRef but SKIPS setLiveBadge render
  panePointerIdleRef.current = true;
  fakeVideo.videoWidth = 1280;
  fakeVideo.videoHeight = 720;
  t.mock.timers.tick(1500);
  tree = harness.render(DirectPlayer, baseProps, attachVideoRef);
  const liveTagIdle = collectElements(tree, (el) => el.props?.className === 'direct-live-tag')[0];
  assert.match(textOf(liveTagIdle), /1080P/, 'F-10: idle-hidden skips liveBadge state update');

  // Waking bumps paneWakeSeq -> immediately syncs 720P without rebuilding media!
  panePointerIdleRef.current = false;
  tree = harness.render(DirectPlayer, { ...baseProps, paneWakeSeq: 1 }, attachVideoRef);
  const liveTagWake = collectElements(tree, (el) => el.props?.className === 'direct-live-tag')[0];
  assert.match(textOf(liveTagWake), /720P/, 'F-10: paneWakeSeq immediately syncs latest badge');

  // Opening volume boost popover reports windowedControlsLocked = true, and keeps liveBadge updating even after pointer leaves (R-06)
  const boostBtn = collectElements(tree, (el) => typeof el.props?.className === 'string' && el.props.className.includes('direct-volume-boost-btn'))[0];
  assert.ok(boostBtn, 'volume boost button rendered');
  boostBtn.props.onClick({ stopPropagation: () => {} });
  tree = harness.render(DirectPlayer, { ...baseProps, paneWakeSeq: 1 }, attachVideoRef);
  assert.equal(lockEvents.at(-1), true, 'opening volume popover locks windowed pointer-idle');

  paneHoveredRef.current = false;
  fakeVideo.videoWidth = 2560;
  fakeVideo.videoHeight = 1440;
  t.mock.timers.tick(1500);
  tree = harness.render(DirectPlayer, { ...baseProps, paneWakeSeq: 1 }, attachVideoRef);
  const liveTagPopover = collectElements(tree, (el) => el.props?.className === 'direct-live-tag')[0];
  assert.match(textOf(liveTagPopover), /1440P/, 'R-06: open volume popover keeps liveBadge fresh after pointer leaves');

  // Entering fullscreen removes is-pane-idle-managed and releases lock
  tree = harness.render(
    DirectPlayer,
    { ...baseProps, isFullscreen: true, onToggleFullscreen: () => {} },
    attachVideoRef
  );
  assert.doesNotMatch(tree.props.className, /\bis-pane-idle-managed\b/);
  assert.equal(lockEvents.at(-1), false);

  harness.cleanupAll();
});

test('StageDockTile enables 10s pointer-idle only for live preview tiles without clearing onHoverChange', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const fakeWindow = createFakeEventWindow();
  const fakeDocument = {
    visibilityState: 'visible',
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const harness = createComponentHarness();
  const realHookMod = transpileTsModule(
    'renderer/hooks/usePanePointerIdle.ts',
    { react: harness.hooks },
    { window: fakeWindow, document: fakeDocument }
  );

  const { StageDockTile } = transpileTsModule(
    'stage-dock/StageDockTile.tsx',
    {
      react: harness.hooks,
      '../renderer/hooks/usePanePointerIdle': realHookMod,
      '../renderer/components/StageStatusCard': { StageStatusCard: () => null },
      './StagePreviewPlayer': { StagePreviewPlayer: () => null },
    },
    { window: fakeWindow, document: fakeDocument }
  );

  const hoverEvents = [];
  const baseProps = {
    dockPosition: 0,
    badgeNumber: 1,
    slot: {
      slotIndex: 1,
      bindingGeneration: 3,
      platform: 'bilibili',
      channelId: 'ch-1',
      roomId: '3002',
      title: '副屏主播',
      mode: 'pure',
      effectiveMuted: true,
      volume: 1,
      paused: false,
      castSuspended: false,
      directEligible: true,
      reloadTick: 0,
      platformReloadEpoch: 0,
    },
    isLive: true,
    isPinned: false,
    isManualPriority: false,
    isHovered: true,
    isFlashing: false,
    isDraggingSelf: false,
    sessionId: 'sess-1',
    pageTag: 'page-0',
    compactFlvBuffer: true,
    suspended: false,
    leaseRecoveryEpoch: 0,
    canRemove: true,
    onPromote: () => {},
    onRequestPreview: () => {},
    onTogglePin: () => {},
    onToggleMute: () => {},
    onReload: () => {},
    onRemove: () => {},
    onOpenPicker: () => {},
    onHoverChange: (val) => hoverEvents.push(val),
    onResolvedOfflineChange: () => {},
    onInternalDragStart: () => {},
    onInternalDragEnd: () => {},
  };

  const fakeTileNode = { matches: (sel) => sel === ':hover', querySelector: () => null, contains: () => false };
  const attachRef = (tree) => {
    if (tree?.props?.ref && typeof tree.props.ref === 'object') {
      tree.props.ref.current = fakeTileNode;
    }
  };

  let tree = harness.render(StageDockTile, baseProps, attachRef);
  fakeWindow.flushRaf();
  tree.props.onMouseEnter({ screenX: 100, screenY: 100, buttons: 0 });
  t.mock.timers.tick(10_000);
  tree = harness.render(StageDockTile, baseProps, attachRef);

  assert.match(tree.props.className, /\bis-pointer-idle\b/);
  assert.deepEqual(hoverEvents, [], 'idling must not clear StageDockApp hoveredSlot');

  tree.props.onMouseMove({ screenX: 102, screenY: 100, buttons: 0 });
  tree = harness.render(StageDockTile, baseProps, attachRef);
  assert.doesNotMatch(tree.props.className, /\bis-pointer-idle\b/);

  const cardTree = harness.render(StageDockTile, { ...baseProps, isLive: false }, attachRef);
  assert.doesNotMatch(cardTree.props.className, /\bis-pointer-idle\b/);

  harness.cleanupAll();
});

// ============================================================================
// 5. CSS, DirectPlayer isolation & main/preload wiring contract tests
// ============================================================================

test('CSS & architecture contracts: unified wrapper sync, pinned-bar idle hide, isolated :has(), DirectPlayer zero new imports, named cleanup (F-11)', () => {
  const stageCss = fs.readFileSync(path.join(repoRoot, 'src/renderer/styles/stage.css'), 'utf8');
  const playerCss = fs.readFileSync(path.join(repoRoot, 'src/renderer/styles/player.css'), 'utf8');
  const dockCss = fs.readFileSync(path.join(repoRoot, 'src/stage-dock/styles.css'), 'utf8');
  const directPlayerSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/DirectPlayer.tsx'), 'utf8');
  const livePaneSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/LivePane.tsx'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/main.ts'), 'utf8');
  const wheelSrc = fs.readFileSync(path.join(repoRoot, 'src/main/webview-wheel.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(repoRoot, 'src/main/preload.ts'), 'utf8');

  // stage.css
  assert.ok(stageCss.includes('.pane-wrapper:hover:not(.is-pointer-idle) .pane-toolbar,'));
  assert.ok(stageCss.includes('.pane-wrapper:not(.is-pointer-idle) .pane-toolbar.pinned-bar,'));
  assert.ok(stageCss.includes('.pane-wrapper.is-stage-dock:not(.is-pointer-idle):has(.stage-dock-switch-overlay:hover),'));
  assert.ok(stageCss.includes('.pane-wrapper:not(.is-pointer-idle) .stage-dock-switch-overlay:hover .stage-dock-pill,'));

  // player.css
  assert.ok(playerCss.includes('.direct-player-root:where(:not(.is-pane-idle-managed)):hover .direct-controls-bar,'));
  assert.ok(playerCss.includes('.pane-wrapper.has-pointer-idle:hover:not(.is-pointer-idle) .direct-player-root.is-pane-idle-managed .direct-controls-bar,'));
  assert.ok(playerCss.includes('.direct-player-root:where(:not(.is-pane-idle-managed)) .direct-controls-bar:focus-within {'));
  assert.ok(playerCss.includes('.direct-player-root.is-pane-idle-managed .direct-controls-bar:has(:focus-visible) {'));
  assert.ok(playerCss.includes('.direct-player-root.is-pane-idle-managed .direct-controls-bar:has(select:open) {'));
  assert.ok(playerCss.includes('.pane-wrapper.has-pointer-idle.is-pointer-idle .direct-player-root.is-pane-idle-managed:not(.is-paused) .direct-live-dot::after {'));

  // stage-dock/styles.css
  assert.match(dockCss, /\.sd-tile-hud-actions\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/);
  assert.equal(dockCss.includes('.sd-preview-player:focus-within .sd-tile-hud-actions'), false);
  assert.ok(dockCss.includes('.sd-tile:where(:not(.is-pointer-idle)):hover {'));
  assert.ok(dockCss.includes('.sd-tile:where(:not(.is-pointer-idle)) .sd-preview-player:hover .sd-tile-hud-actions {'));
  assert.ok(dockCss.includes('.sd-tile-hud-actions:has(:focus-visible) {'));
  assert.ok(dockCss.includes('.sd-tile:where(:not(.is-pointer-idle)) .sd-preview-player:hover .sd-tile-promote-pill {'));

  // F-09: DirectPlayer zero new static imports
  assert.equal(directPlayerSrc.includes('usePanePointerIdle'), false);
  assert.equal(directPlayerSrc.includes('pane-pointer-idle'), false);

  // F-05: LivePane webview lifecycle effect remains decoupled from idle state
  const webviewEffectMatch = livePaneSrc.match(
    /el\.removeEventListener\('ipc-message', handleIpcMessage\);[\s\S]*?\}\s*,\s*\[([^\]]+)\]\);/
  );
  assert.ok(webviewEffectMatch, 'webview lifecycle effect found');
  assert.equal(webviewEffectMatch[1].includes('pointerIdle'), false);
  assert.equal(webviewEffectMatch[1].includes('isIdle'), false);

  // Main & preload wiring + F-10 scoped suppression + F-11 listener cleanup
  assert.ok(mainSrc.includes("guestContents.on('before-mouse-event', handleBeforeMouseEvent)"));
  assert.ok(mainSrc.includes('attachWebviewWheel(guestContents,'));
  assert.ok(wheelSrc.includes("guestContents.on('input-event', handleInputEvent)"));
  assert.ok(mainSrc.includes("guestContents.removeListener('before-mouse-event', handleBeforeMouseEvent)"));
  assert.ok(mainSrc.includes('detachWheel()'));
  assert.ok(wheelSrc.includes("guestContents.removeListener('input-event', handleInputEvent)"));
  assert.ok(mainSrc.includes('beginInjectedMove(cx, cy)'));
  assert.ok(mainSrc.includes('endInjectedMove(token1)'));
  assert.ok(mainSrc.includes('beginInjectedMove(bx, by)'));
  assert.ok(mainSrc.includes('endInjectedMove(token2)'));
  assert.ok(preloadSrc.includes("ipcRenderer.on('livehub:webview-pointer-activity'"));
});

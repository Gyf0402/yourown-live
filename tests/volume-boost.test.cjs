const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');

const {
  VOLUME_MIN,
  VOLUME_NORMAL_MAX,
  VOLUME_MAX,
  VOLUME_MAX_PERCENT,
  VOLUME_BOOST_PRESETS,
  clampVolume,
  toNativeMediaVolume,
  toVolumeBoostGain,
  isVolumeBoosted,
  formatVolumePercent,
  needsVolumeBoostConfirm,
  parseCustomVolumePercent,
  stepVolumeByDelta,
} = require('../dist-electron/shared/volume.js');
const { resolveMiniAudioState } = require('../dist-electron/shared/mini-window.js');
const {
  buildLayoutPresetPlan,
  captureLayoutPreset,
  sanitizeLayoutPresets,
} = require('../dist-electron/shared/layout-presets.js');
const {
  applyCastRemoteCommandToSettings,
  VersionedStateAuthority,
} = require('../dist-electron/shared/cast-command.js');
const { buildCanonicalUrl } = require('../dist-electron/shared/platforms.js');

const repoRoot = path.resolve(__dirname, '..');

function loadTsxModule(relativePath, replacements = {}, globals = {}) {
  const file = path.join(repoRoot, 'src', relativePath);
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
    if (id.startsWith('../shared/') || id.startsWith('../../shared/')) {
      return require(path.join(repoRoot, 'dist-electron', 'shared', path.basename(id) + '.js'));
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

/**
 * Lightweight stateful React hook runtime supporting component trees (e.g., DirectPlayer
 * rendering real VolumeBoostPopover + VolumeBoostConfirmDialog children) with per-instance
 * hook slots, effect lifecycles, and clean unmounts.
 */
function createComponentHarness() {
  const instances = new Map();
  let activeInstance = null;
  let hookCursor = 0;
  let stateDirty = false;

  function ensureInstance(key) {
    let inst = instances.get(key);
    if (!inst) {
      inst = { states: [], refs: [], effects: [], layoutEffects: [] };
      instances.set(key, inst);
    }
    return inst;
  }

  function unmountInstance(key) {
    const inst = instances.get(key);
    if (!inst) return;
    for (const eff of [...inst.layoutEffects, ...inst.effects]) {
      if (eff && typeof eff.cleanup === 'function') eff.cleanup();
    }
    instances.delete(key);
  }

  const hooks = {
    useState(init) {
      const inst = activeInstance;
      const i = hookCursor++;
      if (!(i in inst.states)) {
        inst.states[i] = typeof init === 'function' ? init() : init;
      }
      return [
        inst.states[i],
        (next) => {
          const prev = inst.states[i];
          const resolved = typeof next === 'function' ? next(prev) : next;
          if (!Object.is(prev, resolved)) {
            inst.states[i] = resolved;
            stateDirty = true;
          }
        },
      ];
    },
    useRef(init) {
      const inst = activeInstance;
      const i = hookCursor++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useCallback(fn, deps) {
      const inst = activeInstance;
      const i = hookCursor++;
      const prev = inst.memos?.[i];
      if (!inst.memos) inst.memos = [];
      const changed =
        !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps?.[idx]));
      if (changed) {
        inst.memos[i] = { value: fn, deps };
      }
      return inst.memos[i].value;
    },
    useMemo(fn, deps) {
      const inst = activeInstance;
      const i = hookCursor++;
      if (!inst.memos) inst.memos = [];
      const prev = inst.memos[i];
      const changed =
        !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps?.[idx]));
      if (changed) {
        inst.memos[i] = { value: fn(), deps };
      }
      return inst.memos[i].value;
    },
    useLayoutEffect(fn, deps) {
      const inst = activeInstance;
      const i = hookCursor++;
      inst.pendingLayout.push({ i, fn, deps });
    },
    useEffect(fn, deps) {
      const inst = activeInstance;
      const i = hookCursor++;
      inst.pendingEffects.push({ i, fn, deps });
    },
    memo(c) {
      return c;
    },
  };

  function flushList(list, store) {
    for (const item of list) {
      const prev = store[item.i];
      const changed =
        !prev || !item.deps || item.deps.some((d, idx) => !Object.is(d, prev.deps?.[idx]));
      if (changed) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        const cleanup = item.fn();
        store[item.i] = { deps: item.deps, cleanup };
      }
    }
  }

  function renderTree(Component, props, afterRender) {
    let tree;
    for (let pass = 0; pass < 8; pass += 1) {
      stateDirty = false;
      const visitedKeys = new Set();
      const pendingFlushes = [];

      function expand(node, pathKey) {
        if (node == null || typeof node !== 'object') return node;
        if (Array.isArray(node)) {
          return node.map((child, idx) => expand(child, `${pathKey}[${idx}]`));
        }
        if (typeof node.type === 'function') {
          const key = `${pathKey}:${node.type.name || 'anon'}:${node.key ?? ''}`;
          visitedKeys.add(key);
          const inst = ensureInstance(key);
          inst.pendingLayout = [];
          inst.pendingEffects = [];
          const prevInst = activeInstance;
          const prevCursor = hookCursor;
          activeInstance = inst;
          hookCursor = 0;
          let rendered;
          try {
            rendered = node.type(node.props || {});
          } finally {
            activeInstance = prevInst;
            hookCursor = prevCursor;
          }
          pendingFlushes.push(inst);
          return expand(rendered, key);
        }
        if (node.props && node.props.children !== undefined) {
          return {
            ...node,
            props: {
              ...node.props,
              children: expand(node.props.children, `${pathKey}.${String(node.type)}`),
            },
          };
        }
        return node;
      }

      tree = expand({ type: Component, props, key: 'root' }, 'root');

      // Unmount any child components that disappeared in this render
      for (const key of [...instances.keys()]) {
        if (!visitedKeys.has(key)) {
          unmountInstance(key);
        }
      }

      if (typeof afterRender === 'function') {
        afterRender(tree);
      }

      for (const inst of pendingFlushes) {
        flushList(inst.pendingLayout, inst.layoutEffects);
      }
      for (const inst of pendingFlushes) {
        flushList(inst.pendingEffects, inst.effects);
      }

      if (!stateDirty) break;
    }

    return tree;
  }

  function unmountAll() {
    for (const key of [...instances.keys()]) {
      unmountInstance(key);
    }
  }

  return { hooks, renderTree, unmountAll };
}

function createFakeVideo() {
  let _volume = 1;
  const listeners = new Map();
  return {
    muted: false,
    paused: false,
    seeking: false,
    ended: false,
    readyState: 4,
    currentTime: 10,
    videoWidth: 1920,
    videoHeight: 1080,
    playbackRate: 1,
    poster: '',
    buffered: { length: 0, start: () => 0, end: () => 0 },
    offsetParent: {},
    get volume() {
      return _volume;
    },
    set volume(v) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
        const err = new RangeError(`IndexSizeError: volume ${v} out of [0, 1]`);
        err.name = 'IndexSizeError';
        throw err;
      }
      _volume = v;
    },
    play: () => Promise.resolve(),
    pause: () => {},
    load: () => {},
    removeAttribute: () => {},
    canPlayType: () => '',
    addEventListener: (ev, fn) => {
      const set = listeners.get(ev) || new Set();
      set.add(fn);
      listeners.set(ev, set);
    },
    removeEventListener: (ev, fn) => {
      listeners.get(ev)?.delete(fn);
    },
  };
}

function createMockAudioContextClass({
  initialState = 'running',
  autoResolveResume = true,
  analyserRms = 0.06,
  failOnCreateCompressor = false,
} = {}) {
  const createdContexts = [];
  const attachedVideos = new WeakSet();

  function makeParam(initialValue) {
    const history = [];
    const param = {
      value: initialValue,
      history,
      cancelScheduledValues(t) {
        history.push({ op: 'cancel', t });
      },
      setValueAtTime(v, t) {
        param.value = v;
        history.push({ op: 'setValueAtTime', v, t });
      },
      setTargetAtTime(v, t, tc) {
        param.value = v;
        history.push({ op: 'setTargetAtTime', v, t, tc });
      },
    };
    return param;
  }

  function makeNode(kind) {
    const node = {
      kind,
      connections: new Set(),
      disconnectCount: 0,
      connect(dest) {
        node.connections.add(dest);
        return dest;
      },
      disconnect() {
        node.disconnectCount += 1;
        node.connections.clear();
      },
    };
    return node;
  }

  class MockAudioContext {
    constructor() {
      this.state = initialState;
      this.currentTime = 1.5;
      this.destination = { kind: 'destination' };
      this.listeners = new Map();
      this.sources = [];
      this.gains = [];
      this.compressors = [];
      this.analysers = [];
      this.resumeCalls = 0;
      createdContexts.push(this);
    }

    createMediaElementSource(video) {
      if (attachedVideos.has(video)) {
        const err = new Error('InvalidStateError: HTMLMediaElement already connected to another MediaElementAudioSourceNode');
        err.name = 'InvalidStateError';
        throw err;
      }
      attachedVideos.add(video);
      const node = makeNode('source');
      node.video = video;
      this.sources.push(node);
      return node;
    }

    createAnalyser() {
      const node = makeNode('analyser');
      node.fftSize = 1024;
      node.getFloatTimeDomainData = (buf) => {
        buf.fill(analyserRms);
      };
      this.analysers.push(node);
      return node;
    }

    createGain() {
      const node = makeNode('gain');
      node.gain = makeParam(1);
      this.gains.push(node);
      return node;
    }

    createDynamicsCompressor() {
      if (failOnCreateCompressor) {
        throw new Error('DynamicsCompressor unsupported');
      }
      const node = makeNode('compressor');
      node.threshold = makeParam(-24);
      node.knee = makeParam(30);
      node.ratio = makeParam(12);
      node.attack = makeParam(0.003);
      node.release = makeParam(0.25);
      this.compressors.push(node);
      return node;
    }

    addEventListener(ev, fn) {
      const set = this.listeners.get(ev) || new Set();
      set.add(fn);
      this.listeners.set(ev, set);
    }

    removeEventListener(ev, fn) {
      this.listeners.get(ev)?.delete(fn);
    }

    emitStateChange(nextState) {
      this.state = nextState;
      for (const fn of [...(this.listeners.get('statechange') || [])]) {
        fn({ type: 'statechange' });
      }
    }

    resume() {
      this.resumeCalls += 1;
      if (autoResolveResume && this.state === 'suspended') {
        this.emitStateChange('running');
      }
      return Promise.resolve();
    }
  }

  return { MockAudioContext, createdContexts };
}

// ---------------------------------------------------------------------------
// 1. Shared volume domain unit tests
// ---------------------------------------------------------------------------
test('shared/volume: 常量、钳制、原生音量与增益换算、自定义百分比解析', () => {
  assert.equal(VOLUME_MIN, 0);
  assert.equal(VOLUME_NORMAL_MAX, 1);
  assert.equal(VOLUME_MAX, 2);
  assert.equal(VOLUME_MAX_PERCENT, 200);
  assert.deepEqual([...VOLUME_BOOST_PRESETS], [1, 1.25, 1.5, 2]);

  assert.equal(clampVolume(0), 0);
  assert.equal(clampVolume(0.756), 0.76);
  assert.equal(clampVolume(1), 1);
  assert.equal(clampVolume(1.75), 1.75);
  assert.equal(clampVolume(2), 2);
  assert.equal(clampVolume(2.5), 2);
  assert.equal(clampVolume(9), 2);
  assert.equal(clampVolume(-2), 0);
  assert.equal(clampVolume(NaN, 0.8), 0.8);
  assert.equal(clampVolume(Infinity, 1), 1);
  assert.equal(clampVolume('2', 0.6), 0.6);

  assert.equal(toNativeMediaVolume(0), 0);
  assert.equal(toNativeMediaVolume(0.45), 0.45);
  assert.equal(toNativeMediaVolume(1), 1);
  assert.equal(toNativeMediaVolume(1.01), 1);
  assert.equal(toNativeMediaVolume(2), 1);
  assert.equal(toNativeMediaVolume(99), 1);

  assert.equal(toVolumeBoostGain(0), 1);
  assert.equal(toVolumeBoostGain(0.5), 1);
  assert.equal(toVolumeBoostGain(1), 1);
  assert.equal(toVolumeBoostGain(1.01), 1.01);
  assert.equal(toVolumeBoostGain(1.75), 1.75);
  assert.equal(toVolumeBoostGain(9), 2);

  assert.equal(isVolumeBoosted(1), false);
  assert.equal(isVolumeBoosted(1.01), true);
  assert.equal(formatVolumePercent(1.75), 175);
  assert.equal(formatVolumePercent(8), 200);

  assert.deepEqual(parseCustomVolumePercent('101'), { ok: true, volume: 1.01, percent: 101, clamped: false });
  assert.deepEqual(parseCustomVolumePercent('150'), { ok: true, volume: 1.5, percent: 150, clamped: false });
  assert.deepEqual(parseCustomVolumePercent(' 185% '), { ok: true, volume: 1.85, percent: 185, clamped: false });
  assert.deepEqual(parseCustomVolumePercent('200％'), { ok: true, volume: 2, percent: 200, clamped: false });
  assert.deepEqual(parseCustomVolumePercent('250'), { ok: true, volume: 2, percent: 200, clamped: true });
  assert.deepEqual(parseCustomVolumePercent('600'), { ok: true, volume: 2, percent: 200, clamped: true });
  assert.deepEqual(parseCustomVolumePercent('0'), { ok: true, volume: 0, percent: 0, clamped: false });

  for (const invalid of ['', '   ', 'abc', '-10', '120px', 'NaN']) {
    const res = parseCustomVolumePercent(invalid);
    assert.equal(res.ok, false, `输入 "${invalid}" 应校验失败`);
  }
});

test('shared/volume: needsVolumeBoostConfirm 跨过 100% 完整判定矩阵', () => {
  // 跨过 100% -> 需要二次确认
  assert.equal(needsVolumeBoostConfirm(0.99, 1.01, false), true);
  assert.equal(needsVolumeBoostConfirm(1.0, 1.01, false), true);
  assert.equal(needsVolumeBoostConfirm(0.5, 2.0, false), true);
  assert.equal(needsVolumeBoostConfirm(0, 1.5, false), true);
  // 静音态等效 0% -> 直接点增强仍必须弹窗确认
  assert.equal(needsVolumeBoostConfirm(1.5, 2.0, true), true);
  assert.equal(needsVolumeBoostConfirm(2.0, 2.0, true), true);

  // 已在 >100% 增强区间内继续调整 -> 不再重复弹窗
  assert.equal(needsVolumeBoostConfirm(1.01, 1.2, false), false);
  assert.equal(needsVolumeBoostConfirm(1.25, 1.5, false), false);
  assert.equal(needsVolumeBoostConfirm(1.5, 2.0, false), false);

  // 回落至 <=100% 或保持在 <=100% -> 不弹窗
  assert.equal(needsVolumeBoostConfirm(2.0, 0.8, false), false);
  assert.equal(needsVolumeBoostConfirm(2.0, 1.0, false), false);
  assert.equal(needsVolumeBoostConfirm(0.5, 1.0, false), false);
});

test('shared/volume: stepVolumeByDelta 精确整数百分比步进，常规态安全封顶 100%，增强态 10% 步进至 200% 并平滑回落', () => {
  assert.equal(stepVolumeByDelta(0.8, 1), 0.85);
  assert.equal(stepVolumeByDelta(0.8, -1), 0.75);
  assert.equal(stepVolumeByDelta(0.43, 1), 0.48);
  assert.equal(stepVolumeByDelta(0.43, -1), 0.38);
  assert.equal(stepVolumeByDelta(0.95, 1), 1);
  assert.equal(stepVolumeByDelta(0.99, 1), 1);
  assert.equal(stepVolumeByDelta(1.0, 1), 1);
  assert.equal(stepVolumeByDelta(0, -1), 0);

  assert.equal(stepVolumeByDelta(1.01, 1), 1.11);
  assert.equal(stepVolumeByDelta(1.5, 1), 1.6);
  assert.equal(stepVolumeByDelta(1.85, 1), 1.95);
  assert.equal(stepVolumeByDelta(1.9, 1), 2);
  assert.equal(stepVolumeByDelta(1.95, 1), 2);
  assert.equal(stepVolumeByDelta(2.0, 1), 2);

  assert.equal(stepVolumeByDelta(2.0, -1), 1.9);
  assert.equal(stepVolumeByDelta(1.14, -1), 1.04);
  assert.equal(stepVolumeByDelta(1.1, -1), 1);
  assert.equal(stepVolumeByDelta(1.05, -1), 1);

  // Exhaustive check over 0%..200%
  for (let pct = 0; pct <= 200; pct += 1) {
    const v = pct / 100;
    const expectedUp = pct > 100 ? Math.min(200, pct + 10) : Math.min(100, pct + 5);
    const expectedDown = pct > 100 ? Math.max(100, pct - 10) : Math.max(0, pct - 5);
    assert.equal(formatVolumePercent(stepVolumeByDelta(v, 1)), expectedUp);
    assert.equal(formatVolumePercent(stepVolumeByDelta(v, -1)), expectedDown);
  }
});

// ---------------------------------------------------------------------------
// 2. DirectPlayer Web Audio boost + limiter + AGC + suspended-context tests
// ---------------------------------------------------------------------------
function loadDirectPlayerWithEnv({
  audioCtxOptions = {},
  realPopover = false,
  docOverrides = {},
  windowOverrides = {},
} = {}) {
  const harness = createComponentHarness();
  const fakeVideo = createFakeVideo();
  const { MockAudioContext, createdContexts } = createMockAudioContextClass(audioCtxOptions);

  const windowListeners = new Map();
  const docListeners = new Map();
  const fakeWindow = {
    innerWidth: 1280,
    AudioContext: MockAudioContext,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    addEventListener: (ev, fn) => {
      const set = windowListeners.get(ev) || new Set();
      set.add(fn);
      windowListeners.set(ev, set);
    },
    removeEventListener: (ev, fn) => {
      windowListeners.get(ev)?.delete(fn);
    },
    ...windowOverrides,
  };
  const fakeDocument = {
    body: { tagName: 'BODY' },
    fullscreenElement: null,
    activeElement: null,
    hidden: false,
    querySelector: () => null,
    addEventListener: (ev, fn) => {
      const set = docListeners.get(ev) || new Set();
      set.add(fn);
      docListeners.set(ev, set);
    },
    removeEventListener: (ev, fn) => {
      docListeners.get(ev)?.delete(fn);
    },
    ...docOverrides,
  };

  const portalCalls = [];
  const fakeReactDom = {
    createPortal: (node, container) => {
      portalCalls.push(container);
      return node;
    },
  };

  const popoverMod = realPopover
    ? loadTsxModule(
        'renderer/components/VolumeBoostPopover.tsx',
        {
          react: harness.hooks,
          'react-dom': fakeReactDom,
        },
        { window: fakeWindow, document: fakeDocument, HTMLElement: function HTMLElement() {} }
      )
    : { VolumeBoostPopover: () => null, VolumeBoostConfirmDialog: () => null };

  const { DirectPlayer } = loadTsxModule(
    'renderer/components/DirectPlayer.tsx',
    {
      react: harness.hooks,
      'react-dom': fakeReactDom,
      'mpegts.js': { isSupported: () => false, Events: {} },
      'hls.js': { isSupported: () => false, Events: {} },
      '../player/douyu-flv-loader': {},
      '../player/huya-hevc-loader': {},
      './DanmakuOverlay': { DanmakuOverlay: () => null },
      './DanmakuSettingsPopover': { DanmakuSettingsPopover: () => null },
      './VolumeBoostPopover': popoverMod,
      './SuperChatPanel': { SuperChatPanel: () => null },
    },
    { window: fakeWindow, document: fakeDocument, HTMLElement: function HTMLElement() {} }
  );

  let lastVideoKey;
  let lastVideoRefObj = null;
  let activeFakeVideo = fakeVideo;
  const attachVideoRef = (tree) => {
    const videos = collectElements(tree, (el) => el.type === 'video');
    for (const v of videos) {
      if (lastVideoKey !== undefined && v.key !== lastVideoKey) {
        // Key changed -> React mounts a fresh HTMLVideoElement!
        activeFakeVideo = createFakeVideo();
      }
      lastVideoKey = v.key;
      if (v.props?.ref && typeof v.props.ref === 'object') {
        lastVideoRefObj = v.props.ref;
        v.props.ref.current = activeFakeVideo;
      }
    }
  };

  return {
    harness,
    DirectPlayer,
    get fakeVideo() {
      return activeFakeVideo;
    },
    clearVideoRefBeforeUnmount: () => {
      if (lastVideoRefObj) lastVideoRefObj.current = null;
    },
    createdContexts,
    portalCalls,
    fakeDocument,
    windowListeners,
    docListeners,
    render: (props) => harness.renderTree(DirectPlayer, props, attachVideoRef),
  };
}

test('DirectPlayer Web Audio: <=100% 零开销直出；>100% 启用 boostGain + -2dB/12:1 限幅；回落旁路；AGC 兼容共存；卸载清理', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const env = loadDirectPlayerWithEnv({ audioCtxOptions: { initialState: 'running', analyserRms: 0.06 } });

  const baseProps = {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '1000',
    streamKey: 'bilibili:1000',
    muted: false,
    volume: 0.75,
    volumeNormalize: false,
    reloadToken: 1,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: () => {},
  };

  // 1) <= 100% 且未开均衡 -> 零开销原生直出，绝不创建 AudioContext
  env.render(baseProps);
  assert.equal(env.fakeVideo.volume, 0.75);
  assert.equal(env.createdContexts.length, 0);

  env.render({ ...baseProps, volume: 1.0 });
  assert.equal(env.fakeVideo.volume, 1);
  assert.equal(env.createdContexts.length, 0);

  // 2) 增强至 125% / 150% / 200% -> video.volume 严守 [0, 1] 绝不抛 IndexSizeError
  for (const target of [1.25, 1.5, 2.0]) {
    env.render({ ...baseProps, volume: target });
    assert.equal(env.fakeVideo.volume, 1, `volume=${target} 时 video.volume 必须钳制为 1`);
    assert.equal(env.createdContexts.length, 1);
    const ctx = env.createdContexts[0];
    assert.equal(ctx.sources.length, 1, 'createMediaElementSource 全生命周期仅允许调用一次');
    const [agcGain, boostGain] = ctx.gains;
    const [compressor] = ctx.compressors;
    assert.equal(boostGain.gain.value, target);
    assert.equal(agcGain.gain.value, 1);
    assert.equal(compressor.threshold.value, -2);
    assert.equal(compressor.knee.value, 6);
    assert.equal(compressor.ratio.value, 12);
    assert.equal(compressor.attack.value, 0.003);
    assert.equal(compressor.release.value, 0.12);
    assert.equal(ctx.sources[0].connections.has(ctx.analysers[0]), false, '未开均衡不应挂载 analyser');
    assert.equal(ctx.sources[0].connections.has(agcGain), true);
    assert.equal(agcGain.connections.has(boostGain), true);
    assert.equal(boostGain.connections.has(compressor), true);
    assert.equal(compressor.connections.has(ctx.destination), true);
  }

  // 3) 回落至 0.8（未开均衡）-> 切回 source -> destination 旁路，video.volume = 0.8
  env.render({ ...baseProps, volume: 0.8 });
  {
    const ctx = env.createdContexts[0];
    assert.equal(env.fakeVideo.volume, 0.8);
    assert.equal(ctx.sources[0].connections.size, 1);
    assert.equal(ctx.sources[0].connections.has(ctx.destination), true);
    assert.equal(ctx.gains[1].gain.value, 1);
  }

  // 4) 同时开启跨房音量均衡 (AGC) + 175% 增强 -> analyser 接在 source 输出端不受 boostGain 污染
  env.render({ ...baseProps, volume: 1.75, volumeNormalize: true });
  {
    const ctx = env.createdContexts[0];
    const [agcGain, boostGain] = ctx.gains;
    const [compressor] = ctx.compressors;
    assert.equal(env.fakeVideo.volume, 1);
    assert.equal(boostGain.gain.value, 1.75);
    assert.equal(ctx.sources[0].connections.has(ctx.analysers[0]), true);
    assert.equal(ctx.sources[0].connections.has(agcGain), true);
    assert.equal(agcGain.connections.has(boostGain), true);
    assert.equal(boostGain.connections.has(compressor), true);
    assert.equal(compressor.threshold.value, -2);
    assert.equal(compressor.ratio.value, 12);

    // 推进 AGC 定时采样：analyserRms = 0.06, video.volume = 1 -> TARGET_RMS(0.126)/0.06 = 2.1 -> 抬升 agcGain
    t.mock.timers.tick(300);
    assert.ok(agcGain.gain.value > 1.05 && agcGain.gain.value < 2.6, `AGC 应平滑抬升，实际 ${agcGain.gain.value}`);
    const agcSnapshot = agcGain.gain.value;

    // 从 175% 降回 80% 但保持 AGC 开启 -> 压缩器切回 -10dB/4:1，boostGain 归 1，不重置平滑中的 AGC
    env.render({ ...baseProps, volume: 0.8, volumeNormalize: true });
    assert.equal(env.fakeVideo.volume, 0.8);
    assert.equal(boostGain.gain.value, 1);
    assert.equal(compressor.threshold.value, -10);
    assert.equal(compressor.ratio.value, 4);
    assert.equal(agcGain.gain.value, agcSnapshot);
  }

  // 5) 卸载清理：模拟 React 先将 videoRef 置空，卸载仍必须通过 attachedAudioVideoRef 断开全部节点
  const ctx = env.createdContexts[0];
  const prevDisconnects = ctx.sources[0].disconnectCount;
  env.clearVideoRefBeforeUnmount();
  env.harness.unmountAll();
  assert.ok(ctx.sources[0].disconnectCount > prevDisconnects, '即使 videoRef 已清空，卸载仍必须断开 Web Audio 节点');
  assert.equal(ctx.sources[0].connections.size, 0);
  assert.equal(ctx.gains[1].connections.size, 0);
});

test('DirectPlayer Web Audio: AudioContext 初始 suspended 时延迟挂载防静默，恢复 running 后自动生效并在卸载时解绑监听', () => {
  const env = loadDirectPlayerWithEnv({
    audioCtxOptions: { initialState: 'suspended', autoResolveResume: false },
  });

  const baseProps = {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '1001',
    streamKey: 'bilibili:1001',
    muted: false,
    volume: 2.0,
    volumeNormalize: false,
    reloadToken: 1,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: () => {},
  };

  env.render(baseProps);
  assert.equal(env.fakeVideo.volume, 1);
  assert.equal(env.createdContexts.length, 1);
  const ctx = env.createdContexts[0];
  assert.equal(ctx.resumeCalls, 1, '应尝试 resume AudioContext');
  assert.equal(ctx.sources.length, 0, 'AudioContext 处于 suspended 时不得提前 createMediaElementSource');
  assert.equal(ctx.listeners.get('statechange')?.size, 1, '应注册 statechange 监听等待运行');

  // 浏览器用户手势解锁 AudioContext -> 自动挂载并应用 200% 增益与限幅
  ctx.emitStateChange('running');
  assert.equal(ctx.sources.length, 1);
  assert.equal(ctx.gains[1].gain.value, 2);
  assert.equal(ctx.compressors[0].threshold.value, -2);
  assert.equal(ctx.compressors[0].ratio.value, 12);
  assert.equal(ctx.listeners.get('statechange')?.size, 0, '挂载完成后应移除 statechange 监听');

  env.harness.unmountAll();
  assert.equal(ctx.sources[0].connections.size, 0);
});

// ---------------------------------------------------------------------------
// 3. DirectPlayer + VolumeBoostPopover + VolumeBoostConfirmDialog 交互回归
// ---------------------------------------------------------------------------
test('DirectPlayer 跨 100% 二次弹窗确认交互：99%->101% 弹窗，取消保原值，确认生效；101%->120% 不弹窗；切房自动关闭', () => {
  const env = loadDirectPlayerWithEnv({
    audioCtxOptions: { initialState: 'running' },
    realPopover: true,
    docOverrides: { fullscreenElement: { tagName: 'DIV', id: 'fs-root' } },
  });

  const committed = [];
  let navGen = 1;
  let currentVolume = 0.99;
  const makeProps = (overrides = {}) => ({
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '2001',
    streamKey: 'bilibili:2001',
    muted: false,
    volume: currentVolume,
    reloadToken: 1,
    navigationGeneration: navGen,
    getNavigationGeneration: () => navGen,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => {
      currentVolume = v;
      committed.push(v);
    },
    ...overrides,
  });

  // 初始 99%：点击百分比徽标打开增强面板
  let tree = env.render(makeProps());
  const boostBtn = collectElements(tree, (el) => el.type === 'button' && String(el.props?.className || '').includes('direct-volume-boost-btn'))[0];
  assert.ok(boostBtn, '应渲染音量百分比徽标按钮');
  assert.equal(textOf(boostBtn), '99%');
  boostBtn.props.onClick();

  tree = env.render(makeProps());
  const findPopover = (t) => collectElements(t, (el) => el.props?.role === 'dialog' && el.props?.['aria-label'] === '音量增强')[0];
  const findConfirm = (t) => collectElements(t, (el) => el.props?.role === 'alertdialog')[0];
  assert.ok(findPopover(tree), '点击百分比徽标应弹出音量增强面板');
  assert.equal(findConfirm(tree), undefined);

  // 在自定义输入 101 并提交 -> 触发跨 100% 确认框，原音量 0.99 不变
  const submitCustom = (t, rawVal) => {
    const input = collectElements(t, (el) => el.type === 'input' && el.props?.['aria-label'] === '自定义音量百分比')[0];
    input.props.onChange({ target: { value: rawVal } });
    const t2 = env.render(makeProps());
    const form = collectElements(t2, (el) => el.type === 'form' && el.props?.className === 'volume-boost-custom-row')[0];
    form.props.onSubmit({ preventDefault: () => {} });
    return env.render(makeProps());
  };

  tree = submitCustom(tree, '101');
  let confirmDlg = findConfirm(tree);
  assert.ok(confirmDlg, '99% -> 101% 必须弹出确认对话框');
  assert.match(textOf(confirmDlg), /101%/);
  assert.equal(env.portalCalls.at(-1), env.fakeDocument.fullscreenElement, '确认弹窗必须 Portal 到 fullscreenElement ?? document.body');
  assert.deepEqual(committed, [], '未点确认前不得提交音量');
  assert.equal(env.fakeVideo.volume, 0.99, '未点确认前 video.volume 不得改变');
  assert.equal(env.createdContexts.length, 0, '未点确认前不得挂载 Web Audio');

  // 点击取消 -> 弹窗关闭，原音量保持 0.99
  const cancelBtn = collectElements(confirmDlg, (el) => el.type === 'button' && textOf(el) === '取消')[0];
  cancelBtn.props.onClick();
  tree = env.render(makeProps());
  assert.equal(findConfirm(tree), undefined);
  assert.deepEqual(committed, []);
  assert.equal(env.fakeVideo.volume, 0.99);

  // 再次提交 101 并点击「确认增强」 -> 立即生效 1.01 且 boostGain = 1.01
  tree = submitCustom(tree, '101');
  confirmDlg = findConfirm(tree);
  assert.ok(confirmDlg);
  const confirmBtn = collectElements(confirmDlg, (el) => el.type === 'button' && textOf(el) === '确认增强')[0];
  confirmBtn.props.onClick();
  tree = env.render(makeProps());
  assert.equal(findConfirm(tree), undefined);
  assert.deepEqual(committed, [1.01]);
  assert.equal(env.fakeVideo.volume, 1);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 1.01);

  // 已在 101% 增强区间内再输入 120 提交 -> 不弹窗直接生效 1.2
  tree = submitCustom(tree, '120');
  assert.equal(findConfirm(tree), undefined, '101% -> 120% 已在增强区间内不得重复弹窗');
  assert.deepEqual(committed, [1.01, 1.2]);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 1.2);

  // 超上限输入 300 -> 自动限制为 200% 并生效 2.0
  tree = submitCustom(tree, '300');
  assert.equal(findConfirm(tree), undefined);
  assert.deepEqual(committed, [1.01, 1.2, 2]);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 2);

  // 回落至 80% 后再次点击 200% 预设 -> 重新弹出确认框；切房（navigationGeneration 递增）自动关闭
  tree = submitCustom(tree, '80');
  assert.equal(findConfirm(tree), undefined);
  assert.equal(currentVolume, 0.8);
  const btn200 = collectElements(tree, (el) => el.type === 'button' && textOf(el) === '200%')[0];
  btn200.props.onClick();
  tree = env.render(makeProps());
  assert.ok(findConfirm(tree), '回落至 <=100% 后再次增强必须重新弹窗确认');

  navGen = 2;
  currentVolume = 0.6;
  tree = env.render(makeProps({ roomId: '2002', streamKey: 'bilibili:2002' }));
  assert.equal(findConfirm(tree), undefined, '切房后待确认弹窗必须自动关闭');
  assert.equal(findPopover(tree), undefined, '切房后增强面板必须自动关闭');
  assert.equal(env.fakeVideo.volume, 0.6);

  // Pad iOS canControlVolume=false 时隐藏增强按钮
  const iosTree = env.render(makeProps({ padMode: true, canControlVolume: false }));
  assert.equal(
    collectElements(iosTree, (el) => String(el.props?.className || '').includes('direct-volume-boost-btn')).length,
    0,
    'iOS 等无法脚本控音端必须隐藏音量增强按钮'
  );

  env.harness.unmountAll();
});

// ---------------------------------------------------------------------------
// 4. 手机扫码遥控器 RemoteApp 跨 100% 确认与增强指令回归
// ---------------------------------------------------------------------------
test('RemoteApp 手机遥控器：99%->101% 弹窗确认，101%->120% 直接发送，300% 钳制至 200%', async () => {
  const harness = createComponentHarness();
  const sent = [];
  let wsInstance = null;

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      wsInstance = this;
    }
    send(raw) {
      sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
  }
  FakeWebSocket.OPEN = 1;

  const fakeWindow = {
    location: { hash: '', pathname: '/remote', protocol: 'http:', host: '127.0.0.1:19527' },
    history: { replaceState: () => {} },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const { RemoteApp } = loadTsxModule(
    'remote/RemoteApp.tsx',
    { react: harness.hooks },
    {
      window: fakeWindow,
      localStorage: { removeItem: () => {} },
      fetch: async () => ({ ok: true, json: async () => ({ authenticated: true }) }),
      WebSocket: FakeWebSocket,
      crypto: { randomUUID: () => 'uuid-test' },
    }
  );

  const render = () => harness.renderTree(RemoteApp, {});
  render();
  await new Promise((r) => setImmediate(r));
  render();
  assert.ok(wsInstance, '配对后应建立 WebSocket');
  wsInstance.onopen();

  const pushState = (volume, muted = false) => {
    wsInstance.onmessage({
      data: JSON.stringify({
        type: 'REMOTE_STATE',
        targetSlotIndex: 0,
        panes: [{ slotIndex: 0, visualIndex: 0, isVisible: true, channelId: 'c1', platform: 'bilibili', title: '主播1', hasStream: true, muted, volume, danmakuEnabled: true }],
        channels: [],
        tvSettings: { muted, volume, fitMode: 'contain', danmakuEnabled: true, danmakuArea: 'half', danmakuOpacity: 0.85, danmakuFontSize: 18, danmakuScale: 1.45, danmakuSpeed: 1, danmakuMode: 'scroll', danmakuBlockKeywords: [] },
        stream: null,
        tvOnline: true,
        tvPlaying: true,
        tvMetrics: null,
      }),
    });
    return render();
  };

  let tree = pushState(0.99, false);
  const submitCustom = (t, raw) => {
    const input = collectElements(t, (el) => el.type === 'input' && el.props?.className === 'rm-boost-input')[0];
    input.props.onChange({ target: { value: raw } });
    const t2 = render();
    const form = collectElements(t2, (el) => el.type === 'form' && el.props?.className === 'rm-boost-custom')[0];
    form.props.onSubmit({ preventDefault: () => {} });
    return render();
  };

  // 99% -> 101%: 必须弹出确认框且暂不发 WS 指令
  tree = submitCustom(tree, '101');
  let confirm = collectElements(tree, (el) => el.props?.role === 'alertdialog')[0];
  assert.ok(confirm, '遥控器 99% -> 101% 应弹出确认框');
  assert.equal(sent.length, 0);

  // 点击取消不发指令
  collectElements(confirm, (el) => el.type === 'button' && textOf(el) === '取消')[0].props.onClick();
  tree = render();
  assert.equal(collectElements(tree, (el) => el.props?.role === 'alertdialog').length, 0);
  assert.equal(sent.length, 0);

  // 重新提交并确认 -> 发送 set-volume 1.01
  tree = submitCustom(tree, '101');
  confirm = collectElements(tree, (el) => el.props?.role === 'alertdialog')[0];
  collectElements(confirm, (el) => el.type === 'button' && textOf(el) === '确认增强')[0].props.onClick();
  tree = render();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'set-volume');
  assert.equal(sent[0].volume, 1.01);

  // 服务端同步回 1.01 后继续调节 120% -> 不弹窗直接发送
  tree = pushState(1.01, false);
  tree = submitCustom(tree, '120');
  assert.equal(collectElements(tree, (el) => el.props?.role === 'alertdialog').length, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].volume, 1.2);

  // 输入 300 -> 钳制为 200% 直接发送
  tree = pushState(1.2, false);
  tree = submitCustom(tree, '300');
  assert.equal(sent.length, 3);
  assert.equal(sent[2].volume, 2);

  harness.unmountAll();
});

// ---------------------------------------------------------------------------
// 5. 跨模块同步与持久化（Mini / Layout Presets / Cast Command / Authority / Pad）
// ---------------------------------------------------------------------------
test('跨模块音量增强同步与持久化：小窗叠加、看播分组、投屏命令、并发权威状态机与 Pad 本地存储', () => {
  // 5a) Mini window audio overlay preserves boosted values up to 2 and clamps >2
  const miniSettings = {
    globalMuted: false,
    soloSlotIndex: null,
    panes: [
      { slotIndex: 0, muted: false, volume: 1.75 },
      { slotIndex: 1, muted: false, volume: 9 },
    ],
  };
  assert.deepEqual(
    resolveMiniAudioState(0, miniSettings, { miniSlotIndex: null, miniOverride: null, bossHidden: false }),
    { effectiveMuted: false, effectiveVolume: 1.75 }
  );
  assert.deepEqual(
    resolveMiniAudioState(1, miniSettings, { miniSlotIndex: null, miniOverride: null, bossHidden: false }),
    { effectiveMuted: false, effectiveVolume: 2 }
  );
  assert.deepEqual(
    resolveMiniAudioState(0, miniSettings, {
      miniSlotIndex: 0,
      miniOverride: { muted: false, volume: 1.9 },
      bossHidden: false,
    }),
    { effectiveMuted: false, effectiveVolume: 1.9 }
  );

  // 5b) Layout presets capture, sanitize & restore boosted values
  const chA = {
    id: 'huya-100',
    platform: 'huya',
    roomId: '100',
    name: '虎牙A',
    url: buildCanonicalUrl('huya', '100'),
    group: '综合',
    createdAt: 1,
  };
  const baseSettings = {
    layout: '1x1',
    globalMuted: false,
    soloSlotIndex: null,
    splitRatios: { col: 50, row: 50 },
    panes: [
      { slotIndex: 0, channelId: chA.id, platform: 'huya', url: chA.url, title: chA.name, mode: 'pure', muted: false, volume: 1.75, fitMode: 'contain' },
      { slotIndex: 1, channelId: null, platform: null, url: null, title: '画面 2', mode: 'pure', muted: true, volume: 1, fitMode: 'contain' },
      { slotIndex: 2, channelId: null, platform: null, url: null, title: '画面 3', mode: 'pure', muted: true, volume: 1, fitMode: 'contain' },
      { slotIndex: 3, channelId: null, platform: null, url: null, title: '画面 4', mode: 'pure', muted: true, volume: 1, fitMode: 'contain' },
    ],
  };
  const captured = captureLayoutPreset({ name: '高音量房间', settings: baseSettings, stageDockOrder: [], channels: [chA], now: 1 });
  assert.equal(captured.ok, true);
  assert.equal(captured.preset.slots[0].volume, 1.75);

  const sanitized = sanitizeLayoutPresets([
    captured.preset,
    { ...captured.preset, id: 'p2', name: '超上限', slots: [{ ...captured.preset.slots[0], volume: 9.5 }] },
  ]);
  assert.equal(sanitized[0].slots[0].volume, 1.75);
  assert.equal(sanitized[1].slots[0].volume, 2);

  const restored = buildLayoutPresetPlan({
    currentSettings: { ...baseSettings, panes: baseSettings.panes.map((p) => ({ ...p, volume: 0.5 })) },
    currentStageDockOrder: [],
    preset: sanitized[0],
    channels: [chA],
  });
  assert.equal(restored.settings.panes[0].volume, 1.75);

  // 5c) Cast remote command & VersionedStateAuthority concurrent merge
  const afterRemote = applyCastRemoteCommandToSettings(baseSettings, [chA], {
    type: 'set-volume',
    slotIndex: 0,
    volume: 1.85,
  });
  assert.equal(afterRemote.panes[0].volume, 1.85);
  const clampedRemote = applyCastRemoteCommandToSettings(baseSettings, [chA], {
    type: 'set-volume',
    slotIndex: 0,
    volume: 9,
  });
  assert.equal(clampedRemote.panes[0].volume, 2);

  const authority = new VersionedStateAuthority({
    revision: 1,
    channels: [chA],
    settings: baseSettings,
  });
  const remoteRes = authority.applyRemoteCommand({ type: 'set-volume', slotIndex: 0, volume: 1.9 });
  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.state.settings.panes[0].volume, 1.9);
  // Stale desktop snapshot (rev 1) must NOT overwrite mobile's boosted 1.9
  const merged = authority.acceptDesktopSnapshot({
    revision: 1,
    channels: [chA],
    settings: { ...baseSettings, panes: baseSettings.panes.map((p, i) => (i === 0 ? { ...p, volume: 0.6 } : p)) },
  });
  assert.equal(merged.reconciledStale, true);
  assert.equal(merged.state.settings.panes[0].volume, 1.9);

  // 5d) Pad workspace storage
  const { sanitizePadWorkspace } = loadTsxModule('pad/pad-storage.ts');
  const padWs = sanitizePadWorkspace({
    slots: [
      { playRef: { kind: 'channel', channelId: chA.id }, volume: 1.75 },
      { playRef: { kind: 'channel', channelId: chA.id }, volume: 2 },
      { playRef: { kind: 'channel', channelId: chA.id }, volume: 12 },
    ],
  });
  assert.equal(padWs.slots[0].volume, 1.75);
  assert.equal(padWs.slots[1].volume, 2);
  assert.equal(padWs.slots[2].volume, 2);

  // 5e) F-11: VersionedStateAuthority.acceptDesktopSnapshot & buildLayoutPresetPlan clamp out-of-range volumes
  const dirtySnap = authority.acceptDesktopSnapshot({
    revision: authority.getRevision(),
    channels: [chA],
    settings: {
      ...baseSettings,
      layoutPresets: [{ ...captured.preset, slots: [{ ...captured.preset.slots[0], volume: 8 }] }],
      panes: [
        { ...baseSettings.panes[0], volume: 9 },
        { ...baseSettings.panes[1], volume: Number.NaN },
        { ...baseSettings.panes[2], volume: -Infinity },
        { ...baseSettings.panes[3], volume: -3 },
      ],
    },
  });
  assert.deepEqual(
    dirtySnap.state.settings.panes.map((p) => p.volume),
    [2, 1, 1, 0]
  );
  assert.equal(dirtySnap.state.settings.layoutPresets[0].slots[0].volume, 2);

  const clampedPlan = buildLayoutPresetPlan({
    currentSettings: baseSettings,
    currentStageDockOrder: [],
    preset: { ...captured.preset, slots: [{ ...captured.preset.slots[0], volume: 8 }] },
    channels: [chA],
  });
  assert.equal(clampedPlan.settings.panes[0].volume, 2);
});

// ---------------------------------------------------------------------------
// 6. Codex Review Audit 回归测试（F-01, F-03, F-05/06/16, F-07, F-08/09, F-10/12/13）
// ---------------------------------------------------------------------------
test('F-01 & F-05 回归：CastServer 开发态代理放行 volume/VolumeBoostPopover，并拒绝跨槽 set-volume', async () => {
  const { CastServer } = require('../dist-electron/main/cast-server.js');
  const http = require('node:http');
  const os = require('node:os');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yl-vol-cast-'));
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(`// ok ${req.url}`);
  });
  let server = null;

  try {
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstream.address().port;

    let persisted = {
      channels: [],
      settings: {
        layout: '1x2',
        globalMuted: false,
        soloSlotIndex: null,
        danmakuEnabled: true,
        castTargetSlotIndex: 1,
        panes: [
          { slotIndex: 0, channelId: 'ch-a', platform: 'huya', url: 'https://www.huya.com/100', title: 'A', muted: false, mode: 'pure', volume: 2 },
          { slotIndex: 1, channelId: 'ch-b', platform: 'huya', url: 'https://www.huya.com/200', title: 'B', muted: false, mode: 'pure', volume: 0.5 },
        ],
      },
    };
    const applied = [];
    server = new CastServer({
      distDir: path.join(repoRoot, 'dist'),
      pairedDevicesFilePath: path.join(tmpDir, 'cast-devices.json'),
      getDevServerUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getPersistedState: () => persisted,
      mutatePersistedState: (fn) => { persisted = fn(persisted); },
      resolveStream: async () => ({ ok: false }),
      getAuthSummary: () => ({}),
      danmakuManager: {
        setCastCallbacks: () => {},
        acquireLease: () => {},
        releaseLease: () => {},
        getLeaseSuperChatSnapshot: () => null,
        sendDanmaku: async () => ({ ok: false }),
      },
      onRemoteCommand: (cmd) => {
        applied.push(cmd);
        return { ok: true };
      },
    });
    server.targetSlotIndex = 1;

    const probeStatic = async (relPath) => {
      let statusCode = 0;
      const fakeRes = {
        writeHead(code) { statusCode = code; },
        end() {},
      };
      await server.serveAllowlistedStatic({ method: 'GET' }, fakeRes, relPath, '');
      return statusCode;
    };
    assert.equal(await probeStatic('/src/shared/volume.ts'), 200);
    assert.equal(await probeStatic('/src/renderer/components/VolumeBoostPopover.tsx'), 200);

    // Mismatched expectedSlotIndex (0 != active 1) must be rejected without mutating slot 1
    const acks = [];
    const fakeDev = { id: 'dev-1', processedCmdIds: new Map() };
    const fakeWs = { readyState: 1, send: (raw) => acks.push(JSON.parse(raw)) };
    server.handleRemoteWsMessage(fakeDev, fakeWs, {
      type: 'REMOTE_COMMAND',
      cmdId: 'cmd-mismatch-slot',
      action: 'set-volume',
      volume: 3,
      expectedSlotIndex: 0,
      expectedChannelId: 'ch-a',
    });
    assert.equal(acks.length, 1);
    assert.equal(acks[0].ok, false);
    assert.equal(applied.length, 0);
    assert.equal(persisted.settings.panes[1].volume, 0.5);

    // Matching expectedSlotIndex + expectedChannelId succeeds and preserves 1.75 boost (and clamps 3.5 -> 2)
    server.handleRemoteWsMessage(fakeDev, fakeWs, {
      type: 'REMOTE_COMMAND',
      cmdId: 'cmd-match',
      action: 'set-volume',
      volume: 1.75,
      expectedSlotIndex: 1,
      expectedChannelId: 'ch-b',
    });
    assert.equal(acks[1].ok, true);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].volume, 1.75);

    server.handleRemoteWsMessage(fakeDev, fakeWs, {
      type: 'REMOTE_COMMAND',
      cmdId: 'cmd-clamp-cap',
      action: 'set-volume',
      volume: 3.5,
      expectedSlotIndex: 1,
      expectedChannelId: 'ch-b',
    });
    assert.equal(acks[2].ok, true);
    assert.equal(applied[1].volume, 2);
  } finally {
    if (server) await server.stopAllCasting().catch(() => {});
    upstream.closeAllConnections?.();
    upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-08, F-09, F-10, F-12 & F-13 回归：遥控降音打断防抖、实时代次/切房校验、旁路挂起恢复、关闭重置、初始化容错与连续调音不饿死 AGC', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  // 1) F-08 & F-09: Remote volume-down supersedes pending 240ms desktop debounce; live navGen & streamKey guard
  const env = loadDirectPlayerWithEnv({
    audioCtxOptions: { initialState: 'running', analyserRms: 0.06 },
    realPopover: true,
  });
  const committed = [];
  let navGen = 1;
  let props = {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '3001',
    streamKey: 'bilibili:3001',
    muted: false,
    volume: 1.8,
    volumeSyncSeq: 1,
    volumeNormalize: true,
    reloadToken: 1,
    navigationGeneration: navGen,
    getNavigationGeneration: () => navGen,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => committed.push(v),
  };

  let tree = env.render(props);
  // Desktop scrolls 180% -> 190% (240ms debounce pending)
  tree.props.onWheel({ deltaY: -100, preventDefault: () => {}, target: null });
  tree = env.render(props);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 1.9);

  // Within 100ms, mobile remote lowers volume to 0.5 -> must cancel pending 1.9 debounce & immediately apply 0.5
  t.mock.timers.tick(100);
  props = { ...props, volume: 0.5 };
  tree = env.render(props);
  assert.equal(env.fakeVideo.volume, 0.5);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 1);
  t.mock.timers.tick(300);
  assert.deepEqual(committed, [], '遥控降音后旧 240ms 防抖不得回写 1.9');

  // Same-value external volumeSyncSeq (e.g. TV receives TV_SETTINGS=1.5 while local wheel moved 1.5 -> 1.6) cancels debounce
  props = { ...props, volume: 1.5, volumeSyncSeq: 2, volumeNormalize: false };
  tree = env.render(props);
  tree.props.onWheel({ deltaY: -100, preventDefault: () => {}, target: null });
  tree = env.render(props);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 1.6);
  t.mock.timers.tick(100);
  props = { ...props, volume: 1.5, volumeSyncSeq: 3 };
  tree = env.render(props);
  assert.equal(env.createdContexts[0].gains[1].gain.value, 1.5);
  t.mock.timers.tick(300);
  assert.deepEqual(committed, [], '外部 volumeSyncSeq 同步同值 150% 时也必须取消未提交的本地 160% 防抖');

  // F-13: Continuous wheel steps every 100ms while volumeNormalize=true must NOT starve the 260ms AGC timer
  props = { ...props, volume: 1.2, volumeNormalize: true };
  tree = env.render(props);
  const agcGain = env.createdContexts[0].gains[0];
  const initialAgcHistoryLen = agcGain.gain.history.filter((h) => h.op === 'setTargetAtTime').length;
  for (let i = 0; i < 6; i += 1) {
    tree.props.onWheel({ deltaY: -100, preventDefault: () => {}, target: null });
    tree = env.render(props);
    t.mock.timers.tick(100);
  }
  const afterAgcUpdates = agcGain.gain.history.filter((h) => h.op === 'setTargetAtTime').length;
  assert.ok(afterAgcUpdates > initialAgcHistoryLen, '连续滚轮调音期间 AGC 260ms 采样不应被反复重置饿死');

  // F-09a: Live getNavigationGeneration() bump right before clicking confirm discards stale commit
  committed.length = 0;
  props = { ...props, volume: 0.8, volumeNormalize: false };
  tree = env.render(props);
  const boostBtn = collectElements(tree, (el) => el.type === 'button' && String(el.props?.className || '').includes('direct-volume-boost-btn'))[0];
  boostBtn.props.onClick();
  tree = env.render(props);
  const btn200 = collectElements(tree, (el) => el.type === 'button' && textOf(el) === '200%')[0];
  btn200.props.onClick();
  tree = env.render(props);
  const confirmBtn = collectElements(tree, (el) => el.type === 'button' && textOf(el) === '确认增强')[0];
  assert.ok(confirmBtn);
  navGen = 2; // Live generation advances BEFORE React re-renders!
  confirmBtn.props.onClick();
  assert.deepEqual(committed, [], '点击确认瞬间若导航代次已变更，必须丢弃旧确认提交');

  // F-09b: Pad streamKey change (without navigationGeneration) cancels pending 240ms debounce
  const padProps = { ...props, padMode: true, navigationGeneration: undefined, getNavigationGeneration: undefined, streamKey: 'bilibili:4001', volume: 2.0 };
  tree = env.render(padProps);
  tree.props.onWheel({ deltaY: -100, preventDefault: () => {}, target: null });
  t.mock.timers.tick(100);
  tree = env.render({ ...padProps, streamKey: 'bilibili:4002', volume: 0.4 });
  t.mock.timers.tick(300);
  assert.deepEqual(committed, [], 'Pad 仅变更 streamKey 切房时也必须取消旧房防抖提交');

  // F-10a: Already-attached AudioContext suspended while in bypass (100%) resumes on user click/wheel
  const ctx0 = env.createdContexts[0];
  tree = env.render({ ...padProps, streamKey: 'bilibili:4002', volume: 1.0, volumeNormalize: false });
  ctx0.state = 'suspended';
  const resumeBefore = ctx0.resumeCalls;
  tree.props.onMouseDown();
  assert.ok(ctx0.resumeCalls > resumeBefore, '旁路模式下已接入视频的 AudioContext 挂起后，点击播放器必须触发 resume');

  // F-10b: Closed AudioContext resets <video> key and creates a fresh AudioContext
  ctx0.state = 'closed';
  tree = env.render({ ...padProps, streamKey: 'bilibili:4002', volume: 2.0, volumeNormalize: false });
  assert.equal(env.createdContexts.length, 2, '原 AudioContext 关闭后必须重建 video 并接入新 AudioContext');
  assert.equal(env.createdContexts[1].gains[1].gain.value, 2);

  env.harness.unmountAll();

  // 2) F-12: Failure in createDynamicsCompressor must NOT orphan createMediaElementSource
  const failEnv = loadDirectPlayerWithEnv({
    audioCtxOptions: { initialState: 'running', failOnCreateCompressor: true },
  });
  failEnv.render({
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '5001',
    streamKey: 'bilibili:5001',
    muted: false,
    volume: 2.0,
    reloadToken: 1,
    onToggleMute: () => {},
    onReload: () => {},
  });
  assert.equal(failEnv.createdContexts[0].sources.length, 0, '前置节点初始化异常时绝不能留下未接线的 MediaElementAudioSourceNode');
  failEnv.harness.unmountAll();
});

test('F-05, F-06 & F-16 回归：RemoteApp 切槽防串台、心跳防回跳、失败 ACK 回滚确认基线与确认框焦点锁定', async () => {
  const harness = createComponentHarness();
  const sent = [];
  let wsInstance = null;

  class FakeWebSocket {
    constructor() { this.readyState = 1; wsInstance = this; }
    send(raw) { sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
  }
  FakeWebSocket.OPEN = 1;

  const winListeners = new Map();
  const fakeWindow = {
    location: { hash: '', pathname: '/remote', protocol: 'http:', host: '127.0.0.1:19527' },
    history: { replaceState: () => {} },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    addEventListener: (ev, fn) => { winListeners.set(ev, fn); },
    removeEventListener: (ev) => { winListeners.delete(ev); },
  };

  const { RemoteApp } = loadTsxModule(
    'remote/RemoteApp.tsx',
    { react: harness.hooks },
    {
      window: fakeWindow,
      document: { activeElement: null },
      HTMLElement: function HTMLElement() {},
      localStorage: { removeItem: () => {} },
      fetch: async () => ({ ok: true, json: async () => ({ authenticated: true }) }),
      WebSocket: FakeWebSocket,
      crypto: { randomUUID: () => `id-${sent.length + 1}` },
    }
  );

  const render = () => harness.renderTree(RemoteApp, {});
  render();
  await new Promise((r) => setImmediate(r));
  render();
  wsInstance.onopen();

  const pushState = (targetSlotIndex, volume, muted = false) => {
    wsInstance.onmessage({
      data: JSON.stringify({
        type: 'REMOTE_STATE',
        targetSlotIndex,
        panes: [
          { slotIndex: 0, visualIndex: 0, isVisible: true, channelId: 'ch-a', platform: 'bilibili', title: 'A', hasStream: true, muted: false, volume: 2.0, danmakuEnabled: true },
          { slotIndex: 1, visualIndex: 1, isVisible: true, channelId: 'ch-b', platform: 'bilibili', title: 'B', hasStream: true, muted: false, volume: 0.5, danmakuEnabled: true },
        ],
        channels: [],
        tvSettings: { muted, volume, fitMode: 'contain', danmakuEnabled: true, danmakuArea: 'half', danmakuOpacity: 0.85, danmakuFontSize: 18, danmakuScale: 1.45, danmakuSpeed: 1, danmakuMode: 'scroll', danmakuBlockKeywords: [] },
        stream: null,
        tvOnline: true,
        tvPlaying: true,
        tvMetrics: null,
      }),
    });
    return render();
  };

  // Start on Slot 0 at 200%, click Slot 1 tab -> before REMOTE_STATE arrives, boost chip 150% must be disabled/blocked!
  let tree = pushState(0, 2.0);
  const slot1Btn = collectElements(tree, (el) => el.type === 'button' && textOf(el) === '画面 2')[0];
  slot1Btn.props.onClick();
  tree = render();
  assert.equal(sent.at(-1).action, 'select-slot');
  const chip150WhileSwitching = collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0];
  assert.equal(chip150WhileSwitching.props.disabled, true, '切槽期间应禁用调音按钮防止串台');
  chip150WhileSwitching.props.onClick();
  assert.equal(sent.filter((c) => c.action === 'set-volume').length, 0, '切槽未完成前不得发送 set-volume');

  // P1-1: Bounce back to Slot 0 before Slot 1 REMOTE_STATE arrives -> must clear switchingSlotTo lock immediately!
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '画面 1')[0].props.onClick();
  tree = render();
  assert.equal(collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0].props.disabled, false, '切回原槽位必须立即解除切槽锁定');

  // P1-1: Concurrent desktop switch (Slot 1 ACK ok while server actually moved to Slot 2) must NOT lock controls!
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '画面 2')[0].props.onClick();
  tree = render();
  const switchCmd = sent.at(-1);
  assert.equal(collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0].props.disabled, true);
  wsInstance.onmessage({ data: JSON.stringify({ type: 'REMOTE_ACK', cmdId: switchCmd.cmdId, ok: true }) });
  tree = render();
  assert.equal(collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0].props.disabled, false, 'select-slot ACK 后不得因桌面并发切槽永久锁死控件');

  // P1-1: Disconnected WS click on Slot 1 must NOT leave switchingSlotTo stuck once WS reconnects
  wsInstance.readyState = 3;
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '画面 2')[0].props.onClick();
  tree = render();
  assert.equal(collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0].props.disabled, false, '断线状态下点击切槽不得锁死遥控音量控件');
  wsInstance.readyState = 1;

  // Slot 1 state arrives at 50%: click 150% -> prompts confirm (F-16: background inert + Escape/Tab focus trap)
  tree = pushState(1, 0.5);
  const customInput = collectElements(tree, (el) => el.type === 'input' && el.props?.className === 'rm-boost-input')[0];
  assert.equal(customInput.props.type, 'text', 'P2-2: 自定义百分比输入框应使用 type=text 以支持粘贴 150%');
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0].props.onClick();
  tree = render();
  assert.equal(collectElements(tree, (el) => el.type === 'section' && el.props?.inert === true).length, 2, '确认框打开期间背景卡片应设为 inert');
  // P2-4: Exercise Escape key trap on RemoteApp confirm dialog
  const keyTrap = winListeners.get('keydown');
  assert.equal(typeof keyTrap, 'function');
  let escPrevented = false;
  keyTrap({ key: 'Escape', preventDefault: () => { escPrevented = true; }, stopPropagation: () => {} });
  assert.equal(escPrevented, true);
  tree = render();
  assert.equal(collectElements(tree, (el) => el.props?.role === 'alertdialog').length, 0, 'Escape 应关闭遥控确认框');

  // Re-open 150% confirm and confirm -> sends set-volume
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0].props.onClick();
  tree = render();
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '确认增强')[0].props.onClick();
  tree = render();
  const boostCmd = sent.at(-1);
  assert.equal(boostCmd.action, 'set-volume');
  assert.equal(boostCmd.expectedSlotIndex, 1);

  // F-06: Server rejects boost command with ok:false -> localVol rolls back to 50%, so next 200% STILL prompts confirm!
  wsInstance.onmessage({ data: JSON.stringify({ type: 'REMOTE_ACK', cmdId: boostCmd.cmdId, ok: false, error: '失败' }) });
  tree = render();
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '200%')[0].props.onClick();
  tree = render();
  assert.equal(collectElements(tree, (el) => el.props?.role === 'alertdialog').length, 1, '失败 ACK 回滚后再次增强必须重新弹出确认框');

  // F-06: Heartbeat REMOTE_STATE during active slider drag from 200% -> 45% must NOT snap slider back to 200%
  tree = pushState(0, 2.0);
  const slider = collectElements(tree, (el) => el.type === 'input' && el.props?.type === 'range')[0];
  slider.props.onChange({ target: { value: '0.45' } });
  tree = pushState(0, 2.0); // Stale heartbeat while 140ms debounce is pending
  const sliderAfterHb = collectElements(tree, (el) => el.type === 'input' && el.props?.type === 'range')[0];
  assert.equal(sliderAfterHb.props.value, 0.45, '防抖期间收到旧心跳不得让滑块回跳');

  harness.unmountAll();
});

test('F-07 回归：TvApp 切槽清空本地音量/静音覆盖，异槽 TV_SETTINGS 不提前影响当前播放', async () => {
  const harness = createComponentHarness();
  let wsInstance = null;

  class FakeWebSocket {
    constructor() { this.readyState = 1; wsInstance = this; }
    send() {}
    close() { this.readyState = 3; }
  }
  FakeWebSocket.OPEN = 1;

  let latestPlayerProps = null;
  const DirectPlayerSpy = (props) => {
    latestPlayerProps = props;
    return null;
  };
  const tvMod = loadTsxModule(
    'tv/TvApp.tsx',
    {
      react: harness.hooks,
      '../renderer/codec-probe': { probeCodecCapabilities: () => ({ flvMse: true, hlsJs: true, nativeHls: false }) },
      '../renderer/components/DirectPlayer': { DirectPlayer: DirectPlayerSpy },
      '../renderer/components/DanmakuOverlay': {},
    },
    {
      window: {
        location: { origin: 'http://127.0.0.1:19527', protocol: 'http:', host: '127.0.0.1:19527' },
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (id) => clearInterval(id),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      document: { activeElement: null, body: {}, querySelector: () => null },
      localStorage: { removeItem: () => {} },
      fetch: async () => ({ ok: true, json: async () => ({ authenticated: true }) }),
      WebSocket: FakeWebSocket,
    }
  );

  const render = () => harness.renderTree(tvMod.TvApp, {});
  render();
  await new Promise((r) => setImmediate(r));
  render();
  wsInstance.onopen();

  // Slot 0 live muted @ 100%
  wsInstance.onmessage({
    data: JSON.stringify({
      type: 'TV_WELCOME',
      settings: { muted: true, volume: 1, fitMode: 'contain', danmakuEnabled: true, danmakuArea: 'half', danmakuOpacity: 0.85, danmakuFontSize: 18, danmakuScale: 1.45, danmakuSpeed: 1, danmakuMode: 'scroll', danmakuBlockKeywords: [] },
      stream: { epoch: 1, slotIndex: 0, platform: 'bilibili', roomId: '100', status: 'live', flvProxyUrl: '/cast/media/a.flv', qualities: [], lines: [], danmakuSupported: true },
    }),
  });
  render();
  assert.equal(latestPlayerProps.volume, 1);
  assert.equal(latestPlayerProps.muted, true);

  // Local TV user unmutes & boosts Slot 0 to 200%
  latestPlayerProps.onToggleMute();
  latestPlayerProps.onChangeVolume(2);
  render();
  assert.equal(latestPlayerProps.volume, 2);
  assert.equal(latestPlayerProps.muted, false);

  // Out-of-slot TV_SETTINGS for Slot 1 arrives before Slot 1's TV_STREAM -> must NOT affect Slot 0!
  wsInstance.onmessage({
    data: JSON.stringify({
      type: 'TV_SETTINGS',
      targetSlotIndex: 1,
      settings: { muted: true, volume: 0.5, fitMode: 'contain', danmakuEnabled: true, danmakuArea: 'half', danmakuOpacity: 0.85, danmakuFontSize: 18, danmakuScale: 1.45, danmakuSpeed: 1, danmakuMode: 'scroll', danmakuBlockKeywords: [] },
    }),
  });
  render();
  assert.equal(latestPlayerProps.volume, 2, '异槽 TV_SETTINGS 不应提前改变仍在播的 Slot 0');

  // Slot 1's TV_STREAM arrives -> local Slot 0 override (200% / unmuted) MUST be cleared and Slot 1 settings (50% / muted) applied!
  wsInstance.onmessage({
    data: JSON.stringify({
      type: 'TV_STREAM',
      stream: { epoch: 2, slotIndex: 1, platform: 'huya', roomId: '200', status: 'live', flvProxyUrl: '/cast/media/b.flv', qualities: [], lines: [], danmakuSupported: true },
    }),
  });
  render();
  assert.equal(latestPlayerProps.slotIndex, 1);
  assert.equal(latestPlayerProps.volume, 0.5, '切到 Slot 1 后必须清除 Slot 0 的 200% 本地覆盖并采用 Slot 1 设置');
  assert.equal(latestPlayerProps.muted, true, '切到 Slot 1 后必须清除 Slot 0 的本地解除静音覆盖');

  harness.unmountAll();
});

test('F-03 & P1-2 & P2-3 回归：TV/Pad 自动播放被拦截静音后徽标/滑块/滚轮/快捷键与确认弹窗完整一致', async () => {
  const env = loadDirectPlayerWithEnv({
    audioCtxOptions: { initialState: 'running' },
    realPopover: true,
  });
  let playAttempt = 0;
  env.fakeVideo.canPlayType = () => 'probably';
  env.fakeVideo.play = () => {
    playAttempt += 1;
    if (playAttempt === 1) {
      const err = new Error('Autoplay blocked');
      err.name = 'NotAllowedError';
      return Promise.reject(err);
    }
    return Promise.resolve();
  };

  let curVol = 1.8;
  let fullscreenCalls = 0;
  const makeProps = () => ({
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '6001',
    streamKey: 'bilibili:6001',
    hlsUrl: 'https://stream.test/6001.m3u8',
    tvMode: true,
    muted: false,
    volume: curVol,
    reloadToken: 1,
    onToggleMute: () => {},
    onToggleFullscreen: () => { fullscreenCalls += 1; },
    onReload: () => {},
    onChangeVolume: (v) => { curVol = v; },
  });

  env.render(makeProps());
  await new Promise((r) => setImmediate(r));
  let tree = env.render(makeProps());
  assert.equal(env.fakeVideo.muted, true, 'NotAllowedError 后视频应保持静音');
  const badge = collectElements(tree, (el) => el.type === 'button' && String(el.props?.className || '').includes('direct-volume-boost-btn'))[0];
  assert.equal(textOf(badge), '0%', '自动播放静音期间百分比徽标应真实显示 0%');

  // 打开增强面板点 150% -> 尽管已保存音量 180%，因当前实际静音(0%)必须弹窗确认
  badge.props.onClick();
  tree = env.render(makeProps());
  const customInput = collectElements(tree, (el) => el.type === 'input' && el.props?.['aria-label'] === '自定义音量百分比')[0];
  assert.equal(customInput.props.type, 'text', 'P2-2: 增强面板自定义输入应使用 type=text 以支持粘贴 %');
  const btn150 = collectElements(tree, (el) => el.type === 'button' && textOf(el) === '150%')[0];
  btn150.props.onClick();
  tree = env.render(makeProps());
  assert.equal(collectElements(tree, (el) => el.props?.role === 'alertdialog').length, 1, '自动播放静音态选择 150% 必须弹出确认框');
  assert.equal(env.fakeVideo.muted, true, '确认前视频必须保持静音');

  // P2-3: 确认框打开期间按 F / ArrowUp 不得透传触发全屏或增音
  tree.props.onKeyDown({ key: 'f', nativeEvent: { isComposing: false }, preventDefault: () => {}, stopPropagation: () => {}, target: null });
  tree.props.onKeyDown({ key: 'ArrowUp', nativeEvent: { isComposing: false }, preventDefault: () => {}, stopPropagation: () => {}, target: null });
  assert.equal(fullscreenCalls, 0, '确认框打开期间按键不得触发底层全屏快捷键');
  assert.equal(env.fakeVideo.muted, true);

  // 点击确认后在用户手势中解除静音并生效 150%
  collectElements(tree, (el) => el.type === 'button' && textOf(el) === '确认增强')[0].props.onClick();
  tree = env.render(makeProps());
  assert.equal(curVol, 1.5);
  assert.equal(env.fakeVideo.muted, false);
  env.harness.unmountAll();

  // P1-2: Autoplay-blocked wheel/ArrowUp starts safely from 0% -> 5% (never 180% -> 190%) and unblocks sound
  const envWheel = loadDirectPlayerWithEnv({ audioCtxOptions: { initialState: 'running' } });
  let wheelPlayAttempt = 0;
  envWheel.fakeVideo.canPlayType = () => 'probably';
  envWheel.fakeVideo.play = () => {
    wheelPlayAttempt += 1;
    if (wheelPlayAttempt === 1) {
      const err = new Error('Autoplay blocked');
      err.name = 'NotAllowedError';
      return Promise.reject(err);
    }
    return Promise.resolve();
  };
  const wheelProps = {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '6002',
    streamKey: 'bilibili:6002',
    hlsUrl: 'https://stream.test/6002.m3u8',
    tvMode: true,
    muted: false,
    volume: 1.8,
    reloadToken: 1,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: () => {},
  };
  envWheel.render(wheelProps);
  await new Promise((r) => setImmediate(r));
  let wheelTree = envWheel.render(wheelProps);
  assert.equal(envWheel.fakeVideo.muted, true);
  wheelTree.props.onWheel({ deltaY: -100, preventDefault: () => {}, target: null });
  wheelTree = envWheel.render(wheelProps);
  assert.equal(envWheel.fakeVideo.muted, false, '自动播放被拦截时滚轮上调应顺势解锁声音');
  assert.equal(envWheel.fakeVideo.volume, 0.05, '自动播放被拦截时滚轮上调必须从有效 0% 起步到 5%，不得跳到 190%');
  envWheel.harness.unmountAll();

  // P1-2: Autoplay-blocked slider drag from 0% -> 60% unblocks sound instead of snapping back to 0%
  const envSlider = loadDirectPlayerWithEnv({ audioCtxOptions: { initialState: 'running' } });
  let sliderPlayAttempt = 0;
  envSlider.fakeVideo.canPlayType = () => 'probably';
  envSlider.fakeVideo.play = () => {
    sliderPlayAttempt += 1;
    if (sliderPlayAttempt === 1) {
      const err = new Error('Autoplay blocked');
      err.name = 'NotAllowedError';
      return Promise.reject(err);
    }
    return Promise.resolve();
  };
  const sliderProps = { ...wheelProps, roomId: '6003', streamKey: 'bilibili:6003', volume: 1.5 };
  envSlider.render(sliderProps);
  await new Promise((r) => setImmediate(r));
  let sliderTree = envSlider.render(sliderProps);
  assert.equal(envSlider.fakeVideo.muted, true);
  const sliderEl = collectElements(sliderTree, (el) => el.type === 'input' && el.props?.type === 'range')[0];
  assert.equal(sliderEl.props.value, 0);
  sliderEl.props.onChange({ target: { value: '0.6' } });
  sliderTree = envSlider.render(sliderProps);
  assert.equal(envSlider.fakeVideo.muted, false, '自动播放被拦截时拖动滑块应解锁声音');
  assert.equal(envSlider.fakeVideo.volume, 0.6);
  const sliderAfter = collectElements(sliderTree, (el) => el.type === 'input' && el.props?.type === 'range')[0];
  assert.equal(sliderAfter.props.value, 0.6, '拖动滑块后不得回弹为 0%');
  envSlider.harness.unmountAll();
});

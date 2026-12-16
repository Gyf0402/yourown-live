const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const {
  DEFAULT_MINI_CHAT_POSITION: defaultPosition, MAX_STORED_MINI_CHAT_ROOMS: roomLimit,
  MINI_CHAT_POSITIONS_STORAGE_KEY: storageKey, getMiniChatPositionForRoom, setMiniChatPositionForRoom,
  layoutMiniChat, moveMiniChat, parseMiniChatPosition, parseMiniChatPositionMap, normalizeMiniChatRoomKey,
} = require('../dist-electron/shared/mini-chat-position.js');

function makeStorage() {
  const entries = new Map();
  const writes = [];
  return {
    writes,
    getItem: key => entries.get(key) ?? null,
    setItem(key, value) {
      entries.set(key, value);
      writes.push(key);
    },
  };
}

test('默认位置保留原有边距，面板增高后仍固定在所选的上下边缘', () => {
  assert.deepEqual(layoutMiniChat(defaultPosition, 800, 500, 200, 100), {
    ready: true, left: 10, top: 344, travelX: 580, travelY: 298,
    gutter: 10, topInset: 46, bottomInset: 56,
  });
  for (const panelH of [80, 150, 210]) {
    assert.equal(layoutMiniChat(defaultPosition, 800, 500, 200, panelH).top + panelH, 444);
    const topRight = layoutMiniChat({ x: 1, y: 0 }, 800, 500, 200, panelH);
    assert.equal(topRight.top, 46);
    assert.equal(topRight.left + 200, 790);
  }
});

test('小分屏按比例收紧安全边距，测量为空时回退到 CSS', () => {
  assert.equal(layoutMiniChat(defaultPosition, 800, 500, 0, 0).ready, false);
  for (const x of [0, 0.5, 1]) {
    for (const y of [0, 0.5, 1]) {
      const { left, top, travelX, travelY, topInset, bottomInset } = layoutMiniChat({ x, y }, 110, 85, 101, 68);
      assert.ok(left >= 0 && left + 101 <= 110);
      assert.ok(top >= 0 && top + 68 <= 85);
      assert.equal(travelX, 0);
      assert.equal(travelY, 0);
      assert.ok(Math.abs(topInset / bottomInset - 46 / 56) < 0.00001);
    }
  }
});

test('移动限制在可用行程内，松手时吸附 8 像素以内的边缘', () => {
  const bounds = { travelX: 333, travelY: 200 };
  assert.deepEqual(moveMiniChat(defaultPosition, bounds, 999, -999), { x: 1, y: 0 });
  assert.deepEqual(moveMiniChat({ x: 1, y: 0 }, bounds, -8, 8, true), { x: 1, y: 0 });
  assert.deepEqual(moveMiniChat(defaultPosition, bounds, 8, -8, true), defaultPosition);
  assert.deepEqual(moveMiniChat(defaultPosition, bounds, 9, -9, true), { x: 9 / 333, y: 191 / 200 });
  assert.deepEqual(moveMiniChat(defaultPosition, bounds, 4, -4), { x: 4 / 333, y: 196 / 200 });
  const saved = { x: 0.75, y: 0.25 };
  assert.deepEqual(moveMiniChat(saved, { travelX: 0, travelY: 0 }, 200, -200, true), saved);
});

test('房间键与播放延迟一致，损坏、越界和默认的存储记录会被过滤', () => {
  assert.equal(normalizeMiniChatRoomKey(' BILIBILI: 103 '), 'bilibili:103');
  assert.equal(normalizeMiniChatRoomKey('HUYA:主播_01'), 'huya:主播_01');
  for (const key of [undefined, '', 'bilibili:', 'https://live.bilibili.com/103', '__proto__']) {
    assert.equal(normalizeMiniChatRoomKey(key), undefined);
  }
  for (const raw of [null, 'bad', 'null', '[]']) assert.deepEqual(parseMiniChatPositionMap(raw), {});
  for (const value of [undefined, {}, { x: NaN, y: 0 }, { x: -0.1, y: 1 }, { x: '1', y: 0 }]) {
    assert.equal(parseMiniChatPosition(value), undefined);
  }
  assert.deepEqual(parseMiniChatPositionMap(JSON.stringify({
    ' Bilibili:103': { x: 0.2, y: 0.5, extra: true },
    'bilibili:104': defaultPosition, 'bilibili:105': { x: 2, y: 1 }, invalid: { x: 0, y: 0 },
  })), { 'bilibili:103': { x: 0.2, y: 0.5 } });
});

test('保存保留其它房间，短房号迁移时优先采用规范房号，重置清除记录和别名', () => {
  const storage = makeStorage();
  const short = 'bilibili:123456';
  const canonical = 'bilibili:234567';
  const other = 'huya:alpha';
  const first = { x: 0.2, y: 0.5 };
  const second = { x: 1, y: 0 };
  setMiniChatPositionForRoom(storage, short, first);
  setMiniChatPositionForRoom(storage, other, second);
  assert.deepEqual(getMiniChatPositionForRoom(storage, canonical, short), first);
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), { [other]: second, [canonical]: first });

  storage.setItem(storageKey, JSON.stringify({ [other]: second, [canonical]: first, [short]: second }));
  assert.deepEqual(getMiniChatPositionForRoom(storage, canonical, short), first);
  assert.deepEqual(getMiniChatPositionForRoom(storage, short), first);
  setMiniChatPositionForRoom(storage, short, second);
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), { [other]: second, [canonical]: second });
  setMiniChatPositionForRoom(storage, canonical, defaultPosition, short);
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), { [other]: second });
  assert.ok(storage.writes.every(key => key === storageKey));
});

test('淘汰最近最少访问的房间，读不到存储时保持原有记录', () => {
  const storage = makeStorage();
  const saved = { x: 1, y: 0 };
  for (let i = 0; i < roomLimit; i++) setMiniChatPositionForRoom(storage, `bilibili:${i}`, saved);
  assert.deepEqual(getMiniChatPositionForRoom(storage, 'bilibili:0'), saved);
  setMiniChatPositionForRoom(storage, `bilibili:${roomLimit}`, saved);
  const map = parseMiniChatPositionMap(storage.getItem(storageKey));
  assert.equal(Object.keys(map).length, roomLimit);
  assert.deepEqual(map['bilibili:0'], saved);
  assert.equal(map['bilibili:1'], undefined);
  assert.deepEqual(map[`bilibili:${roomLimit}`], saved);
  const broken = { ...storage, getItem() { throw new Error('blocked'); } };
  const count = storage.writes.length;
  assert.deepEqual(getMiniChatPositionForRoom(broken, 'bilibili:0'), defaultPosition);
  setMiniChatPositionForRoom(broken, 'bilibili:0', defaultPosition);
  assert.equal(storage.writes.length, count);
});

function compileSource(relative) {
  const file = path.join(__dirname, '../src/renderer', relative);
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  return new Function('require', 'exports', 'window', 'document', 'ResizeObserver', 'Node', 'Element', outputText);
}

const loadHook = compileSource('player/useMiniChatPosition.ts');
const loadOverlay = compileSource('components/DanmakuOverlay.tsx');

function visit(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => visit(child, predicate));
  if (!node?.props) return [];
  return [...(predicate(node) ? [node] : []), ...visit(node.props.children, predicate)];
}

function makeBrowser(storage = makeStorage()) {
  class Element extends EventTarget {
    constructor(name, parent) {
      super();
      this.name = name;
      this.parent = parent;
    }
    contains(node) {
      return node === this || Boolean(node?.parent && this.contains(node.parent));
    }
    closest(selector) {
      if (selector === '.danmaku-chat-panel') return this.name === 'panel' ? this : this.parent?.closest(selector);
      if (selector === '.danmaku-chat-adjust-bar button') return this.name === 'adjust-button' ? this : null;
      if (selector === '[inert]') return this.inert ? this : this.parent?.closest(selector);
      return null;
    }
    focus() {
      document.activeElement = this;
      const event = new Event('focusin');
      Object.defineProperty(event, 'target', { value: this });
      document.dispatchEvent(event);
    }
  }

  const observed = new Map();
  class ResizeObserver {
    constructor(callback) { observed.set(this, { callback, targets: new Set() }); }
    observe(target) { observed.get(this).targets.add(target); }
    disconnect() { observed.delete(this); }
  }
  const window = Object.assign(new EventTarget(), {
    localStorage: storage, cancelAnimationFrame() {}, requestAnimationFrame() { return 1; }, setTimeout,
  });
  const document = new class extends EventTarget {
    addEventListener(type, listener, capture = false) {
      super.addEventListener(type, listener, { capture });
    }
    removeEventListener(type, listener, capture = false) {
      super.removeEventListener(type, listener, { capture });
    }
  }();
  document.body = new Element('body');
  document.activeElement = document.body;
  const browser = { window, document, Element, observed, ResizeObserver, hook: {} };
  const react = new Proxy({}, { get: (_target, name) => browser.react[name] });
  loadHook(id => id === 'react' ? react : loadShared(id), browser.hook, window, document, ResizeObserver, Element, Element);
  return browser;
}

function loadShared(id) {
  return require(id.replace('../../shared/', '../dist-electron/shared/') + '.js');
}

function mountChat({
  storage = makeStorage(),
  browser = makeBrowser(storage),
  deferPlayerRef = false,
  ...initialProps
} = {}) {
  const slots = [];
  let cursor = 0;
  let dirty = false;
  const effects = [];
  const layouts = [];
  const slot = () => slots[cursor++] ??= {};
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const memo = (factory, deps) => {
    const hook = slot();
    if (!sameDeps(hook.deps, deps)) {
      hook.value = factory();
      hook.deps = deps;
    }
    return hook.value;
  };
  const effect = queue => (apply, deps) => {
    const hook = slot();
    if (sameDeps(hook.deps, deps)) return;
    hook.deps = deps;
    queue.push(() => {
      hook.cleanup?.();
      hook.cleanup = apply();
    });
  };
  const react = {
    useState(initial) {
      const hook = slot();
      if (!hook.set) {
        hook.value = typeof initial === 'function' ? initial() : initial;
        hook.set = value => {
          const next = typeof value === 'function' ? value(hook.value) : value;
          if (!Object.is(next, hook.value)) {
            hook.value = next;
            dirty = true;
          }
        };
      }
      return [hook.value, hook.set];
    },
    useRef: current => slot().ref ??= { current },
    useLayoutEffect: effect(layouts),
    useEffect: effect(effects),
    useMemo: memo,
    useCallback: (callback, deps) => memo(() => callback, deps),
    memo: component => component,
  };

  const { Element, observed, window, document, ResizeObserver, hook } = browser;
  const player = Object.assign(new Element('player'), {
    clientWidth: 800, clientHeight: 500,
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; },
  });
  const capture = new Set();
  let tree;
  const withClass = name => visit(tree, node => node.props.className?.split(' ').includes(name))[0]?.props;
  const panel = Object.assign(new Element('panel', player), {
    offsetWidth: 200, offsetHeight: 100,
    setPointerCapture: id => capture.add(id),
    hasPointerCapture: id => capture.has(id),
    releasePointerCapture: id => capture.delete(id),
    getBoundingClientRect() {
      const left = withClass('danmaku-chat-panel').style.left ?? 10;
      return { left, right: left + this.offsetWidth };
    },
  });
  const scroll = Object.assign(new Element('scroll', panel), { scrollTop: 0, scrollHeight: 300 });
  const row = new Element('row', scroll);
  const done = new Element('adjust-button', panel);
  const reset = new Element('adjust-button', panel);
  const popup = Object.assign(new Element('popover', player), {
    style: {}, offsetWidth: 160, offsetHeight: 40, clientHeight: 40, scrollHeight: 40,
  });
  const overlay = {};
  const jsx = (type, props) => ({ type, props });
  const deps = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    'lucide-react': {}, './SuperChatPanel': {}, '../player/useMiniChatPosition': hook,
  };
  loadOverlay(id => deps[id] ?? loadShared(id), overlay, window, document, ResizeObserver, Element, Element);

  let batch;
  const changes = [];
  let props = {
    playerRef: { current: deferPlayerRef ? null : player }, enabled: true, mode: 'chat', slotIndex: 0, platform: 'bilibili',
    positionRoomKey: 'bilibili:103', isPlatformLoggedIn: true, onSendDanmaku: async () => ({ ok: true }),
    sendState: 'idle', subscribeBatch: (_slot, listener) => { batch = listener; return () => {}; },
    onChatAdjustingChange: adjusting => changes.push(adjusting),
    ...initialProps,
  };
  const refs = {
    'danmaku-chat-panel': panel, 'danmaku-chat-scroll': scroll, 'danmaku-chat-adjust-done': done,
    'danmaku-repeat-popover': popup,
  };
  const button = label => visit(tree, node => node.type === 'button' && node.props.children === label)[0]?.props;
  let previousRefs = new Set();
  function renderOnce() {
    cursor = 0;
    dirty = false;
    browser.react = react;
    tree = overlay.DanmakuOverlay(props);
    const nextRefs = new Set();
    for (const [name, element] of Object.entries(refs)) {
      const ref = withClass(name)?.ref;
      if (!ref) continue;
      ref.current = element;
      nextRefs.add(ref);
    }
    for (const ref of previousRefs) if (!nextRefs.has(ref)) ref.current = null;
    previousRefs = nextRefs;
    const style = withClass('danmaku-chat-panel')?.style;
    layouts.splice(0).forEach(run => run());
    if (deferPlayerRef && !props.playerRef.current) props.playerRef.current = player;
    effects.splice(0).forEach(run => run());
    return style;
  }
  function render(patch = {}) {
    props = { ...props, ...patch };
    for (let i = 0; i < 20; i++) {
      renderOnce();
      if (!dirty) return;
    }
    assert.fail('迷你聊天流未能稳定渲染');
  }
  const initialStyle = renderOnce();
  render();

  function dispatch(type, { target, ...fields }) {
    const event = Object.assign(new Event(type, { cancelable: true }), fields);
    if (target) Object.defineProperty(event, 'target', { value: target });
    document.dispatchEvent(event);
    render();
    return event;
  }

  return {
    storage: window.localStorage, initialStyle, capture, changes, withClass, scroll, panel, player, row, popup, done, reset, button,
    find: predicate => visit(tree, predicate),
    focus(target) { target.focus(); render(); },
    render,
    unmount() { slots.forEach(hook => hook.cleanup?.()); },
    position: () => {
      const { left, top, bottom } = withClass('danmaku-chat-panel').style;
      return { left, top, bottom };
    },
    observed: target => [...observed.values()].some(entry => entry.targets.has(target)),
    resize(target, size) {
      Object.assign(target, size);
      for (const entry of observed.values()) if (entry.targets.has(target)) entry.callback();
      render();
    },
    post(id) { batch([{ id, text: id }]); render(); },
    command(label) {
      button(label).onClick();
      render();
    },
    enter() { withClass('danmaku-chat-move-trigger').onClick(); render(); },
    pointer(action, fields = {}) {
      const event = {
        isPrimary: true, currentTarget: panel, target: panel, button: 0, pointerId: 7, pointerType: 'mouse',
        clientX: 100, clientY: 400, preventDefault() {}, ...fields,
      };
      withClass('danmaku-chat-panel')[`onPointer${action}`]?.(event);
      render();
    },
    loseCapture() {
      capture.delete(7);
      withClass('danmaku-chat-panel').onLostPointerCapture({ pointerId: 7 });
      render();
    },
    outsidePointer() {
      const event = new Event('pointerdown');
      Object.defineProperty(event, 'target', { value: player });
      document.dispatchEvent(event);
      render();
    },
    key: (key, fields = {}) => dispatch('keydown', { key, ...fields }),
  };
}

test('默认锁定时滚动、复读、输入和触碰均保持面板位置', t => {
  const chat = mountChat();
  t.after(() => chat.unmount());
  for (const property of ['left', 'top', 'bottom']) assert.equal(chat.initialStyle[property], undefined);
  assert.equal(chat.withClass('danmaku-chat-move-trigger')['aria-label'], '调整迷你聊天流位置');
  assert.equal(chat.withClass('danmaku-chat-move-trigger').title, '调整位置');
  const isTrigger = node => node.props.className === 'danmaku-chat-move-trigger';
  const [head] = chat.find(node => node.props.className === 'danmaku-chat-head');
  const [scroll] = chat.find(node => node.props.className === 'danmaku-chat-scroll');
  assert.equal(visit(head, isTrigger).length, 1);
  assert.equal(visit(scroll, isTrigger).length, 0);
  assert.deepEqual(chat.find(node => node.props.className === 'danmaku-chat-panel')[0].props.children.slice(0, 3), [head, false, scroll]);
  assert.equal(chat.withClass('danmaku-chat-adjust-bar'), undefined);
  assert.equal(chat.observed(chat.player), true);
  assert.equal(chat.observed(chat.panel), true);
  const start = chat.position();
  chat.post('你好');
  chat.withClass('danmaku-chat-panel').onMouseEnter();
  chat.scroll.scrollTop = 37;
  chat.withClass('danmaku-chat-panel').onWheel({ stopPropagation() {} });
  chat.withClass('danmaku-chat-row').onClick({ currentTarget: chat.row, detail: 1, clientX: 50, clientY: 375 });
  chat.withClass('danmaku-chat-input').onChange({ target: { value: '测试输入' } });
  chat.pointer('Down', { pointerType: 'touch' });
  chat.pointer('Move', { pointerType: 'touch', clientX: 240, clientY: 200 });
  chat.pointer('Up', { pointerType: 'touch', clientX: 240, clientY: 200 });
  assert.equal(chat.withClass('danmaku-chat-input').value, '测试输入');
  assert.equal(chat.popup.style.left, '218px');
  assert.equal(chat.scroll.scrollTop, 37);
  assert.equal(chat.capture.size, 0);
  assert.deepEqual(chat.position(), start);
  assert.deepEqual(chat.storage.writes, []);

  chat.enter();
  assert.deepEqual(chat.changes, [true]);
  assert.equal(chat.withClass('danmaku-repeat-popover'), undefined);
  assert.equal(chat.withClass('danmaku-chat-scroll').inert, true);
  assert.equal(chat.withClass('danmaku-chat-composer').inert, true);
  chat.withClass('danmaku-chat-panel').onMouseLeave();
  chat.post('新弹幕');
  assert.equal(chat.scroll.scrollTop, 37);
  chat.command('完成');
  assert.equal(chat.scroll.scrollTop, chat.scroll.scrollHeight);
  assert.deepEqual(chat.changes, [true, false]);
});

test('调整支持整块拖动、死区、尺寸冻结、捕获中断和松手吸附', t => {
  const chat = mountChat();
  t.after(() => chat.unmount());
  chat.enter();
  const start = chat.position();
  chat.pointer('Down', { button: 2 });
  chat.pointer('Down', { isPrimary: false });
  chat.pointer('Down', { target: chat.done });
  assert.equal(chat.capture.size, 0);

  chat.pointer('Down', { pointerType: 'touch' });
  assert.equal(chat.capture.has(7), true);
  chat.pointer('Move', { clientX: 103 });
  assert.deepEqual(chat.position(), start);
  chat.pointer('Move', { pointerId: 9, clientX: 500 });
  assert.deepEqual(chat.position(), start);
  chat.outsidePointer();
  assert.ok(chat.withClass('danmaku-chat-adjust-bar'));
  chat.pointer('Up', { clientX: 103 });
  assert.deepEqual(chat.storage.writes, []);
  assert.equal(chat.capture.size, 0);

  chat.pointer('Down');
  chat.pointer('Move', { clientX: 160, clientY: 340 });
  const preview = chat.position();
  assert.deepEqual(preview, { left: 70, top: 284, bottom: 'auto' });
  chat.resize(chat.panel, { offsetHeight: 140 });
  assert.deepEqual(chat.position(), preview);
  chat.pointer('Cancel');
  assert.deepEqual(chat.position(), { left: 10, top: 304, bottom: 'auto' });
  chat.pointer('Down');
  chat.pointer('Move', { clientX: 160 });
  chat.loseCapture();
  assert.equal(chat.position().left, 10);
  assert.deepEqual(chat.storage.writes, []);

  chat.pointer('Down');
  chat.pointer('Up', { clientX: 675, clientY: 148 });
  assert.deepEqual(chat.position(), { left: 590, top: 46, bottom: 'auto' });
  assert.deepEqual(parseMiniChatPositionMap(chat.storage.getItem(storageKey)), { 'bilibili:103': { x: 1, y: 0 } });
  chat.resize(chat.panel, { offsetHeight: 175 });
  assert.equal(chat.position().top, 46);
  chat.command('完成');
  chat.post('右侧聊天面板的复读');
  chat.withClass('danmaku-chat-row').onClick({ currentTarget: chat.row, detail: 1, clientX: 620, clientY: 60 });
  chat.render();
  assert.equal(chat.popup.style.left, '422px');
});

test('按键按指定步长移动并保存，重置清除记录，确认键和面板外点击自动上锁', t => {
  const chat = mountChat();
  t.after(() => chat.unmount());
  chat.enter();
  assert.equal(chat.button('重置').disabled, true);
  assert.equal(chat.key('ArrowRight').defaultPrevented, true);
  assert.equal(chat.button('重置').disabled, false);
  assert.equal(chat.position().left, 26);
  assert.equal(chat.key('ArrowUp', { shiftKey: true }).defaultPrevented, true);
  assert.equal(chat.position().top, 340);
  assert.equal(chat.storage.writes.length, 2);
  assert.equal(chat.key('Enter').defaultPrevented, true);
  assert.ok(chat.withClass('danmaku-chat-move-trigger'));
  chat.enter();
  chat.command('重置');
  assert.deepEqual(chat.position(), { left: 10, top: 344, bottom: 'auto' });
  assert.equal(chat.button('重置').disabled, true);
  assert.deepEqual(parseMiniChatPositionMap(chat.storage.getItem(storageKey)), {});
  assert.equal(chat.key('Escape').defaultPrevented, true);
  chat.enter();
  chat.outsidePointer();
  assert.ok(chat.withClass('danmaku-chat-move-trigger'));
  assert.deepEqual(chat.changes, [true, false, true, false, true, false]);
});

test('切房间和取消显示会中断调整，Pad 触控锁保留自定义位置，小窗和 TV 保持默认布局', t => {
  const storage = makeStorage();
  setMiniChatPositionForRoom(storage, 'bilibili:103', { x: 1, y: 0 });
  setMiniChatPositionForRoom(storage, 'bilibili:104', { x: 0.5, y: 1 });
  const chat = mountChat({ storage, padMode: true });
  t.after(() => chat.unmount());
  assert.equal(chat.position().left, 590);
  chat.enter();
  chat.pointer('Down');
  chat.pointer('Move', { clientX: -100, clientY: 450 });
  chat.render({ touchLocked: true });
  assert.deepEqual(chat.position(), { left: 590, top: 46, bottom: 'auto' });
  assert.equal(chat.capture.size, 0);
  assert.equal(chat.withClass('danmaku-chat-move-trigger'), undefined);

  chat.render({ touchLocked: false });
  chat.enter();
  chat.pointer('Down');
  chat.render({ positionRoomKey: 'bilibili:104', slotIndex: 3 });
  assert.deepEqual(chat.position(), { left: 300, top: 344, bottom: 'auto' });
  assert.equal(chat.capture.size, 0);
  assert.ok(chat.withClass('danmaku-chat-move-trigger'));

  for (const patch of [{ miniMode: true }, { tvMode: true }, { mode: 'scroll' }, { enabled: false }, { isObscured: true }]) {
    chat.enter();
    chat.pointer('Down');
    chat.render(patch);
    assert.equal(chat.capture.size, 0);
    assert.equal(chat.withClass('danmaku-chat-adjust-bar'), undefined);
    assert.equal(chat.withClass('danmaku-chat-move-trigger'), undefined);
    if (patch.miniMode || patch.tvMode) {
      assert.deepEqual(chat.position(), { left: undefined, top: undefined, bottom: undefined });
    }
    chat.render({ miniMode: false, tvMode: false, mode: 'chat', enabled: true, isObscured: false });
    assert.equal(chat.position().left, 300);
    assert.ok(chat.withClass('danmaku-chat-move-trigger'));
  }
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), {
    'bilibili:103': { x: 1, y: 0 }, 'bilibili:104': { x: 0.5, y: 1 },
  });
  assert.deepEqual(chat.changes, Array.from({ length: 14 }, (_, i) => i % 2 === 0));
});

test('同房间分屏同步保存与重置，独立房间的写入相互保留', t => {
  const storage = makeStorage();
  const main = mountChat({ storage });
  const sameRoom = mountChat({ storage, slotIndex: 1 });
  const otherRoom = mountChat({ storage, slotIndex: 2, positionRoomKey: 'bilibili:104' });
  t.after(() => [main, sameRoom, otherRoom].forEach(chat => chat.unmount()));
  main.enter();
  main.key('ArrowRight');
  sameRoom.render();
  otherRoom.enter();
  otherRoom.key('ArrowUp');
  main.render();
  assert.deepEqual(sameRoom.position(), main.position());
  assert.equal(sameRoom.position().left, 26);
  assert.equal(otherRoom.position().left, 10);
  assert.equal(otherRoom.position().top, 328);
  main.command('重置');
  sameRoom.render();
  assert.equal(sameRoom.position().left, 10);
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), {
    'bilibili:104': { x: 0, y: 282 / 298 },
  });
});

test('Pad 进入规范房间后迁移短房号的位置，换槽重挂载可读回', t => {
  const storage = makeStorage();
  setMiniChatPositionForRoom(storage, 'bilibili:1103', { x: 1, y: 0 });
  const main = mountChat({ storage, padMode: true, positionRoomKey: 'bilibili:903', positionRoomAliasKey: 'bilibili:1103' });
  assert.deepEqual(main.position(), { left: 590, top: 46, bottom: 'auto' });
  main.unmount();
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), { 'bilibili:903': { x: 1, y: 0 } });

  const dock = mountChat({ storage, padMode: true, positionRoomKey: 'bilibili:903', slotIndex: 1 });
  t.after(() => dock.unmount());
  dock.resize(dock.player, { clientWidth: 350, clientHeight: 280 });
  assert.deepEqual(dock.position(), { left: 140, top: 46, bottom: 'auto' });
});

test('设置发送的调整请求只启用一次，触控锁和画中画不会补触发', t => {
  const chat = mountChat({ adjustRequestToken: 0 });
  t.after(() => chat.unmount());
  chat.render({ adjustRequestToken: 1 });
  assert.ok(chat.withClass('danmaku-chat-adjust-bar'));
  chat.command('完成');
  chat.render({ adjustRequestToken: 1 });
  assert.ok(chat.withClass('danmaku-chat-head'));
  chat.render({ touchLocked: true, adjustRequestToken: 2 });
  assert.equal(chat.withClass('danmaku-chat-head'), undefined);
  chat.render({ touchLocked: false, miniMode: true, adjustRequestToken: 3 });
  assert.equal(chat.withClass('danmaku-chat-head'), undefined);
  chat.render({ miniMode: false });
  assert.ok(chat.withClass('danmaku-chat-head'));
  assert.deepEqual(chat.changes, [true, false]);
});

test('同文档只允许一块面板调整，焦点移出后方向键交还给外部控件', t => {
  const storage = makeStorage();
  const browser = makeBrowser(storage);
  const first = mountChat({ browser, positionRoomKey: 'bilibili:201' });
  const second = mountChat({ browser, positionRoomKey: 'bilibili:202', slotIndex: 1 });
  t.after(() => [first, second].forEach(chat => chat.unmount()));
  first.enter();
  first.pointer('Down');
  second.enter();
  assert.equal(first.capture.size, 0);
  assert.equal(second.key('ArrowRight', { target: second.done }).defaultPrevented, true);
  first.render();
  assert.ok(first.withClass('danmaku-chat-head'));
  assert.ok(second.withClass('danmaku-chat-adjust-bar'));
  assert.deepEqual(Object.keys(parseMiniChatPositionMap(storage.getItem(storageKey))), ['bilibili:202']);

  const slider = new browser.Element('volume', second.player);
  second.focus(slider);
  assert.ok(second.withClass('danmaku-chat-head'));
  assert.equal(second.key('ArrowRight', { target: slider }).defaultPrevented, false);
  assert.equal(storage.writes.length, 1);
  assert.deepEqual(first.changes, [true, false]);
  assert.deepEqual(second.changes, [true, false]);
});

test('调整栏里的 Enter 保留重置按钮的原生行为', t => {
  const chat = mountChat();
  t.after(() => chat.unmount());
  chat.enter();
  chat.key('ArrowRight', { target: chat.done });
  chat.focus(chat.reset);
  const enter = chat.key('Enter', { target: chat.reset });
  assert.equal(enter.defaultPrevented, false);
  assert.ok(chat.withClass('danmaku-chat-adjust-bar'));
  chat.command('重置');
  assert.ok(chat.withClass('danmaku-chat-adjust-bar'));
  assert.deepEqual(parseMiniChatPositionMap(chat.storage.getItem(storageKey)), {});
});

test('滚屏模式也迁移短房号，已挂载的短房号分屏继续读写规范房号', t => {
  const storage = makeStorage();
  const short = 'bilibili:1203';
  const canonical = 'bilibili:120903';
  setMiniChatPositionForRoom(storage, short, { x: 1, y: 0 });
  const first = mountChat({ storage, positionRoomKey: short });
  const second = mountChat({ storage, positionRoomKey: canonical, positionRoomAliasKey: short, mode: 'scroll', slotIndex: 1 });
  t.after(() => [first, second].forEach(chat => chat.unmount()));
  first.render();
  assert.equal(first.position().left, 590);
  assert.deepEqual(parseMiniChatPositionMap(storage.getItem(storageKey)), { [canonical]: { x: 1, y: 0 } });
  first.enter();
  first.key('ArrowLeft');
  second.render({ mode: 'chat' });
  assert.equal(second.position().left, 574);
  assert.equal(first.position().left, second.position().left);
  assert.deepEqual(Object.keys(parseMiniChatPositionMap(storage.getItem(storageKey))), [canonical]);
});

test('Pad 舞台进入 inert 时锁回面板并清理拖动和键盘监听', t => {
  const chat = mountChat({ padMode: true, stageInert: false, isObscured: false });
  t.after(() => chat.unmount());
  chat.enter();
  chat.pointer('Down');
  chat.pointer('Move', { clientX: 160, clientY: 340 });
  chat.render({ stageInert: true });
  assert.equal(chat.capture.size, 0);
  assert.ok(chat.withClass('danmaku-chat-panel'));
  assert.equal(chat.withClass('danmaku-chat-adjust-bar'), undefined);
  assert.equal(chat.withClass('danmaku-chat-move-trigger'), undefined);
  assert.equal(chat.key('Escape').defaultPrevented, false);
  assert.deepEqual(chat.storage.writes, []);
  chat.render({ stageInert: false });
  assert.ok(chat.withClass('danmaku-chat-move-trigger'));
  chat.enter();
  chat.player.inert = true;
  assert.equal(chat.key('ArrowRight').defaultPrevented, false);
  assert.equal(chat.withClass('danmaku-chat-adjust-bar'), undefined);
});

test('右侧聊天流的复读弹层在分屏缩窄后按当前尺寸重新定位', t => {
  const storage = makeStorage();
  setMiniChatPositionForRoom(storage, 'bilibili:103', { x: 1, y: 0 });
  const chat = mountChat({ storage });
  t.after(() => chat.unmount());
  chat.post('右侧聊天流');
  chat.withClass('danmaku-chat-row').onClick({ currentTarget: chat.row, detail: 1, clientX: 690, clientY: 80 });
  chat.render();
  assert.equal(chat.popup.style.left, '422px');
  chat.resize(chat.player, { clientWidth: 350 });
  assert.equal(chat.popup.style.left, '182px');
  chat.resize(chat.panel, { offsetWidth: 120 });
  assert.equal(chat.popup.style.left, '52px');
  assert.ok(parseFloat(chat.popup.style.left) >= 8);
  assert.ok(parseFloat(chat.popup.style.left) + chat.popup.offsetWidth + 8 <= 350);
});

test('拖动中面板增高时，松手保留预览的像素位置', t => {
  const chat = mountChat();
  t.after(() => chat.unmount());
  chat.enter();
  chat.pointer('Down');
  chat.pointer('Move', { clientX: 160, clientY: 260 });
  chat.resize(chat.panel, { offsetHeight: 140 });
  const preview = chat.position();
  assert.deepEqual(preview, { left: 70, top: 204, bottom: 'auto' });
  chat.pointer('Up', { clientX: 160, clientY: 260 });
  assert.deepEqual(chat.position(), preview);
  assert.deepEqual(parseMiniChatPositionMap(chat.storage.getItem(storageKey)), {
    'bilibili:103': { x: 60 / 580, y: 158 / 258 },
  });
});

test('父组件 ref 晚于子组件 layoutEffect 挂载时，首次加载与切房仍立即恢复已保存位置并监听缩放', t => {
  const storage = makeStorage();
  setMiniChatPositionForRoom(storage, 'bilibili:1001', { x: 1, y: 0 });
  const chat = mountChat({ storage, deferPlayerRef: true, positionRoomKey: 'bilibili:1001' });
  t.after(() => chat.unmount());
  assert.deepEqual(chat.position(), { left: 590, top: 46, bottom: 'auto' });
  chat.render({ positionRoomKey: 'douyu:2002' });
  assert.deepEqual(chat.position(), { left: 10, top: 344, bottom: 'auto' });
  chat.render({ positionRoomKey: 'bilibili:1001' });
  assert.deepEqual(chat.position(), { left: 590, top: 46, bottom: 'auto' });
  chat.resize(chat.player, { clientWidth: 600 });
  assert.deepEqual(chat.position(), { left: 390, top: 46, bottom: 'auto' });
});

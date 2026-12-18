const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

async function withWebviewPreloadDom(domSetup, fn) {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('../dist-electron/main/webview-preload.js');
  const prevElectron = require.cache[electronPath];
  const prevPreload = require.cache[preloadPath];
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevMouseEvent = globalThis.MouseEvent;
  const prevEvent = globalThis.Event;
  const prevFlag = globalThis.__LIVEHUB_PRELOAD_TEST__;

  globalThis.__LIVEHUB_PRELOAD_TEST__ = true;
  globalThis.window = domSetup.window;
  globalThis.document = domSetup.document;
  globalThis.HTMLElement = domSetup.HTMLElement;
  globalThis.MouseEvent = domSetup.MouseEvent;
  globalThis.Event = domSetup.Event;

  require.cache[electronPath] = {
    exports: {
      ipcRenderer: { on: () => {}, sendToHost: () => {}, invoke: async () => ({}) },
      webFrame: { executeJavaScript: async () => null },
    },
  };
  delete require.cache[preloadPath];

  try {
    const preload = require(preloadPath);
    return await fn(preload);
  } finally {
    if (prevElectron) require.cache[electronPath] = prevElectron;
    else delete require.cache[electronPath];
    if (prevPreload) require.cache[preloadPath] = prevPreload;
    else delete require.cache[preloadPath];
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.MouseEvent = prevMouseEvent;
    globalThis.Event = prevEvent;
    if (prevFlag === undefined) delete globalThis.__LIVEHUB_PRELOAD_TEST__;
    else globalThis.__LIVEHUB_PRELOAD_TEST__ = prevFlag;
  }
}

function createMockDom({ hostname = 'www.douyu.com', href = 'https://www.douyu.com/2288', pathname = '/2288' } = {}) {
  class MockEvent {
    constructor(type) {
      this.type = type;
    }
  }
  class MockMouseEvent extends MockEvent {}
  class MockHTMLElement {
    constructor(tagName, attrs = {}, text = '') {
      this.tagName = tagName.toUpperCase();
      this.attributes = { ...attrs };
      this._text = text;
      this.children = [];
      this.parentElement = null;
      this.style = {};
      this.clicks = 0;
      this.dispatched = [];
      this.ownerDocument = null;
    }
    get className() {
      return this.attributes.class || '';
    }
    get id() {
      return this.attributes.id || '';
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return [this._text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
    }
    appendChild(child) {
      child.parentElement = this;
      child.ownerDocument = this.ownerDocument;
      this.children.push(child);
      return child;
    }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    setAttribute(name, val) {
      this.attributes[name] = String(val);
    }
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name);
    }
    removeAttribute(name) {
      delete this.attributes[name];
    }
    click() {
      this.clicks += 1;
    }
    dispatchEvent(ev) {
      this.dispatched.push(ev.type);
      return true;
    }
    _matchesSingle(sel) {
      sel = sel.trim();
      if (!sel) return false;
      if (sel === '*') return true;
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) {
        return this.className.split(/\s+/).includes(sel.slice(1));
      }
      if (sel === '[data-livehub-player-root="1"]') {
        return this.getAttribute('data-livehub-player-root') === '1';
      }
      if (sel === '[data-topic-name]') {
        return this.hasAttribute('data-topic-name');
      }
      if (sel === 'a[href]') {
        return this.tagName === 'A' && this.hasAttribute('href');
      }
      const attrContains = sel.match(/^\[class\*="([^"]+)"\]$/);
      if (attrContains) {
        return this.className.includes(attrContains[1]);
      }
      if (/^[a-zA-Z]+$/.test(sel)) {
        return this.tagName === sel.toUpperCase();
      }
      return false;
    }
    matchesSelectorList(selectorList) {
      return selectorList.split(',').some((part) => {
        const tokens = part.trim().split(/\s+/);
        if (tokens.length === 1) return this._matchesSingle(tokens[0]);
        if (!this._matchesSingle(tokens[tokens.length - 1])) return false;
        let cur = this.parentElement;
        for (let i = tokens.length - 2; i >= 0; i--) {
          while (cur && !cur._matchesSingle(tokens[i])) {
            cur = cur.parentElement;
          }
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      });
    }
    closest(selectorList) {
      let cur = this;
      while (cur) {
        if (cur.matchesSelectorList(selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selectorList) {
      const results = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.matchesSelectorList(selectorList)) results.push(child);
          visit(child);
        }
      };
      visit(this);
      return results;
    }
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
  }

  const docRoot = new MockHTMLElement('html');
  const body = new MockHTMLElement('body');
  const mockWindow = {
    location: { hostname, href, pathname },
    getComputedStyle: () => ({ display: 'block' }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    dispatchEvent: () => true,
  };
  const mockDoc = {
    documentElement: docRoot,
    body,
    defaultView: mockWindow,
    querySelector: (s) => docRoot.querySelector(s),
    querySelectorAll: (s) => docRoot.querySelectorAll(s),
    getElementById: (id) => docRoot.querySelector(`#${id}`),
  };
  docRoot.ownerDocument = mockDoc;
  body.ownerDocument = mockDoc;
  docRoot.appendChild(body);

  return {
    HTMLElement: MockHTMLElement,
    MouseEvent: MockMouseEvent,
    Event: MockEvent,
    window: mockWindow,
    document: mockDoc,
    body,
    el: (tag, attrs, text) => {
      const node = new MockHTMLElement(tag, attrs, text);
      node.ownerDocument = mockDoc;
      return node;
    },
  };
}

test('Bug 1: webview-preload ignores Douyu 2288 Next.js header navigation links and picks real player quality', async () => {
  const dom = createMockDom();
  await withWebviewPreloadDom(dom, async (preload) => {
    // Build Douyu 2288 header menu: <div class="Header-menu-wrap"><ul class="Header-menu"><li class="Header-menu-link"><a href="/">首页</a></li>...
    const headerWrap = dom.el('div', { class: 'Header-menu-wrap' });
    const headerMenu = dom.el('ul', { class: 'Header-menu' });
    const homeLi = dom.el('li', { class: 'Header-menu-link' });
    const homeLink = dom.el('a', { href: '/' }, '首页');
    homeLi.appendChild(homeLink);
    const cateLi = dom.el('li', { class: 'Header-menu-link' });
    const cateLink = dom.el('a', { href: '/directory' }, '分类');
    cateLi.appendChild(cateLink);
    const liveLi = dom.el('li', { class: 'Header-menu-link' });
    const liveLink = dom.el('a', { href: '/g_LOL' }, '直播');
    liveLi.appendChild(liveLink);
    headerMenu.appendChild(homeLi);
    headerMenu.appendChild(cateLi);
    headerMenu.appendChild(liveLi);
    headerWrap.appendChild(headerMenu);
    dom.body.appendChild(headerWrap);

    // Build Douyu 2288 topic player inside #bc3
    const bc3 = dom.el('div', { id: 'bc3', 'data-topic-name': 'ZBLLM2_tb' });
    const playerVideo = dom.el('div', { class: 'layout-Player-video' });
    const html5Player = dom.el('div', { id: 'room-html5-player' });
    const video = dom.el('video');
    const rateWrap = dom.el('div', { class: 'rate-control' });
    const rateUl = dom.el('ul');
    const q1 = dom.el('li', { class: 'selected' }, '蓝光4M');
    const q2 = dom.el('li', {}, '原画');
    const q3 = dom.el('li', {}, '超清');
    rateUl.appendChild(q1);
    rateUl.appendChild(q2);
    rateUl.appendChild(q3);
    rateWrap.appendChild(rateUl);
    html5Player.appendChild(video);
    html5Player.appendChild(rateWrap);
    playerVideo.appendChild(html5Player);
    bc3.appendChild(playerVideo);
    dom.body.appendChild(bc3);

    // 1. Navigation & scoring protection
    assert.equal(preload.isNavigationOrHeaderElement(homeLi), true);
    assert.equal(preload.isNavigationOrHeaderElement(homeLink), true);
    assert.equal(preload.isNavigationOrHeaderElement(q2), false);
    const hashAnchorOption = dom.el('li');
    hashAnchorOption.appendChild(dom.el('a', { href: '#' }, '超清'));
    assert.equal(preload.isNavigationOrHeaderElement(hashAnchorOption), false);

    assert.equal(preload.scoreWebviewQualityLabel('首页'), -1);
    assert.equal(preload.scoreWebviewQualityLabel('分类'), -1);
    assert.equal(preload.scoreWebviewQualityLabel('直播'), -1);
    assert.equal(preload.scoreWebviewQualityLabel('原画'), 500);
    assert.equal(preload.scoreWebviewQualityLabel('蓝光8M'), 460);

    // 2. simulateClick must refuse navigation links
    preload.simulateClick(homeLi);
    preload.simulateClick(homeLink);
    assert.equal(homeLi.clicks, 0);
    assert.equal(homeLink.clicks, 0);

    // 3. Before player root is tagged (body fallback), header menu must NOT be discovered as quality/line
    const bodyOnlyQuality = preload.extractGroupBySelectors(
      [dom.body],
      ['[class*="menu"] li', '[class*="rate"] ul li'],
      preload.QUALITY_KW,
      preload.LINE_KW
    );
    assert.ok(bodyOnlyQuality);
    assert.deepEqual(
      bodyOnlyQuality.items.map((i) => i.option.label),
      ['蓝光4M', '原画', '超清']
    );

    // 4. tagPlayerRootInDoc picks #bc3 .layout-Player-video and narrows getSearchScopes()
    preload.tagPlayerRootInDoc(dom.document, 'douyu');
    assert.equal(playerVideo.getAttribute('data-livehub-player-root'), '1');
    const scopes = preload.getSearchScopes();
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0], playerVideo);

    // 5. tryAutoHighestQuality selects '原画' and never touches header '首页'
    await preload.tryAutoHighestQuality();
    assert.equal(homeLi.clicks, 0);
    assert.equal(homeLink.clicks, 0);
    assert.equal(q2.clicks, 1);
  });
});

test('Bug 1: tagPlayerRootInDoc never tags <video>, protects active video from empty standard roots, and prioritizes in-root menus before fallback', async () => {
  const dom = createMockDom();
  await withWebviewPreloadDom(dom, async (preload) => {
    // F-07 & R-08 & V-02: <video class="player-video"> inside [data-topic-name] must tag parent container, NOT <video>
    const topicWrap = dom.el('section', { 'data-topic-name': 'ZBLLM2_tb' });
    const customPlayer = dom.el('div', { class: 'topic-custom-player' });
    const activeVideo = dom.el('video', { class: 'player-video' });
    activeVideo.paused = false;
    activeVideo.readyState = 4;
    customPlayer.appendChild(activeVideo);
    topicWrap.appendChild(customPlayer);
    dom.body.appendChild(topicWrap);

    preload.tagPlayerRootInDoc(dom.document, 'douyu');
    assert.equal(customPlayer.getAttribute('data-livehub-player-root'), '1');

    // Add style tag so needsPlayerRootRefresh only checks root upgrade
    const styleEl = dom.el('style', { id: 'livehub-purify-style' });
    dom.document.documentElement.appendChild(styleEl);
    assert.equal(preload.needsPlayerRootRefresh(), false);

    // R-08 & V-02: Mounting an EMPTY or hidden (display:none) #js-player-video-case with an unloaded video
    // must NOT steal root from the actively playing topic video!
    const realRoot = dom.el('div', { id: 'js-player-video-case' });
    realRoot.style.display = 'none';
    const hiddenStandbyVideo = dom.el('video', { preload: 'none' });
    hiddenStandbyVideo.paused = true;
    hiddenStandbyVideo.readyState = 0;
    realRoot.appendChild(hiddenStandbyVideo);
    dom.body.appendChild(realRoot);
    assert.equal(preload.needsPlayerRootRefresh(), false);

    // Once realRoot becomes visible AND its video is playable, needsPlayerRootRefresh() upgrades to realRoot
    realRoot.style.display = 'block';
    hiddenStandbyVideo.paused = false;
    hiddenStandbyVideo.readyState = 4;
    assert.equal(preload.needsPlayerRootRefresh(), true);
    preload.tagPlayerRootInDoc(dom.document, 'douyu');
    assert.equal(realRoot.getAttribute('data-livehub-player-root'), '1');

    // R-07: In-root heuristic menu (原画/超清) must beat external .rate-promo (4K/2K) outside root
    const inRootMenu = dom.el('ul');
    inRootMenu.appendChild(dom.el('li', {}, '原画'));
    inRootMenu.appendChild(dom.el('li', {}, '超清'));
    realRoot.appendChild(inRootMenu);

    const promoRate = dom.el('div', { class: 'rate-promo' });
    const promoUl = dom.el('ul');
    promoUl.appendChild(dom.el('li', {}, '4K'));
    promoUl.appendChild(dom.el('li', {}, '2K'));
    promoRate.appendChild(promoUl);
    dom.body.appendChild(promoRate);

    const inRootRes = await preload.discoverGroups();
    assert.deepEqual(
      inRootRes.qualityGroup?.items.map((i) => i.option.label),
      ['原画', '超清'],
      'In-root heuristic menu must not be hijacked by external .rate-promo'
    );

    // Remove in-root menu and promo -> F-02 & R-07: sibling portaled Douyu tipItem-a7 / tipItem-b8
    // (without "line"/"cdn" in class names) discover BOTH quality AND line groups without mixing
    realRoot.children = realRoot.children.filter((c) => c !== inRootMenu);
    dom.body.children = dom.body.children.filter((c) => c !== promoRate);

    const portalWrap = dom.el('div', { class: 'player-portal' });
    const lineTip = dom.el('div', { class: 'tipItem-a7' });
    const lineUl = dom.el('ul');
    lineUl.appendChild(dom.el('li', {}, '主线路'));
    lineUl.appendChild(dom.el('li', {}, '备用线路1'));
    lineTip.appendChild(lineUl);

    const qualityTip = dom.el('div', { class: 'tipItem-b8' });
    const qualityUl = dom.el('ul');
    qualityUl.appendChild(dom.el('li', {}, '2160p'));
    qualityUl.appendChild(dom.el('li', {}, '1080p'));
    qualityUl.appendChild(dom.el('li', {}, '480p'));
    qualityTip.appendChild(qualityUl);

    portalWrap.appendChild(lineTip);
    portalWrap.appendChild(qualityTip);
    dom.body.appendChild(portalWrap);

    const { qualityGroup, lineGroup } = await preload.discoverGroups();
    assert.ok(qualityGroup, 'Sibling portaled quality menu must be discovered');
    assert.deepEqual(
      qualityGroup.items.map((i) => i.option.label),
      ['2160p', '1080p', '480p'],
      'Sibling tipItem line menu must NOT mix into quality options'
    );
    assert.ok(lineGroup, 'Sibling portaled tipItem-a7 line menu must be discovered');
    assert.deepEqual(
      lineGroup.items.map((i) => i.option.label),
      ['主线路', '备用线路1']
    );
  });
});

test('Bug 3 & Bug 4: DirectPlayer checks DouyuFlvLoader.isSupported(), scopes range reset, reads live focus, and stage.css isolates select:open', () => {
  const livePaneSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'components', 'LivePane.tsx'),
    'utf-8'
  );
  const directPlayerSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'components', 'DirectPlayer.tsx'),
    'utf-8'
  );
  const stageCssSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'styles', 'stage.css'),
    'utf-8'
  );

  // LivePane.tsx: all 3 toolbar selects track pointer focus so mouse changes blur while keyboard changes preserve focus
  assert.equal((livePaneSource.match(/dataset\.blurOnChange = '1'/g) || []).length, 3);
  assert.equal((livePaneSource.match(/e\.currentTarget\.blur\(\)/g) || []).length, 6);
  assert.match(livePaneSource, /className="pane-btn pane-channel-select"[\s\S]*?onPointerDown[\s\S]*?blurOnChange/);
  assert.match(livePaneSource, /activeQualityValue\}[\s\S]*?onPointerDown[\s\S]*?blurOnChange/);
  assert.match(livePaneSource, /value=\{activeLineValue\}[\s\S]*?onPointerDown[\s\S]*?blurOnChange/);

  // DirectPlayer.tsx: DouyuFlvLoader gated by isSupported(), range reset scoped to DOUYU_LIVE_RANGE_UNSUPPORTED, live focus check
  assert.match(directPlayerSource, /import \{ DOUYU_LIVE_RANGE_UNSUPPORTED, DouyuFlvLoader \} from '\.\.\/player\/douyu-flv-loader'/);
  assert.match(directPlayerSource, /DouyuFlvLoader\.isSupported\(\)/);
  assert.match(directPlayerSource, /errInfo\.msg\.includes\(DOUYU_LIVE_RANGE_UNSUPPORTED\)/);
  assert.match(directPlayerSource, /hasVisibleControlFocus/);
  assert.match(directPlayerSource, /select:open/);
  assert.match(directPlayerSource, /className="mini-quality-select"[\s\S]*?onPointerDown[\s\S]*?blurOnChange/);

  // stage.css: toolbar uses :has(:focus-visible), :has(.pane-delay-editor), and isolated :has(select:open)
  assert.equal(stageCssSource.includes('.pane-toolbar:focus-within'), false);
  assert.ok(stageCssSource.includes('.pane-toolbar:has(:focus-visible),'));
  assert.ok(stageCssSource.includes('.pane-toolbar:has(.pane-delay-editor) {'));
  assert.ok(stageCssSource.includes('.pane-toolbar:has(select:open) {'));
  assert.match(
    stageCssSource,
    /\.pane-toolbar:has\(:focus-visible\),\s*\.pane-toolbar:has\(\.pane-delay-editor\)\s*\{[^}]*--pane-toolbar-control-pe:\s*auto;/
  );
  assert.match(
    stageCssSource,
    /\.pane-toolbar:has\(select:open\)\s*\{[^}]*--pane-toolbar-control-pe:\s*auto;/
  );
});

test('Top pane toolbar scrim wrappers pass clicks through to lane-0 danmaku while keeping actual controls interactive', () => {
  const stageCssSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'styles', 'stage.css'),
    'utf-8'
  );
  const playerCssSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'styles', 'player.css'),
    'utf-8'
  );

  // Flex wrappers (.pane-toolbar-left / .pane-toolbar-right) must never get pointer-events: auto via .pane-toolbar > *
  assert.equal(stageCssSource.includes('.pane-toolbar > *'), false);
  assert.match(
    stageCssSource,
    /\.pane-toolbar-left,\s*\.pane-toolbar-right\s*\{[^}]*pointer-events:\s*none;/
  );
  assert.match(
    stageCssSource,
    /\.pane-toolbar-left\s*>\s*\*,\s*\.pane-toolbar-right\s*>\s*\*\s*\{\s*pointer-events:\s*var\(--pane-toolbar-control-pe\);/
  );
  assert.match(
    stageCssSource,
    /\.pane-wrapper\.empty\s+\.pane-toolbar\s*\{[^}]*--pane-toolbar-control-pe:\s*auto;/
  );

  // Non-interactive badges must remain pointer-events: none after .pane-toolbar-right > * so higher specificity wins
  const controlRuleIdx = stageCssSource.indexOf('.pane-toolbar-right > *');
  const directBadgeIdx = stageCssSource.indexOf('.pane-btn.direct-badge {');
  const transientHintIdx = stageCssSource.indexOf('span.pane-btn.login-hint:not(:has(svg)) {');
  assert.ok(controlRuleIdx >= 0 && directBadgeIdx > controlRuleIdx && transientHintIdx > controlRuleIdx);
  assert.match(stageCssSource, /\.pane-btn\.direct-badge\s*\{[^}]*pointer-events:\s*none;/);
  assert.match(stageCssSource, /span\.pane-btn\.login-hint:not\(:has\(svg\)\)\s*\{[^}]*pointer-events:\s*none;/);

  // When danmaku settings/composer is open (dm-menu-open), hidden toolbar controls must also disable pointer-events
  assert.match(
    playerCssSource,
    /\.pane-wrapper:has\(\.direct-player-root\.dm-menu-open\)\s+\.pane-toolbar\s*\{[^}]*--pane-toolbar-control-pe:\s*none\s*!important;/
  );
  assert.ok(playerCssSource.includes('.pane-wrapper:has(.direct-player-root.dm-menu-open) .pane-toolbar-left > *,'));
  assert.ok(playerCssSource.includes('.pane-wrapper:has(.direct-player-root.dm-menu-open) .pane-toolbar-right > * {'));
});

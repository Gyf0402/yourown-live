const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const ts = require('typescript');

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
    for (let pass = 0; pass < 12; pass++) {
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

module.exports = { loadTsxModule, collectElements, createComponentHarness };

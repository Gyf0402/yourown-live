const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { getNativeCore, getRustCoreStatus, nativeDanmakuDecoders } = require('../dist-electron/main/native-core.js');

test('四个 Vite 入口均包含在前端 TypeScript 项目中', () => {
  const root = path.resolve(__dirname, '..');
  const { config } = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  const files = ts.parseJsonConfigFileContent(config, ts.sys, root).fileNames.map(f => path.relative(root, f));
  for (const entry of ['renderer', 'tv', 'remote', 'pad']) {
    assert.ok(files.includes(path.join('src', entry, 'main.tsx')), entry);
  }
});

test('旧模块按平台回退，具备导出但缺 UID 标记时斗鱼和 B 站保留 JS 解码', () => {
  const partial = { decodeDouyuFrameV2() {}, decodeHuyaFrameV2() {}, decodeDouyinFrame() {} };
  assert.deepEqual(nativeDanmakuDecoders(partial, ['superchat-v1']), {
    douyu: false, bilibili: false, huya: true, douyin: true,
  });
  assert.deepEqual(nativeDanmakuDecoders(partial, ['superchat-v1', 'danmaku-author-uid']), {
    douyu: true, bilibili: false, huya: true, douyin: true,
  });
  assert.equal(nativeDanmakuDecoders(partial, []).huya, false);
});

test('CI 断言实际加载的原生模块和解码能力，禁用时强制走 JS', () => {
  const native = getNativeCore();
  const status = getRustCoreStatus();
  const expected = process.env.LIVEHUB_EXPECT_ADDON;
  assert.equal(status.active, !!native);
  if (process.env.LIVEHUB_DISABLE_NATIVE === '1') {
    assert.equal(native, null);
    assert.equal(status.fallbackReason, 'disabled');
  }
  if (expected) {
    assert.equal(status.addonFile, expected, JSON.stringify(status));
    const staged = path.resolve(__dirname, '../dist-electron/native', expected);
    assert.equal(require(staged), native, '打包目录的模块必须与实际运行的模块相同');
    assert.deepEqual(status.decoders, { douyu: true, bilibili: true, huya: true, douyin: true });
  }
  if (!native) {
    assert.ok(Object.values(status.decoders).every(on => !on));
    return;
  }
  assert.equal(status.decoders.douyin, true);
  assert.equal(status.decoders.bilibili, typeof native.decodeBilibiliPacketV2 === 'function' &&
    ['superchat-v1', 'danmaku-author-uid'].every(cap => status.capabilities.includes(cap)));
});

test('原生同步使用本次 Cargo 目录，不回写仓库，清理过期的本机构建产物', t => {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'yol-native-'));
  t.after(() => {
    if (path.dirname(fs.realpathSync(root)) === temp) fs.rmSync(root, { recursive: true, force: true });
  });
  const target = path.join(root, 'fresh target');
  const lib = { win32: 'livehub_core.dll', darwin: 'liblivehub_core.dylib' }[process.platform] ?? 'liblivehub_core.so';
  const name = 'livehub-core.' + process.platform + '-' + process.arch + '.node';
  const built = path.join(target, 'release', lib);
  const prebuilt = path.join(root, 'src/native', name);
  const staged = path.join(root, 'dist-electron/native', name);
  const script = path.join(root, 'scripts/build-native.mjs');
  for (const file of [built, prebuilt, script]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../scripts/build-native.mjs'), script);
  const sync = () => execFileSync(process.execPath, [script, '--sync-only'], {
    cwd: root, env: { ...process.env, CARGO_TARGET_DIR: target },
  });
  fs.writeFileSync(prebuilt, 'fallback');
  fs.writeFileSync(built, 'latest');
  sync();
  assert.equal(fs.readFileSync(staged, 'utf8'), 'latest');
  assert.equal(fs.readFileSync(prebuilt, 'utf8'), 'fallback');
  fs.unlinkSync(built);
  sync();
  assert.equal(fs.readFileSync(staged, 'utf8'), 'fallback');
  fs.unlinkSync(prebuilt);
  sync();
  assert.equal(fs.existsSync(staged), false);
});

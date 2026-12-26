const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { gzipSync } = require('node:zlib');
const { createTarGzBuffer, extractTarGzSafe, packDirectoryToTarGz } = require('../dist-electron/main/hot-update-archive.js');
const {
  activatePreparedHotUpdate, cancelIncompleteBootAttempt, compareSemver, confirmHealthyBoot, evaluateCompat, installHotUpdateArchive,
  readHotUpdateState, recordBootFailureAndRollback, rollbackToBuiltin, selectBootTarget,
} = require('../dist-electron/main/hot-update-store.js');

const { resolveHotUpdatesRoot } = require('../dist-electron/main/hot-update-runtime.js');

const baseVersion = '1.0.0';
const baseCompat = {
  schemaVersion: 1, baseVersion, electronMajor: 45,
  nativeCoreHash: 'a'.repeat(64), mainDepsHash: 'b'.repeat(64),
};

async function temporaryDirectory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yourown-hot-update-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function metadata(version, overrides = {}) {
  return {
    schemaVersion: 1, version, releaseTag: `v${version}`,
    builtAt: '2026-12-16T12:00:00.000Z', minBaseVersion: baseVersion,
    electronMajor: baseCompat.electronMajor, nativeCoreHash: baseCompat.nativeCoreHash,
    mainDepsHash: baseCompat.mainDepsHash, requireFullUpdate: false,
    entry: 'dist-electron/main/main.js', ...overrides,
  };
}

function sampleArchive(version, overrides = {}) {
  return createTarGzBuffer([
    { path: 'manifest.json', data: Buffer.from(JSON.stringify(metadata(version, overrides))) },
    { path: 'dist-electron/main/main.js', data: Buffer.from('module.exports = 1;') },
    { path: 'dist-electron/main/preload.js', data: Buffer.from('') },
    { path: 'dist/index.html', data: Buffer.from('<title>测试</title>') },
  ]);
}

function rawTarEntry(name, type, body = Buffer.alloc(0), rawSize = body.length) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(rawSize.toString(8).padStart(11, '0'), 124);
  header.fill(32, 148, 156);
  header.write(type, 156);
  header.write('ustar\x0000', 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

const rawArchive = (...entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

test('USTAR、PAX、GNU LongLink 与目录打包往返', async (t) => {
  const root = await temporaryDirectory(t);
  const input = path.join(root, 'input');
  const ustar = 'a'.repeat(90) + '/' + 'b'.repeat(20);
  const pax = '字'.repeat(55) + '/文件.txt';
  for (const name of [ustar, pax]) {
    await fs.mkdir(path.dirname(path.join(input, name)), { recursive: true });
    await fs.writeFile(path.join(input, name), name);
  }
  await fs.mkdir(path.join(input, 'empty'));
  const output = path.join(root, 'output');
  const archive = path.join(root, 'bundle.tar.gz');
  await packDirectoryToTarGz(input, archive);
  await extractTarGzSafe(archive, output);
  for (const name of [ustar, pax]) assert.equal(await fs.readFile(path.join(output, name), 'utf8'), name);
  assert.ok((await fs.stat(path.join(output, 'empty'))).isDirectory());

  const long = 'g'.repeat(120) + '/data.txt';
  const gnu = rawArchive(rawTarEntry('././@LongLink', 'L', Buffer.from(long + '\0')),
    rawTarEntry('placeholder', '0', Buffer.from('GNU')));
  await extractTarGzSafe(gnu, output);
  assert.equal(await fs.readFile(path.join(output, long), 'utf8'), 'GNU');

  const paxSize = rawArchive(rawTarEntry('PaxHeader', 'x', Buffer.from('9 size=3\n')),
    rawTarEntry('pax-size.txt', '0', Buffer.from('PAX'), 0));
  await extractTarGzSafe(paxSize, output);
  assert.equal(await fs.readFile(path.join(output, 'pax-size.txt'), 'utf8'), 'PAX');
});

test('归档拒绝目录穿越、路径别名、特殊文件和超限数据', async (t) => {
  const root = await temporaryDirectory(t);
  const destination = path.join(root, 'output');
  for (const name of ['../escape', '/escape', '\\escape', 'C:/escape', 'C:escape', 'a/../escape',
    'a\\..\\escape', 'file\0name', 'file\nname', 'dir/NUL.txt', 'x:stream', 'dir./file']) {
    await assert.rejects(extractTarGzSafe(rawArchive(rawTarEntry(name, '0')), destination), /路径|NUL/, name);
  }
  for (const type of ['1', '2', '3', '4', '6', '7', 'g']) {
    await assert.rejects(extractTarGzSafe(rawArchive(rawTarEntry('entry', type)), destination), /文件类型/);
  }
  const paxTraversal = rawArchive(rawTarEntry('PaxHeader', 'x', Buffer.from('18 path=../escape\n')),
    rawTarEntry('placeholder', '0'));
  await assert.rejects(extractTarGzSafe(paxTraversal, destination), /路径/);
  const gnuTraversal = rawArchive(rawTarEntry('././@LongLink', 'L', Buffer.from('../escape\0')), rawTarEntry('safe', '0'));
  await assert.rejects(extractTarGzSafe(gnuTraversal, destination), /路径/);
  const twoFiles = rawArchive(rawTarEntry('one', '0'), rawTarEntry('two', '0'));
  await assert.rejects(extractTarGzSafe(twoFiles, destination, { maxFiles: 1 }), /数量/);
  const largeFile = rawArchive(rawTarEntry('large', '0', Buffer.alloc(256 * 1024)));
  await assert.rejects(extractTarGzSafe(largeFile, destination, { maxTotalBytes: 4096 }),
    { name: 'Error', message: '归档解压总大小超出限制' });
  const largePath = path.join(root, 'large.tar.gz');
  await fs.writeFile(largePath, largeFile);
  await assert.rejects(extractTarGzSafe(largePath, destination, { maxTotalBytes: 4096 }),
    { name: 'Error', message: '归档解压总大小超出限制' });
  await assert.rejects(extractTarGzSafe(largeFile, destination, { maxFileBytes: 4096 }), /单文件大小/);
  await assert.rejects(fs.access(path.join(root, 'escape')), { code: 'ENOENT' });
  await fs.mkdir(destination);
  await fs.symlink(root, path.join(destination, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(extractTarGzSafe(rawArchive(rawTarEntry('link/escape', '0')), destination), /非规范路径/);
  await assert.rejects(fs.access(path.join(root, 'escape')), { code: 'ENOENT' });
});

test('归档校验 UTF-8 路径长度、隐式目录预算、tar 对齐和 gzip 消耗', async (t) => {
  const root = await temporaryDirectory(t);
  const output = path.join(root, 'output');
  const writeLongName = (name) => rawArchive(
    rawTarEntry('././@LongLink', 'L', Buffer.from(name + '\0')), rawTarEntry('safe', '0'));
  for (const name of [Array(33).fill('a').join('/'), '字'.repeat(86), Array(6).fill('字'.repeat(60)).join('/')]) {
    await assert.rejects(extractTarGzSafe(writeLongName(name), output), /路径长度或层级/);
  }
  const files = rawArchive(rawTarEntry('shared/one/a', '0'), rawTarEntry('shared/one/b', '0'));
  await assert.rejects(extractTarGzSafe(files, output, { maxFiles: 3 }), /数量/);
  const unaligned = gzipSync(Buffer.concat([rawTarEntry('safe', '0'), Buffer.alloc(1025)]));
  await assert.rejects(extractTarGzSafe(unaligned, output), /512 字节对齐/);
  for (const suffix of [Buffer.from([0]), Buffer.from('garbage'), Buffer.from('\0garbage')]) {
    const valid = rawArchive(rawTarEntry('safe', '0'));
    await assert.rejects(extractTarGzSafe(Buffer.concat([valid, suffix]), output), /gzip 末尾|incorrect header/);
  }
  const badCrc = rawArchive(rawTarEntry('safe', '0'));
  badCrc[badCrc.length - 8] ^= 0xff;
  await assert.rejects(extractTarGzSafe(badCrc, output), /incorrect data check/);
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
  await extractTarGzSafe(files, output, { maxFiles: 4 });
  assert.deepEqual((await fs.readdir(path.join(output, 'shared/one'))).sort(), ['a', 'b']);
});

test('兼容指纹稳定且跨平台忽略 CRLF 差异', async () => {
  const { computeRuntimeCompat, hashMainDependencies, hashNativeSources } = await import('../scripts/runtime-compat.mjs');
  const root = path.join(__dirname, '..');
  const actual = computeRuntimeCompat(root);
  assert.deepEqual(actual, computeRuntimeCompat(root));
  assert.deepEqual(actual, JSON.parse(await fs.readFile(path.join(root, 'dist-electron/runtime-compat.json'), 'utf8')));
  assert.equal(hashNativeSources([['src/z.rs', 'a\r\nb\r\n'], ['Cargo.toml', 'name\n']]),
    hashNativeSources([['Cargo.toml', 'name\r\n'], ['src/z.rs', 'a\nb\n']]));
  assert.notEqual(hashNativeSources([['a', 'x']]), hashNativeSources([['b', 'x']]));
  const lock = await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  assert.equal(hashMainDependencies({ ws: '^8.23.0', '@scope/front': '2' }, ['!node_modules/@scope/front/**/*'], lock),
    hashMainDependencies({ ws: '^8.23.0' }, [], lock));

});

test('主进程指纹包含 ws 锁定版本、发布来源及完整传递图', async () => {
  const { hashMainDependencies } = await import('../scripts/runtime-compat.mjs');
  const fixture = (ws = '8.23.0', leaf = '2.0.0', integrity = 'sha512-a') => `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      ws:
        specifier: ^8.23.0
        version: ${ws}
packages:
  ws@${ws}:
    resolution: {integrity: ${integrity}, tarball: 'https://registry.example/ws.tgz'}
  '@scope/leaf@${leaf}':
    resolution: {integrity: sha512-b}
  peer@1.0.0:
    resolution: {integrity: sha512-c}
snapshots:
  ws@${ws}:
    optionalDependencies:
      alias: '@scope/leaf@${leaf}(peer@1.0.0)'
  '@scope/leaf@${leaf}(peer@1.0.0)':
    dependencies:
      peer: 1.0.0
  peer@1.0.0:
    dependencies:
      ws: ${ws}
`;
  const dependencies = { ws: '^8.23.0' };
  const hash = (lock) => hashMainDependencies(dependencies, [], lock);
  assert.equal(hash(fixture()), hash(fixture().replace(/\n/g, '\r\n')));
  assert.equal(hash(fixture()), hash(fixture().replace(
    "{integrity: sha512-a, tarball: 'https://registry.example/ws.tgz'}",
    "{tarball: 'https://registry.example/ws.tgz', integrity: sha512-a}")));
  assert.notEqual(hash(fixture()), hash(fixture('8.23.1')));
  assert.notEqual(hash(fixture()), hash(fixture('8.23.0', '2.0.1')));
  assert.notEqual(hash(fixture()), hash(fixture('8.23.0', '2.0.0', 'sha512-change')));
  assert.throws(() => hash(fixture().replace('      peer: 1.0.0', '      peer: 2.0.0')), /peer@2.0.0/);
});

test('兼容性检查报告各项原因，SemVer 正确比较预发行编号', () => {
  const manifest = metadata('1.1.0');
  assert.deepEqual(evaluateCompat(baseVersion, baseCompat, manifest), { compatible: true });
  for (const [override, reason] of [
    [{ electronMajor: 46 }, /Electron/],
    [{ nativeCoreHash: 'c'.repeat(64) }, /Rust/],
    [{ mainDepsHash: 'c'.repeat(64) }, /运行依赖/],
    [{ minBaseVersion: '1.0.1' }, /新版基座/],
    [{ requireFullUpdate: true }, /发布方要求/],
    [{ schemaVersion: 2 }, /清单版本/],
  ]) {
    const result = evaluateCompat(baseVersion, baseCompat, { ...manifest, ...override });
    assert.equal(result.compatible, false);
    assert.match(result.reason, reason);
  }
  assert.match(evaluateCompat(baseVersion, undefined, manifest).reason, /兼容指纹/);
  assert.equal(compareSemver('v1.1.0', '1.1.0-rc.10'), 1);
  assert.equal(compareSemver('1.1.0-rc.9', '1.1.0-rc.10'), -1);
  assert.equal(compareSemver('1.1.0-a-b', '1.1.0-a'), 1);
  assert.equal(compareSemver('v1.1.0+build', '1.1.0'), 0);
});

async function createStore(t) {
  const root = await temporaryDirectory(t);
  const hotUpdatesRoot = path.join(root, 'hot-updates');
  const options = { hotUpdatesRoot, baseVersion, baseCompat };
  const archivePath = path.join(root, 'bundle.tar.gz');
  return {
    ...options,
    releases: path.join(hotUpdatesRoot, 'releases'),
    boot: (overrides = {}) => selectBootTarget({ ...options, ...overrides }),
    read: () => readHotUpdateState(hotUpdatesRoot),
    install: async (version, activateMode = 'staged', manifest = {}) => {
      await fs.writeFile(archivePath, sampleArchive(version, manifest));
      await installHotUpdateArchive({ ...options, expectedVersion: version, archivePath, activateMode });
    },
    confirm: (version) => confirmHealthyBoot({ hotUpdatesRoot, version }),
  };
}

test('暂存、启动晋升、健康确认与保留上一版', async (t) => {
  const store = await createStore(t);
  for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
    await store.install(version);
    assert.equal(store.read().stagedVersion, version);
    assert.equal(store.boot().isPending, true);
    assert.equal(store.read().stagedVersion, undefined);
    assert.equal(store.read().pendingAttempts, 1);
    store.confirm(version);
    assert.equal(store.read().activeVersion, version);
    assert.equal(store.boot().isPending, false);
  }
  assert.deepEqual((await fs.readdir(store.releases)).sort(), ['1.2.0', '1.3.0']);
  await store.install('1.4.0', 'staged');
  activatePreparedHotUpdate({ ...store, version: '1.4.0' });
  assert.equal(store.read().pendingVersion, '1.4.0');
  assert.equal(store.read().pendingAttempts, 0);
  assert.equal(store.read().stagedVersion, undefined);
});

test('两次未确认健康会回退，可显式重装故障版本', async (t) => {
  for (const withHealthy of [false, true]) {
    const store = await createStore(t);
    if (withHealthy) {
      await store.install('1.1.0', 'pending');
      store.boot();
      store.confirm('1.1.0');
    }
    await store.install('1.2.0');
    assert.equal(store.boot().effectiveVersion, '1.2.0');
    assert.equal(store.boot().effectiveVersion, '1.2.0');
    const rollback = store.boot();
    assert.equal(rollback.effectiveVersion, withHealthy ? '1.1.0' : baseVersion);
    assert.equal(rollback.mode, withHealthy ? 'hot-update' : 'builtin');
    assert.equal(rollback.lastRollback.toVersion, withHealthy ? '1.1.0' : 'builtin');
    assert.deepEqual(store.read().failedVersions, ['1.2.0']);
    assert.equal(store.read().pendingAttempts, 0);
    await assert.rejects(store.install('1.2.0'), /手动确认/);
    await store.install('1.2.0', 'pending');
    assert.deepEqual(store.read().failedVersions, []);
    assert.equal(store.boot().effectiveVersion, '1.2.0');
  }
});

test('启动异常回退、全量基座升级、手动回退与损坏状态恢复', async (t) => {
  const store = await createStore(t);
  await store.install('1.1.0', 'pending');
  store.boot();
  store.confirm('1.1.0');
  await store.install('1.2.0', 'pending');
  store.boot();
  store.confirm('1.2.0');
  recordBootFailureAndRollback({ ...store, failedVersion: '1.2.0', reason: '入口异常' });
  assert.equal(store.boot().effectiveVersion, '1.1.0');
  assert.equal(store.read().lastRollback.reason, '入口异常');
  assert.equal(store.boot({ baseVersion: '1.1.0' }).mode, 'builtin');
  assert.deepEqual(await fs.readdir(store.releases), []);

  await store.install('1.3.0', 'pending');
  store.boot();
  store.confirm('1.3.0');
  await store.install('1.4.0');
  rollbackToBuiltin({ hotUpdatesRoot: store.hotUpdatesRoot, reason: '手动回退' });
  assert.equal(store.boot().mode, 'builtin');
  assert.equal(store.read().stagedVersion, undefined);
  assert.equal(store.read().lastRollback.reason, '手动回退');

  await fs.writeFile(path.join(store.hotUpdatesRoot, 'state.json'), '{损坏');
  assert.equal(store.boot().mode, 'builtin');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(store.hotUpdatesRoot, 'state.json'), 'utf8')),
    { pendingAttempts: 0, activeBootAttempts: 0, failedVersions: [], suppressedAutoVersions: [] });
  await store.install('1.5.0');
  assert.equal(store.boot().effectiveVersion, '1.5.0');
  await assert.rejects(store.install('1.6.0', 'staged', { nativeCoreHash: 'f'.repeat(64) }), /Rust/);
  assert.deepEqual(await fs.readdir(path.join(store.hotUpdatesRoot, 'staging')), []);
  await fs.unlink(path.join(store.releases, '1.5.0', 'dist/index.html'));
  assert.equal(store.boot().mode, 'builtin');
});

test('已生效版本的未确认启动会回退，提前正常退出可退款', async (t) => {
  const store = await createStore(t);
  for (const version of ['1.1.0', '1.2.0']) {
    await store.install(version);
    assert.equal(store.boot().isPending, true);
    cancelIncompleteBootAttempt({ ...store, version });
    assert.equal(store.read().pendingAttempts, 0);
    store.boot();
    store.confirm(version);
  }
  const version = '1.2.0';
  assert.equal(store.boot().effectiveVersion, version);
  assert.equal(store.read().activeBootAttempts, 1);
  cancelIncompleteBootAttempt({ ...store, version: '1.1.0' });
  assert.equal(store.read().activeBootAttempts, 1);
  cancelIncompleteBootAttempt({ ...store, version });
  assert.equal(store.read().activeBootAttempts, 0);
  store.boot();
  store.confirm(version);
  assert.equal(store.read().activeBootAttempts, 0);
  assert.equal(store.boot().effectiveVersion, version);
  assert.equal(store.boot().effectiveVersion, version);
  assert.equal(store.read().activeBootAttempts, 2);
  const fallback = store.boot();
  assert.equal(fallback.effectiveVersion, '1.1.0');
  assert.equal(fallback.lastRollback.fromVersion, version);
  assert.equal(store.read().activeBootAttempts, 1);
  assert.equal(store.boot().effectiveVersion, '1.1.0');
  assert.equal(store.boot().mode, 'builtin');
});

test('手动回退仅抑制同版本自动暂存，允许手动重装及新版暂存', async (t) => {
  const store = await createStore(t);
  const version = '1.1.0';
  await store.install(version);
  store.boot();
  store.confirm(version);
  rollbackToBuiltin({ ...store, reason: '手动回退' });
  assert.deepEqual(store.read().suppressedAutoVersions, [version]);
  await assert.rejects(store.install(version), /手动确认/);
  await store.install('1.2.0');
  assert.equal(store.read().stagedVersion, '1.2.0');
  await store.install(version, 'pending');
  assert.deepEqual(store.read().suppressedAutoVersions, []);
  assert.equal(store.boot().effectiveVersion, version);
});

test('启动恢复中断的版本交换并清理过期 staging', async (t) => {
  const store = await createStore(t);
  await store.install('1.1.0');
  const staging = path.join(store.hotUpdatesRoot, 'staging');
  const backup = path.join(staging, '1.1.0-12345678-1234-1234-1234-123456789abc-backup');
  await fs.rename(path.join(store.releases, '1.1.0'), backup);
  await fs.mkdir(path.join(staging, '1.1.0-12345678-1234-1234-1234-123456789abc'));
  await fs.mkdir(path.join(staging, 'broken-backup'));
  const target = store.boot();
  assert.equal(target.effectiveVersion, '1.1.0');
  assert.ok(target.isPending);
  assert.deepEqual(await fs.readdir(staging), []);
  assert.deepEqual(await fs.readdir(store.releases), ['1.1.0']);
});

test('fork 与官方仓库隔离热更新目录，仓库名大小写等价', async (t) => {
  const root = await temporaryDirectory(t);
  const official = resolveHotUpdatesRoot(root, 'gyf0402/yourown-live');
  const custom = resolveHotUpdatesRoot(root, 'test-owner/yourown-live');
  assert.equal(official, path.join(root, 'hot-updates'));
  assert.match(path.basename(custom), /^hot-updates-repo-[0-9a-f]{16}$/);
  assert.equal(custom, resolveHotUpdatesRoot(root, 'TEST-owner/yourown-live'));
  assert.notEqual(custom, resolveHotUpdatesRoot(root, 'another/yourown-live'));
  const archivePath = path.join(root, 'bundle.tar.gz');
  await fs.writeFile(archivePath, sampleArchive('1.1.0'));
  await installHotUpdateArchive({ hotUpdatesRoot: custom, baseCompat, baseVersion, archivePath,
    expectedVersion: '1.1.0', activateMode: 'staged' });
  assert.equal(selectBootTarget({ hotUpdatesRoot: official, baseCompat, baseVersion }).mode, 'builtin');
  assert.equal(selectBootTarget({ hotUpdatesRoot: custom, baseCompat, baseVersion }).effectiveVersion, '1.1.0');
});

test('引导器从基座解析运行依赖、确认健康并在入口异常后重新启动', async (t) => {
  const root = await temporaryDirectory(t);
  const store = await createStore(t);
  const builtin = path.join(root, 'builtin');
  const depDir = path.join(builtin, 'node_modules', 'hot-update-fixture');
  await fs.mkdir(depDir, { recursive: true });
  await fs.writeFile(path.join(depDir, 'index.js'), "module.exports = '来自基座的依赖';");
  await fs.mkdir(path.join(builtin, 'dist-electron'));
  await fs.writeFile(path.join(builtin, 'dist-electron/runtime-compat.json'), JSON.stringify(baseCompat));
  const bootstrap = require.resolve('../dist-electron/main/bootstrap.js');
  const program = `
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function(request, parent, ...args) {
      if (request === 'electron') return { app: {
        isPackaged: true,
        requestSingleInstanceLock: () => true,
        getAppPath: () => ${JSON.stringify(builtin)},
        getVersion: () => ${JSON.stringify(baseVersion)},
        getPath: () => ${JSON.stringify(path.dirname(store.hotUpdatesRoot))},
        releaseSingleInstanceLock: () => console.log('释放锁'),
        relaunch: () => console.log('重新启动'),
        exit: (code) => process.exit(code),
      } };
      return originalLoad.call(this, request, parent, ...args);
    };
    require(${JSON.stringify(bootstrap)});
  `;
  const start = () => spawnSync(process.execPath, ['-e', program], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, YOUROWN_LIVE_UPDATE_REPO: 'Gyf0402/yourown-live' },
  });
  const entry = (version) => path.join(store.releases, version, 'dist-electron/main/main.js');
  await store.install('1.1.0');
  await fs.writeFile(entry('1.1.0'), `
    console.log(require('hot-update-fixture'));
    globalThis.__YOUROWN_LIVE_RUNTIME__.markHealthy?.();
  `);
  const healthy = start();
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.match(healthy.stdout, /来自基座的依赖/);
  assert.equal(store.read().activeVersion, '1.1.0');

  await store.install('1.2.0', 'pending');
  await fs.writeFile(entry('1.2.0'), "throw new Error('入口启动失败');");
  const failing = start();
  assert.equal(failing.status, 1, failing.stderr);
  assert.match(failing.stdout, /释放锁\r?\n重新启动/);
  assert.equal(store.read().activeVersion, '1.1.0');
  assert.equal(store.read().lastRollback.reason, '入口启动失败');
  assert.equal(start().status, 0);
  await fs.writeFile(entry('1.1.0'), `setImmediate(() => globalThis.__YOUROWN_LIVE_RUNTIME__.reportStartupFailure('渲染崩溃'));`);
  const activeFailure = start();
  assert.equal(activeFailure.status, 1, activeFailure.stderr);
  assert.match(activeFailure.stdout, /释放锁\r?\n重新启动/);
  assert.equal(store.read().lastRollback.reason, '渲染崩溃');
  assert.equal(store.read().lastRollback.toVersion, 'builtin');
});

test('macOS 更新检查、官方校验、下载暂存与全量 fallback', async (t) => {
  const dir = await temporaryDirectory(t);
  const version = '1.1.0';
  const repo = 'test-owner/yourown-live';
  const releases = `https://github.com/${repo}/releases`;
  const api = `https://api.github.com/repos/${repo}/releases/latest`;
  const downloadBase = `${releases}/download/v${version}`;
  const bundle = sampleArchive(version);
  const checksum = createHash('sha256').update(bundle).digest('hex');
  const bundleName = `YourOwn-Live-${version}-hot-update.tar.gz`;
  const dmg = `YourOwn-Live-${version}-mac-arm64.dmg`;
  const exe = `YourOwn-Live-${version}-win-x64-Setup.exe`;
  const fullDigest = createHash('sha256').update('FULL').digest('hex');
  const cdn = 'https://release-assets.githubusercontent.com/signed-file';
  const attempted = [];
  const opened = [];
  let releaseAssets;
  let apiLimited = false;
  let manifestPresent = true;
  let manifestRedirect = cdn;
  let manifestOverride = {};
  let checksumFile;
  let responseBundle = bundle;
  let responseFull = 'FULL';
  let fullRedirect;
  let privateMirrorRedirect = false;
  const route = async (url, init) => {
    attempted.push(url);
    if (privateMirrorRedirect && !url.startsWith(releases) && url.includes(downloadBase)) {
      return Response.redirect('https://blocked.public.example/asset');
    }
    if (url === api) return apiLimited ? new Response(null, { status: 403 })
      : Response.json({ tag_name: `v${version}`, assets: releaseAssets });
    if (url === `${releases}/latest`) {
      assert.equal(init.redirect, 'follow');
      const response = new Response(null);
      Object.defineProperty(response, 'url', { value: `${releases}/tag/v${version}` });
      return response;
    }
    if (url === `${downloadBase}/hot-update-manifest.json` && manifestPresent) {
      assert.equal(init.redirect, 'manual');
      return Response.redirect(manifestRedirect);
    }
    if (url === cdn) return Response.json({
      ...metadata(version, manifestOverride),
      bundle: { name: bundleName, size: bundle.length, sha256: checksum },
    });
    if (url === `${downloadBase}/SHA256SUMS.txt` && checksumFile) return new Response(`${checksumFile}  ${bundleName}\n${fullDigest}  ${dmg}\n`);
    if (url === `${downloadBase}/${bundleName}`) {
      return new Response(responseBundle, { headers: { 'Content-Length': bundle.length } });
    }
    if (url === `${downloadBase}/${dmg}` && fullRedirect) return Response.redirect(fullRedirect);
    if ([`${downloadBase}/${dmg}`, `${downloadBase}/${exe}`].includes(url)) {
      return new Response(responseFull, { headers: { 'Content-Length': '4' } });
    }
    return new Response(null, { status: 404 });
  };
  function asset(name, digest) {
    return { name, browser_download_url: `${downloadBase}/${name}`, size: name === bundleName ? bundle.length : 0, digest };
  }
  releaseAssets = [asset(dmg, `sha256:${fullDigest}`), asset('hot-update-manifest.json'),
    asset(bundleName, `sha256:${checksum}`), asset('SHA256SUMS.txt'), asset(exe, `sha256:${fullDigest}`)];
  function mockRequest(options) {
    assert.equal(options.redirect, 'manual');
    const request = new EventEmitter();
    let followed = false;
    let aborted = false;
    request.followRedirect = () => { followed = true; };
    request.abort = () => { aborted = true; };
    request.end = () => {
      void (async () => {
        let response = await route(options.url, options);
        const location = response.headers.get('location');
        if (location) {
          request.emit('redirect', response.status, 'GET', location);
          if (aborted) return;
          assert.ok(followed);
          response = await route(location, options);
        }
        const stream = Readable.from(response.body ? [Buffer.from(await response.arrayBuffer())] : []);
        stream.statusCode = response.status;
        stream.headers = Object.fromEntries(response.headers);
        request.emit('response', stream);
      })().catch((error) => request.emit('error', error));
    };
    return request;
  }
  const fakeElectron = {
    app: { isPackaged: true, getVersion: () => baseVersion, getPath: () => dir },
    net: { request: mockRequest },
    session: { fromPartition: () => ({
      fetch: route,
      resolveHost: async (host) => ({ endpoints: [{
        address: host === 'blocked.public.example' ? '192.168.1.1' : '1.1.1.1', family: 'ipv4',
      }] }),
    }) },
    shell: { openPath: async (file) => { opened.push(file); return ''; } },
  };
  const originalRuntime = globalThis.__YOUROWN_LIVE_RUNTIME__;
  const originalRepo = process.env.YOUROWN_LIVE_UPDATE_REPO;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const target = require.resolve('../dist-electron/main/updater.js');
  const originalLoad = Module._load;
  t.after(() => {
    globalThis.__YOUROWN_LIVE_RUNTIME__ = originalRuntime;
    if (originalRepo === undefined) delete process.env.YOUROWN_LIVE_UPDATE_REPO;
    else process.env.YOUROWN_LIVE_UPDATE_REPO = originalRepo;
    Object.defineProperty(process, 'platform', originalPlatform);
    delete require.cache[target];
  });
  const hotUpdatesRoot = resolveHotUpdatesRoot(dir, repo);
  globalThis.__YOUROWN_LIVE_RUNTIME__ = { baseVersion, baseCompat, effectiveVersion: baseVersion, hotUpdatesRoot };
  process.env.YOUROWN_LIVE_UPDATE_REPO = repo;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  let updater;
  try {
    Module._load = function (request, ...args) {
      return request === 'electron' ? fakeElectron : originalLoad.call(this, request, ...args);
    };
    updater = require(target);
  } finally {
    Module._load = originalLoad;
  }

  assert.equal(updater.resolveUpdateRepoConfig(), repo);
  assert.equal(updater.resolveUpdateRepoConfig('a/../b'), 'Gyf0402/yourown-live');
  assert.equal(updater.resolveUpdateRepoConfig('a/..'), 'Gyf0402/yourown-live');
  assert.ok(updater.isAllowedUpdateUrl(`${downloadBase}/${bundleName}`));
  assert.ok(!updater.isAllowedUpdateUrl('https://github.com/other/project/releases/download/v1.1.0/x'));
  assert.ok(!updater.isAllowedUpdateUrl(`https://ghfast.top/${downloadBase}/${bundleName}`));
  const result = await updater.checkForAppUpdates();
  assert.equal(result.hasUpdate, true);
  assert.equal(result.macDmgAsset.name, dmg);
  assert.equal(result.isPortableInstall, false);
  assert.equal(result.hotUpdate.eligible, true);
  for (const url of ['http://mirror.test.invalid/asset', 'https://127.0.0.1/file', 'https://[::1]/file',
    'https://thing.local/file', 'https://thing.internal/file', 'https://localhost./file',
    'https://a@public.example/file', 'https://public.example:123/file']) {
    assert.equal(updater.isAllowedDownloadHop(url, 'mirror'), false, url);
  }
  assert.equal(updater.isAllowedDownloadHop('https://cdn.public.example/file', 'mirror'), true);
  const stalled = new ReadableStream().getReader();
  await assert.rejects(updater.readDownloadChunk(stalled, new Promise(() => {}), 5), /REQUEST_TIMEOUT/);
  await stalled.cancel();

  const fullUrl = result.macDmgAsset.url;
  const dmgPath = path.join(updater.getUpdateTempDir(), dmg);
  await fs.mkdir(path.dirname(dmgPath), { recursive: true });
  await fs.writeFile(dmgPath, 'FULL');
  assert.equal((await updater.installDownloadedUpdate(dmgPath, () => {})).notReady, true);
  assert.match((await updater.downloadUpdateAsset(
    `${downloadBase}/unlisted.dmg`, dmg, () => {}, { expectedSha256: fullDigest })).error, /未经主进程确认/);
  fullRedirect = 'https://untrusted.example/file';
  assert.match((await updater.downloadUpdateAsset(fullUrl, dmg, () => {})).error, /重定向不受信任/);
  assert.ok(!attempted.includes(fullRedirect));
  fullRedirect = undefined;
  responseFull = 'EVIL';
  const fakeDigest = createHash('sha256').update(responseFull).digest('hex');
  assert.match((await updater.downloadUpdateAsset(fullUrl, dmg, () => {}, {
    expectedSha256: fakeDigest, checksumsUrl: 'https://mirror.example/SHA256SUMS.txt',
  })).error, /校验失败/);
  responseFull = 'FULL';
  const full = await updater.downloadUpdateAsset(fullUrl, 'evil.exe', () => {}, { expectedSha256: fakeDigest });
  assert.equal(full.filePath, dmgPath);
  assert.ok(full.verifiedSha256);
  assert.equal((await updater.installDownloadedUpdate(dmgPath, () => assert.fail('打开 DMG 不退出应用'))).ok, true);
  await fs.writeFile(dmgPath, 'EVIL');
  assert.equal((await updater.installDownloadedUpdate(dmgPath, () => {})).notReady, true);
  assert.deepEqual(opened, [dmgPath]);

  // F-22: on macOS, Windows .exe installerAsset must be filtered out and rejected by main process.
  assert.equal(result.installerAsset, undefined);
  assert.equal(result.portableAsset, undefined);
  assert.match((await updater.downloadUpdateAsset(`${downloadBase}/${exe}`, exe, () => {})).error, /未经主进程确认/);
  const request = {
    bundleUrl: result.hotUpdate.bundle.url, expectedSha256: checksum, mode: 'stage', targetVersion: version,
  };
  assert.match((await updater.downloadAndStageHotUpdate({ ...request, expectedSha256: '' }, () => {})).error, /必须/);
  assert.match((await updater.downloadAndStageHotUpdate({ ...request, expectedSha256: 'f'.repeat(64) }, () => {})).error, /官方/);
  responseBundle = Buffer.alloc(bundle.length);
  assert.match((await updater.downloadAndStageHotUpdate(request, () => {})).error, /校验失败/);
  responseBundle = bundle;
  const phases = [];
  const downloaded = await updater.downloadAndStageHotUpdate(request, (progress) => phases.push(progress));
  assert.deepEqual(downloaded, { ok: true, readyVersion: version });
  assert.deepEqual([...new Set(phases.map((progress) => progress.phase))],
    ['downloading', 'verifying', 'extracting', 'completed']);
  assert.equal(phases.at(-1).verifiedSha256, true);
  assert.deepEqual(await fs.readdir(path.join(hotUpdatesRoot, 'downloads')), []);
  assert.equal((await updater.checkForAppUpdates()).hotUpdate.alreadyStaged, true);
  let relaunched = false;
  updater.applyStagedHotUpdate(version, () => { relaunched = true; });
  assert.ok(relaunched);
  assert.equal(readHotUpdateState(hotUpdatesRoot).pendingVersion, version);

  manifestRedirect = 'https://ghfast.top/manifest';
  assert.equal((await updater.checkForAppUpdates()).hotUpdate.eligible, false);
  manifestRedirect = cdn;
  manifestOverride = { mainDepsHash: 'f'.repeat(64) };
  const incompatible = await updater.checkForAppUpdates();
  assert.equal(incompatible.macDmgAsset.name, dmg);
  assert.match(incompatible.hotUpdate.incompatibilityReason, /运行依赖/);
  manifestOverride = {};
  manifestPresent = false;
  assert.equal((await updater.checkForAppUpdates()).hotUpdate.eligible, false);
  manifestPresent = true;
  releaseAssets = releaseAssets.map((entry) => ({ ...entry, digest: undefined }));
  assert.match((await updater.checkForAppUpdates()).hotUpdate.incompatibilityReason, /SHA-256/);
  releaseAssets[2].digest = `sha256:${checksum}`;
  checksumFile = 'f'.repeat(64);
  assert.match((await updater.checkForAppUpdates()).hotUpdate.incompatibilityReason, /不一致/);
  checksumFile = checksum;
  apiLimited = true;
  const fallback = await updater.checkForAppUpdates();
  assert.equal(fallback.macDmgAsset.name, dmg);
  assert.equal(fallback.hotUpdate.eligible, true);
  assert.ok(attempted.every((url) => url.startsWith(releases) || url === api || url === cdn));

  privateMirrorRedirect = true;
  assert.ok((await updater.downloadUpdateAsset(fallback.macDmgAsset.url, dmg, () => {}, { channel: 'mirror' })).ok);
  assert.ok(attempted.some((url) => url.startsWith('https://ghfast.top/')));
  assert.ok(!attempted.includes('https://blocked.public.example/asset'));
  const crossPlatform = await updater.installDownloadedUpdate(path.join(updater.getUpdateTempDir(), exe), () => assert.fail('macOS 不得启动 Windows 安装包'));
  assert.match(crossPlatform.error, /不支持安装 Windows/);
  // A-37: restore Windows exit-mutex assertion while preserving macOS cross-platform rejection.
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  apiLimited = false;
  privateMirrorRedirect = false;
  releaseAssets[4].digest = `sha256:${fullDigest}`;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const winRes = await updater.checkForAppUpdates();
    assert.ok(winRes.ok);
    assert.ok(winRes.installerAsset);
    const winExeDl = await updater.downloadUpdateAsset(winRes.installerAsset.url, exe, () => {});
    assert.ok(winExeDl.ok && winExeDl.filePath, winExeDl.error);
    const overlapping = await updater.installDownloadedUpdate(winExeDl.filePath, () => assert.fail('热更新重启已占用退出操作'));
    assert.match(overlapping.error, /已有安装或重启操作/);
  } finally {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
  }
  const leftover = path.join(updater.getUpdateTempDir(), 'old.part');
  await fs.writeFile(leftover, 'stale');
  await updater.cleanStaleUpdateDownloads();
  await assert.rejects(fs.access(leftover), { code: 'ENOENT' });
});

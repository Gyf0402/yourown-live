import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import archive from '../dist-electron/main/hot-update-archive.js';
import store from '../dist-electron/main/hot-update-store.js';

const root = fileURLToPath(new URL('../', import.meta.url));
for (const required of ['dist/index.html', 'dist/stage-dock.html', 'dist-electron/main/preload.js', 'dist-electron/main/stage-dock-preload.js']) {
  await access(path.join(root, required));
}
const compat = JSON.parse(await readFile(path.join(root, 'dist-electron/runtime-compat.json'), 'utf8'));
const { schemaVersion, baseVersion: version, electronMajor, mainDepsHash, nativeCoreHash } = compat;
// 这是首次包含热更新引导器的基座。发布时可显式提高最低版本。
const minBaseVersion = process.env.HOT_UPDATE_MIN_BASE_VERSION || '0.1.24';
if (!store.isReleaseVersion(version) || !store.isReleaseVersion(minBaseVersion) ||
    store.compareSemver(minBaseVersion, version) > 0) {
  throw new Error('热更新版本或最低基座版本无效');
}
const metadata = {
  schemaVersion, version, releaseTag: `v${version}`, builtAt: new Date().toISOString(),
  minBaseVersion, electronMajor, nativeCoreHash, mainDepsHash,
  requireFullUpdate: process.env.HOT_UPDATE_REQUIRE_FULL_UPDATE === '1',
  stageMultiscreen: true,
  entry: store.HOT_UPDATE_ENTRY,
};
const name = `YourOwn-Live-${version}-hot-update.tar.gz`;
const release = path.join(root, 'release');
await mkdir(release, { recursive: true });
const archivePath = path.join(release, name);
await archive.packDirectoryToTarGz(root, archivePath, {
  paths: ['dist', 'dist-electron/main', 'dist-electron/shared', 'dist-electron/runtime-compat.json'],
  include: (name) => !/(?:\.node|\/bootstrap\.js(?:\.map)?)$/i.test(name),
  entries: [{ path: 'manifest.json', data: Buffer.from(JSON.stringify(metadata, null, 2) + '\n') }],
});
const bundle = await readFile(archivePath);
const manifest = {
  ...metadata,
  bundle: { name, size: bundle.length, sha256: createHash('sha256').update(bundle).digest('hex') },
};
await writeFile(path.join(release, 'hot-update-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`已生成热更新包 ${name}（${bundle.length} 字节）`);

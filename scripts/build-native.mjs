import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const crateDir = path.join(rootDir, 'crates', 'livehub-core');
const nativeOutDir = path.join(rootDir, 'src', 'native');
const distNativeDir = path.join(rootDir, 'dist-electron', 'native');
const mode = process.argv.includes('--sync-only') ? 'sync-only' : 'build-or-sync';

function copyBuiltAddons() {
  mkdirSync(nativeOutDir, { recursive: true });
  mkdirSync(distNativeDir, { recursive: true });

  const candidates = [
    {
      dll: path.join(crateDir, 'target', 'x86_64-pc-windows-msvc', 'release', 'livehub_core.dll'),
      nodeName: 'livehub-core.win32-x64-msvc.node',
    },
    {
      dll: path.join(crateDir, 'target', 'x86_64-pc-windows-gnu', 'release', 'livehub_core.dll'),
      nodeName: 'livehub-core.win32-x64-gnu.node',
    },
    {
      dll: path.join(crateDir, 'target', 'release', 'livehub_core.dll'),
      nodeName: `livehub-core.${process.platform}-${process.arch}.node`,
    },
  ];

  for (const c of candidates) {
    if (existsSync(c.dll)) {
      copyFileSync(c.dll, path.join(nativeOutDir, c.nodeName));
    }
  }

  for (const name of [
    'livehub-core.win32-x64-msvc.node',
    'livehub-core.win32-x64-gnu.node',
    `livehub-core.${process.platform}-${process.arch}.node`,
  ]) {
    const srcNode = path.join(nativeOutDir, name);
    if (existsSync(srcNode)) {
      copyFileSync(srcNode, path.join(distNativeDir, name));
    }
  }
}

if (mode === 'build-or-sync') {
  const cargoCheck = spawnSync('cargo', ['--version'], { stdio: 'ignore', shell: true });
  if (cargoCheck.status === 0 && existsSync(path.join(crateDir, 'Cargo.toml'))) {
    console.log('[livehub-core] Building Rust native N-API module (release)...');
    const res = spawnSync('cargo', ['build', '--release'], {
      cwd: crateDir,
      stdio: 'inherit',
      shell: true,
    });
    if (res.status !== 0) {
      console.warn('[livehub-core] Cargo build failed; keeping existing prebuilt .node / JS fallback.');
    }
  }
}

copyBuiltAddons();

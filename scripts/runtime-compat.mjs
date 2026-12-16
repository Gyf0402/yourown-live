import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function yamlScalar(value) {
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.startsWith('"')) return JSON.parse(value);
  return value;
}

// 只读取 pnpm v9 生成的映射。未使用的元数据可保留为原始文本。
function lockMapping(lines, indent) {
  const result = new Map();
  let entry;
  for (const raw of lines) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const depth = raw.length - raw.trimStart().length;
    if (depth > indent) {
      entry?.children.push(raw);
      continue;
    }
    const match = raw.slice(indent).match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|.+?):(?:\s+|$)(.*)$/);
    if (!match || depth !== indent) throw new Error(`无法解析 pnpm 锁文件映射：${raw}`);
    const key = yamlScalar(match[1]);
    if (result.has(key)) throw new Error(`pnpm 锁文件包含重复键：${key}`);
    entry = { value: match[2].trim(), children: [] };
    result.set(key, entry);
  }
  return result;
}

function children(mapping, name, indent) {
  return lockMapping(mapping.get(name)?.children ?? [], indent);
}

function lockResolution(node) {
  if (!node) return null;
  const body = node.value;
  if (!body) return [...lockMapping(node.children, 6)].sort(([a], [b]) => compareKeys(a, b))
    .map(([key, entry]) => [key, yamlScalar(entry.value)]);
  // pnpm 以流式映射记录 integrity、tarball 或 git 来源。
  if (body.startsWith('{') && body.endsWith('}')) {
    const tokens = body.slice(1, -1).match(/(?:[^,"']|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')+/g) ?? [];
    return [...lockMapping(tokens.map((token) => token.trim()), 0)]
      .sort(([a], [b]) => compareKeys(a, b)).map(([key, entry]) => [key, yamlScalar(entry.value)]);
  }
  throw new Error(`pnpm 锁文件 resolution 格式无效：${body}`);
}

const compareKeys = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function hashMainDependencies(dependencies = {}, buildFiles = [], lockfile = '') {
  const retained = Object.keys(dependencies).sort().filter((name) =>
    !buildFiles.includes(`!node_modules/${name}/**/*`));
  if (!retained.length) return sha256(JSON.stringify([]));
  const lock = lockMapping(lockfile.split(/\r?\n/), 0);
  if (yamlScalar(lock.get('lockfileVersion')?.value ?? '') !== '9.0') {
    throw new Error('主进程依赖指纹需要 pnpm v9 锁文件格式');
  }
  const importer = children(children(lock, 'importers', 2), '.', 4);
  const direct = new Map([...children(importer, 'dependencies', 6), ...children(importer, 'optionalDependencies', 6)]);
  const packages = children(lock, 'packages', 2);
  const snapshots = children(lock, 'snapshots', 2);
  const closure = new Map();

  function visit(alias, ref) {
    const resolved = yamlScalar(ref ?? '').replace(/^npm:/, '');
    if (!resolved) throw new Error(`pnpm 锁文件缺少 ${alias} 的解析版本`);
    const base = resolved.split('(')[0];
    const isAlias = base.lastIndexOf('@') > 0 && !snapshots.has(`${alias}@${resolved}`);
    const id = isAlias ? resolved : `${alias}@${resolved}`;
    if (closure.has(id)) return id;
    const snapshot = snapshots.get(id);
    const pkg = packages.get(id.split('(')[0]);
    if (!snapshot || !pkg) throw new Error(`pnpm 锁文件缺少主进程依赖节点：${id}`);
    const metadata = lockMapping(pkg.children, 4);
    const edges = [];
    closure.set(id, [lockResolution(metadata.get('resolution')), edges]);
    for (const kind of ['dependencies', 'optionalDependencies']) {
      const mappings = children(lockMapping(snapshot.children, 4), kind, 6);
      for (const [name, entry] of [...mappings].sort(([a], [b]) => compareKeys(a, b))) {
        edges.push([kind, name, visit(name, entry.value)]);
      }
    }
    return id;
  }

  const roots = retained.map((name) => [name, visit(name, children(direct, name, 8).get('version')?.value)]);
  return sha256(JSON.stringify([roots, [...closure].sort(([a], [b]) => compareKeys(a, b))]));
}

export function hashNativeSources(entries) {
  const sorted = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const hash = createHash('sha256');
  for (const [relative, contents] of sorted) {
    const name = Buffer.from(relative);
    const normalized = Buffer.from(Buffer.from(contents).toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
    hash.update(`${name.length}:`).update(name).update(`${normalized.length}:`).update(normalized);
  }
  return hash.digest('hex');
}

function listFiles(directory, relative) {
  return readdirSync(path.join(directory, relative), { withFileTypes: true }).flatMap((entry) => {
    const name = `${relative}/${entry.name}`;
    if (entry.isDirectory()) return listFiles(directory, name);
    if (!entry.isFile()) throw new Error(`原生核心包含不支持的文件类型：${name}`);
    return [name];
  });
}

export function computeRuntimeCompat(projectRoot) {
  const pkg = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  const electronMajor = Number(pkg.devDependencies.electron.match(/^[~^]?([0-9]+)\./)?.[1]);
  if (!Number.isSafeInteger(electronMajor)) throw new Error('无法确定 Electron 主版本');
  const core = path.join(projectRoot, 'crates/livehub-core');
  const files = ['Cargo.toml', 'Cargo.lock', 'build.rs', ...listFiles(core, 'src')];
  return {
    schemaVersion: 1,
    baseVersion: pkg.version,
    electronMajor,
    mainDepsHash: hashMainDependencies({ ...pkg.dependencies, ...pkg.optionalDependencies }, pkg.build?.files,
      readFileSync(path.join(projectRoot, 'pnpm-lock.yaml'), 'utf8')),
    nativeCoreHash: hashNativeSources(files.map((name) => [name, readFileSync(path.join(core, name))])),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const compat = computeRuntimeCompat(root);
  mkdirSync(path.join(root, 'dist-electron'), { recursive: true });
  writeFileSync(path.join(root, 'dist-electron/runtime-compat.json'), JSON.stringify(compat, null, 2) + '\n');
}

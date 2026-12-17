import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gzipSync } from 'node:zlib';

const BLOCK = 512;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface TarEntry {
  path: string;
  data?: Buffer;
}

interface ArchiveLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

function safePath(name: string, directory: boolean): string[] {
  // 同时拒绝 Windows 设备名、数据流和尾随点，避免跨平台路径别名。
  const parts = (directory ? name.replace(/\/$/, '') : name).split('/');
  if (Buffer.byteLength(name) > 1024 || parts.length > 32 ||
      parts.some((part) => Buffer.byteLength(part) > 255)) {
    throw new Error('归档路径长度或层级超出限制');
  }
  if (parts.some((part) => !part || part === '.' || /[. ]$/.test(part) ||
      /[\\:\x00-\x1f\x7f-\x9f<>"|?*]/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(part))) {
    throw new Error(`归档路径无效：${JSON.stringify(name)}`);
  }
  return parts;
}

function tarHeader(name: string, size: number, type: string, prefix = ''): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100);
  header.write(type === '5' ? '0000755' : '0000644', 100);
  header.write('0000000', 108);
  header.write('0000000', 116);
  header.write(size.toString(8).padStart(11, '0'), 124);
  header.write('00000000000', 136);
  header.fill(32, 148, 156);
  header.write(type, 156);
  header.write('ustar\0' + '00', 257);
  header.write(prefix, 345, 155);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return header;
}

function padded(size: number): number {
  return Math.ceil(size / BLOCK) * BLOCK;
}

function appendEntry(chunks: Buffer[], header: Buffer, data: Buffer): void {
  chunks.push(header, data, Buffer.alloc(padded(data.length) - data.length));
}

export function createTarGzBuffer(entries: Iterable<TarEntry>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const parts = safePath(entry.path, entry.data === undefined);
    let name = parts.join('/');
    let prefix = '';
    const data = entry.data ?? Buffer.alloc(0);
    if (Buffer.byteLength(name) > 100) {
      const split = parts.findIndex((_, i) => i > 0 &&
        Buffer.byteLength(parts.slice(0, i).join('/')) <= 155 &&
        Buffer.byteLength(parts.slice(i).join('/')) <= 100);
      if (split > 0) {
        prefix = parts.slice(0, split).join('/');
        name = parts.slice(split).join('/');
      } else {
        const record = ` path=${name}\n`;
        const bodyLength = Buffer.byteLength(record);
        let length = bodyLength + 1;
        while (length !== bodyLength + String(length).length) length = bodyLength + String(length).length;
        appendEntry(chunks, tarHeader('PaxHeader', length, 'x'), Buffer.from(length + record));
        name = 'PaxEntry';
      }
    }
    appendEntry(chunks, tarHeader(name, data.length, entry.data === undefined ? '5' : '0', prefix), data);
  }
  chunks.push(Buffer.alloc(2 * BLOCK));
  return gzipSync(Buffer.concat(chunks));
}

export async function packDirectoryToTarGz(
  root: string,
  archivePath: string,
  options: {
    include?: (posixPath: string) => boolean;
    entries?: TarEntry[];
    paths?: string[];
  } = {}
): Promise<void> {
  const entries = [...(options.entries ?? [])];
  async function visit(relative: string): Promise<void> {
    if (options.include && !options.include(relative)) return;
    const absolute = path.join(root, ...safePath(relative, false));
    const stat = await fs.lstat(absolute);
    if (stat.isDirectory()) {
      const children = (await fs.readdir(absolute)).sort();
      if (!children.length) entries.push({ path: relative });
      for (const child of children) await visit(`${relative}/${child}`);
    } else if (stat.isFile()) {
      entries.push({ path: relative, data: await fs.readFile(absolute) });
    } else {
      throw new Error(`不支持的归档文件类型：${relative}`);
    }
  }
  for (const relative of options.paths ?? (await fs.readdir(root)).sort()) await visit(relative);
  await fs.writeFile(archivePath, createTarGzBuffer(entries));
}

function field(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  if (end < 0) return decoder.decode(bytes);
  if (bytes.subarray(end).some((byte) => byte !== 0)) throw new Error('归档字段含 NUL 字符');
  return decoder.decode(bytes.subarray(0, end));
}

function octal(bytes: Buffer): number {
  const value = bytes.toString('latin1').replace(/[\0 ]+$/, '').trimStart();
  if (!/^[0-7]+$/.test(value)) throw new Error('归档数值无效');
  return Number.parseInt(value, 8);
}

function readPax(body: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {};
  for (let offset = 0; offset < body.length;) {
    const space = body.indexOf(32, offset);
    const digits = space > offset ? body.toString('latin1', offset, space) : '';
    const length = Number(digits);
    const end = offset + length;
    if (!/^[1-9][0-9]*$/.test(digits) || end <= space + 1 || end > body.length || body[end - 1] !== 10) {
      throw new Error('PAX 记录长度无效');
    }
    const record = decoder.decode(body.subarray(space + 1, end - 1));
    const separator = record.indexOf('=');
    if (separator <= 0) throw new Error('PAX 记录无效');
    const key = record.slice(0, separator);
    const value = record.slice(separator + 1);
    if (key === 'path') result.path = value;
    if (key === 'size') {
      if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('PAX 文件大小无效');
      result.size = Number(value);
    }
    offset = end;
  }
  return result;
}

export async function extractTarGzSafe(
  source: string | Buffer,
  destination: string,
  { maxFiles = 2000, maxTotalBytes = 64 * 1024 * 1024, maxFileBytes = 32 * 1024 * 1024 }: ArchiveLimits = {}
): Promise<void> {
  const chunks: Buffer[] = [];
  let total = 0;
  let compressedBytes = 0;
  const gunzip = createGunzip();
  const countInput = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      compressedBytes += chunk.length;
      done(null, chunk);
    },
  });
  const collect = new Writable({
    write(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > maxTotalBytes) {
        done(new Error('归档解压总大小超出限制'));
        return;
      }
      chunks.push(chunk);
      done();
    },
  });
  await pipeline(typeof source === 'string' ? createReadStream(source) : Readable.from([source]),
    countInput, gunzip, collect);
  // zlib 会验证 gzip 成员的 CRC 和长度，但接受成员后的零填充。
  if (gunzip.bytesWritten !== compressedBytes) throw new Error('gzip 末尾含多余数据');
  if (total % BLOCK !== 0) throw new Error('tar 长度未按 512 字节对齐');
  const archive = Buffer.concat(chunks, total);
  chunks.length = 0;

  const paths = new Map<string, boolean>();
  const entries: { parts: string[]; type: string; data: Buffer }[] = [];
  let extension: ReturnType<typeof readPax> | undefined;
  let terminated = false;
  let headers = 0;
  for (let offset = 0; offset + BLOCK <= archive.length;) {
    const header = archive.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (!header.some(Boolean)) {
      if (extension || archive.length - offset < BLOCK || archive.subarray(offset).some(Boolean)) {
        throw new Error('归档结束标记无效');
      }
      terminated = true;
      break;
    }
    if (++headers > maxFiles * 2) throw new Error('归档条目数量超出限制');
    let checksum = 0;
    for (let i = 0; i < BLOCK; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (octal(header.subarray(148, 156)) !== checksum) throw new Error('归档头校验失败');
    const type = String.fromCharCode(header[156]);
    const extended = type === 'x' || type === 'L';
    const size = (!extended ? extension?.size : undefined) ?? octal(header.subarray(124, 136));
    if (size > maxFileBytes) throw new Error('归档单文件大小超出限制');
    if (offset + padded(size) > archive.length) throw new Error('归档文件数据不完整');
    const data = archive.subarray(offset, offset + size);
    offset += padded(size);
    if (extended) {
      if (extension) throw new Error('归档包含重复的扩展头');
      extension = type === 'x' ? readPax(data) : { path: field(data) };
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '5') throw new Error('归档包含不支持的文件类型');
    if (type === '5' && size !== 0) throw new Error('归档目录大小无效');
    const name = field(header.subarray(0, 100));
    const prefix = header.subarray(257, 263).toString() === 'ustar\0'
      ? field(header.subarray(345, 500)) : '';
    const parts = safePath(extension?.path ?? (prefix ? `${prefix}/${name}` : name), type === '5');
    let relative = '';
    for (const [index, part] of parts.entries()) {
      relative = relative ? `${relative}/${part}` : part;
      const directory = index < parts.length - 1 || type === '5';
      if (paths.has(relative) && (!directory || !paths.get(relative))) {
        throw new Error('归档路径重复或文件与目录冲突');
      }
      paths.set(relative, directory);
      if (paths.size > maxFiles) throw new Error('归档条目数量超出限制');
    }
    extension = undefined;
    entries.push({ parts, type, data });
  }
  if (!terminated) throw new Error('归档缺少结束标记');

  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(destination)).isDirectory()) throw new Error('归档目标目录无效');
  const root = await fs.realpath(destination);
  for (const { parts, type, data } of entries) {
    let parent = root;
    for (let i = 0; i < parts.length; i++) {
      const target = path.join(parent, parts[i]);
      const relative = path.relative(root, target);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('归档路径超出目标目录');
      }
      if (i === parts.length - 1 && type !== '5') {
        await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
        break;
      }
      await fs.mkdir(target, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!(await fs.lstat(target)).isDirectory() || await fs.realpath(target) !== target) {
        throw new Error('归档目录指向非规范路径');
      }
      parent = target;
    }
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CastDeviceRole } from '../shared/types';
import { writeFileAtomicPrivate } from './auth-cookie-transfer';
import { MAX_PAIRED_PADS } from './pad-session';

export const PAIRED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PAIRED_REMOTES = 8;
export const MAX_PAIRED_TVS = 1;
export const PAIRED_DEVICES_FILENAME = 'paired-devices.json';

export interface PersistedPairedDevice {
  deviceId: string;
  role: CastDeviceRole;
  deviceHint: string;
  ip: string;
  pairedAt: number;
  lastSeenAt: number;
  expiresAt: number;
  sessionTokenHash: string;
}

interface PairedDeviceStoreFile {
  version: 1;
  devices: PersistedPairedDevice[];
}

const TOKEN_HASH_RE = /^[a-f0-9]{64}$/;
const DEVICE_ID_RE = /^(tv|remote|pad)-[a-f0-9]{16}$/;

function isValidRole(value: unknown): value is CastDeviceRole {
  return value === 'tv' || value === 'remote' || value === 'pad';
}

export function sanitizePersistedPairedDevices(
  raw: unknown,
  now = Date.now()
): PersistedPairedDevice[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1 || !Array.isArray(doc.devices)) return [];

  const seenIds = new Set<string>();
  const seenHashes = new Set<string>();
  const counts: Record<CastDeviceRole, number> = { tv: 0, pad: 0, remote: 0 };
  const maxByRole: Record<CastDeviceRole, number> = {
    tv: MAX_PAIRED_TVS,
    pad: MAX_PAIRED_PADS,
    remote: MAX_PAIRED_REMOTES,
  };

  const candidates: PersistedPairedDevice[] = [];
  for (const item of doc.devices) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const d = item as Record<string, unknown>;
    if (!isValidRole(d.role)) continue;
    if (typeof d.deviceId !== 'string' || !DEVICE_ID_RE.test(d.deviceId)) continue;
    if (!d.deviceId.startsWith(`${d.role}-`)) continue;
    if (typeof d.sessionTokenHash !== 'string' || !TOKEN_HASH_RE.test(d.sessionTokenHash)) continue;
    if (typeof d.pairedAt !== 'number' || !Number.isFinite(d.pairedAt) || d.pairedAt <= 0) continue;
    if (typeof d.lastSeenAt !== 'number' || !Number.isFinite(d.lastSeenAt) || d.lastSeenAt < d.pairedAt) continue;
    if (typeof d.expiresAt !== 'number' || !Number.isFinite(d.expiresAt)) continue;
    if (d.expiresAt <= now || d.expiresAt <= d.pairedAt) continue;
    // Clamp/reject records claiming an expiry beyond pairedAt + 30 days (A-30).
    if (d.expiresAt > d.pairedAt + PAIRED_DEVICE_TTL_MS) continue;
    if (seenIds.has(d.deviceId) || seenHashes.has(d.sessionTokenHash)) continue;

    seenIds.add(d.deviceId);
    seenHashes.add(d.sessionTokenHash);
    candidates.push({
      deviceId: d.deviceId,
      role: d.role,
      deviceHint: typeof d.deviceHint === 'string' ? d.deviceHint.slice(0, 64) : '已配对设备',
      ip: typeof d.ip === 'string' ? d.ip.slice(0, 64) : 'unknown',
      pairedAt: Math.floor(d.pairedAt),
      lastSeenAt: Math.floor(d.lastSeenAt),
      expiresAt: Math.floor(d.expiresAt),
      sessionTokenHash: d.sessionTokenHash,
    });
  }

  // Prefer the most recently seen valid devices when enforcing per-role limits.
  candidates.sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.pairedAt - a.pairedAt);
  const kept: PersistedPairedDevice[] = [];
  for (const item of candidates) {
    if (counts[item.role] >= maxByRole[item.role]) continue;
    counts[item.role]++;
    kept.push(item);
  }
  return kept;
}

/**
 * Single ordered async persistence queue for paired cast devices.
 * Guarantees older snapshots can never overwrite newer revocations (F-06),
 * writes atomically with 0600 permissions, and drains cleanly on shutdown.
 */
export class PairedDeviceStore {
  private readonly filePath: string;
  private tail: Promise<void> = Promise.resolve();
  private lastWriteOk = true;
  private lastError: unknown;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  public getPath(): string {
    return this.filePath;
  }

  public getLastWriteOk(): boolean {
    return this.lastWriteOk;
  }

  public getLastError(): unknown {
    return this.lastError;
  }

  public async loadWithStatus(
    now = Date.now()
  ): Promise<{ devices: PersistedPairedDevice[]; loadError?: unknown; corrupt?: boolean }> {
    try {
      const stat = await fs.lstat(this.filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) {
        const err = new Error('paired-devices.json 不是受控大小的普通文件');
        this.lastError = err;
        return { devices: [], loadError: err, corrupt: true };
      }
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      this.lastError = undefined;
      return { devices: sanitizePersistedPairedDevices(parsed, now) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        this.lastError = undefined;
        return { devices: [] };
      }
      this.lastError = err;
      return { devices: [], loadError: err, corrupt: err instanceof SyntaxError };
    }
  }

  public async load(now = Date.now()): Promise<PersistedPairedDevice[]> {
    return (await this.loadWithStatus(now)).devices;
  }

  public enqueue(devices: PersistedPairedDevice[]): Promise<boolean> {
    const snapshot: PairedDeviceStoreFile = {
      version: 1,
      devices: devices.map((d) => ({ ...d })),
    };
    const payload = JSON.stringify(snapshot, null, 2);

    const job = this.tail.then(async () => {
      try {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        await writeFileAtomicPrivate(this.filePath, payload);
        this.lastWriteOk = true;
        this.lastError = undefined;
        return true;
      } catch (err) {
        this.lastWriteOk = false;
        this.lastError = err;
        return false;
      }
    });

    this.tail = job.then(
      () => undefined,
      () => undefined
    );
    return job;
  }

  public async drain(timeoutMs = 3000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const finished = await Promise.race([
        this.tail.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      return finished && this.lastWriteOk;
    } finally {
      clearTimeout(timer);
    }
  }
}

import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Cookie, CookiesSetDetails, Session } from 'electron';
import {
  cookieDomainMatches,
  getPlatformForCookieDomain,
  isLivePlatform,
  PLATFORM_COOKIE_DOMAINS,
  PLATFORM_LIST,
} from '../shared/platforms';
import type { PlatformId } from '../shared/types';

export const AUTH_COOKIE_BUNDLE_SCHEMA = 'yourown-live-auth-cookies-v1';
export const MAX_COOKIE_BUNDLE_BYTES = 2 * 1024 * 1024;
export const STARTUP_COOKIE_IMPORT_FILENAME = 'import-auth-cookies.json';

export type CookieSameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict';

export interface CookiePartitionKey {
  topLevelSite: string;
  hasCrossSiteAncestor?: boolean;
}

export interface PortableAuthCookie {
  platform: PlatformId;
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: CookieSameSite;
  expirationDate?: number;
}

export interface RuntimeCookieRecord {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  expirationDate?: number;
  session?: boolean;
  partitionKey?: CookiePartitionKey;
}

export interface CookieJarAdapter {
  getAll: () => Promise<RuntimeCookieRecord[]>;
  getForUrl?: (url: string) => Promise<RuntimeCookieRecord[]>;
  set: (record: RuntimeCookieRecord) => Promise<void>;
  remove: (record: RuntimeCookieRecord) => Promise<void>;
  flush: (timeoutMs?: number) => Promise<boolean>;
  supportsPartitionMetadata: boolean;
}

export interface AuthCookieBundle {
  schema: typeof AUTH_COOKIE_BUNDLE_SCHEMA;
  exportedAt: string;
  platforms: PlatformId[];
  cookies: PortableAuthCookie[];
  sessionCookieCount: number;
  skippedCount: number;
}

export interface CookieTransferSummary {
  ok: boolean;
  platforms: PlatformId[];
  importedCount: number;
  removedCount: number;
  sessionCookieCount: number;
  skippedCount: number;
  warnings: string[];
  error?: string;
}

export interface PlatformCookieHooks {
  onBeforeReplacePlatform?: (platform: PlatformId) => void | Promise<void>;
  onAfterReplacePlatform?: (platform: PlatformId) => void | Promise<void>;
}

const VALID_SAME_SITE = new Set<CookieSameSite>([
  'unspecified',
  'no_restriction',
  'lax',
  'strict',
]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COOKIE_NAME_RE = /^[^()<>@,;:\\"/[\]?={} \t\x00-\x1f\x7f]+$/;

function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\.+/, '');
}

function isDomainAllowedForPlatform(domain: string, platform: PlatformId): boolean {
  return PLATFORM_COOKIE_DOMAINS[platform].some((pattern) => cookieDomainMatches(domain, pattern));
}

function normalizeSameSite(raw: unknown): CookieSameSite | null {
  if (raw === undefined || raw === null || raw === '') return 'unspecified';
  if (typeof raw !== 'string') return null;
  if (raw === 'None') return 'no_restriction';
  if (raw === 'Lax') return 'lax';
  if (raw === 'Strict') return 'strict';
  return VALID_SAME_SITE.has(raw as CookieSameSite) ? (raw as CookieSameSite) : null;
}

function toCdpSameSite(sameSite: string | undefined): 'None' | 'Lax' | 'Strict' | undefined {
  const norm = normalizeSameSite(sameSite);
  if (norm === 'no_restriction') return 'None';
  if (norm === 'lax') return 'Lax';
  if (norm === 'strict') return 'Strict';
  return undefined;
}

function fromCdpCookie(raw: Record<string, unknown>): RuntimeCookieRecord {
  const rawDomain = typeof raw.domain === 'string' ? raw.domain : '';
  const sameSite = normalizeSameSite(raw.sameSite) ?? 'unspecified';
  const session = raw.session === true || (typeof raw.expires === 'number' && raw.expires < 0);
  const expirationDate =
    !session && typeof raw.expires === 'number' && Number.isFinite(raw.expires) && raw.expires > 0
      ? Math.floor(raw.expires)
      : undefined;
  let partitionKey: CookiePartitionKey | undefined;
  if (raw.partitionKey && typeof raw.partitionKey === 'object') {
    const pk = raw.partitionKey as Record<string, unknown>;
    if (typeof pk.topLevelSite === 'string' && pk.topLevelSite) {
      partitionKey = {
        topLevelSite: pk.topLevelSite,
        ...(typeof pk.hasCrossSiteAncestor === 'boolean'
          ? { hasCrossSiteAncestor: pk.hasCrossSiteAncestor }
          : {}),
      };
    }
  }
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    value: typeof raw.value === 'string' ? raw.value : '',
    domain: rawDomain,
    hostOnly: !rawDomain.startsWith('.'),
    path: typeof raw.path === 'string' && raw.path ? raw.path : '/',
    secure: raw.secure === true,
    httpOnly: raw.httpOnly === true,
    sameSite,
    session,
    ...(expirationDate !== undefined ? { expirationDate } : {}),
    ...(partitionKey ? { partitionKey } : {}),
  };
}

function fromElectronCookie(c: Cookie): RuntimeCookieRecord {
  const rawDomain = c.domain || '';
  const pk = (c as unknown as { partitionKey?: CookiePartitionKey }).partitionKey;
  return {
    name: c.name,
    value: c.value,
    domain: rawDomain,
    hostOnly: typeof c.hostOnly === 'boolean' ? c.hostOnly : !rawDomain.startsWith('.'),
    path: c.path || '/',
    secure: c.secure === true,
    httpOnly: c.httpOnly === true,
    sameSite: c.sameSite,
    session: c.session,
    ...(typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate)
      ? { expirationDate: c.expirationDate }
      : {}),
    ...(pk ? { partitionKey: pk } : {}),
  };
}

export function isValidPortableCookie(
  raw: unknown,
  nowSec = Date.now() / 1000
): { cookie?: PortableAuthCookie; skipReason?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { skipReason: 'invalid-entry' };
  }
  const entry = raw as Record<string, unknown>;
  // Reject CHIPS partitioned cookies (A-01).
  if (entry.partitionKey !== undefined && entry.partitionKey !== null) {
    return { skipReason: 'partitioned' };
  }
  if (typeof entry.name !== 'string' || typeof entry.value !== 'string') {
    return { skipReason: 'invalid-type' };
  }
  if (entry.secure !== undefined && typeof entry.secure !== 'boolean') {
    return { skipReason: 'invalid-flag' };
  }
  if (entry.httpOnly !== undefined && typeof entry.httpOnly !== 'boolean') {
    return { skipReason: 'invalid-flag' };
  }
  if (entry.hostOnly !== undefined && typeof entry.hostOnly !== 'boolean') {
    return { skipReason: 'invalid-flag' };
  }
  const { name, value } = entry;
  if (!name || name.length > 256 || !COOKIE_NAME_RE.test(name)) {
    return { skipReason: 'invalid-name' };
  }
  if (value.length > 16 * 1024 || CONTROL_CHAR_RE.test(value)) {
    return { skipReason: 'invalid-value' };
  }
  const rawDomain = typeof entry.domain === 'string' ? entry.domain.trim() : '';
  const cleanDomain = normalizeDomain(rawDomain);
  if (
    !cleanDomain ||
    cleanDomain.length > 253 ||
    CONTROL_CHAR_RE.test(cleanDomain) ||
    !/^[a-z0-9.-]+$/.test(cleanDomain) ||
    cleanDomain.includes('..')
  ) {
    return { skipReason: 'invalid-domain' };
  }
  const platform =
    typeof entry.platform === 'string'
      ? isLivePlatform(entry.platform as PlatformId)
        ? (entry.platform as PlatformId)
        : undefined
      : getPlatformForCookieDomain(cleanDomain);
  if (!platform || !isDomainAllowedForPlatform(cleanDomain, platform)) {
    return { skipReason: 'disallowed-domain' };
  }

  const hostOnly =
    typeof entry.hostOnly === 'boolean' ? entry.hostOnly : !rawDomain.startsWith('.');
  const cookiePath =
    entry.path === undefined
      ? '/'
      : typeof entry.path === 'string' && entry.path
        ? entry.path
        : '';
  if (
    !cookiePath ||
    !cookiePath.startsWith('/') ||
    cookiePath.length > 1024 ||
    CONTROL_CHAR_RE.test(cookiePath)
  ) {
    return { skipReason: 'invalid-path' };
  }
  const secure = entry.secure === true;
  const httpOnly = entry.httpOnly === true;
  const sameSite = normalizeSameSite(entry.sameSite);
  if (!sameSite) {
    return { skipReason: 'invalid-samesite' };
  }
  if (sameSite === 'no_restriction' && !secure) {
    return { skipReason: 'samesite-none-insecure' };
  }
  if (name.startsWith('__Host-') && (!secure || !hostOnly || cookiePath !== '/')) {
    return { skipReason: 'invalid-host-prefix' };
  }
  if (name.startsWith('__Secure-') && !secure) {
    return { skipReason: 'invalid-secure-prefix' };
  }

  let expirationDate: number | undefined;
  if (entry.expirationDate !== undefined && entry.expirationDate !== null) {
    if (typeof entry.expirationDate !== 'number' || !Number.isFinite(entry.expirationDate)) {
      return { skipReason: 'invalid-expiration' };
    }
    if (entry.expirationDate <= nowSec) {
      return { skipReason: 'expired' };
    }
    expirationDate = Math.floor(entry.expirationDate);
  }

  return {
    cookie: {
      platform,
      name,
      value,
      domain: hostOnly ? cleanDomain : `.${cleanDomain}`,
      hostOnly,
      path: cookiePath,
      secure,
      httpOnly,
      sameSite,
      ...(expirationDate !== undefined ? { expirationDate } : {}),
    },
  };
}

export function buildCookieUrl(
  cookie: Pick<Cookie | PortableAuthCookie | RuntimeCookieRecord, 'domain' | 'secure' | 'path'>
): string {
  const cleanDomain = normalizeDomain(cookie.domain || '');
  const scheme = cookie.secure ? 'https' : 'http';
  const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  return `${scheme}://${cleanDomain}${cookiePath}`;
}

export function toElectronCookieSetDetails(cookie: PortableAuthCookie | RuntimeCookieRecord): CookiesSetDetails {
  const cleanDomain = normalizeDomain(cookie.domain);
  return {
    url: buildCookieUrl(cookie),
    name: cookie.name,
    value: cookie.value,
    ...(cookie.hostOnly ? {} : { domain: `.${cleanDomain}` }),
    path: cookie.path || '/',
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    sameSite: normalizeSameSite(cookie.sameSite) ?? 'unspecified',
    ...(typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)
      ? { expirationDate: Math.floor(cookie.expirationDate) }
      : {}),
  };
}

export function createSessionCookieAdapter(liveSession: Session): CookieJarAdapter {
  return {
    supportsPartitionMetadata: false,
    async getAll() {
      const list = await liveSession.cookies.get({});
      return list.map(fromElectronCookie);
    },
    async getForUrl(url: string) {
      const list = await liveSession.cookies.get({ url });
      return list.map(fromElectronCookie);
    },
    async set(record) {
      await liveSession.cookies.set(toElectronCookieSetDetails(record));
    },
    async remove(record) {
      await liveSession.cookies.remove(buildCookieUrl(record), record.name);
    },
    flush: (timeoutMs = 2500) => flushCookiesBounded(liveSession, timeoutMs),
  };
}

/**
 * Use Chromium CDP (`Network.getAllCookies` / `Network.setCookie` / `Network.deleteCookies`)
 * on a short-lived hidden `about:blank` window bound to `liveSession`.
 * Unlike Electron 45's `session.cookies` API, CDP accurately exposes and preserves
 * CHIPS `partitionKey` metadata (A-01).
 */
export async function withElectronCdpCookieAdapter<T>(
  liveSession: Session,
  fn: (adapter: CookieJarAdapter) => Promise<T>
): Promise<T> {
  // Lazy-require electron so unit tests in plain Node can import this module cleanly.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { BrowserWindow } = require('electron') as typeof import('electron');
  const win = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      session: liveSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  try {
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    const adapter: CookieJarAdapter = {
      supportsPartitionMetadata: true,
      async getAll() {
        const reply = (await dbg.sendCommand('Network.getAllCookies')) as {
          cookies?: Array<Record<string, unknown>>;
        };
        return (reply.cookies ?? []).map(fromCdpCookie);
      },
      async getForUrl(url: string) {
        const reply = (await dbg.sendCommand('Network.getCookies', { urls: [url] })) as {
          cookies?: Array<Record<string, unknown>>;
        };
        return (reply.cookies ?? []).map(fromCdpCookie);
      },
      async set(record) {
        const cleanDomain = normalizeDomain(record.domain);
        const cdpSameSite = toCdpSameSite(record.sameSite);
        const params: Record<string, unknown> = {
          name: record.name,
          value: record.value,
          ...(record.hostOnly ? { url: buildCookieUrl(record) } : { domain: `.${cleanDomain}` }),
          path: record.path || '/',
          secure: record.secure === true,
          httpOnly: record.httpOnly === true,
          ...(cdpSameSite ? { sameSite: cdpSameSite } : {}),
          ...(typeof record.expirationDate === 'number' && Number.isFinite(record.expirationDate)
            ? { expires: Math.floor(record.expirationDate) }
            : {}),
          ...(record.partitionKey ? { partitionKey: record.partitionKey } : {}),
        };
        const res = (await dbg.sendCommand('Network.setCookie', params)) as { success?: boolean };
        if (res && res.success === false) {
          throw new Error(`CDP rejected cookie ${record.name}`);
        }
      },
      async remove(record) {
        const cleanDomain = normalizeDomain(record.domain);
        await dbg.sendCommand('Network.deleteCookies', {
          name: record.name,
          ...(record.hostOnly ? { url: buildCookieUrl(record) } : { domain: `.${cleanDomain}` }),
          path: record.path || '/',
          ...(record.partitionKey ? { partitionKey: record.partitionKey } : {}),
        });
      },
      flush: (timeoutMs = 2500) => flushCookiesBounded(liveSession, timeoutMs),
    };
    return await fn(adapter);
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

export function validateAuthCookieBundle(
  raw: unknown,
  allowedPlatforms?: PlatformId[],
  nowSec = Date.now() / 1000
):
  | {
      ok: true;
      platforms: PlatformId[];
      cookies: PortableAuthCookie[];
      sessionCookieCount: number;
      skippedCount: number;
      warnings: string[];
    }
  | { ok: false; error: string } {
  if (allowedPlatforms !== undefined) {
    if (!Array.isArray(allowedPlatforms) || allowedPlatforms.length === 0) {
      return { ok: false, error: '至少需要选择一个有效平台' };
    }
    if (allowedPlatforms.some((p) => !isLivePlatform(p))) {
      return { ok: false, error: '包含无效的平台参数' };
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Cookie 文件格式无效：顶层必须是 JSON 对象' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== AUTH_COOKIE_BUNDLE_SCHEMA) {
    return { ok: false, error: `不支持的 Cookie 文件格式（期望 ${AUTH_COOKIE_BUNDLE_SCHEMA}）` };
  }
  if (!Array.isArray(obj.cookies)) {
    return { ok: false, error: 'Cookie 文件缺少 cookies 数组' };
  }
  if (obj.cookies.length > 5000) {
    return { ok: false, error: 'Cookie 条目数量超出安全上限（5000 条）' };
  }

  const targetFilter = allowedPlatforms ? new Set(allowedPlatforms) : null;
  const cookies: PortableAuthCookie[] = [];
  const platformsWithCookies = new Set<PlatformId>();
  let skippedCount = 0;
  let partitionedSkipped = 0;
  let expiredSkipped = 0;
  let sessionCookieCount = 0;

  for (const item of obj.cookies) {
    const res = isValidPortableCookie(item, nowSec);
    if (!res.cookie) {
      skippedCount++;
      if (res.skipReason === 'partitioned') partitionedSkipped++;
      if (res.skipReason === 'expired') expiredSkipped++;
      continue;
    }
    if (targetFilter && !targetFilter.has(res.cookie.platform)) {
      continue;
    }
    if (res.cookie.expirationDate === undefined) {
      sessionCookieCount++;
    }
    cookies.push(res.cookie);
    platformsWithCookies.add(res.cookie.platform);
  }

  // Only replace platforms that have >= 1 valid non-skipped cookie so an expired or
  // empty file can NEVER destructively wipe existing credentials (A-07).
  const platforms = PLATFORM_LIST.map((p) => p.id).filter((id) => platformsWithCookies.has(id));
  if (!platforms.length) {
    return { ok: false, error: 'Cookie 文件中没有可导入的有效平台记录（已跳过过期或无效条目）' };
  }

  const warnings: string[] = [];
  if (sessionCookieCount > 0) {
    warnings.push(`包含 ${sessionCookieCount} 条会话 Cookie（无 expirationDate），进程重启后可能不会保留。`);
  }
  if (partitionedSkipped > 0) {
    warnings.push(`已跳过 ${partitionedSkipped} 条分区（CHIPS）Cookie，避免破坏顶级站点隔离。`);
  }
  if (expiredSkipped > 0) {
    warnings.push(`已跳过 ${expiredSkipped} 条已过期 Cookie。`);
  }
  const otherSkipped = skippedCount - partitionedSkipped - expiredSkipped;
  if (otherSkipped > 0) {
    warnings.push(`已跳过 ${otherSkipped} 条格式或作用域不合规的 Cookie。`);
  }

  return {
    ok: true,
    platforms,
    cookies,
    sessionCookieCount,
    skippedCount,
    warnings,
  };
}

export async function exportAuthCookieBundleFromAdapter(
  adapter: CookieJarAdapter,
  selectedPlatforms?: PlatformId[],
  requirePartitionMetadata = false
): Promise<AuthCookieBundle> {
  if (requirePartitionMetadata && !adapter.supportsPartitionMetadata) {
    throw new Error('当前 Cookie 接口无法识别分区（CHIPS）元数据，已拒绝导出');
  }
  if (selectedPlatforms !== undefined) {
    if (!Array.isArray(selectedPlatforms) || selectedPlatforms.length === 0) {
      throw new Error('至少需要选择一个有效平台');
    }
    if (selectedPlatforms.some((p) => !isLivePlatform(p))) {
      throw new Error('包含无效的平台参数');
    }
  }
  const allowed = selectedPlatforms
    ? PLATFORM_LIST.map((p) => p.id).filter((id) => selectedPlatforms.includes(id))
    : PLATFORM_LIST.map((p) => p.id);
  const allowedSet = new Set<PlatformId>(allowed);
  const rawCookies = await adapter.getAll();
  const nowSec = Date.now() / 1000;
  const cookies: PortableAuthCookie[] = [];
  const platformsPresent = new Set<PlatformId>();
  let sessionCookieCount = 0;
  let skippedCount = 0;

  for (const c of rawCookies) {
    const platform = getPlatformForCookieDomain(c.domain);
    if (!platform || !allowedSet.has(platform)) continue;
    const res = isValidPortableCookie(
      {
        platform,
        name: c.name,
        value: c.value,
        domain: c.domain || '',
        hostOnly: c.hostOnly,
        path: c.path || '/',
        secure: c.secure === true,
        httpOnly: c.httpOnly === true,
        sameSite: c.sameSite,
        expirationDate: c.expirationDate,
        ...(c.partitionKey !== undefined ? { partitionKey: c.partitionKey } : {}),
      },
      nowSec
    );
    if (!res.cookie) {
      skippedCount++;
      continue;
    }
    if (res.cookie.expirationDate === undefined) sessionCookieCount++;
    cookies.push(res.cookie);
    platformsPresent.add(platform);
  }

  return {
    schema: AUTH_COOKIE_BUNDLE_SCHEMA,
    exportedAt: new Date().toISOString(),
    // Only declare platforms that actually contain exported cookies (A-07).
    platforms: PLATFORM_LIST.map((p) => p.id).filter((id) => platformsPresent.has(id)),
    cookies,
    sessionCookieCount,
    skippedCount,
  };
}

export async function exportAuthCookieBundle(
  liveSession: Session,
  selectedPlatforms?: PlatformId[]
): Promise<AuthCookieBundle> {
  return exportAuthCookieBundleFromAdapter(createSessionCookieAdapter(liveSession), selectedPlatforms, false);
}

/**
 * Atomically write a sensitive file with mode 0600 using an exclusive same-directory
 * temporary file (`wx`), fsync, and rename. Unlike `writeFile(..., { mode: 0o600 })`,
 * this guarantees replacing an existing 0644 file results in a 0600 file.
 */
export async function writeFileAtomicPrivate(filePath: string, content: string | Buffer): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, 'wx', 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, filePath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

function cookieMatchesPlatform(record: RuntimeCookieRecord, platform: PlatformId): boolean {
  return PLATFORM_COOKIE_DOMAINS[platform].some((domain) =>
    cookieDomainMatches(record.domain, domain)
  );
}

function cookieIdentityKey(record: RuntimeCookieRecord | PortableAuthCookie): string {
  const pk = (record as RuntimeCookieRecord).partitionKey;
  const pkStr = pk ? `${pk.topLevelSite}|${pk.hasCrossSiteAncestor ? '1' : '0'}` : '';
  return `${record.name}\0${normalizeDomain(record.domain)}\0${record.hostOnly ? '1' : '0'}\0${record.path || '/'}\0${pkStr}`;
}

export class PlatformCookieController {
  private readonly queues = new Map<PlatformId, Promise<void>>();
  private readonly activeTasks = new Set<Promise<unknown>>();
  private shuttingDown = false;

  public isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  public async beginShutdownAndDrain(timeoutMs = 5000): Promise<boolean> {
    this.shuttingDown = true;
    const pending = Array.from(this.activeTasks);
    if (!pending.length) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private serializePlatform<T>(platform: PlatformId, task: () => Promise<T>): Promise<T> {
    if (this.shuttingDown) {
      return Promise.reject(new Error('网关正在退出，已拒绝新的 Cookie 操作'));
    }
    const prev = this.queues.get(platform) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(platform, tail);
    this.activeTasks.add(tail);
    void tail.finally(() => {
      this.activeTasks.delete(tail);
    });
    return run;
  }

  private async removeMatched(adapter: CookieJarAdapter, matched: RuntimeCookieRecord[]): Promise<void> {
    for (const c of matched) {
      await adapter.remove(c);
    }
  }

  private async restoreSnapshot(
    adapter: CookieJarAdapter,
    snapshot: RuntimeCookieRecord[]
  ): Promise<{ ok: boolean; restoreErrors: string[] }> {
    const restoreErrors: string[] = [];
    for (const old of snapshot) {
      try {
        await adapter.set(old);
      } catch (err) {
        restoreErrors.push(err instanceof Error ? sanitizeCookieErrorMessage(err.message) : 'restore failed');
      }
    }
    const flushed = await adapter.flush().catch(() => false);
    if (!flushed) {
      restoreErrors.push('flush failed during rollback');
    }
    if (restoreErrors.length === 0) {
      try {
        const after = await adapter.getAll();
        const afterKeys = new Set(after.map(cookieIdentityKey));
        const missing = snapshot.filter((s) => !afterKeys.has(cookieIdentityKey(s)));
        if (missing.length > 0) {
          restoreErrors.push(`rollback verification missing ${missing.length} cookies`);
        }
      } catch {
        restoreErrors.push('rollback verification failed');
      }
    }
    return { ok: restoreErrors.length === 0, restoreErrors };
  }

  private async replaceSinglePlatform(
    adapter: CookieJarAdapter,
    platform: PlatformId,
    nextCookies: PortableAuthCookie[],
    hooks?: PlatformCookieHooks,
    isStillValid?: () => boolean
  ): Promise<{ removed: number; imported: number }> {
    if (isStillValid && !isStillValid()) {
      throw new Error('操作已取消（页面已导航或退出中）');
    }
    await hooks?.onBeforeReplacePlatform?.(platform);
    try {
      if (isStillValid && !isStillValid()) {
        throw new Error('操作已取消（页面已导航或退出中）');
      }
      // Snapshot ALL platform cookies (including partitioned if CDP available) BEFORE mutating anything (A-02).
      const allBefore = await adapter.getAll();
      // Only remove unpartitioned cookies when replacing unpartitioned imports if partition metadata is tracked.
      const matched = allBefore.filter(
        (c) => cookieMatchesPlatform(c, platform) && !c.partitionKey
      );
      try {
        await this.removeMatched(adapter, matched);
        for (const c of nextCookies) {
          await adapter.set({
            name: c.name,
            value: c.value,
            domain: c.domain,
            hostOnly: c.hostOnly,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            sameSite: c.sameSite,
            expirationDate: c.expirationDate,
          });
        }
        const flushed = await adapter.flush();
        if (!flushed) {
          throw new Error('Cookie 刷盘超时或失败');
        }
        return { removed: matched.length, imported: nextCookies.length };
      } catch (err) {
        // Wrap remove + set + flush in a single rollback handler (A-02).
        const currentAll = await adapter.getAll().catch(() => []);
        const currentUnpartitioned = currentAll.filter(
          (c) => cookieMatchesPlatform(c, platform) && !c.partitionKey
        );
        await this.removeMatched(adapter, currentUnpartitioned).catch(() => {});
        const rollback = await this.restoreSnapshot(adapter, matched);
        const baseMsg = err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '写入失败';
        if (!rollback.ok) {
          throw new Error(`${baseMsg}；且回滚未完全成功（${rollback.restoreErrors[0] || '请检查登录状态'}）`);
        }
        throw new Error(`${baseMsg}（已验证回滚该平台原有凭据）`);
      }
    } finally {
      await hooks?.onAfterReplacePlatform?.(platform);
    }
  }

  public async clearPlatformsWithAdapter(
    adapter: CookieJarAdapter,
    platform?: PlatformId,
    hooks?: PlatformCookieHooks,
    requirePartitionMetadata = false
  ): Promise<number> {
    if (requirePartitionMetadata && !adapter.supportsPartitionMetadata) {
      throw new Error('当前 Cookie 接口无法识别分区（CHIPS）元数据，已拒绝清理');
    }
    if (platform !== undefined && !isLivePlatform(platform)) {
      throw new Error('无效的平台参数');
    }
    const targets = platform ? [platform] : PLATFORM_LIST.map((p) => p.id);
    let removed = 0;
    for (const target of targets) {
      removed += await this.serializePlatform(target, async () => {
        const res = await this.replaceSinglePlatform(adapter, target, [], hooks);
        return res.removed;
      });
    }
    return removed;
  }

  public async clearPlatforms(
    liveSession: Session,
    platform?: PlatformId,
    hooks?: PlatformCookieHooks
  ): Promise<number> {
    return this.clearPlatformsWithAdapter(createSessionCookieAdapter(liveSession), platform, hooks, false);
  }

  public async importBundleWithAdapter(
    adapter: CookieJarAdapter,
    raw: unknown,
    allowedPlatforms?: PlatformId[],
    hooks?: PlatformCookieHooks,
    options?: { requirePartitionMetadata?: boolean; isStillValid?: () => boolean }
  ): Promise<CookieTransferSummary> {
    if (options?.requirePartitionMetadata && !adapter.supportsPartitionMetadata) {
      return {
        ok: false, platforms: [], importedCount: 0, removedCount: 0,
        sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: '当前 Cookie 接口无法识别分区（CHIPS）元数据，已拒绝导入',
      };
    }
    const validated = validateAuthCookieBundle(raw, allowedPlatforms);
    if (!validated.ok) {
      return {
        ok: false, platforms: [], importedCount: 0, removedCount: 0,
        sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: validated.error,
      };
    }

    const byPlatform = new Map<PlatformId, PortableAuthCookie[]>();
    for (const p of validated.platforms) byPlatform.set(p, []);
    for (const c of validated.cookies) byPlatform.get(c.platform)!.push(c);

    let importedCount = 0;
    let removedCount = 0;
    const completedPlatforms: PlatformId[] = [];
    const warnings = [...validated.warnings];

    for (const platform of validated.platforms) {
      const nextCookies = byPlatform.get(platform) ?? [];
      try {
        const outcome = await this.serializePlatform(platform, () =>
          this.replaceSinglePlatform(adapter, platform, nextCookies, hooks, options?.isStillValid)
        );
        removedCount += outcome.removed;
        importedCount += outcome.imported;
        completedPlatforms.push(platform);
      } catch (err) {
        return {
          ok: false,
          platforms: completedPlatforms,
          importedCount,
          removedCount,
          sessionCookieCount: validated.sessionCookieCount,
          skippedCount: validated.skippedCount,
          warnings,
          error: `导入 ${platform} Cookie 失败：${
            err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '写入失败'
          }`,
        };
      }
    }

    return {
      ok: true,
      platforms: completedPlatforms,
      importedCount,
      removedCount,
      sessionCookieCount: validated.sessionCookieCount,
      skippedCount: validated.skippedCount,
      warnings,
    };
  }

  public async importBundle(
    liveSession: Session,
    raw: unknown,
    allowedPlatforms?: PlatformId[],
    hooks?: PlatformCookieHooks
  ): Promise<CookieTransferSummary> {
    return this.importBundleWithAdapter(createSessionCookieAdapter(liveSession), raw, allowedPlatforms, hooks);
  }
}

/**
 * Flush Chromium's cookie store with a strict timeout. Returns `true` ONLY when
 * `flushStore()` actually settled cleanly before the deadline (A-03).
 */
export async function flushCookiesBounded(liveSession: Session, timeoutMs = 2500): Promise<boolean> {
  if (typeof liveSession.cookies.flushStore !== 'function') return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      liveSession.cookies.flushStore().then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function sanitizeCookieErrorMessage(msg: string): string {
  return msg
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/(?:SESSDATA|bili_jct|acf_auth|dy_auth|sessionid|sid_tt|web_session)=[^;\s]+/gi, '[REDACTED]')
    .slice(0, 220);
}

/**
 * Read a JSON file safely without following symlinks (uses O_NOFOLLOW + fstat on the open fd).
 */
export async function readBoundedCookieBundleFile(
  filePath: string,
  maxBytes = MAX_COOKIE_BUNDLE_BYTES
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  let handle: fs.FileHandle | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await fs.open(filePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { ok: false, error: 'Cookie 文件必须是普通文件（不允许符号链接）' };
    }
    if (stat.size > maxBytes) {
      return { ok: false, error: `Cookie 文件超出大小上限（${Math.round(maxBytes / 1024)} KiB）` };
    }
    const buf = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maxBytes) {
        return { ok: false, error: `Cookie 文件超出大小上限（${Math.round(maxBytes / 1024)} KiB）` };
      }
    }
    const text = buf.subarray(0, offset).toString('utf-8');
    try {
      return { ok: true, data: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, error: 'Cookie 文件不是合法的 JSON' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { ok: false, error: 'Cookie 文件不允许是符号链接' };
    }
    return {
      ok: false,
      error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '读取 Cookie 文件失败',
    };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function maybeImportStartupCookieFileWithAdapter(
  userDataPath: string,
  adapter: CookieJarAdapter,
  controller: PlatformCookieController,
  hooks?: PlatformCookieHooks,
  requirePartitionMetadata = false
): Promise<{ attempted: boolean; summary?: CookieTransferSummary; filePath: string; unlinkError?: string }> {
  const filePath = path.join(userDataPath, STARTUP_COOKIE_IMPORT_FILENAME);
  const claimedPath = path.join(
    userDataPath,
    `.${STARTUP_COOKIE_IMPORT_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.processing`
  );
  // Atomically claim the pending import file first to eliminate check/read/unlink TOCTOU (A-08).
  try {
    await fs.rename(filePath, claimedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { attempted: false, filePath };
    }
    return {
      attempted: true,
      filePath,
      summary: {
        ok: false, platforms: [], importedCount: 0, removedCount: 0,
        sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '无法认领启动导入文件',
      },
    };
  }

  try {
    const read = await readBoundedCookieBundleFile(claimedPath);
    if (!read.ok) {
      await fs.rename(claimedPath, filePath).catch(() => {});
      return {
        attempted: true,
        filePath,
        summary: {
          ok: false, platforms: [], importedCount: 0, removedCount: 0,
          sessionCookieCount: 0, skippedCount: 0, warnings: [],
          error: read.error,
        },
      };
    }
    const summary = await controller.importBundleWithAdapter(
      adapter,
      read.data,
      undefined,
      hooks,
      { requirePartitionMetadata }
    );
    if (summary.ok) {
      try {
        await fs.unlink(claimedPath);
      } catch (err) {
        const unlinkError = err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '删除已导入文件失败';
        return {
          attempted: true,
          filePath: claimedPath,
          unlinkError,
          summary: {
            ...summary,
            warnings: [...summary.warnings, `导入已成功，但删除临时文件失败：${unlinkError}`],
          },
        };
      }
      return { attempted: true, filePath, summary };
    }
    // Restore failed file if no newer file replaced it; never clobber a newer import file.
    try {
      await fs.link(claimedPath, filePath);
      await fs.unlink(claimedPath).catch(() => {});
    } catch {
      // Keep claimedPath intact and report it.
      return { attempted: true, filePath: claimedPath, summary };
    }
    return { attempted: true, filePath, summary };
  } catch (err) {
    try {
      await fs.link(claimedPath, filePath);
      await fs.unlink(claimedPath).catch(() => {});
    } catch {
      // Keep claimedPath intact.
    }
    return {
      attempted: true,
      filePath,
      summary: {
        ok: false, platforms: [], importedCount: 0, removedCount: 0,
        sessionCookieCount: 0, skippedCount: 0, warnings: [],
        error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : '启动导入失败',
      },
    };
  }
}

export async function maybeImportStartupCookieFile(
  userDataPath: string,
  liveSession: Session,
  controller: PlatformCookieController,
  hooks?: PlatformCookieHooks
): Promise<{ attempted: boolean; summary?: CookieTransferSummary; filePath: string; unlinkError?: string }> {
  return maybeImportStartupCookieFileWithAdapter(
    userDataPath,
    createSessionCookieAdapter(liveSession),
    controller,
    hooks,
    false
  );
}

import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { isLivePlatform, PLATFORM_COOKIE_SCOPE_NOTES, PLATFORM_LIST } from '../shared/platforms';
import { renderQrSvg } from '../shared/qrcode-svg';
import type {
  AuthStatusMap,
  CastRemoteControlCommand,
  CastServerStatus,
  PlatformId,
  PersistedState,
} from '../shared/types';
import {
  MAX_COOKIE_BUNDLE_BYTES,
  sanitizeCookieErrorMessage,
  type CookieTransferSummary,
} from './auth-cookie-transfer';
import { recordDiagnostic } from './diagnostics';

export const DEFAULT_ADMIN_PORT = 19528;
export const ADMIN_COOKIE_NAME = 'yl_cast_admin';
export const ADMIN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const ADMIN_MIN_TOKEN_LENGTH = 16;
const MAX_ADMIN_TOKEN_INPUT_LENGTH = 512;
const MAX_ADMIN_SESSIONS = 16;
const MAX_JSON_BODY_BYTES = 32 * 1024;
const COOKIE_IMPORT_TIMEOUT_MS = 15_000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_LOCK_MS = 5 * 60 * 1000;
const RATE_MAX_FAILURES = 5;
const MAX_RATE_LIMIT_IPS = 1024;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function sha256Buf(input: string): Buffer {
  return crypto.createHash('sha256').update(input, 'utf-8').digest();
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf-8').digest('hex');
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function normalizeIp(raw: string | undefined): string {
  const ip = (raw || '').trim();
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip || 'unknown';
}

export function constantTimeTokenEquals(candidate: string, expectedDigest: Buffer): boolean {
  if (candidate.length === 0 || candidate.length > MAX_ADMIN_TOKEN_INPUT_LENGTH) {
    return false;
  }
  const candidateDigest = sha256Buf(candidate);
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

class BodyTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BodyTimeoutError';
  }
}

interface RateBucket {
  failures: number;
  windowStart: number;
  lockedUntil: number;
  lastSeenAt: number;
}

export interface HeadlessAdminServerDeps {
  distDir: string;
  bindAddress: string;
  port: number;
  adminToken: string;
  getCastStatus: () => CastServerStatus;
  getServerInstanceId: () => string;
  getPersistedState: () => PersistedState;
  getAuthStatus: () => Promise<AuthStatusMap>;
  refreshQr: (role: 'pad' | 'remote') => CastServerStatus;
  respondPairing: (requestId: string, approve: boolean) => CastServerStatus;
  revokeDevice: (deviceId: string) => Promise<{ ok: boolean; persisted: boolean; status: CastServerStatus; error?: string }>;
  applyTvCommand: (cmd: CastRemoteControlCommand) => Promise<{ ok: boolean; persisted: boolean; error?: string }>;
  importCookies: (bundle: unknown, allowedPlatforms?: PlatformId[]) => Promise<CookieTransferSummary>;
  clearCookies: (platform?: PlatformId) => Promise<{ removedCount: number; status: AuthStatusMap }>;
  strictPort?: boolean;
  bindRetryAttempts?: number;
  bindRetryDelayMs?: number;
}

export class HeadlessAdminServer {
  private readonly deps: HeadlessAdminServerDeps;
  private readonly expectedTokenDigest: Buffer;
  private httpServer: http.Server | null = null;
  private openSockets = new Set<import('node:net').Socket>();
  private actualPort: number | null = null;
  private serverGen = 0;
  private sessions = new Map<string, { createdAt: number; expiresAt: number; ip: string }>();
  private rateBuckets = new Map<string, RateBucket>();
  private cachedAllowlist: { sig: string; paths: Set<string> } | null = null;

  constructor(deps: HeadlessAdminServerDeps) {
    if (typeof deps.adminToken !== 'string' || deps.adminToken.trim().length < ADMIN_MIN_TOKEN_LENGTH) {
      throw new Error(`YOUROWN_LIVE_ADMIN_TOKEN 长度必须至少为 ${ADMIN_MIN_TOKEN_LENGTH} 位`);
    }
    this.deps = deps;
    this.expectedTokenDigest = sha256Buf(deps.adminToken);
  }

  public getOrigin(): string | null {
    if (!this.httpServer || !this.actualPort) return null;
    return `http://${this.deps.bindAddress}:${this.actualPort}`;
  }

  public getActualPort(): number | null {
    return this.actualPort;
  }

  public isListening(): boolean {
    return Boolean(this.httpServer && this.actualPort);
  }

  public async start(): Promise<void> {
    if (this.httpServer) return;
    const gen = ++this.serverGen;
    const maxAttempts = Math.max(1, this.deps.bindRetryAttempts ?? 1);
    const retryDelayMs = Math.max(0, this.deps.bindRetryDelayMs ?? 1500);

    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (gen !== this.serverGen) return;
      const server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res).catch(() => {
          if (!res.headersSent) {
            this.sendJson(res, 500, { ok: false, error: '管理服务内部错误' });
          } else {
            res.destroy();
          }
        });
      });
      server.on('connection', (socket) => {
        this.openSockets.add(socket);
        socket.on('close', () => this.openSockets.delete(socket));
      });

      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            server.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            server.removeListener('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(this.deps.port, this.deps.bindAddress);
        });

        if (gen !== this.serverGen) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          return;
        }
        const addr = server.address();
        this.actualPort = addr && typeof addr === 'object' ? addr.port : this.deps.port;
        this.httpServer = server;
        recordDiagnostic('info', 'cast', `无头管理后台已启动：http://${this.deps.bindAddress}:${this.actualPort}/admin`);
        return;
      } catch (err) {
        lastErr = err;
        try {
          server.close();
        } catch {
          // Ignore
        }
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EADDRINUSE' || attempt >= maxAttempts) {
          break;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, retryDelayMs);
          timer.unref?.();
        });
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('无法启动无头管理后台');
  }

  public async shutdown(): Promise<void> {
    this.serverGen++;
    this.sessions.clear();
    const srv = this.httpServer;
    this.httpServer = null;
    this.actualPort = null;
    for (const sock of Array.from(this.openSockets)) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    this.openSockets.clear();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private isValidHostHeader(req: http.IncomingMessage): boolean {
    if (!this.actualPort) return false;
    const host = (req.headers.host || '').trim().toLowerCase();
    return host === `${this.deps.bindAddress.toLowerCase()}:${this.actualPort}`;
  }

  private isValidOriginHeader(req: http.IncomingMessage, required: boolean): boolean {
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (!rawOrigin) return !required;
    const expected = this.getOrigin();
    if (!expected) return false;
    return rawOrigin.toLowerCase() === expected.toLowerCase();
  }

  private pruneRateBuckets(now: number, makeRoomForNew: boolean): void {
    for (const [ip, bucket] of Array.from(this.rateBuckets.entries())) {
      const windowExpired = now - bucket.windowStart > RATE_WINDOW_MS;
      const lockExpired = bucket.lockedUntil <= now;
      if (windowExpired && lockExpired) {
        this.rateBuckets.delete(ip);
      }
    }
    if (!makeRoomForNew) return;
    // Prefer evicting unlocked entries before locked entries so active lockouts persist (A-17).
    while (this.rateBuckets.size >= MAX_RATE_LIMIT_IPS) {
      let candidateIp: string | undefined;
      for (const [ip, bucket] of this.rateBuckets.entries()) {
        if (bucket.lockedUntil <= now) {
          candidateIp = ip;
          break;
        }
      }
      if (!candidateIp) {
        candidateIp = this.rateBuckets.keys().next().value;
      }
      if (!candidateIp) break;
      this.rateBuckets.delete(candidateIp);
    }
  }

  private checkRateLimit(ip: string, now = Date.now()): { blocked: boolean; retryAfterSec: number } {
    const bucket = this.rateBuckets.get(ip);
    if (!bucket) return { blocked: false, retryAfterSec: 0 };
    if (bucket.lockedUntil > now) {
      return { blocked: true, retryAfterSec: Math.ceil((bucket.lockedUntil - now) / 1000) };
    }
    if (now - bucket.windowStart > RATE_WINDOW_MS) {
      this.rateBuckets.delete(ip);
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  private recordLoginFailure(ip: string, now = Date.now()): { locked: boolean; retryAfterSec: number } {
    let bucket = this.rateBuckets.get(ip);
    if (!bucket) {
      this.pruneRateBuckets(now, true);
      bucket = { failures: 0, windowStart: now, lockedUntil: 0, lastSeenAt: now };
      this.rateBuckets.set(ip, bucket);
    } else if (now - bucket.windowStart > RATE_WINDOW_MS) {
      bucket.failures = 0;
      bucket.windowStart = now;
      bucket.lockedUntil = 0;
    }
    bucket.failures++;
    bucket.lastSeenAt = now;
    if (bucket.failures >= RATE_MAX_FAILURES) {
      bucket.lockedUntil = now + RATE_LOCK_MS;
      return { locked: true, retryAfterSec: Math.ceil(RATE_LOCK_MS / 1000) };
    }
    return { locked: false, retryAfterSec: 0 };
  }

  private pruneSessions(now = Date.now()): void {
    for (const [hash, s] of Array.from(this.sessions.entries())) {
      if (s.expiresAt <= now) this.sessions.delete(hash);
    }
  }

  private isAuthenticated(req: http.IncomingMessage): boolean {
    this.pruneSessions();
    const raw = parseCookies(req.headers.cookie)[ADMIN_COOKIE_NAME];
    if (!raw || raw.length > 256) return false;
    const entry = this.sessions.get(sha256Hex(raw));
    return Boolean(entry && entry.expiresAt > Date.now());
  }

  private sendEarlyRejectJson(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    payload: unknown
  ): void {
    // RFC 7230 §6.6 graceful early-rejection tear-down:
    // Flush the full response headers (with explicit Content-Length + Connection: close) and JSON
    // body via `res.write()`, then briefly drain in-flight request bytes (bounded by 100ms / 256 KiB)
    // before calling `res.end()`. Calling `res.end()` immediately with `Connection: close` makes
    // Node's http server trigger `socket.destroySoon()` while client upload bytes are still in
    // the kernel receive buffer, causing TCP RST that discards the 401/413 response on the client.
    const body = Buffer.from(JSON.stringify(payload), 'utf-8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    res.write(body);
    const sock = req.socket;
    let done = false;
    let drainedBytes = 0;
    let forceDestroyTimer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(graceTimer);
      req.removeListener('data', onDrainChunk);
      req.removeListener('end', finish);
      sock?.removeListener('end', finish);
      sock?.removeListener('close', onSockClose);
      if (!res.writableEnded) res.end();
      if (sock && !sock.destroyed) {
        forceDestroyTimer = setTimeout(() => {
          if (!sock.destroyed) sock.destroy();
        }, 150);
        forceDestroyTimer.unref?.();
      }
    };
    const onSockClose = () => {
      clearTimeout(forceDestroyTimer);
      finish();
    };
    const onDrainChunk = (chunk: Buffer | string) => {
      drainedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      if (drainedBytes >= 256 * 1024) finish();
    };
    const graceTimer = setTimeout(finish, 100);
    graceTimer.unref?.();
    req.on('data', onDrainChunk);
    req.once('end', finish);
    sock?.once('end', finish);
    sock?.once('close', onSockClose);
    req.resume();
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {}
  ): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf-8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      ...extraHeaders,
    });
    res.end(body);
  }

  private readJsonBody(
    req: http.IncomingMessage,
    maxBytes: number,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new BodyTimeoutError('请求体读取超时'));
      }, timeoutMs);
      timer.unref?.();

      const finish = (err?: Error, value?: Record<string, unknown>) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(value!);
      };

      const contentLengthHeader = Number(req.headers['content-length']);
      if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
        finish(new PayloadTooLargeError(`请求体超过上限 (${Math.round(maxBytes / 1024)} KiB)`));
        req.resume();
        return;
      }

      req.on('data', (chunk: Buffer | string) => {
        if (done) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          finish(new PayloadTooLargeError(`请求体超过上限 (${Math.round(maxBytes / 1024)} KiB)`));
          req.resume();
          return;
        }
        chunks.push(buf);
      });
      req.on('end', () => {
        if (done) return;
        try {
          const text = Buffer.concat(chunks).toString('utf-8').trim();
          if (!text) return finish(undefined, {});
          const parsed = JSON.parse(text) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return finish(new Error('Invalid JSON object'));
          }
          finish(undefined, parsed as Record<string, unknown>);
        } catch (err) {
          finish(err instanceof Error ? err : new Error('Malformed JSON'));
        }
      });
      req.on('error', (err) => finish(err));
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    if (!this.isValidHostHeader(req)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Misdirected Request');
      return;
    }

    const rawPath = (req.url ?? '/').split('?')[0];
    if (!rawPath.startsWith('/') || rawPath.startsWith('//') || /\\|%(?:2e|2f|5c|25)|(?:^|\/)\.\.(?:\/|$)/i.test(rawPath)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    let urlObj: URL;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const pathname = urlObj.pathname;

    // Reject cross-origin requests on GET too when an Origin header is supplied.
    if (!this.isValidOriginHeader(req, req.method === 'POST')) {
      this.sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin request' });
      return;
    }

    if (pathname.startsWith('/admin/api/')) {
      await this.handleApi(req, res, pathname);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (pathname === '/' || pathname === '/admin/') {
      res.writeHead(302, { Location: '/admin' });
      res.end();
      return;
    }

    await this.serveStatic(req, res, pathname);
  }

  private async handleApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ): Promise<void> {
    if (pathname === '/admin/api/session' && req.method === 'GET') {
      this.sendJson(res, 200, { ok: true, authenticated: this.isAuthenticated(req) });
      return;
    }

    if (pathname === '/admin/api/login' && req.method === 'POST') {
      const ip = normalizeIp(req.socket.remoteAddress);
      const limit = this.checkRateLimit(ip);
      if (limit.blocked) {
        this.sendJson(res, 429, {
          ok: false,
          error: `登录失败次数过多，请在 ${limit.retryAfterSec} 秒后重试`,
        }, { 'Retry-After': String(limit.retryAfterSec) });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await this.readJsonBody(req, MAX_JSON_BODY_BYTES, 8_000);
      } catch (err) {
        const status = err instanceof PayloadTooLargeError ? 413 : 400;
        this.sendJson(res, status, { ok: false, error: '请求格式无效' });
        return;
      }

      // Re-check lockout AFTER awaiting body read so concurrent logins cannot bypass lockout (A-17).
      const postBodyLimit = this.checkRateLimit(ip);
      if (postBodyLimit.blocked) {
        this.sendJson(res, 429, {
          ok: false,
          error: `登录失败次数过多，请在 ${postBodyLimit.retryAfterSec} 秒后重试`,
        }, { 'Retry-After': String(postBodyLimit.retryAfterSec) });
        return;
      }

      const candidate = typeof body.token === 'string' ? body.token : '';
      if (!constantTimeTokenEquals(candidate, this.expectedTokenDigest)) {
        const nextLimit = this.recordLoginFailure(ip);
        if (nextLimit.locked) {
          this.sendJson(res, 429, {
            ok: false,
            error: `登录失败次数过多，请在 ${nextLimit.retryAfterSec} 秒后重试`,
          }, { 'Retry-After': String(nextLimit.retryAfterSec) });
          return;
        }
        this.sendJson(res, 401, { ok: false, error: '管理口令无效' });
        return;
      }

      this.rateBuckets.delete(ip);
      this.pruneSessions();
      while (this.sessions.size >= MAX_ADMIN_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (!oldest) break;
        this.sessions.delete(oldest);
      }
      const rawSession = crypto.randomBytes(32).toString('base64url');
      const now = Date.now();
      this.sessions.set(sha256Hex(rawSession), {
        createdAt: now,
        expiresAt: now + ADMIN_SESSION_TTL_MS,
        ip,
      });
      this.sendJson(res, 200, { ok: true, authenticated: true }, {
        // Strict Path=/admin prevents cookies from ever being sent to 19527 /cast, /tv, /pad, /remote (F-01).
        'Set-Cookie': `${ADMIN_COOKIE_NAME}=${rawSession}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}`,
      });
      return;
    }

    if (pathname === '/admin/api/logout' && req.method === 'POST') {
      const raw = parseCookies(req.headers.cookie)[ADMIN_COOKIE_NAME];
      if (raw) this.sessions.delete(sha256Hex(raw));
      this.sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0`,
      });
      return;
    }

    // All remaining admin routes strictly require authentication BEFORE reading request body (F-12).
    if (!this.isAuthenticated(req)) {
      if (pathname === '/admin/api/cookies/import') {
        this.sendEarlyRejectJson(req, res, 401, { ok: false, error: '请先登录管理后台' });
      } else {
        this.sendJson(res, 401, { ok: false, error: '请先登录管理后台' });
      }
      return;
    }

    if (pathname === '/admin/api/status' && req.method === 'GET') {
      const cast = this.deps.getCastStatus();
      const auth = await this.deps.getAuthStatus();
      const state = this.deps.getPersistedState();
      const channels = state.channels.filter((c) => isLivePlatform(c.platform)).map((c) => ({
        id: c.id,
        platform: c.platform,
        roomId: c.roomId,
        name: c.name,
        group: c.group,
      }));
      const panes = state.settings.panes.map((p) => ({
        slotIndex: p.slotIndex,
        title: p.title,
        platform: p.platform,
        channelId: p.channelId,
      }));
      const qr = {
        tv: cast.tvUrl ? renderQrSvg(cast.tvUrl) : null,
        pad: cast.padPairingUrl ? renderQrSvg(cast.padPairingUrl) : null,
        remote: cast.remotePairingUrl ? renderQrSvg(cast.remotePairingUrl) : null,
      };
      const authSummary = PLATFORM_LIST.map((p) => ({
        platform: p.id,
        name: p.name,
        loggedIn: Boolean(auth[p.id]?.loggedIn),
        accountHint: auth[p.id]?.accountHint,
        danmakuReady: Boolean(auth[p.id]?.danmakuAuth?.ready),
        scopeNote: PLATFORM_COOKIE_SCOPE_NOTES[p.id],
      }));
      this.sendJson(res, 200, {
        ok: true,
        serverInstanceId: this.deps.getServerInstanceId(),
        cast,
        qr,
        channels,
        panes,
        authSummary,
      });
      return;
    }

    if (req.method !== 'POST') {
      this.sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }

    // Separate 2 MiB limit strictly for cookie bundle import (F-12).
    if (pathname === '/admin/api/cookies/import') {
      const generation = this.serverGen;
      let body: Record<string, unknown>;
      try {
        body = await this.readJsonBody(req, MAX_COOKIE_BUNDLE_BYTES, COOKIE_IMPORT_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          this.sendEarlyRejectJson(req, res, 413, { ok: false, error: 'Cookie 导入包超出 2 MiB 上限' });
          return;
        }
        if (err instanceof BodyTimeoutError) {
          this.sendJson(res, 408, { ok: false, error: '读取 Cookie 导入包超时' }, { Connection: 'close' });
          return;
        }
        this.sendJson(res, 400, { ok: false, error: 'Cookie 导入 JSON 格式无效' });
        return;
      }

      if (generation !== this.serverGen || !this.isAuthenticated(req)) {
        this.sendJson(res, 401, { ok: false, error: '管理会话已失效，请重新登录' });
        return;
      }
      // Distinguish omitted platforms from explicit invalid/empty selection (A-25).
      let allowedPlatforms: PlatformId[] | undefined;
      if (body.platforms !== undefined) {
        if (!Array.isArray(body.platforms) || body.platforms.length === 0 ||
            body.platforms.some((p) => typeof p !== 'string' || !isLivePlatform(p as PlatformId))) {
          this.sendJson(res, 400, { ok: false, error: '无效的平台筛选参数' });
          return;
        }
        allowedPlatforms = body.platforms as PlatformId[];
      }
      const bundle = body.bundle !== undefined ? body.bundle : body;
      try {
        const summary = await this.deps.importCookies(bundle, allowedPlatforms);
        this.sendJson(res, summary.ok ? 200 : 400, summary);
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? sanitizeCookieErrorMessage(err.message) : 'Cookie 导入失败',
        });
      }
      return;
    }

    const generation = this.serverGen;
    let body: Record<string, unknown>;
    try {
      body = await this.readJsonBody(req, MAX_JSON_BODY_BYTES, 8_000);
    } catch (err) {
      this.sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, { ok: false, error: '请求体无效' });
      return;
    }
    // Re-verify session & server generation for ALL state-changing POST endpoints after body read (A-18).
    if (generation !== this.serverGen || !this.isAuthenticated(req)) {
      this.sendJson(res, 401, { ok: false, error: '管理会话已失效，请重新登录' });
      return;
    }

    if (pathname === '/admin/api/qr/refresh') {
      const role = body.role === 'pad' || body.role === 'remote' ? body.role : null;
      if (!role) return this.sendJson(res, 400, { ok: false, error: '无效的角色' });
      const cast = this.deps.refreshQr(role);
      const url = role === 'pad' ? cast.padPairingUrl : cast.remotePairingUrl;
      this.sendJson(res, 200, {
        ok: true,
        role,
        pairingUrl: url,
        qrSvg: url ? renderQrSvg(url) : null,
      });
      return;
    }

    if (pathname === '/admin/api/pairing/respond') {
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      if (!requestId || typeof body.approve !== 'boolean') {
        return this.sendJson(res, 400, { ok: false, error: '无效的配对审批参数' });
      }
      const cast = this.deps.respondPairing(requestId, body.approve);
      this.sendJson(res, 200, { ok: true, cast });
      return;
    }

    if (pathname === '/admin/api/devices/revoke') {
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
      if (!deviceId) return this.sendJson(res, 400, { ok: false, error: '缺少设备 ID' });
      const result = await this.deps.revokeDevice(deviceId);
      this.sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    if (pathname === '/admin/api/tv/command') {
      const type = body.type;
      const state = this.deps.getPersistedState();
      const paneCount = Array.isArray(state.settings?.panes) ? Math.max(1, state.settings.panes.length) : 1;
      let cmd: CastRemoteControlCommand | null = null;
      if (type === 'select-slot' && typeof body.slotIndex === 'number' && Number.isInteger(body.slotIndex) &&
          body.slotIndex >= 0 && body.slotIndex < paneCount) {
        cmd = { type: 'select-slot', slotIndex: body.slotIndex };
      } else if (type === 'select-channel' && typeof body.channelId === 'string' && body.channelId.trim()) {
        // Reject explicit invalid slotIndex instead of silently falling back to slot 0 (A-32).
        let targetSlot = this.deps.getCastStatus().targetSlotIndex;
        if (body.slotIndex !== undefined) {
          if (typeof body.slotIndex !== 'number' || !Number.isInteger(body.slotIndex) ||
              body.slotIndex < 0 || body.slotIndex >= paneCount) {
            return this.sendJson(res, 400, { ok: false, error: '无效的槽位编号' });
          }
          targetSlot = body.slotIndex;
        }
        cmd = {
          type: 'select-channel',
          channelId: body.channelId.trim(),
          slotIndex: targetSlot,
        };
      } else if (
        type === 'update-danmaku-prefs' &&
        typeof body.danmakuScale === 'number' &&
        Number.isFinite(body.danmakuScale) &&
        body.danmakuScale >= 0.8 &&
        body.danmakuScale <= 2.4
      ) {
        cmd = { type: 'update-danmaku-prefs', danmakuScale: Math.round(body.danmakuScale * 100) / 100 };
      }
      if (!cmd) return this.sendJson(res, 400, { ok: false, error: '不支持或无效的管理指令' });
      const outcome = await this.deps.applyTvCommand(cmd);
      this.sendJson(res, outcome.ok && outcome.persisted ? 200 : outcome.ok ? 500 : 409, outcome);
      return;
    }

    if (pathname === '/admin/api/cookies/clear') {
      const platform =
        body.platform === undefined
          ? undefined
          : typeof body.platform === 'string' && isLivePlatform(body.platform as PlatformId)
            ? (body.platform as PlatformId)
            : null;
      if (platform === null) return this.sendJson(res, 400, { ok: false, error: '无效的平台' });
      const resClear = await this.deps.clearCookies(platform);
      this.sendJson(res, 200, { ok: true, removedCount: resClear.removedCount });
      return;
    }

    this.sendJson(res, 404, { ok: false, error: 'Unknown admin endpoint' });
  }

  private getAllowedStaticPaths(distRoot: string): Set<string> {
    const htmlFile = path.join(distRoot, 'admin.html');
    const sig = `${distRoot}|${existsSync(htmlFile) ? statSync(htmlFile).mtimeMs : 0}`;
    if (this.cachedAllowlist?.sig === sig) return this.cachedAllowlist.paths;

    const allowed = new Set<string>(['/admin.html', '/icon.png']);
    const queue: string[] = [];
    const enqueue = (asset: string) => {
      const clean = asset.replace(/^\/+/, '');
      const rel = `/assets/${clean}`;
      if (!allowed.has(rel)) {
        allowed.add(rel);
        if (clean.endsWith('.js') || clean.endsWith('.mjs') || clean.endsWith('.css')) {
          queue.push(path.join(distRoot, 'assets', clean));
        }
      }
    };
    if (existsSync(htmlFile)) {
      const html = readFileSync(htmlFile, 'utf-8');
      const re = /(?:\.\/|\/)assets\/([A-Za-z0-9._-]+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) !== null) enqueue(m[1]);
    }
    while (queue.length > 0) {
      const fp = queue.pop()!;
      if (!existsSync(fp)) continue;
      const src = readFileSync(fp, 'utf-8');
      const re =
        /(?:["'(])(?:\.\/|\/assets\/)([A-Za-z0-9._-]+\.(?:js|mjs|css|png|svg|jpg|jpeg|gif|ico|woff|woff2))(?:["')])/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) enqueue(m[1]);
    }
    this.cachedAllowlist = { sig, paths: allowed };
    return allowed;
  }

  private async serveStatic(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ): Promise<void> {
    const mappedRel = pathname === '/admin' ? '/admin.html' : pathname;
    const distRoot = path.resolve(this.deps.distDir);
    const allowed = this.getAllowedStaticPaths(distRoot);
    const candidate = path.resolve(distRoot, `.${mappedRel}`);
    if (
      !candidate.startsWith(`${distRoot}${path.sep}`) ||
      !allowed.has(mappedRel) ||
      !existsSync(candidate)
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    // Verify realpath containment to block symlink escape outside distDir (A-34).
    let realDistRoot: string;
    let realCandidate: string;
    try {
      [realDistRoot, realCandidate] = await Promise.all([
        fs.realpath(distRoot),
        fs.realpath(candidate),
      ]);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    if (!realCandidate.startsWith(`${realDistRoot}${path.sep}`)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const buf = await fs.readFile(realCandidate);
    const ext = path.extname(candidate).toLowerCase();
    const isHtml = ext === '.html';
    const headers: Record<string, string> = {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'Content-Length': String(buf.byteLength),
      'Cache-Control': isHtml ? 'no-store' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    };
    if (isHtml) {
      headers['Content-Security-Policy'] =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none';";
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
  }
}

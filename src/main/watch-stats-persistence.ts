import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createEmptyWatchStatsStore,
  mergeWatchStatsStores,
  sanitizeWatchStatsStore,
} from '../shared/watch-stats';
import type {
  WatchStatsLoadResult,
  WatchStatsSaveOptions,
  WatchStatsSaveResult,
  WatchStatsStore,
} from '../shared/types';

export interface WatchStatsFsLike {
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  writeFile: (filePath: string, data: string, encoding: BufferEncoding) => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  mkdir: (dirPath: string, options?: { recursive?: boolean }) => Promise<string | undefined>;
  copyFile: (src: string, dest: string) => Promise<void>;
}

export interface WatchStatsPersistenceConfig {
  getFilePath: () => string;
  fsImpl?: WatchStatsFsLike;
  onDiagnostic?: (level: 'info' | 'warn' | 'error', message: string) => void;
  retryDelaysMs?: number[];
}

function isEnoentError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT'
  );
}

function sleepMs(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export class WatchStatsDiskPersistence {
  private readonly getFilePath: () => string;
  private readonly fsImpl: WatchStatsFsLike;
  private readonly onDiagnostic?: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly retryDelaysMs: number[];
  private cachedStore: WatchStatsStore | null = null;
  private readBlockedError: string | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private tmpSeq = 0;

  constructor(config: WatchStatsPersistenceConfig) {
    this.getFilePath = config.getFilePath;
    this.fsImpl = config.fsImpl ?? fs;
    this.onDiagnostic = config.onDiagnostic;
    this.retryDelaysMs = config.retryDelaysMs ?? [35, 95];
  }

  private async tryReadDiskStore(): Promise<
    | { status: 'ok'; store: WatchStatsStore }
    | { status: 'enoent'; store: WatchStatsStore }
    | { status: 'error'; error: string }
  > {
    const filePath = this.getFilePath();
    let lastErr: unknown = null;
    const attempts = 1 + this.retryDelaysMs.length;

    for (let i = 0; i < attempts; i++) {
      try {
        const raw = await this.fsImpl.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('统计文件根节点不是有效 JSON 对象');
        }
        return { status: 'ok', store: sanitizeWatchStatsStore(parsed) };
      } catch (err) {
        if (isEnoentError(err)) {
          return { status: 'enoent', store: createEmptyWatchStatsStore() };
        }
        lastErr = err;
        // SyntaxError from corrupt JSON won't heal via immediate retry
        if (err instanceof SyntaxError) {
          break;
        }
        if (i < this.retryDelaysMs.length) {
          await sleepMs(this.retryDelaysMs[i]);
        }
      }
    }

    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    return { status: 'error', error: msg };
  }

  async load(): Promise<WatchStatsLoadResult> {
    if (this.cachedStore && !this.readBlockedError) {
      return { store: this.cachedStore };
    }

    const res = await this.tryReadDiskStore();
    if (res.status === 'ok' || res.status === 'enoent') {
      this.cachedStore = res.store;
      this.readBlockedError = null;
      return { store: res.store };
    }

    // Do NOT cache empty fallback as authoritative state when an existing file failed to read/parse!
    this.readBlockedError = res.error;
    this.onDiagnostic?.(
      'error',
      `读取观看统计文件失败（已进入保护模式防止覆盖历史数据）：${res.error}`
    );
    return {
      store: createEmptyWatchStatsStore(),
      readError: res.error,
    };
  }

  save(
    incoming: WatchStatsStore,
    options?: WatchStatsSaveOptions
  ): Promise<WatchStatsSaveResult> {
    const forceReplace = Boolean(options?.forceReplace);
    const sanitizedIncoming = sanitizeWatchStatsStore(incoming);

    const runSave = async (): Promise<WatchStatsSaveResult> => {
      const filePath = this.getFilePath();
      let storeToWrite = sanitizedIncoming;
      let recoveredStore: WatchStatsStore | undefined;

      if (this.readBlockedError !== null) {
        if (forceReplace) {
          // User explicitly confirmed Clear or Import: back up unreadable file before replacing
          try {
            const bakPath = `${filePath}.corrupt-${Date.now()}.bak`;
            await this.fsImpl.copyFile(filePath, bakPath);
            this.onDiagnostic?.('warn', `已备份不可读的旧统计文件至 ${path.basename(bakPath)}`);
          } catch (err) {
            if (!isEnoentError(err)) {
              // Proceed only if backup wasn't blocked, or log warning
              this.onDiagnostic?.(
                'warn',
                `备份旧统计文件失败：${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
          this.readBlockedError = null;
        } else {
          // Attempt recovery read before permitting any write!
          const retry = await this.tryReadDiskStore();
          if (retry.status === 'error') {
            return {
              ok: false,
              error: `历史统计文件暂不可读（${retry.error}），已跳过写盘以保护原有历史数据`,
            };
          }
          // Transient lock healed: merge current session overlay onto recovered disk history!
          storeToWrite =
            retry.status === 'ok'
              ? mergeWatchStatsStores(retry.store, sanitizedIncoming)
              : sanitizedIncoming;
          recoveredStore = storeToWrite;
          this.readBlockedError = null;
          this.onDiagnostic?.('info', '观看统计文件读取已恢复，已无损合并本次会话时长');
        }
      }

      const serialized = JSON.stringify(storeToWrite, null, 2);
      this.tmpSeq += 1;
      const tmpPath = `${filePath}.${process.pid}.${this.tmpSeq}.tmp`;

      try {
        await this.fsImpl.mkdir(path.dirname(filePath), { recursive: true });
        await this.fsImpl.writeFile(tmpPath, serialized, 'utf-8');
        await this.fsImpl.rename(tmpPath, filePath);
        this.cachedStore = storeToWrite;
        return recoveredStore ? { ok: true, recoveredStore } : { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onDiagnostic?.('error', `保存观看统计失败：${msg}`);
        return { ok: false, error: msg };
      }
    };

    const resultPromise = this.writeQueue.catch(() => {}).then(runSave);
    this.writeQueue = resultPromise.then(
      () => {},
      () => {}
    );
    return resultPromise;
  }

  waitForIdle(): Promise<void> {
    return this.writeQueue.catch(() => {});
  }
}

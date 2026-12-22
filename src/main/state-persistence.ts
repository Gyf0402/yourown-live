import fs from 'node:fs/promises';
import path from 'node:path';
import { BASE_PANE_SLOTS } from '../shared/stage-layout';
import type { AppSettings, MiniWindowBounds, PersistedState, WindowBounds } from '../shared/types';

export function isExtendedLayoutSettings(
  settings: Partial<AppSettings> | undefined | null
): boolean {
  if (!settings || !Array.isArray(settings.panes)) return false;
  if (settings.panes.length > BASE_PANE_SLOTS) return true;
  if (settings.layout === 'custom') return true;
  const dockOrder = Array.isArray(settings.stageDockOrder) ? settings.stageDockOrder : [];
  if (dockOrder.length > 3) return true;
  if (dockOrder.length > 0) {
    const denseCount = 1 + dockOrder.length;
    if (dockOrder.some((slot) => typeof slot === 'number' && slot >= denseCount)) return true;
    const mainSlot = typeof settings.stageMainSlotIndex === 'number' ? settings.stageMainSlotIndex : 0;
    if (mainSlot >= denseCount) return true;
  }
  return false;
}

export interface StatePersistenceOptions {
  getFilePath: () => string;
  getLatestState: () => PersistedState | null;
  getWindowBounds: () => WindowBounds | undefined;
  getMiniWindowBounds?: () => MiniWindowBounds | undefined;
  beforeOverwrite?: (filePath: string, snapshot: PersistedState) => Promise<void>;
  onStatusChanged?: (failed: boolean, error?: unknown) => void;
  onReadOnlyRecoveryChanged?: (readOnly: boolean, error?: unknown) => void;
  readFile?: (filePath: string) => Promise<string>;
  retryDelayMs?: number;
  files?: Pick<typeof fs, 'mkdir' | 'writeFile' | 'rename'>;
}

export function createPreExtendedLayoutBackupHook(
  fileOps: Pick<typeof fs, 'access' | 'readFile' | 'writeFile' | 'rename'> = fs,
  options?: { maxTransientFailures?: number }
): (filePath: string, snapshot: PersistedState) => Promise<void> {
  const maxTransientFailures = options?.maxTransientFailures ?? 2;
  let checked = false;
  let transientFailures = 0;

  return async (stateFile: string, snapshot: PersistedState): Promise<void> => {
    if (checked) return;
    if (!isExtendedLayoutSettings(snapshot.settings)) return;

    const backupFile = path.join(path.dirname(stateFile), 'livehub-state.pre-extended-layout.bak.json');
    try {
      await fileOps.access(backupFile);
      checked = true;
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        transientFailures += 1;
        if (transientFailures <= maxTransientFailures) {
          throw err;
        }
        // Never overwrite an unverified backup file when `access` fails with non-ENOENT.
        return;
      }
      // Confirmed ENOENT: backup does not exist yet.
    }

    let existingRaw: string;
    try {
      existingRaw = await fileOps.readFile(stateFile, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        // First save with no existing state file: allow write, keep `checked = false`.
        return;
      }
      transientFailures += 1;
      if (transientFailures <= maxTransientFailures) {
        // Let StatePersistence retry before overwriting the original 4-slot file.
        throw err;
      }
      // Persistent I/O failure: do not permanently block authoritative state saves.
      return;
    }

    let existing: Partial<PersistedState> | null = null;
    try {
      existing = JSON.parse(existingRaw) as Partial<PersistedState> | null;
    } catch {
      // Corrupt on-disk JSON cannot be backed up as a legacy 4-slot state.
      checked = true;
      return;
    }

    const onDiskIsLegacy4Slot = Boolean(
      existing?.settings &&
      Array.isArray(existing.settings.panes) &&
      existing.settings.panes.length === BASE_PANE_SLOTS &&
      !isExtendedLayoutSettings(existing.settings)
    );
    if (!onDiskIsLegacy4Slot) {
      checked = true;
      return;
    }

    try {
      const backupTmp = `${backupFile}.tmp`;
      await fileOps.writeFile(backupTmp, existingRaw, 'utf-8');
      await fileOps.rename(backupTmp, backupFile);
      checked = true;
    } catch (err) {
      transientFailures += 1;
      if (transientFailures <= maxTransientFailures) {
        throw err;
      }
    }
  };
}

export class StatePersistence {
  private queue: Promise<boolean> = Promise.resolve(true);
  private failed = false;
  private readOnlyRecovery = false;
  private retriesPaused = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private flushedState: PersistedState | null = null;
  private flushedBounds: WindowBounds | undefined;
  private flushedMiniBounds: MiniWindowBounds | undefined;

  constructor(private readonly options: StatePersistenceOptions) {}

  get hasFailed(): boolean {
    return this.failed;
  }

  get isReadOnlyRecovery(): boolean {
    return this.readOnlyRecovery;
  }

  async readInitialState<T>(decode: (raw: string) => T, createDefault: () => T): Promise<T | null> {
    let decoded: T;
    try {
      const filePath = this.options.getFilePath();
      let raw: string;
      try {
        raw = await (this.options.readFile?.(filePath) ?? fs.readFile(filePath, 'utf-8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' && !this.readOnlyRecovery) {
          return createDefault();
        }
        throw error;
      }
      decoded = decode(raw);
    } catch (error) {
      this.setReadOnlyRecovery(true, error);
      return null;
    }
    this.setReadOnlyRecovery(false);
    return decoded;
  }

  waitForIdle(): Promise<boolean> {
    return this.readOnlyRecovery ? Promise.resolve(false) : this.queue;
  }

  pauseRetries(): void {
    this.retriesPaused = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  saveLatest(): Promise<boolean> {
    if (this.readOnlyRecovery) return Promise.resolve(false);
    this.queue = this.queue.then(() => this.writeLatest());
    return this.queue;
  }

  async flushForQuit(timeoutMs: number): Promise<'saved' | 'failed' | 'timeout' | 'read-only'> {
    if (this.readOnlyRecovery) return 'read-only';
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve('timeout');
      }, timeoutMs);
    });
    try {
      while (!expired) {
        const result = await Promise.race([this.saveLatest(), deadline]);
        if (this.readOnlyRecovery) return 'read-only';
        if (result === 'timeout') return result;
        if (!result || this.failed) return 'failed';
        if (this.flushedState === this.options.getLatestState() &&
            this.flushedBounds === this.options.getWindowBounds() &&
            this.flushedMiniBounds === this.options.getMiniWindowBounds?.()) return 'saved';
      }
      return 'timeout';
    } finally {
      clearTimeout(timer);
    }
  }

  private async writeLatest(): Promise<boolean> {
    if (this.readOnlyRecovery) return false;
    try {
      const state = this.options.getLatestState();
      const bounds = this.options.getWindowBounds();
      const miniBounds = this.options.getMiniWindowBounds?.();
      if (
        !state ||
        (state === this.flushedState &&
          bounds === this.flushedBounds &&
          miniBounds === this.flushedMiniBounds)
      ) {
        return !this.failed;
      }

      const files = this.options.files ?? fs;
      const filePath = this.options.getFilePath();
      const tmpPath = `${filePath}.tmp`;
      const snapshot = {
        ...state,
        settings: {
          ...state.settings,
          ...(bounds ? { windowBounds: bounds } : {}),
          ...(miniBounds ? { miniWindowBounds: miniBounds } : {}),
        },
      };
      await files.mkdir(path.dirname(filePath), { recursive: true });
      await files.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf-8');
      if (this.readOnlyRecovery) return false;
      if (this.options.beforeOverwrite) {
        await this.options.beforeOverwrite(filePath, snapshot);
      }
      if (this.readOnlyRecovery) return false;
      await files.rename(tmpPath, filePath);
      this.flushedState = state;
      this.flushedBounds = bounds;
      this.flushedMiniBounds = miniBounds;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.updateFailure(false);
      return true;
    } catch (error) {
      this.updateFailure(true, error);
      if (!this.readOnlyRecovery && !this.retriesPaused && !this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          void this.saveLatest();
        }, this.options.retryDelayMs ?? 1000);
      }
      return false;
    }
  }

  private setReadOnlyRecovery(readOnly: boolean, error?: unknown): void {
    if (readOnly === this.readOnlyRecovery) return;
    this.readOnlyRecovery = readOnly;
    if (readOnly) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    try {
      this.options.onReadOnlyRecoveryChanged?.(readOnly, error);
    } catch {
      // 读取保护独立于界面通知。
    }
  }

  private updateFailure(failed: boolean, error?: unknown): void {
    if (failed === this.failed) return;
    this.failed = failed;
    try {
      this.options.onStatusChanged?.(failed, error);
    } catch {
      // 状态通知失败不影响后续写盘和重试。
    }
  }
}

export async function finishStateSaveForQuit<Window>(
  persistence: Pick<StatePersistence, 'flushForQuit'>,
  getParent: () => Window | undefined,
  retry: (reason: 'timeout' | 'failed', parent: Window | undefined) => Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  for (;;) {
    const result = await persistence.flushForQuit(timeoutMs);
    if ((result === 'saved' || result === 'read-only') || !await retry(result, getParent())) return;
  }
}

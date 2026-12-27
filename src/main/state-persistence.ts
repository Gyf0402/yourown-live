import fs from 'node:fs/promises';
import path from 'node:path';
import { getMaxCustomLayoutSlot, sanitizeCustomLayout } from '../shared/custom-layout';
import {
  BASE_PANE_SLOTS,
  LEGACY_EXTENDED_PANE_SLOTS,
  MAX_DESKTOP_PANE_SLOTS,
} from '../shared/pane-limits';
import type { AppSettings, MiniWindowBounds, PersistedState, WindowBounds } from '../shared/types';

export const PRE_EXTENDED_LAYOUT_BACKUP_NAME = 'livehub-state.pre-extended-layout.bak.json';
export const PRE_MULTISCREEN_BACKUP_NAME = 'livehub-state.pre-multiscreen.bak.json';

const VALID_CHANNEL_PLATFORMS = new Set(['huya', 'douyu', 'bilibili', 'douyin', 'xiaohongshu', 'web']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasSparseStageDock(settings: Partial<AppSettings>): boolean {
  const dockOrder = Array.isArray(settings.stageDockOrder) ? settings.stageDockOrder : [];
  if (dockOrder.length === 0) return false;
  const denseCount = 1 + dockOrder.length;
  if (dockOrder.some((slot) => typeof slot === 'number' && slot >= denseCount)) return true;
  const mainSlot = typeof settings.stageMainSlotIndex === 'number' ? settings.stageMainSlotIndex : 0;
  return mainSlot >= denseCount;
}

function hasExtendedStageDock(settings: Partial<AppSettings>): boolean {
  if (typeof settings.stageDockCount === 'number' && settings.stageDockCount > 3) return true;
  const dockOrder = Array.isArray(settings.stageDockOrder) ? settings.stageDockOrder : [];
  if (dockOrder.length > 3) return true;
  return settings.layout === 'stage' && hasSparseStageDock(settings);
}

function hasExtendedLayoutPreset(presets: AppSettings['layoutPresets'] | undefined): boolean {
  if (!Array.isArray(presets)) return false;
  return presets.some((preset) => {
    if (!isPlainObject(preset)) return false;
    if (preset.layout === 'custom') return true;
    if (Array.isArray(preset.slots) && preset.slots.length > BASE_PANE_SLOTS) return true;
    if (typeof preset.stageDockCount === 'number' && preset.stageDockCount > 3) return true;
    if (Array.isArray(preset.stageDockOrder)) {
      if (preset.stageDockOrder.length > 3) return true;
      if (preset.layout === 'stage' && preset.stageDockOrder.length > 0) {
        const denseCount = 1 + preset.stageDockOrder.length;
        if (preset.stageDockOrder.some((slot) => typeof slot === 'number' && slot >= denseCount)) return true;
        const mainSlot = typeof preset.stageMainSlotIndex === 'number' ? preset.stageMainSlotIndex : 0;
        if (mainSlot >= denseCount) return true;
      }
    }
    return false;
  });
}

function hasMultiscreenSlotOverflow(settings: Partial<AppSettings>): boolean {
  if (Array.isArray(settings.panes) && settings.panes.length > LEGACY_EXTENDED_PANE_SLOTS) {
    return true;
  }
  if (
    typeof settings.stageDockCount === 'number' &&
    settings.stageDockCount > LEGACY_EXTENDED_PANE_SLOTS - 1
  ) {
    return true;
  }
  if (
    typeof settings.stageMainSlotIndex === 'number' &&
    settings.stageMainSlotIndex >= LEGACY_EXTENDED_PANE_SLOTS
  ) {
    return true;
  }
  if (Array.isArray(settings.stageDockOrder)) {
    if (settings.stageDockOrder.length > LEGACY_EXTENDED_PANE_SLOTS - 1) return true;
    if (
      settings.stageDockOrder.some(
        (slot) => typeof slot === 'number' && slot >= LEGACY_EXTENDED_PANE_SLOTS
      )
    ) {
      return true;
    }
  }
  if (settings.customLayout) {
    const customTree = sanitizeCustomLayout(settings.customLayout, MAX_DESKTOP_PANE_SLOTS);
    if (customTree && getMaxCustomLayoutSlot(customTree) >= LEGACY_EXTENDED_PANE_SLOTS) {
      return true;
    }
  }
  if (Array.isArray(settings.layoutPresets)) {
    for (const preset of settings.layoutPresets) {
      if (!isPlainObject(preset)) continue;
      if (Array.isArray(preset.slots) && preset.slots.length > LEGACY_EXTENDED_PANE_SLOTS) return true;
      if (
        typeof preset.stageDockCount === 'number' &&
        preset.stageDockCount > LEGACY_EXTENDED_PANE_SLOTS - 1
      ) {
        return true;
      }
      if (
        typeof preset.stageMainSlotIndex === 'number' &&
        preset.stageMainSlotIndex >= LEGACY_EXTENDED_PANE_SLOTS
      ) {
        return true;
      }
      if (Array.isArray(preset.stageDockOrder)) {
        if (preset.stageDockOrder.length > LEGACY_EXTENDED_PANE_SLOTS - 1) return true;
        if (
          preset.stageDockOrder.some(
            (slot) => typeof slot === 'number' && slot >= LEGACY_EXTENDED_PANE_SLOTS
          )
        ) {
          return true;
        }
      }
      if (preset.customLayout) {
        const tree = sanitizeCustomLayout(preset.customLayout, MAX_DESKTOP_PANE_SLOTS);
        if (tree && getMaxCustomLayoutSlot(tree) >= LEGACY_EXTENDED_PANE_SLOTS) return true;
      }
    }
  }
  return false;
}

export function isMultiscreenLayoutSettings(
  settings: Partial<AppSettings> | undefined | null
): boolean {
  if (!settings || !Array.isArray(settings.panes)) return false;
  return hasMultiscreenSlotOverflow(settings);
}

export function isExtendedLayoutSettings(
  settings: Partial<AppSettings> | undefined | null
): boolean {
  if (!settings || !Array.isArray(settings.panes)) return false;
  if (settings.panes.length > BASE_PANE_SLOTS) return true;
  if (settings.layout === 'custom') return true;
  if (hasExtendedStageDock(settings)) return true;
  if (hasExtendedLayoutPreset(settings.layoutPresets)) return true;
  return false;
}

function isDecodableChannelRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.platform === 'string' &&
    VALID_CHANNEL_PLATFORMS.has(value.platform) &&
    typeof value.roomId === 'string' &&
    typeof value.url === 'string' &&
    typeof value.name === 'string'
  );
}

function isDecodablePaneEntry(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  if (value.channelId !== undefined && value.channelId !== null && typeof value.channelId !== 'string') return false;
  if (value.url !== undefined && value.url !== null && typeof value.url !== 'string') return false;
  if (value.platform !== undefined && value.platform !== null && typeof value.platform !== 'string') return false;
  return true;
}

/**
 * Tolerant check matching `main.ts` / `VersionedStateAuthority`'s actual recovery behavior:
 * a legacy 4-slot or <=24-slot state file with one malformed optional field inside a pane/channel
 * is still largely recoverable on load and MUST be backed up before writing `> 24`-slot states.
 */
function hasRecoverablePaneArray(
  parsed: unknown,
  minPanes: number,
  maxPanes: number
): parsed is { channels?: unknown; settings: Partial<AppSettings> & { panes: unknown[] } } {
  if (!isPlainObject(parsed)) return false;
  if (!isPlainObject(parsed.settings)) return false;
  const settings = parsed.settings as Partial<AppSettings>;
  if (!Array.isArray(settings.panes)) return false;
  if (settings.panes.length < minPanes || settings.panes.length > maxPanes) return false;
  // Require at least one valid pane entry (object or null slot placeholder)
  return settings.panes.some((entry) => entry === null || isPlainObject(entry));
}

/**
 * Checks whether a persisted state payload can be decoded by v0.1.24 / origin/main without throwing
 * and retains 4 recoverable panes (covering all 6 legacy layouts including `1+2`, legacy files with
 * cross-version leftover fields like `stageDockOrder` or extended `layoutPresets`, and non-custom
 * fallback layouts).
 */
function isRecoverableLegacy4SlotState(parsed: unknown): boolean {
  if (!hasRecoverablePaneArray(parsed, BASE_PANE_SLOTS, BASE_PANE_SLOTS)) return false;
  if (
    parsed.channels !== undefined &&
    (!Array.isArray(parsed.channels) || !parsed.channels.every(isDecodableChannelRecord))
  ) {
    return false;
  }
  const settings = parsed.settings;
  if (!settings.panes.every(isDecodablePaneEntry)) return false;
  if (settings.layout === 'custom') return false;
  if (settings.layout !== undefined && typeof settings.layout !== 'string') return false;
  return true;
}

function isRecoverablePreMultiscreenState(parsed: unknown): boolean {
  if (!hasRecoverablePaneArray(parsed, 1, LEGACY_EXTENDED_PANE_SLOTS)) return false;
  const settings = parsed.settings;
  return !hasMultiscreenSlotOverflow(settings);
}

async function inspectExistingBackup(
  fileOps: Pick<typeof fs, 'access' | 'readFile'>,
  backupFile: string,
  validator: (parsed: unknown) => boolean,
  label: string
): Promise<{ status: 'valid' } | { status: 'missing' } | { status: 'error'; error: unknown }> {
  try {
    await fileOps.access(backupFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'error', error: err };
  }

  let rawData: Buffer | string;
  try {
    rawData = await fileOps.readFile(backupFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'error', error: err };
  }

  try {
    const parsed = JSON.parse(typeof rawData === 'string' ? rawData : rawData.toString('utf-8')) as unknown;
    if (validator(parsed)) {
      return { status: 'valid' };
    }
    return {
      status: 'error',
      error: new Error(`已存在的${label}备份文件无效，已阻止覆盖原状态`),
    };
  } catch (err) {
    return {
      status: 'error',
      error: err instanceof Error
        ? new Error(`已存在的${label}备份文件无法解析：${err.message}`)
        : new Error(`已存在的${label}备份文件无法解析`),
    };
  }
}

async function ensureAtomicBackup(
  fileOps: Pick<typeof fs, 'access' | 'readFile' | 'writeFile' | 'rename'>,
  backupFile: string,
  existingRaw: Buffer | string,
  validator: (parsed: unknown) => boolean,
  label: string
): Promise<void> {
  const backupCheck = await inspectExistingBackup(fileOps, backupFile, validator, label);
  if (backupCheck.status === 'valid') {
    return;
  }
  if (backupCheck.status === 'error') {
    throw backupCheck.error;
  }

  const backupTmp = `${backupFile}.tmp`;
  if (typeof existingRaw === 'string') {
    await fileOps.writeFile(backupTmp, existingRaw, 'utf-8');
  } else {
    await fileOps.writeFile(backupTmp, existingRaw);
  }
  await fileOps.rename(backupTmp, backupFile);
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
  fileOps: Pick<typeof fs, 'access' | 'readFile' | 'writeFile' | 'rename'> = fs
): (filePath: string, snapshot: PersistedState) => Promise<void> {
  return async (stateFile: string, snapshot: PersistedState): Promise<void> => {
    const needsExtendedBackup = isExtendedLayoutSettings(snapshot.settings);
    const needsMultiscreenBackup = isMultiscreenLayoutSettings(snapshot.settings);
    if (!needsExtendedBackup && !needsMultiscreenBackup) return;

    let existingRaw: Buffer | string;
    try {
      existingRaw = await fileOps.readFile(stateFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        // First save with no existing state file: nothing to back up.
        return;
      }
      // Never overwrite the original state before confirming whether a compatibility backup is needed.
      throw err;
    }

    const existingText = typeof existingRaw === 'string' ? existingRaw : existingRaw.toString('utf-8');
    const existing = JSON.parse(existingText) as unknown;

    if (needsExtendedBackup && isRecoverableLegacy4SlotState(existing)) {
      const backupFile = path.join(path.dirname(stateFile), PRE_EXTENDED_LAYOUT_BACKUP_NAME);
      await ensureAtomicBackup(
        fileOps,
        backupFile,
        existingRaw,
        isRecoverableLegacy4SlotState,
        '扩展布局前'
      );
    }

    if (needsMultiscreenBackup && isRecoverablePreMultiscreenState(existing)) {
      const backupFile = path.join(path.dirname(stateFile), PRE_MULTISCREEN_BACKUP_NAME);
      await ensureAtomicBackup(
        fileOps,
        backupFile,
        existingRaw,
        isRecoverablePreMultiscreenState,
        '多屏扩容前'
      );
    }
  };
}

export class StatePersistence {
  private queue: Promise<boolean> = Promise.resolve(true);
  private failed = false;
  private readOnlyRecovery = false;
  private retriesPaused = false;
  private abandoned = false;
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

  abandonPendingSaves(): void {
    this.abandoned = true;
    this.pauseRetries();
  }

  saveLatest(): Promise<boolean> {
    if (this.readOnlyRecovery || this.abandoned) return Promise.resolve(false);
    this.queue = this.queue.then(() => this.writeLatest());
    return this.queue;
  }

  async flushForQuit(timeoutMs: number): Promise<'saved' | 'failed' | 'timeout' | 'read-only'> {
    if (this.readOnlyRecovery) return 'read-only';
    if (this.abandoned) return 'failed';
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
        if (this.abandoned) return 'failed';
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
    if (this.readOnlyRecovery || this.abandoned) return false;
    try {
      const state = this.options.getLatestState();
      const bounds = this.options.getWindowBounds();
      const miniBounds = this.options.getMiniWindowBounds?.();
      if (
        !state ||
        (!this.failed &&
          state === this.flushedState &&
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
      if (this.readOnlyRecovery || this.abandoned) return false;
      await files.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf-8');
      if (this.readOnlyRecovery || this.abandoned) return false;
      if (this.options.beforeOverwrite) {
        await this.options.beforeOverwrite(filePath, snapshot);
      }
      if (this.readOnlyRecovery || this.abandoned) return false;
      await files.rename(tmpPath, filePath);
      this.flushedState = state;
      this.flushedBounds = bounds;
      this.flushedMiniBounds = miniBounds;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.updateFailure(false);
      return true;
    } catch (error) {
      if (this.abandoned) return false;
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
  persistence: Pick<StatePersistence, 'flushForQuit'> & Partial<Pick<StatePersistence, 'abandonPendingSaves'>>,
  getParent: () => Window | undefined,
  retry: (reason: 'timeout' | 'failed', parent: Window | undefined) => Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  for (;;) {
    const result = await persistence.flushForQuit(timeoutMs);
    if (result === 'saved' || result === 'read-only') return;
    if (!await retry(result, getParent())) {
      persistence.abandonPendingSaves?.();
      return;
    }
  }
}

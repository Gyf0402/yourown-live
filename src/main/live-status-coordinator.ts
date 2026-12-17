import type {
  CastServerStatus, Channel, LiveRoomStatus, LiveStatusCheckItem, LiveStatusSyncPacket,
  PlayerLiveStatusObservation, PlayerLiveStatusReport,
} from '../shared/types';
import { normalizeLiveTarget } from './restricted-http';

type StatusTarget = LiveStatusCheckItem & {
  targetVersion: number;
  channelUrl: string;
  channelRoomId: string;
  lastPlayerRequestSeq?: number;
  lastProbeAt?: number;
};
type PlayerTargetBinding = Pick<PlayerLiveStatusReport, 'channelId' | 'platform' | 'roomId' | 'expectedUrl'>;
type StatusProbe = (targets: StatusTarget[]) => Promise<Record<string, LiveRoomStatus>>;

// 一轮自动刷新间隔为 60 秒。容忍一次暂时失败，不刷新上次确认的时间。
const RECENT_LIVE_GRACE_MS = 90_000;

export class LiveStatusCoordinator {
  private targets = new Map<string, StatusTarget>();
  private nextTargetVersion = 0;
  private nextPlayerRequestSeq = 0;
  private pending = new Map<string, StatusTarget>();
  private active = new Map<string, StatusTarget>();
  private playerUpdatesDuringProbe = new Set<StatusTarget>();
  private running: Promise<void> | null = null;
  private statusSeq = 0;
  private statuses: Record<string, LiveRoomStatus> = Object.create(null);
  private receiverRefreshTimer?: NodeJS.Timeout;

  constructor(
    private readonly probe: StatusProbe,
    private readonly publish: (packet: LiveStatusSyncPacket) => void,
    private readonly isActivelyPlaying?: (channelId: string) => boolean
  ) {}

  getSnapshot(): LiveStatusSyncPacket {
    return { statusSeq: this.statusSeq, statuses: { ...this.statuses } };
  }

  setChannels(channels: readonly Channel[], queueChanges = true): void {
    const next = new Map<string, StatusTarget>();
    for (const channel of channels) {
      const target = normalizeLiveTarget(channel.platform, channel.roomId);
      if (!target) continue;
      const existing = this.targets.get(channel.id);
      if (existing && existing.channelRoomId === channel.roomId && existing.platform === channel.platform &&
          existing.channelUrl === channel.url) {
        next.set(channel.id, existing);
        continue;
      }
      const updated: StatusTarget = {
        ...target,
        id: channel.id,
        channelUrl: channel.url,
        channelRoomId: channel.roomId,
        ...(target.platform === 'xiaohongshu' ? { roomUrl: channel.url } : {}),
        targetVersion: ++this.nextTargetVersion,
      };
      next.set(channel.id, updated);
      if (queueChanges) this.pending.set(channel.id, updated);
    }
    let invalidated = false;
    for (const [id, existing] of this.targets) {
      if (next.get(id) === existing) continue;
      if (!next.has(id)) this.pending.delete(id);
      if (Object.hasOwn(this.statuses, id)) {
        delete this.statuses[id];
        invalidated = true;
      }
    }
    this.targets = next;
    if (invalidated) this.emit();
    if (this.pending.size) this.start();
  }

  capturePlayerObservation(binding: PlayerTargetBinding): PlayerLiveStatusObservation | undefined {
    const target = this.findPlayerTarget(binding);
    if (!target) return undefined;
    return { targetVersion: target.targetVersion, requestSeq: ++this.nextPlayerRequestSeq };
  }

  isCurrentTargetVersion(channelId: string, targetVersion: number): boolean {
    return this.targets.get(channelId)?.targetVersion === targetVersion;
  }

  private findPlayerTarget(binding: PlayerTargetBinding): StatusTarget | undefined {
    const target = this.targets.get(binding.channelId);
    return target && target.platform === binding.platform && target.channelRoomId === binding.roomId &&
      target.channelUrl === binding.expectedUrl ? target : undefined;
  }

  reportPlayerStatus(report: PlayerLiveStatusReport): void {
    const target = this.findPlayerTarget(report);
    const { observation, roomId, status, title, anchorName, hostId, category } = report;
    if (!target || !observation || target.targetVersion !== observation.targetVersion ||
        !Number.isSafeInteger(observation.requestSeq) || observation.requestSeq <= (target.lastPlayerRequestSeq ?? 0) ||
        observation.requestSeq > this.nextPlayerRequestSeq ||
        (status !== 'live' && status !== 'replay' && status !== 'offline')) return;

    target.lastPlayerRequestSeq = observation.requestSeq;
    if (this.active.get(target.id) === target) this.playerUpdatesDuringProbe.add(target);
    const previous = this.statuses[target.id];
    const next = { ...previous, status, roomId, checkedAt: Date.now() };
    delete next.stale;
    if (title !== undefined) next.title = title;
    if (anchorName !== undefined) next.anchorName = anchorName;
    if (hostId !== undefined) next.hostId = hostId;
    if (category !== undefined) next.category = category;
    this.statuses[target.id] = next;
    this.emit();
  }

  async refresh(channelIds: Iterable<string>, maxAgeMs?: number): Promise<Record<string, LiveRoomStatus>> {
    const requested: StatusTarget[] = [];
    const cutoff = maxAgeMs !== undefined && maxAgeMs > 0 ? Date.now() - maxAgeMs : undefined;
    let queued = false;
    for (const id of new Set(channelIds)) {
      const target = this.targets.get(id);
      if (!target) continue;
      requested.push(target);
      if (cutoff !== undefined && target.lastProbeAt !== undefined && target.lastProbeAt > cutoff) continue;
      if (this.active.get(id) !== target) this.pending.set(id, target);
      queued = true;
    }
    if (requested.length === 0) return {};
    if (queued) {
      do {
        await this.start();
      } while (requested.some((item) => this.pending.get(item.id) === item || this.active.get(item.id) === item));
    }
    return Object.fromEntries(requested.flatMap((target) =>
      this.targets.get(target.id) === target && this.statuses[target.id]
        ? [[target.id, this.statuses[target.id]]]
        : []
    ));
  }

  public async refreshStale(maxAgeMs: number): Promise<void> {
    await this.refresh(this.targets.keys(), maxAgeMs);
  }

  // 桌面窗口隐藏时暂停自身轮询，仍在展示主播库的遥控器和平板共用这个定时器。
  updateReceiverPolling(status: Pick<CastServerStatus, 'listening' | 'pairedDevices'>): void {
    const subscribed = status.listening && status.pairedDevices.some(
      device => device.connected && (device.role === 'remote' || device.role === 'pad')
    );
    if (!subscribed) {
      clearInterval(this.receiverRefreshTimer);
      this.receiverRefreshTimer = undefined;
    } else if (!this.receiverRefreshTimer) {
      const refresh = () => void this.refreshStale(60_000);
      refresh();
      this.receiverRefreshTimer = setInterval(refresh, 5_000);
      this.receiverRefreshTimer.unref();
    }
  }

  private start(): Promise<void> {
    this.running ??= Promise.resolve().then(() => this.drain()).finally(() => {
      this.running = null;
      if (this.pending.size) this.start();
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.pending.size) {
      this.active = this.pending;
      this.pending = new Map();
      const probeAt = Date.now();
      for (const target of this.active.values()) target.lastProbeAt = probeAt;
      const results: Record<string, LiveRoomStatus> = await this.probe([...this.active.values()]).catch(() => ({}));
      const now = Date.now();
      let changed = false;
      for (const [id, target] of this.active) {
        if (this.targets.get(id) !== target || this.playerUpdatesDuringProbe.has(target)) continue;
        const previous = this.statuses[id];
        const result = Object.hasOwn(results, id) ? results[id] : undefined;
        const status = result ?? { status: 'unknown', roomId: target.roomId, checkedAt: probeAt };
        if (previous && status.checkedAt < previous.checkedAt) continue;
        if (status.status === 'unknown' && (previous?.status === 'live' || previous?.status === 'replay') &&
            (now - previous.checkedAt < RECENT_LIVE_GRACE_MS || this.isActivelyPlaying?.(id))) {
          this.statuses[id] = { ...previous, stale: true };
        } else {
          this.statuses[id] = status;
        }
        changed = true;
      }
      this.active.clear();
      this.playerUpdatesDuringProbe.clear();
      if (changed) this.emit();
    }
  }

  private emit(): void {
    this.statusSeq += 1;
    this.publish(this.getSnapshot());
  }
}

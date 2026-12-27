import { useEffect, useMemo, useRef, useState } from 'react';
import { Radio, Search, Star, X } from 'lucide-react';
import { getChannelPlatformMeta } from '../shared/platforms';
import type { StageDockChannelSummary } from '../shared/stage-dock-protocol';
import type { LiveRoomStatus } from '../shared/types';

export interface StageChannelPickerProps {
  open: boolean;
  targetLabel: string;
  channels: ReadonlyArray<StageDockChannelSummary>;
  groups: ReadonlyArray<string>;
  liveStatuses: Readonly<Record<string, LiveRoomStatus | undefined>>;
  openChannelIds: ReadonlySet<string>;
  onSelectChannel: (channelId: string) => void;
  onClose: () => void;
}

const STATUS_RANK: Record<string, number> = {
  live: 0,
  replay: 1,
  unknown: 2,
  offline: 3,
};

export function StageChannelPicker({
  open,
  targetLabel,
  channels,
  groups,
  liveStatuses,
  openChannelIds,
  onSelectChannel,
  onClose,
}: StageChannelPickerProps) {
  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState('全部');
  const [onlyLive, setOnlyLive] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setGroupFilter('全部');
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...channels]
      .filter((ch) => {
        if (groupFilter !== '全部' && ch.group !== groupFilter) return false;
        const st = liveStatuses[ch.id];
        if (onlyLive && (!st || st.stale || st.status !== 'live')) return false;
        if (!q) return true;
        const platName = getChannelPlatformMeta(ch.platform).name.toLowerCase();
        const liveTitle = (st?.title || '').toLowerCase();
        return (
          ch.name.toLowerCase().includes(q) ||
          ch.roomId.toLowerCase().includes(q) ||
          platName.includes(q) ||
          liveTitle.includes(q)
        );
      })
      .sort((a, b) => {
        const aOpen = openChannelIds.has(a.id) ? 1 : 0;
        const bOpen = openChannelIds.has(b.id) ? 1 : 0;
        if (aOpen !== bOpen) return aOpen - bOpen;
        const aRank = STATUS_RANK[liveStatuses[a.id]?.status ?? 'unknown'] ?? 2;
        const bRank = STATUS_RANK[liveStatuses[b.id]?.status ?? 'unknown'] ?? 2;
        if (aRank !== bRank) return aRank - bRank;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
  }, [channels, groupFilter, onlyLive, query, liveStatuses, openChannelIds]);

  if (!open) return null;

  return (
    <div
      className="sd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="选择直播间填入副屏"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sd-picker-dialog">
        <div className="sd-picker-header">
          <div>
            <div className="sd-picker-title">选择直播间</div>
            <div className="sd-picker-sub">{targetLabel}</div>
          </div>
          <button
            type="button"
            className="sd-icon-btn"
            onClick={onClose}
            aria-label="关闭选房弹窗"
          >
            <X size={16} />
          </button>
        </div>

        <div className="sd-picker-controls">
          <div className="sd-search-box">
            <Search size={14} />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索主播名、房间号或直播标题…"
            />
          </div>
          <button
            type="button"
            className={`sd-filter-toggle${onlyLive ? ' active' : ''}`}
            onClick={() => setOnlyLive((v) => !v)}
          >
            <Radio size={13} />
            <span>仅看已开播</span>
          </button>
        </div>

        {groups.length > 1 && (
          <div className="sd-picker-groups">
            {groups.map((g) => (
              <button
                key={g}
                type="button"
                className={`sd-group-chip${groupFilter === g ? ' active' : ''}`}
                onClick={() => setGroupFilter(g)}
              >
                {g}
              </button>
            ))}
          </div>
        )}

        <div className="sd-picker-list">
          {filtered.length === 0 ? (
            <div className="sd-picker-empty">没有找到匹配的直播间</div>
          ) : (
            filtered.map((ch) => {
              const meta = getChannelPlatformMeta(ch.platform);
              const status = liveStatuses[ch.id];
              const isOpen = openChannelIds.has(ch.id);
              const isLive = status?.status === 'live' && !status.stale;
              return (
                <button
                  key={ch.id}
                  type="button"
                  className={`sd-picker-item${isOpen ? ' is-opened' : ''}`}
                  onClick={() => onSelectChannel(ch.id)}
                >
                  <span
                    className="sd-picker-avatar"
                    style={{ color: meta.color, background: meta.bgTint }}
                  >
                    {meta.shortName}
                  </span>
                  <div className="sd-picker-item-info">
                    <div className="sd-picker-item-name">
                      <span>{ch.name}</span>
                      {ch.pinned && <Star size={11} className="sd-pin-star" />}
                      {isLive && <span className="sd-live-pill">直播中</span>}
                      {status?.status === 'replay' && <span className="sd-replay-pill">轮播</span>}
                      {isOpen && <span className="sd-open-pill">已在导播台</span>}
                    </div>
                    <div className="sd-picker-item-sub">
                      <span>#{ch.roomId}</span>
                      {status?.title && <span>· {status.title}</span>}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

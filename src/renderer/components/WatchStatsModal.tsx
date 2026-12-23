/**
 * WatchStatsModal — 看播数据统计看板
 *
 * Layout and interaction structure adapted from "弧线 · 电台数据台" (site-arc)
 * by 天鹅 UI / Swan UI (MIT License), re-themed for YourOwn Live's graphite-indigo
 * design system with full light/dark support and live-streaming analytics.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkPlus,
  Download,
  Play,
  Search,
  Trash2,
  TrendingDown,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import {
  PLATFORMS,
  createUniqueChannelId,
  getChannelPlatformMeta,
  getFallbackGroup,
  getVisibleGroups,
  matchChannelGroup,
} from '../../shared/platforms';
import type {
  Channel,
  LiveRoomStatus,
  PlatformId,
  WatchLeaderboardSort,
  WatchStatsPeriod,
  WatchStatsStore,
} from '../../shared/types';
import {
  WATCH_STATS_BACKUP_SCHEMA,
  buildWatchStatsReport,
  createWatchReportCache,
  escapeCsvCell,
  formatRelativeWatchTime,
  formatWatchDuration,
  validateWatchStatsBackup,
} from '../../shared/watch-stats';
import type { StreamerLeaderboardItem, WatchTrendBar } from '../../shared/watch-stats';
import { watchStatsTracker } from '../watch-stats-tracker';
import { ConfirmDialog } from './ConfirmDialog';

interface WatchStatsModalProps {
  channels: Channel[];
  customGroups: string[];
  hiddenDefaultGroups: string[];
  liveStatuses: Record<string, LiveRoomStatus>;
  onClose: () => void;
  onOpenChannel: (channel: Channel) => void;
  onOpenUnbookmarkedStreamer: (item: {
    platform: PlatformId;
    roomId: string;
    url: string;
    displayName: string;
  }) => void;
  onBookmarkStreamer: (channel: Channel) => void;
}

interface PendingImportState {
  store: WatchStatsStore;
  importedStreamers: number;
  importedDays: number;
  existingStreamers: number;
  existingTotalSec: number;
}

type TrendMetric = 'stream' | 'wallClock';
type StreamerStatusFilter = 'all' | 'live' | 'bookmarked';

const PERIOD_OPTIONS: Array<{ id: WatchStatsPeriod; label: string; shortLabel: string }> = [
  { id: 'today', label: '今日', shortLabel: '今日' },
  { id: '7d', label: '近 7 天', shortLabel: '7 天' },
  { id: '30d', label: '近 30 天', shortLabel: '30 天' },
  { id: 'all', label: '全部累计', shortLabel: '全部' },
];

const SORT_OPTIONS: Array<{ id: WatchLeaderboardSort; label: string }> = [
  { id: 'duration', label: '按总时长' },
  { id: 'unmuted', label: '按主听' },
  { id: 'recent', label: '按最近' },
  { id: 'sessions', label: '按场次' },
];

const STATUS_FILTER_OPTIONS: Array<{ id: StreamerStatusFilter; label: string }> = [
  { id: 'all', label: '全部状态' },
  { id: 'live', label: '直播中' },
  { id: 'bookmarked', label: '已收藏' },
];

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function WatchStatsModal({
  channels,
  customGroups,
  hiddenDefaultGroups,
  liveStatuses,
  onClose,
  onOpenChannel,
  onOpenUnbookmarkedStreamer,
  onBookmarkStreamer,
}: WatchStatsModalProps) {
  const [period, setPeriod] = useState<WatchStatsPeriod>('all');
  const [sortBy, setSortBy] = useState<WatchLeaderboardSort>('duration');
  const [platformFilter, setPlatformFilter] = useState<PlatformId | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<StreamerStatusFilter>('all');
  const [trendMetric, setTrendMetric] = useState<TrendMetric>('stream');
  const [searchQuery, setSearchQuery] = useState('');
  const [tickVersion, setTickVersion] = useState(0);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [exportedReportNote, setExportedReportNote] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<StreamerLeaderboardItem | null>(null);
  const [pendingImport, setPendingImport] = useState<PendingImportState | null>(null);
  const [toastMsg, setToastMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  const chartGradientId = useId();
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const reportCacheRef = useRef(createWatchReportCache());
  const toastTimerRef = useRef<number | null>(null);

  const hasSubDialog = Boolean(pendingDeleteItem || confirmClearAll || pendingImport);
  const hasSubDialogRef = useRef(hasSubDialog);
  hasSubDialogRef.current = hasSubDialog;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    return watchStatsTracker.subscribeRealtime(() => {
      setTickVersion((v) => v + 1);
    });
  }, []);

  // Initial focus, focus restoration on close, and Escape / Tab focus trap inside modal
  useEffect(() => {
    const opener =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (hasSubDialogRef.current) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (e.key === 'Tab' && modalRef.current) {
        const nodes = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null);
        if (nodes.length === 0) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !modalRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !modalRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  useEffect(() => {
    setHoveredIndex(null);
  }, [period, platformFilter, trendMetric]);

  const showToast = useCallback((text: string, isError = false) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToastMsg({ text, isError });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastMsg(null);
    }, 3600);
  }, []);

  const handleCancelDelete = useCallback(() => {
    setPendingDeleteItem(null);
  }, []);

  const handleCancelClearAll = useCallback(() => {
    setConfirmClearAll(false);
  }, []);

  const handleCancelImport = useCallback(() => {
    setPendingImport(null);
  }, []);

  const readError = watchStatsTracker.getReadError();

  const activeSnap = useMemo(
    () => watchStatsTracker.getActiveSnapshot(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tickVersion]
  );

  const report = useMemo(() => {
    return buildWatchStatsReport(watchStatsTracker.getStore(), {
      period,
      channels,
      liveStatuses,
      activeStreamerKeys: activeSnap.activeStreamerKeys,
      activeSessionSecondsByKey: activeSnap.activeSessionSecondsByKey,
      sortBy,
      platformFilter,
      searchQuery,
      nowMs: Date.now(),
      historyRevision: watchStatsTracker.getHistoryRevision(),
      cache: reportCacheRef.current,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    period,
    channels,
    liveStatuses,
    activeSnap,
    sortBy,
    platformFilter,
    searchQuery,
    tickVersion,
  ]);

  const filteredLeaderboard = useMemo(() => {
    if (statusFilter === 'all') return report.leaderboard;
    if (statusFilter === 'live') {
      return report.leaderboard.filter(
        (item) => item.liveState === 'live' || item.isCurrentlyWatching
      );
    }
    return report.leaderboard.filter((item) => item.isBookmarked);
  }, [report.leaderboard, statusFilter]);

  const isPlatformFilteredDaily =
    platformFilter !== 'all' && report.trendGranularity === 'daily';

  const chartSeries = useMemo(() => {
    return report.trendBars.map((bar: WatchTrendBar) => {
      let value: number;
      if (isPlatformFilteredDaily) {
        value = Math.round(bar.byPlatform[platformFilter] ?? 0);
      } else if (trendMetric === 'wallClock') {
        value = Math.round(bar.wallClockSeconds);
      } else {
        value = Math.round(bar.seconds);
      }
      return {
        bar,
        value,
      };
    });
  }, [report.trendBars, isPlatformFilteredDaily, platformFilter, trendMetric]);

  const chartMetrics = useMemo(() => {
    const values = chartSeries.map((pt) => pt.value);
    const maxVal = values.reduce((m, v) => (v > m ? v : m), 0);
    const sumVal = values.reduce((a, v) => a + v, 0);
    const avgVal = values.length > 0 ? sumVal / values.length : 0;
    const w = 640;
    const h = 214;
    const padX = 16;
    const padTop = 20;
    const padBottom = 30;
    const plotW = w - padX * 2;
    const plotH = h - padTop - padBottom;
    const scaleMax = maxVal > 0 ? maxVal * 1.12 : 1;

    const coords = chartSeries.map((pt, idx) => {
      const ratioX = chartSeries.length > 1 ? idx / (chartSeries.length - 1) : 0.5;
      const x = padX + ratioX * plotW;
      const y = maxVal > 0 ? padTop + (1 - pt.value / scaleMax) * plotH : padTop + plotH;
      return { x, y, value: pt.value, bar: pt.bar };
    });

    const linePath =
      coords.length > 0
        ? coords
            .map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
            .join(' ')
        : '';

    const baseY = padTop + plotH;
    const areaPath =
      coords.length > 1
        ? `${linePath} L${coords[coords.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L${coords[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`
        : '';

    const avgY =
      maxVal > 0 && avgVal > 0 ? padTop + (1 - avgVal / scaleMax) * plotH : null;

    const gridLines = [0, 1, 2, 3].map((i) => padTop + (i / 3) * plotH);
    const labelStep =
      coords.length <= 8 ? 1 : coords.length <= 16 ? 2 : coords.length <= 24 ? 4 : 5;

    return {
      w,
      h,
      padX,
      padTop,
      padBottom,
      baseY,
      maxVal,
      avgVal,
      avgY,
      coords,
      linePath,
      areaPath,
      gridLines,
      labelStep,
    };
  }, [chartSeries]);

  const hoveredPoint =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < chartMetrics.coords.length
      ? chartMetrics.coords[hoveredIndex]
      : null;

  const activeStrokeColor = useMemo(() => {
    if (isPlatformFilteredDaily) {
      return PLATFORMS[platformFilter].color;
    }
    return trendMetric === 'wallClock' ? 'var(--ws-mint)' : 'var(--ws-accent)';
  }, [isPlatformFilteredDaily, platformFilter, trendMetric]);

  const maxHourlySeconds = useMemo(() => {
    return report.hourlySeconds.reduce((m, s) => (s > m ? s : m), 0);
  }, [report.hourlySeconds]);

  const topPlatform = useMemo(() => {
    const first = report.platformBreakdown[0];
    return first && first.seconds > 0 ? first : null;
  }, [report.platformBreakdown]);

  const activeLiveItems = useMemo(() => {
    if (activeSnap.activePanes.length === 0) return [];
    const seen = new Set<string>();
    const list: Array<{
      key: string;
      platform: PlatformId;
      name: string;
      sessionSec: number;
    }> = [];
    for (const p of activeSnap.activePanes) {
      const k = `${p.platform}:${p.roomId.trim().toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const matched = channels.find(
        (c) =>
          c.platform === p.platform &&
          c.roomId.trim().toLowerCase() === p.roomId.trim().toLowerCase()
      );
      list.push({
        key: k,
        platform: p.platform,
        name: matched?.name || p.displayName || `${PLATFORMS[p.platform].shortName} ${p.roomId}`,
        sessionSec: activeSnap.activeSessionSecondsByKey.get(k) ?? 0,
      });
    }
    return list;
  }, [activeSnap, channels]);

  const handleWatchItem = (item: StreamerLeaderboardItem) => {
    if (item.channelId) {
      const found = channels.find((c) => c.id === item.channelId);
      if (found) {
        onOpenChannel(found);
        onClose();
        return;
      }
    }
    onOpenUnbookmarkedStreamer({
      platform: item.platform,
      roomId: item.roomId,
      url: item.url,
      displayName: item.displayName,
    });
    onClose();
  };

  const handleQuickBookmark = (item: StreamerLeaderboardItem) => {
    const visibleGroups = getVisibleGroups(customGroups, hiddenDefaultGroups, channels);
    const selectable = visibleGroups.filter((g) => g !== '全部');
    const fallbackGroup = getFallbackGroup(selectable);
    const matchedGroup =
      matchChannelGroup(
        {
          category: item.category,
          title: item.lastTitle,
          anchorName: item.displayName,
        },
        visibleGroups
      ) || fallbackGroup;

    const existingIds = new Set(channels.map((c) => c.id));
    const newCh: Channel = {
      id: createUniqueChannelId(item.platform, item.roomId, existingIds),
      platform: item.platform,
      roomId: item.roomId,
      ...(item.hostId ? { hostId: item.hostId } : {}),
      name: item.displayName,
      group: matchedGroup,
      url: item.url,
      pinned: false,
      remarkLocked: false,
      groupLocked: false,
      createdAt: Date.now(),
    };
    onBookmarkStreamer(newCh);
    showToast(`已将「${item.displayName}」加入收藏（${matchedGroup}）`);
  };

  const handleExportCsvReport = () => {
    watchStatsTracker.flushNow();
    if (filteredLeaderboard.length === 0) {
      showToast('当前筛选范围内暂无可导出的主播记录', true);
      return;
    }
    const header = [
      '排名',
      '主播',
      '平台',
      '房间号',
      '观看时长',
      '观看秒数',
      '占比(%)',
      '主听占比(%)',
      '观看场次',
      '活跃天数',
      '收藏状态',
    ].join(',');
    const rows = filteredLeaderboard.map((item, idx) =>
      [
        idx + 1,
        escapeCsvCell(item.displayName),
        escapeCsvCell(getChannelPlatformMeta(item.platform).shortName),
        escapeCsvCell(item.roomId),
        escapeCsvCell(formatWatchDuration(item.periodSeconds, 'full')),
        Math.round(item.periodSeconds),
        item.sharePct,
        item.audioFocusPct,
        item.sessionCount,
        item.activeDaysInPeriod,
        escapeCsvCell(item.isBookmarked ? '已收藏' : '临时观看'),
      ].join(',')
    );
    const blob = new Blob([`\ufeff${[header, ...rows].join('\n')}`], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `yourown-live-report-${period}-${dateTag}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1200);

    const periodLabel = PERIOD_OPTIONS.find((p) => p.id === period)?.label ?? period;
    const scopeLabel =
      platformFilter === 'all' ? '全部平台' : PLATFORMS[platformFilter].shortName;
    const summary = `已汇总「${periodLabel} · ${scopeLabel}」共 ${filteredLeaderboard.length} 位主播的看播报表 (CSV)。`;
    setExportedReportNote(summary);
    showToast(`已生成并下载 CSV 报表（${filteredLeaderboard.length} 条记录）`);
  };

  const handleExportStats = () => {
    watchStatsTracker.flushNow();
    const store = watchStatsTracker.getStore();
    const payload = {
      schema: WATCH_STATS_BACKUP_SCHEMA,
      exportedAt: new Date().toISOString(),
      stats: store,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `yourown-live-watch-stats-${dateTag}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1200);
    const count = Object.keys(store.streamers).length;
    setExportedReportNote(`已生成完整 JSON 本地备份，包含 ${count} 位主播的全部历史数据。`);
    showToast(`已导出 ${count} 位主播的完整 JSON 备份`);
  };

  const handleImportStats = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const validated = validateWatchStatsBackup(parsed);
      if (!validated.ok) {
        showToast(validated.error, true);
        return;
      }

      const curStore = watchStatsTracker.getStore();
      const existingStreamers = Object.values(curStore.streamers).filter(
        (s) => s.totalSeconds > 0
      ).length;
      const existingTotalSec = Math.round(curStore.totals.streamSeconds);

      if (existingStreamers > 0 || existingTotalSec > 0) {
        setPendingImport({
          store: validated.store,
          importedStreamers: validated.streamerCount,
          importedDays: validated.activeDays,
          existingStreamers,
          existingTotalSec,
        });
        return;
      }

      await watchStatsTracker.importValidatedStoreAsync(validated.store);
      showToast(
        validated.streamerCount > 0
          ? `已成功导入 ${validated.streamerCount} 位主播的观看统计数据`
          : '已导入空的观看统计备份'
      );
    } catch {
      showToast('JSON 文件解析失败，请确认文件格式正确', true);
    }
  };

  const periodCompareLabel =
    period === 'today' ? '较昨日' : period === '7d' ? '较前 7 天' : period === '30d' ? '较前 30 天' : '';
  const currentPeriodOption = PERIOD_OPTIONS.find((p) => p.id === period) ?? PERIOD_OPTIONS[3];
  const hasActiveFilters =
    Boolean(searchQuery.trim()) || platformFilter !== 'all' || statusFilter !== 'all';

  return (
    <div className="modal-backdrop ws-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal-card watch-stats-modal"
        role="dialog"
        aria-modal="true"
        aria-label="数据统计"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ws-app">
          {/* Main Dashboard Area */}
          <main className="ws-main">
            <header className="ws-topbar">
              <div className="ws-topbar-copy">
                <div className="ws-title-row">
                  <svg className="ws-arc-mark" viewBox="0 0 28 28" aria-hidden="true">
                    <path
                      d="M4 21c2-11 7-16 10-16s8 5 10 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                    />
                    <path
                      d="M8.5 21c1.7-6 3.6-9 5.5-9s3.8 3 5.5 9"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      opacity="0.58"
                      strokeLinecap="round"
                    />
                    <circle cx="14" cy="21" r="2.2" fill="currentColor" />
                  </svg>
                  <h2 className="ws-hero-title">数据统计</h2>
                  <span
                    className="ws-privacy-badge"
                    title="所有观看统计 100% 存储在本地电脑，绝不上传任何服务器"
                  >
                    <i aria-hidden="true" />
                    <span>本地存储</span>
                  </span>
                </div>
                <p className="ws-intro">
                  从每日走势、平台分布到主播主听占比，完整记录真实在播陪伴时长，自动排除未开播、暂停与老板键隐藏时段。
                </p>
              </div>

              <div className="ws-top-actions">
                <div className="ws-range-tabs" role="group" aria-label="统计时间范围">
                  {PERIOD_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={period === opt.id}
                      onClick={() => setPeriod(opt.id)}
                    >
                      {opt.shortLabel}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="ws-export-btn"
                  onClick={handleExportCsvReport}
                  title="导出当前筛选范围的看播报表 (CSV)"
                >
                  <span>导出报表</span>
                  <span aria-hidden="true">↓</span>
                </button>

                <button
                  ref={closeBtnRef}
                  type="button"
                  className="ws-close-btn"
                  onClick={onClose}
                  title="关闭 (Esc)"
                  aria-label="关闭数据统计弹窗"
                >
                  <X size={16} />
                </button>
              </div>
            </header>

            {readError && (
              <div className="ws-error-banner" role="alert">
                <AlertTriangle size={14} />
                <span>
                  历史统计文件读取异常（{readError}）。为保护原有历史数据，自动覆盖已暂停；待文件解除占用后将自动合并恢复。
                </span>
              </div>
            )}

            {activeLiveItems.length > 0 && (
              <div className="ws-live-banner">
                <span className="live-dot live" />
                <span className="ws-live-banner-label">
                  正在观看 {activeLiveItems.length} 路：
                </span>
                <div className="ws-live-chips">
                  {activeLiveItems.map((a) => {
                    const meta = PLATFORMS[a.platform];
                    return (
                      <span
                        key={a.key}
                        className="ws-live-chip"
                        style={{ color: meta.color, background: meta.bgTint }}
                      >
                        <strong>{meta.shortName}</strong>
                        <span>{a.name}</span>
                        {a.sessionSec > 0 && (
                          <em className="ws-live-chip-time">
                            {formatWatchDuration(a.sessionSec, 'compact')}
                          </em>
                        )}
                      </span>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 4-Column KPI Grid */}
            <section className="ws-kpis" aria-label="核心看播指标">
              <article className="ws-kpi">
                <small>各路观看总时长</small>
                <strong>{formatWatchDuration(report.streamSeconds, 'full')}</strong>
                {report.periodDeltaPct !== null ? (
                  <em className={report.periodDeltaPct < 0 ? 'down' : ''}>
                    {report.periodDeltaPct >= 0 ? (
                      <TrendingUp size={11} />
                    ) : (
                      <TrendingDown size={11} />
                    )}
                    <span>
                      {periodCompareLabel}{' '}
                      {report.periodDeltaPct > 0
                        ? `+${report.periodDeltaPct}%`
                        : `${report.periodDeltaPct}%`}
                    </span>
                  </em>
                ) : (
                  <em className="neutral">
                    {period === 'today'
                      ? report.streamSeconds > 0
                        ? '今日实时累计中'
                        : '今日暂未开看'
                      : `日均 ${formatWatchDuration(report.dailyAverageSeconds, 'compact')}`}
                  </em>
                )}
              </article>

              <article className="ws-kpi">
                <small>真实陪伴时长</small>
                <strong>{formatWatchDuration(report.wallClockSeconds, 'full')}</strong>
                {report.multiScreenBonusSeconds >= 60 ? (
                  <em>
                    多屏多看 +{formatWatchDuration(report.multiScreenBonusSeconds, 'compact')} (
                    {report.concurrencyMultiplier.toFixed(2).replace(/\.?0+$/, '')}×)
                  </em>
                ) : (
                  <em className="neutral">
                    有声主听 {formatWatchDuration(report.unmutedSeconds, 'compact')}
                  </em>
                )}
              </article>

              <article className="ws-kpi">
                <small>看过主播与打卡</small>
                <strong>
                  {report.watchedStreamerCount}
                  <span className="ws-kpi-unit">位</span>
                </strong>
                <em className={report.currentStreakDays > 0 ? '' : 'neutral'}>
                  连续 {report.currentStreakDays} 天 · 最长 {report.longestStreakDays} 天 · 活跃{' '}
                  {report.activeDaysInPeriod} 天
                </em>
              </article>

              <article className="ws-kpi">
                <small>偏好平台与生物钟</small>
                <strong>
                  {topPlatform ? (
                    <span className="ws-kpi-plat" style={{ color: topPlatform.color }}>
                      {topPlatform.shortName}
                      <span className="ws-kpi-unit">{topPlatform.sharePct}%</span>
                    </span>
                  ) : (
                    <span className="ws-kpi-empty">待解锁</span>
                  )}
                </strong>
                <em className="neutral">
                  {report.persona.label} · {report.persona.windowLabel}
                </em>
              </article>
            </section>

            {/* Two-Column Workspace: SVG Area Trend Chart + Platform Comparison & 24h Clock */}
            <div className="ws-workspace">
              <section
                className="ws-panel"
                data-ws-section="trend"
                aria-labelledby="ws-trend-title"
              >
                <div className="ws-panel-head">
                  <div>
                    <h3 id="ws-trend-title">
                      {report.trendGranularity === 'hourly'
                        ? '今日 24 小时看播走势'
                        : period === '7d'
                          ? '近 7 天观看趋势'
                          : period === '30d'
                            ? '近 30 天观看趋势'
                            : '最近 14 天观看趋势'}
                    </h3>
                    <p className="ws-trend-readout">
                      {hoveredPoint ? (
                        <>
                          <strong>{hoveredPoint.bar.fullLabel}</strong>
                          <span> · {formatWatchDuration(hoveredPoint.value, 'compact')}</span>
                          {!isPlatformFilteredDaily &&
                            hoveredPoint.bar.seconds > hoveredPoint.bar.wallClockSeconds &&
                            hoveredPoint.bar.wallClockSeconds > 0 && (
                              <span>
                                （陪伴 {formatWatchDuration(hoveredPoint.bar.wallClockSeconds, 'compact')}）
                              </span>
                            )}
                        </>
                      ) : isPlatformFilteredDaily ? (
                        `当前按「${PLATFORMS[platformFilter].shortName}」筛选按天走势，悬停查看单日时长。`
                      ) : chartMetrics.avgVal >= 60 ? (
                        `${report.trendGranularity === 'hourly' ? '小时均值' : '区间日均'} ${formatWatchDuration(chartMetrics.avgVal, 'compact')} · 悬停曲线查看明细`
                      ) : (
                        '切换右侧平台或上方指标，查看按时段聚合的观看走势。'
                      )}
                    </p>
                  </div>

                  {!isPlatformFilteredDaily && report.trendGranularity === 'daily' && (
                    <div className="ws-metric-tabs" role="group" aria-label="趋势指标">
                      <button
                        type="button"
                        aria-pressed={trendMetric === 'stream'}
                        onClick={() => setTrendMetric('stream')}
                      >
                        总时长
                      </button>
                      <button
                        type="button"
                        aria-pressed={trendMetric === 'wallClock'}
                        onClick={() => setTrendMetric('wallClock')}
                      >
                        陪伴时长
                      </button>
                    </div>
                  )}
                </div>

                <div
                  className="ws-chart-shell"
                  onMouseLeave={() => setHoveredIndex(null)}
                >
                  <svg
                    className="ws-arc-chart"
                    viewBox={`0 0 ${chartMetrics.w} ${chartMetrics.h}`}
                    role="img"
                    aria-label="观看时长趋势折线图"
                  >
                    <defs>
                      <linearGradient id={chartGradientId} x1="0" x2="0" y1="0" y2="1">
                        <stop offset="0%" stopColor={activeStrokeColor} stopOpacity="0.28" />
                        <stop offset="100%" stopColor={activeStrokeColor} stopOpacity="0" />
                      </linearGradient>
                    </defs>

                    {/* Horizontal grid lines */}
                    {chartMetrics.gridLines.map((gy, idx) => (
                      <line
                        key={idx}
                        x1={chartMetrics.padX}
                        y1={gy}
                        x2={chartMetrics.w - chartMetrics.padX}
                        y2={gy}
                        className="ws-chart-grid"
                      />
                    ))}

                    {/* Average reference line */}
                    {chartMetrics.avgY !== null && (
                      <line
                        x1={chartMetrics.padX}
                        y1={chartMetrics.avgY}
                        x2={chartMetrics.w - chartMetrics.padX}
                        y2={chartMetrics.avgY}
                        className="ws-chart-avg"
                      />
                    )}

                    {/* Area fill & stroke line */}
                    {chartMetrics.maxVal > 0 && chartMetrics.areaPath && (
                      <path d={chartMetrics.areaPath} fill={`url(#${chartGradientId})`} />
                    )}
                    {chartMetrics.linePath && (
                      <path
                        d={chartMetrics.linePath}
                        fill="none"
                        stroke={
                          chartMetrics.maxVal > 0 ? activeStrokeColor : 'var(--ws-line-strong)'
                        }
                        strokeWidth={chartMetrics.maxVal > 0 ? '2.2' : '1.4'}
                        strokeDasharray={chartMetrics.maxVal > 0 ? undefined : '4 4'}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    )}

                    {/* Hover hairline */}
                    {hoveredPoint && (
                      <line
                        x1={hoveredPoint.x}
                        y1={chartMetrics.padTop}
                        x2={hoveredPoint.x}
                        y2={chartMetrics.baseY}
                        className="ws-chart-guide"
                      />
                    )}

                    {/* Sparse anchor dots + active hovered dot */}
                    {chartMetrics.maxVal > 0 &&
                      chartMetrics.coords.map((pt, idx) => {
                        const isHovered = hoveredIndex === idx;
                        const isAnchor =
                          pt.value > 0 &&
                          (idx === chartMetrics.coords.length - 1 ||
                            idx % chartMetrics.labelStep === 0);
                        if (!isHovered && !isAnchor) return null;
                        return (
                          <circle
                            key={pt.bar.key}
                            cx={pt.x}
                            cy={pt.y}
                            r={isHovered ? 4.4 : 2.5}
                            fill={activeStrokeColor}
                            className={isHovered ? 'ws-chart-dot-active' : 'ws-chart-dot'}
                          />
                        );
                      })}

                    {/* X-axis tick labels (already thinned by buildWatchStatsReport) */}
                    {chartMetrics.coords.map((pt, idx) => {
                      if (!pt.bar.label) return null;
                      return (
                        <text
                          key={`lbl-${pt.bar.key}`}
                          x={pt.x}
                          y={chartMetrics.h - 8}
                          textAnchor={
                            idx === 0
                              ? 'start'
                              : idx === chartMetrics.coords.length - 1
                                ? 'end'
                                : 'middle'
                          }
                          className={`ws-chart-axis-text ${pt.bar.isToday ? 'is-today' : ''}`}
                        >
                          {pt.bar.label}
                        </text>
                      );
                    })}

                    {/* Wide invisible hit columns for smooth pointer interaction */}
                    {chartMetrics.coords.map((pt, idx) => {
                      const prevX =
                        idx > 0 ? (chartMetrics.coords[idx - 1].x + pt.x) / 2 : 0;
                      const nextX =
                        idx < chartMetrics.coords.length - 1
                          ? (pt.x + chartMetrics.coords[idx + 1].x) / 2
                          : chartMetrics.w;
                      return (
                        <rect
                          key={`hit-${pt.bar.key}`}
                          x={prevX}
                          y={0}
                          width={Math.max(4, nextX - prevX)}
                          height={chartMetrics.h}
                          fill="transparent"
                          className="ws-chart-hit"
                          onMouseEnter={() => setHoveredIndex(idx)}
                        />
                      );
                    })}
                  </svg>

                  {chartMetrics.maxVal === 0 && (
                    <div className="ws-chart-empty-hint">当前周期暂无观看走势数据</div>
                  )}
                </div>

                <div className="ws-chart-legend">
                  <span>
                    <i style={{ background: activeStrokeColor }} />
                    <span>
                      {isPlatformFilteredDaily
                        ? `${PLATFORMS[platformFilter].shortName} · 各路时长`
                        : trendMetric === 'wallClock'
                          ? '真实陪伴时长'
                          : '各路观看总时长'}
                    </span>
                  </span>
                  <span>
                    <i style={{ background: 'var(--ws-mint)' }} />
                    <span>{currentPeriodOption.label}</span>
                  </span>
                  {chartMetrics.maxVal > 0 && (
                    <span className="ws-chart-legend-peak">
                      峰值 {formatWatchDuration(chartMetrics.maxVal, 'compact')}
                    </span>
                  )}
                </div>
              </section>

              {/* Right Panel: Platform Comparison (Arc "shows") + 24h Biological Clock */}
              <section
                className="ws-panel ws-shows"
                data-ws-section="platforms"
                aria-labelledby="ws-platforms-title"
              >
                <div className="ws-panel-head ws-shows-head">
                  <div>
                    <h3 id="ws-platforms-title">平台对比</h3>
                    <p>点击平台可联动筛选走势与榜单</p>
                  </div>
                </div>

                <div className="ws-show-list" role="group" aria-label="平台对比筛选">
                  <button
                    type="button"
                    className="ws-show-row"
                    aria-pressed={platformFilter === 'all'}
                    onClick={() => setPlatformFilter('all')}
                  >
                    <span className="ws-show-dot is-all" />
                    <span className="ws-show-body">
                      <b>全部平台</b>
                      <small>共 {report.watchedStreamerCount} 位主播</small>
                    </span>
                    <span className="ws-show-meta">
                      {report.streamSeconds > 0
                        ? formatWatchDuration(report.streamSeconds, 'compact')
                        : '0s'}
                    </span>
                  </button>

                  {report.platformBreakdown.map((p) => (
                    <button
                      key={p.platform}
                      type="button"
                      className={`ws-show-row ${p.seconds === 0 ? 'is-zero' : ''}`}
                      aria-pressed={platformFilter === p.platform}
                      onClick={() =>
                        setPlatformFilter((cur) => (cur === p.platform ? 'all' : p.platform))
                      }
                    >
                      <span className="ws-show-dot" style={{ background: p.color }} />
                      <span className="ws-show-body">
                        <b>{p.shortName}</b>
                        <small>{p.streamerCount} 位主播</small>
                      </span>
                      <span className="ws-show-meta">
                        <span>{p.seconds > 0 ? formatWatchDuration(p.seconds, 'compact') : '0s'}</span>
                        <em>{p.sharePct}%</em>
                      </span>
                    </button>
                  ))}
                </div>

                {/* Compact 24h Active Clock preserved cleanly */}
                <div className="ws-clock-card">
                  <div className="ws-clock-head">
                    <span>24h 活跃生物钟</span>
                    <span className="ws-persona-pill">{report.persona.label}</span>
                  </div>
                  <div className="ws-clock-strip" aria-label="24小时观看时段分布">
                    {report.hourlySeconds.map((sec, h) => {
                      const ratio = maxHourlySeconds > 0 ? sec / maxHourlySeconds : 0;
                      const barH = sec > 0 ? Math.max(18, Math.round(ratio * 100)) : 8;
                      const isPeak = report.persona.peakHour === h && sec > 0;
                      return (
                        <div
                          key={h}
                          className={`ws-clock-col ${isPeak ? 'is-peak' : ''} ${
                            sec > 0 ? 'has-val' : ''
                          }`}
                          title={`${String(h).padStart(2, '0')}:00 – ${String(h).padStart(2, '0')}:59 · 累计陪伴 ${formatWatchDuration(sec, 'full')}`}
                        >
                          <span
                            className="ws-clock-bar"
                            style={{
                              height: `${barH}%`,
                              opacity: sec > 0 ? Math.max(0.32, ratio) : undefined,
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="ws-clock-axis">
                    <span>00:00</span>
                    <span>06:00</span>
                    <span>12:00</span>
                    <span>18:00</span>
                    <span>23:00</span>
                  </div>
                </div>

                {exportedReportNote && (
                  <div className="ws-report-box" role="status">
                    <b>报表已准备好</b>
                    <p>{exportedReportNote}</p>
                  </div>
                )}
              </section>
            </div>

            {/* Bottom Panel: Streamer Performance Table (Arc "episodes") */}
            <section
              className="ws-panel ws-episodes"
              data-ws-section="streamers"
              aria-labelledby="ws-streamers-title"
            >
              <div className="ws-panel-head ws-episodes-head">
                <div className="ws-episodes-title-row">
                  <h3 id="ws-streamers-title">主播观看排行</h3>
                  <span className="ws-count-pill">{filteredLeaderboard.length}</span>
                </div>

                <div className="ws-episode-tools">
                  <div className="ws-search-wrap">
                    <Search size={12} className="ws-search-icon" />
                    <input
                      type="search"
                      className="ws-search-input"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索主播 / 房间号 / 分区"
                      aria-label="搜索主播、房间号或分区"
                      autoComplete="off"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="ws-search-clear"
                        onClick={() => setSearchQuery('')}
                        aria-label="清空搜索词"
                      >
                        <X size={10} />
                      </button>
                    )}
                  </div>

                  <div className="ws-chip-group" role="group" aria-label="主播状态筛选">
                    {STATUS_FILTER_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className="ws-chip"
                        aria-pressed={statusFilter === opt.id}
                        onClick={() => setStatusFilter(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <div className="ws-chip-group" role="group" aria-label="榜单排序方式">
                    {SORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className="ws-chip"
                        aria-pressed={sortBy === opt.id}
                        onClick={() => setSortBy(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="ws-table-wrap">
                <table className="ws-table">
                  <thead>
                    <tr>
                      <th>主播</th>
                      <th>平台</th>
                      <th>观看时长</th>
                      <th>主听占比</th>
                      <th>状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredLeaderboard.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="ws-empty-row">
                          <div className="ws-empty-inner">
                            <p className="ws-empty-title">
                              {hasActiveFilters
                                ? '没有符合当前筛选条件的主播记录'
                                : period === 'today'
                                  ? '今天还没有观看记录'
                                  : '还没有主播观看时长记录'}
                            </p>
                            <p className="ws-empty-sub">
                              {hasActiveFilters
                                ? '可尝试切换平台、状态标签或清空搜索关键词。'
                                : '打开任意直播间开始观看后，这里会自动统计每位主播的陪伴时长与主听占比。'}
                            </p>
                            {hasActiveFilters && (
                              <button
                                type="button"
                                className="ws-reset-filter-btn"
                                onClick={() => {
                                  setPlatformFilter('all');
                                  setStatusFilter('all');
                                  setSearchQuery('');
                                }}
                              >
                                重置全部筛选
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : (
                      filteredLeaderboard.map((item, idx) => {
                        const rank = idx + 1;
                        const meta = getChannelPlatformMeta(item.platform);
                        const statusKey = item.isCurrentlyWatching
                          ? 'watching'
                          : item.liveState === 'live'
                            ? 'live'
                            : item.liveState === 'replay'
                              ? 'replay'
                              : 'offline';
                        const statusText = item.isCurrentlyWatching
                          ? item.currentSessionSeconds > 0
                            ? `观看中 · ${formatWatchDuration(item.currentSessionSeconds, 'compact')}`
                            : '正在观看'
                          : item.liveState === 'live'
                            ? '直播中'
                            : item.liveState === 'replay'
                              ? '轮播中'
                              : `最近 ${formatRelativeWatchTime(item.lastWatchedAt)}`;

                        return (
                          <tr
                            key={item.key}
                            className={item.isCurrentlyWatching ? 'is-watching' : undefined}
                          >
                            <td>
                              <div className="ws-ep-title">
                                <button
                                  type="button"
                                  className="ws-ep-play"
                                  onClick={() => handleWatchItem(item)}
                                  title={`立即打开「${item.displayName}」直播间`}
                                  aria-label={`观看 ${item.displayName}`}
                                >
                                  <Play size={10} fill="currentColor" />
                                </button>
                                <span
                                  className={`ws-rank-num ${
                                    rank === 1
                                      ? 'top-1'
                                      : rank === 2
                                        ? 'top-2'
                                        : rank === 3
                                          ? 'top-3'
                                          : ''
                                  }`}
                                >
                                  {rank}
                                </span>
                                <div className="ws-ep-name-col">
                                  <div className="ws-ep-name-line">
                                    <b title={item.displayName}>{item.displayName}</b>
                                    {item.category && (
                                      <span className="ws-tag-pill">{item.category}</span>
                                    )}
                                    {!item.isBookmarked && (
                                      <span className="ws-tag-pill is-temp">临时</span>
                                    )}
                                  </div>
                                  <small className="ws-ep-sub">
                                    <span
                                      className="ws-inline-plat-dot"
                                      style={{ background: meta.color }}
                                    />
                                    <span className="ws-inline-plat-name">{meta.shortName}</span>
                                    <span>#{item.roomId}</span>
                                    <span>·</span>
                                    <span>
                                      {item.sessionCount} 场（最长{' '}
                                      {formatWatchDuration(item.longestSessionSeconds, 'compact')}）
                                    </span>
                                    {period !== 'all' &&
                                      item.allTimeSeconds > item.periodSeconds && (
                                        <>
                                          <span>·</span>
                                          <span>
                                            累计 {formatWatchDuration(item.allTimeSeconds, 'compact')}
                                          </span>
                                        </>
                                      )}
                                  </small>
                                </div>
                              </div>
                            </td>

                            <td>
                              <span
                                className="ws-plat-badge"
                                style={{ color: meta.color, background: meta.bgTint }}
                              >
                                <i style={{ background: meta.color }} />
                                {meta.shortName}
                              </span>
                            </td>

                            <td>
                              <div className="ws-dur-cell">
                                <strong>{formatWatchDuration(item.periodSeconds, 'full')}</strong>
                                <small>
                                  占 {item.sharePct}% · 活跃 {item.activeDaysInPeriod} 天
                                </small>
                              </div>
                            </td>

                            <td>
                              <div
                                className="ws-completion"
                                title={`有声主听 ${formatWatchDuration(item.periodUnmutedSeconds, 'full')} (${item.audioFocusPct}%)`}
                              >
                                <span className="ws-bar">
                                  <i style={{ width: `${Math.min(100, item.audioFocusPct)}%` }} />
                                </span>
                                <span className="ws-completion-pct">{item.audioFocusPct}%</span>
                              </div>
                            </td>

                            <td>
                              <span className="ws-status-dot" data-status={statusKey}>
                                {statusText}
                              </span>
                            </td>

                            <td>
                              <div className="ws-row-actions">
                                {!item.isBookmarked && (
                                  <button
                                    type="button"
                                    className="ws-row-btn"
                                    onClick={() => handleQuickBookmark(item)}
                                    title="一键添加到左侧收藏主播栏"
                                    aria-label={`收藏 ${item.displayName}`}
                                  >
                                    <BookmarkPlus size={13} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="ws-row-btn danger"
                                  onClick={() => setPendingDeleteItem(item)}
                                  title={`移除「${item.displayName}」的观看统计记录`}
                                  aria-label={`移除 ${item.displayName} 的统计`}
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Footer with Summary, Live Toast, and JSON Backup/Restore/Clear */}
            <footer className="ws-foot">
              <div className="ws-foot-left" role="status" aria-live="polite">
                {toastMsg ? (
                  <span className={`ws-toast-msg ${toastMsg.isError ? 'is-error' : ''}`}>
                    {toastMsg.text}
                  </span>
                ) : (
                  <span>
                    累计已记录 <strong>{report.allTimeStreamerCount}</strong> 位主播 ·{' '}
                    <strong>{report.allTimeActiveDays}</strong> 个看播日
                  </span>
                )}
              </div>

              <div className="ws-foot-actions">
                <button
                  type="button"
                  className="ws-foot-btn"
                  onClick={handleExportStats}
                  title="将所有观看时长统计数据导出为本地 JSON 备份"
                >
                  <Download size={12} />
                  <span>JSON 备份</span>
                </button>
                <button
                  type="button"
                  className="ws-foot-btn"
                  onClick={() => importInputRef.current?.click()}
                  title="从导出的观看统计 JSON 文件恢复数据"
                >
                  <Upload size={12} />
                  <span>导入恢复</span>
                </button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleImportStats(file);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="ws-foot-btn danger"
                  disabled={
                    report.allTimeStreamerCount === 0 &&
                    watchStatsTracker.getStore().totals.streamSeconds === 0
                  }
                  onClick={() => setConfirmClearAll(true)}
                  title="清空全部历史观看统计数据"
                >
                  <Trash2 size={12} />
                  <span>清空记录</span>
                </button>
              </div>
            </footer>
          </main>
        </div>

        {pendingDeleteItem && (
          <ConfirmDialog
            danger
            title={`移除「${pendingDeleteItem.displayName}」的统计？`}
            description={
              <>
                将清除该主播累计{' '}
                <strong>{formatWatchDuration(pendingDeleteItem.allTimeSeconds, 'full')}</strong>{' '}
                的观看记录，左侧收藏列表中的直播间本身不会被删除。
              </>
            }
            confirmText="移除统计"
            onCancel={handleCancelDelete}
            onConfirm={() => {
              const target = pendingDeleteItem;
              setPendingDeleteItem(null);
              void watchStatsTracker
                .removeStreamerAsync(target.key, target.memberKeys)
                .then(() => {
                  showToast(`已移除「${target.displayName}」的观看时长记录`);
                });
            }}
          />
        )}

        {confirmClearAll && (
          <ConfirmDialog
            danger
            title="清空全部观看统计记录？"
            description="清空后所有主播的累计观看时长、每日趋势与打卡记录将重置为零（不影响收藏的主播列表），建议清空前先导出 JSON 备份。"
            confirmText="确认清空"
            onCancel={handleCancelClearAll}
            onConfirm={() => {
              setConfirmClearAll(false);
              void watchStatsTracker.clearAllAsync().then(() => {
                setExportedReportNote(null);
                showToast('已清空所有观看统计记录');
              });
            }}
          />
        )}

        {pendingImport && (
          <ConfirmDialog
            danger
            title="覆盖导入观看统计备份？"
            description={
              <>
                所选备份包含 <strong>{pendingImport.importedStreamers}</strong> 位主播（
                <strong>{pendingImport.importedDays}</strong> 个看播日），导入后将替换当前已记录的{' '}
                <strong>{pendingImport.existingStreamers}</strong> 位主播（累计{' '}
                <strong>{formatWatchDuration(pendingImport.existingTotalSec, 'full')}</strong>
                ）。
              </>
            }
            confirmText="确认覆盖导入"
            onCancel={handleCancelImport}
            onConfirm={() => {
              const next = pendingImport;
              setPendingImport(null);
              void watchStatsTracker.importValidatedStoreAsync(next.store).then(() => {
                showToast(
                  next.importedStreamers > 0
                    ? `已成功导入 ${next.importedStreamers} 位主播的观看统计数据`
                    : '已导入空的观看统计备份'
                );
              });
            }}
          />
        )}
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Grid2x2,
  Maximize2,
  Minimize2,
  Monitor,
  Pause,
  Pin,
  PinOff,
  Play,
  SlidersHorizontal,
  Sparkles,
  Undo2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  STAGE_DECODE_CAP_OPTIONS,
  STAGE_GRID_PRESETS,
} from '../shared/stage-dock-settings';
import type {
  StageDisplayInfo,
  StageDockSnapshot,
  StageDockWindowStateInfo,
} from '../shared/stage-dock-protocol';
import type { StageDecodeCap, StageQualityMode } from '../shared/types';

export interface StageDockToolbarProps {
  snapshot: StageDockSnapshot | null;
  windowState: StageDockWindowStateInfo | null;
  displays: ReadonlyArray<StageDisplayInfo>;
  groups: ReadonlyArray<string>;
  pageIndex: number;
  pageCount: number;
  liveDecodeCount: number;
  isMac: boolean;
  onChangePage: (nextPage: number) => void;
  onSetGrid: (rows: number, cols: number) => void;
  onSetDecodeCap: (cap: StageDecodeCap) => void;
  onSetDockQuality: (quality?: StageQualityMode) => void;
  onBulkFill: (group?: string) => void;
  onToggleGlobalMute: () => void;
  onToggleGlobalPause: () => void;
  onToggleAlwaysOnTop: () => void;
  onToggleFullScreen: () => void;
  onMoveToDisplay: (displayId: number) => void;
  onFocusMain: () => void;
  onExitMultiscreen: () => void;
}

type PopoverId = 'grid' | 'cap' | 'bulk' | 'quality' | 'display' | null;

export function StageDockToolbar({
  snapshot,
  windowState,
  displays,
  groups,
  pageIndex,
  pageCount,
  liveDecodeCount,
  isMac,
  onChangePage,
  onSetGrid,
  onSetDecodeCap,
  onSetDockQuality,
  onBulkFill,
  onToggleGlobalMute,
  onToggleGlobalPause,
  onToggleAlwaysOnTop,
  onToggleFullScreen,
  onMoveToDisplay,
  onFocusMain,
  onExitMultiscreen,
}: StageDockToolbarProps) {
  const [popover, setPopover] = useState<PopoverId>(null);
  const [customRows, setCustomRows] = useState(snapshot?.grid.rows ?? 3);
  const [customCols, setCustomCols] = useState(snapshot?.grid.cols ?? 3);
  const barRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (snapshot?.grid) {
      setCustomRows(snapshot.grid.rows);
      setCustomCols(snapshot.grid.cols);
    }
  }, [snapshot?.grid.rows, snapshot?.grid.cols]);

  useEffect(() => {
    if (!popover) return;
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setPopover(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopover(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [popover]);

  const grid = snapshot?.grid ?? { rows: 3, cols: 3 };
  const decodeCap = snapshot?.decodeCap ?? 16;
  const capLabel = decodeCap === 'unlimited' ? '不限' : `${decodeCap} 路`;
  const qualityLabel =
    snapshot?.preferredQuality === undefined
      ? `自动(${snapshot?.effectiveQuality === 'economy' ? '480p' : snapshot?.effectiveQuality === 'balanced' ? '720p' : '原画'})`
      : snapshot.preferredQuality === 'economy'
        ? '节能 480p'
        : snapshot.preferredQuality === 'balanced'
          ? '均衡 720p'
          : '画质优先';
  const selectableGroups = groups.filter((g) => g && g !== '全部');

  return (
    <header
      ref={barRef}
      className={`sd-toolbar${isMac ? ' is-mac' : ' is-win'}${windowState?.fullScreen ? ' is-fullscreen' : ''}`}
    >
      <div className="sd-toolbar-left">
        <button
          type="button"
          className="sd-pgm-pill"
          onClick={onFocusMain}
          title="点击聚焦主画面窗口"
        >
          <span className="sd-pgm-tag">PGM</span>
          <span className="sd-pgm-title">{snapshot?.mainTitle || '主画面'}</span>
        </button>

        {/* Grid selector */}
        <div className="sd-popover-anchor">
          <button
            type="button"
            className={`sd-btn${popover === 'grid' ? ' active' : ''}`}
            onClick={() => setPopover(popover === 'grid' ? null : 'grid')}
            title="切换副屏网格行列密度（支持 2×2 至 9×9）"
          >
            <Grid2x2 size={14} />
            <span>{grid.rows}×{grid.cols}</span>
            <ChevronDown size={11} />
          </button>

          {popover === 'grid' && (
            <div className="sd-popover sd-grid-popover" role="menu">
              <div className="sd-popover-title">副屏网格密度</div>
              <div className="sd-grid-presets">
                {STAGE_GRID_PRESETS.map((preset) => {
                  const isCurrent = grid.rows === preset.rows && grid.cols === preset.cols;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`sd-preset-chip${isCurrent ? ' active' : ''}`}
                      onClick={() => {
                        onSetGrid(preset.rows, preset.cols);
                        setPopover(null);
                      }}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              <div className="sd-custom-grid-form">
                <span className="sd-custom-grid-label">自定义 (1–9)</span>
                <div className="sd-custom-grid-inputs">
                  <input
                    type="number"
                    min={1}
                    max={9}
                    value={customRows}
                    onChange={(e) => setCustomRows(Math.max(1, Math.min(9, Number(e.target.value) || 1)))}
                    aria-label="网格行数"
                  />
                  <span>×</span>
                  <input
                    type="number"
                    min={1}
                    max={9}
                    value={customCols}
                    onChange={(e) => setCustomCols(Math.max(1, Math.min(9, Number(e.target.value) || 1)))}
                    aria-label="网格列数"
                  />
                  <button
                    type="button"
                    className="sd-apply-btn"
                    onClick={() => {
                      onSetGrid(customRows, customCols);
                      setPopover(null);
                    }}
                  >
                    应用
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Paginator */}
        <div className="sd-paginator" role="group" aria-label="副屏分页">
          <button
            type="button"
            className="sd-icon-btn"
            disabled={pageIndex <= 0}
            onClick={() => onChangePage(Math.max(0, pageIndex - 1))}
            title="上一页 (PageUp)"
            aria-label="上一页"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="sd-page-text" title={`共 ${snapshot?.dockOrder.length ?? 0} 个副屏槽位`}>
            {pageIndex + 1}/{pageCount}
          </span>
          <button
            type="button"
            className="sd-icon-btn"
            disabled={pageIndex >= pageCount - 1}
            onClick={() => onChangePage(Math.min(pageCount - 1, pageIndex + 1))}
            title="下一页 (PageDown)"
            aria-label="下一页"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        {/* Decode Cap selector */}
        <div className="sd-popover-anchor">
          <button
            type="button"
            className={`sd-btn${popover === 'cap' ? ' active' : ''}`}
            onClick={() => setPopover(popover === 'cap' ? null : 'cap')}
            title="并发实时解码上限（超出部分以状态卡呈现，点击照常切主屏）"
          >
            <Cpu size={13} />
            <span>解码 {liveDecodeCount}/{capLabel}</span>
            <ChevronDown size={11} />
          </button>

          {popover === 'cap' && (
            <div className="sd-popover" role="menu">
              <div className="sd-popover-title">单页并发解码上限</div>
              {STAGE_DECODE_CAP_OPTIONS.map((opt) => (
                <button
                  key={String(opt.value)}
                  type="button"
                  className={`sd-menu-item${decodeCap === opt.value ? ' active' : ''}`}
                  onClick={() => {
                    onSetDecodeCap(opt.value);
                    setPopover(null);
                  }}
                >
                  <span>{opt.label}</span>
                  {opt.warn && <span className="sd-warn-tag">高带宽/GPU</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* One-click Bulk Fill */}
        <div className="sd-popover-anchor">
          <button
            type="button"
            className={`sd-btn is-accent${popover === 'bulk' ? ' active' : ''}`}
            onClick={() => setPopover(popover === 'bulk' ? null : 'bulk')}
            title="一键填入当前已开播的主播到副屏网格"
          >
            <Sparkles size={13} />
            <span>一键填入</span>
            <ChevronDown size={11} />
          </button>

          {popover === 'bulk' && (
            <div className="sd-popover" role="menu">
              <div className="sd-popover-title">一键填入已开播主播</div>
              <button
                type="button"
                className="sd-menu-item is-strong"
                onClick={() => {
                  onBulkFill(undefined);
                  setPopover(null);
                }}
              >
                <span>填入全部已开播主播</span>
              </button>
              {selectableGroups.length > 0 && <div className="sd-popover-sep" />}
              {selectableGroups.map((group) => (
                <button
                  key={group}
                  type="button"
                  className="sd-menu-item"
                  onClick={() => {
                    onBulkFill(group);
                    setPopover(null);
                  }}
                >
                  <span>按分组填入：{group}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Dock Preview Quality */}
        <div className="sd-popover-anchor">
          <button
            type="button"
            className={`sd-btn${popover === 'quality' ? ' active' : ''}`}
            onClick={() => setPopover(popover === 'quality' ? null : 'quality')}
            title="副屏预览画质（不影响切到主屏时的画质偏好）"
          >
            <SlidersHorizontal size={13} />
            <span>{qualityLabel}</span>
          </button>

          {popover === 'quality' && (
            <div className="sd-popover" role="menu">
              <div className="sd-popover-title">副屏预览画质</div>
              {(
                [
                  { value: undefined, label: '自动（≥9 格节能 480p）' },
                  { value: 'economy', label: '节能 480p（省带宽/GPU）' },
                  { value: 'balanced', label: '均衡 720p' },
                  { value: 'quality', label: '画质优先（原画/高码率）' },
                ] as Array<{ value: StageQualityMode | undefined; label: string }>
              ).map((opt) => (
                <button
                  key={String(opt.value ?? 'auto')}
                  type="button"
                  className={`sd-menu-item${snapshot?.preferredQuality === opt.value ? ' active' : ''}`}
                  onClick={() => {
                    onSetDockQuality(opt.value);
                    setPopover(null);
                  }}
                >
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="sd-toolbar-right">
        <button
          type="button"
          className={`sd-icon-btn${snapshot?.allVisiblePaused ? ' active' : ''}`}
          onClick={onToggleGlobalPause}
          title={snapshot?.allVisiblePaused ? '全部恢复播放' : '全部暂停'}
        >
          {snapshot?.allVisiblePaused ? <Play size={14} /> : <Pause size={14} />}
        </button>

        <button
          type="button"
          className={`sd-icon-btn${snapshot?.globalMuted ? ' active' : ''}`}
          onClick={onToggleGlobalMute}
          title={snapshot?.globalMuted ? '取消全局静音' : '全局静音'}
        >
          {snapshot?.globalMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
        </button>

        {displays.length >= 2 && (
          <div className="sd-popover-anchor">
            <button
              type="button"
              className={`sd-btn${popover === 'display' ? ' active' : ''}`}
              onClick={() => setPopover(popover === 'display' ? null : 'display')}
              title="切换副屏监看窗所在显示器"
            >
              <Monitor size={13} />
              <span>切屏</span>
            </button>

            {popover === 'display' && (
              <div className="sd-popover sd-popover-right" role="menu">
                <div className="sd-popover-title">移动到目标显示器</div>
                {displays.map((d, idx) => (
                  <button
                    key={d.id}
                    type="button"
                    className={`sd-menu-item${d.isCurrentDockDisplay ? ' active' : ''}`}
                    onClick={() => {
                      onMoveToDisplay(d.id);
                      setPopover(null);
                    }}
                  >
                    <span>
                      {d.label || `显示器 ${idx + 1}`} ({d.bounds.width}×{d.bounds.height})
                    </span>
                    {d.isMainWindowDisplay && <span className="sd-badge-subtle">主窗</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          className={`sd-icon-btn${windowState?.alwaysOnTop ? ' active' : ''}`}
          onClick={onToggleAlwaysOnTop}
          title={windowState?.alwaysOnTop ? '取消窗口置顶' : '副屏窗口置顶'}
        >
          {windowState?.alwaysOnTop ? <PinOff size={14} /> : <Pin size={14} />}
        </button>

        <button
          type="button"
          className={`sd-icon-btn${windowState?.fullScreen ? ' active' : ''}`}
          onClick={onToggleFullScreen}
          title={windowState?.fullScreen ? '退出全屏 (Esc)' : '副屏窗口全屏'}
        >
          {windowState?.fullScreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>

        <button
          type="button"
          className="sd-btn sd-exit-btn"
          onClick={onExitMultiscreen}
          title="关闭副屏窗并无损收回所有画面到主窗口"
        >
          <Undo2 size={13} />
          <span>收回主窗</span>
        </button>
      </div>
    </header>
  );
}

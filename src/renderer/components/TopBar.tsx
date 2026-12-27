import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  AudioLines,
  BarChart3,
  ChevronDown,
  Columns2,
  EyeOff,
  KeyRound,
  LayoutGrid,
  MessageSquare,
  MessageSquareOff,
  MemoryStick,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  PictureInPicture2,
  Pin,
  PinOff,
  Play,
  RotateCcw,
  Rows2,
  Sparkles,
  Sun,
  Tv,
  Volume2,
  VolumeX,
  Wand2,
} from 'lucide-react';
import { CUSTOM_LAYOUT_TEMPLATES } from '../../shared/custom-layout';
import { LAYOUT_CONFIGS, PLATFORM_LIST, formatBossKeyShortcut } from '../../shared/platforms';
import {
  MAX_STAGE_DOCK_SLOTS,
  MIN_STAGE_DOCK_SLOTS,
  resolveStageDockOrder,
} from '../../shared/stage-layout';
import type {
  AppSettings,
  AuthStatusMap,
  CustomLayoutTemplateId,
  CustomSplitDirection,
  DanmakuArea,
  DanmakuMode,
  LayoutMode,
  StageQualityMode,
  ThemeMode,
} from '../../shared/types';
import { DANMAKU_AREA_OPTIONS, DanmakuSettingsPopover } from './DanmakuSettingsPopover';
import { CustomTemplateGlyph, LayoutGlyph } from './LayoutGlyph';
import { LayoutPresetMenu, type LayoutPresetMenuProps } from './LayoutPresetMenu';
import appIconUrl from '../assets/app-icon.png';

interface TopBarProps {
  settings: AppSettings;
  presetMenu: Omit<LayoutPresetMenuProps, 'settings' | 'open' | 'onOpenChange'>;
  closePopoversEpoch?: number;
  authStatus: AuthStatusMap;
  onToggleSidebar: () => void;
  onChangeLayout: (layout: LayoutMode) => void;
  onChangeStageDockCount: (delta: -1 | 1) => void;
  stageMultiscreenEnabled?: boolean;
  stageMultiscreenVisible?: boolean;
  onToggleStageMultiscreen?: () => void;
  onFocusStageDock?: () => void;
  globalPaused: boolean;
  canToggleGlobalPause?: boolean;
  onToggleGlobalPause: () => void;
  onQuickSplitCustom?: (direction: CustomSplitDirection) => void;
  onApplyCustomTemplate?: (templateId: CustomLayoutTemplateId) => void;
  onResetCustomRatios?: () => void;
  canSplitCustomHorizontal?: boolean;
  canSplitCustomVertical?: boolean;
  customSplitBlockedReason?: string;
  onToggleGlobalMute: () => void;
  onToggleAlwaysOnTop: () => void;
  canEnterMiniMode?: boolean;
  onEnterMiniMode: () => void;
  onToggleAutoQuality: () => void;
  onChangeStageQuality: (mode: StageQualityMode) => void;
  onToggleCompactBuffer: () => void;
  onToggleHideGifts: () => void;
  onToggleVolumeNormalize: () => void;
  onToggleDanmaku: () => void;
  onChangeDanmakuArea: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity: (opacity: number) => void;
  onChangeDanmakuFontSize: (size: number) => void;
  onChangeDanmakuSpeed: (speed: number) => void;
  onChangeDanmakuMode: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat: (show: boolean) => void;
  onCycleTheme: () => void;
  onBossHide: () => void;
  watchStatsOpen?: boolean;
  onOpenWatchStats: () => void;
  castOpen?: boolean;
  castListening?: boolean;
  castTvPlaying?: boolean;
  castPendingCount?: number;
  onOpenCastModal: () => void;
  onOpenLoginModal: () => void;
  availableUpdateVersion?: string | null;
  stagedHotUpdateVersion?: string | null;
  onOpenUpdateModal: () => void;
}

const LAYOUT_ORDER: LayoutMode[] = ['1x1', '1x2', '2x1', '1+2', '2x2', 'stage', 'custom'];
const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '暗色',
  system: '跟随系统',
};

function usePopoverDismiss(
  open: boolean,
  ref: React.RefObject<HTMLDivElement | null>,
  close: () => void
) {
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, ref, close]);
}

export function TopBar({
  settings,
  presetMenu,
  closePopoversEpoch = 0,
  authStatus,
  onToggleSidebar,
  onChangeLayout,
  onChangeStageDockCount,
  stageMultiscreenEnabled = false,
  stageMultiscreenVisible = false,
  onToggleStageMultiscreen,
  onFocusStageDock,
  globalPaused,
  canToggleGlobalPause = false,
  onToggleGlobalPause,
  onQuickSplitCustom,
  onApplyCustomTemplate,
  onResetCustomRatios,
  canSplitCustomHorizontal = true,
  canSplitCustomVertical = true,
  customSplitBlockedReason,
  onToggleGlobalMute,
  onToggleAlwaysOnTop,
  canEnterMiniMode = false,
  onEnterMiniMode,
  onToggleAutoQuality,
  onChangeStageQuality,
  onToggleCompactBuffer,
  onToggleHideGifts,
  onToggleVolumeNormalize,
  onToggleDanmaku,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  onCycleTheme,
  onBossHide,
  watchStatsOpen = false,
  onOpenWatchStats,
  castOpen = false,
  castListening = false,
  castTvPlaying = false,
  castPendingCount = 0,
  onOpenCastModal,
  onOpenLoginModal,
  availableUpdateVersion,
  stagedHotUpdateVersion,
  onOpenUpdateModal,
}: TopBarProps) {
  const loggedInCount = PLATFORM_LIST.filter((p) => authStatus[p.id]?.loggedIn).length;
  const dockCount = resolveStageDockOrder(settings).length;
  const [popover, setPopover] = useState<'danmaku' | 'preferences' | 'presets' | 'custom-templates' | null>(null);
  const closePopoversEpochRef = useRef(closePopoversEpoch);
  const dmMenuOpen = popover === 'danmaku';
  const prefsOpen = popover === 'preferences';
  const customTplOpen = popover === 'custom-templates';
  const dmPopoverRef = useRef<HTMLDivElement | null>(null);
  const prefsRef = useRef<HTMLDivElement | null>(null);
  const customTplRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (closePopoversEpochRef.current !== closePopoversEpoch) {
      closePopoversEpochRef.current = closePopoversEpoch;
      setPopover(null);
    }
  }, [closePopoversEpoch]);

  const danmakuArea: DanmakuArea = settings.danmakuArea ?? 'half';
  const danmakuOpacity = settings.danmakuOpacity ?? 0.85;
  const danmakuFontSize = settings.danmakuFontSize ?? 18;
  const danmakuSpeed = settings.danmakuSpeed ?? 1;
  const danmakuMode: DanmakuMode = settings.danmakuMode ?? 'scroll';
  const danmakuBlockKeywords = settings.danmakuBlockKeywords ?? [];
  const danmakuShowSuperChat = settings.danmakuShowSuperChat !== false;
  const theme: ThemeMode = settings.theme ?? 'light';
  const bossKeyShortcut = formatBossKeyShortcut(settings.bossKeyShortcut, window.livehub?.platform);

  const areaLabel =
    danmakuMode === 'chat'
      ? '聊天流'
      : (DANMAKU_AREA_OPTIONS.find((o) => o.id === danmakuArea)?.label ?? '半屏');

  usePopoverDismiss(dmMenuOpen, dmPopoverRef, () => setPopover(null));
  usePopoverDismiss(prefsOpen, prefsRef, () => setPopover(null));
  usePopoverDismiss(customTplOpen, customTplRef, () => setPopover(null));

  const qualityMode = settings.stageQualityMode ?? 'quality';
  const prefsActiveCount = [settings.autoHighestQuality, settings.hideGiftEffects, settings.volumeNormalize,
    settings.compactFlvBuffer, qualityMode !== 'quality'].filter(Boolean).length;

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          className="tb-btn"
          onClick={onToggleSidebar}
          data-tip={settings.sidebarCollapsed ? '展开主播栏' : '收起主播栏'}
          aria-label={settings.sidebarCollapsed ? '展开主播管理栏' : '折叠主播管理栏'}
        >
          {settings.sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </button>

        <div className="brand">
          <span className="brand-prism" aria-hidden="true">
            <img className="brand-icon-img" src={appIconUrl} alt="" draggable={false} />
          </span>
          <span className="brand-name">YourOwn Live</span>
          <span className="brand-chip">PURE</span>
        </div>

        <span className="tb-sep" aria-hidden="true" />

        <div className="layout-group" role="group" aria-label="分屏布局">
          {LAYOUT_ORDER.map((mode) => (
            <button
              key={mode}
              className={`layout-pill ${settings.layout === mode ? 'active' : ''}`}
              onClick={() => onChangeLayout(mode)}
              data-tip={LAYOUT_CONFIGS[mode].description}
              aria-label={LAYOUT_CONFIGS[mode].description}
              aria-pressed={settings.layout === mode}
            >
              <LayoutGlyph mode={mode} />
            </button>
          ))}
        </div>
        <LayoutPresetMenu
          {...presetMenu}
          settings={settings}
          open={popover === 'presets'}
          onOpenChange={(open) => setPopover(open ? 'presets' : null)}
        />
        {settings.layout === 'stage' && (
          <>
            <div className="stage-dock-stepper" role="group" aria-label="副屏数量">
              <button
                type="button"
                className="layout-pill"
                disabled={dockCount <= MIN_STAGE_DOCK_SLOTS}
                onClick={() => onChangeStageDockCount(-1)}
                aria-label="减少副屏"
              >
                −
              </button>
              <span aria-live="polite">1+{dockCount}</span>
              <button
                type="button"
                className="layout-pill"
                disabled={dockCount >= MAX_STAGE_DOCK_SLOTS}
                onClick={() => onChangeStageDockCount(1)}
                aria-label="增加副屏"
              >
                +
              </button>
            </div>
            {onToggleStageMultiscreen && (
              <div className="stage-multiscreen-controls" role="group" aria-label="多屏导播协作">
                <button
                  type="button"
                  className={`layout-pill stage-multiscreen-btn ${stageMultiscreenEnabled ? 'active' : ''}`}
                  onClick={onToggleStageMultiscreen}
                  aria-pressed={stageMultiscreenEnabled}
                  data-tip={
                    stageMultiscreenEnabled
                      ? '关闭副屏导播窗并无损收回至单窗'
                      : '开启多屏协作：在副显示器弹出独立导播监看窗'
                  }
                >
                  <Monitor size={13} />
                  <span>{stageMultiscreenEnabled ? '收回单窗' : '多屏监看'}</span>
                </button>
                {stageMultiscreenEnabled && stageMultiscreenVisible && onFocusStageDock && (
                  <button
                    type="button"
                    className="layout-pill stage-multiscreen-focus-btn"
                    onClick={onFocusStageDock}
                    data-tip="聚焦副屏导播监看窗"
                    aria-label="聚焦副屏导播监看窗"
                  >
                    <PictureInPicture2 size={13} />
                  </button>
                )}
              </div>
            )}
          </>
        )}
        {settings.layout === 'custom' && (
          <div className="custom-layout-toolbar" role="group" aria-label="自定义布局操作">
            <button
              type="button"
              className="layout-pill custom-tb-btn"
              disabled={!canSplitCustomHorizontal}
              onClick={() => onQuickSplitCustom?.('horizontal')}
              data-tip={canSplitCustomHorizontal ? '左右拆分当前画面' : (customSplitBlockedReason || '无法继续拆分')}
              aria-label="左右拆分当前画面"
            >
              <Columns2 size={14} />
            </button>
            <button
              type="button"
              className="layout-pill custom-tb-btn"
              disabled={!canSplitCustomVertical}
              onClick={() => onQuickSplitCustom?.('vertical')}
              data-tip={canSplitCustomVertical ? '上下拆分当前画面' : (customSplitBlockedReason || '无法继续拆分')}
              aria-label="上下拆分当前画面"
            >
              <Rows2 size={14} />
            </button>
            <div className="custom-template-anchor" ref={customTplRef}>
              <button
                type="button"
                className={`layout-pill custom-tb-tpl-btn ${customTplOpen ? 'active' : ''}`}
                aria-haspopup="menu"
                aria-expanded={customTplOpen}
                onClick={() => setPopover(customTplOpen ? null : 'custom-templates')}
                data-tip="自定义快捷模板"
              >
                <LayoutGrid size={13} />
                <span>模板</span>
                <ChevronDown size={11} />
              </button>
              {customTplOpen && (
                <div className="menu-popover custom-template-popover" role="menu" aria-label="自定义布局模板">
                  <div className="menu-popover-title">快捷模板</div>
                  <div className="custom-template-grid">
                    {CUSTOM_LAYOUT_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        role="menuitem"
                        className="custom-template-item"
                        title={tpl.description}
                        onClick={() => {
                          setPopover(null);
                          onApplyCustomTemplate?.(tpl.id);
                        }}
                      >
                        <CustomTemplateGlyph templateId={tpl.id} />
                        <span>{tpl.label}</span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="custom-template-reset"
                    onClick={() => {
                      setPopover(null);
                      onResetCustomRatios?.();
                    }}
                  >
                    <RotateCcw size={13} />
                    <span>重置所有分屏比例</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className={`tb-btn ${globalPaused ? 'active' : ''}`}
          disabled={!canToggleGlobalPause}
          onClick={onToggleGlobalPause}
          aria-pressed={globalPaused}
          data-tip={
            !canToggleGlobalPause
              ? '打开直播间后可全局暂停 / 播放'
              : globalPaused
                ? '已全局暂停 · 点击全部播放'
                : '全局暂停'
          }
          aria-label={globalPaused ? '全局恢复播放' : '全局暂停播放'}
        >
          {globalPaused ? <Play size={16} style={{ marginLeft: 1 }} /> : <Pause size={16} />}
        </button>

        <button
          className={`tb-btn is-danger ${settings.globalMuted ? 'active' : ''}`}
          onClick={onToggleGlobalMute}
          data-tip={settings.globalMuted ? '已全局静音 · 点击恢复' : '全局静音'}
          aria-label="全局一键静音 / 恢复声音"
        >
          {settings.globalMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
        </button>

        <div className="dm-control-anchor" ref={dmPopoverRef}>
          <div className="tb-split">
            <button
              className={`tb-btn ${settings.danmakuEnabled ? '' : 'is-off'}`}
              onClick={onToggleDanmaku}
              data-tip={settings.danmakuEnabled ? `弹幕已开 · ${areaLabel} ${Math.round(danmakuOpacity * 100)}%` : '弹幕已关'}
              aria-label="全局默认开启/隐藏弹幕层"
            >
              {settings.danmakuEnabled ? <MessageSquare size={17} /> : <MessageSquareOff size={17} />}
            </button>
            <button
              className={`tb-btn tb-caret ${dmMenuOpen ? 'active' : ''}`}
              onClick={() => setPopover(dmMenuOpen ? null : 'danmaku')}
              aria-expanded={dmMenuOpen}
              data-tip="弹幕样式"
              aria-label="设置弹幕模式、显示区域、透明度、字号、速度与屏蔽词"
            >
              <ChevronDown size={13} />
            </button>
          </div>

          {dmMenuOpen && (
            <DanmakuSettingsPopover
              variant="topbar"
              area={danmakuArea}
              opacity={danmakuOpacity}
              fontSize={danmakuFontSize}
              speed={danmakuSpeed}
              mode={danmakuMode}
              blockKeywords={danmakuBlockKeywords}
              showSuperChat={danmakuShowSuperChat}
              onChangeArea={onChangeDanmakuArea}
              onChangeOpacity={onChangeDanmakuOpacity}
              onChangeFontSize={onChangeDanmakuFontSize}
              onChangeSpeed={onChangeDanmakuSpeed}
              onChangeMode={onChangeDanmakuMode}
              onChangeBlockKeywords={onChangeDanmakuBlockKeywords}
              onChangeShowSuperChat={onChangeDanmakuShowSuperChat}
            />
          )}
        </div>

        <div className="dm-control-anchor" ref={prefsRef}>
          <button
            className={`tb-btn ${prefsOpen ? 'active' : ''}`}
            onClick={() => setPopover(prefsOpen ? null : 'preferences')}
            aria-expanded={prefsOpen}
            data-tip={`画面偏好 · 已开启 ${prefsActiveCount} 项`}
            aria-label="画面偏好"
          >
            <Wand2 size={17} />
            {prefsActiveCount > 0 && !prefsOpen && <span className="tb-badge" />}
          </button>

          {prefsOpen && (
            <div className="menu-popover playback-preferences" role="menu" aria-label="画面偏好">
              <div className="menu-popover-title">画面偏好</div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={settings.autoHighestQuality}
                className={`menu-switch-row ${settings.autoHighestQuality ? 'on' : ''}`}
                onClick={onToggleAutoQuality}
              >
                <span className="menu-switch-icon">
                  <Tv size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>自动最高画质</strong>
                  <span>进房自动切原画 / 蓝光</span>
                </span>
                <span className={`switch ${settings.autoHighestQuality ? 'on' : ''}`} />
              </button>
              <div className="dock-quality" role="group" aria-label="导播台副屏画质">
                <strong>导播台副屏画质</strong>
                <div className="dock-quality-options">
                  {([['quality', '画质优先'], ['balanced', '均衡'], ['economy', '节能']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={qualityMode === mode}
                      data-quality-mode={mode}
                      onClick={() => onChangeStageQuality(mode)}
                    >{label}</button>
                  ))}
                </div>
                <span>{qualityMode === 'quality' ? '副屏与主屏使用相同的自动选档规则'
                  : `副屏优先 ${qualityMode === 'balanced' ? '720p' : '480p'}，主屏和手选画质不变`}</span>
              </div>
              <button
                type="button"
                role="menuitemcheckbox"
                data-compact-buffer
                aria-checked={Boolean(settings.compactFlvBuffer)}
                className={`menu-switch-row ${settings.compactFlvBuffer ? 'on' : ''}`}
                onClick={onToggleCompactBuffer}
              >
                <span className="menu-switch-icon"><MemoryStick size={15} /></span>
                <span className="menu-switch-text">
                  <strong>精简已播缓存</strong>
                  <span>下次加载 FLV 生效，延迟播放除外</span>
                </span>
                <span className={`switch ${settings.compactFlvBuffer ? 'on' : ''}`} />
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={settings.hideGiftEffects}
                className={`menu-switch-row ${settings.hideGiftEffects ? 'on' : ''}`}
                onClick={onToggleHideGifts}
              >
                <span className="menu-switch-icon">
                  <Sparkles size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>屏蔽礼物特效</strong>
                  <span>隐藏礼物动画、横幅与 PK</span>
                </span>
                <span className={`switch ${settings.hideGiftEffects ? 'on' : ''}`} />
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={Boolean(settings.volumeNormalize)}
                className={`menu-switch-row ${settings.volumeNormalize ? 'on' : ''}`}
                onClick={onToggleVolumeNormalize}
              >
                <span className="menu-switch-icon">
                  <AudioLines size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>跨房音量均衡</strong>
                  <span>自动平衡不同主播声音大小</span>
                </span>
                <span className={`switch ${settings.volumeNormalize ? 'on' : ''}`} />
              </button>
            </div>
          )}
        </div>

        <button
          className={`tb-btn ${castOpen ? 'active' : ''}`}
          onClick={onOpenCastModal}
          data-tip={
            castPendingCount > 0
              ? `大屏投屏 · ${castPendingCount} 台设备请求配对`
              : castTvPlaying
                ? '大屏投屏 · 电视播放中'
                : castListening
                  ? '大屏投屏 · 局域网已开启'
                  : '电视大屏投屏与手机遥控'
          }
          aria-label="电视大屏投屏与手机扫码遥控"
        >
          <Tv size={17} />
          {castPendingCount > 0 ? (
            <span className="tb-badge is-warning" />
          ) : castTvPlaying ? (
            <span className="tb-badge is-success" />
          ) : castListening && !castOpen ? (
            <span className="tb-badge" />
          ) : null}
        </button>

        <button
          className={`tb-btn ${watchStatsOpen ? 'active' : ''}`}
          onClick={onOpenWatchStats}
          data-tip="观看时长统计"
          aria-label="查看各主播观看时长统计与陪伴报告"
        >
          <BarChart3 size={17} />
        </button>

        <button
          className="tb-btn"
          onClick={onCycleTheme}
          data-tip={`外观：${THEME_LABELS[theme]}`}
          aria-label={`当前外观：${THEME_LABELS[theme]}（点击切换 浅色 / 暗色观影 / 跟随系统）`}
        >
          {theme === 'dark' ? <Moon size={17} /> : theme === 'system' ? <Monitor size={17} /> : <Sun size={17} />}
        </button>

        <button
          className="tb-btn"
          disabled={!canEnterMiniMode}
          onClick={onEnterMiniMode}
          data-tip={canEnterMiniMode ? '小窗播放 (P)' : '打开直播间后可开启小窗播放'}
          aria-label="小窗播放"
        >
          <PictureInPicture2 size={17} />
        </button>

        <button
          className={`tb-btn ${settings.alwaysOnTop ? 'active' : ''}`}
          onClick={onToggleAlwaysOnTop}
          data-tip={settings.alwaysOnTop ? '已置顶 · 点击取消' : '窗口置顶'}
          aria-label="窗口置顶"
        >
          {settings.alwaysOnTop ? <Pin size={17} /> : <PinOff size={17} />}
        </button>

        <button
          className="tb-btn"
          onClick={onBossHide}
          data-tip={bossKeyShortcut ? `老板键 ${bossKeyShortcut}` : '老板键（快捷键已禁用）'}
          aria-label="老板键：一键静音并隐藏窗口"
        >
          <EyeOff size={17} />
        </button>

        <span className="tb-sep" aria-hidden="true" />

        {availableUpdateVersion && (
          <button
            className="update-available-pill"
            aria-label={`查看更新 v${availableUpdateVersion}`}
            onClick={onOpenUpdateModal}
            title={availableUpdateVersion === stagedHotUpdateVersion
              ? `v${availableUpdateVersion} 已校验并准备好，点击查看并重启应用`
              : `发现新版本 v${availableUpdateVersion}，点击查看更新详情`}
          >
            <ArrowUpCircle size={14} />
            <span>v{availableUpdateVersion}{availableUpdateVersion === stagedHotUpdateVersion ? ' · 重启更新' : ''}</span>
          </button>
        )}

        <button
          className={`account-btn ${loggedInCount > 0 ? '' : 'is-cta'}`}
          onClick={onOpenLoginModal}
          data-tip="账号登录 · 备份 · 诊断 · 更新"
          data-tip-align="end"
        >
          {loggedInCount > 0 ? (
            <>
              <span className="account-dots" aria-hidden="true">
                {PLATFORM_LIST.map((p) => (
                  <i
                    key={p.id}
                    style={authStatus[p.id]?.loggedIn ? { background: p.color } : undefined}
                  />
                ))}
              </span>
              <span>账号</span>
              <span className="account-count">
                {loggedInCount}/{PLATFORM_LIST.length}
              </span>
            </>
          ) : (
            <>
              <KeyRound size={14} />
              <span>登录解锁原画</span>
            </>
          )}
        </button>
      </div>
    </header>
  );
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Ellipsis, Layers, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import {
  MAX_LAYOUT_PRESETS, matchesLayoutPreset, suggestLayoutPresetName,
  summarizeLayoutPreset, validateLayoutPresetName,
} from '../../shared/layout-presets';
import { LAYOUT_CONFIGS } from '../../shared/platforms';
import { getVisibleSlotCount, getVisualSlotOrder } from '../../shared/stage-layout';
import type { AppSettings, Channel, LayoutPreset, LiveRoomStatus } from '../../shared/types';
import { ConfirmDialog } from './ConfirmDialog';
import { LayoutGlyph } from './LayoutGlyph';

type EditResult = { ok: boolean; error?: string; duplicatePresetId?: string };

export interface LayoutPresetMenuProps {
  settings: AppSettings;
  stageDockOrder: readonly number[];
  channels: readonly Channel[];
  liveStatuses: Record<string, LiveRoomStatus>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplyPreset: (id: string) => void;
  onSavePreset: (name: string, overwriteId?: string) => EditResult;
  onUpdatePreset: (id: string) => EditResult;
  onRenamePreset: (id: string, name: string) => EditResult;
  onDeletePreset: (id: string) => void;
}

export function LayoutPresetMenu(props: LayoutPresetMenuProps) {
  const { settings, stageDockOrder, channels, open, onOpenChange } = props;
  const trigger = useRef<HTMLButtonElement>(null);
  const matches = useMemo(() => new Set(settings.layoutPresets?.filter((preset) =>
    matchesLayoutPreset(settings, stageDockOrder, preset, channels)
  ).map((preset) => preset.id)), [settings, stageDockOrder, channels]);

  return (
    <div className="layout-preset-anchor">
      <button
        ref={trigger}
        className={`tb-btn ${open ? 'active' : ''}`}
        data-tip="看播分组"
        aria-label="看播分组"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <Layers size={17} />
        {!open && matches.size > 0 && <span className="tb-badge" />}
      </button>
      {open && <PresetPanel {...props} matches={matches} trigger={trigger} />}
    </div>
  );
}

type View = { type: 'list' | 'save' } | { type: 'actions' | 'rename'; id: string };
type Confirmation = { action: 'delete' | 'update' | 'overwrite'; preset: LayoutPreset };

function PresetPanel({
  settings, channels, stageDockOrder, liveStatuses, onOpenChange, matches, trigger,
  onApplyPreset, onSavePreset, onUpdatePreset, onRenamePreset, onDeletePreset,
}: LayoutPresetMenuProps & { matches: Set<string>; trigger: React.RefObject<HTMLButtonElement | null> }) {
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const lastFocusedPresetIdRef = useRef<string | null>(null);
  const [view, setView] = useState<View>({ type: 'list' });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const presets = settings.layoutPresets ?? [];
  const saving = view.type === 'save';
  const order = getVisualSlotOrder(settings, stageDockOrder);
  const rooms = order.map((i) => settings.panes[i]).filter((p) => p?.url).map((p) => p.title);
  const layoutName = LAYOUT_CONFIGS[settings.layout].label;
  const emptyHint = !rooms.length ? '请先打开至少一个直播间或网页' : '';
  const disabledHint = emptyHint || (presets.length >= MAX_LAYOUT_PRESETS ? '看播分组已达上限，可更新已有分组' : '');
  const validation = validateLayoutPresetName(name, presets, view.type === 'rename' ? view.id : undefined);
  const duplicate = saving && !validation.ok && validation.reason === 'duplicate'
    ? presets.find((p) => p.id === validation.duplicatePresetId) : undefined;
  const feedback = error || (validation.ok ? '' : validation.message);

  function close() {
    onOpenChange(false);
    trigger.current?.focus();
  }

  function back() {
    setError('');
    setView({ type: 'list' });
  }

  useLayoutEffect(() => {
    if (input.current) {
      input.current.focus();
      input.current.select();
    } else if (view.type === 'actions') {
      panel.current?.querySelector<HTMLButtonElement>('.preset-actions button:enabled')?.focus();
    } else if (view.type === 'list' && lastFocusedPresetIdRef.current) {
      const button = panel.current?.querySelector<HTMLButtonElement>(
        `button[data-preset-more="${CSS.escape(lastFocusedPresetIdRef.current)}"]`
      );
      (button ?? panel.current)?.focus();
    } else {
      panel.current?.focus({ preventScroll: true });
    }
  }, [view]);

  useEffect(() => {
    if (confirmation) return;
    const outside = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest('.confirm-backdrop') ||
          panel.current?.contains(target) || trigger.current?.contains(target)) return;
      onOpenChange(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (view.type === 'list') close();
      else back();
    };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [confirmation, view, onOpenChange, trigger]);

  function submit() {
    if (!validation.ok) return;
    const result = view.type === 'rename' ? onRenamePreset(view.id, name) : onSavePreset(name);
    if (!result.ok) setError(result.error ?? '保存失败');
    else back();
  }

  function confirm() {
    if (!confirmation) return;
    const { action, preset } = confirmation;
    setConfirmation(null);
    if (action === 'delete') onDeletePreset(preset.id);
    else {
      const result = action === 'overwrite' ? onSavePreset(preset.name, preset.id) : onUpdatePreset(preset.id);
      if (!result.ok) {
        setError(result.error ?? '更新失败');
        return;
      }
    }
    back();
  }

  const editor = (
    <form className="preset-editor" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="preset-edit-row">
        <input
          ref={input}
          className="text-input"
          aria-label="看播分组名称"
          placeholder="输入看播分组名称"
          value={name}
          onChange={(e) => { setName(e.target.value); setError(''); }}
          onKeyDown={(e) => { if (e.nativeEvent.isComposing) e.stopPropagation(); }}
        />
        {saving ? (
          <button className="primary-btn" disabled={!validation.ok || !!disabledHint}>保存</button>
        ) : (
          <>
            <button className="icon-btn" aria-label="确认重命名" disabled={!validation.ok}><Check size={15} /></button>
            <button type="button" className="icon-btn" aria-label="取消重命名" onClick={back}><X size={15} /></button>
          </>
        )}
      </div>
      {feedback && <div className="preset-error" role="alert">{feedback}</div>}
      {duplicate && (
        <button type="button" className="icon-btn" disabled={!!emptyHint}
          onClick={() => setConfirmation({ action: 'overwrite', preset: duplicate })}>覆盖同名分组</button>
      )}
    </form>
  );

  return (
    <>
      <div
        className="menu-popover layout-preset-popover"
        ref={panel}
        role="dialog"
        aria-label="看播分组"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') e.stopPropagation();
          if (e.key !== 'Tab') return;
          const controls = e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input');
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (!first || e.target === panel.current || e.target === (e.shiftKey ? first : last)) {
            e.preventDefault();
            (e.shiftKey ? last : first)?.focus();
          }
        }}
      >
        <div className="preset-heading">
          {saving && <button aria-label="返回看播分组" onClick={back}><ArrowLeft size={16} /></button>}
          <strong>{saving ? '保存当前布局' : '看播分组'}</strong>
          {!saving && <span>{presets.length}/{MAX_LAYOUT_PRESETS}</span>}
          {!saving && <button aria-label="关闭看播分组" onClick={close}><X size={15} /></button>}
        </div>
        {saving ? (
          <>
            <div className="preset-preview">
              <LayoutGlyph mode={settings.layout} />
              <div><strong>{layoutName}</strong><div>{rooms.join(' · ')}</div></div>
            </div>
            {editor}
          </>
        ) : (
          <button
            className="primary-btn preset-save"
            disabled={!!disabledHint}
            title={disabledHint}
            onClick={() => {
              setName(suggestLayoutPresetName(settings, stageDockOrder, channels, presets));
              setError('');
              setView({ type: 'save' });
            }}
          >
            <Plus size={15} />保存当前布局
          </button>
        )}
        {disabledHint && <div className="preset-hint">{disabledHint}</div>}
        {!saving && (presets.length === 0 ? (
          <div className="preset-empty">
            <strong>还没有看播分组</strong>
            <p>保存当前分屏中的直播间、排列方式和声音设置，方便下次一键打开。</p>
          </div>
        ) : (
          <div className="preset-list">
            {presets.map((preset) => {
              const { id } = preset;
              const current = matches.has(id);
              const actions = view.type === 'actions' && view.id === id;
              const summary = summarizeLayoutPreset(preset, channels, liveStatuses);
              const preview = summary.stageMainTitle
                ? `主屏 ${summary.stageMainTitle} · ${getVisibleSlotCount(preset) - 1} 副屏`
                : preset.layout === 'custom'
                  ? `自定义 · ${summary.roomCount} 个画面${summary.titles.length > 0 ? `（${summary.titles.slice(0, 3).join(' · ')}${summary.titles.length > 3 ? '…' : ''}）` : ''}`
                  : summary.titles.join(' · ');
              return (
                <div className={`preset-card ${current ? 'is-current' : ''}`} key={id}>
                  {view.type === 'rename' && view.id === id ? editor : (
                    <div className="preset-row">
                      <button className="preset-open" title={`${preset.name}\n${preview}`}
                        onClick={() => { close(); onApplyPreset(id); }}>
                        <LayoutGlyph mode={preset.layout} />
                        <span className="preset-info">
                          <span><strong>{preset.name}</strong>{current && <em>当前</em>}</span>
                          <span>
                            <span>{preview}</span>
                            <small>{summary.liveCount !== undefined
                              ? `${summary.liveCount}/${summary.liveTotal} 开播` : `${summary.roomCount} 个画面`}</small>
                          </span>
                        </span>
                      </button>
                      <button className="preset-more" data-preset-more={id} aria-label={`${preset.name} 的更多操作`} aria-expanded={actions}
                        onClick={() => {
                          lastFocusedPresetIdRef.current = id;
                          setError('');
                          setView(actions ? { type: 'list' } : { type: 'actions', id });
                        }}>
                        <Ellipsis size={16} />
                      </button>
                    </div>
                  )}
                  {actions && (
                    <div className="preset-actions">
                      <button disabled={!!emptyHint} title={emptyHint}
                        onClick={() => setConfirmation({ action: 'update', preset })}>
                        <RefreshCw size={12} />用当前布局更新
                      </button>
                      <button onClick={() => { lastFocusedPresetIdRef.current = id; setName(preset.name); setError(''); setView({ type: 'rename', id }); }}>
                        <Pencil size={12} />重命名
                      </button>
                      <button className="preset-delete" onClick={() => setConfirmation({ action: 'delete', preset })}>
                        <Trash2 size={12} />删除看播分组
                      </button>
                      {error && <div className="preset-error" role="alert">{error}</div>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {confirmation && (
        <ConfirmDialog
          title={`${confirmation.action === 'delete' ? '删除看播分组' : '更新看播分组'}「${confirmation.preset.name}」？`}
          description={confirmation.action === 'delete' ? '删除后不可恢复，但已收藏的主播不会被删除。'
            : <div className="preset-confirm-description">使用当前{layoutName}（{rooms.join(' · ')}）更新「{confirmation.preset.name}」？原有房间和排列方式将被替换。</div>}
          confirmText={confirmation.action === 'delete' ? '删除看播分组' : '确认更新'}
          danger={confirmation.action === 'delete'}
          onCancel={() => setConfirmation(null)}
          onConfirm={confirm}
        />
      )}
    </>
  );
}

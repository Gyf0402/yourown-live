import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import {
  VOLUME_BOOST_PRESETS,
  VOLUME_MAX_PERCENT,
  formatVolumePercent,
  isVolumeBoosted,
  parseCustomVolumePercent,
} from '../../shared/volume';

interface VolumeBoostPopoverProps {
  volume: number;
  muted: boolean;
  padMode?: boolean;
  onSelectVolume: (targetVolume: number, options?: { clampedNotice?: boolean }) => void;
  onClose: () => void;
}

export function VolumeBoostPopover({
  volume,
  muted,
  padMode = false,
  onSelectVolume,
  onClose,
}: VolumeBoostPopoverProps) {
  const [customInput, setCustomInput] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'error' | 'hint'; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const firstPresetRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    firstPresetRef.current?.focus();
  }, []);

  const displayPercent = muted ? 0 : formatVolumePercent(volume);
  const rawPercent = formatVolumePercent(volume);
  const boosted = !muted && isVolumeBoosted(volume);
  const canReset = muted || rawPercent !== 100;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseCustomVolumePercent(customInput);
    if (!parsed.ok) {
      setFeedback({ type: 'error', text: parsed.error });
      return;
    }
    if (parsed.clamped) {
      setCustomInput(String(parsed.percent));
      setFeedback({
        type: 'hint',
        text: `超出安全上限，已自动限制为 ${VOLUME_MAX_PERCENT}%`,
      });
    } else {
      setFeedback(null);
    }
    onSelectVolume(parsed.volume, { clampedNotice: parsed.clamped });
  };

  return (
    <div
      className={`dm-style-popover player-popover volume-boost-popover${padMode ? ' is-pad' : ''}`}
      role="dialog"
      aria-label="音量增强"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="volume-boost-head">
        <div className="volume-boost-title-wrap">
          <span className="volume-boost-title">音量增强</span>
          <span className={`volume-boost-current${boosted ? ' is-boosted' : ''}`}>
            {displayPercent}%
          </span>
        </div>
        {canReset && (
          <button
            type="button"
            className="volume-boost-reset-btn"
            onClick={() => {
              setFeedback(null);
              onSelectVolume(1);
            }}
            title="还原至 100% 标准音量"
          >
            <RotateCcw size={11} />
            <span>还原 100%</span>
          </button>
        )}
      </div>

      <div className="volume-boost-presets" role="group" aria-label="音量增强快捷档位">
        {VOLUME_BOOST_PRESETS.map((preset, idx) => {
          const pct = Math.round(preset * 100);
          const active = !muted && rawPercent === pct;
          return (
            <button
              key={pct}
              ref={idx === 0 ? firstPresetRef : undefined}
              type="button"
              className={`volume-boost-preset-btn${active ? ' active' : ''}${
                preset > 1 ? ' is-boost-preset' : ''
              }`}
              aria-pressed={active}
              onClick={() => {
                setFeedback(null);
                onSelectVolume(preset);
              }}
            >
              {pct}%
            </button>
          );
        })}
      </div>

      <form className="volume-boost-custom-row" noValidate onSubmit={handleSubmit}>
        <div className="volume-boost-input-wrap">
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            className="text-input volume-boost-input"
            value={customInput}
            placeholder="如 120 / 180"
            aria-label="自定义音量百分比"
            onChange={(e) => {
              setCustomInput(e.target.value);
              if (feedback) setFeedback(null);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              }
            }}
          />
          <span className="volume-boost-unit" aria-hidden="true">
            %
          </span>
        </div>
        <button
          type="submit"
          className="volume-boost-apply-btn"
          onPointerDown={(event) => {
            if (padMode && document.activeElement === inputRef.current) {
              event.preventDefault();
            }
          }}
        >
          应用
        </button>
      </form>

      {feedback && (
        <div
          className={`volume-boost-feedback ${feedback.type === 'error' ? 'is-error' : 'is-hint'}`}
          role={feedback.type === 'error' ? 'alert' : 'status'}
        >
          {feedback.text}
        </div>
      )}

      <div className={`volume-boost-footnote${boosted ? ' is-boosted' : ''}`}>
        {boosted
          ? `已开启防破音限幅保护 · 最高支持 ${VOLUME_MAX_PERCENT}%`
          : `超过 100% 需二次确认 · 最高支持 ${VOLUME_MAX_PERCENT}%`}
      </div>
    </div>
  );
}

interface VolumeBoostConfirmDialogProps {
  targetVolume: number;
  clampedNotice?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function VolumeBoostConfirmDialog({
  targetVolume,
  clampedNotice = false,
  onConfirm,
  onCancel,
}: VolumeBoostConfirmDialogProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  const targetPercent = formatVolumePercent(targetVolume);

  useEffect(() => {
    const opener =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    cancelRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancelRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const first = cancelRef.current;
        const last = confirmRef.current;
        if (!first || !last) return;
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !cardRef.current?.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !cardRef.current?.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  const portalTarget =
    typeof document !== 'undefined' ? (document.fullscreenElement ?? document.body) : null;

  return createPortal(
    <div
      className="modal-backdrop confirm-backdrop volume-boost-confirm-backdrop"
      onMouseDown={() => onCancelRef.current()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div
        ref={cardRef}
        className="modal-card confirm-card volume-boost-confirm-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="volume-boost-confirm-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="confirm-icon volume-boost-confirm-icon">
          <AlertTriangle size={22} />
        </div>
        <div className="confirm-body">
          <div id="volume-boost-confirm-title" className="confirm-title">
            确认将音量增强至 {targetPercent}%？
          </div>
          <div className="confirm-desc">
            音量超过 100% 将通过音频增益放大输出（安全上限 {VOLUME_MAX_PERCENT}%，已启用防破音限幅）。请留意耳机与扬声器音量，避免损伤听力。
            {clampedNotice && (
              <div className="volume-boost-confirm-clamped">
                输入值超出上限，已自动限制为 {VOLUME_MAX_PERCENT}%。
              </div>
            )}
          </div>
        </div>
        <div className="confirm-actions">
          <button
            ref={cancelRef}
            type="button"
            className="confirm-btn cancel"
            onClick={() => onCancelRef.current()}
          >
            取消
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="confirm-btn primary volume-boost-confirm-btn"
            onClick={onConfirm}
          >
            确认增强
          </button>
        </div>
      </div>
    </div>,
    portalTarget as Element
  );
}

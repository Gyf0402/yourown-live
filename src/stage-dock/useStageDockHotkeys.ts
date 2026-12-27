import { useEffect } from 'react';
import type { StageDockSlotProjection } from '../shared/stage-dock-protocol';

export interface UseStageDockHotkeysParams {
  enabled: boolean;
  pageSlots: ReadonlyArray<number>;
  slotMap: ReadonlyMap<number, StageDockSlotProjection>;
  pageIndex: number;
  pageCount: number;
  pickerOpen: boolean;
  fullScreen: boolean;
  onPromoteSlot: (slotIndex: number, bindingGeneration: number) => void;
  onChangePage: (nextPage: number) => void;
  onCloseOverlay: () => void;
  onExitFullScreen: () => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

/**
 * Window-scoped hotkeys for StageDock:
 * - Digits `1`–`9`: immediately promote the 1st–9th real slot on the CURRENT page to Main.
 * - `PageUp` / `PageDown`: flip dock pages.
 * - `Escape`: dismiss picker/popovers or exit dock fullscreen.
 * Never registers global shortcuts so Main Window's `1`–`9` solo hotkeys stay conflict-free.
 */
export function useStageDockHotkeys({
  enabled,
  pageSlots,
  slotMap,
  pageIndex,
  pageCount,
  pickerOpen,
  fullScreen,
  onPromoteSlot,
  onChangePage,
  onCloseOverlay,
  onExitFullScreen,
}: UseStageDockHotkeysParams): void {
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;

      if (e.key === 'Escape') {
        if (pickerOpen) {
          e.preventDefault();
          onCloseOverlay();
          return;
        }
        if (fullScreen) {
          e.preventDefault();
          onExitFullScreen();
        }
        return;
      }

      if (pickerOpen || isEditableElement(e.target)) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

      if (e.key >= '1' && e.key <= '9') {
        if (e.repeat) return;
        const idx = Number(e.key) - 1;
        const slotIndex = pageSlots[idx];
        if (slotIndex === undefined) return;
        const slot = slotMap.get(slotIndex);
        if (!slot || (!slot.channelId && !slot.roomId && !slot.platform)) return;
        e.preventDefault();
        onPromoteSlot(slotIndex, slot.bindingGeneration);
        return;
      }

      if (e.key === 'PageUp' && pageCount > 1) {
        e.preventDefault();
        onChangePage(Math.max(0, pageIndex - 1));
      } else if (e.key === 'PageDown' && pageCount > 1) {
        e.preventDefault();
        onChangePage(Math.min(pageCount - 1, pageIndex + 1));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    enabled,
    pageSlots,
    slotMap,
    pageIndex,
    pageCount,
    pickerOpen,
    fullScreen,
    onPromoteSlot,
    onChangePage,
    onCloseOverlay,
    onExitFullScreen,
  ]);
}

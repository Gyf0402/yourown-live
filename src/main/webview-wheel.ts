import { webFrameMain, type WebContents } from 'electron';
import type { WebviewPointerRelayInput } from '../shared/pane-pointer-idle';

export function attachWebviewWheel(
  guestContents: WebContents,
  onWheel: (input: WebviewPointerRelayInput) => void
): () => void {
  const handleInputEvent = (_event: Electron.Event, input: Electron.InputEvent) => {
    if (input.type !== 'mouseWheel' && input.type !== 'gestureScrollUpdate') return;
    const { type, x, y, globalX, globalY } = input as WebviewPointerRelayInput;
    onWheel({ type, x, y, globalX, globalY });
  };

  // Chromium routes wheel input directly to out-of-process frames. Observe their
  // document without enabling Node or running our privileged preload in subframes.
  const handleFrameNavigation = (
    _event: Electron.Event, _url: string, _code: number, _status: string,
    isMainFrame: boolean, processId: number, routingId: number
  ) => {
    if (isMainFrame || guestContents.isDestroyed()) return;
    const top = guestContents.mainFrame;
    if (processId === top.processId) return;
    const frame = webFrameMain.fromId(processId, routingId);
    if (!frame || frame.isDestroyed() || frame.top !== top) return;
    const origin = top.origin;
    if (!/^https?:\/\//.test(origin)) return;
    void frame.executeJavaScript(`(() => {
      window.addEventListener('wheel', event => {
        if (event.isTrusted) window.top.postMessage('livehub:frame-wheel', ${JSON.stringify(origin)});
      }, { capture: true, passive: true });
    })()`).catch(() => {
      // The frame may already have navigated or detached.
    });
  };
  const handleFrameWheel = (event: Electron.IpcMainEvent) => {
    if (!guestContents.isDestroyed() && event.senderFrame === guestContents.mainFrame) {
      onWheel({ type: 'mouseWheel' });
    }
  };

  guestContents.on('input-event', handleInputEvent);
  guestContents.on('did-frame-navigate', handleFrameNavigation);
  guestContents.ipc.on('livehub:frame-wheel', handleFrameWheel);
  return () => {
    guestContents.removeListener('input-event', handleInputEvent);
    guestContents.removeListener('did-frame-navigate', handleFrameNavigation);
    guestContents.ipc.removeListener('livehub:frame-wheel', handleFrameWheel);
  };
}

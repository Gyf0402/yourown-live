import { contextBridge, ipcRenderer } from 'electron';
import type {
  StageCommandEnvelope,
  StageCommandResult,
  StageDisplayInfo,
  StageDockBridgeAPI,
  StageDockDragSessionEvent,
  StageDockDropTarget,
  StageDockLibrarySnapshot,
  StageDockLiveStatusPatch,
  StageDockPreviewStreamRequest,
  StageDockSnapshot,
  StageDockWindowCommand,
  StageDockWindowStateInfo,
} from '../shared/stage-dock-protocol';
import type { ActiveWatchPanePayload, DirectStreamResult } from '../shared/types';

const stageDockApi: StageDockBridgeAPI = {
  platform: process.platform,
  ready: () => ipcRenderer.invoke('stage-dock:ready'),
  onSnapshot: (listener: (snapshot: StageDockSnapshot) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: StageDockSnapshot) => {
      listener(snapshot);
    };
    ipcRenderer.on('stage-dock:snapshot', wrapped);
    return () => ipcRenderer.removeListener('stage-dock:snapshot', wrapped);
  },
  onLibrarySync: (listener: (library: StageDockLibrarySnapshot) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, library: StageDockLibrarySnapshot) => {
      listener(library);
    };
    ipcRenderer.on('stage-dock:library', wrapped);
    return () => ipcRenderer.removeListener('stage-dock:library', wrapped);
  },
  onLiveStatusesSync: (listener: (packet: StageDockLiveStatusPatch) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, packet: StageDockLiveStatusPatch) => {
      listener(packet);
    };
    ipcRenderer.on('stage-dock:live-statuses', wrapped);
    return () => ipcRenderer.removeListener('stage-dock:live-statuses', wrapped);
  },
  onWindowStateChanged: (listener: (state: StageDockWindowStateInfo) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: StageDockWindowStateInfo) => {
      listener(state);
    };
    ipcRenderer.on('stage-dock:window-state', wrapped);
    return () => ipcRenderer.removeListener('stage-dock:window-state', wrapped);
  },
  dispatch: (envelope: StageCommandEnvelope): Promise<StageCommandResult> =>
    ipcRenderer.invoke('stage-dock:dispatch', envelope),
  acquirePlaybackLease: (req) => ipcRenderer.invoke('stage-dock:acquire-lease', req),
  releasePlaybackLease: (leaseId: string) =>
    ipcRenderer.invoke('stage-dock:release-lease', leaseId),
  onRevokeLeases: (listener: (leaseIds: string[], reason: string) => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: { leaseIds: string[]; reason: string }
    ) => {
      if (payload && Array.isArray(payload.leaseIds)) {
        listener(payload.leaseIds, payload.reason || 'revoked');
      }
    };
    ipcRenderer.on('stage-dock:revoke-leases', wrapped);
    return () => ipcRenderer.removeListener('stage-dock:revoke-leases', wrapped);
  },
  requestPreviewStream: (req: StageDockPreviewStreamRequest): Promise<DirectStreamResult> =>
    ipcRenderer.invoke('stage-dock:request-preview-stream', req),
  cancelPreviewTag: (tag: string): Promise<void> =>
    ipcRenderer.invoke('stage-dock:cancel-preview-tag', tag),
  reportWatchStats: (
    leaseId: string,
    slotIndex: number,
    payload: ActiveWatchPanePayload | null
  ): Promise<void> =>
    ipcRenderer.invoke('stage-dock:report-watch-stats', leaseId, slotIndex, payload),
  onDragSession: (listener: (event: StageDockDragSessionEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, ev: StageDockDragSessionEvent) => {
      listener(ev);
    };
    ipcRenderer.on('stage-dock:drag-session', wrapped);
    return () => ipcRenderer.removeListener('stage-dock:drag-session', wrapped);
  },
  commitCrossWindowDrop: (payload: {
    dragId: string;
    target: StageDockDropTarget;
    expectedLayoutRevision: number;
    sessionId: string;
  }): Promise<StageCommandResult> =>
    ipcRenderer.invoke('stage-dock:commit-drop', payload),
  listDisplays: (): Promise<StageDisplayInfo[]> =>
    ipcRenderer.invoke('stage-dock:list-displays'),
  controlWindow: (command: StageDockWindowCommand): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('stage-dock:control-window', command),
};

contextBridge.exposeInMainWorld('stageDock', stageDockApi);

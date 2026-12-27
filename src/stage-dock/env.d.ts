import type { StageDockBridgeAPI } from '../shared/stage-dock-protocol';

declare global {
  interface Window {
    stageDock?: StageDockBridgeAPI;
  }
}

export {};

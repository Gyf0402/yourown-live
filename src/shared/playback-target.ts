import { isLivePlatform, parseLiveInput } from './platforms';
import { getStreamerWatchKey } from './watch-stats';
import type { ChannelPlatform, PaneViewMode, PlatformId } from './types';

export interface ParsedPlaybackTarget {
  platform: PlatformId;
  roomId: string;
  roomKey: string;
}

export interface DirectEligibilityInput {
  url: string | null | undefined;
  platform: ChannelPlatform | null | undefined;
  mode: PaneViewMode;
}

/**
 * Parses a pane's target URL/platform into a canonical live room target, or `null` for
 * empty/web/unrecognized entries. Shared across main process, main window, and StageDock.
 */
export function resolveParsedPlaybackTarget(
  url: string | null | undefined,
  platform: ChannelPlatform | null | undefined
): ParsedPlaybackTarget | null {
  if (!url || platform === 'web') return null;
  const parsed = parseLiveInput(url, platform ?? undefined);
  if (!parsed.ok || !isLivePlatform(parsed.platform)) return null;
  return {
    platform: parsed.platform,
    roomId: parsed.roomId,
    roomKey: getStreamerWatchKey(parsed.platform, parsed.roomId),
  };
}

/**
 * Determines whether a slot can use MSE DirectPlayer (rather than WebView / web status card).
 */
export function isDirectStreamTargetEligible(input: DirectEligibilityInput): boolean {
  if (!input.url || input.platform === 'web' || input.mode !== 'pure') return false;
  const parsed = resolveParsedPlaybackTarget(input.url, input.platform);
  if (!parsed) return false;
  if (parsed.roomId === 'home') return false;
  if (parsed.platform !== 'xiaohongshu' && input.url.includes('/user/')) return false;
  return true;
}

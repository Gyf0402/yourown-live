// The player samples every 1.5s. Only shorten the initial wait on a silent FLV connection.
export function startupTimeoutTicks(input: {
  flv: boolean;
  played: boolean;
  delaySeconds: number;
  lastProgressTick: number;
}): number {
  if (!input.flv || input.played || input.delaySeconds > 0) return 5;
  // Allow another 4.5s after a burst of data, with a hard cap for undecodable streams.
  return Math.min(12, input.lastProgressTick + 3);
}

export function flvBackBuffer(compact: boolean, delaySeconds: number, customLoader: boolean) {
  // Most live streams don't expose a reliable keyframe index. Leave room for 16s GOPs.
  if (compact && delaySeconds === 0 && !customLoader) {
    return { autoCleanupMaxBackwardDuration: 30, autoCleanupMinBackwardDuration: 18 };
  }
  return { autoCleanupMaxBackwardDuration: 45, autoCleanupMinBackwardDuration: 25 };
}

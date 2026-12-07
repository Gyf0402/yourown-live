import { WatchStatsTracker } from '../shared/watch-stats-tracker';

export type { ActiveLiveWatchSnapshot, WatchStatsTrackerOptions } from '../shared/watch-stats-tracker';
export { WatchStatsTracker };

export const watchStatsTracker = new WatchStatsTracker();

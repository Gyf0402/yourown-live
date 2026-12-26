/**
 * Centralized physical slot and layout tree limits shared across layout modules
 * without introducing circular imports between `stage-layout` and `custom-layout`.
 */
export const BASE_PANE_SLOTS = 4;
export const MAX_PANE_SLOTS = BASE_PANE_SLOTS;
/** Legacy v0.1.25 / v0.1.26 desktop slot ceiling kept for downgrade compatibility backups. */
export const LEGACY_EXTENDED_PANE_SLOTS = 24;
/** Desktop physical pane ceiling: 1 stage main + up to 81 dock slots (9x9 grid). */
export const MAX_DESKTOP_PANE_SLOTS = 82;
export const MAX_STAGE_DOCK_SLOTS = MAX_DESKTOP_PANE_SLOTS - 1;

/** Custom BSP tree limits remain strictly independent of desktop stage slot count. */
export const MAX_CUSTOM_LEAVES = 16;
export const MAX_CUSTOM_DEPTH = 8;
export const MAX_CUSTOM_NODES = 31;

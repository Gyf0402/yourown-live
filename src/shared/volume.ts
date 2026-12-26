export const VOLUME_MIN = 0;
export const VOLUME_NORMAL_MAX = 1;
export const VOLUME_MAX = 2; // 安全上限 200%
export const VOLUME_MAX_PERCENT = 200;
export const VOLUME_BOOST_PRESETS = [1, 1.25, 1.5, 2] as const;

/** 校验并钳制音量倍率到 [0, VOLUME_MAX]，保留 2 位小数（1% 精度） */
export function clampVolume(value: unknown, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.max(VOLUME_MIN, Math.min(VOLUME_MAX, value));
  return Math.round(clamped * 100) / 100;
}

/** 供 HTMLVideoElement.volume 使用，永不超过 1，避免 IndexSizeError */
export function toNativeMediaVolume(volume: number): number {
  return Math.max(VOLUME_MIN, Math.min(VOLUME_NORMAL_MAX, clampVolume(volume, 1)));
}

/** 供 Web Audio boostGain.gain 使用：<= 1 时为 1，> 1 时为实际增强倍率 */
export function toVolumeBoostGain(volume: number): number {
  const v = clampVolume(volume, 1);
  return v > VOLUME_NORMAL_MAX ? v : 1;
}

export function isVolumeBoosted(volume: number): boolean {
  return clampVolume(volume, 1) > VOLUME_NORMAL_MAX;
}

export function formatVolumePercent(volume: number): number {
  return Math.round(clampVolume(volume, 1) * 100);
}

/**
 * 判定本次调音是否需要弹窗确认：
 * 仅当从 <= 100%（含静音态等效 0%）跨越到 > 100% 时返回 true；
 * 已在 > 100% 增强区间内继续调整（如 101% -> 120%）返回 false。
 */
export function needsVolumeBoostConfirm(
  currentVolume: number,
  targetVolume: number,
  currentMuted = false
): boolean {
  const effectiveCurrent = currentMuted ? 0 : clampVolume(currentVolume, 1);
  const clampedTarget = clampVolume(targetVolume, 1);
  return effectiveCurrent <= VOLUME_NORMAL_MAX && clampedTarget > VOLUME_NORMAL_MAX;
}

/** 解析用户输入的自定义百分比（允许带或不带 %，四舍五入至 1%，上限 200%） */
export function parseCustomVolumePercent(raw: string):
  | { ok: true; volume: number; percent: number; clamped: boolean }
  | { ok: false; error: string } {
  const cleaned = raw.trim().replace(/[%％\s]+$/u, '');
  if (!cleaned || !/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, error: '请输入有效数字' };
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false, error: '音量不能小于 0%' };
  }
  const rounded = Math.round(parsed);
  const clamped = rounded > VOLUME_MAX_PERCENT;
  const percent = Math.min(VOLUME_MAX_PERCENT, rounded);
  return { ok: true, volume: clampVolume(percent / 100, 1), percent, clamped };
}

/** 滚轮/方向键步进：<=100% 步进 5% 且封顶 100% 防误触；已增强(>100%)时步进 10% 至最高 200% */
export function stepVolumeByDelta(currentVolume: number, direction: 1 | -1): number {
  const curPercent = formatVolumePercent(currentVolume);
  if (curPercent > 100) {
    const nextPercent = Math.min(VOLUME_MAX_PERCENT, Math.max(100, curPercent + direction * 10));
    return clampVolume(nextPercent / 100, VOLUME_NORMAL_MAX);
  }
  if (direction > 0 && curPercent >= 100) return VOLUME_NORMAL_MAX;
  const nextPercent = Math.max(0, Math.min(100, curPercent + direction * 5));
  return clampVolume(nextPercent / 100, VOLUME_NORMAL_MAX);
}

import type { DirectStreamRequest } from '../shared/types';

interface Tier {
  id: string;
  label: string;
  resolution?: string;
}

// Platform IDs are opaque. Prefer the short side of the advertised video dimensions
// (including portrait rooms), then an explicit P label, then approximate display names.
function estimateHeight({ label, resolution }: Tier): number | undefined {
  const dims = /(\d{3,4})\s*[x×*]\s*(\d{3,4})/i.exec(resolution || label);
  if (dims) return Math.min(Number(dims[1]), Number(dims[2]));
  const pixels = /(?:^|\D)(\d{3,4})\s*p/i.exec(label);
  if (pixels) return Number(pixels[1]);
  if (/原画|蓝光|[248]k\b/i.test(label)) return undefined;
  if (/超清/.test(label)) return 720;
  if (/高清/.test(label)) return 480;
  if (/标清|流畅/.test(label)) return 360;
  return undefined;
}

/** Tiers must already be playable and in the platform's descending preference order. */
export function previewTier<T extends Tier>(
  target: DirectStreamRequest['previewHeight'], tiers: readonly T[]
): T | undefined {
  if (!target) return undefined;
  const video = tiers.filter(t => t.id !== 'ao' && !/仅音频|纯音频/.test(t.label));
  let best: T | undefined;
  let distance = Infinity;
  for (const tier of video) {
    const height = estimateHeight(tier);
    if (!height) continue;
    const diff = Math.abs(height - target);
    if (diff < distance || (diff === distance && height <= target)) {
      best = tier;
      distance = diff;
    }
  }
  if (best || video.length < 2) return best ?? video[0];
  return target === 480 ? video.at(-1) : video[Math.max(1, video.length - 2)];
}

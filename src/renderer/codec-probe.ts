let cachedMseHevc: boolean | null = null;

/**
 * Probes whether Chromium's MediaSource Extensions (MSE) pipeline supports HEVC (H.265) fMP4
 * playback (used by both mpegts.js Enhanced/CodecID-12 FLV transmuxing and hls.js fMP4).
 */
export function supportsMseHevc(): boolean {
  if (cachedMseHevc !== null) return cachedMseHevc;
  try {
    if (typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
      cachedMseHevc = false;
      return false;
    }
    cachedMseHevc =
      MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
    return cachedMseHevc;
  } catch {
    cachedMseHevc = false;
    return false;
  }
}

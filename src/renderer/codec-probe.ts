import type { ClientCodecCapabilities, CodecProbeResult } from '../shared/types';

let cachedMseHevc: boolean | null = null;
let cachedProbe: CodecProbeResult | null = null;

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
      MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L150.B0"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"');
    return cachedMseHevc;
  } catch {
    cachedMseHevc = false;
    return false;
  }
}

export function probeCodecCapabilities(): CodecProbeResult {
  if (cachedProbe) return cachedProbe;

  const v = document.createElement('video');
  const h264 = Boolean(v.canPlayType('video/mp4; codecs="avc1.42E01E"'));
  const hevc = Boolean(
    v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
      v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"')
  );
  const av1 = Boolean(v.canPlayType('video/mp4; codecs="av01.0.04M.08"'));

  const hasMse = typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function';
  const mseH264 = hasMse && MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"');
  const mseHevc = supportsMseHevc();
  const mseAv1 =
    hasMse &&
    (MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"') ||
      MediaSource.isTypeSupported('video/mp4; codecs="av01.0.04M.08"'));
  const workerMse = typeof Worker !== 'undefined';

  cachedProbe = {
    h264,
    hevc,
    av1,
    mseH264,
    mseHevc,
    mseAv1,
    workerMse,
    userAgent: navigator.userAgent,
  };
  return cachedProbe;
}

export function getClientFlvCodecCapabilities(): ClientCodecCapabilities {
  const p = probeCodecCapabilities();
  return {
    hevcFlv: p.mseHevc,
    av1Flv: p.mseAv1,
  };
}

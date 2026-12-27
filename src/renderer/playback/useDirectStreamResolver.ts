import { useCallback, useEffect, useRef, useState } from 'react';
import { getClientFlvCodecCapabilities, supportsMseHevc } from '../codec-probe';
import type { DirectStreamRequest, DirectStreamResult, PlatformId } from '../../shared/types';

export interface UseDirectStreamResolverParams {
  enabled: boolean;
  platform: PlatformId | null;
  roomId: string | null;
  roomUrl?: string | null;
  qualityId?: string;
  lineId?: string;
  previewHeight?: 480 | 720;
  autoHighestQuality?: boolean;
  reloadTick: number;
  platformReloadEpoch: number;
  resolveFn: ((req: DirectStreamRequest) => Promise<DirectStreamResult>) | null;
}

export interface UseDirectStreamResolverResult {
  stream: DirectStreamResult | null;
  loading: boolean;
  error: string | null;
  streamSeq: number;
  retry: () => void;
}

/**
 * Reusable direct-stream resolver hook for lightweight preview players (StageDock).
 * Guards against stale async resolutions using monotonic generation tokens,
 * supports soft `previewHeight` targeting, and applies jittered retry backoff.
 */
export function useDirectStreamResolver({
  enabled,
  platform,
  roomId,
  roomUrl,
  qualityId,
  lineId,
  previewHeight,
  autoHighestQuality = false,
  reloadTick,
  platformReloadEpoch,
  resolveFn,
}: UseDirectStreamResolverParams): UseDirectStreamResolverResult {
  const [stream, setStream] = useState<DirectStreamResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamSeq, setStreamSeq] = useState(0);
  const [localRetryTick, setLocalRetryTick] = useState(0);

  const reqGenRef = useRef(0);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const resolveFnRef = useRef(resolveFn);
  resolveFnRef.current = resolveFn;

  const retry = useCallback(() => {
    retryCountRef.current = 0;
    setError(null);
    setLocalRetryTick((n) => n + 1);
  }, []);

  useEffect(() => {
    retryCountRef.current = 0;
    setStream(null);
    setError(null);
  }, [platform, roomId]);

  useEffect(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }

    if (!enabled || !platform || !roomId || !resolveFnRef.current) {
      reqGenRef.current += 1;
      setLoading(false);
      if (!enabled) {
        setStream(null);
        setError(null);
      }
      return;
    }

    const gen = ++reqGenRef.current;
    let cancelled = false;
    setLoading(true);
    setError(null);

    const req: DirectStreamRequest = {
      platform,
      roomId,
      ...(platform === 'xiaohongshu' && roomUrl ? { roomUrl } : {}),
      ...(qualityId ? { qualityId } : {}),
      ...(lineId ? { lineId } : {}),
      ...(previewHeight ? { previewHeight } : {}),
      autoHighestQuality,
      supportsHevc: supportsMseHevc(),
      supportedCodecs: getClientFlvCodecCapabilities(),
    };

    void resolveFnRef.current(req)
      .then((res) => {
        if (cancelled || reqGenRef.current !== gen) return;
        setStream(res);
        setStreamSeq((s) => s + 1);
        setLoading(false);
        if (!res.ok) {
          if (res.status === 'offline' || res.status === 'replay') {
            setError(res.status === 'replay' ? '轮播中' : '未开播');
            return;
          }
          setError(res.error || '预览流解析失败');
          if (retryCountRef.current < 2) {
            retryCountRef.current += 1;
            const jitter = 800 + Math.round(Math.random() * 600);
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              setLocalRetryTick((n) => n + 1);
            }, retryCountRef.current * 1400 + jitter);
          }
        } else {
          retryCountRef.current = 0;
          setError(null);
        }
      })
      .catch((err) => {
        if (cancelled || reqGenRef.current !== gen) return;
        setLoading(false);
        const msg = err instanceof Error ? err.message : '预览流解析失败';
        if (msg.includes('cancelled') || msg.includes('CANCELLED')) return;
        setError(msg);
      });

    return () => {
      cancelled = true;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [
    enabled,
    platform,
    roomId,
    roomUrl,
    qualityId,
    lineId,
    previewHeight,
    autoHighestQuality,
    reloadTick,
    platformReloadEpoch,
    localRetryTick,
  ]);

  return { stream, loading, error, streamSeq, retry };
}

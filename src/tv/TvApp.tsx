import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ShieldCheck, Tv, Wifi, WifiOff } from 'lucide-react';
import { PLATFORMS } from '../shared/platforms';
import { clampVolume } from '../shared/volume';
import type {
  CastStreamDescriptor,
  CastTvSettingsSnapshot,
  DanmakuMessage,
  DanmakuStatusEvent,
} from '../shared/types';
import { probeCodecCapabilities } from '../renderer/codec-probe';
import { DirectPlayer } from '../renderer/components/DirectPlayer';
import type { DanmakuBatchSubscriber } from '../renderer/components/DanmakuOverlay';

const LEGACY_TV_TOKEN_STORAGE_KEY = 'yl_cast_tv_token';

function toSameOriginMediaUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  if (rawUrl.startsWith('/') && typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${rawUrl}`;
  }
  return rawUrl;
}

const DEFAULT_TV_SETTINGS: CastTvSettingsSnapshot = {
  muted: false,
  volume: 1,
  fitMode: 'contain',
  danmakuEnabled: true,
  danmakuArea: 'half',
  danmakuOpacity: 0.85,
  danmakuFontSize: 18,
  danmakuScale: 1.45,
  danmakuSpeed: 1,
  danmakuMode: 'scroll',
  danmakuBlockKeywords: [],
};

interface PairingTicketState {
  requestId: string;
  claimSecret: string;
  code: string;
  expiresAt: number;
  status: 'pending' | 'rejected' | 'expired' | 'error';
  error?: string;
}

export function TvApp() {
  const [authState, setAuthState] = useState<'checking' | 'unpaired' | 'paired'>('checking');
  const [pairing, setPairing] = useState<PairingTicketState | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [stream, setStream] = useState<CastStreamDescriptor | null>(null);
  const [tvSettings, setTvSettings] = useState<CastTvSettingsSnapshot>(DEFAULT_TV_SETTINGS);
  const [tvSettingsSyncSeq, setTvSettingsSyncSeq] = useState(0);
  const [localAudioOverride, setLocalAudioOverride] = useState<{
    key: string;
    muted?: boolean;
    volume?: number;
  } | null>(null);
  const [danmakuStatus, setDanmakuStatus] = useState<DanmakuStatusEvent | null>(null);
  const [osdVisible, setOsdVisible] = useState(true);
  const [countdownSec, setCountdownSec] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<CastStreamDescriptor | null>(null);
  streamRef.current = stream;
  const pendingSlotSettingsRef = useRef<Map<number, CastTvSettingsSnapshot>>(new Map());
  const osdTimerRef = useRef<number | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const danmakuListenersRef = useRef<Map<number, (msgs: DanmakuMessage[]) => void>>(new Map());
  const latestSampleRef = useRef<{
    playing: boolean;
    paused: boolean;
    muted: boolean;
    currentTime: number;
    protocol: 'FLV' | 'HLS';
    resolution?: string;
    latencySec: number | null;
  }>({
    playing: false,
    paused: false,
    muted: false,
    currentTime: 0,
    protocol: 'FLV',
    latencySec: null,
  });

  const runtimeCompat = useMemo(() => {
    const codecs = probeCodecCapabilities();
    return {
      codecs,
      canPlayAny: Boolean(codecs.flvMse || codecs.hlsJs || codecs.nativeHls),
    };
  }, []);

  const wakeOsd = useCallback(() => {
    setOsdVisible(true);
    if (osdTimerRef.current !== null) {
      window.clearTimeout(osdTimerRef.current);
    }
    osdTimerRef.current = window.setTimeout(() => {
      osdTimerRef.current = null;
      setOsdVisible(false);
    }, 4500);
  }, []);

  const subscribeTvDanmaku: DanmakuBatchSubscriber = useCallback((slotIdx, listener) => {
    danmakuListenersRef.current.set(slotIdx, listener);
    return () => {
      if (danmakuListenersRef.current.get(slotIdx) === listener) {
        danmakuListenersRef.current.delete(slotIdx);
      }
    };
  }, []);

  const clearLegacyStoredToken = useCallback(() => {
    try {
      localStorage.removeItem(LEGACY_TV_TOKEN_STORAGE_KEY);
    } catch {
      // Ignore WebView storage restrictions
    }
  }, []);

  const requestNewPairingCode = useCallback(async () => {
    if (pairingBusy) return;
    setPairingBusy(true);
    try {
      const resp = await fetch('/cast/api/pair/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'tv' }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        requestId?: string;
        claimSecret?: string;
        code?: string;
        expiresAt?: number;
        error?: string;
      };
      if (data.ok && data.requestId && data.claimSecret && data.code && data.expiresAt) {
        setPairing({
          requestId: data.requestId,
          claimSecret: data.claimSecret,
          code: data.code,
          expiresAt: data.expiresAt,
          status: 'pending',
        });
      } else {
        setPairing({
          requestId: '',
          claimSecret: '',
          code: '---',
          expiresAt: 0,
          status: 'error',
          error: data.error || '无法申请配对码，请检查桌面端投屏服务状态',
        });
      }
    } catch {
      setPairing({
        requestId: '',
        claimSecret: '',
        code: '---',
        expiresAt: 0,
        status: 'error',
        error: '局域网连接失败，请确认电视与电脑在同一局域网',
      });
    } finally {
      setPairingBusy(false);
    }
  }, [pairingBusy]);

  // Verify existing TV session on boot strictly via HttpOnly cookie
  useEffect(() => {
    let cancelled = false;
    clearLegacyStoredToken();
    fetch('/cast/api/session?role=tv', { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((j: { authenticated?: boolean }) => {
        if (cancelled) return;
        setAuthState(j?.authenticated ? 'paired' : 'unpaired');
      })
      .catch(() => {
        if (!cancelled) setAuthState('unpaired');
      });
    return () => {
      cancelled = true;
    };
  }, [clearLegacyStoredToken]);

  // Automatically request pairing code when unpaired
  useEffect(() => {
    if (authState === 'unpaired' && !pairing && !pairingBusy) {
      void requestNewPairingCode();
    }
  }, [authState, pairing, pairingBusy, requestNewPairingCode]);

  // Poll pairing approval & update countdown
  useEffect(() => {
    if (authState !== 'unpaired' || !pairing || pairing.status !== 'pending') return;
    let cancelled = false;

    const updateRemain = () => {
      const rem = Math.max(0, Math.ceil((pairing.expiresAt - Date.now()) / 1000));
      setCountdownSec(rem);
      if (rem <= 0) {
        setPairing((cur) => (cur ? { ...cur, status: 'expired' } : cur));
      }
    };
    updateRemain();

    const tickId = window.setInterval(updateRemain, 1000);
    const pollId = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const resp = await fetch('/cast/api/pair/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: pairing.requestId,
            claimSecret: pairing.claimSecret,
          }),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          status?: 'pending' | 'approved' | 'rejected' | 'expired';
        };
        if (cancelled) return;
        if (data.status === 'approved') {
          setPairing(null);
          setAuthState('paired');
        } else if (data.status === 'rejected') {
          setPairing((cur) => (cur ? { ...cur, status: 'rejected' } : cur));
        } else if (resp.status === 404 || data.status === 'expired') {
          setPairing((cur) => (cur ? { ...cur, status: 'expired' } : cur));
        }
      } catch {
        // Transient network hiccup during polling
      }
    }, 1800);

    return () => {
      cancelled = true;
      window.clearInterval(tickId);
      window.clearInterval(pollId);
    };
  }, [authState, pairing]);

  useEffect(() => {
    if (pairing && pairing.status !== 'pending') {
      window.setTimeout(() => retryBtnRef.current?.focus(), 60);
    }
  }, [pairing]);

  // Connect authenticated WebSocket with bounded exponential backoff
  useEffect(() => {
    if (authState !== 'paired') return;
    let disposed = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    let useEphemeralTicketFallback = false;

    const connect = async () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = new URLSearchParams({ role: 'tv' });
      if (useEphemeralTicketFallback) {
        try {
          const ticketResp = await fetch('/cast/api/ws-ticket', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: 'tv' }),
          });
          const ticketData = (await ticketResp.json()) as { ok?: boolean; wsTicket?: string };
          if (ticketData?.ok && ticketData.wsTicket) {
            qs.set('wsTicket', ticketData.wsTicket);
          }
        } catch {
          // Proceed with cookie-only attempt
        }
      }
      if (disposed) return;
      let opened = false;
      const ws = new WebSocket(`${proto}//${window.location.host}/cast/ws?${qs.toString()}`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) return;
        opened = true;
        attempt = 0;
        setWsConnected(true);
        ws.send(
          JSON.stringify({
            type: 'TV_HELLO',
            codecs: runtimeCompat.codecs,
          })
        );
      };

      ws.onmessage = (ev) => {
        if (disposed || typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          const type = msg.type;
          if (type === 'REVOKED') {
            setStream(null);
            setAuthState('unpaired');
            return;
          }
          if (type === 'TV_WELCOME') {
            pendingSlotSettingsRef.current.clear();
            if (msg.settings && typeof msg.settings === 'object') {
              setTvSettings(msg.settings as CastTvSettingsSnapshot);
              setTvSettingsSyncSeq((s) => s + 1);
              setLocalAudioOverride(null);
            }
            if (msg.stream && typeof msg.stream === 'object') {
              setStream(msg.stream as CastStreamDescriptor);
              wakeOsd();
            }
            return;
          }
          if (type === 'TV_SETTINGS') {
            if (msg.settings && typeof msg.settings === 'object') {
              const incomingSettings = msg.settings as CastTvSettingsSnapshot;
              const targetSlot =
                typeof msg.targetSlotIndex === 'number' ? msg.targetSlotIndex : null;
              const curStream = streamRef.current;
              if (targetSlot !== null && curStream && targetSlot !== curStream.slotIndex) {
                pendingSlotSettingsRef.current.set(targetSlot, incomingSettings);
                return;
              }
              setTvSettings(incomingSettings);
              setTvSettingsSyncSeq((s) => s + 1);
              setLocalAudioOverride(null);
            }
            return;
          }
          if (type === 'TV_STREAM') {
            const prevStream = streamRef.current;
            const nextStream = (msg.stream as CastStreamDescriptor | null) ?? null;
            const prevKey = prevStream
              ? `${prevStream.slotIndex}:${prevStream.platform ?? ''}:${prevStream.roomId ?? ''}`
              : '';
            const nextKey = nextStream
              ? `${nextStream.slotIndex}:${nextStream.platform ?? ''}:${nextStream.roomId ?? ''}`
              : '';
            if (msg.settings && typeof msg.settings === 'object') {
              setTvSettings(msg.settings as CastTvSettingsSnapshot);
              if (nextStream) pendingSlotSettingsRef.current.delete(nextStream.slotIndex);
            } else if (nextStream) {
              const buffered = pendingSlotSettingsRef.current.get(nextStream.slotIndex);
              if (buffered) {
                pendingSlotSettingsRef.current.delete(nextStream.slotIndex);
                setTvSettings(buffered);
              }
            }
            if (!nextStream || prevKey !== nextKey) {
              setLocalAudioOverride(null);
            }
            latestSampleRef.current.playing = false;
            setStream(nextStream);
            setDanmakuStatus(null);
            wakeOsd();
            return;
          }
          if (type === 'TV_DANMAKU_BATCH') {
            const cur = streamRef.current;
            const batch = msg.batch as DanmakuMessage[] | undefined;
            if (
              cur &&
              Array.isArray(batch) &&
              batch.length > 0 &&
              msg.epoch === cur.epoch &&
              msg.platform === cur.platform &&
              msg.roomId === cur.roomId
            ) {
              danmakuListenersRef.current.get(cur.slotIndex)?.(batch);
            }
            return;
          }
          if (type === 'TV_DANMAKU_STATUS') {
            setDanmakuStatus((msg.status as DanmakuStatusEvent) ?? null);
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        setWsConnected(false);
        if (disposed) return;
        if (ev.code === 4001) {
          setStream(null);
          setAuthState('unpaired');
          return;
        }
        const delay = Math.min(8000, Math.round(600 * Math.pow(1.6, Math.min(attempt, 6))));
        attempt += 1;
        reconnectTimer = window.setTimeout(async () => {
          if (disposed) return;
          try {
            const r = await fetch('/cast/api/session?role=tv', { credentials: 'same-origin' });
            const j = (await r.json()) as { authenticated?: boolean };
            if (!j?.authenticated) {
              setAuthState('unpaired');
              return;
            }
            // Session cookie is valid on HTTP, so if WS handshake failed to open, switch to single-use 30s wsTicket fallback
            if (!opened) {
              useEphemeralTicketFallback = true;
            }
          } catch {
            // Server restarting or Wi-Fi hiccup — retry WS
          }
          void connect();
        }, delay);
      };
    };

    void connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // Ignore
        }
        wsRef.current = null;
      }
    };
  }, [authState, runtimeCompat.codecs, wakeOsd]);

  const sendHeartbeatNow = useCallback(() => {
    const ws = wsRef.current;
    const cur = streamRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !cur) return;
    const s = latestSampleRef.current;
    ws.send(
      JSON.stringify({
        type: 'TV_HEARTBEAT',
        slotIndex: cur.slotIndex,
        epoch: cur.epoch,
        playing: s.playing,
        paused: s.paused,
        muted: s.muted,
        currentTime: s.currentTime,
        protocol: s.protocol,
        resolution: s.resolution,
        latencySec: s.latencySec,
      })
    );
  }, []);

  // Periodic 3s playback lease heartbeat to Main-Process Single-Writer WatchStats & Suspend controller
  useEffect(() => {
    if (authState !== 'paired' || !wsConnected) return;
    const id = window.setInterval(sendHeartbeatNow, 3000);
    return () => window.clearInterval(id);
  }, [authState, wsConnected, sendHeartbeatNow]);

  const requestUpstreamReconnect = useCallback((reason = 'tv-reconnect') => {
    const ws = wsRef.current;
    const cur = streamRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !cur) return;
    ws.send(
      JSON.stringify({
        type: 'TV_RECONNECT_REQUEST',
        slotIndex: cur.slotIndex,
        epoch: cur.epoch,
        reason,
      })
    );
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      wakeOsd();
      // Fallback for remote controls when focus landed on document.body before user pressed OK/Enter
      if (
        (e.key === 'Enter' || e.key === ' ') &&
        (!document.activeElement || document.activeElement === document.body) &&
        !document.querySelector('[role="alertdialog"], .modal-backdrop')
      ) {
        const unmuteBtn = document.querySelector<HTMLButtonElement>('.tv-unmute-banner');
        if (unmuteBtn) {
          e.preventDefault();
          unmuteBtn.click();
        }
      }
    };
    const onMove = () => wakeOsd();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousemove', onMove, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousemove', onMove);
      if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current);
    };
  }, [wakeOsd]);

  if (authState === 'checking') {
    return (
      <div className="tv-screen tv-center">
        <div className="tv-pairing-card">
          <div className="tv-brand-row">
            <Tv size={24} />
            <span>YourOwn Live TV</span>
          </div>
          <div className="tv-sub">正在连接桌面主控端...</div>
        </div>
      </div>
    );
  }

  if (authState === 'unpaired') {
    return (
      <div className="tv-screen tv-center">
        <div className="tv-pairing-card">
          <div className="tv-brand-row">
            <Tv size={26} />
            <span>YourOwn Live · 大屏投屏配对</span>
          </div>
          <p className="tv-sub">
            请在电脑端「大屏投屏与手机遥控」窗口中核对下方配对码，点击<strong>「允许接入」</strong>
          </p>

          <div className="tv-code-box" aria-live="polite">
            {pairing?.status === 'pending' ? pairing.code : '---'}
          </div>

          {pairing?.status === 'pending' && (
            <div className="tv-pair-meta">
              <ShieldCheck size={16} />
              <span>局域网安全配对等待确认 · {countdownSec}s 后自动过期</span>
            </div>
          )}

          {pairing && pairing.status !== 'pending' && (
            <div className="tv-pair-expired">
              <span>
                {pairing.status === 'rejected'
                  ? '电脑端已拒绝本次配对请求'
                  : pairing.error || '配对码已过期'}
              </span>
              <button
                ref={retryBtnRef}
                type="button"
                className="tv-primary-btn"
                onClick={() => void requestNewPairingCode()}
                disabled={pairingBusy}
              >
                <RefreshCw size={16} />
                <span>重新获取配对码 (按确定键)</span>
              </button>
            </div>
          )}

          {!runtimeCompat.canPlayAny && (
            <div className="tv-compat-warn">
              当前电视浏览器内核较旧（不支持 MSE 或原生 HLS），建议安装 Emotn Browser / TV Bro 或新版 Chromium 浏览器
            </div>
          )}
        </div>
      </div>
    );
  }

  const streamIdentityKey = stream
    ? `${stream.slotIndex}:${stream.platform ?? ''}:${stream.roomId ?? ''}`
    : '';
  const matchedOverride =
    localAudioOverride && localAudioOverride.key === streamIdentityKey
      ? localAudioOverride
      : null;
  const effectiveMuted = matchedOverride?.muted ?? tvSettings.muted;
  const effectiveVolume = clampVolume(matchedOverride?.volume ?? tvSettings.volume, 1);
  const platformMeta = stream?.platform ? PLATFORMS[stream.platform] : null;
  const activeQualityLabel = stream?.qualities.find((q) => q.active)?.label;
  const activeLineLabel = stream?.lines.find((l) => l.active)?.label;

  return (
    <div className="tv-screen">
      {stream && stream.status === 'live' && (stream.flvProxyUrl || stream.hlsProxyUrl) ? (
        <div className="tv-player-wrap">
          <DirectPlayer
            slotIndex={stream.slotIndex}
            platform={stream.platform ?? undefined}
            roomId={stream.roomId ?? undefined}
            anchorName={stream.anchorName}
            roomTitle={stream.title}
            avatarUrl={stream.avatarUrl}
            coverUrl={stream.coverUrl}
            streamKey={
              stream.platform && stream.roomId ? `${stream.platform}:${stream.roomId}` : ''
            }
            flvUrl={toSameOriginMediaUrl(stream.flvProxyUrl)}
            flvFallbackUrl={toSameOriginMediaUrl(stream.flvFallbackProxyUrl)}
            hlsUrl={toSameOriginMediaUrl(stream.hlsProxyUrl)}
            loaderType={stream.loaderType}
            streamCodec={stream.codec}
            tvMode
            muted={effectiveMuted}
            volume={effectiveVolume}
            volumeSyncSeq={tvSettingsSyncSeq}
            fitMode={tvSettings.fitMode}
            isPriorityPane
            reloadToken={stream.epoch}
            danmakuEnabled={tvSettings.danmakuEnabled && stream.danmakuSupported}
            danmakuArea={tvSettings.danmakuArea}
            danmakuOpacity={tvSettings.danmakuOpacity}
            danmakuFontSize={tvSettings.danmakuFontSize}
            danmakuFontScale={tvSettings.danmakuScale}
            danmakuSpeed={tvSettings.danmakuSpeed}
            danmakuMode={tvSettings.danmakuMode}
            danmakuBlockKeywords={tvSettings.danmakuBlockKeywords}
            danmakuStatus={danmakuStatus}
            danmakuSubscribeBatch={subscribeTvDanmaku}
            isFullscreen
            onToggleMute={() =>
              setLocalAudioOverride((prev) => {
                const same = prev && prev.key === streamIdentityKey ? prev : null;
                return {
                  key: streamIdentityKey,
                  volume: same?.volume,
                  muted: !(same?.muted ?? tvSettings.muted),
                };
              })
            }
            onChangeVolume={(v) =>
              setLocalAudioOverride((prev) => {
                const same = prev && prev.key === streamIdentityKey ? prev : null;
                return {
                  key: streamIdentityKey,
                  muted: same?.muted,
                  volume: clampVolume(v, 1),
                };
              })
            }
            onReload={() => requestUpstreamReconnect('manual-reload')}
            onAutoReconnect={(reason) => requestUpstreamReconnect(reason || 'tv-auto-reconnect')}
            onPlaying={() => {
              const wasPlaying = latestSampleRef.current.playing;
              latestSampleRef.current.playing = true;
              latestSampleRef.current.paused = false;
              if (!wasPlaying) {
                sendHeartbeatNow();
              }
            }}
            onPlaybackSample={(sample) => {
              latestSampleRef.current = {
                playing: sample.readyState >= 2 && !sample.paused,
                paused: sample.paused,
                muted: sample.muted,
                currentTime: sample.currentTime,
                protocol: sample.protocol,
                resolution:
                  sample.videoWidth && sample.videoHeight
                    ? `${sample.videoWidth}×${sample.videoHeight}`
                    : undefined,
                latencySec: sample.latencySec,
              };
            }}
            onError={() => requestUpstreamReconnect('tv-player-error')}
          />

          <div className={`tv-osd-top ${osdVisible ? 'is-visible' : ''}`}>
            <div className="tv-osd-info">
              {platformMeta && (
                <span
                  className="tv-osd-platform"
                  style={{ background: platformMeta.color }}
                >
                  {platformMeta.shortName}
                </span>
              )}
              <span className="tv-osd-anchor">
                {stream.anchorName || stream.title || `房间 ${stream.roomId}`}
              </span>
              {stream.anchorName && stream.title && stream.title !== stream.anchorName && (
                <span className="tv-osd-title">{stream.title}</span>
              )}
            </div>
            <div className="tv-osd-pills">
              {activeQualityLabel && <span className="tv-osd-pill">{activeQualityLabel}</span>}
              {activeLineLabel && <span className="tv-osd-pill">{activeLineLabel}</span>}
              <span className={`tv-osd-pill ${wsConnected ? 'ok' : 'warn'}`}>
                {wsConnected ? <Wifi size={14} /> : <WifiOff size={14} />}
                <span>{wsConnected ? '已连接' : '重连中'}</span>
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="tv-center">
          <div className="tv-standby-card">
            <div className="tv-brand-row">
              <Tv size={24} />
              <span>YourOwn Live TV</span>
              <span className={`tv-conn-chip ${wsConnected ? 'ok' : 'warn'}`}>
                {wsConnected ? '已配对在线' : '正在重连电脑...'}
              </span>
            </div>
            <div className="tv-standby-title">
              {stream?.status === 'offline'
                ? `${stream.anchorName ? `${stream.anchorName} · ` : ''}主播暂未开播`
                : stream?.status === 'error'
                  ? '直播流正在自动重试连接...'
                  : stream?.status === 'resolving'
                    ? '正在解析高清无广告直连流...'
                    : stream?.title || '等待选择直播间'}
            </div>
            <div className="tv-sub">
              {stream?.error || '可在电脑端切换收藏主播，或使用手机扫码遥控器躺在沙发上选台'}
            </div>
            {stream && (stream.status === 'error' || stream.status === 'offline') && (
              <button
                type="button"
                className="tv-primary-btn"
                onClick={() => requestUpstreamReconnect('standby-retry')}
              >
                <RefreshCw size={16} />
                <span>立即重新检测</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

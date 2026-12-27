import { useCallback, useEffect, useRef, useState } from 'react';

export interface PlaybackLeaseBridge {
  acquire: (req: {
    slotIndex: number;
    roomKey: string;
    bindingGeneration: number;
    sessionId: string;
  }) => Promise<{ ok: true; leaseId: string } | { ok: false; reason?: string }>;
  release: (leaseId: string) => Promise<void>;
  subscribeRevoke: (listener: (leaseIds: string[], reason: string) => void) => () => void;
}

export interface UsePlaybackLeaseParams {
  enabled: boolean;
  slotIndex: number;
  roomKey: string | null;
  bindingGeneration: number;
  sessionId: string;
  /** Increment when visibility / Boss Key / Mini Mode / Cast Suspend recovers so revoked leases re-acquire. */
  recoveryEpoch?: number;
  bridge: PlaybackLeaseBridge | null;
  onRevoked?: (reason: string) => void;
}

export interface UsePlaybackLeaseResult {
  leaseId: string | null;
  status: 'idle' | 'acquiring' | 'granted' | 'revoked' | 'denied';
  deniedReason: string | null;
  releaseNow: () => void;
}

/**
 * Shared React hook that coordinates playback lease acquisition, immediate revocation teardown,
 * and post-teardown release ACK with the main-process `StagePlaybackCoordinator`.
 *
 * Strictly waits for React to commit `leaseId === null` (which runs child `<DirectPlayer>` unmount
 * & FLV/HLS `unload`/`detachMediaElement`/`destroy` synchronously before parent `useEffect`) —
 * NEVER uses a blind timer or `requestAnimationFrame` that could ACK before teardown finishes.
 */
export function usePlaybackLease({
  enabled,
  slotIndex,
  roomKey,
  bindingGeneration,
  sessionId,
  recoveryEpoch = 0,
  bridge,
  onRevoked,
}: UsePlaybackLeaseParams): UsePlaybackLeaseResult {
  const [leaseId, setLeaseId] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'acquiring' | 'granted' | 'revoked' | 'denied'>('idle');
  const [deniedReason, setDeniedReason] = useState<string | null>(null);
  const activeLeaseIdRef = useRef<string | null>(null);
  const pendingRevokeAckIdsRef = useRef<Set<string>>(new Set());
  const onRevokedRef = useRef(onRevoked);
  onRevokedRef.current = onRevoked;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const flushPendingRevokeAcks = useCallback(() => {
    if (pendingRevokeAckIdsRef.current.size === 0) return;
    const ids = Array.from(pendingRevokeAckIdsRef.current);
    pendingRevokeAckIdsRef.current.clear();
    for (const id of ids) {
      void bridgeRef.current?.release(id).catch(() => {});
    }
  }, []);

  const releaseNow = useCallback(() => {
    const id = activeLeaseIdRef.current;
    if (!id) return;
    activeLeaseIdRef.current = null;
    setLeaseId(null);
    setStatus('idle');
    void bridgeRef.current?.release(id).catch(() => {});
  }, []);

  // Once React commits `leaseId === null` (after child DirectPlayer unmount/cleanup runs synchronously),
  // immediately ACK any revoked leases.
  useEffect(() => {
    if (leaseId === null) {
      flushPendingRevokeAcks();
    }
  }, [leaseId, flushPendingRevokeAcks]);

  // Also flush on component unmount (in React, child unmount cleanups run before parent unmount cleanups).
  useEffect(() => {
    return () => {
      flushPendingRevokeAcks();
    };
  }, [flushPendingRevokeAcks]);

  // Listen for main-process lease revocations (handoff, boss key, mini mode, cast suspend, page flip)
  useEffect(() => {
    if (!bridge) return;
    return bridge.subscribeRevoke((leaseIds, reason) => {
      const currentId = activeLeaseIdRef.current;
      if (!currentId || !leaseIds.includes(currentId)) return;
      activeLeaseIdRef.current = null;
      pendingRevokeAckIdsRef.current.add(currentId);
      setLeaseId(null);
      setStatus('revoked');
      onRevokedRef.current?.(reason);
    });
  }, [bridge]);

  useEffect(() => {
    if (!enabled || !roomKey || !sessionId || !bridge) {
      releaseNow();
      setDeniedReason(null);
      return;
    }

    let cancelled = false;
    setStatus('acquiring');
    setDeniedReason(null);

    void bridge
      .acquire({ slotIndex, roomKey, bindingGeneration, sessionId })
      .then((res) => {
        if (cancelled) {
          if (res.ok) {
            void bridge.release(res.leaseId).catch(() => {});
          }
          return;
        }
        if (!res.ok) {
          activeLeaseIdRef.current = null;
          setLeaseId(null);
          setStatus('denied');
          setDeniedReason(res.reason ?? 'denied');
          return;
        }
        activeLeaseIdRef.current = res.leaseId;
        setLeaseId(res.leaseId);
        setStatus('granted');
      })
      .catch(() => {
        if (cancelled) return;
        activeLeaseIdRef.current = null;
        setLeaseId(null);
        setStatus('denied');
        setDeniedReason('error');
      });

    return () => {
      cancelled = true;
      const id = activeLeaseIdRef.current;
      if (id) {
        activeLeaseIdRef.current = null;
        setLeaseId(null);
        void bridge.release(id).catch(() => {});
      }
    };
  }, [enabled, slotIndex, roomKey, bindingGeneration, sessionId, recoveryEpoch, bridge, releaseNow]);

  return { leaseId, status, deniedReason, releaseNow };
}

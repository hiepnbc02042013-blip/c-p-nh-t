import { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { apiGet, apiPost } from '../lib/api';
import { isChatSocketReady, sendChatSocketEvent, subscribeChatSocket } from '../lib/chatSocket';
import { getSupabaseClient } from '../lib/supabase';
import type {
  AuthUser,
  ChatPeer,
  VoiceCallIceConfig,
  VoiceCallRelaySignal,
  VoiceCallSession,
  VoiceCallStatus,
} from '../types';
import {
  buildConnectTimeoutReason,
  buildSignalDedupeKey,
  CONNECT_TIMEOUT_MS,
  isRingPhase,
  logVoiceDiagnostic,
  mapMicrophoneError,
  MAX_ICE_RESTARTS,
  RECONNECT_GRACE_MS,
  RING_TIMEOUT_MS,
  TERMINAL_VOICE_STATUSES,
} from './voiceCallHelpers';

export type VoiceConnectionPhase =
  | 'idle'
  | 'calling'
  | 'ringing'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended';

export interface VoiceCallUiState {
  call: VoiceCallSession | null;
  direction: 'outgoing' | 'incoming' | null;
  connectionPhase: VoiceConnectionPhase;
  isMuted: boolean;
  durationSeconds: number;
  errorMessage: string | null;
  turnConfigured: boolean;
  audioPlaybackBlocked: boolean;
  signalingFallbackActive: boolean;
}

function getTerminalBannerText(
  status: VoiceCallStatus,
  direction: 'outgoing' | 'incoming' | null,
  endReason?: string
): string | null {
  if (endReason) return endReason;
  switch (status) {
    case 'rejected':
      return direction === 'outgoing'
        ? 'Người nhận đã từ chối cuộc gọi.'
        : 'Bạn đã từ chối cuộc gọi.';
    case 'missed':
      return direction === 'outgoing' ? 'Không có phản hồi.' : 'Bạn đã bỏ lỡ một cuộc gọi thoại.';
    case 'failed':
      return 'Không thể thiết lập kết nối âm thanh.';
    case 'ended':
      return 'Cuộc gọi đã kết thúc.';
    default:
      return null;
  }
}

export function useVoiceCall(
  user: AuthUser | null,
  onToast?: (msg: string, type?: 'success' | 'error') => void
) {
  const [state, setState] = useState<VoiceCallUiState>({
    call: null,
    direction: null,
    connectionPhase: 'idle',
    isMuted: false,
    durationSeconds: 0,
    errorMessage: null,
    turnConfigured: true,
    audioPlaybackBlocked: false,
    signalingFallbackActive: false,
  });

  const userRef = useRef<AuthUser | null>(user);
  userRef.current = user;

  const activeCallRef = useRef<VoiceCallSession | null>(null);
  const directionRef = useRef<'outgoing' | 'incoming' | null>(null);
  const phaseRef = useRef<VoiceConnectionPhase>('idle');
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);

  // Signaling channel & fallback relay tracking
  const roomChannelRef = useRef<RealtimeChannel | null>(null);
  const roomCallIdRef = useRef<string | null>(null);
  const roomJoinedRef = useRef(false);
  const joiningRoomPromiseRef = useRef<Promise<boolean> | null>(null);
  const joiningCallIdRef = useRef<string | null>(null);
  const lastSignalSeqRef = useRef<number>(0);
  const processedSignalKeysRef = useRef<Set<string>>(new Set());

  // Timers
  const ringTimerRef = useRef<number | null>(null);
  const connectTimerRef = useRef<number | null>(null);
  const durationTimerRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const iceDisconnectTimerRef = useRef<number | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const ringToneTimerRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  // Handshake / ICE recovery tracking
  const isMutedRef = useRef(false);
  const turnConfiguredRef = useRef(true);
  const offerSentRoundRef = useRef<{ callId: string; round: number } | null>(null);
  const offerHandledRef = useRef(false);
  const answerHandledRef = useRef(false);
  const iceRestartCountRef = useRef(0);
  const makingOfferRef = useRef(false);

  const setUiState = useCallback((updater: (prev: VoiceCallUiState) => VoiceCallUiState) => {
    setState((prev) => {
      const next = updater(prev);
      activeCallRef.current = next.call;
      directionRef.current = next.direction;
      phaseRef.current = next.connectionPhase;
      isMutedRef.current = next.isMuted;
      turnConfiguredRef.current = next.turnConfigured;
      return next;
    });
  }, []);

  const stopRingTone = useCallback(() => {
    if (ringToneTimerRef.current) {
      window.clearInterval(ringToneTimerRef.current);
      ringToneTimerRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
  }, []);

  const startRingTone = useCallback(
    (mode: 'incoming' | 'outgoing') => {
      stopRingTone();
      if (userRef.current?.preferences?.soundAlerts === false) return;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;

        const playPulse = () => {
          try {
            if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
              audioCtxRef.current = new AudioCtx();
            }
            const ctx = audioCtxRef.current;
            if (ctx.state === 'suspended') {
              void ctx.resume().catch(() => {});
            }
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = mode === 'incoming' ? 520 : 425;
            gain.gain.setValueAtTime(0.0001, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.045, ctx.currentTime + 0.04);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.42);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.45);
          } catch {
            // ignore autoplay blocks
          }
        };

        playPulse();
        ringToneTimerRef.current = window.setInterval(playPulse, mode === 'incoming' ? 1800 : 2200);
      } catch {
        // ignore AudioContext unsupported
      }
    },
    [stopRingTone]
  );

  const clearRingTimer = useCallback(() => {
    if (ringTimerRef.current) {
      window.clearTimeout(ringTimerRef.current);
      ringTimerRef.current = null;
    }
  }, []);

  const clearConnectTimer = useCallback(() => {
    if (connectTimerRef.current) {
      window.clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
  }, []);

  const clearReconnectTimers = useCallback(() => {
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (iceDisconnectTimerRef.current) {
      window.clearTimeout(iceDisconnectTimerRef.current);
      iceDisconnectTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearRingTimer();
    clearConnectTimer();
    clearReconnectTimers();
    if (durationTimerRef.current) {
      window.clearInterval(durationTimerRef.current);
      durationTimerRef.current = null;
    }
    if (dismissTimerRef.current) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, [clearConnectTimer, clearReconnectTimers, clearRingTimer]);

  const teardownRoomChannel = useCallback(async () => {
    const channel = roomChannelRef.current;
    roomChannelRef.current = null;
    roomCallIdRef.current = null;
    roomJoinedRef.current = false;
    joiningRoomPromiseRef.current = null;
    joiningCallIdRef.current = null;

    if (channel) {
      const supabase = await getSupabaseClient();
      if (supabase) {
        await supabase.removeChannel(channel).catch(() => {});
      }
    }
  }, []);

  const cleanupMediaAndPeer = useCallback(() => {
    stopRingTone();
    clearTimers();
    pendingIceRef.current = [];
    processedSignalKeysRef.current.clear();
    lastSignalSeqRef.current = 0;
    offerSentRoundRef.current = null;
    offerHandledRef.current = false;
    answerHandledRef.current = false;
    iceRestartCountRef.current = 0;
    makingOfferRef.current = false;

    if (peerConnectionRef.current) {
      const pc = peerConnectionRef.current;
      peerConnectionRef.current = null;
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // ignore
      }
    }

    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      localStreamRef.current = null;
    }

    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
  }, [clearTimers, stopRingTone]);

  const finalizeCallUi = useCallback(
    (updatedCall: VoiceCallSession, overrideError?: string | null, keepVisibleMs = 4000) => {
      const currentDirection = directionRef.current;
      const hadFailed = updatedCall.status === 'failed';
      cleanupMediaAndPeer();
      void teardownRoomChannel();

      const msg =
        overrideError !== undefined
          ? overrideError
          : getTerminalBannerText(updatedCall.status, currentDirection, updatedCall.endReason);

      if (hadFailed) {
        logVoiceDiagnostic({
          event: 'call_failed',
          callId: updatedCall.id,
          status: updatedCall.status,
          error: msg || 'call_failed',
        });
      } else {
        logVoiceDiagnostic({
          event: 'call_ended',
          callId: updatedCall.id,
          status: updatedCall.status,
          detail: msg || undefined,
        });
      }

      setUiState((prev) => ({
        ...prev,
        call: updatedCall,
        connectionPhase: 'ended',
        isMuted: false,
        audioPlaybackBlocked: false,
        signalingFallbackActive: false,
        errorMessage:
          updatedCall.status === 'failed' ||
          updatedCall.status === 'rejected' ||
          updatedCall.status === 'missed'
            ? msg
            : null,
      }));

      // Keep failed banners visible until dismissed so cause/TURN hint can be read
      if (updatedCall.status !== 'failed') {
        dismissTimerRef.current = window.setTimeout(() => {
          setUiState((prev) =>
            prev.call?.id === updatedCall.id && prev.connectionPhase === 'ended'
              ? {
                  ...prev,
                  call: null,
                  direction: null,
                  connectionPhase: 'idle',
                  durationSeconds: 0,
                  errorMessage: null,
                  audioPlaybackBlocked: false,
                  signalingFallbackActive: false,
                }
              : prev
          );
        }, keepVisibleMs);
      }
    },
    [cleanupMediaAndPeer, setUiState, teardownRoomChannel]
  );

  const sendDirectInboxSignal = useCallback(
    async (
      targetUserId: string,
      payload: { type: 'call:invite' | 'call:status'; call: VoiceCallSession }
    ): Promise<boolean> => {
      const supabase = await getSupabaseClient();
      if (!supabase) return false;
      const ch = supabase.channel(`voice-inbox-${targetUserId}`, {
        config: { broadcast: { self: false } },
      });

      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeout);
          supabase.removeChannel(ch).catch(() => {});
          resolve(ok);
        };
        const timeout = window.setTimeout(() => finish(false), 2200);
        ch.subscribe(async (status) => {
          if (status === 'SUBSCRIBED') {
            try {
              const sendResult = await ch.send({
                type: 'broadcast',
                event: 'call:signal',
                payload: {
                  ...payload,
                  fromUserId: userRef.current?.id,
                },
              });
              finish(sendResult === 'ok');
            } catch {
              finish(false);
            }
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            finish(false);
          }
        });
      });
    },
    []
  );

  const sendViaBackendRelay = useCallback(
    async (
      call: VoiceCallSession,
      event:
        | { type: 'call:offer'; data: RTCSessionDescriptionInit }
        | { type: 'call:answer'; data: RTCSessionDescriptionInit }
        | { type: 'call:ice'; data: RTCIceCandidateInit }
        | { type: 'call:ice-restart'; data?: { round?: number } }
    ): Promise<boolean> => {
      const wsReady = isChatSocketReady();
      if (wsReady) {
        const sentWs = sendChatSocketEvent({
          type: event.type,
          callId: call.id,
          callToken: call.callToken,
          data: event.data,
        });
        if (sentWs) {
          return true;
        }
      }

      await apiPost<{ ok: boolean; seq: number }>(`/api/calls/${call.id}/signal`, {
        type: event.type,
        callToken: call.callToken,
        data: event.data,
      });
      return true;
    },
    []
  );

  const sendRoomSignal = useCallback(
    async (
      call: VoiceCallSession,
      event:
        | { type: 'call:offer'; data: RTCSessionDescriptionInit }
        | { type: 'call:answer'; data: RTCSessionDescriptionInit }
        | { type: 'call:ice'; data: RTCIceCandidateInit }
        | { type: 'call:ice-restart'; data?: { round?: number } }
        | { type: 'call:status'; call: VoiceCallSession }
    ): Promise<void> => {
      const myId = userRef.current?.id;
      const active = activeCallRef.current;
      if (!myId || !active || active.id !== call.id) return;
      if (TERMINAL_VOICE_STATUSES.has(active.status) && event.type !== 'call:status') return;

      const isCriticalHandshake =
        event.type === 'call:offer' ||
        event.type === 'call:answer' ||
        event.type === 'call:ice-restart';

      const supabase = await getSupabaseClient();
      let realtimeDelivered = false;

      if (
        supabase &&
        roomJoinedRef.current &&
        roomChannelRef.current &&
        roomCallIdRef.current === call.id
      ) {
        try {
          const result = await roomChannelRef.current.send({
            type: 'broadcast',
            event: 'call:signal',
            payload: {
              ...event,
              callId: call.id,
              fromUserId: myId,
            },
          });
          if (result === 'ok') {
            realtimeDelivered = true;
          } else {
            logVoiceDiagnostic({
              event: 'channel_error',
              callId: call.id,
              status: call.status,
              error: `Realtime send trả về trạng thái "${result}"`,
            });
          }
        } catch (err) {
          logVoiceDiagnostic({
            event: 'channel_error',
            callId: call.id,
            status: call.status,
            error: err instanceof Error ? err.message : 'Lỗi gửi tín hiệu Supabase Realtime',
          });
        }
      }

      if (event.type === 'call:status') {
        return;
      }

      // Always relay via Backend API when Realtime wasn't subscribed / failed,
      // AND mirror critical SDP Offer/Answer/Restart signals to the Backend relay queue
      // so peers that join slightly later never lose the handshake.
      if (!realtimeDelivered || isCriticalHandshake) {
        try {
          await sendViaBackendRelay(call, event);
        } catch (relayErr) {
          if (!realtimeDelivered) {
            const reason =
              relayErr instanceof Error && relayErr.message
                ? relayErr.message
                : 'Không thể gửi tín hiệu kết nối WebRTC.';
            if (isCriticalHandshake) {
              throw new Error(reason);
            }
            logVoiceDiagnostic({
              event: 'channel_error',
              callId: call.id,
              status: call.status,
              error: reason,
            });
          }
        }
      }

      if (event.type === 'call:offer') {
        logVoiceDiagnostic({ event: 'offer_sent', callId: call.id, status: call.status });
      } else if (event.type === 'call:answer') {
        logVoiceDiagnostic({ event: 'answer_sent', callId: call.id, status: call.status });
      } else if (event.type === 'call:ice') {
        logVoiceDiagnostic({ event: 'ice_candidate_sent', callId: call.id, status: call.status });
      }
    },
    [sendViaBackendRelay]
  );

  const updateStatusOnBackend = useCallback(
    async (
      call: VoiceCallSession,
      nextStatus: VoiceCallStatus,
      endReason?: string,
      options?: { throwOnError?: boolean }
    ): Promise<VoiceCallSession> => {
      try {
        const res = await apiPost<{ call: VoiceCallSession }>(`/api/calls/${call.id}/status`, {
          status: nextStatus,
          endReason,
          callToken: call.callToken,
        });
        const updated = { ...call, ...res.call, callToken: res.call.callToken || call.callToken };
        const peerId = updated.callerId === userRef.current?.id ? updated.calleeId : updated.callerId;
        await Promise.allSettled([
          sendRoomSignal(updated, { type: 'call:status', call: updated }),
          sendDirectInboxSignal(peerId, { type: 'call:status', call: updated }),
        ]);
        return updated;
      } catch (err) {
        if (options?.throwOnError) {
          throw err;
        }
        return {
          ...call,
          status: nextStatus,
          endReason: endReason || call.endReason,
          endedAt: TERMINAL_VOICE_STATUSES.has(nextStatus)
            ? new Date().toISOString()
            : call.endedAt,
        };
      }
    },
    [sendDirectInboxSignal, sendRoomSignal]
  );

  const startCallDurationTimer = useCallback(() => {
    if (durationTimerRef.current) return;
    durationTimerRef.current = window.setInterval(() => {
      setUiState((prev) => ({
        ...prev,
        durationSeconds: prev.durationSeconds + 1,
      }));
    }, 1000);
  }, [setUiState]);

  const startConnectTimer = useCallback(
    (call: VoiceCallSession) => {
      clearConnectTimer();
      connectTimerRef.current = window.setTimeout(() => {
        const current = activeCallRef.current;
        if (!current || current.id !== call.id) return;
        if (phaseRef.current === 'connected' || phaseRef.current === 'ended' || phaseRef.current === 'idle') {
          return;
        }
        const reason = buildConnectTimeoutReason({
          direction: directionRef.current,
          offerHandled: offerHandledRef.current,
          answerHandled: answerHandledRef.current,
          turnConfigured: turnConfiguredRef.current,
          iceState: peerConnectionRef.current?.iceConnectionState,
        });
        void updateStatusOnBackend(current, 'failed', reason).then((updated) => {
          finalizeCallUi(updated, reason);
        });
      }, CONNECT_TIMEOUT_MS);
    },
    [clearConnectTimer, finalizeCallUi, updateStatusOnBackend]
  );

  const ensureLocalAudioStream = useCallback(async (): Promise<MediaStream> => {
    if (localStreamRef.current) {
      const hasLiveTrack = localStreamRef.current
        .getAudioTracks()
        .some((track) => track.readyState === 'live');
      if (hasLiveTrack) {
        return localStreamRef.current;
      }
    }
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      throw new Error(
        'Trình duyệt hoặc kết nối hiện tại không hỗ trợ micro (vui lòng dùng HTTPS hoặc localhost).'
      );
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    for (const track of stream.getAudioTracks()) {
      track.enabled = !isMutedRef.current;
    }
    localStreamRef.current = stream;
    return stream;
  }, []);

  const attemptIceRestart = useCallback(
    async (call: VoiceCallSession, triggerSource: 'disconnected' | 'failed' | 'peer-request') => {
      const current = activeCallRef.current;
      const pc = peerConnectionRef.current;
      if (!current || current.id !== call.id || !pc) return false;
      if (phaseRef.current === 'ended' || phaseRef.current === 'idle') return false;
      if (iceRestartCountRef.current >= MAX_ICE_RESTARTS) return false;

      iceRestartCountRef.current += 1;
      const round = iceRestartCountRef.current;

      setUiState((prev) =>
        prev.call?.id === call.id
          ? {
              ...prev,
              connectionPhase: prev.connectionPhase === 'connected' ? 'reconnecting' : prev.connectionPhase,
              errorMessage: `Đang thử khôi phục đường truyền âm thanh (lần ${round}/${MAX_ICE_RESTARTS})...`,
            }
          : prev
      );

      try {
        if (typeof pc.restartIce === 'function') {
          pc.restartIce();
        }
        if (directionRef.current === 'outgoing') {
          if (makingOfferRef.current) return true;
          makingOfferRef.current = true;
          try {
            const offer = await pc.createOffer({
              iceRestart: true,
              offerToReceiveAudio: true,
            });
            logVoiceDiagnostic({
              event: 'offer_created',
              callId: call.id,
              status: call.status,
              detail: `ice-restart-${round} (${triggerSource})`,
            });
            await pc.setLocalDescription(offer);
            offerSentRoundRef.current = { callId: call.id, round };
            await sendRoomSignal(call, {
              type: 'call:offer',
              data: { type: offer.type, sdp: offer.sdp },
            });
          } finally {
            makingOfferRef.current = false;
          }
        } else if (triggerSource !== 'peer-request') {
          await sendRoomSignal(call, {
            type: 'call:ice-restart',
            data: { round },
          });
        }
        return true;
      } catch (err) {
        logVoiceDiagnostic({
          event: 'channel_error',
          callId: call.id,
          status: call.status,
          error: err instanceof Error ? err.message : 'ICE restart thất bại',
        });
        return false;
      }
    },
    [sendRoomSignal, setUiState]
  );

  const setupPeerConnection = useCallback(
    async (call: VoiceCallSession): Promise<RTCPeerConnection> => {
      if (peerConnectionRef.current) {
        return peerConnectionRef.current;
      }

      const iceConfig = await apiGet<VoiceCallIceConfig>('/api/calls/ice-servers').catch(() => ({
        iceServers: [
          {
            urls: [
              'stun:stun.l.google.com:19302',
              'stun:stun1.l.google.com:19302',
            ],
          },
        ],
        turnConfigured: false,
      }));

      turnConfiguredRef.current = iceConfig.turnConfigured;

      const pc = new RTCPeerConnection({
        iceServers: iceConfig.iceServers,
      });
      peerConnectionRef.current = pc;

      const localStream = await ensureLocalAudioStream();
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }

      pc.onicecandidate = (event) => {
        if (event.candidate && activeCallRef.current?.id === call.id) {
          void sendRoomSignal(call, {
            type: 'call:ice',
            data: event.candidate.toJSON(),
          });
        }
      };

      pc.ontrack = (event) => {
        const remoteStream = event.streams?.[0] || new MediaStream([event.track]);
        if (!remoteAudioRef.current) return;
        remoteAudioRef.current.srcObject = remoteStream;
        void remoteAudioRef.current
          .play()
          .then(() => {
            setUiState((prev) =>
              prev.call?.id === call.id && prev.audioPlaybackBlocked
                ? { ...prev, audioPlaybackBlocked: false }
                : prev
            );
          })
          .catch(() => {
            setUiState((prev) =>
              prev.call?.id === call.id
                ? { ...prev, audioPlaybackBlocked: true }
                : prev
            );
          });
      };

      const handleStateChange = () => {
        if (peerConnectionRef.current !== pc || activeCallRef.current?.id !== call.id) return;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;

        logVoiceDiagnostic({
          event: 'ice_connection_state',
          callId: call.id,
          status: ice,
        });
        logVoiceDiagnostic({
          event: 'peer_connection_state',
          callId: call.id,
          status: conn,
        });

        if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
          clearRingTimer();
          clearConnectTimer();
          clearReconnectTimers();
          stopRingTone();
          setUiState((prev) =>
            prev.call?.id === call.id
              ? {
                  ...prev,
                  connectionPhase: 'connected',
                  errorMessage: null,
                  turnConfigured: turnConfiguredRef.current,
                }
              : prev
          );
          startCallDurationTimer();
          return;
        }

        if (ice === 'disconnected' || conn === 'disconnected') {
          setUiState((prev) =>
            prev.call?.id === call.id && prev.connectionPhase === 'connected'
              ? {
                  ...prev,
                  connectionPhase: 'reconnecting',
                  errorMessage: 'Kết nối âm thanh bị gián đoạn — đang thử khôi phục...',
                }
              : prev
          );

          if (!iceDisconnectTimerRef.current) {
            iceDisconnectTimerRef.current = window.setTimeout(() => {
              iceDisconnectTimerRef.current = null;
              const current = activeCallRef.current;
              if (
                current &&
                current.id === call.id &&
                peerConnectionRef.current === pc &&
                (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')
              ) {
                void attemptIceRestart(current, 'disconnected');
              }
            }, 1500);
          }

          if (!reconnectTimerRef.current) {
            reconnectTimerRef.current = window.setTimeout(() => {
              reconnectTimerRef.current = null;
              const current = activeCallRef.current;
              if (
                current &&
                current.id === call.id &&
                peerConnectionRef.current === pc &&
                pc.iceConnectionState !== 'connected' &&
                pc.iceConnectionState !== 'completed' &&
                pc.connectionState !== 'connected'
              ) {
                const reason = !turnConfiguredRef.current
                  ? 'Mất kết nối giữa hai mạng khác nhau (chưa cấu hình TURN server).'
                  : 'Mất kết nối mạng trong cuộc gọi.';
                void updateStatusOnBackend(current, 'failed', reason).then((updated) => {
                  finalizeCallUi(updated, reason);
                });
              }
            }, RECONNECT_GRACE_MS);
          }
          return;
        }

        if (ice === 'failed' || conn === 'failed') {
          const current = activeCallRef.current;
          if (!current || current.id !== call.id) return;

          if (iceRestartCountRef.current < MAX_ICE_RESTARTS) {
            void attemptIceRestart(current, 'failed').then((started) => {
              if (started && !reconnectTimerRef.current) {
                reconnectTimerRef.current = window.setTimeout(() => {
                  reconnectTimerRef.current = null;
                  const latest = activeCallRef.current;
                  if (
                    latest &&
                    latest.id === call.id &&
                    peerConnectionRef.current === pc &&
                    (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed')
                  ) {
                    const reason = !turnConfiguredRef.current
                      ? 'Không thể kết nối âm thanh qua hai mạng khác nhau. Cần cấu hình TURN server để chuyển tiếp WebRTC.'
                      : 'Không thể thiết lập kết nối âm thanh WebRTC sau khi thử khôi phục ICE.';
                    void updateStatusOnBackend(latest, 'failed', reason).then((updated) => {
                      finalizeCallUi(updated, reason);
                    });
                  }
                }, RECONNECT_GRACE_MS);
              } else if (!started) {
                const reason = !turnConfiguredRef.current
                  ? 'Không thể kết nối âm thanh qua hai mạng khác nhau. Cần cấu hình TURN server để chuyển tiếp WebRTC.'
                  : 'Không thể thiết lập kết nối âm thanh WebRTC.';
                void updateStatusOnBackend(current, 'failed', reason).then((updated) => {
                  finalizeCallUi(updated, reason);
                });
              }
            });
            return;
          }

          const reason = !turnConfiguredRef.current
            ? 'Không thể kết nối âm thanh qua hai mạng khác nhau. Cần cấu hình TURN server để chuyển tiếp WebRTC.'
            : 'Không thể thiết lập kết nối âm thanh WebRTC.';
          void updateStatusOnBackend(current, 'failed', reason).then((updated) => {
            finalizeCallUi(updated, reason);
          });
        }
      };

      pc.oniceconnectionstatechange = handleStateChange;
      pc.onconnectionstatechange = handleStateChange;

      return pc;
    },
    [
      attemptIceRestart,
      clearConnectTimer,
      clearReconnectTimers,
      clearRingTimer,
      ensureLocalAudioStream,
      finalizeCallUi,
      sendRoomSignal,
      setUiState,
      startCallDurationTimer,
      stopRingTone,
      updateStatusOnBackend,
    ]
  );

  const flushPendingIce = useCallback(async (pc: RTCPeerConnection, callId: string) => {
    const queued = [...pendingIceRef.current];
    pendingIceRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        logVoiceDiagnostic({
          event: 'channel_error',
          callId,
          status: pc.iceConnectionState,
          error: err instanceof Error ? err.message : 'Lỗi thêm ICE candidate từ hàng đợi',
        });
      }
    }
  }, []);

  const handleOfferReceived = useCallback(
    async (call: VoiceCallSession, offer: RTCSessionDescriptionInit, dedupeSource?: string) => {
      if (activeCallRef.current?.id !== call.id) return;
      const dedupeKey = buildSignalDedupeKey({
        callId: call.id,
        type: 'call:offer',
        fromUserId: call.callerId,
        data: offer,
      });
      if (processedSignalKeysRef.current.has(dedupeKey)) return;
      processedSignalKeysRef.current.add(dedupeKey);

      logVoiceDiagnostic({
        event: 'offer_received',
        callId: call.id,
        status: call.status,
        detail: dedupeSource,
      });

      try {
        const pc = await setupPeerConnection(call);
        if (pc.signalingState === 'have-local-offer') {
          await pc.setLocalDescription({ type: 'rollback' });
        }
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        offerHandledRef.current = true;
        await flushPendingIce(pc, call.id);
        const answer = await pc.createAnswer();
        logVoiceDiagnostic({ event: 'answer_created', callId: call.id, status: call.status });
        await pc.setLocalDescription(answer);
        await sendRoomSignal(call, {
          type: 'call:answer',
          data: { type: answer.type, sdp: answer.sdp },
        });
      } catch (err) {
        const reason = mapMicrophoneError(err);
        const updated = await updateStatusOnBackend(call, 'failed', reason);
        finalizeCallUi(updated, reason);
      }
    },
    [finalizeCallUi, flushPendingIce, sendRoomSignal, setupPeerConnection, updateStatusOnBackend]
  );

  const handleAnswerReceived = useCallback(
    async (call: VoiceCallSession, answer: RTCSessionDescriptionInit) => {
      if (activeCallRef.current?.id !== call.id) return;
      const dedupeKey = buildSignalDedupeKey({
        callId: call.id,
        type: 'call:answer',
        fromUserId: call.calleeId,
        data: answer,
      });
      if (processedSignalKeysRef.current.has(dedupeKey)) return;

      const pc = peerConnectionRef.current;
      if (!pc) return;
      if (pc.signalingState !== 'have-local-offer') return;

      processedSignalKeysRef.current.add(dedupeKey);
      logVoiceDiagnostic({ event: 'answer_received', callId: call.id, status: call.status });

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        answerHandledRef.current = true;
        await flushPendingIce(pc, call.id);
      } catch (err) {
        logVoiceDiagnostic({
          event: 'channel_error',
          callId: call.id,
          status: call.status,
          error: err instanceof Error ? err.message : 'Không thể áp dụng SDP Answer',
        });
      }
    },
    [flushPendingIce]
  );

  const handleIceReceived = useCallback(
    async (callId: string, fromUserId: string, candidate: RTCIceCandidateInit) => {
      if (activeCallRef.current?.id !== callId) return;
      const dedupeKey = buildSignalDedupeKey({
        callId,
        type: 'call:ice',
        fromUserId,
        data: candidate,
      });
      if (processedSignalKeysRef.current.has(dedupeKey)) return;
      processedSignalKeysRef.current.add(dedupeKey);

      logVoiceDiagnostic({
        event: 'ice_candidate_received',
        callId,
        status: peerConnectionRef.current?.iceConnectionState || 'new',
      });

      const pc = peerConnectionRef.current;
      if (!pc || !pc.remoteDescription) {
        pendingIceRef.current.push(candidate);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        logVoiceDiagnostic({
          event: 'channel_error',
          callId,
          status: pc.iceConnectionState,
          error: err instanceof Error ? err.message : 'Lỗi thêm ICE candidate trực tiếp',
        });
      }
    },
    []
  );

  const createAndSendInitialOffer = useCallback(
    async (call: VoiceCallSession) => {
      if (directionRef.current !== 'outgoing') return;
      if (
        offerSentRoundRef.current &&
        offerSentRoundRef.current.callId === call.id &&
        offerSentRoundRef.current.round >= 0
      ) {
        return;
      }
      if (makingOfferRef.current) return;

      makingOfferRef.current = true;
      offerSentRoundRef.current = { callId: call.id, round: 0 };

      try {
        const pc = await setupPeerConnection(call);
        if (!pc.localDescription && activeCallRef.current?.id === call.id) {
          const offer = await pc.createOffer({ offerToReceiveAudio: true });
          logVoiceDiagnostic({ event: 'offer_created', callId: call.id, status: 'accepted' });
          await pc.setLocalDescription(offer);
          await sendRoomSignal(call, {
            type: 'call:offer',
            data: { type: offer.type, sdp: offer.sdp },
          });
        }
      } catch (err) {
        offerSentRoundRef.current = null;
        const reason = mapMicrophoneError(err);
        const updated = await updateStatusOnBackend(call, 'failed', reason);
        finalizeCallUi(updated, reason);
      } finally {
        makingOfferRef.current = false;
      }
    },
    [finalizeCallUi, sendRoomSignal, setupPeerConnection, updateStatusOnBackend]
  );

  const handleCallStatusUpdate = useCallback(
    async (incomingCall: VoiceCallSession) => {
      const current = activeCallRef.current;
      const myId = userRef.current?.id;
      if (!myId) return;

      if (incomingCall.callerId !== myId && incomingCall.calleeId !== myId) return;

      if (!current || current.id !== incomingCall.id) {
        if (
          incomingCall.calleeId === myId &&
          (incomingCall.status === 'calling' || incomingCall.status === 'ringing') &&
          !current
        ) {
          setUiState((prev) => ({
            ...prev,
            call: incomingCall,
            direction: 'incoming',
            connectionPhase: 'ringing',
            isMuted: false,
            durationSeconds: 0,
            errorMessage: null,
            audioPlaybackBlocked: false,
          }));
          startRingTone('incoming');
          if (incomingCall.status === 'calling') {
            void updateStatusOnBackend(incomingCall, 'ringing');
          }
        }
        return;
      }

      const merged: VoiceCallSession = {
        ...current,
        ...incomingCall,
        callToken: incomingCall.callToken || current.callToken,
      };

      if (TERMINAL_VOICE_STATUSES.has(merged.status)) {
        finalizeCallUi(merged);
        return;
      }

      if (merged.status === 'ringing' && directionRef.current === 'outgoing') {
        if (phaseRef.current === 'calling') {
          setUiState((prev) => ({
            ...prev,
            call: merged,
            connectionPhase: 'ringing',
          }));
        }
        return;
      }

      if (merged.status === 'accepted') {
        clearRingTimer();
        stopRingTone();

        logVoiceDiagnostic({ event: 'call_accepted', callId: merged.id, status: 'accepted' });

        if (phaseRef.current !== 'connected' && phaseRef.current !== 'reconnecting') {
          startConnectTimer(merged);
        }

        setUiState((prev) => ({
          ...prev,
          call: merged,
          connectionPhase:
            prev.connectionPhase === 'connected' || prev.connectionPhase === 'reconnecting'
              ? prev.connectionPhase
              : 'connecting',
        }));

        if (directionRef.current === 'outgoing') {
          await createAndSendInitialOffer(merged);
        }
      }
    },
    [
      clearRingTimer,
      createAndSendInitialOffer,
      finalizeCallUi,
      setUiState,
      startConnectTimer,
      startRingTone,
      stopRingTone,
      updateStatusOnBackend,
    ]
  );

  const handleRelaySignal = useCallback(
    async (
      call: VoiceCallSession,
      payload: {
        callId?: string;
        fromUserId?: string;
        type?: string;
        data?: unknown;
        call?: VoiceCallSession;
      },
      sourceLabel: string
    ) => {
      const myId = userRef.current?.id;
      const active = activeCallRef.current;
      if (!myId || !active || active.id !== call.id || payload.callId !== call.id) return;
      const expectedPeerId = active.callerId === myId ? active.calleeId : active.callerId;
      if (payload.fromUserId && payload.fromUserId !== expectedPeerId) return;

      if (payload.type === 'call:status' && payload.call) {
        await handleCallStatusUpdate(payload.call);
      } else if (payload.type === 'call:offer' && payload.data) {
        await handleOfferReceived(active, payload.data as RTCSessionDescriptionInit, sourceLabel);
      } else if (payload.type === 'call:answer' && payload.data) {
        await handleAnswerReceived(active, payload.data as RTCSessionDescriptionInit);
      } else if (payload.type === 'call:ice' && payload.data) {
        await handleIceReceived(active.id, expectedPeerId, payload.data as RTCIceCandidateInit);
      } else if (payload.type === 'call:ice-restart') {
        const dedupeKey = buildSignalDedupeKey({
          callId: active.id,
          type: 'call:ice-restart',
          fromUserId: expectedPeerId,
          data: payload.data,
        });
        if (processedSignalKeysRef.current.has(dedupeKey)) return;
        processedSignalKeysRef.current.add(dedupeKey);
        await attemptIceRestart(active, 'peer-request');
      }
    },
    [
      attemptIceRestart,
      handleAnswerReceived,
      handleCallStatusUpdate,
      handleIceReceived,
      handleOfferReceived,
    ]
  );

  // Join dedicated per-call Supabase Broadcast room strictly confirming SUBSCRIBED before marking ready
  const ensureRoomChannelJoined = useCallback(
    async (call: VoiceCallSession): Promise<boolean> => {
      const supabase = await getSupabaseClient();
      const myId = userRef.current?.id;
      if (!myId) return false;

      // In local / WebSocket + REST relay mode, signaling room is backed by WS + REST polling
      if (!supabase) {
        roomJoinedRef.current = true;
        roomCallIdRef.current = call.id;
        return true;
      }

      if (
        roomJoinedRef.current &&
        roomCallIdRef.current === call.id &&
        roomChannelRef.current
      ) {
        return true;
      }

      if (joiningRoomPromiseRef.current && joiningCallIdRef.current === call.id) {
        return joiningRoomPromiseRef.current;
      }

      const joinPromise = (async (): Promise<boolean> => {
        await teardownRoomChannel();
        joiningCallIdRef.current = call.id;

        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (activeCallRef.current?.id !== call.id && directionRef.current !== null) {
            return false;
          }

          const channel = supabase.channel(`voice-room-${call.id}`, {
            config: { broadcast: { self: false } },
          });

          channel.on('broadcast', { event: 'call:signal' }, ({ payload }: { payload?: any }) => {
            if (!payload || payload.callId !== call.id) return;
            const current = activeCallRef.current;
            if (!current || current.id !== call.id) return;
            void handleRelaySignal(current, payload, 'realtime-broadcast');
          });

          const outcome = await new Promise<'SUBSCRIBED' | 'ERROR'>((resolve) => {
            let settled = false;
            const timer = window.setTimeout(() => {
              if (!settled) {
                settled = true;
                logVoiceDiagnostic({
                  event: 'channel_error',
                  callId: call.id,
                  status: 'TIMED_OUT',
                  error: `Supabase Realtime channel timeout (lần ${attempt}/${maxAttempts})`,
                });
                resolve('ERROR');
              }
            }, 4500);

            channel.subscribe((subStatus, err) => {
              if (settled) return;
              if (subStatus === 'SUBSCRIBED') {
                settled = true;
                window.clearTimeout(timer);
                resolve('SUBSCRIBED');
              } else if (
                subStatus === 'CHANNEL_ERROR' ||
                subStatus === 'TIMED_OUT' ||
                subStatus === 'CLOSED'
              ) {
                settled = true;
                window.clearTimeout(timer);
                logVoiceDiagnostic({
                  event: 'channel_error',
                  callId: call.id,
                  status: subStatus,
                  error: err?.message || `Realtime status: ${subStatus}`,
                });
                resolve('ERROR');
              }
            });
          });

          if (outcome === 'SUBSCRIBED') {
            roomChannelRef.current = channel;
            roomCallIdRef.current = call.id;
            roomJoinedRef.current = true;
            logVoiceDiagnostic({
              event: 'channel_subscribed',
              callId: call.id,
              status: 'SUBSCRIBED',
            });
            setUiState((prev) =>
              prev.call?.id === call.id ? { ...prev, signalingFallbackActive: false } : prev
            );
            return true;
          }

          // Clean up failed channel before retry/fallback — NEVER mark failed channel joined
          await supabase.removeChannel(channel).catch(() => {});
          if (attempt < maxAttempts) {
            await new Promise((r) => window.setTimeout(r, attempt === 1 ? 350 : 750));
          }
        }

        // Realtime failed -> clearly activate Backend REST/WS relay fallback instead of silently failing
        roomChannelRef.current = null;
        roomCallIdRef.current = null;
        roomJoinedRef.current = false;
        setUiState((prev) =>
          prev.call?.id === call.id ? { ...prev, signalingFallbackActive: true } : prev
        );
        return false;
      })().finally(() => {
        if (joiningCallIdRef.current === call.id) {
          joiningRoomPromiseRef.current = null;
          joiningCallIdRef.current = null;
        }
      });

      joiningRoomPromiseRef.current = joinPromise;
      return joinPromise;
    },
    [handleRelaySignal, setUiState, teardownRoomChannel]
  );

  const handleIncomingInvite = useCallback(
    async (call: VoiceCallSession) => {
      const myId = userRef.current?.id;
      if (!myId || call.calleeId !== myId || call.callerId === myId) return;
      if (TERMINAL_VOICE_STATUSES.has(call.status)) return;

      const current = activeCallRef.current;
      if (current && current.id !== call.id && phaseRef.current !== 'ended') {
        await updateStatusOnBackend(
          call,
          'rejected',
          `${userRef.current?.name || 'Người nhận'} đang bận.`
        );
        return;
      }

      if (current?.id === call.id) return;

      clearTimers();
      setUiState((prev) => ({
        ...prev,
        call,
        direction: 'incoming',
        connectionPhase: 'ringing',
        isMuted: false,
        durationSeconds: 0,
        errorMessage: null,
        audioPlaybackBlocked: false,
        signalingFallbackActive: false,
      }));
      startRingTone('incoming');

      void ensureRoomChannelJoined(call);
      if (call.status === 'calling') {
        void updateStatusOnBackend(call, 'ringing');
      }
    },
    [clearTimers, ensureRoomChannelJoined, setUiState, startRingTone, updateStatusOnBackend]
  );

  // Fallback polling for status + signaling relay while calling/ringing/connecting/reconnecting.
  // Guarantees caller receives `accepted` and both peers receive Offer/Answer/ICE even if
  // Supabase Realtime or WebSocket misses a packet or drops on Serverless.
  useEffect(() => {
    const callId = state.call?.id;
    const callToken = state.call?.callToken;
    const phase = state.connectionPhase;
    if (!user || !callId || phase === 'idle' || phase === 'ended' || phase === 'connected') {
      return;
    }

    let cancelled = false;
    let inFlight = false;

    const syncSignals = async () => {
      if (cancelled || inFlight) return;
      const current = activeCallRef.current;
      if (!current || current.id !== callId) return;
      inFlight = true;
      try {
        const tokenQuery = callToken ? `&callToken=${encodeURIComponent(callToken)}` : '';
        const res = await apiGet<{
          call: VoiceCallSession;
          signals: VoiceCallRelaySignal[];
          latestSeq: number;
        }>(`/api/calls/${callId}/signals?afterSeq=${lastSignalSeqRef.current}${tokenQuery}`);

        if (cancelled || activeCallRef.current?.id !== callId) return;
        if (typeof res.latestSeq === 'number' && res.latestSeq > lastSignalSeqRef.current) {
          lastSignalSeqRef.current = res.latestSeq;
        }
        if (res.call) {
          await handleCallStatusUpdate(res.call);
        }
        if (Array.isArray(res.signals)) {
          for (const sig of res.signals) {
            if (cancelled || activeCallRef.current?.id !== callId) break;
            const latest = activeCallRef.current;
            if (!latest) break;
            await handleRelaySignal(latest, sig, 'backend-relay-poll');
          }
        }
      } catch {
        // Ignore transient poll errors; next tick or Realtime/WS handles delivery
      } finally {
        inFlight = false;
      }
    };

    const initialTimer = window.setTimeout(() => {
      void syncSignals();
    }, 350);
    const interval = window.setInterval(() => {
      void syncSignals();
    }, 1100);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [
    user,
    state.call?.id,
    state.call?.callToken,
    state.connectionPhase,
    handleCallStatusUpdate,
    handleRelaySignal,
  ]);

  // Single global inbox subscription (Supabase Realtime OR shared /ws/chat)
  useEffect(() => {
    if (!user) {
      cleanupMediaAndPeer();
      void teardownRoomChannel();
      setUiState(() => ({
        call: null,
        direction: null,
        connectionPhase: 'idle',
        isMuted: false,
        durationSeconds: 0,
        errorMessage: null,
        turnConfigured: true,
        audioPlaybackBlocked: false,
        signalingFallbackActive: false,
      }));
      return;
    }

    let active = true;
    let cleanupSupabase: (() => void) | undefined;

    apiGet<{ call: VoiceCallSession | null }>('/api/calls/active')
      .then((res) => {
        if (!active || !res?.call) return;
        if (
          res.call.calleeId === user.id &&
          (res.call.status === 'calling' || res.call.status === 'ringing')
        ) {
          void handleIncomingInvite(res.call);
        }
      })
      .catch(() => {});

    const unsubscribeWs = subscribeChatSocket((evt) => {
      if (!active) return;
      if (evt.type === 'call:invite' && evt.call) {
        void handleIncomingInvite(evt.call);
      } else if (evt.type === 'call:status' && evt.call) {
        void handleCallStatusUpdate(evt.call);
      } else if (evt.type === 'call:offer') {
        const current = activeCallRef.current;
        if (current && current.id === evt.callId) {
          const expectedPeer = current.callerId === user.id ? current.calleeId : current.callerId;
          if (evt.fromUserId === expectedPeer) {
            void handleOfferReceived(current, evt.data, 'ws');
          }
        }
      } else if (evt.type === 'call:answer') {
        const current = activeCallRef.current;
        if (current && current.id === evt.callId) {
          const expectedPeer = current.callerId === user.id ? current.calleeId : current.callerId;
          if (evt.fromUserId === expectedPeer) {
            void handleAnswerReceived(current, evt.data);
          }
        }
      } else if (evt.type === 'call:ice') {
        const current = activeCallRef.current;
        if (current && current.id === evt.callId) {
          const expectedPeer = current.callerId === user.id ? current.calleeId : current.callerId;
          if (evt.fromUserId === expectedPeer) {
            void handleIceReceived(current.id, expectedPeer, evt.data);
          }
        }
      } else if (evt.type === 'call:ice-restart') {
        const current = activeCallRef.current;
        if (current && current.id === evt.callId) {
          const expectedPeer = current.callerId === user.id ? current.calleeId : current.callerId;
          if (evt.fromUserId === expectedPeer) {
            void handleRelaySignal(current, evt, 'ws');
          }
        }
      } else if (evt.type === 'call:error' && evt.error) {
        onToast?.(evt.error, 'error');
      }
    });

    (async () => {
      const supabase = await getSupabaseClient();
      if (!supabase || !active) return;

      const inboxChannel = supabase
        .channel(`voice-inbox-${user.id}`, {
          config: { broadcast: { self: false } },
        })
        .on('broadcast', { event: 'call:signal' }, ({ payload }: { payload?: any }) => {
          if (!active || !payload) return;
          if (payload.type === 'call:invite' && payload.call) {
            void handleIncomingInvite(payload.call as VoiceCallSession);
          } else if (payload.type === 'call:status' && payload.call) {
            void handleCallStatusUpdate(payload.call as VoiceCallSession);
          }
        })
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'voice_calls',
            filter: `callee_id=eq.${user.id}`,
          },
          (payload) => {
            if (!active || !payload.new) return;
            const row = payload.new as any;
            const mapped: VoiceCallSession = {
              id: row.id,
              callerId: row.caller_id,
              callerName: row.caller_name,
              callerRole: row.caller_role,
              callerAvatarUrl: row.caller_avatar_url || undefined,
              calleeId: row.callee_id,
              calleeName: row.callee_name,
              calleeRole: row.callee_role,
              calleeAvatarUrl: row.callee_avatar_url || undefined,
              status: row.status,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
              answeredAt: row.answered_at || undefined,
              endedAt: row.ended_at || undefined,
              endedBy: row.ended_by || undefined,
              endReason: row.end_reason || undefined,
            };
            if (mapped.status === 'calling' || mapped.status === 'ringing') {
              void handleIncomingInvite(mapped);
            } else {
              void handleCallStatusUpdate(mapped);
            }
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'voice_calls',
            filter: `caller_id=eq.${user.id}`,
          },
          (payload) => {
            if (!active || !payload.new) return;
            const row = payload.new as any;
            const mapped: VoiceCallSession = {
              id: row.id,
              callerId: row.caller_id,
              callerName: row.caller_name,
              callerRole: row.caller_role,
              callerAvatarUrl: row.caller_avatar_url || undefined,
              calleeId: row.callee_id,
              calleeName: row.callee_name,
              calleeRole: row.callee_role,
              calleeAvatarUrl: row.callee_avatar_url || undefined,
              status: row.status,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
              answeredAt: row.answered_at || undefined,
              endedAt: row.ended_at || undefined,
              endedBy: row.ended_by || undefined,
              endReason: row.end_reason || undefined,
            };
            void handleCallStatusUpdate(mapped);
          }
        )
        .subscribe();

      cleanupSupabase = () => {
        supabase.removeChannel(inboxChannel).catch(() => {});
      };
    })();

    return () => {
      active = false;
      unsubscribeWs();
      if (cleanupSupabase) cleanupSupabase();
    };
  }, [
    user,
    cleanupMediaAndPeer,
    teardownRoomChannel,
    setUiState,
    handleIncomingInvite,
    handleCallStatusUpdate,
    handleOfferReceived,
    handleAnswerReceived,
    handleIceReceived,
    handleRelaySignal,
    onToast,
  ]);

  // Handle network offline during active calls
  useEffect(() => {
    const handleOffline = () => {
      const current = activeCallRef.current;
      if (!current || phaseRef.current === 'idle' || phaseRef.current === 'ended') return;
      setUiState((prev) => ({
        ...prev,
        connectionPhase: 'reconnecting',
        errorMessage: 'Mất kết nối Internet — đang chờ kết nối lại...',
      }));
      if (!reconnectTimerRef.current) {
        reconnectTimerRef.current = window.setTimeout(() => {
          if (typeof navigator !== 'undefined' && navigator.onLine === false && activeCallRef.current) {
            const offlineReason = 'Mất kết nối Internet trong khi gọi.';
            void updateStatusOnBackend(activeCallRef.current, 'failed', offlineReason).then(
              (updated) => {
                finalizeCallUi(updated, offlineReason);
              }
            );
          }
        }, RECONNECT_GRACE_MS);
      }
    };

    const handleOnline = () => {
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const current = activeCallRef.current;
      const pc = peerConnectionRef.current;
      if (!current || !pc) return;
      if (
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed' ||
        pc.connectionState === 'connected'
      ) {
        setUiState((prev) => ({
          ...prev,
          connectionPhase: 'connected',
          errorMessage: null,
        }));
      } else if (phaseRef.current === 'reconnecting') {
        void attemptIceRestart(current, 'disconnected');
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [attemptIceRestart, finalizeCallUi, setUiState, updateStatusOnBackend]);

  // Release mic and notify peer cleanly if closing browser tab during a call
  useEffect(() => {
    const handlePageHide = () => {
      const current = activeCallRef.current;
      if (current && phaseRef.current !== 'idle' && phaseRef.current !== 'ended') {
        cleanupMediaAndPeer();
        void updateStatusOnBackend(current, 'ended', 'Người dùng đã đóng phiên làm việc.');
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [cleanupMediaAndPeer, updateStatusOnBackend]);

  const startCall = useCallback(
    async (peer: ChatPeer) => {
      const me = userRef.current;
      if (!me) {
        onToast?.('Vui lòng đăng nhập để thực hiện cuộc gọi thoại.', 'error');
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        onToast?.('Bạn đang ngoại tuyến. Vui lòng kiểm tra kết nối Internet.', 'error');
        return;
      }
      if (activeCallRef.current && phaseRef.current !== 'idle' && phaseRef.current !== 'ended') {
        onToast?.('Bạn đang trong một cuộc gọi khác.', 'error');
        return;
      }

      clearTimers();

      try {
        await ensureLocalAudioStream();
      } catch (err) {
        const msg = mapMicrophoneError(err);
        onToast?.(msg, 'error');
        setUiState(() => ({
          call: {
            id: `mic-err-${Date.now()}`,
            callerId: me.id,
            callerName: me.name,
            callerRole: me.role,
            callerAvatarUrl: me.avatarUrl,
            calleeId: peer.id,
            calleeName: peer.name,
            calleeRole: peer.systemRole,
            calleeAvatarUrl: peer.avatarUrl,
            status: 'failed',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            endReason: msg,
          },
          direction: 'outgoing',
          connectionPhase: 'ended',
          isMuted: false,
          durationSeconds: 0,
          errorMessage: msg,
          turnConfigured: turnConfiguredRef.current,
          audioPlaybackBlocked: false,
          signalingFallbackActive: false,
        }));
        return;
      }

      try {
        const res = await apiPost<{ call: VoiceCallSession }>('/api/calls/initiate', {
          calleeId: peer.id,
        });
        const call = res.call;

        setUiState(() => ({
          call,
          direction: 'outgoing',
          connectionPhase: 'calling',
          isMuted: false,
          durationSeconds: 0,
          errorMessage: null,
          turnConfigured: turnConfiguredRef.current,
          audioPlaybackBlocked: false,
          signalingFallbackActive: false,
        }));

        startRingTone('outgoing');
        await ensureRoomChannelJoined(call);
        await sendDirectInboxSignal(peer.id, { type: 'call:invite', call });

        // Ring timeout applies strictly while still calling/ringing — never after accepted!
        ringTimerRef.current = window.setTimeout(() => {
          const active = activeCallRef.current;
          if (
            active &&
            active.id === call.id &&
            isRingPhase(phaseRef.current) &&
            (active.status === 'calling' || active.status === 'ringing')
          ) {
            void updateStatusOnBackend(active, 'missed', 'Không có phản hồi.').then((updated) => {
              finalizeCallUi(updated, 'Không có phản hồi.');
            });
          }
        }, RING_TIMEOUT_MS);
      } catch (err: any) {
        cleanupMediaAndPeer();
        const msg = err?.message || 'Không thể bắt đầu cuộc gọi thoại.';
        onToast?.(msg, 'error');
      }
    },
    [
      cleanupMediaAndPeer,
      clearTimers,
      ensureLocalAudioStream,
      ensureRoomChannelJoined,
      finalizeCallUi,
      onToast,
      sendDirectInboxSignal,
      setUiState,
      startRingTone,
      updateStatusOnBackend,
    ]
  );

  // Strict 12-step accept flow:
  // 1) Check Internet + Mic -> 2) Join signaling room (or Backend relay fallback) ->
  // 3) Create RTCPeerConnection + add audio track -> 4) Confirm 'accepted' on Backend (throws on failure!) ->
  // 5) Start CONNECT_TIMEOUT_MS -> 6) Exchange Offer/Answer/ICE until ICE/PeerConnection connected.
  const acceptCall = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || directionRef.current !== 'incoming') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const offlineMsg = 'Không có kết nối Internet để trả lời cuộc gọi.';
      onToast?.(offlineMsg, 'error');
      return;
    }

    clearRingTimer();
    stopRingTone();

    setUiState((prev) => ({
      ...prev,
      connectionPhase: 'connecting',
      errorMessage: null,
    }));

    try {
      await ensureLocalAudioStream();
      await ensureRoomChannelJoined(call);
      await setupPeerConnection(call);

      const updated = await updateStatusOnBackend(call, 'accepted', undefined, {
        throwOnError: true,
      });

      logVoiceDiagnostic({ event: 'call_accepted', callId: updated.id, status: 'accepted' });

      setUiState((prev) => ({
        ...prev,
        call: updated,
        connectionPhase:
          prev.connectionPhase === 'connected' || prev.connectionPhase === 'reconnecting'
            ? prev.connectionPhase
            : 'connecting',
      }));

      if (phaseRef.current !== 'connected') {
        startConnectTimer(updated);
      }
    } catch (err) {
      const reason = mapMicrophoneError(err);
      const updated = await updateStatusOnBackend(call, 'failed', reason);
      finalizeCallUi(updated, reason);
    }
  }, [
    clearRingTimer,
    ensureLocalAudioStream,
    ensureRoomChannelJoined,
    finalizeCallUi,
    onToast,
    setUiState,
    setupPeerConnection,
    startConnectTimer,
    stopRingTone,
    updateStatusOnBackend,
  ]);

  const rejectCall = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || directionRef.current !== 'incoming') return;
    clearTimers();
    stopRingTone();
    const updated = await updateStatusOnBackend(call, 'rejected', 'Đã từ chối cuộc gọi.');
    finalizeCallUi(updated);
  }, [clearTimers, finalizeCallUi, stopRingTone, updateStatusOnBackend]);

  const endCall = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call) {
      cleanupMediaAndPeer();
      setUiState((prev) => ({
        ...prev,
        call: null,
        direction: null,
        connectionPhase: 'idle',
        isMuted: false,
        durationSeconds: 0,
        errorMessage: null,
        audioPlaybackBlocked: false,
        signalingFallbackActive: false,
      }));
      return;
    }

    const updated = await updateStatusOnBackend(call, 'ended', 'Cuộc gọi đã kết thúc.');
    finalizeCallUi(updated);
  }, [cleanupMediaAndPeer, finalizeCallUi, setUiState, updateStatusOnBackend]);

  const toggleMute = useCallback(() => {
    const nextMuted = !isMutedRef.current;
    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getAudioTracks()) {
        track.enabled = !nextMuted;
      }
    }
    setUiState((prev) => ({ ...prev, isMuted: nextMuted }));
  }, [setUiState]);

  const retryRemoteAudioPlayback = useCallback(async () => {
    const el = remoteAudioRef.current;
    if (!el) return;
    try {
      await el.play();
      setUiState((prev) => ({ ...prev, audioPlaybackBlocked: false }));
    } catch {
      onToast?.('Trình duyệt vẫn đang chặn phát âm thanh. Hãy chạm lại màn hình để bật.', 'error');
    }
  }, [onToast, setUiState]);

  const dismissCallBanner = useCallback(() => {
    cleanupMediaAndPeer();
    void teardownRoomChannel();
    setUiState((prev) => ({
      ...prev,
      call: null,
      direction: null,
      connectionPhase: 'idle',
      isMuted: false,
      durationSeconds: 0,
      errorMessage: null,
      audioPlaybackBlocked: false,
      signalingFallbackActive: false,
    }));
  }, [cleanupMediaAndPeer, setUiState, teardownRoomChannel]);

  return {
    callState: state,
    remoteAudioRef,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
    retryRemoteAudioPlayback,
    dismissCallBanner,
  };
}

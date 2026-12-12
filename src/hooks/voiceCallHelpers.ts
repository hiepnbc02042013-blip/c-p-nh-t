import type { VoiceCallStatus } from '../types';

export const RING_TIMEOUT_MS = 35_000;
export const CONNECT_TIMEOUT_MS = 22_000;
export const RECONNECT_GRACE_MS = 12_000;
export const MAX_ICE_RESTARTS = 2;

export const TERMINAL_VOICE_STATUSES = new Set<VoiceCallStatus>([
  'rejected',
  'ended',
  'missed',
  'failed',
]);

export type VoiceDiagnosticEvent =
  | 'channel_subscribed'
  | 'channel_error'
  | 'call_accepted'
  | 'offer_created'
  | 'offer_sent'
  | 'offer_received'
  | 'answer_created'
  | 'answer_sent'
  | 'answer_received'
  | 'ice_candidate_sent'
  | 'ice_candidate_received'
  | 'ice_connection_state'
  | 'peer_connection_state'
  | 'call_failed'
  | 'call_ended';

export function sanitizeLogText(value?: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]')
    .replace(/(token|secret|credential|password|key)=([^\s&]+)/gi, '$1=[redacted]')
    .trim();
  return cleaned ? cleaned.slice(0, 180) : undefined;
}

export function formatVoiceDiagnosticEntry(params: {
  event: VoiceDiagnosticEvent;
  callId: string;
  status?: string;
  error?: string;
  detail?: string;
}) {
  return {
    timestamp: new Date().toISOString(),
    callId: params.callId,
    event: params.event,
    ...(params.status ? { status: params.status } : {}),
    ...(params.error ? { error: sanitizeLogText(params.error) } : {}),
    ...(params.detail ? { detail: sanitizeLogText(params.detail) } : {}),
  };
}

export function logVoiceDiagnostic(params: {
  event: VoiceDiagnosticEvent;
  callId: string;
  status?: string;
  error?: string;
  detail?: string;
}): void {
  const entry = formatVoiceDiagnosticEntry(params);
  if (params.error) {
    console.warn('[VoiceCall]', entry);
  } else {
    console.info('[VoiceCall]', entry);
  }
}

export function mapMicrophoneError(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name?: string }).name || '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Bạn đã từ chối quyền truy cập micro. Vui lòng cấp quyền micro trong trình duyệt để gọi thoại.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'Không tìm thấy micro trên thiết bị của bạn.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Micro đang được sử dụng bởi một ứng dụng khác.';
    }
    if (name === 'OverconstrainedError') {
      return 'Thiết bị micro hiện tại không đáp ứng cấu hình âm thanh.';
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Không thể truy cập micro. Vui lòng kiểm tra lại quyền thiết bị.';
}

export function buildSignalDedupeKey(params: {
  callId: string;
  type: string;
  fromUserId?: string;
  data?: unknown;
}): string {
  const { callId, type, fromUserId, data } = params;
  if (type === 'call:offer' || type === 'call:answer') {
    const sdp =
      data && typeof data === 'object' && 'sdp' in data
        ? String((data as { sdp?: string }).sdp || '')
        : '';
    return `${callId}:${type}:${fromUserId || ''}:${sdp.slice(0, 120)}:${sdp.length}`;
  }
  if (type === 'call:ice') {
    const cand =
      data && typeof data === 'object' && 'candidate' in data
        ? String((data as { candidate?: string }).candidate || '')
        : '';
    const mid =
      data && typeof data === 'object' && 'sdpMid' in data
        ? String((data as { sdpMid?: string }).sdpMid || '')
        : '';
    return `${callId}:${type}:${fromUserId || ''}:${mid}:${cand}`;
  }
  if (type === 'call:ice-restart') {
    const round =
      data && typeof data === 'object' && 'round' in data
        ? String((data as { round?: number }).round || 0)
        : '0';
    return `${callId}:${type}:${fromUserId || ''}:${round}`;
  }
  return `${callId}:${type}:${fromUserId || ''}:${JSON.stringify(data || {})}`;
}

export function buildConnectTimeoutReason(params: {
  direction: 'outgoing' | 'incoming' | null;
  offerHandled: boolean;
  answerHandled: boolean;
  turnConfigured: boolean;
  iceState?: string;
}): string {
  if (params.direction === 'incoming' && !params.offerHandled) {
    return 'Hết thời gian chờ tín hiệu kết nối (Offer) từ người gọi.';
  }
  if (params.direction === 'outgoing' && !params.answerHandled) {
    return 'Hết thời gian chờ phản hồi WebRTC (Answer) từ người nhận.';
  }
  if (!params.turnConfigured) {
    return 'Hết thời gian thiết lập âm thanh WebRTC. Nếu hai thiết bị khác mạng, cần cấu hình TURN server.';
  }
  if (params.iceState === 'checking' || params.iceState === 'new') {
    return 'Không thể hoàn tất kết nối đường truyền ICE/WebRTC giữa hai thiết bị.';
  }
  return 'Hết thời gian thiết lập kết nối âm thanh.';
}

export function isRingPhase(phase: string): boolean {
  return phase === 'calling' || phase === 'ringing';
}

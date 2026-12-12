import type {
  AuthUser,
  VoiceCallIceConfig,
  VoiceCallRelaySignal,
  VoiceCallSession,
  VoiceCallStatus,
} from '../src/types.ts';
import { supabaseData } from './dataModules.ts';
import { getLocalFallbackBackend } from './localFallback.ts';
import {
  decodeBase64UrlToString,
  encodeBase64Url,
  getRuntimeEnv,
  hmacSha256Base64Url,
  randomHex,
  utf8ByteLength,
  verifyHmacSha256Base64Url,
} from './runtimeEnv.ts';
import { getSupabaseAdmin, isSupabaseConfigured } from './supabase.ts';

let ephemeralCallSecret: string | null = null;
const RING_EXPIRE_MS = 65_000;
const ACTIVE_CALL_MAX_MS = 6 * 60 * 60 * 1000;
const MAX_SIGNALS_PER_CALL = 250;
const MAX_SIGNAL_PAYLOAD_BYTES = 32_768;
const TERMINAL_STATUSES = new Set<VoiceCallStatus>(['rejected', 'ended', 'missed', 'failed']);

interface VoiceCallRow {
  id: string;
  caller_id: string;
  caller_name: string;
  caller_role: AuthUser['role'];
  caller_avatar_url: string | null;
  callee_id: string;
  callee_name: string;
  callee_role: AuthUser['role'];
  callee_avatar_url: string | null;
  status: VoiceCallStatus;
  end_reason: string | null;
  ended_by: string | null;
  answered_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

interface VoiceCallSignalRow {
  seq: number;
  call_id: string;
  sender_id: string;
  receiver_id: string;
  signal_type: VoiceCallRelaySignal['type'];
  payload: { data?: unknown; call?: VoiceCallSession } | null;
  created_at: string;
}

interface CallTokenPayload {
  callId: string;
  callerId: string;
  calleeId: string;
  callerName: string;
  callerRole: AuthUser['role'];
  calleeName: string;
  calleeRole: AuthUser['role'];
  exp: number;
}

interface MemorySignalEntry extends VoiceCallRelaySignal {
  toUserId: string;
}

const memoryCalls = new Map<string, VoiceCallSession>();
const memorySignals = new Map<string, MemorySignalEntry[]>();
let nextMemorySignalSeq = 1;

function getCallSigningSecret(): string {
  const fromEnv =
    getRuntimeEnv('SESSION_SECRET').trim() ||
    getRuntimeEnv('SUPABASE_SERVICE_ROLE_KEY').trim();
  if (fromEnv) return fromEnv;
  const localBackend = getLocalFallbackBackend();
  if (localBackend) return localBackend.getSessionSecret();
  if (!ephemeralCallSecret) {
    ephemeralCallSecret = randomHex(32);
  }
  return ephemeralCallSecret;
}

function isMissingTableError(
  error: { code?: string; message?: string } | null | undefined,
  tableName = 'voice_calls'
): boolean {
  if (!error) return false;
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    Boolean(error.message && error.message.toLowerCase().includes(tableName))
  );
}

export function sanitizeDiagnosticText(input?: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]')
    .replace(/(token|secret|credential|password|key)=([^\s&]+)/gi, '$1=[redacted]')
    .trim();
  return trimmed ? trimmed.slice(0, 200) : undefined;
}

export function logVoiceCallDiagnostic(params: {
  event: string;
  callId: string;
  status?: string;
  error?: string;
  detail?: string;
}): void {
  const record = {
    timestamp: new Date().toISOString(),
    callId: params.callId,
    event: params.event,
    ...(params.status ? { status: params.status } : {}),
    ...(params.error ? { error: sanitizeDiagnosticText(params.error) } : {}),
    ...(params.detail ? { detail: sanitizeDiagnosticText(params.detail) } : {}),
  };
  if (params.error) {
    console.warn('[VoiceCall]', JSON.stringify(record));
  } else {
    console.info('[VoiceCall]', JSON.stringify(record));
  }
}

async function mapRowToCall(row: VoiceCallRow, includeToken = false): Promise<VoiceCallSession> {
  const session: VoiceCallSession = {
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
  if (includeToken) {
    session.callToken = await signCallToken(session);
  }
  return session;
}

function isCallStale(call: VoiceCallSession): boolean {
  const ageMs = Date.now() - new Date(call.updatedAt || call.createdAt).getTime();
  if (call.status === 'calling' || call.status === 'ringing') {
    return ageMs > RING_EXPIRE_MS;
  }
  if (call.status === 'accepted') {
    return ageMs > ACTIVE_CALL_MAX_MS;
  }
  return false;
}

function pruneSignalsForCallMemory(callId: string): void {
  memorySignals.delete(callId);
}

async function pruneSignalsForCall(callId: string): Promise<void> {
  pruneSignalsForCallMemory(callId);
  if (isSupabaseConfigured()) {
    try {
      const admin = getSupabaseAdmin();
      await admin.from('voice_call_signals').delete().eq('call_id', callId);
    } catch {
      // ignore missing table or cleanup failure
    }
  }
}

function pruneMemoryCalls(): void {
  const now = Date.now();
  for (const [id, call] of memoryCalls.entries()) {
    if (isCallStale(call)) {
      call.status = call.status === 'accepted' ? 'ended' : 'missed';
      call.endedAt = new Date(now).toISOString();
      call.updatedAt = call.endedAt;
      call.endReason = call.status === 'missed' ? 'Không có phản hồi' : 'Hết thời gian chờ';
      pruneSignalsForCallMemory(id);
    }
    if (
      TERMINAL_STATUSES.has(call.status) &&
      now - new Date(call.updatedAt || call.createdAt).getTime() > 15 * 60 * 1000
    ) {
      memoryCalls.delete(id);
      pruneSignalsForCallMemory(id);
    }
  }
}

export async function signCallToken(
  call: Pick<
    VoiceCallSession,
    'id' | 'callerId' | 'calleeId' | 'callerName' | 'callerRole' | 'calleeName' | 'calleeRole'
  >
): Promise<string> {
  const payload: CallTokenPayload = {
    callId: call.id,
    callerId: call.callerId,
    calleeId: call.calleeId,
    callerName: call.callerName,
    callerRole: call.callerRole,
    calleeName: call.calleeName,
    calleeRole: call.calleeRole,
    exp: Date.now() + 2 * 60 * 60 * 1000,
  };
  const encoded = encodeBase64Url(JSON.stringify(payload));
  const sig = await hmacSha256Base64Url(getCallSigningSecret(), encoded);
  return `${encoded}.${sig}`;
}

export async function verifyCallToken(token?: string): Promise<CallTokenPayload | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const ok = await verifyHmacSha256Base64Url(getCallSigningSecret(), encoded, sig);
  if (!ok) return null;
  try {
    const parsed = JSON.parse(decodeBase64UrlToString(encoded)) as CallTokenPayload;
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    if (!parsed.callId || !parsed.callerId || !parsed.calleeId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getIceServerConfig(): VoiceCallIceConfig {
  const iceServers: VoiceCallIceConfig['iceServers'] = [
    {
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
        'stun:stun2.l.google.com:19302',
      ],
    },
  ];

  const rawTurnUrls = (getRuntimeEnv('TURN_URL') || getRuntimeEnv('TURN_URLS') || '').trim();
  const turnUsername = getRuntimeEnv('TURN_USERNAME').trim();
  const turnCredential = getRuntimeEnv('TURN_CREDENTIAL').trim();

  const turnUrls = rawTurnUrls
    .split(',')
    .map((u) => u.trim())
    .filter((u) => u.startsWith('turn:') || u.startsWith('turns:'));

  const turnConfigured = Boolean(turnUrls.length > 0 && turnUsername && turnCredential);
  let turnWarning: string | null = null;

  if (turnConfigured) {
    iceServers.push({
      urls: turnUrls,
      username: turnUsername,
      credential: turnCredential,
    });
  } else if (rawTurnUrls && (!turnUsername || !turnCredential || turnUrls.length === 0)) {
    turnWarning =
      'Cấu hình TURN chưa đầy đủ (cần TURN_URL bắt đầu bằng turn:/turns:, TURN_USERNAME và TURN_CREDENTIAL).';
  } else {
    turnWarning =
      'Chưa cấu hình TURN server — gọi thoại chỉ ổn định trên cùng mạng hoặc NAT đơn giản; khác mạng/4G cần TURN.';
  }

  return {
    iceServers,
    turnConfigured,
    turnServerCount: turnConfigured ? turnUrls.length : 0,
    turnWarning,
  };
}

export function getTurnDiagnosticSummary(): {
  turnConfigured: boolean;
  turnServerCount: number;
  turnWarning: string | null;
} {
  const cfg = getIceServerConfig();
  return {
    turnConfigured: cfg.turnConfigured,
    turnServerCount: cfg.turnServerCount || 0,
    turnWarning: cfg.turnWarning || null,
  };
}

async function resolvePeerUser(userId: string): Promise<AuthUser | null> {
  if (isSupabaseConfigured()) {
    const user = await supabaseData.getAuthUserById(userId);
    if (!user || user.locked) return null;
    return user;
  }
  const localBackend = getLocalFallbackBackend();
  if (!localBackend) return null;
  const state = localBackend.getState();
  const found = state.users.find((u) => u.id === userId && !u.locked);
  if (!found) return null;
  const member = state.members.find((m) => m.id === found.memberId);
  return {
    id: found.id,
    name: found.name,
    username: found.username,
    email: found.email,
    role: found.role,
    memberId: found.memberId,
    avatarUrl: found.avatarUrl || member?.avatarUrl,
    accentColor: member?.accentColor,
    locked: found.locked,
  };
}

export async function getCallById(callId: string): Promise<VoiceCallSession | null> {
  pruneMemoryCalls();
  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('voice_calls')
      .select('*')
      .eq('id', callId)
      .maybeSingle<VoiceCallRow>();
    if (!error && data) {
      return await mapRowToCall(data, true);
    }
    if (error && !isMissingTableError(error, 'voice_calls')) {
      throw Object.assign(new Error('Không thể truy vấn trạng thái cuộc gọi.'), { status: 500 });
    }
  }
  return memoryCalls.get(callId) || null;
}

export async function verifyParticipantAccess(
  actorId: string,
  callId: string,
  callToken?: string
): Promise<VoiceCallSession | null> {
  const existing = await getCallById(callId);
  if (existing) {
    if (existing.callerId !== actorId && existing.calleeId !== actorId) {
      return null;
    }
    return existing;
  }

  // Stateless serverless fallback if voice_calls SQL table hasn't been created yet
  const payload = await verifyCallToken(callToken);
  if (!payload || payload.callId !== callId) return null;
  if (payload.callerId !== actorId && payload.calleeId !== actorId) return null;
  const now = new Date().toISOString();
  return {
    id: payload.callId,
    callerId: payload.callerId,
    callerName: payload.callerName,
    callerRole: payload.callerRole,
    calleeId: payload.calleeId,
    calleeName: payload.calleeName,
    calleeRole: payload.calleeRole,
    status: 'calling',
    createdAt: now,
    updatedAt: now,
    callToken,
  };
}

export async function getActiveCallForUser(userId: string): Promise<VoiceCallSession | null> {
  pruneMemoryCalls();

  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('voice_calls')
      .select('*')
      .or(`caller_id.eq.${userId},callee_id.eq.${userId}`)
      .in('status', ['calling', 'ringing', 'accepted'])
      .order('created_at', { ascending: false })
      .limit(3)
      .returns<VoiceCallRow[]>();

    if (!error && data) {
      for (const row of data) {
        const mapped = await mapRowToCall(row, true);
        if (isCallStale(mapped)) {
          await admin
            .from('voice_calls')
            .update({
              status: mapped.status === 'accepted' ? 'ended' : 'missed',
              ended_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              end_reason: mapped.status === 'accepted' ? 'Hết thời gian chờ' : 'Không có phản hồi',
            })
            .eq('id', mapped.id);
          await pruneSignalsForCall(mapped.id);
          continue;
        }
        return mapped;
      }
      return null;
    }
  }

  for (const call of memoryCalls.values()) {
    if (
      (call.callerId === userId || call.calleeId === userId) &&
      !TERMINAL_STATUSES.has(call.status) &&
      !isCallStale(call)
    ) {
      return call;
    }
  }
  return null;
}

export async function initiateVoiceCall(
  caller: AuthUser,
  calleeId: string
): Promise<VoiceCallSession> {
  if (!calleeId || calleeId === caller.id) {
    throw Object.assign(new Error('Không thể gọi thoại cho chính mình.'), { status: 400 });
  }

  const callee = await resolvePeerUser(calleeId);
  if (!callee) {
    throw Object.assign(new Error('Thành viên này không tồn tại hoặc đang bị khóa.'), {
      status: 404,
    });
  }

  const callerBusy = await getActiveCallForUser(caller.id);
  if (callerBusy) {
    throw Object.assign(new Error('Bạn đang ở trong một cuộc gọi khác.'), { status: 409 });
  }

  const calleeBusy = await getActiveCallForUser(callee.id);
  if (calleeBusy) {
    throw Object.assign(new Error(`${callee.name} hiện đang bận trong một cuộc gọi khác.`), {
      status: 409,
    });
  }

  const now = new Date().toISOString();

  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('voice_calls')
      .insert({
        caller_id: caller.id,
        caller_name: caller.name,
        caller_role: caller.role,
        caller_avatar_url: caller.avatarUrl || null,
        callee_id: callee.id,
        callee_name: callee.name,
        callee_role: callee.role,
        callee_avatar_url: callee.avatarUrl || null,
        status: 'calling',
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single<VoiceCallRow>();

    if (!error && data) {
      const mapped = await mapRowToCall(data, true);
      memoryCalls.set(mapped.id, mapped);
      logVoiceCallDiagnostic({ event: 'call_initiated', callId: mapped.id, status: mapped.status });
      return mapped;
    }

    if (error && !isMissingTableError(error, 'voice_calls')) {
      throw Object.assign(new Error(error.message || 'Không thể khởi tạo cuộc gọi.'), {
        status: 500,
      });
    }
  }

  const session: VoiceCallSession = {
    id: globalThis.crypto.randomUUID(),
    callerId: caller.id,
    callerName: caller.name,
    callerRole: caller.role,
    callerAvatarUrl: caller.avatarUrl,
    calleeId: callee.id,
    calleeName: callee.name,
    calleeRole: callee.role,
    calleeAvatarUrl: callee.avatarUrl,
    status: 'calling',
    createdAt: now,
    updatedAt: now,
  };
  session.callToken = await signCallToken(session);
  memoryCalls.set(session.id, session);
  logVoiceCallDiagnostic({ event: 'call_initiated', callId: session.id, status: session.status });
  return session;
}

export async function enqueueVoiceCallSignal(params: {
  actorId: string;
  callId: string;
  signalType: VoiceCallRelaySignal['type'];
  data?: unknown;
  call?: VoiceCallSession;
  callToken?: string;
  allowTerminalStatusSignal?: boolean;
}): Promise<{ call: VoiceCallSession; peerId: string; relaySignal: VoiceCallRelaySignal }> {
  const { actorId, callId, signalType, data, call, callToken, allowTerminalStatusSignal } = params;
  const current = await verifyParticipantAccess(actorId, callId, callToken);
  if (!current) {
    throw Object.assign(
      new Error('Bạn không có quyền gửi tín hiệu vào cuộc gọi riêng này.'),
      { status: 403 }
    );
  }

  if (TERMINAL_STATUSES.has(current.status) && !allowTerminalStatusSignal) {
    throw Object.assign(new Error('Cuộc gọi này đã kết thúc, không thể gửi thêm tín hiệu.'), {
      status: 409,
    });
  }

  const peerId = current.callerId === actorId ? current.calleeId : current.callerId;
  const payloadObj: { data?: unknown; call?: VoiceCallSession } = {};
  if (data !== undefined) payloadObj.data = data;
  if (call) payloadObj.call = { ...call, callToken: undefined };

  const serializedSize = utf8ByteLength(JSON.stringify(payloadObj));
  if (serializedSize > MAX_SIGNAL_PAYLOAD_BYTES) {
    throw Object.assign(new Error('Gói tín hiệu WebRTC vượt quá kích thước cho phép.'), {
      status: 413,
    });
  }

  const createdAt = new Date().toISOString();
  let insertedSeq: number | null = null;

  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const { data: row, error } = await admin
      .from('voice_call_signals')
      .insert({
        call_id: callId,
        sender_id: actorId,
        receiver_id: peerId,
        signal_type: signalType,
        payload: payloadObj,
        created_at: createdAt,
      })
      .select('seq, created_at')
      .maybeSingle<{ seq: number; created_at: string }>();

    if (!error && row) {
      insertedSeq = Number(row.seq);
    } else if (error && !isMissingTableError(error, 'voice_call_signals')) {
      logVoiceCallDiagnostic({
        event: 'signal_relay_db_warn',
        callId,
        status: current.status,
        error: error.message,
      });
    }
  }

  const seq = insertedSeq ?? nextMemorySignalSeq++;
  const relaySignal: VoiceCallRelaySignal = {
    seq,
    callId: current.id,
    fromUserId: actorId,
    type: signalType,
    ...(data !== undefined ? { data } : {}),
    ...(payloadObj.call ? { call: payloadObj.call } : {}),
    createdAt,
  };

  const list = memorySignals.get(current.id) || [];
  list.push({ ...relaySignal, toUserId: peerId });
  if (list.length > MAX_SIGNALS_PER_CALL) {
    list.splice(0, list.length - MAX_SIGNALS_PER_CALL);
  }
  memorySignals.set(current.id, list);

  return { call: current, peerId, relaySignal };
}

export async function listVoiceCallSignalsSince(params: {
  actorId: string;
  callId: string;
  afterSeq: number;
  callToken?: string;
}): Promise<{ call: VoiceCallSession; signals: VoiceCallRelaySignal[]; latestSeq: number }> {
  const { actorId, callId, afterSeq, callToken } = params;
  const current = await verifyParticipantAccess(actorId, callId, callToken);
  if (!current) {
    throw Object.assign(
      new Error('Bạn không có quyền truy cập tín hiệu cuộc gọi riêng này.'),
      { status: 403 }
    );
  }

  const normalizedAfterSeq = Number.isFinite(afterSeq) && afterSeq >= 0 ? Math.floor(afterSeq) : 0;

  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('voice_call_signals')
      .select('seq, call_id, sender_id, receiver_id, signal_type, payload, created_at')
      .eq('call_id', callId)
      .eq('receiver_id', actorId)
      .gt('seq', normalizedAfterSeq)
      .order('seq', { ascending: true })
      .limit(100)
      .returns<VoiceCallSignalRow[]>();

    if (!error && Array.isArray(data)) {
      const dbSignals: VoiceCallRelaySignal[] = data.map((row) => ({
        seq: Number(row.seq),
        callId: row.call_id,
        fromUserId: row.sender_id,
        type: row.signal_type,
        ...(row.payload?.data !== undefined ? { data: row.payload.data } : {}),
        ...(row.payload?.call ? { call: row.payload.call } : {}),
        createdAt: row.created_at,
      }));
      const latestSeq = dbSignals.length
        ? Math.max(normalizedAfterSeq, ...dbSignals.map((s) => s.seq))
        : normalizedAfterSeq;
      return { call: current, signals: dbSignals, latestSeq };
    }

    if (error && !isMissingTableError(error, 'voice_call_signals')) {
      throw Object.assign(new Error('Không thể tải tín hiệu cuộc gọi.'), { status: 500 });
    }
  }

  const list = memorySignals.get(callId) || [];
  const filtered: VoiceCallRelaySignal[] = list
    .filter((entry) => entry.toUserId === actorId && entry.seq > normalizedAfterSeq)
    .map(({ toUserId: _ignore, ...rest }) => rest);

  const latestSeq = filtered.length
    ? Math.max(normalizedAfterSeq, ...filtered.map((s) => s.seq))
    : normalizedAfterSeq;

  return { call: current, signals: filtered, latestSeq };
}

export async function updateVoiceCallStatus(params: {
  actor: AuthUser;
  callId: string;
  nextStatus: VoiceCallStatus;
  endReason?: string;
  callToken?: string;
}): Promise<VoiceCallSession> {
  const { actor, callId, nextStatus, endReason, callToken } = params;
  const current = await verifyParticipantAccess(actor.id, callId, callToken);
  if (!current) {
    throw Object.assign(
      new Error('Bạn không có quyền tham gia hoặc điều khiển cuộc gọi riêng này.'),
      { status: 403 }
    );
  }

  if (TERMINAL_STATUSES.has(current.status)) {
    return current;
  }

  const isCaller = current.callerId === actor.id;
  const isCallee = current.calleeId === actor.id;

  if (nextStatus === 'ringing') {
    if (!isCallee) {
      throw Object.assign(new Error('Chỉ người nhận mới có thể báo đổ chuông.'), { status: 403 });
    }
    if (current.status !== 'calling') return current;
  } else if (nextStatus === 'accepted') {
    if (!isCallee) {
      throw Object.assign(new Error('Chỉ người nhận mới có thể chấp nhận cuộc gọi.'), {
        status: 403,
      });
    }
    if (current.status !== 'calling' && current.status !== 'ringing') {
      throw Object.assign(new Error('Cuộc gọi không còn ở trạng thái chờ trả lời.'), {
        status: 409,
      });
    }
  } else if (nextStatus === 'rejected') {
    if (!isCallee) {
      throw Object.assign(new Error('Chỉ người nhận mới có thể từ chối cuộc gọi.'), {
        status: 403,
      });
    }
  } else if (nextStatus === 'missed') {
    if (!isCaller && !isCallee) {
      throw Object.assign(new Error('Không có quyền cập nhật trạng thái cuộc gọi.'), { status: 403 });
    }
    if (current.status === 'accepted') {
      throw Object.assign(new Error('Cuộc gọi đã được chấp nhận, không thể đánh dấu nhỡ.'), {
        status: 409,
      });
    }
  }

  const now = new Date().toISOString();
  let updated: VoiceCallSession = {
    ...current,
    status: nextStatus,
    updatedAt: now,
    answeredAt: nextStatus === 'accepted' ? now : current.answeredAt,
    endedAt: TERMINAL_STATUSES.has(nextStatus) ? now : current.endedAt,
    endedBy: TERMINAL_STATUSES.has(nextStatus) ? actor.id : current.endedBy,
    endReason: endReason ? endReason.slice(0, 160) : current.endReason,
    callToken: current.callToken || (await signCallToken(current)),
  };

  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('voice_calls')
      .update({
        status: updated.status,
        updated_at: updated.updatedAt,
        answered_at: updated.answeredAt || null,
        ended_at: updated.endedAt || null,
        ended_by: updated.endedBy || null,
        end_reason: updated.endReason || null,
      })
      .eq('id', callId)
      .or(`caller_id.eq.${actor.id},callee_id.eq.${actor.id}`)
      .select('*')
      .maybeSingle<VoiceCallRow>();

    if (!error && data) {
      updated = await mapRowToCall(data, true);
    } else if (error && !isMissingTableError(error, 'voice_calls')) {
      throw Object.assign(new Error(error.message || 'Không thể cập nhật trạng thái cuộc gọi.'), {
        status: 500,
      });
    }
  }

  memoryCalls.set(callId, updated);

  if (nextStatus === 'accepted') {
    logVoiceCallDiagnostic({ event: 'call_accepted', callId, status: 'accepted' });
  } else if (nextStatus === 'failed') {
    logVoiceCallDiagnostic({
      event: 'call_failed',
      callId,
      status: 'failed',
      error: updated.endReason || 'call_failed',
    });
  } else if (TERMINAL_STATUSES.has(nextStatus)) {
    logVoiceCallDiagnostic({
      event: 'call_ended',
      callId,
      status: nextStatus,
      detail: updated.endReason,
    });
  }

  if (TERMINAL_STATUSES.has(updated.status)) {
    await pruneSignalsForCall(callId);
  } else {
    // Relay status update in case Realtime/WS notification was missed
    try {
      await enqueueVoiceCallSignal({
        actorId: actor.id,
        callId,
        signalType: 'call:status',
        call: updated,
        callToken: updated.callToken,
      });
    } catch {
      // non-fatal
    }
  }

  return updated;
}

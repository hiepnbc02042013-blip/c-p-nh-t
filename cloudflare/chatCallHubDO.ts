import { verifyTokenAsync } from '../server/auth.ts';
import { supabaseData } from '../server/dataModules.ts';
import { recordDmStreakActivity } from '../server/dmStreakService.ts';
import { markDataMutated } from '../server/republishSync.ts';
import {
  markCloudflareWorkersRuntime,
  setRuntimeEnv,
  type RuntimeEnvMap,
} from '../server/runtimeEnv.ts';
import { isSupabaseConfigured } from '../server/supabase.ts';
import {
  enqueueVoiceCallSignal,
  logVoiceCallDiagnostic,
} from '../server/voiceCallService.ts';
import { normalizePinterestAttachment } from '../src/utils/pinterest.ts';
import type {
  ChatAttachment,
  DirectMessage,
  MessageForwardInfo,
  MessageQuote,
} from '../src/types.ts';

export interface CfWebSocket extends WebSocket {
  serializeAttachment?(attachment: unknown): void;
  deserializeAttachment?(): unknown;
}

export interface CfDurableObjectState {
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
  waitUntil(promise: Promise<unknown>): void;
}

export interface CfDurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface CfDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): CfDurableObjectStub;
}

export interface CfFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface WorkerEnv extends RuntimeEnvMap {
  CHAT_CALL_HUB: CfDurableObjectNamespace;
  ASSETS?: CfFetcher;
}

interface CfWebSocketPairCtor {
  new (): { 0: WebSocket; 1: WebSocket };
}

function sanitizeText(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function sanitizeClientRequestId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return undefined;
  return trimmed;
}

function isSafeAttachmentUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/api/uploads/')) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeWsAttachment(raw: unknown): ChatAttachment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const att = raw as Record<string, unknown>;
  if (att.kind === 'pinterest_gif') {
    return normalizePinterestAttachment(att);
  }
  if (typeof att.url !== 'string' || !isSafeAttachmentUrl(att.url)) return undefined;
  const kind: ChatAttachment['kind'] =
    att.kind === 'image' ? 'image' : att.kind === 'video' ? 'video' : 'document';
  const posterUrl =
    typeof att.posterUrl === 'string' && isSafeAttachmentUrl(att.posterUrl)
      ? att.posterUrl.slice(0, 800)
      : undefined;
  return {
    url: att.url.slice(0, 800),
    fileName: sanitizeText(att.fileName, 160) || 'tep-dinh-kem',
    fileSize: sanitizeText(att.fileSize, 32) || '',
    kind,
    ...(posterUrl ? { posterUrl } : {}),
    ...(typeof att.mimeType === 'string' && att.mimeType
      ? { mimeType: sanitizeText(att.mimeType, 80) }
      : {}),
  };
}

/**
 * Durable Object coordinator for 1-1 realtime chat, presence, and WebRTC voice call signaling.
 * Uses Cloudflare WebSocket Hibernation API so active sockets stay connected cleanly at the edge.
 */
export class ChatAndCallHubDO {
  private readonly ctx: CfDurableObjectState;
  private readonly env: WorkerEnv;
  private readonly wsMessageRate = new Map<string, { count: number; resetAt: number }>();
  private readonly wsTypingRate = new Map<string, number>();

  constructor(ctx: CfDurableObjectState, env: WorkerEnv) {
    this.ctx = ctx;
    this.env = env;
    markCloudflareWorkersRuntime();
    setRuntimeEnv(env);
  }

  private getActiveUserSockets(excludeSocket?: WebSocket): Map<string, CfWebSocket[]> {
    const map = new Map<string, CfWebSocket[]>();
    for (const sock of this.ctx.getWebSockets()) {
      if (excludeSocket && sock === excludeSocket) continue;
      if (sock.readyState !== 1) continue;
      const meta = (sock.deserializeAttachment?.() as { userId?: string | null } | null) || null;
      const uid = meta?.userId;
      if (!uid) continue;
      const list = map.get(uid) || [];
      list.push(sock);
      map.set(uid, list);
    }
    return map;
  }

  private sendToUser(userId: string, eventObj: unknown): void {
    const payload = JSON.stringify(eventObj);
    const sockets = this.getActiveUserSockets().get(userId);
    if (!sockets) return;
    for (const sock of sockets) {
      try {
        sock.send(payload);
      } catch {
        // ignore closed sockets
      }
    }
  }

  private broadcastToAll(eventObj: unknown): void {
    const payload = JSON.stringify(eventObj);
    for (const sockets of this.getActiveUserSockets().values()) {
      for (const sock of sockets) {
        try {
          sock.send(payload);
        } catch {
          // ignore closed sockets
        }
      }
    }
  }

  private broadcastChatMessage(msg: DirectMessage): void {
    const payloadObj = { type: 'chat:message', message: msg };
    this.sendToUser(msg.senderId, payloadObj);
    if (msg.receiverId !== msg.senderId) {
      this.sendToUser(msg.receiverId, payloadObj);
    }
  }

  async fetch(request: Request): Promise<Response> {
    markCloudflareWorkersRuntime();
    setRuntimeEnv(this.env);
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/internal/broadcast') {
      const body = (await request.json().catch(() => null)) as {
        targets?: string[] | '*';
        event?: unknown;
      } | null;
      if (!body || body.event === undefined) {
        return new Response(JSON.stringify({ ok: false }), {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      if (body.targets === '*') {
        this.broadcastToAll(body.event);
      } else if (Array.isArray(body.targets)) {
        const uniqueTargets = new Set(body.targets.filter((t): t is string => typeof t === 'string' && t.length > 0));
        for (const uid of uniqueTargets) {
          this.sendToUser(uid, body.event);
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    if (
      url.pathname === '/ws/chat' &&
      request.headers.get('upgrade')?.toLowerCase() === 'websocket'
    ) {
      const PairCtor = (globalThis as unknown as { WebSocketPair?: CfWebSocketPairCtor }).WebSocketPair;
      if (!PairCtor) {
        return new Response('WebSocketPair is not available in this runtime.', { status: 500 });
      }
      const pair = new PairCtor();
      const client = pair[0];
      const server = pair[1] as CfWebSocket;

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment?.({ userId: null });

      return new Response(null, {
        status: 101,
        webSocket: client,
      } as ResponseInit & { webSocket: WebSocket });
    }

    return new Response('Not Found', { status: 404 });
  }

  async webSocketMessage(ws: CfWebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    markCloudflareWorkersRuntime();
    setRuntimeEnv(this.env);

    const text =
      typeof rawMessage === 'string'
        ? rawMessage
        : new TextDecoder().decode(new Uint8Array(rawMessage));

    try {
      const data = JSON.parse(text) as {
        type?: string;
        token?: string;
        receiverId?: string;
        content?: string;
        attachment?: ChatAttachment;
        replyTo?: { id?: string };
        forwardedFrom?: { originalSenderName?: string; originalMessageId?: string };
        clientRequestId?: string;
        isTyping?: boolean;
        callId?: string;
        callToken?: string;
        data?: unknown;
      };

      const attachment =
        (ws.deserializeAttachment?.() as { userId?: string | null } | null) || null;
      const authedUserId = attachment?.userId || null;

      if (data.type === 'auth' && typeof data.token === 'string') {
        const user = await verifyTokenAsync(data.token);
        if (!user || user.locked) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Phiên đăng nhập không hợp lệ.' }));
          ws.close(1008, 'Unauthorized');
          return;
        }

        const existingMap = this.getActiveUserSockets(ws);
        const wasOffline = !existingMap.has(user.id);
        ws.serializeAttachment?.({ userId: user.id });

        const onlineIds = new Set(existingMap.keys());
        onlineIds.add(user.id);

        ws.send(JSON.stringify({ type: 'auth:ok', userId: user.id }));
        ws.send(
          JSON.stringify({
            type: 'presence:list',
            onlineUserIds: Array.from(onlineIds),
          })
        );

        if (wasOffline) {
          this.broadcastToAll({
            type: 'presence:update',
            userId: user.id,
            isOnline: true,
          });
        }
        return;
      }

      if (!authedUserId) return;

      if (data.type === 'typing') {
        const receiverId = sanitizeText(data.receiverId, 80);
        if (!receiverId || receiverId === authedUserId) return;
        const now = Date.now();
        const lastAt = this.wsTypingRate.get(authedUserId) || 0;
        if (data.isTyping && now - lastAt < 700) return;
        this.wsTypingRate.set(authedUserId, now);
        this.sendToUser(receiverId, {
          type: 'typing',
          senderId: authedUserId,
          isTyping: Boolean(data.isTyping),
        });
        return;
      }

      if (data.type === 'chat:send') {
        const clientRequestId = sanitizeClientRequestId(data.clientRequestId);
        const sendChatError = (errorMsg: string) => {
          if (ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                type: 'chat:error',
                ...(clientRequestId ? { clientRequestId } : {}),
                error: errorMsg,
              })
            );
          }
        };

        if (!isSupabaseConfigured()) {
          sendChatError('Chưa cấu hình biến môi trường Supabase trên Cloudflare Workers.');
          return;
        }

        const now = Date.now();
        const bucket = this.wsMessageRate.get(authedUserId);
        if (!bucket || bucket.resetAt <= now) {
          this.wsMessageRate.set(authedUserId, { count: 1, resetAt: now + 30_000 });
        } else if (bucket.count >= 30) {
          sendChatError('Bạn gửi tin nhắn quá nhanh. Vui lòng chờ vài giây.');
          return;
        } else {
          bucket.count += 1;
        }

        try {
          const activeSender = await supabaseData.getAuthUserById(authedUserId);
          if (!activeSender || activeSender.locked) {
            sendChatError('Tài khoản không hợp lệ hoặc đã bị khóa.');
            return;
          }

          const receiverId = sanitizeText(data.receiverId, 80);
          const content = sanitizeText(data.content, 2000);
          const safeAttachment = sanitizeWsAttachment(data.attachment);
          const rawAtt = data.attachment as { kind?: string } | undefined;
          if (rawAtt && typeof rawAtt === 'object' && rawAtt.kind === 'pinterest_gif' && !safeAttachment) {
            sendChatError('Đường dẫn Pin Pinterest không hợp lệ hoặc không được hỗ trợ.');
            return;
          }
          if (!receiverId || (!content && !safeAttachment)) {
            sendChatError('Tin nhắn hoặc tệp đính kèm không được trống.');
            return;
          }

          let safeReplyTo: MessageQuote | undefined;
          const rawReplyId = sanitizeText(data.replyTo?.id, 80);
          if (rawReplyId) {
            const quoted = await supabaseData.getDirectMessageById(rawReplyId).catch(() => null);
            if (
              quoted &&
              ((quoted.senderId === activeSender.id && quoted.receiverId === receiverId) ||
                (quoted.senderId === receiverId && quoted.receiverId === activeSender.id))
            ) {
              safeReplyTo = {
                id: quoted.id,
                senderId: quoted.senderId,
                senderName: quoted.senderName,
                content: quoted.content.slice(0, 220),
                ...(quoted.attachment
                  ? {
                      attachmentKind: quoted.attachment.kind,
                      attachmentFileName: quoted.attachment.fileName,
                    }
                  : {}),
              };
            }
          }

          let safeForwardedFrom: MessageForwardInfo | undefined;
          if (data.forwardedFrom && typeof data.forwardedFrom === 'object') {
            const origId = sanitizeText(data.forwardedFrom.originalMessageId, 80);
            if (origId) {
              const origMsg = await supabaseData.getDirectMessageById(origId).catch(() => null);
              if (
                origMsg &&
                (origMsg.senderId === activeSender.id || origMsg.receiverId === activeSender.id)
              ) {
                safeForwardedFrom = {
                  originalSenderName: origMsg.senderName,
                  originalMessageId: origMsg.id,
                };
              }
            } else {
              const fallbackName = sanitizeText(data.forwardedFrom.originalSenderName, 80);
              if (fallbackName) {
                safeForwardedFrom = { originalSenderName: fallbackName };
              }
            }
          }

          const created = await supabaseData.sendDirectMessage({
            sender: activeSender,
            receiverId,
            content,
            attachment: safeAttachment,
            replyTo: safeReplyTo,
            forwardedFrom: safeForwardedFrom,
            clientRequestId,
          });
          const streakResult = await recordDmStreakActivity(activeSender.id, receiverId);
          markDataMutated();
          this.broadcastChatMessage(created);
          if (streakResult) {
            this.sendToUser(activeSender.id, { type: 'dm:streak', streak: streakResult.forSender });
            if (receiverId !== activeSender.id) {
              this.sendToUser(receiverId, { type: 'dm:streak', streak: streakResult.forReceiver });
            }
          }
          if (clientRequestId && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'chat:ack', clientRequestId, message: created }));
          }
        } catch (err: any) {
          sendChatError(err?.message || 'Không thể lưu tin nhắn lên Supabase.');
        }
        return;
      }

      if (
        data.type === 'call:offer' ||
        data.type === 'call:answer' ||
        data.type === 'call:ice' ||
        data.type === 'call:ice-restart'
      ) {
        const callId = sanitizeText(data.callId, 120);
        if (!callId) return;
        try {
          const { call, peerId } = await enqueueVoiceCallSignal({
            actorId: authedUserId,
            callId,
            signalType: data.type,
            data: data.data,
            callToken: typeof data.callToken === 'string' ? data.callToken : undefined,
          });
          this.sendToUser(peerId, {
            type: data.type,
            callId: call.id,
            fromUserId: authedUserId,
            data: data.data,
          });
          if (data.type === 'call:offer') {
            logVoiceCallDiagnostic({ event: 'offer_sent', callId: call.id, status: call.status });
          } else if (data.type === 'call:answer') {
            logVoiceCallDiagnostic({ event: 'answer_sent', callId: call.id, status: call.status });
          } else if (data.type === 'call:ice') {
            logVoiceCallDiagnostic({
              event: 'ice_candidate_sent',
              callId: call.id,
              status: call.status,
            });
          }
        } catch (err: any) {
          if (ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                type: 'call:error',
                callId,
                error: err?.message || 'Bạn không có quyền gửi tín hiệu vào cuộc gọi riêng này.',
              })
            );
          }
        }
      }
    } catch {
      // ignore malformed websocket payloads
    }
  }

  async webSocketClose(ws: CfWebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  async webSocketError(ws: CfWebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  private handleDisconnect(ws: CfWebSocket): void {
    const meta = (ws.deserializeAttachment?.() as { userId?: string | null } | null) || null;
    const closedUserId = meta?.userId;
    if (!closedUserId) return;

    const remaining = this.getActiveUserSockets(ws);
    if (!remaining.has(closedUserId)) {
      const lastSeenAt = new Date().toISOString();
      if (isSupabaseConfigured()) {
        this.ctx.waitUntil(supabaseData.touchUserPresence(closedUserId).catch(() => {}));
      }
      this.broadcastToAll({
        type: 'presence:update',
        userId: closedUserId,
        isOnline: false,
        lastSeenAt,
      });
    }
  }
}

import { getRequestListener } from '@hono/node-server';
import dotenv from 'dotenv';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { createApiRouter } from './server/apiRouter.ts';
import { verifyTokenAsync } from './server/auth.ts';
import { supabaseData } from './server/dataModules.ts';
import { recordDmStreakActivity } from './server/dmStreakService.ts';
import { getLocalFallbackBackend } from './server/localFallback.ts';
import { initNodeLocalBackend } from './server/nodeLocalBackend.ts';
import { markDataMutated, scheduleSilentRepublishSync } from './server/republishSync.ts';
import { randomHex } from './server/runtimeEnv.ts';
import { isSupabaseConfigured } from './server/supabase.ts';
import {
  enqueueVoiceCallSignal,
  logVoiceCallDiagnostic,
} from './server/voiceCallService.ts';
import { normalizePinterestAttachment } from './src/utils/pinterest.ts';
import type {
  ChatAttachment,
  DirectMessage,
  MessageForwardInfo,
  MessageQuote,
} from './src/types.ts';

dotenv.config();
initNodeLocalBackend();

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

async function startServer() {
  const userSockets = new Map<string, Set<WebSocket>>();

  function sendToUser(userId: string, eventObj: unknown) {
    const sockets = userSockets.get(userId);
    if (!sockets) return;
    const payload = JSON.stringify(eventObj);
    for (const sock of sockets) {
      if (sock.readyState === WebSocket.OPEN) {
        sock.send(payload);
      }
    }
  }

  function broadcastToAll(eventObj: unknown) {
    const payload = JSON.stringify(eventObj);
    for (const sockets of userSockets.values()) {
      for (const sock of sockets) {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(payload);
        }
      }
    }
  }

  function broadcastChatMessage(msg: DirectMessage) {
    const payloadObj = { type: 'chat:message', message: msg };
    sendToUser(msg.senderId, payloadObj);
    if (msg.receiverId !== msg.senderId) {
      sendToUser(msg.receiverId, payloadObj);
    }
  }

  function broadcastChatUpdated(msg: DirectMessage) {
    const payloadObj = { type: 'chat:updated', message: msg };
    sendToUser(msg.senderId, payloadObj);
    if (msg.receiverId !== msg.senderId) {
      sendToUser(msg.receiverId, payloadObj);
    }
  }

  function broadcastChatSeen(seenPayload: {
    seenByUserId: string;
    peerId: string;
    seenAt: string;
    updatedIds: string[];
  }) {
    sendToUser(seenPayload.peerId, { type: 'chat:seen', ...seenPayload });
  }

  void scheduleSilentRepublishSync();

  const apiRouter = createApiRouter({
    onDirectMessageCreated: broadcastChatMessage,
    onDirectMessageUpdated: broadcastChatUpdated,
    onDirectMessagesSeen: broadcastChatSeen,
    onVoiceCallEvent: (targetUserId, event) => sendToUser(targetUserId, event),
    onStreakUpdated: (senderId, receiverId, forSender, forReceiver) => {
      sendToUser(senderId, { type: 'dm:streak', streak: forSender });
      if (receiverId !== senderId) {
        sendToUser(receiverId, { type: 'dm:streak', streak: forReceiver });
      }
    },
  });

  const apiRequestListener = getRequestListener((req) => apiRouter.fetch(req));

  const app = express();
  app.use((req, res, next) => {
    const urlPath = req.url.split('?')[0];
    if (urlPath === '/api' || urlPath.startsWith('/api/')) {
      return apiRequestListener(req, res);
    }
    next();
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const wsMessageRate = new Map<string, { count: number; resetAt: number }>();
  const wsTypingRate = new Map<string, number>();
  const PORT = Number(process.env.PORT) || 3000;

  httpServer.on('upgrade', (request, socket, head) => {
    const pathname = (request.url || '').split('?')[0];
    if (pathname !== '/ws/chat') {
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws) => {
    let authedUserId: string | null = null;

    ws.on('message', async (raw) => {
      try {
        const data = JSON.parse(raw.toString('utf-8')) as {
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

        if (data.type === 'auth' && typeof data.token === 'string') {
          const user = await verifyTokenAsync(data.token);
          if (!user || user.locked) {
            ws.send(JSON.stringify({ type: 'auth:error', error: 'Phiên đăng nhập không hợp lệ.' }));
            ws.close();
            return;
          }
          authedUserId = user.id;
          const wasOffline = !userSockets.has(user.id) || userSockets.get(user.id)!.size === 0;
          if (!userSockets.has(user.id)) {
            userSockets.set(user.id, new Set());
          }
          userSockets.get(user.id)!.add(ws);

          ws.send(JSON.stringify({ type: 'auth:ok', userId: user.id }));
          ws.send(
            JSON.stringify({
              type: 'presence:list',
              onlineUserIds: Array.from(userSockets.keys()),
            })
          );

          if (wasOffline) {
            broadcastToAll({
              type: 'presence:update',
              userId: user.id,
              isOnline: true,
            });
          }
          return;
        }

        if (data.type === 'typing' && authedUserId) {
          const receiverId = sanitizeText(data.receiverId, 80);
          if (!receiverId || receiverId === authedUserId) return;
          const now = Date.now();
          const lastAt = wsTypingRate.get(authedUserId) || 0;
          if (data.isTyping && now - lastAt < 700) return;
          wsTypingRate.set(authedUserId, now);
          sendToUser(receiverId, {
            type: 'typing',
            senderId: authedUserId,
            isTyping: Boolean(data.isTyping),
          });
          return;
        }

        if (data.type === 'chat:send' && authedUserId) {
          const clientRequestId = sanitizeClientRequestId(data.clientRequestId);
          const sendChatError = (errorMsg: string) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'chat:error',
                  ...(clientRequestId ? { clientRequestId } : {}),
                  error: errorMsg,
                })
              );
            }
          };

          const now = Date.now();
          const bucket = wsMessageRate.get(authedUserId);
          if (!bucket || bucket.resetAt <= now) {
            wsMessageRate.set(authedUserId, { count: 1, resetAt: now + 30_000 });
          } else if (bucket.count >= 30) {
            sendChatError('Bạn gửi tin nhắn quá nhanh. Vui lòng chờ vài giây.');
            return;
          } else {
            bucket.count += 1;
          }

          try {
            const local = getLocalFallbackBackend();
            const localSender =
              !isSupabaseConfigured() && local
                ? local.getState().users.find((u) => u.id === authedUserId)
                : null;
            const activeSender = isSupabaseConfigured()
              ? await supabaseData.getAuthUserById(authedUserId)
              : localSender;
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
              const quoted = isSupabaseConfigured()
                ? await supabaseData.getDirectMessageById(rawReplyId).catch(() => null)
                : local?.getState().directMessages.find((m) => m.id === rawReplyId) || null;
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
                const origMsg = isSupabaseConfigured()
                  ? await supabaseData.getDirectMessageById(origId).catch(() => null)
                  : local?.getState().directMessages.find((m) => m.id === origId) || null;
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

            if (isSupabaseConfigured()) {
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
              broadcastChatMessage(created);
              if (streakResult) {
                sendToUser(activeSender.id, { type: 'dm:streak', streak: streakResult.forSender });
                if (receiverId !== activeSender.id) {
                  sendToUser(receiverId, { type: 'dm:streak', streak: streakResult.forReceiver });
                }
              }
              if (clientRequestId && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'chat:ack', clientRequestId, message: created }));
              }
              return;
            }

            if (!local) {
              sendChatError('Hệ thống lưu trữ cục bộ chưa sẵn sàng.');
              return;
            }
            const receiver = local.getState().users.find((u) => u.id === receiverId && !u.locked);
            if (!receiver) {
              sendChatError('Người nhận không tồn tại hoặc tài khoản đã bị khóa.');
              return;
            }
            const created = await local.mutate((draft) => {
              if (clientRequestId) {
                draft.clientRequests = draft.clientRequests || {};
                const reqKey = `${activeSender.id}:dm:${clientRequestId}`;
                const existingId = draft.clientRequests[reqKey];
                if (existingId) {
                  const found = draft.directMessages.find((m) => m.id === existingId);
                  if (found) return found;
                }
              }
              const msg: DirectMessage = {
                id: `msg-${randomHex(4)}`,
                senderId: activeSender.id,
                senderName: activeSender.name,
                senderSystemRole: activeSender.role,
                receiverId: receiver.id,
                content,
                attachment: safeAttachment,
                replyTo: safeReplyTo,
                forwardedFrom: safeForwardedFrom,
                createdAt: new Date().toISOString(),
              };
              draft.directMessages.push(msg);
              if (clientRequestId) {
                draft.clientRequests = draft.clientRequests || {};
                draft.clientRequests[`${activeSender.id}:dm:${clientRequestId}`] = msg.id;
              }
              return msg;
            });
            const streakResult = await recordDmStreakActivity(activeSender.id, receiver.id);
            markDataMutated();
            broadcastChatMessage(created);
            if (streakResult) {
              sendToUser(activeSender.id, { type: 'dm:streak', streak: streakResult.forSender });
              if (receiver.id !== activeSender.id) {
                sendToUser(receiver.id, { type: 'dm:streak', streak: streakResult.forReceiver });
              }
            }
            if (clientRequestId && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'chat:ack', clientRequestId, message: created }));
            }
          } catch (err: any) {
            sendChatError(err?.message || 'Không thể lưu tin nhắn.');
          }
          return;
        }

        if (
          (data.type === 'call:offer' ||
            data.type === 'call:answer' ||
            data.type === 'call:ice' ||
            data.type === 'call:ice-restart') &&
          authedUserId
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
            sendToUser(peerId, {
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
            if (ws.readyState === WebSocket.OPEN) {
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
    });

    ws.on('close', () => {
      if (authedUserId && userSockets.has(authedUserId)) {
        const closedUserId = authedUserId;
        userSockets.get(closedUserId)!.delete(ws);
        if (userSockets.get(closedUserId)!.size === 0) {
          userSockets.delete(closedUserId);
          const lastSeenAt = new Date().toISOString();
          const local = getLocalFallbackBackend();
          if (isSupabaseConfigured()) {
            void supabaseData.touchUserPresence(closedUserId).catch(() => {});
          } else if (local) {
            void local.mutate((draft) => {
              const target = draft.users.find((u) => u.id === closedUserId);
              if (target) target.lastSeenAt = lastSeenAt;
            });
          }
          broadcastToAll({
            type: 'presence:update',
            userId: closedUserId,
            isOnline: false,
            lastSeenAt,
          });
        }
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`TO 3 CONNECT server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();

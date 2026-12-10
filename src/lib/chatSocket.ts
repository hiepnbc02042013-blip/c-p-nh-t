import { resolveAccessToken } from './api';
import { getSupabaseClient } from './supabase';
import type { DirectMessage } from '../types';

export type ChatSocketEvent =
  | { type: 'auth:ok'; userId: string }
  | { type: 'auth:error'; error: string }
  | { type: 'presence:list'; onlineUserIds: string[] }
  | { type: 'presence:update'; userId: string; isOnline: boolean; lastSeenAt?: string }
  | { type: 'typing'; senderId: string; isTyping: boolean }
  | { type: 'chat:message'; message: DirectMessage }
  | { type: 'chat:updated'; message: DirectMessage }
  | { type: 'chat:ack'; clientRequestId: string; message: DirectMessage }
  | { type: 'chat:seen'; seenByUserId: string; peerId: string; seenAt: string; updatedIds: string[] }
  | { type: 'chat:error'; error: string }
  | { type: 'ws:reconnected' };

type Listener = (event: ChatSocketEvent) => void;

let socket: WebSocket | null = null;
let socketAuthed = false;
let activeUserId: string | null = null;
let shouldStayConnected = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let hasEverConnected = false;
let connectingPromise: Promise<void> | null = null;

const listeners = new Set<Listener>();

function emit(event: ChatSocketEvent) {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // ignore subscriber errors
    }
  }
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (!shouldStayConnected || !activeUserId) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  clearReconnectTimer();
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, reconnectAttempts));
  reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
  reconnectTimer = setTimeout(() => {
    void ensureSocketConnected();
  }, delayMs);
}

async function ensureSocketConnected(): Promise<void> {
  if (!shouldStayConnected || !activeUserId) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (connectingPromise) return connectingPromise;

  connectingPromise = (async () => {
    try {
      const supabase = await getSupabaseClient();
      if (supabase || !shouldStayConnected || !activeUserId) return;

      const token = await resolveAccessToken();
      if (!token || !shouldStayConnected) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws/chat`);
      socket = ws;
      socketAuthed = false;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token }));
      };

      ws.onmessage = (raw) => {
        try {
          const parsed = JSON.parse(raw.data) as ChatSocketEvent;
          if (parsed.type === 'auth:ok') {
            socketAuthed = true;
            const wasReconnect = hasEverConnected;
            hasEverConnected = true;
            reconnectAttempts = 0;
            emit(parsed);
            if (wasReconnect) {
              emit({ type: 'ws:reconnected' });
            }
            return;
          }
          emit(parsed);
        } catch {
          // ignore malformed packets
        }
      };

      ws.onclose = () => {
        if (socket === ws) {
          socket = null;
          socketAuthed = false;
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
}

export function connectChatSocket(userId: string): void {
  if (activeUserId !== userId) {
    disconnectChatSocket();
    activeUserId = userId;
  }
  shouldStayConnected = true;
  void ensureSocketConnected();
}

export function disconnectChatSocket(): void {
  shouldStayConnected = false;
  activeUserId = null;
  hasEverConnected = false;
  reconnectAttempts = 0;
  clearReconnectTimer();
  if (socket) {
    const closing = socket;
    socket = null;
    socketAuthed = false;
    try {
      closing.close();
    } catch {
      // ignore
    }
  }
}

export function subscribeChatSocket(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isChatSocketReady(): boolean {
  return Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthed);
}

export function sendChatSocketEvent(payload: Record<string, unknown>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN || !socketAuthed) {
    return false;
  }
  socket.send(JSON.stringify(payload));
  return true;
}

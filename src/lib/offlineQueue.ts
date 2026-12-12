import {
  ApiHttpError,
  apiPatch,
  apiPost,
  isAuthHttpError,
  isNetworkFailure,
} from './api';
import type {
  AnnouncementCategory,
  ChatAttachment,
  DocumentFormat,
  DocumentSubject,
  MessageForwardInfo,
  MessageQuote,
  UserPreferences,
} from '../types';

const QUEUE_STORAGE_PREFIX = 'to3_offline_queue:';
const QUEUE_EVENT_NAME = 'to3:offline-queue-changed';
const QUEUE_FLUSHED_EVENT_NAME = 'to3:offline-queue-flushed';
const MAX_QUEUE_ITEMS = 100;

export type OfflineOperation =
  | {
      type: 'dm:send';
      payload: {
        receiverId: string;
        content: string;
        attachment?: ChatAttachment;
        replyTo?: MessageQuote;
        forwardedFrom?: MessageForwardInfo;
        clientRequestId: string;
      };
    }
  | {
      type: 'announcement:create';
      payload: {
        title: string;
        content: string;
        category: AnnouncementCategory;
        isPinned: boolean;
        isImportant?: boolean;
        clientRequestId: string;
      };
    }
  | {
      type: 'announcement:update';
      payload: {
        id: string;
        title: string;
        content: string;
        category: AnnouncementCategory;
        isPinned: boolean;
        expectedUpdatedAt?: string;
      };
    }
  | {
      type: 'post:create';
      payload: {
        content: string;
        imageUrl?: string;
        imageCaption?: string;
        clientRequestId: string;
      };
    }
  | {
      type: 'post:update';
      payload: {
        id: string;
        content: string;
        expectedUpdatedAt?: string;
      };
    }
  | {
      type: 'comment:create';
      payload: {
        postId: string;
        content: string;
        clientRequestId: string;
      };
    }
  | {
      type: 'reply:create';
      payload: {
        postId: string;
        commentId: string;
        content: string;
        clientRequestId: string;
      };
    }
  | {
      type: 'doc:create';
      payload: {
        title: string;
        description: string;
        subject: DocumentSubject;
        format: DocumentFormat;
        fileName: string;
        fileSize: string;
        storedFileName?: string;
        previewContent: string;
        clientRequestId: string;
      };
    }
  | {
      type: 'gallery:create';
      payload: {
        title: string;
        description: string;
        eventTag: string;
        capturedAt: string;
        imageUrl: string;
        clientRequestId: string;
      };
    }
  | {
      type: 'member:update';
      payload: {
        memberId: string;
        name: string;
        bio: string;
        motto: string;
        subjects?: string[];
        accentColor: 'blue' | 'violet' | 'indigo' | 'sky';
        expectedUpdatedAt?: string;
      };
    }
  | {
      type: 'preferences:update';
      payload: UserPreferences;
    };

export type QueuedOfflineItem = OfflineOperation & {
  id: string;
  createdAt: string;
};

export interface FlushOfflineQueueResult {
  flushed: number;
  remaining: number;
  discarded: Array<{ id: string; type: OfflineOperation['type']; reason: string }>;
  paused: boolean;
  authRequired: boolean;
}

const inFlightFlushes = new Map<string, Promise<FlushOfflineQueueResult>>();

function getStorageKey(userId: string): string {
  return `${QUEUE_STORAGE_PREFIX}${userId}`;
}

function readQueue(userId: string): QueuedOfflineItem[] {
  if (!userId || typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(getStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is QueuedOfflineItem =>
        Boolean(item && typeof item.id === 'string' && typeof item.type === 'string' && item.payload)
    );
  } catch {
    return [];
  }
}

function writeQueue(userId: string, items: QueuedOfflineItem[]): void {
  if (!userId || typeof window === 'undefined' || !window.localStorage) return;
  try {
    const bounded = items.slice(-MAX_QUEUE_ITEMS);
    if (bounded.length === 0) {
      window.localStorage.removeItem(getStorageKey(userId));
    } else {
      window.localStorage.setItem(getStorageKey(userId), JSON.stringify(bounded));
    }
  } catch {
    // ignore storage quota errors
  }
  notifyQueueChanged(userId, items.length);
}

function notifyQueueChanged(userId: string, count: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(QUEUE_EVENT_NAME, { detail: { userId, count } }));
  } catch {
    // ignore event dispatch failure
  }
}

function createQueueItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `oq-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function getOfflineQueueItems(userId?: string | null): QueuedOfflineItem[] {
  if (!userId) return [];
  return readQueue(userId);
}

export function getOfflineQueueCount(userId?: string | null): number {
  if (!userId) return 0;
  return readQueue(userId).length;
}

export function enqueueOfflineOperation(
  userId: string,
  operation: OfflineOperation
): QueuedOfflineItem {
  const existing = readQueue(userId);
  const reqId =
    'clientRequestId' in operation.payload ? operation.payload.clientRequestId : undefined;

  if (reqId) {
    const dupIndex = existing.findIndex(
      (item) =>
        item.type === operation.type &&
        'clientRequestId' in item.payload &&
        item.payload.clientRequestId === reqId
    );
    if (dupIndex >= 0) {
      return existing[dupIndex];
    }
  }

  // Deduplicate rapid offline updates on the same entity (keep latest edit)
  if (
    operation.type === 'announcement:update' ||
    operation.type === 'post:update'
  ) {
    const targetId = operation.payload.id;
    const prevIdx = existing.findIndex(
      (item) =>
        item.type === operation.type &&
        'id' in item.payload &&
        item.payload.id === targetId
    );
    if (prevIdx >= 0) {
      const updatedItem: QueuedOfflineItem = {
        ...existing[prevIdx],
        payload: operation.payload,
        createdAt: new Date().toISOString(),
      } as QueuedOfflineItem;
      const next = [...existing];
      next[prevIdx] = updatedItem;
      writeQueue(userId, next);
      return updatedItem;
    }
  } else if (operation.type === 'member:update') {
    const targetMemberId = operation.payload.memberId;
    const prevIdx = existing.findIndex(
      (item) =>
        item.type === 'member:update' &&
        item.payload.memberId === targetMemberId
    );
    if (prevIdx >= 0) {
      const updatedItem: QueuedOfflineItem = {
        id: existing[prevIdx].id,
        type: 'member:update',
        payload: operation.payload,
        createdAt: new Date().toISOString(),
      };
      const next = [...existing];
      next[prevIdx] = updatedItem;
      writeQueue(userId, next);
      return updatedItem;
    }
  } else if (operation.type === 'preferences:update') {
    const prevIdx = existing.findIndex((item) => item.type === 'preferences:update');
    if (prevIdx >= 0) {
      const updatedItem: QueuedOfflineItem = {
        id: existing[prevIdx].id,
        type: 'preferences:update',
        payload: operation.payload,
        createdAt: new Date().toISOString(),
      };
      const next = [...existing];
      next[prevIdx] = updatedItem;
      writeQueue(userId, next);
      return updatedItem;
    }
  }

  const nextItem: QueuedOfflineItem = {
    ...operation,
    id: createQueueItemId(),
    createdAt: new Date().toISOString(),
  } as QueuedOfflineItem;

  const nextList = [...existing, nextItem].slice(-MAX_QUEUE_ITEMS);
  writeQueue(userId, nextList);
  return nextItem;
}

export function removeOfflineQueueItem(userId: string, itemId: string): void {
  const existing = readQueue(userId);
  const filtered = existing.filter((item) => item.id !== itemId);
  if (filtered.length !== existing.length) {
    writeQueue(userId, filtered);
  }
}

export function subscribeOfflineQueue(
  userId: string | null | undefined,
  callback: (count: number) => void
): () => void {
  if (typeof window === 'undefined' || !userId) return () => {};

  const onCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<{ userId?: string; count?: number }>).detail;
    if (!detail || detail.userId === userId) {
      callback(typeof detail?.count === 'number' ? detail.count : getOfflineQueueCount(userId));
    }
  };

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === getStorageKey(userId)) {
      callback(getOfflineQueueCount(userId));
    }
  };

  window.addEventListener(QUEUE_EVENT_NAME, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(QUEUE_EVENT_NAME, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

async function replayOperation(op: QueuedOfflineItem): Promise<void> {
  switch (op.type) {
    case 'dm:send': {
      await apiPost('/api/messages', {
        receiverId: op.payload.receiverId,
        content: op.payload.content,
        attachment: op.payload.attachment,
        replyTo: op.payload.replyTo ? { id: op.payload.replyTo.id } : undefined,
        forwardedFrom: op.payload.forwardedFrom,
        clientRequestId: op.payload.clientRequestId,
      });
      return;
    }
    case 'announcement:create': {
      await apiPost('/api/announcements', op.payload);
      return;
    }
    case 'announcement:update': {
      const { id, ...body } = op.payload;
      await apiPatch(`/api/announcements/${encodeURIComponent(id)}`, body);
      return;
    }
    case 'post:create': {
      await apiPost('/api/posts', op.payload);
      return;
    }
    case 'post:update': {
      const { id, ...body } = op.payload;
      await apiPatch(`/api/posts/${encodeURIComponent(id)}`, body);
      return;
    }
    case 'comment:create': {
      const { postId, ...body } = op.payload;
      await apiPost(`/api/posts/${encodeURIComponent(postId)}/comments`, body);
      return;
    }
    case 'reply:create': {
      const { postId, commentId, ...body } = op.payload;
      await apiPost(
        `/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}/replies`,
        body
      );
      return;
    }
    case 'doc:create': {
      await apiPost('/api/documents', op.payload);
      return;
    }
    case 'gallery:create': {
      await apiPost('/api/gallery', op.payload);
      return;
    }
    case 'member:update': {
      const { memberId, ...body } = op.payload;
      await apiPatch(`/api/members/${encodeURIComponent(memberId)}`, body);
      return;
    }
    case 'preferences:update': {
      await apiPatch('/api/auth/preferences', op.payload);
      return;
    }
  }
}

export async function flushOfflineQueue(userId: string): Promise<FlushOfflineQueueResult> {
  if (!userId) {
    return { flushed: 0, remaining: 0, discarded: [], paused: false, authRequired: false };
  }

  const running = inFlightFlushes.get(userId);
  if (running) return running;

  const task = (async (): Promise<FlushOfflineQueueResult> => {
    const initial = readQueue(userId);
    if (initial.length === 0) {
      return { flushed: 0, remaining: 0, discarded: [], paused: false, authRequired: false };
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        flushed: 0,
        remaining: initial.length,
        discarded: [],
        paused: true,
        authRequired: false,
      };
    }

    let flushed = 0;
    const flushedClientRequestIds: string[] = [];
    const flushedTypes: OfflineOperation['type'][] = [];
    const discarded: Array<{ id: string; type: OfflineOperation['type']; reason: string }> = [];
    let paused = false;
    let authRequired = false;

    while (true) {
      const current = readQueue(userId);
      if (current.length === 0) break;
      const head = current[0];

      try {
        await replayOperation(head);
        const remaining = readQueue(userId).filter((item) => item.id !== head.id);
        writeQueue(userId, remaining);
        flushed += 1;
        flushedTypes.push(head.type);
        if ('clientRequestId' in head.payload && head.payload.clientRequestId) {
          flushedClientRequestIds.push(head.payload.clientRequestId);
        }
      } catch (err) {
        if (isNetworkFailure(err) || (err instanceof ApiHttpError && err.status >= 500)) {
          paused = true;
          break;
        }
        if (isAuthHttpError(err)) {
          paused = true;
          authRequired = true;
          break;
        }
        if (
          err instanceof ApiHttpError &&
          (err.status === 400 || err.status === 404 || err.status === 409)
        ) {
          const remaining = readQueue(userId).filter((item) => item.id !== head.id);
          writeQueue(userId, remaining);
          discarded.push({
            id: head.id,
            type: head.type,
            reason: err.message || `Mã lỗi ${err.status}`,
          });
          continue;
        }
        paused = true;
        break;
      }
    }

    const finalRemaining = readQueue(userId).length;
    if ((flushed > 0 || discarded.length > 0) && typeof window !== 'undefined') {
      try {
        window.dispatchEvent(
          new CustomEvent(QUEUE_FLUSHED_EVENT_NAME, {
            detail: { userId, flushed, flushedClientRequestIds, flushedTypes, discarded },
          })
        );
      } catch {
        // ignore event error
      }
    }

    return {
      flushed,
      remaining: finalRemaining,
      discarded,
      paused,
      authRequired,
    };
  })().finally(() => {
    inFlightFlushes.delete(userId);
  });

  inFlightFlushes.set(userId, task);
  return task;
}

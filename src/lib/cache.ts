import type { PaginatedMessagesResponse } from '../types';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const PUBLIC_CACHE_TTL_MS = 30_000;
const DM_WINDOW_TTL_MS = 25_000;
const MAX_PUBLIC_ENTRIES = 20;
const MAX_DM_THREADS = 10;
const MAX_DM_WINDOW_MESSAGES = 25;

const publicCache = new Map<string, CacheEntry<unknown>>();
const dmWindowCache = new Map<string, CacheEntry<PaginatedMessagesResponse>>();

export type PublicCacheKey =
  | 'public:stats'
  | 'public:announcements'
  | 'public:members'
  | 'public:documents'
  | 'public:gallery';

function touchLru<T>(map: Map<string, CacheEntry<T>>, key: string, entry: CacheEntry<T>, maxSize: number) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, entry);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

/**
 * Smart bounded LRU + short-TTL memory cache.
 * Keeps browser localStorage completely free of heavy feeds or private messages.
 */
export function getCachedPublicData<T>(key: PublicCacheKey): T | null {
  const entry = publicCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    publicCache.delete(key);
    return null;
  }
  touchLru(publicCache, key, entry, MAX_PUBLIC_ENTRIES);
  return entry.value as T;
}

export function setCachedPublicData<T>(
  key: PublicCacheKey,
  value: T,
  ttlMs: number = PUBLIC_CACHE_TTL_MS
): void {
  touchLru(
    publicCache,
    key,
    {
      value,
      expiresAt: Date.now() + ttlMs,
    },
    MAX_PUBLIC_ENTRIES
  );
}

export function invalidatePublicCache(keys?: PublicCacheKey[]): void {
  if (!keys) {
    publicCache.clear();
    return;
  }
  for (const key of keys) {
    publicCache.delete(key);
  }
}

export function getCachedDmWindow(
  userId: string,
  peerId: string
): PaginatedMessagesResponse | null {
  const key = `${userId}:${peerId}`;
  const entry = dmWindowCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    dmWindowCache.delete(key);
    return null;
  }
  touchLru(dmWindowCache, key, entry, MAX_DM_THREADS);
  return entry.value;
}

export function setCachedDmWindow(
  userId: string,
  peerId: string,
  data: PaginatedMessagesResponse
): void {
  const key = `${userId}:${peerId}`;
  const trimmedMessages =
    data.messages.length > MAX_DM_WINDOW_MESSAGES
      ? data.messages.slice(data.messages.length - MAX_DM_WINDOW_MESSAGES)
      : data.messages;
  touchLru(
    dmWindowCache,
    key,
    {
      value: {
        messages: trimmedMessages,
        hasMore: data.hasMore || data.messages.length > MAX_DM_WINDOW_MESSAGES,
        nextCursor: trimmedMessages[0]?.createdAt || data.nextCursor,
      },
      expiresAt: Date.now() + DM_WINDOW_TTL_MS,
    },
    MAX_DM_THREADS
  );
}

export function invalidateDmWindow(userId?: string, peerId?: string): void {
  if (!userId) {
    dmWindowCache.clear();
    return;
  }
  if (peerId) {
    dmWindowCache.delete(`${userId}:${peerId}`);
    return;
  }
  for (const k of Array.from(dmWindowCache.keys())) {
    if (k.startsWith(`${userId}:`)) {
      dmWindowCache.delete(k);
    }
  }
}

export function clearAllCaches(): void {
  publicCache.clear();
  dmWindowCache.clear();
}

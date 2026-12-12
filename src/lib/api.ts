import { clearAllCaches } from './cache';
import { getSupabaseClient } from './supabase';

const LOCAL_SESSION_TOKEN_KEY = 'to3_local_session_token';
const AUTH_SYNC_CHANNEL = 'to3-auth-sync';
const AUTH_SYNC_STORAGE_KEY = 'to3_auth_sync_event';

export type AuthSyncAction = 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED';

let memoryToken: string | null = null;
let refreshPromise: Promise<string | null> | null = null;

export function getApiBaseUrl(): string {
  const raw =
    typeof import.meta !== 'undefined' && import.meta.env
      ? ((import.meta.env as Record<string, string | undefined>).VITE_API_BASE_URL || '')
      : '';
  return raw.trim().replace(/\/+$/, '');
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = getApiBaseUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export function wsUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  if (base) {
    try {
      const parsed = new URL(base);
      parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}${normalizedPath}`;
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      // fall through to same-origin location
    }
  }
  const protocol =
    typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = typeof window !== 'undefined' ? window.location.host : 'localhost:3000';
  return `${protocol}//${host}${normalizedPath}`;
}

function getTabId(): string {
  if (typeof window === 'undefined') return 'ssr';
  const w = window as unknown as { __to3TabId?: string };
  if (!w.__to3TabId) {
    w.__to3TabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return w.__to3TabId;
}

export class ApiHttpError extends Error {
  status: number;
  code?: string;
  latestUpdatedAt?: string;
  constructor(message: string, status: number, code?: string, latestUpdatedAt?: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.latestUpdatedAt = latestUpdatedAt;
  }
}

export function isAuthHttpError(err: unknown): boolean {
  return err instanceof ApiHttpError && (err.status === 401 || err.status === 403);
}

export function isConflictHttpError(err: unknown): boolean {
  return err instanceof ApiHttpError && err.status === 409;
}

export function notifyAuthSync(type: AuthSyncAction) {
  if (typeof window === 'undefined') return;
  const payload = { type, sourceTabId: getTabId(), at: Date.now() };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(AUTH_SYNC_CHANNEL);
      ch.postMessage(payload);
      ch.close();
    }
  } catch {
    // ignore BroadcastChannel failures
  }
  try {
    window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota/privacy errors
  }
}

export function subscribeAuthSync(callback: (type: AuthSyncAction) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const myTabId = getTabId();
  let lastHandledAt = 0;

  const dispatch = (payload: { type?: AuthSyncAction; sourceTabId?: string; at?: number } | null) => {
    if (!payload || !payload.type || payload.sourceTabId === myTabId) return;
    if (payload.at && payload.at <= lastHandledAt) return;
    lastHandledAt = payload.at || Date.now();
    callback(payload.type);
  };

  let ch: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      ch = new BroadcastChannel(AUTH_SYNC_CHANNEL);
      ch.onmessage = (ev) => {
        dispatch(ev.data);
      };
    }
  } catch {
    ch = null;
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === AUTH_SYNC_STORAGE_KEY && ev.newValue) {
      try {
        dispatch(JSON.parse(ev.newValue));
      } catch {
        // ignore malformed storage sync payload
      }
    }
  };
  window.addEventListener('storage', onStorage);

  return () => {
    window.removeEventListener('storage', onStorage);
    if (ch) {
      try {
        ch.close();
      } catch {
        // ignore
      }
    }
  };
}

export function setAuthToken(token: string | null) {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  if (memoryToken) return memoryToken;
  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage.getItem(LOCAL_SESSION_TOKEN_KEY);
      if (stored) {
        memoryToken = stored;
        return stored;
      }
    } catch {
      // ignore storage errors
    }
  }
  return null;
}

export async function setAuthSession(accessToken: string | null, refreshToken?: string | null) {
  memoryToken = accessToken;
  const client = await getSupabaseClient();
  if (!client) {
    if (typeof window !== 'undefined') {
      try {
        if (accessToken) {
          window.localStorage.setItem(LOCAL_SESSION_TOKEN_KEY, accessToken);
        } else {
          window.localStorage.removeItem(LOCAL_SESSION_TOKEN_KEY);
        }
      } catch {
        // ignore storage errors
      }
    }
    notifyAuthSync(accessToken ? 'SIGNED_IN' : 'SIGNED_OUT');
    return;
  }

  if (accessToken && refreshToken) {
    await client.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    notifyAuthSync('SIGNED_IN');
  } else if (accessToken) {
    notifyAuthSync('SIGNED_IN');
  } else {
    await client.auth.signOut();
    notifyAuthSync('SIGNED_OUT');
  }
}

export async function clearAuthSession(options?: { broadcast?: boolean }) {
  memoryToken = null;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(LOCAL_SESSION_TOKEN_KEY);
    } catch {
      // ignore storage errors
    }
  }
  clearAllCaches();
  const client = await getSupabaseClient();
  if (client) {
    await client.auth.signOut().catch(() => {});
  }
  if (options?.broadcast !== false) {
    notifyAuthSync('SIGNED_OUT');
  }
}

export async function resolveAccessToken(): Promise<string | null> {
  const client = await getSupabaseClient();
  if (!client) {
    return getAuthToken();
  }
  const { data } = await client.auth.getSession();
  const token = data.session?.access_token || memoryToken || null;
  if (token) {
    memoryToken = token;
  }
  return token;
}

export async function refreshAccessTokenSafe(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const client = await getSupabaseClient();
    if (!client) return null;
    try {
      const { data, error } = await client.auth.refreshSession();
      if (error || !data.session?.access_token) {
        return null;
      }
      memoryToken = data.session.access_token;
      notifyAuthSync('TOKEN_REFRESHED');
      return data.session.access_token;
    } catch {
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

export class NetworkConnectionError extends Error {
  isNetworkError = true;
  constructor(
    message = 'Mất kết nối Internet. Dữ liệu đang nhập của bạn vẫn được giữ nguyên.'
  ) {
    super(message);
    this.name = 'NetworkConnectionError';
  }
}

export function isNetworkFailure(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof NetworkConnectionError) return true;
  if (typeof err === 'object' && (err as { isNetworkError?: boolean }).isNetworkError) return true;
  if (err instanceof TypeError) return true;
  return false;
}

function shouldSkipRefreshRetry(url: string): boolean {
  return (
    url.includes('/api/auth/login') ||
    url.includes('/api/auth/register') ||
    url.includes('/api/auth/change-password') ||
    url.includes('/api/admin/login') ||
    url.includes('/api/admin/setup')
  );
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new NetworkConnectionError();
  }

  const performFetch = async (token: string | null) => {
    const headers = new Headers(options.headers || {});
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    try {
      return await fetch(apiUrl(url), { ...options, headers });
    } catch {
      throw new NetworkConnectionError();
    }
  };

  const initialToken = await resolveAccessToken();
  let res = await performFetch(initialToken);

  if (res.status === 401 && initialToken && !shouldSkipRefreshRetry(url)) {
    const refreshedToken = await refreshAccessTokenSafe();
    if (refreshedToken && refreshedToken !== initialToken) {
      res = await performFetch(refreshedToken);
    }
  }

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => null) : null;

  if (!res.ok) {
    const errMsg = data?.error || `Yêu cầu thất bại (mã ${res.status}).`;
    throw new ApiHttpError(
      errMsg,
      res.status,
      typeof data?.code === 'string' ? data.code : undefined,
      typeof data?.latestUpdatedAt === 'string' ? data.latestUpdatedAt : undefined
    );
  }
  return data as T;
}

export function apiGet<T>(url: string): Promise<T> {
  return request<T>(url, { method: 'GET', cache: 'no-store' });
}

export function apiPost<T>(url: string, body?: unknown): Promise<T> {
  return request<T>(url, {
    method: 'POST',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export function apiPut<T>(url: string, body?: unknown): Promise<T> {
  return request<T>(url, {
    method: 'PUT',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export function apiPatch<T>(url: string, body?: unknown): Promise<T> {
  return request<T>(url, {
    method: 'PATCH',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export function apiDelete<T>(url: string): Promise<T> {
  return request<T>(url, { method: 'DELETE' });
}

export async function apiUpload(
  file: File,
  scope: 'portal' | 'dm' = 'portal'
): Promise<{
  url: string;
  storedFileName: string;
  storagePath?: string;
  originalName: string;
  fileSize: string;
  kind?: 'image' | 'video' | 'document';
}> {
  // For files > 4MB (e.g. short videos on serverless), try direct signed cloud upload first
  if (file.size > 4 * 1024 * 1024) {
    try {
      const signed = await apiPost<{
        directUpload: boolean;
        signedUploadUrl?: string;
        storagePath?: string;
        readUrl?: string;
        originalName?: string;
        fileSize?: string;
        kind?: 'image' | 'video' | 'document';
      }>('/api/upload/signed-url', {
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        scope,
      });

      if (signed.directUpload && signed.signedUploadUrl && signed.readUrl && signed.storagePath) {
        const putRes = await fetch(signed.signedUploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'x-upsert': 'false',
          },
          body: file,
        });
        if (!putRes.ok) {
          throw new Error('Không thể tải tệp trực tiếp lên đám mây.');
        }
        return {
          url: signed.readUrl,
          storedFileName: signed.storagePath,
          storagePath: signed.storagePath,
          originalName: signed.originalName || file.name,
          fileSize: signed.fileSize || `${(file.size / (1024 * 1024)).toFixed(1)} MB`,
          kind: signed.kind,
        };
      }
    } catch (err) {
      // Only fall back to standard multipart upload if endpoint explicitly returned directUpload: false;
      // rethrow real validation/network errors
      if (err instanceof Error && !err.message.includes('directUpload')) {
        throw err;
      }
    }
  }

  const form = new FormData();
  form.append('file', file);
  return request(`/api/upload?scope=${scope}`, {
    method: 'POST',
    body: form,
  });
}

export function apiRefreshDmAttachment(
  messageId: string
): Promise<{ attachment?: import('../types').ChatAttachment | null }> {
  return apiPost(`/api/messages/${encodeURIComponent(messageId)}/refresh-attachment`, {});
}

export async function streamAiChat(params: {
  message: string;
  history: Array<{ role: 'user' | 'model'; text: string }>;
  signal?: AbortSignal;
  onChunk: (chunkText: string) => void;
}): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new NetworkConnectionError();
  }

  const headers = new Headers({ 'Content-Type': 'application/json' });
  const token = await resolveAccessToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let res: Response;
  try {
    res = await fetch(apiUrl('/api/ai/chat-stream'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: params.message, history: params.history }),
      signal: params.signal,
    });
  } catch (err) {
    if (params.signal?.aborted) {
      throw Object.assign(new Error('Đã dừng tạo câu trả lời.'), { name: 'AbortError' });
    }
    throw new NetworkConnectionError();
  }

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    if (contentType.includes('application/json')) {
      const data = await res.json().catch(() => null);
      throw new Error(data?.error || `Yêu cầu thất bại (mã ${res.status}).`);
    }
    throw new Error(`Yêu cầu thất bại (mã ${res.status}).`);
  }

  if (contentType.includes('application/json')) {
    const data = await res.json().catch(() => null);
    if (data?.reply) {
      params.onChunk(String(data.reply));
      return;
    }
    throw new Error(data?.error || 'Không nhận được phản hồi từ T3 AI.');
  }

  if (!res.body) {
    throw new Error('Trình duyệt không hỗ trợ đọc luồng phản hồi.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';

      for (const block of parts) {
        const lines = block.split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr) continue;
          let event: { type?: string; text?: string; error?: string };
          try {
            event = JSON.parse(jsonStr);
          } catch {
            continue;
          }
          if (event.type === 'chunk' && typeof event.text === 'string') {
            params.onChunk(event.text);
          } else if (event.type === 'error') {
            throw new Error(event.error || 'T3 AI Assistant hiện không khả dụng.');
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function formatViDate(iso: string): string {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleDateString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return iso;
  }
}

export function formatViDateTime(iso: string): string {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return iso;
  }
}

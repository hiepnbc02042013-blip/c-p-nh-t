import { clearAllCaches } from './cache';
import { getSupabaseClient } from './supabase';

let memoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export async function setAuthSession(accessToken: string | null, refreshToken?: string | null) {
  memoryToken = accessToken;
  const client = await getSupabaseClient();
  if (!client) return;

  if (accessToken && refreshToken) {
    await client.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
  } else if (!accessToken) {
    await client.auth.signOut();
  }
}

export async function clearAuthSession() {
  memoryToken = null;
  clearAllCaches();
  const client = await getSupabaseClient();
  if (client) {
    await client.auth.signOut();
  }
}

export async function resolveAccessToken(): Promise<string | null> {
  if (memoryToken) return memoryToken;
  const client = await getSupabaseClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  const token = data.session?.access_token || null;
  if (token) {
    memoryToken = token;
  }
  return token;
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

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new NetworkConnectionError();
  }

  const headers = new Headers(options.headers || {});
  const token = await resolveAccessToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(url, { ...options, headers });
  } catch {
    throw new NetworkConnectionError();
  }

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => null) : null;

  if (!res.ok) {
    const errMsg = data?.error || `Yêu cầu thất bại (mã ${res.status}).`;
    throw new Error(errMsg);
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
    res = await fetch('/api/ai/chat-stream', {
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

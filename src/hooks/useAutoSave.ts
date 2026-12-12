import { useCallback, useEffect, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPut, isNetworkFailure } from '../lib/api';
import type { SaveStatus } from '../types';

export function generateClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false
  );

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return online;
}

const DRAFT_BACKUP_PREFIX = 'to3_draft_backup:';

interface LocalDraftBackup<T> {
  payload: T;
  updatedAt: string;
}

export function readLocalDraftBackup<T>(draftKey: string): LocalDraftBackup<T> | null {
  if (!draftKey || typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(`${DRAFT_BACKUP_PREFIX}${draftKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalDraftBackup<T>>;
    if (parsed && parsed.payload && typeof parsed.updatedAt === 'string') {
      return { payload: parsed.payload as T, updatedAt: parsed.updatedAt };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeLocalDraftBackup<T>(draftKey: string, payload: T): void {
  if (!draftKey || typeof window === 'undefined' || !window.localStorage) return;
  try {
    const entry: LocalDraftBackup<T> = {
      payload,
      updatedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(`${DRAFT_BACKUP_PREFIX}${draftKey}`, JSON.stringify(entry));
  } catch {
    // ignore storage quota errors
  }
}

export function removeLocalDraftBackup(draftKey: string): void {
  if (!draftKey || typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(`${DRAFT_BACKUP_PREFIX}${draftKey}`);
  } catch {
    // ignore storage errors
  }
}

interface UseServerDraftOptions<T> {
  enabled: boolean;
  draftKey: string;
  value: T;
  hasContent: boolean;
  onRestore: (payload: T) => void;
  debounceMs?: number;
}

export function useServerDraft<T extends Record<string, unknown>>({
  enabled,
  draftKey,
  value,
  hasContent,
  onRestore,
  debounceMs = 900,
}: UseServerDraftOptions<T>) {
  const isOnline = useOnlineStatus();
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [restoredFromServer, setRestoredFromServer] = useState(false);

  const hydratedKeyRef = useRef<string | null>(null);
  const lastSavedJsonRef = useRef<string>('');
  const suppressNextSaveRef = useRef(false);
  const latestValueRef = useRef(value);
  const latestHasContentRef = useRef(hasContent);
  const onRestoreRef = useRef(onRestore);

  latestValueRef.current = value;
  latestHasContentRef.current = hasContent;
  onRestoreRef.current = onRestore;

  const serializedValue = JSON.stringify(value);

  // Restore saved draft from Supabase/server or newer local backup whenever draftKey becomes enabled
  useEffect(() => {
    if (!enabled || !draftKey) {
      hydratedKeyRef.current = null;
      return;
    }
    if (hydratedKeyRef.current === draftKey) return;

    let cancelled = false;
    (async () => {
      const localBackup = readLocalDraftBackup<T>(draftKey);
      let serverDraft: { payload: T; updatedAt: string } | null = null;
      try {
        const res = await apiGet<{ draft: { payload: T; updatedAt: string } | null }>(
          `/api/drafts/${encodeURIComponent(draftKey)}`
        );
        serverDraft = res.draft && res.draft.payload ? res.draft : null;
      } catch {
        serverDraft = null;
      }

      if (cancelled) return;
      hydratedKeyRef.current = draftKey;

      const localMs = localBackup ? Date.parse(localBackup.updatedAt) : NaN;
      const serverMs = serverDraft ? Date.parse(serverDraft.updatedAt) : NaN;
      const useLocalBackup = Boolean(
        localBackup &&
          (!serverDraft ||
            (Number.isFinite(localMs) && (!Number.isFinite(serverMs) || localMs > serverMs)))
      );

      if (useLocalBackup && localBackup) {
        suppressNextSaveRef.current = false;
        lastSavedJsonRef.current = serverDraft ? JSON.stringify(serverDraft.payload) : '';
        onRestoreRef.current(localBackup.payload);
        setRestoredFromServer(true);
        setLastSavedAt(localBackup.updatedAt);
        setStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'saving');
      } else if (serverDraft) {
        suppressNextSaveRef.current = true;
        lastSavedJsonRef.current = JSON.stringify(serverDraft.payload);
        removeLocalDraftBackup(draftKey);
        onRestoreRef.current(serverDraft.payload);
        setRestoredFromServer(true);
        setLastSavedAt(serverDraft.updatedAt);
        setStatus('saved');
      } else {
        lastSavedJsonRef.current = '';
        setRestoredFromServer(false);
        setStatus('idle');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, draftKey]);

  const flushDraftNow = useCallback(
    async (payloadToSave?: T) => {
      if (!enabled || !draftKey) return;
      const targetPayload = payloadToSave ?? latestValueRef.current;
      const json = JSON.stringify(targetPayload);

      if (!latestHasContentRef.current) {
        removeLocalDraftBackup(draftKey);
        if (lastSavedJsonRef.current) {
          try {
            await apiDelete(`/api/drafts/${encodeURIComponent(draftKey)}`);
            lastSavedJsonRef.current = '';
            setStatus('idle');
            setErrorMessage(null);
          } catch {
            // ignore delete failure when blank
          }
        }
        return;
      }

      writeLocalDraftBackup(draftKey, targetPayload);

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setStatus('offline');
        setErrorMessage('Mất kết nối Internet.');
        return;
      }

      setStatus('saving');
      setErrorMessage(null);

      try {
        const res = await apiPut<{ draft: { payload: T; updatedAt: string } }>(
          `/api/drafts/${encodeURIComponent(draftKey)}`,
          { payload: targetPayload }
        );
        lastSavedJsonRef.current = json;
        removeLocalDraftBackup(draftKey);
        setLastSavedAt(res.draft?.updatedAt || new Date().toISOString());
        setStatus('saved');
        setErrorMessage(null);
      } catch (err) {
        if (isNetworkFailure(err)) {
          setStatus('offline');
          setErrorMessage('Mất kết nối Internet.');
        } else {
          setStatus('error');
          setErrorMessage(
            err instanceof Error ? err.message : 'Không thể lưu – vui lòng thử lại.'
          );
        }
      }
    },
    [enabled, draftKey]
  );

  // Debounced auto-save when value changes
  useEffect(() => {
    if (!enabled || !draftKey) return;
    if (hydratedKeyRef.current !== draftKey) return;

    if (suppressNextSaveRef.current) {
      suppressNextSaveRef.current = false;
      return;
    }

    if (!hasContent) {
      removeLocalDraftBackup(draftKey);
      if (lastSavedJsonRef.current) {
        const timer = window.setTimeout(() => {
          void flushDraftNow();
        }, 500);
        return () => window.clearTimeout(timer);
      }
      if (status !== 'idle') setStatus('idle');
      return;
    }

    if (serializedValue === lastSavedJsonRef.current) {
      removeLocalDraftBackup(draftKey);
      return;
    }

    // Persist local backup immediately so tab close or offline reload never drops edits
    writeLocalDraftBackup(draftKey, latestValueRef.current);

    if (!isOnline) {
      setStatus('offline');
      setErrorMessage('Mất kết nối Internet.');
      return;
    }

    setStatus('saving');
    const timer = window.setTimeout(() => {
      void flushDraftNow();
    }, debounceMs);

    return () => window.clearTimeout(timer);
  }, [enabled, draftKey, serializedValue, hasContent, debounceMs, isOnline, flushDraftNow, status]);

  // Automatically retry saving when internet reconnects if unsaved changes remain
  useEffect(() => {
    if (!enabled || !isOnline) return;
    if (
      latestHasContentRef.current &&
      JSON.stringify(latestValueRef.current) !== lastSavedJsonRef.current
    ) {
      void flushDraftNow();
    }
  }, [enabled, isOnline, flushDraftNow]);

  // Silently flush unsaved draft edits before republish cache resets or tab hide
  useEffect(() => {
    if (!enabled || !draftKey) return;
    const flushIfDirty = () => {
      if (!latestHasContentRef.current) return;
      if (JSON.stringify(latestValueRef.current) !== lastSavedJsonRef.current) {
        writeLocalDraftBackup(draftKey, latestValueRef.current);
        void flushDraftNow();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushIfDirty();
    };
    window.addEventListener('to3:republish-flush', flushIfDirty);
    window.addEventListener('pagehide', flushIfDirty);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('to3:republish-flush', flushIfDirty);
      window.removeEventListener('pagehide', flushIfDirty);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [enabled, draftKey, flushDraftNow]);

  const clearDraft = useCallback(async () => {
    lastSavedJsonRef.current = '';
    setRestoredFromServer(false);
    setStatus('idle');
    setErrorMessage(null);
    if (draftKey) {
      removeLocalDraftBackup(draftKey);
    }
    if (!enabled || !draftKey) return;
    try {
      await apiDelete(`/api/drafts/${encodeURIComponent(draftKey)}`);
    } catch {
      // keep silent after successful publish
    }
  }, [enabled, draftKey]);

  return {
    status: !isOnline && hasContent && status !== 'saved' ? ('offline' as SaveStatus) : status,
    lastSavedAt,
    errorMessage,
    restoredFromServer,
    isOnline,
    retry: () => void flushDraftNow(),
    clearDraft,
  };
}

export function useLiveAutoSave<T>(
  saveFn: (value: T) => Promise<void>,
  debounceMs = 900
) {
  const isOnline = useOnlineStatus();
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const timerRef = useRef<number | null>(null);
  const pendingValueRef = useRef<T | null>(null);
  const saveFnRef = useRef(saveFn);
  saveFnRef.current = saveFn;

  const executeSave = useCallback(async (val: T): Promise<boolean> => {
    pendingValueRef.current = val;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setStatus('offline');
      setErrorMessage('Mất kết nối Internet.');
      return false;
    }
    setStatus('saving');
    setErrorMessage(null);
    try {
      await saveFnRef.current(val);
      pendingValueRef.current = null;
      setLastSavedAt(new Date().toISOString());
      setStatus('saved');
      return true;
    } catch (err) {
      if (isNetworkFailure(err)) {
        setStatus('offline');
        setErrorMessage('Mất kết nối Internet.');
      } else {
        setStatus('error');
        setErrorMessage(
          err instanceof Error ? err.message : 'Không thể lưu – vui lòng thử lại.'
        );
      }
      return false;
    }
  }, []);

  const scheduleSave = useCallback(
    (val: T) => {
      pendingValueRef.current = val;
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
      }
      if (!isOnline) {
        setStatus('offline');
        setErrorMessage('Mất kết nối Internet.');
        return;
      }
      setStatus('saving');
      setErrorMessage(null);
      timerRef.current = window.setTimeout(() => {
        void executeSave(val);
      }, debounceMs);
    },
    [debounceMs, executeSave, isOnline]
  );

  const retry = useCallback(() => {
    if (pendingValueRef.current !== null) {
      void executeSave(pendingValueRef.current);
    }
  }, [executeSave]);

  useEffect(() => {
    if (isOnline && pendingValueRef.current !== null && (status === 'offline' || status === 'error')) {
      void executeSave(pendingValueRef.current);
    }
  }, [isOnline, status, executeSave]);

  useEffect(() => {
    const flushPending = () => {
      if (pendingValueRef.current !== null) {
        if (timerRef.current) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        void executeSave(pendingValueRef.current);
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushPending();
    };
    window.addEventListener('to3:republish-flush', flushPending);
    window.addEventListener('pagehide', flushPending);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('to3:republish-flush', flushPending);
      window.removeEventListener('pagehide', flushPending);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [executeSave]);

  return {
    status,
    lastSavedAt,
    errorMessage,
    isOnline,
    scheduleSave,
    saveNow: executeSave,
    retry,
    resetStatus: () => {
      pendingValueRef.current = null;
      setStatus('idle');
      setErrorMessage(null);
    },
  };
}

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

  // Restore saved draft from Supabase/server whenever draftKey becomes enabled
  useEffect(() => {
    if (!enabled || !draftKey) {
      hydratedKeyRef.current = null;
      return;
    }
    if (hydratedKeyRef.current === draftKey) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await apiGet<{ draft: { payload: T; updatedAt: string } | null }>(
          `/api/drafts/${encodeURIComponent(draftKey)}`
        );
        if (cancelled) return;
        hydratedKeyRef.current = draftKey;
        if (res.draft && res.draft.payload) {
          suppressNextSaveRef.current = true;
          lastSavedJsonRef.current = JSON.stringify(res.draft.payload);
          onRestoreRef.current(res.draft.payload);
          setRestoredFromServer(true);
          setLastSavedAt(res.draft.updatedAt);
          setStatus('saved');
        } else {
          lastSavedJsonRef.current = '';
          setRestoredFromServer(false);
          setStatus('idle');
        }
      } catch {
        // Leave user input intact; mark hydrated so editing can still auto-save
        if (!cancelled) {
          hydratedKeyRef.current = draftKey;
        }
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
      if (lastSavedJsonRef.current) {
        const timer = window.setTimeout(() => {
          void flushDraftNow();
        }, 500);
        return () => window.clearTimeout(timer);
      }
      if (status !== 'idle') setStatus('idle');
      return;
    }

    if (serializedValue === lastSavedJsonRef.current) return;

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

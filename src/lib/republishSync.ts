import { apiUrl } from './api';
import { clearAllCaches } from './cache';

const SYNC_META_STORAGE_KEY = 'to3_republish_meta';
const POLL_INTERVAL_MS = 45_000;
const MIN_CHECK_COOLDOWN_MS = 10_000;

export interface RepublishSyncMeta {
  serverBuildId: string;
  appBuildId: string;
  dataRevision: string;
  syncedAt: string;
}

export interface RepublishSyncEventDetail {
  buildId: string;
  dataRevision: string;
  isRepublish: boolean;
}

interface HealthSyncPayload {
  ok?: boolean;
  buildId?: string;
  dataRevision?: string;
}

function readStoredSyncMeta(): RepublishSyncMeta | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(SYNC_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RepublishSyncMeta>;
    if (typeof parsed.serverBuildId === 'string' && typeof parsed.dataRevision === 'string') {
      return {
        serverBuildId: parsed.serverBuildId,
        appBuildId: typeof parsed.appBuildId === 'string' ? parsed.appBuildId : '',
        dataRevision: parsed.dataRevision,
        syncedAt: typeof parsed.syncedAt === 'string' ? parsed.syncedAt : new Date().toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredSyncMeta(meta: RepublishSyncMeta): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SYNC_META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // ignore storage quota errors
  }
}

async function clearStaleBrowserCaches(): Promise<void> {
  try {
    if (typeof window !== 'undefined' && 'caches' in window && window.caches) {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((key) => window.caches.delete(key)));
    }
  } catch {
    // ignore CacheStorage unavailability
  }
}

export function startSilentRepublishSync(callbacks: {
  onResyncData: () => Promise<void> | void;
  onResyncSession: () => Promise<void> | void;
}): () => void {
  let active = true;
  let inFlight = false;
  let lastCheckAt = 0;

  const clientAppBuildId =
    typeof __APP_BUILD_ID__ !== 'undefined' ? String(__APP_BUILD_ID__) : '';
  const initialStored = readStoredSyncMeta();
  let knownServerBuildId = initialStored?.serverBuildId || '';
  let knownAppBuildId = initialStored?.appBuildId || '';
  let knownRevision = initialStored?.dataRevision || '';

  const runCheck = async (force = false) => {
    if (!active || inFlight) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (!force && typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    const now = Date.now();
    if (!force && now - lastCheckAt < MIN_CHECK_COOLDOWN_MS) return;
    lastCheckAt = now;
    inFlight = true;

    try {
      const res = await fetch(apiUrl('/api/health'), {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache',
        },
      });
      if (!res.ok || !active) return;

      const payload = (await res.json().catch(() => null)) as HealthSyncPayload | null;
      if (!payload || !payload.buildId) return;

      const nextServerBuildId = payload.buildId;
      const nextRevision = payload.dataRevision || '';

      const serverBuildChanged = Boolean(
        knownServerBuildId && knownServerBuildId !== nextServerBuildId
      );
      const clientBundleChanged = Boolean(
        knownAppBuildId && clientAppBuildId && knownAppBuildId !== clientAppBuildId
      );
      const isRepublish = serverBuildChanged || clientBundleChanged;
      const revisionChanged = Boolean(
        knownRevision && nextRevision && knownRevision !== nextRevision
      );

      if (!knownServerBuildId) {
        knownServerBuildId = nextServerBuildId;
        knownAppBuildId = clientAppBuildId;
        knownRevision = nextRevision;
        writeStoredSyncMeta({
          serverBuildId: nextServerBuildId,
          appBuildId: clientAppBuildId,
          dataRevision: nextRevision,
          syncedAt: new Date().toISOString(),
        });
        // Even on first health check after a page reload, if bundle ID changed since last visit,
        // silently flush/refresh caches so stale browser cache cannot linger.
        if (clientBundleChanged) {
          clearAllCaches();
          await clearStaleBrowserCaches();
          await Promise.allSettled([
            Promise.resolve(callbacks.onResyncSession()),
            Promise.resolve(callbacks.onResyncData()),
          ]);
        }
        return;
      }

      if (isRepublish || revisionChanged) {
        if (isRepublish && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('to3:republish-flush'));
          await new Promise((resolve) => window.setTimeout(resolve, 140));
          await clearStaleBrowserCaches();
        }

        if (!active) return;
        clearAllCaches();

        knownServerBuildId = nextServerBuildId;
        knownAppBuildId = clientAppBuildId || knownAppBuildId;
        knownRevision = nextRevision;
        writeStoredSyncMeta({
          serverBuildId: nextServerBuildId,
          appBuildId: knownAppBuildId,
          dataRevision: nextRevision,
          syncedAt: new Date().toISOString(),
        });

        await Promise.allSettled([
          Promise.resolve(callbacks.onResyncSession()),
          Promise.resolve(callbacks.onResyncData()),
        ]);

        if (active && typeof window !== 'undefined') {
          const detail: RepublishSyncEventDetail = {
            buildId: nextServerBuildId,
            dataRevision: nextRevision,
            isRepublish,
          };
          window.dispatchEvent(new CustomEvent('to3:republish-sync', { detail }));
        }
      } else {
        knownRevision = nextRevision || knownRevision;
      }
    } catch {
      // Keep completely silent when offline or during brief server restart
    } finally {
      inFlight = false;
    }
  };

  const bootTimer = window.setTimeout(() => {
    void runCheck(true);
  }, 800);

  const pollTimer = window.setInterval(() => {
    void runCheck(false);
  }, POLL_INTERVAL_MS);

  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      void runCheck(false);
    }
  };
  const handleFocus = () => {
    void runCheck(false);
  };
  const handleOnline = () => {
    void runCheck(true);
  };

  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('focus', handleFocus);
  window.addEventListener('online', handleOnline);

  return () => {
    active = false;
    window.clearTimeout(bootTimer);
    window.clearInterval(pollTimer);
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('online', handleOnline);
  };
}

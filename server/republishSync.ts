import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { supabaseData } from './dataModules.ts';
import { store } from './store.ts';
import { getSupabaseAdmin, isServerlessRuntime, isSupabaseConfigured } from './supabase.ts';

const SERVER_BOOT_NONCE = crypto.randomBytes(8).toString('hex');
const REVISION_CACHE_TTL_MS = 8_000;

let cachedBuildId: string | null = null;
let syncPromise: Promise<void> | null = null;
let initialSyncCompleted = false;
let mutationEpoch = 0;
let cachedRevision: { value: string; expiresAt: number } | null = null;

function safeStatSignature(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) return 'missing';
    const stat = fs.statSync(filePath);
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return 'unknown';
  }
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    if (!fs.existsSync(pkgPath)) return '0.0.0';
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
    return parsed.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Computes a stable, non-sensitive build/republish identifier.
 * - In Netlify serverless: stays identical across warm/cold containers of the same deploy,
 *   and changes automatically whenever a new deploy/republish occurs.
 * - In local/AI Studio Node runtime: changes on every server restart or republish.
 */
export function getServerBuildId(): string {
  if (cachedBuildId) return cachedBuildId;

  const envBuild =
    process.env.DEPLOY_ID ||
    process.env.BUILD_ID ||
    process.env.COMMIT_REF ||
    process.env.K_REVISION ||
    process.env.VITE_APP_BUILD_ID ||
    '';
  const pkgVersion = readPackageVersion();
  const distSig = safeStatSignature(path.resolve(process.cwd(), 'dist', 'index.html'));
  const apiSig = safeStatSignature(path.resolve(process.cwd(), 'server', 'createApiApp.ts'));

  const parts = isServerlessRuntime()
    ? ['serverless', envBuild || 'bundle', pkgVersion, distSig, apiSig]
    : ['node', envBuild || 'local', pkgVersion, distSig, SERVER_BOOT_NONCE];

  cachedBuildId = crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
  return cachedBuildId;
}

export function markDataMutated(): void {
  mutationEpoch += 1;
  cachedRevision = null;
}

/**
 * Lightweight, cached dataset revision hash used by clients to silently detect
 * stale state right after a republish or missed realtime event.
 */
export async function getDataRevision(): Promise<string> {
  const now = Date.now();
  if (cachedRevision && cachedRevision.expiresAt > now) {
    return cachedRevision.value;
  }

  let rawSignature = `epoch:${mutationEpoch}`;

  if (isSupabaseConfigured()) {
    try {
      const admin = getSupabaseAdmin();
      const [stats, latestAuditRes, latestPostRes, latestAnnRes] = await Promise.all([
        supabaseData.getStats(),
        admin
          .from('audit_logs')
          .select('created_at')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle<{ created_at: string }>(),
        admin
          .from('posts')
          .select('created_at')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle<{ created_at: string }>(),
        admin
          .from('announcements')
          .select('updated_at, created_at')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle<{ updated_at: string | null; created_at: string }>(),
      ]);

      rawSignature = [
        'sb',
        stats.totalMembers,
        stats.totalAnnouncements,
        stats.pinnedAnnouncements,
        stats.totalPosts,
        stats.totalComments,
        stats.totalDocuments,
        stats.totalDownloads,
        stats.totalPhotos,
        stats.totalAccounts ?? 0,
        latestAuditRes.data?.created_at || '',
        latestPostRes.data?.created_at || '',
        latestAnnRes.data?.updated_at || latestAnnRes.data?.created_at || '',
        mutationEpoch,
      ].join('|');
    } catch {
      if (cachedRevision) return cachedRevision.value;
    }
  } else {
    const state = store.getState();
    const stats = store.getStats();
    rawSignature = [
      'local',
      stats.totalMembers,
      stats.totalAnnouncements,
      stats.pinnedAnnouncements,
      stats.totalPosts,
      stats.totalComments,
      stats.totalDocuments,
      stats.totalDownloads,
      stats.totalPhotos,
      state.directMessages.length,
      state.drafts?.length || 0,
      state.auditLogs[0]?.createdAt || '',
      state.posts[0]?.createdAt || '',
      mutationEpoch,
    ].join('|');
  }

  const hash = crypto.createHash('sha256').update(rawSignature).digest('hex').slice(0, 16);
  cachedRevision = {
    value: hash,
    expiresAt: now + REVISION_CACHE_TTL_MS,
  };
  return hash;
}

/**
 * Silent, idempotent background reconciliation on startup / republish.
 * Never overwrites or deletes existing cloud records, and never blocks HTTP startup.
 */
export function scheduleSilentRepublishSync(): Promise<void> {
  if (initialSyncCompleted) {
    return Promise.resolve();
  }
  if (syncPromise) {
    return syncPromise;
  }

  syncPromise = (async () => {
    try {
      if (!isSupabaseConfigured()) {
        // Ensure local store is hydrated cleanly in memory
        store.getState();
        return;
      }

      const storeFile = path.resolve(process.cwd(), 'data', 'store.json');
      const hasLocalStoreFile = fs.existsSync(storeFile);
      const admin = getSupabaseAdmin();
      const { count } = await admin
        .from('members')
        .select('id', { count: 'exact', head: true });

      // Only reconcile local store / seed members if Supabase is brand new (empty)
      // or a local store.json exists alongside this deployment.
      if (hasLocalStoreFile || (count ?? 0) === 0) {
        await supabaseData.migrateLocalStoreToSupabase();
        cachedRevision = null;
      }
    } catch {
      // Keep silent: never crash server boot or expose internal sync errors
    } finally {
      initialSyncCompleted = true;
      syncPromise = null;
    }
  })();

  return syncPromise;
}

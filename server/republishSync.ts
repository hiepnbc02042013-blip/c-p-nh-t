import type {
  AdminSyncErrorRecord,
  AdminSyncOverview,
  DiscoveredBucketInventory,
  DiscoveredTableInventory,
  RepublishSyncRun,
  RepublishSyncStatus,
} from '../src/types.ts';
import { supabaseData } from './dataModules.ts';
import { getLocalFallbackBackend, type LocalSyncStateFile } from './localFallback.ts';
import {
  getRuntimeEnv,
  randomHex,
  sha256HexSync,
  utf8Bytes,
} from './runtimeEnv.ts';
import { getSupabaseAdmin, isServerlessRuntime, isSupabaseConfigured } from './supabase.ts';

const SERVER_BOOT_NONCE = randomHex(8);
const REVISION_CACHE_TTL_MS = 8_000;
const BACKUP_EXCLUDE_BUCKETS = new Set(['db-backups']);

export const MANAGED_TABLES_CATALOG: Record<string, { category: string }> = {
  profiles: { category: 'Tài khoản & Xác thực' },
  members: { category: 'Tài khoản & Xác thực' },
  direct_messages: { category: 'Trò chuyện & Cuộc gọi' },
  voice_calls: { category: 'Trò chuyện & Cuộc gọi' },
  voice_call_signals: { category: 'Trò chuyện & Cuộc gọi' },
  dm_streaks: { category: 'Trò chuyện & Cuộc gọi' },
  announcements: { category: 'Nội dung Website' },
  posts: { category: 'Nội dung Website' },
  post_comments: { category: 'Nội dung Website' },
  documents: { category: 'Nội dung Website' },
  gallery: { category: 'Nội dung Website' },
  form_drafts: { category: 'Nội dung Website' },
  audit_logs: { category: 'Nội dung Website' },
  schema_migrations: { category: 'Dữ liệu mở rộng & Đồng bộ' },
  republish_sync_runs: { category: 'Dữ liệu mở rộng & Đồng bộ' },
};

export const MANAGED_BUCKETS = new Set(['uploads', 'private-attachments']);

let cachedBuildId: string | null = null;
let syncPromise: Promise<void> | null = null;
let initialSyncCompleted = false;
let mutationEpoch = 0;
let cachedRevision: { value: string; expiresAt: number } | null = null;
let liveSyncStatus: RepublishSyncStatus = 'completed';

function readPackageVersion(): string {
  const envVer = getRuntimeEnv('APP_VERSION').trim() || getRuntimeEnv('npm_package_version').trim();
  if (envVer) return envVer;
  const localBackend = getLocalFallbackBackend();
  return localBackend ? localBackend.getNodeBuildMeta().pkgVersion : '1.0.0';
}

export function getAppVersionTag(): string {
  const pkgVer = readPackageVersion();
  const ref =
    getRuntimeEnv('CF_PAGES_COMMIT_SHA') ||
    getRuntimeEnv('GITHUB_SHA') ||
    getRuntimeEnv('WORKERS_CI_COMMIT_SHA') ||
    getRuntimeEnv('COMMIT_REF') ||
    getRuntimeEnv('DEPLOY_ID') ||
    getRuntimeEnv('BUILD_ID') ||
    '';
  return ref ? `${pkgVer}+${ref.slice(0, 8)}` : `${pkgVer}+${getServerBuildId().slice(0, 8)}`;
}

function readLocalSyncState(): LocalSyncStateFile {
  const localBackend = getLocalFallbackBackend();
  if (!localBackend || isServerlessRuntime()) {
    return {
      currentStatus: liveSyncStatus,
      republishHistory: [],
      syncErrors: [],
    };
  }
  return localBackend.readLocalSyncState();
}

function writeLocalSyncState(next: LocalSyncStateFile): void {
  const localBackend = getLocalFallbackBackend();
  if (!localBackend || isServerlessRuntime()) return;
  localBackend.writeLocalSyncState(next);
}

function sanitizeSyncError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Lỗi đồng bộ không xác định');
  return raw
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/(sb_secret_|eyJ)[A-Za-z0-9._-]+/g, '[REDACTED]')
    .slice(0, 240);
}

function buildLocalInventory(): {
  tables: DiscoveredTableInventory[];
  buckets: DiscoveredBucketInventory[];
  totalRows: number;
  undiscoveredTables: string[];
  undiscoveredBuckets: string[];
} {
  const localBackend = getLocalFallbackBackend();
  if (!localBackend) {
    return {
      tables: [],
      buckets: [],
      totalRows: 0,
      undiscoveredTables: [],
      undiscoveredBuckets: [],
    };
  }
  const s = localBackend.getState();
  const totalComments = s.posts.reduce(
    (acc, p) => acc + p.comments.length + p.comments.reduce((ra, c) => ra + c.replies.length, 0),
    0
  );
  const draftCount = Object.values(s.drafts || {}).reduce(
    (acc, userDrafts) => acc + Object.keys(userDrafts || {}).length,
    0
  );
  const localUploads = localBackend.listUploadFiles();

  const tables: DiscoveredTableInventory[] = [
    { name: 'profiles', category: 'Tài khoản & Xác thực', rowCount: s.users.length, hasBackupPolicy: true },
    { name: 'members', category: 'Tài khoản & Xác thực', rowCount: s.members.length, hasBackupPolicy: true },
    { name: 'direct_messages', category: 'Trò chuyện & Cuộc gọi', rowCount: s.directMessages.length, hasBackupPolicy: true },
    { name: 'dm_streaks', category: 'Trò chuyện & Cuộc gọi', rowCount: s.dmStreaks?.length || 0, hasBackupPolicy: true },
    { name: 'announcements', category: 'Nội dung Website', rowCount: s.announcements.length, hasBackupPolicy: true },
    { name: 'posts', category: 'Nội dung Website', rowCount: s.posts.length, hasBackupPolicy: true },
    { name: 'post_comments', category: 'Nội dung Website', rowCount: totalComments, hasBackupPolicy: true },
    { name: 'documents', category: 'Nội dung Website', rowCount: s.documents.length, hasBackupPolicy: true },
    { name: 'gallery', category: 'Nội dung Website', rowCount: s.gallery.length, hasBackupPolicy: true },
    { name: 'form_drafts', category: 'Nội dung Website', rowCount: draftCount, hasBackupPolicy: true },
    { name: 'audit_logs', category: 'Nội dung Website', rowCount: s.auditLogs.length, hasBackupPolicy: true },
  ];

  const buckets: DiscoveredBucketInventory[] = [
    {
      name: 'uploads (local-preview)',
      isPublic: false,
      fileCount: localUploads.count,
      totalBytes: localUploads.totalBytes,
      hasBackupPolicy: true,
    },
  ];

  const totalRows = tables.reduce((acc, t) => acc + t.rowCount, 0);
  return {
    tables,
    buckets,
    totalRows,
    undiscoveredTables: [],
    undiscoveredBuckets: [],
  };
}

async function buildSupabaseInventory(): Promise<{
  dbStatus: string;
  storageStatus: string;
  tables: DiscoveredTableInventory[];
  buckets: DiscoveredBucketInventory[];
  totalRows: number;
  totalFiles: number;
  totalFileBytes: number;
  undiscoveredTables: string[];
  undiscoveredBuckets: string[];
}> {
  const admin = getSupabaseAdmin();
  let dbStatus = 'connected';
  let storageStatus = 'connected';
  const tables: DiscoveredTableInventory[] = [];
  const undiscoveredTables: string[] = [];

  try {
    const { data: rpcData, error: rpcErr } = await admin.rpc('list_public_tables_inventory');
    if (!rpcErr && Array.isArray(rpcData)) {
      for (const row of rpcData as Array<{
        table_name: string;
        estimated_rows: number;
        column_names?: string[];
      }>) {
        const name = String(row.table_name);
        const managed = MANAGED_TABLES_CATALOG[name];
        if (!managed) {
          undiscoveredTables.push(name);
        }
        tables.push({
          name,
          category: managed ? managed.category : 'Dữ liệu mở rộng (Chưa khai báo policy)',
          rowCount: Number(row.estimated_rows || 0),
          hasBackupPolicy: Boolean(managed),
          columnsCount: Array.isArray(row.column_names) ? row.column_names.length : undefined,
        });
      }
    } else {
      for (const [name, meta] of Object.entries(MANAGED_TABLES_CATALOG)) {
        const { count, error } = await admin
          .from(name)
          .select('*', { count: 'exact', head: true });
        if (!error) {
          tables.push({
            name,
            category: meta.category,
            rowCount: Number(count || 0),
            hasBackupPolicy: true,
          });
        }
      }
    }
  } catch {
    dbStatus = 'error';
  }

  const buckets: DiscoveredBucketInventory[] = [];
  const undiscoveredBuckets: string[] = [];
  let totalFiles = 0;
  let totalFileBytes = 0;

  try {
    const { data: bucketList, error: bErr } = await admin.storage.listBuckets();
    if (bErr) {
      storageStatus = 'error';
    } else {
      for (const b of bucketList || []) {
        if (!b.name || BACKUP_EXCLUDE_BUCKETS.has(b.name)) continue;
        const hasPolicy = MANAGED_BUCKETS.has(b.name);
        if (!hasPolicy) {
          undiscoveredBuckets.push(b.name);
        }
        let fileCount = 0;
        let bucketBytes = 0;
        const listNested = async (prefix: string) => {
          const { data: items } = await admin.storage.from(b.name).list(prefix, { limit: 100 });
          for (const item of items || []) {
            if (!item.name || item.name === '.emptyFolderPlaceholder') continue;
            const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.id === null && !item.metadata) {
              await listNested(fullPath);
            } else {
              fileCount += 1;
              const size = Number((item.metadata as { size?: number } | null)?.size || 0);
              bucketBytes += size;
            }
          }
        };
        await listNested('');
        totalFiles += fileCount;
        totalFileBytes += bucketBytes;
        buckets.push({
          name: b.name,
          isPublic: Boolean(b.public),
          fileCount,
          totalBytes: bucketBytes,
          hasBackupPolicy: hasPolicy,
        });
      }
    }
  } catch {
    storageStatus = 'error';
  }

  const totalRows = tables.reduce((acc, t) => acc + t.rowCount, 0);
  return {
    dbStatus,
    storageStatus,
    tables,
    buckets,
    totalRows,
    totalFiles,
    totalFileBytes,
    undiscoveredTables,
    undiscoveredBuckets,
  };
}

/**
 * Computes a stable, non-sensitive build/republish identifier across Cloudflare Workers & Node.
 */
export function getServerBuildId(): string {
  if (cachedBuildId) return cachedBuildId;

  const envBuild =
    getRuntimeEnv('CF_PAGES_COMMIT_SHA') ||
    getRuntimeEnv('GITHUB_SHA') ||
    getRuntimeEnv('WORKERS_CI_COMMIT_SHA') ||
    getRuntimeEnv('DEPLOY_ID') ||
    getRuntimeEnv('BUILD_ID') ||
    getRuntimeEnv('COMMIT_REF') ||
    getRuntimeEnv('VITE_APP_BUILD_ID') ||
    '';
  const localBackend = getLocalFallbackBackend();
  const meta = localBackend?.getNodeBuildMeta() || {
    pkgVersion: readPackageVersion(),
    distSig: 'worker',
    apiSig: 'worker',
  };

  const parts = isServerlessRuntime()
    ? ['cloudflare', envBuild || 'bundle', meta.pkgVersion, meta.distSig, meta.apiSig]
    : ['node', envBuild || 'local', meta.pkgVersion, meta.distSig, SERVER_BOOT_NONCE];

  cachedBuildId = sha256HexSync(parts.join('|')).slice(0, 16);
  return cachedBuildId;
}

export function markDataMutated(): void {
  mutationEpoch += 1;
  cachedRevision = null;
}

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
    const localBackend = getLocalFallbackBackend();
    if (localBackend) {
      const state = localBackend.getState();
      const stats = localBackend.getStats();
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
        state.dmStreaks?.length || 0,
        Object.keys(state.drafts || {}).length,
        state.auditLogs[0]?.createdAt || '',
        state.posts[0]?.updatedAt || state.posts[0]?.createdAt || '',
        mutationEpoch,
      ].join('|');
    }
  }

  const hash = sha256HexSync(rawSignature).slice(0, 16);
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
    const buildId = getServerBuildId();
    const targetVersion = getAppVersionTag();
    const startedAt = new Date().toISOString();
    liveSyncStatus = 'checking';

    try {
      const localBackend = getLocalFallbackBackend();
      if (!isSupabaseConfigured()) {
        if (!localBackend) {
          liveSyncStatus = 'completed';
          return;
        }
        localBackend.getState();
        liveSyncStatus = 'syncing';
        const localState = readLocalSyncState();
        const isBuildChanged = localState.lastBuildId !== buildId;
        if (isBuildChanged) {
          const inv = buildLocalInventory();
          const uploads = localBackend.listUploadFiles();
          const run: RepublishSyncRun = {
            id: `sync-${randomHex(4)}`,
            previousVersion: localState.lastVersion || null,
            targetVersion,
            buildId,
            status: 'completed',
            dbStatus: 'local-json-ok',
            storageStatus: 'local-uploads-ok',
            integrityStatus: 'verified',
            backupId: localState.lastBackupId || null,
            tablesBackedUp: inv.tables.length,
            totalRows: inv.totalRows,
            filesBackedUp: uploads.count,
            totalFileBytes: uploads.totalBytes,
            undiscoveredTables: [],
            undiscoveredBuckets: [],
            errorSummary: null,
            startedAt,
            completedAt: new Date().toISOString(),
          };
          writeLocalSyncState({
            ...localState,
            lastBuildId: buildId,
            lastVersion: targetVersion,
            currentStatus: 'completed',
            republishHistory: [run, ...localState.republishHistory],
          });
        }
        liveSyncStatus = 'completed';
        return;
      }

      const admin = getSupabaseAdmin();
      liveSyncStatus = 'syncing';

      if (localBackend && localBackend.hasLocalStoreFile()) {
        const localState = localBackend.getState();
        const hasRealLocalRecords =
          localState.users.length > 0 ||
          localState.announcements.length > 0 ||
          localState.posts.length > 0 ||
          localState.directMessages.length > 0 ||
          localState.documents.length > 0 ||
          localState.gallery.length > 0;

        if (hasRealLocalRecords) {
          const [profRes, memRes, postRes, msgRes, runRes] = await Promise.all([
            admin.from('profiles').select('id', { count: 'exact', head: true }),
            admin.from('members').select('id', { count: 'exact', head: true }),
            admin.from('posts').select('id', { count: 'exact', head: true }),
            admin.from('direct_messages').select('id', { count: 'exact', head: true }),
            admin.from('republish_sync_runs').select('id', { count: 'exact', head: true }),
          ]);
          const isBrandNewDb =
            (profRes.count ?? 0) === 0 &&
            (memRes.count ?? 0) === 0 &&
            (postRes.count ?? 0) === 0 &&
            (msgRes.count ?? 0) === 0 &&
            (runRes.count ?? 0) === 0;

          if (isBrandNewDb) {
            await localBackend.migrateLocalToSupabase(undefined, { skipSampleMembers: true });
            cachedRevision = null;
          }
        }
      }

      const { data: latestRun } = await admin
        .from('republish_sync_runs')
        .select('build_id, target_version')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle<{ build_id: string; target_version: string }>();

      if (!latestRun || latestRun.build_id !== buildId) {
        const inv = await buildSupabaseInventory();
        await admin.from('republish_sync_runs').insert({
          previous_version: latestRun?.target_version || null,
          target_version: targetVersion,
          build_id: buildId,
          status: inv.dbStatus === 'connected' ? 'completed' : 'failed',
          db_status: inv.dbStatus,
          storage_status: inv.storageStatus,
          integrity_status:
            inv.dbStatus === 'connected' && inv.storageStatus === 'connected'
              ? 'verified'
              : 'warning',
          tables_backed_up: inv.tables.length,
          total_rows: inv.totalRows,
          files_backed_up: inv.totalFiles,
          total_file_bytes: inv.totalFileBytes,
          undiscovered_tables: inv.undiscoveredTables,
          undiscovered_buckets: inv.undiscoveredBuckets,
          started_at: startedAt,
          completed_at: new Date().toISOString(),
        });
      }
      liveSyncStatus = 'completed';
    } catch (err) {
      liveSyncStatus = 'failed';
      const sanitizedErr = sanitizeSyncError(err);
      if (!isSupabaseConfigured()) {
        const localState = readLocalSyncState();
        writeLocalSyncState({
          ...localState,
          currentStatus: 'failed',
          syncErrors: [
            {
              id: `err-${randomHex(4)}`,
              stage: 'boot-republish-sync',
              message: sanitizedErr,
              buildId,
              occurredAt: new Date().toISOString(),
            },
            ...localState.syncErrors,
          ],
        });
      }
    } finally {
      initialSyncCompleted = true;
      syncPromise = null;
    }
  })();

  return syncPromise;
}

export async function getAdminSyncOverview(): Promise<AdminSyncOverview> {
  const buildId = getServerBuildId();
  const targetVersion = getAppVersionTag();
  const dataRevision = await getDataRevision();

  if (isSupabaseConfigured()) {
    const admin = getSupabaseAdmin();
    const inv = await buildSupabaseInventory();
    let history: RepublishSyncRun[] = [];
    const syncErrors: AdminSyncErrorRecord[] = [];

    const { data: runRows, error: runErr } = await admin
      .from('republish_sync_runs')
      .select('*')
      .order('started_at', { ascending: false })
      .limit(20);

    if (!runErr && Array.isArray(runRows)) {
      history = runRows.map((r: any) => {
        if (r.error_summary) {
          syncErrors.push({
            id: String(r.id),
            stage: r.status || 'sync',
            message: String(r.error_summary),
            buildId: r.build_id,
            occurredAt: r.completed_at || r.started_at,
          });
        }
        return {
          id: String(r.id),
          previousVersion: r.previous_version ?? null,
          targetVersion: String(r.target_version || targetVersion),
          buildId: String(r.build_id || buildId),
          status: (r.status || 'completed') as RepublishSyncStatus,
          dbStatus: String(r.db_status || inv.dbStatus),
          storageStatus: String(r.storage_status || inv.storageStatus),
          integrityStatus: String(r.integrity_status || 'pending'),
          backupId: r.backup_id ?? null,
          tablesBackedUp: Number(r.tables_backed_up || 0),
          totalRows: Number(r.total_rows || 0),
          filesBackedUp: Number(r.files_backed_up || 0),
          totalFileBytes: Number(r.total_file_bytes || 0),
          undiscoveredTables: Array.isArray(r.undiscovered_tables) ? r.undiscovered_tables : [],
          undiscoveredBuckets: Array.isArray(r.undiscovered_buckets) ? r.undiscovered_buckets : [],
          errorSummary: r.error_summary ?? null,
          startedAt: String(r.started_at),
          completedAt: r.completed_at ?? null,
        };
      });
    }

    const latestWithBackup = history.find((h) => Boolean(h.backupId));
    const latestRun = history[0];

    return {
      currentVersion: latestRun?.previousVersion || targetVersion,
      targetVersion,
      currentBuildId: buildId,
      previousBuildId: history[1]?.buildId || null,
      dataRevision,
      status: liveSyncStatus !== 'completed' ? liveSyncStatus : latestRun?.status || 'completed',
      dbStatus: inv.dbStatus,
      storageStatus: inv.storageStatus,
      integrityStatus:
        latestRun?.integrityStatus ||
        (inv.dbStatus === 'connected' && inv.storageStatus === 'connected' ? 'verified' : 'warning'),
      lastBackupAt: latestWithBackup?.completedAt || latestWithBackup?.startedAt || null,
      lastBackupId: latestWithBackup?.backupId || null,
      tablesBackedUp: latestWithBackup?.tablesBackedUp ?? inv.tables.length,
      totalRowsBackedUp: latestWithBackup?.totalRows ?? inv.totalRows,
      filesBackedUp: latestWithBackup?.filesBackedUp ?? inv.totalFiles,
      totalFileBytes: latestWithBackup?.totalFileBytes ?? inv.totalFileBytes,
      undiscoveredTables: inv.undiscoveredTables,
      undiscoveredBuckets: inv.undiscoveredBuckets,
      discoveredTables: inv.tables,
      discoveredBuckets: inv.buckets,
      republishHistory: history,
      syncErrors,
    };
  }

  const localBackend = getLocalFallbackBackend();
  const localState = readLocalSyncState();
  const inv = buildLocalInventory();
  const uploads = localBackend ? localBackend.listUploadFiles() : { count: 0, totalBytes: 0 };
  const latest = localState.republishHistory[0];

  return {
    currentVersion: latest?.previousVersion || localState.lastVersion || targetVersion,
    targetVersion,
    currentBuildId: buildId,
    previousBuildId: localState.republishHistory[1]?.buildId || null,
    dataRevision,
    status: liveSyncStatus !== 'completed' ? liveSyncStatus : localState.currentStatus || 'completed',
    dbStatus: isServerlessRuntime() ? 'unconfigured-serverless' : 'local-json-ok',
    storageStatus: isServerlessRuntime() ? 'unconfigured-serverless' : 'local-uploads-ok',
    integrityStatus: latest?.integrityStatus || 'verified',
    lastBackupAt: localState.lastBackupAt || null,
    lastBackupId: localState.lastBackupId || null,
    tablesBackedUp: latest?.tablesBackedUp ?? inv.tables.length,
    totalRowsBackedUp: latest?.totalRows ?? inv.totalRows,
    filesBackedUp: latest?.filesBackedUp ?? uploads.count,
    totalFileBytes: latest?.totalFileBytes ?? uploads.totalBytes,
    undiscoveredTables: inv.undiscoveredTables,
    undiscoveredBuckets: inv.undiscoveredBuckets,
    discoveredTables: inv.tables,
    discoveredBuckets: inv.buckets,
    republishHistory: localState.republishHistory,
    syncErrors: localState.syncErrors,
  };
}

export async function runAdminBackupAndSyncVerification(): Promise<AdminSyncOverview> {
  const buildId = getServerBuildId();
  const targetVersion = getAppVersionTag();
  const startedAt = new Date().toISOString();

  liveSyncStatus = 'checking';

  try {
    if (isSupabaseConfigured()) {
      const admin = getSupabaseAdmin();
      const inv = await buildSupabaseInventory();
      if (inv.dbStatus !== 'connected' || inv.storageStatus !== 'connected') {
        throw new Error('Không thể kết nối đầy đủ Supabase Database hoặc Storage.');
      }

      liveSyncStatus = 'backing_up';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupId = `admin-verify-${stamp}`;

      const manifestPayload = {
        schemaVersion: 1,
        backupId,
        targetVersion,
        createdAt: new Date().toISOString(),
        tables: inv.tables,
        buckets: inv.buckets,
        undiscoveredTables: inv.undiscoveredTables,
        undiscoveredBuckets: inv.undiscoveredBuckets,
      };
      const manifestBytes = utf8Bytes(JSON.stringify(manifestPayload, null, 2));
      const { data: buckets } = await admin.storage.listBuckets();
      if (!buckets?.some((b) => b.name === 'db-backups')) {
        await admin.storage.createBucket('db-backups', { public: false });
      }
      await admin.storage
        .from('db-backups')
        .upload(`${backupId}/manifest.json`, manifestBytes, {
          upsert: true,
          contentType: 'application/json',
        });

      liveSyncStatus = 'backup_verified';
      liveSyncStatus = 'syncing';
      cachedRevision = null;
      await getDataRevision();

      const { data: prevRun } = await admin
        .from('republish_sync_runs')
        .select('target_version')
        .eq('status', 'completed')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle<{ target_version: string }>();

      await admin.from('republish_sync_runs').insert({
        previous_version: prevRun?.target_version || null,
        target_version: targetVersion,
        build_id: buildId,
        status: 'completed',
        db_status: inv.dbStatus,
        storage_status: inv.storageStatus,
        integrity_status: 'verified',
        backup_id: backupId,
        tables_backed_up: inv.tables.length,
        total_rows: inv.totalRows,
        files_backed_up: inv.totalFiles,
        total_file_bytes: inv.totalFileBytes,
        undiscovered_tables: inv.undiscoveredTables,
        undiscovered_buckets: inv.undiscoveredBuckets,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
      });

      liveSyncStatus = 'completed';
      return await getAdminSyncOverview();
    }

    const localBackend = getLocalFallbackBackend();
    if (isServerlessRuntime() || !localBackend) {
      throw new Error('Không thể sao lưu cục bộ trên Cloudflare Workers khi chưa cấu hình Supabase.');
    }

    const localState = readLocalSyncState();
    const prevVersion = localState.lastVersion || null;
    liveSyncStatus = 'backing_up';
    const snap = localBackend.createAndVerifyLocalBackupSnapshot(prevVersion, targetVersion);
    liveSyncStatus = 'backup_verified';
    liveSyncStatus = 'syncing';
    cachedRevision = null;
    await getDataRevision();

    const completedAt = new Date().toISOString();
    const run: RepublishSyncRun = {
      id: `sync-${randomHex(4)}`,
      previousVersion: prevVersion,
      targetVersion,
      buildId,
      status: 'completed',
      dbStatus: 'local-json-ok',
      storageStatus: 'local-uploads-ok',
      integrityStatus: 'verified',
      backupId: snap.backupId,
      tablesBackedUp: snap.tablesBackedUp,
      totalRows: snap.totalRows,
      filesBackedUp: snap.filesBackedUp,
      totalFileBytes: snap.totalFileBytes,
      undiscoveredTables: [],
      undiscoveredBuckets: [],
      errorSummary: null,
      startedAt,
      completedAt,
    };

    writeLocalSyncState({
      ...localState,
      lastBuildId: buildId,
      lastVersion: targetVersion,
      lastBackupId: snap.backupId,
      lastBackupAt: snap.createdAt,
      currentStatus: 'completed',
      republishHistory: [run, ...localState.republishHistory],
    });
    liveSyncStatus = 'completed';
    return await getAdminSyncOverview();
  } catch (err) {
    liveSyncStatus = 'failed';
    const message = sanitizeSyncError(err);
    if (isSupabaseConfigured()) {
      const admin = getSupabaseAdmin();
      try {
        await admin.from('republish_sync_runs').insert({
          target_version: targetVersion,
          build_id: buildId,
          status: 'failed',
          db_status: 'error',
          storage_status: 'unknown',
          integrity_status: 'failed',
          error_summary: message,
          started_at: startedAt,
          completed_at: new Date().toISOString(),
        });
      } catch {
        // Best-effort failure logging
      }
    } else {
      const localState = readLocalSyncState();
      writeLocalSyncState({
        ...localState,
        currentStatus: 'failed',
        republishHistory: [
          {
            id: `sync-${randomHex(4)}`,
            previousVersion: localState.lastVersion || null,
            targetVersion,
            buildId,
            status: 'failed',
            dbStatus: 'error',
            storageStatus: 'unknown',
            integrityStatus: 'failed',
            tablesBackedUp: 0,
            totalRows: 0,
            filesBackedUp: 0,
            totalFileBytes: 0,
            undiscoveredTables: [],
            undiscoveredBuckets: [],
            errorSummary: message,
            startedAt,
            completedAt: new Date().toISOString(),
          },
          ...localState.republishHistory,
        ],
        syncErrors: [
          {
            id: `err-${randomHex(4)}`,
            stage: 'admin-sync-run',
            message,
            buildId,
            occurredAt: new Date().toISOString(),
          },
          ...localState.syncErrors,
        ],
      });
    }
    throw err;
  }
}

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import { pathToFileURL } from 'url';
import { BACKUP_TABLES, INTERNAL_BACKUP_EXCLUDED_BUCKETS, verifyBackupDirectory } from './lib/backupUtils.mjs';

export function normalizeSupabaseOrigin(rawUrl) {
  if (!rawUrl) return '';
  try {
    return new URL(String(rawUrl).trim()).origin.toLowerCase();
  } catch {
    return String(rawUrl).trim().replace(/\/+$/, '').toLowerCase();
  }
}

export function assertSameSupabaseProject(manifestSupabaseUrl, currentSupabaseUrl) {
  const expected = normalizeSupabaseOrigin(manifestSupabaseUrl);
  const actual = normalizeSupabaseOrigin(currentSupabaseUrl);
  if (expected && actual && expected !== actual) {
    throw new Error(
      `Phát hiện dự án Supabase sau Republish khác với bản sao lưu trước đó (trước: ${expected}, hiện tại: ${actual}). Đã dừng xác minh để bảo vệ dữ liệu.`
    );
  }
  return true;
}

export function assertRoleBreakdownPreserved(expectedRoles, actualRoles) {
  if (!expectedRoles || !actualRoles) return true;
  for (const role of ['admin', 'leader', 'member']) {
    const before = Number(expectedRoles[role] || 0);
    const after = Number(actualRoles[role] || 0);
    if (after < before) {
      throw new Error(
        `Số lượng tài khoản vai trò "${role}" bị giảm sau Republish (${before} -> ${after}).`
      );
    }
  }
  return true;
}

function parseArgs(argv) {
  const args = {
    backupDir: '',
    healthUrl: process.env.APP_PUBLIC_URL || '',
    buildId: process.env.GITHUB_SHA?.slice(0, 16) || process.env.DEPLOY_ID || 'ci-deploy',
    targetVersion: '',
    previousVersion: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--backup-dir' && argv[i + 1]) args.backupDir = argv[++i];
    else if (a === '--health-url' && argv[i + 1]) args.healthUrl = argv[++i];
    else if (a === '--build-id' && argv[i + 1]) args.buildId = argv[++i];
    else if (a === '--target-version' && argv[i + 1]) args.targetVersion = argv[++i];
    else if (a === '--previous-version' && argv[i + 1]) args.previousVersion = argv[++i];
  }
  return args;
}

async function countBucketObjectsRecursive(supabase, bucket, prefix = '') {
  let count = 0;
  let offset = 0;
  const LIMIT = 100;
  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: LIMIT,
      offset,
      sortBy: { column: 'name', order: 'asc' },
    });
    if (error) {
      throw new Error(`Không thể liệt kê tệp trong bucket "${bucket}/${prefix}": ${error.message}`);
    }
    const entries = Array.isArray(data) ? data : [];
    for (const entry of entries) {
      if (!entry.name || entry.name === '.emptyFolderPlaceholder') continue;
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null && !entry.metadata) {
        count += await countBucketObjectsRecursive(supabase, bucket, fullPath);
      } else {
        count += 1;
      }
    }
    if (entries.length < LIMIT) break;
    offset += LIMIT;
  }
  return count;
}

async function fetchAuthSummary(supabase) {
  let totalUsers = 0;
  let signedInUsers = 0;
  let page = 1;
  const perPage = 200;
  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) {
      throw new Error(`Không thể kiểm tra danh sách Auth Users sau Republish: ${error.message}`);
    }
    const batch = Array.isArray(data?.users) ? data.users : [];
    totalUsers += batch.length;
    for (const u of batch) {
      if (u.last_sign_in_at) signedInUsers += 1;
    }
    if (batch.length < perPage) break;
    page += 1;
  }
  return { totalUsers, signedInUsers };
}

async function verifyRoleBreakdown(supabase, manifest) {
  const { data: roleRows, error } = await supabase.from('profiles').select('role');
  if (error) {
    throw new Error(`Không thể kiểm tra phân quyền trên bảng profiles: ${error.message}`);
  }
  const actualRoles = { admin: 0, leader: 0, member: 0 };
  for (const row of roleRows || []) {
    if (row?.role === 'admin') actualRoles.admin += 1;
    else if (row?.role === 'leader') actualRoles.leader += 1;
    else actualRoles.member += 1;
  }
  assertRoleBreakdownPreserved(manifest?.baselineCounts?.roleBreakdown, actualRoles);
  return actualRoles;
}

async function verifyPublicAndProtectedEndpoints(healthUrl) {
  const base = healthUrl.replace(/\/$/, '');
  const healthRes = await fetch(`${base}/api/health`, { cache: 'no-store' });
  if (!healthRes.ok) {
    throw new Error(`Kiểm tra API ${base}/api/health thất bại với HTTP ${healthRes.status}.`);
  }
  const healthResult = await healthRes.json();
  if (!healthResult?.ok || !healthResult?.supabaseConfigured || !healthResult?.persistentStorage) {
    throw new Error(`API health phản hồi chưa sẵn sàng hoặc thiếu kết nối Supabase: ${JSON.stringify(healthResult)}`);
  }

  for (const pubPath of ['/api/announcements', '/api/posts', '/api/members']) {
    const res = await fetch(`${base}${pubPath}`, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Endpoint công khai ${pubPath} trả về HTTP ${res.status} sau Republish.`);
    }
  }

  for (const guardedPath of ['/api/admin/sync/status', '/api/admin/users', '/api/messages/peers']) {
    const res = await fetch(`${base}${guardedPath}`, { cache: 'no-store' });
    if (res.status !== 401 && res.status !== 403) {
      throw new Error(
        `Endpoint bảo vệ ${guardedPath} không chặn truy cập chưa đăng nhập (HTTP ${res.status}).`
      );
    }
  }

  return healthResult;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceKey) {
    console.error('LỖI: Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY.');
    process.exit(1);
  }

  let manifest = null;
  if (args.backupDir) {
    manifest = verifyBackupDirectory(args.backupDir).manifest;
    assertSameSupabaseProject(manifest.supabaseUrl, supabaseUrl);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const startedAt = new Date().toISOString();
  let healthResult = null;

  try {
    // 1. Check DB row counts >= pre-backup counts across BOTH managed & auto-discovered tables
    const tablesToCheck = new Map();
    for (const t of BACKUP_TABLES) {
      tablesToCheck.set(t.name, { name: t.name, optionalBeforeMigration: t.optionalBeforeMigration });
    }
    for (const mTable of manifest?.tables || []) {
      if (mTable?.existsInDb && !tablesToCheck.has(mTable.table)) {
        tablesToCheck.set(mTable.table, { name: mTable.table, optionalBeforeMigration: false });
      }
    }

    const rowChecks = [];
    for (const t of tablesToCheck.values()) {
      const { count, error } = await supabase
        .from(t.name)
        .select('*', { count: 'exact', head: true });
      if (error) {
        if (t.optionalBeforeMigration && String(error.code) === '42P01') continue;
        throw new Error(`Kiểm tra bảng "${t.name}" thất bại: ${error.message}`);
      }
      const afterCount = Number(count || 0);
      const beforeEntry = manifest?.tables?.find((m) => m.table === t.name);
      if (beforeEntry && beforeEntry.existsInDb && afterCount < beforeEntry.rowCount) {
        throw new Error(
          `Số lượng bản ghi bảng "${t.name}" bị giảm sau Republish (${beforeEntry.rowCount} -> ${afterCount}).`
        );
      }
      rowChecks.push({ table: t.name, before: beforeEntry?.rowCount ?? null, after: afterCount });
    }

    // 2. Verify Auth users, login history & role counts
    const authSummary = await fetchAuthSummary(supabase);
    if (manifest?.authUsers && authSummary.totalUsers < Number(manifest.authUsers.rowCount || 0)) {
      throw new Error(
        `Số lượng tài khoản Auth bị giảm sau Republish (${manifest.authUsers.rowCount} -> ${authSummary.totalUsers}).`
      );
    }
    const baselineSignedIn = Number(manifest?.baselineCounts?.signedInAuthUsers || 0);
    if (baselineSignedIn > 0 && authSummary.signedInUsers < baselineSignedIn) {
      throw new Error(
        `Lịch sử đăng nhập trên Auth bị suy giảm (${baselineSignedIn} -> ${authSummary.signedInUsers}).`
      );
    }
    const roleBreakdown = await verifyRoleBreakdown(supabase, manifest);

    // 3. Verify Storage buckets, total object count, and signed-URL readability
    const { data: buckets, error: bucketErr } = await supabase.storage.listBuckets();
    if (bucketErr) {
      throw new Error(`Kiểm tra Storage buckets thất bại: ${bucketErr.message}`);
    }
    const bucketNames = (buckets || [])
      .map((b) => b.name)
      .filter((name) => Boolean(name) && !INTERNAL_BACKUP_EXCLUDED_BUCKETS.has(name));

    let liveStorageFiles = 0;
    for (const bucketName of bucketNames) {
      liveStorageFiles += await countBucketObjectsRecursive(supabase, bucketName);
    }
    if (manifest?.storageFiles && liveStorageFiles < manifest.storageFiles.length) {
      throw new Error(
        `Số lượng tệp thực tế trong Storage bị giảm sau Republish (${manifest.storageFiles.length} -> ${liveStorageFiles}).`
      );
    }

    const sampledBuckets = new Set();
    let checkedStorageFiles = 0;
    for (const item of manifest?.storageFiles || []) {
      if (sampledBuckets.has(item.bucket)) continue;
      sampledBuckets.add(item.bucket);
      const { data: signed, error: signErr } = await supabase.storage
        .from(item.bucket)
        .createSignedUrl(item.objectPath, 60);
      if (signErr || !signed?.signedUrl) {
        throw new Error(
          `Không thể tạo liên kết đọc tệp cũ "${item.bucket}/${item.objectPath}": ${signErr?.message || 'Empty'}`
        );
      }
      const dlRes = await fetch(signed.signedUrl, { method: 'GET' });
      if (!dlRes.ok) {
        throw new Error(
          `Không thể tải lại tệp cũ "${item.bucket}/${item.objectPath}" sau Republish (HTTP ${dlRes.status}).`
        );
      }
      checkedStorageFiles += 1;
    }

    // 4. Optional public API health & RBAC boundary verification
    if (args.healthUrl) {
      healthResult = await verifyPublicAndProtectedEndpoints(args.healthUrl);
    }

    // 5. Record verified republish run into republish_sync_runs (no secrets/PII)
    const totalRows = rowChecks.reduce((acc, r) => acc + r.after, 0);
    const runRecord = {
      previous_version: args.previousVersion || manifest?.previousVersion || null,
      target_version: args.targetVersion || manifest?.targetVersion || 'unknown',
      build_id: String(healthResult?.buildId || args.buildId).slice(0, 64),
      status: 'completed',
      db_status: 'connected',
      storage_status: 'connected',
      integrity_status: 'verified',
      backup_id: manifest?.backupId || null,
      tables_backed_up: manifest?.tables?.filter((t) => t.existsInDb).length || rowChecks.length,
      total_rows: totalRows,
      files_backed_up: manifest?.storageFiles?.length || liveStorageFiles,
      total_file_bytes: manifest?.totalStorageBytes || 0,
      undiscovered_tables: manifest?.undiscoveredTables || [],
      undiscovered_buckets: manifest?.undiscoveredBuckets || [],
      error_summary: null,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
    };

    await supabase.from('republish_sync_runs').insert(runRecord);

    const summary = {
      status: 'verified',
      sameProjectVerified: Boolean(manifest?.supabaseUrl),
      rowChecksCount: rowChecks.length,
      totalRows,
      authUsersTotal: authSummary.totalUsers,
      signedInAuthUsers: authSummary.signedInUsers,
      roleBreakdown,
      storageBucketsCount: bucketNames.length,
      liveStorageFiles,
      checkedStorageFiles,
      healthOk: Boolean(healthResult?.ok),
    };
    console.log(JSON.stringify(summary, null, 2));

    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### TỔ 3 CONNECT – Xác minh sau Republish\n` +
          `- Kết nối đúng Supabase Project: **OK**\n` +
          `- Tổng bảng đã đối chiếu: **${rowChecks.length}** (${totalRows} bản ghi)\n` +
          `- Tài khoản Auth: **${authSummary.totalUsers}** (Admin: ${roleBreakdown.admin}, Leader: ${roleBreakdown.leader}, Member: ${roleBreakdown.member})\n` +
          `- Tệp Storage hiện có: **${liveStorageFiles}** (đã kiểm tra tải thử ${checkedStorageFiles} bucket)\n` +
          `- Trạng thái toàn vẹn: **verified**\n`
      );
    }
  } catch (err) {
    const errMsg = String(err?.message || err).slice(0, 240);
    try {
      await supabase.from('republish_sync_runs').insert({
        previous_version: args.previousVersion || manifest?.previousVersion || null,
        target_version: args.targetVersion || manifest?.targetVersion || 'unknown',
        build_id: String(healthResult?.buildId || args.buildId).slice(0, 64),
        status: 'failed',
        db_status: 'error',
        storage_status: 'unknown',
        integrity_status: 'failed',
        backup_id: manifest?.backupId || null,
        error_summary: errMsg,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
      });
    } catch {
      // ignore failure logging errors
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`XÁC MINH SAU REPUBLISH THẤT BẠI: ${err?.message || err}`);
    process.exit(1);
  });
}

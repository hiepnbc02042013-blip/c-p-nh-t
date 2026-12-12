import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import {
  BACKUP_BUCKETS,
  BACKUP_TABLES,
  INTERNAL_BACKUP_EXCLUDED_BUCKETS,
  KNOWN_MANAGED_BUCKETS,
  KNOWN_MANAGED_TABLE_NAMES,
  assertInsideDir,
  sha256Buffer,
  verifyBackupDirectory,
} from './lib/backupUtils.mjs';

function parseArgs(argv) {
  const args = {
    outDir: '',
    verifyOnly: '',
    uploadPrivate: false,
    previousVersion: '',
    targetVersion: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (a === '--verify-only' && argv[i + 1]) {
      args.verifyOnly = argv[++i];
    } else if (a === '--upload-private') {
      args.uploadPrivate = true;
    } else if (a === '--previous-version' && argv[i + 1]) {
      args.previousVersion = argv[++i];
    } else if (a === '--target-version' && argv[i + 1]) {
      args.targetVersion = argv[++i];
    } else if (!a.startsWith('--') && !args.verifyOnly && argv.includes('--verify-only')) {
      args.verifyOnly = a;
    }
  }
  return args;
}

function readPackageVersion() {
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      return parsed.version || '0.0.0';
    }
  } catch {
    // ignore
  }
  return '0.0.0';
}

function resolveTargetVersion(explicitTarget) {
  if (explicitTarget) return explicitTarget;
  const pkgVer = readPackageVersion();
  const sha =
    process.env.GITHUB_SHA ||
    process.env.COMMIT_REF ||
    process.env.DEPLOY_ID ||
    process.env.BUILD_ID ||
    '';
  return sha ? `${pkgVer}+${sha.slice(0, 8)}` : pkgVer;
}

function isMissingRelationError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table')
  );
}

function isMissingBucketError(err) {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('bucket not found') || msg.includes('not found');
}

async function fetchAllTableRows(supabase, tableDef) {
  const PAGE_SIZE = 1000;
  const rows = [];
  let offset = 0;

  while (true) {
    let query = supabase.from(tableDef.name).select('*').range(offset, offset + PAGE_SIZE - 1);
    if (tableDef.orderBy) {
      query = query.order(tableDef.orderBy, { ascending: true });
    }

    const { data, error } = await query;
    if (error) {
      if (isMissingRelationError(error) && tableDef.optionalBeforeMigration) {
        return { existsInDb: false, rows: [] };
      }
      // Retry without custom orderBy if auto-discovered table lacks order column
      if (tableDef.orderBy && tableDef.isDiscovered) {
        const fallback = await supabase
          .from(tableDef.name)
          .select('*')
          .range(offset, offset + PAGE_SIZE - 1);
        if (!fallback.error) {
          const chunk = Array.isArray(fallback.data) ? fallback.data : [];
          rows.push(...chunk);
          if (chunk.length < PAGE_SIZE) break;
          offset += PAGE_SIZE;
          continue;
        }
      }
      throw new Error(
        `Lỗi khi xuất bảng "${tableDef.name}": ${error.message} (${error.code || 'ERR'})`
      );
    }

    const chunk = Array.isArray(data) ? data : [];
    rows.push(...chunk);
    if (chunk.length < PAGE_SIZE) {
      break;
    }
    offset += PAGE_SIZE;
  }

  return { existsInDb: true, rows };
}

async function listBucketObjectsRecursive(supabase, bucket, prefix = '') {
  const allObjects = [];
  let offset = 0;
  const LIMIT = 100;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: LIMIT,
      offset,
      sortBy: { column: 'name', order: 'asc' },
    });

    if (error) {
      if (isMissingBucketError(error)) {
        return { bucketMissing: true, objects: [] };
      }
      throw new Error(`Lỗi liệt kê bucket "${bucket}/${prefix}": ${error.message}`);
    }

    const entries = Array.isArray(data) ? data : [];
    for (const entry of entries) {
      if (!entry.name || entry.name === '.emptyFolderPlaceholder') continue;
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null && !entry.metadata) {
        const nested = await listBucketObjectsRecursive(supabase, bucket, fullPath);
        allObjects.push(...nested.objects);
      } else {
        allObjects.push(fullPath);
      }
    }

    if (entries.length < LIMIT) {
      break;
    }
    offset += LIMIT;
  }

  return { bucketMissing: false, objects: allObjects };
}

async function fetchSafeAuthUsers(supabase) {
  const users = [];
  let page = 1;
  const perPage = 200;

  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) {
      throw new Error(`Lỗi khi xuất metadata auth.users: ${error.message}`);
    }
    const batch = Array.isArray(data?.users) ? data.users : [];
    for (const u of batch) {
      users.push({
        id: u.id,
        email: u.email ?? null,
        phone: u.phone ?? null,
        email_confirmed_at: u.email_confirmed_at ?? null,
        created_at: u.created_at ?? null,
        updated_at: u.updated_at ?? null,
        last_sign_in_at: u.last_sign_in_at ?? null,
        banned_until: u.banned_until ?? null,
        user_metadata: u.user_metadata ?? {},
        app_metadata: u.app_metadata ?? {},
      });
    }
    if (batch.length < perPage) {
      break;
    }
    page += 1;
  }

  return users;
}

async function discoverDatabaseInventory(supabase) {
  try {
    const { data, error } = await supabase.rpc('list_public_tables_inventory');
    if (error || !Array.isArray(data)) {
      return { available: false, tables: [] };
    }
    return {
      available: true,
      tables: data.map((row) => ({
        name: String(row.table_name),
        estimatedRows: Number(row.estimated_rows || 0),
        columnNames: Array.isArray(row.column_names) ? row.column_names.map(String) : [],
      })),
    };
  } catch {
    return { available: false, tables: [] };
  }
}

async function uploadBackupToPrivateBucket(supabase, resolvedOutDir, backupId, manifest) {
  const PRIVATE_BUCKET = 'db-backups';
  const { data: buckets, error: listErr } = await supabase.storage.listBuckets();
  if (listErr) {
    throw new Error(`Không thể kiểm tra danh sách bucket lưu backup: ${listErr.message}`);
  }
  const existing = (buckets || []).find((b) => b.name === PRIVATE_BUCKET);
  if (!existing) {
    const { error: createErr } = await supabase.storage.createBucket(PRIVATE_BUCKET, {
      public: false,
      fileSizeLimit: 52428800,
    });
    if (createErr) {
      throw new Error(`Không thể tạo private bucket "${PRIVATE_BUCKET}": ${createErr.message}`);
    }
  } else if (existing.public) {
    throw new Error(
      `Từ chối tải backup lên bucket "${PRIVATE_BUCKET}" vì bucket đang ở chế độ PUBLIC. Vui lòng chuyển sang Private.`
    );
  }

  const filesToUpload = [
    'manifest.json',
    ...manifest.tables.filter((t) => t.existsInDb).map((t) => t.file),
    ...(manifest.schemaSnapshot?.file ? [manifest.schemaSnapshot.file] : []),
    ...(manifest.authUsers?.file ? [manifest.authUsers.file] : []),
    ...manifest.storageFiles.map((f) => f.localPath),
  ];

  let uploadedCount = 0;
  for (const relPath of filesToUpload) {
    const fullPath = assertInsideDir(resolvedOutDir, relPath);
    const buf = fs.readFileSync(fullPath);
    const objectKey = `${backupId}/${relPath.replace(/\\/g, '/')}`;
    const { error: upErr } = await supabase.storage.from(PRIVATE_BUCKET).upload(objectKey, buf, {
      upsert: true,
      contentType: relPath.endsWith('.json') ? 'application/json' : 'application/octet-stream',
    });
    if (upErr) {
      throw new Error(
        `Tải tệp backup "${objectKey}" lên private storage thất bại: ${upErr.message}`
      );
    }
    uploadedCount += 1;
  }

  return { bucket: PRIVATE_BUCKET, prefix: backupId, uploadedCount };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.verifyOnly) {
    const result = verifyBackupDirectory(args.verifyOnly);
    console.log(
      JSON.stringify(
        {
          status: 'verified',
          backupDir: path.resolve(args.verifyOnly),
          previousVersion: result.manifest.previousVersion || null,
          targetVersion: result.manifest.targetVersion || null,
          verifiedTables: result.verifiedTables,
          verifiedRows: result.verifiedRows,
          verifiedAuthUsers: result.verifiedAuthUsers,
          verifiedFiles: result.verifiedFiles,
          verifiedFileBytes: result.verifiedFileBytes,
          undiscoveredTables: result.manifest.undiscoveredTables || [],
          undiscoveredBuckets: result.manifest.undiscoveredBuckets || [],
        },
        null,
        2
      )
    );
    return;
  }

  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceKey) {
    console.error(
      'LỖI: Thiếu biến môi trường SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY để sao lưu dữ liệu.'
    );
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Step 1: Identify target & previous versions
  const targetVersion = resolveTargetVersion(args.targetVersion);
  let previousVersion = args.previousVersion || null;
  if (!previousVersion) {
    const { data: lastRun } = await supabase
      .from('republish_sync_runs')
      .select('target_version')
      .eq('status', 'completed')
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastRun?.target_version) {
      previousVersion = String(lastRun.target_version);
    }
  }

  // Step 2: Check DB and Storage connectivity
  const { error: dbPingErr } = await supabase.from('profiles').select('id', { head: true, count: 'exact' });
  if (dbPingErr && !isMissingRelationError(dbPingErr)) {
    throw new Error(`Không thể kết nối database Supabase: ${dbPingErr.message}`);
  }
  const { data: allBucketsRaw, error: storagePingErr } = await supabase.storage.listBuckets();
  if (storagePingErr) {
    throw new Error(`Không thể kết nối Supabase Storage: ${storagePingErr.message}`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupId = `backup-${stamp}`;
  const outDir = path.resolve(args.outDir || path.join(process.cwd(), 'backups', backupId));
  fs.mkdirSync(path.join(outDir, 'tables'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'schema'), { recursive: true });

  // Step 3: Auto-discover all tables & buckets so future additions are never missed
  const dbDiscovery = await discoverDatabaseInventory(supabase);
  const discoveredTableDefs = [];
  const undiscoveredTables = [];

  if (dbDiscovery.available) {
    for (const dt of dbDiscovery.tables) {
      if (!KNOWN_MANAGED_TABLE_NAMES.has(dt.name)) {
        undiscoveredTables.push(dt.name);
        discoveredTableDefs.push({
          name: dt.name,
          conflictKey: dt.columnNames.includes('id') ? 'id' : dt.columnNames[0] || 'id',
          orderBy: dt.columnNames.includes('created_at')
            ? 'created_at'
            : dt.columnNames.includes('updated_at')
              ? 'updated_at'
              : null,
          optionalBeforeMigration: false,
          isDiscovered: true,
        });
      }
    }
  }

  const schemaSnapshotBytes = Buffer.from(
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        discoveryAvailable: dbDiscovery.available,
        tables: dbDiscovery.tables,
      },
      null,
      2
    ),
    'utf-8'
  );
  const schemaSnapshotRel = path.posix.join('schema', 'snapshot.json');
  fs.writeFileSync(assertInsideDir(outDir, schemaSnapshotRel), schemaSnapshotBytes);

  const bucketsToBackup = [...BACKUP_BUCKETS];
  const undiscoveredBuckets = [];
  for (const b of allBucketsRaw || []) {
    if (
      b.name &&
      !KNOWN_MANAGED_BUCKETS.has(b.name) &&
      !INTERNAL_BACKUP_EXCLUDED_BUCKETS.has(b.name)
    ) {
      undiscoveredBuckets.push(b.name);
      bucketsToBackup.push(b.name);
    }
  }

  // Step 4: Export all database tables (managed + auto-discovered)
  const allTablesToExport = [
    ...BACKUP_TABLES.map((t) => ({ ...t, isDiscovered: false })),
    ...discoveredTableDefs,
  ];
  const tableManifest = [];
  for (const tableDef of allTablesToExport) {
    const { existsInDb, rows } = await fetchAllTableRows(supabase, tableDef);
    if (!existsInDb) {
      tableManifest.push({
        table: tableDef.name,
        existsInDb: false,
        policyStatus: tableDef.isDiscovered ? 'auto-discovered' : 'managed',
        conflictKey: tableDef.conflictKey,
        rowCount: 0,
        file: null,
        sha256: null,
      });
      continue;
    }

    const relFile = path.posix.join('tables', `${tableDef.name}.json`);
    const absFile = assertInsideDir(outDir, relFile);
    const jsonBytes = Buffer.from(JSON.stringify(rows, null, 2), 'utf-8');
    fs.writeFileSync(absFile, jsonBytes);

    tableManifest.push({
      table: tableDef.name,
      existsInDb: true,
      policyStatus: tableDef.isDiscovered ? 'auto-discovered' : 'managed',
      conflictKey: tableDef.conflictKey,
      rowCount: rows.length,
      file: relFile,
      sha256: sha256Buffer(jsonBytes),
    });
  }

  // Step 5: Download actual binary files from all buckets
  const storageManifest = [];
  const bucketStatus = [];
  let totalStorageBytes = 0;

  for (const bucket of bucketsToBackup) {
    const { bucketMissing, objects } = await listBucketObjectsRecursive(supabase, bucket);
    let bucketBytes = 0;
    const hasBackupPolicy = KNOWN_MANAGED_BUCKETS.has(bucket);

    if (!bucketMissing) {
      for (const objectPath of objects) {
        const { data, error } = await supabase.storage.from(bucket).download(objectPath);
        if (error || !data) {
          throw new Error(
            `Không thể tải tệp "${bucket}/${objectPath}" từ Supabase Storage: ${error?.message || 'Empty'}`
          );
        }
        const arrayBuf = await data.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        const relLocalPath = path.posix.join('storage', bucket, objectPath);
        const absLocalPath = assertInsideDir(outDir, relLocalPath);
        fs.mkdirSync(path.dirname(absLocalPath), { recursive: true });
        fs.writeFileSync(absLocalPath, buf);

        bucketBytes += buf.length;
        totalStorageBytes += buf.length;
        storageManifest.push({
          bucket,
          objectPath,
          localPath: relLocalPath,
          size: buf.length,
          sha256: sha256Buffer(buf),
        });
      }
    }

    bucketStatus.push({
      bucket,
      missing: bucketMissing,
      hasBackupPolicy,
      fileCount: bucketMissing ? 0 : objects.length,
      totalBytes: bucketBytes,
    });
  }

  // Step 6: Export safe Auth user metadata (no passwords/secrets)
  const safeAuthUsers = await fetchSafeAuthUsers(supabase);
  const authRelFile = path.posix.join('auth', 'users_safe.json');
  const authAbsFile = assertInsideDir(outDir, authRelFile);
  fs.mkdirSync(path.dirname(authAbsFile), { recursive: true });
  const authJsonBytes = Buffer.from(JSON.stringify(safeAuthUsers, null, 2), 'utf-8');
  fs.writeFileSync(authAbsFile, authJsonBytes);

  // Compute safe baseline summary counts (no PII/secrets) for post-republish comparison
  const tableRowCountByName = new Map(tableManifest.map((t) => [t.table, t.rowCount || 0]));
  const profilesFileEntry = tableManifest.find((t) => t.table === 'profiles' && t.existsInDb && t.file);
  const roleBreakdown = { admin: 0, leader: 0, member: 0 };
  if (profilesFileEntry?.file) {
    try {
      const profileRows = JSON.parse(fs.readFileSync(assertInsideDir(outDir, profilesFileEntry.file), 'utf-8'));
      if (Array.isArray(profileRows)) {
        for (const row of profileRows) {
          if (row?.role === 'admin') roleBreakdown.admin += 1;
          else if (row?.role === 'leader') roleBreakdown.leader += 1;
          else roleBreakdown.member += 1;
        }
      }
    } catch {
      // ignore if profiles JSON unavailable
    }
  }
  const signedInAuthUsers = safeAuthUsers.filter((u) => Boolean(u.last_sign_in_at)).length;
  const baselineCounts = {
    accounts: tableRowCountByName.get('profiles') || 0,
    authUsers: safeAuthUsers.length,
    signedInAuthUsers,
    roleBreakdown,
    members: tableRowCountByName.get('members') || 0,
    directMessages: tableRowCountByName.get('direct_messages') || 0,
    voiceCalls: tableRowCountByName.get('voice_calls') || 0,
    dmStreaks: tableRowCountByName.get('dm_streaks') || 0,
    announcements: tableRowCountByName.get('announcements') || 0,
    posts: tableRowCountByName.get('posts') || 0,
    postComments: tableRowCountByName.get('post_comments') || 0,
    documents: tableRowCountByName.get('documents') || 0,
    gallery: tableRowCountByName.get('gallery') || 0,
    formDrafts: tableRowCountByName.get('form_drafts') || 0,
    auditLogs: tableRowCountByName.get('audit_logs') || 0,
    storageFiles: storageManifest.length,
    totalStorageBytes,
  };

  // Step 7: Write enriched manifest
  const manifest = {
    schemaVersion: 1,
    backupId,
    previousVersion,
    targetVersion,
    createdAt: new Date().toISOString(),
    supabaseUrl,
    dbStatus: 'connected',
    storageStatus: 'connected',
    verificationStatus: 'pending',
    verifiedAt: null,
    baselineCounts,
    tables: tableManifest,
    schemaSnapshot: {
      file: schemaSnapshotRel,
      tableCount: dbDiscovery.tables.length,
      sha256: sha256Buffer(schemaSnapshotBytes),
    },
    authUsers: {
      file: authRelFile,
      rowCount: safeAuthUsers.length,
      sha256: sha256Buffer(authJsonBytes),
    },
    buckets: bucketStatus,
    totalStorageBytes,
    storageFiles: storageManifest,
    undiscoveredTables,
    undiscoveredBuckets,
  };

  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

  // Step 8: Strict verification gate immediately after writing backup
  const verified = verifyBackupDirectory(outDir);
  manifest.verificationStatus = 'verified';
  manifest.verifiedAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

  if (undiscoveredTables.length > 0 || undiscoveredBuckets.length > 0) {
    console.warn(
      `[CẢNH BÁO PHÁT HIỆN DỮ LIỆU MỚI] Đã tự động sao lưu nhưng chưa có policy chính thức: ` +
        `bảng=[${undiscoveredTables.join(', ')}], bucket=[${undiscoveredBuckets.join(', ')}].`
    );
  }

  // Step 9: Upload to private backup bucket if requested
  let privateUploadSummary = null;
  if (args.uploadPrivate) {
    privateUploadSummary = await uploadBackupToPrivateBucket(
      supabase,
      outDir,
      backupId,
      manifest
    );
  }

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        backupId,
        backupDir: outDir,
        previousVersion,
        targetVersion,
        verifiedTables: verified.verifiedTables,
        verifiedRows: verified.verifiedRows,
        verifiedAuthUsers: verified.verifiedAuthUsers,
        verifiedFiles: verified.verifiedFiles,
        totalStorageBytes: verified.verifiedFileBytes,
        undiscoveredTables,
        undiscoveredBuckets,
        privateUploadSummary,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(`SAO LƯU THẤT BẠI: ${err?.message || err}`);
  process.exit(1);
});

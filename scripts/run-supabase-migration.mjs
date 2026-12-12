import 'dotenv/config';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  assertSafeSqlMigration,
  sha256Buffer,
  verifyBackupDirectory,
} from './lib/backupUtils.mjs';

const MIGRATION_ADVISORY_LOCK_KEY = 83032026;

function parseArgs(argv) {
  const args = {
    backupDir: '',
    autoBackup: false,
    uploadPrivate: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--backup-dir' && argv[i + 1]) {
      args.backupDir = argv[++i];
    } else if (a === '--auto-backup') {
      args.autoBackup = true;
    } else if (a === '--upload-private') {
      args.uploadPrivate = true;
    } else if (a === '--dry-run') {
      args.dryRun = true;
    }
  }
  return args;
}

function sqlLiteral(val) {
  return `'${String(val).replace(/'/g, "''")}'`;
}

function runPsqlScalar(dbUrl, sql) {
  return execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql], {
    encoding: 'utf-8',
  }).trim();
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let backupDir = args.backupDir;

  if (!backupDir && args.autoBackup) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupDir = path.resolve(process.cwd(), 'backups', `pre-migrate-${stamp}`);
    const cmdArgs = ['scripts/backup-supabase.mjs', '--out-dir', backupDir];
    if (args.uploadPrivate) cmdArgs.push('--upload-private');
    console.log(`[1/4] Đang sao lưu dữ liệu trước khi migrate vào ${backupDir}...`);
    execFileSync(process.execPath, cmdArgs, { stdio: 'inherit' });
  }

  if (!backupDir) {
    console.error(
      'AN TOÀN DỮ LIỆU: Phải cung cấp --backup-dir <path> đã xác minh hoặc truyền --auto-backup trước khi chạy migration.'
    );
    process.exit(1);
  }

  console.log(`[2/4] Đang kiểm tra tính toàn vẹn bản sao lưu tại ${backupDir}...`);
  const verified = verifyBackupDirectory(backupDir);
  const manifest = verified.manifest;
  console.log(
    `Xác minh backup thành công: ${verified.verifiedTables} bảng (${verified.verifiedRows} dòng), ${verified.verifiedFiles} tệp Storage (${verified.verifiedFileBytes} bytes).`
  );

  const migrationsDir = path.resolve(process.cwd(), 'supabase_migrations');
  if (!fs.existsSync(migrationsDir)) {
    console.log('Không có thư mục supabase_migrations/. Hoàn tất.');
    return;
  }

  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  if (sqlFiles.length === 0) {
    console.log('Không có tệp .sql nào trong supabase_migrations/. Hoàn tất.');
    return;
  }

  // Static safety check on every SQL file before connecting to DB
  const migrationItems = sqlFiles.map((filename) => {
    const fullPath = path.join(migrationsDir, filename);
    const bytes = fs.readFileSync(fullPath);
    const text = bytes.toString('utf-8');
    assertSafeSqlMigration(text, filename);
    const version = filename.replace(/\.sql$/i, '');
    return {
      version,
      filename,
      fullPath,
      checksum: sha256Buffer(bytes),
    };
  });

  if (args.dryRun) {
    console.log(`[DRY-RUN] Đã kiểm tra an toàn ${migrationItems.length} migration: ${sqlFiles.join(', ')}`);
    return;
  }

  const dbUrl = process.env.SUPABASE_DB_URL?.trim();
  if (!dbUrl) {
    console.error(
      'LỖI: Thiếu biến môi trường SUPABASE_DB_URL (PostgreSQL connection string) để chạy SQL migration qua psql.'
    );
    process.exit(1);
  }

  console.log('[3/4] Khởi tạo bảng theo dõi schema_migrations & đối chiếu các phiên bản đã chạy...');
  execFileSync(
    'psql',
    [
      dbUrl,
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        applied_by TEXT NOT NULL DEFAULT 'system',
        backup_id TEXT,
        previous_version TEXT,
        target_version TEXT,
        execution_ms INTEGER NOT NULL DEFAULT 0
      );`,
    ],
    { stdio: 'inherit' }
  );

  const existingRowsRaw = runPsqlScalar(
    dbUrl,
    'SELECT COALESCE(json_agg(row_to_json(t)), \'[]\'::json)::text FROM (SELECT version, checksum FROM public.schema_migrations) t;'
  );
  const appliedMap = new Map(
    (JSON.parse(existingRowsRaw || '[]') || []).map((r) => [r.version, r.checksum])
  );

  const pendingMigrations = [];
  for (const m of migrationItems) {
    const prevChecksum = appliedMap.get(m.version);
    if (prevChecksum) {
      if (prevChecksum !== m.checksum) {
        throw new Error(
          `Migration "${m.filename}" đã từng chạy trước đó nhưng nội dung đã bị thay đổi (checksum cũ ${prevChecksum}, mới ${m.checksum}). Hãy tạo file migration mới thay vì sửa file cũ.`
        );
      }
      console.log(` -> Bỏ qua (đã chạy): ${m.filename}`);
    } else {
      pendingMigrations.push(m);
    }
  }

  if (pendingMigrations.length === 0) {
    console.log('[4/4] Toàn bộ migration đều đã được áp dụng trước đó. Không có thay đổi schema cần chạy.');
    return;
  }

  console.log(
    `[4/4] Đang lấy advisory lock và áp dụng ${pendingMigrations.length} migration mới trong phiên duy nhất...`
  );

  const countQuerySql = `
    SELECT COALESCE(json_object_agg(tbl, cnt), '{}'::json)::text
    FROM (
      SELECT t AS tbl,
        CASE
          WHEN to_regclass('public.' || t) IS NULL THEN -1
          ELSE (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM public.%I', t), false, true, '')))[1]::text::bigint
        END AS cnt
      FROM unnest(ARRAY[
        'profiles',
        'members',
        'announcements',
        'posts',
        'post_comments',
        'documents',
        'gallery',
        'direct_messages',
        'voice_calls',
        'dm_streaks',
        'form_drafts'
      ]) AS t
    ) sub;
  `;

  const preCounts = JSON.parse(runPsqlScalar(dbUrl, countQuerySql));

  // Build single psql script holding PostgreSQL advisory lock for the entire migration sequence
  const tmpScriptPath = path.join(os.tmpdir(), `to3-migrate-${Date.now()}.sql`);
  const lines = [
    '\\set ON_ERROR_STOP on',
    'DO $$',
    'BEGIN',
    `  IF NOT pg_try_advisory_lock(${MIGRATION_ADVISORY_LOCK_KEY}) THEN`,
    "    RAISE EXCEPTION 'Đang có một tiến trình migration khác đang chạy song song. Đã dừng để bảo vệ dữ liệu.';",
    '  END IF;',
    'END$$;',
  ];

  for (const m of pendingMigrations) {
    const sqlPosixPath = m.fullPath.replace(/\\/g, '/').replace(/'/g, "''");
    lines.push('BEGIN;');
    lines.push(`\\i '${sqlPosixPath}'`);
    lines.push(
      `INSERT INTO public.schema_migrations (version, filename, checksum, applied_by, backup_id, previous_version, target_version) ` +
        `VALUES (${sqlLiteral(m.version)}, ${sqlLiteral(m.filename)}, ${sqlLiteral(m.checksum)}, 'run-supabase-migration', ${sqlLiteral(manifest.backupId || '')}, ${sqlLiteral(manifest.previousVersion || '')}, ${sqlLiteral(manifest.targetVersion || '')}) ` +
        `ON CONFLICT (version) DO NOTHING;`
    );
    lines.push('COMMIT;');
  }

  lines.push(`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY});`);

  fs.writeFileSync(tmpScriptPath, lines.join('\n'), 'utf-8');
  try {
    execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', tmpScriptPath], {
      stdio: 'inherit',
    });
  } catch (err) {
    console.error(
      `\nHƯỚNG DẪN KHÔI PHỤC NẾU CẦN: Bản sao lưu toàn vẹn trước migration vẫn nằm tại "${backupDir}". ` +
        `Không tự động ghi đè DB; hãy kiểm tra lỗi SQL hoặc chạy "node scripts/restore-supabase.mjs --backup-dir ${backupDir} --confirm-restore" sau khi được Admin phê duyệt.`
    );
    throw err;
  } finally {
    if (fs.existsSync(tmpScriptPath)) {
      fs.unlinkSync(tmpScriptPath);
    }
  }

  const postCounts = JSON.parse(runPsqlScalar(dbUrl, countQuerySql));

  for (const [table, beforeCount] of Object.entries(preCounts)) {
    const pre = Number(beforeCount);
    const post = Number(postCounts[table]);
    if (pre >= 0 && post < pre) {
      throw new Error(
        `Phát hiện số bản ghi bảng "${table}" giảm sau migration (${pre} -> ${post}).`
      );
    }
  }

  console.log(
    JSON.stringify(
      {
        status: 'migrated',
        appliedCount: pendingMigrations.length,
        appliedFiles: pendingMigrations.map((m) => m.filename),
        preCounts,
        postCounts,
      },
      null,
      2
    )
  );
}

try {
  main();
} catch (err) {
  console.error(`MIGRATION BỊ HỦY BỎ AN TOÀN: ${err?.message || err}`);
  process.exit(1);
}

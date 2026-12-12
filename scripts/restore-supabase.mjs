import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import {
  BACKUP_TABLES,
  assertInsideDir,
  filterRowsPreservingNewer,
  verifyBackupDirectory,
} from './lib/backupUtils.mjs';

function parseArgs(argv) {
  const args = {
    backupDir: '',
    confirmRestore: false,
    skipStorage: false,
    overwriteNewer: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--backup-dir' && argv[i + 1]) {
      args.backupDir = argv[++i];
    } else if (a === '--confirm-restore') {
      args.confirmRestore = true;
    } else if (a === '--skip-storage') {
      args.skipStorage = true;
    } else if (a === '--overwrite-newer') {
      args.overwriteNewer = true;
    }
  }
  return args;
}

async function fetchLiveTimestampsForTable(supabase, tableDef, backupRows) {
  const keyCols = String(tableDef.conflictKey || 'id')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const selectCols = Array.from(
    new Set([...keyCols, 'updated_at', 'created_at', 'joined_at', 'captured_at'])
  );

  const liveRows = [];
  if (keyCols.length === 1) {
    const col = keyCols[0];
    const ids = backupRows.map((r) => r?.[col]).filter(Boolean);
    for (let i = 0; i < ids.length; i += 200) {
      const idSlice = ids.slice(i, i + 200);
      const { data, error } = await supabase
        .from(tableDef.name)
        .select(selectCols.join(','))
        .in(col, idSlice);
      if (!error && Array.isArray(data)) {
        liveRows.push(...data);
      } else if (error) {
        const fallbackCols = tableDef.orderBy ? [col, tableDef.orderBy] : [col];
        const { data: fallbackData } = await supabase
          .from(tableDef.name)
          .select(fallbackCols.join(','))
          .in(col, idSlice);
        if (Array.isArray(fallbackData)) liveRows.push(...fallbackData);
      }
    }
  } else {
    const { data, error } = await supabase
      .from(tableDef.name)
      .select(selectCols.join(','));
    if (!error && Array.isArray(data)) {
      liveRows.push(...data);
    } else if (error) {
      const fallbackCols = tableDef.orderBy ? [...keyCols, tableDef.orderBy] : [...keyCols];
      const { data: fallbackData } = await supabase
        .from(tableDef.name)
        .select(fallbackCols.join(','));
      if (Array.isArray(fallbackData)) liveRows.push(...fallbackData);
    }
  }
  return liveRows;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.backupDir) {
    console.error(
      'Cách dùng: node scripts/restore-supabase.mjs --backup-dir <path> --confirm-restore [--overwrite-newer]'
    );
    process.exit(1);
  }
  if (!args.confirmRestore) {
    console.error(
      'AN TOÀN DỮ LIỆU: Vui lòng truyền thêm cờ --confirm-restore để xác nhận khôi phục dữ liệu từ bản sao lưu.'
    );
    process.exit(1);
  }

  const verified = verifyBackupDirectory(args.backupDir);
  const manifest = verified.manifest;

  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !serviceKey) {
    console.error('LỖI: Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY.');
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const restoredSummary = [];
  const tableEntryMap = new Map(manifest.tables.map((t) => [t.table, t]));
  const orderedDefs = [
    ...BACKUP_TABLES,
    ...manifest.tables
      .filter((t) => !BACKUP_TABLES.some((k) => k.name === t.table))
      .map((t) => ({
        name: t.table,
        conflictKey: t.conflictKey || 'id',
        orderBy: null,
        optionalBeforeMigration: false,
      })),
  ];

  for (const tableDef of orderedDefs) {
    const entry = tableEntryMap.get(tableDef.name);
    if (!entry || !entry.existsInDb || !entry.file) {
      continue;
    }

    const filePath = assertInsideDir(args.backupDir, entry.file);
    const rows = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (rows.length === 0) {
      restoredSummary.push({ table: tableDef.name, restoredRows: 0, skippedNewerRows: 0 });
      continue;
    }

    const liveRows = args.overwriteNewer
      ? []
      : await fetchLiveTimestampsForTable(supabase, tableDef, rows);

    const { rowsToUpsert, skippedNewerRows } = filterRowsPreservingNewer(rows, liveRows, {
      conflictKey: tableDef.conflictKey,
      overwriteNewer: args.overwriteNewer,
    });

    const CHUNK_SIZE = 200;
    for (let i = 0; i < rowsToUpsert.length; i += CHUNK_SIZE) {
      const chunk = rowsToUpsert.slice(i, i + CHUNK_SIZE);
      const { error } = await supabase
        .from(tableDef.name)
        .upsert(chunk, { onConflict: tableDef.conflictKey });
      if (error) {
        throw new Error(`Khôi phục bảng "${tableDef.name}" thất bại: ${error.message}`);
      }
    }
    restoredSummary.push({
      table: tableDef.name,
      restoredRows: rowsToUpsert.length,
      skippedNewerRows,
    });
  }

  let restoredFiles = 0;
  if (!args.skipStorage && Array.isArray(manifest.storageFiles)) {
    for (const item of manifest.storageFiles) {
      const absPath = assertInsideDir(args.backupDir, item.localPath);
      const buf = fs.readFileSync(absPath);
      const { error } = await supabase.storage
        .from(item.bucket)
        .upload(item.objectPath, buf, { upsert: true });
      if (error) {
        throw new Error(
          `Khôi phục tệp "${item.bucket}/${item.objectPath}" thất bại: ${error.message}`
        );
      }
      restoredFiles += 1;
    }
  }

  console.log(
    JSON.stringify(
      {
        status: 'restored',
        backupDir: args.backupDir,
        overwriteNewer: args.overwriteNewer,
        restoredTables: restoredSummary,
        restoredFiles,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(`KHÔI PHỤC THẤT BẠI: ${err?.message || err}`);
  process.exit(1);
});

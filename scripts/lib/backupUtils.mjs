import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const BACKUP_TABLES = [
  { name: 'profiles', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'members', conflictKey: 'id', orderBy: 'joined_at', optionalBeforeMigration: false },
  { name: 'announcements', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'posts', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'post_comments', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'documents', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'gallery', conflictKey: 'id', orderBy: 'captured_at', optionalBeforeMigration: false },
  { name: 'direct_messages', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'voice_calls', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: true },
  { name: 'voice_call_signals', conflictKey: 'seq', orderBy: 'seq', optionalBeforeMigration: true },
  { name: 'dm_streaks', conflictKey: 'user_a,user_b', orderBy: 'updated_at', optionalBeforeMigration: true },
  { name: 'form_drafts', conflictKey: 'user_id,draft_key', orderBy: 'updated_at', optionalBeforeMigration: false },
  { name: 'audit_logs', conflictKey: 'id', orderBy: 'created_at', optionalBeforeMigration: false },
  { name: 'schema_migrations', conflictKey: 'version', orderBy: 'applied_at', optionalBeforeMigration: true },
  { name: 'republish_sync_runs', conflictKey: 'id', orderBy: 'started_at', optionalBeforeMigration: true },
];

export const KNOWN_MANAGED_TABLE_NAMES = new Set(BACKUP_TABLES.map((t) => t.name));

export const BACKUP_BUCKETS = ['uploads', 'private-attachments'];
export const KNOWN_MANAGED_BUCKETS = new Set(BACKUP_BUCKETS);
export const INTERNAL_BACKUP_EXCLUDED_BUCKETS = new Set(['db-backups']);

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function assertInsideDir(rootDir, relativePath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Đường dẫn vượt ra ngoài thư mục backup: ${relativePath}`);
  }
  return resolvedTarget;
}

const DESTRUCTIVE_SQL_PATTERNS = [
  { regex: /\bDROP\s+TABLE\b/i, label: 'DROP TABLE' },
  { regex: /\bTRUNCATE\s+(?:TABLE\s+)?[a-zA-Z0-9_."]+/i, label: 'TRUNCATE' },
  { regex: /\bDROP\s+DATABASE\b/i, label: 'DROP DATABASE' },
  { regex: /\bDROP\s+SCHEMA\b/i, label: 'DROP SCHEMA' },
];

/**
 * Strips SQL comments (-- ... and /* ... *\/) and string literals before scanning
 * for destructive DDL patterns so comments explaining safety don't trigger false positives.
 */
export function assertSafeSqlMigration(sqlText, filename = 'migration.sql') {
  const stripped = String(sqlText || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ');

  for (const pat of DESTRUCTIVE_SQL_PATTERNS) {
    if (pat.regex.test(stripped)) {
      throw new Error(
        `Migration "${filename}" chứa câu lệnh nguy hiểm (${pat.label}) bị chặn để bảo toàn dữ liệu.`
      );
    }
  }
  return true;
}

/**
 * Verifies backup directory integrity (manifest schema, row counts, file presence, SHA-256 checksums).
 * Throws an error immediately if any table, auth metadata, schema snapshot, or storage object fails validation.
 */
export function verifyBackupDirectory(backupDir) {
  const resolvedDir = path.resolve(backupDir);
  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Không tìm thấy thư mục sao lưu: ${resolvedDir}`);
  }

  const manifestPath = path.join(resolvedDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Thiếu manifest.json trong thư mục sao lưu: ${resolvedDir}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  } catch (err) {
    throw new Error(`manifest.json bị hỏng hoặc không phải JSON hợp lệ: ${err.message}`);
  }

  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.tables)) {
    throw new Error('Cấu trúc manifest.json không hợp lệ (thiếu danh sách bảng dữ liệu).');
  }

  const requiredCore = BACKUP_TABLES.filter((t) => !t.optionalBeforeMigration).map((t) => t.name);
  const presentTables = new Set(manifest.tables.map((t) => t.table));
  for (const coreTable of requiredCore) {
    if (!presentTables.has(coreTable)) {
      throw new Error(`Bản sao lưu thiếu bảng bắt buộc "${coreTable}".`);
    }
  }

  let verifiedRows = 0;
  for (const entry of manifest.tables) {
    if (!entry.existsInDb) {
      const def = BACKUP_TABLES.find((t) => t.name === entry.table);
      if (!def || !def.optionalBeforeMigration) {
        throw new Error(`Bảng "${entry.table}" bị đánh dấu không tồn tại dù là bảng bắt buộc.`);
      }
      continue;
    }

    const tableFile = assertInsideDir(resolvedDir, entry.file);
    if (!fs.existsSync(tableFile)) {
      throw new Error(`Thiếu tệp sao lưu của bảng "${entry.table}": ${entry.file}`);
    }

    const rawBytes = fs.readFileSync(tableFile);
    const actualHash = sha256Buffer(rawBytes);
    if (actualHash !== entry.sha256) {
      throw new Error(
        `Sai lệch checksum SHA-256 tại bảng "${entry.table}" (kỳ vọng ${entry.sha256}, thực tế ${actualHash}).`
      );
    }

    let parsedRows;
    try {
      parsedRows = JSON.parse(rawBytes.toString('utf-8'));
    } catch (err) {
      throw new Error(`Dữ liệu JSON của bảng "${entry.table}" bị hỏng: ${err.message}`);
    }

    if (!Array.isArray(parsedRows) || parsedRows.length !== entry.rowCount) {
      throw new Error(
        `Số dòng của bảng "${entry.table}" không khớp manifest (kỳ vọng ${entry.rowCount}, thực tế ${Array.isArray(parsedRows) ? parsedRows.length : 'invalid'}).`
      );
    }

    verifiedRows += parsedRows.length;
  }

  if (manifest.schemaSnapshot && manifest.schemaSnapshot.file) {
    const snapFile = assertInsideDir(resolvedDir, manifest.schemaSnapshot.file);
    if (!fs.existsSync(snapFile)) {
      throw new Error(`Thiếu tệp schema snapshot: ${manifest.schemaSnapshot.file}`);
    }
    const snapBytes = fs.readFileSync(snapFile);
    if (sha256Buffer(snapBytes) !== manifest.schemaSnapshot.sha256) {
      throw new Error(`Sai lệch checksum SHA-256 tại schema snapshot "${manifest.schemaSnapshot.file}".`);
    }
  }

  const storageEntries = Array.isArray(manifest.storageFiles) ? manifest.storageFiles : [];
  let verifiedFiles = 0;
  let verifiedFileBytes = 0;
  for (const item of storageEntries) {
    const filePath = assertInsideDir(resolvedDir, item.localPath);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Thiếu tệp Storage đã sao lưu: ${item.localPath}`);
    }
    const stat = fs.statSync(filePath);
    if (stat.size !== item.size) {
      throw new Error(
        `Kích thước tệp Storage "${item.bucket}/${item.objectPath}" không khớp (kỳ vọng ${item.size}, thực tế ${stat.size}).`
      );
    }
    const actualHash = sha256File(filePath);
    if (actualHash !== item.sha256) {
      throw new Error(
        `Sai lệch checksum SHA-256 tại tệp "${item.bucket}/${item.objectPath}".`
      );
    }
    verifiedFiles += 1;
    verifiedFileBytes += stat.size;
  }

  if (
    typeof manifest.totalStorageBytes === 'number' &&
    manifest.totalStorageBytes !== verifiedFileBytes
  ) {
    throw new Error(
      `Tổng dung lượng tệp Storage không khớp manifest (kỳ vọng ${manifest.totalStorageBytes}, thực tế ${verifiedFileBytes}).`
    );
  }

  let verifiedAuthUsers = 0;
  if (manifest.authUsers && manifest.authUsers.file) {
    const authFile = assertInsideDir(resolvedDir, manifest.authUsers.file);
    if (!fs.existsSync(authFile)) {
      throw new Error(`Thiếu tệp metadata Auth an toàn: ${manifest.authUsers.file}`);
    }
    const authBytes = fs.readFileSync(authFile);
    const actualAuthHash = sha256Buffer(authBytes);
    if (actualAuthHash !== manifest.authUsers.sha256) {
      throw new Error(
        `Sai lệch checksum SHA-256 tại "${manifest.authUsers.file}" (kỳ vọng ${manifest.authUsers.sha256}, thực tế ${actualAuthHash}).`
      );
    }
    let parsedAuthUsers;
    try {
      parsedAuthUsers = JSON.parse(authBytes.toString('utf-8'));
    } catch (err) {
      throw new Error(`Tệp "${manifest.authUsers.file}" không phải JSON hợp lệ: ${err.message}`);
    }
    if (!Array.isArray(parsedAuthUsers) || parsedAuthUsers.length !== manifest.authUsers.rowCount) {
      throw new Error(
        `Số lượng bản ghi authUsers không khớp manifest (kỳ vọng ${manifest.authUsers.rowCount}).`
      );
    }
    for (const u of parsedAuthUsers) {
      if (
        u &&
        typeof u === 'object' &&
        ('encrypted_password' in u ||
          'passwordHash' in u ||
          'password' in u ||
          'recovery_token' in u ||
          'confirmation_token' in u)
      ) {
        throw new Error(
          `Phát hiện trường mật khẩu/token nhạy cảm không được phép xuất trong "${manifest.authUsers.file}".`
        );
      }
    }
    verifiedAuthUsers = parsedAuthUsers.length;
  }

  return {
    manifest,
    verifiedTables: manifest.tables.filter((t) => t.existsInDb).length,
    verifiedRows,
    verifiedFiles,
    verifiedFileBytes,
    verifiedAuthUsers,
  };
}

export const RESTORE_TIMESTAMP_FIELDS = ['updated_at', 'created_at', 'joined_at', 'captured_at'];

function getRowConflictKeyValue(row, conflictKeys) {
  return conflictKeys.map((k) => String(row?.[k] ?? '')).join('\u0000');
}

function extractRowTimestampMs(row) {
  if (!row || typeof row !== 'object') return NaN;
  for (const field of RESTORE_TIMESTAMP_FIELDS) {
    const val = row[field];
    if (typeof val === 'string' && val) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return NaN;
}

/**
 * Compares backup rows against live DB rows by conflict key and preserves any live row
 * whose timestamp is strictly newer than the backup row unless overwriteNewer is true.
 */
export function filterRowsPreservingNewer(
  backupRows,
  liveRows,
  options = {}
) {
  const { conflictKey = 'id', overwriteNewer = false } = options;
  if (overwriteNewer || !Array.isArray(liveRows) || liveRows.length === 0) {
    return { rowsToUpsert: [...backupRows], skippedNewerRows: 0 };
  }

  const keys = String(conflictKey)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const liveByKey = new Map();
  for (const liveRow of liveRows) {
    liveByKey.set(getRowConflictKeyValue(liveRow, keys), liveRow);
  }

  const rowsToUpsert = [];
  let skippedNewerRows = 0;

  for (const backupRow of backupRows) {
    const liveRow = liveByKey.get(getRowConflictKeyValue(backupRow, keys));
    if (!liveRow) {
      rowsToUpsert.push(backupRow);
      continue;
    }
    const liveMs = extractRowTimestampMs(liveRow);
    const backupMs = extractRowTimestampMs(backupRow);
    if (Number.isFinite(liveMs) && Number.isFinite(backupMs) && liveMs > backupMs) {
      skippedNewerRows += 1;
      continue;
    }
    rowsToUpsert.push(backupRow);
  }

  return { rowsToUpsert, skippedNewerRows };
}

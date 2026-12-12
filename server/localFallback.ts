import type {
  AdminSyncErrorRecord,
  AuditLogEntry,
  AuthUser,
  PublicStats,
  RepublishSyncRun,
  RepublishSyncStatus,
} from '../src/types.ts';
import type { StoreSchema, StoredUser } from './store.ts';

export interface LocalSyncStateFile {
  lastBuildId?: string;
  lastVersion?: string;
  lastBackupId?: string | null;
  lastBackupAt?: string | null;
  currentStatus?: RepublishSyncStatus;
  republishHistory: RepublishSyncRun[];
  syncErrors: AdminSyncErrorRecord[];
}

export interface LocalMigrationSummary {
  profiles: number;
  members: number;
  announcements: number;
  posts: number;
  comments: number;
  documents: number;
  gallery: number;
  messages: number;
  files: number;
  migratedMembers: number;
  migratedAnnouncements: number;
  migratedDocuments: number;
  migratedGallery: number;
  note: string;
}

export interface LocalFallbackBackend {
  getSessionSecret(): string;
  hashPassword(password: string): string;
  verifyPassword(password: string, storedHash: string): boolean;
  verifyConstantTime(a: string, b: string): boolean;
  getState(): StoreSchema;
  mutate<T>(mutator: (draft: StoreSchema) => T): Promise<T>;
  getStats(): PublicStats;
  appendAuditLog(
    draft: StoreSchema,
    entry: Omit<AuditLogEntry, 'id' | 'createdAt'>
  ): AuditLogEntry;
  ensureAdminRecord(draft: StoreSchema, adminName: string): StoredUser;
  hasLocalStoreFile(): boolean;
  hasUploadFile(fileName: string): boolean;
  saveUploadFile(fileName: string, bytes: Uint8Array): Promise<void>;
  readUploadFile(fileName: string): Promise<{ bytes: Uint8Array; mimeType: string; downloadName?: string } | null>;
  listUploadFiles(): { count: number; totalBytes: number };
  readLocalSyncState(): LocalSyncStateFile;
  writeLocalSyncState(next: LocalSyncStateFile): void;
  createAndVerifyLocalBackupSnapshot(
    previousVersion: string | null,
    targetVersion: string
  ): {
    backupId: string;
    createdAt: string;
    tablesBackedUp: number;
    totalRows: number;
    filesBackedUp: number;
    totalFileBytes: number;
  };
  getNodeBuildMeta(): { pkgVersion: string; distSig: string; apiSig: string };
  migrateLocalToSupabase(
    actor?: AuthUser,
    options?: { skipSampleMembers?: boolean }
  ): Promise<LocalMigrationSummary>;
}

let registeredBackend: LocalFallbackBackend | null = null;

export function registerLocalFallbackBackend(backend: LocalFallbackBackend | null): void {
  registeredBackend = backend;
}

export function getLocalFallbackBackend(): LocalFallbackBackend | null {
  return registeredBackend;
}

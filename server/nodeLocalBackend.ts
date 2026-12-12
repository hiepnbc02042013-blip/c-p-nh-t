import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AuthUser,
  PublicStats,
} from '../src/types.ts';
import { appendSupabaseAuditLog } from './dataModules.ts';
import {
  registerLocalFallbackBackend,
  type LocalFallbackBackend,
  type LocalMigrationSummary,
  type LocalSyncStateFile,
} from './localFallback.ts';
import { DATA_DIR, store, UPLOAD_DIR, type StoreSchema, type StoredUser } from './store.ts';
import { getSupabaseAdmin, isServerlessRuntime, toSupabaseAuthEmail } from './supabase.ts';

const MAX_HISTORY_ITEMS = 40;
const SIGNED_URL_TTL_SECONDS = 60 * 60 * 24 * 7;

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function resolveNodeSessionSecret(): string {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) return envSecret;

  if (!isServerlessRuntime()) {
    const secretFilePath = path.join(DATA_DIR, '.session-secret');
    try {
      if (fs.existsSync(secretFilePath)) {
        const stored = fs.readFileSync(secretFilePath, 'utf-8').trim();
        if (stored.length >= 32) return stored;
      }
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const generated = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(secretFilePath, generated, { encoding: 'utf-8', mode: 0o600 });
      return generated;
    } catch {
      // Fallback cleanly to process-local secret if filesystem write fails
    }
  }
  return crypto.randomBytes(32).toString('hex');
}

const NODE_SESSION_SECRET = resolveNodeSessionSecret();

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

function getLocalSyncStatePath(): string {
  return path.join(DATA_DIR, 'republish-sync-state.json');
}

function listLocalUploadFileDetails(): {
  count: number;
  totalBytes: number;
  files: Array<{ name: string; size: number; fullPath: string }>;
} {
  if (isServerlessRuntime() || !fs.existsSync(UPLOAD_DIR)) {
    return { count: 0, totalBytes: 0, files: [] };
  }
  const files: Array<{ name: string; size: number; fullPath: string }> = [];
  let totalBytes = 0;
  for (const name of fs.readdirSync(UPLOAD_DIR)) {
    const fullPath = path.resolve(UPLOAD_DIR, name);
    if (!fullPath.startsWith(UPLOAD_DIR + path.sep)) continue;
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        files.push({ name, size: stat.size, fullPath });
        totalBytes += stat.size;
      }
    } catch {
      // skip unreadable file
    }
  }
  return { count: files.length, totalBytes, files };
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function migrateNodeLocalStoreToSupabase(
  actor?: AuthUser,
  options?: { skipSampleMembers?: boolean }
): Promise<LocalMigrationSummary> {
  const admin = getSupabaseAdmin();
  const localState = store.getState();

  let profiles = 0;
  let members = 0;
  let announcements = 0;
  let posts = 0;
  let comments = 0;
  let documents = 0;
  let gallery = 0;
  let messages = 0;
  let files = 0;

  const localFileCache = new Map<string, { url: string; storagePath: string }>();
  const migrateLocalUpload = async (
    localUrlOrName: string | undefined,
    scope: 'portal' | 'dm' = 'portal'
  ): Promise<{ url?: string; storagePath?: string }> => {
    if (!localUrlOrName) return {};
    if (!localUrlOrName.startsWith('/api/uploads/') && localUrlOrName.includes('/')) {
      return { url: localUrlOrName };
    }
    const base = path.basename(localUrlOrName.replace(/^\/api\/uploads\//, ''));
    if (!base) return {};
    const cacheKey = `${scope}:${base}`;
    if (localFileCache.has(cacheKey)) {
      return localFileCache.get(cacheKey)!;
    }
    const resolved = path.resolve(UPLOAD_DIR, base);
    if (!resolved.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(resolved)) {
      return localUrlOrName.startsWith('/api/uploads/') ? {} : { url: localUrlOrName };
    }
    try {
      const buffer = fs.readFileSync(resolved);
      const bucket = scope === 'dm' ? 'private-attachments' : 'uploads';
      const objectPath = `migrated/${base}`;
      const ext = path.extname(base).toLowerCase();
      const { error: upErr } = await admin.storage.from(bucket).upload(objectPath, buffer, {
        contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
        upsert: true,
      });
      if (!upErr) {
        files++;
        const storagePath = `${bucket}:${objectPath}`;
        if (bucket === 'uploads') {
          const { data } = admin.storage.from('uploads').getPublicUrl(objectPath);
          const result = { url: data?.publicUrl, storagePath };
          localFileCache.set(cacheKey, { url: result.url || '', storagePath });
          return result;
        }
        const { data } = await admin.storage
          .from(bucket)
          .createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
        const result = { url: data?.signedUrl || '', storagePath };
        localFileCache.set(cacheKey, result);
        return result;
      }
    } catch {
      // Skip failed file upload without aborting rest of migration
    }
    return {};
  };

  // 1. Reconcile local users -> Supabase profiles + Auth (never overwrites existing users)
  const { data: existingProfiles } = await admin
    .from('profiles')
    .select('id, username, email, name')
    .returns<Array<{ id: string; username: string; email: string; name: string }>>();
  const existingByUsername = new Map<string, string>();
  const existingByEmail = new Map<string, string>();
  for (const p of existingProfiles || []) {
    if (p.username) existingByUsername.set(p.username.toLowerCase(), p.id);
    if (p.email) existingByEmail.set(p.email.toLowerCase(), p.id);
  }

  const userIdMap = new Map<string, string>();
  for (const u of localState.users) {
    const rawIdent = (u.username || u.email || u.name).trim();
    if (!rawIdent) continue;
    const { authEmail, username } = toSupabaseAuthEmail(rawIdent);
    const matchedId =
      existingByUsername.get(username.toLowerCase()) ||
      (u.email ? existingByEmail.get(u.email.toLowerCase()) : undefined) ||
      existingByEmail.get(authEmail.toLowerCase());
    if (matchedId) {
      userIdMap.set(u.id, matchedId);
      continue;
    }

    const tempPassword = `${crypto.randomBytes(18).toString('base64url')}Aa1!`;
    const { data: authCreated, error: authErr } = await admin.auth.admin.createUser({
      email: authEmail,
      password: tempPassword,
      email_confirm: true,
      user_metadata: { name: u.name, username, migratedFromLocal: true },
    });
    if (authErr || !authCreated?.user) continue;

    const supaUserId = authCreated.user.id;
    const linkedMember = localState.members.find((m) => m.id === u.memberId || m.userId === u.id);
    const avatarMigrated = await migrateLocalUpload(u.avatarUrl || linkedMember?.avatarUrl, 'portal');

    const { error: profErr } = await admin.from('profiles').upsert({
      id: supaUserId,
      username,
      email: authEmail,
      name: u.name,
      role: u.role,
      locked: Boolean(u.locked),
      role_title: linkedMember?.role || 'Thành viên Tổ 3',
      student_code: linkedMember?.studentCode || `8C-MIG-${supaUserId.slice(0, 5).toUpperCase()}`,
      subjects: linkedMember?.subjects || ['Toán học', 'Ngữ văn'],
      bio: linkedMember?.bio || 'Thành viên Tổ 3 lớp 8C.',
      motto: linkedMember?.motto || 'Đoàn kết – Chủ động – Sáng tạo cùng Tổ 3.',
      achievements: linkedMember?.achievements || ['Thành viên Tổ 3'],
      accent_color: linkedMember?.accentColor || (u.role === 'leader' ? 'violet' : 'blue'),
      avatar_url: avatarMigrated.url || null,
      preferences: u.preferences || {},
      is_leader: u.role === 'leader',
      created_at: u.createdAt,
    });
    if (!profErr) {
      profiles++;
      userIdMap.set(u.id, supaUserId);
      existingByUsername.set(username.toLowerCase(), supaUserId);
      existingByEmail.set(authEmail.toLowerCase(), supaUserId);
    } else {
      await admin.auth.admin.deleteUser(supaUserId).catch(() => {});
    }
  }

  // 2. Migrate members by student_code (preserve existing)
  const { data: existingMembers } = await admin
    .from('members')
    .select('student_code')
    .returns<Array<{ student_code: string }>>();
  const existingCodes = new Set((existingMembers || []).map((m) => m.student_code));

  for (const m of localState.members) {
    if (options?.skipSampleMembers && !m.userId) {
      continue;
    }
    if (!existingCodes.has(m.studentCode)) {
      const avatarMigrated = await migrateLocalUpload(m.avatarUrl, 'portal');
      const mappedUserId = m.userId ? userIdMap.get(m.userId) || null : null;
      const { error } = await admin.from('members').insert({
        user_id: mappedUserId,
        name: m.name,
        role: m.role,
        system_role: m.systemRole,
        student_code: m.studentCode,
        subjects: m.subjects,
        bio: m.bio,
        motto: m.motto,
        achievements: m.achievements,
        accent_color: m.accentColor,
        avatar_url: avatarMigrated.url || null,
        is_leader: Boolean(m.isLeader),
        joined_at: m.joinedAt,
      });
      if (!error) {
        members++;
        existingCodes.add(m.studentCode);
      }
    }
  }

  // 3. Migrate announcements
  const { data: existingAnns } = await admin
    .from('announcements')
    .select('title, created_at')
    .returns<Array<{ title: string; created_at: string }>>();
  const annKeys = new Set((existingAnns || []).map((a) => `${a.title}|${a.created_at}`));

  for (const a of localState.announcements) {
    const key = `${a.title}|${a.createdAt}`;
    if (!annKeys.has(key)) {
      const { error } = await admin.from('announcements').insert({
        title: a.title,
        content: a.content,
        category: a.category,
        is_pinned: a.isPinned,
        is_important: Boolean(a.isImportant),
        author_id: userIdMap.get(a.authorId) || null,
        author_name: a.authorName,
        author_role: a.authorSystemRole,
        created_at: a.createdAt,
        updated_at: a.updatedAt || a.createdAt,
      });
      if (!error) announcements++;
    }
  }

  // 4. Migrate posts & comments/replies
  const { data: existingPosts } = await admin
    .from('posts')
    .select('id, author_name, created_at, content')
    .returns<Array<{ id: string; author_name: string; created_at: string; content: string }>>();
  const postKeyMap = new Map(
    (existingPosts || []).map((p) => [`${p.author_name}|${p.created_at}|${p.content.slice(0, 60)}`, p.id])
  );

  for (const p of localState.posts) {
    const mappedAuthor = userIdMap.get(p.authorId);
    if (!mappedAuthor) continue;
    const pKey = `${p.authorName}|${p.createdAt}|${p.content.slice(0, 60)}`;
    let targetPostId = postKeyMap.get(pKey);
    if (!targetPostId) {
      const imgMigrated = await migrateLocalUpload(p.imageUrl, 'portal');
      const { data: insertedPost, error } = await admin
        .from('posts')
        .insert({
          author_id: mappedAuthor,
          author_name: p.authorName,
          author_role: p.authorRole,
          author_system_role: p.authorSystemRole,
          content: p.content,
          image_url: imgMigrated.url || null,
          image_caption: p.imageCaption || null,
          status: p.status,
          reactions: p.reactions,
          created_at: p.createdAt,
        })
        .select('id')
        .single<{ id: string }>();
      if (!error && insertedPost) {
        targetPostId = insertedPost.id;
        posts++;
        postKeyMap.set(pKey, targetPostId);
      }
    }

    if (targetPostId && Array.isArray(p.comments) && p.comments.length > 0) {
      const { data: existingComments } = await admin
        .from('post_comments')
        .select('id, author_name, created_at, content')
        .eq('post_id', targetPostId)
        .returns<Array<{ id: string; author_name: string; created_at: string; content: string }>>();
      const existingCommentKeys = new Map(
        (existingComments || []).map((c) => [
          `${c.author_name}|${c.created_at}|${c.content.slice(0, 40)}`,
          c.id,
        ])
      );

      for (const c of p.comments) {
        const commentAuthorId = userIdMap.get(c.authorId);
        if (!commentAuthorId) continue;
        const cKey = `${c.authorName}|${c.createdAt}|${c.content.slice(0, 40)}`;
        let parentCommentId = existingCommentKeys.get(cKey);
        if (!parentCommentId) {
          const { data: insertedC, error: cErr } = await admin
            .from('post_comments')
            .insert({
              post_id: targetPostId,
              parent_comment_id: null,
              author_id: commentAuthorId,
              author_name: c.authorName,
              author_role: c.authorRole,
              author_system_role: c.authorSystemRole,
              content: c.content,
              created_at: c.createdAt,
            })
            .select('id')
            .single<{ id: string }>();
          if (!cErr && insertedC) {
            parentCommentId = insertedC.id;
            comments++;
            existingCommentKeys.set(cKey, parentCommentId);
          }
        }
        if (parentCommentId && Array.isArray(c.replies)) {
          for (const r of c.replies) {
            const replyAuthorId = userIdMap.get(r.authorId);
            if (!replyAuthorId) continue;
            const rKey = `${r.authorName}|${r.createdAt}|${r.content.slice(0, 40)}`;
            if (!existingCommentKeys.has(rKey)) {
              const { error: rErr } = await admin.from('post_comments').insert({
                post_id: targetPostId,
                parent_comment_id: parentCommentId,
                author_id: replyAuthorId,
                author_name: r.authorName,
                author_role: r.authorRole,
                author_system_role: r.authorSystemRole,
                content: r.content,
                created_at: r.createdAt,
              });
              if (!rErr) {
                comments++;
                existingCommentKeys.set(rKey, 'inserted');
              }
            }
          }
        }
      }
    }
  }

  // 5. Migrate documents
  const { data: existingDocs } = await admin
    .from('documents')
    .select('title, file_name')
    .returns<Array<{ title: string; file_name: string }>>();
  const docKeys = new Set((existingDocs || []).map((d) => `${d.title}|${d.file_name}`));

  for (const d of localState.documents) {
    const key = `${d.title}|${d.fileName}`;
    if (!docKeys.has(key)) {
      const uploadedRef = d.uploadedFilePath
        ? (await migrateLocalUpload(d.uploadedFilePath, 'portal')).storagePath || d.uploadedFilePath
        : null;
      const { error } = await admin.from('documents').insert({
        title: d.title,
        description: d.description,
        subject: d.subject,
        format: d.format,
        file_name: d.fileName,
        file_size: d.fileSize,
        uploaded_file_path: uploadedRef,
        preview_content: d.previewContent,
        author_id: userIdMap.get(d.authorId) || null,
        author_name: d.authorName,
        author_system_role: d.authorSystemRole,
        downloads: d.downloads,
        created_at: d.createdAt,
      });
      if (!error) documents++;
    }
  }

  // 6. Migrate gallery
  const { data: existingGallery } = await admin
    .from('gallery')
    .select('title, captured_at')
    .returns<Array<{ title: string; captured_at: string }>>();
  const galKeys = new Set((existingGallery || []).map((g) => `${g.title}|${g.captured_at}`));

  for (const g of localState.gallery) {
    const key = `${g.title}|${g.capturedAt}`;
    if (!galKeys.has(key)) {
      const migratedImg = await migrateLocalUpload(g.imageUrl, 'portal');
      const { error } = await admin.from('gallery').insert({
        title: g.title,
        description: g.description,
        event_tag: g.eventTag,
        image_url: migratedImg.url || g.imageUrl,
        photographer: g.photographer,
        author_id: null,
        captured_at: g.capturedAt,
      });
      if (!error) gallery++;
    }
  }

  // 7. Migrate 1-1 Direct Messages
  const { data: existingDms } = await admin
    .from('direct_messages')
    .select('sender_id, receiver_id, created_at, content')
    .returns<Array<{ sender_id: string; receiver_id: string; created_at: string; content: string }>>();
  const dmKeys = new Set(
    (existingDms || []).map(
      (m) => `${m.sender_id}|${m.receiver_id}|${m.created_at}|${m.content.slice(0, 40)}`
    )
  );

  for (const m of localState.directMessages) {
    const senderId = userIdMap.get(m.senderId);
    const receiverId = userIdMap.get(m.receiverId);
    if (!senderId || !receiverId) continue;
    const key = `${senderId}|${receiverId}|${m.createdAt}|${m.content.slice(0, 40)}`;
    if (!dmKeys.has(key)) {
      let nextAttachment = m.attachment;
      if (nextAttachment && nextAttachment.kind !== 'pinterest_gif') {
        const uploadedMain = await migrateLocalUpload(nextAttachment.url, 'dm');
        const uploadedPoster = nextAttachment.posterUrl
          ? await migrateLocalUpload(nextAttachment.posterUrl, 'dm')
          : {};
        nextAttachment = {
          ...nextAttachment,
          url: uploadedMain.url || nextAttachment.url,
          ...(uploadedMain.storagePath ? { storagePath: uploadedMain.storagePath } : {}),
          ...(uploadedPoster.url ? { posterUrl: uploadedPoster.url } : {}),
          ...(uploadedPoster.storagePath
            ? { posterStoragePath: uploadedPoster.storagePath }
            : {}),
        };
      }
      const { error } = await admin.from('direct_messages').insert({
        sender_id: senderId,
        sender_name: m.senderName,
        sender_system_role: m.senderSystemRole,
        receiver_id: receiverId,
        content: m.content,
        attachment: nextAttachment || null,
        reactions: m.reactions || {},
        reply_to: m.replyTo || null,
        forwarded_from: m.forwardedFrom || null,
        seen_at: m.seenAt || null,
        created_at: m.createdAt,
      });
      if (!error) {
        messages++;
        dmKeys.add(key);
      }
    }
  }

  // 8. Migrate DM streaks
  if (Array.isArray(localState.dmStreaks) && localState.dmStreaks.length > 0) {
    const { data: existingStreaks } = await admin
      .from('dm_streaks')
      .select('user_a, user_b')
      .returns<Array<{ user_a: string; user_b: string }>>();
    const streakKeys = new Set((existingStreaks || []).map((s) => `${s.user_a}:${s.user_b}`));
    for (const s of localState.dmStreaks) {
      const userA = userIdMap.get(s.userA);
      const userB = userIdMap.get(s.userB);
      if (!userA || !userB || userA === userB) continue;
      const [orderedA, orderedB] = userA < userB ? [userA, userB] : [userB, userA];
      const pairKey = `${orderedA}:${orderedB}`;
      if (!streakKeys.has(pairKey)) {
        const activeDate =
          s.activeDate ||
          s.lastCompletedDate ||
          (s.updatedAt ? s.updatedAt.slice(0, 10) : new Date().toISOString().slice(0, 10));
        await admin.from('dm_streaks').upsert(
          {
            user_a: orderedA,
            user_b: orderedB,
            current_streak: s.currentStreak,
            longest_streak: s.longestStreak,
            last_completed_date: s.lastCompletedDate || null,
            active_date: activeDate,
            user_a_messaged_today:
              userA === orderedA ? s.userAMessagedToday : s.userBMessagedToday,
            user_b_messaged_today:
              userA === orderedA ? s.userBMessagedToday : s.userAMessagedToday,
            updated_at: s.updatedAt || new Date().toISOString(),
          },
          { onConflict: 'user_a,user_b', ignoreDuplicates: true }
        );
        streakKeys.add(pairKey);
      }
    }
  }

  // 9. Migrate form drafts
  if (localState.drafts && typeof localState.drafts === 'object') {
    for (const [localUserId, userDraftMap] of Object.entries(localState.drafts)) {
      const targetUserId = userIdMap.get(localUserId);
      if (!targetUserId || !userDraftMap) continue;
      for (const [draftKey, entry] of Object.entries(userDraftMap)) {
        const { data: existingDraft } = await admin
          .from('form_drafts')
          .select('updated_at')
          .eq('user_id', targetUserId)
          .eq('draft_key', draftKey)
          .maybeSingle<{ updated_at: string }>();
        if (!existingDraft) {
          await admin.from('form_drafts').insert({
            user_id: targetUserId,
            draft_key: draftKey,
            payload: entry.payload,
            updated_at: entry.updatedAt,
          });
        }
      }
    }
  }

  if (actor) {
    await appendSupabaseAuditLog({
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      action: 'Chuyển dữ liệu sang Supabase',
      targetType: 'system',
      details: `Đã chuyển ${profiles} tài khoản, ${members} thành viên, ${announcements} thông báo, ${posts} bài viết, ${comments} bình luận, ${documents} tài liệu, ${gallery} ảnh, ${messages} tin nhắn và ${files} tệp lên Supabase.`,
    });
  }

  return {
    profiles,
    members,
    announcements,
    posts,
    comments,
    documents,
    gallery,
    messages,
    files,
    migratedMembers: members,
    migratedAnnouncements: announcements,
    migratedDocuments: documents,
    migratedGallery: gallery,
    note: 'Tài khoản chuyển từ cục bộ lần đầu đã được cấp danh tính Auth bảo mật ngẫu nhiên (không bao giờ sao chép mật khẩu cũ). Admin có thể đặt lại mật khẩu tạm nếu cần.',
  };
}

export const nodeLocalBackend: LocalFallbackBackend = {
  getSessionSecret: () => NODE_SESSION_SECRET,

  hashPassword(password: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
  },

  verifyPassword(password: string, storedHash: string): boolean {
    const parts = storedHash.split(':');
    if (parts.length !== 2) return false;
    const [salt, keyHex] = parts;
    const derived = crypto.scryptSync(password, salt, 64);
    const keyBuf = Buffer.from(keyHex, 'hex');
    if (derived.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derived, keyBuf);
  },

  verifyConstantTime(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf-8');
    const bufB = Buffer.from(b, 'utf-8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  },

  getState: (): StoreSchema => store.getState(),
  mutate: <T>(mutator: (draft: StoreSchema) => T): Promise<T> => store.mutate(mutator),
  getStats: (): PublicStats => store.getStats(),
  appendAuditLog: (draft, entry) => store.appendAuditLog(draft, entry),
  ensureAdminRecord(draft: StoreSchema, adminName: string): StoredUser {
    let adminUser = draft.users.find((u) => u.id === 'admin-root' || u.role === 'admin');
    if (!adminUser) {
      let member = draft.members.find((m) => m.id === 'm-admin-root');
      if (!member) {
        member = {
          id: 'm-admin-root',
          userId: 'admin-root',
          name: adminName,
          role: 'Quản trị viên Hệ thống',
          systemRole: 'admin',
          studentCode: '8C-ADMIN',
          subjects: ['Tin học', 'Quản trị'],
          bio: 'Quản trị viên hệ thống cổng thông tin TỔ 3 CONNECT lớp 8C.',
          motto: 'An toàn, minh bạch và gắn kết tập thể Tổ 3.',
          achievements: ['Quản trị viên TỔ 3 CONNECT'],
          accentColor: 'indigo',
          joinedAt: new Date().toISOString(),
          email: 'admin@to3-8c.edu.vn',
        };
        draft.members.unshift(member);
      }
      adminUser = {
        id: 'admin-root',
        name: adminName,
        email: 'admin@to3-8c.edu.vn',
        passwordHash:
          draft.adminCredentialHash ||
          nodeLocalBackend.hashPassword(crypto.randomBytes(24).toString('hex')),
        role: 'admin',
        locked: false,
        memberId: member.id,
        createdAt: new Date().toISOString(),
      };
      draft.users.unshift(adminUser);
    } else {
      adminUser.name = adminName;
      adminUser.role = 'admin';
      adminUser.locked = false;
      const member = draft.members.find((m) => m.id === adminUser!.memberId);
      if (member) {
        member.name = adminName;
        member.systemRole = 'admin';
      }
    }
    return adminUser;
  },

  hasLocalStoreFile: () => fs.existsSync(path.join(DATA_DIR, 'store.json')),

  hasUploadFile(fileName: string): boolean {
    const safeName = path.basename(fileName);
    const candidate = path.resolve(UPLOAD_DIR, safeName);
    return candidate.startsWith(UPLOAD_DIR + path.sep) && fs.existsSync(candidate);
  },

  async saveUploadFile(fileName: string, bytes: Uint8Array): Promise<void> {
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
    const safeName = path.basename(fileName);
    const targetPath = path.resolve(UPLOAD_DIR, safeName);
    if (!targetPath.startsWith(UPLOAD_DIR + path.sep)) {
      throw new Error('Đường dẫn tệp không hợp lệ.');
    }
    fs.writeFileSync(targetPath, bytes);
  },

  async readUploadFile(fileName: string) {
    const safeName = path.basename(fileName);
    const targetPath = path.resolve(UPLOAD_DIR, safeName);
    if (!targetPath.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(targetPath)) {
      return null;
    }
    const ext = path.extname(safeName).toLowerCase();
    const bytes = fs.readFileSync(targetPath);
    return {
      bytes: new Uint8Array(bytes),
      mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
      downloadName: safeName,
    };
  },

  listUploadFiles() {
    const details = listLocalUploadFileDetails();
    return { count: details.count, totalBytes: details.totalBytes };
  },

  readLocalSyncState(): LocalSyncStateFile {
    if (isServerlessRuntime()) {
      return { currentStatus: 'completed', republishHistory: [], syncErrors: [] };
    }
    const filePath = getLocalSyncStatePath();
    try {
      if (!fs.existsSync(filePath)) {
        return { currentStatus: 'completed', republishHistory: [], syncErrors: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<LocalSyncStateFile>;
      return {
        lastBuildId: typeof parsed.lastBuildId === 'string' ? parsed.lastBuildId : undefined,
        lastVersion: typeof parsed.lastVersion === 'string' ? parsed.lastVersion : undefined,
        lastBackupId: typeof parsed.lastBackupId === 'string' ? parsed.lastBackupId : null,
        lastBackupAt: typeof parsed.lastBackupAt === 'string' ? parsed.lastBackupAt : null,
        currentStatus: parsed.currentStatus || 'completed',
        republishHistory: Array.isArray(parsed.republishHistory) ? parsed.republishHistory : [],
        syncErrors: Array.isArray(parsed.syncErrors) ? parsed.syncErrors : [],
      };
    } catch {
      return { currentStatus: 'completed', republishHistory: [], syncErrors: [] };
    }
  },

  writeLocalSyncState(next: LocalSyncStateFile): void {
    if (isServerlessRuntime()) return;
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const bounded: LocalSyncStateFile = {
        ...next,
        republishHistory: next.republishHistory.slice(0, MAX_HISTORY_ITEMS),
        syncErrors: next.syncErrors.slice(0, MAX_HISTORY_ITEMS),
      };
      const target = getLocalSyncStatePath();
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(bounded, null, 2), 'utf-8');
      fs.renameSync(tmp, target);
    } catch {
      // ignore non-critical local metadata write errors
    }
  },

  createAndVerifyLocalBackupSnapshot(previousVersion: string | null, targetVersion: string) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupId = `local-backup-${stamp}`;
    const outDir = path.join(DATA_DIR, 'backups', backupId);
    fs.mkdirSync(path.join(outDir, 'tables'), { recursive: true });
    fs.mkdirSync(path.join(outDir, 'auth'), { recursive: true });

    const state = store.getState();
    const safeUsers = state.users.map((u) => ({
      id: u.id,
      name: u.name,
      username: u.username ?? null,
      email: u.email,
      role: u.role,
      locked: u.locked,
      memberId: u.memberId ?? null,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt ?? u.createdAt,
    }));

    const tableEntries: Array<{ table: string; file: string; rowCount: number; sha256: string }> = [];
    const postCommentsRows = state.posts.flatMap((p) =>
      p.comments.flatMap((c) => [
        { id: c.id, postId: p.id, parentCommentId: null, authorId: c.authorId, authorName: c.authorName, content: c.content, createdAt: c.createdAt },
        ...c.replies.map((r) => ({ id: r.id, postId: p.id, parentCommentId: c.id, authorId: r.authorId, authorName: r.authorName, content: r.content, createdAt: r.createdAt })),
      ])
    );

    const exportMap: Array<[string, unknown[]]> = [
      ['profiles', safeUsers],
      ['members', state.members],
      ['announcements', state.announcements],
      ['posts', state.posts],
      ['post_comments', postCommentsRows],
      ['documents', state.documents],
      ['gallery', state.gallery],
      ['direct_messages', state.directMessages],
      ['dm_streaks', state.dmStreaks || []],
      ['audit_logs', state.auditLogs],
    ];

    let totalRows = 0;
    for (const [name, rows] of exportMap) {
      const rel = path.posix.join('tables', `${name}.json`);
      const bytes = Buffer.from(JSON.stringify(rows, null, 2), 'utf-8');
      fs.writeFileSync(path.join(outDir, rel), bytes);
      tableEntries.push({ table: name, file: rel, rowCount: rows.length, sha256: sha256Buffer(bytes) });
      totalRows += rows.length;
    }

    const draftsList = Object.entries(state.drafts || {}).map(([userId, drafts]) => ({ userId, drafts }));
    const draftsBytes = Buffer.from(JSON.stringify(draftsList, null, 2), 'utf-8');
    fs.writeFileSync(path.join(outDir, 'tables/form_drafts.json'), draftsBytes);
    tableEntries.push({
      table: 'form_drafts',
      file: 'tables/form_drafts.json',
      rowCount: draftsList.length,
      sha256: sha256Buffer(draftsBytes),
    });
    totalRows += draftsList.length;

    const authBytes = Buffer.from(JSON.stringify(safeUsers, null, 2), 'utf-8');
    fs.writeFileSync(path.join(outDir, 'auth/users_safe.json'), authBytes);

    const uploads = listLocalUploadFileDetails();
    const storageFiles: Array<{ bucket: string; objectPath: string; localPath: string; size: number; sha256: string }> = [];

    if (uploads.files.length > 0) {
      fs.mkdirSync(path.join(outDir, 'storage/uploads'), { recursive: true });
      for (const f of uploads.files) {
        const buf = fs.readFileSync(f.fullPath);
        const localRel = path.posix.join('storage/uploads', f.name);
        fs.writeFileSync(path.join(outDir, localRel), buf);
        storageFiles.push({
          bucket: 'uploads',
          objectPath: f.name,
          localPath: localRel,
          size: buf.length,
          sha256: sha256Buffer(buf),
        });
      }
    }

    const createdAt = new Date().toISOString();
    const manifest = {
      schemaVersion: 1,
      backupId,
      previousVersion,
      targetVersion,
      createdAt,
      verificationStatus: 'verified',
      tables: tableEntries,
      authUsers: { file: 'auth/users_safe.json', rowCount: safeUsers.length, sha256: sha256Buffer(authBytes) },
      storageFiles,
      totalStorageBytes: uploads.totalBytes,
    };
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

    for (const t of tableEntries) {
      if (sha256Buffer(fs.readFileSync(path.join(outDir, t.file))) !== t.sha256) {
        throw new Error(`Lỗi kiểm tra SHA-256 bảng ${t.table}`);
      }
    }
    for (const s of storageFiles) {
      if (sha256Buffer(fs.readFileSync(path.join(outDir, s.localPath))) !== s.sha256) {
        throw new Error(`Lỗi kiểm tra SHA-256 tệp ${s.objectPath}`);
      }
    }

    try {
      const backupsRoot = path.join(DATA_DIR, 'backups');
      const dirs = fs
        .readdirSync(backupsRoot)
        .filter((d) => d.startsWith('local-backup-'))
        .sort()
        .reverse();
      for (const oldDir of dirs.slice(5)) {
        fs.rmSync(path.join(backupsRoot, oldDir), { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup failure
    }

    return {
      backupId,
      createdAt,
      tablesBackedUp: tableEntries.length,
      totalRows,
      filesBackedUp: storageFiles.length,
      totalFileBytes: uploads.totalBytes,
    };
  },

  getNodeBuildMeta() {
    return {
      pkgVersion: readPackageVersion(),
      distSig: safeStatSignature(path.resolve(process.cwd(), 'dist', 'index.html')),
      apiSig: safeStatSignature(path.resolve(process.cwd(), 'server', 'apiRouter.ts')),
    };
  },

  migrateLocalToSupabase: migrateNodeLocalStoreToSupabase,
};

export function initNodeLocalBackend(): void {
  registerLocalFallbackBackend(nodeLocalBackend);
}

import fs from 'fs';
import path from 'path';
import type {
  Announcement,
  AnnouncementCategory,
  AuditLogEntry,
  AuthUser,
  ChatAttachment,
  ChatPeer,
  CommentReply,
  DirectMessage,
  DocumentFormat,
  DocumentSubject,
  GalleryItem,
  ManagedUserAccount,
  MemberProfile,
  MessageForwardInfo,
  MessageQuote,
  Post,
  PostComment,
  PublicStats,
  ReactionType,
  StudyDocument,
  UserPreferences,
  UserRole,
} from '../src/types.ts';
import { store } from './store.ts';
import { getSupabaseAdmin, getSupabasePublic, toSupabaseAuthEmail } from './supabase.ts';

interface ProfileRow {
  id: string;
  username: string;
  email: string;
  name: string;
  role: UserRole;
  locked: boolean;
  role_title: string;
  student_code: string | null;
  subjects: string[];
  bio: string;
  motto: string;
  achievements: string[];
  accent_color: 'blue' | 'violet' | 'indigo' | 'sky';
  avatar_url: string | null;
  preferences: UserPreferences | null;
  is_leader: boolean;
  last_seen_at?: string | null;
  created_at: string;
  updated_at: string | null;
}

interface MemberRow {
  id: string;
  user_id: string | null;
  name: string;
  role: string;
  system_role: UserRole;
  student_code: string;
  subjects: string[];
  bio: string;
  motto: string;
  achievements: string[];
  accent_color: 'blue' | 'violet' | 'indigo' | 'sky';
  avatar_url: string | null;
  email: string | null;
  is_leader: boolean;
  joined_at: string;
}

interface AnnouncementRow {
  id: string;
  title: string;
  content: string;
  category: AnnouncementCategory;
  is_pinned: boolean;
  is_important: boolean;
  author_id: string | null;
  author_name: string;
  author_role: UserRole;
  created_at: string;
  updated_at: string | null;
}

interface PostRow {
  id: string;
  author_id: string;
  author_name: string;
  author_role: string;
  author_system_role: UserRole;
  content: string;
  image_url: string | null;
  image_caption: string | null;
  status: 'approved' | 'hidden';
  reactions: { like?: string[]; heart?: string[]; clap?: string[] } | null;
  created_at: string;
}

interface PostCommentRow {
  id: string;
  post_id: string;
  parent_comment_id: string | null;
  author_id: string;
  author_name: string;
  author_role: string;
  author_system_role: UserRole;
  content: string;
  created_at: string;
}

interface DocumentRow {
  id: string;
  title: string;
  description: string;
  subject: DocumentSubject;
  format: DocumentFormat;
  file_name: string;
  file_size: string;
  uploaded_file_path: string | null;
  preview_content: string;
  author_id: string | null;
  author_name: string;
  author_system_role: UserRole;
  downloads: number;
  created_at: string;
}

interface GalleryRow {
  id: string;
  title: string;
  description: string;
  event_tag: string;
  image_url: string;
  photographer: string;
  author_id: string | null;
  captured_at: string;
}

interface DirectMessageRow {
  id: string;
  sender_id: string;
  sender_name: string;
  sender_system_role: UserRole;
  receiver_id: string;
  content: string;
  attachment: ChatAttachment | null;
  reactions?: Record<string, string[]> | null;
  reply_to?: MessageQuote | null;
  forwarded_from?: MessageForwardInfo | null;
  seen_at: string | null;
  created_at: string;
}

interface AuditLogRow {
  id: string;
  actor_id: string | null;
  actor_name: string;
  actor_role: UserRole;
  action: string;
  target_type: AuditLogEntry['targetType'];
  target_id: string | null;
  target_name: string | null;
  details: string;
  created_at: string;
}

function mapMemberRow(row: MemberRow): MemberProfile {
  return {
    id: row.id,
    userId: row.user_id || undefined,
    name: row.name,
    role: row.role,
    systemRole: row.system_role,
    studentCode: row.student_code,
    subjects: Array.isArray(row.subjects) ? row.subjects : [],
    bio: row.bio || '',
    motto: row.motto || '',
    achievements: Array.isArray(row.achievements) ? row.achievements : [],
    accentColor: row.accent_color || 'blue',
    avatarUrl: row.avatar_url || undefined,
    joinedAt: row.joined_at,
    isLeader: Boolean(row.is_leader),
  };
}

function mapAnnouncementRow(row: AnnouncementRow): Announcement {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    category: row.category,
    isPinned: Boolean(row.is_pinned),
    isImportant: Boolean(row.is_important),
    authorId: row.author_id || '',
    authorName: row.author_name,
    authorSystemRole: row.author_role,
    createdAt: row.created_at,
    updatedAt: row.updated_at || undefined,
  };
}

function mapDocumentRow(row: DocumentRow): StudyDocument {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    subject: row.subject,
    format: row.format,
    fileName: row.file_name,
    fileSize: row.file_size,
    uploadedFilePath: row.uploaded_file_path || undefined,
    previewContent: row.preview_content,
    authorId: row.author_id || '',
    authorName: row.author_name,
    authorSystemRole: row.author_system_role,
    downloads: row.downloads,
    createdAt: row.created_at,
  };
}

function mapGalleryRow(row: GalleryRow): GalleryItem {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    eventTag: row.event_tag,
    imageUrl: row.image_url,
    photographer: row.photographer,
    capturedAt: row.captured_at,
  };
}

function normalizeReactions(raw?: Record<string, string[]> | null): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cleaned: Record<string, string[]> = {};
  for (const [emoji, users] of Object.entries(raw)) {
    if (Array.isArray(users) && users.length > 0) {
      cleaned[emoji] = users.filter((u): u is string => typeof u === 'string');
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function mapMessageRow(row: DirectMessageRow): DirectMessage {
  return {
    id: row.id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderSystemRole: row.sender_system_role,
    receiverId: row.receiver_id,
    content: row.content,
    attachment: row.attachment || undefined,
    reactions: normalizeReactions(row.reactions),
    replyTo: row.reply_to || undefined,
    forwardedFrom: row.forwarded_from || undefined,
    seenAt: row.seen_at || undefined,
    createdAt: row.created_at,
  };
}

function mapAuditRow(row: AuditLogRow): AuditLogEntry {
  return {
    id: row.id,
    actorId: row.actor_id || '',
    actorName: row.actor_name,
    actorRole: row.actor_role,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id || undefined,
    targetName: row.target_name || undefined,
    details: row.details,
    createdAt: row.created_at,
  };
}

function assemblePosts(
  postRows: PostRow[],
  commentRows: PostCommentRow[],
  avatarMap?: Map<string, string>
): Post[] {
  const commentsByPost = new Map<string, PostCommentRow[]>();
  for (const c of commentRows) {
    const arr = commentsByPost.get(c.post_id) || [];
    arr.push(c);
    commentsByPost.set(c.post_id, arr);
  }

  return postRows.map((p) => {
    const rawComments = commentsByPost.get(p.id) || [];
    const topLevel: PostComment[] = [];
    const repliesByParent = new Map<string, CommentReply[]>();

    for (const c of rawComments) {
      if (c.parent_comment_id) {
        const list = repliesByParent.get(c.parent_comment_id) || [];
        list.push({
          id: c.id,
          authorId: c.author_id,
          authorName: c.author_name,
          authorRole: c.author_role,
          authorSystemRole: c.author_system_role,
          content: c.content,
          createdAt: c.created_at,
        });
        repliesByParent.set(c.parent_comment_id, list);
      }
    }

    for (const c of rawComments) {
      if (!c.parent_comment_id) {
        topLevel.push({
          id: c.id,
          authorId: c.author_id,
          authorName: c.author_name,
          authorRole: c.author_role,
          authorSystemRole: c.author_system_role,
          authorAvatarUrl: avatarMap?.get(c.author_id),
          content: c.content,
          createdAt: c.created_at,
          replies: repliesByParent.get(c.id) || [],
        });
      }
    }

    const reactions = p.reactions || {};
    return {
      id: p.id,
      authorId: p.author_id,
      authorName: p.author_name,
      authorRole: p.author_role,
      authorSystemRole: p.author_system_role,
      authorAvatarUrl: avatarMap?.get(p.author_id),
      content: p.content,
      imageUrl: p.image_url || undefined,
      imageCaption: p.image_caption || undefined,
      createdAt: p.created_at,
      status: p.status,
      reactions: {
        like: Array.isArray(reactions.like) ? reactions.like : [],
        heart: Array.isArray(reactions.heart) ? reactions.heart : [],
        clap: Array.isArray(reactions.clap) ? reactions.clap : [],
      },
      comments: topLevel,
    };
  });
}

function profileToAuthUser(profile: ProfileRow, memberId?: string): AuthUser {
  const isInternalSynthetic = profile.email.endsWith('@users.to3-8c.local');
  return {
    id: profile.id,
    name: profile.name,
    username: profile.username,
    email: isInternalSynthetic ? '' : profile.email,
    role: profile.role,
    memberId,
    avatarUrl: profile.avatar_url || undefined,
    accentColor: profile.accent_color || 'blue',
    preferences: profile.preferences || {},
    locked: profile.locked,
  };
}

export async function appendSupabaseAuditLog(entry: {
  actorId: string | null;
  actorName: string;
  actorRole: UserRole;
  action: string;
  targetType: AuditLogEntry['targetType'];
  targetId?: string;
  targetName?: string;
  details: string;
}) {
  const admin = getSupabaseAdmin();
  await admin.from('audit_logs').insert({
    actor_id: entry.actorId,
    actor_name: entry.actorName,
    actor_role: entry.actorRole,
    action: entry.action,
    target_type: entry.targetType,
    target_id: entry.targetId || null,
    target_name: entry.targetName || null,
    details: entry.details,
  });
}

export const supabaseData = {
  async getAuthUserById(userId: string): Promise<AuthUser | null> {
    const admin = getSupabaseAdmin();
    const { data: profile, error } = await admin
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle<ProfileRow>();
    if (error || !profile) return null;

    const { data: member } = await admin
      .from('members')
      .select('id')
      .eq('user_id', userId)
      .maybeSingle<{ id: string }>();

    return profileToAuthUser(profile, member?.id);
  },

  async findProfileByIdentifier(identifier: string): Promise<ProfileRow | null> {
    const admin = getSupabaseAdmin();
    const trimmed = identifier.trim();
    const lower = trimmed.toLowerCase();

    const { data: allProfiles } = await admin.from('profiles').select('*').returns<ProfileRow[]>();
    if (!allProfiles) return null;

    return (
      allProfiles.find(
        (p) =>
          p.username.toLowerCase() === lower ||
          (p.email && p.email.toLowerCase() === lower)
      ) ||
      allProfiles.find((p) => p.name.toLowerCase() === lower) ||
      null
    );
  },

  async hasAdminProfile(): Promise<boolean> {
    const admin = getSupabaseAdmin();
    const { count } = await admin
      .from('profiles')
      .select('id', { count: 'exact', head: true })
      .eq('role', 'admin');
    return (count || 0) > 0;
  },

  async registerMember(params: {
    name: string;
    identifier: string;
    password: string;
    roleTitle: string;
    motto: string;
  }): Promise<{ user: AuthUser; token: string; refreshToken: string }> {
    const admin = getSupabaseAdmin();
    const pub = getSupabasePublic();
    const { authEmail, username } = toSupabaseAuthEmail(params.identifier);

    const existing = await this.findProfileByIdentifier(params.identifier);
    if (existing) {
      throw Object.assign(new Error('Tên đăng nhập này đã được sử dụng.'), { status: 409 });
    }

    const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
      email: authEmail,
      password: params.password,
      email_confirm: true,
      user_metadata: { name: params.name, username },
    });
    if (authErr || !createdAuth.user) {
      throw Object.assign(new Error(authErr?.message || 'Không thể tạo tài khoản Supabase Auth.'), {
        status: 400,
      });
    }

    const userId = createdAuth.user.id;
    const { count: memberCount } = await admin
      .from('members')
      .select('id', { count: 'exact', head: true });
    const codeNum = String((memberCount || 0) + 1).padStart(2, '0');
    const studentCode = `8C-03${codeNum}-${userId.slice(0, 4).toUpperCase()}`;
    const colors = ['blue', 'indigo', 'sky'] as const;
    const accentColor = colors[(memberCount || 0) % colors.length];

    // Upsert profile (role strictly forced to 'member')
    await admin.from('profiles').upsert({
      id: userId,
      username,
      email: authEmail,
      name: params.name,
      role: 'member',
      locked: false,
      role_title: params.roleTitle,
      student_code: studentCode,
      subjects: ['Toán học', 'Ngữ văn'],
      bio: 'Thành viên Tổ 3 lớp 8C.',
      motto: params.motto,
      achievements: ['Thành viên tích cực Tổ 3'],
      accent_color: accentColor,
      is_leader: false,
    });

    const { data: createdMember } = await admin
      .from('members')
      .insert({
        user_id: userId,
        name: params.name,
        role: params.roleTitle,
        system_role: 'member',
        student_code: studentCode,
        subjects: ['Toán học', 'Ngữ văn'],
        bio: 'Thành viên Tổ 3 lớp 8C.',
        motto: params.motto,
        achievements: ['Thành viên tích cực Tổ 3'],
        accent_color: accentColor,
        email: authEmail.endsWith('@users.to3-8c.local') ? null : authEmail,
        is_leader: false,
      })
      .select('id')
      .single<{ id: string }>();

    const { data: signedIn, error: signInErr } = await pub.auth.signInWithPassword({
      email: authEmail,
      password: params.password,
    });
    if (signInErr || !signedIn.session) {
      throw new Error(signInErr?.message || 'Tạo tài khoản thành công nhưng đăng nhập thất bại.');
    }

    const authUser = await this.getAuthUserById(userId);
    return {
      user: authUser || {
        id: userId,
        name: params.name,
        username,
        email: authEmail.endsWith('@users.to3-8c.local') ? '' : authEmail,
        role: 'member',
        memberId: createdMember?.id,
      },
      token: signedIn.session.access_token,
      refreshToken: signedIn.session.refresh_token,
    };
  },

  async loginWithIdentifier(
    identifier: string,
    password: string
  ): Promise<{ user: AuthUser; token: string; refreshToken: string }> {
    const pub = getSupabasePublic();
    const profile = await this.findProfileByIdentifier(identifier);
    if (!profile) {
      throw Object.assign(new Error('Tên đăng nhập hoặc mật khẩu chưa chính xác.'), { status: 401 });
    }
    if (profile.locked) {
      throw Object.assign(
        new Error('Tài khoản này đã bị khóa. Vui lòng liên hệ Quản trị viên.'),
        { status: 403 }
      );
    }

    const { data: signedIn, error } = await pub.auth.signInWithPassword({
      email: profile.email,
      password,
    });
    if (error || !signedIn.session) {
      throw Object.assign(new Error('Tên đăng nhập hoặc mật khẩu chưa chính xác.'), { status: 401 });
    }

    const authUser = await this.getAuthUserById(profile.id);
    if (!authUser) {
      throw Object.assign(new Error('Không tìm thấy hồ sơ tài khoản.'), { status: 404 });
    }
    if (authUser.locked) {
      throw Object.assign(
        new Error('Tài khoản này đã bị khóa. Vui lòng liên hệ Quản trị viên.'),
        { status: 403 }
      );
    }

    return {
      user: authUser,
      token: signedIn.session.access_token,
      refreshToken: signedIn.session.refresh_token,
    };
  },

  async setupFirstAdmin(params: {
    name: string;
    username: string;
    password: string;
  }): Promise<{ user: AuthUser; token: string; refreshToken: string }> {
    const admin = getSupabaseAdmin();
    const pub = getSupabasePublic();
    const hasAdmin = await this.hasAdminProfile();
    if (hasAdmin) {
      throw Object.assign(new Error('Quản trị viên hệ thống đã được thiết lập trước đó.'), {
        status: 403,
      });
    }

    const { authEmail, username } = toSupabaseAuthEmail(params.username || params.name);
    const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
      email: authEmail,
      password: params.password,
      email_confirm: true,
      user_metadata: { name: params.name, username },
    });
    if (authErr || !createdAuth.user) {
      throw new Error(authErr?.message || 'Không thể khởi tạo tài khoản Admin.');
    }

    const userId = createdAuth.user.id;
    const studentCode = `8C-ADMIN-${userId.slice(0, 4).toUpperCase()}`;

    await admin.from('profiles').upsert({
      id: userId,
      username,
      email: authEmail,
      name: params.name,
      role: 'admin',
      locked: false,
      role_title: 'Quản trị viên Hệ thống',
      student_code: studentCode,
      subjects: ['Tin học', 'Quản trị'],
      bio: 'Quản trị viên hệ thống cổng thông tin TỔ 3 CONNECT lớp 8C.',
      motto: 'An toàn, minh bạch và gắn kết tập thể Tổ 3.',
      achievements: ['Quản trị viên TỔ 3 CONNECT'],
      accent_color: 'indigo',
      is_leader: false,
    });

    const { data: memberRow } = await admin
      .from('members')
      .insert({
        user_id: userId,
        name: params.name,
        role: 'Quản trị viên Hệ thống',
        system_role: 'admin',
        student_code: studentCode,
        subjects: ['Tin học', 'Quản trị'],
        bio: 'Quản trị viên hệ thống cổng thông tin TỔ 3 CONNECT lớp 8C.',
        motto: 'An toàn, minh bạch và gắn kết tập thể Tổ 3.',
        achievements: ['Quản trị viên TỔ 3 CONNECT'],
        accent_color: 'indigo',
        email: authEmail.endsWith('@users.to3-8c.local') ? null : authEmail,
        is_leader: false,
      })
      .select('id')
      .single<{ id: string }>();

    await appendSupabaseAuditLog({
      actorId: userId,
      actorName: params.name,
      actorRole: 'admin',
      action: 'Khởi tạo Quản trị viên hệ thống',
      targetType: 'system',
      targetId: userId,
      targetName: params.name,
      details: `Khởi tạo tài khoản Quản trị viên đầu tiên (${username}) trên Supabase Auth.`,
    });

    const { data: signedIn, error: signInErr } = await pub.auth.signInWithPassword({
      email: authEmail,
      password: params.password,
    });
    if (signInErr || !signedIn.session) {
      throw new Error(signInErr?.message || 'Đăng nhập Admin thất bại.');
    }

    return {
      user: {
        id: userId,
        name: params.name,
        username,
        email: authEmail.endsWith('@users.to3-8c.local') ? '' : authEmail,
        role: 'admin',
        memberId: memberRow?.id,
      },
      token: signedIn.session.access_token,
      refreshToken: signedIn.session.refresh_token,
    };
  },

  async listManagedUsers(): Promise<ManagedUserAccount[]> {
    const admin = getSupabaseAdmin();
    const { data: profiles } = await admin
      .from('profiles')
      .select('*')
      .order('created_at', { ascending: true })
      .returns<ProfileRow[]>();
    const { data: members } = await admin
      .from('members')
      .select('id, user_id, role, student_code')
      .returns<Array<{ id: string; user_id: string | null; role: string; student_code: string }>>();

    const memberByUser = new Map((members || []).filter((m) => m.user_id).map((m) => [m.user_id!, m]));
    return (profiles || []).map((p) => {
      const m = memberByUser.get(p.id);
      const isInternal = p.email.endsWith('@users.to3-8c.local');
      return {
        id: p.id,
        name: p.name,
        username: p.username,
        email: isInternal ? '' : p.email,
        role: p.role,
        locked: Boolean(p.locked),
        memberId: m?.id,
        roleTitle: m?.role || p.role_title,
        studentCode: m?.student_code || p.student_code || undefined,
        createdAt: p.created_at,
        updatedAt: p.updated_at || undefined,
      };
    });
  },

  async adminCreateUser(params: {
    actor: AuthUser;
    name: string;
    identifier: string;
    password: string;
    role: 'member' | 'leader';
    roleTitle: string;
  }): Promise<ManagedUserAccount> {
    const admin = getSupabaseAdmin();
    const existing = await this.findProfileByIdentifier(params.identifier);
    if (existing) {
      throw Object.assign(new Error('Tên đăng nhập này đã tồn tại.'), { status: 409 });
    }

    const { authEmail, username } = toSupabaseAuthEmail(params.identifier);
    const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
      email: authEmail,
      password: params.password,
      email_confirm: true,
      user_metadata: { name: params.name, username },
    });
    if (authErr || !createdAuth.user) {
      throw Object.assign(new Error(authErr?.message || 'Không thể tạo tài khoản.'), { status: 400 });
    }

    const userId = createdAuth.user.id;
    const { count: memberCount } = await admin
      .from('members')
      .select('id', { count: 'exact', head: true });
    const codeNum = String((memberCount || 0) + 1).padStart(2, '0');
    const studentCode = `8C-03${codeNum}-${userId.slice(0, 4).toUpperCase()}`;
    const accentColor = params.role === 'leader' ? 'violet' : 'blue';

    await admin.from('profiles').upsert({
      id: userId,
      username,
      email: authEmail,
      name: params.name,
      role: params.role,
      locked: false,
      role_title: params.roleTitle,
      student_code: studentCode,
      subjects: params.role === 'leader' ? ['Ngữ văn', 'Tiếng Anh'] : ['Toán học', 'Tin học'],
      bio: `${params.roleTitle} lớp 8C.`,
      motto: 'Đoàn kết – Chủ động – Sáng tạo cùng Tổ 3.',
      achievements: [params.role === 'leader' ? 'Tổ trưởng Tổ 3' : 'Thành viên Tổ 3'],
      accent_color: accentColor,
      is_leader: params.role === 'leader',
    });

    const { data: memberRow } = await admin
      .from('members')
      .insert({
        user_id: userId,
        name: params.name,
        role: params.roleTitle,
        system_role: params.role,
        student_code: studentCode,
        subjects: params.role === 'leader' ? ['Ngữ văn', 'Tiếng Anh'] : ['Toán học', 'Tin học'],
        bio: `${params.roleTitle} lớp 8C.`,
        motto: 'Đoàn kết – Chủ động – Sáng tạo cùng Tổ 3.',
        achievements: [params.role === 'leader' ? 'Tổ trưởng Tổ 3' : 'Thành viên Tổ 3'],
        accent_color: accentColor,
        email: authEmail.endsWith('@users.to3-8c.local') ? null : authEmail,
        is_leader: params.role === 'leader',
      })
      .select('id')
      .single<{ id: string }>();

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: `Tạo tài khoản ${params.role.toUpperCase()}`,
      targetType: 'account',
      targetId: userId,
      targetName: params.name,
      details: `Admin đã tạo tài khoản ${params.role.toUpperCase()} cho ${params.name} (${username}).`,
    });

    return {
      id: userId,
      name: params.name,
      username,
      email: authEmail.endsWith('@users.to3-8c.local') ? '' : authEmail,
      role: params.role,
      locked: false,
      memberId: memberRow?.id,
      roleTitle: params.roleTitle,
      studentCode,
      createdAt: new Date().toISOString(),
    };
  },

  async adminUpdateUser(params: {
    actor: AuthUser;
    targetId: string;
    name?: string;
    identifier?: string;
    role?: UserRole;
    roleTitle?: string;
  }): Promise<ManagedUserAccount> {
    const admin = getSupabaseAdmin();
    const { data: target } = await admin
      .from('profiles')
      .select('*')
      .eq('id', params.targetId)
      .maybeSingle<ProfileRow>();
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy tài khoản.'), { status: 404 });
    }

    if (params.role === 'admin' && target.role !== 'admin') {
      throw Object.assign(new Error('Không được phép cấp quyền ADMIN qua API này.'), { status: 403 });
    }
    if (target.role === 'admin' && params.role && params.role !== 'admin') {
      throw Object.assign(new Error('Không được phép hạ quyền tài khoản Quản trị viên.'), {
        status: 403,
      });
    }

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    let nextAuthEmail = target.email;
    let nextUsername = target.username;
    if (params.identifier && params.identifier.trim()) {
      const lower = params.identifier.trim().toLowerCase();
      const conflict = await this.findProfileByIdentifier(params.identifier);
      if (conflict && conflict.id !== target.id) {
        throw Object.assign(new Error('Tên đăng nhập đã thuộc về tài khoản khác.'), { status: 409 });
      }
      const mapped = toSupabaseAuthEmail(params.identifier);
      nextUsername = mapped.username;
      nextAuthEmail = lower.includes('@') ? lower : mapped.authEmail;
      updates.username = nextUsername;
      updates.email = nextAuthEmail;
    }
    if (params.name && params.name.trim().length >= 2) {
      updates.name = params.name.trim();
    }
    const previousRole = target.role;
    if (params.role && target.role !== 'admin' && (params.role === 'member' || params.role === 'leader')) {
      updates.role = params.role;
      updates.is_leader = params.role === 'leader';
    }
    if (params.roleTitle) {
      updates.role_title = params.roleTitle;
    }

    if (nextAuthEmail !== target.email || updates.name || updates.username) {
      await admin.auth.admin.updateUserById(target.id, {
        email: nextAuthEmail,
        email_confirm: true,
        user_metadata: {
          name: (updates.name as string) || target.name,
          username: nextUsername,
        },
      });
    }

    const { data: updated, error: updErr } = await admin
      .from('profiles')
      .update(updates)
      .eq('id', target.id)
      .select('*')
      .single<ProfileRow>();
    if (updErr || !updated) {
      throw new Error(updErr?.message || 'Không thể cập nhật tài khoản.');
    }

    // Sync members table
    const memberUpdates: Record<string, unknown> = {
      name: updated.name,
      system_role: updated.role,
      is_leader: updated.role === 'leader',
    };
    if (params.roleTitle) memberUpdates.role = params.roleTitle;
    if (!updated.email.endsWith('@users.to3-8c.local')) {
      memberUpdates.email = updated.email;
    }
    await admin.from('members').update(memberUpdates).eq('user_id', updated.id);

    const roleChanged = previousRole !== updated.role;
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: roleChanged ? 'Thay đổi phân quyền tài khoản' : 'Cập nhật thông tin tài khoản',
      targetType: 'account',
      targetId: updated.id,
      targetName: updated.name,
      details: roleChanged
        ? `Đổi role của ${updated.name} từ ${previousRole.toUpperCase()} sang ${updated.role.toUpperCase()}.`
        : `Cập nhật thông tin tài khoản (${updated.username}).`,
    });

    const { data: member } = await admin
      .from('members')
      .select('id, role, student_code')
      .eq('user_id', updated.id)
      .maybeSingle<{ id: string; role: string; student_code: string }>();

    return {
      id: updated.id,
      name: updated.name,
      username: updated.username,
      email: updated.email.endsWith('@users.to3-8c.local') ? '' : updated.email,
      role: updated.role,
      locked: updated.locked,
      memberId: member?.id,
      roleTitle: member?.role || updated.role_title,
      studentCode: member?.student_code || updated.student_code || undefined,
      createdAt: updated.created_at,
      updatedAt: updated.updated_at || undefined,
    };
  },

  async adminLockUser(params: { actor: AuthUser; targetId: string; locked: boolean }) {
    const admin = getSupabaseAdmin();
    if (params.targetId === params.actor.id && params.locked) {
      throw Object.assign(new Error('Không thể tự khóa tài khoản Quản trị viên đang đăng nhập.'), {
        status: 400,
      });
    }
    const { data: target } = await admin
      .from('profiles')
      .select('*')
      .eq('id', params.targetId)
      .maybeSingle<ProfileRow>();
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy tài khoản.'), { status: 404 });
    }
    if (target.role === 'admin' && params.locked) {
      throw Object.assign(new Error('Không thể khóa tài khoản Quản trị viên.'), { status: 403 });
    }

    await admin.auth.admin.updateUserById(target.id, {
      ban_duration: params.locked ? '876000h' : 'none',
    });

    await admin
      .from('profiles')
      .update({ locked: params.locked, updated_at: new Date().toISOString() })
      .eq('id', target.id);

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: params.locked ? 'Khóa tài khoản' : 'Mở khóa tài khoản',
      targetType: 'account',
      targetId: target.id,
      targetName: target.name,
      details: params.locked
        ? `Đã khóa quyền truy cập của ${target.name} (${target.username}).`
        : `Đã mở khóa tài khoản của ${target.name} (${target.username}).`,
    });

    return { id: target.id, locked: params.locked };
  },

  async adminResetPassword(params: {
    actor: AuthUser;
    adminPassword: string;
    targetId: string;
    newPassword: string;
  }) {
    const admin = getSupabaseAdmin();
    const pub = getSupabasePublic();

    // Re-verify acting admin password via Supabase Auth
    const { data: actorProfile } = await admin
      .from('profiles')
      .select('email')
      .eq('id', params.actor.id)
      .maybeSingle<{ email: string }>();

    if (!actorProfile) {
      throw Object.assign(new Error('Không xác minh được Quản trị viên.'), { status: 401 });
    }
    const { error: verifyErr } = await pub.auth.signInWithPassword({
      email: actorProfile.email,
      password: params.adminPassword,
    });
    if (verifyErr) {
      throw Object.assign(new Error('Mật khẩu xác thực Admin không chính xác.'), { status: 401 });
    }

    const { data: target } = await admin
      .from('profiles')
      .select('id, name, username')
      .eq('id', params.targetId)
      .maybeSingle<{ id: string; name: string; username: string }>();
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy tài khoản.'), { status: 404 });
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(target.id, {
      password: params.newPassword,
    });
    if (updErr) {
      throw new Error(updErr.message || 'Không thể đặt lại mật khẩu.');
    }

    await admin
      .from('profiles')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', target.id);

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Đặt lại mật khẩu tài khoản',
      targetType: 'account',
      targetId: target.id,
      targetName: target.name,
      details: `Admin đã đặt lại mật khẩu an toàn cho ${target.name} (${target.username}).`,
    });
  },

  async changeOwnPassword(params: {
    userId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<{ token?: string; refreshToken?: string }> {
    const admin = getSupabaseAdmin();
    const pub = getSupabasePublic();

    const { data: profile } = await admin
      .from('profiles')
      .select('id, email, name, username, role, locked')
      .eq('id', params.userId)
      .maybeSingle<Pick<ProfileRow, 'id' | 'email' | 'name' | 'username' | 'role' | 'locked'>>();

    if (!profile) {
      throw Object.assign(new Error('Không tìm thấy tài khoản.'), { status: 404 });
    }
    if (profile.locked) {
      throw Object.assign(new Error('Tài khoản này đang bị khóa.'), { status: 403 });
    }

    const { error: verifyErr } = await pub.auth.signInWithPassword({
      email: profile.email,
      password: params.currentPassword,
    });
    if (verifyErr) {
      throw Object.assign(new Error('Mật khẩu hiện tại chưa chính xác.'), { status: 401 });
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(profile.id, {
      password: params.newPassword,
    });
    if (updErr) {
      throw new Error(updErr.message || 'Không thể cập nhật mật khẩu mới.');
    }

    await admin
      .from('profiles')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', profile.id);

    await appendSupabaseAuditLog({
      actorId: profile.id,
      actorName: profile.name,
      actorRole: profile.role,
      action: 'Đổi mật khẩu tài khoản',
      targetType: 'account',
      targetId: profile.id,
      targetName: profile.name,
      details: `${profile.name} (${profile.username}) đã tự đổi mật khẩu cá nhân.`,
    });

    const { data: refreshed } = await pub.auth.signInWithPassword({
      email: profile.email,
      password: params.newPassword,
    });

    return {
      token: refreshed?.session?.access_token,
      refreshToken: refreshed?.session?.refresh_token,
    };
  },

  async adminDeleteUser(params: { actor: AuthUser; targetId: string }) {
    const admin = getSupabaseAdmin();
    if (params.targetId === params.actor.id) {
      throw Object.assign(new Error('Không thể tự xóa tài khoản đang đăng nhập.'), { status: 400 });
    }
    const { data: target } = await admin
      .from('profiles')
      .select('*')
      .eq('id', params.targetId)
      .maybeSingle<ProfileRow>();
    if (!target) {
      throw Object.assign(new Error('Không tìm thấy tài khoản.'), { status: 404 });
    }
    if (target.role === 'admin') {
      const { count } = await admin
        .from('profiles')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'admin');
      if ((count || 0) <= 1) {
        throw Object.assign(new Error('Không thể xóa Admin cuối cùng của hệ thống.'), { status: 400 });
      }
    }

    const { error } = await admin.auth.admin.deleteUser(target.id);
    if (error) {
      throw new Error(error.message || 'Không thể xóa tài khoản.');
    }

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: `Xóa tài khoản ${target.role.toUpperCase()}`,
      targetType: 'account',
      targetId: target.id,
      targetName: `${target.name} (${target.username})`,
      details: `Admin đã xóa tài khoản ${target.name} (${target.role.toUpperCase()}).`,
    });
  },

  async listAuditLogs(): Promise<AuditLogEntry[]> {
    const admin = getSupabaseAdmin();
    const { data } = await admin
      .from('audit_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(500)
      .returns<AuditLogRow[]>();
    return (data || []).map(mapAuditRow);
  },

  async getStats(): Promise<PublicStats> {
    const admin = getSupabaseAdmin();
    const [membersRes, annsRes, postsRes, commentsRes, docsRes, galleryRes, usersRes, logsRes] =
      await Promise.all([
        admin.from('members').select('id', { count: 'exact', head: true }),
        admin.from('announcements').select('is_pinned'),
        admin.from('posts').select('id', { count: 'exact', head: true }).eq('status', 'approved'),
        admin.from('post_comments').select('id', { count: 'exact', head: true }),
        admin.from('documents').select('downloads'),
        admin.from('gallery').select('id', { count: 'exact', head: true }),
        admin.from('profiles').select('id', { count: 'exact', head: true }),
        admin.from('audit_logs').select('id', { count: 'exact', head: true }),
      ]);

    const anns = (annsRes.data || []) as Array<{ is_pinned: boolean }>;
    const docs = (docsRes.data || []) as Array<{ downloads: number }>;
    return {
      totalMembers: membersRes.count || 0,
      totalAnnouncements: anns.length,
      pinnedAnnouncements: anns.filter((a) => a.is_pinned).length,
      totalPosts: postsRes.count || 0,
      totalComments: commentsRes.count || 0,
      totalDocuments: docs.length,
      totalDownloads: docs.reduce((sum, d) => sum + (d.downloads || 0), 0),
      totalPhotos: galleryRes.count || 0,
      totalAccounts: usersRes.count || 0,
      totalAuditLogs: logsRes.count || 0,
    };
  },

  // Announcements
  async listAnnouncements(options?: { limit?: number; offset?: number }): Promise<Announcement[]> {
    const admin = getSupabaseAdmin();
    let query = admin
      .from('announcements')
      .select('*')
      .order('is_pinned', { ascending: false })
      .order('created_at', { ascending: false });
    if (options?.limit && options.limit > 0) {
      const from = Math.max(0, options.offset || 0);
      query = query.range(from, from + options.limit - 1);
    }
    const { data } = await query.returns<AnnouncementRow[]>();
    return (data || []).map(mapAnnouncementRow);
  },

  async createAnnouncement(params: {
    actor: AuthUser;
    title: string;
    content: string;
    category: AnnouncementCategory;
    isPinned: boolean;
    isImportant: boolean;
    clientRequestId?: string;
  }): Promise<Announcement> {
    const admin = getSupabaseAdmin();
    if (params.clientRequestId) {
      const { data: existing } = await admin
        .from('announcements')
        .select('*')
        .eq('author_id', params.actor.id)
        .eq('client_request_id', params.clientRequestId)
        .maybeSingle<AnnouncementRow>();
      if (existing) return mapAnnouncementRow(existing);
    }

    const { data, error } = await admin
      .from('announcements')
      .insert({
        title: params.title,
        content: params.content,
        category: params.category,
        is_pinned: params.isPinned,
        is_important: params.isImportant,
        author_id: params.actor.id,
        author_name: params.actor.name,
        author_role: params.actor.role,
        client_request_id: params.clientRequestId || null,
      })
      .select('*')
      .single<AnnouncementRow>();
    if (error || !data) throw new Error(error?.message || 'Không thể đăng thông báo.');

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Đăng thông báo mới',
      targetType: 'announcement',
      targetId: data.id,
      targetName: data.title,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) đã đăng thông báo "${data.title}".`,
    });
    return mapAnnouncementRow(data);
  },

  async updateAnnouncement(params: {
    actor: AuthUser;
    id: string;
    title?: string;
    content?: string;
    category?: AnnouncementCategory;
    isPinned?: boolean;
    isImportant?: boolean;
  }): Promise<Announcement> {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('announcements')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<AnnouncementRow>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy thông báo.'), { status: 404 });

    if (params.actor.role === 'leader' && existing.author_id !== params.actor.id) {
      throw Object.assign(
        new Error('Tổ trưởng chỉ có thể chỉnh sửa thông báo do chính mình tạo.'),
        { status: 403 }
      );
    }

    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.title) updates.title = params.title;
    if (params.content) updates.content = params.content;
    if (params.category) updates.category = params.category;
    if (typeof params.isPinned === 'boolean') updates.is_pinned = params.isPinned;
    if (typeof params.isImportant === 'boolean') updates.is_important = params.isImportant;

    const { data: updated, error } = await admin
      .from('announcements')
      .update(updates)
      .eq('id', params.id)
      .select('*')
      .single<AnnouncementRow>();
    if (error || !updated) throw new Error(error?.message || 'Không thể cập nhật thông báo.');

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Cập nhật thông báo',
      targetType: 'announcement',
      targetId: updated.id,
      targetName: updated.title,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) đã cập nhật thông báo "${updated.title}".`,
    });
    return mapAnnouncementRow(updated);
  },

  async deleteAnnouncement(params: { actor: AuthUser; id: string }) {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('announcements')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<AnnouncementRow>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy thông báo.'), { status: 404 });

    if (params.actor.role === 'leader' && existing.author_id !== params.actor.id) {
      throw Object.assign(new Error('Tổ trưởng chỉ có thể xóa thông báo do chính mình tạo.'), {
        status: 403,
      });
    }

    await admin.from('announcements').delete().eq('id', params.id);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Xóa thông báo',
      targetType: 'announcement',
      targetId: existing.id,
      targetName: existing.title,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) đã xóa thông báo "${existing.title}".`,
    });
  },

  // Posts & Comments
  async getAvatarMap(): Promise<Map<string, string>> {
    const admin = getSupabaseAdmin();
    const { data } = await admin
      .from('profiles')
      .select('id, avatar_url')
      .not('avatar_url', 'is', null)
      .returns<Array<{ id: string; avatar_url: string | null }>>();
    const map = new Map<string, string>();
    for (const r of data || []) {
      if (r.avatar_url) map.set(r.id, r.avatar_url);
    }
    return map;
  },

  async listPosts(
    includeHidden: boolean,
    options?: { limit?: number; offset?: number }
  ): Promise<Post[]> {
    const admin = getSupabaseAdmin();
    let query = admin.from('posts').select('*').order('created_at', { ascending: false });
    if (!includeHidden) {
      query = query.eq('status', 'approved');
    }
    if (options?.limit && options.limit > 0) {
      const from = Math.max(0, options.offset || 0);
      query = query.range(from, from + options.limit - 1);
    }
    const [{ data: postRows }, avatarMap] = await Promise.all([
      query.returns<PostRow[]>(),
      this.getAvatarMap(),
    ]);
    const posts = postRows || [];
    if (posts.length === 0) return [];

    const postIds = posts.map((p) => p.id);
    const { data: commentRows } = await admin
      .from('post_comments')
      .select('*')
      .in('post_id', postIds)
      .order('created_at', { ascending: true })
      .returns<PostCommentRow[]>();

    return assemblePosts(posts, commentRows || [], avatarMap);
  },

  async getPostById(postId: string): Promise<Post | null> {
    const admin = getSupabaseAdmin();
    const [{ data: postRow }, avatarMap] = await Promise.all([
      admin.from('posts').select('*').eq('id', postId).maybeSingle<PostRow>(),
      this.getAvatarMap(),
    ]);
    if (!postRow) return null;

    const { data: commentRows } = await admin
      .from('post_comments')
      .select('*')
      .eq('post_id', postId)
      .order('created_at', { ascending: true })
      .returns<PostCommentRow[]>();

    return assemblePosts([postRow], commentRows || [], avatarMap)[0] || null;
  },

  async createPost(params: {
    actor: AuthUser;
    content: string;
    imageUrl?: string;
    imageCaption?: string;
    clientRequestId?: string;
  }): Promise<Post> {
    const admin = getSupabaseAdmin();
    if (params.clientRequestId) {
      const { data: existing } = await admin
        .from('posts')
        .select('id')
        .eq('author_id', params.actor.id)
        .eq('client_request_id', params.clientRequestId)
        .maybeSingle<{ id: string }>();
      if (existing) {
        return (await this.getPostById(existing.id))!;
      }
    }

    const { data: member } = await admin
      .from('members')
      .select('role')
      .eq('user_id', params.actor.id)
      .maybeSingle<{ role: string }>();

    const authorRole =
      member?.role ||
      (params.actor.role === 'admin'
        ? 'Quản trị viên'
        : params.actor.role === 'leader'
          ? 'Tổ trưởng Tổ 3'
          : 'Thành viên Tổ 3');

    const { data: post, error } = await admin
      .from('posts')
      .insert({
        author_id: params.actor.id,
        author_name: params.actor.name,
        author_role: authorRole,
        author_system_role: params.actor.role,
        content: params.content,
        image_url: params.imageUrl || null,
        image_caption: params.imageCaption || null,
        status: 'approved',
        reactions: { like: [], heart: [], clap: [] },
        client_request_id: params.clientRequestId || null,
      })
      .select('*')
      .single<PostRow>();
    if (error || !post) throw new Error(error?.message || 'Không thể đăng bài viết.');
    const avatarMap = await this.getAvatarMap();
    return assemblePosts([post], [], avatarMap)[0];
  },

  async updatePostContent(params: { actor: AuthUser; id: string; content: string }): Promise<Post> {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('posts')
      .select('author_id')
      .eq('id', params.id)
      .maybeSingle<{ author_id: string }>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy bài viết.'), { status: 404 });
    if (existing.author_id !== params.actor.id && params.actor.role !== 'admin') {
      throw Object.assign(new Error('Chỉ tác giả mới có thể chỉnh sửa nội dung bài viết của mình.'), {
        status: 403,
      });
    }

    await admin.from('posts').update({ content: params.content }).eq('id', params.id);
    return (await this.getPostById(params.id))!;
  },

  async togglePostReaction(params: { actorId: string; id: string; type: ReactionType }): Promise<Post> {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('posts')
      .select('reactions')
      .eq('id', params.id)
      .maybeSingle<{ reactions: { like?: string[]; heart?: string[]; clap?: string[] } | null }>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy bài viết.'), { status: 404 });

    const current = {
      like: Array.isArray(existing.reactions?.like) ? [...existing.reactions!.like!] : [],
      heart: Array.isArray(existing.reactions?.heart) ? [...existing.reactions!.heart!] : [],
      clap: Array.isArray(existing.reactions?.clap) ? [...existing.reactions!.clap!] : [],
    };
    const arr = current[params.type];
    const idx = arr.indexOf(params.actorId);
    if (idx >= 0) {
      arr.splice(idx, 1);
    } else {
      arr.push(params.actorId);
    }

    await admin.from('posts').update({ reactions: current }).eq('id', params.id);
    return (await this.getPostById(params.id))!;
  },

  async addComment(params: {
    actor: AuthUser;
    postId: string;
    content: string;
    parentCommentId?: string;
    clientRequestId?: string;
  }): Promise<Post> {
    const admin = getSupabaseAdmin();
    const { data: post } = await admin
      .from('posts')
      .select('id')
      .eq('id', params.postId)
      .maybeSingle<{ id: string }>();
    if (!post) throw Object.assign(new Error('Không tìm thấy bài viết.'), { status: 404 });

    if (params.clientRequestId) {
      const { data: dup } = await admin
        .from('post_comments')
        .select('id')
        .eq('author_id', params.actor.id)
        .eq('client_request_id', params.clientRequestId)
        .maybeSingle<{ id: string }>();
      if (dup) {
        return (await this.getPostById(params.postId))!;
      }
    }

    if (params.parentCommentId) {
      const { data: parent } = await admin
        .from('post_comments')
        .select('id')
        .eq('id', params.parentCommentId)
        .eq('post_id', params.postId)
        .maybeSingle<{ id: string }>();
      if (!parent) throw Object.assign(new Error('Không tìm thấy bình luận gốc.'), { status: 404 });
    }

    const { data: member } = await admin
      .from('members')
      .select('role')
      .eq('user_id', params.actor.id)
      .maybeSingle<{ role: string }>();

    const authorRole =
      member?.role ||
      (params.actor.role === 'admin'
        ? 'Quản trị viên'
        : params.actor.role === 'leader'
          ? 'Tổ trưởng Tổ 3'
          : 'Thành viên Tổ 3');

    await admin.from('post_comments').insert({
      post_id: params.postId,
      parent_comment_id: params.parentCommentId || null,
      author_id: params.actor.id,
      author_name: params.actor.name,
      author_role: authorRole,
      author_system_role: params.actor.role,
      content: params.content,
      client_request_id: params.clientRequestId || null,
    });

    return (await this.getPostById(params.postId))!;
  },

  async updatePostStatus(params: {
    actor: AuthUser;
    id: string;
    status: 'approved' | 'hidden';
  }): Promise<Post> {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('posts')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<PostRow>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy bài viết.'), { status: 404 });

    if (params.actor.role === 'leader' && existing.author_system_role === 'admin') {
      throw Object.assign(new Error('Tổ trưởng không thể ẩn bài viết của Quản trị viên.'), {
        status: 403,
      });
    }

    await admin.from('posts').update({ status: params.status }).eq('id', params.id);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: params.status === 'hidden' ? 'Ẩn bài viết' : 'Duyệt hiển thị bài viết',
      targetType: 'post',
      targetId: existing.id,
      targetName: existing.author_name,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) chuyển trạng thái bài viết của ${existing.author_name} sang "${params.status}".`,
    });

    return (await this.getPostById(params.id))!;
  },

  async deletePost(params: { actor: AuthUser; id: string }) {
    const admin = getSupabaseAdmin();
    const { data: post } = await admin
      .from('posts')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<PostRow>();
    if (!post) throw Object.assign(new Error('Không tìm thấy bài viết.'), { status: 404 });

    const isOwner = post.author_id === params.actor.id;
    const isAdmin = params.actor.role === 'admin';
    const isLeaderModerating =
      params.actor.role === 'leader' && post.author_system_role !== 'admin';

    if (!isOwner && !isAdmin && !isLeaderModerating) {
      throw Object.assign(new Error('Bạn không có quyền xóa bài viết của người khác.'), {
        status: 403,
      });
    }

    await admin.from('posts').delete().eq('id', params.id);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: isOwner ? 'Tác giả xóa bài viết' : 'Kiểm duyệt xóa bài viết',
      targetType: 'post',
      targetId: post.id,
      targetName: post.author_name,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) đã xóa bài viết của ${post.author_name}: "${post.content.slice(0, 60)}"`,
    });
  },

  async deleteComment(params: { actor: AuthUser; postId: string; commentId: string }): Promise<Post> {
    const admin = getSupabaseAdmin();
    const { data: comment } = await admin
      .from('post_comments')
      .select('*')
      .eq('id', params.commentId)
      .eq('post_id', params.postId)
      .maybeSingle<PostCommentRow>();
    if (!comment) throw Object.assign(new Error('Không tìm thấy bình luận.'), { status: 404 });

    const isOwner = comment.author_id === params.actor.id;
    const isAdmin = params.actor.role === 'admin';
    const isLeaderModerating =
      params.actor.role === 'leader' && comment.author_system_role !== 'admin';

    if (!isOwner && !isAdmin && !isLeaderModerating) {
      throw Object.assign(new Error('Bạn không có quyền xóa bình luận này.'), { status: 403 });
    }

    await admin.from('post_comments').delete().eq('id', params.commentId);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: isOwner ? 'Xóa bình luận cá nhân' : 'Kiểm duyệt xóa bình luận',
      targetType: 'comment',
      targetId: comment.id,
      targetName: comment.author_name,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) đã xóa bình luận của ${comment.author_name}.`,
    });

    return (await this.getPostById(params.postId))!;
  },

  // 1-1 Direct Messages (with seen_at read status)
  async listChatPeers(myId: string): Promise<ChatPeer[]> {
    const admin = getSupabaseAdmin();
    const [{ data: profiles }, { data: members }, { data: msgs }] = await Promise.all([
      admin.from('profiles').select('*').eq('locked', false).neq('id', myId).returns<ProfileRow[]>(),
      admin.from('members').select('user_id, role, accent_color').returns<Array<{ user_id: string | null; role: string; accent_color: 'blue' | 'violet' | 'indigo' | 'sky' }>>(),
      admin
        .from('direct_messages')
        .select('*')
        .or(`sender_id.eq.${myId},receiver_id.eq.${myId}`)
        .order('created_at', { ascending: true })
        .returns<DirectMessageRow[]>(),
    ]);

    const memberByUser = new Map(
      (members || []).filter((m) => m.user_id).map((m) => [m.user_id!, m])
    );

    const peers: ChatPeer[] = (profiles || []).map((u) => {
      const member = memberByUser.get(u.id);
      const convo = (msgs || []).filter(
        (m) =>
          (m.sender_id === myId && m.receiver_id === u.id) ||
          (m.sender_id === u.id && m.receiver_id === myId)
      );
      const last = convo[convo.length - 1];
      const unreadCount = convo.filter((m) => m.sender_id === u.id && !m.seen_at).length;

      return {
        id: u.id,
        name: u.name,
        username: u.username,
        email: u.email.endsWith('@users.to3-8c.local') ? '' : u.email,
        systemRole: u.role,
        roleTitle:
          member?.role ||
          u.role_title ||
          (u.role === 'admin'
            ? 'Quản trị viên'
            : u.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        accentColor: member?.accent_color || u.accent_color || (u.role === 'leader' ? 'violet' : 'blue'),
        avatarUrl: u.avatar_url || undefined,
        lastMessage: last
          ? last.content || (last.attachment ? `[Tệp] ${last.attachment.fileName}` : '')
          : undefined,
        lastMessageAt: last?.created_at,
        unreadCount,
        lastSeenAt: u.last_seen_at || undefined,
      };
    });

    return peers.sort((a, b) => {
      if (a.lastMessageAt && b.lastMessageAt) {
        return b.lastMessageAt.localeCompare(a.lastMessageAt);
      }
      if (a.lastMessageAt) return -1;
      if (b.lastMessageAt) return 1;
      return a.name.localeCompare(b.name, 'vi');
    });
  },

  async touchUserPresence(userId: string): Promise<string> {
    const admin = getSupabaseAdmin();
    const now = new Date().toISOString();
    await admin.from('profiles').update({ last_seen_at: now }).eq('id', userId);
    return now;
  },

  async listConversationPaginated(
    myId: string,
    peerId: string,
    options?: { limit?: number; before?: string }
  ): Promise<{ messages: DirectMessage[]; hasMore: boolean; nextCursor: string | null }> {
    const admin = getSupabaseAdmin();
    const limit = Math.min(Math.max(options?.limit || 30, 1), 100);

    // Mark incoming unread messages as seen when opening or refreshing recent conversation
    if (!options?.before) {
      const seenAt = new Date().toISOString();
      await admin
        .from('direct_messages')
        .update({ seen_at: seenAt })
        .eq('sender_id', peerId)
        .eq('receiver_id', myId)
        .is('seen_at', null);
    }

    let query = admin
      .from('direct_messages')
      .select('*')
      .or(
        `and(sender_id.eq.${myId},receiver_id.eq.${peerId}),and(sender_id.eq.${peerId},receiver_id.eq.${myId})`
      )
      .order('created_at', { ascending: false })
      .limit(limit + 1);

    if (options?.before) {
      query = query.lt('created_at', options.before);
    }

    const { data } = await query.returns<DirectMessageRow[]>();
    const rows = data || [];
    const hasMore = rows.length > limit;
    const sliced = rows.slice(0, limit).reverse();
    const messages = sliced.map(mapMessageRow);
    return {
      messages,
      hasMore,
      nextCursor: messages[0]?.createdAt || null,
    };
  },

  async listConversation(myId: string, peerId: string): Promise<DirectMessage[]> {
    const admin = getSupabaseAdmin();
    const seenAt = new Date().toISOString();
    await admin
      .from('direct_messages')
      .update({ seen_at: seenAt })
      .eq('sender_id', peerId)
      .eq('receiver_id', myId)
      .is('seen_at', null);

    const { data } = await admin
      .from('direct_messages')
      .select('*')
      .or(
        `and(sender_id.eq.${myId},receiver_id.eq.${peerId}),and(sender_id.eq.${peerId},receiver_id.eq.${myId})`
      )
      .order('created_at', { ascending: true })
      .returns<DirectMessageRow[]>();
    return (data || []).map(mapMessageRow);
  },

  async markMessagesSeen(myId: string, peerId: string): Promise<{ seenAt: string; updatedIds: string[] }> {
    const admin = getSupabaseAdmin();
    const seenAt = new Date().toISOString();
    const { data } = await admin
      .from('direct_messages')
      .update({ seen_at: seenAt })
      .eq('sender_id', peerId)
      .eq('receiver_id', myId)
      .is('seen_at', null)
      .select('id')
      .returns<Array<{ id: string }>>();
    return { seenAt, updatedIds: (data || []).map((r) => r.id) };
  },

  async getDirectMessageById(id: string): Promise<DirectMessage | null> {
    const admin = getSupabaseAdmin();
    const { data } = await admin
      .from('direct_messages')
      .select('*')
      .eq('id', id)
      .maybeSingle<DirectMessageRow>();
    return data ? mapMessageRow(data) : null;
  },

  async sendDirectMessage(params: {
    sender: AuthUser;
    receiverId: string;
    content: string;
    attachment?: ChatAttachment;
    replyTo?: MessageQuote;
    forwardedFrom?: MessageForwardInfo;
    clientRequestId?: string;
  }): Promise<DirectMessage> {
    const admin = getSupabaseAdmin();
    if (params.clientRequestId) {
      const { data: dup } = await admin
        .from('direct_messages')
        .select('*')
        .eq('sender_id', params.sender.id)
        .eq('client_request_id', params.clientRequestId)
        .maybeSingle<DirectMessageRow>();
      if (dup) return mapMessageRow(dup);
    }

    const { data: receiver } = await admin
      .from('profiles')
      .select('id, locked')
      .eq('id', params.receiverId)
      .maybeSingle<{ id: string; locked: boolean }>();
    if (!receiver || receiver.locked) {
      throw Object.assign(new Error('Người nhận không tồn tại hoặc đang bị khóa.'), { status: 404 });
    }

    const { data, error } = await admin
      .from('direct_messages')
      .insert({
        sender_id: params.sender.id,
        sender_name: params.sender.name,
        sender_system_role: params.sender.role,
        receiver_id: params.receiverId,
        content: params.content,
        attachment: params.attachment || null,
        reactions: {},
        reply_to: params.replyTo || null,
        forwarded_from: params.forwardedFrom || null,
        client_request_id: params.clientRequestId || null,
      })
      .select('*')
      .single<DirectMessageRow>();
    if (error || !data) throw new Error(error?.message || 'Không thể gửi tin nhắn.');
    return mapMessageRow(data);
  },

  async toggleDirectMessageReaction(params: {
    actor: AuthUser;
    messageId: string;
    emoji: string;
  }): Promise<DirectMessage> {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('direct_messages')
      .select('*')
      .eq('id', params.messageId)
      .maybeSingle<DirectMessageRow>();
    if (!existing) {
      throw Object.assign(new Error('Không tìm thấy tin nhắn.'), { status: 404 });
    }
    if (existing.sender_id !== params.actor.id && existing.receiver_id !== params.actor.id) {
      throw Object.assign(new Error('Bạn không có quyền thả cảm xúc vào tin nhắn này.'), { status: 403 });
    }

    const nextReactions: Record<string, string[]> = {};
    if (existing.reactions && typeof existing.reactions === 'object') {
      for (const [k, v] of Object.entries(existing.reactions)) {
        if (Array.isArray(v) && v.length > 0) {
          nextReactions[k] = [...v];
        }
      }
    }

    const currentList = nextReactions[params.emoji] || [];
    if (currentList.includes(params.actor.id)) {
      const filtered = currentList.filter((uid) => uid !== params.actor.id);
      if (filtered.length > 0) {
        nextReactions[params.emoji] = filtered;
      } else {
        delete nextReactions[params.emoji];
      }
    } else {
      nextReactions[params.emoji] = [...currentList, params.actor.id];
    }

    const { data: updated, error } = await admin
      .from('direct_messages')
      .update({ reactions: nextReactions })
      .eq('id', params.messageId)
      .select('*')
      .single<DirectMessageRow>();
    if (error || !updated) {
      throw new Error(error?.message || 'Không thể cập nhật cảm xúc.');
    }
    return mapMessageRow(updated);
  },

  // Members
  async listMembers(): Promise<MemberProfile[]> {
    const admin = getSupabaseAdmin();
    const { data } = await admin
      .from('members')
      .select('*')
      .order('joined_at', { ascending: true })
      .returns<MemberRow[]>();
    return (data || []).map(mapMemberRow);
  },

  async createMember(params: {
    actor: AuthUser;
    name: string;
    role: string;
    subjects: string[];
    bio: string;
    motto: string;
    achievements: string[];
  }): Promise<MemberProfile> {
    const admin = getSupabaseAdmin();
    const { count } = await admin.from('members').select('id', { count: 'exact', head: true });
    const codeNum = String((count || 0) + 1).padStart(2, '0');
    const studentCode = `8C-03${codeNum}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    const colors = ['blue', 'violet', 'indigo', 'sky'] as const;
    const accentColor = colors[(count || 0) % colors.length];

    const { data, error } = await admin
      .from('members')
      .insert({
        name: params.name,
        role: params.role,
        system_role: 'member',
        student_code: studentCode,
        subjects: params.subjects,
        bio: params.bio,
        motto: params.motto,
        achievements: params.achievements,
        accent_color: accentColor,
      })
      .select('*')
      .single<MemberRow>();
    if (error || !data) throw new Error(error?.message || 'Không thể thêm thành viên.');

    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Thêm hồ sơ thành viên',
      targetType: 'member',
      targetId: data.id,
      targetName: data.name,
      details: `Admin đã thêm hồ sơ thành viên ${data.name}.`,
    });

    return mapMemberRow(data);
  },

  async updateMember(params: {
    actor: AuthUser;
    id: string;
    name?: string;
    role?: string;
    bio?: string;
    motto?: string;
    subjects?: string[];
    avatarUrl?: string | null;
    accentColor?: 'blue' | 'violet' | 'indigo' | 'sky';
    preferences?: UserPreferences;
  }): Promise<MemberProfile> {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('members')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<MemberRow>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy thành viên.'), { status: 404 });

    const isOwner = existing.user_id === params.actor.id;
    const isAdmin = params.actor.role === 'admin';
    if (!isOwner && !isAdmin) {
      throw Object.assign(new Error('Bạn chỉ có thể chỉnh sửa hồ sơ cá nhân của chính mình.'), {
        status: 403,
      });
    }

    const updates: Record<string, unknown> = {};
    if (params.name && params.name.trim().length >= 2) updates.name = params.name.trim();
    if (params.role && params.role.trim()) updates.role = params.role.trim();
    if (typeof params.bio === 'string') updates.bio = params.bio;
    if (typeof params.motto === 'string') updates.motto = params.motto;
    if (Array.isArray(params.subjects) && params.subjects.length > 0) {
      updates.subjects = params.subjects.slice(0, 6);
    }
    if (params.avatarUrl !== undefined) {
      updates.avatar_url = params.avatarUrl || null;
    }
    if (params.accentColor) {
      updates.accent_color = params.accentColor;
    }

    let updated: MemberRow = existing;
    if (Object.keys(updates).length > 0) {
      const { data: memberUpd, error } = await admin
        .from('members')
        .update(updates)
        .eq('id', params.id)
        .select('*')
        .single<MemberRow>();
      if (error || !memberUpd) throw new Error(error?.message || 'Không thể cập nhật hồ sơ.');
      updated = memberUpd;
    }

    if (updated.user_id) {
      const profileUpdates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      if (updates.name) profileUpdates.name = updates.name;
      if (updates.role) profileUpdates.role_title = updates.role;
      if (updates.bio !== undefined) profileUpdates.bio = updates.bio;
      if (updates.motto !== undefined) profileUpdates.motto = updates.motto;
      if (updates.subjects) profileUpdates.subjects = updates.subjects;
      if (updates.avatar_url !== undefined) profileUpdates.avatar_url = updates.avatar_url;
      if (updates.accent_color) profileUpdates.accent_color = updates.accent_color;
      if (params.preferences) profileUpdates.preferences = params.preferences;

      await admin.from('profiles').update(profileUpdates).eq('id', updated.user_id);

      // Propagate author name change to posts/comments/announcements so UI stays consistent
      if (updates.name) {
        await Promise.all([
          admin.from('posts').update({ author_name: updates.name }).eq('author_id', updated.user_id),
          admin
            .from('post_comments')
            .update({ author_name: updates.name })
            .eq('author_id', updated.user_id),
          admin
            .from('announcements')
            .update({ author_name: updates.name })
            .eq('author_id', updated.user_id),
        ]);
      }
    }

    return mapMemberRow(updated);
  },

  async updateUserPreferences(userId: string, preferences: UserPreferences): Promise<UserPreferences> {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('profiles')
      .update({
        preferences,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId)
      .select('preferences')
      .single<{ preferences: UserPreferences }>();
    if (error || !data) throw new Error(error?.message || 'Không thể lưu cài đặt cá nhân.');
    return data.preferences || {};
  },

  // Form Drafts (Auto Save across reloads/devices)
  async getDraft(userId: string, draftKey: string): Promise<{ payload: unknown; updatedAt: string } | null> {
    const admin = getSupabaseAdmin();
    const { data } = await admin
      .from('form_drafts')
      .select('payload, updated_at')
      .eq('user_id', userId)
      .eq('draft_key', draftKey)
      .maybeSingle<{ payload: unknown; updated_at: string }>();
    if (!data) return null;
    return { payload: data.payload, updatedAt: data.updated_at };
  },

  async saveDraft(
    userId: string,
    draftKey: string,
    payload: unknown
  ): Promise<{ payload: unknown; updatedAt: string }> {
    const admin = getSupabaseAdmin();
    const now = new Date().toISOString();
    const { data, error } = await admin
      .from('form_drafts')
      .upsert(
        {
          user_id: userId,
          draft_key: draftKey,
          payload,
          updated_at: now,
        },
        { onConflict: 'user_id,draft_key' }
      )
      .select('payload, updated_at')
      .single<{ payload: unknown; updated_at: string }>();
    if (error || !data) throw new Error(error?.message || 'Không thể tự động lưu bản nháp.');
    return { payload: data.payload, updatedAt: data.updated_at };
  },

  async deleteDraft(userId: string, draftKey: string) {
    const admin = getSupabaseAdmin();
    await admin.from('form_drafts').delete().eq('user_id', userId).eq('draft_key', draftKey);
  },

  async deleteMember(params: { actor: AuthUser; id: string }) {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('members')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<MemberRow>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy thành viên.'), { status: 404 });

    if (existing.user_id === params.actor.id) {
      throw Object.assign(new Error('Không thể tự xóa hồ sơ của mình.'), { status: 400 });
    }

    await admin.from('members').delete().eq('id', params.id);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Xóa hồ sơ thành viên',
      targetType: 'member',
      targetId: existing.id,
      targetName: existing.name,
      details: `Admin đã xóa hồ sơ thành viên ${existing.name}.`,
    });
  },

  // Documents
  async listDocuments(options?: { limit?: number; offset?: number }): Promise<StudyDocument[]> {
    const admin = getSupabaseAdmin();
    let query = admin.from('documents').select('*').order('created_at', { ascending: false });
    if (options?.limit && options.limit > 0) {
      const from = Math.max(0, options.offset || 0);
      query = query.range(from, from + options.limit - 1);
    }
    const { data } = await query.returns<DocumentRow[]>();
    return (data || []).map(mapDocumentRow);
  },

  async createDocument(params: {
    actor: AuthUser;
    title: string;
    description: string;
    subject: DocumentSubject;
    format: DocumentFormat;
    fileName: string;
    fileSize: string;
    uploadedFilePath?: string;
    previewContent: string;
    clientRequestId?: string;
  }): Promise<StudyDocument> {
    const admin = getSupabaseAdmin();
    if (params.clientRequestId) {
      const { data: dup } = await admin
        .from('documents')
        .select('*')
        .eq('author_id', params.actor.id)
        .eq('client_request_id', params.clientRequestId)
        .maybeSingle<DocumentRow>();
      if (dup) return mapDocumentRow(dup);
    }

    const { data, error } = await admin
      .from('documents')
      .insert({
        title: params.title,
        description: params.description,
        subject: params.subject,
        format: params.format,
        file_name: params.fileName,
        file_size: params.fileSize,
        uploaded_file_path: params.uploadedFilePath || null,
        preview_content: params.previewContent,
        author_id: params.actor.id,
        author_name: params.actor.name,
        author_system_role: params.actor.role,
        downloads: 0,
        client_request_id: params.clientRequestId || null,
      })
      .select('*')
      .single<DocumentRow>();
    if (error || !data) throw new Error(error?.message || 'Không thể chia sẻ tài liệu.');
    return mapDocumentRow(data);
  },

  async downloadDocument(id: string): Promise<{ doc: StudyDocument; downloads: number }> {
    const admin = getSupabaseAdmin();
    const { data: doc } = await admin
      .from('documents')
      .select('*')
      .eq('id', id)
      .maybeSingle<DocumentRow>();
    if (!doc) throw Object.assign(new Error('Không tìm thấy tài liệu.'), { status: 404 });

    const { data: newCount } = await admin.rpc('increment_document_downloads', { doc_id: id });
    const downloads = typeof newCount === 'number' ? newCount : doc.downloads + 1;
    return { doc: mapDocumentRow({ ...doc, downloads }), downloads };
  },

  async deleteDocument(params: { actor: AuthUser; id: string }) {
    const admin = getSupabaseAdmin();
    const { data: doc } = await admin
      .from('documents')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<DocumentRow>();
    if (!doc) throw Object.assign(new Error('Không tìm thấy tài liệu.'), { status: 404 });

    const isOwner = doc.author_id === params.actor.id;
    const isMod = params.actor.role === 'admin' || params.actor.role === 'leader';
    if (!isOwner && !isMod) {
      throw Object.assign(new Error('Bạn không có quyền xóa tài liệu này.'), { status: 403 });
    }

    await admin.from('documents').delete().eq('id', params.id);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Xóa tài liệu học tập',
      targetType: 'document',
      targetId: doc.id,
      targetName: doc.title,
      details: `${params.actor.name} (${params.actor.role.toUpperCase()}) đã xóa tài liệu "${doc.title}".`,
    });
  },

  // Gallery
  async listGallery(options?: { limit?: number; offset?: number }): Promise<GalleryItem[]> {
    const admin = getSupabaseAdmin();
    let query = admin.from('gallery').select('*').order('captured_at', { ascending: false });
    if (options?.limit && options.limit > 0) {
      const from = Math.max(0, options.offset || 0);
      query = query.range(from, from + options.limit - 1);
    }
    const { data } = await query.returns<GalleryRow[]>();
    return (data || []).map(mapGalleryRow);
  },

  async createGalleryItem(params: {
    actor: AuthUser;
    title: string;
    description: string;
    eventTag: string;
    imageUrl: string;
    photographer: string;
    clientRequestId?: string;
  }): Promise<GalleryItem> {
    const admin = getSupabaseAdmin();
    if (params.clientRequestId) {
      const { data: dup } = await admin
        .from('gallery')
        .select('*')
        .eq('author_id', params.actor.id)
        .eq('client_request_id', params.clientRequestId)
        .maybeSingle<GalleryRow>();
      if (dup) return mapGalleryRow(dup);
    }

    const { data, error } = await admin
      .from('gallery')
      .insert({
        title: params.title,
        description: params.description,
        event_tag: params.eventTag,
        image_url: params.imageUrl,
        photographer: params.photographer,
        author_id: params.actor.id,
        client_request_id: params.clientRequestId || null,
      })
      .select('*')
      .single<GalleryRow>();
    if (error || !data) throw new Error(error?.message || 'Không thể lưu ảnh vào thư viện.');
    return mapGalleryRow(data);
  },

  async deleteGalleryItem(params: { actor: AuthUser; id: string }) {
    const admin = getSupabaseAdmin();
    const { data: existing } = await admin
      .from('gallery')
      .select('*')
      .eq('id', params.id)
      .maybeSingle<GalleryRow>();
    if (!existing) throw Object.assign(new Error('Không tìm thấy ảnh.'), { status: 404 });

    await admin.from('gallery').delete().eq('id', params.id);
    await appendSupabaseAuditLog({
      actorId: params.actor.id,
      actorName: params.actor.name,
      actorRole: params.actor.role,
      action: 'Xóa ảnh thư viện',
      targetType: 'system',
      targetId: existing.id,
      targetName: existing.title,
      details: `${params.actor.name} đã xóa ảnh "${existing.title}".`,
    });
  },

  /**
   * Uploads file buffer to Supabase Storage (`uploads` for portal/public assets, `private-attachments` for private DM attachments).
   */
  async uploadToStorageStrict(params: {
    scope: 'portal' | 'dm';
    userId: string;
    fileName: string;
    buffer: Buffer;
    mimeType: string;
  }): Promise<{ url: string; storagePath: string }> {
    const admin = getSupabaseAdmin();
    const bucket = params.scope === 'dm' ? 'private-attachments' : 'uploads';
    const storagePath =
      params.scope === 'dm'
        ? `dm/${params.userId}/${params.fileName}`
        : `portal/${params.fileName}`;

    const { error } = await admin.storage.from(bucket).upload(storagePath, params.buffer, {
      contentType: params.mimeType || 'application/octet-stream',
      upsert: false,
    });
    if (error) {
      throw Object.assign(
        new Error(
          `Không thể tải tệp lên Supabase Storage (${bucket}): ${error.message}. Hãy kiểm tra bạn đã tạo bucket "${bucket}" trong Supabase Storage chưa.`
        ),
        { status: 500 }
      );
    }

    if (params.scope === 'dm') {
      const { data: signedData, error: signErr } = await admin.storage
        .from(bucket)
        .createSignedUrl(storagePath, 60 * 60 * 24 * 7);
      if (signErr || !signedData?.signedUrl) {
        throw Object.assign(new Error('Không thể tạo liên kết bảo mật cho tệp tin nhắn riêng.'), {
          status: 500,
        });
      }
      return { url: signedData.signedUrl, storagePath: `${bucket}:${storagePath}` };
    }

    const { data } = admin.storage.from(bucket).getPublicUrl(storagePath);
    if (!data?.publicUrl) {
      throw Object.assign(new Error('Không thể lấy đường dẫn công khai từ Supabase Storage.'), {
        status: 500,
      });
    }
    return { url: data.publicUrl, storagePath: `${bucket}:${storagePath}` };
  },

  async createDirectUploadUrl(params: {
    scope: 'portal' | 'dm';
    userId: string;
    fileName: string;
  }): Promise<{
    signedUploadUrl: string;
    token: string;
    storagePath: string;
    readUrl: string;
  }> {
    const admin = getSupabaseAdmin();
    const bucket = params.scope === 'dm' ? 'private-attachments' : 'uploads';
    const objectPath =
      params.scope === 'dm'
        ? `dm/${params.userId}/${params.fileName}`
        : `portal/${params.fileName}`;

    const { data, error } = await admin.storage
      .from(bucket)
      .createSignedUploadUrl(objectPath, { upsert: false });
    if (error || !data?.signedUrl) {
      throw Object.assign(
        new Error(
          `Không thể khởi tạo liên kết tải lên trực tiếp (${bucket}): ${error?.message || 'Lỗi Storage'}`
        ),
        { status: 500 }
      );
    }

    let readUrl = '';
    if (params.scope === 'dm') {
      const { data: signedRead } = await admin.storage
        .from(bucket)
        .createSignedUrl(objectPath, 60 * 60 * 24 * 7);
      readUrl = signedRead?.signedUrl || '';
    } else {
      readUrl = admin.storage.from(bucket).getPublicUrl(objectPath).data?.publicUrl || '';
    }

    return {
      signedUploadUrl: data.signedUrl,
      token: data.token,
      storagePath: `${bucket}:${objectPath}`,
      readUrl,
    };
  },

  async createSignedStorageDownload(
    storedPath: string,
    downloadName: string
  ): Promise<string | null> {
    const admin = getSupabaseAdmin();
    if (storedPath.startsWith('https://')) {
      return storedPath;
    }
    let bucket = 'uploads';
    let objectPath = storedPath;
    if (storedPath.startsWith('uploads:')) {
      bucket = 'uploads';
      objectPath = storedPath.slice('uploads:'.length);
    } else if (storedPath.startsWith('private-attachments:')) {
      bucket = 'private-attachments';
      objectPath = storedPath.slice('private-attachments:'.length);
    } else if (!storedPath.includes('/')) {
      objectPath = `portal/${storedPath}`;
    }

    const { data, error } = await admin.storage
      .from(bucket)
      .createSignedUrl(objectPath, 300, { download: downloadName });
    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  },

  async tryUploadToStorage(fileName: string, buffer: Buffer, mimeType: string): Promise<string | null> {
    try {
      const res = await this.uploadToStorageStrict({
        scope: 'portal',
        userId: 'system',
        fileName,
        buffer,
        mimeType,
      });
      return res.url;
    } catch {
      return null;
    }
  },

  /**
   * Idempotent migration from data/store.json into Supabase (never deletes existing data).
   */
  async migrateLocalStoreToSupabase(actor?: AuthUser): Promise<{
    migratedMembers: number;
    migratedAnnouncements: number;
    migratedDocuments: number;
    migratedGallery: number;
    note: string;
  }> {
    const admin = getSupabaseAdmin();
    const storeFile = path.resolve(process.cwd(), 'data', 'store.json');
    const localState = fs.existsSync(storeFile)
      ? store.getState()
      : store.getState();

    let migratedMembers = 0;
    let migratedAnnouncements = 0;
    let migratedDocuments = 0;
    let migratedGallery = 0;

    // 1. Migrate members by student_code (preserve existing)
    const { data: existingMembers } = await admin
      .from('members')
      .select('student_code')
      .returns<Array<{ student_code: string }>>();
    const existingCodes = new Set((existingMembers || []).map((m) => m.student_code));

    for (const m of localState.members) {
      if (!existingCodes.has(m.studentCode)) {
        const { error } = await admin.from('members').insert({
          name: m.name,
          role: m.role,
          system_role: m.systemRole,
          student_code: m.studentCode,
          subjects: m.subjects,
          bio: m.bio,
          motto: m.motto,
          achievements: m.achievements,
          accent_color: m.accentColor,
          is_leader: Boolean(m.isLeader),
          joined_at: m.joinedAt,
        });
        if (!error) migratedMembers++;
      }
    }

    // 2. Migrate announcements (matching title + created_at)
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
          author_id: null,
          author_name: a.authorName,
          author_role: a.authorSystemRole,
          created_at: a.createdAt,
        });
        if (!error) migratedAnnouncements++;
      }
    }

    // 3. Migrate documents
    const { data: existingDocs } = await admin
      .from('documents')
      .select('title, file_name')
      .returns<Array<{ title: string; file_name: string }>>();
    const docKeys = new Set((existingDocs || []).map((d) => `${d.title}|${d.file_name}`));

    for (const d of localState.documents) {
      const key = `${d.title}|${d.fileName}`;
      if (!docKeys.has(key)) {
        const { error } = await admin.from('documents').insert({
          title: d.title,
          description: d.description,
          subject: d.subject,
          format: d.format,
          file_name: d.fileName,
          file_size: d.fileSize,
          uploaded_file_path: d.uploadedFilePath || null,
          preview_content: d.previewContent,
          author_id: null,
          author_name: d.authorName,
          author_system_role: d.authorSystemRole,
          downloads: d.downloads,
          created_at: d.createdAt,
        });
        if (!error) migratedDocuments++;
      }
    }

    // 4. Migrate gallery
    const { data: existingGallery } = await admin
      .from('gallery')
      .select('title, image_url')
      .returns<Array<{ title: string; image_url: string }>>();
    const galKeys = new Set((existingGallery || []).map((g) => `${g.title}|${g.image_url}`));

    for (const g of localState.gallery) {
      const key = `${g.title}|${g.imageUrl}`;
      if (!galKeys.has(key)) {
        const { error } = await admin.from('gallery').insert({
          title: g.title,
          description: g.description,
          event_tag: g.eventTag,
          image_url: g.imageUrl,
          photographer: g.photographer,
          author_id: null,
          captured_at: g.capturedAt,
        });
        if (!error) migratedGallery++;
      }
    }

    if (actor) {
      await appendSupabaseAuditLog({
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Chuyển dữ liệu sang Supabase',
        targetType: 'system',
        details: `Đã chuyển ${migratedMembers} thành viên, ${migratedAnnouncements} thông báo, ${migratedDocuments} tài liệu, ${migratedGallery} ảnh sang Supabase.`,
      });
    }

    return {
      migratedMembers,
      migratedAnnouncements,
      migratedDocuments,
      migratedGallery,
      note: 'Tài khoản chứa mật khẩu băm scrypt cục bộ cần được Admin tạo lại hoặc xác nhận mật khẩu lần đầu trên Supabase Auth để đảm bảo bảo mật.',
    };
  },
};

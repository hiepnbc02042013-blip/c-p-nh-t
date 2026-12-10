import crypto from 'crypto';
import dotenv from 'dotenv';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import {
  askT3Assistant,
  askT3AssistantStream,
  suggestPostContent,
  summarizeAnnouncement,
} from './ai.ts';
import {
  type AuthRequest,
  hashPassword,
  isEnvAdminConfigured,
  needsAdminSetup,
  optionalAuth,
  requireAdmin,
  requireAuth,
  requireLeaderOrAdmin,
  signToken,
  verifyConstantTime,
  verifyPassword,
} from './auth.ts';
import { supabaseData } from './dataModules.ts';
import {
  getDataRevision,
  getServerBuildId,
  markDataMutated,
  scheduleSilentRepublishSync,
} from './republishSync.ts';
import { store, UPLOAD_DIR, type StoreSchema } from './store.ts';
import {
  getMissingSupabaseEnvVars,
  getSupabasePublicConfig,
  isServerlessRuntime,
  isSupabaseConfigured,
} from './supabase.ts';
import {
  DM_REACTION_EMOJIS,
  type AnnouncementCategory,
  type AuthUser,
  type ChatAttachment,
  type ChatPeer,
  type DirectMessage,
  type DocumentFormat,
  type DocumentSubject,
  type ManagedUserAccount,
  type MessageForwardInfo,
  type MessageQuote,
  type ReactionType,
  type UserPreferences,
  type UserRole,
} from '../src/types.ts';

dotenv.config();

const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const ALLOWED_VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const ALLOWED_DOC_EXT = new Set(['.pdf', '.doc', '.docx', '.ppt', '.pptx', '.txt', '.md']);
const VALID_DM_REACTION_EMOJIS = new Set<string>(DM_REACTION_EMOJIS);
const MAX_IMAGE_OR_DOC_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const VALID_CATEGORIES = new Set<AnnouncementCategory>([
  'Học tập',
  'Hoạt động',
  'Lịch kiểm tra',
  'Khẩn cấp',
]);
const VALID_SUBJECTS = new Set<DocumentSubject>([
  'Toán học',
  'Ngữ văn',
  'Tiếng Anh',
  'Khoa học tự nhiên',
  'Lịch sử & Địa lí',
  'Tin học',
]);
const VALID_FORMATS = new Set<DocumentFormat>(['PDF', 'Word', 'PowerPoint']);
const VALID_REACTIONS = new Set<ReactionType>(['like', 'heart', 'clap']);
const VALID_ACCENT_COLORS = new Set(['blue', 'violet', 'indigo', 'sky'] as const);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sanitizeText(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function sanitizeDraftKey(raw: string): string | null {
  const key = raw.trim();
  if (!/^[a-zA-Z0-9:_-]{1,80}$/.test(key)) return null;
  return key;
}

function sanitizeClientRequestId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return undefined;
  return trimmed;
}

function parsePositiveInt(val: unknown, fallback: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function isSafeImageUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/src/assets/images/') || url.startsWith('/api/uploads/')) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return true;
    }
    if (parsed.hostname.endsWith('.netlify.app')) {
      return true;
    }
    const configuredUrls = [
      process.env.APP_URL,
      process.env.URL,
      process.env.DEPLOY_PRIME_URL,
    ].filter((u): u is string => Boolean(u && u.startsWith('http')));
    for (const allowed of configuredUrls) {
      if (new URL(allowed).origin === parsed.origin) return true;
    }
  } catch {
    return false;
  }
  return false;
}

// Lightweight sliding-window rate limiter per IP / authenticated user
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function createRateLimiter(bucketName: string, maxRequests: number, windowMs: number) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    const actorKey =
      req.user?.id ||
      req.ip ||
      (typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0]?.trim()
        : 'unknown');
    const key = `${bucketName}:${actorKey}`;
    const now = Date.now();
    const existing = rateBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (existing.count >= maxRequests) {
      const retrySeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySeconds));
      return res.status(429).json({
        error: `Bạn thao tác quá nhanh. Vui lòng thử lại sau ${retrySeconds} giây.`,
      });
    }
    existing.count += 1;
    next();
  };
}

function toLocalAuthUser(
  u: {
    id: string;
    name: string;
    username?: string;
    email: string;
    role: UserRole;
    memberId?: string;
    avatarUrl?: string;
    preferences?: UserPreferences;
  },
  members: Array<{
    id: string;
    avatarUrl?: string;
    accentColor?: 'blue' | 'violet' | 'indigo' | 'sky';
  }>
): AuthUser {
  const member = members.find((m) => m.id === u.memberId);
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    email: u.email,
    role: u.role,
    memberId: u.memberId,
    avatarUrl: u.avatarUrl || member?.avatarUrl,
    accentColor: member?.accentColor || (u.role === 'leader' ? 'violet' : 'blue'),
    preferences: u.preferences || {},
  };
}

function ensureAdminRecord(draft: StoreSchema, adminName: string) {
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
      passwordHash: draft.adminCredentialHash || hashPassword(crypto.randomBytes(24).toString('hex')),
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
}

function isMimeCompatibleWithExt(ext: string, mimetype: string): boolean {
  const mime = (mimetype || '').toLowerCase();
  if (!mime || mime === 'application/octet-stream') return true;
  if (ALLOWED_IMAGE_EXT.has(ext)) {
    return mime.startsWith('image/');
  }
  if (ALLOWED_VIDEO_EXT.has(ext)) {
    return mime.startsWith('video/') || mime === 'application/mp4';
  }
  if (ALLOWED_DOC_EXT.has(ext)) {
    return (
      mime.includes('pdf') ||
      mime.includes('word') ||
      mime.includes('document') ||
      mime.includes('powerpoint') ||
      mime.includes('presentation') ||
      mime.startsWith('text/') ||
      mime.includes('msword')
    );
  }
  return false;
}

function getUploadKindForExt(ext: string): 'image' | 'video' | 'document' {
  if (ALLOWED_IMAGE_EXT.has(ext)) return 'image';
  if (ALLOWED_VIDEO_EXT.has(ext)) return 'video';
  return 'document';
}

function isSafeAttachmentUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/api/uploads/')) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeChatAttachment(raw: unknown): ChatAttachment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.url !== 'string' || !isSafeAttachmentUrl(candidate.url)) {
    return undefined;
  }
  const kind: ChatAttachment['kind'] =
    candidate.kind === 'image'
      ? 'image'
      : candidate.kind === 'video'
        ? 'video'
        : 'document';
  const posterUrl =
    typeof candidate.posterUrl === 'string' && isSafeAttachmentUrl(candidate.posterUrl)
      ? candidate.posterUrl.slice(0, 800)
      : undefined;
  return {
    url: candidate.url.slice(0, 800),
    fileName: sanitizeText(candidate.fileName, 160) || 'tep-dinh-kem',
    fileSize: sanitizeText(candidate.fileSize, 32) || '',
    kind,
    ...(posterUrl ? { posterUrl } : {}),
    ...(typeof candidate.mimeType === 'string' && candidate.mimeType
      ? { mimeType: sanitizeText(candidate.mimeType, 80) }
      : {}),
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (
      (ALLOWED_IMAGE_EXT.has(ext) || ALLOWED_VIDEO_EXT.has(ext) || ALLOWED_DOC_EXT.has(ext)) &&
      isMimeCompatibleWithExt(ext, file.mimetype)
    ) {
      cb(null, true);
    } else {
      cb(
        new Error(
          'Định dạng tệp không hợp lệ. Chỉ chấp nhận ảnh (JPG/PNG/WEBP/GIF), video (MP4/WEBM/MOV) hoặc tài liệu (PDF/Word/PowerPoint/TXT).'
        )
      );
    }
  },
});

export interface CreateApiAppOptions {
  onDirectMessageCreated?: (msg: DirectMessage) => void;
  onDirectMessageUpdated?: (msg: DirectMessage) => void;
  onDirectMessagesSeen?: (payload: {
    seenByUserId: string;
    peerId: string;
    seenAt: string;
    updatedIds: string[];
  }) => void;
}

export function createApiApp(options: CreateApiAppOptions = {}): Express {
  const app = express();
  const broadcastChatMessage = options.onDirectMessageCreated || (() => {});
  const broadcastChatUpdated = options.onDirectMessageUpdated || (() => {});
  const broadcastChatSeen = options.onDirectMessagesSeen || (() => {});

  // Trigger non-blocking background data reconciliation when server starts / republishes
  void scheduleSilentRepublishSync();

  const authRateLimit = createRateLimiter('auth', 25, 60_000);
  const messageRateLimit = createRateLimiter('dm', 30, 30_000);
  const aiRateLimit = createRateLimiter('ai', 15, 60_000);
  const uploadRateLimit = createRateLimiter('upload', 20, 60_000);

  // Normalize Netlify Function path prefix if invoked directly as /.netlify/functions/api/*
  app.use((req, _res, next) => {
    if (req.url.startsWith('/.netlify/functions/api')) {
      const rest = req.url.slice('/.netlify/functions/api'.length);
      req.url = `/api${rest.startsWith('/') ? rest : rest ? `/${rest}` : ''}`;
    }
    next();
  });

  // Origin-validated CORS headers
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  // Silently track successful dataset mutations for background revision sync
  app.use('/api', (req, res, next) => {
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS' &&
      req.path !== '/presence/ping' &&
      !req.path.startsWith('/ai/')
    ) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 400) {
          markDataMutated();
        }
      });
    }
    next();
  });

  // Health & deployment diagnostics (no secrets exposed)
  app.get('/api/health', async (_req, res) => {
    void scheduleSilentRepublishSync();
    const missingSupabase = getMissingSupabaseEnvVars();
    const geminiKey = process.env.GEMINI_API_KEY?.trim();
    const aiConfigured = Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY');
    const dataRevision = await getDataRevision().catch(() => 'unknown');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: !isServerlessRuntime() || isSupabaseConfigured(),
      runtime: isServerlessRuntime() ? 'netlify-serverless' : 'node-server',
      supabaseConfigured: isSupabaseConfigured(),
      missingSupabaseEnvVars: missingSupabase,
      aiConfigured,
      buildId: getServerBuildId(),
      dataRevision,
    });
  });

  // Public Supabase client configuration (never returns SUPABASE_SERVICE_ROLE_KEY)
  app.get('/api/config/public', (_req, res) => {
    res.json(getSupabasePublicConfig());
  });

  // Enforce Supabase configuration on serverless runtimes (no silent ephemeral JSON fallback)
  app.use('/api', (req, res, next) => {
    if (
      req.path === '/health' ||
      req.path === '/config/public' ||
      req.path.startsWith('/ai/')
    ) {
      return next();
    }
    if (isServerlessRuntime() && !isSupabaseConfigured()) {
      const missing = getMissingSupabaseEnvVars();
      return res.status(503).json({
        error: `Hệ thống đang chạy ở chế độ Serverless Netlify nhưng chưa cấu hình đủ biến môi trường Supabase (${missing.join(', ')}). Vui lòng thiết lập trong Netlify Site settings > Environment variables.`,
        missingEnvVars: missing,
      });
    }
    next();
  });

  // Serve locally uploaded files safely when running in local preview mode
  app.get('/api/uploads/:filename', (req, res) => {
    if (isServerlessRuntime()) {
      return res.status(404).json({
        error: 'Tệp cục bộ không khả dụng trên môi trường serverless. Vui lòng sử dụng Supabase Storage.',
      });
    }
    const base = path.basename(req.params.filename);
    const resolved = path.resolve(UPLOAD_DIR, base);
    if (!resolved.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'Không tìm thấy tệp.' });
    }
    res.sendFile(resolved);
  });

  // Stats
  app.get('/api/stats', async (_req, res) => {
    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.getStats());
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải thống kê.' });
      }
    }
    res.json(store.getStats());
  });

  // Online Presence Heartbeat
  app.post('/api/presence/ping', requireAuth, async (req: AuthRequest, res) => {
    if (isSupabaseConfigured()) {
      try {
        const lastSeenAt = await supabaseData.touchUserPresence(req.user!.id);
        return res.json({ lastSeenAt });
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể cập nhật trạng thái trực tuyến.' });
      }
    }
    const now = new Date().toISOString();
    await store.mutate((draft) => {
      const u = draft.users.find((item) => item.id === req.user!.id);
      if (u) u.lastSeenAt = now;
    });
    res.json({ lastSeenAt: now });
  });

  // Auth Routes
  app.get('/api/auth/me', requireAuth, (req: AuthRequest, res) => {
    if (isSupabaseConfigured()) {
      return res.json({ user: req.user });
    }
    const state = store.getState();
    const localUser = state.users.find((u) => u.id === req.user!.id);
    if (!localUser) {
      return res.json({ user: req.user });
    }
    res.json({ user: toLocalAuthUser(localUser, state.members) });
  });

  app.patch('/api/auth/preferences', requireAuth, async (req: AuthRequest, res) => {
    const raw = req.body || {};
    const preferences: UserPreferences = {
      compactView: Boolean(raw.compactView),
      soundAlerts: Boolean(raw.soundAlerts),
      realtimeToasts: raw.realtimeToasts === undefined ? true : Boolean(raw.realtimeToasts),
      saveAiHistory: Boolean(raw.saveAiHistory),
    };

    if (isSupabaseConfigured()) {
      try {
        const saved = await supabaseData.updateUserPreferences(req.user!.id, preferences);
        return res.json({ preferences: saved });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể lưu cài đặt cá nhân.' });
      }
    }

    const saved = await store.mutate((draft) => {
      const target = draft.users.find((u) => u.id === req.user!.id);
      if (!target) return null;
      target.preferences = preferences;
      target.updatedAt = new Date().toISOString();
      return target.preferences;
    });
    if (!saved) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }
    res.json({ preferences: saved });
  });

  // Server-backed Form Drafts (Auto-Save & Cross-Device Recovery)
  app.get('/api/drafts/:key', requireAuth, async (req: AuthRequest, res) => {
    const draftKey = sanitizeDraftKey(req.params.key || '');
    if (!draftKey) {
      return res.status(400).json({ error: 'Khóa bản nháp không hợp lệ.' });
    }
    if (isSupabaseConfigured()) {
      try {
        const draft = await supabaseData.getDraft(req.user!.id, draftKey);
        return res.json({ draft });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể tải bản nháp.' });
      }
    }
    const userDrafts = store.getState().drafts?.[req.user!.id];
    const entry = userDrafts?.[draftKey] || null;
    res.json({ draft: entry });
  });

  app.put('/api/drafts/:key', requireAuth, async (req: AuthRequest, res) => {
    const draftKey = sanitizeDraftKey(req.params.key || '');
    if (!draftKey) {
      return res.status(400).json({ error: 'Khóa bản nháp không hợp lệ.' });
    }
    const payload = req.body?.payload;
    if (payload === undefined || typeof payload !== 'object' || payload === null) {
      return res.status(400).json({ error: 'Dữ liệu bản nháp không hợp lệ.' });
    }
    const serialized = JSON.stringify(payload);
    if (serialized.length > 32768) {
      return res.status(400).json({ error: 'Nội dung bản nháp vượt quá giới hạn cho phép.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const saved = await supabaseData.saveDraft(req.user!.id, draftKey, payload);
        return res.json({ draft: saved });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể lưu bản nháp.' });
      }
    }

    const now = new Date().toISOString();
    const saved = await store.mutate((draft) => {
      draft.drafts = draft.drafts || {};
      draft.drafts[req.user!.id] = draft.drafts[req.user!.id] || {};
      draft.drafts[req.user!.id][draftKey] = { payload, updatedAt: now };
      return draft.drafts[req.user!.id][draftKey];
    });
    res.json({ draft: saved });
  });

  app.delete('/api/drafts/:key', requireAuth, async (req: AuthRequest, res) => {
    const draftKey = sanitizeDraftKey(req.params.key || '');
    if (!draftKey) {
      return res.status(400).json({ error: 'Khóa bản nháp không hợp lệ.' });
    }
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteDraft(req.user!.id, draftKey);
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa bản nháp.' });
      }
    }
    await store.mutate((draft) => {
      if (draft.drafts?.[req.user!.id]) {
        delete draft.drafts[req.user!.id][draftKey];
      }
    });
    res.json({ success: true });
  });

  app.post('/api/auth/register', authRateLimit, async (req, res) => {
    try {
      const name = sanitizeText(req.body?.name, 80);
      const rawIdentifier = sanitizeText(req.body?.username ?? req.body?.email, 120);
      const identifierLower = rawIdentifier.toLowerCase();
      const email = rawIdentifier.includes('@') ? identifierLower : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const roleTitle = sanitizeText(req.body?.roleTitle, 60) || 'Thành viên Tổ 3';
      const motto =
        sanitizeText(req.body?.motto, 160) ||
        'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!';

      if (name.length < 2) {
        return res.status(400).json({ error: 'Họ và tên phải có ít nhất 2 ký tự.' });
      }
      if (rawIdentifier.length < 3) {
        return res.status(400).json({ error: 'Tên đăng nhập phải có ít nhất 3 ký tự.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' });
      }

      if (isSupabaseConfigured()) {
        const result = await supabaseData.registerMember({
          name,
          identifier: rawIdentifier,
          password,
          roleTitle,
          motto,
        });
        return res.status(201).json(result);
      }

      const existing = store
        .getState()
        .users.find(
          (u) =>
            (u.username && u.username.toLowerCase() === identifierLower) ||
            (u.email && u.email.toLowerCase() === identifierLower)
        );
      if (existing) {
        return res.status(409).json({ error: 'Tên đăng nhập này đã được sử dụng.' });
      }

      const passwordHash = hashPassword(password);
      const createdUser = await store.mutate((draft) => {
        const memberId = `m-${crypto.randomUUID().slice(0, 8)}`;
        const userId = `u-${crypto.randomUUID().slice(0, 8)}`;
        const colors = ['blue', 'indigo', 'sky'] as const;
        const accentColor = colors[draft.members.length % colors.length];
        const codeNum = String(draft.members.length + 1).padStart(2, '0');

        draft.members.push({
          id: memberId,
          userId,
          name,
          role: roleTitle,
          systemRole: 'member',
          studentCode: `8C-03${codeNum}`,
          subjects: ['Toán học', 'Ngữ văn'],
          bio: 'Thành viên Tổ 3 lớp 8C.',
          motto,
          achievements: ['Thành viên tích cực Tổ 3'],
          accentColor,
          joinedAt: new Date().toISOString(),
          email: email || undefined,
        });

        const newUser = {
          id: userId,
          name,
          username: rawIdentifier,
          email,
          passwordHash,
          role: 'member' as const,
          locked: false,
          memberId,
          createdAt: new Date().toISOString(),
        };
        draft.users.push(newUser);
        return newUser;
      });

      const authUser: AuthUser = {
        id: createdUser.id,
        name: createdUser.name,
        username: createdUser.username,
        email: createdUser.email,
        role: createdUser.role,
        memberId: createdUser.memberId,
      };
      const token = signToken(authUser);
      res.status(201).json({ user: authUser, token });
    } catch (err: any) {
      res.status(err?.status || 500).json({ error: err?.message || 'Đăng ký thất bại.' });
    }
  });

  app.post('/api/auth/login', authRateLimit, async (req, res) => {
    const identifier = sanitizeText(
      req.body?.identifier ?? req.body?.email ?? req.body?.username,
      120
    ).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Vui lòng nhập tên đăng nhập và mật khẩu.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.loginWithIdentifier(identifier, password);
        return res.json(result);
      } catch (err: any) {
        return res
          .status(err?.status || 401)
          .json({ error: err?.message || 'Tên đăng nhập hoặc mật khẩu chưa chính xác.' });
      }
    }

    const users = store.getState().users;
    const user =
      users.find(
        (u) =>
          (u.email && u.email.toLowerCase() === identifier) ||
          (u.username && u.username.toLowerCase() === identifier)
      ) || users.find((u) => u.name.toLowerCase() === identifier);

    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu chưa chính xác.' });
    }
    if (user.locked) {
      return res
        .status(403)
        .json({ error: 'Tài khoản này đã bị khóa. Vui lòng liên hệ Quản trị viên.' });
    }

    const authUser = toLocalAuthUser(user, store.getState().members);
    const token = signToken(authUser);
    res.json({ user: authUser, token });
  });

  app.post('/api/auth/change-password', requireAuth, authRateLimit, async (req: AuthRequest, res) => {
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (!currentPassword) {
      return res.status(400).json({ error: 'Vui lòng nhập mật khẩu hiện tại.' });
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return res
        .status(400)
        .json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
    }
    if (currentPassword === newPassword) {
      return res
        .status(400)
        .json({ error: 'Mật khẩu mới phải khác mật khẩu hiện tại.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.changeOwnPassword({
          userId: req.user!.id,
          currentPassword,
          newPassword,
        });
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể đổi mật khẩu.' });
      }
    }

    const state = store.getState();
    const target = state.users.find((u) => u.id === req.user!.id);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }
    if (target.locked) {
      return res.status(403).json({ error: 'Tài khoản này đang bị khóa.' });
    }

    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    if (target.role === 'admin' && envPasscode && envPasscode.length > 0) {
      return res.status(400).json({
        error:
          'Mật khẩu Quản trị viên đang được khóa bởi biến môi trường ADMIN_PASSCODE trên máy chủ.',
      });
    }

    if (!verifyPassword(currentPassword, target.passwordHash)) {
      return res.status(401).json({ error: 'Mật khẩu hiện tại chưa chính xác.' });
    }

    const newHash = hashPassword(newPassword);
    const updatedUser = await store.mutate((draft) => {
      const user = draft.users.find((u) => u.id === req.user!.id)!;
      user.passwordHash = newHash;
      user.updatedAt = new Date().toISOString();
      if (user.role === 'admin') {
        draft.adminCredentialHash = newHash;
      }
      store.appendAuditLog(draft, {
        actorId: user.id,
        actorName: user.name,
        actorRole: user.role,
        action: 'Đổi mật khẩu tài khoản',
        targetType: 'account',
        targetId: user.id,
        targetName: user.name,
        details: `${user.name} (${user.username || user.email}) đã tự đổi mật khẩu cá nhân.`,
      });
      return user;
    });

    const authUser = toLocalAuthUser(updatedUser, store.getState().members);
    const token = signToken(authUser);
    res.json({ success: true, user: authUser, token });
  });

  // Admin Auth & First-Run Bootstrap
  app.get('/api/admin/status', optionalAuth, async (req: AuthRequest, res) => {
    res.json({
      needsSetup: await needsAdminSetup(),
      envConfigured: isEnvAdminConfigured(),
      supabaseConfigured: isSupabaseConfigured(),
      isAdmin: req.user?.role === 'admin',
    });
  });

  app.post('/api/admin/setup', authRateLimit, async (req, res) => {
    if (!(await needsAdminSetup())) {
      return res.status(403).json({ error: 'Mật khẩu quản trị đã được thiết lập trước đó.' });
    }
    const adminName = sanitizeText(req.body?.name, 80) || 'Quản trị viên Tổ 3';
    const adminUsername = sanitizeText(req.body?.username, 80) || adminName;
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password.length < 6) {
      return res.status(400).json({ error: 'Mật khẩu quản trị phải có ít nhất 6 ký tự.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.setupFirstAdmin({
          name: adminName,
          username: adminUsername,
          password,
        });
        return res.status(201).json(result);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể khởi tạo Admin trên Supabase.' });
      }
    }

    const hash = hashPassword(password);
    const adminRecord = await store.mutate((draft) => {
      if (draft.adminCredentialHash) {
        throw new Error('ALREADY_CLAIMED');
      }
      draft.adminCredentialHash = hash;
      const adminUser = ensureAdminRecord(draft, adminName);
      adminUser.passwordHash = hash;
      store.appendAuditLog(draft, {
        actorId: adminUser.id,
        actorName: adminUser.name,
        actorRole: 'admin',
        action: 'Thiết lập Quản trị viên lần đầu',
        targetType: 'system',
        targetName: adminUser.name,
        details: 'Khởi tạo mật khẩu Quản trị viên Tổ 3 lần đầu.',
      });
      return adminUser;
    });

    const authUser: AuthUser = {
      id: adminRecord.id,
      name: adminRecord.name,
      email: adminRecord.email,
      role: 'admin',
      memberId: adminRecord.memberId,
    };
    const token = signToken(authUser);
    res.status(201).json({ user: authUser, token });
  });

  app.post('/api/admin/login', authRateLimit, async (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const adminName =
      sanitizeText(req.body?.name ?? req.body?.username, 80) || 'Quản trị viên Tổ 3';
    const identifier = adminName.toLowerCase();
    if (!password) {
      return res.status(400).json({ error: 'Vui lòng nhập mật khẩu quản trị.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.loginWithIdentifier(identifier, password);
        if (result.user.role !== 'admin') {
          return res.status(403).json({ error: 'Tài khoản này không có quyền Quản trị viên.' });
        }
        return res.json(result);
      } catch (err: any) {
        return res
          .status(err?.status || 401)
          .json({ error: err?.message || 'Tên đăng nhập hoặc mật khẩu quản trị chưa đúng.' });
      }
    }

    const state = store.getState();
    const matchedAdmin = state.users.find(
      (u) =>
        u.role === 'admin' &&
        (u.email.toLowerCase() === identifier ||
          (u.username && u.username.toLowerCase() === identifier) ||
          u.name.toLowerCase() === identifier)
    );

    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    if (envPasscode && envPasscode.length > 0) {
      if (!verifyConstantTime(password, envPasscode)) {
        return res.status(401).json({ error: 'Mật khẩu quản trị không đúng.' });
      }
    } else if (matchedAdmin) {
      if (matchedAdmin.locked) {
        return res.status(403).json({ error: 'Tài khoản quản trị này đang bị khóa.' });
      }
      if (!verifyPassword(password, matchedAdmin.passwordHash)) {
        return res.status(401).json({ error: 'Mật khẩu quản trị không đúng.' });
      }
    } else {
      const savedHash = state.adminCredentialHash;
      if (!savedHash) {
        return res.status(400).json({ error: 'Chưa thiết lập mật khẩu quản trị lần đầu.' });
      }
      if (!verifyPassword(password, savedHash)) {
        return res.status(401).json({ error: 'Mật khẩu quản trị không đúng.' });
      }
    }

    const adminRecord = matchedAdmin
      ? matchedAdmin
      : await store.mutate((draft) => ensureAdminRecord(draft, adminName));
    const authUser: AuthUser = {
      id: adminRecord.id,
      name: adminRecord.name,
      username: adminRecord.username,
      email: adminRecord.email,
      role: 'admin',
      memberId: adminRecord.memberId,
    };
    const token = signToken(authUser);
    res.json({ user: authUser, token });
  });

  // Admin Account Management Routes (ADMIN ONLY)
  app.get('/api/admin/users', requireAdmin, async (_req, res) => {
    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listManagedUsers());
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải danh sách tài khoản.' });
      }
    }
    const state = store.getState();
    const list: ManagedUserAccount[] = state.users.map((u) => {
      const member = state.members.find((m) => m.id === u.memberId);
      return {
        id: u.id,
        name: u.name,
        username: u.username,
        email: u.email,
        role: u.role,
        locked: u.locked,
        memberId: u.memberId,
        roleTitle: member?.role,
        studentCode: member?.studentCode,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
      };
    });
    res.json(list);
  });

  app.post('/api/admin/users', requireAdmin, async (req: AuthRequest, res) => {
    const name = sanitizeText(req.body?.name, 80);
    const rawIdentifier = sanitizeText(req.body?.username ?? req.body?.email, 120);
    const identifierLower = rawIdentifier.toLowerCase();
    const email = rawIdentifier.includes('@') ? identifierLower : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const requestedRole = req.body?.role as UserRole;
    const roleTitle =
      sanitizeText(req.body?.roleTitle, 60) ||
      (requestedRole === 'leader' ? 'Tổ trưởng Tổ 3' : 'Thành viên Tổ 3');

    if (requestedRole !== 'member' && requestedRole !== 'leader') {
      return res
        .status(400)
        .json({ error: 'Admin chỉ có thể tạo tài khoản mới với vai trò MEMBER hoặc LEADER.' });
    }
    if (name.length < 2) {
      return res.status(400).json({ error: 'Tên phải có ít nhất 2 ký tự.' });
    }
    if (rawIdentifier.length < 3) {
      return res.status(400).json({ error: 'Tên đăng nhập phải có ít nhất 3 ký tự.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.adminCreateUser({
          actor: req.user!,
          name,
          identifier: rawIdentifier,
          password,
          role: requestedRole,
          roleTitle,
        });
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể tạo tài khoản.' });
      }
    }

    const exists = store
      .getState()
      .users.find(
        (u) =>
          (u.username && u.username.toLowerCase() === identifierLower) ||
          (u.email && u.email.toLowerCase() === identifierLower)
      );
    if (exists) {
      return res.status(409).json({ error: 'Tên đăng nhập này đã tồn tại trong hệ thống.' });
    }

    const passwordHash = hashPassword(password);
    const created = await store.mutate((draft) => {
      const userId = `u-${crypto.randomUUID().slice(0, 8)}`;
      const memberId = `m-${crypto.randomUUID().slice(0, 8)}`;
      const codeNum = String(draft.members.length + 1).padStart(2, '0');

      draft.members.push({
        id: memberId,
        userId,
        name,
        role: roleTitle,
        systemRole: requestedRole,
        studentCode: `8C-03${codeNum}`,
        subjects: ['Toán học', 'Ngữ văn'],
        bio: `${roleTitle} của Tổ 3 lớp 8C.`,
        motto: 'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!',
        achievements: [requestedRole === 'leader' ? 'Ban cán sự Tổ 3' : 'Thành viên Tổ 3'],
        accentColor: requestedRole === 'leader' ? 'violet' : 'blue',
        joinedAt: new Date().toISOString(),
        email: email || undefined,
        isLeader: requestedRole === 'leader',
      });

      const user = {
        id: userId,
        name,
        username: rawIdentifier,
        email,
        passwordHash,
        role: requestedRole,
        locked: false,
        memberId,
        createdAt: new Date().toISOString(),
      };
      draft.users.push(user);

      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: `Tạo tài khoản ${requestedRole.toUpperCase()}`,
        targetType: 'account',
        targetId: userId,
        targetName: `${name} (${rawIdentifier})`,
        details: `Admin đã tạo tài khoản mới với role ${requestedRole.toUpperCase()}.`,
      });

      return user;
    });

    res.status(201).json({
      id: created.id,
      name: created.name,
      username: created.username,
      email: created.email,
      role: created.role,
      locked: created.locked,
      memberId: created.memberId,
      roleTitle,
      createdAt: created.createdAt,
    });
  });

  app.post('/api/admin/users/bootstrap-test-accounts', requireAdmin, async (req: AuthRequest, res) => {
    const tempPassword =
      typeof req.body?.tempPassword === 'string' ? req.body.tempPassword : '';
    if (tempPassword.length < 6) {
      return res
        .status(400)
        .json({ error: 'Vui lòng nhập mật khẩu tạm (tối thiểu 6 ký tự) cho 2 tài khoản thử nghiệm.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const specs = [
          {
            identifier: 'member.test@to3-8c.edu.vn',
            name: 'Nguyễn Văn A',
            role: 'member' as const,
            roleTitle: 'Thành viên Tổ 3',
          },
          {
            identifier: 'leader.test@to3-8c.edu.vn',
            name: 'Trần Văn B',
            role: 'leader' as const,
            roleTitle: 'Tổ trưởng Tổ 3',
          },
        ];
        const accounts: ManagedUserAccount[] = [];
        for (const s of specs) {
          const existing = await supabaseData.findProfileByIdentifier(s.identifier);
          if (existing) {
            const updated = await supabaseData.adminUpdateUser({
              actor: req.user!,
              targetId: existing.id,
              name: s.name,
              role: s.role,
              roleTitle: s.roleTitle,
            });
            accounts.push(updated);
          } else {
            const created = await supabaseData.adminCreateUser({
              actor: req.user!,
              name: s.name,
              identifier: s.identifier,
              password: tempPassword,
              role: s.role,
              roleTitle: s.roleTitle,
            });
            accounts.push(created);
          }
        }
        return res.status(201).json({ accounts });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể khởi tạo tài khoản thử nghiệm.' });
      }
    }

    const hash = hashPassword(tempPassword);
    const createdOrUpdated = await store.mutate((draft) => {
      const specs = [
        {
          email: 'member.test@to3-8c.edu.vn',
          name: 'Nguyễn Văn A',
          role: 'member' as const,
          roleTitle: 'Thành viên Tổ 3',
        },
        {
          email: 'leader.test@to3-8c.edu.vn',
          name: 'Trần Văn B',
          role: 'leader' as const,
          roleTitle: 'Tổ trưởng Tổ 3',
        },
      ];

      const results: ManagedUserAccount[] = [];
      for (const spec of specs) {
        const existing = draft.users.find((u) => u.email === spec.email);
        if (existing) {
          existing.passwordHash = hash;
          existing.role = spec.role;
          existing.locked = false;
          existing.name = spec.name;
          results.push({
            id: existing.id,
            name: existing.name,
            email: existing.email,
            role: existing.role,
            locked: existing.locked,
            memberId: existing.memberId,
            roleTitle: spec.roleTitle,
            createdAt: existing.createdAt,
          });
        } else {
          const userId = `u-${crypto.randomUUID().slice(0, 8)}`;
          const memberId = `m-${crypto.randomUUID().slice(0, 8)}`;
          const codeNum = String(draft.members.length + 1).padStart(2, '0');

          draft.members.push({
            id: memberId,
            userId,
            name: spec.name,
            role: spec.roleTitle,
            systemRole: spec.role,
            studentCode: `8C-03${codeNum}`,
            subjects: ['Toán học', 'Tiếng Anh'],
            bio: `Tài khoản thử nghiệm vai trò ${spec.role.toUpperCase()} Tổ 3 lớp 8C.`,
            motto: 'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!',
            achievements: ['Tài khoản kiểm thử phân quyền'],
            accentColor: spec.role === 'leader' ? 'violet' : 'blue',
            joinedAt: new Date().toISOString(),
            email: spec.email,
            isLeader: spec.role === 'leader',
          });

          const newUser = {
            id: userId,
            name: spec.name,
            email: spec.email,
            passwordHash: hash,
            role: spec.role,
            locked: false,
            memberId,
            createdAt: new Date().toISOString(),
          };
          draft.users.push(newUser);
          results.push({
            id: newUser.id,
            name: newUser.name,
            email: newUser.email,
            role: newUser.role,
            locked: newUser.locked,
            memberId: newUser.memberId,
            roleTitle: spec.roleTitle,
            createdAt: newUser.createdAt,
          });
        }
      }

      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Khởi tạo tài khoản thử nghiệm RBAC',
        targetType: 'account',
        targetName: 'MEMBER & LEADER test',
        details: 'Tạo hoặc đồng bộ tài khoản thử nghiệm member.test@to3-8c.edu.vn và leader.test@to3-8c.edu.vn.',
      });

      return results;
    });

    res.status(201).json({ accounts: createdOrUpdated });
  });

  app.patch('/api/admin/users/:id', requireAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const name = req.body?.name !== undefined ? sanitizeText(req.body.name, 80) : undefined;
    const rawIdentifier =
      req.body?.username !== undefined
        ? sanitizeText(req.body.username, 120)
        : req.body?.email !== undefined
          ? sanitizeText(req.body.email, 120)
          : undefined;
    const identifierLower = rawIdentifier?.toLowerCase();
    const nextRole = req.body?.role as UserRole | undefined;
    const roleTitle =
      req.body?.roleTitle !== undefined ? sanitizeText(req.body.roleTitle, 60) : undefined;

    if (nextRole !== undefined && nextRole !== 'member' && nextRole !== 'leader' && nextRole !== 'admin') {
      return res.status(400).json({ error: 'Vai trò không hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.adminUpdateUser({
          actor: req.user!,
          targetId: id,
          name,
          identifier: rawIdentifier,
          role: nextRole,
          roleTitle,
        });
        return res.json(updated);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể cập nhật tài khoản.' });
      }
    }

    const state = store.getState();
    const targetUser = state.users.find((u) => u.id === id);
    if (!targetUser) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }

    if (identifierLower && identifierLower.length >= 3) {
      const conflict = state.users.some(
        (u) =>
          u.id !== id &&
          ((u.username && u.username.toLowerCase() === identifierLower) ||
            (u.email && u.email.toLowerCase() === identifierLower))
      );
      if (conflict) {
        return res.status(409).json({ error: 'Tên đăng nhập này đã được sử dụng bởi tài khoản khác.' });
      }
    }

    if (targetUser.role === 'admin' && nextRole && nextRole !== 'admin') {
      const adminCount = state.users.filter((u) => u.role === 'admin').length;
      if (adminCount <= 1) {
        return res.status(400).json({ error: 'Không thể hạ quyền của Admin cuối cùng trong hệ thống.' });
      }
    }

    if (targetUser.role !== 'admin' && nextRole === 'admin') {
      return res
        .status(400)
        .json({ error: 'Chỉ được phép chuyển đổi vai trò giữa MEMBER và LEADER.' });
    }

    const updated = await store.mutate((draft) => {
      const user = draft.users.find((u) => u.id === id)!;
      const oldRole = user.role;
      if (name && name.length >= 2) user.name = name;
      if (rawIdentifier && rawIdentifier.length >= 3) {
        user.username = rawIdentifier;
        if (rawIdentifier.includes('@')) {
          user.email = identifierLower!;
        }
      }
      if (nextRole) user.role = nextRole;
      user.updatedAt = new Date().toISOString();

      const member = draft.members.find((m) => m.id === user.memberId);
      if (member) {
        if (name && name.length >= 2) member.name = name;
        if (rawIdentifier && rawIdentifier.includes('@')) member.email = identifierLower;
        if (nextRole) {
          member.systemRole = nextRole;
          member.isLeader = nextRole === 'leader';
          member.accentColor = nextRole === 'leader' ? 'violet' : nextRole === 'admin' ? 'indigo' : 'blue';
        }
        if (roleTitle) member.role = roleTitle;
      }

      for (const a of draft.announcements) {
        if (a.authorId === user.id || a.authorId === user.memberId) {
          a.authorSystemRole = user.role;
          a.authorName = user.name;
        }
      }
      for (const p of draft.posts) {
        if (p.authorId === user.id) {
          p.authorSystemRole = user.role;
          p.authorName = user.name;
        }
        for (const c of p.comments) {
          if (c.authorId === user.id) {
            c.authorSystemRole = user.role;
            c.authorName = user.name;
          }
          for (const r of c.replies) {
            if (r.authorId === user.id) {
              r.authorSystemRole = user.role;
              r.authorName = user.name;
            }
          }
        }
      }

      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: oldRole !== user.role ? 'Thay đổi quyền hạn tài khoản' : 'Cập nhật thông tin tài khoản',
        targetType: 'account',
        targetId: user.id,
        targetName: user.name,
        details:
          oldRole !== user.role
            ? `Đổi role từ ${oldRole.toUpperCase()} sang ${user.role.toUpperCase()}.`
            : `Cập nhật thông tin tài khoản (${user.username || user.email}).`,
      });

      return user;
    });

    res.json({
      id: updated.id,
      name: updated.name,
      username: updated.username,
      email: updated.email,
      role: updated.role,
      locked: updated.locked,
      memberId: updated.memberId,
      updatedAt: updated.updatedAt,
    });
  });

  app.patch('/api/admin/users/:id/lock', requireAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const locked = Boolean(req.body?.locked);
    if (isSupabaseConfigured()) {
      try {
        return res.json(
          await supabaseData.adminLockUser({ actor: req.user!, targetId: id, locked })
        );
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể cập nhật trạng thái khóa.' });
      }
    }
    const target = store.getState().users.find((u) => u.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }
    if (target.id === req.user!.id) {
      return res.status(400).json({ error: 'Bạn không thể tự khóa tài khoản của chính mình.' });
    }
    if (target.role === 'admin' && locked) {
      const activeAdmins = store.getState().users.filter((u) => u.role === 'admin' && !u.locked).length;
      if (activeAdmins <= 1) {
        return res.status(400).json({ error: 'Không thể khóa Admin cuối cùng.' });
      }
    }

    const updated = await store.mutate((draft) => {
      const user = draft.users.find((u) => u.id === id)!;
      user.locked = locked;
      user.updatedAt = new Date().toISOString();
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: locked ? 'Khóa tài khoản' : 'Mở khóa tài khoản',
        targetType: 'account',
        targetId: user.id,
        targetName: user.name,
        details: locked
          ? `Đã khóa quyền truy cập của ${user.name} (${user.username || user.email}).`
          : `Đã mở khóa tài khoản của ${user.name} (${user.username || user.email}).`,
      });
      return user;
    });

    res.json({ id: updated.id, locked: updated.locked });
  });

  app.post('/api/admin/users/:id/reset-password', requireAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const adminPassword = typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (!adminPassword || newPassword.length < 6) {
      return res
        .status(400)
        .json({ error: 'Vui lòng nhập mật khẩu Admin hiện tại và mật khẩu mới (≥ 6 ký tự).' });
    }

    if (isSupabaseConfigured()) {
      try {
        await supabaseData.adminResetPassword({
          actor: req.user!,
          adminPassword,
          targetId: id,
          newPassword,
        });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể đặt lại mật khẩu.' });
      }
    }

    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    const actingAdmin = store.getState().users.find((u) => u.id === req.user!.id);
    if (envPasscode && envPasscode.length > 0) {
      if (!verifyConstantTime(adminPassword, envPasscode)) {
        return res.status(401).json({ error: 'Mật khẩu xác thực Admin không chính xác.' });
      }
    } else if (actingAdmin) {
      if (!verifyPassword(adminPassword, actingAdmin.passwordHash)) {
        return res.status(401).json({ error: 'Mật khẩu xác thực Admin không chính xác.' });
      }
    } else {
      const savedHash = store.getState().adminCredentialHash;
      if (!savedHash || !verifyPassword(adminPassword, savedHash)) {
        return res.status(401).json({ error: 'Mật khẩu xác thực Admin không chính xác.' });
      }
    }

    const target = store.getState().users.find((u) => u.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }

    const newHash = hashPassword(newPassword);
    await store.mutate((draft) => {
      const user = draft.users.find((u) => u.id === id)!;
      user.passwordHash = newHash;
      user.updatedAt = new Date().toISOString();
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Đặt lại mật khẩu tài khoản',
        targetType: 'account',
        targetId: user.id,
        targetName: user.name,
        details: `Admin đã đặt lại mật khẩu an toàn cho ${user.name} (${user.username || user.email}).`,
      });
    });

    res.json({ success: true });
  });

  app.delete('/api/admin/users/:id', requireAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.adminDeleteUser({ actor: req.user!, targetId: id });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa tài khoản.' });
      }
    }

    const state = store.getState();
    const target = state.users.find((u) => u.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }
    if (target.id === req.user!.id) {
      return res.status(400).json({ error: 'Không thể tự xóa tài khoản đang đăng nhập.' });
    }
    if (target.role === 'admin') {
      const adminCount = state.users.filter((u) => u.role === 'admin').length;
      if (adminCount <= 1) {
        return res.status(400).json({ error: 'Không thể xóa Admin cuối cùng của hệ thống.' });
      }
    }

    await store.mutate((draft) => {
      draft.users = draft.users.filter((u) => u.id !== id);
      if (target.memberId) {
        draft.members = draft.members.filter((m) => m.id !== target.memberId);
      }
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: `Xóa tài khoản ${target.role.toUpperCase()}`,
        targetType: 'account',
        targetId: target.id,
        targetName: `${target.name} (${target.username || target.email})`,
        details: `Admin đã xóa tài khoản ${target.name} (${target.role.toUpperCase()}).`,
      });
    });

    res.json({ success: true });
  });

  app.get('/api/admin/audit-logs', requireAdmin, async (_req, res) => {
    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listAuditLogs());
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải nhật ký.' });
      }
    }
    res.json(store.getState().auditLogs);
  });

  app.post('/api/admin/migrate-from-local', requireAdmin, async (req: AuthRequest, res) => {
    if (!isSupabaseConfigured()) {
      return res.status(400).json({ error: 'Chưa cấu hình biến môi trường Supabase.' });
    }
    try {
      const summary = await supabaseData.migrateLocalStoreToSupabase(req.user!);
      res.json(summary);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Không thể chuyển dữ liệu.' });
    }
  });

  // Direct signed upload URL initialization (for large videos/files straight to Supabase Storage)
  app.post('/api/upload/signed-url', requireAuth, uploadRateLimit, async (req: AuthRequest, res) => {
    const fileName = sanitizeText(req.body?.fileName, 180);
    const mimeType = sanitizeText(req.body?.mimeType, 100);
    const fileSize = Number(req.body?.fileSize || 0);
    const scope = req.body?.scope === 'dm' ? 'dm' : 'portal';

    if (!fileName || !Number.isFinite(fileSize) || fileSize <= 0) {
      return res.status(400).json({ error: 'Thông tin tệp tải lên không hợp lệ.' });
    }

    const rawExt = path.extname(fileName).toLowerCase();
    const isAllowedExt =
      ALLOWED_IMAGE_EXT.has(rawExt) || ALLOWED_VIDEO_EXT.has(rawExt) || ALLOWED_DOC_EXT.has(rawExt);
    if (!isAllowedExt || !isMimeCompatibleWithExt(rawExt, mimeType)) {
      return res.status(400).json({
        error:
          'Định dạng tệp không hợp lệ. Chỉ chấp nhận ảnh (JPG/PNG/WEBP/GIF), video (MP4/WEBM/MOV) hoặc tài liệu (PDF/Word/PowerPoint/TXT).',
      });
    }

    const kind = getUploadKindForExt(rawExt);
    const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_DOC_BYTES;
    if (fileSize > maxBytes) {
      return res.status(400).json({
        error: `Tệp vượt quá giới hạn dung lượng (${kind === 'video' ? '25 MB' : '10 MB'}).`,
      });
    }

    if (!isSupabaseConfigured()) {
      return res.json({ directUpload: false });
    }

    try {
      const generatedName = `${crypto.randomUUID()}${rawExt}`;
      const signed = await supabaseData.createDirectUploadUrl({
        scope,
        userId: req.user!.id,
        fileName: generatedName,
      });
      return res.json({
        directUpload: true,
        ...signed,
        originalName: fileName,
        fileSize: formatBytes(fileSize),
        kind,
      });
    } catch (err: any) {
      return res
        .status(err?.status || 500)
        .json({ error: err?.message || 'Không thể khởi tạo tải lên đám mây.' });
    }
  });

  // File Upload endpoint (memoryStorage -> Supabase Storage in cloud, local UPLOAD_DIR only in local preview)
  app.post('/api/upload', requireAuth, uploadRateLimit, (req: AuthRequest, res) => {
    upload.single('file')(req, res, async (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || 'Không thể tải tệp lên.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Vui lòng chọn tệp để tải lên.' });
      }

      const rawExt = path.extname(req.file.originalname).toLowerCase();
      const kind = getUploadKindForExt(rawExt);
      const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_DOC_BYTES;
      if (req.file.size > maxBytes) {
        return res.status(400).json({
          error: `Tệp vượt quá giới hạn dung lượng (${kind === 'video' ? '25 MB' : '10 MB'}).`,
        });
      }

      const safeExt =
        ALLOWED_IMAGE_EXT.has(rawExt) || ALLOWED_VIDEO_EXT.has(rawExt) || ALLOWED_DOC_EXT.has(rawExt)
          ? rawExt
          : '.bin';
      const generatedName = `${crypto.randomUUID()}${safeExt}`;
      const scope = req.query.scope === 'dm' ? 'dm' : 'portal';

      if (isSupabaseConfigured()) {
        try {
          const uploaded = await supabaseData.uploadToStorageStrict({
            scope,
            userId: req.user!.id,
            fileName: generatedName,
            buffer: req.file.buffer,
            mimeType: req.file.mimetype,
          });
          return res.status(201).json({
            url: uploaded.url,
            storedFileName: uploaded.storagePath,
            originalName: req.file.originalname,
            fileSize: formatBytes(req.file.size),
            kind,
          });
        } catch (uploadErr: any) {
          return res
            .status(uploadErr?.status || 500)
            .json({ error: uploadErr?.message || 'Không thể lưu tệp lên Supabase Storage.' });
        }
      }

      if (isServerlessRuntime()) {
        return res.status(503).json({
          error: 'Không thể lưu tệp cục bộ trên môi trường Netlify Serverless. Vui lòng cấu hình Supabase Storage.',
        });
      }

      if (!fs.existsSync(UPLOAD_DIR)) {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      }
      const targetPath = path.resolve(UPLOAD_DIR, generatedName);
      if (!targetPath.startsWith(UPLOAD_DIR + path.sep)) {
        return res.status(400).json({ error: 'Đường dẫn tệp không hợp lệ.' });
      }
      fs.writeFileSync(targetPath, req.file.buffer);

      return res.status(201).json({
        url: `/api/uploads/${generatedName}`,
        storedFileName: generatedName,
        originalName: req.file.originalname,
        fileSize: formatBytes(req.file.size),
        kind,
      });
    });
  });

  // Announcements
  app.get('/api/announcements', async (req, res) => {
    const limit = req.query.limit ? parsePositiveInt(req.query.limit, 20, 100) : undefined;
    const offset = req.query.offset ? Math.max(0, Number(req.query.offset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listAnnouncements(limit ? { limit, offset } : undefined));
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải thông báo.' });
      }
    }
    const list = [...store.getState().announcements].sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    res.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/announcements', requireLeaderOrAdmin, async (req: AuthRequest, res) => {
    const title = sanitizeText(req.body?.title, 180);
    const content = sanitizeText(req.body?.content, 4000);
    const category = req.body?.category as AnnouncementCategory;
    const isPinned = Boolean(req.body?.isPinned);
    const isImportant = Boolean(req.body?.isImportant) || category === 'Khẩn cấp' || isPinned;
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);

    if (title.length < 4 || content.length < 10) {
      return res.status(400).json({
        error: 'Tiêu đề (tối thiểu 4 ký tự) và nội dung (tối thiểu 10 ký tự) không được bỏ trống.',
      });
    }
    if (!VALID_CATEGORIES.has(category)) {
      return res.status(400).json({ error: 'Phân loại thông báo không hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createAnnouncement({
          actor: req.user!,
          title,
          content,
          category,
          isPinned,
          isImportant,
          clientRequestId,
        });
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể đăng thông báo.' });
      }
    }

    const created = await store.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:ann:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.announcements.find((a) => a.id === existingId);
          if (found) return found;
        }
      }
      const item = {
        id: `ann-${crypto.randomUUID().slice(0, 8)}`,
        title,
        content,
        category,
        isPinned,
        isImportant,
        authorId: req.user!.id,
        authorName: req.user!.name,
        authorSystemRole: req.user!.role,
        createdAt: new Date().toISOString(),
      };
      draft.announcements.unshift(item);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:ann:${clientRequestId}`] = item.id;
      }
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Đăng thông báo mới',
        targetType: 'announcement',
        targetId: item.id,
        targetName: item.title,
        details: `Đăng thông báo "${item.title}" (${item.category})${isPinned ? ' [Ghim]' : ''}.`,
      });
      return item;
    });
    res.status(201).json(created);
  });

  app.patch('/api/announcements/:id', requireLeaderOrAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const title = req.body?.title !== undefined ? sanitizeText(req.body.title, 180) : undefined;
    const content = req.body?.content !== undefined ? sanitizeText(req.body.content, 4000) : undefined;
    const category = req.body?.category as AnnouncementCategory | undefined;
    const isPinned = req.body?.isPinned !== undefined ? Boolean(req.body.isPinned) : undefined;
    const isImportant =
      req.body?.isImportant !== undefined ? Boolean(req.body.isImportant) : undefined;

    if (category !== undefined && !VALID_CATEGORIES.has(category)) {
      return res.status(400).json({ error: 'Phân loại thông báo không hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.updateAnnouncement({
          actor: req.user!,
          id,
          title: title !== undefined && title.length >= 4 ? title : undefined,
          content: content !== undefined && content.length >= 10 ? content : undefined,
          category,
          isPinned,
          isImportant,
        });
        return res.json(updated);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể cập nhật thông báo.' });
      }
    }

    const existing = store.getState().announcements.find((a) => a.id === id);
    if (!existing) {
      return res.status(404).json({ error: 'Không tìm thấy thông báo.' });
    }

    if (
      req.user!.role === 'leader' &&
      existing.authorId !== req.user!.id &&
      existing.authorId !== req.user!.memberId
    ) {
      return res
        .status(403)
        .json({ error: 'Tổ trưởng chỉ có thể chỉnh sửa thông báo do chính mình tạo.' });
    }

    const updated = await store.mutate((draft) => {
      const target = draft.announcements.find((a) => a.id === id)!;
      if (title !== undefined && title.length >= 4) target.title = title;
      if (content !== undefined && content.length >= 10) target.content = content;
      if (category !== undefined) target.category = category;
      if (isPinned !== undefined) target.isPinned = isPinned;
      if (isImportant !== undefined) target.isImportant = isImportant;
      target.updatedAt = new Date().toISOString();

      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Cập nhật thông báo',
        targetType: 'announcement',
        targetId: target.id,
        targetName: target.title,
        details: `Cập nhật thông báo "${target.title}".`,
      });
      return target;
    });

    res.json(updated);
  });

  app.delete('/api/announcements/:id', requireLeaderOrAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteAnnouncement({ actor: req.user!, id });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa thông báo.' });
      }
    }
    const existing = store.getState().announcements.find((a) => a.id === id);
    if (!existing) {
      return res.status(404).json({ error: 'Không tìm thấy thông báo.' });
    }

    if (
      req.user!.role === 'leader' &&
      existing.authorId !== req.user!.id &&
      existing.authorId !== req.user!.memberId
    ) {
      return res
        .status(403)
        .json({ error: 'Tổ trưởng chỉ có thể xóa thông báo do chính mình tạo.' });
    }

    await store.mutate((draft) => {
      draft.announcements = draft.announcements.filter((a) => a.id !== id);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Xóa thông báo',
        targetType: 'announcement',
        targetId: existing.id,
        targetName: existing.title,
        details: `Đã xóa thông báo "${existing.title}".`,
      });
    });

    res.json({ success: true });
  });

  // Posts & Community Feed
  app.get('/api/posts', optionalAuth, async (req: AuthRequest, res) => {
    const canSeeHidden =
      (req.user?.role === 'admin' || req.user?.role === 'leader') &&
      req.query.includeHidden === 'true';
    const limit = req.query.limit ? parsePositiveInt(req.query.limit, 15, 100) : undefined;
    const offset = req.query.offset ? Math.max(0, Number(req.query.offset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return res.json(
          await supabaseData.listPosts(canSeeHidden, limit ? { limit, offset } : undefined)
        );
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải bài viết.' });
      }
    }
    const state = store.getState();
    const avatarByUserId = new Map<string, string>();
    for (const u of state.users) {
      const member = state.members.find((m) => m.id === u.memberId);
      const url = u.avatarUrl || member?.avatarUrl;
      if (url) avatarByUserId.set(u.id, url);
    }
    const list = state.posts
      .filter((p) => (canSeeHidden ? true : p.status === 'approved'))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((p) => ({
        ...p,
        authorAvatarUrl: p.authorAvatarUrl || avatarByUserId.get(p.authorId),
        comments: p.comments.map((c) => ({
          ...c,
          authorAvatarUrl: c.authorAvatarUrl || avatarByUserId.get(c.authorId),
        })),
      }));
    res.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/posts', requireAuth, async (req: AuthRequest, res) => {
    const content = sanitizeText(req.body?.content, 3000);
    const imageUrlRaw = sanitizeText(req.body?.imageUrl, 500);
    const imageCaption = sanitizeText(req.body?.imageCaption, 180);
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);

    if (content.length < 3) {
      return res.status(400).json({ error: 'Nội dung bài viết quá ngắn.' });
    }
    if (imageUrlRaw && !isSafeImageUrl(imageUrlRaw)) {
      return res.status(400).json({ error: 'Đường dẫn ảnh không hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createPost({
          actor: req.user!,
          content,
          imageUrl: imageUrlRaw || undefined,
          imageCaption: imageCaption || undefined,
          clientRequestId,
        });
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể đăng bài viết.' });
      }
    }

    const member = store.getState().members.find((m) => m.id === req.user?.memberId);
    const created = await store.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:post:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.posts.find((p) => p.id === existingId);
          if (found) return found;
        }
      }
      const item = {
        id: `post-${crypto.randomUUID().slice(0, 8)}`,
        authorId: req.user!.id,
        authorName: req.user!.name,
        authorRole:
          member?.role ||
          (req.user!.role === 'admin'
            ? 'Quản trị viên'
            : req.user!.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        authorSystemRole: req.user!.role,
        authorAvatarUrl: member?.avatarUrl,
        content,
        imageUrl: imageUrlRaw || undefined,
        imageCaption: imageCaption || undefined,
        createdAt: new Date().toISOString(),
        status: 'approved' as const,
        reactions: { like: [], heart: [], clap: [] },
        comments: [],
      };
      draft.posts.unshift(item);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:post:${clientRequestId}`] = item.id;
      }
      return item;
    });
    res.status(201).json(created);
  });

  app.patch('/api/posts/:id', requireAuth, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const content = sanitizeText(req.body?.content, 3000);
    if (content.length < 3) {
      return res.status(400).json({ error: 'Nội dung bài viết quá ngắn.' });
    }

    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.updatePostContent({ actor: req.user!, id, content }));
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể chỉnh sửa bài viết.' });
      }
    }

    const post = store.getState().posts.find((p) => p.id === id);
    if (!post) {
      return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    }
    if (post.authorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Bạn chỉ có thể chỉnh sửa bài viết của chính mình.' });
    }

    const updated = await store.mutate((draft) => {
      const target = draft.posts.find((p) => p.id === id)!;
      target.content = content;
      if (req.body?.imageCaption !== undefined) {
        target.imageCaption = sanitizeText(req.body.imageCaption, 180) || undefined;
      }
      return target;
    });
    res.json(updated);
  });

  app.post('/api/posts/:id/react', requireAuth, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const type = req.body?.type as ReactionType;
    if (!VALID_REACTIONS.has(type)) {
      return res.status(400).json({ error: 'Loại cảm xúc không hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        return res.json(
          await supabaseData.togglePostReaction({ actorId: req.user!.id, id, type })
        );
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể thả cảm xúc.' });
      }
    }

    const updated = await store.mutate((draft) => {
      const post = draft.posts.find((p) => p.id === id);
      if (!post) return null;
      const uid = req.user!.id;
      const list = post.reactions[type];
      const idx = list.indexOf(uid);
      if (idx === -1) {
        list.push(uid);
      } else {
        list.splice(idx, 1);
      }
      return post;
    });

    if (!updated) {
      return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    }
    res.json(updated);
  });

  app.post('/api/posts/:id/comments', requireAuth, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const content = sanitizeText(req.body?.content, 1000);
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);
    if (!content) {
      return res.status(400).json({ error: 'Nội dung bình luận không được để trống.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.addComment({
          actor: req.user!,
          postId: id,
          content,
          clientRequestId,
        });
        return res.status(201).json(updated);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể bình luận.' });
      }
    }

    const member = store.getState().members.find((m) => m.id === req.user?.memberId);
    const updated = await store.mutate((draft) => {
      const post = draft.posts.find((p) => p.id === id);
      if (!post) return null;
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:comment:${clientRequestId}`;
        if (draft.clientRequests[reqKey]) {
          return post;
        }
      }
      const commentId = `c-${crypto.randomUUID().slice(0, 8)}`;
      post.comments.push({
        id: commentId,
        authorId: req.user!.id,
        authorName: req.user!.name,
        authorRole:
          member?.role ||
          (req.user!.role === 'admin'
            ? 'Quản trị viên'
            : req.user!.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        authorSystemRole: req.user!.role,
        authorAvatarUrl: member?.avatarUrl,
        content,
        createdAt: new Date().toISOString(),
        replies: [],
      });
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:comment:${clientRequestId}`] = commentId;
      }
      return post;
    });

    if (!updated) {
      return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    }
    res.status(201).json(updated);
  });

  app.post('/api/posts/:id/comments/:commentId/replies', requireAuth, async (req: AuthRequest, res) => {
    const { id, commentId } = req.params;
    const content = sanitizeText(req.body?.content, 800);
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);
    if (!content) {
      return res.status(400).json({ error: 'Nội dung phản hồi không được để trống.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.addComment({
          actor: req.user!,
          postId: id,
          content,
          parentCommentId: commentId,
          clientRequestId,
        });
        return res.status(201).json(updated);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể gửi phản hồi.' });
      }
    }

    const member = store.getState().members.find((m) => m.id === req.user?.memberId);
    const updated = await store.mutate((draft) => {
      const post = draft.posts.find((p) => p.id === id);
      if (!post) return null;
      const comment = post.comments.find((c) => c.id === commentId);
      if (!comment) return null;
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:reply:${clientRequestId}`;
        if (draft.clientRequests[reqKey]) {
          return post;
        }
      }
      const replyId = `r-${crypto.randomUUID().slice(0, 8)}`;
      comment.replies.push({
        id: replyId,
        authorId: req.user!.id,
        authorName: req.user!.name,
        authorRole:
          member?.role ||
          (req.user!.role === 'admin'
            ? 'Quản trị viên'
            : req.user!.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        authorSystemRole: req.user!.role,
        content,
        createdAt: new Date().toISOString(),
      });
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:reply:${clientRequestId}`] = replyId;
      }
      return post;
    });

    if (!updated) {
      return res.status(404).json({ error: 'Không tìm thấy bình luận.' });
    }
    res.status(201).json(updated);
  });

  app.patch('/api/posts/:id/status', requireLeaderOrAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    const status = req.body?.status === 'hidden' ? 'hidden' : 'approved';
    if (isSupabaseConfigured()) {
      try {
        return res.json(
          await supabaseData.updatePostStatus({ actor: req.user!, id, status })
        );
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể cập nhật trạng thái bài viết.' });
      }
    }
    const post = store.getState().posts.find((p) => p.id === id);
    if (!post) {
      return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    }
    if (req.user!.role === 'leader' && post.authorSystemRole === 'admin') {
      return res.status(403).json({ error: 'Tổ trưởng không thể ẩn bài viết của Quản trị viên.' });
    }

    const updated = await store.mutate((draft) => {
      const target = draft.posts.find((p) => p.id === id)!;
      target.status = status;
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: status === 'hidden' ? 'Ẩn bài viết vi phạm' : 'Duyệt hiển thị bài viết',
        targetType: 'post',
        targetId: target.id,
        targetName: target.authorName,
        details: `${req.user!.role.toUpperCase()} đã chuyển trạng thái bài viết của ${target.authorName} thành ${status}.`,
      });
      return target;
    });
    res.json(updated);
  });

  app.delete('/api/posts/:id', requireAuth, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deletePost({ actor: req.user!, id });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa bài viết.' });
      }
    }
    const post = store.getState().posts.find((p) => p.id === id);
    if (!post) {
      return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    }

    const isOwner = post.authorId === req.user!.id;
    const isAdmin = req.user!.role === 'admin';
    const isLeaderModerating =
      req.user!.role === 'leader' && post.authorSystemRole !== 'admin';

    if (!isOwner && !isAdmin && !isLeaderModerating) {
      return res
        .status(403)
        .json({ error: 'Bạn không có quyền xóa bài viết của người khác.' });
    }

    await store.mutate((draft) => {
      draft.posts = draft.posts.filter((p) => p.id !== id);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: isOwner ? 'Tác giả xóa bài viết' : 'Kiểm duyệt xóa bài viết',
        targetType: 'post',
        targetId: post.id,
        targetName: post.authorName,
        details: `${req.user!.name} (${req.user!.role.toUpperCase()}) đã xóa bài viết của ${post.authorName}: "${post.content.slice(0, 60)}"`,
      });
    });

    res.json({ success: true });
  });

  app.delete('/api/posts/:id/comments/:commentId', requireAuth, async (req: AuthRequest, res) => {
    const { id, commentId } = req.params;
    if (isSupabaseConfigured()) {
      try {
        return res.json(
          await supabaseData.deleteComment({ actor: req.user!, postId: id, commentId })
        );
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa bình luận.' });
      }
    }
    const post = store.getState().posts.find((p) => p.id === id);
    if (!post) return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    const comment = post.comments.find((c) => c.id === commentId);
    if (!comment) return res.status(404).json({ error: 'Không tìm thấy bình luận.' });

    const isOwner = comment.authorId === req.user!.id;
    const isAdmin = req.user!.role === 'admin';
    const isLeaderModerating =
      req.user!.role === 'leader' && comment.authorSystemRole !== 'admin';

    if (!isOwner && !isAdmin && !isLeaderModerating) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa bình luận này.' });
    }

    const updated = await store.mutate((draft) => {
      const targetPost = draft.posts.find((p) => p.id === id);
      if (!targetPost) return null;
      targetPost.comments = targetPost.comments.filter((c) => c.id !== commentId);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: isOwner ? 'Xóa bình luận cá nhân' : 'Kiểm duyệt xóa bình luận',
        targetType: 'comment',
        targetId: comment.id,
        targetName: comment.authorName,
        details: `${req.user!.name} (${req.user!.role.toUpperCase()}) đã xóa bình luận của ${comment.authorName}.`,
      });
      return targetPost;
    });
    res.json(updated);
  });

  // 1-1 Private Chat (Paginated REST + Supabase Realtime)
  app.get('/api/messages/peers', requireAuth, async (req: AuthRequest, res) => {
    const myId = req.user!.id;
    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listChatPeers(myId));
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải danh sách hội thoại.' });
      }
    }
    const state = store.getState();
    const peers: ChatPeer[] = state.users
      .filter((u) => u.id !== myId && !u.locked)
      .map((u) => {
        const member = state.members.find((m) => m.id === u.memberId);
        const convo = state.directMessages.filter(
          (m) =>
            (m.senderId === myId && m.receiverId === u.id) ||
            (m.senderId === u.id && m.receiverId === myId)
        );
        const last = convo[convo.length - 1];
        const unreadCount = convo.filter((m) => m.senderId === u.id && !m.seenAt).length;
        return {
          id: u.id,
          name: u.name,
          username: u.username,
          email: u.email,
          systemRole: u.role,
          roleTitle:
            member?.role ||
            (u.role === 'admin'
              ? 'Quản trị viên'
              : u.role === 'leader'
                ? 'Tổ trưởng Tổ 3'
                : 'Thành viên Tổ 3'),
          accentColor: member?.accentColor || (u.role === 'leader' ? 'violet' : 'blue'),
          avatarUrl: u.avatarUrl || member?.avatarUrl,
          lastMessage: last
            ? last.content || (last.attachment ? `[Tệp] ${last.attachment.fileName}` : '')
            : undefined,
          lastMessageAt: last?.createdAt,
          unreadCount,
          lastSeenAt: u.lastSeenAt,
        };
      })
      .sort((a, b) => {
        if (a.lastMessageAt && b.lastMessageAt) {
          return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
        }
        if (a.lastMessageAt) return -1;
        if (b.lastMessageAt) return 1;
        return a.name.localeCompare(b.name, 'vi');
      });

    res.json(peers);
  });

  app.get('/api/messages/:peerId', requireAuth, async (req: AuthRequest, res) => {
    const myId = req.user!.id;
    const peerId = req.params.peerId;
    const paginated = req.query.paginated === 'true';
    const limit = parsePositiveInt(req.query.limit, 25, 100);
    const before = typeof req.query.before === 'string' && req.query.before ? req.query.before : undefined;

    if (isSupabaseConfigured()) {
      try {
        if (paginated) {
          return res.json(
            await supabaseData.listConversationPaginated(myId, peerId, { limit, before })
          );
        }
        return res.json(await supabaseData.listConversation(myId, peerId));
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải tin nhắn.' });
      }
    }

    const peer = store.getState().users.find((u) => u.id === peerId);
    if (!peer) {
      return res.status(404).json({ error: 'Không tìm thấy người nhận.' });
    }
    if (!before) {
      const seenAt = new Date().toISOString();
      await store.mutate((draft) => {
        for (const m of draft.directMessages) {
          if (m.senderId === peerId && m.receiverId === myId && !m.seenAt) {
            m.seenAt = seenAt;
          }
        }
      });
    }
    const allMessages = store
      .getState()
      .directMessages.filter(
        (m) =>
          (m.senderId === myId && m.receiverId === peerId) ||
          (m.senderId === peerId && m.receiverId === myId)
      )
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    if (!paginated) {
      return res.json(allMessages);
    }

    const filtered = before
      ? allMessages.filter((m) => new Date(m.createdAt).getTime() < new Date(before).getTime())
      : allMessages;
    const hasMore = filtered.length > limit;
    const sliced = filtered.slice(Math.max(0, filtered.length - limit));
    res.json({
      messages: sliced,
      hasMore,
      nextCursor: sliced[0]?.createdAt || null,
    });
  });

  app.patch('/api/messages/:peerId/seen', requireAuth, async (req: AuthRequest, res) => {
    const myId = req.user!.id;
    const peerId = req.params.peerId;
    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.markMessagesSeen(myId, peerId);
        if (result.updatedIds.length > 0) {
          broadcastChatSeen({
            seenByUserId: myId,
            peerId,
            seenAt: result.seenAt,
            updatedIds: result.updatedIds,
          });
        }
        return res.json(result);
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể cập nhật trạng thái đã xem.' });
      }
    }
    const seenAt = new Date().toISOString();
    const updatedIds: string[] = [];
    await store.mutate((draft) => {
      for (const m of draft.directMessages) {
        if (m.senderId === peerId && m.receiverId === myId && !m.seenAt) {
          m.seenAt = seenAt;
          updatedIds.push(m.id);
        }
      }
    });
    if (updatedIds.length > 0) {
      broadcastChatSeen({ seenByUserId: myId, peerId, seenAt, updatedIds });
    }
    res.json({ seenAt, updatedIds });
  });

  app.post('/api/messages/:messageId/react', requireAuth, messageRateLimit, async (req: AuthRequest, res) => {
    const { messageId } = req.params;
    const emoji = sanitizeText(req.body?.emoji, 12);
    if (!VALID_DM_REACTION_EMOJIS.has(emoji)) {
      return res.status(400).json({ error: 'Biểu tượng cảm xúc không được hỗ trợ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.toggleDirectMessageReaction({
          actor: req.user!,
          messageId,
          emoji,
        });
        broadcastChatUpdated(updated);
        return res.json(updated);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể thả cảm xúc cho tin nhắn.' });
      }
    }

    let forbidden = false;
    const updated = await store.mutate((draft) => {
      const msg = draft.directMessages.find((m) => m.id === messageId);
      if (!msg) return null;
      if (msg.senderId !== req.user!.id && msg.receiverId !== req.user!.id) {
        forbidden = true;
        return null;
      }
      msg.reactions = msg.reactions || {};
      const current = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji] : [];
      if (current.includes(req.user!.id)) {
        const next = current.filter((uid) => uid !== req.user!.id);
        if (next.length > 0) {
          msg.reactions[emoji] = next;
        } else {
          delete msg.reactions[emoji];
        }
      } else {
        msg.reactions[emoji] = [...current, req.user!.id];
      }
      return msg;
    });

    if (forbidden) {
      return res.status(403).json({ error: 'Bạn không có quyền thả cảm xúc vào tin nhắn này.' });
    }
    if (!updated) {
      return res.status(404).json({ error: 'Không tìm thấy tin nhắn.' });
    }
    broadcastChatUpdated(updated);
    res.json(updated);
  });

  app.post('/api/messages', requireAuth, messageRateLimit, async (req: AuthRequest, res) => {
    const receiverId = sanitizeText(req.body?.receiverId, 80);
    const content = sanitizeText(req.body?.content, 2000);
    const safeAttachment = sanitizeChatAttachment(req.body?.attachment);
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);

    if (!content && !safeAttachment) {
      return res.status(400).json({ error: 'Tin nhắn hoặc tệp đính kèm không được trống.' });
    }

    // Validate optional replyTo against authoritative message in the same conversation
    let safeReplyTo: MessageQuote | undefined;
    const rawReplyId = sanitizeText(req.body?.replyTo?.id, 80);
    if (rawReplyId) {
      const quoted = isSupabaseConfigured()
        ? await supabaseData.getDirectMessageById(rawReplyId).catch(() => null)
        : store.getState().directMessages.find((m) => m.id === rawReplyId) || null;
      if (
        quoted &&
        ((quoted.senderId === req.user!.id && quoted.receiverId === receiverId) ||
          (quoted.senderId === receiverId && quoted.receiverId === req.user!.id))
      ) {
        safeReplyTo = {
          id: quoted.id,
          senderId: quoted.senderId,
          senderName: quoted.senderName,
          content: quoted.content.slice(0, 220),
          ...(quoted.attachment
            ? {
                attachmentKind: quoted.attachment.kind,
                attachmentFileName: quoted.attachment.fileName,
              }
            : {}),
        };
      }
    }

    // Validate optional forwardedFrom
    let safeForwardedFrom: MessageForwardInfo | undefined;
    const rawForward = req.body?.forwardedFrom;
    if (rawForward && typeof rawForward === 'object') {
      const origId = sanitizeText(rawForward.originalMessageId, 80);
      if (origId) {
        const origMsg = isSupabaseConfigured()
          ? await supabaseData.getDirectMessageById(origId).catch(() => null)
          : store.getState().directMessages.find((m) => m.id === origId) || null;
        if (
          origMsg &&
          (origMsg.senderId === req.user!.id || origMsg.receiverId === req.user!.id)
        ) {
          safeForwardedFrom = {
            originalSenderName: origMsg.senderName,
            originalMessageId: origMsg.id,
          };
        }
      } else {
        const fallbackName = sanitizeText(rawForward.originalSenderName, 80);
        if (fallbackName) {
          safeForwardedFrom = { originalSenderName: fallbackName };
        }
      }
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.sendDirectMessage({
          sender: req.user!,
          receiverId,
          content,
          attachment: safeAttachment,
          replyTo: safeReplyTo,
          forwardedFrom: safeForwardedFrom,
          clientRequestId,
        });
        broadcastChatMessage(created);
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể gửi tin nhắn.' });
      }
    }

    const receiver = store.getState().users.find((u) => u.id === receiverId && !u.locked);
    if (!receiver) {
      return res.status(404).json({ error: 'Người nhận không tồn tại hoặc đang bị khóa.' });
    }

    const created = await store.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:dm:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.directMessages.find((m) => m.id === existingId);
          if (found) return found;
        }
      }
      const msg: DirectMessage = {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        senderId: req.user!.id,
        senderName: req.user!.name,
        senderSystemRole: req.user!.role,
        receiverId: receiver.id,
        content,
        attachment: safeAttachment,
        replyTo: safeReplyTo,
        forwardedFrom: safeForwardedFrom,
        createdAt: new Date().toISOString(),
      };
      draft.directMessages.push(msg);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:dm:${clientRequestId}`] = msg.id;
      }
      return msg;
    });

    broadcastChatMessage(created);
    res.status(201).json(created);
  });

  // Members
  app.get('/api/members', async (_req, res) => {
    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listMembers());
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải danh sách thành viên.' });
      }
    }
    const state = store.getState();
    const sanitized = state.members.map(({ email: _email, ...rest }) => {
      const linkedUser = state.users.find((u) => u.memberId === rest.id);
      return {
        ...rest,
        systemRole: linkedUser ? linkedUser.role : rest.systemRole || 'member',
        lastSeenAt: linkedUser?.lastSeenAt,
      };
    });
    res.json(sanitized);
  });

  app.post('/api/members', requireAdmin, async (req: AuthRequest, res) => {
    const name = sanitizeText(req.body?.name, 80);
    const role = sanitizeText(req.body?.role, 60) || 'Thành viên Tổ 3';
    const bio = sanitizeText(req.body?.bio, 400) || 'Thành viên năng động của Tổ 3 lớp 8C.';
    const motto =
      sanitizeText(req.body?.motto, 180) ||
      'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!';
    const subjects = Array.isArray(req.body?.subjects)
      ? req.body.subjects.filter((s: unknown): s is string => typeof s === 'string').slice(0, 5)
      : ['Toán học'];
    const achievements = Array.isArray(req.body?.achievements)
      ? req.body.achievements.filter((a: unknown): a is string => typeof a === 'string').slice(0, 5)
      : ['Thành viên tích cực Tổ 3'];

    if (name.length < 2) {
      return res.status(400).json({ error: 'Tên thành viên không hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createMember({
          actor: req.user!,
          name,
          role,
          subjects: subjects.length > 0 ? subjects : ['Toán học'],
          bio,
          motto,
          achievements,
        });
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể thêm thành viên.' });
      }
    }

    const created = await store.mutate((draft) => {
      const colors = ['blue', 'violet', 'indigo', 'sky'] as const;
      const codeNum = String(draft.members.length + 1).padStart(2, '0');
      const member = {
        id: `m-${crypto.randomUUID().slice(0, 8)}`,
        name,
        role,
        systemRole: 'member' as const,
        studentCode: `8C-03${codeNum}`,
        subjects: subjects.length > 0 ? subjects : ['Toán học'],
        bio,
        motto,
        achievements,
        accentColor: colors[draft.members.length % colors.length],
        joinedAt: new Date().toISOString(),
      };
      draft.members.push(member);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Thêm hồ sơ thành viên',
        targetType: 'member',
        targetId: member.id,
        targetName: member.name,
        details: `Admin đã thêm ${member.name} vào danh sách thành viên Tổ 3.`,
      });
      return member;
    });

    res.status(201).json(created);
  });

  app.patch('/api/members/:id', requireAuth, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (req.user!.role !== 'admin' && req.user!.memberId !== id) {
      return res.status(403).json({ error: 'Bạn chỉ có thể chỉnh sửa hồ sơ của chính mình.' });
    }

    if (req.body?.systemRole !== undefined) {
      return res
        .status(403)
        .json({ error: 'Không được phép tự thay đổi phân quyền (role) từ hồ sơ cá nhân.' });
    }

    let avatarUrl: string | null | undefined;
    if (req.body?.avatarUrl !== undefined) {
      if (req.body.avatarUrl === null || req.body.avatarUrl === '') {
        avatarUrl = null;
      } else {
        const candidate = sanitizeText(req.body.avatarUrl, 500);
        if (!isSafeImageUrl(candidate)) {
          return res.status(400).json({ error: 'Đường dẫn ảnh đại diện không hợp lệ.' });
        }
        avatarUrl = candidate;
      }
    }

    const accentColor =
      typeof req.body?.accentColor === 'string' && VALID_ACCENT_COLORS.has(req.body.accentColor as any)
        ? (req.body.accentColor as 'blue' | 'violet' | 'indigo' | 'sky')
        : undefined;

    const preferences: UserPreferences | undefined =
      req.body?.preferences && typeof req.body.preferences === 'object'
        ? {
            compactView: Boolean(req.body.preferences.compactView),
            soundAlerts: Boolean(req.body.preferences.soundAlerts),
            realtimeToasts:
              req.body.preferences.realtimeToasts === undefined
                ? true
                : Boolean(req.body.preferences.realtimeToasts),
            saveAiHistory: Boolean(req.body.preferences.saveAiHistory),
          }
        : undefined;

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.updateMember({
          actor: req.user!,
          id,
          name: req.body?.name !== undefined ? sanitizeText(req.body.name, 80) : undefined,
          role:
            req.user!.role === 'admin' && req.body?.role !== undefined
              ? sanitizeText(req.body.role, 60)
              : undefined,
          bio: req.body?.bio !== undefined ? sanitizeText(req.body.bio, 400) : undefined,
          motto: req.body?.motto !== undefined ? sanitizeText(req.body.motto, 180) : undefined,
          subjects: Array.isArray(req.body?.subjects)
            ? req.body.subjects
                .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
                .slice(0, 5)
            : undefined,
          avatarUrl,
          accentColor,
          preferences,
        });
        return res.json(updated);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể cập nhật hồ sơ.' });
      }
    }

    const updated = await store.mutate((draft) => {
      const target = draft.members.find((m) => m.id === id);
      if (!target) return null;
      const linkedUser = draft.users.find((u) => u.memberId === id);

      if (req.body?.name && sanitizeText(req.body.name, 80).length >= 2) {
        target.name = sanitizeText(req.body.name, 80);
        if (linkedUser) {
          linkedUser.name = target.name;
          for (const a of draft.announcements) {
            if (a.authorId === linkedUser.id) a.authorName = target.name;
          }
          for (const p of draft.posts) {
            if (p.authorId === linkedUser.id) p.authorName = target.name;
            for (const c of p.comments) {
              if (c.authorId === linkedUser.id) c.authorName = target.name;
              for (const r of c.replies) {
                if (r.authorId === linkedUser.id) r.authorName = target.name;
              }
            }
          }
        }
      }
      if (req.user!.role === 'admin' && req.body?.role) {
        target.role = sanitizeText(req.body.role, 60);
      }
      if (req.body?.bio !== undefined) {
        target.bio = sanitizeText(req.body.bio, 400);
      }
      if (req.body?.motto !== undefined) {
        target.motto = sanitizeText(req.body.motto, 180);
      }
      if (Array.isArray(req.body?.subjects)) {
        target.subjects = req.body.subjects
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 5);
      }
      if (avatarUrl !== undefined) {
        target.avatarUrl = avatarUrl || undefined;
        if (linkedUser) {
          linkedUser.avatarUrl = avatarUrl || undefined;
        }
      }
      if (accentColor) {
        target.accentColor = accentColor;
      }
      if (preferences && linkedUser) {
        linkedUser.preferences = preferences;
      }
      if (linkedUser) {
        linkedUser.updatedAt = new Date().toISOString();
      }
      return target;
    });

    if (!updated) {
      return res.status(404).json({ error: 'Không tìm thấy thành viên.' });
    }
    const { email: _email, ...sanitized } = updated;
    res.json(sanitized);
  });

  app.delete('/api/members/:id', requireAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteMember({ actor: req.user!, id });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa thành viên.' });
      }
    }
    const target = store.getState().members.find((m) => m.id === id);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy thành viên.' });
    }
    await store.mutate((draft) => {
      draft.members = draft.members.filter((m) => m.id !== id);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Xóa hồ sơ thành viên',
        targetType: 'member',
        targetId: target.id,
        targetName: target.name,
        details: `Admin đã xóa hồ sơ thành viên ${target.name}.`,
      });
    });
    res.json({ success: true });
  });

  // Documents
  app.get('/api/documents', async (req, res) => {
    const limit = req.query.limit ? parsePositiveInt(req.query.limit, 24, 100) : undefined;
    const offset = req.query.offset ? Math.max(0, Number(req.query.offset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listDocuments(limit ? { limit, offset } : undefined));
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải tài liệu.' });
      }
    }
    const list = [...store.getState().documents].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    res.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/documents', requireAuth, async (req: AuthRequest, res) => {
    const title = sanitizeText(req.body?.title, 180);
    const description = sanitizeText(req.body?.description, 600);
    const subject = req.body?.subject as DocumentSubject;
    const format = req.body?.format as DocumentFormat;
    const fileName = sanitizeText(req.body?.fileName, 160) || 'Tai_lieu_To3.pdf';
    const fileSize = sanitizeText(req.body?.fileSize, 32) || '120 KB';
    const storedFileName = sanitizeText(req.body?.storedFileName, 240);
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);
    const previewContent =
      sanitizeText(req.body?.previewContent, 6000) ||
      `Tài liệu "${title}" được chia sẻ bởi ${req.user!.name} (Tổ 3 lớp 8C).\nMôn học: ${subject}\nMô tả: ${description}`;

    if (title.length < 3 || !VALID_SUBJECTS.has(subject) || !VALID_FORMATS.has(format)) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ tiêu đề, môn học và định dạng tài liệu.' });
    }

    let uploadedFilePath: string | undefined;
    if (storedFileName) {
      if (
        isSupabaseConfigured() &&
        (storedFileName.startsWith('uploads:') ||
          storedFileName.startsWith('private-attachments:') ||
          storedFileName.startsWith('https://'))
      ) {
        uploadedFilePath = storedFileName;
      } else if (!isServerlessRuntime()) {
        const base = path.basename(storedFileName);
        const candidate = path.resolve(UPLOAD_DIR, base);
        if (candidate.startsWith(UPLOAD_DIR + path.sep) && fs.existsSync(candidate)) {
          uploadedFilePath = base;
        }
      }
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createDocument({
          actor: req.user!,
          title,
          description: description || 'Tài liệu học tập Tổ 3 lớp 8C.',
          subject,
          format,
          fileName,
          fileSize,
          uploadedFilePath,
          previewContent,
          clientRequestId,
        });
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể chia sẻ tài liệu.' });
      }
    }

    const created = await store.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:doc:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.documents.find((d) => d.id === existingId);
          if (found) return found;
        }
      }
      const doc = {
        id: `doc-${crypto.randomUUID().slice(0, 8)}`,
        title,
        description: description || 'Tài liệu học tập Tổ 3 lớp 8C.',
        subject,
        format,
        fileName,
        fileSize,
        uploadedFilePath,
        previewContent,
        authorId: req.user!.id,
        authorName: req.user!.name,
        authorSystemRole: req.user!.role,
        downloads: 0,
        createdAt: new Date().toISOString(),
      };
      draft.documents.unshift(doc);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:doc:${clientRequestId}`] = doc.id;
      }
      return doc;
    });

    res.status(201).json(created);
  });

  app.get('/api/documents/:id/download', async (req, res) => {
    const { id } = req.params;
    const doc = isSupabaseConfigured()
      ? await supabaseData.downloadDocument(id).then((r) => r.doc).catch(() => null)
      : await store.mutate((draft) => {
          const found = draft.documents.find((d) => d.id === id);
          if (!found) return null;
          found.downloads += 1;
          return found;
        });

    if (!doc) {
      return res.status(404).json({ error: 'Không tìm thấy tài liệu.' });
    }

    if (doc.uploadedFilePath) {
      if (isSupabaseConfigured()) {
        const signedUrl = await supabaseData
          .createSignedStorageDownload(doc.uploadedFilePath, doc.fileName)
          .catch(() => null);
        if (signedUrl) {
          return res.redirect(302, signedUrl);
        }
      } else if (!isServerlessRuntime()) {
        const base = path.basename(doc.uploadedFilePath);
        const resolved = path.resolve(UPLOAD_DIR, base);
        if (resolved.startsWith(UPLOAD_DIR + path.sep) && fs.existsSync(resolved)) {
          return res.download(resolved, doc.fileName);
        }
      }
    }

    const fallbackDownloadName = `${doc.fileName.replace(/\.[^/.]+$/, '')}_To3_8C.txt`;
    const body = `${doc.title}\nMôn học: ${doc.subject} | Định dạng gốc: ${doc.format}\nNgười chia sẻ: ${doc.authorName}\n----------------------------------------\n\n${doc.previewContent}\n`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fallbackDownloadName)}"`);
    res.send(body);
  });

  app.delete('/api/documents/:id', requireAuth, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteDocument({ actor: req.user!, id });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa tài liệu.' });
      }
    }
    const doc = store.getState().documents.find((d) => d.id === id);
    if (!doc) return res.status(404).json({ error: 'Không tìm thấy tài liệu.' });
    if (req.user!.role !== 'admin' && doc.authorId !== req.user!.id) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa tài liệu này.' });
    }
    await store.mutate((draft) => {
      draft.documents = draft.documents.filter((d) => d.id !== id);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Xóa tài liệu học tập',
        targetType: 'document',
        targetId: doc.id,
        targetName: doc.title,
        details: `${req.user!.name} đã xóa tài liệu "${doc.title}".`,
      });
    });
    res.json({ success: true });
  });

  // Gallery
  app.get('/api/gallery', async (req, res) => {
    const limit = req.query.limit ? parsePositiveInt(req.query.limit, 24, 100) : undefined;
    const offset = req.query.offset ? Math.max(0, Number(req.query.offset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return res.json(await supabaseData.listGallery(limit ? { limit, offset } : undefined));
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Không thể tải thư viện ảnh.' });
      }
    }
    const list = [...store.getState().gallery].sort(
      (a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime()
    );
    res.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/gallery', requireAuth, async (req: AuthRequest, res) => {
    const title = sanitizeText(req.body?.title, 150);
    const description = sanitizeText(req.body?.description, 400);
    const eventTag = sanitizeText(req.body?.eventTag, 40) || 'Hoạt động Tổ 3';
    const imageUrl = sanitizeText(req.body?.imageUrl, 500);
    const capturedAt = sanitizeText(req.body?.capturedAt, 20) || new Date().toISOString().slice(0, 10);
    const clientRequestId = sanitizeClientRequestId(req.body?.clientRequestId);

    if (title.length < 3 || !isSafeImageUrl(imageUrl)) {
      return res.status(400).json({ error: 'Vui lòng nhập tiêu đề và tải lên hình ảnh hợp lệ.' });
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createGalleryItem({
          actor: req.user!,
          title,
          description: description || 'Khoảnh khắc đáng nhớ của Tổ 3 lớp 8C.',
          eventTag,
          imageUrl,
          photographer: req.user!.name,
          clientRequestId,
        });
        return res.status(201).json(created);
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể lưu ảnh.' });
      }
    }

    const created = await store.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${req.user!.id}:gal:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.gallery.find((g) => g.id === existingId);
          if (found) return found;
        }
      }
      const item = {
        id: `gal-${crypto.randomUUID().slice(0, 8)}`,
        title,
        description: description || 'Khoảnh khắc đáng nhớ của Tổ 3 lớp 8C.',
        eventTag,
        imageUrl,
        photographer: req.user!.name,
        capturedAt,
      };
      draft.gallery.unshift(item);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${req.user!.id}:gal:${clientRequestId}`] = item.id;
      }
      return item;
    });
    res.status(201).json(created);
  });

  app.delete('/api/gallery/:id', requireAdmin, async (req: AuthRequest, res) => {
    const { id } = req.params;
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteGalleryItem({ actor: req.user!, id });
        return res.json({ success: true });
      } catch (err: any) {
        return res
          .status(err?.status || 500)
          .json({ error: err?.message || 'Không thể xóa ảnh.' });
      }
    }
    const item = store.getState().gallery.find((g) => g.id === id);
    if (!item) return res.status(404).json({ error: 'Không tìm thấy ảnh.' });
    await store.mutate((draft) => {
      draft.gallery = draft.gallery.filter((g) => g.id !== id);
      store.appendAuditLog(draft, {
        actorId: req.user!.id,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'Xóa ảnh thư viện',
        targetType: 'system',
        targetId: item.id,
        targetName: item.title,
        details: `Admin đã xóa ảnh "${item.title}" khỏi thư viện.`,
      });
    });
    res.json({ success: true });
  });

  // T3 AI Assistant Routes (Standard + SSE Streaming)
  app.post('/api/ai/chat-stream', aiRateLimit, async (req, res) => {
    const message = sanitizeText(req.body?.message, 2000);
    const history = Array.isArray(req.body?.history)
      ? req.body.history
          .filter(
            (item: any) =>
              item &&
              (item.role === 'user' || item.role === 'model') &&
              typeof item.text === 'string'
          )
          .slice(-8)
          .map((item: any) => ({ role: item.role, text: item.text.slice(0, 1500) }))
      : [];

    if (!message) {
      return res.status(400).json({ error: 'Vui lòng nhập câu hỏi cho T3 AI Assistant.' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      for await (const textChunk of askT3AssistantStream(message, history, abortController.signal)) {
        if (abortController.signal.aborted) break;
        res.write(`data: ${JSON.stringify({ type: 'chunk', text: textChunk })}\n\n`);
      }
      if (!abortController.signal.aborted) {
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
      }
      res.end();
    } catch (err: any) {
      if (!abortController.signal.aborted) {
        const msg = err?.message || 'T3 AI Assistant hiện không khả dụng.';
        res.write(`data: ${JSON.stringify({ type: 'error', error: msg })}\n\n`);
      }
      res.end();
    }
  });

  app.post('/api/ai/chat', aiRateLimit, async (req, res) => {
    try {
      const message = sanitizeText(req.body?.message, 2000);
      const history = Array.isArray(req.body?.history)
        ? req.body.history
            .filter(
              (item: any) =>
                item &&
                (item.role === 'user' || item.role === 'model') &&
                typeof item.text === 'string'
            )
            .slice(-8)
            .map((item: any) => ({ role: item.role, text: item.text.slice(0, 1500) }))
        : [];
      if (!message) {
        return res.status(400).json({ error: 'Vui lòng nhập câu hỏi cho T3 AI Assistant.' });
      }
      const reply = await askT3Assistant(message, history);
      res.json({ reply });
    } catch (err: any) {
      const msg = err?.message || 'T3 AI Assistant hiện không khả dụng.';
      const status = err?.status || (msg.includes('GEMINI_API_KEY') ? 503 : 500);
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/ai/summarize', aiRateLimit, async (req, res) => {
    try {
      const title = sanitizeText(req.body?.title, 200);
      const content = sanitizeText(req.body?.content, 5000);
      if (!content) {
        return res.status(400).json({ error: 'Thiếu nội dung thông báo để tóm tắt.' });
      }
      const summary = await summarizeAnnouncement(title || 'Thông báo Tổ 3', content);
      res.json({ summary });
    } catch (err: any) {
      const msg = err?.message || 'Không thể tóm tắt thông báo.';
      const status = err?.status || (msg.includes('GEMINI_API_KEY') ? 503 : 500);
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/ai/suggest-post', aiRateLimit, async (req, res) => {
    try {
      const topic = sanitizeText(req.body?.topic, 300);
      const tone = sanitizeText(req.body?.tone, 100);
      const draft = await suggestPostContent(topic, tone);
      res.json({ draft });
    } catch (err: any) {
      const msg = err?.message || 'Không thể gợi ý bài viết.';
      const status = err?.status || (msg.includes('GEMINI_API_KEY') ? 503 : 500);
      res.status(status).json({ error: msg });
    }
  });

  return app;
}

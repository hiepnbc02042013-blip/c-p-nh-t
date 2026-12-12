import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  askT3Assistant,
  askT3AssistantStream,
  suggestPostContent,
  summarizeAnnouncement,
} from './ai.ts';
import {
  hashPassword,
  isEnvAdminConfigured,
  needsAdminSetup,
  signTokenAsync,
  verifyConstantTime,
  verifyPassword,
  verifyTokenAsync,
} from './auth.ts';
import { supabaseData } from './dataModules.ts';
import {
  getDmStreakSummary,
  listDmStreaksForUser,
  recordDmStreakActivity,
} from './dmStreakService.ts';
import { getLocalFallbackBackend } from './localFallback.ts';
import {
  getAdminSyncOverview,
  getDataRevision,
  getServerBuildId,
  markDataMutated,
  runAdminBackupAndSyncVerification,
  scheduleSilentRepublishSync,
} from './republishSync.ts';
import {
  getRuntimeEnv,
  isCloudflareWorkersRuntime,
  isServerlessRuntime,
  randomHex,
  setRuntimeEnv,
  utf8Bytes,
  type RuntimeEnvMap,
} from './runtimeEnv.ts';
import type { StoreSchema } from './store.ts';
import {
  getMissingSupabaseEnvVars,
  getSupabasePublicConfig,
  isSupabaseConfigured,
} from './supabase.ts';
import {
  enqueueVoiceCallSignal,
  getActiveCallForUser,
  getIceServerConfig,
  getTurnDiagnosticSummary,
  initiateVoiceCall,
  listVoiceCallSignalsSince,
  logVoiceCallDiagnostic,
  updateVoiceCallStatus,
  verifyParticipantAccess,
} from './voiceCallService.ts';
import { normalizePinterestAttachment } from '../src/utils/pinterest.ts';
import {
  DM_REACTION_EMOJIS,
  type AnnouncementCategory,
  type AuthUser,
  type ChatAttachment,
  type ChatPeer,
  type DirectMessage,
  type DmStreakSummary,
  type DocumentFormat,
  type DocumentSubject,
  type ManagedUserAccount,
  type MessageForwardInfo,
  type MessageQuote,
  type ReactionType,
  type UserPreferences,
  type UserRole,
  type VoiceCallSession,
  type VoiceCallStatus,
} from '../src/types.ts';

type AppVariables = {
  user?: AuthUser;
};

type AppEnv = {
  Bindings: RuntimeEnvMap;
  Variables: AppVariables;
};

type AppContext = Context<AppEnv>;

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

function getFileExtLower(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() || '';
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx).toLowerCase();
}

function getBaseName(fileName: string): string {
  return (fileName.split(/[\\/]/).pop() || '').trim();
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

export function isAllowedOrigin(origin: string, requestUrl?: string): boolean {
  try {
    const parsed = new URL(origin);
    if (requestUrl) {
      try {
        if (new URL(requestUrl).origin === parsed.origin) {
          return true;
        }
      } catch {
        // ignore malformed requestUrl
      }
    }
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return true;
    }
    if (
      parsed.hostname.endsWith('.pages.dev') ||
      parsed.hostname.endsWith('.workers.dev')
    ) {
      return true;
    }
    const extraAllowed = getRuntimeEnv('ALLOWED_ORIGINS')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && s !== '*');
    const configuredUrls = [
      getRuntimeEnv('APP_URL'),
      getRuntimeEnv('CF_PAGES_URL'),
      ...extraAllowed,
    ].filter((u): u is string => Boolean(u && u.startsWith('http')));
    for (const allowed of configuredUrls) {
      try {
        if (new URL(allowed).origin === parsed.origin) return true;
      } catch {
        // ignore malformed configured URL
      }
    }
  } catch {
    return false;
  }
  return false;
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

function sanitizeStoragePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, 300);
  if (!trimmed || trimmed.includes('..')) return undefined;
  if (/^(uploads|private-attachments):[a-zA-Z0-9._/-]+$/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function checkLocalOptimisticConflict(
  existingUpdatedAt: string | undefined,
  existingCreatedAt: string | undefined,
  expectedUpdatedAt: unknown
): { conflict: true; latestUpdatedAt: string } | null {
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt.trim()) return null;
  const expectedMs = Date.parse(expectedUpdatedAt);
  const currentRaw = existingUpdatedAt || existingCreatedAt;
  if (!Number.isFinite(expectedMs) || !currentRaw) return null;
  const currentMs = Date.parse(currentRaw);
  if (Number.isFinite(currentMs) && currentMs > expectedMs) {
    return { conflict: true, latestUpdatedAt: currentRaw };
  }
  return null;
}

function sanitizeChatAttachment(raw: unknown): ChatAttachment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  if (candidate.kind === 'pinterest_gif') {
    return normalizePinterestAttachment(candidate);
  }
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
  const storagePath = sanitizeStoragePath(candidate.storagePath);
  const posterStoragePath = sanitizeStoragePath(candidate.posterStoragePath);
  return {
    url: candidate.url.slice(0, 800),
    fileName: sanitizeText(candidate.fileName, 160) || 'tep-dinh-kem',
    fileSize: sanitizeText(candidate.fileSize, 32) || '',
    kind,
    ...(posterUrl ? { posterUrl } : {}),
    ...(storagePath ? { storagePath } : {}),
    ...(posterStoragePath ? { posterStoragePath } : {}),
    ...(typeof candidate.mimeType === 'string' && candidate.mimeType
      ? { mimeType: sanitizeText(candidate.mimeType, 80) }
      : {}),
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

async function parseJsonBody(c: AppContext): Promise<Record<string, any>> {
  try {
    const body = await c.req.json();
    return body && typeof body === 'object' ? (body as Record<string, any>) : {};
  } catch {
    return {};
  }
}

function extractBearerToken(c: AppContext): string | null {
  const header = c.req.header('authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

const optionalAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = extractBearerToken(c);
  if (token) {
    const user = await verifyTokenAsync(token);
    if (user && !user.locked) {
      c.set('user', user);
    }
  }
  await next();
};

const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = extractBearerToken(c);
  if (!token) {
    return c.json({ error: 'Yêu cầu đăng nhập để tiếp tục.' }, 401);
  }
  const user = await verifyTokenAsync(token);
  if (!user) {
    return c.json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' }, 401);
  }
  if (user.locked) {
    return c.json({ error: 'Tài khoản của bạn đã bị Quản trị viên khóa.' }, 403);
  }
  c.set('user', user);
  await next();
};

const requireLeaderOrAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Yêu cầu đăng nhập để tiếp tục.' }, 401);
  }
  if (user.role !== 'leader' && user.role !== 'admin') {
    return c.json(
      { error: 'Chức năng này chỉ dành cho Tổ trưởng hoặc Quản trị viên Tổ 3.' },
      403
    );
  }
  await next();
};

const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Yêu cầu đăng nhập để tiếp tục.' }, 401);
  }
  if (user.role !== 'admin') {
    return c.json({ error: 'Chỉ Quản trị viên hệ thống mới có quyền thực hiện thao tác này.' }, 403);
  }
  await next();
};

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function createRateLimiter(
  bucketName: string,
  maxRequests: number,
  windowMs: number
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actorKey =
      c.get('user')?.id ||
      c.req.header('cf-connecting-ip') ||
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      'unknown';
    const key = `${bucketName}:${actorKey}`;
    const now = Date.now();
    const existing = rateBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return await next();
    }
    if (existing.count >= maxRequests) {
      const retrySeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      c.header('Retry-After', String(retrySeconds));
      return c.json(
        {
          error: `Bạn thao tác quá nhanh. Vui lòng thử lại sau ${retrySeconds} giây.`,
        },
        429
      );
    }
    existing.count += 1;
    await next();
  };
}

export interface ApiRouterOptions {
  onDirectMessageCreated?: (msg: DirectMessage) => void | Promise<void>;
  onDirectMessageUpdated?: (msg: DirectMessage) => void | Promise<void>;
  onDirectMessagesSeen?: (payload: {
    seenByUserId: string;
    peerId: string;
    seenAt: string;
    updatedIds: string[];
  }) => void | Promise<void>;
  onVoiceCallEvent?: (
    targetUserId: string,
    event: {
      type: string;
      call?: VoiceCallSession;
      callId?: string;
      fromUserId?: string;
      data?: unknown;
    }
  ) => void | Promise<void>;
  onStreakUpdated?: (
    senderId: string,
    receiverId: string,
    forSender: DmStreakSummary,
    forReceiver: DmStreakSummary
  ) => void | Promise<void>;
  onBackgroundTask?: (promise: Promise<unknown>) => void;
}

export function createApiRouter(options: ApiRouterOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const scheduleBackground = (c: AppContext, task: Promise<unknown> | void) => {
    if (!task) return;
    const safePromise = Promise.resolve(task).catch(() => {});
    options.onBackgroundTask?.(safePromise);
    try {
      c.executionCtx?.waitUntil?.(safePromise);
    } catch {
      // Hono throws when accessing executionCtx outside Workers — safe to ignore in Node
    }
  };

  const broadcastChatMessage = (c: AppContext, msg: DirectMessage) => {
    scheduleBackground(c, options.onDirectMessageCreated?.(msg));
  };
  const broadcastChatUpdated = (c: AppContext, msg: DirectMessage) => {
    scheduleBackground(c, options.onDirectMessageUpdated?.(msg));
  };
  const broadcastChatSeen = (
    c: AppContext,
    payload: { seenByUserId: string; peerId: string; seenAt: string; updatedIds: string[] }
  ) => {
    scheduleBackground(c, options.onDirectMessagesSeen?.(payload));
  };
  const broadcastVoiceCallEvent = (
    c: AppContext,
    targetUserId: string,
    event: {
      type: string;
      call?: VoiceCallSession;
      callId?: string;
      fromUserId?: string;
      data?: unknown;
    }
  ) => {
    scheduleBackground(c, options.onVoiceCallEvent?.(targetUserId, event));
  };
  const broadcastStreakUpdated = (
    c: AppContext,
    senderId: string,
    receiverId: string,
    forSender: DmStreakSummary,
    forReceiver: DmStreakSummary
  ) => {
    scheduleBackground(c, options.onStreakUpdated?.(senderId, receiverId, forSender, forReceiver));
  };

  const authRateLimit = createRateLimiter('auth', 25, 60_000);
  const messageRateLimit = createRateLimiter('dm', 30, 30_000);
  const callRateLimit = createRateLimiter('call', 45, 30_000);
  const aiRateLimit = createRateLimiter('ai', 15, 60_000);
  const uploadRateLimit = createRateLimiter('upload', 20, 60_000);

  // Sync Cloudflare Workers `env` bindings & attach baseline security + CORS headers
  app.use('*', async (c, next) => {
    if (c.env && typeof c.env === 'object') {
      setRuntimeEnv(c.env);
    }

    const origin = c.req.header('origin');
    const allowedOrigin = origin && isAllowedOrigin(origin, c.req.url) ? origin : null;

    if (c.req.method === 'OPTIONS') {
      if (allowedOrigin) {
        c.header('Access-Control-Allow-Origin', allowedOrigin);
        c.header('Vary', 'Origin');
        c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }
      return c.body(null, 204);
    }

    await next();

    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (allowedOrigin) {
      c.header('Access-Control-Allow-Origin', allowedOrigin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
  });

  // Track successful dataset mutations for background revision sync
  app.use('/api/*', async (c, next) => {
    await next();
    const path = c.req.path;
    if (
      c.req.method !== 'GET' &&
      c.req.method !== 'HEAD' &&
      c.req.method !== 'OPTIONS' &&
      path !== '/api/presence/ping' &&
      !path.startsWith('/api/ai/') &&
      c.res.status >= 200 &&
      c.res.status < 400
    ) {
      markDataMutated();
    }
  });

  // Health & deployment diagnostics (no secrets exposed)
  app.get('/api/health', async (c) => {
    scheduleBackground(c, scheduleSilentRepublishSync());
    const missingSupabase = getMissingSupabaseEnvVars();
    const geminiKey = getRuntimeEnv('GEMINI_API_KEY').trim();
    const aiConfigured = Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY');
    const dataRevision = await getDataRevision().catch(() => 'unknown');
    const serverless = isServerlessRuntime();
    const storageMode = isSupabaseConfigured()
      ? 'supabase'
      : serverless
        ? 'unconfigured-serverless'
        : 'local-json';
    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: !serverless || isSupabaseConfigured(),
      runtime: isCloudflareWorkersRuntime()
        ? 'cloudflare-workers'
        : serverless
          ? 'serverless'
          : 'node-server',
      storageMode,
      persistentStorage: isSupabaseConfigured(),
      supabaseConfigured: isSupabaseConfigured(),
      missingSupabaseEnvVars: missingSupabase,
      aiConfigured,
      buildId: getServerBuildId(),
      dataRevision,
    });
  });

  // Public Supabase client configuration (never returns SUPABASE_SERVICE_ROLE_KEY)
  app.get('/api/config/public', (c) => {
    return c.json(getSupabasePublicConfig());
  });

  // Enforce Supabase configuration on Cloudflare Workers / serverless runtimes
  app.use('/api/*', async (c, next) => {
    const reqPath = c.req.path;
    if (
      reqPath === '/api/health' ||
      reqPath === '/api/config/public' ||
      reqPath.startsWith('/api/ai/')
    ) {
      return await next();
    }
    if (isServerlessRuntime() && !isSupabaseConfigured()) {
      const missing = getMissingSupabaseEnvVars();
      return c.json(
        {
          error: `Hệ thống đang chạy trên Cloudflare Workers nhưng chưa cấu hình đủ biến môi trường Supabase (${missing.join(', ')}). Vui lòng thiết lập Secrets trong Cloudflare Workers / Wrangler.`,
          missingEnvVars: missing,
        },
        503
      );
    }
    await next();
  });

  // Serve locally uploaded files safely when running in local Node preview mode
  app.get('/api/uploads/:filename', async (c) => {
    const local = getLocalFallbackBackend();
    if (isServerlessRuntime() || !local) {
      return c.json(
        {
          error:
            'Tệp cục bộ không khả dụng trên môi trường Cloudflare Workers. Vui lòng sử dụng Supabase Storage.',
        },
        404
      );
    }
    const file = await local.readUploadFile(c.req.param('filename'));
    if (!file) {
      return c.json({ error: 'Không tìm thấy tệp.' }, 404);
    }
    const copy = new Uint8Array(file.bytes);
    return new Response(copy, {
      status: 200,
      headers: {
        'Content-Type': file.mimeType,
        'Cache-Control': 'public, max-age=86400',
      },
    });
  });

  // Stats
  app.get('/api/stats', async (c) => {
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.getStats());
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải thống kê.' }, 500);
      }
    }
    const local = getLocalFallbackBackend();
    if (!local) {
      return c.json({ error: 'Chưa cấu hình Supabase cho môi trường Serverless.' }, 503);
    }
    return c.json(local.getStats());
  });

  // Online Presence Heartbeat
  app.post('/api/presence/ping', requireAuth, async (c) => {
    const user = c.get('user')!;
    if (isSupabaseConfigured()) {
      try {
        const lastSeenAt = await supabaseData.touchUserPresence(user.id);
        return c.json({ lastSeenAt });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể cập nhật trạng thái trực tuyến.' },
          500
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const now = new Date().toISOString();
    await local.mutate((draft) => {
      const u = draft.users.find((item) => item.id === user.id);
      if (u) u.lastSeenAt = now;
    });
    return c.json({ lastSeenAt: now });
  });

  // Auth Routes
  app.get('/api/auth/me', requireAuth, (c) => {
    const user = c.get('user')!;
    if (isSupabaseConfigured()) {
      return c.json({ user });
    }
    const local = getLocalFallbackBackend()!;
    const state = local.getState();
    const localUser = state.users.find((u) => u.id === user.id);
    if (!localUser) {
      return c.json({ user });
    }
    return c.json({ user: toLocalAuthUser(localUser, state.members) });
  });

  app.patch('/api/auth/preferences', requireAuth, async (c) => {
    const user = c.get('user')!;
    const raw = await parseJsonBody(c);
    const preferences: UserPreferences = {
      compactView: Boolean(raw.compactView),
      soundAlerts: Boolean(raw.soundAlerts),
      realtimeToasts: raw.realtimeToasts === undefined ? true : Boolean(raw.realtimeToasts),
      saveAiHistory: Boolean(raw.saveAiHistory),
    };

    if (isSupabaseConfigured()) {
      try {
        const saved = await supabaseData.updateUserPreferences(user.id, preferences);
        return c.json({ preferences: saved });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể lưu cài đặt cá nhân.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const saved = await local.mutate((draft) => {
      const target = draft.users.find((u) => u.id === user.id);
      if (!target) return null;
      target.preferences = preferences;
      target.updatedAt = new Date().toISOString();
      return target.preferences;
    });
    if (!saved) {
      return c.json({ error: 'Không tìm thấy tài khoản.' }, 404);
    }
    return c.json({ preferences: saved });
  });

  // Server-backed Form Drafts
  app.get('/api/drafts/:key', requireAuth, async (c) => {
    const user = c.get('user')!;
    const draftKey = sanitizeDraftKey(c.req.param('key') || '');
    if (!draftKey) {
      return c.json({ error: 'Khóa bản nháp không hợp lệ.' }, 400);
    }
    if (isSupabaseConfigured()) {
      try {
        const draft = await supabaseData.getDraft(user.id, draftKey);
        return c.json({ draft });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể tải bản nháp.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const userDrafts = local.getState().drafts?.[user.id];
    const entry = userDrafts?.[draftKey] || null;
    return c.json({ draft: entry });
  });

  app.put('/api/drafts/:key', requireAuth, async (c) => {
    const user = c.get('user')!;
    const draftKey = sanitizeDraftKey(c.req.param('key') || '');
    if (!draftKey) {
      return c.json({ error: 'Khóa bản nháp không hợp lệ.' }, 400);
    }
    const body = await parseJsonBody(c);
    const payload = body?.payload;
    if (payload === undefined || typeof payload !== 'object' || payload === null) {
      return c.json({ error: 'Dữ liệu bản nháp không hợp lệ.' }, 400);
    }
    const serialized = JSON.stringify(payload);
    if (serialized.length > 32768) {
      return c.json({ error: 'Nội dung bản nháp vượt quá giới hạn cho phép.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const saved = await supabaseData.saveDraft(user.id, draftKey, payload);
        return c.json({ draft: saved });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể lưu bản nháp.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const now = new Date().toISOString();
    const saved = await local.mutate((draft) => {
      draft.drafts = draft.drafts || {};
      draft.drafts[user.id] = draft.drafts[user.id] || {};
      draft.drafts[user.id][draftKey] = { payload, updatedAt: now };
      return draft.drafts[user.id][draftKey];
    });
    return c.json({ draft: saved });
  });

  app.delete('/api/drafts/:key', requireAuth, async (c) => {
    const user = c.get('user')!;
    const draftKey = sanitizeDraftKey(c.req.param('key') || '');
    if (!draftKey) {
      return c.json({ error: 'Khóa bản nháp không hợp lệ.' }, 400);
    }
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteDraft(user.id, draftKey);
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa bản nháp.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    await local.mutate((draft) => {
      if (draft.drafts?.[user.id]) {
        delete draft.drafts[user.id][draftKey];
      }
    });
    return c.json({ success: true });
  });

  app.post('/api/auth/register', authRateLimit, async (c) => {
    try {
      const body = await parseJsonBody(c);
      const name = sanitizeText(body?.name, 80);
      const rawIdentifier = sanitizeText(body?.username ?? body?.email, 120);
      const identifierLower = rawIdentifier.toLowerCase();
      const email = rawIdentifier.includes('@') ? identifierLower : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      const roleTitle = sanitizeText(body?.roleTitle, 60) || 'Thành viên Tổ 3';
      const motto =
        sanitizeText(body?.motto, 160) ||
        'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!';

      if (name.length < 2) {
        return c.json({ error: 'Họ và tên phải có ít nhất 2 ký tự.' }, 400);
      }
      if (rawIdentifier.length < 3) {
        return c.json({ error: 'Tên đăng nhập phải có ít nhất 3 ký tự.' }, 400);
      }
      if (password.length < 6) {
        return c.json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' }, 400);
      }

      if (isSupabaseConfigured()) {
        const result = await supabaseData.registerMember({
          name,
          identifier: rawIdentifier,
          password,
          roleTitle,
          motto,
        });
        return c.json(result, 201);
      }

      const local = getLocalFallbackBackend()!;
      const existing = local
        .getState()
        .users.find(
          (u) =>
            (u.username && u.username.toLowerCase() === identifierLower) ||
            (u.email && u.email.toLowerCase() === identifierLower)
        );
      if (existing) {
        return c.json({ error: 'Tên đăng nhập này đã được sử dụng.' }, 409);
      }

      const passwordHash = hashPassword(password);
      const createdUser = await local.mutate((draft) => {
        const memberId = `m-${randomHex(4)}`;
        const userId = `u-${randomHex(4)}`;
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
      const token = await signTokenAsync(authUser);
      return c.json({ user: authUser, token }, 201);
    } catch (err: any) {
      return c.json({ error: err?.message || 'Đăng ký thất bại.' }, (err?.status || 500) as any);
    }
  });

  app.post('/api/auth/login', authRateLimit, async (c) => {
    const body = await parseJsonBody(c);
    const identifier = sanitizeText(
      body?.identifier ?? body?.email ?? body?.username,
      120
    ).toLowerCase();
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!identifier || !password) {
      return c.json({ error: 'Vui lòng nhập tên đăng nhập và mật khẩu.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.loginWithIdentifier(identifier, password);
        return c.json(result);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Tên đăng nhập hoặc mật khẩu chưa chính xác.' },
          (err?.status || 401) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const users = local.getState().users;
    const user =
      users.find(
        (u) =>
          (u.email && u.email.toLowerCase() === identifier) ||
          (u.username && u.username.toLowerCase() === identifier)
      ) || users.find((u) => u.name.toLowerCase() === identifier);

    if (!user || !verifyPassword(password, user.passwordHash)) {
      return c.json({ error: 'Tên đăng nhập hoặc mật khẩu chưa chính xác.' }, 401);
    }
    if (user.locked) {
      return c.json(
        { error: 'Tài khoản này đã bị khóa. Vui lòng liên hệ Quản trị viên.' },
        403
      );
    }

    const authUser = toLocalAuthUser(user, local.getState().members);
    const token = await signTokenAsync(authUser);
    return c.json({ user: authUser, token });
  });

  app.post('/api/auth/change-password', requireAuth, authRateLimit, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const currentPassword =
      typeof body?.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';

    if (!currentPassword) {
      return c.json({ error: 'Vui lòng nhập mật khẩu hiện tại.' }, 400);
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return c.json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' }, 400);
    }
    if (currentPassword === newPassword) {
      return c.json({ error: 'Mật khẩu mới phải khác mật khẩu hiện tại.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.changeOwnPassword({
          userId: actor.id,
          currentPassword,
          newPassword,
        });
        return c.json({ success: true, ...result });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể đổi mật khẩu.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const state = local.getState();
    const target = state.users.find((u) => u.id === actor.id);
    if (!target) {
      return c.json({ error: 'Không tìm thấy tài khoản.' }, 404);
    }
    if (target.locked) {
      return c.json({ error: 'Tài khoản này đang bị khóa.' }, 403);
    }

    const envPasscode = getRuntimeEnv('ADMIN_PASSCODE').trim();
    if (target.role === 'admin' && envPasscode && envPasscode.length > 0) {
      return c.json(
        {
          error:
            'Mật khẩu Quản trị viên đang được khóa bởi biến môi trường ADMIN_PASSCODE trên máy chủ.',
        },
        400
      );
    }

    if (!verifyPassword(currentPassword, target.passwordHash)) {
      return c.json({ error: 'Mật khẩu hiện tại chưa chính xác.' }, 401);
    }

    const newHash = hashPassword(newPassword);
    const updatedUser = await local.mutate((draft) => {
      const user = draft.users.find((u) => u.id === actor.id)!;
      user.passwordHash = newHash;
      user.updatedAt = new Date().toISOString();
      if (user.role === 'admin') {
        draft.adminCredentialHash = newHash;
      }
      local.appendAuditLog(draft, {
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

    const authUser = toLocalAuthUser(updatedUser, local.getState().members);
    const token = await signTokenAsync(authUser);
    return c.json({ success: true, user: authUser, token });
  });

  // Admin Auth & First-Run Bootstrap
  app.get('/api/admin/status', optionalAuth, async (c) => {
    const isAdmin = c.get('user')?.role === 'admin';
    const turnSummary = isAdmin ? getTurnDiagnosticSummary() : undefined;
    return c.json({
      needsSetup: await needsAdminSetup(),
      envConfigured: isEnvAdminConfigured(),
      supabaseConfigured: isSupabaseConfigured(),
      isAdmin,
      ...(turnSummary ? { turnStatus: turnSummary } : {}),
    });
  });

  app.post('/api/admin/setup', authRateLimit, async (c) => {
    if (!(await needsAdminSetup())) {
      return c.json({ error: 'Mật khẩu quản trị đã được thiết lập trước đó.' }, 403);
    }
    const body = await parseJsonBody(c);
    const adminName = sanitizeText(body?.name, 80) || 'Quản trị viên Tổ 3';
    const adminUsername = sanitizeText(body?.username, 80) || adminName;
    const password = typeof body?.password === 'string' ? body.password : '';
    if (password.length < 6) {
      return c.json({ error: 'Mật khẩu quản trị phải có ít nhất 6 ký tự.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.setupFirstAdmin({
          name: adminName,
          username: adminUsername,
          password,
        });
        return c.json(result, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể khởi tạo Admin trên Supabase.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const hash = hashPassword(password);
    const adminRecord = await local.mutate((draft) => {
      if (draft.adminCredentialHash) {
        throw new Error('ALREADY_CLAIMED');
      }
      draft.adminCredentialHash = hash;
      const adminUser = local.ensureAdminRecord(draft, adminName);
      adminUser.passwordHash = hash;
      local.appendAuditLog(draft, {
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
    const token = await signTokenAsync(authUser);
    return c.json({ user: authUser, token }, 201);
  });

  app.post('/api/admin/login', authRateLimit, async (c) => {
    const body = await parseJsonBody(c);
    const password = typeof body?.password === 'string' ? body.password : '';
    const adminName = sanitizeText(body?.name ?? body?.username, 80) || 'Quản trị viên Tổ 3';
    const identifier = adminName.toLowerCase();
    if (!password) {
      return c.json({ error: 'Vui lòng nhập mật khẩu quản trị.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.loginWithIdentifier(identifier, password);
        if (result.user.role !== 'admin') {
          return c.json({ error: 'Tài khoản này không có quyền Quản trị viên.' }, 403);
        }
        return c.json(result);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Tên đăng nhập hoặc mật khẩu quản trị chưa đúng.' },
          (err?.status || 401) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const state = local.getState();
    const matchedAdmin = state.users.find(
      (u) =>
        u.role === 'admin' &&
        (u.email.toLowerCase() === identifier ||
          (u.username && u.username.toLowerCase() === identifier) ||
          u.name.toLowerCase() === identifier)
    );

    const envPasscode = getRuntimeEnv('ADMIN_PASSCODE').trim();
    if (envPasscode && envPasscode.length > 0) {
      if (!verifyConstantTime(password, envPasscode)) {
        return c.json({ error: 'Mật khẩu quản trị không đúng.' }, 401);
      }
    } else if (matchedAdmin) {
      if (matchedAdmin.locked) {
        return c.json({ error: 'Tài khoản quản trị này đang bị khóa.' }, 403);
      }
      if (!verifyPassword(password, matchedAdmin.passwordHash)) {
        return c.json({ error: 'Mật khẩu quản trị không đúng.' }, 401);
      }
    } else {
      const savedHash = state.adminCredentialHash;
      if (!savedHash) {
        return c.json({ error: 'Chưa thiết lập mật khẩu quản trị lần đầu.' }, 400);
      }
      if (!verifyPassword(password, savedHash)) {
        return c.json({ error: 'Mật khẩu quản trị không đúng.' }, 401);
      }
    }

    const adminRecord = matchedAdmin
      ? matchedAdmin
      : await local.mutate((draft) => local.ensureAdminRecord(draft, adminName));
    const authUser: AuthUser = {
      id: adminRecord.id,
      name: adminRecord.name,
      username: adminRecord.username,
      email: adminRecord.email,
      role: 'admin',
      memberId: adminRecord.memberId,
    };
    const token = await signTokenAsync(authUser);
    return c.json({ user: authUser, token });
  });

  // Admin Account Management Routes (ADMIN ONLY)
  app.get('/api/admin/users', requireAuth, requireAdmin, async (c) => {
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.listManagedUsers());
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải danh sách tài khoản.' }, 500);
      }
    }
    const local = getLocalFallbackBackend()!;
    const state = local.getState();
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
    return c.json(list);
  });

  app.post('/api/admin/users', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const name = sanitizeText(body?.name, 80);
    const rawIdentifier = sanitizeText(body?.username ?? body?.email, 120);
    const identifierLower = rawIdentifier.toLowerCase();
    const email = rawIdentifier.includes('@') ? identifierLower : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const requestedRole = body?.role as UserRole;
    const roleTitle =
      sanitizeText(body?.roleTitle, 60) ||
      (requestedRole === 'leader' ? 'Tổ trưởng Tổ 3' : 'Thành viên Tổ 3');

    if (requestedRole !== 'member' && requestedRole !== 'leader') {
      return c.json(
        { error: 'Admin chỉ có thể tạo tài khoản mới với vai trò MEMBER hoặc LEADER.' },
        400
      );
    }
    if (name.length < 2) {
      return c.json({ error: 'Tên phải có ít nhất 2 ký tự.' }, 400);
    }
    if (rawIdentifier.length < 3) {
      return c.json({ error: 'Tên đăng nhập phải có ít nhất 3 ký tự.' }, 400);
    }
    if (password.length < 6) {
      return c.json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.adminCreateUser({
          actor,
          name,
          identifier: rawIdentifier,
          password,
          role: requestedRole,
          roleTitle,
        });
        return c.json(created, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể tạo tài khoản.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const exists = local
      .getState()
      .users.find(
        (u) =>
          (u.username && u.username.toLowerCase() === identifierLower) ||
          (u.email && u.email.toLowerCase() === identifierLower)
      );
    if (exists) {
      return c.json({ error: 'Tên đăng nhập này đã tồn tại trong hệ thống.' }, 409);
    }

    const passwordHash = hashPassword(password);
    const created = await local.mutate((draft) => {
      const userId = `u-${randomHex(4)}`;
      const memberId = `m-${randomHex(4)}`;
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

      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: `Tạo tài khoản ${requestedRole.toUpperCase()}`,
        targetType: 'account',
        targetId: userId,
        targetName: `${name} (${rawIdentifier})`,
        details: `Admin đã tạo tài khoản mới với role ${requestedRole.toUpperCase()}.`,
      });

      return user;
    });

    return c.json(
      {
        id: created.id,
        name: created.name,
        username: created.username,
        email: created.email,
        role: created.role,
        locked: created.locked,
        memberId: created.memberId,
        roleTitle,
        createdAt: created.createdAt,
      },
      201
    );
  });

  app.post('/api/admin/users/bootstrap-test-accounts', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const tempPassword = typeof body?.tempPassword === 'string' ? body.tempPassword : '';
    if (tempPassword.length < 6) {
      return c.json(
        { error: 'Vui lòng nhập mật khẩu tạm (tối thiểu 6 ký tự) cho 2 tài khoản thử nghiệm.' },
        400
      );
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
              actor,
              targetId: existing.id,
              name: s.name,
              role: s.role,
              roleTitle: s.roleTitle,
            });
            accounts.push(updated);
          } else {
            const created = await supabaseData.adminCreateUser({
              actor,
              name: s.name,
              identifier: s.identifier,
              password: tempPassword,
              role: s.role,
              roleTitle: s.roleTitle,
            });
            accounts.push(created);
          }
        }
        return c.json({ accounts }, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể khởi tạo tài khoản thử nghiệm.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const hash = hashPassword(tempPassword);
    const createdOrUpdated = await local.mutate((draft) => {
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
          const userId = `u-${randomHex(4)}`;
          const memberId = `m-${randomHex(4)}`;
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

      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Khởi tạo tài khoản thử nghiệm RBAC',
        targetType: 'account',
        targetName: 'MEMBER & LEADER test',
        details:
          'Tạo hoặc đồng bộ tài khoản thử nghiệm member.test@to3-8c.edu.vn và leader.test@to3-8c.edu.vn.',
      });

      return results;
    });

    return c.json({ accounts: createdOrUpdated }, 201);
  });

  app.patch('/api/admin/users/:id', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const name = body?.name !== undefined ? sanitizeText(body.name, 80) : undefined;
    const rawIdentifier =
      body?.username !== undefined
        ? sanitizeText(body.username, 120)
        : body?.email !== undefined
          ? sanitizeText(body.email, 120)
          : undefined;
    const identifierLower = rawIdentifier?.toLowerCase();
    const nextRole = body?.role as UserRole | undefined;
    const roleTitle = body?.roleTitle !== undefined ? sanitizeText(body.roleTitle, 60) : undefined;

    if (nextRole !== undefined && nextRole !== 'member' && nextRole !== 'leader' && nextRole !== 'admin') {
      return c.json({ error: 'Vai trò không hợp lệ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.adminUpdateUser({
          actor,
          targetId: id,
          name,
          identifier: rawIdentifier,
          role: nextRole,
          roleTitle,
        });
        return c.json(updated);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể cập nhật tài khoản.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const state = local.getState();
    const targetUser = state.users.find((u) => u.id === id);
    if (!targetUser) {
      return c.json({ error: 'Không tìm thấy tài khoản.' }, 404);
    }

    if (identifierLower && identifierLower.length >= 3) {
      const conflict = state.users.some(
        (u) =>
          u.id !== id &&
          ((u.username && u.username.toLowerCase() === identifierLower) ||
            (u.email && u.email.toLowerCase() === identifierLower))
      );
      if (conflict) {
        return c.json(
          { error: 'Tên đăng nhập này đã được sử dụng bởi tài khoản khác.' },
          409
        );
      }
    }

    if (targetUser.role === 'admin' && nextRole && nextRole !== 'admin') {
      const adminCount = state.users.filter((u) => u.role === 'admin').length;
      if (adminCount <= 1) {
        return c.json({ error: 'Không thể hạ quyền của Admin cuối cùng trong hệ thống.' }, 400);
      }
    }

    if (targetUser.role !== 'admin' && nextRole === 'admin') {
      return c.json(
        { error: 'Chỉ được phép chuyển đổi vai trò giữa MEMBER và LEADER.' },
        400
      );
    }

    const updated = await local.mutate((draft) => {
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
        for (const comment of p.comments) {
          if (comment.authorId === user.id) {
            comment.authorSystemRole = user.role;
            comment.authorName = user.name;
          }
          for (const r of comment.replies) {
            if (r.authorId === user.id) {
              r.authorSystemRole = user.role;
              r.authorName = user.name;
            }
          }
        }
      }

      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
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

    return c.json({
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

  app.patch('/api/admin/users/:id/lock', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const locked = Boolean(body?.locked);
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.adminLockUser({ actor, targetId: id, locked }));
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể cập nhật trạng thái khóa.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const target = local.getState().users.find((u) => u.id === id);
    if (!target) {
      return c.json({ error: 'Không tìm thấy tài khoản.' }, 404);
    }
    if (target.id === actor.id) {
      return c.json({ error: 'Bạn không thể tự khóa tài khoản của chính mình.' }, 400);
    }
    if (target.role === 'admin' && locked) {
      const activeAdmins = local
        .getState()
        .users.filter((u) => u.role === 'admin' && !u.locked).length;
      if (activeAdmins <= 1) {
        return c.json({ error: 'Không thể khóa Admin cuối cùng.' }, 400);
      }
    }

    const updated = await local.mutate((draft) => {
      const user = draft.users.find((u) => u.id === id)!;
      user.locked = locked;
      user.updatedAt = new Date().toISOString();
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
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

    return c.json({ id: updated.id, locked: updated.locked });
  });

  app.post('/api/admin/users/:id/reset-password', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const adminPassword = typeof body?.adminPassword === 'string' ? body.adminPassword : '';
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';

    if (!adminPassword || newPassword.length < 6) {
      return c.json(
        { error: 'Vui lòng nhập mật khẩu Admin hiện tại và mật khẩu mới (≥ 6 ký tự).' },
        400
      );
    }

    if (isSupabaseConfigured()) {
      try {
        await supabaseData.adminResetPassword({
          actor,
          adminPassword,
          targetId: id,
          newPassword,
        });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể đặt lại mật khẩu.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const envPasscode = getRuntimeEnv('ADMIN_PASSCODE').trim();
    const actingAdmin = local.getState().users.find((u) => u.id === actor.id);
    if (envPasscode && envPasscode.length > 0) {
      if (!verifyConstantTime(adminPassword, envPasscode)) {
        return c.json({ error: 'Mật khẩu xác thực Admin không chính xác.' }, 401);
      }
    } else if (actingAdmin) {
      if (!verifyPassword(adminPassword, actingAdmin.passwordHash)) {
        return c.json({ error: 'Mật khẩu xác thực Admin không chính xác.' }, 401);
      }
    } else {
      const savedHash = local.getState().adminCredentialHash;
      if (!savedHash || !verifyPassword(adminPassword, savedHash)) {
        return c.json({ error: 'Mật khẩu xác thực Admin không chính xác.' }, 401);
      }
    }

    const target = local.getState().users.find((u) => u.id === id);
    if (!target) {
      return c.json({ error: 'Không tìm thấy tài khoản.' }, 404);
    }

    const newHash = hashPassword(newPassword);
    await local.mutate((draft) => {
      const user = draft.users.find((u) => u.id === id)!;
      user.passwordHash = newHash;
      user.updatedAt = new Date().toISOString();
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Đặt lại mật khẩu tài khoản',
        targetType: 'account',
        targetId: user.id,
        targetName: user.name,
        details: `Admin đã đặt lại mật khẩu an toàn cho ${user.name} (${user.username || user.email}).`,
      });
    });

    return c.json({ success: true });
  });

  app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.adminDeleteUser({ actor, targetId: id });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa tài khoản.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const state = local.getState();
    const target = state.users.find((u) => u.id === id);
    if (!target) {
      return c.json({ error: 'Không tìm thấy tài khoản.' }, 404);
    }
    if (target.id === actor.id) {
      return c.json({ error: 'Không thể tự xóa tài khoản đang đăng nhập.' }, 400);
    }
    if (target.role === 'admin') {
      const adminCount = state.users.filter((u) => u.role === 'admin').length;
      if (adminCount <= 1) {
        return c.json({ error: 'Không thể xóa Admin cuối cùng của hệ thống.' }, 400);
      }
    }

    await local.mutate((draft) => {
      draft.users = draft.users.filter((u) => u.id !== id);
      if (target.memberId) {
        draft.members = draft.members.filter((m) => m.id !== target.memberId);
      }
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: `Xóa tài khoản ${target.role.toUpperCase()}`,
        targetType: 'account',
        targetId: target.id,
        targetName: `${target.name} (${target.username || target.email})`,
        details: `Admin đã xóa tài khoản ${target.name} (${target.role.toUpperCase()}).`,
      });
    });

    return c.json({ success: true });
  });

  app.get('/api/admin/audit-logs', requireAuth, requireAdmin, async (c) => {
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.listAuditLogs());
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải nhật ký.' }, 500);
      }
    }
    const local = getLocalFallbackBackend()!;
    return c.json(local.getState().auditLogs);
  });

  app.post('/api/admin/migrate-from-local', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    if (!isSupabaseConfigured()) {
      return c.json({ error: 'Chưa cấu hình biến môi trường Supabase.' }, 400);
    }
    if (isServerlessRuntime() || !getLocalFallbackBackend()) {
      return c.json(
        {
          error:
            'Chức năng đồng bộ tệp store.json cục bộ chỉ chạy trên môi trường Node.js local hoặc qua CLI script `npm run migrate:local-to-supabase`.',
        },
        400
      );
    }
    try {
      const summary = await supabaseData.migrateLocalStoreToSupabase(actor);
      return c.json(summary);
    } catch (err: any) {
      return c.json({ error: err?.message || 'Không thể chuyển dữ liệu.' }, 500);
    }
  });

  app.get('/api/admin/sync/status', requireAuth, requireAdmin, async (c) => {
    try {
      const overview = await getAdminSyncOverview();
      return c.json(overview);
    } catch (err: any) {
      return c.json({ error: err?.message || 'Không thể tải trạng thái đồng bộ.' }, 500);
    }
  });

  app.post('/api/admin/sync/run', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    try {
      const overview = await runAdminBackupAndSyncVerification();
      if (!isSupabaseConfigured()) {
        const local = getLocalFallbackBackend();
        if (local) {
          await local.mutate((draft) => {
            local.appendAuditLog(draft, {
              actorId: actor.id,
              actorName: actor.name,
              actorRole: 'admin',
              action: 'Kiểm tra đồng bộ & sao lưu Republish',
              targetType: 'system',
              targetId: overview.lastBackupId || overview.currentBuildId,
              targetName: overview.targetVersion,
              details: `Admin đã chạy kiểm tra toàn vẹn & sao lưu (${overview.tablesBackedUp} bảng, ${overview.filesBackedUp} tệp).`,
            });
          });
        }
      }
      return c.json(overview);
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể chạy kiểm tra đồng bộ & sao lưu.' },
        500
      );
    }
  });

  // Direct signed upload URL initialization
  app.post('/api/upload/signed-url', requireAuth, uploadRateLimit, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const fileName = sanitizeText(body?.fileName, 180);
    const mimeType = sanitizeText(body?.mimeType, 100);
    const fileSize = Number(body?.fileSize || 0);
    const scope = body?.scope === 'dm' ? 'dm' : 'portal';

    if (!fileName || !Number.isFinite(fileSize) || fileSize <= 0) {
      return c.json({ error: 'Thông tin tệp tải lên không hợp lệ.' }, 400);
    }

    const rawExt = getFileExtLower(fileName);
    const isAllowedExt =
      ALLOWED_IMAGE_EXT.has(rawExt) || ALLOWED_VIDEO_EXT.has(rawExt) || ALLOWED_DOC_EXT.has(rawExt);
    if (!isAllowedExt || !isMimeCompatibleWithExt(rawExt, mimeType)) {
      return c.json(
        {
          error:
            'Định dạng tệp không hợp lệ. Chỉ chấp nhận ảnh (JPG/PNG/WEBP/GIF), video (MP4/WEBM/MOV) hoặc tài liệu (PDF/Word/PowerPoint/TXT).',
        },
        400
      );
    }

    const kind = getUploadKindForExt(rawExt);
    const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_DOC_BYTES;
    if (fileSize > maxBytes) {
      return c.json(
        {
          error: `Tệp vượt quá giới hạn dung lượng (${kind === 'video' ? '25 MB' : '10 MB'}).`,
        },
        400
      );
    }

    if (!isSupabaseConfigured()) {
      return c.json({ directUpload: false });
    }

    try {
      const generatedName = `${globalThis.crypto.randomUUID()}${rawExt}`;
      const signed = await supabaseData.createDirectUploadUrl({
        scope,
        userId: actor.id,
        fileName: generatedName,
      });
      return c.json({
        directUpload: true,
        ...signed,
        originalName: fileName,
        fileSize: formatBytes(fileSize),
        kind,
      });
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể khởi tạo tải lên đám mây.' },
        (err?.status || 500) as any
      );
    }
  });

  // Web-standard multipart/form-data upload endpoint (Workers + Node compatible)
  app.post('/api/upload', requireAuth, uploadRateLimit, async (c) => {
    const actor = c.get('user')!;
    let parsedBody: Record<string, any>;
    try {
      parsedBody = await c.req.parseBody();
    } catch {
      return c.json({ error: 'Không thể đọc dữ liệu tệp tải lên.' }, 400);
    }

    const rawFile = parsedBody.file;
    if (!rawFile || typeof rawFile === 'string' || typeof rawFile.arrayBuffer !== 'function') {
      return c.json({ error: 'Vui lòng chọn tệp để tải lên.' }, 400);
    }

    const fileObj = rawFile as File;
    const originalName = getBaseName(fileObj.name || 'tep-dinh-kem') || 'tep-dinh-kem';
    const mimeType = fileObj.type || 'application/octet-stream';
    const rawExt = getFileExtLower(originalName);

    const isAllowedExt =
      ALLOWED_IMAGE_EXT.has(rawExt) || ALLOWED_VIDEO_EXT.has(rawExt) || ALLOWED_DOC_EXT.has(rawExt);
    if (!isAllowedExt || !isMimeCompatibleWithExt(rawExt, mimeType)) {
      return c.json(
        {
          error:
            'Định dạng tệp không hợp lệ. Chỉ chấp nhận ảnh (JPG/PNG/WEBP/GIF), video (MP4/WEBM/MOV) hoặc tài liệu (PDF/Word/PowerPoint/TXT).',
        },
        400
      );
    }

    const kind = getUploadKindForExt(rawExt);
    const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_DOC_BYTES;
    if (fileObj.size > maxBytes) {
      return c.json(
        {
          error: `Tệp vượt quá giới hạn dung lượng (${kind === 'video' ? '25 MB' : '10 MB'}).`,
        },
        400
      );
    }

    const bytes = new Uint8Array(await fileObj.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      return c.json(
        {
          error: `Tệp vượt quá giới hạn dung lượng (${kind === 'video' ? '25 MB' : '10 MB'}).`,
        },
        400
      );
    }

    const generatedName = `${globalThis.crypto.randomUUID()}${rawExt}`;
    const scope = c.req.query('scope') === 'dm' ? 'dm' : 'portal';

    if (isSupabaseConfigured()) {
      try {
        const uploaded = await supabaseData.uploadToStorageStrict({
          scope,
          userId: actor.id,
          fileName: generatedName,
          buffer: bytes,
          mimeType,
        });
        return c.json(
          {
            url: uploaded.url,
            storedFileName: uploaded.storagePath,
            storagePath: uploaded.storagePath,
            originalName,
            fileSize: formatBytes(bytes.byteLength),
            kind,
          },
          201
        );
      } catch (uploadErr: any) {
        return c.json(
          { error: uploadErr?.message || 'Không thể lưu tệp lên Supabase Storage.' },
          (uploadErr?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend();
    if (isServerlessRuntime() || !local) {
      return c.json(
        {
          error:
            'Không thể lưu tệp cục bộ trên môi trường Cloudflare Workers. Vui lòng cấu hình Supabase Storage.',
        },
        503
      );
    }

    await local.saveUploadFile(generatedName, bytes);
    return c.json(
      {
        url: `/api/uploads/${generatedName}`,
        storedFileName: generatedName,
        originalName,
        fileSize: formatBytes(bytes.byteLength),
        kind,
      },
      201
    );
  });

  // Announcements
  app.get('/api/announcements', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const limit = rawLimit ? parsePositiveInt(rawLimit, 20, 100) : undefined;
    const offset = rawOffset ? Math.max(0, Number(rawOffset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return c.json(
          await supabaseData.listAnnouncements(limit ? { limit, offset } : undefined)
        );
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải thông báo.' }, 500);
      }
    }
    const local = getLocalFallbackBackend();
    if (!local) {
      return c.json({ error: 'Chưa cấu hình Supabase.' }, 503);
    }
    const list = [...local.getState().announcements].sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    return c.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/announcements', requireAuth, requireLeaderOrAdmin, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const title = sanitizeText(body?.title, 180);
    const content = sanitizeText(body?.content, 4000);
    const category = body?.category as AnnouncementCategory;
    const isPinned = Boolean(body?.isPinned);
    const isImportant = Boolean(body?.isImportant) || category === 'Khẩn cấp' || isPinned;
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);

    if (title.length < 4 || content.length < 10) {
      return c.json(
        {
          error: 'Tiêu đề (tối thiểu 4 ký tự) và nội dung (tối thiểu 10 ký tự) không được bỏ trống.',
        },
        400
      );
    }
    if (!VALID_CATEGORIES.has(category)) {
      return c.json({ error: 'Phân loại thông báo không hợp lệ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createAnnouncement({
          actor,
          title,
          content,
          category,
          isPinned,
          isImportant,
          clientRequestId,
        });
        return c.json(created, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể đăng thông báo.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const created = await local.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:ann:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.announcements.find((a) => a.id === existingId);
          if (found) return found;
        }
      }
      const item = {
        id: `ann-${randomHex(4)}`,
        title,
        content,
        category,
        isPinned,
        isImportant,
        authorId: actor.id,
        authorName: actor.name,
        authorSystemRole: actor.role,
        createdAt: new Date().toISOString(),
      };
      draft.announcements.unshift(item);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${actor.id}:ann:${clientRequestId}`] = item.id;
      }
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Đăng thông báo mới',
        targetType: 'announcement',
        targetId: item.id,
        targetName: item.title,
        details: `Đăng thông báo "${item.title}" (${item.category})${isPinned ? ' [Ghim]' : ''}.`,
      });
      return item;
    });
    return c.json(created, 201);
  });

  app.patch('/api/announcements/:id', requireAuth, requireLeaderOrAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const title = body?.title !== undefined ? sanitizeText(body.title, 180) : undefined;
    const content = body?.content !== undefined ? sanitizeText(body.content, 4000) : undefined;
    const category = body?.category as AnnouncementCategory | undefined;
    const isPinned = body?.isPinned !== undefined ? Boolean(body.isPinned) : undefined;
    const isImportant = body?.isImportant !== undefined ? Boolean(body.isImportant) : undefined;
    const expectedUpdatedAt =
      typeof body?.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined;

    if (category !== undefined && !VALID_CATEGORIES.has(category)) {
      return c.json({ error: 'Phân loại thông báo không hợp lệ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.updateAnnouncement({
          actor,
          id,
          title: title !== undefined && title.length >= 4 ? title : undefined,
          content: content !== undefined && content.length >= 10 ? content : undefined,
          category,
          isPinned,
          isImportant,
          expectedUpdatedAt,
        });
        return c.json(updated);
      } catch (err: any) {
        return c.json(
          {
            error: err?.message || 'Không thể cập nhật thông báo.',
            ...(err?.code ? { code: err.code } : {}),
            ...(err?.latestUpdatedAt ? { latestUpdatedAt: err.latestUpdatedAt } : {}),
          },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const existing = local.getState().announcements.find((a) => a.id === id);
    if (!existing) {
      return c.json({ error: 'Không tìm thấy thông báo.' }, 404);
    }

    if (
      actor.role === 'leader' &&
      existing.authorId !== actor.id &&
      existing.authorId !== actor.memberId
    ) {
      return c.json({ error: 'Tổ trưởng chỉ có thể chỉnh sửa thông báo do chính mình tạo.' }, 403);
    }

    const conflict = checkLocalOptimisticConflict(
      existing.updatedAt,
      existing.createdAt,
      expectedUpdatedAt
    );
    if (conflict) {
      return c.json(
        {
          error:
            'Dữ liệu đã được cập nhật mới hơn từ thiết bị hoặc thành viên khác. Vui lòng tải lại bản mới nhất trước khi lưu.',
          code: 'CONFLICT_STALE_DATA',
          latestUpdatedAt: conflict.latestUpdatedAt,
        },
        409
      );
    }

    const updated = await local.mutate((draft) => {
      const target = draft.announcements.find((a) => a.id === id)!;
      if (title !== undefined && title.length >= 4) target.title = title;
      if (content !== undefined && content.length >= 10) target.content = content;
      if (category !== undefined) target.category = category;
      if (isPinned !== undefined) target.isPinned = isPinned;
      if (isImportant !== undefined) target.isImportant = isImportant;
      target.updatedAt = new Date().toISOString();

      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Cập nhật thông báo',
        targetType: 'announcement',
        targetId: target.id,
        targetName: target.title,
        details: `Cập nhật thông báo "${target.title}".`,
      });
      return target;
    });

    return c.json(updated);
  });

  app.delete('/api/announcements/:id', requireAuth, requireLeaderOrAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteAnnouncement({ actor, id });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa thông báo.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const existing = local.getState().announcements.find((a) => a.id === id);
    if (!existing) {
      return c.json({ error: 'Không tìm thấy thông báo.' }, 404);
    }

    if (
      actor.role === 'leader' &&
      existing.authorId !== actor.id &&
      existing.authorId !== actor.memberId
    ) {
      return c.json({ error: 'Tổ trưởng chỉ có thể xóa thông báo do chính mình tạo.' }, 403);
    }

    await local.mutate((draft) => {
      draft.announcements = draft.announcements.filter((a) => a.id !== id);
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Xóa thông báo',
        targetType: 'announcement',
        targetId: existing.id,
        targetName: existing.title,
        details: `Đã xóa thông báo "${existing.title}".`,
      });
    });

    return c.json({ success: true });
  });

  // Posts & Community Feed
  app.get('/api/posts', optionalAuth, async (c) => {
    const user = c.get('user');
    const canSeeHidden =
      (user?.role === 'admin' || user?.role === 'leader') &&
      c.req.query('includeHidden') === 'true';
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const limit = rawLimit ? parsePositiveInt(rawLimit, 15, 100) : undefined;
    const offset = rawOffset ? Math.max(0, Number(rawOffset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return c.json(
          await supabaseData.listPosts(canSeeHidden, limit ? { limit, offset } : undefined)
        );
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải bài viết.' }, 500);
      }
    }
    const local = getLocalFallbackBackend();
    if (!local) {
      return c.json({ error: 'Chưa cấu hình Supabase.' }, 503);
    }
    const state = local.getState();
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
        comments: p.comments.map((cm) => ({
          ...cm,
          authorAvatarUrl: cm.authorAvatarUrl || avatarByUserId.get(cm.authorId),
        })),
      }));
    return c.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/posts', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const content = sanitizeText(body?.content, 3000);
    const imageUrlRaw = sanitizeText(body?.imageUrl, 500);
    const imageCaption = sanitizeText(body?.imageCaption, 180);
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);

    if (content.length < 3) {
      return c.json({ error: 'Nội dung bài viết quá ngắn.' }, 400);
    }
    if (imageUrlRaw && !isSafeImageUrl(imageUrlRaw)) {
      return c.json({ error: 'Đường dẫn ảnh không hợp lệ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createPost({
          actor,
          content,
          imageUrl: imageUrlRaw || undefined,
          imageCaption: imageCaption || undefined,
          clientRequestId,
        });
        return c.json(created, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể đăng bài viết.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const member = local.getState().members.find((m) => m.id === actor.memberId);
    const created = await local.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:post:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.posts.find((p) => p.id === existingId);
          if (found) return found;
        }
      }
      const item = {
        id: `post-${randomHex(4)}`,
        authorId: actor.id,
        authorName: actor.name,
        authorRole:
          member?.role ||
          (actor.role === 'admin'
            ? 'Quản trị viên'
            : actor.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        authorSystemRole: actor.role,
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
        draft.clientRequests[`${actor.id}:post:${clientRequestId}`] = item.id;
      }
      return item;
    });
    return c.json(created, 201);
  });

  app.patch('/api/posts/:id', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const content = sanitizeText(body?.content, 3000);
    const expectedUpdatedAt =
      typeof body?.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined;
    if (content.length < 3) {
      return c.json({ error: 'Nội dung bài viết quá ngắn.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        return c.json(
          await supabaseData.updatePostContent({
            actor,
            id,
            content,
            expectedUpdatedAt,
          })
        );
      } catch (err: any) {
        return c.json(
          {
            error: err?.message || 'Không thể chỉnh sửa bài viết.',
            ...(err?.code ? { code: err.code } : {}),
            ...(err?.latestUpdatedAt ? { latestUpdatedAt: err.latestUpdatedAt } : {}),
          },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const post = local.getState().posts.find((p) => p.id === id);
    if (!post) {
      return c.json({ error: 'Không tìm thấy bài viết.' }, 404);
    }
    if (post.authorId !== actor.id && actor.role !== 'admin') {
      return c.json({ error: 'Bạn chỉ có thể chỉnh sửa bài viết của chính mình.' }, 403);
    }

    const conflict = checkLocalOptimisticConflict(post.updatedAt, post.createdAt, expectedUpdatedAt);
    if (conflict) {
      return c.json(
        {
          error: 'Bài viết đã được cập nhật mới hơn. Vui lòng tải lại bản mới nhất trước khi lưu.',
          code: 'CONFLICT_STALE_DATA',
          latestUpdatedAt: conflict.latestUpdatedAt,
        },
        409
      );
    }

    const updated = await local.mutate((draft) => {
      const target = draft.posts.find((p) => p.id === id)!;
      target.content = content;
      if (body?.imageCaption !== undefined) {
        target.imageCaption = sanitizeText(body.imageCaption, 180) || undefined;
      }
      target.updatedAt = new Date().toISOString();
      return target;
    });
    return c.json(updated);
  });

  app.post('/api/posts/:id/react', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const type = body?.type as ReactionType;
    if (!VALID_REACTIONS.has(type)) {
      return c.json({ error: 'Loại cảm xúc không hợp lệ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.togglePostReaction({ actorId: actor.id, id, type }));
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể thả cảm xúc.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const updated = await local.mutate((draft) => {
      const post = draft.posts.find((p) => p.id === id);
      if (!post) return null;
      const list = post.reactions[type];
      const idx = list.indexOf(actor.id);
      if (idx === -1) {
        list.push(actor.id);
      } else {
        list.splice(idx, 1);
      }
      return post;
    });

    if (!updated) {
      return c.json({ error: 'Không tìm thấy bài viết.' }, 404);
    }
    return c.json(updated);
  });

  app.post('/api/posts/:id/comments', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const content = sanitizeText(body?.content, 1000);
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);
    if (!content) {
      return c.json({ error: 'Nội dung bình luận không được để trống.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.addComment({
          actor,
          postId: id,
          content,
          clientRequestId,
        });
        return c.json(updated, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể bình luận.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const member = local.getState().members.find((m) => m.id === actor.memberId);
    const updated = await local.mutate((draft) => {
      const post = draft.posts.find((p) => p.id === id);
      if (!post) return null;
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:comment:${clientRequestId}`;
        if (draft.clientRequests[reqKey]) {
          return post;
        }
      }
      const commentId = `c-${randomHex(4)}`;
      post.comments.push({
        id: commentId,
        authorId: actor.id,
        authorName: actor.name,
        authorRole:
          member?.role ||
          (actor.role === 'admin'
            ? 'Quản trị viên'
            : actor.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        authorSystemRole: actor.role,
        authorAvatarUrl: member?.avatarUrl,
        content,
        createdAt: new Date().toISOString(),
        replies: [],
      });
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${actor.id}:comment:${clientRequestId}`] = commentId;
      }
      return post;
    });

    if (!updated) {
      return c.json({ error: 'Không tìm thấy bài viết.' }, 404);
    }
    return c.json(updated, 201);
  });

  app.post('/api/posts/:id/comments/:commentId/replies', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const commentId = c.req.param('commentId');
    const body = await parseJsonBody(c);
    const content = sanitizeText(body?.content, 800);
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);
    if (!content) {
      return c.json({ error: 'Nội dung phản hồi không được để trống.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.addComment({
          actor,
          postId: id,
          content,
          parentCommentId: commentId,
          clientRequestId,
        });
        return c.json(updated, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể gửi phản hồi.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const member = local.getState().members.find((m) => m.id === actor.memberId);
    const updated = await local.mutate((draft) => {
      const post = draft.posts.find((p) => p.id === id);
      if (!post) return null;
      const comment = post.comments.find((cm) => cm.id === commentId);
      if (!comment) return null;
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:reply:${clientRequestId}`;
        if (draft.clientRequests[reqKey]) {
          return post;
        }
      }
      const replyId = `r-${randomHex(4)}`;
      comment.replies.push({
        id: replyId,
        authorId: actor.id,
        authorName: actor.name,
        authorRole:
          member?.role ||
          (actor.role === 'admin'
            ? 'Quản trị viên'
            : actor.role === 'leader'
              ? 'Tổ trưởng Tổ 3'
              : 'Thành viên Tổ 3'),
        authorSystemRole: actor.role,
        content,
        createdAt: new Date().toISOString(),
      });
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${actor.id}:reply:${clientRequestId}`] = replyId;
      }
      return post;
    });

    if (!updated) {
      return c.json({ error: 'Không tìm thấy bình luận.' }, 404);
    }
    return c.json(updated, 201);
  });

  app.patch('/api/posts/:id/status', requireAuth, requireLeaderOrAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    const status = body?.status === 'hidden' ? 'hidden' : 'approved';
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.updatePostStatus({ actor, id, status }));
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể cập nhật trạng thái bài viết.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const post = local.getState().posts.find((p) => p.id === id);
    if (!post) {
      return c.json({ error: 'Không tìm thấy bài viết.' }, 404);
    }
    if (actor.role === 'leader' && post.authorSystemRole === 'admin') {
      return c.json({ error: 'Tổ trưởng không thể ẩn bài viết của Quản trị viên.' }, 403);
    }

    const updated = await local.mutate((draft) => {
      const target = draft.posts.find((p) => p.id === id)!;
      target.status = status;
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: status === 'hidden' ? 'Ẩn bài viết vi phạm' : 'Duyệt hiển thị bài viết',
        targetType: 'post',
        targetId: target.id,
        targetName: target.authorName,
        details: `${actor.role.toUpperCase()} đã chuyển trạng thái bài viết của ${target.authorName} thành ${status}.`,
      });
      return target;
    });
    return c.json(updated);
  });

  app.delete('/api/posts/:id', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deletePost({ actor, id });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa bài viết.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const post = local.getState().posts.find((p) => p.id === id);
    if (!post) {
      return c.json({ error: 'Không tìm thấy bài viết.' }, 404);
    }

    const isOwner = post.authorId === actor.id;
    const isAdmin = actor.role === 'admin';
    const isLeaderModerating = actor.role === 'leader' && post.authorSystemRole !== 'admin';

    if (!isOwner && !isAdmin && !isLeaderModerating) {
      return c.json({ error: 'Bạn không có quyền xóa bài viết của người khác.' }, 403);
    }

    await local.mutate((draft) => {
      draft.posts = draft.posts.filter((p) => p.id !== id);
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: isOwner ? 'Tác giả xóa bài viết' : 'Kiểm duyệt xóa bài viết',
        targetType: 'post',
        targetId: post.id,
        targetName: post.authorName,
        details: `${actor.name} (${actor.role.toUpperCase()}) đã xóa bài viết của ${post.authorName}: "${post.content.slice(0, 60)}"`,
      });
    });

    return c.json({ success: true });
  });

  app.delete('/api/posts/:id/comments/:commentId', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const commentId = c.req.param('commentId');
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.deleteComment({ actor, postId: id, commentId }));
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa bình luận.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const post = local.getState().posts.find((p) => p.id === id);
    if (!post) return c.json({ error: 'Không tìm thấy bài viết.' }, 404);
    const comment = post.comments.find((cm) => cm.id === commentId);
    if (!comment) return c.json({ error: 'Không tìm thấy bình luận.' }, 404);

    const isOwner = comment.authorId === actor.id;
    const isAdmin = actor.role === 'admin';
    const isLeaderModerating = actor.role === 'leader' && comment.authorSystemRole !== 'admin';

    if (!isOwner && !isAdmin && !isLeaderModerating) {
      return c.json({ error: 'Bạn không có quyền xóa bình luận này.' }, 403);
    }

    const updated = await local.mutate((draft) => {
      const targetPost = draft.posts.find((p) => p.id === id);
      if (!targetPost) return null;
      targetPost.comments = targetPost.comments.filter((cm) => cm.id !== commentId);
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: isOwner ? 'Xóa bình luận cá nhân' : 'Kiểm duyệt xóa bình luận',
        targetType: 'comment',
        targetId: comment.id,
        targetName: comment.authorName,
        details: `${actor.name} (${actor.role.toUpperCase()}) đã xóa bình luận của ${comment.authorName}.`,
      });
      return targetPost;
    });
    return c.json(updated);
  });

  // 1-1 Private Chat (Paginated REST + Realtime/WebSocket)
  app.get('/api/messages/peers', requireAuth, async (c) => {
    const myId = c.get('user')!.id;
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.listChatPeers(myId));
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải danh sách hội thoại.' }, 500);
      }
    }
    const local = getLocalFallbackBackend()!;
    const state = local.getState();
    const streakMap = await listDmStreaksForUser(myId);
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
            ? last.content ||
              (last.attachment
                ? last.attachment.kind === 'pinterest_gif'
                  ? '[GIF Pinterest]'
                  : `[Tệp] ${last.attachment.fileName}`
                : '')
            : undefined,
          lastMessageAt: last?.createdAt,
          unreadCount,
          lastSeenAt: u.lastSeenAt,
          streak: streakMap.get(u.id),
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

    return c.json(peers);
  });

  app.get('/api/messages/:peerId/streak', requireAuth, async (c) => {
    const myId = c.get('user')!.id;
    const peerId = sanitizeText(c.req.param('peerId'), 80);
    if (!peerId || peerId === myId) {
      return c.json({ error: 'Người nhận không hợp lệ.' }, 400);
    }
    try {
      const streak = await getDmStreakSummary(myId, peerId);
      return c.json({ streak });
    } catch (err: any) {
      return c.json({ error: err?.message || 'Không thể tải chuỗi tương tác.' }, 500);
    }
  });

  app.get('/api/messages/:peerId', requireAuth, async (c) => {
    const myId = c.get('user')!.id;
    const peerId = c.req.param('peerId');
    const paginated = c.req.query('paginated') === 'true';
    const limit = parsePositiveInt(c.req.query('limit'), 25, 100);
    const beforeRaw = c.req.query('before');
    const before = beforeRaw || undefined;

    if (isSupabaseConfigured()) {
      try {
        if (paginated) {
          return c.json(
            await supabaseData.listConversationPaginated(myId, peerId, { limit, before })
          );
        }
        return c.json(await supabaseData.listConversation(myId, peerId));
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải tin nhắn.' }, 500);
      }
    }

    const local = getLocalFallbackBackend()!;
    const peer = local.getState().users.find((u) => u.id === peerId);
    if (!peer) {
      return c.json({ error: 'Không tìm thấy người nhận.' }, 404);
    }
    if (!before) {
      const seenAt = new Date().toISOString();
      await local.mutate((draft) => {
        for (const m of draft.directMessages) {
          if (m.senderId === peerId && m.receiverId === myId && !m.seenAt) {
            m.seenAt = seenAt;
          }
        }
      });
    }
    const allMessages = local
      .getState()
      .directMessages.filter(
        (m) =>
          (m.senderId === myId && m.receiverId === peerId) ||
          (m.senderId === peerId && m.receiverId === myId)
      )
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    if (!paginated) {
      return c.json(allMessages);
    }

    const filtered = before
      ? allMessages.filter((m) => new Date(m.createdAt).getTime() < new Date(before).getTime())
      : allMessages;
    const hasMore = filtered.length > limit;
    const sliced = filtered.slice(Math.max(0, filtered.length - limit));
    return c.json({
      messages: sliced,
      hasMore,
      nextCursor: sliced[0]?.createdAt || null,
    });
  });

  app.patch('/api/messages/:peerId/seen', requireAuth, async (c) => {
    const myId = c.get('user')!.id;
    const peerId = c.req.param('peerId');
    if (isSupabaseConfigured()) {
      try {
        const result = await supabaseData.markMessagesSeen(myId, peerId);
        if (result.updatedIds.length > 0) {
          broadcastChatSeen(c, {
            seenByUserId: myId,
            peerId,
            seenAt: result.seenAt,
            updatedIds: result.updatedIds,
          });
        }
        return c.json(result);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể cập nhật trạng thái đã xem.' },
          500
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const seenAt = new Date().toISOString();
    const updatedIds: string[] = [];
    await local.mutate((draft) => {
      for (const m of draft.directMessages) {
        if (m.senderId === peerId && m.receiverId === myId && !m.seenAt) {
          m.seenAt = seenAt;
          updatedIds.push(m.id);
        }
      }
    });
    if (updatedIds.length > 0) {
      broadcastChatSeen(c, { seenByUserId: myId, peerId, seenAt, updatedIds });
    }
    return c.json({ seenAt, updatedIds });
  });

  app.post('/api/messages/:messageId/react', requireAuth, messageRateLimit, async (c) => {
    const actor = c.get('user')!;
    const messageId = c.req.param('messageId');
    const body = await parseJsonBody(c);
    const emoji = sanitizeText(body?.emoji, 12);
    if (!VALID_DM_REACTION_EMOJIS.has(emoji)) {
      return c.json({ error: 'Biểu tượng cảm xúc không được hỗ trợ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.toggleDirectMessageReaction({
          actor,
          messageId,
          emoji,
        });
        broadcastChatUpdated(c, updated);
        return c.json(updated);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể thả cảm xúc cho tin nhắn.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    let forbidden = false;
    const updated = await local.mutate((draft) => {
      const msg = draft.directMessages.find((m) => m.id === messageId);
      if (!msg) return null;
      if (msg.senderId !== actor.id && msg.receiverId !== actor.id) {
        forbidden = true;
        return null;
      }
      msg.reactions = msg.reactions || {};
      const current = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji] : [];
      if (current.includes(actor.id)) {
        const next = current.filter((uid) => uid !== actor.id);
        if (next.length > 0) {
          msg.reactions[emoji] = next;
        } else {
          delete msg.reactions[emoji];
        }
      } else {
        msg.reactions[emoji] = [...current, actor.id];
      }
      return msg;
    });

    if (forbidden) {
      return c.json({ error: 'Bạn không có quyền thả cảm xúc vào tin nhắn này.' }, 403);
    }
    if (!updated) {
      return c.json({ error: 'Không tìm thấy tin nhắn.' }, 404);
    }
    broadcastChatUpdated(c, updated);
    return c.json(updated);
  });

  app.post('/api/messages/:messageId/refresh-attachment', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const messageId = c.req.param('messageId');
    if (isSupabaseConfigured()) {
      try {
        const attachment = await supabaseData.refreshDirectMessageAttachment({
          actorId: actor.id,
          messageId,
        });
        return c.json({ attachment });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể làm mới liên kết tệp.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const msg = local.getState().directMessages.find((m) => m.id === messageId);
    if (!msg) {
      return c.json({ error: 'Không tìm thấy tin nhắn.' }, 404);
    }
    if (msg.senderId !== actor.id && msg.receiverId !== actor.id) {
      return c.json({ error: 'Bạn không có quyền truy cập tệp của cuộc trò chuyện này.' }, 403);
    }
    return c.json({ attachment: msg.attachment || null });
  });

  app.post('/api/messages', requireAuth, messageRateLimit, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const receiverId = sanitizeText(body?.receiverId, 80);
    const content = sanitizeText(body?.content, 2000);
    const safeAttachment = sanitizeChatAttachment(body?.attachment);
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);

    const rawAttachment = body?.attachment;
    if (
      rawAttachment &&
      typeof rawAttachment === 'object' &&
      (rawAttachment as { kind?: string }).kind === 'pinterest_gif' &&
      !safeAttachment
    ) {
      return c.json(
        { error: 'Đường dẫn Pin Pinterest không hợp lệ hoặc không được hỗ trợ.' },
        400
      );
    }

    if (!content && !safeAttachment) {
      return c.json({ error: 'Tin nhắn hoặc tệp đính kèm không được trống.' }, 400);
    }

    const local = getLocalFallbackBackend();

    let safeReplyTo: MessageQuote | undefined;
    const rawReplyId = sanitizeText(body?.replyTo?.id, 80);
    if (rawReplyId) {
      const quoted = isSupabaseConfigured()
        ? await supabaseData.getDirectMessageById(rawReplyId).catch(() => null)
        : local?.getState().directMessages.find((m) => m.id === rawReplyId) || null;
      if (
        quoted &&
        ((quoted.senderId === actor.id && quoted.receiverId === receiverId) ||
          (quoted.senderId === receiverId && quoted.receiverId === actor.id))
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

    let safeForwardedFrom: MessageForwardInfo | undefined;
    const rawForward = body?.forwardedFrom;
    if (rawForward && typeof rawForward === 'object') {
      const origId = sanitizeText(rawForward.originalMessageId, 80);
      if (origId) {
        const origMsg = isSupabaseConfigured()
          ? await supabaseData.getDirectMessageById(origId).catch(() => null)
          : local?.getState().directMessages.find((m) => m.id === origId) || null;
        if (origMsg && (origMsg.senderId === actor.id || origMsg.receiverId === actor.id)) {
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
          sender: actor,
          receiverId,
          content,
          attachment: safeAttachment,
          replyTo: safeReplyTo,
          forwardedFrom: safeForwardedFrom,
          clientRequestId,
        });
        const streakResult = await recordDmStreakActivity(actor.id, receiverId);
        if (streakResult) {
          broadcastStreakUpdated(
            c,
            actor.id,
            receiverId,
            streakResult.forSender,
            streakResult.forReceiver
          );
        }
        broadcastChatMessage(c, created);
        return c.json(
          {
            ...created,
            ...(streakResult ? { streakUpdate: streakResult.forSender } : {}),
          },
          201
        );
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể gửi tin nhắn.' },
          (err?.status || 500) as any
        );
      }
    }

    const receiver = local!.getState().users.find((u) => u.id === receiverId && !u.locked);
    if (!receiver) {
      return c.json({ error: 'Người nhận không tồn tại hoặc đang bị khóa.' }, 404);
    }

    const created = await local!.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:dm:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.directMessages.find((m) => m.id === existingId);
          if (found) return found;
        }
      }
      const msg: DirectMessage = {
        id: `msg-${randomHex(4)}`,
        senderId: actor.id,
        senderName: actor.name,
        senderSystemRole: actor.role,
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
        draft.clientRequests[`${actor.id}:dm:${clientRequestId}`] = msg.id;
      }
      return msg;
    });

    const streakResult = await recordDmStreakActivity(actor.id, receiver.id);
    if (streakResult) {
      broadcastStreakUpdated(
        c,
        actor.id,
        receiver.id,
        streakResult.forSender,
        streakResult.forReceiver
      );
    }
    broadcastChatMessage(c, created);
    return c.json(
      {
        ...created,
        ...(streakResult ? { streakUpdate: streakResult.forSender } : {}),
      },
      201
    );
  });

  // 1-1 Voice Call Signaling & ICE Config (Strictly restricted to the two participants)
  app.get('/api/calls/ice-servers', requireAuth, (c) => {
    return c.json(getIceServerConfig());
  });

  app.get('/api/calls/active', requireAuth, async (c) => {
    try {
      const call = await getActiveCallForUser(c.get('user')!.id);
      return c.json({ call });
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể kiểm tra trạng thái cuộc gọi.' },
        (err?.status || 500) as any
      );
    }
  });

  app.get('/api/calls/:callId', requireAuth, async (c) => {
    const callId = sanitizeText(c.req.param('callId'), 120);
    const callToken = c.req.query('callToken') || undefined;
    if (!callId) {
      return c.json({ error: 'Thiếu mã cuộc gọi.' }, 400);
    }
    try {
      const call = await verifyParticipantAccess(c.get('user')!.id, callId, callToken);
      if (!call) {
        return c.json(
          { error: 'Bạn không có quyền truy cập thông tin cuộc gọi riêng này.' },
          403
        );
      }
      return c.json({ call });
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể tải trạng thái cuộc gọi.' },
        (err?.status || 500) as any
      );
    }
  });

  app.get('/api/calls/:callId/signals', requireAuth, async (c) => {
    const callId = sanitizeText(c.req.param('callId'), 120);
    const afterSeqRaw = Number(c.req.query('afterSeq') ?? 0);
    const callToken = c.req.query('callToken') || undefined;
    if (!callId) {
      return c.json({ error: 'Thiếu mã cuộc gọi.' }, 400);
    }
    try {
      const result = await listVoiceCallSignalsSince({
        actorId: c.get('user')!.id,
        callId,
        afterSeq: Number.isFinite(afterSeqRaw) ? afterSeqRaw : 0,
        callToken,
      });
      return c.json(result);
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể đồng bộ tín hiệu cuộc gọi.' },
        (err?.status || 500) as any
      );
    }
  });

  app.post('/api/calls/initiate', requireAuth, callRateLimit, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const calleeId = sanitizeText(body?.calleeId, 80);
    if (!calleeId) {
      return c.json({ error: 'Thiếu thông tin người nhận cuộc gọi.' }, 400);
    }
    try {
      const call = await initiateVoiceCall(actor, calleeId);
      broadcastVoiceCallEvent(c, call.calleeId, { type: 'call:invite', call });
      return c.json({ call }, 201);
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể bắt đầu cuộc gọi.' },
        (err?.status || 500) as any
      );
    }
  });

  app.post('/api/calls/:callId/status', requireAuth, callRateLimit, async (c) => {
    const actor = c.get('user')!;
    const callId = sanitizeText(c.req.param('callId'), 120);
    const body = await parseJsonBody(c);
    const nextStatus = sanitizeText(body?.status, 24) as VoiceCallStatus;
    const endReason = sanitizeText(body?.endReason, 160) || undefined;
    const callToken = typeof body?.callToken === 'string' ? body.callToken : undefined;

    const allowedStatuses = new Set<VoiceCallStatus>([
      'ringing',
      'accepted',
      'rejected',
      'ended',
      'missed',
      'failed',
    ]);
    if (!callId || !allowedStatuses.has(nextStatus)) {
      return c.json({ error: 'Trạng thái cuộc gọi không hợp lệ.' }, 400);
    }

    try {
      const updated = await updateVoiceCallStatus({
        actor,
        callId,
        nextStatus,
        endReason,
        callToken,
      });
      const peerId = updated.callerId === actor.id ? updated.calleeId : updated.callerId;
      broadcastVoiceCallEvent(c, peerId, { type: 'call:status', call: updated });
      return c.json({ call: updated });
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể cập nhật cuộc gọi.' },
        (err?.status || 500) as any
      );
    }
  });

  app.post('/api/calls/:callId/signal', requireAuth, callRateLimit, async (c) => {
    const actor = c.get('user')!;
    const callId = sanitizeText(c.req.param('callId'), 120);
    const body = await parseJsonBody(c);
    const signalType = sanitizeText(body?.type, 24);
    const callToken = typeof body?.callToken === 'string' ? body.callToken : undefined;
    if (
      !callId ||
      (signalType !== 'call:offer' &&
        signalType !== 'call:answer' &&
        signalType !== 'call:ice' &&
        signalType !== 'call:ice-restart')
    ) {
      return c.json({ error: 'Loại tín hiệu cuộc gọi không hợp lệ.' }, 400);
    }

    try {
      const { call, peerId, relaySignal } = await enqueueVoiceCallSignal({
        actorId: actor.id,
        callId,
        signalType,
        data: body?.data,
        callToken,
      });

      broadcastVoiceCallEvent(c, peerId, {
        type: signalType,
        callId: call.id,
        fromUserId: actor.id,
        data: body?.data,
      });

      if (signalType === 'call:offer') {
        logVoiceCallDiagnostic({ event: 'offer_sent', callId: call.id, status: call.status });
      } else if (signalType === 'call:answer') {
        logVoiceCallDiagnostic({ event: 'answer_sent', callId: call.id, status: call.status });
      } else if (signalType === 'call:ice') {
        logVoiceCallDiagnostic({
          event: 'ice_candidate_sent',
          callId: call.id,
          status: call.status,
        });
      }

      return c.json({ ok: true, seq: relaySignal.seq });
    } catch (err: any) {
      return c.json(
        { error: err?.message || 'Không thể gửi tín hiệu cuộc gọi.' },
        (err?.status || 500) as any
      );
    }
  });

  // Members
  app.get('/api/members', async (c) => {
    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.listMembers());
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải danh sách thành viên.' }, 500);
      }
    }
    const local = getLocalFallbackBackend();
    if (!local) {
      return c.json({ error: 'Chưa cấu hình Supabase.' }, 503);
    }
    const state = local.getState();
    const sanitized = state.members.map(({ email: _email, ...rest }) => {
      const linkedUser = state.users.find((u) => u.memberId === rest.id);
      return {
        ...rest,
        systemRole: linkedUser ? linkedUser.role : rest.systemRole || 'member',
        lastSeenAt: linkedUser?.lastSeenAt,
      };
    });
    return c.json(sanitized);
  });

  app.post('/api/members', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const name = sanitizeText(body?.name, 80);
    const role = sanitizeText(body?.role, 60) || 'Thành viên Tổ 3';
    const bio = sanitizeText(body?.bio, 400) || 'Thành viên năng động của Tổ 3 lớp 8C.';
    const motto =
      sanitizeText(body?.motto, 180) ||
      'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!';
    const subjects = Array.isArray(body?.subjects)
      ? body.subjects
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 5)
      : ['Toán học', 'Ngữ văn'];
    const achievements = Array.isArray(body?.achievements)
      ? body.achievements
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 4)
      : ['Thành viên Tổ 3 lớp 8C'];

    if (name.length < 2) {
      return c.json({ error: 'Tên thành viên phải có ít nhất 2 ký tự.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createMember({
          actor,
          name,
          role,
          bio,
          motto,
          subjects,
          achievements,
        });
        return c.json(created, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể thêm thành viên.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const created = await local.mutate((draft) => {
      const colors = ['blue', 'violet', 'indigo', 'sky'] as const;
      const codeNum = String(draft.members.length + 1).padStart(2, '0');
      const member = {
        id: `m-${randomHex(4)}`,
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
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Thêm hồ sơ thành viên',
        targetType: 'member',
        targetId: member.id,
        targetName: member.name,
        details: `Admin đã thêm ${member.name} vào danh sách thành viên Tổ 3.`,
      });
      return member;
    });

    return c.json(created, 201);
  });

  app.patch('/api/members/:id', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    const body = await parseJsonBody(c);
    if (actor.role !== 'admin' && actor.memberId !== id) {
      return c.json({ error: 'Bạn chỉ có thể chỉnh sửa hồ sơ của chính mình.' }, 403);
    }

    if (body?.systemRole !== undefined) {
      return c.json(
        { error: 'Không được phép tự thay đổi phân quyền (role) từ hồ sơ cá nhân.' },
        403
      );
    }

    let avatarUrl: string | null | undefined;
    if (body?.avatarUrl !== undefined) {
      if (body.avatarUrl === null || body.avatarUrl === '') {
        avatarUrl = null;
      } else {
        const candidate = sanitizeText(body.avatarUrl, 500);
        if (!isSafeImageUrl(candidate)) {
          return c.json({ error: 'Đường dẫn ảnh đại diện không hợp lệ.' }, 400);
        }
        avatarUrl = candidate;
      }
    }

    const accentColor =
      typeof body?.accentColor === 'string' && VALID_ACCENT_COLORS.has(body.accentColor as any)
        ? (body.accentColor as 'blue' | 'violet' | 'indigo' | 'sky')
        : undefined;

    const preferences: UserPreferences | undefined =
      body?.preferences && typeof body.preferences === 'object'
        ? {
            compactView: Boolean(body.preferences.compactView),
            soundAlerts: Boolean(body.preferences.soundAlerts),
            realtimeToasts:
              body.preferences.realtimeToasts === undefined
                ? true
                : Boolean(body.preferences.realtimeToasts),
            saveAiHistory: Boolean(body.preferences.saveAiHistory),
          }
        : undefined;

    const expectedUpdatedAt =
      typeof body?.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined;

    if (isSupabaseConfigured()) {
      try {
        const updated = await supabaseData.updateMember({
          actor,
          id,
          name: body?.name !== undefined ? sanitizeText(body.name, 80) : undefined,
          role:
            actor.role === 'admin' && body?.role !== undefined
              ? sanitizeText(body.role, 60)
              : undefined,
          bio: body?.bio !== undefined ? sanitizeText(body.bio, 400) : undefined,
          motto: body?.motto !== undefined ? sanitizeText(body.motto, 180) : undefined,
          subjects: Array.isArray(body?.subjects)
            ? body.subjects
                .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
                .slice(0, 5)
            : undefined,
          avatarUrl,
          accentColor,
          preferences,
          expectedUpdatedAt,
        });
        return c.json(updated);
      } catch (err: any) {
        return c.json(
          {
            error: err?.message || 'Không thể cập nhật hồ sơ.',
            ...(err?.code ? { code: err.code } : {}),
            ...(err?.latestUpdatedAt ? { latestUpdatedAt: err.latestUpdatedAt } : {}),
          },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const existingMember = local.getState().members.find((m) => m.id === id);
    if (!existingMember) {
      return c.json({ error: 'Không tìm thấy thành viên.' }, 404);
    }
    const existingConflict = checkLocalOptimisticConflict(
      existingMember.updatedAt,
      existingMember.joinedAt,
      expectedUpdatedAt
    );
    if (existingConflict) {
      return c.json(
        {
          error:
            'Hồ sơ đã được cập nhật mới hơn từ thiết bị khác. Vui lòng tải lại bản mới nhất trước khi lưu.',
          code: 'CONFLICT_STALE_DATA',
          latestUpdatedAt: existingConflict.latestUpdatedAt,
        },
        409
      );
    }

    const updated = await local.mutate((draft) => {
      const target = draft.members.find((m) => m.id === id);
      if (!target) return null;
      const linkedUser = draft.users.find((u) => u.memberId === id);
      const now = new Date().toISOString();

      if (body?.name && sanitizeText(body.name, 80).length >= 2) {
        target.name = sanitizeText(body.name, 80);
        if (linkedUser) {
          linkedUser.name = target.name;
          for (const a of draft.announcements) {
            if (a.authorId === linkedUser.id) a.authorName = target.name;
          }
          for (const p of draft.posts) {
            if (p.authorId === linkedUser.id) p.authorName = target.name;
            for (const cm of p.comments) {
              if (cm.authorId === linkedUser.id) cm.authorName = target.name;
              for (const r of cm.replies) {
                if (r.authorId === linkedUser.id) r.authorName = target.name;
              }
            }
          }
        }
      }
      if (actor.role === 'admin' && body?.role) {
        target.role = sanitizeText(body.role, 60);
      }
      if (body?.bio !== undefined) {
        target.bio = sanitizeText(body.bio, 400);
      }
      if (body?.motto !== undefined) {
        target.motto = sanitizeText(body.motto, 180);
      }
      if (Array.isArray(body?.subjects)) {
        target.subjects = body.subjects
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
      target.updatedAt = now;
      if (linkedUser) {
        linkedUser.updatedAt = now;
      }
      return target;
    });

    if (!updated) {
      return c.json({ error: 'Không tìm thấy thành viên.' }, 404);
    }
    const { email: _email, ...sanitized } = updated;
    return c.json(sanitized);
  });

  app.delete('/api/members/:id', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteMember({ actor, id });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa thành viên.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const target = local.getState().members.find((m) => m.id === id);
    if (!target) {
      return c.json({ error: 'Không tìm thấy thành viên.' }, 404);
    }
    await local.mutate((draft) => {
      draft.members = draft.members.filter((m) => m.id !== id);
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Xóa hồ sơ thành viên',
        targetType: 'member',
        targetId: target.id,
        targetName: target.name,
        details: `Admin đã xóa hồ sơ thành viên ${target.name}.`,
      });
    });
    return c.json({ success: true });
  });

  // Documents
  app.get('/api/documents', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const limit = rawLimit ? parsePositiveInt(rawLimit, 24, 100) : undefined;
    const offset = rawOffset ? Math.max(0, Number(rawOffset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.listDocuments(limit ? { limit, offset } : undefined));
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải tài liệu.' }, 500);
      }
    }
    const local = getLocalFallbackBackend();
    if (!local) {
      return c.json({ error: 'Chưa cấu hình Supabase.' }, 503);
    }
    const list = [...local.getState().documents].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    return c.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/documents', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const title = sanitizeText(body?.title, 180);
    const description = sanitizeText(body?.description, 600);
    const subject = body?.subject as DocumentSubject;
    const format = body?.format as DocumentFormat;
    const fileName = sanitizeText(body?.fileName, 160) || 'Tai_lieu_To3.pdf';
    const fileSize = sanitizeText(body?.fileSize, 32) || '120 KB';
    const storedFileName = sanitizeText(body?.storedFileName, 240);
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);
    const previewContent =
      sanitizeText(body?.previewContent, 6000) ||
      `Tài liệu "${title}" được chia sẻ bởi ${actor.name} (Tổ 3 lớp 8C).\nMôn học: ${subject}\nMô tả: ${description}`;

    if (title.length < 3 || !VALID_SUBJECTS.has(subject) || !VALID_FORMATS.has(format)) {
      return c.json(
        { error: 'Vui lòng nhập đầy đủ tiêu đề, môn học và định dạng tài liệu.' },
        400
      );
    }

    const local = getLocalFallbackBackend();
    let uploadedFilePath: string | undefined;
    if (storedFileName) {
      if (
        isSupabaseConfigured() &&
        (storedFileName.startsWith('uploads:') ||
          storedFileName.startsWith('private-attachments:') ||
          storedFileName.startsWith('https://'))
      ) {
        uploadedFilePath = storedFileName;
      } else if (!isServerlessRuntime() && local) {
        const base = getBaseName(storedFileName);
        if (base && local.hasUploadFile(base)) {
          uploadedFilePath = base;
        }
      }
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createDocument({
          actor,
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
        return c.json(created, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể chia sẻ tài liệu.' },
          (err?.status || 500) as any
        );
      }
    }

    const created = await local!.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:doc:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.documents.find((d) => d.id === existingId);
          if (found) return found;
        }
      }
      const doc = {
        id: `doc-${randomHex(4)}`,
        title,
        description: description || 'Tài liệu học tập Tổ 3 lớp 8C.',
        subject,
        format,
        fileName,
        fileSize,
        uploadedFilePath,
        previewContent,
        authorId: actor.id,
        authorName: actor.name,
        authorSystemRole: actor.role,
        downloads: 0,
        createdAt: new Date().toISOString(),
      };
      draft.documents.unshift(doc);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${actor.id}:doc:${clientRequestId}`] = doc.id;
      }
      return doc;
    });

    return c.json(created, 201);
  });

  app.get('/api/documents/:id/download', async (c) => {
    const id = c.req.param('id');
    const local = getLocalFallbackBackend();
    const doc = isSupabaseConfigured()
      ? await supabaseData.downloadDocument(id).then((r) => r.doc).catch(() => null)
      : local
        ? await local.mutate((draft) => {
            const found = draft.documents.find((d) => d.id === id);
            if (!found) return null;
            found.downloads += 1;
            return found;
          })
        : null;

    if (!doc) {
      return c.json({ error: 'Không tìm thấy tài liệu.' }, 404);
    }

    if (doc.uploadedFilePath) {
      if (isSupabaseConfigured()) {
        const signedUrl = await supabaseData
          .createSignedStorageDownload(doc.uploadedFilePath, doc.fileName)
          .catch(() => null);
        if (signedUrl) {
          return c.redirect(signedUrl, 302);
        }
      } else if (!isServerlessRuntime() && local) {
        const uploaded = await local.readUploadFile(doc.uploadedFilePath);
        if (uploaded) {
          const copy = new Uint8Array(uploaded.bytes);
          return new Response(copy, {
            status: 200,
            headers: {
              'Content-Type': uploaded.mimeType,
              'Content-Disposition': `attachment; filename="${encodeURIComponent(doc.fileName)}"`,
            },
          });
        }
      }
    }

    const fallbackDownloadName = `${doc.fileName.replace(/\.[^/.]+$/, '')}_To3_8C.txt`;
    const body = `${doc.title}\nMôn học: ${doc.subject} | Định dạng gốc: ${doc.format}\nNgười chia sẻ: ${doc.authorName}\n----------------------------------------\n\n${doc.previewContent}\n`;
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(fallbackDownloadName)}"`,
      },
    });
  });

  app.delete('/api/documents/:id', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteDocument({ actor, id });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa tài liệu.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const doc = local.getState().documents.find((d) => d.id === id);
    if (!doc) return c.json({ error: 'Không tìm thấy tài liệu.' }, 404);
    if (actor.role !== 'admin' && actor.role !== 'leader' && doc.authorId !== actor.id) {
      return c.json({ error: 'Bạn không có quyền xóa tài liệu này.' }, 403);
    }
    await local.mutate((draft) => {
      draft.documents = draft.documents.filter((d) => d.id !== id);
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Xóa tài liệu học tập',
        targetType: 'document',
        targetId: doc.id,
        targetName: doc.title,
        details: `${actor.name} đã xóa tài liệu "${doc.title}".`,
      });
    });
    return c.json({ success: true });
  });

  // Gallery
  app.get('/api/gallery', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const limit = rawLimit ? parsePositiveInt(rawLimit, 24, 100) : undefined;
    const offset = rawOffset ? Math.max(0, Number(rawOffset) || 0) : 0;

    if (isSupabaseConfigured()) {
      try {
        return c.json(await supabaseData.listGallery(limit ? { limit, offset } : undefined));
      } catch (err: any) {
        return c.json({ error: err?.message || 'Không thể tải thư viện ảnh.' }, 500);
      }
    }
    const local = getLocalFallbackBackend();
    if (!local) {
      return c.json({ error: 'Chưa cấu hình Supabase.' }, 503);
    }
    const list = [...local.getState().gallery].sort(
      (a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime()
    );
    return c.json(limit ? list.slice(offset, offset + limit) : list);
  });

  app.post('/api/gallery', requireAuth, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody(c);
    const title = sanitizeText(body?.title, 150);
    const description = sanitizeText(body?.description, 400);
    const eventTag = sanitizeText(body?.eventTag, 40) || 'Hoạt động Tổ 3';
    const imageUrl = sanitizeText(body?.imageUrl, 500);
    const capturedAt =
      sanitizeText(body?.capturedAt, 20) || new Date().toISOString().slice(0, 10);
    const clientRequestId = sanitizeClientRequestId(body?.clientRequestId);

    if (title.length < 3 || !isSafeImageUrl(imageUrl)) {
      return c.json({ error: 'Vui lòng nhập tiêu đề và tải lên hình ảnh hợp lệ.' }, 400);
    }

    if (isSupabaseConfigured()) {
      try {
        const created = await supabaseData.createGalleryItem({
          actor,
          title,
          description: description || 'Khoảnh khắc đáng nhớ của Tổ 3 lớp 8C.',
          eventTag,
          imageUrl,
          photographer: actor.name,
          clientRequestId,
        });
        return c.json(created, 201);
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể lưu ảnh.' },
          (err?.status || 500) as any
        );
      }
    }

    const local = getLocalFallbackBackend()!;
    const created = await local.mutate((draft) => {
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        const reqKey = `${actor.id}:gal:${clientRequestId}`;
        const existingId = draft.clientRequests[reqKey];
        if (existingId) {
          const found = draft.gallery.find((g) => g.id === existingId);
          if (found) return found;
        }
      }
      const item = {
        id: `gal-${randomHex(4)}`,
        title,
        description: description || 'Khoảnh khắc đáng nhớ của Tổ 3 lớp 8C.',
        eventTag,
        imageUrl,
        photographer: actor.name,
        capturedAt,
      };
      draft.gallery.unshift(item);
      if (clientRequestId) {
        draft.clientRequests = draft.clientRequests || {};
        draft.clientRequests[`${actor.id}:gal:${clientRequestId}`] = item.id;
      }
      return item;
    });
    return c.json(created, 201);
  });

  app.delete('/api/gallery/:id', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const id = c.req.param('id');
    if (isSupabaseConfigured()) {
      try {
        await supabaseData.deleteGalleryItem({ actor, id });
        return c.json({ success: true });
      } catch (err: any) {
        return c.json(
          { error: err?.message || 'Không thể xóa ảnh.' },
          (err?.status || 500) as any
        );
      }
    }
    const local = getLocalFallbackBackend()!;
    const item = local.getState().gallery.find((g) => g.id === id);
    if (!item) return c.json({ error: 'Không tìm thấy ảnh.' }, 404);
    await local.mutate((draft) => {
      draft.gallery = draft.gallery.filter((g) => g.id !== id);
      local.appendAuditLog(draft, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'Xóa ảnh thư viện',
        targetType: 'system',
        targetId: item.id,
        targetName: item.title,
        details: `Admin đã xóa ảnh "${item.title}" khỏi thư viện.`,
      });
    });
    return c.json({ success: true });
  });

  // T3 AI Assistant Routes (Standard + Web-standard ReadableStream SSE)
  app.post('/api/ai/chat-stream', aiRateLimit, async (c) => {
    const body = await parseJsonBody(c);
    const message = sanitizeText(body?.message, 2000);
    const history = Array.isArray(body?.history)
      ? body.history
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
      return c.json({ error: 'Vui lòng nhập câu hỏi cho T3 AI Assistant.' }, 400);
    }

    const abortController = new AbortController();
    const rawSignal = c.req.raw?.signal;
    if (rawSignal) {
      rawSignal.addEventListener('abort', () => abortController.abort(), { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const textChunk of askT3AssistantStream(
            message,
            history,
            abortController.signal
          )) {
            if (abortController.signal.aborted) break;
            controller.enqueue(
              utf8Bytes(`data: ${JSON.stringify({ type: 'chunk', text: textChunk })}\n\n`)
            );
          }
          if (!abortController.signal.aborted) {
            controller.enqueue(utf8Bytes(`data: ${JSON.stringify({ type: 'done' })}\n\n`));
          }
        } catch (err: any) {
          if (!abortController.signal.aborted) {
            const msg = err?.message || 'T3 AI Assistant hiện không khả dụng.';
            controller.enqueue(
              utf8Bytes(`data: ${JSON.stringify({ type: 'error', error: msg })}\n\n`)
            );
          }
        } finally {
          controller.close();
        }
      },
      cancel() {
        abortController.abort();
      },
    });

    const origin = c.req.header('origin');
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    };
    if (origin && isAllowedOrigin(origin, c.req.url)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }

    return new Response(stream, { status: 200, headers });
  });

  app.post('/api/ai/chat', aiRateLimit, async (c) => {
    try {
      const body = await parseJsonBody(c);
      const message = sanitizeText(body?.message, 2000);
      const history = Array.isArray(body?.history)
        ? body.history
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
        return c.json({ error: 'Vui lòng nhập câu hỏi cho T3 AI Assistant.' }, 400);
      }
      const reply = await askT3Assistant(message, history);
      return c.json({ reply });
    } catch (err: any) {
      const msg = err?.message || 'T3 AI Assistant hiện không khả dụng.';
      const status = err?.status || (msg.includes('GEMINI_API_KEY') ? 503 : 500);
      return c.json({ error: msg }, status as any);
    }
  });

  app.post('/api/ai/summarize', aiRateLimit, async (c) => {
    try {
      const body = await parseJsonBody(c);
      const title = sanitizeText(body?.title, 200);
      const content = sanitizeText(body?.content, 5000);
      if (!content) {
        return c.json({ error: 'Thiếu nội dung thông báo để tóm tắt.' }, 400);
      }
      const summary = await summarizeAnnouncement(title || 'Thông báo Tổ 3', content);
      return c.json({ summary });
    } catch (err: any) {
      const msg = err?.message || 'Không thể tóm tắt thông báo.';
      const status = err?.status || (msg.includes('GEMINI_API_KEY') ? 503 : 500);
      return c.json({ error: msg }, status as any);
    }
  });

  app.post('/api/ai/suggest-post', aiRateLimit, async (c) => {
    try {
      const body = await parseJsonBody(c);
      const topic = sanitizeText(body?.topic, 300);
      const tone = sanitizeText(body?.tone, 100);
      const draft = await suggestPostContent(topic, tone);
      return c.json({ draft });
    } catch (err: any) {
      const msg = err?.message || 'Không thể gợi ý bài viết.';
      const status = err?.status || (msg.includes('GEMINI_API_KEY') ? 503 : 500);
      return c.json({ error: msg }, status as any);
    }
  });

  return app;
}

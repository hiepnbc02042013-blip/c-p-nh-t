import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  Announcement,
  AuditLogEntry,
  DirectMessage,
  GalleryItem,
  MemberProfile,
  Post,
  PublicStats,
  StudyDocument,
  UserPreferences,
  UserRole,
} from '../src/types.ts';
import type { StoredDmStreak } from './dmStreakService.ts';

export interface StoredUser {
  id: string;
  name: string;
  username?: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  locked: boolean;
  memberId?: string;
  avatarUrl?: string;
  preferences?: UserPreferences;
  lastSeenAt?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface StoreSchema {
  adminCredentialHash: string | null;
  users: StoredUser[];
  members: MemberProfile[];
  announcements: Announcement[];
  posts: Post[];
  documents: StudyDocument[];
  gallery: GalleryItem[];
  directMessages: DirectMessage[];
  dmStreaks?: StoredDmStreak[];
  auditLogs: AuditLogEntry[];
  drafts?: Record<string, Record<string, { payload: unknown; updatedAt: string }>>;
  clientRequests?: Record<string, string>;
}

const IS_SERVERLESS_RUNTIME = Boolean(
  process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.LAMBDA_TASK_ROOT ||
    process.env.NETLIFY === 'true' ||
    process.env.CLOUDFLARE_WORKER ||
    typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined'
);

export const DATA_DIR = process.env.TO3_DATA_DIR
  ? path.resolve(process.env.TO3_DATA_DIR)
  : path.resolve(process.cwd(), 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const STORE_BAK_PATH = path.join(DATA_DIR, 'store.bak.json');

function ensureDirs() {
  if (IS_SERVERLESS_RUNTIME) return;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
}

function createInitialData(): StoreSchema {
  const members: MemberProfile[] = [
    {
      id: 'm1',
      name: 'Nguyễn Minh Anh',
      role: 'Tổ trưởng Tổ 3',
      systemRole: 'leader',
      studentCode: '8C-0301',
      subjects: ['Ngữ văn', 'Tiếng Anh'],
      bio: 'Tổ trưởng năng nổ của Tổ 3 lớp 8C. Luôn hỗ trợ kết nối các thành viên trong mọi hoạt động học tập và phong trào trường.',
      motto: 'Đoàn kết là sức mạnh giúp Tổ 3 bứt phá mỗi ngày.',
      achievements: ['Học sinh Giỏi cấp Trường', 'Giải Nhất Hùng biện Tiếng Anh 8C'],
      accentColor: 'violet',
      joinedAt: '2025-09-05T07:30:00.000Z',
      isLeader: true,
    },
    {
      id: 'm2',
      name: 'Trần Gia Bảo',
      role: 'Tổ phó học tập',
      systemRole: 'member',
      studentCode: '8C-0302',
      subjects: ['Toán học', 'Tin học'],
      bio: 'Phụ trách nhóm đôi bạn cùng tiến môn Toán & Tin học. Thích tổng hợp bộ đề ôn thi học kì cho cả tổ.',
      motto: 'Không có bài toán nào khó nếu mình cùng nhau suy nghĩ.',
      achievements: ['Giải Nhì Tin học trẻ cấp Quận', 'Thủ khoa Toán giữa kì I'],
      accentColor: 'blue',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
    {
      id: 'm3',
      name: 'Lê Thảo Vy',
      role: 'Tổ phó phong trào',
      systemRole: 'member',
      studentCode: '8C-0303',
      subjects: ['Ngữ văn', 'Mỹ thuật'],
      bio: 'Phụ trách thiết kế báo tường, truyền thông sự kiện và các hoạt động văn nghệ, hội trại của Tổ 3.',
      motto: 'Sáng tạo không giới hạn trong từng trang vở.',
      achievements: ['Giải Nhất Báo tường 20/11', 'Cây viết trẻ triển vọng'],
      accentColor: 'indigo',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
    {
      id: 'm4',
      name: 'Phạm Quốc Huy',
      role: 'Thành viên · Phụ trách STEM',
      systemRole: 'member',
      studentCode: '8C-0304',
      subjects: ['Khoa học tự nhiên', 'Công nghệ'],
      bio: 'Đam mê lắp ráp mô hình năng lượng xanh, thí nghiệm Vật lí và dẫn dắt nhóm dự án STEM lớp 8C.',
      motto: 'Thử nghiệm, sai sót và khám phá điều mới.',
      achievements: ['Giải Nhất Ngày hội STEM khối 8', 'Thành viên CLB Robotics'],
      accentColor: 'sky',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
    {
      id: 'm5',
      name: 'Vũ Khánh Linh',
      role: 'Thư ký Tổ 3',
      systemRole: 'member',
      studentCode: '8C-0305',
      subjects: ['Lịch sử & Địa lí', 'Giáo dục công dân'],
      bio: 'Cập nhật lịch kiểm tra, điểm thi đua tuần và lưu trữ biên bản sinh hoạt Tổ 3 một cách khoa học.',
      motto: 'Kỉ luật và chu đáo tạo nên tập thể vững vàng.',
      achievements: ['Thư ký xuất sắc tháng 10', 'Giải Ba Sử – Địa cấp Trường'],
      accentColor: 'blue',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
    {
      id: 'm6',
      name: 'Hoàng Đức Mạnh',
      role: 'Thành viên · Thể thao',
      systemRole: 'member',
      studentCode: '8C-0306',
      subjects: ['Toán học', 'Giáo dục thể chất'],
      bio: 'Đội trưởng đội kéo co và bóng đá của Tổ 3. Luôn mang lại tiếng cười và tinh thần thi đấu hết mình.',
      motto: 'Khỏe để học tập tốt và gắn kết bạn bè.',
      achievements: ['Huy chương Vàng Hội khỏe Phù Đổng', 'Tinh thần đồng đội tiêu biểu'],
      accentColor: 'indigo',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
    {
      id: 'm7',
      name: 'Đặng Ngọc Hân',
      role: 'Thành viên · CLB Đọc sách',
      systemRole: 'member',
      studentCode: '8C-0307',
      subjects: ['Tiếng Anh', 'Khoa học tự nhiên'],
      bio: 'Yêu thích đọc sách khoa học, tổng hợp flashcard từ vựng Tiếng Anh và tham gia chiến dịch quyên góp sách.',
      motto: 'Mỗi cuốn sách hay là một người bạn đồng hành.',
      achievements: ['Đại sứ Văn hóa đọc lớp 8C', 'Top 3 Điểm cộng Tiếng Anh'],
      accentColor: 'sky',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
    {
      id: 'm8',
      name: 'Bùi Tuấn Kiệt',
      role: 'Thành viên · Kỹ thuật & Ảnh',
      systemRole: 'member',
      studentCode: '8C-0308',
      subjects: ['Tin học', 'Toán học'],
      bio: 'Phụ trách máy chiếu, âm thanh lớp học và ghi lại những khoảnh khắc đẹp nhất của Tổ 3 lớp 8C.',
      motto: 'Lưu giữ thanh xuân qua từng khung hình.',
      achievements: ['Nhiếp ảnh gia nhí lớp 8C', 'Hỗ trợ kỹ thuật xuất sắc'],
      accentColor: 'blue',
      joinedAt: '2025-09-05T07:30:00.000Z',
    },
  ];

  return {
    adminCredentialHash: null,
    users: [],
    members,
    announcements: [],
    posts: [],
    documents: [],
    gallery: [],
    directMessages: [],
    dmStreaks: [],
    auditLogs: [],
    drafts: {},
    clientRequests: {},
  };
}

class StoreManager {
  private data: StoreSchema = createInitialData();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor() {
    if (IS_SERVERLESS_RUNTIME) {
      return;
    }
    ensureDirs();
    if (fs.existsSync(STORE_PATH)) {
      try {
        const raw = fs.readFileSync(STORE_PATH, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<StoreSchema>;
        const initial = createInitialData();
        this.data = {
          adminCredentialHash: parsed.adminCredentialHash ?? null,
          users: Array.isArray(parsed.users)
            ? parsed.users.map((u) => ({
                ...u,
                role: u.role === 'admin' || u.role === 'leader' ? u.role : 'member',
                locked: Boolean(u.locked),
              }))
            : [],
          members:
            Array.isArray(parsed.members) && parsed.members.length > 0
              ? parsed.members.map((m) => ({
                  ...m,
                  systemRole:
                    m.systemRole === 'admin' || m.systemRole === 'leader'
                      ? m.systemRole
                      : m.isLeader
                        ? 'leader'
                        : 'member',
                }))
              : initial.members,
          announcements: Array.isArray(parsed.announcements) ? parsed.announcements : [],
          posts: Array.isArray(parsed.posts) ? parsed.posts : [],
          documents: Array.isArray(parsed.documents) ? parsed.documents : [],
          gallery: Array.isArray(parsed.gallery) ? parsed.gallery : [],
          directMessages: Array.isArray(parsed.directMessages) ? parsed.directMessages : [],
          dmStreaks: Array.isArray(parsed.dmStreaks) ? parsed.dmStreaks : [],
          auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
          drafts: parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
          clientRequests:
            parsed.clientRequests && typeof parsed.clientRequests === 'object'
              ? parsed.clientRequests
              : {},
        };
      } catch (err) {
        const corruptBackupPath = path.join(DATA_DIR, `store.corrupt.${Date.now()}.json`);
        try {
          fs.copyFileSync(STORE_PATH, corruptBackupPath);
          console.error(
            `[TO3_STORE] Phát hiện store.json lỗi định dạng, đã sao lưu nguyên trạng sang ${corruptBackupPath}:`,
            err
          );
        } catch (copyErr) {
          console.error('[TO3_STORE] Không thể sao lưu store.json bị lỗi:', copyErr);
        }

        let restoredFromBackup = false;
        if (fs.existsSync(STORE_BAK_PATH)) {
          try {
            const bakRaw = fs.readFileSync(STORE_BAK_PATH, 'utf-8');
            const bakParsed = JSON.parse(bakRaw) as Partial<StoreSchema>;
            const initial = createInitialData();
            this.data = {
              adminCredentialHash: bakParsed.adminCredentialHash ?? null,
              users: Array.isArray(bakParsed.users) ? bakParsed.users : [],
              members:
                Array.isArray(bakParsed.members) && bakParsed.members.length > 0
                  ? bakParsed.members
                  : initial.members,
              announcements: Array.isArray(bakParsed.announcements) ? bakParsed.announcements : [],
              posts: Array.isArray(bakParsed.posts) ? bakParsed.posts : [],
              documents: Array.isArray(bakParsed.documents) ? bakParsed.documents : [],
              gallery: Array.isArray(bakParsed.gallery) ? bakParsed.gallery : [],
              directMessages: Array.isArray(bakParsed.directMessages) ? bakParsed.directMessages : [],
              dmStreaks: Array.isArray(bakParsed.dmStreaks) ? bakParsed.dmStreaks : [],
              auditLogs: Array.isArray(bakParsed.auditLogs) ? bakParsed.auditLogs : [],
              drafts:
                bakParsed.drafts && typeof bakParsed.drafts === 'object' ? bakParsed.drafts : {},
              clientRequests:
                bakParsed.clientRequests && typeof bakParsed.clientRequests === 'object'
                  ? bakParsed.clientRequests
                  : {},
            };
            restoredFromBackup = true;
            this.flushSync();
          } catch {
            restoredFromBackup = false;
          }
        }
        if (!restoredFromBackup) {
          this.data = createInitialData();
          this.flushSync();
        }
      }
    } else {
      this.data = createInitialData();
      this.flushSync();
    }
  }

  private flushSync() {
    if (IS_SERVERLESS_RUNTIME) return;
    ensureDirs();
    const serialized = JSON.stringify(this.data, null, 2);
    if (fs.existsSync(STORE_PATH)) {
      try {
        const currentRaw = fs.readFileSync(STORE_PATH, 'utf-8');
        JSON.parse(currentRaw);
        fs.writeFileSync(`${STORE_BAK_PATH}.tmp`, currentRaw, 'utf-8');
        fs.renameSync(`${STORE_BAK_PATH}.tmp`, STORE_BAK_PATH);
      } catch {
        // Skip overwriting backup if existing store file was invalid
      }
    }
    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, serialized, 'utf-8');
    fs.renameSync(tmpPath, STORE_PATH);
  }

  getState(): StoreSchema {
    return this.data;
  }

  async mutate<T>(fn: (draft: StoreSchema) => T): Promise<T> {
    let result!: T;
    this.writeQueue = this.writeQueue.then(async () => {
      result = fn(this.data);
      this.flushSync();
    });
    await this.writeQueue;
    return result;
  }

  appendAuditLog(
    draft: StoreSchema,
    entry: Omit<AuditLogEntry, 'id' | 'createdAt'>
  ): AuditLogEntry {
    const log: AuditLogEntry = {
      id: `log-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      ...entry,
    };
    draft.auditLogs.unshift(log);
    if (draft.auditLogs.length > 500) {
      draft.auditLogs = draft.auditLogs.slice(0, 500);
    }
    return log;
  }

  getStats(): PublicStats {
    const approvedPosts = this.data.posts.filter((p) => p.status === 'approved');
    const totalComments = approvedPosts.reduce(
      (acc, p) =>
        acc + p.comments.length + p.comments.reduce((rAcc, c) => rAcc + c.replies.length, 0),
      0
    );
    const totalDownloads = this.data.documents.reduce((acc, d) => acc + d.downloads, 0);
    return {
      totalMembers: this.data.members.length,
      totalAnnouncements: this.data.announcements.length,
      pinnedAnnouncements: this.data.announcements.filter((a) => a.isPinned).length,
      totalPosts: approvedPosts.length,
      totalComments,
      totalDocuments: this.data.documents.length,
      totalDownloads,
      totalPhotos: this.data.gallery.length,
      totalAccounts: this.data.users.length,
      totalAuditLogs: this.data.auditLogs.length,
    };
  }
}

export const store = new StoreManager();

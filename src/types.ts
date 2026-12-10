export type PageId =
  | 'home'
  | 'announcements'
  | 'feed'
  | 'messages'
  | 'documents'
  | 'members'
  | 'profile'
  | 'gallery'
  | 'leader'
  | 'admin';

export type UserRole = 'member' | 'leader' | 'admin';

export type AnnouncementCategory =
  | 'Học tập'
  | 'Hoạt động'
  | 'Lịch kiểm tra'
  | 'Khẩn cấp';

export type ReactionType = 'like' | 'heart' | 'clap';

export type DocumentSubject =
  | 'Toán học'
  | 'Ngữ văn'
  | 'Tiếng Anh'
  | 'Khoa học tự nhiên'
  | 'Lịch sử & Địa lí'
  | 'Tin học';

export type DocumentFormat = 'PDF' | 'Word' | 'PowerPoint';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'offline';

export interface UserPreferences {
  compactView?: boolean;
  soundAlerts?: boolean;
  realtimeToasts?: boolean;
  saveAiHistory?: boolean;
}

export interface AuthUser {
  id: string;
  name: string;
  username?: string;
  email: string;
  role: UserRole;
  memberId?: string;
  avatarUrl?: string;
  accentColor?: 'blue' | 'violet' | 'indigo' | 'sky';
  preferences?: UserPreferences;
  locked?: boolean;
}

export interface ManagedUserAccount {
  id: string;
  name: string;
  username?: string;
  email: string;
  role: UserRole;
  locked: boolean;
  memberId?: string;
  roleTitle?: string;
  studentCode?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface MemberProfile {
  id: string;
  userId?: string;
  name: string;
  role: string;
  systemRole: UserRole;
  studentCode: string;
  subjects: string[];
  bio: string;
  motto: string;
  achievements: string[];
  accentColor: 'blue' | 'violet' | 'indigo' | 'sky';
  avatarUrl?: string;
  joinedAt: string;
  email?: string;
  isLeader?: boolean;
  lastSeenAt?: string;
}

export interface Announcement {
  id: string;
  title: string;
  content: string;
  category: AnnouncementCategory;
  isPinned: boolean;
  isImportant?: boolean;
  authorId: string;
  authorName: string;
  authorSystemRole: UserRole;
  createdAt: string;
  updatedAt?: string;
}

export interface CommentReply {
  id: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  authorSystemRole: UserRole;
  content: string;
  createdAt: string;
}

export interface PostComment {
  id: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  authorSystemRole: UserRole;
  authorAvatarUrl?: string;
  content: string;
  createdAt: string;
  replies: CommentReply[];
}

export interface Post {
  id: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  authorSystemRole: UserRole;
  authorAvatarUrl?: string;
  content: string;
  imageUrl?: string;
  imageCaption?: string;
  createdAt: string;
  status: 'approved' | 'hidden';
  reactions: {
    like: string[];
    heart: string[];
    clap: string[];
  };
  comments: PostComment[];
}

export interface StudyDocument {
  id: string;
  title: string;
  description: string;
  subject: DocumentSubject;
  format: DocumentFormat;
  fileName: string;
  fileSize: string;
  uploadedFilePath?: string;
  previewContent: string;
  authorId: string;
  authorName: string;
  authorSystemRole: UserRole;
  downloads: number;
  createdAt: string;
}

export interface GalleryItem {
  id: string;
  title: string;
  description: string;
  eventTag: string;
  imageUrl: string;
  photographer: string;
  capturedAt: string;
}

export const DM_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '👏'] as const;

export interface ChatAttachment {
  url: string;
  fileName: string;
  fileSize: string;
  kind: 'image' | 'video' | 'document';
  posterUrl?: string;
  mimeType?: string;
}

export interface MessageQuote {
  id: string;
  senderId: string;
  senderName: string;
  content: string;
  attachmentKind?: 'image' | 'video' | 'document';
  attachmentFileName?: string;
}

export interface MessageForwardInfo {
  originalSenderName: string;
  originalMessageId?: string;
}

export type MessageDeliveryStatus = 'sending' | 'sent' | 'delivered' | 'seen' | 'failed';

export interface DirectMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderSystemRole: UserRole;
  receiverId: string;
  content: string;
  attachment?: ChatAttachment;
  reactions?: Record<string, string[]>;
  replyTo?: MessageQuote;
  forwardedFrom?: MessageForwardInfo;
  seenAt?: string;
  createdAt: string;
  clientStatus?: MessageDeliveryStatus;
  clientRequestId?: string;
}

export interface PaginatedMessagesResponse {
  messages: DirectMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface ChatPeer {
  id: string;
  name: string;
  username?: string;
  email: string;
  systemRole: UserRole;
  roleTitle: string;
  accentColor: 'blue' | 'violet' | 'indigo' | 'sky';
  avatarUrl?: string;
  lastMessage?: string;
  lastMessageAt?: string;
  unreadCount?: number;
  isOnline?: boolean;
  lastSeenAt?: string;
}

export interface AuditLogEntry {
  id: string;
  actorId: string;
  actorName: string;
  actorRole: UserRole;
  action: string;
  targetType: 'account' | 'post' | 'comment' | 'announcement' | 'document' | 'member' | 'system';
  targetId?: string;
  targetName?: string;
  details: string;
  createdAt: string;
}

export interface PublicStats {
  totalMembers: number;
  totalAnnouncements: number;
  pinnedAnnouncements: number;
  totalPosts: number;
  totalComments: number;
  totalDocuments: number;
  totalDownloads: number;
  totalPhotos: number;
  totalAccounts?: number;
  totalAuditLogs?: number;
}

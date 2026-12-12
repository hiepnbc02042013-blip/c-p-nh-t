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
  updatedAt?: string;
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
  updatedAt?: string;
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
  updatedAt?: string;
}

export interface GalleryItem {
  id: string;
  title: string;
  description: string;
  eventTag: string;
  imageUrl: string;
  photographer: string;
  capturedAt: string;
  updatedAt?: string;
}

export const DM_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '👏'] as const;

export interface ChatAttachment {
  url: string;
  storagePath?: string;
  fileName: string;
  fileSize: string;
  kind: 'image' | 'video' | 'document' | 'pinterest_gif';
  posterUrl?: string;
  posterStoragePath?: string;
  mimeType?: string;
  pinId?: string;
  embedUrl?: string;
}

export interface MessageQuote {
  id: string;
  senderId: string;
  senderName: string;
  content: string;
  attachmentKind?: 'image' | 'video' | 'document' | 'pinterest_gif';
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

export interface DmStreakSummary {
  peerId: string;
  currentStreak: number;
  longestStreak: number;
  lastCompletedDate: string | null;
  activeDate: string;
  myMessagedToday: boolean;
  peerMessagedToday: boolean;
  completedToday: boolean;
  atRisk: boolean;
  incrementedNow?: boolean;
  milestoneReached?: 3 | 7 | 14 | 30 | 100 | null;
  updatedAt: string;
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
  streak?: DmStreakSummary;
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

export type VoiceCallStatus =
  | 'calling'
  | 'ringing'
  | 'accepted'
  | 'rejected'
  | 'ended'
  | 'missed'
  | 'failed';

export type VoiceSignalType =
  | 'call:invite'
  | 'call:ringing'
  | 'call:accept'
  | 'call:reject'
  | 'call:end'
  | 'call:offer'
  | 'call:answer'
  | 'call:ice'
  | 'call:ice-restart'
  | 'call:status';

export interface VoiceCallRelaySignal {
  seq: number;
  callId: string;
  fromUserId: string;
  type: 'call:offer' | 'call:answer' | 'call:ice' | 'call:ice-restart' | 'call:status';
  data?: unknown;
  call?: VoiceCallSession;
  createdAt: string;
}

export interface VoiceCallSession {
  id: string;
  callerId: string;
  callerName: string;
  callerRole: UserRole;
  callerAvatarUrl?: string;
  calleeId: string;
  calleeName: string;
  calleeRole: UserRole;
  calleeAvatarUrl?: string;
  status: VoiceCallStatus;
  createdAt: string;
  updatedAt: string;
  answeredAt?: string;
  endedAt?: string;
  endedBy?: string;
  endReason?: string;
  callToken?: string;
}

export interface VoiceCallIceConfig {
  iceServers: Array<{
    urls: string | string[];
    username?: string;
    credential?: string;
  }>;
  turnConfigured: boolean;
  turnServerCount?: number;
  turnWarning?: string | null;
}

export type RepublishSyncStatus =
  | 'checking'
  | 'backing_up'
  | 'backup_verified'
  | 'updating'
  | 'syncing'
  | 'completed'
  | 'failed';

export interface DiscoveredTableInventory {
  name: string;
  category: string;
  rowCount: number;
  hasBackupPolicy: boolean;
  columnsCount?: number;
}

export interface DiscoveredBucketInventory {
  name: string;
  isPublic: boolean;
  fileCount: number;
  totalBytes: number;
  hasBackupPolicy: boolean;
}

export interface RepublishSyncRun {
  id: string;
  previousVersion: string | null;
  targetVersion: string;
  buildId: string;
  status: RepublishSyncStatus;
  dbStatus: string;
  storageStatus: string;
  integrityStatus: string;
  backupId?: string | null;
  tablesBackedUp: number;
  totalRows: number;
  filesBackedUp: number;
  totalFileBytes: number;
  undiscoveredTables: string[];
  undiscoveredBuckets: string[];
  errorSummary?: string | null;
  startedAt: string;
  completedAt?: string | null;
}

export interface AdminSyncErrorRecord {
  id: string;
  stage: string;
  message: string;
  buildId?: string;
  occurredAt: string;
}

export interface AdminSyncOverview {
  currentVersion: string;
  targetVersion: string;
  currentBuildId: string;
  previousBuildId?: string | null;
  dataRevision: string;
  status: RepublishSyncStatus;
  dbStatus: string;
  storageStatus: string;
  integrityStatus: string;
  lastBackupAt: string | null;
  lastBackupId: string | null;
  tablesBackedUp: number;
  totalRowsBackedUp: number;
  filesBackedUp: number;
  totalFileBytes: number;
  undiscoveredTables: string[];
  undiscoveredBuckets: string[];
  discoveredTables: DiscoveredTableInventory[];
  discoveredBuckets: DiscoveredBucketInventory[];
  republishHistory: RepublishSyncRun[];
  syncErrors: AdminSyncErrorRecord[];
}



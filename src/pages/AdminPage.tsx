import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ShieldCheck,
  Pin,
  Trash2,
  Eye,
  EyeOff,
  Plus,
  Edit3,
  Check,
  X,
  Users,
  Bell,
  MessageSquare,
  FileCode2,
  UserCog,
  Lock,
  Unlock,
  KeyRound,
  Search,
  ScrollText,
  FlaskConical,
  BookOpen,
  ShieldAlert,
  Database,
  RefreshCw,
  HardDrive,
  CheckCircle2,
  AlertTriangle,
  History,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { RoleBadge } from '../components/BrandMark';
import { ConfirmModal } from '../components/ConfirmModal';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { generateClientRequestId, useServerDraft } from '../hooks/useAutoSave';
import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  formatViDate,
  formatViDateTime,
  isConflictHttpError,
  isNetworkFailure,
  setAuthSession,
} from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import type {
  AdminSyncOverview,
  Announcement,
  AnnouncementCategory,
  AuditLogEntry,
  AuthUser,
  ManagedUserAccount,
  MemberProfile,
  Post,
  PublicStats,
  RepublishSyncStatus,
  SaveStatus,
  StudyDocument,
  UserRole,
} from '../types';

const SYNC_STATUS_META: Record<
  RepublishSyncStatus,
  { label: string; badgeClass: string }
> = {
  checking: {
    label: 'Đang kiểm tra',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800',
  },
  backing_up: {
    label: 'Đang sao lưu',
    badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800',
  },
  backup_verified: {
    label: 'Backup thành công',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  },
  updating: {
    label: 'Đang cập nhật',
    badgeClass: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
  },
  syncing: {
    label: 'Đang đồng bộ',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800',
  },
  completed: {
    label: 'Hoàn tất',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  },
  failed: {
    label: 'Thất bại',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800',
  },
};

function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface AdminPageProps {
  user: AuthUser | null;
  stats: PublicStats;
  announcements: Announcement[];
  posts: Post[];
  members: MemberProfile[];
  documents: StudyDocument[];
  onAuthUser: (user: AuthUser) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

type AdminTab = 'accounts' | 'announcements' | 'moderation' | 'members' | 'sync' | 'audit' | 'guide';

export function AdminPage({
  user,
  stats,
  announcements,
  posts,
  members,
  documents,
  onAuthUser,
  onRefresh,
  onToast,
}: AdminPageProps) {
  const [adminStatus, setAdminStatus] = useState<{
    needsSetup: boolean;
    envConfigured: boolean;
    supabaseConfigured?: boolean;
    isAdmin: boolean;
    turnStatus?: {
      turnConfigured: boolean;
      turnServerCount: number;
      turnWarning: string | null;
    };
  } | null>(null);
  const [adminName, setAdminName] = useState('Quản trị viên Tổ 3');
  const [adminUsername, setAdminUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState('');
  const [migrating, setMigrating] = useState(false);
  const [migrationSummary, setMigrationSummary] = useState<string | null>(null);

  const [tab, setTab] = useState<AdminTab>('accounts');
  const [adminPosts, setAdminPosts] = useState<Post[]>(posts);
  const [accounts, setAccounts] = useState<ManagedUserAccount[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  // Account management search/filter
  const [accSearch, setAccSearch] = useState('');
  const [accRoleFilter, setAccRoleFilter] = useState<'all' | UserRole>('all');

  // Create Account form
  const [newAccName, setNewAccName] = useState('');
  const [newAccEmail, setNewAccEmail] = useState('');
  const [newAccPassword, setNewAccPassword] = useState('');
  const [newAccRole, setNewAccRole] = useState<'member' | 'leader'>('member');
  const [newAccTitle, setNewAccTitle] = useState('');
  const [creatingAcc, setCreatingAcc] = useState(false);

  // Edit Account modal
  const [editingAcc, setEditingAcc] = useState<ManagedUserAccount | null>(null);
  const [editAccName, setEditAccName] = useState('');
  const [editAccEmail, setEditAccEmail] = useState('');
  const [editAccRole, setEditAccRole] = useState<UserRole>('member');
  const [editAccTitle, setEditAccTitle] = useState('');
  const [savingAcc, setSavingAcc] = useState(false);
  const [accSaveStatus, setAccSaveStatus] = useState<SaveStatus | null>(null);
  const [accSaveError, setAccSaveError] = useState<string | null>(null);

  // Secure Password Reset modal
  const [resetTarget, setResetTarget] = useState<ManagedUserAccount | null>(null);
  const [adminVerifyPassword, setAdminVerifyPassword] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resettingPw, setResettingPw] = useState(false);

  // Bootstrap 2 RBAC Test Accounts modal
  const [showBootstrapModal, setShowBootstrapModal] = useState(false);
  const [testTempPassword, setTestTempPassword] = useState('');
  const [bootstrapping, setBootstrapping] = useState(false);

  // Audit filter
  const [auditFilter, setAuditFilter] = useState('');

  // Announcement Edit/Create
  const [editingAnn, setEditingAnn] = useState<Announcement | null>(null);
  const [annTitle, setAnnTitle] = useState('');
  const [annContent, setAnnContent] = useState('');
  const [annCategory, setAnnCategory] = useState<AnnouncementCategory>('Học tập');
  const [annPinned, setAnnPinned] = useState(false);
  const [annSaveStatus, setAnnSaveStatus] = useState<SaveStatus | null>(null);
  const [annSaveError, setAnnSaveError] = useState<string | null>(null);
  const annRequestIdRef = useRef<string>(generateClientRequestId());

  // Add Member Form
  const [memberName, setMemberName] = useState('');
  const [memberRole, setMemberRole] = useState('Thành viên Tổ 3');
  const [memberSubjects, setMemberSubjects] = useState('Toán học, Tin học');
  const [memberBio, setMemberBio] = useState('');

  // Confirm Dialog State
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    tone: 'danger' | 'primary';
    action: () => Promise<void>;
  } | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  // Sync & Republish state
  const [syncOverview, setSyncOverview] = useState<AdminSyncOverview | null>(null);
  const [syncLoading, setSyncLoading] = useState(false);
  const [syncActionStatus, setSyncActionStatus] = useState<RepublishSyncStatus | null>(null);

  const fetchAdminData = async () => {
    try {
      const [allPosts, userList, logs, syncData] = await Promise.all([
        apiGet<Post[]>('/api/posts?includeHidden=true'),
        apiGet<ManagedUserAccount[]>('/api/admin/users'),
        apiGet<AuditLogEntry[]>('/api/admin/audit-logs'),
        apiGet<AdminSyncOverview>('/api/admin/sync/status').catch(() => null),
      ]);
      setAdminPosts(allPosts);
      setAccounts(userList);
      setAuditLogs(logs);
      if (syncData) {
        setSyncOverview(syncData);
      }
    } catch {
      // ignore on initial mount if auth changes
    }
  };

  const handleRefreshSyncStatus = async () => {
    setSyncLoading(true);
    setSyncActionStatus('checking');
    try {
      const data = await apiGet<AdminSyncOverview>('/api/admin/sync/status');
      setSyncOverview(data);
      setSyncActionStatus(data.status);
    } catch (err: any) {
      setSyncActionStatus('failed');
      onToast(err?.message || 'Không thể tải trạng thái đồng bộ.', 'error');
    } finally {
      setSyncLoading(false);
    }
  };

  const handleRunBackupAndSync = async () => {
    setSyncLoading(true);
    setSyncActionStatus('backing_up');
    try {
      const data = await apiPost<AdminSyncOverview>('/api/admin/sync/run', {});
      setSyncOverview(data);
      setSyncActionStatus(data.status);
      await fetchAdminData();
      onToast('Đã kiểm tra toàn vẹn & sao lưu đồng bộ thành công!', 'success');
    } catch (err: any) {
      setSyncActionStatus('failed');
      onToast(err?.message || 'Kiểm tra đồng bộ thất bại.', 'error');
    } finally {
      setSyncLoading(false);
    }
  };

  useEffect(() => {
    apiGet<{
      needsSetup: boolean;
      envConfigured: boolean;
      supabaseConfigured?: boolean;
      isAdmin: boolean;
      turnStatus?: {
        turnConfigured: boolean;
        turnServerCount: number;
        turnWarning: string | null;
      };
    }>('/api/admin/status')
      .then(setAdminStatus)
      .catch(() => {});
  }, [user]);

  const annDraftPayload = useMemo(
    () => ({ title: annTitle, content: annContent, category: annCategory, isPinned: annPinned }),
    [annTitle, annContent, annCategory, annPinned]
  );

  const annDraft = useServerDraft({
    enabled: Boolean(user?.role === 'admin' && tab === 'announcements'),
    draftKey: editingAnn
      ? `admin-ann-edit-${editingAnn.id}`
      : `admin-ann-create-${user?.id || 'admin'}`,
    value: annDraftPayload,
    hasContent: Boolean(annTitle.trim() || annContent.trim()),
    onRestore: (saved) => {
      if (typeof saved.title === 'string') setAnnTitle(saved.title);
      if (typeof saved.content === 'string') setAnnContent(saved.content);
      if (saved.category) setAnnCategory(saved.category as AnnouncementCategory);
      if (typeof saved.isPinned === 'boolean') setAnnPinned(saved.isPinned);
    },
  });

  useEffect(() => {
    if (user?.role === 'admin') {
      fetchAdminData();
    } else {
      setAdminPosts(posts);
    }
  }, [user, posts]);

  const filteredAccounts = useMemo(() => {
    const q = accSearch.trim().toLowerCase();
    return accounts.filter((acc) => {
      if (accRoleFilter !== 'all' && acc.role !== accRoleFilter) return false;
      if (!q) return true;
      return (
        acc.name.toLowerCase().includes(q) ||
        (acc.username && acc.username.toLowerCase().includes(q)) ||
        (acc.email && acc.email.toLowerCase().includes(q)) ||
        acc.role.toLowerCase().includes(q) ||
        (acc.studentCode && acc.studentCode.toLowerCase().includes(q))
      );
    });
  }, [accounts, accSearch, accRoleFilter]);

  const filteredLogs = useMemo(() => {
    const q = auditFilter.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (l) =>
        l.action.toLowerCase().includes(q) ||
        l.actorName.toLowerCase().includes(q) ||
        (l.targetName && l.targetName.toLowerCase().includes(q)) ||
        l.details.toLowerCase().includes(q)
    );
  }, [auditLogs, auditFilter]);

  const handleAdminSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (password.length < 6) {
      setAuthError('Mật khẩu quản trị phải có ít nhất 6 ký tự.');
      return;
    }
    if (password !== confirmPassword) {
      setAuthError('Mật khẩu xác nhận chưa khớp.');
      return;
    }
    setAuthLoading(true);
    try {
      const res = await apiPost<{ user: AuthUser; token: string; refreshToken?: string }>(
        '/api/admin/setup',
        {
          name: adminName,
          username: adminUsername.trim() || adminName,
          password,
        }
      );
      await setAuthSession(res.token, res.refreshToken);
      onAuthUser(res.user);
      setPassword('');
      setConfirmPassword('');
      onToast('Đã thiết lập Quản trị viên và đăng nhập thành công!', 'success');
    } catch (err: any) {
      setAuthError(err?.message || 'Không thể thiết lập quản trị viên.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthLoading(true);
    try {
      const res = await apiPost<{ user: AuthUser; token: string; refreshToken?: string }>(
        '/api/admin/login',
        {
          name: adminName,
          username: adminName,
          password,
        }
      );
      await setAuthSession(res.token, res.refreshToken);
      onAuthUser(res.user);
      setPassword('');
      onToast('Đăng nhập Quản trị viên thành công!', 'success');
    } catch (err: any) {
      setAuthError(err?.message || 'Mật khẩu quản trị chưa đúng.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleMigrateToSupabase = async () => {
    setMigrating(true);
    setMigrationSummary(null);
    try {
      const summary = await apiPost<{
        profiles: number;
        members: number;
        announcements: number;
        posts: number;
        documents: number;
        gallery: number;
        messages: number;
      }>('/api/admin/migrate-from-local');
      const msg = `Đã đồng bộ lên Supabase: ${summary.profiles} tài khoản, ${summary.members} hồ sơ, ${summary.announcements} thông báo, ${summary.posts} bài viết, ${summary.documents} tài liệu, ${summary.gallery} ảnh, ${summary.messages} tin nhắn.`;
      setMigrationSummary(msg);
      await Promise.all([fetchAdminData(), onRefresh()]);
      onToast('Đã chuyển dữ liệu cục bộ lên Supabase thành công!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể đồng bộ dữ liệu lên Supabase.', 'error');
    } finally {
      setMigrating(false);
    }
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingAcc(true);
    try {
      await apiPost('/api/admin/users', {
        name: newAccName,
        username: newAccEmail,
        password: newAccPassword,
        role: newAccRole,
        roleTitle: newAccTitle || undefined,
      });
      setNewAccName('');
      setNewAccEmail('');
      setNewAccPassword('');
      setNewAccTitle('');
      await Promise.all([fetchAdminData(), onRefresh()]);
      onToast(`Đã tạo tài khoản ${newAccRole.toUpperCase()} thành công!`, 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể tạo tài khoản.', 'error');
    } finally {
      setCreatingAcc(false);
    }
  };

  const handleBootstrapTestAccounts = async (e: React.FormEvent) => {
    e.preventDefault();
    setBootstrapping(true);
    try {
      await apiPost('/api/admin/users/bootstrap-test-accounts', {
        tempPassword: testTempPassword,
      });
      setShowBootstrapModal(false);
      setTestTempPassword('');
      await Promise.all([fetchAdminData(), onRefresh()]);
      onToast(
        'Đã khởi tạo tài khoản member.test@to3-8c.edu.vn và leader.test@to3-8c.edu.vn!',
        'success'
      );
    } catch (err: any) {
      onToast(err?.message || 'Không thể tạo tài khoản thử nghiệm.', 'error');
    } finally {
      setBootstrapping(false);
    }
  };

  const openEditAccount = (acc: ManagedUserAccount) => {
    setEditingAcc(acc);
    setEditAccName(acc.name);
    setEditAccEmail(acc.username || acc.email);
    setEditAccRole(acc.role);
    setEditAccTitle(acc.roleTitle || '');
    setAccSaveStatus(null);
    setAccSaveError(null);
  };

  const handleSaveAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAcc) return;
    setSavingAcc(true);
    setAccSaveStatus('saving');
    setAccSaveError(null);
    try {
      await apiPatch(`/api/admin/users/${editingAcc.id}`, {
        name: editAccName,
        username: editAccEmail,
        role: editingAcc.role === 'admin' ? undefined : editAccRole,
        roleTitle: editAccTitle,
      });
      setEditingAcc(null);
      setAccSaveStatus('saved');
      await Promise.all([fetchAdminData(), onRefresh()]);
      onToast('Đã cập nhật thông tin & quyền hạn tài khoản!', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        setAccSaveStatus('offline');
        setAccSaveError('Mất kết nối Internet.');
        onToast('Mất kết nối Internet. Thay đổi chưa bị mất.', 'error');
      } else {
        setAccSaveStatus('error');
        setAccSaveError(err?.message || 'Không thể lưu – vui lòng thử lại.');
        onToast(err?.message || 'Không thể cập nhật tài khoản.', 'error');
      }
    } finally {
      setSavingAcc(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setResettingPw(true);
    try {
      await apiPost(`/api/admin/users/${resetTarget.id}/reset-password`, {
        adminPassword: adminVerifyPassword,
        newPassword: resetNewPassword,
      });
      setResetTarget(null);
      setAdminVerifyPassword('');
      setResetNewPassword('');
      await fetchAdminData();
      onToast(`Đã đặt lại mật khẩu an toàn cho ${resetTarget.name}!`, 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể đặt lại mật khẩu.', 'error');
    } finally {
      setResettingPw(false);
    }
  };

  const runConfirmed = async () => {
    if (!confirmState) return;
    setConfirmLoading(true);
    try {
      await confirmState.action();
      setConfirmState(null);
    } finally {
      setConfirmLoading(false);
    }
  };

  // Announcement CRUD handlers
  const startEditAnn = (a: Announcement) => {
    setEditingAnn(a);
    setAnnTitle(a.title);
    setAnnContent(a.content);
    setAnnCategory(a.category);
    setAnnPinned(a.isPinned);
    setAnnSaveStatus(null);
    setAnnSaveError(null);
  };

  const cancelEditAnn = (clearDraft = true) => {
    if (clearDraft) {
      void annDraft.clearDraft();
    }
    setEditingAnn(null);
    setAnnTitle('');
    setAnnContent('');
    setAnnCategory('Học tập');
    setAnnPinned(false);
    setAnnSaveStatus(null);
    setAnnSaveError(null);
    annRequestIdRef.current = generateClientRequestId();
  };

  const handleSaveAnn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;

    const queueOffline = async () => {
      if (editingAnn) {
        enqueueOfflineOperation(user.id, {
          type: 'announcement:update',
          payload: {
            id: editingAnn.id,
            title: annTitle,
            content: annContent,
            category: annCategory,
            isPinned: annPinned,
            expectedUpdatedAt: editingAnn.updatedAt || editingAnn.createdAt,
          },
        });
      } else {
        enqueueOfflineOperation(user.id, {
          type: 'announcement:create',
          payload: {
            title: annTitle,
            content: annContent,
            category: annCategory,
            isPinned: annPinned,
            clientRequestId: annRequestIdRef.current,
          },
        });
      }
      await annDraft.clearDraft();
      cancelEditAnn(false);
      onToast(
        'Mất kết nối Internet. Thông báo đã lưu vào hàng đợi và sẽ tự đồng bộ khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueOffline();
      return;
    }

    setAnnSaveStatus('saving');
    setAnnSaveError(null);
    try {
      if (editingAnn) {
        await apiPatch(`/api/announcements/${editingAnn.id}`, {
          title: annTitle,
          content: annContent,
          category: annCategory,
          isPinned: annPinned,
          expectedUpdatedAt: editingAnn.updatedAt || editingAnn.createdAt,
        });
        onToast('Đã cập nhật thông báo!', 'success');
      } else {
        await apiPost('/api/announcements', {
          title: annTitle,
          content: annContent,
          category: annCategory,
          isPinned: annPinned,
          clientRequestId: annRequestIdRef.current,
        });
        onToast('Đã thêm thông báo mới!', 'success');
      }
      await annDraft.clearDraft();
      cancelEditAnn(false);
      await Promise.all([onRefresh(), fetchAdminData()]);
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else if (isConflictHttpError(err)) {
        setAnnSaveStatus('error');
        setAnnSaveError(err?.message || 'Dữ liệu đã thay đổi ở phiên khác.');
        onToast(
          err?.message || 'Thông báo đã được chỉnh sửa ở thiết bị khác — Đang tải lại bản mới nhất.',
          'error'
        );
        await Promise.all([onRefresh(), fetchAdminData()]);
      } else {
        setAnnSaveStatus('error');
        setAnnSaveError(err?.message || 'Không thể lưu – vui lòng thử lại.');
        onToast(err?.message || 'Thao tác thất bại.', 'error');
      }
    }
  };

  const handleTogglePin = async (a: Announcement) => {
    try {
      await apiPatch(`/api/announcements/${a.id}`, { isPinned: !a.isPinned });
      await Promise.all([onRefresh(), fetchAdminData()]);
      onToast(a.isPinned ? 'Đã bỏ ghim thông báo.' : 'Đã ghim thông báo lên đầu!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể thay đổi trạng thái ghim.', 'error');
    }
  };

  const handleTogglePostStatus = async (p: Post) => {
    try {
      const nextStatus = p.status === 'approved' ? 'hidden' : 'approved';
      await apiPatch(`/api/posts/${p.id}/status`, { status: nextStatus });
      await Promise.all([fetchAdminData(), onRefresh()]);
      onToast(
        nextStatus === 'hidden' ? 'Đã ẩn bài viết khỏi bảng tin.' : 'Đã duyệt hiển thị bài viết.',
        'success'
      );
    } catch (err: any) {
      onToast(err?.message || 'Không thể cập nhật trạng thái bài viết.', 'error');
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiPost('/api/members', {
        name: memberName,
        role: memberRole,
        subjects: memberSubjects
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        bio: memberBio,
      });
      setMemberName('');
      setMemberBio('');
      await Promise.all([onRefresh(), fetchAdminData()]);
      onToast('Đã thêm thành viên mới vào Tổ 3!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể thêm thành viên.', 'error');
    }
  };

  if (user && user.role !== 'admin') {
    return (
      <div className="py-16 max-w-lg mx-auto">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 text-center space-y-3">
          <ShieldAlert className="w-10 h-10 text-rose-600 dark:text-rose-400 mx-auto" />
          <h1 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Truy cập bị từ chối (Chỉ dành cho ADMIN)
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Tài khoản hiện tại của bạn đang có quyền <RoleBadge role={user.role} /> và không được
            phép truy cập bảng điều khiển Quản trị viên hệ thống.
          </p>
        </div>
      </div>
    );
  }

  if (user?.role !== 'admin') {
    const needsSetup = adminStatus?.needsSetup ?? false;
    return (
      <div className="py-12 max-w-md mx-auto">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 space-y-6">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h1 className="font-display text-xl font-bold text-slate-900 dark:text-white">
                {needsSetup ? 'Thiết lập Quản trị viên Tổ 3' : 'Đăng nhập Cổng ADMIN'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {needsSetup
                  ? 'Tạo mật khẩu quản trị lần đầu để quản lý toàn bộ tài khoản & hệ thống'
                  : 'Xác thực quyền Quản trị viên Tổ 3 để mở bảng điều khiển'}
              </p>
            </div>
          </div>

          {authError && (
            <div className="rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-700 dark:text-rose-300">
              {authError}
            </div>
          )}

          <form
            onSubmit={needsSetup ? handleAdminSetup : handleAdminLogin}
            className="space-y-4"
          >
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                {needsSetup ? 'Tên hiển thị Quản trị viên' : 'Tên đăng nhập / Tên hiển thị quản trị'}
              </label>
              <input
                type="text"
                required
                value={adminName}
                onChange={(e) => setAdminName(e.target.value)}
                placeholder="Ví dụ: trần hữu hiệp"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
              />
            </div>

            {needsSetup && (
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Tên đăng nhập quản trị (không cần email)
                </label>
                <input
                  type="text"
                  minLength={3}
                  value={adminUsername}
                  onChange={(e) => setAdminUsername(e.target.value)}
                  placeholder="Để trống sẽ dùng tên hiển thị"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
                />
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                {needsSetup ? 'Tạo mật khẩu quản trị (≥ 6 ký tự)' : 'Mật khẩu quản trị'}
              </label>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
              />
            </div>

            {needsSetup && (
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Xác nhận lại mật khẩu
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={authLoading}
              className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors"
            >
              {authLoading
                ? 'Đang xác thực...'
                : needsSetup
                  ? 'Lưu mật khẩu & Mở Cổng Admin'
                  : 'Đăng nhập Cổng Admin'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-semibold text-rose-600 dark:text-rose-400">
              Cổng Quản trị viên toàn hệ thống · TỔ 3 CONNECT
            </span>
            <RoleBadge role="admin" />
          </div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Quản trị tài khoản, phân quyền & kiểm duyệt
          </h1>
        </div>

        <button
          type="button"
          onClick={() => setShowBootstrapModal(true)}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-violet-200 dark:border-violet-800 bg-violet-50/70 dark:bg-violet-950/30 hover:border-violet-400 text-xs font-semibold text-violet-700 dark:text-violet-300 transition-colors self-start sm:self-auto"
        >
          <FlaskConical className="w-4 h-4" />
          <span>Khởi tạo 2 tài khoản thử nghiệm</span>
        </button>
      </div>

      {adminStatus?.isAdmin && adminStatus.turnStatus && !adminStatus.turnStatus.turnConfigured && (
        <div className="rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-4 py-3.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-bold">Cảnh báo cấu hình TURN cho Gọi thoại WebRTC 1–1</p>
            <p className="opacity-90 leading-relaxed">
              {adminStatus.turnStatus.turnWarning ||
                'Chưa cấu hình TURN server (TURN_URL, TURN_USERNAME, TURN_CREDENTIAL). Cuộc gọi chỉ hoạt động ổn định trên cùng mạng/Wi‑Fi; để kết nối ổn định qua 4G/NAT nghiêm ngặt, hãy thêm biến môi trường TURN trên máy chủ.'}
            </p>
          </div>
        </div>
      )}

      {/* Admin Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Tài khoản đăng nhập</p>
          <p className="font-mono-num text-2xl font-bold text-slate-900 dark:text-white mt-1">
            {accounts.length}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Thành viên hồ sơ</p>
          <p className="font-mono-num text-2xl font-bold text-slate-900 dark:text-white mt-1">
            {stats.totalMembers}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Thông báo</p>
          <p className="font-mono-num text-2xl font-bold text-slate-900 dark:text-white mt-1">
            {stats.totalAnnouncements}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Bài viết / Bình luận</p>
          <p className="font-mono-num text-2xl font-bold text-slate-900 dark:text-white mt-1">
            {adminPosts.length} / {stats.totalComments}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Nhật ký quản trị</p>
          <p className="font-mono-num text-2xl font-bold text-rose-600 dark:text-rose-400 mt-1">
            {auditLogs.length}
          </p>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl w-fit">
        <button
          type="button"
          onClick={() => setTab('accounts')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'accounts'
              ? 'text-rose-600 dark:text-rose-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'accounts' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <UserCog className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Quản lý tài khoản</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('announcements')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'announcements'
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'announcements' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <Bell className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Thông báo</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('moderation')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'moderation'
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'moderation' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <MessageSquare className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Kiểm duyệt bài & bình luận</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('members')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'members'
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'members' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <Users className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Thành viên & Tài liệu</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('sync')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'sync'
              ? 'text-emerald-600 dark:text-emerald-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'sync' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <Database className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Đồng bộ & Sao lưu</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('audit')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'audit'
              ? 'text-violet-600 dark:text-violet-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'audit' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <ScrollText className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Nhật ký hoạt động</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('guide')}
          className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'guide'
              ? 'text-violet-600 dark:text-violet-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'guide' && (
            <motion.span
              layoutId="admin-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <FileCode2 className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Hệ thống & API</span>
        </button>
      </div>

      <AnimatePresence mode="wait">
        {/* Tab 1: Account Management */}
        {tab === 'accounts' && (
          <motion.div
            key="admin-tab-accounts"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="grid grid-cols-1 lg:grid-cols-12 gap-6"
          >
          {/* Create Member / Leader Account Form */}
          <form
            onSubmit={handleCreateAccount}
            className="lg:col-span-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4 h-fit"
          >
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Tạo tài khoản mới
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Admin có thể cấp tài khoản Thành viên (MEMBER) hoặc Tổ trưởng (LEADER).
            </p>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Họ và tên
              </label>
              <input
                type="text"
                required
                minLength={2}
                value={newAccName}
                onChange={(e) => setNewAccName(e.target.value)}
                placeholder="VD: Trần Minh Khôi"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Tên đăng nhập (không cần email)
              </label>
              <input
                type="text"
                required
                minLength={3}
                value={newAccEmail}
                onChange={(e) => setNewAccEmail(e.target.value)}
                placeholder="Ví dụ: tranminhkhoi"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Mật khẩu khởi tạo (≥ 6 ký tự)
              </label>
              <input
                type="password"
                required
                minLength={6}
                value={newAccPassword}
                onChange={(e) => setNewAccPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Quyền hệ thống
                </label>
                <select
                  value={newAccRole}
                  onChange={(e) => setNewAccRole(e.target.value as 'member' | 'leader')}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                >
                  <option value="member">MEMBER</option>
                  <option value="leader">LEADER</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Chức danh hiển thị
                </label>
                <input
                  type="text"
                  value={newAccTitle}
                  onChange={(e) => setNewAccTitle(e.target.value)}
                  placeholder={newAccRole === 'leader' ? 'Tổ trưởng Tổ 3' : 'Thành viên Tổ 3'}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={creatingAcc}
              className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-semibold transition-colors"
            >
              <Plus className="w-4 h-4" />
              <span>{creatingAcc ? 'Đang tạo...' : `Tạo tài khoản ${newAccRole.toUpperCase()}`}</span>
            </button>
          </form>

          {/* Accounts Table & Filters */}
          <div className="lg:col-span-8 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl w-fit">
                {(['all', 'member', 'leader', 'admin'] as const).map((r) => {
                  const active = accRoleFilter === r;
                  return (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setAccRoleFilter(r)}
                      className={`relative px-3 py-1.5 rounded-lg text-xs font-semibold uppercase transition-colors duration-200 ${
                        active
                          ? 'text-blue-600 dark:text-blue-400'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="admin-role-filter-pill"
                          transition={{ type: 'spring', stiffness: 320, damping: 30, mass: 0.8 }}
                          className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
                        />
                      )}
                      <span className="relative z-10">{r === 'all' ? 'Tất cả' : r}</span>
                    </button>
                  );
                })}
              </div>

              <div className="relative flex-1 sm:max-w-xs">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={accSearch}
                  onChange={(e) => setAccSearch(e.target.value)}
                  placeholder="Tìm theo tên, tên đăng nhập, role..."
                  className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white"
                />
              </div>
            </div>

            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Tài khoản</th>
                      <th className="px-4 py-3 font-semibold">Role</th>
                      <th className="px-4 py-3 font-semibold">Trạng thái</th>
                      <th className="px-4 py-3 font-semibold text-right">Quản lý</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {filteredAccounts.map((acc) => {
                      const isSelf = acc.id === user.id;
                      const isAdminAcc = acc.role === 'admin';
                      const accLabel = acc.username || acc.email;
                      return (
                        <tr key={acc.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                          <td className="px-4 py-3">
                            <div className="font-semibold text-slate-900 dark:text-white">
                              {acc.name}
                            </div>
                            <div className="text-slate-500 dark:text-slate-400">
                              {accLabel}
                              {acc.studentCode ? ` · ${acc.studentCode}` : ''}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <RoleBadge role={acc.role} />
                          </td>
                          <td className="px-4 py-3">
                            {acc.locked ? (
                              <span className="font-semibold text-rose-600 dark:text-rose-400">
                                Đang khóa
                              </span>
                            ) : (
                              <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                                Hoạt động
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                type="button"
                                onClick={() => openEditAccount(acc)}
                                className="p-1.5 rounded-lg text-slate-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/40"
                                title="Sửa thông tin & đổi role MEMBER/LEADER"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setResetTarget(acc);
                                  setAdminVerifyPassword('');
                                  setResetNewPassword('');
                                }}
                                className="p-1.5 rounded-lg text-slate-500 hover:text-violet-600 hover:bg-violet-50 dark:hover:bg-violet-950/40"
                                title="Đặt lại mật khẩu an toàn"
                              >
                                <KeyRound className="w-3.5 h-3.5" />
                              </button>

                              {!isSelf && !isAdminAcc && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setConfirmState({
                                        title: acc.locked
                                          ? 'Mở khóa tài khoản?'
                                          : 'Khóa tài khoản này?',
                                        description: acc.locked
                                          ? `Tài khoản ${acc.name} (${accLabel}) sẽ được phép đăng nhập trở lại.`
                                          : `Tài khoản ${acc.name} (${accLabel}) sẽ bị ngắt quyền truy cập ngay lập tức.`,
                                        confirmLabel: acc.locked ? 'Mở khóa' : 'Khóa tài khoản',
                                        tone: acc.locked ? 'primary' : 'danger',
                                        action: async () => {
                                          try {
                                            await apiPatch(`/api/admin/users/${acc.id}/lock`, {
                                              locked: !acc.locked,
                                            });
                                            await fetchAdminData();
                                            onToast(
                                              acc.locked
                                                ? `Đã mở khóa tài khoản ${acc.name}.`
                                                : `Đã khóa tài khoản ${acc.name}.`,
                                              'success'
                                            );
                                          } catch (err: any) {
                                            onToast(err?.message || 'Thao tác thất bại.', 'error');
                                          }
                                        },
                                      })
                                    }
                                    className={`p-1.5 rounded-lg ${
                                      acc.locked
                                        ? 'text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                        : 'text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/40'
                                    }`}
                                    title={acc.locked ? 'Mở khóa tài khoản' : 'Khóa tài khoản'}
                                  >
                                    {acc.locked ? (
                                      <Unlock className="w-3.5 h-3.5" />
                                    ) : (
                                      <Lock className="w-3.5 h-3.5" />
                                    )}
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      setConfirmState({
                                        title: `Xóa tài khoản ${acc.role.toUpperCase()}?`,
                                        description: `Tài khoản ${acc.name} (${accLabel}) sẽ bị xóa vĩnh viễn khỏi hệ thống.`,
                                        confirmLabel: 'Xóa tài khoản',
                                        tone: 'danger',
                                        action: async () => {
                                          try {
                                            await apiDelete(`/api/admin/users/${acc.id}`);
                                            await Promise.all([fetchAdminData(), onRefresh()]);
                                            onToast(`Đã xóa tài khoản ${acc.name}.`, 'success');
                                          } catch (err: any) {
                                            onToast(err?.message || 'Không thể xóa tài khoản.', 'error');
                                          }
                                        },
                                      })
                                    }
                                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                                    title="Xóa tài khoản"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
          </motion.div>
        )}

        {/* Tab 2: Announcements */}
        {tab === 'announcements' && (
          <motion.div
            key="admin-tab-announcements"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="grid grid-cols-1 lg:grid-cols-12 gap-6"
          >
          <form
            onSubmit={handleSaveAnn}
            className="lg:col-span-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4 h-fit"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                {editingAnn ? 'Chỉnh sửa thông báo' : 'Thêm thông báo mới'}
              </h2>
              <SaveStatusBadge
                status={annSaveStatus || annDraft.status}
                errorMessage={annSaveError || annDraft.errorMessage}
                restored={annDraft.restoredFromServer}
                onRetry={annDraft.retry}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Tiêu đề
              </label>
              <input
                type="text"
                required
                minLength={4}
                value={annTitle}
                onChange={(e) => setAnnTitle(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Phân loại
              </label>
              <select
                value={annCategory}
                onChange={(e) => setAnnCategory(e.target.value as AnnouncementCategory)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              >
                <option value="Học tập">Học tập</option>
                <option value="Hoạt động">Hoạt động</option>
                <option value="Lịch kiểm tra">Lịch kiểm tra</option>
                <option value="Khẩn cấp">Khẩn cấp</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Nội dung
              </label>
              <textarea
                rows={4}
                required
                minLength={10}
                value={annContent}
                onChange={(e) => setAnnContent(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              />
            </div>
            <label className="inline-flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={annPinned}
                onChange={(e) => setAnnPinned(e.target.checked)}
              />
              <span>Ghim lên đầu bảng tin</span>
            </label>
            <div className="flex items-center gap-2 pt-2">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
              >
                <Check className="w-4 h-4" />
                <span>{editingAnn ? 'Lưu cập nhật' : 'Thêm thông báo'}</span>
              </button>
              {editingAnn && (
                <button
                  type="button"
                  onClick={() => cancelEditAnn(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  <X className="w-4 h-4" />
                  <span>Hủy</span>
                </button>
              )}
            </div>
          </form>

          <div className="lg:col-span-7 space-y-3">
            {announcements.map((a) => (
              <div
                key={a.id}
                className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 flex items-start justify-between gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-semibold text-blue-600 dark:text-blue-400">
                      {a.category}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{a.authorName}</span>
                    <RoleBadge role={a.authorSystemRole} />
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-num">{formatViDate(a.createdAt)}</span>
                    {a.isPinned && (
                      <span className="text-violet-600 dark:text-violet-400 font-semibold">
                        · Đang ghim
                      </span>
                    )}
                  </div>
                  <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                    {a.title}
                  </h3>
                  <p className="text-sm text-slate-600 dark:text-slate-400 line-clamp-2">
                    {a.content}
                  </p>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleTogglePin(a)}
                    className={`p-2 rounded-lg transition-colors ${
                      a.isPinned
                        ? 'text-violet-600 bg-violet-50 dark:bg-violet-950/50'
                        : 'text-slate-400 hover:text-slate-700 dark:hover:text-white'
                    }`}
                    title={a.isPinned ? 'Bỏ ghim' : 'Ghim thông báo'}
                  >
                    <Pin className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => startEditAnn(a)}
                    className="p-2 rounded-lg text-slate-400 hover:text-blue-600 transition-colors"
                    title="Chỉnh sửa"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmState({
                        title: 'Xóa thông báo?',
                        description: `Bạn có chắc muốn xóa thông báo "${a.title}"?`,
                        confirmLabel: 'Xóa thông báo',
                        tone: 'danger',
                        action: async () => {
                          try {
                            await apiDelete(`/api/announcements/${a.id}`);
                            await Promise.all([onRefresh(), fetchAdminData()]);
                            onToast('Đã xóa thông báo.', 'success');
                          } catch (err: any) {
                            onToast(err?.message || 'Không thể xóa thông báo.', 'error');
                          }
                        },
                      })
                    }
                    className="p-2 rounded-lg text-slate-400 hover:text-rose-600 transition-colors"
                    title="Xóa thông báo"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
          </motion.div>
        )}

        {/* Tab 3: Moderation */}
        {tab === 'moderation' && (
          <motion.div
            key="admin-tab-moderation"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="space-y-4"
          >
          {adminPosts.map((p) => (
            <div
              key={p.id}
              className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-bold text-slate-900 dark:text-white">
                      {p.authorName}
                    </span>
                    <RoleBadge role={p.authorSystemRole} />
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-num">{formatViDate(p.createdAt)}</span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        p.status === 'approved'
                          ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                          : 'text-amber-600 dark:text-amber-400 font-semibold'
                      }
                    >
                      {p.status === 'approved' ? 'Đang hiển thị' : 'Đang bị ẩn'}
                    </span>
                  </div>
                  <p className="text-sm text-slate-700 dark:text-slate-300">{p.content}</p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleTogglePostStatus(p)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:border-blue-400"
                  >
                    {p.status === 'approved' ? (
                      <>
                        <EyeOff className="w-3.5 h-3.5" />
                        <span>Ẩn bài</span>
                      </>
                    ) : (
                      <>
                        <Eye className="w-3.5 h-3.5" />
                        <span>Hiện bài</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmState({
                        title: 'Xóa bài viết?',
                        description: `Bài viết của ${p.authorName} sẽ bị xóa vĩnh viễn.`,
                        confirmLabel: 'Xóa bài viết',
                        tone: 'danger',
                        action: async () => {
                          try {
                            await apiDelete(`/api/posts/${p.id}`);
                            await Promise.all([fetchAdminData(), onRefresh()]);
                            onToast('Đã xóa bài viết.', 'success');
                          } catch (err: any) {
                            onToast(err?.message || 'Không thể xóa bài viết.', 'error');
                          }
                        },
                      })
                    }
                    className="p-2 rounded-lg text-slate-400 hover:text-rose-600"
                    title="Xóa bài viết"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {p.comments.length > 0 && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    Bình luận ({p.comments.length}):
                  </p>
                  {p.comments.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between gap-3 text-xs bg-slate-50 dark:bg-slate-950 rounded-xl px-3.5 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-slate-700 dark:text-slate-300">
                        <strong className="text-slate-900 dark:text-white">
                          {c.authorName}
                        </strong>
                        <RoleBadge role={c.authorSystemRole} />
                        <span>{c.content}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setConfirmState({
                            title: 'Xóa bình luận?',
                            description: `Xóa bình luận của ${c.authorName}?`,
                            confirmLabel: 'Xóa bình luận',
                            tone: 'danger',
                            action: async () => {
                              try {
                                await apiDelete(`/api/posts/${p.id}/comments/${c.id}`);
                                await Promise.all([fetchAdminData(), onRefresh()]);
                                onToast('Đã xóa bình luận.', 'success');
                              } catch (err: any) {
                                onToast(err?.message || 'Không thể xóa bình luận.', 'error');
                              }
                            },
                          })
                        }
                        className="text-rose-600 hover:underline shrink-0 font-medium"
                      >
                        Xóa
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          </motion.div>
        )}

        {/* Tab 4: Members & Documents */}
        {tab === 'members' && (
          <motion.div
            key="admin-tab-members"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="space-y-8"
          >
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <form
              onSubmit={handleAddMember}
              className="lg:col-span-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4 h-fit"
            >
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                Thêm hồ sơ thành viên
              </h2>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Họ và tên
                </label>
                <input
                  type="text"
                  required
                  value={memberName}
                  onChange={(e) => setMemberName(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Chức danh
                </label>
                <input
                  type="text"
                  value={memberRole}
                  onChange={(e) => setMemberRole(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Môn thế mạnh (ngăn cách bằng dấu phẩy)
                </label>
                <input
                  type="text"
                  value={memberSubjects}
                  onChange={(e) => setMemberSubjects(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Giới thiệu ngắn
                </label>
                <textarea
                  rows={3}
                  value={memberBio}
                  onChange={(e) => setMemberBio(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
              >
                <Plus className="w-4 h-4" />
                <span>Thêm thành viên</span>
              </button>
            </form>

            <div className="lg:col-span-8 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="px-5 py-3.5 font-semibold">Mã HS</th>
                      <th className="px-5 py-3.5 font-semibold">Họ và tên</th>
                      <th className="px-5 py-3.5 font-semibold">Role</th>
                      <th className="px-5 py-3.5 font-semibold">Chức danh</th>
                      <th className="px-5 py-3.5 font-semibold text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {members.map((m) => (
                      <tr key={m.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-5 py-3.5 font-mono-num text-xs text-slate-500">
                          {m.studentCode}
                        </td>
                        <td className="px-5 py-3.5 font-semibold text-slate-900 dark:text-white">
                          {m.name}
                        </td>
                        <td className="px-5 py-3.5">
                          <RoleBadge role={m.systemRole} />
                        </td>
                        <td className="px-5 py-3.5 text-slate-600 dark:text-slate-300 text-xs">
                          {m.role}
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmState({
                                title: 'Xóa hồ sơ thành viên?',
                                description: `Xóa hồ sơ của ${m.name} khỏi danh sách lớp?`,
                                confirmLabel: 'Xóa hồ sơ',
                                tone: 'danger',
                                action: async () => {
                                  try {
                                    await apiDelete(`/api/members/${m.id}`);
                                    await Promise.all([onRefresh(), fetchAdminData()]);
                                    onToast('Đã xóa thành viên khỏi danh sách.', 'success');
                                  } catch (err: any) {
                                    onToast(err?.message || 'Không thể xóa thành viên.', 'error');
                                  }
                                },
                              })
                            }
                            className="text-xs font-semibold text-rose-600 hover:underline"
                          >
                            Xóa
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Documents Management Table */}
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4">
            <div className="flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-violet-600 dark:text-violet-400" />
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                Quản lý tài liệu học tập ({documents.length})
              </h2>
            </div>
            {documents.length === 0 ? (
              <p className="text-sm text-slate-500">Chưa có tài liệu nào được chia sẻ.</p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {documents.map((d) => (
                  <div key={d.id} className="py-3 flex items-center justify-between gap-4 text-xs">
                    <div>
                      <p className="font-semibold text-sm text-slate-900 dark:text-white">
                        {d.title}
                      </p>
                      <p className="text-slate-500 dark:text-slate-400">
                        {d.subject} · {d.format} · {d.authorName} · {d.downloads} lượt tải
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setConfirmState({
                          title: 'Xóa tài liệu?',
                          description: `Tài liệu "${d.title}" sẽ bị xóa khỏi kho học tập.`,
                          confirmLabel: 'Xóa tài liệu',
                          tone: 'danger',
                          action: async () => {
                            try {
                              await apiDelete(`/api/documents/${d.id}`);
                              await Promise.all([onRefresh(), fetchAdminData()]);
                              onToast('Đã xóa tài liệu.', 'success');
                            } catch (err: any) {
                              onToast(err?.message || 'Không thể xóa tài liệu.', 'error');
                            }
                          },
                        })
                      }
                      className="text-rose-600 font-semibold hover:underline shrink-0"
                    >
                      Xóa
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          </motion.div>
        )}

        {/* Tab 5: Republish Sync & Backup Governance */}
        {tab === 'sync' && (
          <motion.div
            key="admin-tab-sync"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="space-y-6"
          >
            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-5">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                      Quản lý Đồng bộ Republish & Bảo toàn dữ liệu
                    </h2>
                    {(() => {
                      const effectiveStatus: RepublishSyncStatus =
                        syncActionStatus || syncOverview?.status || 'completed';
                      const meta = SYNC_STATUS_META[effectiveStatus];
                      return (
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold ${meta.badgeClass}`}
                        >
                          {effectiveStatus === 'completed' || effectiveStatus === 'backup_verified' ? (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          ) : effectiveStatus === 'failed' ? (
                            <AlertTriangle className="w-3.5 h-3.5" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          )}
                          <span>{meta.label}</span>
                        </span>
                      );
                    })()}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Theo dõi phiên bản phát hành, kiểm tra toàn vẹn Database/Storage, tự động phát hiện bảng/bucket mới và lịch sử đồng bộ (không chứa khóa bí mật hay nội dung tin nhắn).
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={syncLoading}
                    onClick={handleRefreshSyncStatus}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncLoading ? 'animate-spin' : ''}`} />
                    <span>Kiểm tra lại</span>
                  </button>
                  <button
                    type="button"
                    disabled={syncLoading}
                    onClick={handleRunBackupAndSync}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-50"
                  >
                    <HardDrive className="w-3.5 h-3.5" />
                    <span>{syncLoading ? 'Đang xử lý...' : 'Sao lưu & Xác minh ngay'}</span>
                  </button>
                </div>
              </div>

              {/* 8 Key Sync Metrics */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Phiên bản hiện tại
                  </p>
                  <p className="font-mono text-sm font-bold text-slate-900 dark:text-white mt-1 truncate">
                    {syncOverview?.currentVersion || 'Đang tải...'}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Phiên bản mới phát hành
                  </p>
                  <p className="font-mono text-sm font-bold text-blue-600 dark:text-blue-400 mt-1 truncate">
                    {syncOverview?.targetVersion || 'Đang tải...'}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Lần backup gần nhất
                  </p>
                  <p className="font-mono-num text-xs font-semibold text-slate-900 dark:text-white mt-1">
                    {syncOverview?.lastBackupAt
                      ? formatViDateTime(syncOverview.lastBackupAt)
                      : 'Chưa chạy backup thủ công'}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Kiểm tra tính toàn vẹn
                  </p>
                  <p className="text-sm font-bold text-emerald-600 dark:text-emerald-400 mt-1">
                    {syncOverview?.integrityStatus === 'verified'
                      ? 'Đã xác minh (SHA-256)'
                      : syncOverview?.integrityStatus || 'Chờ xác minh'}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Trạng thái Database
                  </p>
                  <p className="font-mono text-xs font-semibold text-slate-900 dark:text-white mt-1">
                    {syncOverview?.dbStatus || '—'}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Trạng thái Storage
                  </p>
                  <p className="font-mono text-xs font-semibold text-slate-900 dark:text-white mt-1">
                    {syncOverview?.storageStatus || '—'}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Số bảng đã sao lưu / kiểm kê
                  </p>
                  <p className="font-mono-num text-sm font-bold text-slate-900 dark:text-white mt-1">
                    {syncOverview?.tablesBackedUp ?? 0} bảng ({syncOverview?.totalRowsBackedUp ?? 0} dòng)
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-4">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Số lượng tệp Storage
                  </p>
                  <p className="font-mono-num text-sm font-bold text-slate-900 dark:text-white mt-1">
                    {syncOverview?.filesBackedUp ?? 0} tệp ({formatSyncBytes(syncOverview?.totalFileBytes ?? 0)})
                  </p>
                </div>
              </div>

              {syncOverview &&
                (syncOverview.undiscoveredTables.length > 0 ||
                  syncOverview.undiscoveredBuckets.length > 0) && (
                  <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-4 text-xs text-amber-800 dark:text-amber-300 space-y-1">
                    <p className="font-bold flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4" />
                      <span>Phát hiện dữ liệu mới chưa khai báo policy chính thức</span>
                    </p>
                    {syncOverview.undiscoveredTables.length > 0 && (
                      <p>Bảng mới tự động phát hiện: {syncOverview.undiscoveredTables.join(', ')}</p>
                    )}
                    {syncOverview.undiscoveredBuckets.length > 0 && (
                      <p>Bucket mới tự động phát hiện: {syncOverview.undiscoveredBuckets.join(', ')}</p>
                    )}
                  </div>
                )}
            </div>

            {/* Discovered Schema & Buckets Catalog */}
            {syncOverview && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-3">
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <Database className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>Danh mục bảng dữ liệu đã kiểm kê ({syncOverview.discoveredTables.length})</span>
                  </h3>
                  <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-72 overflow-y-auto">
                    {syncOverview.discoveredTables.map((tbl) => (
                      <div key={tbl.name} className="py-2 flex items-center justify-between gap-3 text-xs">
                        <div>
                          <span className="font-mono font-semibold text-slate-900 dark:text-white">
                            {tbl.name}
                          </span>
                          <span className="ml-2 text-slate-500 dark:text-slate-400">{tbl.category}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono-num text-slate-600 dark:text-slate-300">
                            {tbl.rowCount} dòng
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-md text-[10px] font-semibold ${
                              tbl.hasBackupPolicy
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                : 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                            }`}
                          >
                            {tbl.hasBackupPolicy ? 'Chuẩn hóa' : 'Tự động phát hiện'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-3">
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <HardDrive className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    <span>Kho lưu trữ tệp Storage ({syncOverview.discoveredBuckets.length})</span>
                  </h3>
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {syncOverview.discoveredBuckets.map((b) => (
                      <div key={b.name} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                        <div>
                          <p className="font-mono font-semibold text-slate-900 dark:text-white">{b.name}</p>
                          <p className="text-slate-500 dark:text-slate-400">
                            {b.isPublic ? 'Public bucket' : 'Private bucket'} ·{' '}
                            {b.hasBackupPolicy ? 'Đã có policy sao lưu' : 'Bucket mới tự động phát hiện'}
                          </p>
                        </div>
                        <div className="text-right font-mono-num text-slate-700 dark:text-slate-300">
                          <p>{b.fileCount} tệp</p>
                          <p className="text-[11px] text-slate-500">{formatSyncBytes(b.totalBytes)}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Republish History & Sync Errors */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-3">
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <History className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Lịch sử các lần Republish</span>
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-72 overflow-y-auto">
                  {!syncOverview || syncOverview.republishHistory.length === 0 ? (
                    <p className="py-6 text-center text-xs text-slate-500">
                      Chưa có lịch sử lần Republish nào được ghi nhận.
                    </p>
                  ) : (
                    syncOverview.republishHistory.map((run) => {
                      const meta = SYNC_STATUS_META[run.status] || SYNC_STATUS_META.completed;
                      return (
                        <div key={run.id} className="py-2.5 space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-slate-900 dark:text-white">
                              {run.previousVersion ? `${run.previousVersion} → ` : ''}
                              {run.targetVersion}
                            </span>
                            <span className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold ${meta.badgeClass}`}>
                              {meta.label}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {run.tablesBackedUp} bảng ({run.totalRows} dòng) · {run.filesBackedUp} tệp ·{' '}
                            {formatViDateTime(run.completedAt || run.startedAt)}
                          </p>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-3">
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                  <span>Lịch sử lỗi đồng bộ</span>
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-72 overflow-y-auto">
                  {!syncOverview || syncOverview.syncErrors.length === 0 ? (
                    <p className="py-6 text-center text-xs text-emerald-600 dark:text-emerald-400">
                      Không có lỗi đồng bộ nào được ghi nhận.
                    </p>
                  ) : (
                    syncOverview.syncErrors.map((err) => (
                      <div key={err.id} className="py-2.5 space-y-1 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-rose-600 dark:text-rose-400">
                            {err.stage}
                          </span>
                          <span className="font-mono-num text-[11px] text-slate-400">
                            {formatViDateTime(err.occurredAt)}
                          </span>
                        </div>
                        <p className="text-slate-600 dark:text-slate-300">{err.message}</p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </motion.div>
        )}

        {/* Tab 6: Audit Logs */}
        {tab === 'audit' && (
          <motion.div
            key="admin-tab-audit"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="space-y-4"
          >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                Nhật ký hoạt động quản trị & kiểm duyệt
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Ghi nhận đầy đủ mọi thao tác phân quyền, khóa tài khoản, đặt lại mật khẩu và kiểm duyệt
              </p>
            </div>
            <div className="relative w-full sm:w-72">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={auditFilter}
                onChange={(e) => setAuditFilter(e.target.value)}
                placeholder="Lọc nhật ký theo hành động, người..."
                className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
            {filteredLogs.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                Chưa có bản ghi nhật ký phù hợp.
              </div>
            ) : (
              filteredLogs.map((log) => (
                <div key={log.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-slate-900 dark:text-white">
                        {log.action}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-medium text-slate-700 dark:text-slate-300">
                        {log.actorName}
                      </span>
                      <RoleBadge role={log.actorRole} />
                    </div>
                    <p className="text-slate-600 dark:text-slate-400">{log.details}</p>
                  </div>
                  <span className="font-mono-num text-slate-400 shrink-0">
                    {formatViDateTime(log.createdAt)}
                  </span>
                </div>
              ))
            )}
          </div>
          </motion.div>
        )}

        {/* Tab 6: Setup & API Guide */}
        {tab === 'guide' && (
          <motion.div
            key="admin-tab-guide"
            initial={{ opacity: 0, y: 6 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
            }}
            exit={{
              opacity: 0,
              y: -4,
              transition: { duration: 0.13, ease: [0.4, 0, 1, 1] },
            }}
            className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 sm:p-8 space-y-6"
          >
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Kiến trúc bảo mật phân quyền 3 tầng, Supabase & T3 AI Assistant
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
            <div className="space-y-2">
              <h3 className="font-bold text-slate-900 dark:text-white">
                1. Phân quyền RBAC 3 cấp độ (MEMBER · LEADER · ADMIN)
              </h3>
              <p>
                Mọi yêu cầu tới <code className="font-mono text-xs">/api/*</code> đều xác thực phiên
                Supabase Auth JWT và đối chiếu trực tiếp bảng{' '}
                <code className="font-mono text-xs">profiles</code> cùng chính sách PostgreSQL RLS.
              </p>
              <p>
                Đăng ký công khai luôn cố định vai trò <code className="font-mono text-xs">member</code>.
                Chỉ Admin mới có thể tạo hoặc chuyển đổi vai trò giữa{' '}
                <code className="font-mono text-xs">member</code> và{' '}
                <code className="font-mono text-xs">leader</code>, và không thể xóa hoặc hạ quyền Admin cuối cùng.
              </p>
            </div>
            <div className="space-y-2">
              <h3 className="font-bold text-slate-900 dark:text-white">
                2. Supabase Realtime, RLS & T3 AI Assistant
              </h3>
              <p>
                Tệp <code className="font-mono text-xs">supabase_schema.sql</code> tạo sẵn bảng{' '}
                <code className="font-mono text-xs">profiles</code> (1-1 với{' '}
                <code className="font-mono text-xs">auth.users</code>),{' '}
                <code className="font-mono text-xs">announcements</code>,{' '}
                <code className="font-mono text-xs">posts</code>,{' '}
                <code className="font-mono text-xs">post_comments</code>,{' '}
                <code className="font-mono text-xs">direct_messages</code> (hỗ trợ{' '}
                <code className="font-mono text-xs">seen_at</code>),{' '}
                <code className="font-mono text-xs">documents</code>,{' '}
                <code className="font-mono text-xs">gallery</code> và{' '}
                <code className="font-mono text-xs">audit_logs</code> kèm RLS.
              </p>
              <p>
                Trợ lý T3 AI chạy qua <code className="font-mono text-xs">@google/genai</code> với{' '}
                <code className="font-mono text-xs">GEMINI_API_KEY</code> cấu hình trong Secrets.
              </p>
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                  <Database className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>Đồng bộ dữ liệu cục bộ lên Supabase</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {adminStatus?.supabaseConfigured
                    ? 'Kết nối Supabase đang hoạt động. Bạn có thể chuyển dữ liệu hiện có từ data/store.json lên Supabase mà không ghi đè mất dữ liệu.'
                    : 'Chưa phát hiện SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY trong môi trường máy chủ. Hãy thêm vào Secrets và chạy supabase_schema.sql trước.'}
                </p>
              </div>
              <button
                type="button"
                disabled={!adminStatus?.supabaseConfigured || migrating}
                onClick={handleMigrateToSupabase}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold shrink-0 transition-colors"
              >
                <RefreshCw className={`w-4 h-4 ${migrating ? 'animate-spin' : ''}`} />
                <span>
                  {migrating ? 'Đang chuyển dữ liệu...' : 'Chuyển dữ liệu cục bộ lên Supabase'}
                </span>
              </button>
            </div>
            {migrationSummary && (
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3 text-xs text-emerald-700 dark:text-emerald-300">
                {migrationSummary}
              </div>
            )}
          </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Edit Account Modal */}
      <AnimatePresence>
        {editingAcc && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            onClick={() => !savingAcc && setEditingAcc(null)}
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleSaveAccount}
              className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
            >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Chỉnh sửa tài khoản
              </h3>
              <button
                type="button"
                onClick={() => setEditingAcc(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Họ và tên
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  value={editAccName}
                  onChange={(e) => setEditAccName(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Tên đăng nhập (không cần email)
                </label>
                <input
                  type="text"
                  required
                  minLength={3}
                  value={editAccEmail}
                  onChange={(e) => setEditAccEmail(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Chức danh trong Tổ 3
                </label>
                <input
                  type="text"
                  value={editAccTitle}
                  onChange={(e) => setEditAccTitle(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              {editingAcc.role !== 'admin' && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Chuyển đổi phân quyền (MEMBER ↔ LEADER)
                  </label>
                  <select
                    value={editAccRole}
                    onChange={(e) => setEditAccRole(e.target.value as UserRole)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                  >
                    <option value="member">MEMBER – Thành viên</option>
                    <option value="leader">LEADER – Tổ trưởng</option>
                  </select>
                </div>
              )}
            </div>
            <div className="px-6 py-4 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div>
                {accSaveStatus && (
                  <SaveStatusBadge status={accSaveStatus} errorMessage={accSaveError} />
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingAcc(null)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={savingAcc}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
                >
                  {savingAcc ? 'Đang lưu...' : 'Lưu thay đổi'}
                </button>
              </div>
            </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Secure Password Reset Modal */}
      <AnimatePresence>
        {resetTarget && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            onClick={() => !resettingPw && setResetTarget(null)}
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleResetPassword}
              className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
            >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Đặt lại mật khẩu an toàn
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Tài khoản: {resetTarget.name} ({resetTarget.username || resetTarget.email})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Nhập mật khẩu Admin hiện tại để xác thực
                </label>
                <input
                  type="password"
                  required
                  value={adminVerifyPassword}
                  onChange={(e) => setAdminVerifyPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Mật khẩu mới cho {resetTarget.name} (≥ 6 ký tự)
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={resetNewPassword}
                  onChange={(e) => setResetNewPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div className="px-6 py-4 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={resettingPw}
                className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold"
              >
                {resettingPw ? 'Đang đặt lại...' : 'Xác nhận đặt lại mật khẩu'}
              </button>
            </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bootstrap 2 RBAC Test Accounts Modal */}
      <AnimatePresence>
        {showBootstrapModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            onClick={() => !bootstrapping && setShowBootstrapModal(false)}
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleBootstrapTestAccounts}
              className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
            >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Khởi tạo tài khoản thử nghiệm RBAC
              </h3>
              <button
                type="button"
                onClick={() => setShowBootstrapModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Hệ thống sẽ tạo hoặc đồng bộ 2 tài khoản kiểm thử phân quyền với mật khẩu tạm do bạn tự đặt:
              </p>
              <div className="rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-3 space-y-1.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-mono">member.test@to3-8c.edu.vn</span>
                  <RoleBadge role="member" />
                </div>
                <div className="flex items-center justify-between">
                  <span className="font-mono">leader.test@to3-8c.edu.vn</span>
                  <RoleBadge role="leader" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Mật khẩu tạm áp dụng cho 2 tài khoản (≥ 6 ký tự)
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={testTempPassword}
                  onChange={(e) => setTestTempPassword(e.target.value)}
                  placeholder="Nhập mật khẩu tạm do bạn chọn..."
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div className="px-6 py-4 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowBootstrapModal(false)}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={bootstrapping}
                className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold"
              >
                {bootstrapping ? 'Đang khởi tạo...' : 'Tạo 2 tài khoản thử nghiệm'}
              </button>
            </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmModal
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        description={confirmState?.description || ''}
        confirmLabel={confirmState?.confirmLabel || 'Xác nhận'}
        tone={confirmState?.tone || 'danger'}
        loading={confirmLoading}
        onConfirm={runConfirmed}
        onCancel={() => setConfirmState(null)}
      />
    </div>
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  Bell,
  MessageSquare,
  Pin,
  Edit3,
  Trash2,
  Eye,
  EyeOff,
  Check,
  X,
  ShieldAlert,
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
  isConflictHttpError,
  isNetworkFailure,
} from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import type {
  Announcement,
  AnnouncementCategory,
  AuthUser,
  Post,
  PublicStats,
  SaveStatus,
} from '../types';

interface LeaderPageProps {
  user: AuthUser | null;
  stats: PublicStats;
  announcements: Announcement[];
  posts: Post[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

type LeaderTab = 'announcements' | 'moderation';

export function LeaderPage({
  user,
  stats,
  announcements,
  posts,
  onRefresh,
  onToast,
}: LeaderPageProps) {
  const [tab, setTab] = useState<LeaderTab>('announcements');
  const [leaderPosts, setLeaderPosts] = useState<Post[]>(posts);

  // Announcement form state
  const [editingAnn, setEditingAnn] = useState<Announcement | null>(null);
  const [annTitle, setAnnTitle] = useState('');
  const [annContent, setAnnContent] = useState('');
  const [annCategory, setAnnCategory] = useState<AnnouncementCategory>('Học tập');
  const [annPinned, setAnnPinned] = useState(true);
  const [savingAnn, setSavingAnn] = useState(false);
  const [annSubmitStatus, setAnnSubmitStatus] = useState<SaveStatus | null>(null);
  const [annSubmitError, setAnnSubmitError] = useState<string | null>(null);
  const annRequestIdRef = useRef<string>(generateClientRequestId());

  // Confirmation modal state
  const [confirmAction, setConfirmAction] = useState<{
    kind: 'announcement' | 'post' | 'comment';
    id: string;
    commentId?: string;
    label: string;
  } | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const hasAccess = user?.role === 'leader' || user?.role === 'admin';

  const annDraftPayload = useMemo(
    () => ({ title: annTitle, content: annContent, category: annCategory, isPinned: annPinned }),
    [annTitle, annContent, annCategory, annPinned]
  );

  const annDraft = useServerDraft({
    enabled: Boolean(hasAccess && tab === 'announcements'),
    draftKey: editingAnn
      ? `leader-ann-edit-${editingAnn.id}`
      : `leader-ann-create-${user?.id || 'leader'}`,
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
    if (hasAccess) {
      apiGet<Post[]>('/api/posts?includeHidden=true')
        .then(setLeaderPosts)
        .catch(() => setLeaderPosts(posts));
    }
  }, [hasAccess, posts]);

  if (!hasAccess) {
    return (
      <div className="py-16 max-w-lg mx-auto">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 text-center space-y-3">
          <ShieldAlert className="w-10 h-10 text-violet-600 dark:text-violet-400 mx-auto" />
          <h1 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Khu vực dành riêng cho Tổ trưởng [LEADER]
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Bạn cần tài khoản Tổ trưởng hoặc Quản trị viên để truy cập trang quản lý thông báo
            và kiểm duyệt nội dung giao lưu Tổ 3.
          </p>
        </div>
      </div>
    );
  }

  const isOwnAnnouncement = (a: Announcement) =>
    user!.role === 'admin' || a.authorId === user!.id || a.authorId === user!.memberId;

  const startEditAnn = (a: Announcement) => {
    if (!isOwnAnnouncement(a)) {
      onToast('Tổ trưởng chỉ có thể chỉnh sửa thông báo do chính mình tạo.', 'error');
      return;
    }
    setEditingAnn(a);
    setAnnTitle(a.title);
    setAnnContent(a.content);
    setAnnCategory(a.category);
    setAnnPinned(a.isPinned);
    setAnnSubmitStatus(null);
    setAnnSubmitError(null);
  };

  const resetAnnForm = (clearDraft = false) => {
    if (clearDraft) {
      void annDraft.clearDraft();
    }
    setEditingAnn(null);
    setAnnTitle('');
    setAnnContent('');
    setAnnCategory('Học tập');
    setAnnPinned(true);
    setAnnSubmitStatus(null);
    setAnnSubmitError(null);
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
            isImportant: annPinned || annCategory === 'Khẩn cấp',
            clientRequestId: annRequestIdRef.current,
          },
        });
      }
      await annDraft.clearDraft();
      resetAnnForm(false);
      onToast(
        'Mất kết nối Internet. Thông báo đã lưu vào hàng đợi và sẽ tự đồng bộ khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueOffline();
      return;
    }

    setSavingAnn(true);
    setAnnSubmitStatus('saving');
    setAnnSubmitError(null);
    try {
      if (editingAnn) {
        await apiPatch(`/api/announcements/${editingAnn.id}`, {
          title: annTitle,
          content: annContent,
          category: annCategory,
          isPinned: annPinned,
          expectedUpdatedAt: editingAnn.updatedAt || editingAnn.createdAt,
        });
        onToast('Đã cập nhật thông báo Tổ 3!', 'success');
      } else {
        await apiPost('/api/announcements', {
          title: annTitle,
          content: annContent,
          category: annCategory,
          isPinned: annPinned,
          isImportant: annPinned || annCategory === 'Khẩn cấp',
          clientRequestId: annRequestIdRef.current,
        });
        onToast('Đã gửi thông báo quan trọng đến toàn bộ thành viên Tổ 3!', 'success');
      }
      await annDraft.clearDraft();
      resetAnnForm(false);
      await onRefresh();
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else if (isConflictHttpError(err)) {
        setAnnSubmitStatus('error');
        setAnnSubmitError(err?.message || 'Dữ liệu đã thay đổi ở phiên khác.');
        onToast(
          err?.message || 'Thông báo đã được chỉnh sửa ở thiết bị khác — Đang tải lại bản mới nhất.',
          'error'
        );
        await onRefresh();
      } else {
        setAnnSubmitStatus('error');
        setAnnSubmitError(err?.message || 'Không thể lưu – vui lòng thử lại.');
        onToast(err?.message || 'Không thể lưu thông báo.', 'error');
      }
    } finally {
      setSavingAnn(false);
    }
  };

  const handleTogglePin = async (a: Announcement) => {
    if (!isOwnAnnouncement(a)) {
      onToast('Bạn chỉ có thể ghim hoặc bỏ ghim thông báo do mình tạo.', 'error');
      return;
    }
    try {
      await apiPatch(`/api/announcements/${a.id}`, { isPinned: !a.isPinned });
      await onRefresh();
      onToast(a.isPinned ? 'Đã bỏ ghim thông báo.' : 'Đã ghim thông báo lên đầu Trang chủ!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể cập nhật trạng thái ghim.', 'error');
    }
  };

  const handleTogglePostStatus = async (p: Post) => {
    if (user!.role === 'leader' && p.authorSystemRole === 'admin') {
      onToast('Tổ trưởng không thể ẩn bài viết của Quản trị viên.', 'error');
      return;
    }
    try {
      const nextStatus = p.status === 'approved' ? 'hidden' : 'approved';
      await apiPatch(`/api/posts/${p.id}/status`, { status: nextStatus });
      const updated = await apiGet<Post[]>('/api/posts?includeHidden=true');
      setLeaderPosts(updated);
      await onRefresh();
      onToast(
        nextStatus === 'hidden' ? 'Đã ẩn bài viết vi phạm nội quy.' : 'Đã cho hiển thị lại bài viết.',
        'success'
      );
    } catch (err: any) {
      onToast(err?.message || 'Không thể thay đổi trạng thái bài viết.', 'error');
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmAction) return;
    setConfirmLoading(true);
    try {
      if (confirmAction.kind === 'announcement') {
        await apiDelete(`/api/announcements/${confirmAction.id}`);
        onToast('Đã xóa thông báo.', 'success');
      } else if (confirmAction.kind === 'post') {
        await apiDelete(`/api/posts/${confirmAction.id}`);
        const updated = await apiGet<Post[]>('/api/posts?includeHidden=true');
        setLeaderPosts(updated);
        onToast('Đã xóa bài viết vi phạm nội quy.', 'success');
      } else if (confirmAction.kind === 'comment' && confirmAction.commentId) {
        await apiDelete(`/api/posts/${confirmAction.id}/comments/${confirmAction.commentId}`);
        const updated = await apiGet<Post[]>('/api/posts?includeHidden=true');
        setLeaderPosts(updated);
        onToast('Đã xóa bình luận không phù hợp.', 'success');
      }
      setConfirmAction(null);
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || 'Thao tác thất bại.', 'error');
    } finally {
      setConfirmLoading(false);
    }
  };

  return (
    <div className="space-y-8 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <Award className="w-4 h-4 text-violet-600 dark:text-violet-400" />
            <span className="text-xs font-semibold text-violet-600 dark:text-violet-400">
              Cổng điều hành Tổ trưởng Tổ 3 · Lớp 8C
            </span>
            <RoleBadge role={user!.role} />
          </div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Quản lý Tổ 3 & Kiểm duyệt nội dung
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Phát hành thông báo quan trọng, ghim lịch kiểm tra và giữ gìn môi trường giao lưu lành mạnh
          </p>
        </div>
      </div>

      {/* Quick Leader Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Thông báo toàn tổ</p>
          <p className="font-mono-num text-2xl font-bold text-slate-900 dark:text-white mt-1">
            {stats.totalAnnouncements}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Đang ghim trang chủ</p>
          <p className="font-mono-num text-2xl font-bold text-violet-600 dark:text-violet-400 mt-1">
            {stats.pinnedAnnouncements}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Bài giao lưu cần theo dõi</p>
          <p className="font-mono-num text-2xl font-bold text-slate-900 dark:text-white mt-1">
            {leaderPosts.length}
          </p>
        </div>
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5">
          <p className="text-xs text-slate-500 dark:text-slate-400">Phạm vi quyền hạn</p>
          <p className="text-sm font-bold text-slate-900 dark:text-white mt-2">
            Thông báo & Kiểm duyệt
          </p>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl w-fit">
        <button
          type="button"
          onClick={() => setTab('announcements')}
          className={`relative inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'announcements'
              ? 'text-violet-600 dark:text-violet-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'announcements' && (
            <motion.span
              layoutId="leader-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <Bell className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Quản lý thông báo Tổ</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('moderation')}
          className={`relative inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap ${
            tab === 'moderation'
              ? 'text-violet-600 dark:text-violet-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          {tab === 'moderation' && (
            <motion.span
              layoutId="leader-tab-pill"
              transition={{ type: 'spring', stiffness: 300, damping: 30, mass: 0.85 }}
              className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
            />
          )}
          <MessageSquare className="w-3.5 h-3.5 relative z-10" />
          <span className="relative z-10">Kiểm duyệt bài viết & bình luận</span>
        </button>
      </div>

      <AnimatePresence mode="wait">
        {/* Tab 1: Leader Announcements */}
        {tab === 'announcements' && (
          <motion.div
            key="leader-tab-announcements"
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
                {editingAnn ? 'Sửa thông báo của bạn' : 'Gửi thông báo mới tới toàn Tổ 3'}
              </h2>
              <SaveStatusBadge
                status={annSubmitStatus || annDraft.status}
                errorMessage={annSubmitError || annDraft.errorMessage}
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
                placeholder="VD: Lịch kiểm tra 15 phút Toán & phân công trực nhật"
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
                Nội dung thông báo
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
            <label className="inline-flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={annPinned}
                onChange={(e) => setAnnPinned(e.target.checked)}
              />
              <span>Đánh dấu quan trọng & ghim lên đầu Trang chủ</span>
            </label>
            <div className="flex items-center gap-2 pt-2">
              <button
                type="submit"
                disabled={savingAnn}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 disabled:opacity-60 text-white text-xs font-semibold"
              >
                <Check className="w-4 h-4" />
                <span>{savingAnn ? 'Đang gửi...' : editingAnn ? 'Lưu chỉnh sửa' : 'Gửi thông báo'}</span>
              </button>
              {editingAnn && (
                <button
                  type="button"
                  onClick={() => resetAnnForm(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  <X className="w-4 h-4" />
                  <span>Hủy</span>
                </button>
              )}
            </div>
          </form>

          <div className="lg:col-span-7 space-y-3">
            {announcements.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-10 text-center text-sm text-slate-500">
                Chưa có thông báo nào. Tổ trưởng có thể soạn thông báo mới ở cột bên trái.
              </div>
            ) : (
              announcements.map((a) => {
                const own = isOwnAnnouncement(a);
                return (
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

                    {own ? (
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
                            setConfirmAction({
                              kind: 'announcement',
                              id: a.id,
                              label: `thông báo "${a.title}"`,
                            })
                          }
                          className="p-2 rounded-lg text-slate-400 hover:text-rose-600 transition-colors"
                          title="Xóa thông báo"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ) : (
                      <span className="text-[11px] text-slate-400 shrink-0">Của Admin</span>
                    )}
                  </div>
                );
              })
            )}
          </div>
          </motion.div>
        )}

        {/* Tab 2: Content Moderation */}
        {tab === 'moderation' && (
          <motion.div
            key="leader-tab-moderation"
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
          {leaderPosts.length === 0 ? (
            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-10 text-center text-sm text-slate-500">
              Chưa có bài viết giao lưu nào cần kiểm duyệt.
            </div>
          ) : (
            leaderPosts.map((p) => {
              const lockedFromLeader = user!.role === 'leader' && p.authorSystemRole === 'admin';
              return (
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

                    {!lockedFromLeader && (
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
                            setConfirmAction({
                              kind: 'post',
                              id: p.id,
                              label: `bài viết của ${p.authorName}`,
                            })
                          }
                          className="p-2 rounded-lg text-slate-400 hover:text-rose-600"
                          title="Xóa bài viết vi phạm"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>

                  {p.comments.length > 0 && (
                    <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                      <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                        Bình luận ({p.comments.length}):
                      </p>
                      {p.comments.map((c) => {
                        const canModComment = !(
                          user!.role === 'leader' && c.authorSystemRole === 'admin'
                        );
                        return (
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
                            {canModComment && (
                              <button
                                type="button"
                                onClick={() =>
                                  setConfirmAction({
                                    kind: 'comment',
                                    id: p.id,
                                    commentId: c.id,
                                    label: `bình luận của ${c.authorName}`,
                                  })
                                }
                                className="text-rose-600 hover:underline shrink-0 font-medium"
                              >
                                Xóa
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmModal
        open={Boolean(confirmAction)}
        title="Xác nhận kiểm duyệt & xóa?"
        description={
          confirmAction
            ? `Bạn có chắc muốn xóa ${confirmAction.label}? Hành động này sẽ được ghi nhận vào nhật ký kiểm duyệt.`
            : ''
        }
        confirmLabel="Xác nhận xóa"
        loading={confirmLoading}
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
}

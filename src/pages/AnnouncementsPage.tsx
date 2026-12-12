import React, { useState, useMemo, useRef } from 'react';
import {
  Search,
  Pin,
  Plus,
  Bot,
  AlertTriangle,
  Loader2,
  X,
  Check,
  Edit3,
  Trash2,
  Lock,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { RoleBadge } from '../components/BrandMark';
import { ConfirmModal } from '../components/ConfirmModal';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { generateClientRequestId, useServerDraft } from '../hooks/useAutoSave';
import {
  apiDelete,
  apiPatch,
  apiPost,
  formatViDateTime,
  isConflictHttpError,
  isNetworkFailure,
} from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import type { Announcement, AnnouncementCategory, AuthUser, SaveStatus } from '../types';

interface AnnouncementsPageProps {
  user: AuthUser | null;
  announcements: Announcement[];
  onRefresh: () => Promise<void>;
  onRequireAuth: () => void;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

const CATEGORIES: Array<'Tất cả' | AnnouncementCategory> = [
  'Tất cả',
  'Học tập',
  'Hoạt động',
  'Lịch kiểm tra',
  'Khẩn cấp',
];

export function AnnouncementsPage({
  user,
  announcements,
  onRefresh,
  onToast,
}: AnnouncementsPageProps) {
  const [selectedCategory, setSelectedCategory] = useState<'Tất cả' | AnnouncementCategory>('Tất cả');
  const [search, setSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(10);
  const [showCreate, setShowCreate] = useState(false);

  const [editingItem, setEditingItem] = useState<Announcement | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState<AnnouncementCategory>('Học tập');
  const [isPinned, setIsPinned] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<SaveStatus | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const annRequestIdRef = useRef<string>(generateClientRequestId());

  const [deleteTarget, setDeleteTarget] = useState<Announcement | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [summaries, setSummaries] = useState<Record<string, string>>({});
  const [summarizingId, setSummarizingId] = useState<string | null>(null);

  const canCreateAnnouncement = user?.role === 'leader' || user?.role === 'admin';

  const draftPayload = useMemo(
    () => ({ title, content, category, isPinned }),
    [title, content, category, isPinned]
  );

  const annDraft = useServerDraft({
    enabled: Boolean(user && showCreate && canCreateAnnouncement),
    draftKey: editingItem ? `ann-edit-${editingItem.id}` : `ann-create-${user?.id || 'anon'}`,
    value: draftPayload,
    hasContent: Boolean(title.trim() || content.trim()),
    onRestore: (saved) => {
      if (typeof saved.title === 'string') setTitle(saved.title);
      if (typeof saved.content === 'string') setContent(saved.content);
      if (saved.category) setCategory(saved.category as AnnouncementCategory);
      if (typeof saved.isPinned === 'boolean') setIsPinned(saved.isPinned);
    },
  });

  const canManageItem = (item: Announcement): boolean => {
    if (!user) return false;
    if (user.role === 'admin') return true;
    if (user.role === 'leader') {
      return item.authorId === user.id || item.authorId === user.memberId;
    }
    return false;
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return announcements.filter((a) => {
      if (selectedCategory !== 'Tất cả' && a.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        a.title.toLowerCase().includes(q) ||
        a.content.toLowerCase().includes(q) ||
        a.authorName.toLowerCase().includes(q)
      );
    });
  }, [announcements, selectedCategory, search]);

  const visibleAnnouncements = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  );

  const resetForm = (clearServerDraft = false) => {
    if (clearServerDraft) {
      void annDraft.clearDraft();
    }
    setEditingItem(null);
    setTitle('');
    setContent('');
    setCategory('Học tập');
    setIsPinned(false);
    setSubmitStatus(null);
    setSubmitError(null);
    annRequestIdRef.current = generateClientRequestId();
    setShowCreate(false);
  };

  const startEdit = (item: Announcement) => {
    setEditingItem(item);
    setTitle(item.title);
    setContent(item.content);
    setCategory(item.category);
    setIsPinned(item.isPinned);
    setSubmitStatus(null);
    setSubmitError(null);
    setShowCreate(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreateAnnouncement || !user) {
      onToast('Chỉ Tổ trưởng [LEADER] hoặc Quản trị viên [ADMIN] mới có quyền đăng thông báo.', 'error');
      return;
    }

    const queueOffline = async () => {
      if (editingItem) {
        enqueueOfflineOperation(user.id, {
          type: 'announcement:update',
          payload: {
            id: editingItem.id,
            title,
            content,
            category,
            isPinned,
            expectedUpdatedAt: editingItem.updatedAt || editingItem.createdAt,
          },
        });
      } else {
        enqueueOfflineOperation(user.id, {
          type: 'announcement:create',
          payload: {
            title,
            content,
            category,
            isPinned,
            clientRequestId: annRequestIdRef.current,
          },
        });
      }
      await annDraft.clearDraft();
      resetForm(false);
      onToast(
        'Mất kết nối Internet. Thông báo đã lưu vào hàng đợi và sẽ tự đồng bộ khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueOffline();
      return;
    }

    setSubmitting(true);
    setSubmitStatus('saving');
    setSubmitError(null);
    try {
      if (editingItem) {
        await apiPatch(`/api/announcements/${editingItem.id}`, {
          title,
          content,
          category,
          isPinned,
          expectedUpdatedAt: editingItem.updatedAt || editingItem.createdAt,
        });
        onToast('Đã cập nhật thông báo thành công!', 'success');
      } else {
        await apiPost('/api/announcements', {
          title,
          content,
          category,
          isPinned,
          clientRequestId: annRequestIdRef.current,
        });
        onToast('Đã phát hành thông báo toàn Tổ 3!', 'success');
      }
      await annDraft.clearDraft();
      await onRefresh();
      resetForm(false);
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else if (isConflictHttpError(err)) {
        setSubmitStatus('error');
        setSubmitError(err?.message || 'Dữ liệu đã thay đổi ở phiên khác.');
        onToast(
          err?.message || 'Thông báo đã được chỉnh sửa ở thiết bị khác — Đang tải lại bản mới nhất.',
          'error'
        );
        await onRefresh();
      } else {
        setSubmitStatus('error');
        setSubmitError(err?.message || 'Không thể lưu – vui lòng thử lại.');
        onToast(err?.message || 'Không thể lưu thông báo.', 'error');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleTogglePin = async (item: Announcement) => {
    try {
      await apiPatch(`/api/announcements/${item.id}`, { isPinned: !item.isPinned });
      await onRefresh();
      onToast(item.isPinned ? 'Đã bỏ ghim thông báo.' : 'Đã ghim thông báo lên đầu!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể thay đổi trạng thái ghim.', 'error');
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiDelete(`/api/announcements/${deleteTarget.id}`);
      await onRefresh();
      onToast('Đã xóa thông báo.', 'success');
      setDeleteTarget(null);
    } catch (err: any) {
      onToast(err?.message || 'Không thể xóa thông báo.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleSummarize = async (item: Announcement) => {
    setSummarizingId(item.id);
    try {
      const res = await apiPost<{ summary: string }>('/api/ai/summarize', {
        title: item.title,
        content: item.content,
      });
      setSummaries((prev) => ({ ...prev, [item.id]: res.summary }));
    } catch (err: any) {
      onToast(err?.message || 'Không thể tóm tắt thông báo.', 'error');
    } finally {
      setSummarizingId(null);
    }
  };

  return (
    <div className="space-y-8 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Bảng thông báo Tổ 3
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Cập nhật lịch kiểm tra, nhiệm vụ học tập, hoạt động và tin khẩn của lớp 8C
          </p>
        </div>

        {canCreateAnnouncement ? (
          <button
            type="button"
            onClick={() => {
              if (showCreate) {
                resetForm(Boolean(editingItem));
              } else {
                setShowCreate(true);
              }
            }}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
          >
            {showCreate ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            <span>{showCreate ? 'Đóng biểu mẫu' : 'Đăng thông báo mới'}</span>
          </button>
        ) : (
          <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-500 dark:text-slate-400">
            <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <span>Thông báo do Tổ trưởng [LEADER] hoặc Admin phát hành</span>
          </div>
        )}
      </div>

      {/* Create / Edit Form (Strictly LEADER or ADMIN) */}
      <AnimatePresence initial={false}>
        {showCreate && canCreateAnnouncement && (
          <motion.form
            key="announcement-form"
            initial={{ opacity: 0, height: 0, y: -8 }}
            animate={{ opacity: 1, height: 'auto', y: 0 }}
            exit={{ opacity: 0, height: 0, y: -8 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            onSubmit={handleSave}
            className="overflow-hidden rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              {editingItem ? 'Chỉnh sửa thông báo' : 'Soạn thông báo toàn Tổ 3'}
            </h2>
            <div className="flex items-center gap-3">
              <SaveStatusBadge
                status={submitStatus || annDraft.status}
                errorMessage={submitError || annDraft.errorMessage}
                restored={annDraft.restoredFromServer}
                onRetry={annDraft.retry}
              />
              {user && <RoleBadge role={user.role} />}
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Tiêu đề thông báo
              </label>
              <input
                type="text"
                required
                minLength={4}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Ví dụ: Nhắc lịch nộp bài tập nhóm Khoa học tự nhiên"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Phân loại
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as AnnouncementCategory)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="Học tập">Học tập</option>
                <option value="Hoạt động">Hoạt động</option>
                <option value="Lịch kiểm tra">Lịch kiểm tra</option>
                <option value="Khẩn cấp">Khẩn cấp</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Nội dung chi tiết
            </label>
            <textarea
              required
              minLength={10}
              rows={4}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Nhập đầy đủ thông tin, thời gian, địa điểm hoặc lưu ý cho các bạn..."
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <label className="inline-flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={isPinned}
                onChange={(e) => setIsPinned(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Ghim thông báo quan trọng lên đầu</span>
            </label>

            <div className="flex items-center gap-2">
              {editingItem && (
                <button
                  type="button"
                  onClick={() => resetForm(true)}
                  className="px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  Hủy sửa
                </button>
              )}
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors"
              >
                <Check className="w-4 h-4" />
                <span>
                  {submitting
                    ? 'Đang lưu...'
                    : editingItem
                      ? 'Lưu chỉnh sửa'
                      : 'Xuất bản thông báo'}
                </span>
              </button>
            </div>
          </div>
          </motion.form>
        )}
      </AnimatePresence>

      {/* Search & Category Filter */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl">
          {CATEGORIES.map((cat) => {
            const active = selectedCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`relative px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap shrink-0 ${
                  active
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="ann-category-pill"
                    transition={{ type: 'spring', stiffness: 320, damping: 30, mass: 0.8 }}
                    className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
                  />
                )}
                <span className="relative z-10">{cat}</span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full lg:w-80">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm kiếm thông báo, người đăng..."
            className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
      </div>

      {/* Announcements List */}
      {filtered.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-12 text-center">
          <p className="text-base font-semibold text-slate-900 dark:text-white">
            Chưa có thông báo nào phù hợp
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            {canCreateAnnouncement
              ? 'Bấm "Đăng thông báo mới" để gửi thông tin đến toàn bộ thành viên Tổ 3.'
              : 'Thử đổi từ khóa tìm kiếm hoặc chờ thông báo mới từ Tổ trưởng / Admin.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {visibleAnnouncements.map((item) => {
            const manageable = canManageItem(item);
            return (
              <article
                key={item.id}
                className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    {item.category === 'Khẩn cấp' ? (
                      <span className="inline-flex items-center gap-1 font-semibold text-rose-600 dark:text-rose-400">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {item.category}
                      </span>
                    ) : (
                      <span className="font-semibold text-blue-600 dark:text-blue-400">
                        {item.category}
                      </span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="font-medium text-slate-700 dark:text-slate-200">
                      {item.authorName}
                    </span>
                    <RoleBadge role={item.authorSystemRole} />
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-num">{formatViDateTime(item.createdAt)}</span>
                    {item.isPinned && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1 font-semibold text-violet-600 dark:text-violet-400">
                          <Pin className="w-3.5 h-3.5" />
                          Thông báo ghim
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {manageable && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleTogglePin(item)}
                          className={`p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 transition-colors ${
                            item.isPinned
                              ? 'text-violet-600 bg-violet-50 dark:bg-violet-950/50 border-violet-200 dark:border-violet-800'
                              : 'text-slate-500 hover:text-slate-800 dark:hover:text-white'
                          }`}
                          title={item.isPinned ? 'Bỏ ghim' : 'Ghim lên đầu'}
                        >
                          <Pin className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => startEdit(item)}
                          className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                          title="Chỉnh sửa thông báo"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(item)}
                          className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
                          title="Xóa thông báo"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() => handleSummarize(item)}
                      disabled={summarizingId === item.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:border-violet-400 dark:hover:border-violet-500 text-xs font-semibold text-violet-700 dark:text-violet-300 transition-colors whitespace-nowrap shrink-0"
                    >
                      {summarizingId === item.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Bot className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {summarizingId === item.id ? 'Đang tóm tắt...' : 'Tóm tắt bằng T3 AI'}
                      </span>
                    </button>
                  </div>
                </div>

                <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white leading-snug">
                  {item.title}
                </h2>

                <p className="text-sm sm:text-base text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                  {item.content}
                </p>

                <AnimatePresence initial={false}>
                  {summaries[item.id] && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                      className="overflow-hidden pt-4 border-t border-slate-200 dark:border-slate-800"
                    >
                      <div className="flex items-center gap-2 text-xs font-semibold text-violet-700 dark:text-violet-300 mb-2">
                        <Bot className="w-4 h-4" />
                        <span>Bản tóm tắt nhanh từ T3 AI Assistant</span>
                      </div>
                      <div className="text-sm text-slate-700 dark:text-slate-200 whitespace-pre-line leading-relaxed bg-violet-50/70 dark:bg-violet-950/30 rounded-xl p-4">
                        {summaries[item.id]}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </article>
            );
          })}

          {filtered.length > visibleAnnouncements.length && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + 10)}
                className="px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-500 text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                Xem thêm thông báo ({filtered.length - visibleAnnouncements.length} thông báo còn lại)
              </button>
            </div>
          )}
        </div>
      )}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Xóa thông báo này?"
        description={
          deleteTarget
            ? `Thông báo "${deleteTarget.title}" sẽ bị xóa vĩnh viễn khỏi bảng tin Tổ 3.`
            : ''
        }
        confirmLabel="Xóa thông báo"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

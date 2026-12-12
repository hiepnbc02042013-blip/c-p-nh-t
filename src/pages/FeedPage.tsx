import React, { useState, useMemo, useRef } from 'react';
import {
  Search,
  Heart,
  ThumbsUp,
  Sparkles,
  MessageSquare,
  Send,
  ImagePlus,
  Bot,
  Loader2,
  X,
  CornerDownRight,
  Edit3,
  Trash2,
  Check,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { MemberAvatar, RoleBadge, SafeImage } from '../components/BrandMark';
import { ConfirmModal } from '../components/ConfirmModal';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { generateClientRequestId, useServerDraft } from '../hooks/useAutoSave';
import {
  apiDelete,
  apiPatch,
  apiPost,
  apiUpload,
  formatViDateTime,
  isConflictHttpError,
  isNetworkFailure,
} from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import { optimizeImageFile } from '../utils/imageOptimizer';
import type { AuthUser, Post, ReactionType } from '../types';

interface FeedPageProps {
  user: AuthUser | null;
  posts: Post[];
  onRefresh: () => Promise<void>;
  onRequireAuth: () => void;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

export function FeedPage({
  user,
  posts,
  onRefresh,
  onRequireAuth,
  onToast,
}: FeedPageProps) {
  const [search, setSearch] = useState('');
  const [content, setContent] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [imageCaption, setImageCaption] = useState('');
  const [uploadingImage, setUploadingImage] = useState(false);
  const [posting, setPosting] = useState(false);

  const [aiTopic, setAiTopic] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [showAiDraftBox, setShowAiDraftBox] = useState(false);

  const [editingPostId, setEditingPostId] = useState<string | null>(null);
  const [editingPostUpdatedAt, setEditingPostUpdatedAt] = useState<string | undefined>(undefined);
  const [editPostContent, setEditPostContent] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<{
    kind: 'post' | 'comment';
    postId: string;
    commentId?: string;
    label: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [commentInputs, setCommentInputs] = useState<Record<string, string>>({});
  const [expandedComments, setExpandedComments] = useState<Record<string, boolean>>({});
  const [visibleCount, setVisibleCount] = useState(10);
  const [replyTarget, setReplyTarget] = useState<{ postId: string; commentId: string } | null>(null);
  const [replyText, setReplyText] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const postRequestIdRef = useRef<string>(generateClientRequestId());
  const commentRequestIdsRef = useRef<Record<string, string>>({});
  const replyRequestIdRef = useRef<string>(generateClientRequestId());

  const composerDraft = useServerDraft<{
    content: string;
    imageUrl: string;
    imageCaption: string;
  }>({
    enabled: Boolean(user),
    draftKey: user ? `feed-composer-${user.id}` : '',
    value: { content, imageUrl, imageCaption },
    hasContent: Boolean(content.trim() || imageUrl || imageCaption.trim()),
    onRestore: (saved) => {
      if (typeof saved.content === 'string') setContent(saved.content);
      if (typeof saved.imageUrl === 'string') setImageUrl(saved.imageUrl);
      if (typeof saved.imageCaption === 'string') setImageCaption(saved.imageCaption);
    },
  });

  const editDraft = useServerDraft<{ content: string }>({
    enabled: Boolean(user && editingPostId),
    draftKey: editingPostId ? `feed-edit-${editingPostId}` : '',
    value: { content: editPostContent },
    hasContent: Boolean(editPostContent.trim()),
    onRestore: (saved) => {
      if (typeof saved.content === 'string' && saved.content.trim()) {
        setEditPostContent(saved.content);
      }
    },
  });

  const filteredPosts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return posts;
    return posts.filter(
      (p) =>
        p.content.toLowerCase().includes(q) ||
        p.authorName.toLowerCase().includes(q) ||
        (p.imageCaption && p.imageCaption.toLowerCase().includes(q))
    );
  }, [posts, search]);

  const visiblePosts = useMemo(
    () => filteredPosts.slice(0, visibleCount),
    [filteredPosts, visibleCount]
  );

  const canEditPost = (post: Post) => {
    if (!user) return false;
    return post.authorId === user.id || user.role === 'admin';
  };

  const canDeletePost = (post: Post) => {
    if (!user) return false;
    if (post.authorId === user.id) return true;
    if (user.role === 'admin') return true;
    if (user.role === 'leader' && post.authorSystemRole !== 'admin') return true;
    return false;
  };

  const canDeleteComment = (authorId: string, authorSystemRole: string) => {
    if (!user) return false;
    if (authorId === user.id) return true;
    if (user.role === 'admin') return true;
    if (user.role === 'leader' && authorSystemRole !== 'admin') return true;
    return false;
  };

  const handleUploadImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!user) {
      onRequireAuth();
      return;
    }
    setUploadingImage(true);
    try {
      const optimized = await optimizeImageFile(file, { maxDimension: 1600, quality: 0.82 });
      const uploaded = await apiUpload(optimized);
      setImageUrl(uploaded.url);
      onToast('Đã tải ảnh lên thành công!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể tải ảnh lên.', 'error');
    } finally {
      setUploadingImage(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSuggestPost = async () => {
    setSuggesting(true);
    try {
      const res = await apiPost<{ draft: string }>('/api/ai/suggest-post', {
        topic: aiTopic || 'Chia sẻ động lực học tập và hoạt động tuần mới của Tổ 3 lớp 8C',
        tone: 'Trẻ trung, gần gũi, tích cực',
      });
      setContent(res.draft);
      setShowAiDraftBox(false);
      onToast('T3 AI đã gợi ý nội dung bài đăng cho bạn!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể gợi ý nội dung.', 'error');
    } finally {
      setSuggesting(false);
    }
  };

  const handlePublishPost = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (content.trim().length < 3) return;

    const queueOffline = async () => {
      enqueueOfflineOperation(user.id, {
        type: 'post:create',
        payload: {
          content,
          imageUrl: imageUrl || undefined,
          imageCaption: imageCaption || undefined,
          clientRequestId: postRequestIdRef.current,
        },
      });
      postRequestIdRef.current = generateClientRequestId();
      setContent('');
      setImageUrl('');
      setImageCaption('');
      await composerDraft.clearDraft();
      onToast(
        'Mất kết nối Internet. Bài viết đã lưu vào hàng đợi và sẽ tự đăng khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueOffline();
      return;
    }

    setPosting(true);
    try {
      await apiPost('/api/posts', {
        content,
        imageUrl: imageUrl || undefined,
        imageCaption: imageCaption || undefined,
        clientRequestId: postRequestIdRef.current,
      });
      postRequestIdRef.current = generateClientRequestId();
      setContent('');
      setImageUrl('');
      setImageCaption('');
      await composerDraft.clearDraft();
      await onRefresh();
      onToast('Đã đăng bài viết giao lưu thành công!', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else {
        onToast(
          err?.message || 'Không thể đăng bài viết. Nội dung bạn nhập vẫn được giữ lại.',
          'error'
        );
      }
    } finally {
      setPosting(false);
    }
  };

  const handleSaveEditPost = async (e: React.FormEvent, postId: string) => {
    e.preventDefault();
    if (!user || editPostContent.trim().length < 3) return;

    const queueOffline = async () => {
      enqueueOfflineOperation(user.id, {
        type: 'post:update',
        payload: {
          id: postId,
          content: editPostContent,
          expectedUpdatedAt: editingPostUpdatedAt,
        },
      });
      await editDraft.clearDraft();
      setEditingPostId(null);
      setEditingPostUpdatedAt(undefined);
      setEditPostContent('');
      onToast(
        'Mất kết nối Internet. Chỉnh sửa bài viết đã lưu vào hàng đợi và sẽ tự đồng bộ khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueOffline();
      return;
    }

    setSavingEdit(true);
    try {
      await apiPatch(`/api/posts/${postId}`, {
        content: editPostContent,
        expectedUpdatedAt: editingPostUpdatedAt,
      });
      await editDraft.clearDraft();
      setEditingPostId(null);
      setEditingPostUpdatedAt(undefined);
      setEditPostContent('');
      await onRefresh();
      onToast('Đã cập nhật bài viết.', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else if (isConflictHttpError(err)) {
        onToast(
          err?.message || 'Bài viết đã được chỉnh sửa ở phiên khác — Đang tải bản mới nhất.',
          'error'
        );
        await onRefresh();
      } else {
        onToast(err?.message || 'Không thể cập nhật bài viết.', 'error');
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmDeleteAction = async () => {
    if (!confirmDelete) return;
    setDeleting(true);
    try {
      if (confirmDelete.kind === 'post') {
        await apiDelete(`/api/posts/${confirmDelete.postId}`);
        onToast('Đã xóa bài viết.', 'success');
      } else if (confirmDelete.commentId) {
        await apiDelete(
          `/api/posts/${confirmDelete.postId}/comments/${confirmDelete.commentId}`
        );
        onToast('Đã xóa bình luận.', 'success');
      }
      setConfirmDelete(null);
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || 'Không thể xóa nội dung này.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleReact = async (postId: string, type: ReactionType) => {
    if (!user) {
      onRequireAuth();
      return;
    }
    try {
      await apiPost(`/api/posts/${postId}/react`, { type });
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || 'Không thể thả cảm xúc.', 'error');
    }
  };

  const handleComment = async (e: React.FormEvent, postId: string) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    const text = (commentInputs[postId] || '').trim();
    if (!text) return;
    const reqId = commentRequestIdsRef.current[postId] || generateClientRequestId();
    commentRequestIdsRef.current[postId] = reqId;

    const queueOffline = () => {
      enqueueOfflineOperation(user.id, {
        type: 'comment:create',
        payload: { postId, content: text, clientRequestId: reqId },
      });
      delete commentRequestIdsRef.current[postId];
      setCommentInputs((prev) => ({ ...prev, [postId]: '' }));
      onToast(
        'Mất kết nối Internet. Bình luận đã lưu vào hàng đợi và sẽ tự gửi khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOffline();
      return;
    }

    try {
      await apiPost(`/api/posts/${postId}/comments`, {
        content: text,
        clientRequestId: reqId,
      });
      delete commentRequestIdsRef.current[postId];
      setCommentInputs((prev) => ({ ...prev, [postId]: '' }));
      await onRefresh();
      onToast('Đã thêm bình luận!', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        queueOffline();
      } else {
        onToast(err?.message || 'Không thể gửi bình luận.', 'error');
      }
    }
  };

  const handleReply = async (e: React.FormEvent, postId: string, commentId: string) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!replyText.trim()) return;

    const queueOffline = () => {
      enqueueOfflineOperation(user.id, {
        type: 'reply:create',
        payload: {
          postId,
          commentId,
          content: replyText.trim(),
          clientRequestId: replyRequestIdRef.current,
        },
      });
      replyRequestIdRef.current = generateClientRequestId();
      setReplyTarget(null);
      setReplyText('');
      onToast(
        'Mất kết nối Internet. Phản hồi đã lưu vào hàng đợi và sẽ tự gửi khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOffline();
      return;
    }

    try {
      await apiPost(`/api/posts/${postId}/comments/${commentId}/replies`, {
        content: replyText.trim(),
        clientRequestId: replyRequestIdRef.current,
      });
      replyRequestIdRef.current = generateClientRequestId();
      setReplyTarget(null);
      setReplyText('');
      await onRefresh();
      onToast('Đã trả lời bình luận!', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        queueOffline();
      } else {
        onToast(err?.message || 'Không thể trả lời bình luận.', 'error');
      }
    }
  };

  return (
    <div className="space-y-8 pb-16 pt-8 max-w-4xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Góc giao lưu Tổ 3
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Chia sẻ khoảnh khắc học tập, trao đổi bài vở và gắn kết bạn bè lớp 8C
          </p>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm bài viết, tác giả..."
            className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
      </div>

      {/* Post Composer */}
      <form
        onSubmit={handlePublishPost}
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
      >
        <div className="flex items-start gap-3">
          <MemberAvatar
            name={user?.name || 'Thành viên'}
            accentColor={user?.accentColor || (user?.role === 'leader' ? 'violet' : user?.role === 'admin' ? 'indigo' : 'blue')}
            avatarUrl={user?.avatarUrl}
            size="md"
          />
          <div className="flex-1 space-y-3">
            <textarea
              rows={3}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={
                user
                  ? `${user.name} ơi, hôm nay bạn muốn chia sẻ điều gì cùng Tổ 3?`
                  : 'Đăng nhập để chia sẻ bài viết và hình ảnh cùng Tổ 3...'
              }
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-3 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />

            <AnimatePresence initial={false}>
              {showAiDraftBox && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="overflow-hidden"
                >
                  <div className="flex flex-col sm:flex-row gap-2 p-3 rounded-xl bg-violet-50/70 dark:bg-violet-950/30 border border-violet-200 dark:border-violet-900">
                    <input
                      type="text"
                      value={aiTopic}
                      onChange={(e) => setAiTopic(e.target.value)}
                      placeholder="Nhập chủ đề (VD: Ôn thi Toán, Kỉ niệm hội thao...)"
                      className="flex-1 rounded-lg border border-violet-200 dark:border-violet-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleSuggestPost}
                      disabled={suggesting}
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                    >
                      {suggesting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Bot className="w-3.5 h-3.5" />
                      )}
                      <span>{suggesting ? 'Đang viết...' : 'Tạo gợi ý'}</span>
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <AnimatePresence initial={false}>
              {imageUrl && (
                <motion.div
                  initial={{ opacity: 0, height: 0, scale: 0.98 }}
                  animate={{ opacity: 1, height: 'auto', scale: 1 }}
                  exit={{ opacity: 0, height: 0, scale: 0.98 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                  className="overflow-hidden relative rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950"
                >
                  <SafeImage
                    src={imageUrl}
                    alt="Ảnh đính kèm bài viết"
                    className="w-full max-h-72 object-cover"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setImageUrl('');
                      setImageCaption('');
                    }}
                    className="absolute top-3 right-3 p-1.5 rounded-lg bg-slate-900/80 text-white hover:bg-slate-900"
                    aria-label="Xóa ảnh đính kèm"
                  >
                    <X className="w-4 h-4" />
                  </button>
                  <input
                    type="text"
                    value={imageCaption}
                    onChange={(e) => setImageCaption(e.target.value)}
                    placeholder="Thêm chú thích cho ảnh (tùy chọn)..."
                    className="w-full px-3.5 py-2 text-xs bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none"
                  />
                </motion.div>
              )}
            </AnimatePresence>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleUploadImage}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (!user) {
                      onRequireAuth();
                      return;
                    }
                    fileInputRef.current?.click();
                  }}
                  disabled={uploadingImage}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-400 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                >
                  {uploadingImage ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ImagePlus className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  )}
                  <span>{uploadingImage ? 'Đang tải...' : 'Thêm hình ảnh'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowAiDraftBox((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-violet-400 text-xs font-semibold text-violet-700 dark:text-violet-300 transition-colors"
                >
                  <Bot className="w-4 h-4" />
                  <span>Gợi ý nội dung AI</span>
                </button>
              </div>

              <div className="flex items-center gap-3">
                {user && (
                  <SaveStatusBadge
                    status={composerDraft.status}
                    errorMessage={composerDraft.errorMessage}
                    restored={composerDraft.restoredFromServer}
                    onRetry={composerDraft.retry}
                  />
                )}
                <button
                  type="submit"
                  disabled={posting || content.trim().length < 3}
                  className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors"
                >
                  <Send className="w-4 h-4" />
                  <span>{posting ? 'Đang đăng...' : 'Đăng bài'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </form>

      {/* Posts Feed */}
      {filteredPosts.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-12 text-center">
          <p className="font-semibold text-slate-900 dark:text-white">
            Chưa có bài viết nào phù hợp
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Hãy là người đầu tiên chia sẻ câu chuyện hôm nay của Tổ 3!
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {visiblePosts.map((post) => {
            const totalReplies = post.comments.reduce((acc, c) => acc + c.replies.length, 0);
            const likeActive = user ? post.reactions.like.includes(user.id) : false;
            const heartActive = user ? post.reactions.heart.includes(user.id) : false;
            const clapActive = user ? post.reactions.clap.includes(user.id) : false;
            const isEditing = editingPostId === post.id;

            return (
              <article
                key={post.id}
                className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden"
              >
                <div className="p-6 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <MemberAvatar
                        name={post.authorName}
                        accentColor={
                          post.authorSystemRole === 'leader'
                            ? 'violet'
                            : post.authorSystemRole === 'admin'
                              ? 'indigo'
                              : 'blue'
                        }
                        avatarUrl={post.authorAvatarUrl}
                        size="md"
                      />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-display text-base font-bold text-slate-900 dark:text-white leading-tight">
                            {post.authorName}
                          </h2>
                          <RoleBadge role={post.authorSystemRole} />
                        </div>
                        <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          <span>{post.authorRole}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-num">{formatViDateTime(post.createdAt)}</span>
                        </div>
                      </div>
                    </div>

                    {(canEditPost(post) || canDeletePost(post)) && (
                      <div className="flex items-center gap-1 shrink-0">
                        {canEditPost(post) && !isEditing && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingPostId(post.id);
                              setEditingPostUpdatedAt(post.updatedAt || post.createdAt);
                              setEditPostContent(post.content);
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                            title="Chỉnh sửa bài viết"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                        )}
                        {canDeletePost(post) && (
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmDelete({
                                kind: 'post',
                                postId: post.id,
                                label: `bài viết của ${post.authorName}`,
                              })
                            }
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                            title="Xóa bài viết"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {isEditing ? (
                    <form onSubmit={(e) => handleSaveEditPost(e, post.id)} className="space-y-2.5">
                      <textarea
                        rows={3}
                        required
                        minLength={3}
                        value={editPostContent}
                        onChange={(e) => setEditPostContent(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="submit"
                            disabled={savingEdit}
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>{savingEdit ? 'Đang lưu...' : 'Lưu bài viết'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void editDraft.clearDraft();
                              setEditingPostId(null);
                            }}
                            className="px-3.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
                          >
                            Hủy
                          </button>
                        </div>
                        <SaveStatusBadge
                          status={editDraft.status}
                          errorMessage={editDraft.errorMessage}
                          restored={editDraft.restoredFromServer}
                          onRetry={editDraft.retry}
                        />
                      </div>
                    </form>
                  ) : (
                    <p className="text-sm sm:text-base text-slate-800 dark:text-slate-200 leading-relaxed whitespace-pre-line">
                      {post.content}
                    </p>
                  )}

                  {post.imageUrl && (
                    <figure className="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950">
                      <SafeImage
                        src={post.imageUrl}
                        alt={post.imageCaption || post.authorName}
                        className="w-full max-h-[420px] object-cover"
                      />
                      {post.imageCaption && (
                        <figcaption className="px-4 py-2.5 text-xs text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-slate-900">
                          {post.imageCaption}
                        </figcaption>
                      )}
                    </figure>
                  )}

                  {/* Reactions Bar */}
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleReact(post.id, 'like')}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                          likeActive
                            ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        <ThumbsUp className="w-3.5 h-3.5" />
                        <span>Thích</span>
                        <span className="font-mono-num">{post.reactions.like.length}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleReact(post.id, 'heart')}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                          heartActive
                            ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        <Heart className="w-3.5 h-3.5" />
                        <span>Yêu thích</span>
                        <span className="font-mono-num">{post.reactions.heart.length}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleReact(post.id, 'clap')}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                          clapActive
                            ? 'bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300'
                            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>Tuyệt vời</span>
                        <span className="font-mono-num">{post.reactions.clap.length}</span>
                      </button>
                    </div>

                    <div className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span className="font-mono-num">
                        {post.comments.length + totalReplies} bình luận
                      </span>
                    </div>
                  </div>
                </div>

                {/* Comments & Replies */}
                <div className="bg-slate-50/70 dark:bg-slate-950/40 border-t border-slate-200 dark:border-slate-800 px-6 py-4 space-y-4">
                  {(expandedComments[post.id] || post.comments.length <= 4
                    ? post.comments
                    : post.comments.slice(0, 4)
                  ).map((comment) => (
                    <div key={comment.id} className="space-y-2.5">
                      <div className="flex items-start gap-2.5">
                        <MemberAvatar
                          name={comment.authorName}
                          accentColor="sky"
                          avatarUrl={comment.authorAvatarUrl}
                          size="sm"
                        />
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-bold text-slate-900 dark:text-white">
                                {comment.authorName}
                              </span>
                              <RoleBadge role={comment.authorSystemRole} />
                              <span className="text-slate-500 dark:text-slate-400">
                                {comment.authorRole}
                              </span>
                              <span aria-hidden="true" className="text-slate-400">·</span>
                              <span className="font-mono-num text-slate-400">
                                {formatViDateTime(comment.createdAt)}
                              </span>
                            </div>
                            {canDeleteComment(comment.authorId, comment.authorSystemRole) && (
                              <button
                                type="button"
                                onClick={() =>
                                  setConfirmDelete({
                                    kind: 'comment',
                                    postId: post.id,
                                    commentId: comment.id,
                                    label: `bình luận của ${comment.authorName}`,
                                  })
                                }
                                className="text-xs font-medium text-rose-600 dark:text-rose-400 hover:underline"
                              >
                                Xóa
                              </button>
                            )}
                          </div>
                          <p className="text-sm text-slate-700 dark:text-slate-300 mt-1">
                            {comment.content}
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              if (!user) {
                                onRequireAuth();
                                return;
                              }
                              setReplyTarget({ postId: post.id, commentId: comment.id });
                              setReplyText('');
                            }}
                            className="mt-1 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                          >
                            Trả lời
                          </button>
                        </div>
                      </div>

                      {comment.replies.length > 0 && (
                        <div className="ml-8 pl-4 border-l border-slate-200 dark:border-slate-800 space-y-2.5">
                          {comment.replies.map((reply) => (
                            <div key={reply.id} className="flex items-start gap-2">
                              <CornerDownRight className="w-3.5 h-3.5 text-slate-400 mt-1 shrink-0" />
                              <div>
                                <div className="flex flex-wrap items-center gap-2 text-xs">
                                  <span className="font-bold text-slate-900 dark:text-white">
                                    {reply.authorName}
                                  </span>
                                  <RoleBadge role={reply.authorSystemRole} />
                                  <span className="font-mono-num text-slate-400">
                                    {formatViDateTime(reply.createdAt)}
                                  </span>
                                </div>
                                <p className="text-sm text-slate-700 dark:text-slate-300 mt-0.5">
                                  {reply.content}
                                </p>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      <AnimatePresence initial={false}>
                        {replyTarget?.postId === post.id &&
                          replyTarget?.commentId === comment.id && (
                            <motion.form
                              initial={{ opacity: 0, height: 0, y: -4 }}
                              animate={{ opacity: 1, height: 'auto', y: 0 }}
                              exit={{ opacity: 0, height: 0, y: -4 }}
                              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                              onSubmit={(e) => handleReply(e, post.id, comment.id)}
                              className="overflow-hidden ml-8 flex items-center gap-2 pt-1"
                            >
                              <input
                                type="text"
                                autoFocus
                                value={replyText}
                                onChange={(e) => setReplyText(e.target.value)}
                                placeholder={`Phản hồi ${comment.authorName}...`}
                                className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                              />
                              <button
                                type="submit"
                                className="px-3 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-semibold"
                              >
                                Gửi
                              </button>
                              <button
                                type="button"
                                onClick={() => setReplyTarget(null)}
                                className="px-2 py-1.5 text-xs text-slate-500"
                              >
                                Hủy
                              </button>
                            </motion.form>
                          )}
                      </AnimatePresence>
                    </div>
                  ))}

                  {post.comments.length > 4 && (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedComments((prev) => ({
                          ...prev,
                          [post.id]: !prev[post.id],
                        }))
                      }
                      className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      {expandedComments[post.id]
                        ? 'Thu gọn bình luận'
                        : `Xem thêm ${post.comments.length - 4} bình luận...`}
                    </button>
                  )}

                  <form
                    onSubmit={(e) => handleComment(e, post.id)}
                    className="flex items-center gap-2 pt-1"
                  >
                    <input
                      type="text"
                      value={commentInputs[post.id] || ''}
                      onChange={(e) =>
                        setCommentInputs((prev) => ({
                          ...prev,
                          [post.id]: e.target.value,
                        }))
                      }
                      placeholder={
                        user ? 'Viết bình luận trao đổi...' : 'Đăng nhập để bình luận...'
                      }
                      className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <button
                      type="submit"
                      className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                    >
                      Bình luận
                    </button>
                  </form>
                </div>
              </article>
            );
          })}

          {filteredPosts.length > visiblePosts.length && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + 10)}
                className="px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-500 text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                Xem thêm bài viết ({filteredPosts.length - visiblePosts.length} bài còn lại)
              </button>
            </div>
          )}
        </div>
      )}

      <ConfirmModal
        open={Boolean(confirmDelete)}
        title={confirmDelete?.kind === 'post' ? 'Xóa bài viết?' : 'Xóa bình luận?'}
        description={
          confirmDelete
            ? `Bạn có chắc muốn xóa ${confirmDelete.label}? Hành động này không thể hoàn tác.`
            : ''
        }
        confirmLabel="Xác nhận xóa"
        loading={deleting}
        onConfirm={handleConfirmDeleteAction}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}

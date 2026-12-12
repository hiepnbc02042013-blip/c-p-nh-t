import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Plus,
  X,
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  Loader2,
  Check,
  Maximize2,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { SafeImage } from '../components/BrandMark';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { generateClientRequestId, useServerDraft } from '../hooks/useAutoSave';
import { apiPost, apiUpload, formatViDate, isNetworkFailure } from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import { optimizeImageFile } from '../utils/imageOptimizer';
import type { AuthUser, GalleryItem, SaveStatus } from '../types';

interface GalleryPageProps {
  user: AuthUser | null;
  gallery: GalleryItem[];
  onRefresh: () => Promise<void>;
  onRequireAuth: () => void;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

export function GalleryPage({
  user,
  gallery,
  onRefresh,
  onRequireAuth,
  onToast,
}: GalleryPageProps) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(12);
  const [showAdd, setShowAdd] = useState(false);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [eventTag, setEventTag] = useState('Hoạt động Tổ 3');
  const [capturedAt, setCapturedAt] = useState(new Date().toISOString().slice(0, 10));
  const [imageUrl, setImageUrl] = useState('');
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const galleryRequestIdRef = useRef<string>(generateClientRequestId());

  const galleryDraftPayload = useMemo(
    () => ({ title, description, eventTag, capturedAt, imageUrl }),
    [title, description, eventTag, capturedAt, imageUrl]
  );

  const galleryDraft = useServerDraft({
    enabled: Boolean(user && showAdd),
    draftKey: `gallery-create-${user?.id || 'anon'}`,
    value: galleryDraftPayload,
    hasContent: Boolean(title.trim() || description.trim() || imageUrl),
    onRestore: (saved) => {
      if (typeof saved.title === 'string') setTitle(saved.title);
      if (typeof saved.description === 'string') setDescription(saved.description);
      if (typeof saved.eventTag === 'string') setEventTag(saved.eventTag);
      if (typeof saved.capturedAt === 'string') setCapturedAt(saved.capturedAt);
      if (typeof saved.imageUrl === 'string') setImageUrl(saved.imageUrl);
    },
  });

  useEffect(() => {
    if (activeIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveIndex(null);
      if (e.key === 'ArrowRight') {
        setActiveIndex((prev) =>
          prev === null ? null : (prev + 1) % gallery.length
        );
      }
      if (e.key === 'ArrowLeft') {
        setActiveIndex((prev) =>
          prev === null ? null : (prev - 1 + gallery.length) % gallery.length
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, gallery.length]);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!user) {
      onRequireAuth();
      return;
    }
    setUploading(true);
    try {
      const optimized = await optimizeImageFile(file, { maxDimension: 1600, quality: 0.84 });
      const res = await apiUpload(optimized);
      setImageUrl(res.url);
      onToast('Đã tải ảnh lên thư viện!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể tải ảnh lên.', 'error');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!imageUrl) {
      onToast('Vui lòng tải lên một hình ảnh.', 'error');
      return;
    }

    const galleryPayload = {
      title,
      description,
      eventTag,
      capturedAt,
      imageUrl,
      clientRequestId: galleryRequestIdRef.current,
    };

    const queueOffline = async () => {
      enqueueOfflineOperation(user.id, {
        type: 'gallery:create',
        payload: galleryPayload,
      });
      await galleryDraft.clearDraft();
      galleryRequestIdRef.current = generateClientRequestId();
      setTitle('');
      setDescription('');
      setImageUrl('');
      setSaveStatus('offline');
      setSaveError(null);
      setShowAdd(false);
      onToast(
        'Mất kết nối Internet. Ảnh đã lưu vào hàng đợi và sẽ tự đăng lên thư viện khi có mạng lại.',
        'error'
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueOffline();
      return;
    }

    setSaving(true);
    setSaveStatus('saving');
    setSaveError(null);
    try {
      await apiPost('/api/gallery', galleryPayload);
      await galleryDraft.clearDraft();
      galleryRequestIdRef.current = generateClientRequestId();
      await onRefresh();
      setTitle('');
      setDescription('');
      setImageUrl('');
      setSaveStatus(null);
      setSaveError(null);
      setShowAdd(false);
      onToast('Đã lưu ảnh vào thư viện Tổ 3!', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else {
        setSaveStatus('error');
        setSaveError(err?.message || 'Không thể lưu – vui lòng thử lại.');
        onToast(err?.message || 'Không thể lưu ảnh.', 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const visibleGallery = useMemo(() => gallery.slice(0, visibleCount), [gallery, visibleCount]);
  const activePhoto = activeIndex !== null ? gallery[activeIndex] : null;

  return (
    <div className="space-y-8 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Thư viện ảnh Tổ 3
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Lưu giữ những khoảnh khắc học tập, ngoại khóa và thành tích đáng nhớ của lớp 8C
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (!user) {
              onRequireAuth();
              return;
            }
            setShowAdd((v) => !v);
          }}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
        >
          {showAdd ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
          <span>{showAdd ? 'Đóng biểu mẫu' : 'Đăng ảnh mới'}</span>
        </button>
      </div>

      <AnimatePresence initial={false}>
        {showAdd && (
          <motion.form
            key="gallery-add-form"
            initial={{ opacity: 0, height: 0, y: -8 }}
            animate={{ opacity: 1, height: 'auto', y: 0 }}
            exit={{ opacity: 0, height: 0, y: -8 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            onSubmit={handleSubmit}
            className="overflow-hidden rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Thêm ảnh hoạt động vào thư viện
            </h2>
            <SaveStatusBadge
              status={saveStatus || galleryDraft.status}
              errorMessage={saveError || galleryDraft.errorMessage}
              restored={galleryDraft.restoredFromServer}
              onRetry={galleryDraft.retry}
            />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Tên khoảnh khắc
              </label>
              <input
                type="text"
                required
                minLength={3}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Ví dụ: Liên hoan cuối học kì I"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Chủ đề sự kiện
              </label>
              <input
                type="text"
                value={eventTag}
                onChange={(e) => setEventTag(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Ngày chụp
              </label>
              <input
                type="date"
                value={capturedAt}
                onChange={(e) => setCapturedAt(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Mô tả ngắn
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Ghi lại câu chuyện phía sau bức ảnh..."
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                onChange={handleUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-400 text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                {uploading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <ImagePlus className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                )}
                <span>{imageUrl ? 'Đã chọn ảnh — Bấm để đổi' : 'Tải ảnh từ thiết bị'}</span>
              </button>
              {imageUrl && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">
                  Sẵn sàng đăng
                </span>
              )}
            </div>

            <button
              type="submit"
              disabled={saving || !imageUrl}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-semibold"
            >
              <Check className="w-4 h-4" />
              <span>{saving ? 'Đang lưu...' : 'Lưu vào thư viện'}</span>
            </button>
          </div>
          </motion.form>
        )}
      </AnimatePresence>

      {/* Photo Grid */}
      {gallery.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-12 text-center space-y-2">
          <p className="font-semibold text-slate-900 dark:text-white">
            Thư viện ảnh hiện đang trống
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Bấm “Đăng ảnh mới” ở góc trên để tải lên những bức ảnh hoạt động đầu tiên của Tổ 3.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {visibleGallery.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveIndex(idx)}
              className="group text-left rounded-2xl overflow-hidden bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-600 transition-colors flex flex-col"
            >
              <div className="aspect-[4/3] relative overflow-hidden bg-slate-100 dark:bg-slate-800">
                <SafeImage
                  src={item.imageUrl}
                  alt={item.title}
                  fallbackTitle={item.title}
                  className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200"
                />
                <div className="absolute top-3 right-3 p-2 rounded-lg bg-slate-950/60 text-white opacity-0 group-hover:opacity-100 transition-opacity">
                  <Maximize2 className="w-4 h-4" />
                </div>
              </div>
              <div className="p-5 space-y-2 flex-1">
                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-semibold text-violet-600 dark:text-violet-400">
                    {item.eventTag}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-num">{formatViDate(item.capturedAt)}</span>
                </div>
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white leading-snug">
                  {item.title}
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-300 line-clamp-2">
                  {item.description}
                </p>
                <p className="text-xs text-slate-400 pt-1">
                  Ảnh: {item.photographer}
                </p>
              </div>
            </button>
          ))}
          </div>

          {gallery.length > visibleGallery.length && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + 12)}
                className="px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-500 text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                Xem thêm ảnh ({gallery.length - visibleGallery.length} ảnh còn lại)
              </button>
            </div>
          )}
        </div>
      )}

      {/* Fullscreen Lightbox */}
      <AnimatePresence>
        {activePhoto && activeIndex !== null && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label={activePhoto.title}
            onClick={() => setActiveIndex(null)}
          >
            <button
              type="button"
              onClick={() => setActiveIndex(null)}
              className="absolute top-5 right-5 p-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
              aria-label="Đóng trình xem ảnh"
            >
              <X className="w-6 h-6" />
            </button>

            {gallery.length > 1 && (
              <>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveIndex((activeIndex - 1 + gallery.length) % gallery.length);
                  }}
                  className="absolute left-4 sm:left-6 p-3 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
                  aria-label="Ảnh trước"
                >
                  <ChevronLeft className="w-6 h-6" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveIndex((activeIndex + 1) % gallery.length);
                  }}
                  className="absolute right-4 sm:right-6 p-3 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
                  aria-label="Ảnh tiếp theo"
                >
                  <ChevronRight className="w-6 h-6" />
                </button>
              </>
            )}

            <motion.div
              key={activePhoto.id}
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="max-w-5xl w-full flex flex-col items-center space-y-4"
            >
              <div className="w-full max-h-[75vh] rounded-2xl overflow-hidden bg-slate-900 flex items-center justify-center">
                <SafeImage
                  src={activePhoto.imageUrl}
                  alt={activePhoto.title}
                  className="max-h-[75vh] w-auto object-contain"
                />
              </div>
              <div className="text-center max-w-2xl text-white space-y-1">
                <p className="text-xs text-blue-300 font-medium">
                  {activePhoto.eventTag} · {formatViDate(activePhoto.capturedAt)} · Chụp bởi{' '}
                  {activePhoto.photographer}
                </p>
                <h3 className="font-display text-xl font-bold">{activePhoto.title}</h3>
                <p className="text-sm text-slate-300">{activePhoto.description}</p>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

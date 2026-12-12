import React, { useState, useMemo, useRef } from 'react';
import {
  Search,
  FileText,
  Download,
  Eye,
  Plus,
  Upload,
  X,
  Check,
  Loader2,
  Trash2,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { RoleBadge } from '../components/BrandMark';
import { ConfirmModal } from '../components/ConfirmModal';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { generateClientRequestId, useServerDraft } from '../hooks/useAutoSave';
import { apiDelete, apiPost, apiUpload, apiUrl, formatViDate, isNetworkFailure } from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import type {
  AuthUser,
  DocumentFormat,
  DocumentSubject,
  SaveStatus,
  StudyDocument,
} from '../types';

interface DocumentsPageProps {
  user: AuthUser | null;
  documents: StudyDocument[];
  onRefresh: () => Promise<void>;
  onRequireAuth: () => void;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

const SUBJECTS: Array<'Tất cả' | DocumentSubject> = [
  'Tất cả',
  'Toán học',
  'Ngữ văn',
  'Tiếng Anh',
  'Khoa học tự nhiên',
  'Lịch sử & Địa lí',
  'Tin học',
];

const FORMATS: Array<'Tất cả' | DocumentFormat> = ['Tất cả', 'PDF', 'Word', 'PowerPoint'];

function getFormatAccent(format: DocumentFormat): string {
  if (format === 'PDF') return 'text-rose-600 dark:text-rose-400';
  if (format === 'Word') return 'text-blue-600 dark:text-blue-400';
  return 'text-violet-600 dark:text-violet-400';
}

export function DocumentsPage({
  user,
  documents,
  onRefresh,
  onRequireAuth,
  onToast,
}: DocumentsPageProps) {
  const [selectedSubject, setSelectedSubject] = useState<'Tất cả' | DocumentSubject>('Tất cả');
  const [selectedFormat, setSelectedFormat] = useState<'Tất cả' | DocumentFormat>('Tất cả');
  const [search, setSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(12);
  const [previewDoc, setPreviewDoc] = useState<StudyDocument | null>(null);
  const [showUpload, setShowUpload] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<StudyDocument | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [subject, setSubject] = useState<DocumentSubject>('Toán học');
  const [format, setFormat] = useState<DocumentFormat>('PDF');
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState('');
  const [storedFileName, setStoredFileName] = useState('');
  const [previewContent, setPreviewContent] = useState('');
  const [uploadingFile, setUploadingFile] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<SaveStatus | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const docRequestIdRef = useRef<string>(generateClientRequestId());

  const docDraftPayload = useMemo(
    () => ({
      title,
      description,
      subject,
      format,
      fileName,
      fileSize,
      storedFileName,
      previewContent,
    }),
    [title, description, subject, format, fileName, fileSize, storedFileName, previewContent]
  );

  const docDraft = useServerDraft({
    enabled: Boolean(user && showUpload),
    draftKey: `doc-create-${user?.id || 'anon'}`,
    value: docDraftPayload,
    hasContent: Boolean(
      title.trim() || description.trim() || previewContent.trim() || storedFileName
    ),
    onRestore: (saved) => {
      if (typeof saved.title === 'string') setTitle(saved.title);
      if (typeof saved.description === 'string') setDescription(saved.description);
      if (saved.subject) setSubject(saved.subject as DocumentSubject);
      if (saved.format) setFormat(saved.format as DocumentFormat);
      if (typeof saved.fileName === 'string') setFileName(saved.fileName);
      if (typeof saved.fileSize === 'string') setFileSize(saved.fileSize);
      if (typeof saved.storedFileName === 'string') setStoredFileName(saved.storedFileName);
      if (typeof saved.previewContent === 'string') setPreviewContent(saved.previewContent);
    },
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return documents.filter((doc) => {
      if (selectedSubject !== 'Tất cả' && doc.subject !== selectedSubject) return false;
      if (selectedFormat !== 'Tất cả' && doc.format !== selectedFormat) return false;
      if (!q) return true;
      return (
        doc.title.toLowerCase().includes(q) ||
        doc.description.toLowerCase().includes(q) ||
        doc.authorName.toLowerCase().includes(q) ||
        doc.subject.toLowerCase().includes(q)
      );
    });
  }, [documents, selectedSubject, selectedFormat, search]);

  const visibleDocuments = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  );

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!user) {
      onRequireAuth();
      return;
    }
    setUploadingFile(true);
    try {
      const res = await apiUpload(file);
      setStoredFileName(res.storedFileName);
      setFileName(res.originalName);
      setFileSize(res.fileSize);
      const lower = res.originalName.toLowerCase();
      if (lower.endsWith('.pdf')) setFormat('PDF');
      else if (lower.endsWith('.doc') || lower.endsWith('.docx')) setFormat('Word');
      else if (lower.endsWith('.ppt') || lower.endsWith('.pptx')) setFormat('PowerPoint');
      onToast(`Đã đính kèm tệp ${res.originalName}`, 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể tải tệp lên.', 'error');
    } finally {
      setUploadingFile(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleSubmitDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }

    const docPayload = {
      title,
      description,
      subject,
      format,
      fileName:
        fileName ||
        `${title.replace(/\s+/g, '_')}.${format === 'PDF' ? 'pdf' : format === 'Word' ? 'docx' : 'pptx'}`,
      fileSize: fileSize || '250 KB',
      storedFileName: storedFileName || undefined,
      previewContent: previewContent || description,
      clientRequestId: docRequestIdRef.current,
    };

    const queueOffline = async () => {
      enqueueOfflineOperation(user.id, {
        type: 'doc:create',
        payload: docPayload,
      });
      await docDraft.clearDraft();
      docRequestIdRef.current = generateClientRequestId();
      setTitle('');
      setDescription('');
      setFileName('');
      setFileSize('');
      setStoredFileName('');
      setPreviewContent('');
      setSubmitStatus('offline');
      setSubmitError(null);
      setShowUpload(false);
      onToast(
        'Mất kết nối Internet. Tài liệu đã lưu vào hàng đợi và sẽ tự đăng khi có mạng lại.',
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
      await apiPost('/api/documents', docPayload);
      await docDraft.clearDraft();
      docRequestIdRef.current = generateClientRequestId();
      await onRefresh();
      setTitle('');
      setDescription('');
      setFileName('');
      setFileSize('');
      setStoredFileName('');
      setPreviewContent('');
      setSubmitStatus(null);
      setSubmitError(null);
      setShowUpload(false);
      onToast('Đã chia sẻ tài liệu học tập thành công!', 'success');
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueOffline();
      } else {
        setSubmitStatus('error');
        setSubmitError(err?.message || 'Không thể lưu – vui lòng thử lại.');
        onToast(err?.message || 'Không thể chia sẻ tài liệu.', 'error');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownload = (doc: StudyDocument) => {
    const a = document.createElement('a');
    a.href = apiUrl(`/api/documents/${doc.id}/download`);
    a.download = doc.fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => {
      onRefresh();
    }, 600);
    onToast(`Đang tải xuống "${doc.fileName}"`, 'success');
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiDelete(`/api/documents/${deleteTarget.id}`);
      await onRefresh();
      setDeleteTarget(null);
      onToast('Đã xóa tài liệu học tập.', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể xóa tài liệu.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-8 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Kho tài liệu học tập
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Chia sẻ đề cương, slide thuyết trình (PDF, Word, PowerPoint) theo từng môn học lớp 8C
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (!user) {
              onRequireAuth();
              return;
            }
            setShowUpload((v) => !v);
          }}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
        >
          {showUpload ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
          <span>{showUpload ? 'Đóng biểu mẫu' : 'Chia sẻ tài liệu'}</span>
        </button>
      </div>

      {/* Upload Form */}
      <AnimatePresence initial={false}>
        {showUpload && (
          <motion.form
            key="doc-upload-form"
            initial={{ opacity: 0, height: 0, y: -8 }}
            animate={{ opacity: 1, height: 'auto', y: 0 }}
            exit={{ opacity: 0, height: 0, y: -8 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            onSubmit={handleSubmitDoc}
            className="overflow-hidden rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Đăng tải tài liệu mới
            </h2>
            <SaveStatusBadge
              status={submitStatus || docDraft.status}
              errorMessage={submitError || docDraft.errorMessage}
              restored={docDraft.restoredFromServer}
              onRetry={docDraft.retry}
            />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Tên tài liệu
              </label>
              <input
                type="text"
                required
                minLength={3}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Ví dụ: Bộ đề ôn tập Tiếng Anh Unit 4–5"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Môn học
                </label>
                <select
                  value={subject}
                  onChange={(e) => setSubject(e.target.value as DocumentSubject)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  {SUBJECTS.filter((s) => s !== 'Tất cả').map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Định dạng
                </label>
                <select
                  value={format}
                  onChange={(e) => setFormat(e.target.value as DocumentFormat)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="PDF">PDF</option>
                  <option value="Word">Word</option>
                  <option value="PowerPoint">PowerPoint</option>
                </select>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Mô tả ngắn & Nội dung tóm tắt
            </label>
            <textarea
              rows={2}
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Mô tả nội dung trọng tâm của tài liệu..."
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Ghi chú xem trước (hiển thị trực tiếp trên web)
            </label>
            <textarea
              rows={3}
              value={previewContent}
              onChange={(e) => setPreviewContent(e.target.value)}
              placeholder="Dán các công thức, dàn ý chính để các bạn xem nhanh trực tuyến..."
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <input
                ref={fileRef}
                type="file"
                accept=".pdf,.doc,.docx,.ppt,.pptx,.txt,.md"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploadingFile}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-400 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                {uploadingFile ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                )}
                <span>{fileName ? `Đã chọn: ${fileName} (${fileSize})` : 'Chọn tệp PDF / Word / PPT'}</span>
              </button>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors"
            >
              <Check className="w-4 h-4" />
              <span>{submitting ? 'Đang lưu...' : 'Đăng tài liệu'}</span>
            </button>
          </div>
          </motion.form>
        )}
      </AnimatePresence>

      {/* Filters & Search */}
      <div className="space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl">
            {SUBJECTS.map((subj) => {
              const active = selectedSubject === subj;
              return (
                <button
                  key={subj}
                  type="button"
                  onClick={() => setSelectedSubject(subj)}
                  className={`relative px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap shrink-0 ${
                    active
                      ? 'text-blue-600 dark:text-blue-400'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="doc-subject-pill"
                      transition={{ type: 'spring', stiffness: 320, damping: 30, mass: 0.8 }}
                      className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
                    />
                  )}
                  <span className="relative z-10">{subj}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl">
              {FORMATS.map((fmt) => {
                const active = selectedFormat === fmt;
                return (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setSelectedFormat(fmt)}
                    className={`relative px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors duration-200 whitespace-nowrap shrink-0 ${
                      active
                        ? 'text-violet-600 dark:text-violet-400'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="doc-format-pill"
                        transition={{ type: 'spring', stiffness: 320, damping: 30, mass: 0.8 }}
                        className="absolute inset-0 rounded-lg bg-white dark:bg-slate-800 shadow-xs"
                      />
                    )}
                    <span className="relative z-10">{fmt}</span>
                  </button>
                );
              })}
            </div>

            <div className="relative flex-1 sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Tìm nhanh tài liệu..."
                className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Documents Grid */}
      {filtered.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-12 text-center">
          <p className="font-semibold text-slate-900 dark:text-white">
            Không tìm thấy tài liệu phù hợp
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Hãy thử chọn môn học khác hoặc chia sẻ tài liệu mới cho Tổ 3.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {visibleDocuments.map((doc) => {
            const canDelete = Boolean(
              user && (user.role === 'admin' || doc.authorId === user.id)
            );
            return (
              <article
                key={doc.id}
                className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 flex flex-col justify-between space-y-5"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <div className="flex items-center gap-2">
                      <span className={`inline-flex items-center gap-1 font-bold ${getFormatAccent(doc.format)}`}>
                        <FileText className="w-3.5 h-3.5" />
                        {doc.format}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{doc.subject}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono-num">{doc.fileSize}</span>
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(doc)}
                          className="p-1 rounded-md text-slate-400 hover:text-rose-600"
                          title="Xóa tài liệu"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white leading-snug">
                    {doc.title}
                  </h2>
                  <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed line-clamp-3">
                    {doc.description}
                  </p>
                </div>

                <div className="space-y-4 pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate">{doc.authorName}</span>
                      <RoleBadge role={doc.authorSystemRole} />
                    </div>
                    <span className="font-mono-num shrink-0">
                      {formatViDate(doc.createdAt)} · {doc.downloads} tải
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setPreviewDoc(doc)}
                      className="inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-400 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>Xem nội dung</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownload(doc)}
                      className="inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Tải xuống</span>
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
          </div>

          {filtered.length > visibleDocuments.length && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + 12)}
                className="px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-500 text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                Xem thêm tài liệu ({filtered.length - visibleDocuments.length} tài liệu còn lại)
              </button>
            </div>
          )}
        </div>
      )}

      {/* Document Preview Modal */}
      <AnimatePresence>
        {previewDoc && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            aria-label={previewDoc.title}
            onClick={() => setPreviewDoc(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden max-h-[85vh] flex flex-col"
            >
              <div className="flex items-start justify-between gap-4 px-6 py-4 border-b border-slate-200 dark:border-slate-800">
                <div>
                  <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mb-1">
                    <span className={`font-bold ${getFormatAccent(previewDoc.format)}`}>
                      {previewDoc.format}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{previewDoc.subject}</span>
                    <span aria-hidden="true">·</span>
                    <span>{previewDoc.fileName}</span>
                  </div>
                  <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                    {previewDoc.title}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewDoc(null)}
                  className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white"
                  aria-label="Đóng xem trước"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-6 overflow-y-auto flex-1 space-y-4">
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  {previewDoc.description}
                </p>
                <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
                  {previewDoc.previewContent}
                </pre>
              </div>

              <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span>Chia sẻ bởi {previewDoc.authorName}</span>
                  <RoleBadge role={previewDoc.authorSystemRole} />
                </div>
                <button
                  type="button"
                  onClick={() => handleDownload(previewDoc)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors"
                >
                  <Download className="w-4 h-4" />
                  <span>Tải tệp ({previewDoc.fileSize})</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Xóa tài liệu học tập?"
        description={
          deleteTarget
            ? `Tài liệu "${deleteTarget.title}" sẽ bị xóa khỏi kho học tập Tổ 3.`
            : ''
        }
        confirmLabel="Xóa tài liệu"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

import React, { useEffect, useState, useMemo, useRef, useCallback } from 'react';
import {
  ArrowLeft,
  Award,
  BookOpen,
  Camera,
  Edit3,
  Loader2,
  MessageSquare,
  MessageCircle,
  Search,
  Settings,
  Check,
  X,
  Lock,
  KeyRound,
} from 'lucide-react';
import { MemberAvatar, RoleBadge } from '../components/BrandMark';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { useLiveAutoSave } from '../hooks/useAutoSave';
import {
  apiPatch,
  apiUpload,
  formatViDate,
  isConflictHttpError,
  isNetworkFailure,
} from '../lib/api';
import { enqueueOfflineOperation } from '../lib/offlineQueue';
import { optimizeImageFile } from '../utils/imageOptimizer';
import type { AuthUser, MemberProfile, Post, StudyDocument, UserPreferences } from '../types';

interface MembersPageProps {
  user: AuthUser | null;
  members: MemberProfile[];
  posts: Post[];
  documents: StudyDocument[];
  profileMode?: boolean;
  onlineUserIds?: Set<string>;
  onRequireAuth?: () => void;
  onStartChat?: (peerUserId: string) => void;
  onOpenChangePassword?: () => void;
  onUserUpdated?: (updatedUser: AuthUser) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

const ACCENT_OPTIONS: Array<{ id: 'blue' | 'violet' | 'indigo' | 'sky'; label: string; dot: string }> = [
  { id: 'blue', label: 'Xanh dương', dot: 'bg-blue-600' },
  { id: 'violet', label: 'Tím', dot: 'bg-violet-600' },
  { id: 'indigo', label: 'Chàm', dot: 'bg-indigo-600' },
  { id: 'sky', label: 'Xanh ngọc', dot: 'bg-sky-500' },
];

export function MembersPage({
  user,
  members,
  posts,
  documents,
  profileMode = false,
  onlineUserIds,
  onRequireAuth,
  onStartChat,
  onOpenChangePassword,
  onUserUpdated,
  onRefresh,
  onToast,
}: MembersPageProps) {
  const [search, setSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(16);
  const [selectedId, setSelectedId] = useState<string | null>(
    profileMode && user?.memberId ? user.memberId : null
  );
  const [editing, setEditing] = useState(false);

  const [editName, setEditName] = useState('');
  const [editBio, setEditBio] = useState('');
  const [editMotto, setEditMotto] = useState('');
  const [editSubjects, setEditSubjects] = useState('');
  const [editAccent, setEditAccent] = useState<'blue' | 'violet' | 'indigo' | 'sky'>('blue');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [prefs, setPrefs] = useState<UserPreferences>({
    compactView: Boolean(user?.preferences?.compactView),
    soundAlerts: Boolean(user?.preferences?.soundAlerts),
    realtimeToasts: user?.preferences?.realtimeToasts !== false,
  });

  const avatarInputRef = useRef<HTMLInputElement>(null);
  const editingInitializedRef = useRef(false);

  useEffect(() => {
    setPrefs({
      compactView: Boolean(user?.preferences?.compactView),
      soundAlerts: Boolean(user?.preferences?.soundAlerts),
      realtimeToasts: user?.preferences?.realtimeToasts !== false,
    });
  }, [user?.preferences]);

  useEffect(() => {
    if (profileMode && user?.memberId) {
      setSelectedId(user.memberId);
      const found = members.find((m) => m.id === user.memberId);
      if (found && !editing) {
        setEditName(found.name);
        setEditBio(found.bio);
        setEditMotto(found.motto);
        setEditSubjects(found.subjects.join(', '));
        setEditAccent(found.accentColor);
      }
    } else if (!profileMode) {
      setSelectedId(null);
      setEditing(false);
    }
  }, [profileMode, user?.memberId, members, editing]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return members;
    return members.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.role.toLowerCase().includes(q) ||
        m.systemRole.toLowerCase().includes(q) ||
        m.subjects.some((s) => s.toLowerCase().includes(q))
    );
  }, [members, search]);

  const visibleMembers = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  );

  const activeMember = useMemo(
    () => members.find((m) => m.id === selectedId) || null,
    [members, selectedId]
  );

  const activeMemberUpdatedAtRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    activeMemberUpdatedAtRef.current = activeMember?.updatedAt || activeMember?.joinedAt;
  }, [activeMember?.id, activeMember?.updatedAt, activeMember?.joinedAt]);

  const persistProfileFields = useCallback(
    async (payload: {
      memberId: string;
      name: string;
      bio: string;
      motto: string;
      subjectsText: string;
      accentColor: 'blue' | 'violet' | 'indigo' | 'sky';
    }) => {
      if (payload.name.trim().length < 2) {
        throw new Error('Họ và tên phải có ít nhất 2 ký tự.');
      }
      const subjects = payload.subjectsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 5);
      const expectedUpdatedAt = activeMemberUpdatedAtRef.current;

      try {
        const updated = await apiPatch<MemberProfile>(`/api/members/${payload.memberId}`, {
          name: payload.name,
          bio: payload.bio,
          motto: payload.motto,
          subjects: subjects.length > 0 ? subjects : undefined,
          accentColor: payload.accentColor,
          expectedUpdatedAt,
        });
        activeMemberUpdatedAtRef.current = updated.updatedAt || updated.joinedAt;
        if (user && onUserUpdated && user.memberId === payload.memberId) {
          onUserUpdated({
            ...user,
            name: updated.name,
            accentColor: updated.accentColor,
            avatarUrl: updated.avatarUrl,
          });
        }
        await onRefresh();
      } catch (err) {
        if (isNetworkFailure(err) && user) {
          enqueueOfflineOperation(user.id, {
            type: 'member:update',
            payload: {
              memberId: payload.memberId,
              name: payload.name,
              bio: payload.bio,
              motto: payload.motto,
              subjects: subjects.length > 0 ? subjects : undefined,
              accentColor: payload.accentColor,
              expectedUpdatedAt,
            },
          });
        } else if (isConflictHttpError(err)) {
          onToast(
            err instanceof Error
              ? err.message
              : 'Hồ sơ vừa được cập nhật ở thiết bị khác — Đang tải bản mới nhất.',
            'error'
          );
          await onRefresh();
        }
        throw err;
      }
    },
    [onRefresh, onToast, onUserUpdated, user]
  );

  const profileAutoSave = useLiveAutoSave<{
    memberId: string;
    name: string;
    bio: string;
    motto: string;
    subjectsText: string;
    accentColor: 'blue' | 'violet' | 'indigo' | 'sky';
  }>(persistProfileFields, 900);

  const prefAutoSave = useLiveAutoSave<UserPreferences>(async (nextPrefs) => {
    try {
      const res = await apiPatch<{ preferences: UserPreferences }>('/api/auth/preferences', nextPrefs);
      if (user && onUserUpdated) {
        onUserUpdated({ ...user, preferences: res.preferences });
      }
    } catch (err) {
      if (isNetworkFailure(err) && user) {
        enqueueOfflineOperation(user.id, {
          type: 'preferences:update',
          payload: nextPrefs,
        });
      }
      throw err;
    }
  }, 300);

  const openProfile = (member: MemberProfile) => {
    setSelectedId(member.id);
    setEditName(member.name);
    setEditBio(member.bio);
    setEditMotto(member.motto);
    setEditSubjects(member.subjects.join(', '));
    setEditAccent(member.accentColor);
    setEditing(false);
    profileAutoSave.resetStatus();
  };

  const triggerEditFieldSave = (
    next: Partial<{
      name: string;
      bio: string;
      motto: string;
      subjectsText: string;
      accentColor: 'blue' | 'violet' | 'indigo' | 'sky';
    }>
  ) => {
    if (!activeMember || !editingInitializedRef.current) return;
    profileAutoSave.scheduleSave({
      memberId: activeMember.id,
      name: next.name ?? editName,
      bio: next.bio ?? editBio,
      motto: next.motto ?? editMotto,
      subjectsText: next.subjectsText ?? editSubjects,
      accentColor: next.accentColor ?? editAccent,
    });
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !activeMember) return;
    setUploadingAvatar(true);
    try {
      const optimized = await optimizeImageFile(file, { maxDimension: 512, quality: 0.85 });
      const uploaded = await apiUpload(optimized);
      const updated = await apiPatch<MemberProfile>(`/api/members/${activeMember.id}`, {
        avatarUrl: uploaded.url,
      });
      if (user && onUserUpdated && user.memberId === activeMember.id) {
        onUserUpdated({ ...user, avatarUrl: updated.avatarUrl });
      }
      await onRefresh();
      onToast('Đã cập nhật ảnh đại diện thành công!', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể tải ảnh đại diện lên.', 'error');
    } finally {
      setUploadingAvatar(false);
      if (avatarInputRef.current) avatarInputRef.current.value = '';
    }
  };

  const handleRemoveAvatar = async () => {
    if (!activeMember) return;
    try {
      const updated = await apiPatch<MemberProfile>(`/api/members/${activeMember.id}`, {
        avatarUrl: '',
      });
      if (user && onUserUpdated && user.memberId === activeMember.id) {
        onUserUpdated({ ...user, avatarUrl: updated.avatarUrl });
      }
      await onRefresh();
      onToast('Đã gỡ ảnh đại diện.', 'success');
    } catch (err: any) {
      onToast(err?.message || 'Không thể gỡ ảnh đại diện.', 'error');
    }
  };

  const handleTogglePreference = (key: keyof UserPreferences) => {
    const nextPrefs: UserPreferences = {
      ...prefs,
      [key]: !prefs[key],
    };
    setPrefs(nextPrefs);
    prefAutoSave.saveNow(nextPrefs);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeMember) return;
    setSaving(true);
    const ok = await profileAutoSave.saveNow({
      memberId: activeMember.id,
      name: editName,
      bio: editBio,
      motto: editMotto,
      subjectsText: editSubjects,
      accentColor: editAccent,
    });
    setSaving(false);
    if (ok) {
      setEditing(false);
      editingInitializedRef.current = false;
      onToast('Đã cập nhật hồ sơ cá nhân thành công!', 'success');
    }
  };

  if (profileMode && !user) {
    return (
      <div className="py-16 max-w-lg mx-auto">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
            <Lock className="w-6 h-6" />
          </div>
          <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
            Hồ sơ cá nhân
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Đăng nhập để xem và chỉnh sửa thông tin hồ sơ cá nhân của bạn trong Tổ 3.
          </p>
          {onRequireAuth && (
            <button
              type="button"
              onClick={onRequireAuth}
              className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold"
            >
              Đăng nhập ngay
            </button>
          )}
        </div>
      </div>
    );
  }

  if (activeMember) {
    const memberPosts = posts.filter(
      (p) =>
        p.authorId === activeMember.id ||
        p.authorId === activeMember.userId ||
        p.authorName === activeMember.name
    );
    const memberDocs = documents.filter(
      (d) =>
        d.authorId === activeMember.id ||
        d.authorId === activeMember.userId ||
        d.authorName === activeMember.name
    );
    const canEdit =
      user && (user.role === 'admin' || user.memberId === activeMember.id);
    const canChat =
      Boolean(onStartChat) &&
      Boolean(activeMember.userId) &&
      (!user || user.id !== activeMember.userId);

    return (
      <div className="space-y-8 pb-16 pt-8 max-w-4xl mx-auto">
        {!profileMode && (
          <button
            type="button"
            onClick={() => setSelectedId(null)}
            className="inline-flex items-center gap-2 text-sm font-semibold text-blue-600 dark:text-blue-400 hover:underline"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Quay lại danh sách thành viên Tổ 3</span>
          </button>
        )}

        {/* Personal Profile Card */}
        <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6">
            <div className="flex items-center gap-5">
              <div className="relative group shrink-0">
                <MemberAvatar
                  name={activeMember.name}
                  accentColor={activeMember.accentColor}
                  avatarUrl={activeMember.avatarUrl}
                  isOnline={
                    user && activeMember.userId ? onlineUserIds?.has(activeMember.userId) : undefined
                  }
                  size="xl"
                />
                {canEdit && (
                  <>
                    <input
                      ref={avatarInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleAvatarUpload}
                      className="hidden"
                    />
                    <button
                      type="button"
                      disabled={uploadingAvatar}
                      onClick={() => avatarInputRef.current?.click()}
                      title="Đổi ảnh đại diện"
                      aria-label="Đổi ảnh đại diện"
                      className="absolute -bottom-1.5 -right-1.5 p-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white shadow-md transition-colors"
                    >
                      {uploadingAvatar ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Camera className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </>
                )}
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mb-1">
                  <RoleBadge role={activeMember.systemRole} />
                  <span className="font-semibold text-blue-600 dark:text-blue-400">
                    {activeMember.role}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-num">{activeMember.studentCode}</span>
                  <span aria-hidden="true">·</span>
                  <span>Lớp 8C</span>
                </div>
                <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white">
                  {activeMember.name}
                </h1>
                <p className="text-sm text-violet-600 dark:text-violet-400 font-medium mt-1">
                  “{activeMember.motto}”
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 self-start">
              {canEdit && activeMember.avatarUrl && (
                <button
                  type="button"
                  onClick={handleRemoveAvatar}
                  className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-rose-400 text-xs font-medium text-slate-600 dark:text-slate-300"
                >
                  Gỡ ảnh đại diện
                </button>
              )}

              {canChat && (
                <button
                  type="button"
                  onClick={() => {
                    if (!user && onRequireAuth) {
                      onRequireAuth();
                      return;
                    }
                    if (activeMember.userId && onStartChat) {
                      onStartChat(activeMember.userId);
                    }
                  }}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>Nhắn tin 1–1</span>
                </button>
              )}

              {canEdit && !editing && (
                <button
                  type="button"
                  onClick={() => {
                    setEditName(activeMember.name);
                    setEditBio(activeMember.bio);
                    setEditMotto(activeMember.motto);
                    setEditSubjects(activeMember.subjects.join(', '));
                    setEditAccent(activeMember.accentColor);
                    profileAutoSave.resetStatus();
                    editingInitializedRef.current = true;
                    setEditing(true);
                  }}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-400 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                >
                  <Edit3 className="w-4 h-4" />
                  <span>Chỉnh sửa hồ sơ</span>
                </button>
              )}
            </div>
          </div>

          {editing ? (
            <form onSubmit={handleSaveProfile} className="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Mọi thay đổi được tự động lưu vĩnh viễn khi bạn chỉnh sửa.
                </p>
                <SaveStatusBadge
                  status={profileAutoSave.status}
                  errorMessage={profileAutoSave.errorMessage}
                  onRetry={profileAutoSave.retry}
                />
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Họ và tên hiển thị
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    value={editName}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEditName(val);
                      triggerEditFieldSave({ name: val });
                    }}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Môn học thế mạnh (ngăn cách dấu phẩy)
                  </label>
                  <input
                    type="text"
                    value={editSubjects}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEditSubjects(val);
                      triggerEditFieldSave({ subjectsText: val });
                    }}
                    placeholder="VD: Toán học, Tin học"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Phương châm học tập
                </label>
                <input
                  type="text"
                  value={editMotto}
                  onChange={(e) => {
                    const val = e.target.value;
                    setEditMotto(val);
                    triggerEditFieldSave({ motto: val });
                  }}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Giới thiệu bản thân
                </label>
                <textarea
                  rows={3}
                  value={editBio}
                  onChange={(e) => {
                    const val = e.target.value;
                    setEditBio(val);
                    triggerEditFieldSave({ bio: val });
                  }}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Màu sắc thẻ đại diện
                </label>
                <div className="flex flex-wrap gap-2">
                  {ACCENT_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setEditAccent(opt.id);
                        triggerEditFieldSave({ accentColor: opt.id });
                      }}
                      className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors ${
                        editAccent === opt.id
                          ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <span className={`w-2.5 h-2.5 rounded-full ${opt.dot}`} />
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-semibold"
                >
                  <Check className="w-4 h-4" />
                  <span>{saving ? 'Đang lưu...' : 'Lưu & Hoàn tất'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    editingInitializedRef.current = false;
                    setEditing(false);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  <X className="w-4 h-4" />
                  <span>Đóng</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-6 border-t border-slate-200 dark:border-slate-800">
              <div className="md:col-span-2 space-y-4">
                <div>
                  <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5">
                    Giới thiệu thành viên
                  </h2>
                  <p className="text-sm sm:text-base text-slate-700 dark:text-slate-300 leading-relaxed">
                    {activeMember.bio}
                  </p>
                </div>

                <div>
                  <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5">
                    Môn học thế mạnh
                  </h2>
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    {activeMember.subjects.join(' · ')}
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Award className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                  <span>Thành tích nổi bật</span>
                </h2>
                <ul className="space-y-1.5 text-sm text-slate-700 dark:text-slate-300">
                  {activeMember.achievements.map((ach, i) => (
                    <li key={i} className="leading-snug">
                      • {ach}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </section>

        {/* Personal Preferences Card (Own profile only) */}
        {user && user.memberId === activeMember.id && (
          <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Settings className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                  Cài đặt cá nhân (tự động đồng bộ tài khoản)
                </h2>
              </div>
              <SaveStatusBadge
                status={prefAutoSave.status}
                errorMessage={prefAutoSave.errorMessage}
                onRetry={prefAutoSave.retry}
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <label className="flex items-center justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                  Thông báo trực tiếp theo thời gian thực
                </span>
                <input
                  type="checkbox"
                  checked={prefs.realtimeToasts !== false}
                  onChange={() => handleTogglePreference('realtimeToasts')}
                  className="rounded border-slate-300 text-blue-600"
                />
              </label>

              <label className="flex items-center justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                  Âm thanh khi có tin nhắn mới
                </span>
                <input
                  type="checkbox"
                  checked={Boolean(prefs.soundAlerts)}
                  onChange={() => handleTogglePreference('soundAlerts')}
                  className="rounded border-slate-300 text-blue-600"
                />
              </label>

              <label className="flex items-center justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                  Hiển thị danh sách gọn
                </span>
                <input
                  type="checkbox"
                  checked={Boolean(prefs.compactView)}
                  onChange={() => handleTogglePreference('compactView')}
                  className="rounded border-slate-300 text-blue-600"
                />
              </label>
            </div>

            {onOpenChangePassword && (
              <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Bảo mật mật khẩu tài khoản
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Đổi mật khẩu đăng nhập bất kỳ lúc nào (yêu cầu xác nhận mật khẩu hiện tại).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenChangePassword}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-500 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
                >
                  <KeyRound className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Đổi mật khẩu</span>
                </button>
              </div>
            )}
          </section>
        )}

        {/* Member Contributions */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>Bài viết giao lưu ({memberPosts.length})</span>
            </h2>
            {memberPosts.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Thành viên chưa đăng bài viết giao lưu nào.
              </p>
            ) : (
              <div className="space-y-3 divide-y divide-slate-100 dark:divide-slate-800">
                {memberPosts.map((p) => (
                  <div key={p.id} className="pt-3 first:pt-0">
                    <p className="text-xs font-mono-num text-slate-400 mb-1">
                      {formatViDate(p.createdAt)}
                    </p>
                    <p className="text-sm text-slate-700 dark:text-slate-300 line-clamp-3">
                      {p.content}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-violet-600 dark:text-violet-400" />
              <span>Tài liệu đã chia sẻ ({memberDocs.length})</span>
            </h2>
            {memberDocs.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Chưa có tài liệu nào được chia sẻ bởi thành viên này.
              </p>
            ) : (
              <div className="space-y-3 divide-y divide-slate-100 dark:divide-slate-800">
                {memberDocs.map((d) => (
                  <div key={d.id} className="pt-3 first:pt-0">
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {d.subject} · {d.format} · {d.downloads} lượt tải
                    </p>
                    <p className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                      {d.title}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Thành viên Tổ 3 – Lớp 8C
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Danh sách {members.length} thành viên năng động, bấm vào từng thẻ để xem hồ sơ hoặc nhắn tin
          </p>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm tên, vai trò, môn học..."
            className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-12 text-center">
          <p className="font-semibold text-slate-900 dark:text-white">
            Không tìm thấy thành viên phù hợp
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {visibleMembers.map((member) => (
              <button
                key={member.id}
                type="button"
                onClick={() => openProfile(member)}
                className="text-left rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-600 p-6 transition-colors flex flex-col justify-between space-y-4"
              >
                <div className="space-y-4">
                  <div className="flex items-center gap-3.5">
                    <MemberAvatar
                      name={member.name}
                      accentColor={member.accentColor}
                      avatarUrl={member.avatarUrl}
                      isOnline={
                        user && member.userId ? onlineUserIds?.has(member.userId) : undefined
                      }
                      size="lg"
                    />
                  <div className="min-w-0">
                    <div className="mb-1">
                      <RoleBadge role={member.systemRole} />
                    </div>
                    <h2 className="font-display text-base font-bold text-slate-900 dark:text-white truncate">
                      {member.name}
                    </h2>
                    <p className="text-xs font-medium text-blue-600 dark:text-blue-400 truncate mt-0.5">
                      {member.role}
                    </p>
                    <p className="font-mono-num text-xs text-slate-400 mt-0.5">
                      {member.studentCode}
                    </p>
                  </div>
                </div>

                <p className="text-sm text-slate-600 dark:text-slate-300 line-clamp-3 leading-relaxed">
                  {member.bio}
                </p>
              </div>

              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="truncate">{member.subjects.slice(0, 2).join(' · ')}</span>
                <span className="font-semibold text-blue-600 dark:text-blue-400 shrink-0 ml-2">
                  Hồ sơ →
                </span>
              </div>
            </button>
          ))}
          </div>

          {filtered.length > visibleMembers.length && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + 16)}
                className="px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-500 text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                Xem thêm thành viên ({filtered.length - visibleMembers.length} thành viên còn lại)
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

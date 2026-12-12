import { lazy, Suspense, useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  Bot,
  Sun,
  Moon,
  LogOut,
  User,
  Menu,
  X,
  CheckCircle2,
  AlertCircle,
  Shield,
  Award,
  MessageCircle,
  UserCircle,
  WifiOff,
  KeyRound,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { BrandLogoMark, MemberAvatar, RoleBadge } from './components/BrandMark';
import { AuthModal } from './components/AuthModal';
import { ChangePasswordModal } from './components/ChangePasswordModal';
import { AIAssistantDrawer } from './components/AIAssistantDrawer';
import { VoiceCallOverlay } from './components/VoiceCallOverlay';
import { useOnlineStatus } from './hooks/useAutoSave';
import { usePresence } from './hooks/usePresence';
import { useVoiceCall } from './hooks/useVoiceCall';
import { HomePage } from './pages/HomePage';
import {
  apiGet,
  apiUrl,
  clearAuthSession,
  getAuthToken,
  isAuthHttpError,
  isNetworkFailure,
  refreshAccessTokenSafe,
  setAuthToken,
  subscribeAuthSync,
} from './lib/api';
import { getCachedPublicData, invalidatePublicCache, setCachedPublicData } from './lib/cache';
import {
  flushOfflineQueue,
  getOfflineQueueCount,
  subscribeOfflineQueue,
} from './lib/offlineQueue';
import { startSilentRepublishSync } from './lib/republishSync';
import { getSupabaseClient } from './lib/supabase';

const AnnouncementsPage = lazy(() =>
  import('./pages/AnnouncementsPage').then((m) => ({ default: m.AnnouncementsPage }))
);
const FeedPage = lazy(() => import('./pages/FeedPage').then((m) => ({ default: m.FeedPage })));
const MessagesPage = lazy(() =>
  import('./pages/MessagesPage').then((m) => ({ default: m.MessagesPage }))
);
const MembersPage = lazy(() =>
  import('./pages/MembersPage').then((m) => ({ default: m.MembersPage }))
);
const DocumentsPage = lazy(() =>
  import('./pages/DocumentsPage').then((m) => ({ default: m.DocumentsPage }))
);
const GalleryPage = lazy(() =>
  import('./pages/GalleryPage').then((m) => ({ default: m.GalleryPage }))
);
const LeaderPage = lazy(() =>
  import('./pages/LeaderPage').then((m) => ({ default: m.LeaderPage }))
);
const AdminPage = lazy(() => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage })));

function PageSkeleton() {
  return (
    <div className="py-12 space-y-6">
      <div className="h-24 rounded-2xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse" />
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        {[0, 1, 2].map((idx) => (
          <div
            key={idx}
            className="h-44 rounded-2xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse"
          />
        ))}
      </div>
    </div>
  );
}
import type {
  Announcement,
  AuthUser,
  GalleryItem,
  MemberProfile,
  PageId,
  Post,
  PublicStats,
  StudyDocument,
} from './types';

export default function App() {
  const [page, setPage] = useState<PageId>('home');
  const [chatPeerId, setChatPeerId] = useState<string | null>(null);
  const [darkMode, setDarkMode] = useState<boolean>(true);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);

  const [user, setUser] = useState<AuthUser | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [changePasswordModalOpen, setChangePasswordModalOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiInitialPrompt, setAiInitialPrompt] = useState<string | undefined>(undefined);

  const [stats, setStats] = useState<PublicStats>({
    totalMembers: 8,
    totalAnnouncements: 0,
    pinnedAnnouncements: 0,
    totalPosts: 0,
    totalComments: 0,
    totalDocuments: 0,
    totalDownloads: 0,
    totalPhotos: 0,
  });
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [members, setMembers] = useState<MemberProfile[]>([]);
  const [documents, setDocuments] = useState<StudyDocument[]>([]);
  const [gallery, setGallery] = useState<GalleryItem[]>([]);
  const [loadingData, setLoadingData] = useState(true);
  const isOnline = useOnlineStatus();
  const [wasOffline, setWasOffline] = useState(false);
  const [pendingQueueCount, setPendingQueueCount] = useState(0);
  const [syncingQueue, setSyncingQueue] = useState(false);
  const [unconfiguredServerless, setUnconfiguredServerless] = useState(false);
  const { onlineUserIds, lastSeenMap } = usePresence(user, isOnline);

  const [toast, setToast] = useState<{
    id: number;
    message: string;
    type: 'success' | 'error';
  } | null>(null);

  const showToast = useCallback((message: string, type: 'success' | 'error' = 'success') => {
    const id = Date.now();
    setToast({ id, message, type });
    setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, 3600);
  }, []);

  const {
    callState,
    remoteAudioRef,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
    retryRemoteAudioPlayback,
    dismissCallBanner,
  } = useVoiceCall(user, showToast);

  const isVoiceCallActive =
    callState.connectionPhase !== 'idle' && callState.connectionPhase !== 'ended';

  const navItems = useMemo<Array<{ id: PageId; label: string }>>(() => {
    const base: Array<{ id: PageId; label: string }> = [
      { id: 'home', label: 'Trang chủ' },
      { id: 'announcements', label: 'Thông báo' },
      { id: 'feed', label: 'Giao lưu' },
    ];
    if (user) {
      base.push({ id: 'messages', label: 'Tin nhắn' });
    }
    base.push(
      { id: 'documents', label: 'Tài liệu' },
      { id: 'members', label: 'Thành viên' },
      { id: 'gallery', label: 'Thư viện' }
    );
    if (user?.role === 'leader') {
      base.push({ id: 'leader', label: 'Quản lý tổ' });
    } else if (user?.role === 'admin') {
      base.push({ id: 'admin', label: 'Quản trị' });
    }
    return base;
  }, [user]);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [darkMode]);

  const refreshAll = useCallback(
    async (options?: { allowCache?: boolean }) => {
      try {
        if (!options?.allowCache) {
          invalidatePublicCache();
        }
        const cachedStats = options?.allowCache ? getCachedPublicData<PublicStats>('public:stats') : null;
        const cachedAnn = options?.allowCache
          ? getCachedPublicData<Announcement[]>('public:announcements')
          : null;
        const cachedMembers = options?.allowCache
          ? getCachedPublicData<MemberProfile[]>('public:members')
          : null;
        const cachedDocs = options?.allowCache
          ? getCachedPublicData<StudyDocument[]>('public:documents')
          : null;
        const cachedGallery = options?.allowCache
          ? getCachedPublicData<GalleryItem[]>('public:gallery')
          : null;

        if (cachedStats && cachedAnn && cachedMembers && cachedDocs && cachedGallery) {
          setStats(cachedStats);
          setAnnouncements(cachedAnn);
          setMembers(cachedMembers);
          setDocuments(cachedDocs);
          setGallery(cachedGallery);
        }

        const [s, a, p, m, d, g] = await Promise.all([
          apiGet<PublicStats>('/api/stats'),
          apiGet<Announcement[]>('/api/announcements'),
          apiGet<Post[]>('/api/posts'),
          apiGet<MemberProfile[]>('/api/members'),
          apiGet<StudyDocument[]>('/api/documents'),
          apiGet<GalleryItem[]>('/api/gallery'),
        ]);
        if (
          !s ||
          typeof s !== 'object' ||
          !Array.isArray(a) ||
          !Array.isArray(p) ||
          !Array.isArray(m) ||
          !Array.isArray(d) ||
          !Array.isArray(g)
        ) {
          throw new Error('Dữ liệu nhận về từ máy chủ không hợp lệ.');
        }
        setCachedPublicData('public:stats', s);
        setCachedPublicData('public:announcements', a);
        setCachedPublicData('public:members', m);
        setCachedPublicData('public:documents', d);
        setCachedPublicData('public:gallery', g);
        setStats(s);
        setAnnouncements(a);
        setPosts(p);
        setMembers(m);
        setDocuments(d);
        setGallery(g);
      } catch (err: any) {
        if (!options?.allowCache || announcements.length === 0) {
          showToast(err?.message || 'Không thể tải dữ liệu từ máy chủ.', 'error');
        }
      } finally {
        setLoadingData(false);
      }
    },
    [showToast, announcements.length]
  );

  useEffect(() => {
    void refreshAll({ allowCache: true });
    fetch(apiUrl('/api/health'), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((health) => {
        if (health?.storageMode === 'unconfigured-serverless') {
          setUnconfiguredServerless(true);
        }
      })
      .catch(() => {});
  }, [refreshAll]);

  // Hydrate persistent Auth session across reloads/tab closes & sync login/logout across tabs
  useEffect(() => {
    let cancelled = false;
    let unsubscribeAuth: (() => void) | undefined;

    const hydrateCurrentSession = async () => {
      const supabase = await getSupabaseClient();
      if (cancelled) return;

      if (!supabase) {
        const localToken = getAuthToken();
        if (!localToken) {
          setUser(null);
          return;
        }
        try {
          const me = await apiGet<{ user: AuthUser }>('/api/auth/me');
          if (!cancelled && me?.user) {
            setUser(me.user);
          }
        } catch (err) {
          if (!cancelled && isAuthHttpError(err)) {
            await clearAuthSession({ broadcast: false });
            setUser(null);
          }
        }
        return;
      }

      let { data } = await supabase.auth.getSession();
      let accessToken = data.session?.access_token || null;

      // If session token is near expiry or missing, try silent refreshSession before giving up
      const expiresAtMs = data.session?.expires_at ? data.session.expires_at * 1000 : 0;
      if (accessToken && expiresAtMs > 0 && expiresAtMs - Date.now() < 60_000) {
        const refreshed = await refreshAccessTokenSafe();
        if (refreshed) accessToken = refreshed;
      }

      if (accessToken) {
        setAuthToken(accessToken);
        try {
          const me = await apiGet<{ user: AuthUser }>('/api/auth/me');
          if (!cancelled && me?.user) {
            setUser(me.user);
          }
        } catch (err) {
          if (!cancelled && isAuthHttpError(err)) {
            await clearAuthSession({ broadcast: false });
            setUser(null);
            showToast(
              'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại — tài khoản và dữ liệu của bạn vẫn được giữ nguyên.',
              'error'
            );
          } else if (!cancelled && isNetworkFailure(err)) {
            // Keep session intact while offline or reconnecting
          }
          // Preserve session on transient 5xx/rollover errors during Republish
        }
      } else {
        setAuthToken(null);
        setUser(null);
      }
    };

    void (async () => {
      await hydrateCurrentSession();
      const supabase = await getSupabaseClient();
      if (!supabase || cancelled) return;

      const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT') {
          setAuthToken(null);
          setUser(null);
        } else if (event === 'TOKEN_REFRESHED' && session?.access_token) {
          setAuthToken(session.access_token);
        } else if (event === 'SIGNED_IN' && session?.access_token) {
          setAuthToken(session.access_token);
          void hydrateCurrentSession();
        }
      });
      unsubscribeAuth = () => listener.subscription.unsubscribe();
    })();

    const unsubscribeCrossTab = subscribeAuthSync((action) => {
      if (cancelled) return;
      if (action === 'SIGNED_OUT') {
        void clearAuthSession({ broadcast: false }).then(() => {
          if (!cancelled) {
            setUser(null);
            setChatPeerId(null);
            setPage((curr) =>
              curr === 'admin' || curr === 'leader' || curr === 'profile' || curr === 'messages'
                ? 'home'
                : curr
            );
          }
        });
      } else if (action === 'SIGNED_IN' || action === 'TOKEN_REFRESHED') {
        void hydrateCurrentSession();
      }
    });

    return () => {
      cancelled = true;
      if (unsubscribeAuth) unsubscribeAuth();
      unsubscribeCrossTab();
    };
  }, []);

  const userRef = useRef(user);
  userRef.current = user;

  const runOfflineQueueFlush = useCallback(
    async (targetUserId?: string) => {
      const uid = targetUserId || userRef.current?.id;
      if (!uid) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (getOfflineQueueCount(uid) === 0) {
        setPendingQueueCount(0);
        return;
      }
      setSyncingQueue(true);
      try {
        const res = await flushOfflineQueue(uid);
        setPendingQueueCount(res.remaining);
        if (res.flushed > 0) {
          await refreshAll({ allowCache: false });
          showToast(`Đã đồng bộ ${res.flushed} thay đổi đang chờ lên máy chủ.`, 'success');
        }
        if (res.discarded.length > 0) {
          showToast(
            `Có ${res.discarded.length} mục chờ đồng bộ không thể áp dụng: ${res.discarded[0].reason}`,
            'error'
          );
        }
      } finally {
        setSyncingQueue(false);
      }
    },
    [refreshAll, showToast]
  );

  useEffect(() => {
    const uid = user?.id;
    setPendingQueueCount(getOfflineQueueCount(uid));
    if (!uid) return;
    const unsubscribe = subscribeOfflineQueue(uid, setPendingQueueCount);
    if (isOnline && getOfflineQueueCount(uid) > 0) {
      void runOfflineQueueFlush(uid);
    }
    return unsubscribe;
  }, [user?.id, isOnline, runOfflineQueueFlush]);

  // Auto-resync data and flush offline queue when reconnecting from offline state
  useEffect(() => {
    if (!isOnline) {
      setWasOffline(true);
    } else if (wasOffline) {
      setWasOffline(false);
      refreshAll();
      if (user) {
        void runOfflineQueueFlush(user.id);
        apiGet<{ user: AuthUser }>('/api/auth/me')
          .then((me) => {
            if (me?.user) setUser(me.user);
          })
          .catch(() => {});
      }
      showToast('Đã kết nối lại Internet — Dữ liệu đang được đồng bộ.', 'success');
    }
  }, [isOnline, wasOffline, refreshAll, user, showToast, runOfflineQueueFlush]);

  // Silent background data synchronization when app is republished or server revision updates
  useEffect(() => {
    const onRepublishSync = () => {
      void runOfflineQueueFlush();
    };
    window.addEventListener('to3:republish-sync', onRepublishSync);
    const stopSync = startSilentRepublishSync({
      onResyncData: () => refreshAll({ allowCache: false }),
      onResyncSession: async () => {
        if (!userRef.current) return;
        try {
          const me = await apiGet<{ user: AuthUser }>('/api/auth/me');
          if (!me?.user) return;
          if (me.user.locked) {
            await clearAuthSession();
            setUser(null);
            showToast('Tài khoản của bạn đã bị Quản trị viên khóa.', 'error');
            return;
          }
          setUser(me.user);
        } catch (err) {
          if (isAuthHttpError(err)) {
            await clearAuthSession({ broadcast: false });
            setUser(null);
            showToast(
              'Phiên đăng nhập đã hết hạn sau cập nhật. Vui lòng đăng nhập lại — mọi dữ liệu của bạn vẫn được bảo toàn.',
              'error'
            );
          }
          // Keep current session state on transient restart/5xx/network errors
        }
      },
    });
    return () => {
      window.removeEventListener('to3:republish-sync', onRepublishSync);
      stopSync();
    };
  }, [refreshAll, showToast, runOfflineQueueFlush]);

  // Supabase Realtime sync for announcements, posts, comments, members, documents, gallery, and active user's profile/role
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cleanupChannel: (() => void) | undefined;

    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (active) refreshAll();
      }, 250);
    };

    const syncCurrentUserIfNeeded = (payload: { new?: Record<string, unknown>; old?: Record<string, unknown> }) => {
      scheduleRefresh();
      const changedId = (payload.new?.id || payload.old?.id) as string | undefined;
      if (user && changedId === user.id) {
        apiGet<{ user: AuthUser }>('/api/auth/me')
          .then((me) => {
            if (!active || !me?.user) return;
            if (me.user.locked) {
              clearAuthSession();
              setUser(null);
              showToast('Tài khoản của bạn đã bị Quản trị viên khóa.', 'error');
              return;
            }
            if (me.user.role !== user.role) {
              showToast(
                `Quyền tài khoản của bạn đã được cập nhật thành [${me.user.role.toUpperCase()}].`,
                'success'
              );
            }
            setUser(me.user);
          })
          .catch((err) => {
            if (!active) return;
            if (isAuthHttpError(err)) {
              void clearAuthSession({ broadcast: false });
              setUser(null);
            }
          });
      }
    };

    (async () => {
      const supabase = await getSupabaseClient();
      if (!supabase || !active) return;

      const channel = supabase
        .channel('to3-connect-portal-sync')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'announcements' }, scheduleRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'posts' }, scheduleRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'post_comments' }, scheduleRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'members' }, scheduleRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'documents' }, scheduleRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'gallery' }, scheduleRefresh)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, syncCurrentUserIfNeeded)
        .subscribe();

      cleanupChannel = () => {
        supabase.removeChannel(channel);
      };
    })();

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      if (cleanupChannel) cleanupChannel();
    };
  }, [refreshAll, user, showToast]);

  const navigateTo = useCallback(
    (target: PageId) => {
      if (target === 'leader' && user?.role !== 'leader' && user?.role !== 'admin') {
        showToast('Chỉ Tổ trưởng [LEADER] hoặc Quản trị viên mới có thể mở trang này.', 'error');
        setPage('home');
        return;
      }
      if (target === 'admin' && user && user.role !== 'admin') {
        showToast('Tài khoản của bạn không có quyền Quản trị viên [ADMIN].', 'error');
        setPage('home');
        return;
      }
      setPage(target);
      setMobileNavOpen(false);
      setAccountMenuOpen(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    [user, showToast]
  );

  const handleAuthSuccess = useCallback(
    (loggedInUser: AuthUser) => {
      setUser(loggedInUser);
      refreshAll();
      void runOfflineQueueFlush(loggedInUser.id);
      if (loggedInUser.role === 'admin') {
        setPage('admin');
      } else if (loggedInUser.role === 'leader') {
        setPage('leader');
      } else {
        setPage((curr) => (curr === 'admin' || curr === 'leader' ? 'home' : curr));
      }
    },
    [refreshAll, runOfflineQueueFlush]
  );

  const handleStartChat = useCallback((peerUserId: string) => {
    setChatPeerId(peerUserId);
    setPage('messages');
    setMobileNavOpen(false);
    setAccountMenuOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const openAI = (prompt?: string) => {
    setAiInitialPrompt(prompt);
    setAiOpen(true);
  };

  const handleLogout = async () => {
    await clearAuthSession({ broadcast: true });
    setUser(null);
    setChatPeerId(null);
    setAccountMenuOpen(false);
    setPage((curr) =>
      curr === 'admin' || curr === 'leader' || curr === 'profile' || curr === 'messages'
        ? 'home'
        : curr
    );
    showToast('Đã đăng xuất khỏi tài khoản.', 'success');
  };

  return (
    <MotionConfig reducedMotion="user">
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200">
      {/* Top Bar: Clean 3-Zone Contract */}
      <header className="sticky top-0 z-30 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-6">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => navigateTo('home')}
            className="inline-flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 focus:outline-none"
          >
            <BrandLogoMark className="w-7 h-7" />
            <span className="font-display text-lg font-extrabold tracking-tight text-slate-900 dark:text-white">
              TỔ 3 CONNECT
            </span>
          </button>

          {/* Zone 2: Concise single-line navigation links */}
          <nav
            aria-label="Điều hướng chính"
            className="hidden lg:flex items-center gap-4 xl:gap-5 text-[13px] xl:text-sm font-semibold"
          >
            {navItems.map((item) => {
              const active = page === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  className={`relative py-1.5 transition-colors duration-200 whitespace-nowrap shrink-0 ${
                    active
                      ? 'text-blue-600 dark:text-blue-400'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <span>{item.label}</span>
                  {active && (
                    <motion.span
                      layoutId="main-nav-underline"
                      transition={{ type: 'spring', stiffness: 320, damping: 32, mass: 0.8 }}
                      className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-blue-600 dark:bg-blue-400"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Theme Switch & Primary Action */}
          <div className="flex items-center gap-2 shrink-0 relative">
            <button
              type="button"
              role="switch"
              aria-checked={!darkMode}
              onClick={() => setDarkMode((d) => !d)}
              title={darkMode ? 'Bật chế độ Sáng' : 'Quay lại chế độ Tối'}
              aria-label={darkMode ? 'Bật chế độ Sáng' : 'Quay lại chế độ Tối'}
              className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-900 hover:border-blue-500 dark:hover:border-blue-400 transition-colors shrink-0"
            >
              <span
                className={`relative inline-flex h-5 w-9 items-center rounded-lg transition-colors duration-200 ${
                  !darkMode ? 'bg-amber-400' : 'bg-slate-700'
                }`}
              >
                <motion.span
                  layout
                  transition={{ type: 'spring', stiffness: 500, damping: 32 }}
                  className={`inline-flex h-4 w-4 items-center justify-center rounded-md bg-white shadow-xs ${
                    !darkMode ? 'translate-x-4.5 text-amber-500' : 'translate-x-0.5 text-violet-600'
                  }`}
                >
                  <AnimatePresence mode="wait" initial={false}>
                    <motion.span
                      key={darkMode ? 'moon' : 'sun'}
                      initial={{ opacity: 0, rotate: -45, scale: 0.7 }}
                      animate={{ opacity: 1, rotate: 0, scale: 1 }}
                      exit={{ opacity: 0, rotate: 45, scale: 0.7 }}
                      transition={{ duration: 0.14 }}
                      className="inline-flex items-center justify-center"
                    >
                      {darkMode ? <Moon className="w-2.5 h-2.5" /> : <Sun className="w-2.5 h-2.5" />}
                    </motion.span>
                  </AnimatePresence>
                </motion.span>
              </span>
              <span className="hidden md:inline text-xs font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap">
                {darkMode ? 'Tối' : 'Sáng'}
              </span>
            </button>

            {user ? (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setAccountMenuOpen((o) => !o)}
                  className="inline-flex items-center gap-2 pl-2 pr-3 py-1.5 rounded-xl bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  {user.avatarUrl ? (
                    <MemberAvatar
                      name={user.name}
                      avatarUrl={user.avatarUrl}
                      accentColor={user.accentColor || 'blue'}
                      size="sm"
                    />
                  ) : (
                    <User className="w-3.5 h-3.5 ml-1" />
                  )}
                  <span className="max-w-[110px] truncate">{user.name}</span>
                  <span className="hidden sm:inline font-mono text-[10px] uppercase opacity-90">
                    [{user.role}]
                  </span>
                </button>

                <AnimatePresence>
                  {accountMenuOpen && (
                    <motion.div
                      initial={{ opacity: 0, y: -6, scale: 0.96 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -6, scale: 0.96 }}
                      transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                      className="origin-top-right absolute right-0 mt-2 w-64 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl py-2 z-40"
                    >
                    <div className="px-4 py-2.5 border-b border-slate-100 dark:border-slate-800 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                          {user.name}
                        </p>
                        <RoleBadge role={user.role} />
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {user.username || user.email}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => navigateTo('profile')}
                      className="w-full text-left px-4 py-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                    >
                      <UserCircle className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                      <span>Hồ sơ cá nhân</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        setChangePasswordModalOpen(true);
                      }}
                      className="w-full text-left px-4 py-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                    >
                      <KeyRound className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                      <span>Đổi mật khẩu</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => navigateTo('messages')}
                      className="w-full text-left px-4 py-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                    >
                      <MessageCircle className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                      <span>Tin nhắn riêng 1–1</span>
                    </button>

                    {(user.role === 'leader' || user.role === 'admin') && (
                      <button
                        type="button"
                        onClick={() => navigateTo('leader')}
                        className="w-full text-left px-4 py-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                      >
                        <Award className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                        <span>Cổng Tổ trưởng (Leader)</span>
                      </button>
                    )}

                    {user.role === 'admin' && (
                      <button
                        type="button"
                        onClick={() => navigateTo('admin')}
                        className="w-full text-left px-4 py-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                      >
                        <Shield className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                        <span>Cổng Quản trị (Admin)</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setDarkMode((d) => !d);
                        setAccountMenuOpen(false);
                      }}
                      className="w-full text-left px-4 py-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                    >
                      {darkMode ? (
                        <Sun className="w-4 h-4 text-amber-500" />
                      ) : (
                        <Moon className="w-4 h-4 text-violet-600" />
                      )}
                      <span>{darkMode ? 'Chế độ Sáng' : 'Chế độ Tối'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleLogout}
                      className="w-full text-left px-4 py-2.5 text-sm text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 flex items-center gap-2"
                    >
                      <LogOut className="w-4 h-4" />
                      <span>Đăng xuất</span>
                    </button>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                Đăng nhập
              </button>
            )}

            <button
              type="button"
              onClick={() => setMobileNavOpen((v) => !v)}
              className="lg:hidden p-2 rounded-xl border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200"
              aria-label="Mở menu điều hướng"
            >
              {mobileNavOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {/* Mobile Drawer */}
        <AnimatePresence>
          {mobileNavOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="lg:hidden overflow-hidden border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
            >
              <div className="px-4 py-4 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  {navItems.map((item) => {
                    const active = page === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => navigateTo(item.id)}
                        className={`relative text-left px-3.5 py-2.5 rounded-xl text-sm font-semibold transition-colors duration-200 ${
                          active
                            ? 'text-blue-600 dark:text-blue-400'
                            : 'text-slate-700 dark:text-slate-200'
                        }`}
                      >
                        {active && (
                          <motion.span
                            layoutId="mobile-nav-pill"
                            transition={{ type: 'spring', stiffness: 320, damping: 32, mass: 0.8 }}
                            className="absolute inset-0 rounded-xl bg-blue-50 dark:bg-blue-950/60"
                          />
                        )}
                        <span className="relative z-10">{item.label}</span>
                      </button>
                    );
                  })}
                  {user && (
                    <button
                      type="button"
                      onClick={() => navigateTo('profile')}
                      className={`text-left px-3.5 py-2.5 rounded-xl text-sm font-semibold ${
                        page === 'profile'
                          ? 'bg-blue-50 text-blue-600 dark:bg-blue-950/60 dark:text-blue-400'
                          : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      Hồ sơ cá nhân
                    </button>
                  )}
                  {!user && (
                    <button
                      type="button"
                      onClick={() => navigateTo('admin')}
                      className={`text-left px-3.5 py-2.5 rounded-xl text-sm font-semibold ${
                        page === 'admin'
                          ? 'bg-blue-50 text-blue-600 dark:bg-blue-950/60 dark:text-blue-400'
                          : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      Cổng Admin
                    </button>
                  )}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </header>

      <AnimatePresence>
        {unconfiguredServerless && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2 }}
            role="status"
            className="overflow-hidden bg-rose-50 dark:bg-rose-950/70 border-b border-rose-200 dark:border-rose-800"
          >
            <div className="px-4 py-2 text-center text-xs font-medium text-rose-800 dark:text-rose-200 flex items-center justify-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Cảnh báo lưu trữ: Môi trường serverless chưa được cấu hình biến môi trường Supabase, dữ liệu mới có thể không được lưu bền vững.
              </span>
            </div>
          </motion.div>
        )}
        {!isOnline && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2 }}
            role="alert"
            className="overflow-hidden bg-amber-50 dark:bg-amber-950/70 border-b border-amber-200 dark:border-amber-800"
          >
            <div className="px-4 py-2.5 text-center text-xs font-medium text-amber-800 dark:text-amber-200 flex items-center justify-center gap-2">
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>
                Mất kết nối Internet — Dữ liệu đang nhập của bạn vẫn được giữ nguyên
                {pendingQueueCount > 0 ? ` (${pendingQueueCount} thay đổi đang chờ đồng bộ)` : ''} và sẽ tự đồng bộ khi có mạng lại.
              </span>
            </div>
          </motion.div>
        )}
        {isOnline && pendingQueueCount > 0 && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2 }}
            role="status"
            className="overflow-hidden bg-blue-50 dark:bg-blue-950/70 border-b border-blue-200 dark:border-blue-800"
          >
            <div className="px-4 py-2 text-center text-xs font-medium text-blue-800 dark:text-blue-200 flex items-center justify-center gap-3">
              <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${syncingQueue ? 'animate-spin' : ''}`} />
              <span>
                Còn {pendingQueueCount} thay đổi đã lưu ngoại tuyến đang chờ đồng bộ lên máy chủ.
              </span>
              <button
                type="button"
                disabled={syncingQueue}
                onClick={() => void runOfflineQueueFlush()}
                className="px-2.5 py-0.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold"
              >
                {syncingQueue ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8">
        {loadingData ? (
          <div className="py-20 space-y-6">
            <div className="h-64 rounded-2xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse" />
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className="h-28 rounded-2xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse"
                />
              ))}
            </div>
          </div>
        ) : (
          <Suspense fallback={<PageSkeleton />}>
            <AnimatePresence mode="wait">
              <motion.div
                key={page}
                initial={{ opacity: 0, y: 6 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] },
                }}
                exit={{
                  opacity: 0,
                  y: -4,
                  transition: { duration: 0.14, ease: [0.4, 0, 1, 1] },
                }}
              >
                {page === 'home' && (
                  <HomePage
                    user={user}
                    stats={stats}
                    announcements={announcements}
                    gallery={gallery}
                    onNavigate={navigateTo}
                    onOpenAI={openAI}
                  />
                )}
                {page === 'announcements' && (
                  <AnnouncementsPage
                    user={user}
                    announcements={announcements}
                    onRefresh={refreshAll}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onToast={showToast}
                  />
                )}
                {page === 'feed' && (
                  <FeedPage
                    user={user}
                    posts={posts}
                    onRefresh={refreshAll}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onToast={showToast}
                  />
                )}
                {page === 'messages' && (
                  <MessagesPage
                    user={user}
                    initialPeerId={chatPeerId}
                    onlineUserIds={onlineUserIds}
                    lastSeenMap={lastSeenMap}
                    voiceCallActive={isVoiceCallActive}
                    onStartVoiceCall={(peer) => void startCall(peer)}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onToast={showToast}
                  />
                )}
                {page === 'members' && (
                  <MembersPage
                    user={user}
                    members={members}
                    posts={posts}
                    documents={documents}
                    onlineUserIds={onlineUserIds}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onStartChat={handleStartChat}
                    onOpenChangePassword={() => setChangePasswordModalOpen(true)}
                    onUserUpdated={(updatedUser) => setUser(updatedUser)}
                    onRefresh={refreshAll}
                    onToast={showToast}
                  />
                )}
                {page === 'profile' && (
                  <MembersPage
                    user={user}
                    members={members}
                    posts={posts}
                    documents={documents}
                    profileMode
                    onlineUserIds={onlineUserIds}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onOpenChangePassword={() => setChangePasswordModalOpen(true)}
                    onUserUpdated={(updatedUser) => setUser(updatedUser)}
                    onRefresh={refreshAll}
                    onToast={showToast}
                  />
                )}
                {page === 'documents' && (
                  <DocumentsPage
                    user={user}
                    documents={documents}
                    onRefresh={refreshAll}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onToast={showToast}
                  />
                )}
                {page === 'gallery' && (
                  <GalleryPage
                    user={user}
                    gallery={gallery}
                    onRefresh={refreshAll}
                    onRequireAuth={() => setAuthModalOpen(true)}
                    onToast={showToast}
                  />
                )}
                {page === 'leader' && (
                  <LeaderPage
                    user={user}
                    stats={stats}
                    announcements={announcements}
                    posts={posts}
                    onRefresh={refreshAll}
                    onToast={showToast}
                  />
                )}
                {page === 'admin' && (
                  <AdminPage
                    user={user}
                    stats={stats}
                    announcements={announcements}
                    posts={posts}
                    members={members}
                    documents={documents}
                    onAuthUser={handleAuthSuccess}
                    onRefresh={refreshAll}
                    onToast={showToast}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </Suspense>
        )}
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="font-display text-sm font-bold text-slate-900 dark:text-white">
              TỔ 3 CONNECT · Tập thể Tổ 3 Lớp 8C
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              “Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!”
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs font-medium text-slate-600 dark:text-slate-400">
            <button
              type="button"
              onClick={() => navigateTo('announcements')}
              className="hover:text-blue-600 dark:hover:text-blue-400"
            >
              Thông báo
            </button>
            <button
              type="button"
              onClick={() => navigateTo('documents')}
              className="hover:text-blue-600 dark:hover:text-blue-400"
            >
              Tài liệu
            </button>
            {(!user || user.role === 'admin') && (
              <button
                type="button"
                onClick={() => navigateTo('admin')}
                className="hover:text-blue-600 dark:hover:text-blue-400"
              >
                Quản trị Tổ 3
              </button>
            )}
            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              className="hover:text-blue-600 dark:hover:text-blue-400"
            >
              {darkMode ? 'Giao diện Sáng' : 'Giao diện Tối'}
            </button>
          </div>
        </div>
      </footer>

      {/* Floating Quick Action Dock (Theme + T3 AI Assistant) */}
      <div className="fixed bottom-5 right-5 z-40 flex items-center gap-2">
        <motion.button
          type="button"
          whileHover={{ y: -2 }}
          whileTap={{ scale: 0.94 }}
          onClick={() => setDarkMode((d) => !d)}
          className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg text-slate-700 dark:text-slate-200 hover:border-blue-500 transition-colors"
          aria-label={darkMode ? 'Chuyển sang chế độ Sáng' : 'Chuyển sang chế độ Tối'}
          title={darkMode ? 'Chế độ Sáng' : 'Chế độ Tối'}
        >
          {darkMode ? <Sun className="w-5 h-5 text-amber-500" /> : <Moon className="w-5 h-5 text-violet-600" />}
        </motion.button>

        <motion.button
          type="button"
          whileHover={{ y: -2, scale: 1.02 }}
          whileTap={{ scale: 0.96 }}
          onClick={() => openAI()}
          className="inline-flex items-center gap-2 px-4 py-3 rounded-xl bg-gradient-to-r from-blue-600 to-violet-600 hover:from-blue-700 hover:to-violet-700 text-white text-sm font-semibold shadow-lg whitespace-nowrap"
        >
          <Bot className="w-5 h-5" />
          <span>T3 AI Assistant</span>
        </motion.button>
      </div>

      {/* Toast Notification */}
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.id}
            initial={{ opacity: 0, y: 16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.96 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            role="status"
            className={`fixed bottom-20 right-5 z-50 flex items-center gap-2.5 px-4 py-3 rounded-xl border shadow-xl text-sm font-medium max-w-sm ${
              toast.type === 'error'
                ? 'bg-rose-50 dark:bg-rose-950 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                : 'bg-white dark:bg-slate-900 border-blue-200 dark:border-blue-800 text-slate-900 dark:text-white'
            }`}
          >
            {toast.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
            )}
            <span>{toast.message}</span>
          </motion.div>
        )}
      </AnimatePresence>

      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={handleAuthSuccess}
        onOpenAdminPortal={() => navigateTo('admin')}
        onToast={showToast}
      />

      <ChangePasswordModal
        open={changePasswordModalOpen}
        user={user}
        onClose={() => setChangePasswordModalOpen(false)}
        onToast={showToast}
      />

      <AIAssistantDrawer
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        initialPrompt={aiInitialPrompt}
        user={user}
        onUserUpdated={(updatedUser) => setUser(updatedUser)}
      />

      {user && (
        <VoiceCallOverlay
          currentUserId={user.id}
          callState={callState}
          remoteAudioRef={remoteAudioRef}
          onAccept={() => void acceptCall()}
          onReject={() => void rejectCall()}
          onEnd={() => void endCall()}
          onToggleMute={toggleMute}
          onRetryAudio={() => void retryRemoteAudioPlayback()}
          onDismiss={dismissCallBanner}
        />
      )}
    </div>
    </MotionConfig>
  );
}

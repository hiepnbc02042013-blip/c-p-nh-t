import { useEffect, useRef, useState } from 'react';
import { Film, Image as ImageIcon, Play } from 'lucide-react';
import type { UserRole } from '../types';

export function BrandLogoMark({ className = 'w-7 h-7' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect width="36" height="36" rx="9" className="fill-blue-600 dark:fill-blue-500" />
      <path
        d="M9.5 13.5C9.5 12.1193 10.6193 11 12 11H16.5C17.3284 11 18 11.6716 18 12.5V25C18 24.1716 17.3284 23.5 16.5 23.5H11C10.1716 23.5 9.5 22.8284 9.5 22V13.5Z"
        className="fill-white/95"
      />
      <path
        d="M26.5 13.5C26.5 12.1193 25.3807 11 24 11H19.5C18.6716 11 18 11.6716 18 12.5V25C18 24.1716 18.6716 23.5 19.5 23.5H25C25.8284 23.5 26.5 22.8284 26.5 22V13.5Z"
        className="fill-violet-200 dark:fill-violet-100"
      />
      <circle cx="18" cy="8.5" r="2" className="fill-white" />
    </svg>
  );
}

const ROLE_BADGE_STYLES: Record<UserRole, string> = {
  member:
    'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/80',
  leader:
    'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/60 dark:text-violet-300 dark:border-violet-800/80',
  admin:
    'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/80',
};

const ROLE_BADGE_LABELS: Record<UserRole, string> = {
  member: 'MEMBER',
  leader: 'LEADER',
  admin: 'ADMIN',
};

export function RoleBadge({ role = 'member' }: { role?: UserRole }) {
  const safeRole: UserRole = role === 'admin' || role === 'leader' ? role : 'member';
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded-md border text-[10px] font-mono font-bold tracking-wider uppercase leading-none whitespace-nowrap shrink-0 ${ROLE_BADGE_STYLES[safeRole]}`}
    >
      [{ROLE_BADGE_LABELS[safeRole]}]
    </span>
  );
}

const AVATAR_STYLES: Record<'blue' | 'violet' | 'indigo' | 'sky', string> = {
  blue: 'bg-blue-600 text-white dark:bg-blue-500',
  violet: 'bg-violet-600 text-white dark:bg-violet-500',
  indigo: 'bg-indigo-600 text-white dark:bg-indigo-500',
  sky: 'bg-sky-600 text-white dark:bg-sky-500',
};

export function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 0) return 'T3';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function MemberAvatar({
  name,
  accentColor = 'blue',
  size = 'md',
  avatarUrl,
  isOnline,
}: {
  name: string;
  accentColor?: 'blue' | 'violet' | 'indigo' | 'sky';
  size?: 'sm' | 'md' | 'lg' | 'xl';
  avatarUrl?: string;
  isOnline?: boolean;
}) {
  const [imgError, setImgError] = useState(false);

  const sizeClass =
    size === 'sm'
      ? 'w-8 h-8 text-xs'
      : size === 'lg'
        ? 'w-14 h-14 text-base'
        : size === 'xl'
          ? 'w-20 h-20 text-xl'
          : 'w-10 h-10 text-sm';

  const dotSizeClass =
    size === 'sm'
      ? 'w-2.5 h-2.5 -bottom-0.5 -right-0.5'
      : size === 'xl'
        ? 'w-4 h-4 bottom-0 right-0'
        : 'w-3 h-3 -bottom-0.5 -right-0.5';

  const avatarEl =
    avatarUrl && !imgError ? (
      <img
        key={avatarUrl}
        src={avatarUrl}
        alt={name}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setImgError(true)}
        className={`${sizeClass} rounded-xl object-cover border border-slate-200 dark:border-slate-700 shrink-0 select-none bg-slate-100 dark:bg-slate-800`}
      />
    ) : (
      <div
        className={`${sizeClass} ${AVATAR_STYLES[accentColor]} rounded-xl flex items-center justify-center font-display font-bold tracking-tight shrink-0 select-none`}
        aria-label={name}
      >
        {getInitials(name)}
      </div>
    );

  if (isOnline === undefined) {
    return avatarEl;
  }

  return (
    <span className="relative inline-flex shrink-0">
      {avatarEl}
      {isOnline && (
        <span
          title="Đang hoạt động"
          aria-label="Đang hoạt động"
          className={`absolute ${dotSizeClass} rounded-full bg-emerald-500 ring-2 ring-white dark:ring-slate-900`}
        />
      )}
    </span>
  );
}

export function SafeImage({
  src,
  alt,
  className = '',
  fallbackTitle,
  onErrorRetry,
}: {
  src: string;
  alt: string;
  className?: string;
  fallbackTitle?: string;
  onErrorRetry?: () => Promise<boolean> | boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const containerRef = useRef<HTMLDivElement>(null);
  const retriedForSrcRef = useRef<string | null>(null);

  useEffect(() => {
    setFailed(false);
    setLoaded(false);
  }, [src]);

  useEffect(() => {
    if (inView) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView]);

  const handleImgError = async () => {
    if (onErrorRetry && src && retriedForSrcRef.current !== src) {
      retriedForSrcRef.current = src;
      try {
        const refreshed = await onErrorRetry();
        if (refreshed) return;
      } catch {
        // fall through to failed state
      }
    }
    setFailed(true);
  };

  if (failed || !src) {
    return (
      <div
        className={`flex flex-col items-center justify-center bg-gradient-to-br from-blue-50 via-slate-100 to-violet-50 dark:from-slate-800 dark:via-slate-900 dark:to-indigo-950 text-slate-500 dark:text-slate-400 p-6 text-center ${className}`}
      >
        <ImageIcon className="w-8 h-8 mb-2 text-blue-600 dark:text-blue-400" />
        <span className="text-sm font-medium text-slate-700 dark:text-slate-200">
          {fallbackTitle || alt}
        </span>
      </div>
    );
  }

  if (!inView) {
    return (
      <div
        ref={containerRef}
        aria-label={alt}
        className={`bg-slate-200/70 dark:bg-slate-800/70 animate-pulse min-h-[120px] ${className}`}
      />
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onLoad={() => setLoaded(true)}
      onError={() => void handleImgError()}
      className={`${className} transition-opacity duration-200 ${loaded ? 'opacity-100' : 'opacity-80'}`}
    />
  );
}

/**
 * Viewport-aware lazy video player: renders lightweight poster preview until user clicks Play
 * or scrolls near the element, avoiding preloading heavy video payloads.
 */
export function SafeVideo({
  src,
  posterUrl,
  title,
  className = '',
  onErrorRetry,
}: {
  src: string;
  posterUrl?: string;
  title: string;
  className?: string;
  onErrorRetry?: () => Promise<boolean> | boolean;
}) {
  const [activated, setActivated] = useState(false);
  const [failed, setFailed] = useState(false);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const wrapperRef = useRef<HTMLDivElement>(null);
  const retriedForSrcRef = useRef<string | null>(null);

  useEffect(() => {
    setFailed(false);
    setActivated(false);
  }, [src]);

  useEffect(() => {
    if (inView) return;
    const el = wrapperRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView]);

  const handleMediaError = async (currentUrl: string) => {
    if (onErrorRetry && currentUrl && retriedForSrcRef.current !== currentUrl) {
      retriedForSrcRef.current = currentUrl;
      try {
        const refreshed = await onErrorRetry();
        if (refreshed) return;
      } catch {
        // fall through to failed state
      }
    }
    setFailed(true);
  };

  if (failed || !src) {
    return (
      <div
        className={`flex flex-col items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 p-5 rounded-xl text-center ${className}`}
      >
        <Film className="w-7 h-7 mb-1.5 text-blue-600 dark:text-blue-400" />
        <span className="text-xs font-medium">{title}</span>
      </div>
    );
  }

  if (!inView || !activated) {
    return (
      <div
        ref={wrapperRef}
        className={`relative overflow-hidden rounded-xl bg-slate-900 border border-slate-700/60 group ${className}`}
      >
        {posterUrl && inView ? (
          <img
            src={posterUrl}
            alt={title}
            loading="lazy"
            decoding="async"
            onError={() => {
              if (onErrorRetry && posterUrl && retriedForSrcRef.current !== posterUrl) {
                retriedForSrcRef.current = posterUrl;
                void onErrorRetry();
              }
            }}
            className="w-full max-h-60 object-cover opacity-85 group-hover:opacity-95 transition-opacity"
          />
        ) : (
          <div className="w-full h-36 min-w-[210px] flex flex-col items-center justify-center bg-slate-900/90 text-slate-300 px-4">
            <Film className="w-7 h-7 mb-1.5 text-blue-400" />
            <span className="text-[11px] truncate max-w-[200px]">{title}</span>
          </div>
        )}
        <button
          type="button"
          onClick={() => setActivated(true)}
          aria-label={`Phát video ${title}`}
          className="absolute inset-0 flex items-center justify-center bg-slate-950/35 hover:bg-slate-950/25 transition-colors"
        >
          <span className="w-11 h-11 rounded-full bg-blue-600/95 text-white flex items-center justify-center shadow-lg">
            <Play className="w-5 h-5 fill-current ml-0.5" />
          </span>
        </button>
      </div>
    );
  }

  return (
    <video
      src={src}
      poster={posterUrl}
      controls
      autoPlay
      playsInline
      preload="metadata"
      onError={() => void handleMediaError(src)}
      className={`rounded-xl max-h-64 w-full bg-black ${className}`}
    />
  );
}

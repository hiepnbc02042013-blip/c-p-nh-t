import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ExternalLink, Loader2, Maximize2 } from 'lucide-react';
import { buildPinterestEmbedUrl, parsePinterestPinUrl } from '../utils/pinterest';

interface PinterestGifEmbedProps {
  pinUrl: string;
  pinId?: string;
  embedUrl?: string;
  variant?: 'bubble' | 'preview' | 'lightbox';
  isMine?: boolean;
  onExpand?: () => void;
}

export function PinterestGifEmbed({
  pinUrl,
  pinId,
  embedUrl,
  variant = 'bubble',
  isMine = false,
  onExpand,
}: PinterestGifEmbedProps) {
  const resolved = useMemo(() => {
    const parsed = parsePinterestPinUrl(pinUrl);
    if (parsed.valid) return parsed;
    if (pinId) {
      const built = buildPinterestEmbedUrl(pinId);
      if (built) {
        return {
          valid: true as const,
          pinId,
          normalizedUrl: `https://www.pinterest.com/pin/${pinId}/`,
          embedUrl: embedUrl && embedUrl === built ? embedUrl : built,
        };
      }
    }
    return null;
  }, [pinUrl, pinId, embedUrl]);

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    resolved ? 'loading' : 'error'
  );

  useEffect(() => {
    if (!resolved) {
      setStatus('error');
      return;
    }
    setStatus('loading');
    const timeout = setTimeout(() => {
      setStatus((curr) => (curr === 'loading' ? 'error' : curr));
    }, 9500);
    return () => clearTimeout(timeout);
  }, [resolved?.embedUrl]);

  if (!resolved) {
    return (
      <div className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 p-3 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
        <AlertCircle className="w-4 h-4 shrink-0" />
        <span>Đường dẫn Pin Pinterest không hợp lệ hoặc không thể nhúng.</span>
      </div>
    );
  }

  const sizeClass =
    variant === 'lightbox'
      ? 'w-[min(86vw,440px)] h-[min(74vh,560px)]'
      : variant === 'preview'
        ? 'w-full max-w-[300px] h-[340px]'
        : 'w-[240px] sm:w-[270px] h-[300px] sm:h-[320px]';

  return (
    <div className="space-y-1.5">
      <div
        className={`relative overflow-hidden rounded-xl border ${
          isMine && variant === 'bubble'
            ? 'border-blue-400/40 bg-white dark:bg-slate-900'
            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'
        } ${sizeClass}`}
      >
        {status === 'loading' && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-slate-50/95 dark:bg-slate-950/95 text-xs text-slate-500 dark:text-slate-400 p-4 text-center">
            <Loader2 className="w-5 h-5 animate-spin text-rose-500" />
            <span>Đang tải meme GIF từ Pinterest...</span>
          </div>
        )}

        {status === 'error' ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-slate-50 dark:bg-slate-950 text-center p-4">
            <AlertCircle className="w-6 h-6 text-amber-500" />
            <p className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Pinterest không cho phép nhúng trực tiếp Pin này hoặc mạng đang chặn khung nhúng.
            </p>
            <a
              href={resolved.normalizedUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Mở trên Pinterest</span>
            </a>
          </div>
        ) : (
          <iframe
            key={resolved.embedUrl}
            src={resolved.embedUrl}
            title={`Pinterest Pin ${resolved.pinId}`}
            sandbox="allow-scripts allow-same-origin allow-popups"
            referrerPolicy="no-referrer"
            loading="lazy"
            onLoad={() => setStatus('ready')}
            onError={() => setStatus('error')}
            className="w-full h-full border-0 bg-white"
          />
        )}
      </div>

      {variant !== 'lightbox' && (
        <div
          className={`flex items-center justify-between gap-2 text-[11px] ${
            isMine && variant === 'bubble'
              ? 'text-blue-100'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          <a
            href={resolved.normalizedUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 hover:underline truncate"
          >
            <ExternalLink className="w-3 h-3 shrink-0" />
            <span>Pinterest Pin</span>
          </a>
          {onExpand && (
            <button
              type="button"
              onClick={onExpand}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-medium transition-colors ${
                isMine && variant === 'bubble'
                  ? 'bg-blue-700/60 hover:bg-blue-700 text-white'
                  : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200'
              }`}
              title="Mở GIF kích thước lớn"
            >
              <Maximize2 className="w-3 h-3" />
              <span>Mở lớn</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

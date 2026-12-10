import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, WifiOff } from 'lucide-react';
import type { SaveStatus } from '../types';

export function SaveStatusBadge({
  status,
  errorMessage,
  restored,
  onRetry,
  className = '',
}: {
  status: SaveStatus;
  errorMessage?: string | null;
  restored?: boolean;
  onRetry?: () => void;
  className?: string;
}) {
  if (status === 'idle' && !restored) {
    return null;
  }

  if (status === 'saving') {
    return (
      <span
        className={`inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 ${className}`}
        role="status"
      >
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
        Đang lưu...
      </span>
    );
  }

  if (status === 'offline') {
    return (
      <span
        className={`inline-flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400 ${className}`}
        role="status"
      >
        <WifiOff className="w-3.5 h-3.5 shrink-0" />
        <span>Mất kết nối Internet.</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1 underline hover:no-underline ml-1"
          >
            <RefreshCw className="w-3 h-3" />
            Thử lại
          </button>
        )}
      </span>
    );
  }

  if (status === 'error') {
    return (
      <span
        className={`inline-flex items-center gap-1.5 text-xs font-medium text-rose-600 dark:text-rose-400 ${className}`}
        role="alert"
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>{errorMessage || 'Không thể lưu – vui lòng thử lại.'}</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1 underline hover:no-underline ml-1"
          >
            <RefreshCw className="w-3 h-3" />
            Thử lại
          </button>
        )}
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 ${className}`}
      role="status"
    >
      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      <span>{restored ? 'Đã khôi phục & lưu thành công.' : 'Đã lưu thành công.'}</span>
    </span>
  );
}

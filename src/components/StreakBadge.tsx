import { useEffect, useRef, useState } from 'react';
import { Flame, Sparkles, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { DmStreakSummary } from '../types';

const MILESTONE_SET = new Set([3, 7, 14, 30, 100]);

interface StreakBadgeProps {
  streak?: DmStreakSummary;
  compact?: boolean;
}

export function StreakBadge({ streak, compact = false }: StreakBadgeProps) {
  const count = streak?.currentStreak || 0;
  const prevCountRef = useRef(count);
  const [pulseKey, setPulseKey] = useState(0);

  useEffect(() => {
    if (count > prevCountRef.current || streak?.incrementedNow) {
      setPulseKey((k) => k + 1);
    }
    prevCountRef.current = count;
  }, [count, streak?.incrementedNow]);

  if (count <= 0) return null;

  const isMilestone = MILESTONE_SET.has(count);
  const completedToday = Boolean(streak?.completedToday);
  const atRisk = Boolean(streak?.atRisk);

  const tooltip = completedToday
    ? `Chuỗi ${count} ngày liên tiếp — Hôm nay cả hai đã tương tác!`
    : atRisk
      ? `Chuỗi ${count} ngày đang có nguy cơ mất nếu hai bạn không nhắn tin qua lại hôm nay.`
      : `Chuỗi ${count} ngày tương tác liên tiếp`;

  return (
    <motion.span
      key={`${count}-${pulseKey}`}
      initial={pulseKey > 0 ? { scale: 0.78, rotate: -10 } : false}
      animate={{ scale: 1, rotate: 0 }}
      transition={{ type: 'spring', stiffness: 420, damping: 20 }}
      title={tooltip}
      className={`inline-flex items-center gap-1 font-semibold whitespace-nowrap shrink-0 rounded-lg border ${
        compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-0.5 text-xs'
      } ${
        isMilestone
          ? 'bg-gradient-to-r from-amber-500/15 to-orange-500/20 border-amber-400/70 text-amber-600 dark:text-amber-300'
          : atRisk
            ? 'bg-amber-50/90 dark:bg-amber-950/50 border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300'
            : completedToday
              ? 'bg-orange-50 dark:bg-orange-950/60 border-orange-300 dark:border-orange-700 text-orange-600 dark:text-orange-300'
              : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
      }`}
    >
      <motion.span
        animate={
          completedToday && pulseKey > 0
            ? { scale: [1, 1.35, 1], rotate: [0, 8, -6, 0] }
            : undefined
        }
        transition={{ duration: 0.55 }}
        className="inline-flex items-center"
      >
        <Flame
          className={`${compact ? 'w-3 h-3' : 'w-3.5 h-3.5'} ${
            completedToday || isMilestone
              ? 'text-orange-500 fill-orange-500'
              : atRisk
                ? 'text-amber-500'
                : 'text-slate-400'
          }`}
        />
      </motion.span>
      <span className="font-mono-num">{count}</span>
      {!compact && isMilestone && (
        <span className="inline-flex items-center gap-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-600 dark:text-amber-300">
          <Sparkles className="w-3 h-3" />
          Mốc {count}d
        </span>
      )}
    </motion.span>
  );
}

interface StreakRiskBannerProps {
  peerName: string;
  streak?: DmStreakSummary;
}

export function StreakRiskBanner({ peerName, streak }: StreakRiskBannerProps) {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const storageKey = streak
    ? `to3_streak_risk_dismissed:${streak.peerId}:${streak.activeDate}`
    : '';

  useEffect(() => {
    if (!storageKey || typeof window === 'undefined') {
      setDismissedKey(null);
      return;
    }
    try {
      const saved = window.sessionStorage.getItem(storageKey);
      setDismissedKey(saved ? storageKey : null);
    } catch {
      setDismissedKey(null);
    }
  }, [storageKey]);

  const shouldShow = Boolean(
    streak &&
      streak.currentStreak > 0 &&
      streak.atRisk &&
      !streak.completedToday &&
      dismissedKey !== storageKey
  );

  const handleDismiss = () => {
    setDismissedKey(storageKey);
    if (typeof window !== 'undefined' && storageKey) {
      try {
        window.sessionStorage.setItem(storageKey, '1');
      } catch {
        // ignore storage failures
      }
    }
  };

  let hint = '';
  if (streak) {
    if (!streak.myMessagedToday && !streak.peerMessagedToday) {
      hint = `Cả bạn và ${peerName} đều chưa nhắn tin hôm nay để giữ chuỗi ${streak.currentStreak} ngày.`;
    } else if (streak.myMessagedToday && !streak.peerMessagedToday) {
      hint = `Bạn đã nhắn hôm nay — chờ ${peerName} phản hồi trong hôm nay để giữ chuỗi ${streak.currentStreak} ngày.`;
    } else if (!streak.myMessagedToday && streak.peerMessagedToday) {
      hint = `${peerName} đã nhắn hôm nay — hãy nhắn lại để giữ chuỗi ${streak.currentStreak} ngày!`;
    }
  }

  return (
    <AnimatePresence initial={false}>
      {shouldShow && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          className="overflow-hidden border-b border-amber-200 dark:border-amber-900/60 bg-amber-50/90 dark:bg-amber-950/40"
        >
          <div className="px-4 py-2 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-200">
            <div className="flex items-center gap-2 min-w-0">
              <Flame className="w-4 h-4 text-orange-500 shrink-0" />
              <span className="truncate sm:whitespace-normal">{hint}</span>
            </div>
            <button
              type="button"
              onClick={handleDismiss}
              aria-label="Ẩn nhắc nhở chuỗi hôm nay"
              className="p-1 rounded-md text-amber-700/70 hover:text-amber-900 dark:text-amber-300/70 dark:hover:text-white shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

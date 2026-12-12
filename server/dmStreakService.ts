import type { DmStreakSummary } from '../src/types.ts';
import { getLocalFallbackBackend } from './localFallback.ts';
import { getSupabaseAdmin, isSupabaseConfigured } from './supabase.ts';

export const STREAK_MILESTONES = [3, 7, 14, 30, 100] as const;

export interface StoredDmStreak {
  userA: string;
  userB: string;
  currentStreak: number;
  longestStreak: number;
  lastCompletedDate: string | null;
  activeDate: string;
  userAMessagedToday: boolean;
  userBMessagedToday: boolean;
  updatedAt: string;
}

interface DmStreakRow {
  user_a: string;
  user_b: string;
  current_streak: number;
  longest_streak: number;
  last_completed_date: string | null;
  active_date: string;
  user_a_messaged_today: boolean;
  user_b_messaged_today: boolean;
  updated_at: string;
}

interface RpcStreakRow {
  user_a: string;
  user_b: string;
  current_streak: number;
  longest_streak: number;
  last_completed_date: string | null;
  active_date: string;
  user_a_messaged_today: boolean;
  user_b_messaged_today: boolean;
  incremented_now: boolean;
}

const pairQueues = new Map<string, Promise<unknown>>();

function runSerializedPair<T>(pairKey: string, task: () => Promise<T>): Promise<T> {
  const prev = pairQueues.get(pairKey) || Promise.resolve();
  const next = prev.then(task, task);
  const cleanup = next.then(
    () => {
      if (pairQueues.get(pairKey) === cleanup) {
        pairQueues.delete(pairKey);
      }
    },
    () => {
      if (pairQueues.get(pairKey) === cleanup) {
        pairQueues.delete(pairKey);
      }
    }
  );
  pairQueues.set(pairKey, cleanup);
  return next;
}

export function canonicalPair(id1: string, id2: string): [string, string] {
  return id1 < id2 ? [id1, id2] : [id2, id1];
}

export function getVietnamDateKey(date: Date = new Date()): string {
  // Always evaluate streaks in Vietnam local date (UTC+7 / Asia/Ho_Chi_Minh)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map((n) => Number(n));
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export type StreakMilestone = (typeof STREAK_MILESTONES)[number];

export function isStreakMilestone(streak: number): StreakMilestone | undefined {
  return (STREAK_MILESTONES as readonly number[]).includes(streak)
    ? (streak as StreakMilestone)
    : undefined;
}

export function computeStreakSummaryForViewer(
  record: Pick<
    StoredDmStreak,
    | 'userA'
    | 'userB'
    | 'currentStreak'
    | 'longestStreak'
    | 'lastCompletedDate'
    | 'activeDate'
    | 'userAMessagedToday'
    | 'userBMessagedToday'
    | 'updatedAt'
  >,
  viewerId: string,
  now: Date = new Date(),
  incrementedNow = false
): DmStreakSummary {
  const todayKey = getVietnamDateKey(now);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const isViewerA = viewerId === record.userA;
  const peerId = isViewerA ? record.userB : record.userA;

  const isSameDay = record.activeDate === todayKey;
  const myMessagedToday = isSameDay
    ? isViewerA
      ? record.userAMessagedToday
      : record.userBMessagedToday
    : false;
  const peerMessagedToday = isSameDay
    ? isViewerA
      ? record.userBMessagedToday
      : record.userAMessagedToday
    : false;

  const alive =
    record.currentStreak > 0 &&
    (record.lastCompletedDate === todayKey || record.lastCompletedDate === yesterdayKey);
  const effectiveStreak = alive ? record.currentStreak : 0;
  const completedToday = effectiveStreak > 0 && record.lastCompletedDate === todayKey;
  const atRisk = effectiveStreak > 0 && !completedToday && record.lastCompletedDate === yesterdayKey;

  return {
    peerId,
    currentStreak: effectiveStreak,
    longestStreak: record.longestStreak,
    lastCompletedDate: record.lastCompletedDate,
    activeDate: todayKey,
    myMessagedToday,
    peerMessagedToday,
    completedToday,
    atRisk,
    incrementedNow,
    milestoneReached: incrementedNow ? isStreakMilestone(effectiveStreak) : undefined,
    updatedAt: record.updatedAt,
  };
}

/**
 * Pure deterministic streak transition used by local store & unit tests.
 * Ensures a single sender spamming multiple messages NEVER creates or increments a streak.
 */
export function applyStreakActivityStep(
  existing: StoredDmStreak | undefined,
  senderId: string,
  receiverId: string,
  now: Date = new Date()
): { next: StoredDmStreak; incrementedNow: boolean } {
  const [userA, userB] = canonicalPair(senderId, receiverId);
  const todayKey = getVietnamDateKey(now);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const nowIso = now.toISOString();

  const current: StoredDmStreak = existing
    ? { ...existing }
    : {
        userA,
        userB,
        currentStreak: 0,
        longestStreak: 0,
        lastCompletedDate: null,
        activeDate: todayKey,
        userAMessagedToday: false,
        userBMessagedToday: false,
        updatedAt: nowIso,
      };

  // New day rollover in Asia/Ho_Chi_Minh
  if (current.activeDate !== todayKey) {
    if (
      current.lastCompletedDate !== todayKey &&
      current.lastCompletedDate !== yesterdayKey
    ) {
      current.currentStreak = 0;
    }
    current.activeDate = todayKey;
    current.userAMessagedToday = false;
    current.userBMessagedToday = false;
  }

  if (senderId === userA) {
    current.userAMessagedToday = true;
  } else {
    current.userBMessagedToday = true;
  }

  let incrementedNow = false;
  if (
    current.userAMessagedToday &&
    current.userBMessagedToday &&
    current.lastCompletedDate !== todayKey
  ) {
    if (current.lastCompletedDate === yesterdayKey) {
      current.currentStreak += 1;
    } else {
      current.currentStreak = 1;
    }
    current.longestStreak = Math.max(current.longestStreak, current.currentStreak);
    current.lastCompletedDate = todayKey;
    incrementedNow = true;
  }

  current.updatedAt = nowIso;
  return { next: current, incrementedNow };
}

function mapSupabaseStreakRow(row: DmStreakRow): StoredDmStreak {
  return {
    userA: row.user_a,
    userB: row.user_b,
    currentStreak: row.current_streak,
    longestStreak: row.longest_streak,
    lastCompletedDate: row.last_completed_date,
    activeDate: row.active_date,
    userAMessagedToday: Boolean(row.user_a_messaged_today),
    userBMessagedToday: Boolean(row.user_b_messaged_today),
    updatedAt: row.updated_at,
  };
}

export async function recordDmStreakActivity(
  senderId: string,
  receiverId: string,
  now: Date = new Date()
): Promise<{ forSender: DmStreakSummary; forReceiver: DmStreakSummary } | null> {
  if (!senderId || !receiverId || senderId === receiverId) return null;
  const [userA, userB] = canonicalPair(senderId, receiverId);
  const pairKey = `${userA}:${userB}`;

  if (isSupabaseConfigured()) {
    try {
      const admin = getSupabaseAdmin();
      const { data, error } = await admin
        .rpc('record_dm_streak_activity', {
          p_sender_id: senderId,
          p_receiver_id: receiverId,
        })
        .returns<RpcStreakRow[]>();

      if (!error && Array.isArray(data) && data.length > 0) {
        const row = data[0];
        const normalized: StoredDmStreak = {
          userA: row.user_a,
          userB: row.user_b,
          currentStreak: row.current_streak,
          longestStreak: row.longest_streak,
          lastCompletedDate: row.last_completed_date,
          activeDate: row.active_date,
          userAMessagedToday: Boolean(row.user_a_messaged_today),
          userBMessagedToday: Boolean(row.user_b_messaged_today),
          updatedAt: now.toISOString(),
        };
        return {
          forSender: computeStreakSummaryForViewer(
            normalized,
            senderId,
            now,
            Boolean(row.incremented_now)
          ),
          forReceiver: computeStreakSummaryForViewer(
            normalized,
            receiverId,
            now,
            Boolean(row.incremented_now)
          ),
        };
      }
      // Graceful fallback if SQL migration 20261211 has not been applied yet on Supabase
      return null;
    } catch {
      return null;
    }
  }

  const localBackend = getLocalFallbackBackend();
  if (!localBackend) return null;

  return runSerializedPair(pairKey, async () => {
    const result = await localBackend.mutate((draft) => {
      draft.dmStreaks = draft.dmStreaks || [];
      const idx = draft.dmStreaks.findIndex((s) => s.userA === userA && s.userB === userB);
      const { next, incrementedNow } = applyStreakActivityStep(
        idx >= 0 ? draft.dmStreaks[idx] : undefined,
        senderId,
        receiverId,
        now
      );
      if (idx >= 0) {
        draft.dmStreaks[idx] = next;
      } else {
        draft.dmStreaks.push(next);
      }
      return { next, incrementedNow };
    });

    return {
      forSender: computeStreakSummaryForViewer(
        result.next,
        senderId,
        now,
        result.incrementedNow
      ),
      forReceiver: computeStreakSummaryForViewer(
        result.next,
        receiverId,
        now,
        result.incrementedNow
      ),
    };
  });
}

export async function getDmStreakSummary(
  viewerId: string,
  peerId: string,
  now: Date = new Date()
): Promise<DmStreakSummary> {
  const todayKey = getVietnamDateKey(now);
  const [userA, userB] = canonicalPair(viewerId, peerId);

  if (isSupabaseConfigured()) {
    try {
      const admin = getSupabaseAdmin();
      const { data, error } = await admin
        .from('dm_streaks')
        .select('*')
        .eq('user_a', userA)
        .eq('user_b', userB)
        .maybeSingle<DmStreakRow>();
      if (!error && data) {
        return computeStreakSummaryForViewer(mapSupabaseStreakRow(data), viewerId, now, false);
      }
    } catch {
      // ignore if table not migrated yet
    }
  } else {
    const localBackend = getLocalFallbackBackend();
    const found = (localBackend?.getState().dmStreaks || []).find(
      (s) => s.userA === userA && s.userB === userB
    );
    if (found) {
      return computeStreakSummaryForViewer(found, viewerId, now, false);
    }
  }

  return {
    peerId,
    currentStreak: 0,
    longestStreak: 0,
    lastCompletedDate: null,
    activeDate: todayKey,
    myMessagedToday: false,
    peerMessagedToday: false,
    completedToday: false,
    atRisk: false,
    updatedAt: now.toISOString(),
  };
}

export async function listDmStreaksForUser(
  viewerId: string,
  now: Date = new Date()
): Promise<Map<string, DmStreakSummary>> {
  const map = new Map<string, DmStreakSummary>();
  if (isSupabaseConfigured()) {
    try {
      const admin = getSupabaseAdmin();
      const { data, error } = await admin
        .from('dm_streaks')
        .select('*')
        .or(`user_a.eq.${viewerId},user_b.eq.${viewerId}`)
        .returns<DmStreakRow[]>();
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const summary = computeStreakSummaryForViewer(
            mapSupabaseStreakRow(row),
            viewerId,
            now,
            false
          );
          map.set(summary.peerId, summary);
        }
      }
    } catch {
      // ignore if dm_streaks table hasn't been created yet
    }
    return map;
  }

  const localBackend = getLocalFallbackBackend();
  for (const s of localBackend?.getState().dmStreaks || []) {
    if (s.userA === viewerId || s.userB === viewerId) {
      const summary = computeStreakSummaryForViewer(s, viewerId, now, false);
      map.set(summary.peerId, summary);
    }
  }
  return map;
}

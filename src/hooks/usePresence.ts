import { useEffect, useState } from 'react';
import { apiPost } from '../lib/api';
import {
  connectChatSocket,
  disconnectChatSocket,
  subscribeChatSocket,
} from '../lib/chatSocket';
import { getSupabaseClient } from '../lib/supabase';
import type { AuthUser } from '../types';

export interface PresenceState {
  onlineUserIds: Set<string>;
  lastSeenMap: Record<string, string>;
}

/**
 * Manages live online presence using a single shared channel:
 * - Supabase Realtime Presence when Supabase client is configured
 * - Shared /ws/chat WebSocket singleton when running on local Node preview
 * Plus periodic last_seen_at persistence pings while the tab is visible and online.
 */
export function usePresence(user: AuthUser | null, isOnline: boolean): PresenceState {
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(() => new Set());
  const [lastSeenMap, setLastSeenMap] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!user || !isOnline) {
      setOnlineUserIds(new Set());
      disconnectChatSocket();
      return;
    }

    let active = true;
    let cleanupChannel: (() => void) | undefined;
    let unsubscribeWs: (() => void) | undefined;

    const pingPresence = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      apiPost<{ ok: boolean; lastSeenAt: string }>('/api/presence/ping', {})
        .then((res) => {
          if (active && res?.lastSeenAt && user?.id) {
            setLastSeenMap((prev) => ({ ...prev, [user.id]: res.lastSeenAt }));
          }
        })
        .catch(() => {});
    };

    pingPresence();
    const heartbeatTimer = setInterval(pingPresence, 60_000);

    (async () => {
      const supabase = await getSupabaseClient();
      if (!active) return;

      if (!supabase) {
        // Shared WebSocket presence in local Node mode (no duplicate WS connections)
        unsubscribeWs = subscribeChatSocket((evt) => {
          if (!active) return;
          if (evt.type === 'presence:list') {
            setOnlineUserIds(new Set(evt.onlineUserIds));
          } else if (evt.type === 'presence:update') {
            setOnlineUserIds((prev) => {
              const next = new Set(prev);
              if (evt.isOnline) {
                next.add(evt.userId);
              } else {
                next.delete(evt.userId);
              }
              return next;
            });
            if (!evt.isOnline && evt.lastSeenAt) {
              setLastSeenMap((prev) => ({ ...prev, [evt.userId]: evt.lastSeenAt! }));
            }
          }
        });
        connectChatSocket(user.id);
        return;
      }

      const channel = supabase.channel('to3-presence', {
        config: {
          presence: { key: user.id },
        },
      });

      const syncOnlineSet = () => {
        if (!active) return;
        const state = channel.presenceState<Record<string, unknown>>();
        const nextSet = new Set<string>(Object.keys(state));
        setOnlineUserIds(nextSet);
      };

      channel
        .on('presence', { event: 'sync' }, syncOnlineSet)
        .on('presence', { event: 'join' }, syncOnlineSet)
        .on('presence', { event: 'leave' }, ({ key }) => {
          if (key) {
            setLastSeenMap((prev) => ({ ...prev, [key]: new Date().toISOString() }));
          }
          syncOnlineSet();
        })
        .subscribe(async (status) => {
          if (status === 'SUBSCRIBED' && active) {
            await channel.track({
              userId: user.id,
              name: user.name,
              role: user.role,
              onlineAt: new Date().toISOString(),
            });
          }
        });

      cleanupChannel = () => {
        channel.untrack().catch(() => {});
        supabase.removeChannel(channel);
      };
    })();

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        pingPresence();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      active = false;
      clearInterval(heartbeatTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (unsubscribeWs) unsubscribeWs();
      if (cleanupChannel) cleanupChannel();
    };
  }, [user, isOnline]);

  return { onlineUserIds, lastSeenMap };
}

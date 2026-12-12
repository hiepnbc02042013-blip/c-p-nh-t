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
 * Manages live online presence across both:
 * - Shared /ws/chat WebSocket singleton (Cloudflare Durable Objects in production & ws in local Node)
 * - Supabase Realtime Presence when Supabase client is configured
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
    let wsOnline = new Set<string>();
    let sbOnline = new Set<string>();

    const publishMergedPresence = () => {
      if (!active) return;
      setOnlineUserIds(new Set([...wsOnline, ...sbOnline]));
    };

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

    // Always connect shared WebSocket hub (Cloudflare Durable Objects / Node ws)
    const unsubscribeWs = subscribeChatSocket((evt) => {
      if (!active) return;
      if (evt.type === 'presence:list') {
        wsOnline = new Set(evt.onlineUserIds);
        publishMergedPresence();
      } else if (evt.type === 'presence:update') {
        const next = new Set(wsOnline);
        if (evt.isOnline) {
          next.add(evt.userId);
        } else {
          next.delete(evt.userId);
        }
        wsOnline = next;
        publishMergedPresence();
        if (!evt.isOnline && evt.lastSeenAt) {
          setLastSeenMap((prev) => ({ ...prev, [evt.userId]: evt.lastSeenAt! }));
        }
      }
    });
    connectChatSocket(user.id);

    (async () => {
      const supabase = await getSupabaseClient();
      if (!supabase || !active) return;

      const channel = supabase.channel('to3-presence', {
        config: {
          presence: { key: user.id },
        },
      });

      const syncOnlineSet = () => {
        if (!active) return;
        const state = channel.presenceState<Record<string, unknown>>();
        sbOnline = new Set<string>(Object.keys(state));
        publishMergedPresence();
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
      unsubscribeWs();
      if (cleanupChannel) cleanupChannel();
    };
  }, [user, isOnline]);

  return { onlineUserIds, lastSeenMap };
}

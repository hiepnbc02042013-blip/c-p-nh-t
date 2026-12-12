import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Send,
  Search,
  Paperclip,
  ImagePlus,
  Video,
  FileText,
  Download,
  MessageCircle,
  Loader2,
  X,
  Lock,
  Smile,
  SmilePlus,
  Reply,
  Forward,
  ArrowDown,
  RotateCcw,
  ChevronUp,
  Check,
  Film,
  Phone,
  Sparkles,
  ExternalLink,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { MemberAvatar, RoleBadge, SafeImage, SafeVideo } from '../components/BrandMark';
import { PinterestGifEmbed } from '../components/PinterestGifEmbed';
import { SaveStatusBadge } from '../components/SaveStatusBadge';
import { StreakBadge, StreakRiskBanner } from '../components/StreakBadge';
import { generateClientRequestId, useServerDraft } from '../hooks/useAutoSave';
import {
  apiGet,
  apiPatch,
  apiPost,
  apiRefreshDmAttachment,
  apiUpload,
  formatViDate,
  formatViDateTime,
  isNetworkFailure,
} from '../lib/api';
import {
  getCachedDmWindow,
  invalidateDmWindow,
  setCachedDmWindow,
} from '../lib/cache';
import {
  isChatSocketReady,
  sendChatSocketEvent,
  subscribeChatSocket,
} from '../lib/chatSocket';
import {
  enqueueOfflineOperation,
  getOfflineQueueItems,
  removeOfflineQueueItem,
} from '../lib/offlineQueue';
import { getSupabaseClient } from '../lib/supabase';
import { extractVideoPoster, optimizeImageForContext } from '../utils/imageOptimizer';
import { parsePinterestPinUrl } from '../utils/pinterest';
import {
  DM_REACTION_EMOJIS,
  type AuthUser,
  type ChatAttachment,
  type ChatPeer,
  type DirectMessage,
  type DmStreakSummary,
  type MessageForwardInfo,
  type MessageQuote,
  type PaginatedMessagesResponse,
  type SaveStatus,
} from '../types';

interface MessagesPageProps {
  user: AuthUser | null;
  initialPeerId?: string | null;
  onlineUserIds?: Set<string>;
  lastSeenMap?: Record<string, string>;
  voiceCallActive?: boolean;
  onStartVoiceCall?: (peer: ChatPeer) => void;
  onRequireAuth: () => void;
  onToast: (msg: string, type?: 'success' | 'error') => void;
}

const PAGE_SIZE = 25;
const INITIAL_WINDOW_SIZE = 60;
const QUICK_EMOJIS = ['👍', '❤️', '😊', '🎉', '📚', '✨', '💡', '🔥', '😂', '🙌'];

function getDateDividerLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const todayKey = now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === todayKey) return 'Hôm nay';
  if (date.toDateString() === yesterday.toDateString()) return 'Hôm qua';
  return formatViDate(iso);
}

function formatAttachmentPreviewText(att?: ChatAttachment): string {
  if (!att) return '';
  if (att.kind === 'image') return `[Ảnh] ${att.fileName}`;
  if (att.kind === 'video') return `[Video] ${att.fileName}`;
  if (att.kind === 'pinterest_gif') return `[GIF Pinterest]`;
  return `[Tệp] ${att.fileName}`;
}

function buildQuoteFromMessage(msg: DirectMessage): MessageQuote {
  return {
    id: msg.id,
    senderId: msg.senderId,
    senderName: msg.senderName,
    content: msg.content.slice(0, 220),
    ...(msg.attachment
      ? {
          attachmentKind: msg.attachment.kind,
          attachmentFileName: msg.attachment.fileName,
        }
      : {}),
  };
}

function resolveUploadedStoragePath(uploaded?: {
  storagePath?: string;
  storedFileName?: string;
} | null): string | undefined {
  if (!uploaded) return undefined;
  if (uploaded.storagePath) return uploaded.storagePath;
  if (
    uploaded.storedFileName &&
    (uploaded.storedFileName.startsWith('uploads:') ||
      uploaded.storedFileName.startsWith('private-attachments:') ||
      uploaded.storedFileName.includes('/'))
  ) {
    return uploaded.storedFileName;
  }
  return undefined;
}

function getQueuedDmBubbles(user: AuthUser, peerId: string): DirectMessage[] {
  const result: DirectMessage[] = [];
  for (const item of getOfflineQueueItems(user.id)) {
    if (item.type !== 'dm:send' || item.payload.receiverId !== peerId) continue;
    result.push({
      id: `optimistic-${item.payload.clientRequestId}`,
      senderId: user.id,
      senderName: user.name,
      senderSystemRole: user.role,
      receiverId: item.payload.receiverId,
      content: item.payload.content,
      attachment: item.payload.attachment,
      replyTo: item.payload.replyTo,
      forwardedFrom: item.payload.forwardedFrom,
      createdAt: item.createdAt,
      clientStatus: 'failed',
      clientRequestId: item.payload.clientRequestId,
    });
  }
  return result;
}

export function MessagesPage({
  user,
  initialPeerId,
  onlineUserIds,
  lastSeenMap,
  voiceCallActive,
  onStartVoiceCall,
  onRequireAuth,
  onToast,
}: MessagesPageProps) {
  const [peers, setPeers] = useState<ChatPeer[]>([]);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(initialPeerId || null);
  const [messages, setMessages] = useState<DirectMessage[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [renderLimit, setRenderLimit] = useState(INITIAL_WINDOW_SIZE);

  const [peerSearch, setPeerSearch] = useState('');
  const [text, setText] = useState('');
  const [pendingAttachment, setPendingAttachment] = useState<ChatAttachment | null>(null);
  const [replyingTo, setReplyingTo] = useState<DirectMessage | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [loadingPeers, setLoadingPeers] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sendStatus, setSendStatus] = useState<SaveStatus | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [peerTyping, setPeerTyping] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [activeReactionMsgId, setActiveReactionMsgId] = useState<string | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null);
  const [lightboxPinterest, setLightboxPinterest] = useState<{
    url: string;
    pinId?: string;
    embedUrl?: string;
    title: string;
  } | null>(null);
  const [gifPickerOpen, setGifPickerOpen] = useState(false);
  const [pinterestUrlInput, setPinterestUrlInput] = useState('');

  // Forward modal state
  const [forwardingMsg, setForwardingMsg] = useState<DirectMessage | null>(null);
  const [forwardSearch, setForwardSearch] = useState('');
  const [forwardTargetIds, setForwardTargetIds] = useState<string[]>([]);
  const [forwardingBusy, setForwardingBusy] = useState(false);

  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const msgRequestIdsRef = useRef<Record<string, string>>({});
  const typingChannelRef = useRef<any>(null);
  const lastTypingEmitRef = useRef<number>(0);
  const peerTypingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipNextAutoScrollRef = useRef(false);
  const selectedPeerIdRef = useRef<string | null>(selectedPeerId);
  selectedPeerIdRef.current = selectedPeerId;
  const pendingWsAcksRef = useRef<
    Map<
      string,
      {
        resolve: (msg: DirectMessage) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >
  >(new Map());

  const parsedPinterest = useMemo(
    () => parsePinterestPinUrl(pinterestUrlInput),
    [pinterestUrlInput]
  );

  const applyStreakUpdate = useCallback(
    (incomingStreak: DmStreakSummary) => {
      if (!incomingStreak?.peerId) return;
      setPeers((prev) =>
        prev.map((p) => {
          if (p.id !== incomingStreak.peerId) return p;
          return { ...p, streak: incomingStreak };
        })
      );
      if (incomingStreak.incrementedNow && incomingStreak.milestoneReached) {
        onToast(
          `Chúc mừng! Chuỗi tương tác đạt mốc ${incomingStreak.milestoneReached} ngày liên tiếp!`,
          'success'
        );
      }
    },
    [onToast]
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    endRef.current?.scrollIntoView({ behavior });
    setShowJumpToBottom(false);
  }, []);

  const selectPeer = (peerId: string) => {
    if (peerId === selectedPeerId) return;
    setText('');
    setPendingAttachment(null);
    setReplyingTo(null);
    setSendStatus(null);
    setSendError(null);
    setPeerTyping(false);
    setShowEmojiPicker(false);
    setActiveReactionMsgId(null);
    setRenderLimit(INITIAL_WINDOW_SIZE);
    setSelectedPeerId(peerId);
  };

  useEffect(() => {
    if (initialPeerId && initialPeerId !== selectedPeerId) {
      setText('');
      setPendingAttachment(null);
      setReplyingTo(null);
      setSendStatus(null);
      setSendError(null);
      setPeerTyping(false);
      setActiveReactionMsgId(null);
      setRenderLimit(INITIAL_WINDOW_SIZE);
      setSelectedPeerId(initialPeerId);
    }
  }, [initialPeerId, selectedPeerId]);

  const dmDraftPayload = useMemo(
    () => ({ text, pendingAttachment }),
    [text, pendingAttachment]
  );

  const dmDraft = useServerDraft({
    enabled: Boolean(user && selectedPeerId),
    draftKey: user && selectedPeerId ? `dm-draft-${user.id}-${selectedPeerId}` : '',
    value: dmDraftPayload,
    hasContent: Boolean(text.trim() || pendingAttachment),
    onRestore: (saved) => {
      if (typeof saved.text === 'string') setText(saved.text);
      if (saved.pendingAttachment) {
        setPendingAttachment(saved.pendingAttachment as ChatAttachment);
      }
    },
  });

  // Load peers list
  const loadPeers = useCallback(() => {
    if (!user) return;
    setLoadingPeers(true);
    apiGet<ChatPeer[]>('/api/messages/peers')
      .then((list) => {
        setPeers(list);
        setSelectedPeerId((curr) => {
          if (curr && list.some((p) => p.id === curr)) return curr;
          return list[0]?.id || null;
        });
      })
      .catch((err: any) => {
        onToast(err?.message || 'Không thể tải danh sách hội thoại.', 'error');
      })
      .finally(() => setLoadingPeers(false));
  }, [user, onToast]);

  useEffect(() => {
    loadPeers();
  }, [loadPeers]);

  // Initial paginated conversation load (smart LRU cache first, then background refresh)
  const fetchLatestConversationPage = useCallback(
    async (peerId: string, opts?: { silent?: boolean }) => {
      if (!user) return;
      const queuedOffline = getQueuedDmBubbles(user, peerId);
      const cached = !opts?.silent ? getCachedDmWindow(user.id, peerId) : null;
      if (cached) {
        const cachedReqIds = new Set(cached.messages.map((m) => m.clientRequestId).filter(Boolean));
        const extraQueued = queuedOffline.filter(
          (m) => !m.clientRequestId || !cachedReqIds.has(m.clientRequestId)
        );
        setMessages([...cached.messages, ...extraQueued]);
        setHasMoreOlder(cached.hasMore);
        setNextCursor(cached.nextCursor);
        setLoadingMessages(false);
        requestAnimationFrame(() => scrollToBottom('auto'));
      } else if (!opts?.silent) {
        if (queuedOffline.length > 0) {
          setMessages(queuedOffline);
        }
        setLoadingMessages(true);
      }

      try {
        const res = await apiGet<PaginatedMessagesResponse>(
          `/api/messages/${peerId}?paginated=true&limit=${PAGE_SIZE}`
        );
        if (selectedPeerIdRef.current !== peerId) return;
        const loaded = Array.isArray(res) ? res : res.messages || [];
        const hasMore = Array.isArray(res) ? false : Boolean(res.hasMore);
        const cursor = Array.isArray(res) ? null : res.nextCursor || null;
        const loadedReqIds = new Set(loaded.map((m) => m.clientRequestId).filter(Boolean));

        // Clean any queued offline DM items that are now confirmed on server
        for (const qItem of getOfflineQueueItems(user.id)) {
          if (
            qItem.type === 'dm:send' &&
            qItem.payload.receiverId === peerId &&
            loadedReqIds.has(qItem.payload.clientRequestId)
          ) {
            removeOfflineQueueItem(user.id, qItem.id);
          }
        }

        const remainingQueued = getQueuedDmBubbles(user, peerId).filter(
          (m) => !m.clientRequestId || !loadedReqIds.has(m.clientRequestId)
        );

        setMessages((prev) => {
          // Keep any unsent failed/sending optimistic bubbles that haven't settled yet
          const pendingLocal = prev.filter(
            (m) => m.clientStatus === 'sending' || m.clientStatus === 'failed'
          );
          const mergedPending = [...pendingLocal];
          for (const qMsg of remainingQueued) {
            if (!mergedPending.some((p) => p.clientRequestId && p.clientRequestId === qMsg.clientRequestId)) {
              mergedPending.push(qMsg);
            }
          }
          if (mergedPending.length === 0) return loaded;
          const remaining = mergedPending.filter(
            (m) => !m.clientRequestId || !loadedReqIds.has(m.clientRequestId)
          );
          return [...loaded, ...remaining];
        });
        setHasMoreOlder(hasMore);
        setNextCursor(cursor);
        setCachedDmWindow(user.id, peerId, {
          messages: loaded,
          hasMore,
          nextCursor: cursor,
        });
        setPeers((prev) =>
          prev.map((p) => (p.id === peerId ? { ...p, unreadCount: 0 } : p))
        );
        if (!cached && !opts?.silent) {
          requestAnimationFrame(() => scrollToBottom('auto'));
        }
      } catch (err: any) {
        if (!cached && !opts?.silent) {
          onToast(err?.message || 'Không thể tải lịch sử trò chuyện.', 'error');
        }
      } finally {
        if (!opts?.silent) setLoadingMessages(false);
      }
    },
    [user, scrollToBottom, onToast]
  );

  useEffect(() => {
    if (!user || !selectedPeerId) {
      setMessages([]);
      setHasMoreOlder(false);
      setNextCursor(null);
      return;
    }
    void fetchLatestConversationPage(selectedPeerId);
  }, [user, selectedPeerId, fetchLatestConversationPage]);

  useEffect(() => {
    if (!user) return;
    const handleSilentSync = () => {
      loadPeers();
      if (selectedPeerIdRef.current) {
        void fetchLatestConversationPage(selectedPeerIdRef.current, { silent: true });
      }
    };
    const handleQueueFlushed = (ev: Event) => {
      const detail = (ev as CustomEvent<{ userId?: string; flushedTypes?: string[] }>).detail;
      if (detail?.userId === user.id && detail.flushedTypes?.includes('dm:send')) {
        loadPeers();
        if (selectedPeerIdRef.current) {
          void fetchLatestConversationPage(selectedPeerIdRef.current, { silent: true });
        }
      }
    };
    window.addEventListener('to3:republish-sync', handleSilentSync);
    window.addEventListener('to3:offline-queue-flushed', handleQueueFlushed);
    return () => {
      window.removeEventListener('to3:republish-sync', handleSilentSync);
      window.removeEventListener('to3:offline-queue-flushed', handleQueueFlushed);
    };
  }, [user, loadPeers, fetchLatestConversationPage]);

  const refreshExpiredAttachment = useCallback(
    async (messageId: string): Promise<boolean> => {
      if (!user || !messageId || messageId.startsWith('optimistic-')) return false;
      try {
        const res = await apiRefreshDmAttachment(messageId);
        const refreshedAttachment = res?.attachment;
        if (!refreshedAttachment?.url) return false;
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, attachment: refreshedAttachment } : m))
        );
        if (selectedPeerIdRef.current) {
          invalidateDmWindow(user.id, selectedPeerIdRef.current);
        }
        return true;
      } catch {
        return false;
      }
    },
    [user]
  );

  // Load older page while preserving exact scroll position
  const loadOlderMessages = useCallback(async () => {
    if (!user || !selectedPeerId || !hasMoreOlder || !nextCursor || loadingOlder) return;
    const container = scrollContainerRef.current;
    const prevScrollHeight = container?.scrollHeight ?? 0;
    const prevScrollTop = container?.scrollTop ?? 0;

    setLoadingOlder(true);
    skipNextAutoScrollRef.current = true;
    try {
      const res = await apiGet<PaginatedMessagesResponse>(
        `/api/messages/${selectedPeerId}?paginated=true&limit=${PAGE_SIZE}&before=${encodeURIComponent(
          nextCursor
        )}`
      );
      const older = res.messages || [];
      setMessages((prev) => {
        const existingIds = new Set(prev.map((m) => m.id));
        const uniqueOlder = older.filter((m) => !existingIds.has(m.id));
        const merged = [...uniqueOlder, ...prev];
        setRenderLimit((curr) => Math.max(curr, merged.length));
        return merged;
      });
      setHasMoreOlder(Boolean(res.hasMore));
      setNextCursor(res.nextCursor || null);

      requestAnimationFrame(() => {
        if (container) {
          const newScrollHeight = container.scrollHeight;
          container.scrollTop = newScrollHeight - prevScrollHeight + prevScrollTop;
        }
      });
    } catch {
      skipNextAutoScrollRef.current = false;
    } finally {
      setLoadingOlder(false);
    }
  }, [user, selectedPeerId, hasMoreOlder, nextCursor, loadingOlder]);

  const handleMessageScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (el.scrollTop <= 48 && hasMoreOlder && !loadingOlder && !loadingMessages) {
      void loadOlderMessages();
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpToBottom(distanceFromBottom > 140);
  };

  // Shared idempotent reconciler for incoming created/updated DM messages
  const reconcileIncomingMessage = useCallback(
    (incoming: DirectMessage) => {
      if (!user) return;
      const activePeer = selectedPeerIdRef.current;
      const belongsToActive =
        (incoming.senderId === user.id && incoming.receiverId === activePeer) ||
        (incoming.receiverId === user.id && incoming.senderId === activePeer);

      if (belongsToActive && activePeer) {
        setMessages((prev) => {
          const existingIdx = prev.findIndex((m) => m.id === incoming.id);
          if (existingIdx >= 0) {
            const copy = [...prev];
            copy[existingIdx] = incoming;
            return copy;
          }
          const optIdx = prev.findIndex(
            (m) =>
              m.senderId === incoming.senderId &&
              (m.clientStatus === 'sending' || m.clientStatus === 'failed') &&
              ((incoming.clientRequestId && m.clientRequestId === incoming.clientRequestId) ||
                (m.content === incoming.content &&
                  (m.attachment?.url || '') === (incoming.attachment?.url || '')))
          );
          if (optIdx >= 0) {
            const copy = [...prev];
            copy[optIdx] = incoming;
            return copy;
          }
          return [...prev, incoming];
        });
        invalidateDmWindow(user.id, activePeer);

        if (incoming.senderId === activePeer && incoming.receiverId === user.id) {
          setPeerTyping(false);
          apiPatch(`/api/messages/${activePeer}/seen`, {}).catch(() => {});
        }
      }

      setPeers((prev) =>
        prev.map((p) => {
          const peerMatches = p.id === incoming.senderId || p.id === incoming.receiverId;
          if (!peerMatches) return p;
          const incrementUnread =
            incoming.receiverId === user.id && incoming.senderId !== activePeer;
          return {
            ...p,
            lastMessage:
              incoming.content || formatAttachmentPreviewText(incoming.attachment),
            lastMessageAt: incoming.createdAt,
            unreadCount: incrementUnread ? (p.unreadCount || 0) + 1 : 0,
          };
        })
      );
    },
    [user]
  );

  // Supabase Realtime subscription for direct_messages (INSERT + UPDATE including reactions & seen_at)
  useEffect(() => {
    if (!user) return;
    let active = true;
    let cleanup: (() => void) | undefined;

    (async () => {
      const supabase = await getSupabaseClient();
      if (!supabase || !active) return;

      const mapRowToDm = (row: any): DirectMessage => ({
        id: row.id,
        senderId: row.sender_id,
        senderName: row.sender_name,
        senderSystemRole: row.sender_system_role,
        receiverId: row.receiver_id,
        content: row.content || '',
        attachment: row.attachment || undefined,
        reactions:
          row.reactions && typeof row.reactions === 'object' && Object.keys(row.reactions).length > 0
            ? row.reactions
            : undefined,
        replyTo: row.reply_to || undefined,
        forwardedFrom: row.forwarded_from || undefined,
        seenAt: row.seen_at || undefined,
        createdAt: row.created_at,
        clientRequestId: row.client_request_id || undefined,
      });

      const handleIncomingInsert = (row: any) => {
        if (!row) return;
        const incoming = mapRowToDm(row);
        if (incoming.senderId !== user.id && incoming.receiverId !== user.id) return;
        reconcileIncomingMessage(incoming);
      };

      const handleIncomingUpdate = (row: any) => {
        if (!row) return;
        if (row.sender_id !== user.id && row.receiver_id !== user.id) return;
        const updated = mapRowToDm(row);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === updated.id
              ? {
                  ...m,
                  seenAt: updated.seenAt,
                  reactions: updated.reactions,
                }
              : m
          )
        );
      };

      const handleStreakRowChanged = (row: any) => {
        if (!row) return;
        if (row.user_a !== user.id && row.user_b !== user.id) return;
        const peerId = row.user_a === user.id ? row.user_b : row.user_a;
        apiGet<{ streak: DmStreakSummary }>(`/api/messages/${peerId}/streak`)
          .then((res) => {
            if (active && res?.streak) {
              applyStreakUpdate(res.streak);
            }
          })
          .catch(() => {});
      };

      const channel = supabase
        .channel(`dm-user-${user.id}`)
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'direct_messages', filter: `receiver_id=eq.${user.id}` },
          (payload) => handleIncomingInsert(payload.new)
        )
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'direct_messages', filter: `sender_id=eq.${user.id}` },
          (payload) => handleIncomingInsert(payload.new)
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'direct_messages', filter: `sender_id=eq.${user.id}` },
          (payload) => handleIncomingUpdate(payload.new)
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'direct_messages', filter: `receiver_id=eq.${user.id}` },
          (payload) => handleIncomingUpdate(payload.new)
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'dm_streaks', filter: `user_a=eq.${user.id}` },
          (payload) => handleStreakRowChanged(payload.new)
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'dm_streaks', filter: `user_b=eq.${user.id}` },
          (payload) => handleStreakRowChanged(payload.new)
        )
        .subscribe();

      cleanup = () => {
        supabase.removeChannel(channel);
      };
    })();

    return () => {
      active = false;
      if (cleanup) cleanup();
    };
  }, [user, reconcileIncomingMessage, applyStreakUpdate]);

  // Ephemeral Supabase Broadcast channel for typing indicator (when Supabase configured)
  useEffect(() => {
    if (!user || !selectedPeerId) {
      setPeerTyping(false);
      typingChannelRef.current = null;
      return;
    }
    let active = true;
    let cleanup: (() => void) | undefined;
    const roomId = [user.id, selectedPeerId].sort().join('_');

    (async () => {
      const supabase = await getSupabaseClient();
      if (!supabase || !active) return;

      const channel = supabase
        .channel(`dm-typing-${roomId}`)
        .on('broadcast', { event: 'typing' }, ({ payload }: { payload?: { userId?: string; isTyping?: boolean } }) => {
          if (!active || !payload || payload.userId !== selectedPeerId) return;
          if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
          if (payload.isTyping) {
            setPeerTyping(true);
            peerTypingTimerRef.current = setTimeout(() => {
              if (active) setPeerTyping(false);
            }, 2400);
          } else {
            setPeerTyping(false);
          }
        })
        .subscribe();

      typingChannelRef.current = channel;
      cleanup = () => {
        typingChannelRef.current = null;
        supabase.removeChannel(channel);
      };
    })();

    return () => {
      active = false;
      setPeerTyping(false);
      if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
      if (cleanup) cleanup();
    };
  }, [user, selectedPeerId]);

  // Shared single /ws/chat subscription (no duplicate WebSocket connections)
  useEffect(() => {
    if (!user) return;
    const unsubscribe = subscribeChatSocket((evt) => {
      if (evt.type === 'chat:message' && evt.message) {
        reconcileIncomingMessage(evt.message);
        if (evt.message.senderId === user.id && evt.message.clientRequestId) {
          const pending = pendingWsAcksRef.current.get(evt.message.clientRequestId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingWsAcksRef.current.delete(evt.message.clientRequestId);
            pending.resolve(evt.message);
          }
        }
      } else if (evt.type === 'chat:ack' && evt.message) {
        reconcileIncomingMessage(evt.message);
        if (evt.clientRequestId) {
          const pending = pendingWsAcksRef.current.get(evt.clientRequestId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingWsAcksRef.current.delete(evt.clientRequestId);
            pending.resolve(evt.message);
          }
        }
      } else if (evt.type === 'chat:error') {
        const errMsg = evt.error || 'Không thể lưu tin nhắn.';
        if (evt.clientRequestId) {
          const pending = pendingWsAcksRef.current.get(evt.clientRequestId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingWsAcksRef.current.delete(evt.clientRequestId);
            pending.reject(new Error(errMsg));
            return;
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.clientRequestId === evt.clientRequestId ? { ...m, clientStatus: 'failed' } : m
            )
          );
        }
        setSendStatus('error');
        setSendError(errMsg);
        onToast(errMsg, 'error');
      } else if (evt.type === 'chat:updated' && evt.message) {
        const updated = evt.message;
        setMessages((prev) =>
          prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m))
        );
        if (selectedPeerIdRef.current) {
          invalidateDmWindow(user.id, selectedPeerIdRef.current);
        }
      } else if (evt.type === 'chat:seen') {
        if (evt.seenByUserId === selectedPeerIdRef.current) {
          const idSet = new Set(evt.updatedIds || []);
          setMessages((prev) =>
            prev.map((m) =>
              m.senderId === user.id &&
              m.receiverId === evt.seenByUserId &&
              (idSet.size === 0 ? !m.seenAt : idSet.has(m.id))
                ? { ...m, seenAt: evt.seenAt }
                : m
            )
          );
        }
      } else if (evt.type === 'typing') {
        if (evt.senderId === selectedPeerIdRef.current) {
          if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
          if (evt.isTyping) {
            setPeerTyping(true);
            peerTypingTimerRef.current = setTimeout(() => {
              setPeerTyping(false);
            }, 2400);
          } else {
            setPeerTyping(false);
          }
        }
      } else if (evt.type === 'dm:streak' && evt.streak) {
        applyStreakUpdate(evt.streak);
      } else if (evt.type === 'ws:reconnected') {
        loadPeers();
        if (selectedPeerIdRef.current) {
          void fetchLatestConversationPage(selectedPeerIdRef.current, { silent: true });
        }
      }
    });
    return () => {
      unsubscribe();
      for (const [, entry] of pendingWsAcksRef.current) {
        clearTimeout(entry.timer);
      }
      pendingWsAcksRef.current.clear();
    };
  }, [user, reconcileIncomingMessage, applyStreakUpdate, loadPeers, fetchLatestConversationPage, onToast]);

  useEffect(() => {
    if (skipNextAutoScrollRef.current) {
      skipNextAutoScrollRef.current = false;
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 180) {
      scrollToBottom('smooth');
    }
  }, [messages.length, scrollToBottom]);

  const emitTypingBroadcast = useCallback(
    (isTyping: boolean) => {
      if (!user || !selectedPeerId) return;
      const now = Date.now();
      if (isTyping && now - lastTypingEmitRef.current < 1100) return;
      lastTypingEmitRef.current = now;

      const channel = typingChannelRef.current;
      if (channel) {
        channel
          .send({
            type: 'broadcast',
            event: 'typing',
            payload: { userId: user.id, isTyping },
          })
          .catch(() => {});
        return;
      }

      sendChatSocketEvent({
        type: 'typing',
        receiverId: selectedPeerId,
        isTyping,
      });
    },
    [user, selectedPeerId]
  );

  const filteredPeers = useMemo(() => {
    const q = peerSearch.trim().toLowerCase();
    if (!q) return peers;
    return peers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.roleTitle.toLowerCase().includes(q) ||
        p.systemRole.toLowerCase().includes(q)
    );
  }, [peers, peerSearch]);

  const activePeer = useMemo(
    () => peers.find((p) => p.id === selectedPeerId) || null,
    [peers, selectedPeerId]
  );

  const isPeerOnline = (peer: ChatPeer): boolean => {
    if (onlineUserIds?.has(peer.id)) return true;
    return Boolean(peer.isOnline);
  };

  const getPeerStatusLabel = (peer: ChatPeer): string => {
    if (peerTyping && peer.id === selectedPeerId) {
      return 'Đang nhập...';
    }
    if (isPeerOnline(peer)) {
      return 'Đang hoạt động';
    }
    const seenIso = lastSeenMap?.[peer.id] || peer.lastSeenAt;
    if (seenIso) {
      return `Hoạt động gần đây: ${formatViDateTime(seenIso)}`;
    }
    return peer.roleTitle;
  };

  const handleUploadAttachment = async (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: 'image' | 'video' | 'document'
  ) => {
    const rawFile = e.target.files?.[0];
    if (!rawFile) return;

    if (kind === 'video' && rawFile.size > 25 * 1024 * 1024) {
      onToast('Video vượt quá giới hạn tối đa 25 MB.', 'error');
      e.target.value = '';
      return;
    }
    if (kind !== 'video' && rawFile.size > 15 * 1024 * 1024 && kind === 'document') {
      onToast('Tài liệu vượt quá giới hạn tối đa 10 MB.', 'error');
      e.target.value = '';
      return;
    }

    setUploading(true);
    try {
      if (kind === 'image') {
        const optimized = await optimizeImageForContext(rawFile, 'chat');
        const uploaded = await apiUpload(optimized, 'dm');
        const storagePath = resolveUploadedStoragePath(uploaded);
        setPendingAttachment({
          url: uploaded.url,
          ...(storagePath ? { storagePath } : {}),
          fileName: uploaded.originalName,
          fileSize: uploaded.fileSize,
          kind: 'image',
        });
        onToast(`Đã đính kèm ảnh "${uploaded.originalName}"`, 'success');
      } else if (kind === 'video') {
        const [{ posterFile }, uploadedVideo] = await Promise.all([
          extractVideoPoster(rawFile),
          apiUpload(rawFile, 'dm'),
        ]);
        let posterUrl: string | undefined;
        let posterStoragePath: string | undefined;
        if (posterFile) {
          const uploadedPoster = await apiUpload(posterFile, 'dm').catch(() => null);
          posterUrl = uploadedPoster?.url;
          posterStoragePath = resolveUploadedStoragePath(uploadedPoster);
        }
        const storagePath = resolveUploadedStoragePath(uploadedVideo);
        setPendingAttachment({
          url: uploadedVideo.url,
          ...(storagePath ? { storagePath } : {}),
          fileName: uploadedVideo.originalName,
          fileSize: uploadedVideo.fileSize,
          kind: 'video',
          ...(posterUrl ? { posterUrl } : {}),
          ...(posterStoragePath ? { posterStoragePath } : {}),
          mimeType: rawFile.type || undefined,
        });
        onToast(`Đã đính kèm video "${uploadedVideo.originalName}"`, 'success');
      } else {
        const uploaded = await apiUpload(rawFile, 'dm');
        const storagePath = resolveUploadedStoragePath(uploaded);
        setPendingAttachment({
          url: uploaded.url,
          ...(storagePath ? { storagePath } : {}),
          fileName: uploaded.originalName,
          fileSize: uploaded.fileSize,
          kind: 'document',
        });
        onToast(`Đã đính kèm "${uploaded.originalName}"`, 'success');
      }
    } catch (err: any) {
      onToast(err?.message || 'Không thể tải tệp lên.', 'error');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const sendPayload = async (params: {
    tempId: string;
    content: string;
    attachment?: ChatAttachment;
    replyTo?: MessageQuote;
    forwardedFrom?: MessageForwardInfo;
    clientRequestId: string;
    isRetry?: boolean;
  }) => {
    if (!user || !selectedPeerId) return;

    const queueDmOffline = async () => {
      enqueueOfflineOperation(user.id, {
        type: 'dm:send',
        payload: {
          receiverId: selectedPeerId,
          content: params.content,
          attachment: params.attachment,
          replyTo: params.replyTo,
          forwardedFrom: params.forwardedFrom,
          clientRequestId: params.clientRequestId,
        },
      });
      setMessages((prev) =>
        prev.map((m) => (m.id === params.tempId ? { ...m, clientStatus: 'failed' } : m))
      );
      if (!params.isRetry) {
        msgRequestIdsRef.current[selectedPeerId] = generateClientRequestId();
        await dmDraft.clearDraft();
        setText('');
        setPendingAttachment(null);
        setReplyingTo(null);
      }
      setSendStatus('offline');
      setSendError('Mất kết nối Internet.');
      onToast('Mất kết nối Internet. Tin nhắn đã lưu vào hàng đợi và sẽ tự gửi khi có mạng lại.', 'error');
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await queueDmOffline();
      return;
    }

    setSending(true);
    setSendStatus('saving');
    setSendError(null);
    emitTypingBroadcast(false);

    try {
      let confirmedViaWs = false;
      if (isChatSocketReady()) {
        const wsAckPromise = new Promise<DirectMessage>((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingWsAcksRef.current.delete(params.clientRequestId);
            reject(new Error('__WS_ACK_TIMEOUT__'));
          }, 6000);
          pendingWsAcksRef.current.set(params.clientRequestId, { resolve, reject, timer });
        });

        const queued = sendChatSocketEvent({
          type: 'chat:send',
          receiverId: selectedPeerId,
          content: params.content,
          attachment: params.attachment,
          replyTo: params.replyTo ? { id: params.replyTo.id } : undefined,
          forwardedFrom: params.forwardedFrom,
          clientRequestId: params.clientRequestId,
        });

        if (queued) {
          try {
            await wsAckPromise;
            confirmedViaWs = true;
          } catch (wsErr: any) {
            if (wsErr?.message !== '__WS_ACK_TIMEOUT__') {
              throw wsErr;
            }
          }
        } else {
          const pending = pendingWsAcksRef.current.get(params.clientRequestId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingWsAcksRef.current.delete(params.clientRequestId);
          }
        }
      }

      if (!confirmedViaWs) {
        const created = await apiPost<DirectMessage & { streakUpdate?: DmStreakSummary }>(
          '/api/messages',
          {
            receiverId: selectedPeerId,
            content: params.content,
            attachment: params.attachment,
            replyTo: params.replyTo ? { id: params.replyTo.id } : undefined,
            forwardedFrom: params.forwardedFrom,
            clientRequestId: params.clientRequestId,
          }
        );
        const { streakUpdate, ...cleanMsg } = created;
        setMessages((prev) => {
          const filtered = prev.filter((m) => m.id !== params.tempId && m.id !== cleanMsg.id);
          return [...filtered, cleanMsg];
        });
        invalidateDmWindow(user.id, selectedPeerId);
        setPeers((prev) =>
          prev.map((p) =>
            p.id === selectedPeerId
              ? {
                  ...p,
                  lastMessage: cleanMsg.content || formatAttachmentPreviewText(cleanMsg.attachment),
                  lastMessageAt: cleanMsg.createdAt,
                  ...(streakUpdate ? { streak: streakUpdate } : {}),
                }
              : p
          )
        );
        if (streakUpdate?.incrementedNow && streakUpdate.milestoneReached) {
          onToast(
            `Chúc mừng! Chuỗi tương tác đạt mốc ${streakUpdate.milestoneReached} ngày liên tiếp!`,
            'success'
          );
        }
      }

      // Remove from offline queue if it was previously queued
      for (const qItem of getOfflineQueueItems(user.id)) {
        if (
          qItem.type === 'dm:send' &&
          qItem.payload.clientRequestId === params.clientRequestId
        ) {
          removeOfflineQueueItem(user.id, qItem.id);
        }
      }

      if (!params.isRetry) {
        msgRequestIdsRef.current[selectedPeerId] = generateClientRequestId();
        await dmDraft.clearDraft();
        setText('');
        setPendingAttachment(null);
        setReplyingTo(null);
      }
      setSendStatus(null);
      setSendError(null);
    } catch (err: any) {
      if (isNetworkFailure(err)) {
        await queueDmOffline();
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === params.tempId ? { ...m, clientStatus: 'failed' } : m))
        );
        setSendStatus('error');
        setSendError(err?.message || 'Không thể gửi tin nhắn.');
        onToast(err?.message || 'Không thể gửi tin nhắn.', 'error');
      }
    } finally {
      setSending(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !selectedPeerId) return;
    const trimmed = text.trim();
    if (!trimmed && !pendingAttachment) return;

    const clientRequestId =
      msgRequestIdsRef.current[selectedPeerId] ||
      (msgRequestIdsRef.current[selectedPeerId] = generateClientRequestId());

    const quotePayload = replyingTo ? buildQuoteFromMessage(replyingTo) : undefined;
    const tempId = `optimistic-${clientRequestId}`;
    const optimistic: DirectMessage = {
      id: tempId,
      senderId: user.id,
      senderName: user.name,
      senderSystemRole: user.role,
      receiverId: selectedPeerId,
      content: trimmed,
      attachment: pendingAttachment || undefined,
      replyTo: quotePayload,
      createdAt: new Date().toISOString(),
      clientStatus: 'sending',
      clientRequestId,
    };

    setMessages((prev) => [...prev, optimistic]);
    setShowEmojiPicker(false);
    setActiveReactionMsgId(null);
    requestAnimationFrame(() => scrollToBottom('smooth'));

    await sendPayload({
      tempId,
      content: trimmed,
      attachment: pendingAttachment || undefined,
      replyTo: quotePayload,
      clientRequestId,
    });
  };

  const handleRetryFailed = (failedMsg: DirectMessage) => {
    const reqId = failedMsg.clientRequestId || generateClientRequestId();
    setMessages((prev) =>
      prev.map((m) => (m.id === failedMsg.id ? { ...m, clientStatus: 'sending' } : m))
    );
    void sendPayload({
      tempId: failedMsg.id,
      content: failedMsg.content,
      attachment: failedMsg.attachment,
      replyTo: failedMsg.replyTo,
      forwardedFrom: failedMsg.forwardedFrom,
      clientRequestId: reqId,
      isRetry: true,
    });
  };

  // Optimistic Emoji Reaction Toggle on DM Message
  const handleToggleReaction = async (msg: DirectMessage, emoji: string) => {
    if (!user || msg.clientStatus === 'sending' || msg.clientStatus === 'failed') return;
    setActiveReactionMsgId(null);

    const prevReactionsSnapshot = msg.reactions ? { ...msg.reactions } : undefined;
    const nextReactions: Record<string, string[]> = {};
    if (msg.reactions) {
      for (const [k, v] of Object.entries(msg.reactions)) {
        if (Array.isArray(v) && v.length > 0) {
          nextReactions[k] = [...v];
        }
      }
    }
    const current = nextReactions[emoji] || [];
    if (current.includes(user.id)) {
      const filtered = current.filter((uid) => uid !== user.id);
      if (filtered.length > 0) {
        nextReactions[emoji] = filtered;
      } else {
        delete nextReactions[emoji];
      }
    } else {
      nextReactions[emoji] = [...current, user.id];
    }

    const optimisticReactions =
      Object.keys(nextReactions).length > 0 ? nextReactions : undefined;

    // Immediate Optimistic UI update
    setMessages((prev) =>
      prev.map((m) => (m.id === msg.id ? { ...m, reactions: optimisticReactions } : m))
    );

    try {
      const updated = await apiPost<DirectMessage>(`/api/messages/${msg.id}/react`, { emoji });
      setMessages((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
      if (selectedPeerId) invalidateDmWindow(user.id, selectedPeerId);
    } catch (err: any) {
      // Rollback cleanly on failure
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, reactions: prevReactionsSnapshot } : m))
      );
      onToast(err?.message || 'Không thể thả cảm xúc cho tin nhắn.', 'error');
    }
  };

  const handleJumpToQuoted = (quoteId: string) => {
    const el = document.getElementById(`msg-bubble-${quoteId}`);
    if (!el) {
      onToast('Tin nhắn gốc nằm ở phần lịch sử cũ hơn — hãy cuộn lên để tải thêm.', 'error');
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMsgId(quoteId);
    setTimeout(() => {
      setHighlightedMsgId((curr) => (curr === quoteId ? null : curr));
    }, 1800);
  };

  const openForwardModal = (msg: DirectMessage) => {
    setForwardingMsg(msg);
    setForwardSearch('');
    setForwardTargetIds([]);
    setActiveReactionMsgId(null);
  };

  const toggleForwardTarget = (peerId: string) => {
    setForwardTargetIds((prev) =>
      prev.includes(peerId) ? prev.filter((id) => id !== peerId) : [...prev, peerId]
    );
  };

  const handleConfirmForward = async () => {
    if (!user || !forwardingMsg || forwardTargetIds.length === 0) return;
    setForwardingBusy(true);
    const forwardInfo: MessageForwardInfo = {
      originalSenderName: forwardingMsg.forwardedFrom?.originalSenderName || forwardingMsg.senderName,
      originalMessageId: forwardingMsg.id,
    };

    try {
      const createdList = await Promise.all(
        forwardTargetIds.map((targetId) =>
          apiPost<DirectMessage>('/api/messages', {
            receiverId: targetId,
            content: forwardingMsg.content,
            attachment: forwardingMsg.attachment,
            forwardedFrom: forwardInfo,
            clientRequestId: generateClientRequestId(),
          })
        )
      );

      for (const created of createdList) {
        reconcileIncomingMessage(created);
      }
      onToast(`Đã chuyển tiếp tin nhắn tới ${createdList.length} thành viên.`, 'success');
      setForwardingMsg(null);
      setForwardTargetIds([]);
    } catch (err: any) {
      onToast(err?.message || 'Không thể chuyển tiếp tin nhắn.', 'error');
    } finally {
      setForwardingBusy(false);
    }
  };

  const forwardablePeers = useMemo(() => {
    const q = forwardSearch.trim().toLowerCase();
    if (!q) return peers;
    return peers.filter(
      (p) => p.name.toLowerCase().includes(q) || p.roleTitle.toLowerCase().includes(q)
    );
  }, [peers, forwardSearch]);

  const visibleMessages = useMemo(() => {
    if (messages.length <= renderLimit) return messages;
    return messages.slice(messages.length - renderLimit);
  }, [messages, renderLimit]);

  const hiddenBufferedCount = messages.length - visibleMessages.length;

  if (!user) {
    return (
      <div className="py-16 max-w-lg mx-auto">
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
            <Lock className="w-6 h-6" />
          </div>
          <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
            Chat riêng 1–1 Tổ 3
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            Vui lòng đăng nhập tài khoản Thành viên, Tổ trưởng hoặc Quản trị viên để nhắn tin
            riêng và trao đổi hình ảnh, video, tài liệu trực tiếp cùng các bạn trong Tổ 3.
          </p>
          <button
            type="button"
            onClick={onRequireAuth}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors"
          >
            <span>Đăng nhập ngay</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-16 pt-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900 dark:text-white">
            Tin nhắn riêng 1–1
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Trao đổi học tập trực tiếp theo thời gian thực, hỗ trợ ảnh, video, tài liệu và phản hồi nhanh
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span>Đang đăng nhập:</span>
          <strong className="text-slate-900 dark:text-white">{user.name}</strong>
          <RoleBadge role={user.role} />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 min-h-[560px]">
        {/* Left Peer Sidebar */}
        <aside className="lg:col-span-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden">
          <div className="p-4 border-b border-slate-200 dark:border-slate-800">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={peerSearch}
                onChange={(e) => setPeerSearch(e.target.value)}
                placeholder="Tìm thành viên, Tổ trưởng..."
                className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 max-h-[500px]">
            {loadingPeers ? (
              <div className="p-4 space-y-3">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-12 rounded-xl bg-slate-100 dark:bg-slate-800 animate-pulse" />
                ))}
              </div>
            ) : filteredPeers.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 space-y-2">
                <p>Chưa có thành viên khác đăng ký tài khoản.</p>
                <p className="text-slate-400">
                  Admin có thể tạo thêm tài khoản Member hoặc Leader trong Cổng Admin.
                </p>
              </div>
            ) : (
              filteredPeers.map((peer) => {
                const active = peer.id === selectedPeerId;
                const online = isPeerOnline(peer);
                return (
                  <button
                    key={peer.id}
                    type="button"
                    onClick={() => selectPeer(peer.id)}
                    className={`w-full text-left px-4 py-3.5 flex items-start gap-3 transition-colors ${
                      active
                        ? 'bg-blue-50/80 dark:bg-blue-950/40'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <MemberAvatar
                      name={peer.name}
                      accentColor={peer.accentColor}
                      avatarUrl={peer.avatarUrl}
                      isOnline={online}
                      size="md"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">
                            {peer.name}
                          </span>
                          <StreakBadge streak={peer.streak} compact />
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {peer.unreadCount && peer.unreadCount > 0 ? (
                            <span className="px-1.5 py-0.5 rounded-md bg-blue-600 text-white text-[10px] font-bold">
                              {peer.unreadCount}
                            </span>
                          ) : null}
                          <RoleBadge role={peer.systemRole} />
                        </div>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                        {peer.lastMessage || (online ? 'Đang hoạt động' : peer.roleTitle)}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Conversation Pane */}
        <section className="lg:col-span-8 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden relative">
          {!activePeer ? (
            <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3">
              <MessageCircle className="w-10 h-10 text-blue-600 dark:text-blue-400" />
              <p className="font-display text-lg font-bold text-slate-900 dark:text-white">
                Chọn một thành viên để bắt đầu trò chuyện
              </p>
              <p className="text-sm text-slate-500 dark:text-slate-400 max-w-sm">
                Tin nhắn riêng 1–1 được bảo mật giữa hai người và hỗ trợ gửi ảnh, video, tài liệu học tập.
              </p>
            </div>
          ) : (
            <>
              {/* Active Peer Header */}
              <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <MemberAvatar
                    name={activePeer.name}
                    accentColor={activePeer.accentColor}
                    avatarUrl={activePeer.avatarUrl}
                    isOnline={isPeerOnline(activePeer)}
                    size="sm"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white truncate">
                        {activePeer.name}
                      </h2>
                      <StreakBadge streak={activePeer.streak} />
                      <RoleBadge role={activePeer.systemRole} />
                    </div>
                    <p
                      className={`text-xs truncate ${
                        peerTyping
                          ? 'text-blue-600 dark:text-blue-400 font-medium'
                          : isPeerOnline(activePeer)
                            ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                            : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {getPeerStatusLabel(activePeer)}
                    </p>
                  </div>
                </div>

                {onStartVoiceCall && (
                  <button
                    type="button"
                    disabled={Boolean(voiceCallActive)}
                    onClick={() => onStartVoiceCall(activePeer)}
                    title={
                      voiceCallActive
                        ? 'Bạn đang ở trong một cuộc gọi khác'
                        : `Gọi thoại cho ${activePeer.name}`
                    }
                    aria-label={`Gọi thoại cho ${activePeer.name}`}
                    className="min-h-[44px] min-w-[44px] px-3 sm:px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 dark:text-slate-200 text-xs font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap shrink-0"
                  >
                    <Phone className="w-4 h-4 shrink-0" />
                    <span className="hidden sm:inline">Gọi thoại</span>
                  </button>
                )}
              </div>

              <StreakRiskBanner peerName={activePeer.name} streak={activePeer.streak} />

              {/* Message Feed */}
              <div
                ref={scrollContainerRef}
                onScroll={handleMessageScroll}
                className="flex-1 overflow-y-auto p-5 space-y-4 bg-slate-50/60 dark:bg-slate-950/40 max-h-[410px] relative"
              >
                {hasMoreOlder && !loadingMessages && (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      disabled={loadingOlder}
                      onClick={() => void loadOlderMessages()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:border-blue-400 transition-colors"
                    >
                      {loadingOlder ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ChevronUp className="w-3.5 h-3.5" />
                      )}
                      <span>{loadingOlder ? 'Đang tải...' : 'Tải tin nhắn cũ hơn'}</span>
                    </button>
                  </div>
                )}

                {hiddenBufferedCount > 0 && (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      onClick={() => setRenderLimit((curr) => curr + 50)}
                      className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Hiển thị thêm {Math.min(50, hiddenBufferedCount)} tin nhắn trước đó
                    </button>
                  </div>
                )}

                {loadingMessages ? (
                  <div className="space-y-3 py-4">
                    {[0, 1, 2].map((idx) => (
                      <div
                        key={idx}
                        className={`flex ${idx % 2 === 0 ? 'justify-start' : 'justify-end'}`}
                      >
                        <div className="w-48 h-12 rounded-2xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse" />
                      </div>
                    ))}
                  </div>
                ) : visibleMessages.length === 0 ? (
                  <div className="text-center text-xs text-slate-500 py-12">
                    Chưa có tin nhắn nào giữa bạn và {activePeer.name}. Hãy gửi lời chào!
                  </div>
                ) : (
                  visibleMessages.map((msg, idx) => {
                    const isMine = msg.senderId === user.id;
                    const prevMsg = idx > 0 ? visibleMessages[idx - 1] : null;
                    const currentDay = new Date(msg.createdAt).toDateString();
                    const prevDay = prevMsg ? new Date(prevMsg.createdAt).toDateString() : null;
                    const showDateDivider = currentDay !== prevDay;
                    const canInteract =
                      msg.clientStatus !== 'sending' && msg.clientStatus !== 'failed';
                    const reactionEntries = msg.reactions
                      ? Object.entries(msg.reactions).filter(
                          ([, uids]) => Array.isArray(uids) && uids.length > 0
                        )
                      : [];
                    const isPickerOpen = activeReactionMsgId === msg.id;
                    const isHighlighted = highlightedMsgId === msg.id;

                    const statusText = !isMine
                      ? ''
                      : msg.clientStatus === 'sending'
                        ? ' · Đang gửi...'
                        : msg.clientStatus === 'failed'
                          ? ' · Gửi thất bại'
                          : msg.seenAt
                            ? ' · Đã xem'
                            : isPeerOnline(activePeer)
                              ? ' · Đã nhận'
                              : ' · Đã gửi';

                    return (
                      <React.Fragment key={msg.id}>
                        {showDateDivider && (
                          <div className="flex items-center justify-center my-2">
                            <span className="px-3 py-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 text-[11px] font-medium text-slate-600 dark:text-slate-300">
                              {getDateDividerLabel(msg.createdAt)}
                            </span>
                          </div>
                        )}
                        <div
                          id={`msg-bubble-${msg.id}`}
                          className={`group flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                        >
                          <div
                            className={`flex items-end gap-1.5 max-w-[88%] ${
                              isMine ? 'flex-row-reverse' : 'flex-row'
                            }`}
                          >
                            <div
                              className={`relative rounded-2xl px-4 py-2.5 text-sm space-y-2 transition-shadow ${
                                isHighlighted ? 'ring-2 ring-amber-400 shadow-lg' : ''
                              } ${
                                isMine
                                  ? msg.clientStatus === 'failed'
                                    ? 'bg-rose-600 text-white'
                                    : msg.clientStatus === 'sending'
                                      ? 'bg-blue-500/85 text-white'
                                      : 'bg-blue-600 text-white'
                                  : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100'
                              }`}
                            >
                              {msg.forwardedFrom && (
                                <div
                                  className={`flex items-center gap-1 text-[11px] italic ${
                                    isMine
                                      ? 'text-blue-100/90'
                                      : 'text-slate-500 dark:text-slate-400'
                                  }`}
                                >
                                  <Forward className="w-3 h-3 shrink-0" />
                                  <span>
                                    Chuyển tiếp từ {msg.forwardedFrom.originalSenderName}
                                  </span>
                                </div>
                              )}

                              {msg.replyTo && (
                                <button
                                  type="button"
                                  onClick={() => handleJumpToQuoted(msg.replyTo!.id)}
                                  className={`w-full text-left pl-2.5 pr-2 py-1.5 rounded-lg border-l-2 text-xs transition-colors ${
                                    isMine
                                      ? 'bg-blue-700/50 border-blue-200 text-blue-50 hover:bg-blue-700/70'
                                      : 'bg-slate-100 dark:bg-slate-800/80 border-blue-500 text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                                  }`}
                                >
                                  <p className="font-semibold truncate">{msg.replyTo.senderName}</p>
                                  <p className="truncate opacity-85">
                                    {msg.replyTo.content ||
                                      (msg.replyTo.attachmentFileName
                                        ? `[${
                                            msg.replyTo.attachmentKind === 'image'
                                              ? 'Ảnh'
                                              : msg.replyTo.attachmentKind === 'video'
                                                ? 'Video'
                                                : msg.replyTo.attachmentKind === 'pinterest_gif'
                                                  ? 'GIF Pinterest'
                                                  : 'Tệp'
                                          }] ${msg.replyTo.attachmentFileName}`
                                        : 'Tin nhắn đính kèm')}
                                  </p>
                                </button>
                              )}

                              {msg.content && (
                                <p className="whitespace-pre-line leading-relaxed break-words">
                                  {msg.content}
                                </p>
                              )}

                              {msg.attachment && msg.attachment.kind === 'image' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setLightboxImage({
                                      url: msg.attachment!.url,
                                      name: msg.attachment!.fileName,
                                    })
                                  }
                                  className="block text-left focus:outline-none"
                                  title="Bấm để xem ảnh rõ hơn"
                                >
                                  <SafeImage
                                    src={msg.attachment.url}
                                    alt={msg.attachment.fileName}
                                    onErrorRetry={() => refreshExpiredAttachment(msg.id)}
                                    className="rounded-xl max-h-60 object-cover cursor-zoom-in"
                                  />
                                </button>
                              )}

                              {msg.attachment && msg.attachment.kind === 'video' && (
                                <SafeVideo
                                  src={msg.attachment.url}
                                  posterUrl={msg.attachment.posterUrl}
                                  title={msg.attachment.fileName}
                                  onErrorRetry={() => refreshExpiredAttachment(msg.id)}
                                  className="max-w-[260px]"
                                />
                              )}

                              {msg.attachment && msg.attachment.kind === 'pinterest_gif' && (
                                <PinterestGifEmbed
                                  pinUrl={msg.attachment.url}
                                  pinId={msg.attachment.pinId}
                                  embedUrl={msg.attachment.embedUrl}
                                  isMine={isMine}
                                  variant="bubble"
                                  onExpand={() =>
                                    setLightboxPinterest({
                                      url: msg.attachment!.url,
                                      pinId: msg.attachment!.pinId,
                                      embedUrl: msg.attachment!.embedUrl,
                                      title: msg.attachment!.fileName || 'Pinterest Meme GIF',
                                    })
                                  }
                                />
                              )}

                              {msg.attachment && msg.attachment.kind === 'document' && (
                                <a
                                  href={msg.attachment.url}
                                  download={msg.attachment.fileName}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-xs font-medium ${
                                    isMine
                                      ? 'bg-blue-700/60 border-blue-400/40 text-white'
                                      : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
                                  }`}
                                >
                                  <FileText className="w-4 h-4 shrink-0" />
                                  <span className="truncate flex-1">{msg.attachment.fileName}</span>
                                  <Download className="w-3.5 h-3.5 shrink-0" />
                                </a>
                              )}
                            </div>

                            {/* Quick Action Bar: Reaction, Reply/Quote, Forward */}
                            {canInteract && (
                              <div
                                className={`relative flex items-center gap-0.5 transition-opacity ${
                                  isPickerOpen
                                    ? 'opacity-100'
                                    : 'opacity-80 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100'
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    setActiveReactionMsgId((curr) =>
                                      curr === msg.id ? null : msg.id
                                    )
                                  }
                                  title="Thả cảm xúc"
                                  aria-label="Thả cảm xúc"
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-amber-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
                                >
                                  <SmilePlus className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReplyingTo(msg);
                                    setActiveReactionMsgId(null);
                                    composerInputRef.current?.focus();
                                  }}
                                  title="Trả lời tin nhắn này"
                                  aria-label="Trả lời tin nhắn này"
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-blue-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
                                >
                                  <Reply className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openForwardModal(msg)}
                                  title="Chuyển tiếp tin nhắn"
                                  aria-label="Chuyển tiếp tin nhắn"
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-violet-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
                                >
                                  <Forward className="w-3.5 h-3.5" />
                                </button>

                                <AnimatePresence>
                                  {isPickerOpen && (
                                    <motion.div
                                      initial={{ opacity: 0, scale: 0.88, y: 6 }}
                                      animate={{ opacity: 1, scale: 1, y: 0 }}
                                      exit={{ opacity: 0, scale: 0.88, y: 6 }}
                                      transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                                      className={`absolute bottom-8 z-30 flex items-center gap-1 px-2 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl origin-bottom ${
                                        isMine ? 'right-0' : 'left-0'
                                      }`}
                                    >
                                      {DM_REACTION_EMOJIS.map((emoji) => {
                                        const reacted = Boolean(
                                          msg.reactions?.[emoji]?.includes(user.id)
                                        );
                                        return (
                                          <button
                                            key={emoji}
                                            type="button"
                                            onClick={() => void handleToggleReaction(msg, emoji)}
                                            className={`w-7 h-7 rounded-lg text-sm flex items-center justify-center transition-transform hover:scale-110 active:scale-95 ${
                                              reacted
                                                ? 'bg-blue-100 dark:bg-blue-900/60'
                                                : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                                            }`}
                                          >
                                            {emoji}
                                          </button>
                                        );
                                      })}
                                    </motion.div>
                                  )}
                                </AnimatePresence>
                              </div>
                            )}
                          </div>

                          {/* Reaction Chips beneath Bubble */}
                          <AnimatePresence initial={false}>
                            {reactionEntries.length > 0 && (
                              <motion.div
                                initial={{ opacity: 0, y: 4, scale: 0.95 }}
                                animate={{ opacity: 1, y: 0, scale: 1 }}
                                exit={{ opacity: 0, scale: 0.95 }}
                                transition={{ duration: 0.16 }}
                                className="flex flex-wrap items-center gap-1 mt-1 px-1"
                              >
                                {reactionEntries.map(([emoji, uids]) => {
                                  const iReacted = uids.includes(user.id);
                                  return (
                                    <motion.button
                                      key={emoji}
                                      type="button"
                                      layout
                                      initial={{ scale: 0.8, opacity: 0 }}
                                      animate={{ scale: 1, opacity: 1 }}
                                      whileTap={{ scale: 0.92 }}
                                      disabled={!canInteract}
                                      onClick={() => void handleToggleReaction(msg, emoji)}
                                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] font-medium transition-colors ${
                                        iReacted
                                          ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-400 dark:border-blue-600 text-blue-700 dark:text-blue-300'
                                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-blue-400'
                                      }`}
                                    >
                                      <span>{emoji}</span>
                                      <span className="font-mono-num">{uids.length}</span>
                                    </motion.button>
                                  );
                                })}
                              </motion.div>
                            )}
                          </AnimatePresence>

                          <div className="flex items-center gap-2 mt-1 px-1">
                            <span
                              className={`text-[10px] font-mono-num ${
                                msg.clientStatus === 'failed'
                                  ? 'text-rose-600 dark:text-rose-400 font-semibold'
                                  : 'text-slate-400'
                              }`}
                            >
                              {formatViDateTime(msg.createdAt)}
                              {statusText}
                            </span>
                            {isMine && msg.clientStatus === 'failed' && (
                              <button
                                type="button"
                                onClick={() => handleRetryFailed(msg)}
                                className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Thử lại</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </React.Fragment>
                    );
                  })
                )}

                <AnimatePresence>
                  {peerTyping && (
                    <motion.div
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 6 }}
                      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                      className="flex items-start"
                    >
                      <div className="rounded-2xl px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                        {activePeer.name} đang nhập...
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                <div ref={endRef} />
              </div>

              <AnimatePresence>
                {showJumpToBottom && (
                  <motion.button
                    type="button"
                    initial={{ opacity: 0, y: 8, scale: 0.92 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 8, scale: 0.92 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    whileHover={{ scale: 1.03 }}
                    whileTap={{ scale: 0.96 }}
                    onClick={() => scrollToBottom('smooth')}
                    className="absolute right-5 bottom-24 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-blue-600 text-white text-xs font-semibold shadow-lg hover:opacity-95 transition-opacity"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                    <span>Tin nhắn mới nhất</span>
                  </motion.button>
                )}
              </AnimatePresence>

              {/* Replying / Quote Banner */}
              <AnimatePresence initial={false}>
                {replyingTo && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    className="overflow-hidden border-t border-slate-200 dark:border-slate-800 bg-blue-50/70 dark:bg-blue-950/30"
                  >
                    <div className="px-5 py-2 flex items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-2 min-w-0 border-l-2 border-blue-500 pl-2.5">
                        <Reply className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                        <div className="min-w-0">
                          <p className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                            Đang trả lời {replyingTo.senderName}
                          </p>
                          <p className="text-slate-500 dark:text-slate-400 truncate">
                            {replyingTo.content || formatAttachmentPreviewText(replyingTo.attachment)}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setReplyingTo(null)}
                        className="p-1 text-slate-400 hover:text-rose-600"
                        aria-label="Hủy trả lời"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Pending Attachment Preview */}
              <AnimatePresence initial={false}>
                {pendingAttachment && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    className="overflow-hidden border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950"
                  >
                    <div className="px-5 py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        {pendingAttachment.kind === 'image' ? (
                          <ImagePlus className="w-4 h-4 text-blue-600 shrink-0" />
                        ) : pendingAttachment.kind === 'video' ? (
                          <Film className="w-4 h-4 text-emerald-600 shrink-0" />
                        ) : pendingAttachment.kind === 'pinterest_gif' ? (
                          <Sparkles className="w-4 h-4 text-rose-500 shrink-0" />
                        ) : (
                          <FileText className="w-4 h-4 text-violet-600 shrink-0" />
                        )}
                        <span className="truncate font-medium text-slate-700 dark:text-slate-200">
                          {pendingAttachment.kind === 'pinterest_gif'
                            ? `Meme GIF Pinterest (Pin #${pendingAttachment.pinId || ''})`
                            : `${pendingAttachment.fileName} (${pendingAttachment.fileSize})`}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setPendingAttachment(null)}
                        className="p-1 text-slate-400 hover:text-rose-600"
                        aria-label="Gỡ tệp đính kèm"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {(sendStatus || dmDraft.status !== 'idle' || dmDraft.restoredFromServer) && (
                <div className="px-4 pt-2 border-t border-slate-100 dark:border-slate-800/80 flex items-center justify-between">
                  <SaveStatusBadge
                    status={sendStatus || dmDraft.status}
                    errorMessage={sendError || dmDraft.errorMessage}
                    restored={dmDraft.restoredFromServer}
                    onRetry={dmDraft.retry}
                  />
                </div>
              )}

              {/* Message Composer */}
              <form
                onSubmit={handleSend}
                className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 relative"
              >
                <AnimatePresence>
                  {showEmojiPicker && (
                    <motion.div
                      initial={{ opacity: 0, scale: 0.9, y: 6 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.9, y: 6 }}
                      transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                      className="absolute bottom-16 left-4 z-20 p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl flex items-center gap-1 origin-bottom-left"
                    >
                      {QUICK_EMOJIS.map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          onClick={() => {
                            setText((prev) => `${prev}${emoji}`);
                            setShowEmojiPicker(false);
                            composerInputRef.current?.focus();
                          }}
                          className="w-8 h-8 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-base flex items-center justify-center transition-transform hover:scale-110 active:scale-95"
                        >
                          {emoji}
                        </button>
                      ))}
                    </motion.div>
                  )}
                </AnimatePresence>

                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  onChange={(e) => void handleUploadAttachment(e, 'image')}
                  className="hidden"
                />
                <input
                  ref={videoInputRef}
                  type="file"
                  accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.m4v"
                  onChange={(e) => void handleUploadAttachment(e, 'video')}
                  className="hidden"
                />
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.doc,.docx,.ppt,.pptx,.txt,.md"
                  onChange={(e) => void handleUploadAttachment(e, 'document')}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => imageInputRef.current?.click()}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-blue-400"
                  title="Gửi hình ảnh"
                  aria-label="Gửi hình ảnh"
                >
                  {uploading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ImagePlus className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  )}
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => videoInputRef.current?.click()}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-emerald-400"
                  title="Gửi video ngắn (tối đa 25 MB)"
                  aria-label="Gửi video ngắn"
                >
                  <Video className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-violet-400"
                  title="Gửi tài liệu"
                  aria-label="Gửi tài liệu"
                >
                  <Paperclip className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowEmojiPicker(false);
                    setPinterestUrlInput('');
                    setGifPickerOpen(true);
                  }}
                  className="px-2.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-rose-600 dark:text-rose-400 hover:border-rose-400 text-[11px] font-extrabold tracking-wide leading-none flex items-center justify-center shrink-0"
                  title="Gửi meme GIF từ Pinterest"
                  aria-label="Gửi meme GIF từ Pinterest"
                >
                  GIF
                </button>
                <button
                  type="button"
                  onClick={() => setShowEmojiPicker((v) => !v)}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-amber-400"
                  title="Chèn biểu tượng cảm xúc"
                  aria-label="Chèn biểu tượng cảm xúc"
                >
                  <Smile className="w-4 h-4 text-amber-500" />
                </button>

                <input
                  ref={composerInputRef}
                  type="text"
                  value={text}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setText(nextVal);
                    emitTypingBroadcast(nextVal.trim().length > 0);
                  }}
                  onBlur={() => emitTypingBroadcast(false)}
                  placeholder={`Nhắn tin tới ${activePeer.name}...`}
                  className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                />

                <button
                  type="submit"
                  disabled={sending || uploading || (!text.trim() && !pendingAttachment)}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  <Send className="w-4 h-4" />
                  <span>Gửi</span>
                </button>
              </form>
            </>
          )}
        </section>
      </div>

      {/* Forward Message Modal */}
      <AnimatePresence>
        {forwardingMsg && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="forward-modal-title"
            onClick={() => !forwardingBusy && setForwardingMsg(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[82vh]"
            >
              <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Forward className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                  <h3
                    id="forward-modal-title"
                    className="font-display text-base font-bold text-slate-900 dark:text-white"
                  >
                    Chuyển tiếp tin nhắn
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setForwardingMsg(null)}
                  className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white"
                  aria-label="Đóng"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300">
                <p className="font-semibold text-slate-800 dark:text-slate-200 mb-0.5">
                  Tin nhắn của {forwardingMsg.forwardedFrom?.originalSenderName || forwardingMsg.senderName}:
                </p>
                <p className="line-clamp-2">
                  {forwardingMsg.content || formatAttachmentPreviewText(forwardingMsg.attachment)}
                </p>
              </div>

              <div className="p-4 border-b border-slate-100 dark:border-slate-800">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={forwardSearch}
                    onChange={(e) => setForwardSearch(e.target.value)}
                    placeholder="Tìm người nhận..."
                    className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                {forwardablePeers.map((peer) => {
                  const selected = forwardTargetIds.includes(peer.id);
                  return (
                    <button
                      key={peer.id}
                      type="button"
                      onClick={() => toggleForwardTarget(peer.id)}
                      className={`w-full px-5 py-3 flex items-center justify-between gap-3 text-left transition-colors ${
                        selected
                          ? 'bg-blue-50/70 dark:bg-blue-950/40'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <MemberAvatar
                          name={peer.name}
                          accentColor={peer.accentColor}
                          avatarUrl={peer.avatarUrl}
                          size="sm"
                        />
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                            {peer.name}
                          </p>
                          <p className="text-xs text-slate-500 truncate">{peer.roleTitle}</p>
                        </div>
                      </div>
                      <span
                        className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                          selected
                            ? 'bg-blue-600 border-blue-600 text-white'
                            : 'border-slate-300 dark:border-slate-600'
                        }`}
                      >
                        {selected && <Check className="w-3.5 h-3.5" />}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setForwardingMsg(null)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={forwardTargetIds.length === 0 || forwardingBusy}
                  onClick={() => void handleConfirmForward()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold"
                >
                  {forwardingBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>Chuyển tiếp ({forwardTargetIds.length})</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Pinterest GIF Picker Modal */}
      <AnimatePresence>
        {gifPickerOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pinterest-gif-modal-title"
            onClick={() => setGifPickerOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
            >
              <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-rose-100 dark:bg-rose-950 text-rose-600 dark:text-rose-400 text-[11px] font-extrabold">
                    GIF
                  </span>
                  <h3
                    id="pinterest-gif-modal-title"
                    className="font-display text-base font-bold text-slate-900 dark:text-white"
                  >
                    Nhúng Meme GIF từ Pinterest
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setGifPickerOpen(false)}
                  className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white"
                  aria-label="Đóng cửa sổ chọn GIF"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4 overflow-y-auto">
                <div className="space-y-1.5">
                  <label
                    htmlFor="pinterest-pin-url-input"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
                  >
                    Dán đường dẫn Pin Pinterest chính thức
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="pinterest-pin-url-input"
                      type="url"
                      value={pinterestUrlInput}
                      onChange={(e) => setPinterestUrlInput(e.target.value)}
                      placeholder="https://www.pinterest.com/pin/123456789/"
                      autoFocus
                      className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-rose-500"
                    />
                    {pinterestUrlInput && (
                      <button
                        type="button"
                        onClick={() => setPinterestUrlInput('')}
                        className="px-2.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white"
                      >
                        Xóa
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Sử dụng trình nhúng chính thức của Pinterest (không thu thập hay tải hàng loạt ảnh).
                  </p>
                </div>

                {pinterestUrlInput.trim() && !parsedPinterest.valid && (
                  <div className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                    {parsedPinterest.error}
                  </div>
                )}

                {parsedPinterest.valid && (
                  <div className="flex flex-col items-center gap-2 pt-1">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-300 self-start">
                      Xem trước nội dung Pin #{parsedPinterest.pinId}
                    </p>
                    <PinterestGifEmbed
                      pinUrl={parsedPinterest.normalizedUrl}
                      pinId={parsedPinterest.pinId}
                      embedUrl={parsedPinterest.embedUrl}
                      variant="preview"
                    />
                  </div>
                )}
              </div>

              <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setGifPickerOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={!parsedPinterest.valid}
                  onClick={() => {
                    if (!parsedPinterest.valid) return;
                    setPendingAttachment({
                      url: parsedPinterest.normalizedUrl,
                      embedUrl: parsedPinterest.embedUrl,
                      pinId: parsedPinterest.pinId,
                      fileName: `Pinterest Meme GIF (#${parsedPinterest.pinId})`,
                      fileSize: 'GIF',
                      kind: 'pinterest_gif',
                    });
                    setGifPickerOpen(false);
                    setPinterestUrlInput('');
                    composerInputRef.current?.focus();
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-semibold transition-colors"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Chọn GIF này</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Pinterest GIF Large View Lightbox */}
      <AnimatePresence>
        {lightboxPinterest && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            onClick={() => setLightboxPinterest(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="relative flex flex-col items-center gap-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="w-full flex items-center justify-between gap-3">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate">
                  {lightboxPinterest.title}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={lightboxPinterest.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Mở Pinterest</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => setLightboxPinterest(null)}
                    className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-white hover:bg-slate-200 dark:hover:bg-slate-700"
                    aria-label="Đóng GIF"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <PinterestGifEmbed
                pinUrl={lightboxPinterest.url}
                pinId={lightboxPinterest.pinId}
                embedUrl={lightboxPinterest.embedUrl}
                variant="lightbox"
              />
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Image Lightbox Modal */}
      <AnimatePresence>
        {lightboxImage && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-xs p-4"
            onClick={() => setLightboxImage(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="relative max-w-4xl max-h-[90vh] flex flex-col items-center gap-3"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="self-end p-2 rounded-xl bg-slate-900/80 text-white hover:bg-slate-800"
                aria-label="Đóng ảnh"
              >
                <X className="w-5 h-5" />
              </button>
              <img
                src={lightboxImage.url}
                alt={lightboxImage.name}
                className="max-h-[80vh] max-w-full rounded-2xl object-contain shadow-2xl"
              />
              <span className="text-xs text-slate-300">{lightboxImage.name}</span>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

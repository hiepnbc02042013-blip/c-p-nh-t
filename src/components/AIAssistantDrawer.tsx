import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  X,
  Send,
  Bot,
  Trash2,
  AlertCircle,
  Loader2,
  Square,
  RotateCcw,
  BookmarkCheck,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { apiDelete, apiGet, apiPatch, apiPut, streamAiChat } from '../lib/api';
import type { AuthUser, UserPreferences } from '../types';

interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  isError?: boolean;
  retryPrompt?: string;
}

interface AIAssistantDrawerProps {
  open: boolean;
  onClose: () => void;
  initialPrompt?: string;
  user?: AuthUser | null;
  onUserUpdated?: (updated: AuthUser) => void;
}

const WELCOME_MESSAGE: ChatMessage = {
  id: 'welcome',
  role: 'model',
  text: 'Xin chào! Mình là T3 AI Assistant của Tổ 3 lớp 8C. Mình có thể trả lời câu hỏi dựa trên thông báo, tài liệu và bài viết thực tế của Tổ 3, hoặc hỗ trợ các bạn giải đáp bài tập lớp 8. Bạn cần giúp gì hôm nay?',
};

const QUICK_PROMPTS = [
  'Lịch kiểm tra cuối học kì I lớp 8C khi nào?',
  'Tóm tắt các thông báo khẩn và quan trọng của Tổ 3',
  'Tìm giúp mình tài liệu ôn tập môn Toán và Tiếng Anh',
  'Giải thích nhanh 7 hằng đẳng thức đáng nhớ lớp 8',
];

export function AIAssistantDrawer({
  open,
  onClose,
  initialPrompt,
  user,
  onUserUpdated,
}: AIAssistantDrawerProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MESSAGE]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [waitingFirstChunk, setWaitingFirstChunk] = useState(false);
  const [saveHistory, setSaveHistory] = useState<boolean>(
    Boolean(user?.preferences?.saveAiHistory)
  );
  const [historyLoaded, setHistoryLoaded] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setSaveHistory(Boolean(user?.preferences?.saveAiHistory));
  }, [user?.preferences?.saveAiHistory]);

  useEffect(() => {
    if (initialPrompt && open) {
      setInput(initialPrompt);
    }
  }, [initialPrompt, open]);

  // Hydrate optional persisted T3 AI history when user has enabled it
  useEffect(() => {
    if (!open || !user || !saveHistory || historyLoaded) return;
    let active = true;
    apiGet<{ draft: { payload?: { messages?: ChatMessage[] } } | null }>(
      '/api/drafts/t3-ai-history'
    )
      .then((res) => {
        if (!active) return;
        const saved = res?.draft?.payload?.messages;
        if (Array.isArray(saved) && saved.length > 0) {
          setMessages(saved);
        }
        setHistoryLoaded(true);
      })
      .catch(() => {
        if (active) setHistoryLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [open, user, saveHistory, historyLoaded]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: streaming ? 'auto' : 'smooth' });
  }, [messages, streaming, waitingFirstChunk]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const persistHistoryIfEnabled = useCallback(
    async (nextMessages: ChatMessage[]) => {
      if (!user || !saveHistory) return;
      const toSave = nextMessages.filter((m) => !m.isError).slice(-24);
      try {
        await apiPut('/api/drafts/t3-ai-history', {
          payload: { messages: toSave },
        });
      } catch {
        // non-blocking history sync
      }
    },
    [user, saveHistory]
  );

  const toggleSaveHistory = async () => {
    if (!user) return;
    const nextVal = !saveHistory;
    setSaveHistory(nextVal);
    try {
      const nextPrefs: UserPreferences = {
        compactView: Boolean(user.preferences?.compactView),
        soundAlerts: Boolean(user.preferences?.soundAlerts),
        realtimeToasts: user.preferences?.realtimeToasts !== false,
        saveAiHistory: nextVal,
      };
      const res = await apiPatch<{ preferences: UserPreferences }>(
        '/api/auth/preferences',
        nextPrefs
      );
      if (onUserUpdated) {
        onUserUpdated({ ...user, preferences: res.preferences });
      }
      if (nextVal) {
        await persistHistoryIfEnabled(messages);
      } else {
        await apiDelete('/api/drafts/t3-ai-history').catch(() => {});
      }
    } catch {
      // revert visually only if needed; keep usable
    }
  };

  const stopGeneration = () => {
    abortRef.current?.abort();
  };

  const sendMessage = async (textToSend?: string, retryErrorId?: string) => {
    const query = (textToSend ?? input).trim();
    if (!query || streaming) return;

    const baseMessages = retryErrorId
      ? messages.filter((m) => m.id !== retryErrorId)
      : messages;

    const historyPayload = baseMessages
      .filter((m) => m.id !== 'welcome' && !m.isError && m.text.trim().length > 0)
      .slice(-8)
      .map((m) => ({ role: m.role, text: m.text }));

    const modelMsgId = `m-${Date.now()}`;
    let nextMessages: ChatMessage[];

    if (retryErrorId) {
      nextMessages = [
        ...baseMessages,
        { id: modelMsgId, role: 'model', text: '' },
      ];
    } else {
      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        text: query,
      };
      nextMessages = [
        ...baseMessages,
        userMsg,
        { id: modelMsgId, role: 'model', text: '' },
      ];
      if (!textToSend) setInput('');
    }

    setMessages(nextMessages);
    setStreaming(true);
    setWaitingFirstChunk(true);

    const controller = new AbortController();
    abortRef.current = controller;
    let accumulatedText = '';

    try {
      await streamAiChat({
        message: query,
        history: historyPayload,
        signal: controller.signal,
        onChunk: (chunkText) => {
          setWaitingFirstChunk(false);
          accumulatedText += chunkText;
          setMessages((prev) =>
            prev.map((m) => (m.id === modelMsgId ? { ...m, text: accumulatedText } : m))
          );
        },
      });

      if (!accumulatedText.trim()) {
        throw new Error('Mô hình AI không trả về nội dung. Vui lòng thử lại.');
      }

      const finalSnapshot = nextMessages.map((m) =>
        m.id === modelMsgId ? { ...m, text: accumulatedText } : m
      );
      void persistHistoryIfEnabled(finalSnapshot);
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        if (!accumulatedText.trim()) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === modelMsgId ? { ...m, text: '(Đã dừng tạo câu trả lời.)' } : m
            )
          );
        } else {
          const stoppedSnapshot = nextMessages.map((m) =>
            m.id === modelMsgId ? { ...m, text: accumulatedText } : m
          );
          void persistHistoryIfEnabled(stoppedSnapshot);
        }
      } else {
        const errMessage =
          err?.message ||
          'Không thể kết nối T3 AI Assistant. Vui lòng kiểm tra cấu hình GEMINI_API_KEY.';
        setMessages((prev) =>
          prev.map((m) =>
            m.id === modelMsgId
              ? {
                  ...m,
                  text: accumulatedText
                    ? `${accumulatedText}\n\n[Lỗi: ${errMessage}]`
                    : errMessage,
                  isError: true,
                  retryPrompt: query,
                }
              : m
          )
        );
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setWaitingFirstChunk(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage();
  };

  const clearChat = async () => {
    abortRef.current?.abort();
    const fresh: ChatMessage[] = [
      {
        id: 'welcome',
        role: 'model',
        text: 'Cuộc trò chuyện đã được làm mới. Bạn muốn hỏi gì về Tổ 3 lớp 8C hoặc bài học hôm nay?',
      },
    ];
    setMessages(fresh);
    if (user && saveHistory) {
      await apiDelete('/api/drafts/t3-ai-history').catch(() => {});
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          onClick={onClose}
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-xs"
        >
          <motion.div
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ duration: 0.26, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg bg-white dark:bg-slate-900 h-full flex flex-col border-l border-slate-200 dark:border-slate-800 shadow-2xl"
            role="dialog"
            aria-modal="true"
            aria-label="T3 AI Assistant"
          >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-blue-600 to-violet-600 flex items-center justify-center text-white shrink-0">
              <Bot className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white leading-tight truncate">
                T3 AI Assistant
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Trợ lý thông minh phản hồi trực tiếp theo luồng
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {user && (
              <button
                type="button"
                onClick={toggleSaveHistory}
                title={saveHistory ? 'Đang lưu lịch sử trò chuyện AI' : 'Bật lưu lịch sử trò chuyện AI'}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                  saveHistory
                    ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <BookmarkCheck className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Lưu lịch sử</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void clearChat()}
              className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              title="Làm mới cuộc trò chuyện"
              aria-label="Làm mới cuộc trò chuyện"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              aria-label="Đóng T3 AI Assistant"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {messages.length <= 2 && (
            <div className="space-y-2 pb-2">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Gợi ý câu hỏi nhanh:
              </p>
              <div className="flex flex-wrap gap-2">
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={streaming}
                    onClick={() => void sendMessage(q)}
                    className="text-left text-xs px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:border-blue-500 dark:hover:border-blue-400 text-slate-700 dark:text-slate-200 transition-colors disabled:opacity-50"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg, idx) => {
            const isActiveStreamPlaceholder =
              streaming && waitingFirstChunk && idx === messages.length - 1 && msg.role === 'model' && !msg.text;

            return (
              <motion.div
                key={msg.id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap ${
                    msg.role === 'user'
                      ? 'bg-blue-600 text-white'
                      : msg.isError
                        ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 border border-rose-200 dark:border-rose-900'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100'
                  }`}
                >
                  {msg.isError && (
                    <div className="flex items-center gap-1.5 font-semibold mb-1 text-rose-700 dark:text-rose-300">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>Thông báo hệ thống AI</span>
                    </div>
                  )}

                  {isActiveStreamPlaceholder ? (
                    <span className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                      <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
                      <span>T3 AI đang suy nghĩ...</span>
                    </span>
                  ) : (
                    <span>{msg.text}</span>
                  )}

                  {msg.isError && msg.retryPrompt && !streaming && (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        onClick={() => void sendMessage(msg.retryPrompt, msg.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Thử lại</span>
                      </button>
                    </div>
                  )}
                </div>
              </motion.div>
            );
          })}
          <div ref={bottomRef} />
        </div>

        <form
          onSubmit={handleSubmit}
          className="p-4 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2"
        >
          {streaming && (
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 px-1">
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                <span>Đang hiển thị câu trả lời trực tiếp...</span>
              </span>
              <button
                type="button"
                onClick={stopGeneration}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 font-semibold transition-colors"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Dừng tạo</span>
              </button>
            </div>
          )}

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Hỏi T3 AI về lịch thi, tài liệu, bài tập..."
              className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button
              type="submit"
              disabled={streaming || !input.trim()}
              className="p-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white transition-colors shrink-0"
              aria-label="Gửi tin nhắn"
            >
              <Send className="w-5 h-5" />
            </button>
          </div>
        </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

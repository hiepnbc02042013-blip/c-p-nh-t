import { useState, type RefObject } from 'react';
import {
  AlertCircle,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Phone,
  PhoneCall,
  PhoneOff,
  Volume2,
  WifiOff,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { MemberAvatar, RoleBadge } from './BrandMark';
import type { VoiceCallUiState } from '../hooks/useVoiceCall';

interface VoiceCallOverlayProps {
  currentUserId: string;
  callState: VoiceCallUiState;
  remoteAudioRef: RefObject<HTMLAudioElement | null>;
  onAccept: () => void;
  onReject: () => void;
  onEnd: () => void;
  onToggleMute: () => void;
  onRetryAudio?: () => void;
  onDismiss: () => void;
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function VoiceCallOverlay({
  currentUserId,
  callState,
  remoteAudioRef,
  onAccept,
  onReject,
  onEnd,
  onToggleMute,
  onRetryAudio,
  onDismiss,
}: VoiceCallOverlayProps) {
  const [minimized, setMinimized] = useState(false);
  const {
    call,
    direction,
    connectionPhase,
    isMuted,
    durationSeconds,
    errorMessage,
    audioPlaybackBlocked,
  } = callState;

  const isCaller = Boolean(call && call.callerId === currentUserId);
  const peerName = call ? (isCaller ? call.calleeName : call.callerName) : '';
  const peerRole = call ? (isCaller ? call.calleeRole : call.callerRole) : 'member';
  const peerAvatarUrl = call ? (isCaller ? call.calleeAvatarUrl : call.callerAvatarUrl) : undefined;

  const isIncomingRinging = Boolean(
    call && direction === 'incoming' && connectionPhase === 'ringing'
  );
  const isActivePhase = Boolean(
    call &&
      !isIncomingRinging &&
      connectionPhase !== 'idle' &&
      connectionPhase !== 'ended'
  );
  const isEndedPhase = Boolean(call && connectionPhase === 'ended');

  const statusLabel = (() => {
    switch (connectionPhase) {
      case 'calling':
        return 'Đang gọi...';
      case 'ringing':
        return direction === 'incoming' ? 'Cuộc gọi thoại đến' : 'Đang đổ chuông...';
      case 'connecting':
        return 'Đã chấp nhận — đang thiết lập âm thanh...';
      case 'connected':
        return 'Đang trò chuyện';
      case 'reconnecting':
        return 'Mất kết nối — đang thử khôi phục...';
      case 'ended':
        return errorMessage || 'Cuộc gọi đã kết thúc';
      default:
        return '';
    }
  })();

  return (
    <>
      {/* Hidden WebRTC remote audio output always stays mounted */}
      <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />

      <AnimatePresence>
        {isIncomingRinging && call && (
          <motion.div
            key={`incoming-${call.id}`}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-sm flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label={`Cuộc gọi thoại đến từ ${peerName}`}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.94, y: 12 }}
              transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
              className="w-full max-w-sm rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-6 sm:p-7 text-center space-y-6"
            >
              <div className="flex flex-col items-center gap-3">
                <div className="relative">
                  <motion.div
                    animate={{ scale: [1, 1.08, 1], opacity: [0.35, 0.1, 0.35] }}
                    transition={{ repeat: Infinity, duration: 1.8, ease: 'easeInOut' }}
                    className="absolute -inset-2 rounded-full bg-blue-500/25 dark:bg-blue-400/20"
                  />
                  <MemberAvatar
                    name={peerName}
                    accentColor={peerRole === 'leader' ? 'violet' : peerRole === 'admin' ? 'indigo' : 'blue'}
                    avatarUrl={peerAvatarUrl}
                    size="lg"
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-center gap-2 flex-wrap">
                    <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
                      {peerName}
                    </h2>
                    <RoleBadge role={peerRole} />
                  </div>
                  <p className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 dark:text-blue-400">
                    <PhoneCall className="w-4 h-4" />
                    <span>Cuộc gọi thoại đến</span>
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <button
                  type="button"
                  onClick={onReject}
                  className="min-h-[48px] px-4 py-3 rounded-2xl bg-rose-600 hover:bg-rose-700 active:scale-[0.98] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-all whitespace-nowrap"
                >
                  <PhoneOff className="w-4 h-4 shrink-0" />
                  <span>Từ chối</span>
                </button>
                <button
                  type="button"
                  onClick={onAccept}
                  className="min-h-[48px] px-4 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-all whitespace-nowrap"
                >
                  <Phone className="w-4 h-4 shrink-0" />
                  <span>Chấp nhận</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}

        {isActivePhase && call && (
          <motion.div
            key={`active-${call.id}`}
            initial={{ opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.96 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="fixed bottom-20 left-4 right-4 sm:left-auto sm:right-5 sm:w-[360px] z-50"
            role="region"
            aria-label={`Cuộc gọi thoại với ${peerName}`}
          >
            <div className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-4 sm:p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <MemberAvatar
                    name={peerName}
                    accentColor={peerRole === 'leader' ? 'violet' : peerRole === 'admin' ? 'indigo' : 'blue'}
                    avatarUrl={peerAvatarUrl}
                    size={minimized ? 'sm' : 'md'}
                  />
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <p className="font-display text-sm font-bold text-slate-900 dark:text-white truncate">
                        {peerName}
                      </p>
                      <RoleBadge role={peerRole} />
                    </div>
                    <div className="flex items-center gap-2 text-xs">
                      {connectionPhase === 'connecting' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
                      ) : connectionPhase === 'reconnecting' ? (
                        <WifiOff className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                      ) : connectionPhase === 'connected' ? (
                        <Volume2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      ) : (
                        <PhoneCall className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                      )}
                      <span
                        className={`truncate font-medium ${
                          connectionPhase === 'connected'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : connectionPhase === 'reconnecting'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {statusLabel}
                      </span>
                      {(connectionPhase === 'connected' || connectionPhase === 'reconnecting') && (
                        <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white shrink-0">
                          · {formatDuration(durationSeconds)}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setMinimized((m) => !m)}
                  aria-label={minimized ? 'Mở rộng khung cuộc gọi' : 'Thu gọn khung cuộc gọi'}
                  className="min-h-[36px] min-w-[36px] rounded-xl text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center transition-colors shrink-0"
                >
                  {minimized ? <Maximize2 className="w-4 h-4" /> : <Minimize2 className="w-4 h-4" />}
                </button>
              </div>

              {!minimized &&
                errorMessage &&
                (connectionPhase === 'reconnecting' || connectionPhase === 'connecting') && (
                  <div className="rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
                    <WifiOff className="w-3.5 h-3.5 shrink-0" />
                    <span>{errorMessage}</span>
                  </div>
                )}

              {!minimized && audioPlaybackBlocked && onRetryAudio && (
                <button
                  type="button"
                  onClick={onRetryAudio}
                  className="w-full rounded-xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 px-3 py-2 text-xs font-semibold text-blue-700 dark:text-blue-300 flex items-center justify-center gap-2 hover:bg-blue-100 dark:hover:bg-blue-900/60 transition-colors"
                >
                  <Volume2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Chạm để bật âm thanh cuộc gọi</span>
                </button>
              )}

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={onToggleMute}
                  className={`flex-1 min-h-[44px] px-3.5 py-2.5 rounded-2xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-2 border transition-colors whitespace-nowrap ${
                    isMuted
                      ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                      : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                  }`}
                >
                  {isMuted ? <MicOff className="w-4 h-4 shrink-0" /> : <Mic className="w-4 h-4 shrink-0" />}
                  <span>{isMuted ? 'Bật micro' : 'Tắt micro'}</span>
                </button>

                <button
                  type="button"
                  onClick={onEnd}
                  className="flex-1 min-h-[44px] px-3.5 py-2.5 rounded-2xl bg-rose-600 hover:bg-rose-700 active:scale-[0.98] text-white text-xs sm:text-sm font-semibold flex items-center justify-center gap-2 transition-all whitespace-nowrap"
                >
                  <PhoneOff className="w-4 h-4 shrink-0" />
                  <span>Kết thúc</span>
                </button>
              </div>
            </div>
          </motion.div>
        )}

        {isEndedPhase && call && (
          <motion.div
            key={`ended-${call.id}`}
            initial={{ opacity: 0, y: 14, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.96 }}
            transition={{ duration: 0.2 }}
            className="fixed bottom-20 left-4 right-4 sm:left-auto sm:right-5 sm:w-[360px] z-50"
            role="status"
          >
            <div
              className={`rounded-2xl border shadow-xl px-4 py-3.5 flex items-start justify-between gap-3 ${
                call.status === 'failed'
                  ? 'bg-rose-50 dark:bg-rose-950 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-100'
                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white'
              }`}
            >
              <div className="flex items-start gap-2.5 min-w-0">
                {call.status === 'failed' ? (
                  <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                ) : (
                  <PhoneOff className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 text-xs space-y-0.5">
                  <p className="font-semibold truncate">
                    {peerName}
                    {durationSeconds > 0 ? ` · ${formatDuration(durationSeconds)}` : ''}
                  </p>
                  <p className="opacity-85 leading-relaxed">{statusLabel}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={onDismiss}
                aria-label="Đóng thông báo cuộc gọi"
                className="min-h-[32px] min-w-[32px] rounded-lg hover:bg-black/5 dark:hover:bg-white/10 flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

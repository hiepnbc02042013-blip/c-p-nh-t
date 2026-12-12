-- ============================================================================
-- TỔ 3 CONNECT - VOICE CALL SIGNAL RELAY FALLBACK (2026-12-14)
-- Dùng làm kênh fallback an toàn khi Supabase Realtime hoặc WebSocket gián đoạn.
-- Chỉ lưu tín hiệu WebRTC (offer/answer/ice/status), tuyệt đối KHÔNG lưu âm thanh.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.voice_call_signals (
  seq BIGSERIAL PRIMARY KEY,
  call_id UUID NOT NULL REFERENCES public.voice_calls(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  receiver_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  signal_type TEXT NOT NULL CHECK (
    signal_type IN ('call:offer', 'call:answer', 'call:ice', 'call:ice-restart', 'call:status')
  ),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (sender_id <> receiver_id)
);

CREATE INDEX IF NOT EXISTS idx_voice_call_signals_lookup
  ON public.voice_call_signals (call_id, receiver_id, seq ASC);

ALTER TABLE public.voice_call_signals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "voice_call_signals_select_receiver" ON public.voice_call_signals;
CREATE POLICY "voice_call_signals_select_receiver" ON public.voice_call_signals
  FOR SELECT USING (
    public.is_active_user()
    AND (receiver_id = auth.uid() OR sender_id = auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.voice_calls c
      WHERE c.id = voice_call_signals.call_id
        AND (c.caller_id = auth.uid() OR c.callee_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS "voice_call_signals_insert_participant" ON public.voice_call_signals;
CREATE POLICY "voice_call_signals_insert_participant" ON public.voice_call_signals
  FOR INSERT WITH CHECK (
    public.is_active_user()
    AND sender_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.voice_calls c
      WHERE c.id = voice_call_signals.call_id
        AND c.status IN ('calling', 'ringing', 'accepted')
        AND (
          (c.caller_id = auth.uid() AND c.callee_id = voice_call_signals.receiver_id)
          OR (c.callee_id = auth.uid() AND c.caller_id = voice_call_signals.receiver_id)
        )
    )
  );

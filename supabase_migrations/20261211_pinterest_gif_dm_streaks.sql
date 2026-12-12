-- ============================================================================
-- TỔ 3 CONNECT - MIGRATION BỔ SUNG (TƯƠNG THÍCH NGƯỢC, KHÔNG XÓA DỮ LIỆU)
-- 1. Bảo đảm bảng voice_calls (nếu chưa chạy bản trước)
-- 2. Bảng dm_streaks + RLS chỉ cho 2 người tham gia đọc
-- 3. Hàm PostgreSQL record_dm_streak_activity xử lý đồng thời theo Asia/Ho_Chi_Minh
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Đảm bảo cột & bảng không làm mất dữ liệu cũ
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS attachment JSONB;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS reactions JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS reply_to JSONB;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS forwarded_from JSONB;

CREATE TABLE IF NOT EXISTS public.voice_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  caller_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  caller_name TEXT NOT NULL,
  caller_role user_role NOT NULL DEFAULT 'member',
  caller_avatar_url TEXT,
  callee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  callee_name TEXT NOT NULL,
  callee_role user_role NOT NULL DEFAULT 'member',
  callee_avatar_url TEXT,
  status TEXT NOT NULL DEFAULT 'calling' CHECK (status IN ('calling', 'ringing', 'accepted', 'rejected', 'ended', 'missed', 'failed')),
  end_reason TEXT,
  ended_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  answered_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (caller_id <> callee_id)
);

CREATE INDEX IF NOT EXISTS idx_voice_calls_participants ON public.voice_calls (caller_id, callee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_calls_callee_status ON public.voice_calls (callee_id, status, created_at DESC);
ALTER TABLE public.voice_calls ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "voice_calls_select_participants" ON public.voice_calls;
CREATE POLICY "voice_calls_select_participants" ON public.voice_calls
  FOR SELECT USING (
    public.is_active_user()
    AND (caller_id = auth.uid() OR callee_id = auth.uid())
  );

DROP POLICY IF EXISTS "voice_calls_insert_caller" ON public.voice_calls;
CREATE POLICY "voice_calls_insert_caller" ON public.voice_calls
  FOR INSERT WITH CHECK (
    public.is_active_user()
    AND caller_id = auth.uid()
    AND caller_id <> callee_id
  );

DROP POLICY IF EXISTS "voice_calls_update_participants" ON public.voice_calls;
CREATE POLICY "voice_calls_update_participants" ON public.voice_calls
  FOR UPDATE USING (
    public.is_active_user()
    AND (caller_id = auth.uid() OR callee_id = auth.uid())
  )
  WITH CHECK (
    public.is_active_user()
    AND (caller_id = auth.uid() OR callee_id = auth.uid())
  );

-- Bảng chuỗi tương tác 1-1
CREATE TABLE IF NOT EXISTS public.dm_streaks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_a UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  user_b UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  current_streak INTEGER NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  longest_streak INTEGER NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
  last_completed_date DATE,
  active_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  user_a_messaged_today BOOLEAN NOT NULL DEFAULT FALSE,
  user_b_messaged_today BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (user_a < user_b),
  UNIQUE (user_a, user_b)
);

CREATE INDEX IF NOT EXISTS idx_dm_streaks_users ON public.dm_streaks (user_a, user_b);
ALTER TABLE public.dm_streaks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "dm_streaks_select_participants" ON public.dm_streaks;
CREATE POLICY "dm_streaks_select_participants" ON public.dm_streaks
  FOR SELECT USING (
    public.is_active_user()
    AND (user_a = auth.uid() OR user_b = auth.uid())
  );

CREATE OR REPLACE FUNCTION public.record_dm_streak_activity(
  p_sender_id UUID,
  p_receiver_id UUID
)
RETURNS TABLE (
  user_a UUID,
  user_b UUID,
  current_streak INTEGER,
  longest_streak INTEGER,
  last_completed_date DATE,
  active_date DATE,
  user_a_messaged_today BOOLEAN,
  user_b_messaged_today BOOLEAN,
  updated_at TIMESTAMPTZ,
  streak_incremented BOOLEAN
) AS $$
DECLARE
  v_user_a UUID;
  v_user_b UUID;
  v_today DATE := (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_yesterday DATE := ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - INTERVAL '1 day')::date;
  v_row public.dm_streaks%ROWTYPE;
  v_incremented BOOLEAN := FALSE;
BEGIN
  IF p_sender_id IS NULL OR p_receiver_id IS NULL OR p_sender_id = p_receiver_id THEN
    RETURN;
  END IF;

  IF p_sender_id < p_receiver_id THEN
    v_user_a := p_sender_id;
    v_user_b := p_receiver_id;
  ELSE
    v_user_a := p_receiver_id;
    v_user_b := p_sender_id;
  END IF;

  INSERT INTO public.dm_streaks (user_a, user_b, active_date)
  VALUES (v_user_a, v_user_b, v_today)
  ON CONFLICT (user_a, user_b) DO NOTHING;

  SELECT * INTO v_row
  FROM public.dm_streaks s
  WHERE s.user_a = v_user_a AND s.user_b = v_user_b
  FOR UPDATE;

  IF v_row.active_date IS DISTINCT FROM v_today THEN
    v_row.active_date := v_today;
    v_row.user_a_messaged_today := FALSE;
    v_row.user_b_messaged_today := FALSE;
  END IF;

  IF v_row.last_completed_date IS NOT NULL
     AND v_row.last_completed_date < v_yesterday THEN
    v_row.current_streak := 0;
  END IF;

  IF p_sender_id = v_user_a THEN
    v_row.user_a_messaged_today := TRUE;
  ELSE
    v_row.user_b_messaged_today := TRUE;
  END IF;

  IF v_row.user_a_messaged_today
     AND v_row.user_b_messaged_today
     AND (v_row.last_completed_date IS NULL OR v_row.last_completed_date <> v_today) THEN
    IF v_row.last_completed_date = v_yesterday THEN
      v_row.current_streak := v_row.current_streak + 1;
    ELSE
      v_row.current_streak := 1;
    END IF;
    v_row.longest_streak := GREATEST(v_row.longest_streak, v_row.current_streak);
    v_row.last_completed_date := v_today;
    v_incremented := TRUE;
  END IF;

  v_row.updated_at := NOW();

  UPDATE public.dm_streaks
  SET
    current_streak = v_row.current_streak,
    longest_streak = v_row.longest_streak,
    last_completed_date = v_row.last_completed_date,
    active_date = v_row.active_date,
    user_a_messaged_today = v_row.user_a_messaged_today,
    user_b_messaged_today = v_row.user_b_messaged_today,
    updated_at = v_row.updated_at
  WHERE id = v_row.id;

  RETURN QUERY
  SELECT
    v_row.user_a,
    v_row.user_b,
    v_row.current_streak,
    v_row.longest_streak,
    v_row.last_completed_date,
    v_row.active_date,
    v_row.user_a_messaged_today,
    v_row.user_b_messaged_today,
    v_row.updated_at,
    v_incremented;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOR t IN SELECT unnest(ARRAY['voice_calls', 'dm_streaks']) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END$$;

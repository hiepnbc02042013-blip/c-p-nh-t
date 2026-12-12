-- ============================================================================
-- TỔ 3 CONNECT - MIGRATION BỀN VỮNG DỮ LIỆU, UPDATED_AT TRIGGERS & RLS (2026-12-12)
-- Hoàn toàn idempotent, giữ nguyên bảng, dữ liệu hiện có và chỉ bổ sung an toàn.
-- ============================================================================

-- 1. Bảo đảm mọi bảng dữ liệu chính đều có cột updated_at (không xóa dữ liệu cũ)
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.members ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.announcements ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.post_comments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.gallery ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- Backfill giá trị updated_at cho các bản ghi cũ nếu đang NULL
UPDATE public.profiles SET updated_at = COALESCE(updated_at, created_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.members SET updated_at = COALESCE(updated_at, joined_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.announcements SET updated_at = COALESCE(updated_at, created_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.posts SET updated_at = COALESCE(updated_at, created_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.post_comments SET updated_at = COALESCE(updated_at, created_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.documents SET updated_at = COALESCE(updated_at, created_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.gallery SET updated_at = COALESCE(updated_at, captured_at, NOW()) WHERE updated_at IS NULL;
UPDATE public.direct_messages SET updated_at = COALESCE(updated_at, created_at, NOW()) WHERE updated_at IS NULL;

ALTER TABLE public.profiles ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.members ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.announcements ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.posts ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.post_comments ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.documents ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.gallery ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE public.direct_messages ALTER COLUMN updated_at SET DEFAULT NOW();

-- 2. Trigger tự động cập nhật updated_at mỗi khi bản ghi thay đổi (phục vụ optimistic lock & đồng bộ)
CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'profiles',
      'members',
      'announcements',
      'posts',
      'post_comments',
      'documents',
      'gallery',
      'direct_messages'
    ])
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_touch_updated_at_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_touch_updated_at_%I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at()',
      tbl,
      tbl
    );
  END LOOP;
END$$;

-- 3. Siết chặt chính sách RLS để không thể giả mạo author_id hoặc tự duyệt bài / nâng quyền
DROP POLICY IF EXISTS "members_update_own_or_admin" ON public.members;
CREATE POLICY "members_update_own_or_admin" ON public.members
  FOR UPDATE USING (
    (public.is_active_user() AND user_id = auth.uid())
    OR public.current_app_role() = 'admin'
  )
  WITH CHECK (
    public.current_app_role() = 'admin'
    OR (
      public.is_active_user()
      AND user_id = auth.uid()
      AND system_role = (SELECT m.system_role FROM public.members m WHERE m.id = id)
    )
  );

DROP POLICY IF EXISTS "posts_update_own_or_moderator" ON public.posts;
CREATE POLICY "posts_update_own_or_moderator" ON public.posts
  FOR UPDATE USING (
    (public.is_active_user() AND author_id = auth.uid())
    OR public.current_app_role() IN ('leader', 'admin')
  )
  WITH CHECK (
    public.current_app_role() = 'admin'
    OR (
      public.current_app_role() = 'leader'
      AND author_system_role <> 'admin'
    )
    OR (
      public.is_active_user()
      AND author_id = auth.uid()
      AND status = (SELECT p.status FROM public.posts p WHERE p.id = id)
    )
  );

DROP POLICY IF EXISTS "gallery_insert_active" ON public.gallery;
CREATE POLICY "gallery_insert_active" ON public.gallery
  FOR INSERT WITH CHECK (
    public.is_active_user() AND author_id = auth.uid()
  );

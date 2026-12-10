-- ============================================================================
-- TỔ 3 CONNECT (Lớp 8C) - SUPABASE SCHEMA, RBAC, TRIGGERS, RLS & REALTIME
-- Chạy toàn bộ script này trong Supabase SQL Editor của dự án.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Kiểu phân quyền 3 cấp độ
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role') THEN
    CREATE TYPE user_role AS ENUM ('member', 'leader', 'admin');
  END IF;
END$$;

-- 2. Bảng profiles liên kết trực tiếp 1-1 với auth.users
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role user_role NOT NULL DEFAULT 'member',
  locked BOOLEAN NOT NULL DEFAULT FALSE,
  role_title TEXT NOT NULL DEFAULT 'Thành viên Tổ 3',
  student_code TEXT UNIQUE,
  subjects TEXT[] NOT NULL DEFAULT ARRAY['Toán học', 'Ngữ văn'],
  bio TEXT NOT NULL DEFAULT 'Thành viên Tổ 3 lớp 8C.',
  motto TEXT NOT NULL DEFAULT 'Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!',
  achievements TEXT[] NOT NULL DEFAULT ARRAY['Thành viên tích cực Tổ 3'],
  accent_color TEXT NOT NULL DEFAULT 'blue' CHECK (accent_color IN ('blue', 'violet', 'indigo', 'sky')),
  avatar_url TEXT,
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_leader BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ
);

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS preferences JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 3. Bảng members (Danh bạ thành viên Tổ 3, liên kết với profiles khi có tài khoản)
CREATE TABLE IF NOT EXISTS public.members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'Thành viên Tổ 3',
  system_role user_role NOT NULL DEFAULT 'member',
  student_code TEXT UNIQUE NOT NULL,
  subjects TEXT[] NOT NULL DEFAULT ARRAY['Toán học', 'Ngữ văn'],
  bio TEXT NOT NULL DEFAULT '',
  motto TEXT NOT NULL DEFAULT '',
  achievements TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  accent_color TEXT NOT NULL DEFAULT 'blue' CHECK (accent_color IN ('blue', 'violet', 'indigo', 'sky')),
  avatar_url TEXT,
  email TEXT,
  is_leader BOOLEAN NOT NULL DEFAULT FALSE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.members ADD COLUMN IF NOT EXISTS avatar_url TEXT;

-- 4. Bảng announcements (Thông báo Tổ 3)
CREATE TABLE IF NOT EXISTS public.announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('Học tập', 'Hoạt động', 'Lịch kiểm tra', 'Khẩn cấp')),
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  is_important BOOLEAN NOT NULL DEFAULT FALSE,
  author_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  author_role user_role NOT NULL DEFAULT 'leader',
  client_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ
);

-- 5. Bảng posts (Bài viết giao lưu)
CREATE TABLE IF NOT EXISTS public.posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL DEFAULT 'Thành viên Tổ 3',
  author_system_role user_role NOT NULL DEFAULT 'member',
  content TEXT NOT NULL,
  image_url TEXT,
  image_caption TEXT,
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'hidden')),
  reactions JSONB NOT NULL DEFAULT '{"like":[],"heart":[],"clap":[]}'::jsonb,
  client_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Bảng post_comments (Bình luận & trả lời bình luận)
CREATE TABLE IF NOT EXISTS public.post_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  parent_comment_id UUID REFERENCES public.post_comments(id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL DEFAULT 'Thành viên Tổ 3',
  author_system_role user_role NOT NULL DEFAULT 'member',
  content TEXT NOT NULL,
  client_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Bảng documents (Tài liệu học tập)
CREATE TABLE IF NOT EXISTS public.documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL CHECK (subject IN ('Toán học', 'Ngữ văn', 'Tiếng Anh', 'Khoa học tự nhiên', 'Lịch sử & Địa lí', 'Tin học')),
  format TEXT NOT NULL CHECK (format IN ('PDF', 'Word', 'PowerPoint')),
  file_name TEXT NOT NULL,
  file_size TEXT NOT NULL,
  uploaded_file_path TEXT,
  preview_content TEXT NOT NULL DEFAULT '',
  author_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  author_system_role user_role NOT NULL DEFAULT 'member',
  downloads INTEGER NOT NULL DEFAULT 0,
  client_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Bảng gallery (Thư viện ảnh hoạt động)
CREATE TABLE IF NOT EXISTS public.gallery (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  event_tag TEXT NOT NULL DEFAULT 'Hoạt động Tổ 3',
  image_url TEXT NOT NULL,
  photographer TEXT NOT NULL,
  author_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  client_request_id TEXT,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Bảng direct_messages (Chat riêng 1-1 + trạng thái đã xem + reaction + trả lời + chuyển tiếp)
CREATE TABLE IF NOT EXISTS public.direct_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  sender_name TEXT NOT NULL,
  sender_system_role user_role NOT NULL DEFAULT 'member',
  receiver_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  attachment JSONB,
  reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
  reply_to JSONB,
  forwarded_from JSONB,
  seen_at TIMESTAMPTZ,
  client_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.announcements ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.post_comments ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.gallery ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS reactions JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS reply_to JSONB;
ALTER TABLE public.direct_messages ADD COLUMN IF NOT EXISTS forwarded_from JSONB;

CREATE INDEX IF NOT EXISTS idx_dm_participants ON public.direct_messages (sender_id, receiver_id, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_created ON public.posts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_post ON public.post_comments (post_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_announcements_pinned ON public.announcements (is_pinned DESC, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_posts_client_req ON public.posts (author_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_dm_client_req ON public.direct_messages (sender_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ann_client_req ON public.announcements (author_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_comment_client_req ON public.post_comments (author_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_doc_client_req ON public.documents (author_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_gallery_client_req ON public.gallery (author_id, client_request_id) WHERE client_request_id IS NOT NULL;

-- 10. Bảng form_drafts (Tự động lưu bản nháp đang chỉnh sửa theo từng tài khoản, đồng bộ đa thiết bị)
CREATE TABLE IF NOT EXISTS public.form_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  draft_key TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, draft_key)
);

-- 11. Bảng audit_logs (Nhật ký quản trị & kiểm duyệt)
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL,
  actor_role user_role NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  target_name TEXT,
  details TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- HÀM BẢO MẬT & CHỐNG TỰ NÂNG QUYỀN / XÓA ADMIN CUỐI CÙNG
-- ============================================================================

CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS user_role AS $$
  SELECT role
  FROM public.profiles
  WHERE id = auth.uid() AND locked = FALSE
  LIMIT 1;
$$ LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public;

CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND locked = FALSE
  );
$$ LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public;

-- Ngăn tự nâng quyền hoặc khóa/mở khóa từ phía client và bảo vệ Admin cuối cùng
CREATE OR REPLACE FUNCTION public.guard_profile_changes()
RETURNS TRIGGER AS $$
DECLARE
  remaining_admins INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Chỉ service_role hoặc admin thực thụ mới được đổi role hoặc locked
    IF auth.role() <> 'service_role' AND public.current_app_role() <> 'admin' THEN
      IF NEW.role IS DISTINCT FROM OLD.role OR NEW.locked IS DISTINCT FROM OLD.locked THEN
        RAISE EXCEPTION 'Không được phép tự thay đổi quyền hạn hoặc trạng thái khóa tài khoản.';
      END IF;
    END IF;

    -- Không cho phép hạ quyền hoặc khóa Admin cuối cùng
    IF OLD.role = 'admin' AND (NEW.role <> 'admin' OR NEW.locked = TRUE) THEN
      SELECT COUNT(*) INTO remaining_admins
      FROM public.profiles
      WHERE role = 'admin' AND locked = FALSE AND id <> OLD.id;
      IF remaining_admins < 1 THEN
        RAISE EXCEPTION 'Không thể hạ quyền hoặc khóa Quản trị viên cuối cùng của hệ thống.';
      END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.role = 'admin' THEN
      SELECT COUNT(*) INTO remaining_admins
      FROM public.profiles
      WHERE role = 'admin' AND id <> OLD.id;
      IF remaining_admins < 1 THEN
        RAISE EXCEPTION 'Không thể xóa Quản trị viên cuối cùng của hệ thống.';
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_guard_profile_changes ON public.profiles;
CREATE TRIGGER trg_guard_profile_changes
  BEFORE UPDATE OR DELETE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_profile_changes();

-- Tự động tạo hồ sơ member khi có tài khoản mới (nếu gọi trực tiếp qua Supabase Auth)
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER AS $$
DECLARE
  v_username TEXT;
  v_name TEXT;
BEGIN
  v_name := COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'name'), ''), split_part(COALESCE(NEW.email, 'thanhvien'), '@', 1));
  v_username := COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'username'), ''), COALESCE(NEW.email, NEW.id::text));

  INSERT INTO public.profiles (id, username, email, name, role, locked)
  VALUES (NEW.id, v_username, COALESCE(NEW.email, ''), v_name, 'member', FALSE)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

-- Tăng lượt tải tài liệu nguyên tử
CREATE OR REPLACE FUNCTION public.increment_document_downloads(doc_id UUID)
RETURNS INTEGER AS $$
DECLARE
  new_count INTEGER;
BEGIN
  UPDATE public.documents
  SET downloads = downloads + 1
  WHERE id = doc_id
  RETURNING downloads INTO new_count;
  RETURN COALESCE(new_count, 0);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- BẬT ROW LEVEL SECURITY (RLS) CHO TOÀN BỘ BẢNG
-- ============================================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.post_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gallery ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.direct_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- Policies: profiles
DROP POLICY IF EXISTS "profiles_select_authenticated" ON public.profiles;
CREATE POLICY "profiles_select_authenticated" ON public.profiles
  FOR SELECT USING (
    auth.uid() = id
    OR public.current_app_role() = 'admin'
    OR (public.is_active_user() AND locked = FALSE)
  );

DROP POLICY IF EXISTS "profiles_insert_own_member" ON public.profiles;
CREATE POLICY "profiles_insert_own_member" ON public.profiles
  FOR INSERT WITH CHECK (auth.uid() = id AND role = 'member' AND locked = FALSE);

DROP POLICY IF EXISTS "profiles_update_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_update_own_or_admin" ON public.profiles
  FOR UPDATE USING (
    auth.uid() = id OR public.current_app_role() = 'admin'
  )
  WITH CHECK (
    public.current_app_role() = 'admin'
    OR (auth.uid() = id AND role = (SELECT p.role FROM public.profiles p WHERE p.id = auth.uid()) AND locked = FALSE)
  );

DROP POLICY IF EXISTS "profiles_delete_admin" ON public.profiles;
CREATE POLICY "profiles_delete_admin" ON public.profiles
  FOR DELETE USING (public.current_app_role() = 'admin' AND role <> 'admin');

-- Policies: members
DROP POLICY IF EXISTS "members_select_all" ON public.members;
CREATE POLICY "members_select_all" ON public.members FOR SELECT USING (TRUE);

DROP POLICY IF EXISTS "members_insert_admin" ON public.members;
CREATE POLICY "members_insert_admin" ON public.members
  FOR INSERT WITH CHECK (public.current_app_role() = 'admin');

DROP POLICY IF EXISTS "members_update_own_or_admin" ON public.members;
CREATE POLICY "members_update_own_or_admin" ON public.members
  FOR UPDATE USING (user_id = auth.uid() OR public.current_app_role() = 'admin');

DROP POLICY IF EXISTS "members_delete_admin" ON public.members;
CREATE POLICY "members_delete_admin" ON public.members
  FOR DELETE USING (public.current_app_role() = 'admin');

-- Policies: announcements
DROP POLICY IF EXISTS "announcements_select_all" ON public.announcements;
CREATE POLICY "announcements_select_all" ON public.announcements FOR SELECT USING (TRUE);

DROP POLICY IF EXISTS "announcements_insert_leader_admin" ON public.announcements;
CREATE POLICY "announcements_insert_leader_admin" ON public.announcements
  FOR INSERT WITH CHECK (public.current_app_role() IN ('leader', 'admin') AND author_id = auth.uid());

DROP POLICY IF EXISTS "announcements_update_leader_own_or_admin" ON public.announcements;
CREATE POLICY "announcements_update_leader_own_or_admin" ON public.announcements
  FOR UPDATE USING (
    public.current_app_role() = 'admin'
    OR (public.current_app_role() = 'leader' AND author_id = auth.uid())
  );

DROP POLICY IF EXISTS "announcements_delete_leader_own_or_admin" ON public.announcements;
CREATE POLICY "announcements_delete_leader_own_or_admin" ON public.announcements
  FOR DELETE USING (
    public.current_app_role() = 'admin'
    OR (public.current_app_role() = 'leader' AND author_id = auth.uid())
  );

-- Policies: posts
DROP POLICY IF EXISTS "posts_select_visible" ON public.posts;
CREATE POLICY "posts_select_visible" ON public.posts
  FOR SELECT USING (
    status = 'approved'
    OR author_id = auth.uid()
    OR public.current_app_role() IN ('leader', 'admin')
  );

DROP POLICY IF EXISTS "posts_insert_active" ON public.posts;
CREATE POLICY "posts_insert_active" ON public.posts
  FOR INSERT WITH CHECK (public.is_active_user() AND author_id = auth.uid());

DROP POLICY IF EXISTS "posts_update_own_or_moderator" ON public.posts;
CREATE POLICY "posts_update_own_or_moderator" ON public.posts
  FOR UPDATE USING (
    author_id = auth.uid()
    OR public.current_app_role() IN ('leader', 'admin')
  );

DROP POLICY IF EXISTS "posts_delete_own_or_moderator" ON public.posts;
CREATE POLICY "posts_delete_own_or_moderator" ON public.posts
  FOR DELETE USING (
    author_id = auth.uid()
    OR public.current_app_role() = 'admin'
    OR (public.current_app_role() = 'leader' AND author_system_role <> 'admin')
  );

-- Policies: post_comments
DROP POLICY IF EXISTS "comments_select_visible" ON public.post_comments;
CREATE POLICY "comments_select_visible" ON public.post_comments
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.posts p
      WHERE p.id = post_comments.post_id
        AND (p.status = 'approved' OR p.author_id = auth.uid() OR public.current_app_role() IN ('leader', 'admin'))
    )
  );

DROP POLICY IF EXISTS "comments_insert_active" ON public.post_comments;
CREATE POLICY "comments_insert_active" ON public.post_comments
  FOR INSERT WITH CHECK (public.is_active_user() AND author_id = auth.uid());

DROP POLICY IF EXISTS "comments_delete_own_or_moderator" ON public.post_comments;
CREATE POLICY "comments_delete_own_or_moderator" ON public.post_comments
  FOR DELETE USING (
    author_id = auth.uid()
    OR public.current_app_role() = 'admin'
    OR (public.current_app_role() = 'leader' AND author_system_role <> 'admin')
  );

-- Policies: documents
DROP POLICY IF EXISTS "documents_select_all" ON public.documents;
CREATE POLICY "documents_select_all" ON public.documents FOR SELECT USING (TRUE);

DROP POLICY IF EXISTS "documents_insert_active" ON public.documents;
CREATE POLICY "documents_insert_active" ON public.documents
  FOR INSERT WITH CHECK (public.is_active_user() AND author_id = auth.uid());

DROP POLICY IF EXISTS "documents_delete_own_or_moderator" ON public.documents;
CREATE POLICY "documents_delete_own_or_moderator" ON public.documents
  FOR DELETE USING (
    author_id = auth.uid()
    OR public.current_app_role() IN ('leader', 'admin')
  );

-- Policies: gallery
DROP POLICY IF EXISTS "gallery_select_all" ON public.gallery;
CREATE POLICY "gallery_select_all" ON public.gallery FOR SELECT USING (TRUE);

DROP POLICY IF EXISTS "gallery_insert_active" ON public.gallery;
CREATE POLICY "gallery_insert_active" ON public.gallery
  FOR INSERT WITH CHECK (public.is_active_user());

DROP POLICY IF EXISTS "gallery_delete_leader_admin" ON public.gallery;
CREATE POLICY "gallery_delete_leader_admin" ON public.gallery
  FOR DELETE USING (public.current_app_role() IN ('leader', 'admin'));

-- Policies: direct_messages (Chỉ 2 người tham gia mới đọc được; chỉ người nhận được cập nhật seen_at)
DROP POLICY IF EXISTS "dm_select_participants" ON public.direct_messages;
CREATE POLICY "dm_select_participants" ON public.direct_messages
  FOR SELECT USING (
    public.is_active_user()
    AND (sender_id = auth.uid() OR receiver_id = auth.uid())
  );

DROP POLICY IF EXISTS "dm_insert_sender" ON public.direct_messages;
CREATE POLICY "dm_insert_sender" ON public.direct_messages
  FOR INSERT WITH CHECK (
    public.is_active_user()
    AND sender_id = auth.uid()
    AND sender_id <> receiver_id
  );

DROP POLICY IF EXISTS "dm_update_receiver_seen" ON public.direct_messages;
CREATE POLICY "dm_update_receiver_seen" ON public.direct_messages
  FOR UPDATE USING (
    public.is_active_user() AND receiver_id = auth.uid()
  )
  WITH CHECK (
    public.is_active_user() AND receiver_id = auth.uid()
  );

-- Policies: form_drafts (Chỉ chủ sở hữu tài khoản được đọc và tự động lưu bản nháp)
DROP POLICY IF EXISTS "drafts_owner_all" ON public.form_drafts;
CREATE POLICY "drafts_owner_all" ON public.form_drafts
  FOR ALL USING (public.is_active_user() AND user_id = auth.uid())
  WITH CHECK (public.is_active_user() AND user_id = auth.uid());

-- Policies: audit_logs (Chỉ ADMIN đọc được)
DROP POLICY IF EXISTS "audit_select_admin" ON public.audit_logs;
CREATE POLICY "audit_select_admin" ON public.audit_logs
  FOR SELECT USING (public.current_app_role() = 'admin');

-- ============================================================================
-- BẬT SUPABASE REALTIME CHO TOÀN BỘ DỮ LIỆU ĐỒNG BỘ ĐA TÀI KHOẢN
-- ============================================================================
DO $$
DECLARE
  t TEXT;
BEGIN
  FOR t IN SELECT unnest(ARRAY['profiles', 'members', 'announcements', 'posts', 'post_comments', 'documents', 'gallery', 'direct_messages']) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END$$;

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

-- ============================================================================
-- STORAGE BUCKET & CHÍNH SÁCH BẢO MẬT TỆP TẢI LÊN (SUPABASE STORAGE)
-- ============================================================================
INSERT INTO storage.buckets (id, name, public)
VALUES ('uploads', 'uploads', TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO storage.buckets (id, name, public)
VALUES ('private-attachments', 'private-attachments', FALSE)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "uploads_public_read" ON storage.objects;
CREATE POLICY "uploads_public_read" ON storage.objects
  FOR SELECT USING (bucket_id = 'uploads');

DROP POLICY IF EXISTS "uploads_auth_insert" ON storage.objects;
CREATE POLICY "uploads_auth_insert" ON storage.objects
  FOR INSERT WITH CHECK (bucket_id = 'uploads' AND auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "uploads_owner_delete" ON storage.objects;
CREATE POLICY "uploads_owner_delete" ON storage.objects
  FOR DELETE USING (bucket_id = 'uploads' AND owner = auth.uid());

DROP POLICY IF EXISTS "private_attachments_owner_select" ON storage.objects;
CREATE POLICY "private_attachments_owner_select" ON storage.objects
  FOR SELECT USING (bucket_id = 'private-attachments' AND owner = auth.uid());

DROP POLICY IF EXISTS "private_attachments_auth_insert" ON storage.objects;
CREATE POLICY "private_attachments_auth_insert" ON storage.objects
  FOR INSERT WITH CHECK (bucket_id = 'private-attachments' AND auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "private_attachments_owner_delete" ON storage.objects;
CREATE POLICY "private_attachments_owner_delete" ON storage.objects
  FOR DELETE USING (bucket_id = 'private-attachments' AND owner = auth.uid());


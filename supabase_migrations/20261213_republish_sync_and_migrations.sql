-- ============================================================================
-- TỔ 3 CONNECT - MIGRATION HỆ THỐNG ĐỒNG BỘ REPUBLISH, VERSIONED MIGRATIONS
-- & TỰ ĐỘNG PHÁT HIỆN BẢNG/BUCKET MỚI (2026-12-13)
-- An toàn tuyệt đối: không DROP TABLE, không TRUNCATE, không ghi đè dữ liệu.
-- ============================================================================

-- 1. Bảng theo dõi lịch sử migration có phiên bản & checksum
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_by TEXT NOT NULL DEFAULT 'system',
  backup_id TEXT,
  previous_version TEXT,
  target_version TEXT,
  execution_ms INTEGER NOT NULL DEFAULT 0
);

-- 2. Bảng theo dõi các lần Republish, Backup & Đồng bộ (chỉ Admin xem, không chứa dữ liệu nhạy cảm)
CREATE TABLE IF NOT EXISTS public.republish_sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  previous_version TEXT,
  target_version TEXT NOT NULL,
  build_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'checking' CHECK (
    status IN (
      'checking',
      'backing_up',
      'backup_verified',
      'updating',
      'syncing',
      'completed',
      'failed'
    )
  ),
  db_status TEXT NOT NULL DEFAULT 'unknown',
  storage_status TEXT NOT NULL DEFAULT 'unknown',
  integrity_status TEXT NOT NULL DEFAULT 'pending',
  backup_id TEXT,
  tables_backed_up INTEGER NOT NULL DEFAULT 0,
  total_rows INTEGER NOT NULL DEFAULT 0,
  files_backed_up INTEGER NOT NULL DEFAULT 0,
  total_file_bytes BIGINT NOT NULL DEFAULT 0,
  undiscovered_tables JSONB NOT NULL DEFAULT '[]'::jsonb,
  undiscovered_buckets JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_summary TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_republish_sync_runs_started
  ON public.republish_sync_runs (started_at DESC);

-- 3. Bật RLS chặt chẽ: chỉ Admin được đọc; ghi qua service_role hoặc migration runner
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.republish_sync_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "schema_migrations_select_admin" ON public.schema_migrations;
CREATE POLICY "schema_migrations_select_admin" ON public.schema_migrations
  FOR SELECT USING (public.current_app_role() = 'admin');

DROP POLICY IF EXISTS "republish_sync_runs_select_admin" ON public.republish_sync_runs;
CREATE POLICY "republish_sync_runs_select_admin" ON public.republish_sync_runs
  FOR SELECT USING (public.current_app_role() = 'admin');

-- 4. Hàm tự động phát hiện toàn bộ bảng & cột trong schema public (không lộ dữ liệu hàng)
CREATE OR REPLACE FUNCTION public.list_public_tables_inventory()
RETURNS TABLE (
  table_name TEXT,
  estimated_rows BIGINT,
  column_names TEXT[]
) AS $$
BEGIN
  IF auth.role() <> 'service_role' AND public.current_app_role() <> 'admin' THEN
    RAISE EXCEPTION 'Chỉ Quản trị viên hoặc service_role mới được kiểm kê schema.';
  END IF;

  RETURN QUERY
  SELECT
    t.table_name::TEXT,
    COALESCE(s.n_live_tup, 0)::BIGINT AS estimated_rows,
    ARRAY(
      SELECT c.column_name::TEXT
      FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = t.table_name
      ORDER BY c.ordinal_position
    ) AS column_names
  FROM information_schema.tables t
  LEFT JOIN pg_stat_user_tables s
    ON s.schemaname = 'public' AND s.relname = t.table_name
  WHERE t.table_schema = 'public'
    AND t.table_type = 'BASE TABLE'
  ORDER BY t.table_name;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

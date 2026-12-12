# Hướng dẫn Sao lưu & Khôi phục Dữ liệu TỔ 3 CONNECT

## 1. Nguyên tắc tách biệt Mã nguồn và Dữ liệu
- **GitHub (Mã nguồn)**: Lưu mã nguồn React + Vite, backend Web-standard Hono (`server/apiRouter.ts`), Cloudflare Workers + Durable Objects (`cloudflare/`), local Node runner (`server.ts`), scripts bảo toàn dữ liệu (`scripts/`) và SQL schema/migrations (`supabase_schema.sql`, `supabase_migrations/*.sql`). Tuyệt đối **không** commit tệp sao lưu (`backups/`, `*.backup.*`, `*.dump`) hoặc biến môi trường bí mật (`.env`) lên GitHub.
- **Supabase (Dữ liệu người dùng)**: Lưu toàn bộ tài khoản (`profiles`), thành viên (`members`), thông báo (`announcements`), bài viết & bình luận (`posts`, `post_comments`), tin nhắn riêng (`direct_messages`), lịch sử cuộc gọi (`voice_calls`), tín hiệu cuộc gọi (`voice_call_signals`), chuỗi tương tác (`dm_streaks`), tài liệu (`documents`), ảnh (`gallery`), bản nháp (`form_drafts`), nhật ký (`audit_logs`) và tệp nhị phân trong Storage (`uploads`, `private-attachments`).

---

## 2. Cấu hình GitHub Secrets bắt buộc
Vào **GitHub Repository -> Settings -> Secrets and variables -> Actions** và thêm:
1. `SUPABASE_URL`: URL dự án Supabase (ví dụ `https://xxxxx.supabase.co`).
2. `SUPABASE_SERVICE_ROLE_KEY`: Service Role Key (chỉ lưu trong GitHub Secrets & Cloudflare Workers Secrets, tuyệt đối không đưa ra frontend).
3. `SUPABASE_DB_URL`: Chuỗi kết nối PostgreSQL từ **Supabase Dashboard -> Project Settings -> Database -> Connection string (URI)**.
4. *(Tùy chọn cho CI/CD)* `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID` và biến `vars.CLOUDFLARE_PAGES_PROJECT`, `vars.VITE_API_BASE_URL`, `vars.APP_PUBLIC_URL`.

---

## 3. Chuyển dữ liệu cục bộ ban đầu sang Supabase (chỉ chạy 1 lần nếu đang dùng local JSON)
```bash
npm run migrate:local-to-supabase -- --dry-run
npm run migrate:local-to-supabase
```
> Script kiểm tra trước số lượng dòng, bỏ qua hoặc đối chiếu an toàn mà không bao giờ xóa dữ liệu đã có trên Supabase.

---

## 4. Sao lưu thủ công & Tự động trước Migration

### Chạy sao lưu toàn bộ DB + Storage cục bộ:
```bash
node scripts/backup-supabase.mjs --upload-private
```
Lệnh sẽ:
- Xuất toàn bộ các bảng dữ liệu (bao gồm `voice_call_signals` và mọi bảng tự động phát hiện) ra `backups/<timestamp>/tables/*.json`.
- Xuất metadata tài khoản không nhạy cảm (`id`, `email`, `user_metadata`, `app_metadata` — **không** gồm `encrypted_password` hoặc token) ra `backups/<timestamp>/auth/users_safe.json`.
- Tải toàn bộ ảnh, video, tài liệu thật trong 2 bucket `uploads` và `private-attachments` vào `backups/<timestamp>/storage/`.
- Tạo `manifest.json` chứa số lượng bản ghi và mã băm SHA-256 cho từng bảng, `auth/users_safe.json` và từng tệp.
- Tự động chạy kiểm tra toàn vẹn ngay sau khi xuất.
- Nếu truyền `--upload-private`, bản sao lưu sẽ được tải lên **private bucket `db-backups`** (tự động chặn nếu bucket bị đặt Public).

### Lịch sao lưu tự động hàng ngày (GitHub Actions):
- Workflow `.github/workflows/backup-and-migrate.yml` chạy tự động mỗi ngày lúc **02:00 sáng (GMT+7)** (`0 19 * * *` UTC) để sao lưu dữ liệu & lưu artifact bảo mật trong 14 ngày (không tự chạy SQL migration trong job định kỳ).

### Kiểm tra lại một bản sao lưu:
```bash
node scripts/backup-supabase.mjs --verify-only backups/<ten-thu-muc-backup>
```

### Chạy migration an toàn (tự động backup -> kiểm tra -> mới chạy SQL):
```bash
node scripts/run-supabase-migration.mjs --auto-backup --upload-private
```
> Script kiểm tra bảng `schema_migrations` (bỏ qua file đã áp dụng nếu checksum khớp, khóa advisory lock chống chạy song song, chặn câu lệnh phá hủy `DROP TABLE`/`TRUNCATE`/`DROP DATABASE`/`DROP SCHEMA`), và kiểm tra lại số dòng sau khi chạy SQL. Nếu bước sao lưu hoặc bước kiểm tra checksum SHA-256 thất bại, script sẽ **dừng ngay lập tức** (exit code 1) và **không chạy bất kỳ lệnh migration SQL nào**.

### Xác minh sau Republish:
```bash
npm run verify:republish -- --backup-dir backups/<ten-thu-muc-backup>
```
> Kiểm tra đối chiếu số lượng bản ghi DB với `manifest.json`, kiểm tra khả năng đọc tệp Storage, `/api/health` (nếu có `APP_PUBLIC_URL`), và ghi nhận lịch sử vào `republish_sync_runs`.

---

## 5. Khôi phục dữ liệu (Restore)
Khi cần khôi phục từ thư mục sao lưu đã kiểm tra:
```bash
node scripts/restore-supabase.mjs --backup-dir backups/<ten-thu-muc-backup> --confirm-restore
```
- Script sẽ kiểm tra lại toàn bộ checksum SHA-256 và manifest trước khi ghi vào Supabase.
- **Bảo vệ bản ghi mới hơn (mặc định)**: So sánh `updated_at` / `created_at` của bản ghi đang có trong Supabase với bản backup; tự động **bỏ qua** nếu dữ liệu trên server mới hơn bản sao lưu (`skippedNewerRows`). Chỉ ghi đè nếu bạn chủ động truyền thêm cờ `--overwrite-newer`.
- Khôi phục dữ liệu các bảng theo thứ tự khóa ngoại an toàn (bao gồm cả các bảng được tự động phát hiện) bằng `upsert`.
- Tải lại toàn bộ tệp nhị phân lên đúng đường dẫn cũ trong Storage.

---

## 6. Quản lý Đồng bộ trong Trang Quản trị (Admin Only)
- Chỉ tài khoản vai trò **ADMIN** mới truy cập được tab **Đồng bộ & Sao lưu** trong trang Quản trị (`GET /api/admin/sync/status`, `POST /api/admin/sync/run`).
- Hiển thị phiên bản trước/hiện tại, trạng thái DB & Storage, số lượng bảng/tệp, cảnh báo bảng/bucket mới chưa có chính sách chuẩn, lịch sử Republish và lịch sử lỗi đồng bộ (đã loại bỏ thông tin nhạy cảm).

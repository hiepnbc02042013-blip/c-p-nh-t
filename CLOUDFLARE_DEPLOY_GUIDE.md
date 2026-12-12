# HƯỚNG DẪN TRIỂN KHAI TỔ 3 CONNECT LÊN CLOUDFLARE + SUPABASE

Tài liệu này hướng dẫn từng bước triển khai **TỔ 3 CONNECT** lên kiến trúc:
- **GitHub**: Quản lý mã nguồn & quy trình kiểm tra/backup trước Republish.
- **Cloudflare Pages**: Phục vụ giao diện React + Vite (`dist/`).
- **Cloudflare Workers + Durable Objects**: Chạy Backend API (`/api/*` dùng Hono chuẩn Web) và WebSocket Hub `/ws/chat` (`ChatAndCallHubDO`) cho chat/presence/signaling cuộc gọi thoại 1-1.
- **Supabase**: PostgreSQL, Supabase Auth, Supabase Realtime và Supabase Storage (`uploads`, `private-attachments`).

---

## Bước 1: Chuẩn bị Supabase (Giữ nguyên dữ liệu hiện có)
1. Sử dụng **đúng Supabase Project hiện tại** (tuyệt đối không xóa bảng hay tạo DB mới nếu đã có dữ liệu người dùng).
2. Nếu đây là lần đầu thiết lập DB hoặc nâng cấp schema:
   - Chạy `supabase_schema.sql` và các file trong `supabase_migrations/*.sql` một cách tuần tự (hoặc chạy qua `node scripts/run-supabase-migration.mjs --auto-backup --upload-private`).
3. Nếu trước đó từng có dữ liệu cục bộ trong `data/store.json`, chạy lệnh chuyển đổi idempotent 1 lần từ máy local:
   ```bash
   npm run migrate:local-to-supabase -- --dry-run
   npm run migrate:local-to-supabase
   ```
4. Trong **Supabase Dashboard -> Authentication -> URL Configuration**:
   - Thêm domain Cloudflare Pages (VD: `https://to3-connect.pages.dev`) vào **Site URL** và **Redirect URLs**.

---

## Bước 2: Triển khai Cloudflare Workers + Durable Objects (Backend)
1. Cài đặt/đăng nhập Wrangler CLI trên máy cục bộ hoặc CI:
   ```bash
   npx wrangler login
   ```
2. Khai báo **Secrets** cho Worker (`wrangler.jsonc` đã cấu hình sẵn `name = "to3-connect-api"` và Durable Object `CHAT_CALL_HUB` -> `ChatAndCallHubDO`):
   ```bash
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_ANON_KEY
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put APP_URL
   ```
   *(Tùy chọn cho cuộc gọi thoại qua mạng NAT/4G nghiêm ngặt và quản trị):*
   ```bash
   npx wrangler secret put TURN_URL
   npx wrangler secret put TURN_USERNAME
   npx wrangler secret put TURN_CREDENTIAL
   npx wrangler secret put ALLOWED_ORIGINS
   npx wrangler secret put ADMIN_PASSCODE
   ```
3. Kiểm tra bundle Worker trước khi deploy:
   ```bash
   npm run cf:worker:check
   ```
4. Triển khai Worker:
   ```bash
   npm run cf:deploy:worker
   ```
   Sau khi deploy, ghi lại URL của Worker, ví dụ:
   `https://to3-connect-api.<ten-tai-khoan>.workers.dev`
5. Kiểm tra nhanh API Worker:
   - Mở `https://to3-connect-api.<ten-tai-khoan>.workers.dev/api/health` -> phải trả về `"ok": true`, `"runtime": "cloudflare-workers"`, `"storageMode": "supabase"`.

---

## Bước 3: Triển khai Cloudflare Pages (Frontend)
1. Vào **Cloudflare Dashboard -> Workers & Pages -> Create -> Pages -> Connect to Git**, chọn repository GitHub của dự án.
2. Cấu hình Build:
   - **Framework preset**: `Vite` (hoặc None)
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
   *(Hoặc triển khai trực tiếp từ CLI qua `npm run cf:deploy:pages`.)*
3. Cấu hình **Environment variables** trên Cloudflare Pages (cho cả Production & Preview):
   - `VITE_API_BASE_URL` = URL Cloudflare Worker vừa tạo (VD: `https://to3-connect-api.<ten-tai-khoan>.workers.dev`). *(Để trống nếu gắn Custom Domain chung qua Cloudflare Workers Routes).*
   - `VITE_SUPABASE_URL` = URL dự án Supabase.
   - `VITE_SUPABASE_ANON_KEY` = Public Anon Key của Supabase.
4. Lưu ý: Tuyệt đối **không** đặt `SUPABASE_SERVICE_ROLE_KEY` hoặc `GEMINI_API_KEY` trong Cloudflare Pages (biến `VITE_*`).

*(Tùy chọn dùng Custom Domain chung — khuyến nghị tối ưu nhất):*
- Nếu gắn tên miền riêng trên Cloudflare DNS (ví dụ `to3connect.example.com` cho Pages), bạn có thể thêm Worker Routes cho `to3connect.example.com/api/*` và `to3connect.example.com/ws/chat` trỏ tới Worker `to3-connect-api`. Khi đó có thể để trống `VITE_API_BASE_URL` để chạy cùng origin 100%.

---

## Bước 4: Cấu hình Secrets cho GitHub Actions (Republish tự động an toàn)
Trong **GitHub Repository -> Settings -> Secrets and variables -> Actions**:
- **Secrets**:
  - `SUPABASE_URL`
  - `SUPABASE_SERVICE_ROLE_KEY`
  - `SUPABASE_DB_URL`
  - `CLOUDFLARE_API_TOKEN` (quyền edit Workers Scripts, Workers Tail/KV/DO và Cloudflare Pages)
  - `CLOUDFLARE_ACCOUNT_ID`
- **Variables (`vars`)**:
  - `CLOUDFLARE_PAGES_PROJECT` (tên project trên Cloudflare Pages)
  - `VITE_API_BASE_URL` (URL Cloudflare Worker nếu tách domain)
  - `VITE_SUPABASE_URL`
  - `VITE_SUPABASE_ANON_KEY`
  - `APP_PUBLIC_URL` (URL website chính thức để kiểm tra `/api/health` sau deploy)

---

## Bước 5: Quy trình Republish an toàn mỗi khi cập nhật code
1. Đẩy code mới lên nhánh `main` trên GitHub.
2. Workflow `.github/workflows/backup-and-migrate.yml` sẽ chạy theo đúng thứ tự an toàn:
   - Kiểm tra TypeScript (`npm run lint`), build Vite (`npm run build`) và bundle Cloudflare Worker (`esbuild`).
   - Sao lưu toàn bộ database + Auth metadata + Supabase Storage.
   - Xác minh SHA-256 bản sao lưu (dừng ngay nếu lỗi).
   - Chạy SQL migration tương thích ngược (nếu có file mới và có `SUPABASE_DB_URL`).
   - Triển khai Worker (`wrangler deploy`) và Cloudflare Pages (`wrangler pages deploy dist`).
   - Xác minh dữ liệu sau Republish và ghi lịch sử vào `republish_sync_runs`.
3. Trình duyệt người dùng đang mở sẽ tự nhận diện `buildId` mới qua `/api/health` và tự làm mới dữ liệu ngầm mà không làm mất phiên đăng nhập hay bản nháp.

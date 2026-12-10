# HƯỚNG DẪN TRIỂN KHAI TỔ 3 CONNECT LÊN NETLIFY + SUPABASE + GEMINI

Tài liệu này hướng dẫn từng bước triển khai dự án **TỔ 3 CONNECT** (React 19 + Vite + TypeScript + Netlify Functions + Supabase + Google Gemini) lên môi trường production Netlify.

---

## 1. Chuẩn bị cơ sở dữ liệu & Storage trên Supabase

1. Đăng nhập bảng điều khiển **Supabase** của dự án bạn đã tạo.
2. Mở mục **SQL Editor** → tạo query mới → dán toàn bộ nội dung tệp `supabase_schema.sql` ở thư mục gốc và bấm **Run**.
   - Script tạo đầy đủ các bảng (`profiles`, `members`, `announcements`, `posts`, `post_comments`, `post_comment_replies`, `post_reactions`, `documents`, `gallery`, `direct_messages`, `user_drafts`, `audit_logs`, `client_requests`), cột `last_seen_at`, chính sách RLS phân quyền `MEMBER / LEADER / ADMIN`, và cấu hình Realtime.
   - Script cũng tạo 2 bucket Storage:
     - `uploads` (public): dùng cho ảnh đại diện, ảnh bài viết, thư viện ảnh và tài liệu chung.
     - `private-attachments` (private): dùng cho ảnh và tệp đính kèm trong **Chat riêng 1–1** (trả về URL ký hạn 7 ngày từ backend).
3. Kiểm tra lại trong **Database → Replication** xem các bảng `announcements`, `posts`, `post_comments`, `members`, `documents`, `gallery`, `profiles`, `direct_messages` đã bật Realtime chưa.
4. (Tuỳ chọn) Nếu muốn đồng bộ dữ liệu mẫu ban đầu từ `data/store.json` lên Supabase, chạy từ máy cục bộ sau khi đặt đủ biến môi trường:
   ```bash
   npm run migrate:supabase
   ```

---

## 2. Cấu hình biến môi trường trên Netlify

Vào **Netlify Site Settings → Environment variables** và thêm đầy đủ các biến sau (xem mẫu tại `.env.example`):

| Biến môi trường | Bắt buộc | Mô tả |
|---|---|---|
| `SUPABASE_URL` | Bắt buộc | URL dự án Supabase (VD: `https://xxxx.supabase.co`) |
| `SUPABASE_ANON_KEY` | Bắt buộc | Supabase `anon` public key |
| `SUPABASE_SERVICE_ROLE_KEY` | Bắt buộc (Server-only) | Supabase `service_role` secret key (chỉ chạy trong Netlify Functions, **không** tiền tố `VITE_`) |
| `VITE_SUPABASE_URL` | Khuyên dùng | Giá trị giống `SUPABASE_URL` để trình duyệt khởi tạo Supabase Realtime/Auth ngay lập tức |
| `VITE_SUPABASE_ANON_KEY` | Khuyên dùng | Giá trị giống `SUPABASE_ANON_KEY` |
| `GEMINI_API_KEY` | Bắt buộc cho T3 AI | API key Google Gemini (server-only) |
| `SESSION_SECRET` | Khuyên dùng | Chuỗi bí mật ngẫu nhiên tối thiểu 32 ký tự |
| `APP_URL` | Khuyên dùng | URL chính thức trên Netlify (VD: `https://to3-connect.netlify.app`) |
| `ADMIN_PASSCODE` | Tuỳ chọn | Mã dự phòng khẩn cấp cho cổng Admin (nếu cần) |

> **Lưu ý bảo mật:** Tuyệt đối **không** đặt `SUPABASE_SERVICE_ROLE_KEY` hoặc `GEMINI_API_KEY` dưới tiền tố `VITE_`.

---

## 3. Cấu hình Build & Netlify Functions (`netlify.toml`)

Dự án đã có sẵn tệp `netlify.toml` với cấu hình chuẩn:

- **Build command:** `npm run build`
- **Publish directory:** `dist`
- **Functions directory:** `netlify/functions`
- **Bundler:** `esbuild` với `included_files = ["server/**"]`
- **Routing tự động:**
  - `/api/ai/chat-stream` → `/.netlify/functions/ai-stream` (Netlify Functions v2 trả về `Response(ReadableStream)` để stream từng cụm chữ T3 AI theo thời gian thực).
  - `/api/*` → `/.netlify/functions/api/:splat` (adapter `serverless-http` bọc toàn bộ Express API trong `server/createApiApp.ts`).
  - `/*` → `/index.html` (SPA fallback cho frontend).

---

## 4. Kiến trúc API Serverless & Lưu ý quan trọng

1. **Không dùng ổ đĩa cục bộ trên Netlify:**
   - Upload tệp (`/api/upload`) sử dụng `multer.memoryStorage()` và đẩy thẳng lên Supabase Storage (`uploads` hoặc `private-attachments`).
   - Trên môi trường Netlify (`NETLIFY=true` / AWS Lambda), nếu thiếu `SUPABASE_URL`, `SUPABASE_ANON_KEY` hoặc `SUPABASE_SERVICE_ROLE_KEY`, hệ thống chủ động trả về HTTP `503` kèm danh sách biến còn thiếu thay vì ghi tạm vào `/data/store.json` (vốn bị mất sau mỗi lần serverless cold-start).
2. **Realtime trên Netlify vs máy cục bộ:**
   - Máy cục bộ (`npm run dev`): hỗ trợ cả Supabase Realtime lẫn fallback WebSocket `ws` tại `/ws/chat`.
   - Môi trường Netlify Functions (stateless serverless): không giữ WebSocket server `/ws/chat` dài hạn; toàn bộ tin nhắn 1–1, trạng thái `Đang nhập...`, chấm xanh trực tuyến (`Presence`), trạng thái `Đã xem` và đồng bộ bảng tin sử dụng **Supabase Realtime** trực tiếp trên trình duyệt.
3. **Kiểm tra sau khi deploy:**
   - Truy cập `https://<domain-cua-ban>/api/health` → xác nhận `"ok": true`, `"supabaseConfigured": true`, `"aiConfigured": true`.
   - Thử đăng nhập tài khoản `ADMIN` (`trần hữu hiệp`) hoặc `MEMBER` / `LEADER`, đăng bài, tải ảnh WebP, chat 1–1 và hỏi T3 AI Assistant streaming.

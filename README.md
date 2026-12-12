# TỔ 3 CONNECT – Website Thông Báo & Giao Lưu Tổ 3 Lớp 8C

> *"Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!"*

## 1. Kiến trúc hệ thống
- **Frontend**: React 19 + Vite + Tailwind CSS triển khai trên **Cloudflare Pages** (kèm `public/_headers`, `public/_redirects`).
- **Backend API**: Web-standard **Hono** (`server/apiRouter.ts`) chạy đồng nhất trên **Cloudflare Workers** (`cloudflare/worker.ts`) và local Node (`server.ts`).
- **Realtime & Cuộc gọi thoại 1-1**: **Cloudflare Durable Objects** (`ChatAndCallHubDO` tại `/ws/chat`) kết hợp **Supabase Realtime** & **WebRTC (STUN/TURN)**.
- **Cơ sở dữ liệu, Auth & Tệp**: **Supabase** (PostgreSQL, Supabase Auth, Supabase Storage `uploads` & `private-attachments`).

## 2. Chức năng chính
- **Trang chủ & Thông báo**: Phân loại (`Học tập`, `Hoạt động`, `Lịch kiểm tra`, `Khẩn cấp`), ghim bài quan trọng, tìm kiếm, lọc và **tóm tắt thông báo bằng AI**.
- **Giao lưu**: Đăng bài viết, tải ảnh thực tế, thả cảm xúc (`Thích`, `Tim`, `Vỗ tay`), bình luận nhiều cấp và **gợi ý nội dung bài đăng bằng AI**.
- **Nhắn tin riêng 1-1 & Gọi thoại 1-1**: Chat riêng tư kèm ảnh/video/tài liệu/GIF Pinterest, trả lời, chuyển tiếp, cảm xúc, chuỗi tương tác (Streak), trạng thái đã xem và **gọi thoại WebRTC 1-1** bảo mật chỉ 2 thành viên.
- **Tài liệu học tập & Thư viện ảnh**: Chia sẻ, xem trước, tải xuống tài liệu và xem ảnh Lightbox.
- **Phân quyền & Bảo toàn Republish**: Vai trò `MEMBER`, `LEADER`, `ADMIN`, nhật ký kiểm toán, sao lưu & đồng bộ hóa dữ liệu khi Republish.
- **T3 AI Assistant**: Trợ lý học tập và tra cứu thông tin Tổ 3 qua luồng SSE Google Gemini trên server/Worker.

## 3. Chạy phát triển cục bộ

```bash
# 1. Cài đặt thư viện
npm install

# 2. Cấu hình biến môi trường (.env)
cp .env.example .env

# 3. Chạy dev (Node + Hono + Vite + WebSocket trên cổng 3000)
npm run dev

# 4. Build frontend cho Cloudflare Pages & chạy production local
npm run build
NODE_ENV=production npm start
```

## 4. Triển khai Cloudflare + Supabase
Xem hướng dẫn chi tiết từng bước tại:
- [`CLOUDFLARE_DEPLOY_GUIDE.md`](./CLOUDFLARE_DEPLOY_GUIDE.md)
- [`BACKUP_AND_RESTORE_GUIDE.md`](./BACKUP_AND_RESTORE_GUIDE.md)

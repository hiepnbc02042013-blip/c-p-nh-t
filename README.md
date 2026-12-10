# TỔ 3 CONNECT – Website Thông Báo & Giao Lưu Tổ 3 Lớp 8C

> *"Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!"*

## 1. Giới thiệu
**TỔ 3 CONNECT** là cổng thông tin, chia sẻ tài liệu học tập, giao lưu cộng đồng và lưu trữ kỷ niệm dành riêng cho tập thể học sinh **Tổ 3 – Lớp 8C**, tích hợp trợ lý trí tuệ nhân tạo **T3 AI Assistant** sử dụng Google Gemini API.

## 2. Chức năng chính
- **Trang chủ**: Tổng quan bảng tin, thống kê thực tế, thông báo nổi bật và hoạt động tiêu biểu.
- **Thông báo**: Phân loại (`Học tập`, `Hoạt động`, `Lịch kiểm tra`, `Khẩn cấp`), ghim bài quan trọng, tìm kiếm, lọc và **tóm tắt thông báo bằng AI**.
- **Giao lưu**: Đăng bài viết, tải ảnh thực tế, thả cảm xúc (`Thích`, `Tim`, `Vỗ tay`), bình luận nhiều cấp và **gợi ý nội dung bài đăng bằng AI**.
- **Thành viên**: Danh sách thành viên Tổ 3 lớp 8C và trang hồ sơ cá nhân chi tiết.
- **Tài liệu học tập**: Chia sẻ, xem trước và tải xuống tài liệu `PDF`, `Word`, `PowerPoint` theo môn học.
- **Thư viện ảnh**: Lưới hình ảnh hoạt động, tải ảnh mới và chế độ xem toàn màn hình (Lightbox).
- **Quản trị**: Xác thực quản trị viên, kiểm duyệt bài đăng/bình luận, quản lý thông báo và thành viên.
- **T3 AI Assistant**: Trả lời câu hỏi dựa trên dữ liệu thực tế của Tổ 3 và hỗ trợ học tập lớp 8.

## 3. Hướng dẫn cài đặt & chạy dự án

```bash
# 1. Cài đặt thư viện
npm install

# 2. Cấu hình biến môi trường (.env)
cp .env.example .env
# Điền GEMINI_API_KEY và (tùy chọn) ADMIN_PASSCODE trong file .env

# 3. Chạy môi trường phát triển (Express + Vite trên cổng 3000)
npm run dev

# 4. Build và chạy production
npm run build
NODE_ENV=production npm start
```

## 4. Cấu hình Cơ sở dữ liệu & API AI
- **Lưu trữ mặc định**: Ứng dụng chạy sẵn với máy chủ Express (`server.ts`) lưu trữ bền vững vào `data/store.json` và thư mục tệp tải lên `data/uploads/`.
- **Triển khai PostgreSQL / Supabase**: Nếu muốn chuyển sang PostgreSQL/Supabase, chạy file `supabase_schema.sql` trong Supabase SQL Editor và cấu hình khóa dự án tương ứng.
- **Cấu hình T3 AI Assistant**: Đặt biến môi trường `GEMINI_API_KEY` ở phía máy chủ (hoặc trong **Settings > Secrets**). Toàn bộ yêu cầu AI đi qua `/api/ai/*`, không bao giờ lộ khóa API ra trình duyệt.

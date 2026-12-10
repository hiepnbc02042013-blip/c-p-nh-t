import { ArrowRight, Bot, Pin, AlertTriangle, Calendar, BookOpen, Users, Shield, Award } from 'lucide-react';
import { BrandLogoMark, RoleBadge, SafeImage } from '../components/BrandMark';
import { formatViDate } from '../lib/api';
import type {
  Announcement,
  AuthUser,
  GalleryItem,
  PageId,
  PublicStats,
} from '../types';

interface HomePageProps {
  user: AuthUser | null;
  stats: PublicStats;
  announcements: Announcement[];
  gallery: GalleryItem[];
  onNavigate: (page: PageId) => void;
  onOpenAI: (prompt?: string) => void;
}

export function HomePage({
  user,
  stats,
  announcements,
  gallery,
  onNavigate,
  onOpenAI,
}: HomePageProps) {
  const latestAnnouncements = announcements.slice(0, 3);
  const featuredGallery = gallery.slice(0, 4);

  return (
    <div className="space-y-16 pb-16">
      {/* Hero Section */}
      <section className="pt-8 lg:pt-12">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          <div className="lg:col-span-6 flex flex-col justify-between rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 lg:p-10">
            <div className="space-y-6">
              <div className="flex items-center gap-3">
                <BrandLogoMark className="w-10 h-10" />
                <div>
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold text-blue-600 dark:text-blue-400">
                      Tổ 3 – Lớp 8C
                    </p>
                    {user && <RoleBadge role={user.role} />}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {user
                      ? `Xin chào ${user.name}, chúc bạn một ngày học tập hiệu quả`
                      : 'Chào mừng các thành viên Tổ 3 trở lại ngôi nhà chung'}
                  </p>
                </div>
              </div>

              <h1 className="font-display text-3xl sm:text-4xl lg:text-[2.75rem] font-extrabold tracking-tight text-slate-900 dark:text-white leading-[1.15] [text-wrap:balance]">
                Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!
              </h1>

              <p className="text-base text-slate-600 dark:text-slate-300 leading-relaxed max-w-xl">
                TỔ 3 CONNECT là cổng thông tin trực tuyến của tập thể Tổ 3 lớp 8C, nơi cập nhật
                nhanh thông báo học tập, lưu trữ đề cương ôn thi, nhắn tin riêng 1–1, giao lưu
                cộng đồng và đồng hành cùng trợ lý T3 AI Assistant.
              </p>
            </div>

            <div className="pt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onNavigate('announcements')}
                className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                <span>Xem thông báo mới</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              {user?.role === 'leader' && (
                <button
                  type="button"
                  onClick={() => onNavigate('leader')}
                  className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  <Award className="w-4 h-4" />
                  <span>Cổng Tổ trưởng</span>
                </button>
              )}

              {user?.role === 'admin' && (
                <button
                  type="button"
                  onClick={() => onNavigate('admin')}
                  className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  <Shield className="w-4 h-4" />
                  <span>Cổng Quản trị</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => onOpenAI('Tóm tắt giúp mình các thông báo và lịch kiểm tra quan trọng của Tổ 3')}
                className="inline-flex items-center gap-2 px-5 py-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-violet-400 dark:hover:border-violet-500 text-slate-700 dark:text-slate-200 text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                <Bot className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                <span>Hỏi T3 AI Assistant</span>
              </button>
            </div>
          </div>

          <div className="lg:col-span-6 rounded-2xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 min-h-[280px] lg:min-h-[420px] relative">
            <SafeImage
              src="/src/assets/images/hero_to3_classroom_1796822833055.jpg"
              alt="Học sinh Tổ 3 lớp 8C thảo luận nhóm tại lớp học"
              fallbackTitle="Tập thể học sinh Tổ 3 – Lớp 8C"
              className="w-full h-full object-cover"
            />
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/85 via-slate-950/40 to-transparent p-6 text-white">
              <p className="text-xs font-medium text-blue-200 mb-1">
                Hoạt động học tập · Lớp 8C
              </p>
              <p className="text-base font-semibold">
                Cùng nhau thảo luận, ôn tập và chia sẻ tri thức mỗi ngày
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Live Statistics Strip */}
      <section aria-label="Thống kê hoạt động Tổ 3">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <button
            type="button"
            onClick={() => onNavigate('members')}
            className="text-left rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 hover:border-blue-400 dark:hover:border-blue-600 transition-colors"
          >
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-3">
              <span className="text-sm font-medium">Thành viên Tổ 3</span>
              <Users className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            </div>
            <p className="font-mono-num text-3xl font-bold text-slate-900 dark:text-white">
              {stats.totalMembers}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Học sinh lớp 8C
            </p>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('announcements')}
            className="text-left rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 hover:border-blue-400 dark:hover:border-blue-600 transition-colors"
          >
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-3">
              <span className="text-sm font-medium">Thông báo tổ</span>
              <Calendar className="w-4 h-4 text-violet-600 dark:text-violet-400" />
            </div>
            <p className="font-mono-num text-3xl font-bold text-slate-900 dark:text-white">
              {stats.totalAnnouncements}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {stats.pinnedAnnouncements} tin đang được ghim
            </p>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('feed')}
            className="text-left rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 hover:border-blue-400 dark:hover:border-blue-600 transition-colors"
          >
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-3">
              <span className="text-sm font-medium">Bài viết giao lưu</span>
              <ArrowRight className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            </div>
            <p className="font-mono-num text-3xl font-bold text-slate-900 dark:text-white">
              {stats.totalPosts}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {stats.totalComments} bình luận trao đổi
            </p>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('documents')}
            className="text-left rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 hover:border-blue-400 dark:hover:border-blue-600 transition-colors"
          >
            <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-3">
              <span className="text-sm font-medium">Tài liệu học tập</span>
              <BookOpen className="w-4 h-4 text-violet-600 dark:text-violet-400" />
            </div>
            <p className="font-mono-num text-3xl font-bold text-slate-900 dark:text-white">
              {stats.totalDocuments}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {stats.totalDownloads} lượt tải xuống
            </p>
          </button>
        </div>
      </section>

      {/* Latest Announcements */}
      <section className="space-y-6">
        <div className="flex items-end justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
              Thông báo mới nhất
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
              Lịch kiểm tra, kế hoạch học tập và tin tức quan trọng của Tổ 3
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('announcements')}
            className="text-sm font-semibold text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap shrink-0"
          >
            Xem tất cả
          </button>
        </div>

        {latestAnnouncements.length === 0 ? (
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-10 text-center space-y-3">
            <p className="font-semibold text-slate-900 dark:text-white">
              Chưa có thông báo nào được đăng
            </p>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {user && (user.role === 'leader' || user.role === 'admin')
                ? 'Hãy tạo thông báo đầu tiên cho Tổ 3 lớp 8C tại trang Thông báo.'
                : 'Thông báo mới từ Tổ trưởng và Quản trị viên sẽ xuất hiện tại đây.'}
            </p>
            <div>
              <button
                type="button"
                onClick={() => onNavigate('announcements')}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
              >
                <span>Đi tới trang Thông báo</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {latestAnnouncements.map((item) => (
              <article
                key={item.id}
                onClick={() => onNavigate('announcements')}
                className="cursor-pointer rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 hover:border-blue-400 dark:hover:border-blue-600 transition-colors flex flex-col justify-between"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mb-3">
                    {item.category === 'Khẩn cấp' ? (
                      <span className="inline-flex items-center gap-1 font-semibold text-rose-600 dark:text-rose-400">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {item.category}
                      </span>
                    ) : (
                      <span className="font-semibold text-blue-600 dark:text-blue-400">
                        {item.category}
                      </span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-num">{formatViDate(item.createdAt)}</span>
                    {item.isPinned && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1 font-medium text-violet-600 dark:text-violet-400">
                          <Pin className="w-3 h-3" />
                          Đã ghim
                        </span>
                      </>
                    )}
                  </div>

                  <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white leading-snug mb-2">
                    {item.title}
                  </h3>
                  <p className="text-sm text-slate-600 dark:text-slate-300 line-clamp-3 leading-relaxed">
                    {item.content}
                  </p>
                </div>

                <div className="pt-4 mt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate">{item.authorName}</span>
                    <RoleBadge role={item.authorSystemRole} />
                  </div>
                  <span className="font-medium text-blue-600 dark:text-blue-400 shrink-0">
                    Chi tiết →
                  </span>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Featured Activities */}
      <section className="space-y-6">
        <div className="flex items-end justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
              Hoạt động nổi bật của Tổ 3
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
              Những dấu ấn học tập, nghiên cứu STEM, thiện nguyện và hội thao lớp 8C
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('gallery')}
            className="text-sm font-semibold text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap shrink-0"
          >
            Mở thư viện ảnh
          </button>
        </div>

        {featuredGallery.length === 0 ? (
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-10 text-center space-y-3">
            <p className="font-semibold text-slate-900 dark:text-white">
              Chưa có hình ảnh hoạt động nào được đăng tải
            </p>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Hãy tải lên những khoảnh khắc đầu tiên của Tổ 3 lớp 8C tại trang Thư viện.
            </p>
            <div>
              <button
                type="button"
                onClick={() => onNavigate('gallery')}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
              >
                <span>Đi tới Thư viện ảnh</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {featuredGallery.map((photo) => (
              <button
                key={photo.id}
                type="button"
                onClick={() => onNavigate('gallery')}
                className="group text-left rounded-2xl overflow-hidden bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-600 transition-colors"
              >
                <div className="aspect-[4/3] overflow-hidden bg-slate-100 dark:bg-slate-800">
                  <SafeImage
                    src={photo.imageUrl}
                    alt={photo.title}
                    fallbackTitle={photo.title}
                    className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200"
                  />
                </div>
                <div className="p-4 space-y-1.5">
                  <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-medium text-violet-600 dark:text-violet-400">
                      {photo.eventTag}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-num">{formatViDate(photo.capturedAt)}</span>
                  </div>
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white line-clamp-2">
                    {photo.title}
                  </h3>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { supabaseData } from './dataModules.ts';
import { getLocalFallbackBackend } from './localFallback.ts';
import { getRuntimeEnv } from './runtimeEnv.ts';
import { isSupabaseConfigured } from './supabase.ts';

function getAiClient(): GoogleGenAI {
  const apiKey = getRuntimeEnv('GEMINI_API_KEY').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'Chưa cấu hình GEMINI_API_KEY trên máy chủ. Vui lòng thiết lập khóa API trong mục biến môi trường / Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function formatAiError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err || '');
  if (raw.includes('GEMINI_API_KEY')) {
    return new Error(raw);
  }
  if (raw.includes('429') || raw.toLowerCase().includes('quota') || raw.toLowerCase().includes('rate')) {
    return Object.assign(
      new Error('T3 AI đang nhận nhiều câu hỏi cùng lúc. Bạn vui lòng chờ vài giây rồi thử lại.'),
      { status: 429 }
    );
  }
  if (raw.toLowerCase().includes('abort')) {
    return new Error('Đã dừng tạo câu trả lời.');
  }
  return new Error('Không thể kết nối T3 AI Assistant lúc này. Vui lòng thử lại sau ít phút.');
}

async function buildTo3Context(): Promise<string> {
  const localBackend = getLocalFallbackBackend();
  const [announcements, documents, members, posts] = isSupabaseConfigured()
    ? await Promise.all([
        supabaseData.listAnnouncements({ limit: 6 }),
        supabaseData.listDocuments({ limit: 10 }),
        supabaseData.listMembers(),
        supabaseData.listPosts(false, { limit: 5 }),
      ])
    : localBackend
      ? (() => {
          const s = localBackend.getState();
          return [
            s.announcements.slice(0, 6),
            s.documents.slice(0, 10),
            s.members,
            s.posts.filter((p) => p.status === 'approved').slice(0, 5),
          ] as const;
        })()
      : ([[], [], [], []] as const);

  const announcementsText = announcements
    .slice(0, 6)
    .map(
      (a) =>
        `- [${a.category}]${a.isPinned ? ' [GHIM]' : ''} "${a.title}" (${a.authorName}, ${a.createdAt.slice(0, 10)}): ${a.content.slice(0, 260)}`
    )
    .join('\n');

  const docsText = documents
    .slice(0, 10)
    .map(
      (d) =>
        `- [${d.subject} - ${d.format}] "${d.title}" (${d.fileName}, tác giả: ${d.authorName}): ${d.description.slice(0, 160)}`
    )
    .join('\n');

  const membersText = members
    .map((m) => `- ${m.name} (${m.role}) – Thế mạnh: ${m.subjects.join(', ')}`)
    .join('\n');

  const postsText = posts
    .filter((p) => p.status === 'approved')
    .slice(0, 5)
    .map((p) => `- ${p.authorName}: ${p.content.slice(0, 200)}`)
    .join('\n');

  return `DỮ LIỆU THỰC TẾ CỦA TỔ 3 LỚP 8C (TỔ 3 CONNECT):

1. Thành viên Tổ 3 (${members.length} bạn):
${membersText}

2. Thông báo mới nhất:
${announcementsText || '(Chưa có thông báo mới)'}

3. Tài liệu học tập hiện có:
${docsText || '(Chưa có tài liệu mới)'}

4. Bài viết giao lưu gần đây:
${postsText || '(Chưa có bài viết gần đây)'}`;
}

function buildSystemInstruction(context: string): string {
  return `Bạn là T3 AI Assistant – trợ lý học tập và sinh hoạt thông minh của tập thể học sinh Tổ 3 lớp 8C (website TỔ 3 CONNECT, khẩu hiệu: "Kết nối tri thức – Chia sẻ yêu thương – Cùng nhau phát triển!").
Nhiệm vụ của bạn:
- Trả lời câu hỏi về thông báo, lịch kiểm tra, hoạt động, thành viên và tài liệu của Tổ 3 dựa trên dữ liệu thực tế được cung cấp bên dưới.
- Hỗ trợ các bạn học sinh lớp 8C học tập (Toán 8, Ngữ văn 8, Tiếng Anh 8, Khoa học tự nhiên 8, Lịch sử & Địa lí 8, Tin học 8) một cách dễ hiểu, thân thiện, khuyến khích tư duy.
- Gợi ý tìm đúng tên tài liệu hoặc thông báo phù hợp nếu được hỏi.
- Trả lời bằng tiếng Việt tự nhiên, gần gũi, rõ ràng (có gạch đầu dòng khi liệt kê). Nếu một thông tin về Tổ 3 không có trong dữ liệu bên dưới, hãy nói rõ là hiện chưa thấy thông tin đó trong bảng tin của Tổ 3 chứ không tự bịa đặt số liệu hay lịch thi.

${context}`;
}

function buildContents(
  message: string,
  history: Array<{ role: 'user' | 'model'; text: string }> = []
) {
  return [
    ...history.slice(-8).map((h) => ({
      role: h.role,
      parts: [{ text: h.text.slice(0, 1500) }],
    })),
    { role: 'user' as const, parts: [{ text: message.slice(0, 2000) }] },
  ];
}

export async function askT3Assistant(
  message: string,
  history: Array<{ role: 'user' | 'model'; text: string }> = []
): Promise<string> {
  const ai = getAiClient();
  const context = await buildTo3Context();
  const systemInstruction = buildSystemInstruction(context);
  const contents = buildContents(message, history);

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents,
      config: {
        systemInstruction,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });

    const text = response.text?.trim();
    if (!text) {
      throw new Error('Mô hình AI không trả về nội dung. Vui lòng thử lại.');
    }
    return text;
  } catch (err) {
    throw formatAiError(err);
  }
}

export async function* askT3AssistantStream(
  message: string,
  history: Array<{ role: 'user' | 'model'; text: string }> = [],
  signal?: AbortSignal
): AsyncGenerator<string, void, unknown> {
  const ai = getAiClient();
  const context = await buildTo3Context();
  const systemInstruction = buildSystemInstruction(context);
  const contents = buildContents(message, history);

  try {
    const stream = await ai.models.generateContentStream({
      model: 'gemini-4-hydrogen',
      contents,
      config: {
        systemInstruction,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });

    for await (const chunk of stream) {
      if (signal?.aborted) {
        break;
      }
      const textChunk = chunk.text;
      if (textChunk) {
        yield textChunk;
      }
    }
  } catch (err) {
    if (signal?.aborted) return;
    throw formatAiError(err);
  }
}

export async function summarizeAnnouncement(title: string, content: string): Promise<string> {
  const ai = getAiClient();
  try {
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: `Hãy tóm tắt ngắn gọn thông báo sau của Tổ 3 lớp 8C thành 3–4 gạch đầu dòng súc tích, nêu rõ: (1) Nội dung chính, (2) Thời gian/địa điểm quan trọng (nếu có), (3) Việc thành viên cần làm.\n\nTiêu đề: ${title}\nNội dung: ${content}`,
      config: {
        systemInstruction:
          'Bạn là T3 AI Assistant. Tóm tắt chính xác, ngắn gọn bằng tiếng Việt, không thêm thông tin ngoài văn bản được cung cấp.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });

    const text = response.text?.trim();
    if (!text) {
      throw new Error('Không thể tạo bản tóm tắt lúc này.');
    }
    return text;
  } catch (err) {
    throw formatAiError(err);
  }
}

export async function suggestPostContent(topic: string, tone: string): Promise<string> {
  const ai = getAiClient();
  try {
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: `Hãy gợi ý 1 bài đăng giao lưu ngắn gọn (khoảng 60–110 chữ), tích cực, phù hợp với học sinh lớp 8C trên website TỔ 3 CONNECT.\nChủ đề: ${topic || 'Chia sẻ kinh nghiệm học tập và gắn kết Tổ 3'}\nPhong cách: ${tone || 'Thân thiện, trẻ trung'}`,
      config: {
        systemInstruction:
          'Bạn là T3 AI Assistant giúp học sinh Tổ 3 lớp 8C viết bài đăng giao lưu hay, tự nhiên bằng tiếng Việt. Chỉ trả về nội dung bài đăng hoàn chỉnh để bạn học sinh có thể dùng ngay.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });

    const text = response.text?.trim();
    if (!text) {
      throw new Error('Không thể tạo gợi ý bài viết lúc này.');
    }
    return text;
  } catch (err) {
    throw formatAiError(err);
  }
}

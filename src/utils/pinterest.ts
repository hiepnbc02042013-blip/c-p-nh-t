import type { ChatAttachment } from '../types.ts';

const PINTEREST_HOST_REGEX =
  /^(?:[a-z0-9-]+\.)?pinterest\.(?:com|ca|co\.uk|de|fr|jp|com\.au|com\.mx|es|it|pt|ru|nl|se|dk|no|fi|pl|at|ch|be|ie|nz|ph|kr|tw|vn|sg|my|id|th|in|br|cl|co|ar|pe)$/i;

const PIN_ID_PATH_REGEX = /\/pin\/(?:[^/]*--)?(\d{5,25})(?:\/|$|[?#])/i;

export type PinterestParseResult =
  | {
      valid: true;
      pinId: string;
      normalizedUrl: string;
      embedUrl: string;
    }
  | {
      valid: false;
      error: string;
    };

/**
 * Validates and normalizes an official Pinterest Pin URL strictly without scraping or network requests.
 * Rejects shortlinks (pin.it) cleanly so the server never acts as an open redirect/SSRF proxy.
 */
export function parsePinterestPinUrl(rawUrl: string): PinterestParseResult {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return {
      valid: false,
      error: 'Vui lòng dán đường dẫn Pin Pinterest.',
    };
  }
  if (trimmed.length > 800) {
    return {
      valid: false,
      error: 'Đường dẫn Pinterest quá dài.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: 'Đường dẫn không đúng định dạng URL (cần bắt đầu bằng https://).',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Chỉ chấp nhận đường dẫn Pinterest sử dụng giao thức HTTPS.',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: 'Đường dẫn Pinterest không hợp lệ.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'pin.it' || host.endsWith('.pin.it')) {
    return {
      valid: false,
      error:
        'Vui lòng mở liên kết rút gọn pin.it trên trình duyệt và dán đường dẫn đầy đủ dạng pinterest.com/pin/... để nhúng an toàn.',
    };
  }

  if (!PINTEREST_HOST_REGEX.test(host)) {
    return {
      valid: false,
      error: 'Chỉ hỗ trợ đường dẫn Pin chính thức từ tên miền Pinterest (ví dụ: https://www.pinterest.com/pin/...).',
    };
  }

  const match = parsed.pathname.match(PIN_ID_PATH_REGEX);
  const pinId = match?.[1];
  if (!pinId || !/^\d{5,25}$/.test(pinId)) {
    return {
      valid: false,
      error: 'Không tìm thấy mã Pin hợp lệ trong đường dẫn (ví dụ: https://www.pinterest.com/pin/123456789/).',
    };
  }

  return {
    valid: true,
    pinId,
    normalizedUrl: `https://www.pinterest.com/pin/${pinId}/`,
    embedUrl: `https://assets.pinterest.com/ext/embed.html?id=${pinId}`,
  };
}

export function buildPinterestEmbedUrl(pinId: string): string | null {
  if (!/^\d{5,25}$/.test(pinId)) return null;
  return `https://assets.pinterest.com/ext/embed.html?id=${pinId}`;
}

export function normalizePinterestAttachment(raw: unknown): ChatAttachment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  if (candidate.kind !== 'pinterest_gif') return undefined;
  const urlCandidate =
    typeof candidate.url === 'string'
      ? candidate.url
      : typeof candidate.pinId === 'string' && /^\d{5,25}$/.test(candidate.pinId)
        ? `https://www.pinterest.com/pin/${candidate.pinId}/`
        : '';
  const parsed = parsePinterestPinUrl(urlCandidate);
  if (!parsed.valid) return undefined;

  const rawName = typeof candidate.fileName === 'string' ? candidate.fileName.trim().slice(0, 120) : '';
  return {
    url: parsed.normalizedUrl,
    embedUrl: parsed.embedUrl,
    pinId: parsed.pinId,
    fileName: rawName || 'Pinterest Meme GIF',
    fileSize: 'GIF',
    kind: 'pinterest_gif',
  };
}

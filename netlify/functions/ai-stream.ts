import { askT3AssistantStream } from '../../server/ai.ts';

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkAiRateLimit(req: Request): number | null {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  const ip = forwarded.split(',')[0]?.trim() || req.headers.get('x-nf-client-connection-ip') || 'unknown';
  const key = `ai-stream:${ip}`;
  const now = Date.now();
  const windowMs = 60_000;
  const maxRequests = 15;
  const existing = rateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  if (existing.count >= maxRequests) {
    return Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
  }
  existing.count += 1;
  return null;
}

function isAllowedOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return true;
    if (parsed.hostname.endsWith('.netlify.app')) return true;
    const configured = [process.env.APP_URL, process.env.URL, process.env.DEPLOY_PRIME_URL].filter(
      (u): u is string => Boolean(u && u.startsWith('http'))
    );
    for (const allowed of configured) {
      if (new URL(allowed).origin === parsed.origin) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function buildCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin');
  if (origin && isAllowedOrigin(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
  }
  return {};
}

export default async function handler(req: Request): Promise<Response> {
  const corsHeaders = buildCorsHeaders(req);

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Phương thức không được hỗ trợ.' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
    });
  }

  const retrySeconds = checkAiRateLimit(req);
  if (retrySeconds !== null) {
    return new Response(
      JSON.stringify({ error: `Bạn thao tác quá nhanh. Vui lòng thử lại sau ${retrySeconds} giây.` }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Retry-After': String(retrySeconds),
          ...corsHeaders,
        },
      }
    );
  }

  let body: { message?: unknown; history?: unknown };
  try {
    body = (await req.json()) as { message?: unknown; history?: unknown };
  } catch {
    return new Response(JSON.stringify({ error: 'Dữ liệu JSON không hợp lệ.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
    });
  }

  const message = typeof body?.message === 'string' ? body.message.trim().slice(0, 2000) : '';
  const history = Array.isArray(body?.history)
    ? body.history
        .filter(
          (item: any) =>
            item &&
            (item.role === 'user' || item.role === 'model') &&
            typeof item.text === 'string'
        )
        .slice(-8)
        .map((item: any) => ({ role: item.role as 'user' | 'model', text: item.text.slice(0, 1500) }))
    : [];

  if (!message) {
    return new Response(JSON.stringify({ error: 'Vui lòng nhập câu hỏi cho T3 AI Assistant.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendEvent = (payload: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };

      try {
        for await (const textChunk of askT3AssistantStream(message, history, req.signal)) {
          if (req.signal.aborted) break;
          sendEvent({ type: 'chunk', text: textChunk });
        }
        if (!req.signal.aborted) {
          sendEvent({ type: 'done' });
        }
      } catch (err: any) {
        if (!req.signal.aborted) {
          sendEvent({
            type: 'error',
            error: err?.message || 'T3 AI Assistant hiện không khả dụng.',
          });
        }
      } finally {
        try {
          controller.close();
        } catch {
          // stream already closed on client abort
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      ...corsHeaders,
    },
  });
}

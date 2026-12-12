import { createApiRouter } from '../server/apiRouter.ts';
import { scheduleSilentRepublishSync } from '../server/republishSync.ts';
import {
  getRuntimeBinding,
  markCloudflareWorkersRuntime,
  setRuntimeEnv,
} from '../server/runtimeEnv.ts';
import {
  ChatAndCallHubDO,
  type CfDurableObjectNamespace,
  type WorkerEnv,
} from './chatCallHubDO.ts';

export { ChatAndCallHubDO };

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  props: Record<string, unknown>;
}

async function broadcastToHub(
  targets: string[] | '*',
  event: unknown
): Promise<void> {
  const hubNamespace = getRuntimeBinding<CfDurableObjectNamespace>('CHAT_CALL_HUB');
  if (!hubNamespace) return;
  try {
    const stub = hubNamespace.get(hubNamespace.idFromName('to3-connect-global-hub'));
    await stub.fetch('https://hub.internal/internal/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets, event }),
    });
  } catch {
    // Best-effort realtime edge push; clients also remain synced via Supabase Realtime & polling fallback
  }
}

const workerApiApp = createApiRouter({
  onDirectMessageCreated: (msg) =>
    broadcastToHub([msg.senderId, msg.receiverId], { type: 'chat:message', message: msg }),
  onDirectMessageUpdated: (msg) =>
    broadcastToHub([msg.senderId, msg.receiverId], { type: 'chat:updated', message: msg }),
  onDirectMessagesSeen: (payload) =>
    broadcastToHub([payload.peerId], { type: 'chat:seen', ...payload }),
  onVoiceCallEvent: (targetUserId, event) =>
    broadcastToHub([targetUserId], event),
  onStreakUpdated: async (senderId, receiverId, forSender, forReceiver) => {
    await broadcastToHub([senderId], { type: 'dm:streak', streak: forSender });
    if (receiverId !== senderId) {
      await broadcastToHub([receiverId], { type: 'dm:streak', streak: forReceiver });
    }
  },
});

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    markCloudflareWorkersRuntime();
    setRuntimeEnv(env);
    ctx.waitUntil(scheduleSilentRepublishSync());

    const url = new URL(request.url);

    if (
      url.pathname === '/ws/chat' &&
      request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
      env.CHAT_CALL_HUB
    ) {
      const stub = env.CHAT_CALL_HUB.get(env.CHAT_CALL_HUB.idFromName('to3-connect-global-hub'));
      return stub.fetch(request);
    }

    if (url.pathname.startsWith('/api/')) {
      return workerApiApp.fetch(request, env, ctx);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        service: 'to3-connect-api',
        runtime: 'cloudflare-workers',
        hint: 'API endpoints live under /api/* and WebSocket signaling under /ws/chat. Frontend is served on Cloudflare Pages.',
      }),
      {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  },
};

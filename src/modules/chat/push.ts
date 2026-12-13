import type { FastifyBaseLogger } from 'fastify';
import { deviceStore } from '../notifications/devices.js';
import { push, PushError } from '../../providers/fcm/index.js';
import { chatLink } from './rules.js';

export interface ChatPush {
  title: string;
  body: string;
  conversationId: string;
}

/**
 * Pushes a chat line to every device of each person. The tag is the chat, so on a phone the newest line replaces the one before it
 * instead of stacking ten notifications. It never throws: a message that was saved is delivered over Realtime anyway, and a push that fails
 * (Firebase down, not configured, a dead token) is only logged. Dead tokens are removed.
 */
export async function pushToUsers(userIds: string[], p: ChatPush, log?: FastifyBaseLogger): Promise<number> {
  let sent = 0;
  for (const userId of userIds) {
    try {
      const tokens = await deviceStore.tokensOf(userId);
      if (!tokens.length) continue;
      const out = await push.send(tokens, { title: p.title, body: p.body, link: chatLink(p.conversationId), tag: `chat-${p.conversationId}` });
      sent += out.sent;
      await deviceStore.removeTokens(out.dead);
    } catch (err) {
      // not configured (local dev) is normal; everything else is worth a line in the log
      if (err instanceof PushError && err.message.includes('not configured')) return sent;
      log?.warn({ err, userId }, 'chat push failed');
    }
  }
  return sent;
}

import type { Logger } from '@aws-lambda-powertools/logger';
import { type ClickEvent, type DayCount, parseClick } from './clicks.js';
import type { LinkStore } from './store.js';

export interface QueuedClick {
  readonly messageId: string;
  readonly body: string;
}

/**
 * Turns a batch of click messages into one counter update per link and day, and returns the ids of
 * the messages that must be retried. A malformed message is returned as failed too, so after the
 * queue's maxReceiveCount it lands in the DLQ where someone can look at it, instead of vanishing.
 *
 * Delivery is at-least-once: if a counter update fails after the visitor marks were written, the
 * retry counts those clicks again but not their visitors. That is the accepted trade-off for
 * analytics counters (docs/adr/0002-single-table-design.md).
 */
export async function recordClicks(store: LinkStore, messages: QueuedClick[], logger: Logger): Promise<string[]> {
  const failed = new Set<string>();
  const valid: { messageId: string; event: ClickEvent }[] = [];
  for (const m of messages) {
    try {
      valid.push({ messageId: m.messageId, event: parseClick(m.body) });
    } catch {
      logger.warn('malformed click message', { messageId: m.messageId });
      failed.add(m.messageId);
    }
  }

  // The first time a visitor is seen in this batch decides whether it is unique; later repeats are clicks only.
  const marks = new Map<string, Promise<boolean>>();
  const firstOfKey = valid.map(({ event }) => {
    const key = `${event.code}|${event.day}|${event.visitor}`;
    if (marks.has(key)) return false;
    marks.set(key, store.markVisitor(event.code, event.day, event.visitor));
    return true;
  });
  // Settle every write before reading results, so no rejection is left unhandled while another is awaited.
  const settled = new Map<string, PromiseSettledResult<boolean>>();
  await Promise.all([...marks].map(async ([key, p]) => settled.set(key, (await Promise.allSettled([p]))[0])));

  const groups = new Map<string, DayCount & { messageIds: string[] }>();
  valid.forEach(({ messageId, event }, i) => {
    const mark = settled.get(`${event.code}|${event.day}|${event.visitor}`)!;
    if (mark.status === 'rejected') {
      logger.error('visitor mark failed', { messageId, error: mark.reason as Error });
      failed.add(messageId);
      return;
    }
    const key = `${event.code}|${event.day}`;
    const group = groups.get(key) ?? { code: event.code, day: event.day, clicks: 0, uniques: 0, messageIds: [] };
    group.clicks += 1;
    group.uniques += firstOfKey[i] && mark.value ? 1 : 0;
    group.messageIds.push(messageId);
    groups.set(key, group);
  });

  await Promise.all([...groups.values()].map(async (g) => {
    try {
      await store.addClicks(g);
    } catch (err) {
      logger.error('counter update failed', { code: g.code, day: g.day, error: err as Error });
      g.messageIds.forEach((id) => failed.add(id));
    }
  }));

  return [...failed];
}

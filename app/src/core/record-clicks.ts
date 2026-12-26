import type { Logger } from '@aws-lambda-powertools/logger';
import { type ClickEvent, type DayCount, parseClick } from './clicks.js';
import type { LinkStore } from './store.js';

export interface QueuedClick {
  readonly messageId: string;
  readonly body: string;
}

/**
 * One counter update per link and day, however many clicks the batch holds. Returns the ids of the
 * messages to retry. Malformed ones count as failed, so they end up in the DLQ where I can see them.
 *
 * The counters are approximate. If addClicks fails after the visitor marks were written, the retry
 * finds the marks and doesn't count those visitors as unique, and the day counter can count a click
 * twice when only the link total failed. See docs/decisions.md.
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

  const marks = new Map<string, Promise<boolean>>();
  const firstOfKey = valid.map(({ event }) => {
    const key = `${event.code}|${event.day}|${event.visitor}`;
    if (marks.has(key)) return false;
    marks.set(key, store.markVisitor(event.code, event.day, event.visitor));
    return true;
  });
  // Settle them all first: awaiting one by one leaves the others' rejections unhandled.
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

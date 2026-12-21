import { Logger } from '@aws-lambda-powertools/logger';
import { describe, expect, it, vi } from 'vitest';
import type { DayCount } from '../../src/core/clicks.js';
import { recordClicks } from '../../src/core/record-clicks.js';
import type { LinkStore } from '../../src/core/store.js';

const logger = new Logger({ logLevel: 'SILENT' });
const click = (code: string, visitor: string, day = '2026-12-01') => JSON.stringify({ v: 1, code, day, at: `${day}T10:00:00Z`, visitor });

function fakeStore(opts: { seen?: string[]; failMarkFor?: string; failCountFor?: string } = {}) {
  const seen = new Set(opts.seen ?? []);
  const counts: DayCount[] = [];
  const store = {
    markVisitor: vi.fn(async (code: string, day: string, visitor: string) => {
      if (visitor === opts.failMarkFor) throw new Error('throttled');
      const key = `${code}|${day}|${visitor}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
    addClicks: vi.fn(async (c: DayCount) => {
      if (c.code === opts.failCountFor) throw new Error('throttled');
      counts.push({ code: c.code, day: c.day, clicks: c.clicks, uniques: c.uniques });
    }),
  };
  return { store: store as unknown as LinkStore, counts, mocks: store };
}

describe('recordClicks', () => {
  it('aggregates a batch into one update per link and day, counting each visitor once', async () => {
    const { store, counts, mocks } = fakeStore({ seen: ['Ab3dE5g|2026-12-01|old'] });
    const failed = await recordClicks(store, [
      { messageId: '1', body: click('Ab3dE5g', 'v1') },
      { messageId: '2', body: click('Ab3dE5g', 'v1') },
      { messageId: '3', body: click('Ab3dE5g', 'v2') },
      { messageId: '4', body: click('Ab3dE5g', 'old') },
      { messageId: '5', body: click('Zz9yX8w', 'v1') },
      { messageId: '6', body: click('Ab3dE5g', 'v1', '2026-12-02') },
    ], logger);
    expect(failed).toEqual([]);
    expect(counts).toEqual(expect.arrayContaining([
      { code: 'Ab3dE5g', day: '2026-12-01', clicks: 4, uniques: 2 },
      { code: 'Zz9yX8w', day: '2026-12-01', clicks: 1, uniques: 1 },
      { code: 'Ab3dE5g', day: '2026-12-02', clicks: 1, uniques: 1 },
    ]));
    expect(mocks.addClicks).toHaveBeenCalledTimes(3);
    expect(mocks.markVisitor).toHaveBeenCalledTimes(5); // v1 twice on the same day is checked once
  });

  it('returns malformed messages as failures so they reach the DLQ', async () => {
    const { store, counts } = fakeStore();
    const failed = await recordClicks(store, [
      { messageId: 'good', body: click('Ab3dE5g', 'v1') },
      { messageId: 'bad', body: '{"v":1}' },
    ], logger);
    expect(failed).toEqual(['bad']);
    expect(counts).toHaveLength(1);
  });

  it('retries only the messages of a group whose update failed', async () => {
    const { store, counts } = fakeStore({ failCountFor: 'Zz9yX8w' });
    const failed = await recordClicks(store, [
      { messageId: 'a1', body: click('Ab3dE5g', 'v1') },
      { messageId: 'z1', body: click('Zz9yX8w', 'v1') },
      { messageId: 'z2', body: click('Zz9yX8w', 'v2') },
    ], logger);
    expect(failed.sort()).toEqual(['z1', 'z2']);
    expect(counts).toEqual([{ code: 'Ab3dE5g', day: '2026-12-01', clicks: 1, uniques: 1 }]);
  });

  it('retries a message whose visitor mark failed, without an unhandled rejection', async () => {
    const { store, counts } = fakeStore({ failMarkFor: 'v2' });
    const failed = await recordClicks(store, [
      { messageId: '1', body: click('Ab3dE5g', 'v2') },
      { messageId: '2', body: click('Ab3dE5g', 'v1') },
      { messageId: '3', body: click('Ab3dE5g', 'v2') },
    ], logger);
    expect(failed.sort()).toEqual(['1', '3']);
    expect(counts).toEqual([{ code: 'Ab3dE5g', day: '2026-12-01', clicks: 1, uniques: 1 }]);
  });
});

import { describe, expect, it } from 'vitest';
import { parseClick, visitorId } from '../../src/core/clicks.js';
import { CODE_LENGTH, isCode, newCode } from '../../src/core/codes.js';
import { isDay, previousUtcDay, utcDay } from '../../src/core/days.js';
import { HttpError } from '../../src/core/errors.js';
import { parseTargetUrl, parseTtlDays } from '../../src/core/target-url.js';

describe('short codes', () => {
  it('are 7 base62 characters and do not repeat in practice', () => {
    const codes = new Set(Array.from({ length: 5000 }, newCode));
    expect(codes.size).toBe(5000);
    for (const c of codes) expect(isCode(c)).toBe(true);
    expect(newCode()).toHaveLength(CODE_LENGTH);
  });

  it('rejects anything else before it reaches the database', () => {
    for (const bad of [undefined, '', 'abc', 'abcdefgh', 'abc-def', '../etc', 'favicon.ico']) expect(isCode(bad)).toBe(false);
  });
});

describe('target URLs', () => {
  it('accepts absolute http(s) URLs and normalises them', () => {
    expect(parseTargetUrl(' https://Example.com/a b ')).toBe('https://example.com/a%20b');
    expect(parseTargetUrl('http://example.com')).toBe('http://example.com/');
  });

  it.each([
    [undefined, 'url is required'],
    ['', 'url is required'],
    ['example.com', 'absolute http or https'],
    ['javascript:alert(1)', 'absolute http or https'],
    ['ftp://example.com/file', 'absolute http or https'],
    ['https://user:pass@example.com/', 'credentials'],
    [`https://example.com/${'a'.repeat(2048)}`, 'at most 2048'],
  ])('rejects %s', (input, message) => {
    expect(() => parseTargetUrl(input)).toThrow(message);
    try { parseTargetUrl(input); } catch (e) { expect((e as HttpError).status).toBe(400); }
  });

  it('validates ttlDays', () => {
    expect(parseTtlDays(undefined)).toBeUndefined();
    expect(parseTtlDays(30)).toBe(30);
    for (const bad of [0, -1, 1.5, '7', 3651]) expect(() => parseTtlDays(bad)).toThrow(HttpError);
  });
});

describe('days', () => {
  it('uses UTC calendar days', () => {
    const d = new Date('2026-03-01T00:30:00Z');
    expect(utcDay(d)).toBe('2026-03-01');
    expect(previousUtcDay(d)).toBe('2026-02-28');
  });

  it('accepts only real dates', () => {
    expect(isDay('2026-02-28')).toBe(true);
    for (const bad of ['2026-02-30', '2026-13-01', '26-01-01', 'today', undefined]) expect(isDay(bad)).toBe(false);
  });
});

describe('click events', () => {
  it('visitor ids are stable within a day, change across days and salts, and hide the IP', () => {
    const a = visitorId('salt', '198.51.100.7', 'curl/8', '2026-12-01');
    expect(a).toBe(visitorId('salt', '198.51.100.7', 'curl/8', '2026-12-01'));
    expect(a).not.toBe(visitorId('salt', '198.51.100.7', 'curl/8', '2026-12-02'));
    expect(a).not.toBe(visitorId('other', '198.51.100.7', 'curl/8', '2026-12-01'));
    expect(a).not.toContain('198.51');
    expect(a).toHaveLength(22);
  });

  it('parses valid events and rejects malformed ones', () => {
    const event = { v: 1, code: 'Ab3dE5g', day: '2026-12-01', at: '2026-12-01T10:00:00.000Z', visitor: 'x'.repeat(22) };
    expect(parseClick(JSON.stringify(event))).toEqual(event);
    for (const bad of ['not json', '{}', JSON.stringify({ ...event, v: 2 }), JSON.stringify({ ...event, code: 'bad' }), JSON.stringify({ ...event, day: '2026-02-30' })]) {
      expect(() => parseClick(bad)).toThrow();
    }
  });
});

import { createHmac } from 'node:crypto';
import { isCode } from './codes.js';
import { isDay } from './days.js';

/** What the front door puts on the queue for every redirect. It never contains the raw IP address. */
export interface ClickEvent {
  readonly v: 1;
  readonly code: string;
  readonly day: string;
  readonly at: string;
  readonly visitor: string;
}

export interface ClickPublisher {
  publish(event: ClickEvent): Promise<void>;
}

/**
 * A per-day pseudonymous visitor id: HMAC of day, IP and user agent with a secret salt. The salt
 * lives in Secrets Manager, so the id cannot be reversed or joined across days without it.
 */
export function visitorId(salt: string, ip: string, userAgent: string, day: string): string {
  return createHmac('sha256', salt).update(`${day}\n${ip}\n${userAgent}`).digest('base64url').slice(0, 22);
}

export function parseClick(body: string): ClickEvent {
  const value = JSON.parse(body) as Partial<ClickEvent>;
  if (value.v !== 1 || !isCode(value.code) || !isDay(value.day) || typeof value.at !== 'string'
      || typeof value.visitor !== 'string' || value.visitor.length === 0 || value.visitor.length > 64) {
    throw new Error('not a valid click event');
  }
  return { v: 1, code: value.code, day: value.day, at: value.at, visitor: value.visitor };
}

export interface DayCount {
  readonly code: string;
  readonly day: string;
  clicks: number;
  uniques: number;
}

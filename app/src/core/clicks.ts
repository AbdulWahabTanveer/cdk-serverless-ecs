import { createHmac } from 'node:crypto';
import { isCode } from './codes.js';
import { isDay } from './days.js';

/** One queue message per redirect. No raw IP address in it, ever. */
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

/** The day is part of the hash, so a visitor can't be followed from one day to the next without the salt. */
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

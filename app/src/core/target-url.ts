import { HttpError } from './errors.js';

export const MAX_URL_LENGTH = 2048;

/** Accepts absolute http(s) URLs only, without embedded credentials, and returns them normalised. */
export function parseTargetUrl(input: unknown): string {
  if (typeof input !== 'string' || input.trim() === '') throw new HttpError(400, 'url is required');
  const trimmed = input.trim();
  if (trimmed.length > MAX_URL_LENGTH) throw new HttpError(400, `url must be at most ${MAX_URL_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'url must be an absolute http or https URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new HttpError(400, 'url must be an absolute http or https URL');
  if (url.username || url.password) throw new HttpError(400, 'url must not contain credentials');
  return url.href;
}

/** ttlDays is optional; when given it must be a whole number of days between 1 and 3650. */
export function parseTtlDays(input: unknown): number | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > 3650) {
    throw new HttpError(400, 'ttlDays must be a whole number between 1 and 3650');
  }
  return input;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The UTC calendar day, as YYYY-MM-DD. Every counter and report is keyed by UTC day. */
export const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

export function previousUtcDay(date: Date): string {
  return utcDay(new Date(date.getTime() - 86_400_000));
}

export function isDay(value: string | undefined): value is string {
  if (!value || !DAY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && utcDay(parsed) === value;
}

export const epochSeconds = (date: Date): number => Math.floor(date.getTime() / 1000);

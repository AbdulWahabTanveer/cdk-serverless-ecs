import { isDay, previousUtcDay } from '../core/days.js';
import { instrument, logger, store } from './runtime.js';

// The schedule sends {} at 00:15 UTC. Invoke by hand with { "day": "YYYY-MM-DD" } to rebuild an older report.
const links = store();

export const handler = instrument(async (event: { day?: string }) => {
  const day = isDay(event?.day) ? event.day : previousUtcDay(new Date());
  const report = await links.buildDailyReport(day);
  logger.info('daily report built', { day, links: report.top.length });
  return { day, links: report.top.length };
});

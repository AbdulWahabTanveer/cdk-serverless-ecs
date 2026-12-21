import { isDay, previousUtcDay } from '../core/days.js';
import { instrument, logger, store } from './runtime.js';

// Invoked by EventBridge Scheduler at 00:15 UTC for the day that just ended. A manual re-run can pass
// { "day": "YYYY-MM-DD" } to rebuild an older report; the write is an overwrite, so re-runs are safe.
const links = store();

export const handler = instrument(async (event: { day?: string }) => {
  const day = isDay(event?.day) ? event.day : previousUtcDay(new Date());
  const report = await links.buildDailyReport(day);
  logger.info('daily report built', { day, links: report.top.length });
  return { day, links: report.top.length };
});

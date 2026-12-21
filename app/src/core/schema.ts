// Single-table layout (docs/adr/0002-single-table-design.md). The key names live in schema.json so the
// CDK app, the SAM template's tests and the local table setup all read the same values.
import schema from './schema.json' with { type: 'json' };

export const TABLE = schema.table;
export const IDEMPOTENCY_TABLE = schema.idempotencyTable;

export const keys = {
  /** The link itself, with its running totals. */
  link: (code: string) => ({ pk: `LINK#${code}`, sk: 'LINK' }),
  /** Clicks for one link on one UTC day. Also the only item type in the byDay index (sparse). */
  day: (code: string, day: string) => ({ pk: `LINK#${code}`, sk: `DAY#${day}` }),
  /** Marks that a visitor was already counted for a link today; expires after two days. */
  visitor: (code: string, day: string, visitor: string) => ({ pk: `VISIT#${code}#${day}`, sk: visitor }),
  /** The frozen top-links report for one day, written by the scheduled job. */
  report: (day: string) => ({ pk: `REPORT#${day}`, sk: 'TOP' }),
  /** Partition key of the byDay index. */
  dayIndex: (day: string) => `DAY#${day}`,
};

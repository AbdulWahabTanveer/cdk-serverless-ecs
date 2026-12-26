// Key names are in schema.json because the CDK stack, the local table script and the SAM test read them too.
import schema from './schema.json' with { type: 'json' };

export const TABLE = schema.table;
export const IDEMPOTENCY_TABLE = schema.idempotencyTable;

export const keys = {
  link: (code: string) => ({ pk: `LINK#${code}`, sk: 'LINK' }),
  // The only item type in the byDay index.
  day: (code: string, day: string) => ({ pk: `LINK#${code}`, sk: `DAY#${day}` }),
  // Own partition, so the stats query never pages through marks.
  visitor: (code: string, day: string, visitor: string) => ({ pk: `VISIT#${code}#${day}`, sk: visitor }),
  report: (day: string) => ({ pk: `REPORT#${day}`, sk: 'TOP' }),
  dayIndex: (day: string) => `DAY#${day}`,
};

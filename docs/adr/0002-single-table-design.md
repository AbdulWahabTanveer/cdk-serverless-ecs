# 2. One DynamoDB table for links, counters, visitor marks and reports

**Status:** accepted

## Context

The service has a handful of fixed access patterns and no ad-hoc queries:

| # | Access pattern | Who |
|---|---|---|
| 1 | Create a link only if the code is unused | create |
| 2 | Get a link by code | redirect (hot path) |
| 3 | Get a link and its last 30 days of counters | stats |
| 4 | Count a visitor once per link and day | click consumer |
| 5 | Add a batch of clicks to a day counter and the link's totals | click consumer |
| 6 | Top N links of a day by clicks | daily report |
| 7 | Get a day's report | report route |

## Decision

One table (`pk`, `sk`), on-demand capacity, PITR, TTL on `ttl`, encrypted with the stage's KMS key, plus one sparse GSI. Key names live in `app/src/core/schema.json`, read by the CDK stack, the local table script and the SAM drift test.

| Pattern | Operation |
|---|---|
| 1 | `PutItem pk=LINK#code sk=LINK` with `attribute_not_exists(pk)`; on collision, retry with a new code (3 attempts) |
| 2 | `GetItem pk=LINK#code sk=LINK` |
| 3 | `Query pk=LINK#code`, descending, `Limit 31`: `DAY#...` sorts before `LINK`, so the link comes first, then the newest days |
| 4 | `PutItem pk=VISIT#code#day sk=<visitor>` with `attribute_not_exists`; TTL two days |
| 5 | `UpdateItem ADD clicks, uniques` on `DAY#day` (sets `gsi1pk`) and on `LINK` (with `attribute_exists`, so late clicks never recreate a deleted link) |
| 6 | `Query byDay gsi1pk=DAY#day`, descending by `clicks`, `Limit 10` |
| 7 | `GetItem pk=REPORT#day sk=TOP` |

Visitor marks get their own partition key, not `LINK#code`, so pattern 3 never pages through thousands of marks.

The click consumer aggregates a batch before writing: 50 clicks on one link become one update per item, not 50. Codes are never reused after a link expires, so an old short link never starts pointing somewhere new.

## Consequences

- **Counters are at-least-once.** SQS can deliver a message twice, and a batch that fails after its visitor marks were written is retried and counts those clicks again (but not their visitors). For analytics counters that is acceptable. Exact counts would need a per-click idempotency record, one more write per click; Powertools idempotency would do it.
- **The byDay index has a hot partition by design:** every counter update of a day lands on `DAY#<day>`. On-demand GSI partitions take about 1,000 writes per second each. Batching keeps this service far below that, but the index's back-pressure can throttle writes to the base table, so it is the first thing to change at higher volume: shard the key (`DAY#<day>#<n>`, n from a hash of the code), query the shards in parallel and merge the top N. The GSI also costs one extra write per counter update.
- **TTL deletion is not immediate** (it can take a day or more), so expiry is enforced on read (`410 Gone`) and TTL is only garbage collection.
- The idempotency table is separate because Powertools expects its own key layout and its records are disposable; it is not retained when its stack is deleted.
- Single-table means items are less self-describing in the console. The key prefixes and this ADR are the documentation.

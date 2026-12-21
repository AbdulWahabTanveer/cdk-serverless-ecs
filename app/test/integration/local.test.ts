// Runs against `docker compose up`: the real container image, DynamoDB Local and ElasticMQ. It drives
// the HTTP API like a client would, then runs the click consumer and the daily report job (the same
// code the Lambda functions run) against the local queue and table, and reads the results back.
//   make local-test
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteMessageBatchCommand, PurgeQueueCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { beforeAll, describe, expect, it } from 'vitest';
import { utcDay } from '../../src/core/days.js';
import { recordClicks } from '../../src/core/record-clicks.js';
import { LinkStore } from '../../src/core/store.js';
import { createLocalTables, LOCAL_TABLES } from '../../scripts/local-tables.js';

const api = `http://127.0.0.1:${process.env.API_PORT ?? 18080}`;
const ddbEndpoint = `http://127.0.0.1:${process.env.DDB_PORT ?? 18000}`;
const sqsEndpoint = `http://127.0.0.1:${process.env.SQS_PORT ?? 19324}`;
const queueUrl = `${sqsEndpoint}/000000000000/links-local-clicks`;
const local = { region: 'us-east-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } };

const sqs = new SQSClient({ ...local, endpoint: sqsEndpoint });
const store = new LinkStore(DynamoDBDocumentClient.from(new DynamoDBClient({ ...local, endpoint: ddbEndpoint })), LOCAL_TABLES.links);
const logger = new Logger({ logLevel: 'SILENT' });

const create = (body: unknown, key?: string) => fetch(`${api}/links`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
  body: JSON.stringify(body),
});

async function drainQueue() {
  const all = [];
  for (let i = 0; i < 5; i++) {
    const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }));
    if (!Messages.length) break;
    all.push(...Messages);
    await sqs.send(new DeleteMessageBatchCommand({ QueueUrl: queueUrl, Entries: Messages.map((m, n) => ({ Id: String(n), ReceiptHandle: m.ReceiptHandle! })) }));
  }
  return all;
}

beforeAll(async () => {
  await createLocalTables(ddbEndpoint);
  await sqs.send(new PurgeQueueCommand({ QueueUrl: queueUrl }));
  for (let i = 0; i < 30; i++) {
    if (await fetch(`${api}/healthz`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`API not healthy at ${api}; is docker compose up?`);
}, 60_000);

describe('local stack: container + DynamoDB Local + ElasticMQ', () => {
  let code: string;
  const key = `it-${Date.now()}`;

  it('creates a link', async () => {
    const res = await create({ url: 'https://example.com/docs', ttlDays: 30 }, key);
    expect(res.status).toBe(201);
    const body = await res.json() as { code: string; shortUrl: string; expiresAt: string };
    code = body.code;
    expect(body.shortUrl).toBe(`http://127.0.0.1:${process.env.API_PORT ?? 18080}/${code}`);
    expect(body.expiresAt).toBeDefined();
  });

  it('replays the same link for a retried Idempotency-Key, and refuses the key with a different body', async () => {
    const again = await create({ url: 'https://example.com/docs', ttlDays: 30 }, key);
    expect(again.status).toBe(201);
    expect((await again.json() as { code: string }).code).toBe(code);
    expect((await create({ url: 'https://example.com/other', ttlDays: 30 }, key)).status).toBe(422);
  });

  it('redirects, and queues one click per redirect', async () => {
    for (const ua of ['browser-a', 'browser-a', 'browser-b']) {
      const res = await fetch(`${api}/${code}`, { redirect: 'manual', headers: { 'user-agent': ua } });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://example.com/docs');
    }
    expect((await fetch(`${api}/ZZZZZZZ`, { redirect: 'manual' })).status).toBe(404);
  });

  it('the click consumer counts clicks and unique visitors', async () => {
    const messages = await drainQueue();
    expect(messages).toHaveLength(3);
    const failed = await recordClicks(store, messages.map((m) => ({ messageId: m.MessageId!, body: m.Body! })), logger);
    expect(failed).toEqual([]);

    const stats = await fetch(`${api}/links/${code}/stats`).then((r) => r.json()) as { clicks: number; uniques: number; days: { day: string; clicks: number }[] };
    expect(stats).toMatchObject({ clicks: 3, uniques: 2 });
    expect(stats.days).toEqual([{ day: utcDay(new Date()), clicks: 3, uniques: 2 }]);
  });

  it('the daily report job ranks links from the byDay index and the API serves it', async () => {
    const day = utcDay(new Date());
    expect((await fetch(`${api}/reports/1999-01-01`)).status).toBe(404);
    await store.buildDailyReport(day);
    const report = await fetch(`${api}/reports/${day}`).then((r) => r.json()) as { top: { code: string; clicks: number }[] };
    expect(report.top[0]).toMatchObject({ code, clicks: 3 });
  });

  it('validates input the same way the Lambda handlers do', async () => {
    expect((await create({ url: 'ftp://example.com' })).status).toBe(400);
    expect((await fetch(`${api}/reports/not-a-day`)).status).toBe(400);
  });
});

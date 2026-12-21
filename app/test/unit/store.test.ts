import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { LinkStore } from '../../src/core/store.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

const ddb = mockClient(DynamoDBDocumentClient);
const now = new Date('2026-12-01T12:00:00.000Z');
const store = new LinkStore(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'links', () => now);
const conditionFailed = () => new ConditionalCheckFailedException({ message: 'exists', $metadata: {} });

beforeEach(() => ddb.reset());

describe('LinkStore', () => {
  it('creates a link with a conditional write and a TTL when it expires', async () => {
    ddb.on(PutCommand).resolves({});
    const link = await store.create('https://example.com/', 7);
    expect(link).toMatchObject({ url: 'https://example.com/', clicks: 0, expiresAt: '2026-12-08T12:00:00.000Z' });
    const put = ddb.commandCalls(PutCommand)[0]!.args[0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(put.Item).toMatchObject({ pk: `LINK#${link.code}`, sk: 'LINK', ttl: Math.floor(Date.parse('2026-12-08T12:00:00Z') / 1000) });
  });

  it('retries with a new code on a collision and gives up after three attempts', async () => {
    ddb.on(PutCommand).rejectsOnce(conditionFailed()).resolves({});
    await store.create('https://example.com/');
    const codes = ddb.commandCalls(PutCommand).map((c) => c.args[0].input.Item!.code);
    expect(codes).toHaveLength(2);
    expect(codes[0]).not.toBe(codes[1]);

    ddb.reset();
    ddb.on(PutCommand).rejects(conditionFailed());
    await expect(store.create('https://example.com/')).rejects.toBeInstanceOf(ConditionalCheckFailedException);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(3);
  });

  it('has no TTL for links that never expire', async () => {
    ddb.on(PutCommand).resolves({});
    await store.create('https://example.com/');
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).not.toHaveProperty('ttl');
  });

  it('reads a link and knows when it has expired', async () => {
    ddb.on(GetCommand).resolves({ Item: { code: 'Ab3dE5g', url: 'https://example.com/', createdAt: 'x', expiresAt: '2026-12-01T11:59:59.000Z', clicks: 3 } });
    const link = await store.get('Ab3dE5g');
    expect(link).toMatchObject({ code: 'Ab3dE5g', clicks: 3, uniques: 0 });
    expect(store.isExpired(link!)).toBe(true);
    expect(ddb.commandCalls(GetCommand)[0]!.args[0].input.Key).toEqual({ pk: 'LINK#Ab3dE5g', sk: 'LINK' });
  });

  it('gets the link and its recent days in one query', async () => {
    ddb.on(QueryCommand).resolves({ Items: [
      { pk: 'LINK#Ab3dE5g', sk: 'LINK', code: 'Ab3dE5g', url: 'https://example.com/', createdAt: 'x', clicks: 5, uniques: 2 },
      { pk: 'LINK#Ab3dE5g', sk: 'DAY#2026-12-01', clicks: 3, uniques: 1 },
      { pk: 'LINK#Ab3dE5g', sk: 'DAY#2026-11-30', clicks: 2, uniques: 1 },
    ] });
    const stats = await store.stats('Ab3dE5g');
    expect(stats!.link.clicks).toBe(5);
    expect(stats!.days).toEqual([{ day: '2026-12-01', clicks: 3, uniques: 1 }, { day: '2026-11-30', clicks: 2, uniques: 1 }]);
    const q = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(q).toMatchObject({ ScanIndexForward: false, Limit: 31, ExpressionAttributeValues: { ':pk': 'LINK#Ab3dE5g' } });
    expect(q.IndexName).toBeUndefined();
  });

  it('marks a visitor once per link and day', async () => {
    ddb.on(PutCommand).resolvesOnce({}).rejects(conditionFailed());
    expect(await store.markVisitor('Ab3dE5g', '2026-12-01', 'v1')).toBe(true);
    expect(await store.markVisitor('Ab3dE5g', '2026-12-01', 'v1')).toBe(false);
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({ pk: 'VISIT#Ab3dE5g#2026-12-01', sk: 'v1' });
  });

  it('adds clicks to the day item (which feeds the byDay index) and to the link totals', async () => {
    ddb.on(UpdateCommand).resolves({});
    await store.addClicks({ code: 'Ab3dE5g', day: '2026-12-01', clicks: 4, uniques: 2 });
    const [day, link] = ddb.commandCalls(UpdateCommand).map((c) => c.args[0].input);
    expect(day!.Key).toEqual({ pk: 'LINK#Ab3dE5g', sk: 'DAY#2026-12-01' });
    expect(day!.ExpressionAttributeValues).toMatchObject({ ':c': 4, ':u': 2, ':g': 'DAY#2026-12-01' });
    expect(link!.Key).toEqual({ pk: 'LINK#Ab3dE5g', sk: 'LINK' });
    expect(link!.ConditionExpression).toBe('attribute_exists(pk)');
  });

  it('does not recreate a deleted link when its late clicks arrive', async () => {
    ddb.on(UpdateCommand).resolvesOnce({}).rejects(conditionFailed());
    await expect(store.addClicks({ code: 'Ab3dE5g', day: '2026-12-01', clicks: 1, uniques: 1 })).resolves.toBeUndefined();
  });

  it('builds the daily report from the byDay index and stores it', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ code: 'Ab3dE5g', clicks: 9, uniques: 4 }, { code: 'Zz9yX8w', clicks: 2, uniques: 2 }] });
    ddb.on(PutCommand).resolves({});
    const report = await store.buildDailyReport('2026-11-30');
    expect(report.top.map((t) => t.code)).toEqual(['Ab3dE5g', 'Zz9yX8w']);
    expect(ddb.commandCalls(QueryCommand)[0]!.args[0].input).toMatchObject({ IndexName: 'byDay', ScanIndexForward: false, Limit: 10 });
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({ pk: 'REPORT#2026-11-30', sk: 'TOP', generatedAt: now.toISOString() });
  });
});

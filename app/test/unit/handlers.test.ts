// The Lambda handlers end to end inside the process: API Gateway event in, response out, with every
// AWS call answered by aws-sdk-client-mock. Handlers read their configuration at import time, so
// the environment is set first and each handler is imported fresh.
import { DynamoDBClient, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context, SQSEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const doc = mockClient(DynamoDBDocumentClient);
const raw = mockClient(DynamoDBClient);
const sqs = mockClient(SQSClient);
const secrets = mockClient(SecretsManagerClient);

process.env.TABLE_NAME = 'links';
process.env.IDEMPOTENCY_TABLE_NAME = 'links-idempotency';
process.env.CLICK_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/111111111111/clicks';
process.env.IP_SALT_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:links/ip-salt-AbCdEf';

const context = {
  functionName: 'links-dev-create', awsRequestId: 'req-1', invokedFunctionArn: 'arn:aws:lambda:us-east-1:111111111111:function:links-dev-create',
  getRemainingTimeInMillis: () => 5000,
} as unknown as Context;

function httpEvent(overrides: Partial<APIGatewayProxyEventV2> & { method?: string } = {}): APIGatewayProxyEventV2 {
  const { method = 'GET', ...rest } = overrides;
  return {
    version: '2.0', routeKey: '$default', rawPath: '/', rawQueryString: '', headers: {}, isBase64Encoded: false,
    requestContext: {
      accountId: '111111111111', apiId: 'api', domainName: 'abc123.execute-api.us-east-1.amazonaws.com', domainPrefix: 'abc123',
      http: { method, path: '/', protocol: 'HTTP/1.1', sourceIp: '198.51.100.7', userAgent: 'vitest' },
      requestId: 'r', routeKey: '$default', stage: '$default', time: '', timeEpoch: 0,
    },
    ...rest,
  } as APIGatewayProxyEventV2;
}

type HttpHandler = (e: APIGatewayProxyEventV2, c: Context) => Promise<APIGatewayProxyStructuredResultV2>;
const modules = {
  'create-link': () => import('../../src/lambda/create-link.js'),
  redirect: () => import('../../src/lambda/redirect.js'),
  'get-stats': () => import('../../src/lambda/get-stats.js'),
  'get-report': () => import('../../src/lambda/get-report.js'),
  'record-clicks': () => import('../../src/lambda/record-clicks.js'),
  'daily-report': () => import('../../src/lambda/daily-report.js'),
};
const load = async <T>(name: keyof typeof modules): Promise<T> => (await modules[name]()).handler as unknown as T;

beforeEach(() => {
  vi.resetModules();
  [doc, raw, sqs, secrets].forEach((m) => m.reset());
});

describe('create-link', () => {
  it('creates a link and returns 201 with the short URL on the API domain', async () => {
    doc.on(PutCommand).resolves({});
    const handler = await load<HttpHandler>('create-link');
    const res = await handler(httpEvent({ method: 'POST', body: JSON.stringify({ url: 'https://example.com/docs' }) }), context);
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body!);
    expect(body.shortUrl).toBe(`https://abc123.execute-api.us-east-1.amazonaws.com/${body.code}`);
    expect(doc.commandCalls(PutCommand)[0]!.args[0].input.TableName).toBe('links');
    expect(raw.commandCalls(PutItemCommand)).toHaveLength(0); // no Idempotency-Key, no idempotency record
  });

  it('records an idempotency record when the client sends an Idempotency-Key', async () => {
    doc.on(PutCommand).resolves({});
    raw.on(PutItemCommand).resolves({});
    raw.on(UpdateItemCommand).resolves({});
    const handler = await load<HttpHandler>('create-link');
    const res = await handler(httpEvent({
      method: 'POST', headers: { 'idempotency-key': 'order-42-retry-safe' }, body: JSON.stringify({ url: 'https://example.com/' }),
    }), context);
    expect(res.statusCode).toBe(201);
    const put = raw.commandCalls(PutItemCommand)[0]!.args[0].input;
    expect(put.TableName).toBe('links-idempotency');
    expect(put.Item!.id!.S).toMatch(/^links\.create#/);
    expect(put.Item!.status!.S).toBe('INPROGRESS');
    expect(raw.commandCalls(UpdateItemCommand)[0]!.args[0].input.ExpressionAttributeValues![':status']!.S).toBe('COMPLETED');
  });

  it('accepts base64 bodies and rejects bad input with 400 without writing anything', async () => {
    const handler = await load<HttpHandler>('create-link');
    const ok = Buffer.from(JSON.stringify({ url: 'notaurl' })).toString('base64');
    const res = await handler(httpEvent({ method: 'POST', body: ok, isBase64Encoded: true }), context);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body!).message).toMatch(/absolute http/);
    expect((await handler(httpEvent({ method: 'POST', body: '[1]' }), context)).statusCode).toBe(400);
    expect((await handler(httpEvent({ method: 'POST', headers: { 'idempotency-key': 'short' }, body: '{"url":"https://example.com"}' }), context)).statusCode).toBe(400);
    expect(doc.calls()).toHaveLength(0);
  });

  it('returns 500 without details when DynamoDB fails', async () => {
    doc.on(PutCommand).rejects(new Error('ProvisionedThroughputExceededException'));
    const handler = await load<HttpHandler>('create-link');
    const res = await handler(httpEvent({ method: 'POST', body: '{"url":"https://example.com"}' }), context);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('Provisioned');
  });
});

describe('redirect', () => {
  const link = { code: 'Ab3dE5g', url: 'https://example.com/target', createdAt: '2026-01-01T00:00:00Z', clicks: 0 };

  it('redirects with 302 and queues a click without the raw IP', async () => {
    doc.on(GetCommand).resolves({ Item: link });
    sqs.on(SendMessageCommand).resolves({});
    secrets.on(GetSecretValueCommand).resolves({ SecretString: 'test-salt' });
    const handler = await load<HttpHandler>('redirect');
    const res = await handler(httpEvent({ pathParameters: { code: 'Ab3dE5g' } }), context);
    expect(res.statusCode).toBe(302);
    expect(res.headers).toMatchObject({ location: 'https://example.com/target', 'cache-control': 'private, max-age=0' });
    const msg = sqs.commandCalls(SendMessageCommand)[0]!.args[0].input;
    expect(msg.QueueUrl).toBe(process.env.CLICK_QUEUE_URL);
    expect(JSON.parse(msg.MessageBody!)).toMatchObject({ v: 1, code: 'Ab3dE5g' });
    expect(msg.MessageBody).not.toContain('198.51.100.7');
  });

  it('caches the salt across invocations', async () => {
    doc.on(GetCommand).resolves({ Item: link });
    sqs.on(SendMessageCommand).resolves({});
    secrets.on(GetSecretValueCommand).resolves({ SecretString: 'test-salt' });
    const handler = await load<HttpHandler>('redirect');
    for (let i = 0; i < 3; i++) await handler(httpEvent({ pathParameters: { code: 'Ab3dE5g' } }), context);
    expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(1);
  });

  it('still redirects when the click cannot be queued', async () => {
    doc.on(GetCommand).resolves({ Item: link });
    secrets.on(GetSecretValueCommand).resolves({ SecretString: 'test-salt' });
    sqs.on(SendMessageCommand).rejects(new Error('queue unavailable'));
    const handler = await load<HttpHandler>('redirect');
    expect((await handler(httpEvent({ pathParameters: { code: 'Ab3dE5g' } }), context)).statusCode).toBe(302);
  });

  it('returns 404 for unknown or malformed codes and 410 for expired links', async () => {
    doc.on(GetCommand).resolvesOnce({}).resolves({ Item: { ...link, expiresAt: '2020-01-01T00:00:00Z' } });
    const handler = await load<HttpHandler>('redirect');
    expect((await handler(httpEvent({ pathParameters: { code: 'Zz9yX8w' } }), context)).statusCode).toBe(404);
    expect((await handler(httpEvent({ pathParameters: { code: 'favicon.ico' } }), context)).statusCode).toBe(404);
    expect((await handler(httpEvent({ pathParameters: { code: 'Ab3dE5g' } }), context)).statusCode).toBe(410);
    expect(doc.commandCalls(GetCommand)).toHaveLength(2); // the malformed code never reached DynamoDB
    expect(sqs.calls()).toHaveLength(0);
  });
});

describe('get-stats and get-report', () => {
  it('returns stats for a link', async () => {
    doc.on(QueryCommand).resolves({ Items: [
      { sk: 'LINK', code: 'Ab3dE5g', url: 'https://example.com/', createdAt: 'x', clicks: 2, uniques: 1 },
      { sk: 'DAY#2026-12-01', clicks: 2, uniques: 1 },
    ] });
    const handler = await load<HttpHandler>('get-stats');
    const res = await handler(httpEvent({ pathParameters: { code: 'Ab3dE5g' } }), context);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body!)).toMatchObject({ code: 'Ab3dE5g', clicks: 2, days: [{ day: '2026-12-01', clicks: 2 }] });
  });

  it('validates the day and returns 404 before the report exists', async () => {
    doc.on(GetCommand).resolves({});
    const handler = await load<HttpHandler>('get-report');
    expect((await handler(httpEvent({ pathParameters: { day: 'yesterday' } }), context)).statusCode).toBe(400);
    expect((await handler(httpEvent({ pathParameters: { day: '2026-12-01' } }), context)).statusCode).toBe(404);
  });
});

describe('record-clicks', () => {
  it('reports only the failed messages back to SQS', async () => {
    doc.on(PutCommand).resolves({});
    doc.on(UpdateCommand).resolves({});
    const handler = await load<(e: SQSEvent, c: Context) => Promise<{ batchItemFailures: { itemIdentifier: string }[] }>>('record-clicks');
    const body = JSON.stringify({ v: 1, code: 'Ab3dE5g', day: '2026-12-01', at: '2026-12-01T10:00:00Z', visitor: 'v1' });
    const res = await handler({ Records: [{ messageId: 'm1', body }, { messageId: 'm2', body: 'garbage' }] } as SQSEvent, context);
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: 'm2' }]);
    expect(doc.commandCalls(UpdateCommand)).toHaveLength(2);
  });
});

describe('daily-report', () => {
  it('builds yesterday\'s report by default and a given day on request', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-02T00:15:00Z'), toFake: ['Date'] });
    doc.on(QueryCommand).resolves({ Items: [{ code: 'Ab3dE5g', clicks: 3, uniques: 2 }] });
    doc.on(PutCommand).resolves({});
    const handler = await load<(e: { day?: string }, c: Context) => Promise<{ day: string; links: number }>>('daily-report');
    expect(await handler({}, context)).toEqual({ day: '2026-12-01', links: 1 });
    expect(await handler({ day: '2026-11-15' }, context)).toEqual({ day: '2026-11-15', links: 1 });
    vi.useRealTimers();
  });
});

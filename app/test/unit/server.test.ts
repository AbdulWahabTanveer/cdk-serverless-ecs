// The container's HTTP layer on a real socket: routing, JWT checks, body limits, client IP handling
// behind the ALB and graceful drain. DynamoDB and SQS are mocked.
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBPersistenceLayer } from '@aws-lambda-powertools/idempotency/dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LinksApi } from '../../src/core/api.js';
import { visitorId } from '../../src/core/clicks.js';
import { SqsClickPublisher } from '../../src/core/sqs-publisher.js';
import { LinkStore } from '../../src/core/store.js';
import { createApp, type App } from '../../src/server/app.js';
import { jwtAuthorizer } from '../../src/server/auth.js';

const doc = mockClient(DynamoDBDocumentClient);
const sqs = mockClient(SQSClient);
const issuer = 'https://issuer.example.test/';
const audience = 'links-api';
const logger = new Logger({ logLevel: 'SILENT' });

let app: App;
let base: string;
let sign: (claims?: { iss?: string; aud?: string; exp?: string }) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  sign = (c = {}) => new SignJWT({ scope: 'links' }).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(c.iss ?? issuer).setAudience(c.aud ?? audience).setIssuedAt().setExpirationTime(c.exp ?? '5m').sign(privateKey);

  const dynamodb = new DynamoDBClient({});
  const api = new LinksApi({
    store: new LinkStore(DynamoDBDocumentClient.from(dynamodb), 'links'),
    logger,
    idempotency: new DynamoDBPersistenceLayer({ tableName: 'links-idempotency', awsSdkV3Client: dynamodb }),
    clicks: new SqsClickPublisher(new SQSClient({}), 'http://queue'),
    salt: async () => 'salt',
  });
  const authorize = jwtAuthorizer({ issuer, audience: [audience], jwksUrl: 'unused' }, createLocalJWKSet({ keys: [jwk] }));
  app = createApp({ api, authorize, logger });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(() => app.drain());
beforeEach(() => { doc.reset(); sqs.reset(); });

const post = async (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/links`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('container HTTP server', () => {
  it('answers the health check without touching DynamoDB', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(doc.calls()).toHaveLength(0);
  });

  it('requires a valid JWT for writes and stats', async () => {
    expect((await post({ url: 'https://example.com' })).status).toBe(401);
    expect((await post({ url: 'https://example.com' }, { authorization: 'Bearer not-a-jwt' })).status).toBe(401);
    expect((await post({ url: 'https://example.com' }, { authorization: `Bearer ${await sign({ aud: 'someone-else' })}` })).status).toBe(401);
    expect((await post({ url: 'https://example.com' }, { authorization: `Bearer ${await sign({ iss: 'https://evil.example/' })}` })).status).toBe(401);
    expect((await fetch(`${base}/links/Ab3dE5g/stats`)).status).toBe(401);
    expect((await fetch(`${base}/reports/2026-12-01`)).status).toBe(401);
    expect(doc.calls()).toHaveLength(0);
  });

  it('creates a link with a valid token and builds the short URL from the forwarded host and scheme', async () => {
    doc.on(PutCommand).resolves({});
    // fetch() will not let a caller set Host, so this one goes through node:http, the way the ALB connects.
    const token = await sign();
    const res = await new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const req = request(`${base}/links`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-proto': 'https', host: 'links.example.test', 'content-type': 'application/json' },
      }, (r) => {
        let data = '';
        r.on('data', (c) => (data += c));
        r.on('end', () => resolve({ status: r.statusCode!, headers: r.headers, body: data }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ url: 'https://example.com/a' }));
    });
    expect(res.status).toBe(201);
    const body = JSON.parse(res.body) as { code: string; shortUrl: string };
    expect(body.shortUrl).toBe(`https://links.example.test/${body.code}`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('rejects bodies over 8 KiB with 413', async () => {
    const res = await post({ url: `https://example.com/${'a'.repeat(9000)}` }, { authorization: `Bearer ${await sign()}` });
    expect(res.status).toBe(413);
  });

  it('redirects publicly and hashes the client IP the ALB saw, not one the client claimed', async () => {
    doc.on(GetCommand).resolves({ Item: { code: 'Ab3dE5g', url: 'https://example.com/t', createdAt: 'x' } });
    sqs.on(SendMessageCommand).resolves({});
    const res = await fetch(`${base}/Ab3dE5g`, { redirect: 'manual', headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.7', 'user-agent': 'ua' } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/t');
    const event = JSON.parse(sqs.commandCalls(SendMessageCommand)[0]!.args[0].input.MessageBody!);
    expect(event.visitor).toBe(visitorId('salt', '198.51.100.7', 'ua', event.day));
  });

  it('returns 404 for unknown routes and methods', async () => {
    expect((await fetch(`${base}/a/b/c/d`)).status).toBe(404);
    expect((await fetch(`${base}/Ab3dE5g`, { method: 'DELETE' })).status).toBe(404);
  });
});

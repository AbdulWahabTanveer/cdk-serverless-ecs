import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Logger } from '@aws-lambda-powertools/logger';
import type { ApiResult, LinksApi } from '../core/api.js';
import { HttpError } from '../core/errors.js';
import type { Authorize } from './auth.js';

const MAX_BODY_BYTES = 8 * 1024;

export interface ServerOptions {
  readonly api: LinksApi;
  readonly authorize: Authorize;
  readonly logger: Logger;
}

export interface App {
  readonly server: Server;
  drain(): Promise<void>;
}

export function createApp({ api, authorize, logger }: ServerOptions): App {
  let draining = false;
  const server = createServer(async (req, res) => {
    const started = process.hrtime.bigint();
    let result: ApiResult;
    try {
      result = await route(req);
    } catch (err) {
      result = err instanceof HttpError
        ? { status: err.status, body: { message: err.message } }
        : (logger.error('unhandled error', { error: err as Error }), { status: 500, body: { message: 'Internal error' } });
    }
    send(res, result);
    const name = routeName(req);
    // Health checks every few seconds would drown the access log.
    (name === '/healthz' && result.status === 200 ? logger.debug : logger.info).call(logger, 'request', {
      method: req.method, route: name, status: result.status,
      durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
    });
  });

  async function route(req: IncomingMessage): Promise<ApiResult> {
    const url = new URL(req.url ?? '/', 'http://local');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    // Doesn't touch DynamoDB on purpose. If it did, one DynamoDB blip would make the ALB drain every task at once.
    if (method === 'GET' && url.pathname === '/healthz') return { status: draining ? 503 : 200, body: { status: draining ? 'draining' : 'ok' } };

    if (method === 'POST' && url.pathname === '/links') {
      await authorize(req.headers.authorization);
      return api.create({ body: await readBody(req), idempotencyKey: header(req, 'idempotency-key'), baseUrl: baseUrl(req) });
    }
    if (method === 'GET' && parts.length === 3 && parts[0] === 'links' && parts[2] === 'stats') {
      await authorize(req.headers.authorization);
      return api.stats({ code: parts[1] });
    }
    if (method === 'GET' && parts.length === 2 && parts[0] === 'reports') {
      await authorize(req.headers.authorization);
      return api.report({ day: parts[1] });
    }
    if ((method === 'GET' || method === 'HEAD') && parts.length === 1) {
      return api.redirect({ code: parts[0], ip: clientIp(req), userAgent: header(req, 'user-agent') ?? '' });
    }
    return { status: 404, body: { message: 'Not found' } };
  }

  // Longer than the ALB's 60 s idle timeout. The other way round, the ALB reuses a socket Node has
  // just closed and the client gets a random 502.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  const drain = () => new Promise<void>((resolve) => {
    draining = true;
    server.close(() => resolve());
    server.closeIdleConnections();
  });
  return { server, drain };
}

function send(res: ServerResponse, result: ApiResult) {
  const body = result.body === undefined ? undefined : JSON.stringify(result.body);
  res.writeHead(result.status, {
    ...(body ? { 'content-type': 'application/json' } : {}),
    'x-content-type-options': 'nosniff',
    ...result.headers,
  });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

/** The last X-Forwarded-For entry is the one the ALB added. The earlier ones are whatever the client sent. */
export function clientIp(req: IncomingMessage): string {
  const forwarded = header(req, 'x-forwarded-for');
  const last = forwarded?.split(',').map((s) => s.trim()).filter(Boolean).pop();
  return last ?? req.socket.remoteAddress ?? '';
}

function baseUrl(req: IncomingMessage): string {
  const proto = header(req, 'x-forwarded-proto') === 'https' ? 'https' : 'http';
  return `${proto}://${header(req, 'host') ?? 'localhost'}`;
}

/** Templates instead of raw paths, so logs can be grouped by route. */
function routeName(req: IncomingMessage): string {
  const path = (req.url ?? '/').split('?')[0]!;
  if (path === '/healthz' || path === '/links') return path;
  if (/^\/links\/[^/]+\/stats$/.test(path)) return '/links/{code}/stats';
  if (/^\/reports\/[^/]+$/.test(path)) return '/reports/{day}';
  if (/^\/[^/]+$/.test(path)) return '/{code}';
  return 'other';
}

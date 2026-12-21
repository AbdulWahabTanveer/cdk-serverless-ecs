import {
  IdempotencyAlreadyInProgressError, IdempotencyConfig, IdempotencyValidationError, makeIdempotent,
} from '@aws-lambda-powertools/idempotency';
import type { BasePersistenceLayer } from '@aws-lambda-powertools/idempotency/persistence';
import type { Logger } from '@aws-lambda-powertools/logger';
import type { Context } from 'aws-lambda';
import { type ClickPublisher, visitorId } from './clicks.js';
import { isCode } from './codes.js';
import { isDay, utcDay } from './days.js';
import { HttpError } from './errors.js';
import type { Link, LinkStore } from './store.js';
import { parseTargetUrl, parseTtlDays } from './target-url.js';

/** What every operation returns. The Lambda and the container adapters only translate this shape. */
export interface ApiResult {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

export interface LinkView extends Link {
  readonly shortUrl: string;
}

interface CreateInput {
  readonly url: string;
  readonly ttlDays?: number;
  readonly idempotencyKey?: string;
  readonly baseUrl: string;
}

export interface LinksApiOptions {
  readonly store: LinkStore;
  readonly logger: Logger;
  /** Needed by create(): where idempotency records are kept. */
  readonly idempotency?: BasePersistenceLayer;
  /** Needed by redirect(). */
  readonly clicks?: ClickPublisher;
  readonly salt?: () => Promise<string>;
  /** Called with a metric name for events worth counting (the Lambda adapter forwards these to CloudWatch). */
  readonly count?: (metric: string) => void;
  readonly now?: () => Date;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * The service's operations, independent of how a request arrives. API Gateway + Lambda and the
 * Fargate container both call these, so the two deployments behave identically by construction.
 */
export class LinksApi {
  private readonly createIdempotent?: (input: CreateInput) => Promise<LinkView>;
  private readonly idempotencyConfig = new IdempotencyConfig({
    eventKeyJmesPath: 'idempotencyKey',
    // Reusing a key with a different body is a client bug: reject it instead of returning the old link.
    payloadValidationJmesPath: '[url, ttlDays]',
    expiresAfterSeconds: 24 * 3600,
  });

  constructor(private readonly opts: LinksApiOptions) {
    if (opts.idempotency) {
      this.createIdempotent = makeIdempotent((input: CreateInput) => this.createLink(input), {
        persistenceStore: opts.idempotency,
        config: this.idempotencyConfig,
        // A fixed prefix instead of the function name: a client that retries through the other front
        // door (Lambda or container) with the same key still gets the same link.
        keyPrefix: 'links.create',
      });
    }
  }

  /** Lets idempotency records of a timed-out invocation expire with the invocation, not after 24 hours. */
  registerLambdaContext(context: Context): void {
    this.idempotencyConfig.registerLambdaContext(context);
  }

  create(req: { body?: string; idempotencyKey?: string; baseUrl: string }): Promise<ApiResult> {
    return this.run(async () => {
      if (!this.createIdempotent) throw new Error('create() needs an idempotency persistence layer');
      const body = parseJsonObject(req.body);
      const input: CreateInput = {
        url: parseTargetUrl(body.url),
        ttlDays: parseTtlDays(body.ttlDays),
        baseUrl: req.baseUrl,
        ...(req.idempotencyKey !== undefined ? { idempotencyKey: checkIdempotencyKey(req.idempotencyKey) } : {}),
      };
      try {
        const link = input.idempotencyKey ? await this.createIdempotent(input) : await this.createLink(input);
        return { status: 201, body: link };
      } catch (err) {
        if (err instanceof IdempotencyValidationError) throw new HttpError(422, 'Idempotency-Key was already used with a different request body');
        if (err instanceof IdempotencyAlreadyInProgressError) throw new HttpError(409, 'A request with this Idempotency-Key is still in progress');
        throw err;
      }
    });
  }

  redirect(req: { code?: string; ip: string; userAgent: string }): Promise<ApiResult> {
    return this.run(async () => {
      if (!this.opts.clicks || !this.opts.salt) throw new Error('redirect() needs a click publisher and a salt');
      if (!isCode(req.code)) throw new HttpError(404, 'Not found');
      const link = await this.opts.store.get(req.code);
      if (!link) throw new HttpError(404, 'Not found');
      if (this.opts.store.isExpired(link)) throw new HttpError(410, 'This link has expired');
      await this.recordClick(link.code, req.ip, req.userAgent);
      // 302, not 301: browsers cache a 301 forever, and every click would stop reaching us.
      return { status: 302, headers: { location: link.url, 'cache-control': 'private, max-age=0' } };
    });
  }

  stats(req: { code?: string }): Promise<ApiResult> {
    return this.run(async () => {
      if (!isCode(req.code)) throw new HttpError(404, 'Not found');
      const result = await this.opts.store.stats(req.code);
      if (!result) throw new HttpError(404, 'Not found');
      return { status: 200, body: { ...result.link, days: result.days } };
    });
  }

  report(req: { day?: string }): Promise<ApiResult> {
    return this.run(async () => {
      if (!isDay(req.day)) throw new HttpError(400, 'day must be a date in YYYY-MM-DD form');
      const report = await this.opts.store.report(req.day);
      if (!report) throw new HttpError(404, 'No report for this day yet; reports are built shortly after midnight UTC');
      return { status: 200, body: report };
    });
  }

  private async createLink(input: CreateInput): Promise<LinkView> {
    const link = await this.opts.store.create(input.url, input.ttlDays);
    this.opts.logger.info('link created', { code: link.code });
    this.opts.count?.('LinkCreated');
    return { ...link, shortUrl: `${input.baseUrl.replace(/\/$/, '')}/${link.code}` };
  }

  // A lost click is better than a failed redirect: publishing errors are logged and counted, never returned.
  private async recordClick(code: string, ip: string, userAgent: string) {
    const now = (this.opts.now ?? (() => new Date()))();
    const day = utcDay(now);
    try {
      const salt = await this.opts.salt!();
      await this.opts.clicks!.publish({ v: 1, code, day, at: now.toISOString(), visitor: visitorId(salt, ip, userAgent, day) });
      this.opts.count?.('Redirect');
    } catch (err) {
      this.opts.logger.error('click not recorded', { code, error: err as Error });
      this.opts.count?.('ClickPublishFailed');
    }
  }

  private async run(op: () => Promise<ApiResult>): Promise<ApiResult> {
    try {
      return await op();
    } catch (err) {
      if (err instanceof HttpError) return { status: err.status, body: { message: err.message } };
      this.opts.logger.error('unhandled error', { error: err as Error });
      return { status: 500, body: { message: 'Internal error' } };
    }
  }
}

function parseJsonObject(body: string | undefined): Record<string, unknown> {
  if (!body) throw new HttpError(400, 'Request body must be a JSON object');
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'Request body must be a JSON object');
  return value as Record<string, unknown>;
}

function checkIdempotencyKey(value: string): string {
  if (!IDEMPOTENCY_KEY.test(value)) throw new HttpError(400, 'Idempotency-Key must be 8 to 128 characters of letters, digits, . _ : -');
  return value;
}

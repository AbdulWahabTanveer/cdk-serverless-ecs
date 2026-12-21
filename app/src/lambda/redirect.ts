import { SecretsProvider } from '@aws-lambda-powertools/parameters/secrets';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { LinksApi } from '../core/api.js';
import { SqsClickPublisher } from '../core/sqs-publisher.js';
import { toHttpResponse } from './http.js';
import { count, env, instrument, logger, store, tracer } from './runtime.js';

// GET /{code}  (public)
const secrets = new SecretsProvider({ awsSdkV3Client: tracer.captureAWSv3Client(new SecretsManagerClient({})) });
const saltArn = env('IP_SALT_SECRET_ARN');

const api = new LinksApi({
  store: store(),
  logger,
  count,
  clicks: new SqsClickPublisher(tracer.captureAWSv3Client(new SQSClient({})), env('CLICK_QUEUE_URL')),
  // Cached for five minutes per execution environment, so the hot path almost never calls Secrets Manager.
  salt: async () => String(await secrets.get(saltArn, { maxAge: 300 })),
});

export const handler = instrument(async (event: APIGatewayProxyEventV2) => toHttpResponse(await api.redirect({
  code: event.pathParameters?.code,
  ip: event.requestContext.http.sourceIp,
  userAgent: event.requestContext.http.userAgent ?? '',
})));

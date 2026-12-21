import { DynamoDBPersistenceLayer } from '@aws-lambda-powertools/idempotency/dynamodb';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { LinksApi } from '../core/api.js';
import { baseUrl, requestBody, toHttpResponse } from './http.js';
import { count, dynamodb, env, instrument, logger, store } from './runtime.js';

// POST /links  (JWT authorizer on the route)
const api = new LinksApi({
  store: store(),
  logger,
  count,
  idempotency: new DynamoDBPersistenceLayer({ tableName: env('IDEMPOTENCY_TABLE_NAME'), awsSdkV3Client: dynamodb }),
});

export const handler = instrument(async (event: APIGatewayProxyEventV2, context) => {
  api.registerLambdaContext(context);
  return toHttpResponse(await api.create({
    body: requestBody(event),
    idempotencyKey: event.headers['idempotency-key'],
    baseUrl: baseUrl(event),
  }));
});

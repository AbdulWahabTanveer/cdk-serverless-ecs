import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { LinksApi } from '../core/api.js';
import { toHttpResponse } from './http.js';
import { instrument, logger, store } from './runtime.js';

// GET /links/{code}/stats  (JWT authorizer on the route)
const api = new LinksApi({ store: store(), logger });

export const handler = instrument(async (event: APIGatewayProxyEventV2) =>
  toHttpResponse(await api.stats({ code: event.pathParameters?.code })));

import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ApiResult } from '../core/api.js';

export function toHttpResponse(result: ApiResult): APIGatewayProxyStructuredResultV2 {
  const hasBody = result.body !== undefined;
  return {
    statusCode: result.status,
    headers: { ...(hasBody ? { 'content-type': 'application/json' } : {}), ...result.headers },
    ...(hasBody ? { body: JSON.stringify(result.body) } : {}),
  };
}

export function requestBody(event: APIGatewayProxyEventV2): string | undefined {
  if (event.body === undefined) return undefined;
  return event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
}

/** API Gateway already knows its own domain; the short URL points back at whatever host served the request. */
export const baseUrl = (event: APIGatewayProxyEventV2) => `https://${event.requestContext.domainName}`;

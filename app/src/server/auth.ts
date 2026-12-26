import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { HttpError } from '../core/errors.js';

export type Authorize = (authorization: string | undefined) => Promise<void>;

export interface JwtSettings {
  readonly issuer: string;
  readonly audience: string[];
  readonly jwksUrl: string;
}

/** Meant to match API Gateway's JWT authorizer. jose caches the JWKS and refetches on an unknown kid. */
export function jwtAuthorizer(settings: JwtSettings, keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(settings.jwksUrl))): Authorize {
  return async (authorization) => {
    const match = /^Bearer (\S+)$/i.exec(authorization ?? '');
    if (!match) throw new HttpError(401, 'Unauthorized');
    try {
      await jwtVerify(match[1]!, keys, { issuer: settings.issuer, audience: settings.audience, algorithms: ['RS256', 'ES256'] });
    } catch {
      throw new HttpError(401, 'Unauthorized');
    }
  };
}

/** docker compose only; see AUTH_DISABLED in main.ts. */
export const allowAll: Authorize = async () => {};

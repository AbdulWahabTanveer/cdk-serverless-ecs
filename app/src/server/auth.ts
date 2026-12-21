import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { HttpError } from '../core/errors.js';

export type Authorize = (authorization: string | undefined) => Promise<void>;

export interface JwtSettings {
  readonly issuer: string;
  readonly audience: string[];
  readonly jwksUrl: string;
}

/**
 * The same check API Gateway's JWT authorizer does: signature against the issuer's JWKS, issuer,
 * audience, expiry. Keys are fetched once and cached by jose, and refetched when an unknown kid shows up.
 */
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

/** Only for docker compose on a laptop. main.ts refuses to start this way unless AUTH_DISABLED=true is set explicitly. */
export const allowAll: Authorize = async () => {};

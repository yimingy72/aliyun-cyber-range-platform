import { Injectable, UnauthorizedException } from '@nestjs/common';
import {
  SharedOidcJwtVerifier,
  type VerifiedOidcJwtClaims,
} from '@aliyun-cyber-range/scenario-runtime/server-compiled';

import { resolveOidcIssuer } from '../config/platform-public-url';

export type { VerifiedOidcJwtClaims };

@Injectable()
export class OidcJwtVerifier {
  private readonly verifier: SharedOidcJwtVerifier;

  constructor() {
    const issuer = resolveOidcIssuer();
    if (!issuer) {
      throw new Error('OIDC_ISSUER is required');
    }
    const jwksUrl = process.env.OIDC_JWKS_URL?.trim();
    if (!jwksUrl) {
      throw new Error('OIDC_JWKS_URL is required');
    }
    const expectedAudience =
      process.env.PLATFORM_AUTH_MODE === 'keycloak'
        ? 'cyber-range-web'
        : process.env.PLATFORM_API_AUDIENCE?.trim() || 'platform-api';
    this.verifier = new SharedOidcJwtVerifier({
      issuer,
      jwksUrl,
      expectedAudience,
      createError: (message) => new UnauthorizedException(message),
    });
  }

  verifyAccessToken(token: string): Promise<VerifiedOidcJwtClaims> {
    return this.verifier.verifyAccessToken(token);
  }
}

import {
  SharedOidcJwtVerifier,
  type VerifiedOidcJwtClaims,
} from '@aliyun-cyber-range/scenario-runtime/server';
import { resolveMcpOidcIssuer } from './config.js';

export type { VerifiedOidcJwtClaims };

export class OidcJwtVerifier {
  private readonly verifier: SharedOidcJwtVerifier;

  constructor(expectedAudience = process.env.MCP_OIDC_AUDIENCE?.trim() || 'mcp-gateway') {
    const issuer = resolveMcpOidcIssuer();
    if (!issuer) {
      throw new Error('OIDC_ISSUER is required');
    }
    const jwksUrl = process.env.OIDC_JWKS_URL?.trim();
    if (!jwksUrl) {
      throw new Error('Missing required environment variable: OIDC_JWKS_URL');
    }
    this.verifier = new SharedOidcJwtVerifier({
      issuer,
      jwksUrl,
      expectedAudience,
    });
  }

  verifyAccessToken(token: string): Promise<VerifiedOidcJwtClaims> {
    return this.verifier.verifyAccessToken(token);
  }
}

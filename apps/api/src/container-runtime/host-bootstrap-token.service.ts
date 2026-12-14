import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';

import type {
  HostBootstrapTokenPayload,
  HostTlsBundle,
  IssuedHostBootstrapToken,
} from './container-runtime.types';

export const HOST_BOOTSTRAP_TOKEN_CONFIG = Symbol('HOST_BOOTSTRAP_TOKEN_CONFIG');

const BOOTSTRAP_TOKEN_PREFIX = 'chboot-v1';
const MIN_SECRET_BYTES = 32;
const MAX_BOOTSTRAP_TTL_SECONDS = 300;
const DEFAULT_BOOTSTRAP_TTL_SECONDS = 300;
const CLOCK_SKEW_TOLERANCE_SECONDS = 5;

export class HostBootstrapTokenError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HostBootstrapTokenError';
    this.code = code;
  }
}

export interface HostBootstrapTokenConfig {
  tokenSecret: string;
  defaultTtlSeconds?: number;
}

export interface IssueHostBootstrapTokenInput {
  poolId: string;
  hostKey: string;
  hostRole: 'warm' | 'shared_single' | 'dedicated';
  serverCertPem: string;
  serverKeyPem: string;
  expectedManagementIp?: string;
  ttlSeconds?: number;
}

export interface ConsumeHostBootstrapTokenContext {
  poolId?: string;
  hostKey?: string;
  sourceIp?: string;
}

interface StoredBootstrapSecretEntry {
  bundle: HostTlsBundle;
  expMs: number;
}

export function assertNoPrivateKeyInCloudInit(userData: string): void {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(userData)) {
    throw new HostBootstrapTokenError(
      'PRIVATE_KEY_IN_USER_DATA_FORBIDDEN',
      'Security Redline #4 violation: Docker TLS or CA private key must never be embedded into cloud-init user_data.',
    );
  }
}

@Injectable()
export class HostBootstrapTokenService {
  private readonly secretKey: Buffer;
  private readonly defaultTtlSeconds: number;
  private readonly pendingBundles = new Map<string, StoredBootstrapSecretEntry>();
  private readonly consumedJtis = new Map<string, number>();

  constructor(
    @Inject(HOST_BOOTSTRAP_TOKEN_CONFIG)
    config: HostBootstrapTokenConfig,
    @Optional()
    private readonly clock: () => Date = () => new Date(),
  ) {
    const secretBytes = Buffer.from(config.tokenSecret ?? '', 'utf8');
    if (secretBytes.length < MIN_SECRET_BYTES) {
      throw new Error(`HostBootstrapTokenService tokenSecret must be at least ${MIN_SECRET_BYTES} bytes.`);
    }
    this.secretKey = secretBytes;

    const ttl = config.defaultTtlSeconds ?? DEFAULT_BOOTSTRAP_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_BOOTSTRAP_TTL_SECONDS) {
      throw new Error(`Bootstrap token defaultTtlSeconds must be an integer between 1 and ${MAX_BOOTSTRAP_TTL_SECONDS}.`);
    }
    this.defaultTtlSeconds = ttl;
  }

  issueBootstrapToken(input: IssueHostBootstrapTokenInput): IssuedHostBootstrapToken {
    const poolId = input.poolId.trim();
    const hostKey = input.hostKey.trim();
    if (!poolId || !hostKey) {
      throw new HostBootstrapTokenError('INVALID_BOOTSTRAP_CLAIMS', 'poolId and hostKey are required.');
    }
    if (!input.serverCertPem?.includes('BEGIN CERTIFICATE')) {
      throw new HostBootstrapTokenError('INVALID_CERT', 'serverCertPem must be a valid PEM certificate.');
    }
    if (!input.serverKeyPem?.includes('PRIVATE KEY')) {
      throw new HostBootstrapTokenError('INVALID_KEY', 'serverKeyPem must be a valid PEM private key.');
    }

    const ttlSeconds = input.ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_BOOTSTRAP_TTL_SECONDS) {
      throw new HostBootstrapTokenError(
        'INVALID_BOOTSTRAP_TTL',
        `Bootstrap token TTL must be an integer between 1 and ${MAX_BOOTSTRAP_TTL_SECONDS} seconds.`,
      );
    }

    const nowMs = this.clock().getTime();
    this.pruneExpired(nowMs);

    const nowSec = Math.floor(nowMs / 1000);
    const jti = randomBytes(18).toString('base64url');
    const payload: HostBootstrapTokenPayload = {
      v: 1,
      jti,
      poolId,
      hostKey,
      hostRole: input.hostRole,
      ...(input.expectedManagementIp ? { expectedManagementIp: input.expectedManagementIp.trim() } : {}),
      action: 'host_tls_bootstrap',
      iat: nowSec,
      exp: nowSec + ttlSeconds,
    };

    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = createHmac('sha256', this.secretKey)
      .update(`${BOOTSTRAP_TOKEN_PREFIX}.${encodedPayload}`)
      .digest('base64url');

    // Private key material stays strictly server-side; token payload contains ONLY non-secret identity claims.
    this.pendingBundles.set(jti, {
      bundle: {
        poolId,
        hostKey,
        serverCertPem: input.serverCertPem,
        serverKeyPem: input.serverKeyPem,
      },
      expMs: payload.exp * 1000,
    });

    return {
      token: `${BOOTSTRAP_TOKEN_PREFIX}.${encodedPayload}.${signature}`,
      jti,
      payload,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
  }

  consumeBootstrapToken(token: string, context?: ConsumeHostBootstrapTokenContext): HostTlsBundle {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) {
      throw new HostBootstrapTokenError('MALFORMED_TOKEN', 'Host bootstrap token is malformed.');
    }

    const [prefix, encodedPayload, providedSignature] = parts;
    if (
      prefix !== BOOTSTRAP_TOKEN_PREFIX ||
      !encodedPayload ||
      encodedPayload.length > 4096 ||
      !/^[A-Za-z0-9_-]+$/.test(encodedPayload) ||
      !/^[A-Za-z0-9_-]{43}$/.test(providedSignature)
    ) {
      throw new HostBootstrapTokenError('MALFORMED_TOKEN', 'Host bootstrap token format is invalid.');
    }

    const expectedSig = createHmac('sha256', this.secretKey)
      .update(`${prefix}.${encodedPayload}`)
      .digest();
    const providedSig = Buffer.from(providedSignature, 'base64url');
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
      throw new HostBootstrapTokenError('INVALID_SIGNATURE', 'Host bootstrap token signature verification failed.');
    }

    let decoded: Partial<HostBootstrapTokenPayload>;
    try {
      decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Partial<HostBootstrapTokenPayload>;
    } catch {
      throw new HostBootstrapTokenError('MALFORMED_PAYLOAD', 'Host bootstrap token payload is invalid JSON.');
    }

    if (
      decoded.v !== 1 ||
      decoded.action !== 'host_tls_bootstrap' ||
      typeof decoded.jti !== 'string' ||
      !decoded.jti ||
      typeof decoded.poolId !== 'string' ||
      !decoded.poolId ||
      typeof decoded.hostKey !== 'string' ||
      !decoded.hostKey ||
      !Number.isInteger(decoded.iat) ||
      !Number.isInteger(decoded.exp)
    ) {
      throw new HostBootstrapTokenError('INVALID_BOOTSTRAP_CLAIMS', 'Host bootstrap token claims are incomplete.');
    }

    const nowMs = this.clock().getTime();
    const nowSec = Math.floor(nowMs / 1000);
    this.pruneExpired(nowMs);

    if (this.consumedJtis.has(decoded.jti)) {
      throw new HostBootstrapTokenError('TOKEN_ALREADY_CONSUMED', 'Host bootstrap token has already been consumed.');
    }

    if (decoded.exp! <= nowSec) {
      this.pendingBundles.delete(decoded.jti);
      throw new HostBootstrapTokenError('TOKEN_EXPIRED', 'Host bootstrap token has expired.');
    }
    if (decoded.iat! > nowSec + CLOCK_SKEW_TOLERANCE_SECONDS) {
      throw new HostBootstrapTokenError('TOKEN_NOT_YET_VALID', 'Host bootstrap token is not yet valid.');
    }
    if (decoded.exp! - decoded.iat! > MAX_BOOTSTRAP_TTL_SECONDS) {
      throw new HostBootstrapTokenError('TOKEN_TTL_EXCEEDED', 'Host bootstrap token TTL exceeds maximum 300s window.');
    }

    if (context?.poolId && context.poolId !== decoded.poolId) {
      throw new HostBootstrapTokenError('POOL_MISMATCH', 'Host bootstrap token poolId mismatch.');
    }
    if (context?.hostKey && context.hostKey !== decoded.hostKey) {
      throw new HostBootstrapTokenError('HOST_KEY_MISMATCH', 'Host bootstrap token hostKey mismatch.');
    }
    if (decoded.expectedManagementIp && context?.sourceIp && context.sourceIp !== decoded.expectedManagementIp) {
      throw new HostBootstrapTokenError(
        'SOURCE_IP_MISMATCH',
        'Host bootstrap token source IP does not match expected management IP.',
      );
    }

    const stored = this.pendingBundles.get(decoded.jti);
    if (!stored) {
      throw new HostBootstrapTokenError('BUNDLE_UNAVAILABLE', 'Bootstrap TLS bundle is missing or already purged.');
    }

    // Atomic single-use consumption: immediately wipe server-side secret bundle and record jti as consumed.
    this.pendingBundles.delete(decoded.jti);
    this.consumedJtis.set(decoded.jti, decoded.exp! * 1000);

    return { ...stored.bundle };
  }

  revokeBootstrapToken(jti: string): boolean {
    const existed = this.pendingBundles.delete(jti);
    if (existed) {
      this.consumedJtis.set(jti, this.clock().getTime() + MAX_BOOTSTRAP_TTL_SECONDS * 1000);
    }
    return existed;
  }

  pruneExpired(nowMs = this.clock().getTime()): { purgedBundles: number; purgedConsumed: number } {
    let purgedBundles = 0;
    let purgedConsumed = 0;

    for (const [jti, entry] of this.pendingBundles.entries()) {
      if (entry.expMs <= nowMs) {
        this.pendingBundles.delete(jti);
        purgedBundles += 1;
      }
    }

    for (const [jti, expMs] of this.consumedJtis.entries()) {
      if (expMs <= nowMs) {
        this.consumedJtis.delete(jti);
        purgedConsumed += 1;
      }
    }

    return { purgedBundles, purgedConsumed };
  }

  getPendingCount(): number {
    return this.pendingBundles.size;
  }
}

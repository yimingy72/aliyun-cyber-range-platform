import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';

import { isIpAllowedByList, normalizeBootstrapIp } from './bootstrap-ip-matcher';
import type {
  HostBootstrapTokenPayload,
  HostTlsBundle,
  IssuedHostBootstrapToken,
} from './container-runtime.types';

export const HOST_BOOTSTRAP_TOKEN_CONFIG = Symbol('HOST_BOOTSTRAP_TOKEN_CONFIG');
export const HOST_BOOTSTRAP_TOKEN_STORE = Symbol('HOST_BOOTSTRAP_TOKEN_STORE');
export const HOST_BOOTSTRAP_ASYNC_TOKEN_STORE = Symbol('HOST_BOOTSTRAP_ASYNC_TOKEN_STORE');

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

/**
 * P1-5 fail-closed context: caller MUST pass authenticated/observed poolId, hostKey, and sourceIp.
 */
export interface ConsumeHostBootstrapTokenContext {
  poolId: string;
  hostKey: string;
  sourceIp: string;
}

export interface BootstrapTokenStore {
  putPending(jtiHash: string, bundle: HostTlsBundle, expMs: number): void;
  takePendingOnce(jtiHash: string, expMs: number): HostTlsBundle | null;
  revoke(jtiHash: string, expMs: number): boolean;
  isConsumed(jtiHash: string): boolean;
  pruneExpired(nowMs: number): { purgedBundles: number; purgedConsumed: number };
  getPendingCount(): number;
}

export interface AsyncBootstrapTokenStore {
  putPendingAsync(jtiHash: string, bundle: HostTlsBundle, expMs: number): Promise<void>;
  takePendingOnceAsync(
    jtiHash: string,
    nowMs?: number,
  ): Promise<{ status: 'consumed'; bundle: HostTlsBundle } | { status: 'replayed' | 'missing' }>;
  revokeAsync(jtiHash: string, nowMs?: number): Promise<boolean>;
  pruneExpiredAsync(nowMs?: number): Promise<number>;
}

/**
 * Default single-node / test in-memory store keyed ONLY by SHA-256(jti).
 * Production multi-replica deployments inject a Redis/Postgres-backed BootstrapTokenStore.
 */
export class InMemoryBootstrapTokenStore implements BootstrapTokenStore {
  private readonly pending = new Map<string, { bundle: HostTlsBundle; expMs: number }>();
  private readonly consumed = new Map<string, number>();

  putPending(jtiHash: string, bundle: HostTlsBundle, expMs: number): void {
    this.pending.set(jtiHash, { bundle, expMs });
  }

  takePendingOnce(jtiHash: string, expMs: number): HostTlsBundle | null {
    const entry = this.pending.get(jtiHash);
    if (!entry) return null;
    this.pending.delete(jtiHash);
    this.consumed.set(jtiHash, expMs);
    return { ...entry.bundle };
  }

  revoke(jtiHash: string, expMs: number): boolean {
    const existed = this.pending.delete(jtiHash);
    if (existed) {
      this.consumed.set(jtiHash, expMs);
    }
    return existed;
  }

  isConsumed(jtiHash: string): boolean {
    return this.consumed.has(jtiHash);
  }

  pruneExpired(nowMs: number): { purgedBundles: number; purgedConsumed: number } {
    let purgedBundles = 0;
    let purgedConsumed = 0;

    for (const [key, entry] of this.pending.entries()) {
      if (entry.expMs <= nowMs) {
        this.pending.delete(key);
        purgedBundles += 1;
      }
    }
    for (const [key, expMs] of this.consumed.entries()) {
      if (expMs <= nowMs) {
        this.consumed.delete(key);
        purgedConsumed += 1;
      }
    }
    return { purgedBundles, purgedConsumed };
  }

  getPendingCount(): number {
    return this.pending.size;
  }
}

function hashJti(jti: string): string {
  return createHash('sha256').update(jti).digest('hex');
}

const PRIVATE_KEY_MARKER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;

/**
 * Redline #4 + P2: Inspects both plaintext cloud-init text AND base64-encoded write_files entries
 * (`encoding: b64` / `encoding: base64`) to guarantee no private key is ever embedded in user_data.
 */
export function assertNoPrivateKeyInCloudInit(userData: string): void {
  if (PRIVATE_KEY_MARKER.test(userData)) {
    throw new HostBootstrapTokenError(
      'PRIVATE_KEY_IN_USER_DATA_FORBIDDEN',
      'Security Redline #4 violation: Docker TLS or CA private key must never be embedded into cloud-init user_data.',
    );
  }

  const b64BlockRegex = /encoding:\s*(?:b64|base64)[\s\S]*?content:\s*["']?([A-Za-z0-9+/=\s]+?)["']?(?:\r?\n\s*(?:-|\w+:)|\s*$)/gi;
  for (const match of userData.matchAll(b64BlockRegex)) {
    const rawB64 = match[1]?.replace(/\s+/g, '') ?? '';
    if (!rawB64) continue;
    try {
      const decoded = Buffer.from(rawB64, 'base64').toString('utf8');
      if (PRIVATE_KEY_MARKER.test(decoded)) {
        throw new HostBootstrapTokenError(
          'PRIVATE_KEY_IN_USER_DATA_FORBIDDEN',
          'Security Redline #4 violation: base64-encoded private key detected in cloud-init user_data.',
        );
      }
    } catch (err) {
      if (err instanceof HostBootstrapTokenError) throw err;
    }
  }
}

@Injectable()
export class HostBootstrapTokenService {
  private readonly secretKey: Buffer;
  private readonly defaultTtlSeconds: number;
  private readonly store: BootstrapTokenStore;

  constructor(
    @Inject(HOST_BOOTSTRAP_TOKEN_CONFIG)
    config: HostBootstrapTokenConfig,
    @Optional()
    private readonly clock: () => Date = () => new Date(),
    @Optional()
    @Inject(HOST_BOOTSTRAP_TOKEN_STORE)
    store?: BootstrapTokenStore,
    @Optional()
    @Inject(HOST_BOOTSTRAP_ASYNC_TOKEN_STORE)
    private readonly asyncStore?: AsyncBootstrapTokenStore,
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
    this.store = store ?? new InMemoryBootstrapTokenStore();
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
    this.store.pruneExpired(nowMs);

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

    this.store.putPending(
      hashJti(jti),
      {
        poolId,
        hostKey,
        serverCertPem: input.serverCertPem,
        serverKeyPem: input.serverKeyPem,
      },
      payload.exp * 1000,
    );

    return {
      token: `${BOOTSTRAP_TOKEN_PREFIX}.${encodedPayload}.${signature}`,
      jti,
      payload,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
  }

  /**
   * P1-5 fail-closed verification: requires non-empty poolId, hostKey, and sourceIp in context.
   */
  consumeBootstrapToken(token: string, context: ConsumeHostBootstrapTokenContext): HostTlsBundle {
    if (!context || !context.poolId?.trim() || !context.hostKey?.trim() || !context.sourceIp?.trim()) {
      throw new HostBootstrapTokenError(
        'MISSING_BOOTSTRAP_CONTEXT',
        'Fail-closed bootstrap verification requires non-empty poolId, hostKey, and sourceIp.',
      );
    }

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
    this.store.pruneExpired(nowMs);

    const jtiHash = hashJti(decoded.jti);
    if (this.store.isConsumed(jtiHash)) {
      throw new HostBootstrapTokenError('TOKEN_ALREADY_CONSUMED', 'Host bootstrap token has already been consumed.');
    }

    if (decoded.exp! <= nowSec) {
      throw new HostBootstrapTokenError('TOKEN_EXPIRED', 'Host bootstrap token has expired.');
    }
    if (decoded.iat! > nowSec + CLOCK_SKEW_TOLERANCE_SECONDS) {
      throw new HostBootstrapTokenError('TOKEN_NOT_YET_VALID', 'Host bootstrap token is not yet valid.');
    }
    if (decoded.exp! - decoded.iat! > MAX_BOOTSTRAP_TTL_SECONDS) {
      throw new HostBootstrapTokenError('TOKEN_TTL_EXCEEDED', 'Host bootstrap token TTL exceeds maximum 300s window.');
    }

    if (context.poolId.trim() !== decoded.poolId) {
      throw new HostBootstrapTokenError('POOL_MISMATCH', 'Host bootstrap token poolId mismatch.');
    }
    if (context.hostKey.trim() !== decoded.hostKey) {
      throw new HostBootstrapTokenError('HOST_KEY_MISMATCH', 'Host bootstrap token hostKey mismatch.');
    }
    const normalizedSourceIp = normalizeBootstrapIp(context.sourceIp);
    const normalizedExpectedIp = decoded.expectedManagementIp
      ? normalizeBootstrapIp(decoded.expectedManagementIp)
      : '';
    if (
      normalizedExpectedIp &&
      normalizedSourceIp !== normalizedExpectedIp &&
      !isIpAllowedByList(normalizedSourceIp, process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS)
    ) {
      throw new HostBootstrapTokenError(
        'SOURCE_IP_MISMATCH',
        'Host bootstrap token source IP does not match expected management IP.',
      );
    }

    const bundle = this.store.takePendingOnce(jtiHash, decoded.exp! * 1000);
    if (!bundle) {
      throw new HostBootstrapTokenError('BUNDLE_UNAVAILABLE', 'Bootstrap TLS bundle is missing or already purged.');
    }

    return bundle;
  }

  async issueBootstrapTokenAsync(input: IssueHostBootstrapTokenInput): Promise<IssuedHostBootstrapToken> {
    const issued = this.issueBootstrapToken(input);
    if (this.asyncStore) {
      await this.asyncStore.putPendingAsync(
        hashJti(issued.jti),
        {
          poolId: issued.payload.poolId,
          hostKey: issued.payload.hostKey,
          serverCertPem: input.serverCertPem,
          serverKeyPem: input.serverKeyPem,
        },
        issued.payload.exp * 1000,
      );
    }
    return issued;
  }

  /**
   * Multi-replica safe atomic consumption backed by AsyncBootstrapTokenStore (Prisma) when configured.
   */
  async consumeBootstrapTokenAsync(
    token: string,
    context: ConsumeHostBootstrapTokenContext,
  ): Promise<HostTlsBundle> {
    if (!this.asyncStore) {
      return this.consumeBootstrapToken(token, context);
    }
    if (!context || !context.poolId?.trim() || !context.hostKey?.trim() || !context.sourceIp?.trim()) {
      throw new HostBootstrapTokenError(
        'MISSING_BOOTSTRAP_CONTEXT',
        'Fail-closed bootstrap verification requires non-empty poolId, hostKey, and sourceIp.',
      );
    }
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
    if (decoded.exp! <= nowSec) {
      throw new HostBootstrapTokenError('TOKEN_EXPIRED', 'Host bootstrap token has expired.');
    }
    if (decoded.iat! > nowSec + CLOCK_SKEW_TOLERANCE_SECONDS) {
      throw new HostBootstrapTokenError('TOKEN_NOT_YET_VALID', 'Host bootstrap token is not yet valid.');
    }
    if (decoded.exp! - decoded.iat! > MAX_BOOTSTRAP_TTL_SECONDS) {
      throw new HostBootstrapTokenError('TOKEN_TTL_EXCEEDED', 'Host bootstrap token TTL exceeds maximum 300s window.');
    }
    if (context.poolId.trim() !== decoded.poolId) {
      throw new HostBootstrapTokenError('POOL_MISMATCH', 'Host bootstrap token poolId mismatch.');
    }
    if (context.hostKey.trim() !== decoded.hostKey) {
      throw new HostBootstrapTokenError('HOST_KEY_MISMATCH', 'Host bootstrap token hostKey mismatch.');
    }
    const normalizedSourceIp = normalizeBootstrapIp(context.sourceIp);
    const normalizedExpectedIp = decoded.expectedManagementIp
      ? normalizeBootstrapIp(decoded.expectedManagementIp)
      : '';
    if (
      normalizedExpectedIp &&
      normalizedSourceIp !== normalizedExpectedIp &&
      !isIpAllowedByList(normalizedSourceIp, process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS)
    ) {
      throw new HostBootstrapTokenError(
        'SOURCE_IP_MISMATCH',
        'Host bootstrap token source IP does not match expected management IP.',
      );
    }

    const jtiHash = hashJti(decoded.jti);
    const result = await this.asyncStore.takePendingOnceAsync(jtiHash, nowMs);
    if (result.status === 'replayed') {
      throw new HostBootstrapTokenError('TOKEN_ALREADY_CONSUMED', 'Host bootstrap token has already been consumed.');
    }
    if (result.status !== 'consumed') {
      throw new HostBootstrapTokenError('BUNDLE_UNAVAILABLE', 'Bootstrap TLS bundle is missing or already purged.');
    }
    return result.bundle;
  }

  revokeBootstrapToken(jti: string): boolean {
    return this.store.revoke(hashJti(jti), this.clock().getTime() + MAX_BOOTSTRAP_TTL_SECONDS * 1000);
  }

  pruneExpired(nowMs = this.clock().getTime()): { purgedBundles: number; purgedConsumed: number } {
    return this.store.pruneExpired(nowMs);
  }

  getPendingCount(): number {
    return this.store.getPendingCount();
  }
}

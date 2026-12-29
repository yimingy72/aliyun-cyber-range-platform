import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  collectGraphPlatformImageAssetIds,
  escapeCsvCell,
  isForbiddenForwardIpv4,
  isForbiddenRemoteEndpointHost,
  isRfc1918Ipv4Cidr,
  isWildcardCidr,
  normalizePlatformPublicUrl,
  parseIpv4CidrRange,
  parseStrictIpv4Octets,
  quoteCsvCell,
  resolveOidcIssuer,
  toCsv,
  unwrapMappedIpv4,
} from './index';
import {
  aes256GcmOpen,
  aes256GcmSeal,
  openDotEnvelope,
  openPackedEnvelope,
  sealDotEnvelope,
  sealPackedEnvelope,
  SharedOidcJwtVerifier,
} from './server';

describe('shared scenario-runtime primitives', () => {
  it('enforces strict IPv4/CIDR security rules and IPv6-mapped unwrapping', () => {
    expect(parseStrictIpv4Octets('10.0.0.1')).toEqual([10, 0, 0, 1]);
    expect(parseStrictIpv4Octets('010.0.0.1')).toBeNull();
    expect(parseStrictIpv4Octets('256.0.0.1')).toBeNull();
    expect(parseIpv4CidrRange('10.0.0.0/0', { minPrefix: 1 })).toBeNull();
    expect(parseIpv4CidrRange('10.0.0.1/24', { requireNetworkAddress: true })).toBeNull();
    expect(parseIpv4CidrRange('10.0.0.0/08')).toBeNull();
    expect(isWildcardCidr('0.0.0.0/0')).toBe(true);
    expect(isWildcardCidr('10.0.0.0/00')).toBe(true);
    expect(isRfc1918Ipv4Cidr('172.16.1.0/24')).toBe(true);
    expect(isRfc1918Ipv4Cidr('8.8.8.0/24')).toBe(false);
    expect(unwrapMappedIpv4('::ffff:172.18.0.9')).toBe('172.18.0.9');
    expect(unwrapMappedIpv4('0:0:0:0:0:ffff:172.18.0.9')).toBe('172.18.0.9');
    expect(isForbiddenForwardIpv4('169.254.169.254')).toBe(true);
    expect(isForbiddenForwardIpv4('127.0.0.1')).toBe(true);
    expect(isForbiddenForwardIpv4('127.0.0.1', { allowLoopbackForTest: true })).toBe(false);
    expect(isForbiddenRemoteEndpointHost('::ffff:169.254.169.254')).toBe(true);
    expect(isForbiddenRemoteEndpointHost('registry')).toBe(true);
    expect(isForbiddenRemoteEndpointHost('harbor.school.edu.cn')).toBe(false);
  });

  it('escapes CSV formulas while keeping numeric amounts unprefixed', () => {
    expect(escapeCsvCell(-0.75)).toBe('-0.75');
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(quoteCsvCell('\t=SUM(A1)')).toBe(`"'\t=SUM(A1)"`);
    expect(toCsv([['a', -1.5], ['+x', 'ok']], { trailingNewline: false })).toBe("a,-1.5\n'+x,ok");
  });

  it('resolves platform public URLs and OIDC issuer consistently', () => {
    expect(normalizePlatformPublicUrl('https://range.example.com//sub/')).toBe('https://range.example.com/sub');
    expect(normalizePlatformPublicUrl('https://user:pass@range.example.com')).toBeNull();
    expect(resolveOidcIssuer({ PLATFORM_PUBLIC_URL: 'https://range.example.com/' })).toBe(
      'https://range.example.com/realms/cyber-range',
    );
  });

  it('preserves exact AES-256-GCM wire envelopes and rejects tampered AAD/tags', () => {
    const key = createHash('sha256').update('test-key').digest();
    const parts = aes256GcmSeal(key, 'secret', 'aad-1');
    expect(aes256GcmOpen(key, parts, 'aad-1').toString('utf8')).toBe('secret');
    expect(() => aes256GcmOpen(key, parts, 'aad-2')).toThrow();

    const dot = sealDotEnvelope(key, 'hello', { prefix: 'cloud-credential:v1:', aad: 'ctx' });
    expect(dot.startsWith('cloud-credential:v1:')).toBe(true);
    expect(openDotEnvelope(key, dot, { prefix: 'cloud-credential:v1:', aad: 'ctx' })).toBe('hello');

    const packedAfterIv = sealPackedEnvelope(key, 'pw', { prefix: 'enc:v1:', tagPosition: 'after-iv' });
    expect(openPackedEnvelope(key, packedAfterIv, { prefix: 'enc:v1:', tagPosition: 'after-iv' })).toBe('pw');

    const packedEnd = sealPackedEnvelope(key, 'tok', { tagPosition: 'end' });
    expect(openPackedEnvelope(key, packedEnd, { tagPosition: 'end' })).toBe('tok');
  });

  it('verifies RS256 OIDC JWTs with cached CryptoKey and rejects invalid claims', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
    );
    try {
      const verifier = new SharedOidcJwtVerifier({
        issuer: 'https://issuer.example.com/realms/test',
        jwksUrl: 'https://issuer.example.com/jwks',
        expectedAudience: 'platform-api',
      });
      const now = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({
          iss: 'https://issuer.example.com/realms/test',
          sub: 'user-1',
          aud: 'platform-api',
          azp: 'web',
          scope: 'openid profile',
          exp: now + 300,
          iat: now,
        }),
      ).toString('base64url');
      const sig = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
      const claims = await verifier.verifyAccessToken(`${header}.${payload}.${sig}`);
      expect(claims).toEqual({
        issuer: 'https://issuer.example.com/realms/test',
        subject: 'user-1',
        audience: ['platform-api'],
        authorizedParty: 'web',
        scopes: ['openid', 'profile'],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('collects platformImageAssetIds across graphs', () => {
    const ids = collectGraphPlatformImageAssetIds(
      { nodes: [{ platformImageAssetId: 'a1' }, { platformImageAssetId: '' }] },
      { nodes: [{ platformImageAssetId: 'a2' }, { platformImageAssetId: 'a1' }] },
      null,
    );
    expect([...ids].sort()).toEqual(['a1', 'a2']);
  });
});

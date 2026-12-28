import { HttpException, UnauthorizedException } from '@nestjs/common';
import {
  assertNoPrivateKeyInCloudInit,
  ContainerHostBootstrapController,
  deriveContainerRuntimeSubkey,
  HostBootstrapTokenError,
  HostBootstrapTokenService,
  InMemoryBootstrapTokenStore,
  resolveTrustedBootstrapSourceIp,
} from '../src/container-runtime';

const BOOTSTRAP_SECRET = '0123456789abcdef0123456789abcdef-host-bootstrap-secret';
const SAMPLE_CERT = '-----BEGIN CERTIFICATE-----\nMIIBFjCBvaADAgECAgEAMAoGCCqGSM49BAMCMBIxEDAOBgNVBAMMB3Rlc3Q=\n-----END CERTIFICATE-----';
const SAMPLE_KEY = '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgAAAAAAAAAAAA\n-----END PRIVATE KEY-----';

describe('HostBootstrapTokenService (Redline #4 & P1-5)', () => {
  it('enforces >= 32-byte secret and <= 300s TTL', () => {
    expect(() => new HostBootstrapTokenService({ tokenSecret: 'short' })).toThrow('at least 32 bytes');
    expect(() => new HostBootstrapTokenService({ tokenSecret: BOOTSTRAP_SECRET, defaultTtlSeconds: 301 })).toThrow(
      'between 1 and 300',
    );
  });

  it('enforces fail-closed context (poolId, hostKey, sourceIp required) and blocks replay with pluggable store', () => {
    const now = new Date('2026-12-14T13:00:00.000Z');
    const store = new InMemoryBootstrapTokenStore();
    const service = new HostBootstrapTokenService({ tokenSecret: BOOTSTRAP_SECRET }, () => now, store);

    const issued = service.issueBootstrapToken({
      poolId: 'pool-a',
      hostKey: 'warm-01',
      hostRole: 'warm',
      serverCertPem: SAMPLE_CERT,
      serverKeyPem: SAMPLE_KEY,
      expectedManagementIp: '10.240.0.15',
      ttlSeconds: 180,
    });

    // Token payload must NEVER contain private key material.
    const decodedPayload = Buffer.from(issued.token.split('.')[1], 'base64url').toString('utf8');
    expect(decodedPayload).not.toContain('PRIVATE KEY');
    expect(service.getPendingCount()).toBe(1);

    // P1-5 fail-closed: missing sourceIp / poolId / hostKey MUST be rejected
    expect(() =>
      service.consumeBootstrapToken(issued.token, {
        poolId: 'pool-a',
        hostKey: 'warm-01',
        sourceIp: '',
      }),
    ).toThrow(/Fail-closed/);

    expect(() =>
      service.consumeBootstrapToken(issued.token, {
        poolId: 'pool-a',
        hostKey: 'warm-01',
        sourceIp: '10.240.0.99',
      }),
    ).toThrow(/source IP/);

    expect(() =>
      service.consumeBootstrapToken(issued.token, {
        poolId: 'pool-a',
        hostKey: 'other-host',
        sourceIp: '10.240.0.15',
      }),
    ).toThrow(/hostKey mismatch/);

    // First valid consumption succeeds and atomically wipes bundle
    const bundle = service.consumeBootstrapToken(issued.token, {
      poolId: 'pool-a',
      hostKey: 'warm-01',
      sourceIp: '10.240.0.15',
    });
    expect(bundle).toEqual({
      poolId: 'pool-a',
      hostKey: 'warm-01',
      serverCertPem: SAMPLE_CERT,
      serverKeyPem: SAMPLE_KEY,
    });
    expect(service.getPendingCount()).toBe(0);

    // Replay MUST fail with TOKEN_ALREADY_CONSUMED
    expect(() =>
      service.consumeBootstrapToken(issued.token, {
        poolId: 'pool-a',
        hostKey: 'warm-01',
        sourceIp: '10.240.0.15',
      }),
    ).toThrow(HostBootstrapTokenError);
    expect(() =>
      service.consumeBootstrapToken(issued.token, {
        poolId: 'pool-a',
        hostKey: 'warm-01',
        sourceIp: '10.240.0.15',
      }),
    ).toThrow(/already been consumed/);
  });

  it('rejects expired and revoked bootstrap tokens and purges expired key material', () => {
    let now = new Date('2026-12-14T13:00:00.000Z');
    const service = new HostBootstrapTokenService({ tokenSecret: BOOTSTRAP_SECRET }, () => now);

    const expToken = service.issueBootstrapToken({
      poolId: 'pool-a',
      hostKey: 'warm-exp',
      hostRole: 'warm',
      serverCertPem: SAMPLE_CERT,
      serverKeyPem: SAMPLE_KEY,
      ttlSeconds: 60,
    });
    const revToken = service.issueBootstrapToken({
      poolId: 'pool-a',
      hostKey: 'warm-rev',
      hostRole: 'shared_single',
      serverCertPem: SAMPLE_CERT,
      serverKeyPem: SAMPLE_KEY,
      ttlSeconds: 300,
    });

    expect(service.revokeBootstrapToken(revToken.jti)).toBe(true);
    expect(() =>
      service.consumeBootstrapToken(revToken.token, {
        poolId: 'pool-a',
        hostKey: 'warm-rev',
        sourceIp: '10.240.0.20',
      }),
    ).toThrow(/already been consumed/);

    now = new Date(now.getTime() + 61_000);
    expect(() =>
      service.consumeBootstrapToken(expToken.token, {
        poolId: 'pool-a',
        hostKey: 'warm-exp',
        sourceIp: '10.240.0.21',
      }),
    ).toThrow(/expired/);
    expect(service.getPendingCount()).toBe(0);
  });

  it('assertNoPrivateKeyInCloudInit rejects both plaintext and base64-encoded private keys (Redline #4 & P2)', () => {
    expect(() => assertNoPrivateKeyInCloudInit('#cloud-config\nwrite_files: []\n')).not.toThrow();

    expect(() =>
      assertNoPrivateKeyInCloudInit(`#cloud-config\ncontent: |\n${SAMPLE_KEY}\n`),
    ).toThrow(/Redline #4/);

    const encodedKey = Buffer.from(SAMPLE_KEY, 'utf8').toString('base64');
    const b64CloudInit = `#cloud-config\nwrite_files:\n  - path: /etc/docker/tls/server-key.pem\n    encoding: b64\n    content: ${encodedKey}\n`;
    expect(() => assertNoPrivateKeyInCloudInit(b64CloudInit)).toThrow(/base64-encoded private key/);
  });

  it('supports exact IP and strict non-/0 IPv4 CIDR in OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS while rejecting /0', async () => {
    const prevAllowedNat = process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS;
    const now = new Date('2026-12-14T13:00:00.000Z');
    const service = new HostBootstrapTokenService({ tokenSecret: BOOTSTRAP_SECRET }, () => now);

    const issue = (hostKey: string) =>
      service.issueBootstrapToken({
        poolId: 'pool-a',
        hostKey,
        hostRole: 'warm',
        serverCertPem: SAMPLE_CERT,
        serverKeyPem: SAMPLE_KEY,
        expectedManagementIp: '10.240.0.15',
      });

    try {
      // CIDR range + /32 + IPv4-mapped IPv6 sourceIp
      process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS = '115.196.131.0/24, 198.51.100.7/32';
      const tokCidr = issue('warm-cidr');
      expect(
        service.consumeBootstrapToken(tokCidr.token, {
          poolId: 'pool-a',
          hostKey: 'warm-cidr',
          sourceIp: '::ffff:115.196.131.21',
        }).hostKey,
      ).toBe('warm-cidr');

      const tokSlash32 = issue('warm-32');
      expect(
        service.consumeBootstrapToken(tokSlash32.token, {
          poolId: 'pool-a',
          hostKey: 'warm-32',
          sourceIp: '198.51.100.7',
        }).hostKey,
      ).toBe('warm-32');

      const tokOutside = issue('warm-outside');
      expect(() =>
        service.consumeBootstrapToken(tokOutside.token, {
          poolId: 'pool-a',
          hostKey: 'warm-outside',
          sourceIp: '115.196.132.21',
        }),
      ).toThrow(/source IP/);

      // /0 wildcard and malformed masks MUST be rejected
      process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS = '0.0.0.0/0, 115.0.0.0/0, ::/0, 115.196.131.0/33';
      const tokWildcard = issue('warm-wildcard');
      expect(() =>
        service.consumeBootstrapToken(tokWildcard.token, {
          poolId: 'pool-a',
          hostKey: 'warm-wildcard',
          sourceIp: '115.196.131.21',
        }),
      ).toThrow(/source IP/);
    } finally {
      if (prevAllowedNat === undefined) delete process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS;
      else process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS = prevAllowedNat;
    }
  });

  describe('P0-3: HKDF subkeys, bootstrap-tls XFF rejection, rate limiting & atomic DB consumption', () => {
    it('derives isolated HKDF subkeys per purpose and fails fast in production when root secret is weak/missing', () => {
      const env = { NODE_ENV: 'development', PLATFORM_IMAGE_SECRET_KEY: 'a-very-strong-root-secret-material-32-bytes' };
      const kBoot = deriveContainerRuntimeSubkey('host_bootstrap', { env });
      const kExec = deriveContainerRuntimeSubkey('container_exec', { env });
      const kProxy = deriveContainerRuntimeSubkey('container_proxy_cookie', { env });
      expect(kBoot).not.toEqual(kExec);
      expect(kExec).not.toEqual(kProxy);
      expect(kBoot.length).toBe(64);
      expect(() =>
        deriveContainerRuntimeSubkey('host_bootstrap', {
          env: { NODE_ENV: 'production', PLATFORM_IMAGE_SECRET_KEY: 'change-this-before-production' },
        }),
      ).toThrow(/Missing strong secret material/);
      expect(() => deriveContainerRuntimeSubkey('container_exec', { env: { NODE_ENV: 'production' } })).toThrow(
        /Missing strong secret material/,
      );
    });

    it('ignores forged X-Forwarded-For unless direct socket peer matches exact IP or strict non-/0 IPv4 CIDR', () => {
      const untrustedReq = { socket: { remoteAddress: '::ffff:198.51.100.77' } } as any;
      expect(resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5, 198.51.100.77', '')).toBe('198.51.100.77');
      expect(resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5', '172.18.0.0/16, 127.0.0.1, ::1')).toBe('198.51.100.77');
      expect(resolveTrustedBootstrapSourceIp({ socket: { remoteAddress: '::ffff:10.0.0.2' } } as any, '1.2.3.4, 10.99.0.5', '10.0.0.2')).toBe('10.99.0.5');
      const caddyReq = { socket: { remoteAddress: '::ffff:172.18.0.10' } } as any;
      expect(resolveTrustedBootstrapSourceIp(caddyReq, '1.2.3.4, 115.196.131.21, 172.18.0.9', '172.18.0.0/16')).toBe('115.196.131.21');
      expect(resolveTrustedBootstrapSourceIp({ socket: { remoteAddress: '::1' } } as any, '115.196.131.21', '127.0.0.1, ::1')).toBe('115.196.131.21');
      for (const bad of ['0.0.0.0/0', '10.0.0.0/0', '172.18.0.0/0', '172.18.0.0/00', '::/0', '172.18.0.0/33', '172.18.0.0/-1', '172.18.0.0/abc']) {
        expect(resolveTrustedBootstrapSourceIp(caddyReq, '10.99.0.5', bad)).toBe('172.18.0.10');
        expect(resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5', bad)).toBe('198.51.100.77');
      }
    });

    it('atomically consumes bootstrap tokens once via async store and rate-limits repeated failed attempts', async () => {
      const pending = new Map<string, { bundle: any; consumed: boolean }>();
      const asyncStore = {
        putPendingAsync: jest.fn(async (jtiHash: string, bundle: any) => { pending.set(jtiHash, { bundle, consumed: false }); }),
        takePendingOnceAsync: jest.fn(async (jtiHash: string) => {
          const row = pending.get(jtiHash);
          if (!row) return { status: 'missing' as const };
          if (row.consumed) return { status: 'replayed' as const };
          row.consumed = true;
          return { status: 'consumed' as const, bundle: row.bundle };
        }),
        revokeAsync: jest.fn(async () => true),
        pruneExpiredAsync: jest.fn(async () => 0),
      };
      const svc = new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }, () => new Date(), undefined, asyncStore);
      const issued = await svc.issueBootstrapTokenAsync({
        poolId: 'pool-1', hostKey: 'host-1', hostRole: 'warm', expectedManagementIp: '10.99.0.5',
        serverCertPem: SAMPLE_CERT, serverKeyPem: SAMPLE_KEY,
      });
      const controller = new ContainerHostBootstrapController(svc);
      await expect(
        controller.exchangeBootstrapTls({ token: issued.token, poolId: 'pool-1', hostKey: 'host-1' }, { socket: { remoteAddress: '203.0.113.9' } } as any, '10.99.0.5'),
      ).rejects.toThrow(UnauthorizedException);
      const res = await controller.exchangeBootstrapTls({ token: issued.token, poolId: 'pool-1', hostKey: 'host-1' }, { socket: { remoteAddress: '10.99.0.5' } } as any, undefined);
      expect(res.serverCertPem).toContain('BEGIN CERTIFICATE');
      await expect(
        controller.exchangeBootstrapTls({ token: issued.token, poolId: 'pool-1', hostKey: 'host-1' }, { socket: { remoteAddress: '10.99.0.5' } } as any, undefined),
      ).rejects.toThrow(UnauthorizedException);
      for (let i = 0; i < 10; i += 1) {
        await controller.exchangeBootstrapTls({ token: 'bad', poolId: 'pool-1', hostKey: 'host-1' }, { socket: { remoteAddress: '198.51.100.88' } } as any, undefined).catch(() => undefined);
      }
      await expect(
        controller.exchangeBootstrapTls({ token: 'bad', poolId: 'pool-1', hostKey: 'host-1' }, { socket: { remoteAddress: '198.51.100.88' } } as any, undefined),
      ).rejects.toThrow(HttpException);
    });
  });
});

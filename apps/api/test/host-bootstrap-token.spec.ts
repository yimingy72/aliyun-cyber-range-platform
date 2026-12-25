import {
  assertNoPrivateKeyInCloudInit,
  HostBootstrapTokenError,
  HostBootstrapTokenService,
  InMemoryBootstrapTokenStore,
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
});

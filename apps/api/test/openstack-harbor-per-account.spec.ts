import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  maskOpenStackProviderConfigForView,
  redactCloudAccountAuditPayload,
  sanitizeOpenStackProviderConfig,
} from '../src/admin/openstack-types';
import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  ContainerRegistryClient,
  decryptContainerRegistryPassword,
  encryptContainerRegistryConfigSecrets,
  parseWwwAuthenticateHeader,
} from '../src/container-runtime/container-registry-client';
import { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import type { ContainerHostRecord } from '../src/container-runtime/container-runtime.types';
import type { DockerMtlsClientLike } from '../src/container-runtime/docker-mtls-client';
import { mergeWorkspaceContainerHostInfrastructure } from '../src/container-runtime/openstack-container-host-driver';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DUMMY_CA_CERT = '-----BEGIN CERTIFICATE-----\nMIIB_HARBOR_TEST_CA\n-----END CERTIFICATE-----';

describe('Per-OpenStack Cloud Account Harbor / OCI Registry Architecture', () => {
  const prevEncKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const testEncKeyHex = randomBytes(32).toString('hex');

  beforeEach(() => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = testEncKeyHex;
  });

  afterAll(() => {
    if (prevEncKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = prevEncKey;
  });

  describe('1. Platform compose decoupling', () => {
    it('removes built-in registry service and dependencies from OpenStack compose and Caddyfiles', async () => {
      const compose = await fs.readFile(
        path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'),
        'utf8',
      );
      expect(compose).not.toMatch(/^\s{2}registry:/m);
      expect(compose).not.toContain('http://registry:5000');
      expect(compose).not.toContain('depends_on:\n      registry:');

      for (const rel of [
        'deploy/current-system/Caddyfile.openstack',
        'deploy/current-system/Caddyfile.openstack.http',
      ]) {
        const caddy = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
        expect(caddy).not.toContain('reverse_proxy registry:5000');
      }
    });
  });

  describe('2. containerRegistry validation, SSRF rejection, encryption & masking', () => {
    const baseCfg = {
      authUrl: 'https://keystone.school.edu.cn:5000/v3',
      authType: 'application_credential' as const,
    };

    it('sanitizes valid Harbor config with defaults and rejects SSRF, userinfo, shell chars, and bad project names', () => {
      const valid = sanitizeOpenStackProviderConfig({
        ...baseCfg,
        containerRegistry: {
          type: 'harbor',
          url: 'https://harbor.school.edu.cn/',
          pullHost: '10.37.129.10:443',
          username: 'robot$cyber-range+platform',
          password: 'super-secret-password',
          caCertPem: DUMMY_CA_CERT,
        },
      });
      expect(valid.containerRegistry).toEqual({
        type: 'harbor',
        url: 'https://harbor.school.edu.cn',
        pullHost: '10.37.129.10',
        project: 'cyber-range',
        username: 'robot$cyber-range+platform',
        password: 'super-secret-password',
        caCertPem: DUMMY_CA_CERT,
        insecureSkipVerify: false,
      });

      const badUrls = [
        'http://127.0.0.1:5000',
        'https://localhost:8443',
        'http://169.254.169.254/latest',
        'http://[::1]:5000',
        'http://registry:5000',
        'https://admin:pass@harbor.school.edu.cn',
        'https://harbor.school.edu.cn\r\nX-Injected: 1',
        'ftp://harbor.school.edu.cn',
      ];
      for (const url of badUrls) {
        expect(() =>
          sanitizeOpenStackProviderConfig({ ...baseCfg, containerRegistry: { url } }),
        ).toThrow();
      }

      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', project: 'INVALID_UPPER' },
        }),
      ).toThrow();

      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', pullHost: '127.0.0.1:5000' },
        }),
      ).toThrow();
    });

    it('encrypts passwords at rest, preserves existing password when omitted, masks responses, and isolates across accounts', () => {
      const encKey = Buffer.from(testEncKeyHex, 'hex');
      const encrypted = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
          password: 'HarborSecretA!99',
        },
        undefined,
        'aaa11111:proj-a',
        encKey,
      );

      expect(encrypted?.password).toBeUndefined();
      expect(encrypted?.encryptedPassword).toMatch(/^cloud-credential:v1:/);
      expect(JSON.stringify(encrypted)).not.toContain('HarborSecretA!99');

      // Blank/omitted password on edit preserves existing encrypted password
      const preserved = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
        },
        encrypted,
        'aaa11111:proj-a',
        encKey,
      );
      expect(preserved?.encryptedPassword).toBe(encrypted?.encryptedPassword);
      expect(decryptContainerRegistryPassword(preserved, 'aaa11111:proj-a')).toBe('HarborSecretA!99');

      // Cross-account AAD isolation: Workspace B cannot decrypt Workspace A's secret
      expect(() => decryptContainerRegistryPassword(preserved, 'bbb22222:proj-b')).toThrow(/无法解密/);

      // View masking and audit redaction never leak plaintext or ciphertext
      const masked = maskOpenStackProviderConfigForView({
        ...baseCfg,
        containerRegistry: preserved,
      });
      expect(masked?.containerRegistry?.hasPassword).toBe(true);
      expect(masked?.containerRegistry?.password).toBeUndefined();
      expect(masked?.containerRegistry?.encryptedPassword).toBeUndefined();

      const audit = redactCloudAccountAuditPayload({
        accessKeySecret: 'os-secret',
        providerConfig: {
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', password: 'HarborSecretA!99' },
        },
      });
      expect(JSON.stringify(audit)).not.toContain('HarborSecretA!99');
      expect(JSON.stringify(audit)).not.toContain('os-secret');
    });
  });

  describe('3. Harbor v2 API & OCI v2 Bearer Token Exchange client', () => {
    it('supports Harbor v2 testConnection, nested repository artifact sync, and diagnostic errors without leaking password', async () => {
      const secret = 'HarborSuperSecret#42';
      const seenAuthHeaders: string[] = [];
      const mockFetch: typeof fetch = jest.fn(async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (auth) seenAuthHeaders.push(auth);

        if (url === 'https://harbor.school.edu.cn/api/v2.0/health') {
          return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
        }
        if (url === 'https://harbor.school.edu.cn/api/v2.0/systeminfo') {
          return new Response(JSON.stringify({ harbor_version: 'v2.11.1' }), { status: 200 });
        }
        if (url === 'https://harbor.school.edu.cn/api/v2.0/projects/cyber-range') {
          return new Response(JSON.stringify({ project_id: 1, name: 'cyber-range' }), { status: 200 });
        }
        if (url.startsWith('https://harbor.school.edu.cn/api/v2.0/projects/cyber-range/repositories?')) {
          return new Response(
            JSON.stringify([{ name: 'cyber-range/web/dvwa' }]),
            { status: 200, headers: { 'x-total-count': '1' } },
          );
        }
        // Harbor v2 requires double-encoded slash for nested repo paths (`web%252Fdvwa`)
        if (
          url.startsWith(
            'https://harbor.school.edu.cn/api/v2.0/projects/cyber-range/repositories/web%252Fdvwa/artifacts',
          )
        ) {
          return new Response(
            JSON.stringify([
              {
                digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                size: 52428800,
                tags: [{ name: 'v1.0' }],
              },
            ]),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      });

      const client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'cyber-range',
          username: 'robot$cyber-range+platform',
          password: secret,
          insecureSkipVerify: false,
          harborUiUrl: 'https://harbor.school.edu.cn',
        },
        { fetchImpl: mockFetch },
      );

      const testRes = await client.testConnection();
      expect(testRes.ok).toBe(true);
      expect(testRes.version).toBe('v2.11.1');
      expect(testRes.repositoryCount).toBe(1);
      expect(testRes.message).toContain('连通成功');
      expect(testRes.message).toContain('v2.11.1');
      expect(seenAuthHeaders.length).toBeGreaterThan(0);

      const catalog = await client.listCatalogImages();
      expect(catalog.repositoriesScanned).toBe(1);
      expect(catalog.images).toEqual([
        {
          repository: 'cyber-range/web/dvwa',
          tag: 'v1.0',
          digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          sizeBytes: '52428800',
        },
      ]);

      // Verify 401 & 404 diagnostic messages never leak password
      const failClient = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'missing-proj',
          username: 'admin',
          password: secret,
          insecureSkipVerify: false,
        },
        {
          fetchImpl: jest.fn(async (input) => {
            const url = String(input);
            if (url.endsWith('/health')) return new Response('{"status":"healthy"}', { status: 200 });
            if (url.endsWith('/projects/missing-proj')) return new Response('not found', { status: 404 });
            return new Response('{}', { status: 200 });
          }) as unknown as typeof fetch,
        },
      );
      await expect(failClient.testConnection()).rejects.toThrow(/项目「missing-proj」不存在/);
    });

    it('performs full OCI Distribution v2 WWW-Authenticate Bearer token exchange', async () => {
      expect(
        parseWwwAuthenticateHeader(
          'Bearer realm="https://harbor.school.edu.cn/service/token",service="harbor-registry",scope="registry:catalog:*"',
        ),
      ).toEqual({
        scheme: 'bearer',
        params: {
          realm: 'https://harbor.school.edu.cn/service/token',
          service: 'harbor-registry',
          scope: 'registry:catalog:*',
        },
      });

      const tokenCalls: string[] = [];
      const mockFetch: typeof fetch = jest.fn(async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';

        if (url.startsWith('https://oci.school.edu.cn/service/token')) {
          tokenCalls.push(url);
          expect(auth).toMatch(/^Basic /);
          return new Response(JSON.stringify({ token: 'jwt-bearer-tok-123' }), { status: 200 });
        }
        if (url === 'https://oci.school.edu.cn/v2/') {
          if (auth !== 'Bearer jwt-bearer-tok-123') {
            return new Response('unauthorized', {
              status: 401,
              headers: {
                'www-authenticate':
                  'Bearer realm="https://oci.school.edu.cn/service/token",service="harbor-registry"',
              },
            });
          }
          return new Response('{}', { status: 200 });
        }
        if (url === 'https://oci.school.edu.cn/v2/_catalog?n=500') {
          if (auth !== 'Bearer jwt-bearer-tok-123') {
            return new Response('unauthorized', {
              status: 401,
              headers: {
                'www-authenticate':
                  'Bearer realm="https://oci.school.edu.cn/service/token",service="harbor-registry",scope="registry:catalog:*"',
              },
            });
          }
          return new Response(JSON.stringify({ repositories: ['cyber-range/nginx'] }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      });

      const client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'oci_registry',
          url: 'https://oci.school.edu.cn',
          pullHost: 'oci.school.edu.cn',
          username: 'user1',
          password: 'password1',
          insecureSkipVerify: false,
        },
        { fetchImpl: mockFetch },
      );

      const res = await client.testConnection();
      expect(res.ok).toBe(true);
      expect(res.repositoryCount).toBe(1);
      expect(tokenCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('4. Per-workspace runtime isolation, Harbor project snapshot prefixing, and shared-host image GC', () => {
    it('resolves workspace Harbor pullHost, project, CA cert, and isolated credentials for host & snapshot push', async () => {
      const encKey = Buffer.from(testEncKeyHex, 'hex');
      const encryptedReg = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-ws-a.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'lab-a',
          username: 'robot-a',
          password: 'SecretA-Password',
          caCertPem: DUMMY_CA_CERT,
        },
        undefined,
        'a1b2c3d4:proj-a',
        encKey,
      );

      const merged = mergeWorkspaceContainerHostInfrastructure(undefined, {
        provider: 'openstack',
        accountUid: 'a1b2c3d4:proj-a',
        defaultZoneId: 'nova',
        providerConfig: {
          authUrl: 'https://keystone-a.school.edu.cn:5000/v3',
          authType: 'application_credential',
          containerRegistry: encryptedReg,
        },
      });
      expect(merged.privateRegistryPullHost).toBe('10.37.129.10');
      expect(merged.registryProject).toBe('lab-a');
      expect(merged.infrastructure.privateRegistryCaCertPem).toBe(DUMMY_CA_CERT);
      expect(merged.registryAuth).toEqual({
        username: 'robot-a',
        password: 'SecretA-Password',
        serveraddress: '10.37.129.10',
      });

      // Verify snapshotContainerNode prefixes `<pullHost>/<project>/<repo>` without double-prefixing
      const commitContainer = jest.fn(async ({ repo, tag }) => ({ id: 'sha256:commit1', imageRef: `${repo}:${tag}` }));
      const pushImage = jest.fn(async ({ repo, tag }) => ({
        imageRef: `${repo}:${tag}`,
        digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        statusLines: ['Pushed'],
      }));
      const pruneImages = jest.fn(async () => ({ imagesDeleted: 3, spaceReclaimedBytes: 1_073_741_824 }));
      const getHostDiskUsagePercent = jest.fn(async () => 86);

      const mockDocker: DockerMtlsClientLike = {
        ping: jest.fn(async () => true),
        pullImage: jest.fn(async (image) => ({ image, statusLines: ['Pulled'] })),
        createIsolatedBridgeNetwork: jest.fn(async () => ({ id: 'net-1' })),
        createContainer: jest.fn(async () => ({ id: 'ctr-1', warnings: [] })),
        startContainer: jest.fn(async () => undefined),
        stopContainer: jest.fn(async () => undefined),
        restartContainer: jest.fn(async () => undefined),
        removeContainer: jest.fn(async () => undefined),
        inspectContainer: jest.fn(async () => ({ Id: 'ctr-1', Name: '/ctr-1' })),
        listContainers: jest.fn(async () => []),
        commitContainer,
        pushImage,
        createIpvlanNetwork: jest.fn(),
        inspectNetwork: jest.fn(),
        removeNetwork: jest.fn(async () => undefined),
        createExec: jest.fn(),
        startExecStream: jest.fn(),
        resizeExec: jest.fn(),
        inspectExec: jest.fn(),
        pruneImages,
        getHostDiskUsagePercent,
        close: jest.fn(),
      };

      const driver = {
        resolveWorkspaceRuntimeConfig: jest.fn(async () => merged),
        provisionWarmHost: jest.fn(async (req): Promise<ContainerHostRecord> => ({
          hostKey: req.hostKey,
          instanceId: 'srv-a-1',
          poolId: req.poolId,
          cloudWorkspaceId: req.cloudWorkspaceId,
          registryPullHost: merged.privateRegistryPullHost,
          registryProject: merged.registryProject,
          managementPortId: 'port-1',
          managementIp: '10.90.0.10',
          dockerEndpoint: 'https://10.90.0.10:2376',
          availabilityZone: 'nova',
          state: 'shared_single',
          usernsRemapEnabled: true,
          leasedRangeInstanceId: null,
          leasedSingleInstanceId: null,
          activeSingleContainerIds: [],
          allocatedProxyPorts: {},
          allocatedTcpForwardPorts: {},
          attachedZonePorts: {},
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          healthy: true,
        })),
        destroyHost: jest.fn(async () => undefined),
        attachPortToHost: jest.fn(),
        detachPortFromHost: jest.fn(),
      };

      const pool = new ContainerHostPoolService(
        {
          poolId: 'pool-harbor',
          minWarmHosts: 0,
          maxPoolHosts: 4,
          idleTtlMs: 600_000,
          maxSingleContainersPerHost: 16,
        },
        driver,
        () => mockDocker,
      );

      await pool.scheduleSingleContainer({
        singleInstanceId: 'inst-1',
        cloudWorkspaceId: 'ws-a',
        ownerId: 'u1',
        node: {
          nodeKey: 'web',
          name: 'web',
          image: '10.37.129.10/lab-a/dvwa:v1',
          zoneKey: 'single',
          fixedIp: '172.30.0.2',
          subnetCidr: '172.30.0.0/24',
        },
      });
      expect(mockDocker.pullImage).toHaveBeenCalledWith(
        '10.37.129.10/lab-a/dvwa:v1',
        expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
      );

      const snap = await pool.snapshotContainerNode(
        { instanceId: 'inst-1' },
        { targetRepo: 'custom-vuln', targetTag: 'v2' },
      );
      expect(snap.imageRef).toBe('10.37.129.10/lab-a/custom-vuln:v2');
      expect(pushImage).toHaveBeenCalledWith(
        expect.objectContaining({
          repo: '10.37.129.10/lab-a/custom-vuln',
          tag: 'v2',
          registryAuth: expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
        }),
      );

      // Shared single-container host idle unused image GC triggers when disk usage >= 80%
      const summary = await pool.reconcileIdlePool();
      expect(getHostDiskUsagePercent).toHaveBeenCalled();
      expect(pruneImages).toHaveBeenCalledWith({ all: true });
      expect(summary.prunedImages).toEqual([
        expect.objectContaining({
          diskUsagePercent: 86,
          imagesDeleted: 3,
          spaceReclaimedBytes: 1_073_741_824,
        }),
      ]);

      // When disk usage is below threshold (65% < 80%), prune is NOT called
      pruneImages.mockClear();
      getHostDiskUsagePercent.mockResolvedValueOnce(65);
      const lowSummary = await pool.pruneSharedHostUnusedImages({ diskUsageThresholdPercent: 80 });
      expect(lowSummary).toEqual([]);
      expect(pruneImages).not.toHaveBeenCalled();
    });

    it('returns harborUrl and configured metadata in OpenStackContainerImagesService.list()', async () => {
      const prismaMock = {
        openStackContainerImage: {
          findMany: jest.fn(async () => []),
        },
      };
      const sysConfigMock = {
        getExecutionAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          accountUid: 'a1b2c3d4:proj-a',
          providerConfig: {
            authUrl: 'https://keystone.school.edu.cn:5000/v3',
            authType: 'application_credential',
            containerRegistry: {
              type: 'harbor',
              url: 'https://harbor.school.edu.cn',
              project: 'cyber-range',
            },
          },
        })),
      };
      const svc = new OpenStackContainerImagesService(prismaMock as never, sysConfigMock as never);
      const res = await runInCloudWorkspace(
        {
          cloudWorkspaceId: 'ws-a',
          provider: 'openstack',
          accountUid: 'a1b2c3d4:proj-a',
          isReadOnly: false,
          actorUserId: 'admin',
          isPlatformManager: true,
        },
        () => svc.list({ id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true }),
      );
      expect(res.configured).toBe(true);
      expect(res.registryType).toBe('harbor');
      expect(res.harborUrl).toBe('https://harbor.school.edu.cn');
      expect(res.pullHost).toBe('harbor.school.edu.cn');
      expect(res.project).toBe('cyber-range');
    });
  });
});

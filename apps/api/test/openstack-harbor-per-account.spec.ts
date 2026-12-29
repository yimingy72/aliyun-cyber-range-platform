import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import * as openStackHealthPatrol from '../src/admin/openstack-health-patrol';
import {
  maskOpenStackProviderConfigForView,
  redactCloudAccountAuditPayload,
  sanitizeOpenStackProviderConfig,
} from '../src/admin/openstack-types';
import { PlatformContainerImagesService } from '../src/admin/platform-container-images.service';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { extractRegistryHostPort, rewritePrivateRegistryImageRef } from '../src/container-runtime';
import { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import {
  ContainerRegistryClient,
  decryptContainerRegistryPassword,
  encryptContainerRegistryConfigSecrets,
  parseWwwAuthenticateHeader,
} from '../src/container-runtime/container-registry-client';
import type { ContainerHostRecord } from '../src/container-runtime/container-runtime.types';
import {
  buildContainerHostCloudInitUserData,
  mergeWorkspaceContainerHostInfrastructure,
} from '../src/container-runtime/openstack-container-host-driver';
import { saveEnv } from './support/aliyun-harness';
import { createFakeDockerClient, makeContainerHostRecord as mkHost } from './support/docker-harness';
import { jsonResponse, VALID_TEST_CA_CERT } from './support/openstack-harness';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const makeHostRecord = (o: Partial<ContainerHostRecord>) =>
  mkHost(o.hostKey ?? 'single-1', o.state ?? 'shared_single', {
    instanceId: 'srv-1',
    poolId: 'pool-harbor',
    cloudWorkspaceId: 'ws-a',
    registryPullHost: '10.37.129.10',
    registryProject: 'lab-a',
    managementPortId: 'port-1',
    managementIp: '10.90.0.10',
    dockerEndpoint: 'https://10.90.0.10:2376',
    ...o,
  });
const regClient = (cfg: Record<string, unknown>, fetchImpl: typeof fetch) =>
  new ContainerRegistryClient(
    {
      source: 'workspace',
      type: 'harbor',
      url: 'https://harbor.school.edu.cn',
      pullHost: 'harbor.school.edu.cn',
      project: 'cyber-range',
      insecureSkipVerify: false,
      ...cfg,
    } as any,
    { fetchImpl },
  );

describe('Per-OpenStack Cloud Account Harbor / OCI Registry Architecture', () => {
  const restoreEnc = saveEnv('CLOUD_CREDENTIALS_ENCRYPTION_KEY');
  const testEncKeyHex = randomBytes(32).toString('hex');
  const baseCfg = {
    authUrl: 'https://keystone.school.edu.cn:5000/v3',
    authType: 'application_credential' as const,
  };

  beforeEach(() => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = testEncKeyHex;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => restoreEnc());

  it('removes built-in registry from compose/Caddy, sanitizes Harbor config, encrypts at rest, blocks Origin-change reuse & strips deleted workspace secrets', async () => {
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
    ])
      expect(await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')).not.toContain(
        'reverse_proxy registry:5000',
      );

    expect(
      sanitizeOpenStackProviderConfig({
        ...baseCfg,
        containerRegistry: {
          type: 'harbor',
          url: 'https://harbor.school.edu.cn/',
          pullHost: '10.37.129.10:443',
          username: 'robot$cyber-range+platform',
          password: 'super-secret-password',
          caCertPem: VALID_TEST_CA_CERT,
        },
      }).containerRegistry,
    ).toEqual({
      type: 'harbor',
      url: 'https://harbor.school.edu.cn',
      pullHost: '10.37.129.10',
      project: 'cyber-range',
      username: 'robot$cyber-range+platform',
      password: 'super-secret-password',
      caCertPem: VALID_TEST_CA_CERT,
      insecureSkipVerify: false,
    });

    for (const url of [
      'http://127.0.0.1:5000',
      'https://localhost:8443',
      'http://169.254.169.254/latest',
      'http://[::1]:5000',
      'http://registry:5000',
      'https://admin:pass@harbor.school.edu.cn',
      'https://harbor.school.edu.cn\r\nX-Injected: 1',
      'ftp://harbor.school.edu.cn',
    ])
      expect(() => sanitizeOpenStackProviderConfig({ ...baseCfg, containerRegistry: { url } })).toThrow();
    expect(() =>
      sanitizeOpenStackProviderConfig({
        ...baseCfg,
        containerRegistry: { url: 'https://harbor.school.edu.cn', project: 'INVALID_UPPER' },
      }),
    ).toThrow();
    for (const pullHost of ['127.0.0.1:5000', '..', '.evil.com', 'evil.com.', 'a..b.com', 'harbor/sub'])
      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', pullHost },
        }),
      ).toThrow();
    for (const caCertPem of [
      '-----BEGIN CERTIFICATE-----\nMIIB_FAKE_NOT_REAL_X509\n-----END CERTIFICATE-----',
      `${VALID_TEST_CA_CERT}\nINJECTED_TRAILER`,
    ])
      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', caCertPem },
        }),
      ).toThrow();
    expect(() =>
      buildContainerHostCloudInitUserData({
        poolId: 'pool-1',
        hostKey: 'chost-1',
        bootstrapToken: 'tok-1234567890123456',
        bootstrapEndpointUrl:
          'https://platform.school.edu.cn/api/internal/openstack/container-hosts/bootstrap-tls',
        dockerTlsCaCertPem: VALID_TEST_CA_CERT,
        dockerTlsPort: 2376,
        dockerMtu: 1400,
        usernsRemapRequired: true,
        privateRegistryEndpoint: '..',
        privateRegistryCaCertPem: VALID_TEST_CA_CERT,
      }),
    ).toThrow();

    const encKey = Buffer.from(testEncKeyHex, 'hex'),
      regBase = {
        type: 'harbor' as const,
        url: 'https://harbor-a.school.edu.cn',
        project: 'cyber-range',
        username: 'robot-a',
      };
    const encrypted = encryptContainerRegistryConfigSecrets(
      { ...regBase, password: 'HarborSecretA!99' },
      undefined,
      'aaa11111:proj-a',
      encKey,
    );
    expect([encrypted?.password, encrypted?.encryptedPassword]).toEqual([
      undefined,
      expect.stringMatching(/^cloud-credential:v1:/),
    ]);
    expect(JSON.stringify(encrypted)).not.toContain('HarborSecretA!99');

    const preserved = encryptContainerRegistryConfigSecrets(regBase, encrypted, 'aaa11111:proj-a', encKey);
    expect([
      preserved?.encryptedPassword,
      decryptContainerRegistryPassword(preserved, 'aaa11111:proj-a'),
    ]).toEqual([encrypted?.encryptedPassword, 'HarborSecretA!99']);
    for (const url of ['https://evil-harbor.school.edu.cn', 'https://harbor-a.school.edu.cn:8443'])
      expect(
        encryptContainerRegistryConfigSecrets({ ...regBase, url }, encrypted, 'aaa11111:proj-a', encKey)
          ?.encryptedPassword,
      ).toBeUndefined();
    expect(() => decryptContainerRegistryPassword(preserved, 'bbb22222:proj-b')).toThrow(/无法解密/);

    const masked = maskOpenStackProviderConfigForView({ ...baseCfg, containerRegistry: preserved });
    expect([
      masked?.containerRegistry?.hasPassword,
      masked?.containerRegistry?.password,
      masked?.containerRegistry?.encryptedPassword,
    ]).toEqual([true, undefined, undefined]);
    expect(
      JSON.stringify(
        redactCloudAccountAuditPayload({
          accessKeySecret: 'os-secret',
          providerConfig: {
            ...baseCfg,
            containerRegistry: { url: 'https://harbor.school.edu.cn', password: 'HarborSecretA!99' },
          },
        }),
      ),
    ).not.toMatch(/HarborSecretA!99|os-secret/);

    const prismaMock = {
      cloudAccountContext: {
        findUnique: jest.fn(async () => ({
          id: 'ctx-1',
          provider: 'openstack',
          status: 'ready',
          accountUid: 'aaa11111:proj-a',
          cloudWorkspaceId: 'ws-a',
          providerConfig: { ...baseCfg, containerRegistry: encrypted },
        })),
      },
      cloudWorkspace: { findUnique: jest.fn(async () => ({ archivedAt: null })) },
    };
    const ctxSvc = new CloudAccountContextsService(prismaMock as never);
    await expect(
      ctxSvc.testOpenStackRegistryConnection({
        cloudAccountContextId: 'ctx-1',
        containerRegistry: { ...regBase, url: 'https://attacker-collector.school.edu.cn' },
      }),
    ).rejects.toThrow(/修改容器镜像仓库地址后请重新输入密码/);
    prismaMock.cloudWorkspace.findUnique.mockResolvedValueOnce({ archivedAt: new Date() } as never);
    const connSpy = jest
      .spyOn(ContainerRegistryClient.prototype, 'testConnection')
      .mockResolvedValueOnce({
        ok: true,
        type: 'harbor',
        url: regBase.url,
        pullHost: 'harbor-a.school.edu.cn',
        project: 'cyber-range',
        message: 'ok',
      });
    await ctxSvc.testOpenStackRegistryConnection({
      cloudAccountContextId: 'ctx-1',
      containerRegistry: regBase,
    });
    expect(
      (connSpy.mock.instances[0] as unknown as { config: { password?: string } }).config.password,
    ).toBeUndefined();

    const updatedConfigs: unknown[] = [],
      wsRow = {
        id: 'ws-del',
        displayName: 'Old OS',
        provider: 'openstack',
        accountUid: 'aaa11111:proj-a',
        isReadOnly: false,
        archivedAt: new Date(),
      };
    const tx = {
      $executeRaw: jest.fn(async () => 0),
      platformUser: {
        findUnique: jest.fn(async () => ({
          id: 'admin-1',
          username: 'admin',
          role: 'admin',
          isPlatformManager: true,
          selectedCloudWorkspaceId: 'ws-other',
        })),
        findFirst: jest.fn(async () => null),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      cloudWorkspace: {
        findUnique: jest.fn(async () => wsRow),
        findUniqueOrThrow: jest.fn(async () => wsRow),
        update: jest.fn(async () => ({})),
      },
      cloudAccountContext: {
        findMany: jest.fn(async () => [
          {
            id: 'ctx-del',
            accessKeyId: 'ak-1',
            providerConfig: {
              ...baseCfg,
              containerRegistry: {
                type: 'harbor',
                url: 'https://harbor.school.edu.cn',
                encryptedPassword: 'cloud-credential:v1:secret-cipher',
              },
            },
          },
        ]),
        updateMany: jest.fn(async () => ({ count: 1 })),
        update: jest.fn(async (a: { data: { providerConfig: unknown } }) => {
          updatedConfigs.push(a.data.providerConfig);
          return {};
        }),
      },
      systemCloudConfig: { findUnique: jest.fn(async () => null) },
    };
    await new CloudWorkspacesService({ ...tx, $transaction: jest.fn((fn: any) => fn(tx)) } as never).remove(
      { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
      'ws-del',
    );
    expect(updatedConfigs).toHaveLength(1);
    expect(JSON.stringify(updatedConfigs[0])).not.toMatch(/encryptedPassword|secret-cipher/);
  });

  it('supports Harbor v2 API, OCI v2 Bearer exchange, same-origin realm lock, 404 fail-closed, and 10 MiB body cap', async () => {
    const secret = 'HarborSuperSecret#42',
      seenAuth: string[] = [];
    const harborClient = regClient(
      {
        pullHost: '10.37.129.10',
        username: 'robot$cyber-range+platform',
        password: secret,
        harborUiUrl: 'https://harbor.school.edu.cn',
      },
      jest.fn(async (input, init) => {
        const u = String(input),
          a = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (a) seenAuth.push(a);
        if (u.endsWith('/api/v2.0/health')) return jsonResponse({ status: 'healthy' });
        if (u.endsWith('/api/v2.0/systeminfo')) return jsonResponse({ harbor_version: 'v2.11.1' });
        if (u.endsWith('/api/v2.0/projects/cyber-range'))
          return jsonResponse({ project_id: 1, name: 'cyber-range' });
        if (u.includes('/projects/cyber-range/repositories?'))
          return jsonResponse([{ name: 'cyber-range/web/dvwa' }], 200, { 'x-total-count': '1' });
        if (u.includes('/repositories/web%252Fdvwa/artifacts'))
          return jsonResponse([
            { digest: `sha256:${'a'.repeat(64)}`, size: 52428800, tags: [{ name: 'v1.0' }] },
          ]);
        return new Response('not found', { status: 404 });
      }) as never,
    );
    expect(await harborClient.testConnection()).toMatchObject({
      ok: true,
      version: 'v2.11.1',
      repositoryCount: 1,
    });
    expect(seenAuth.length).toBeGreaterThan(0);
    expect((await harborClient.listCatalogImages()).images).toEqual([
      {
        repository: 'cyber-range/web/dvwa',
        tag: 'v1.0',
        digest: `sha256:${'a'.repeat(64)}`,
        sizeBytes: '52428800',
      },
    ]);

    await expect(
      regClient(
        { pullHost: '10.37.129.10', project: 'missing-proj', username: 'admin', password: secret },
        jest.fn(async (i) =>
          String(i).endsWith('/projects/missing-proj')
            ? new Response('not found', { status: 404 })
            : jsonResponse({ status: 'healthy' }),
        ) as never,
      ).testConnection(),
    ).rejects.toThrow(/项目「missing-proj」不存在/);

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
    const ociRes = await regClient(
      {
        type: 'oci_registry',
        url: 'https://oci.school.edu.cn',
        pullHost: 'oci.school.edu.cn',
        username: 'user1',
        password: 'password1',
      },
      jest.fn(async (input, init) => {
        const u = String(input),
          a = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
        if (u.startsWith('https://oci.school.edu.cn/service/token')) {
          tokenCalls.push(u);
          expect(a).toMatch(/^Basic /);
          return jsonResponse({ token: 'jwt-bearer-tok-123' });
        }
        if (a !== 'Bearer jwt-bearer-tok-123')
          return new Response('unauthorized', {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer realm="https://oci.school.edu.cn/service/token",service="harbor-registry"',
            },
          });
        return u.includes('_catalog')
          ? jsonResponse({ repositories: ['cyber-range/nginx'] })
          : jsonResponse({});
      }) as never,
    ).testConnection();
    expect([ociRes.ok, ociRes.repositoryCount, tokenCalls.length >= 1]).toEqual([true, 1, true]);

    for (const badRealm of [
      'https://evil-token.school.edu.cn/service/token',
      'http://oci.school.edu.cn/service/token',
    ]) {
      const sent: string[] = [];
      await expect(
        regClient(
          {
            type: 'oci_registry',
            url: 'https://oci.school.edu.cn',
            pullHost: 'oci.school.edu.cn',
            username: 'u',
            password: 'p',
          },
          jest.fn(async (i) => {
            sent.push(String(i));
            return new Response('unauth', {
              status: 401,
              headers: { 'www-authenticate': `Bearer realm="${badRealm}",service="harbor-registry"` },
            });
          }) as never,
        ).testConnection(),
      ).rejects.toThrow(/同源|跨源/);
      expect(sent).toEqual(['https://oci.school.edu.cn/v2/']);
    }

    const seenCatalog: string[] = [];
    await expect(
      regClient(
        { project: 'missing-proj' },
        jest.fn(async (i) => {
          seenCatalog.push(String(i));
          return new Response('not found', { status: 404 });
        }) as never,
      ).listCatalogImages(),
    ).rejects.toThrow(/项目「missing-proj」不存在/);
    expect(seenCatalog.some((u) => u.includes('/v2/_catalog'))).toBe(false);
    await expect(
      regClient(
        {},
        jest.fn(async () => new Response('x'.repeat(10 * 1024 * 1024 + 1024), { status: 200 })) as never,
      ).testConnection(),
    ).rejects.toThrow(/10 MiB|安全上限/);
  });

  it('isolates workspace Harbor credentials, prefixes snapshots, runs idle image GC safely, and auto-resolves stale patrol alerts', async () => {
    const encryptedReg = encryptContainerRegistryConfigSecrets(
      {
        type: 'harbor',
        url: 'https://harbor-ws-a.school.edu.cn',
        pullHost: '10.37.129.10',
        project: 'lab-a',
        username: 'robot-a',
        password: 'SecretA-Password',
        caCertPem: VALID_TEST_CA_CERT,
      },
      undefined,
      'a1b2c3d4:proj-a',
      Buffer.from(testEncKeyHex, 'hex'),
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
    expect(merged).toMatchObject({
      privateRegistryPullHost: '10.37.129.10',
      registryProject: 'lab-a',
      registryAuth: { username: 'robot-a', password: 'SecretA-Password', serveraddress: '10.37.129.10' },
    });
    expect(merged.infrastructure.privateRegistryCaCertPem).toBe(VALID_TEST_CA_CERT);

    const { client: mockDocker } = createFakeDockerClient('chost-harbor');
    const pruneImages = jest.fn(async () => ({ imagesDeleted: 3, spaceReclaimedBytes: 1_073_741_824 })),
      getHostDiskUsagePercent = jest.fn(async () => 86);
    mockDocker.pruneImages = pruneImages;
    mockDocker.getHostDiskUsagePercent = getHostDiskUsagePercent;
    const driver = {
      resolveWorkspaceRuntimeConfig: jest.fn(async () => merged),
      provisionWarmHost: jest.fn(async (req) =>
        makeHostRecord({
          hostKey: req.hostKey,
          instanceId: 'srv-a-1',
          poolId: req.poolId,
          cloudWorkspaceId: req.cloudWorkspaceId,
        }),
      ),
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
    expect(
      (
        await pool.snapshotContainerNode(
          { instanceId: 'inst-1' },
          { targetRepo: 'custom-vuln', targetTag: 'v2' },
        )
      ).imageRef,
    ).toBe('10.37.129.10/lab-a/custom-vuln:v2');
    expect(mockDocker.pushImage).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: '10.37.129.10/lab-a/custom-vuln',
        tag: 'v2',
        registryAuth: expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
      }),
    );

    const summary = await pool.reconcileIdlePool();
    expect(getHostDiskUsagePercent).toHaveBeenCalledWith(
      expect.objectContaining({
        registryAuth: expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
      }),
    );
    expect(pruneImages).toHaveBeenCalledWith(
      expect.objectContaining({
        all: true,
        until: '1h',
        preserveImages: [expect.stringContaining('alpine:3.20')],
      }),
    );
    expect(summary.prunedImages).toEqual([
      expect.objectContaining({ diskUsagePercent: 86, imagesDeleted: 3, spaceReclaimedBytes: 1_073_741_824 }),
    ]);

    pruneImages.mockClear();
    getHostDiskUsagePercent.mockResolvedValueOnce(65);
    expect(await pool.pruneSharedHostUnusedImages({ diskUsageThresholdPercent: 80 })).toEqual([]);
    expect(pruneImages).not.toHaveBeenCalled();

    let releasePull!: () => void;
    (mockDocker.pullImage as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((r) => {
          releasePull = () => r({ image: '10.37.129.10/lab-a/dvwa:v2', statusLines: [] });
        }),
    );
    const pending = pool.scheduleSingleContainer({
      singleInstanceId: 'inst-2',
      cloudWorkspaceId: 'ws-a',
      ownerId: 'u2',
      node: {
        nodeKey: 'web2',
        name: 'web2',
        image: '10.37.129.10/lab-a/dvwa:v2',
        zoneKey: 'single',
        fixedIp: '172.30.0.3',
        subnetCidr: '172.30.0.0/24',
      },
    });
    await new Promise((r) => setImmediate(r));
    expect(await pool.pruneSharedHostUnusedImages({ force: true, cloudWorkspaceId: 'ws-a' })).toEqual([]);
    expect(pruneImages).not.toHaveBeenCalled();
    releasePull();
    await pending;

    const factoryPullHosts: Array<string | undefined> = [];
    const dynPool = new ContainerHostPoolService(
      {
        poolId: 'pool-sync',
        minWarmHosts: 0,
        maxPoolHosts: 4,
        idleTtlMs: 600_000,
        maxSingleContainersPerHost: 16,
      },
      {
        ...driver,
        resolveWorkspaceRuntimeConfig: jest.fn(async () => ({
          ...merged,
          privateRegistryPullHost: '10.37.129.20',
          registryProject: 'lab-b',
        })),
      },
      (h) => {
        factoryPullHosts.push(h.registryPullHost);
        return mockDocker;
      },
    );
    dynPool.registerHost(makeHostRecord({ poolId: 'pool-sync', instanceId: 'srv-sync-1' }));
    await dynPool.scheduleSingleContainer({
      singleInstanceId: 'inst-sync',
      cloudWorkspaceId: 'ws-a',
      ownerId: 'u3',
      node: {
        nodeKey: 'web3',
        name: 'web3',
        image: '10.37.129.20/lab-b/dvwa:v1',
        zoneKey: 'single',
        fixedIp: '172.30.0.4',
        subnetCidr: '172.30.0.0/24',
      },
    });
    expect(factoryPullHosts).toEqual(['10.37.129.20']);

    jest
      .spyOn(openStackHealthPatrol, 'probeOpenStackWorkspaceHealth')
      .mockResolvedValueOnce({
        regionId: 'RegionOne',
        keystoneAvailable: true,
        swiftConfigured: false,
        registryConfigured: false,
        checks: [],
      });
    const resolvedIds: string[] = [],
      pruneMock = jest.fn(async () => []);
    const alertsSvc = new ResourceAlertsService(
      {} as never,
      {} as never,
      {
        list: jest.fn(async () => [
          {
            id: 'alert-reg-1',
            type: 'openstack_health',
            provider: 'openstack',
            accountUid: 'a1b2c3d4:proj-a',
            regionId: 'RegionOne',
            resourceId: 'openstack-health:endpoint:container_registry',
            status: 'pending',
          },
        ]),
        observe: jest.fn(),
        resolve: jest.fn(async (id: string) => {
          resolvedIds.push(id);
        }),
      } as never,
      {} as never,
      { pruneSharedHostUnusedImages: pruneMock } as never,
    );
    expect(
      (
        await alertsSvc.patrolOpenStackHealth({
          provider: 'openstack',
          accountUid: 'a1b2c3d4:proj-a',
          defaultRegion: 'RegionOne',
          defaultZoneId: 'nova',
          accessKeyId: 'ak',
          accessKeySecret: 'sk',
        } as never)
      ).alertsResolved,
    ).toBe(1);
    expect([resolvedIds, pruneMock.mock.calls.length]).toEqual([['alert-reg-1'], 1]);
  });

  it('enforces container image visibility, blocks forged digests/non-admin registry deletion/SSRF, and paginates OCI v2 Link headers', async () => {
    const restoreRegEnv = saveEnv('OPENSTACK_REGISTRY_URL', 'OPENSTACK_PRIVATE_REGISTRY_PULL_HOST');
    process.env.OPENSTACK_REGISTRY_URL = 'https://registry:5000';
    process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST = '10.37.129.2:5050';
    try {
      expect([
        rewritePrivateRegistryImageRef('registry:5000/lab/alpine-web:v1'),
        rewritePrivateRegistryImageRef('docker.io/library/nginx:alpine'),
        extractRegistryHostPort('10.37.129.2:5050'),
        extractRegistryHostPort('https://registry.internal:5000/v2'),
        extractRegistryHostPort('[::1]:5050'),
      ]).toEqual([
        '10.37.129.2:5050/lab/alpine-web:v1',
        'docker.io/library/nginx:alpine',
        '10.37.129.2:5050',
        'registry.internal:5000',
        '[::1]:5050',
      ]);
      for (const bad of [
        'ftp://10.0.0.1:5000',
        'user:pass@10.37.129.2:5050',
        '10.37.129.2:5050?foo=bar',
        '10.37.129.2:99999',
        '10.37.129.2:0',
        'javascript:alert(1)',
        '10.37.129.2 5050',
      ])
        expect(extractRegistryHostPort(bad)).toBeNull();

      const admin = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true },
        alice = { id: 'user-a', username: 'alice', role: 'user' as const, isPlatformManager: false },
        bob = { id: 'user-b', username: 'bob', role: 'user' as const, isPlatformManager: false };
      const sharedDigest = `sha256:${'a'.repeat(64)}`,
        uniqueDigest = `sha256:${'b'.repeat(64)}`;
      const mkImg = (id: string, repository: string, tag: string, o: Record<string, unknown> = {}) => ({
        id,
        cloudWorkspaceId: 'ws-sec',
        registryUrl: 'https://registry.school.edu.cn:5000',
        repository,
        tag,
        imageReference: `registry:5000/${repository}:${tag}`,
        digest: sharedDigest,
        sizeBytes: '100',
        displayName: id,
        description: null,
        sourceType: 'registry_sync',
        ownerUserId: admin.id,
        visibility: 'platform',
        lastSyncedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...o,
      });
      const rows: any[] = [
        mkImg('img-plat', 'lab/web', 'v1'),
        mkImg('img-plat-2', 'lab/web', 'latest'),
        mkImg('img-unique', 'lab/solo', 'v1', { digest: uniqueDigest }),
        mkImg('img-priv-b', 'bob/secret', 'latest', {
          digest: null,
          sizeBytes: null,
          sourceType: 'manual',
          ownerUserId: bob.id,
          visibility: 'private',
        }),
      ];
      const prismaMock = {
        openStackContainerImage: {
          findMany: jest.fn(async ({ where }: any) =>
            rows.filter(
              (r) =>
                (!where?.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId) &&
                (!where?.repository || r.repository === where.repository) &&
                (!where?.digest || r.digest === where.digest) &&
                (!where?.id?.not || r.id !== where.id.not) &&
                (where?.visibility
                  ? r.visibility === where.visibility
                  : where?.OR
                    ? where.OR.some(
                        (c: any) =>
                          (c.visibility && r.visibility === c.visibility) ||
                          (c.ownerUserId && r.ownerUserId === c.ownerUserId),
                      )
                    : true),
            ),
          ),
          findUnique: jest.fn(
            async ({ where }: any) =>
              rows.find(
                (r) =>
                  r.repository === where.cloudWorkspaceId_repository_tag.repository &&
                  r.tag === where.cloudWorkspaceId_repository_tag.tag,
              ) ?? null,
          ),
          findFirst: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
          upsert: jest.fn(async ({ create }: any) => {
            const row = {
              id: `img-${rows.length + 1}`,
              ...create,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            rows.push(row);
            return row;
          }),
          deleteMany: jest.fn(async ({ where }: any) => {
            const i = rows.findIndex((r) => r.id === where.id);
            if (i >= 0) rows.splice(i, 1);
            return { count: i >= 0 ? 1 : 0 };
          }),
        },
      };
      const sysCfg = {
        getExecutionAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          accountUid: 'sec:proj',
          providerConfig: {
            containerRegistry: {
              type: 'harbor',
              url: 'https://registry.school.edu.cn:5000',
              pullHost: '10.37.129.2:5050',
              project: 'cyber-range',
            },
          },
        })),
      };
      const deletedUrls: string[] = [];
      const delFetch: typeof fetch = jest.fn(async (input, init) =>
        init?.method === 'DELETE'
          ? (deletedUrls.push(String(input)), new Response(null, { status: 202 }))
          : jsonResponse({}),
      );

      await runInCloudWorkspace(
        {
          cloudWorkspaceId: 'ws-sec',
          provider: 'openstack',
          accountUid: 'sec:proj',
          actorUserId: 'admin-1',
          isPlatformManager: true,
        },
        async () => {
          const svc = new OpenStackContainerImagesService(prismaMock as any, sysCfg as any);
          const listRes = await svc.list(admin);
          expect(listRes).toMatchObject({
            configured: true,
            registryType: 'harbor',
            harborUrl: 'https://registry.school.edu.cn:5000',
            pullHost: '10.37.129.2:5050',
            project: 'cyber-range',
          });
          expect([
            listRes.items[0].imageReference,
            (await svc.list(undefined)).items.map((i) => i.id),
          ]).toEqual(['10.37.129.2:5050/lab/web:v1', ['img-plat', 'img-plat-2', 'img-unique']]);
          const platSvc = new PlatformContainerImagesService(prismaMock as any, undefined, svc);
          expect([
            (await platSvc.list(alice)).items.map((i) => i.id),
            (await platSvc.list(bob)).items.map((i) => i.id),
          ]).toEqual([
            ['img-plat', 'img-plat-2', 'img-unique'],
            ['img-plat', 'img-plat-2', 'img-unique', 'img-priv-b'],
          ]);

          await expect(
            svc.register({ repository: 'bob/secret', tag: 'latest', visibility: 'private' }, alice),
          ).rejects.toThrow(ForbiddenException);
          await expect(
            svc.register({ repository: 'lab/web', tag: 'v1', visibility: 'private' }, alice),
          ).rejects.toThrow(ForbiddenException);
          await expect(
            svc.register(
              {
                repository: 'alice/app',
                tag: 'v1',
                registryUrl: 'https://evil.attacker.tld:5000',
                visibility: 'private',
              },
              alice,
            ),
          ).rejects.toThrow(BadRequestException);
          await expect(
            svc.register(
              { repository: 'alice/app', tag: 'v1', digest: '../etc/passwd', visibility: 'private' },
              alice,
            ),
          ).rejects.toThrow(BadRequestException);

          const forged = await svc.register(
            { repository: 'lab/web', tag: 'forged', digest: sharedDigest },
            alice,
          );
          expect(forged.digest).toBeNull();
          await expect(
            svc.remove(forged.id, alice, { deleteFromRegistry: true, fetchImpl: delFetch }),
          ).rejects.toThrow(ForbiddenException);
          const manual = await svc.register(
            { repository: 'lab/manual', tag: 'v1', digest: uniqueDigest },
            admin,
          );
          expect([
            (await svc.remove(manual.id, admin, { deleteFromRegistry: true, fetchImpl: delFetch }))
              .deletedFromRegistry,
            (await svc.remove('img-plat', admin, { deleteFromRegistry: true, fetchImpl: delFetch }))
              .deletedFromRegistry,
            (await svc.remove('img-unique', admin, { deleteFromRegistry: true, fetchImpl: delFetch }))
              .deletedFromRegistry,
            deletedUrls.length,
          ]).toEqual([false, false, true, 1]);
        },
      );

      const linkFetch = jest.fn(async (input: any) => {
        const u = new URL(
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          ),
          pq = `${u.pathname}${u.search}`;
        if (pq === '/v2/_catalog?n=500')
          return jsonResponse({ repositories: ['team/app1'] }, 200, {
            Link: '</v2/_catalog?last=team%2Fapp1&n=500>; rel="next"',
          });
        if (pq === '/v2/_catalog?last=team%2Fapp1&n=500')
          return jsonResponse({ repositories: ['team/app2'] });
        if (pq === '/v2/team/app1/tags/list')
          return jsonResponse({ tags: ['v1'] }, 200, {
            Link: '<https://registry.school.edu.cn/v2/team/app1/tags/list?last=v1>; rel="next"',
          });
        if (pq === '/v2/team/app1/tags/list?last=v1') return jsonResponse({ tags: ['v2'] });
        if (pq === '/v2/team/app2/tags/list') return jsonResponse({ tags: ['latest'] });
        if (u.pathname.includes('/manifests/'))
          return new Response(null, {
            status: 200,
            headers: { 'docker-content-digest': 'sha256:abc123', 'content-length': '1024' },
          });
        throw new Error(`Unexpected OCI v2 request: ${pq}`);
      });
      expect(
        (
          await regClient(
            {
              type: 'oci_registry',
              url: 'https://registry.school.edu.cn',
              pullHost: 'registry.school.edu.cn',
            },
            linkFetch as never,
          ).listCatalogImages()
        ).images.map((i) => `${i.repository}:${i.tag}`),
      ).toEqual(['team/app1:v1', 'team/app1:v2', 'team/app2:latest']);
      await expect(
        regClient(
          { type: 'oci_registry', url: 'https://registry.school.edu.cn', pullHost: 'registry.school.edu.cn' },
          jest.fn(async () =>
            jsonResponse({ repositories: ['team/app1'] }, 200, {
              Link: '<http://169.254.169.254/v2/_catalog>; rel="next"',
            }),
          ) as never,
        ).listCatalogImages(),
      ).rejects.toThrow(BadRequestException);
    } finally {
      restoreRegEnv();
    }
  });
});

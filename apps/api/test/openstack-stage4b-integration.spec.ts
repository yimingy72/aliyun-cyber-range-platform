import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { OpenStackClient } from '../src/admin/openstack-client';
import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import { sanitizeOpenStackProviderConfig } from '../src/admin/openstack-types';
import { PlatformBackupService } from '../src/admin/platform-backup.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  ContainerExecTerminalService,
  ContainerHostBootstrapController,
  ContainerHostPoolPersistenceService,
  ContainerRuntimeController,
  HostBootstrapTokenService,
} from '../src/container-runtime';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-stage4b',
  provider: 'openstack' as const,
  accountUid: 'abcd1234:11111111-1111-4111-8111-111111111111',
  isPlatformManager: true,
  actorUserId: 'admin-1',
};

describe('OpenStack Stage 4B container integration, registry, backup, endpointOverrides, and NTP skew', () => {
  it('honors endpointOverrides, blocks metadata SSRF & HTTPS downgrade, and detects NTP clock skew > 30s', async () => {
    // Reject metadata SSRF in sanitizeOpenStackProviderConfig
    expect(() =>
      sanitizeOpenStackProviderConfig({
        authUrl: 'https://keystone.internal:5000/v3',
        authType: 'application_credential',
        endpointOverrides: {
          compute: 'http://169.254.169.254/latest/meta-data',
        },
      }),
    ).toThrow();

    // Reject HTTPS -> HTTP downgrade without endpointInterface='internal'
    expect(() =>
      sanitizeOpenStackProviderConfig({
        authUrl: 'https://keystone.internal:5000/v3',
        authType: 'application_credential',
        endpointOverrides: {
          compute: 'http://nova.internal:8774/v2.1',
        },
      }),
    ).toThrow(/downgrade/i);

    // Valid override with internal interface passes sanitization
    const sanitized = sanitizeOpenStackProviderConfig({
      authUrl: 'https://keystone.internal:5000/v3',
      authType: 'application_credential',
      endpointInterface: 'internal',
      endpointOverrides: {
        compute: 'https://nova-override.internal:8774/v2.1/',
        objectStore: 'https://swift-override.internal:8080/v1/AUTH_proj',
      },
    });
    expect(sanitized.endpointOverrides).toEqual({
      compute: 'https://nova-override.internal:8774/v2.1',
      objectStore: 'https://swift-override.internal:8080/v1/AUTH_proj',
    });

    // Mock Keystone returning Date header shifted by +120 seconds (> 30s threshold)
    const skewedRemoteDate = new Date(Date.now() + 120_000).toUTCString();
    const calls: string[] = [];
    const fetchMock: typeof fetch = jest.fn(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/auth/tokens')) {
        return new Response(
          JSON.stringify({
            token: {
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              project: { id: '11111111-1111-4111-8111-111111111111', name: 'lab' },
              catalog: [
                {
                  type: 'compute',
                  endpoints: [
                    { interface: 'public', region_id: 'RegionOne', url: 'https://catalog-nova.internal:8774/v2.1' },
                  ],
                },
                {
                  type: 'identity',
                  endpoints: [
                    { interface: 'public', region_id: 'RegionOne', url: 'https://keystone.internal:5000/v3' },
                  ],
                },
              ],
            },
          }),
          {
            status: 201,
            headers: {
              'x-subject-token': 'tok-skew-1',
              date: skewedRemoteDate,
              'content-type': 'application/json',
            },
          },
        );
      }
      if (url.includes('/regions')) {
        return new Response(JSON.stringify({ regions: [{ id: 'RegionOne' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.startsWith('https://nova-override.internal:8774/v2.1/flavors/detail')) {
        return new Response(JSON.stringify({ flavors: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });

    const client = new OpenStackClient({
      authUrl: 'https://keystone.internal:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'app-cred-1',
      accessKeySecret: 'app-secret-1',
      regionId: 'RegionOne',
      endpointOverrides: {
        compute: 'https://nova-override.internal:8774/v2.1',
      },
      fetchImpl: fetchMock,
    });

    const validation = await client.validateCredentials();
    expect(validation.valid).toBe(true);
    expect(typeof validation.clockSkewSeconds).toBe('number');
    expect(Math.abs(validation.clockSkewSeconds!)).toBeGreaterThanOrEqual(115);
    expect(validation.clockSkewWarning).toContain('NTP');

    // Confirm listFlavors uses endpointOverrides.compute instead of catalog URL
    await client.listFlavors('RegionOne');
    expect(calls.some((url) => url.startsWith('https://nova-override.internal:8774/v2.1/flavors/detail'))).toBe(true);
    expect(calls.some((url) => url.includes('catalog-nova.internal'))).toBe(false);
  });

  it('persists container host pool nodes & leases in Prisma and executes OPENSTACK_CONTAINER_CLEANUP_HOOK', async () => {
    const upsertedNodes: any[] = [];
    const createdLeases: any[] = [];
    const updatedLeases: any[] = [];
    const updatedNodes: any[] = [];

    const prismaMock = {
      containerHostPoolNode: {
        upsert: jest.fn(async ({ create }: any) => {
          const row = { id: 'node-db-1', ...create, createdAt: new Date(), updatedAt: new Date() };
          upsertedNodes.push(row);
          return row;
        }),
        findFirst: jest.fn(async () => ({ id: 'node-db-1' })),
        findMany: jest.fn(async () => upsertedNodes),
        updateMany: jest.fn(async (args: any) => {
          updatedNodes.push(args);
          return { count: 1 };
        }),
      },
      containerHostLease: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 'lease-db-1', ...data, createdAt: new Date(), updatedAt: new Date() };
          createdLeases.push(row);
          return row;
        }),
        findFirst: jest.fn(async () => createdLeases[0] ?? null),
        findMany: jest.fn(async () => createdLeases),
        updateMany: jest.fn(async (args: any) => {
          updatedLeases.push(args);
          return { count: 1 };
        }),
      },
    };

    const poolServiceMock = {
      destroyRangeContainers: jest.fn(async () => ({
        destroyedHostKey: 'pool-host-1',
        detachedPortIds: ['port-hotplug-1'],
        readyForOpenTofuDestroy: true,
      })),
    };

    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, poolServiceMock as any);

    await persistence.upsertHostNode(OS_SCOPE.cloudWorkspaceId, {
      hostKey: 'pool-host-1',
      instanceId: 'srv-11111111-1111-4111-8111-111111111111',
      poolId: 'default-pool',
      managementPortId: 'port-mgmt-1',
      managementIp: '10.250.0.10',
      dockerEndpoint: 'https://10.250.0.10:2376',
      availabilityZone: 'nova',
      state: 'leased_range',
      usernsRemapEnabled: true,
      leasedRangeInstanceId: 'range-100',
      activeSingleContainerIds: [],
      attachedZonePorts: {},
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      healthy: true,
    });
    expect(upsertedNodes).toHaveLength(1);
    expect(upsertedNodes[0].novaServerId).toBe('srv-11111111-1111-4111-8111-111111111111');

    const lease = await persistence.recordLease({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'pool-host-1',
      leaseKind: 'range_hybrid',
      instanceId: 'range-100',
      ownerUserId: 'user-1',
      deploymentDetails: { containerId: 'ctr-abc' },
      reservedPortIds: ['port-rsv-1'],
    });
    expect(lease.reservedPortIds).toEqual(['port-rsv-1']);

    // Simulate ResourceAlertReclaimer calling OPENSTACK_CONTAINER_CLEANUP_HOOK
    const cleanupResult = await persistence.cleanupRangeContainers({
      rangeInstanceId: 'range-100',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      account: { provider: 'alibaba_cloud' } as any, // skip real Nova call in unit test
      resources: [],
    });
    expect(poolServiceMock.destroyRangeContainers).toHaveBeenCalledWith('range-100');
    expect((cleanupResult as any).releasedViaPool.released).toBe(true);
    expect(updatedLeases.some((u) => u.data.status === 'released')).toBe(true);
    expect(updatedNodes.some((u) => u.data.state === 'destroyed')).toBe(true);
    expect(updatedNodes.some((u) => u.data.state === 'warm')).toBe(false);
  });

  it('enforces single-use TLS bootstrap token exchange and container runtime RBAC / exec-token / proxy-auth', async () => {
    const bootstrapService = new HostBootstrapTokenService({ tokenSecret: 's'.repeat(48) });
    const bootstrapCtrl = new ContainerHostBootstrapController(bootstrapService);
    const issued = bootstrapService.issueBootstrapToken({
      poolId: 'pool-a',
      hostKey: 'host-01',
      hostRole: 'warm',
      expectedManagementIp: '10.250.0.15',
      serverCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      serverKeyPem: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
    });

    // Wrong source IP is rejected (401)
    await expect(
      bootstrapCtrl.exchangeBootstrapTls(
        { token: issued.token, poolId: 'pool-a', hostKey: 'host-01' },
        { socket: { remoteAddress: '10.250.0.99' } } as any,
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Correct source IP exchanges once
    const bundle = await bootstrapCtrl.exchangeBootstrapTls(
      { token: issued.token, poolId: 'pool-a', hostKey: 'host-01' },
      { socket: { remoteAddress: '10.250.0.15' } } as any,
    );
    expect(bundle.serverCertPem).toContain('BEGIN CERTIFICATE');

    // Replay is rejected (401)
    await expect(
      bootstrapCtrl.exchangeBootstrapTls(
        { token: issued.token, poolId: 'pool-a', hostKey: 'host-01' },
        { socket: { remoteAddress: '10.250.0.15' } } as any,
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Container runtime controller RBAC + exec-token + Caddy proxy-auth
    const execService = new ContainerExecTerminalService(
      { tokenSecret: 'e'.repeat(48) },
      { resolveDockerClient: async () => ({}) as any },
    );
    const persistenceMock = {
      findActiveLeaseByInstanceId: jest.fn(async () => ({
        id: 'lease-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostPoolNodeId: 'node-1',
        hostKey: 'host-01',
        leaseKind: 'single_isolated',
        instanceId: 'ctr-inst-1',
        ownerUserId: 'owner-user',
        deploymentDetails: { containerId: 'docker-ctr-123' },
        reservedPortIds: [],
        externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.250.0.15:30001' },
        billingStartAt: new Date(),
        billingEndAt: null,
        status: 'active',
        releasedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    };
    const poolMock = {
      getSingleDeployment: jest.fn(() => undefined),
      listRangeDeployments: jest.fn(() => []),
    };
    const ctrl = new ContainerRuntimeController(poolMock as any, persistenceMock as any, execService);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      // Another non-admin user -> 403
      await expect(
        ctrl.issueExecToken(
          { adminUser: { id: 'other-user', username: 'other', role: 'user', isPlatformManager: false } } as any,
          'ctr-inst-1',
          {},
        ),
      ).rejects.toThrow(ForbiddenException);

      // Owner receives exec token & wsPath
      const execTokenRes = await ctrl.issueExecToken(
        { adminUser: { id: 'owner-user', username: 'owner', role: 'user', isPlatformManager: false } } as any,
        'ctr-inst-1',
        {},
      );
      expect(execTokenRes.token).toMatch(/^cexec-v1\./);
      expect(execTokenRes.wsPath).toBe('/ws/openstack/containers/ctr-inst-1/exec');

      // Caddy forward_auth proxy-auth sets X-Container-Upstream for owner
      const headers: Record<string, string> = {};
      const authRes = await ctrl.verifyContainerProxyAuth(
        { adminUser: { id: 'owner-user', username: 'owner', role: 'user', isPlatformManager: false } } as any,
        '/container-proxy/ctr-inst-1/index.html',
        undefined,
        { setHeader: (k: string, v: string) => { headers[k] = v; } } as any,
      );
      expect(authRes.authorized).toBe(true);
      expect(headers['X-Container-Upstream']).toBe('10.250.0.15:30001');
    });
  });

  it('syncs, registers, and deletes OpenStack private OCI Registry container images with RBAC', async () => {
    const dbRows: any[] = [];
    const prismaMock = {
      openStackContainerImage: {
        findMany: jest.fn(async () => dbRows),
        findFirst: jest.fn(async ({ where }: any) => dbRows.find((r) => r.id === where.id) ?? null),
        upsert: jest.fn(async ({ create, update, where }: any) => {
          const idx = dbRows.findIndex(
            (r) => r.repository === where.cloudWorkspaceId_repository_tag.repository && r.tag === where.cloudWorkspaceId_repository_tag.tag,
          );
          if (idx >= 0) {
            dbRows[idx] = { ...dbRows[idx], ...update, updatedAt: new Date() };
            return dbRows[idx];
          }
          const created = { id: `img-${dbRows.length + 1}`, ...create, createdAt: new Date(), updatedAt: new Date() };
          dbRows.push(created);
          return created;
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const idx = dbRows.findIndex((r) => r.id === where.id);
          if (idx >= 0) dbRows.splice(idx, 1);
          return { count: idx >= 0 ? 1 : 0 };
        }),
      },
    };
    const svc = new OpenStackContainerImagesService(prismaMock as any);
    const deletedManifestUrls: string[] = [];
    const mockFetch: typeof fetch = jest.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v2/_catalog?n=500')) {
        return new Response(JSON.stringify({ repositories: ['vulhub/struts2', 'ctf/web-sqli'] }), { status: 200 });
      }
      if (url.endsWith('/v2/vulhub/struts2/tags/list')) {
        return new Response(JSON.stringify({ tags: ['s2-045'] }), { status: 200 });
      }
      if (url.endsWith('/v2/ctf/web-sqli/tags/list')) {
        return new Response(JSON.stringify({ tags: ['v1'] }), { status: 200 });
      }
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'docker-content-digest': 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            'content-length': '1048576',
          },
        });
      }
      if (init?.method === 'DELETE') {
        deletedManifestUrls.push(url);
        return new Response(null, { status: 202 });
      }
      return new Response('{}', { status: 404 });
    });

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const regularUser = { id: 'u1', username: 'u1', role: 'user' as const, isPlatformManager: false };
      const adminUser = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true };

      // Non-admin cannot sync registry
      await expect(svc.syncFromRegistry(regularUser, { fetchImpl: mockFetch })).rejects.toThrow(ForbiddenException);

      // Admin syncs 2 repositories from built-in registry (origin locked to OPENSTACK_REGISTRY_URL)
      const synced = await svc.syncFromRegistry(adminUser, {
        fetchImpl: mockFetch,
      });
      expect(synced.repositoriesScanned).toBe(2);
      expect(synced.syncedCount).toBe(2);
      expect(synced.items[0].imageReference).toBe('registry:5000/vulhub/struts2:s2-045');
      expect(synced.items[0].digest).toBe('sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');

      // Delete with deleteFromRegistry=true calls Registry DELETE manifest endpoint
      const removed = await svc.remove(synced.items[0].id, adminUser, {
        deleteFromRegistry: true,
        fetchImpl: mockFetch,
      });
      expect(removed.removed).toBe(true);
      expect(removed.deletedFromRegistry).toBe(true);
      expect(deletedManifestUrls[0]).toContain('/v2/vulhub/struts2/manifests/sha256%3A0123456789abcdef');
    });
  });

  it('reads OpenStack local/Swift backup status in PlatformBackupService and enforces admin RBAC', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'os-backup-svc-'));
    const backupDir = path.join(tempRoot, 'backups');
    const snapDir = path.join(backupDir, '20261214T100000Z');
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(path.join(snapDir, 'deployment-manifest.json'), JSON.stringify({ timestampUtc: '20261214T100000Z' }));
    writeFileSync(path.join(snapDir, 'SHA256SUMS'), 'deadbeef  deployment-manifest.json\n');
    writeFileSync(path.join(backupDir, '20261214T100000Z.swift-backup.json'), JSON.stringify({ container: 'cyber-range-backups' }));

    const prevLocalDir = process.env.PLATFORM_BACKUP_LOCAL_DIR;
    const prevTarget = process.env.OPENSTACK_BACKUP_TARGET;
    process.env.PLATFORM_BACKUP_LOCAL_DIR = backupDir;
    process.env.OPENSTACK_BACKUP_TARGET = 'local';

    try {
      const dbMock = {
        cloudWorkspace: {
          findFirst: jest.fn(async () => ({
            provider: 'openstack',
            accountUid: OS_SCOPE.accountUid,
            activeCloudAccountContextId: 'ctx-os-1',
            cloudAccountContextRows: [{ id: 'ctx-os-1', regionId: 'RegionOne' }],
          })),
        },
      };
      const service = new PlatformBackupService(dbMock as any, {} as any);

      // Non-admin -> 403
      await expect(
        service.run(OS_SCOPE.cloudWorkspaceId, 'status', { id: 'teacher-1', isPlatformManager: false }),
      ).rejects.toThrow(ForbiddenException);

      // Admin sees scanned local backup with Swift sidecar flag
      const status = await service.run(OS_SCOPE.cloudWorkspaceId, 'status', {
        id: 'admin-1',
        isPlatformManager: true,
      });
      expect(status.state).toBe('saved');
      expect(status.storageMode).toBe('local');
      expect(status.backups).toHaveLength(1);
      expect(status.backups![0]).toMatchObject({
        timestamp: '20261214T100000Z',
        hasManifest: true,
        hasSha256Sums: true,
        swiftUploaded: true,
      });
    } finally {
      if (prevLocalDir === undefined) delete process.env.PLATFORM_BACKUP_LOCAL_DIR;
      else process.env.PLATFORM_BACKUP_LOCAL_DIR = prevLocalDir;
      if (prevTarget === undefined) delete process.env.OPENSTACK_BACKUP_TARGET;
      else process.env.OPENSTACK_BACKUP_TARGET = prevTarget;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

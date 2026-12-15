import { HttpStatus } from '@nestjs/common';

import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  ContainerExecTerminalService,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  ContainerRuntimeController,
  rewritePrivateRegistryImageRef,
  type ContainerHostRecord,
  type DockerMtlsClientLike,
  type OpenStackContainerHostDriver,
  type OpenStackContainerNodeSpec,
  type ProvisionWarmHostRequest,
} from '../src/container-runtime';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-resilience',
  provider: 'openstack' as const,
  accountUid: 'acct-os-resilience',
  displayName: 'OpenStack Lab',
  isReadOnly: false,
  selectedCloudAccountContextId: 'ctx-1',
};

const baseNode: OpenStackContainerNodeSpec = {
  nodeKey: 'single-container',
  name: 'Alpine Web',
  image: 'registry:5000/lab/alpine-web:v1',
  zoneKey: 'single',
  fixedIp: '172.30.0.10',
  subnetCidr: '172.30.0.0/24',
  ports: [{ containerPort: 80, protocol: 'tcp' }],
  cpuLimit: 1,
  memoryLimitMb: 512,
  storageQuotaGb: 10,
  publicAccess: { mode: 'http_proxy', containerPort: 80, protocol: 'tcp' },
};

describe('OpenStack single container launch resilience (pull host rewrite, host persistence before pull, async lifecycle)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('uses OPENSTACK_PRIVATE_REGISTRY_PULL_HOST during syncFromRegistry and defensively rewrites legacy registry:5000 refs', async () => {
    process.env.OPENSTACK_REGISTRY_URL = 'https://registry:5000';
    process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST = '10.37.129.2:5050';

    const dbRows: any[] = [];
    const prismaMock = {
      openStackContainerImage: {
        findMany: jest.fn(async () => dbRows),
        upsert: jest.fn(async ({ create, update, where }: any) => {
          const idx = dbRows.findIndex(
            (r) =>
              r.repository === where.cloudWorkspaceId_repository_tag.repository &&
              r.tag === where.cloudWorkspaceId_repository_tag.tag,
          );
          if (idx >= 0) {
            dbRows[idx] = { ...dbRows[idx], ...update, updatedAt: new Date() };
            return dbRows[idx];
          }
          const created = { id: `img-${dbRows.length + 1}`, ...create, createdAt: new Date(), updatedAt: new Date() };
          dbRows.push(created);
          return created;
        }),
      },
    };
    const svc = new OpenStackContainerImagesService(prismaMock as any);
    const mockFetch: typeof fetch = jest.fn(async (input, init) => {
      const url = String(input);
      if (url === 'https://registry:5000/v2/_catalog?n=500') {
        return new Response(JSON.stringify({ repositories: ['lab/alpine-web'] }), { status: 200 });
      }
      if (url === 'https://registry:5000/v2/lab/alpine-web/tags/list') {
        return new Response(JSON.stringify({ tags: ['v1'] }), { status: 200 });
      }
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'docker-content-digest': `sha256:${'a'.repeat(64)}`, 'content-length': '12345' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    await runInCloudWorkspace(OS_SCOPE, async () => {
      const adminUser = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true };
      const synced = await svc.syncFromRegistry(adminUser, { fetchImpl: mockFetch });
      expect(synced.syncedCount).toBe(1);
      expect(synced.items[0].imageReference).toBe('10.37.129.2:5050/lab/alpine-web:v1');
      expect(synced.items[0].imageReference).not.toContain('registry:5000');

      // Legacy DB record still holding registry:5000 is defensively rewritten in list()
      dbRows.push({
        id: 'img-legacy',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        registryUrl: 'https://registry:5000',
        repository: 'lab/legacy',
        tag: 'v1',
        imageReference: 'registry:5000/lab/legacy:v1',
        digest: null,
        sizeBytes: null,
        displayName: 'lab/legacy:v1',
        description: null,
        sourceType: 'registry_sync',
        ownerUserId: 'admin-1',
        visibility: 'platform',
        lastSyncedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const listed = await svc.list(adminUser);
      expect(listed.items.find((i) => i.id === 'img-legacy')?.imageReference).toBe('10.37.129.2:5050/lab/legacy:v1');
    });

    expect(rewritePrivateRegistryImageRef('registry:5000/lab/alpine-web:v1')).toBe('10.37.129.2:5050/lab/alpine-web:v1');
    expect(rewritePrivateRegistryImageRef('registry:5000/custom/snap')).toBe('10.37.129.2:5050/custom/snap');
    expect(rewritePrivateRegistryImageRef('docker.io/library/nginx:alpine')).toBe('docker.io/library/nginx:alpine');
  });

  it('persists container host node as provisioning -> ready BEFORE docker pull so failed pull never leaks the VM and next launch reuses it', async () => {
    process.env.OPENSTACK_REGISTRY_URL = 'https://registry:5000';
    process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST = '10.37.129.2:5050';

    const events: string[] = [];
    const upsertedNodes = new Map<string, any>();
    const prismaMock = {
      containerHostPoolNode: {
        upsert: jest.fn(async ({ create, update, where }: any) => {
          const key = where.cloudWorkspaceId_hostKey.hostKey;
          const prev = upsertedNodes.get(key);
          const next = prev ? { ...prev, ...update, updatedAt: new Date() } : { id: `node-${key}`, ...create, createdAt: new Date(), updatedAt: new Date() };
          upsertedNodes.set(key, next);
          events.push(`db:upsert:${key}:${next.state}:${next.role}`);
          return next;
        }),
        findFirst: jest.fn(async ({ where }: any) => upsertedNodes.get(where.hostKey) ?? null),
        findMany: jest.fn(async () => [...upsertedNodes.values()]),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const prev = upsertedNodes.get(where.hostKey);
          if (prev) upsertedNodes.set(where.hostKey, { ...prev, ...data });
          return { count: prev ? 1 : 0 };
        }),
      },
    };

    let provisionCount = 0;
    const driver: OpenStackContainerHostDriver = {
      provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest): Promise<ContainerHostRecord> => {
        provisionCount += 1;
        const partial: ContainerHostRecord = {
          hostKey: req.hostKey,
          instanceId: `nova-srv-${provisionCount}`,
          poolId: req.poolId,
          managementPortId: `mgmt-port-${provisionCount}`,
          managementIp: `10.90.0.${10 + provisionCount}`,
          managementFloatingIp: `10.211.55.${200 + provisionCount}`,
          dockerEndpoint: `https://10.211.55.${200 + provisionCount}:2376`,
          availabilityZone: 'nova',
          role: req.role,
          state: 'provisioning',
          usernsRemapEnabled: req.usernsRemapRequired,
          leasedRangeInstanceId: null,
          leasedSingleInstanceId: null,
          activeSingleContainerIds: [],
          allocatedProxyPorts: {},
          allocatedTcpForwardPorts: {},
          attachedZonePorts: {},
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          healthy: false,
        };
        await req.onServerCreated?.(partial);
        return { ...partial, state: 'shared_single', healthy: true };
      }),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(),
    };

    let failFirstPull = true;
    const pulledImages: string[] = [];
    const createdImages: string[] = [];
    const committedRepos: string[] = [];
    const dockerClient: DockerMtlsClientLike = {
      ping: jest.fn(async () => true),
      pullImage: jest.fn(async (image: string) => {
        events.push(`docker:pull:${image}`);
        pulledImages.push(image);
        if (failFirstPull) {
          failFirstPull = false;
          throw new Error('manifest unknown');
        }
        return { image, statusLines: ['Downloaded'] };
      }),
      createIsolatedBridgeNetwork: jest.fn(async () => ({ id: 'net-1' })),
      removeNetwork: jest.fn(async () => undefined),
      createContainer: jest.fn(async (opts) => {
        createdImages.push(opts.image);
        return { id: `ctr-${createdImages.length}`, warnings: [] };
      }),
      startContainer: jest.fn(async () => undefined),
      stopContainer: jest.fn(async () => undefined),
      restartContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      inspectContainer: jest.fn(),
      listContainers: jest.fn(async () => []),
      commitContainer: jest.fn(async (opts) => {
        committedRepos.push(opts.repo);
        return { id: 'sha256:commit', imageRef: `${opts.repo}:${opts.tag}` };
      }),
      pushImage: jest.fn(async (opts) => ({ imageRef: `${opts.repo}:${opts.tag}`, digest: 'sha256:pushed', statusLines: [] })),
      createIpvlanNetwork: jest.fn(),
      inspectNetwork: jest.fn(),
      createExec: jest.fn(),
      startExecStream: jest.fn(),
      resizeExec: jest.fn(),
      inspectExec: jest.fn(),
      close: jest.fn(),
    };

    const poolService = new ContainerHostPoolService(
      {
        poolId: 'mac-lab-pool',
        minWarmHosts: 0,
        maxPoolHosts: 5,
        idleTtlMs: 600_000,
        maxSingleContainersPerHost: 8,
        privateRegistryUrl: 'https://registry:5000',
        privateRegistryPullHost: '10.37.129.2:5050',
      },
      driver,
      () => dockerClient,
    );
    // Constructing persistence automatically registers lifecycle observer on poolService!
    new ContainerHostPoolPersistenceService(prismaMock as any, poolService);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      // First launch fails on docker pull — host MUST already be persisted as provisioning -> ready BEFORE pull!
      await expect(
        poolService.scheduleSingleContainer({
          singleInstanceId: 'ctr-fail-pull',
          ownerId: 'admin-1',
          node: baseNode,
        }),
      ).rejects.toThrow('manifest unknown');

      expect(pulledImages[0]).toBe('10.37.129.2:5050/lab/alpine-web:v1');
      const pullIdx = events.findIndex((e) => e.startsWith('docker:pull:'));
      const provIdx = events.indexOf('db:upsert:mac-lab-pool-single-001:provisioning:shared_single');
      const readyIdx = events.indexOf('db:upsert:mac-lab-pool-single-001:ready:shared_single');
      expect(provIdx).toBeGreaterThanOrEqual(0);
      expect(readyIdx).toBeGreaterThan(provIdx);
      expect(readyIdx).toBeLessThan(pullIdx);

      const persistedNode = upsertedNodes.get('mac-lab-pool-single-001');
      expect(persistedNode).toMatchObject({
        novaServerId: 'nova-srv-1',
        state: 'ready',
        role: 'shared_single',
        healthy: true,
      });

      // Second launch reuses the already-persisted ready host without cold-booting a second VM!
      const deployed = await poolService.scheduleSingleContainer({
        singleInstanceId: 'ctr-reuse-ok',
        ownerId: 'admin-1',
        node: baseNode,
      });
      expect(provisionCount).toBe(1);
      expect(deployed.hostKey).toBe('mac-lab-pool-single-001');
      expect(createdImages[0]).toBe('10.37.129.2:5050/lab/alpine-web:v1');

      // Snapshot rewrites legacy registry:5000 repo prefix to pull host
      const snap = await poolService.snapshotContainerNode(
        { instanceId: 'ctr-reuse-ok' },
        { targetRepo: 'registry:5000/custom/snap', targetTag: 'v1' },
      );
      expect(committedRepos[0]).toBe('10.37.129.2:5050/custom/snap');
      expect(snap.imageRef).toBe('10.37.129.2:5050/custom/snap:v1');
    });
  });

  it('returns 202 creating lease immediately on POST /single and updates lease to active or failed asynchronously', async () => {
    process.env.OPENSTACK_REGISTRY_URL = 'https://registry:5000';
    process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST = '10.37.129.2:5050';

    const leases: any[] = [];
    const prismaMock = {
      containerHostPoolNode: {
        findFirst: jest.fn(async () => ({ id: 'host-node-1' })),
        findMany: jest.fn(async () => []),
        upsert: jest.fn(async ({ create }: any) => ({ id: 'host-node-1', ...create })),
      },
      containerHostLease: {
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: `lease-${leases.length + 1}`,
            ...data,
            releasedAt: null,
            billingEndAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          leases.push(row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          return (
            leases.find(
              (l) =>
                l.instanceId === where.instanceId &&
                (where.status?.not ? l.status !== where.status.not : true),
            ) ?? null
          );
        }),
        findMany: jest.fn(async ({ where }: any) =>
          leases.filter((l) => (where.status?.not ? l.status !== where.status.not : true)),
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const row of leases) {
            const matchId = !where.id || row.id === where.id;
            const matchInst = !where.instanceId || row.instanceId === where.instanceId;
            const matchStatus =
              !where.status ||
              (typeof where.status === 'string'
                ? row.status === where.status
                : where.status.not
                  ? row.status !== where.status.not
                  : true);
            if (matchId && matchInst && matchStatus) {
              Object.assign(row, data, { updatedAt: new Date() });
              count += 1;
            }
          }
          return { count };
        }),
      },
      platformUser: {
        findMany: jest.fn(async () => [{ id: 'admin-1', username: 'admin' }]),
      },
    };

    let resolveSchedule!: (value: any) => void;
    let rejectSchedule!: (err: Error) => void;
    const poolMock = {
      scheduleSingleContainer: jest.fn(
        () =>
          new Promise((resolve, reject) => {
            resolveSchedule = resolve;
            rejectSchedule = reject;
          }),
      ),
      getHost: jest.fn(() => undefined),
      getSingleDeployment: jest.fn(() => undefined),
      destroySingleContainer: jest.fn(async () => undefined),
    };

    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, poolMock as any);
    const execService = new ContainerExecTerminalService(
      { tokenSecret: 'x'.repeat(48) },
      { resolveDockerClient: jest.fn() },
    );
    const ctrl = new ContainerRuntimeController(poolMock as any, persistence, execService);

    await runInCloudWorkspace(OS_SCOPE, async () => {
      let statusCode = 0;
      const responseStub = { status: (code: number) => { statusCode = code; } } as any;
      const req = { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any;

      // 1. Async launch succeeds: returns 202 immediately while scheduleSingleContainer is still pending
      const accepted = await ctrl.launchSingleContainer(
        req,
        { instanceId: 'ctr-async-ok', node: baseNode, pullImage: true },
        undefined,
        responseStub,
      );
      expect(statusCode).toBe(HttpStatus.ACCEPTED);
      expect(accepted).toMatchObject({
        accepted: true,
        status: 'creating',
        instanceId: 'ctr-async-ok',
      });
      expect(leases[0].status).toBe('creating');
      expect(leases[0].deploymentDetails.image).toBe('10.37.129.2:5050/lab/alpine-web:v1');

      // Wait for setImmediate to invoke scheduleSingleContainer
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(poolMock.scheduleSingleContainer).toHaveBeenCalledTimes(1);

      resolveSchedule({
        singleInstanceId: 'ctr-async-ok',
        ownerId: 'admin-1',
        hostKey: 'mac-lab-pool-single-001',
        hostInstanceId: 'nova-1',
        placement: 'shared_single',
        isolationFallbackReasons: [],
        externalAccess: { mode: 'http_proxy', containerPort: 80, upstreamUrl: 'http://10.211.55.201:30000' },
        container: {
          deploymentMode: 'single_isolated',
          instanceId: 'ctr-async-ok',
          ownerId: 'admin-1',
          hostKey: 'mac-lab-pool-single-001',
          nodeKey: 'single-container',
          zoneKey: 'single',
          containerId: 'docker-ctr-ok',
          containerName: 'cr-single-ctr-async-ok',
          dockerNetworkName: 'cr-net-ok',
          dockerNetworkId: 'net-ok',
          status: 'running',
          spec: { ...baseNode, image: '10.37.129.2:5050/lab/alpine-web:v1' },
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(leases[0].status).toBe('active');
      expect(leases[0].hostKey).toBe('mac-lab-pool-single-001');

      // 2. Async launch fails: transitions to failed with readable Chinese errorMessage + lastError, and destroy cleans it up
      await ctrl.launchSingleContainer(
        req,
        { instanceId: 'ctr-async-fail', node: baseNode, pullImage: true },
        undefined,
        responseStub,
      );
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      rejectSchedule(new Error('Get "https://registry:5000/v2/": dial tcp: lookup registry: server misbehaving'));
      await new Promise((r) => setTimeout(r, 20));

      const failedLease = leases.find((l) => l.instanceId === 'ctr-async-fail');
      expect(failedLease.status).toBe('failed');
      expect(failedLease.deploymentDetails.errorMessage).toContain('镜像仓库域名解析失败');
      expect(failedLease.deploymentDetails.lastError).toContain('lookup registry');

      // Failed lease can be destroyed cleanly without throwing "not found"
      const destroyed = await ctrl.destroyContainer(req, 'ctr-async-fail');
      expect(destroyed).toMatchObject({ ok: true, status: 'released' });
      expect(failedLease.status).toBe('released');
    });
  });
});

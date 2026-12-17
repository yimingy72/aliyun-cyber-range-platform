import { HttpStatus } from '@nestjs/common';

import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  ContainerExecTerminalService,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  ContainerRuntimeController,
  extractRegistryHostPort,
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

  it('P1-1: releasing a never-started creating/failed lease skips billing ledger and excludes it from listLeasesForBilling', async () => {
    const startAt = new Date('2026-12-15T01:00:00Z');
    const leases: any[] = [
      {
        id: 'lease-never-started-fail',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostPoolNodeId: null,
        hostKey: 'pending',
        leaseKind: 'single_isolated',
        instanceId: 'ctr-never-started',
        ownerUserId: 'admin-1',
        deploymentDetails: { displayName: 'Failed', status: 'failed', errorMessage: 'pull failed' },
        reservedPortIds: [],
        externalAccess: { mode: 'none' },
        billingStartAt: startAt,
        billingEndAt: null,
        status: 'failed',
        releasedAt: null,
        createdAt: startAt,
        updatedAt: startAt,
      },
      {
        id: 'lease-ran-ok',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        hostPoolNodeId: 'node-1',
        hostKey: 'mac-lab-pool-single-001',
        leaseKind: 'single_isolated',
        instanceId: 'ctr-ran-ok',
        ownerUserId: 'admin-1',
        deploymentDetails: {
          displayName: 'Ran OK',
          status: 'running',
          stateHistory: [{ state: 'running', at: startAt.toISOString() }],
        },
        reservedPortIds: [],
        externalAccess: { mode: 'none' },
        billingStartAt: startAt,
        billingEndAt: new Date('2026-12-15T02:00:00Z'),
        status: 'released',
        releasedAt: new Date('2026-12-15T02:00:00Z'),
        createdAt: startAt,
        updatedAt: startAt,
      },
    ];
    const billingCreate = jest.fn();
    const billingUpdate = jest.fn();
    const prismaMock = {
      cloudWorkspace: { findUnique: jest.fn(async () => ({ accountUid: 'acct-1' })) },
      billingLedgerResource: {
        findFirst: jest.fn(async () => null),
        create: billingCreate,
        update: billingUpdate,
      },
      containerHostLease: {
        findFirst: jest.fn(async ({ where }: any) =>
          leases.find((l) => l.instanceId === where.instanceId && l.status !== 'released') ?? null,
        ),
        findMany: jest.fn(async () => leases),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const row = leases.find((l) => l.instanceId === where.instanceId && l.status !== 'released');
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      platformUser: { findMany: jest.fn(async () => []) },
    };

    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any);
    const releaseNow = new Date('2026-12-15T03:00:00Z');
    await persistence.updateLeaseStatus(OS_SCOPE.cloudWorkspaceId, 'ctr-never-started', 'released', {
      releasedAt: releaseNow,
      billingEndAt: releaseNow,
    });

    expect(billingCreate).not.toHaveBeenCalled();
    expect(billingUpdate).not.toHaveBeenCalled();
    expect(leases[0].billingEndAt).toEqual(startAt);
    expect(leases[0].deploymentDetails.neverStarted).toBe(true);

    const billable = await persistence.listLeasesForBilling(OS_SCOPE.cloudWorkspaceId);
    expect(billable.map((l) => l.instanceId)).toEqual(['ctr-ran-ok']);
  });

  it('P1-2: notifies host destruction/failure across destroyRangeContainers, reconcileIdlePool (tiered & plain), and rollbackRangeLease', async () => {
    const destroyedKeys: string[] = [];
    const failedCalls: Array<{ hostKey: string; cleanedUp: boolean }> = [];
    const baseTime = new Date('2026-12-15T00:00:00Z');
    let failNextDestroy = false;

    const makeHost = (hostKey: string, state: ContainerHostRecord['state'], extra: Partial<ContainerHostRecord> = {}): ContainerHostRecord => ({
      hostKey,
      instanceId: `srv-${hostKey}`,
      poolId: 'pool-p12',
      managementPortId: `port-${hostKey}`,
      managementIp: '10.90.0.10',
      dockerEndpoint: 'https://10.90.0.10:2376',
      availabilityZone: 'nova',
      role: state,
      state,
      usernsRemapEnabled: false,
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      createdAt: baseTime.toISOString(),
      lastUsedAt: baseTime.toISOString(),
      healthy: true,
      ...extra,
    });

    const driver: OpenStackContainerHostDriver = {
      provisionWarmHost: jest.fn(),
      destroyHost: jest.fn(async () => {
        if (failNextDestroy) {
          failNextDestroy = false;
          throw new Error('Nova 503');
        }
      }),
      attachPortToHost: jest.fn(async (_id, portId) => ({ portId, macAddress: 'fa:16:3e:00:00:01', linuxInterfaceName: 'eth1' })),
      detachPortFromHost: jest.fn(async () => undefined),
    };

    let failCreateContainer = false;
    const dockerClient: DockerMtlsClientLike = {
      ping: jest.fn(async () => true),
      pullImage: jest.fn(async (image) => ({ image, statusLines: [] })),
      createIpvlanNetwork: jest.fn(async () => ({ id: 'net-ipvlan-1' })),
      createIsolatedBridgeNetwork: jest.fn(async () => ({ id: 'net-br-1' })),
      removeNetwork: jest.fn(async () => undefined),
      createContainer: jest.fn(async () => {
        if (failCreateContainer) throw new Error('container create boom');
        return { id: 'ctr-range-1', warnings: [] };
      }),
      startContainer: jest.fn(async () => undefined),
      stopContainer: jest.fn(async () => undefined),
      restartContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      inspectContainer: jest.fn(async () => ({ Id: 'ctr-range-1', Name: 'c', State: { Pid: 1234 } })),
      listContainers: jest.fn(async () => []),
      commitContainer: jest.fn(),
      pushImage: jest.fn(),
      inspectNetwork: jest.fn(),
      createExec: jest.fn(),
      startExecStream: jest.fn(),
      resizeExec: jest.fn(),
      inspectExec: jest.fn(),
      close: jest.fn(),
    };

    const pool = new ContainerHostPoolService(
      { poolId: 'pool-p12', minWarmHosts: 0, maxPoolHosts: 10, idleTtlMs: 60_000, maxSingleContainersPerHost: 8 },
      driver,
      () => dockerClient,
      () => baseTime,
    );
    pool.setHostLifecycleObserver({
      onHostDestroyed: async (hostKey) => { destroyedKeys.push(hostKey); },
      onHostProvisionFailed: async (host, info) => { failedCalls.push({ hostKey: host.hostKey, cleanedUp: info.cleanedUp }); },
    });

    const zones = [{ zoneKey: 'dmz', cidr: '192.168.10.0/24', gatewayIp: '192.168.10.1' }];
    const rangeNodes: OpenStackContainerNodeSpec[] = [
      { nodeKey: 'web', name: 'web', image: 'nginx:alpine', zoneKey: 'dmz', fixedIp: '192.168.10.20', subnetCidr: '192.168.10.0/24' },
    ];
    const precreated = {
      dmz: { zoneKey: 'dmz', portId: 'p-1', macAddress: 'fa:16:3e:00:00:01', networkId: 'n-1', subnetId: 's-1', noFixedIp: true as const },
    };

    // 1. destroyRangeContainers notifies onHostDestroyed
    pool.registerHost(makeHost('warm-range-ok', 'warm', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }));
    await pool.leaseHostForRange({
      rangeInstanceId: 'range-ok',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      networkZones: zones,
      containerNodes: rangeNodes,
      precreatedHostZonePorts: precreated,
    });
    await pool.destroyRangeContainers('range-ok');
    expect(destroyedKeys).toContain('warm-range-ok');

    // 2. rollbackRangeLease notifies onHostDestroyed when cleanup succeeds, and onHostProvisionFailed when destroyHost fails
    failCreateContainer = true;
    pool.registerHost(makeHost('warm-rb-ok', 'warm', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }));
    await expect(
      pool.leaseHostForRange({
        rangeInstanceId: 'range-rb-ok',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        networkZones: zones,
        containerNodes: rangeNodes,
        precreatedHostZonePorts: precreated,
      }),
    ).rejects.toThrow('container create boom');
    expect(destroyedKeys).toContain('warm-rb-ok');

    pool.registerHost(makeHost('warm-rb-fail', 'warm', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }));
    failNextDestroy = true;
    await expect(
      pool.leaseHostForRange({
        rangeInstanceId: 'range-rb-fail',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        networkZones: zones,
        containerNodes: rangeNodes,
        precreatedHostZonePorts: precreated,
      }),
    ).rejects.toThrow('container create boom');
    expect(failedCalls).toContainEqual({ hostKey: 'warm-rb-fail', cleanedUp: false });

    // 3. reconcileIdlePool (plain warm) notifies onHostDestroyed
    pool.registerHost(makeHost('warm-idle-plain', 'warm'));
    await pool.reconcileIdlePool(new Date(baseTime.getTime() + 120_000));
    expect(destroyedKeys).toContain('warm-idle-plain');

    // 4. reconcileIdlePool (tiered warm) notifies onHostDestroyed
    const tieredPool = new ContainerHostPoolService(
      {
        poolId: 'pool-tiered',
        minWarmHosts: 0,
        maxPoolHosts: 5,
        idleTtlMs: 60_000,
        maxSingleContainersPerHost: 8,
        warmTiers: [{ tierKey: 'small', flavorName: 'cr.2c2g', vcpus: 2, memoryMb: 2048, diskGb: 20, minWarmCount: 0 }],
      },
      driver,
      () => dockerClient,
      () => baseTime,
    );
    tieredPool.setHostLifecycleObserver({
      onHostDestroyed: async (hostKey) => { destroyedKeys.push(hostKey); },
    });
    tieredPool.registerHost(makeHost('warm-idle-tiered', 'warm', { flavorTierKey: 'small' }));
    await tieredPool.reconcileIdlePool(new Date(baseTime.getTime() + 120_000));
    expect(destroyedKeys).toContain('warm-idle-tiered');
  });

  it('P1-3: completePendingSingleLease does NOT upsert host or sync billing if lease was already cancelled/released', async () => {
    const upsertHost = jest.fn();
    const billingCreate = jest.fn();
    const prismaMock = {
      containerHostPoolNode: {
        findFirst: jest.fn(async () => ({ id: 'node-ded-1' })),
        upsert: upsertHost,
      },
      containerHostLease: {
        updateMany: jest.fn(async () => ({ count: 0 })), // already cancelled/released
      },
      billingLedgerResource: {
        findFirst: jest.fn(async () => null),
        create: billingCreate,
      },
    };
    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any);
    const res = await persistence.completePendingSingleLease({
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      leaseId: 'lease-cancelled',
      host: {
        hostKey: 'mac-lab-pool-dedicated-001',
        instanceId: 'srv-ded-1',
        poolId: 'mac-lab-pool',
        managementPortId: 'p-1',
        managementIp: '10.90.0.5',
        dockerEndpoint: 'https://10.90.0.5:2376',
        availabilityZone: 'nova',
        role: 'leased_dedicated_single',
        state: 'leased_dedicated_single',
        usernsRemapEnabled: false,
        leasedRangeInstanceId: null,
        leasedSingleInstanceId: 'ctr-cancelled',
        activeSingleContainerIds: ['docker-c1'],
        attachedZonePorts: {},
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        healthy: true,
      },
      container: {
        deploymentMode: 'single_dedicated_fallback',
        instanceId: 'ctr-cancelled',
        ownerId: 'admin-1',
        hostKey: 'mac-lab-pool-dedicated-001',
        nodeKey: 'single-container',
        zoneKey: 'single',
        containerId: 'docker-c1',
        containerName: 'cr-single-ctr-cancelled',
        dockerNetworkName: 'cr-net',
        dockerNetworkId: 'net-1',
        status: 'running',
        spec: baseNode,
      },
      externalAccess: { mode: 'none' },
    });

    expect(res.updated).toBe(false);
    expect(upsertHost).not.toHaveBeenCalled();
    expect(billingCreate).not.toHaveBeenCalled();
  });

  it('P1-4: acquireSharedSingleHost strictly single-flights concurrent cold boots even after async health check failures', async () => {
    let provisionCalls = 0;
    const driver: OpenStackContainerHostDriver = {
      provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest): Promise<ContainerHostRecord> => {
        provisionCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return {
          hostKey: req.hostKey,
          instanceId: `srv-sf-${provisionCalls}`,
          poolId: req.poolId,
          managementPortId: `p-sf-${provisionCalls}`,
          managementIp: `10.90.0.${20 + provisionCalls}`,
          dockerEndpoint: `https://10.90.0.${20 + provisionCalls}:2376`,
          availabilityZone: 'nova',
          role: 'shared_single',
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
        };
      }),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(),
    };

    let ctrSeq = 0;
    const makeClient = (healthy: boolean): DockerMtlsClientLike => ({
      ping: jest.fn(async () => {
        await new Promise((r) => setTimeout(r, 15));
        return healthy;
      }),
      pullImage: jest.fn(async (image) => ({ image, statusLines: [] })),
      createIsolatedBridgeNetwork: jest.fn(async () => ({ id: `net-${++ctrSeq}` })),
      removeNetwork: jest.fn(async () => undefined),
      createContainer: jest.fn(async () => ({ id: `ctr-${++ctrSeq}`, warnings: [] })),
      startContainer: jest.fn(async () => undefined),
      stopContainer: jest.fn(async () => undefined),
      restartContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      inspectContainer: jest.fn(),
      listContainers: jest.fn(async () => []),
      commitContainer: jest.fn(),
      pushImage: jest.fn(),
      createIpvlanNetwork: jest.fn(),
      inspectNetwork: jest.fn(),
      createExec: jest.fn(),
      startExecStream: jest.fn(),
      resizeExec: jest.fn(),
      inspectExec: jest.fn(),
      close: jest.fn(),
    });

    const pool = new ContainerHostPoolService(
      { poolId: 'pool-sf', minWarmHosts: 0, maxPoolHosts: 5, idleTtlMs: 600_000, maxSingleContainersPerHost: 8 },
      driver,
      (host) => makeClient(host.hostKey !== 'pool-sf-single-stale-001'),
    );

    // Seed a stale shared_single host whose async ping() returns false
    pool.registerHost({
      hostKey: 'pool-sf-single-stale-001',
      instanceId: 'srv-stale',
      poolId: 'pool-sf',
      managementPortId: 'p-stale',
      managementIp: '10.90.0.99',
      dockerEndpoint: 'https://10.90.0.99:2376',
      availabilityZone: 'nova',
      role: 'shared_single',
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
    });

    // Launch two single containers concurrently: both hit stale host's async ping() simultaneously,
    // yet only ONE new VM may be provisioned!
    const [d1, d2] = await Promise.all([
      pool.scheduleSingleContainer({ singleInstanceId: 'sf-1', ownerId: 'u1', node: baseNode }),
      pool.scheduleSingleContainer({ singleInstanceId: 'sf-2', ownerId: 'u2', node: baseNode }),
    ]);

    expect(provisionCalls).toBe(1);
    expect(d1.hostKey).toBe(d2.hostKey);
    expect(d1.hostKey).not.toBe('pool-sf-single-stale-001');
  });

  it('P2: strictly validates extractRegistryHostPort and reserves failed DB hostKeys across restarts', async () => {
    expect(extractRegistryHostPort('10.37.129.2:5050')).toBe('10.37.129.2:5050');
    expect(extractRegistryHostPort('https://registry.internal:5000/v2')).toBe('registry.internal:5000');
    expect(extractRegistryHostPort('[::1]:5050')).toBe('[::1]:5050');
    expect(extractRegistryHostPort('ftp://10.0.0.1:5000')).toBeNull();
    expect(extractRegistryHostPort('user:pass@10.37.129.2:5050')).toBeNull();
    expect(extractRegistryHostPort('10.37.129.2:5050?foo=bar')).toBeNull();
    expect(extractRegistryHostPort('10.37.129.2:5050#frag')).toBeNull();
    expect(extractRegistryHostPort('10.37.129.2:99999')).toBeNull();
    expect(extractRegistryHostPort('10.37.129.2:0')).toBeNull();
    expect(extractRegistryHostPort('javascript:alert(1)')).toBeNull();
    expect(extractRegistryHostPort('10.37.129.2 5050')).toBeNull();

    // P2-2: failed DB hostKey sequence is reserved during hydrateWorkspaceHostsIntoPool so restarts never overwrite failed novaServerId
    const reservedKeys: string[] = [];
    const poolMock = {
      getHost: jest.fn(() => undefined),
      registerHost: jest.fn(),
      reserveHostKey: jest.fn((key: string) => reservedKeys.push(key)),
    };
    const prismaMock = {
      containerHostPoolNode: {
        findMany: jest.fn(async () => [
          {
            hostKey: 'mac-lab-pool-single-005',
            novaServerId: 'srv-failed-orphan',
            poolId: 'mac-lab-pool',
            managementPortId: 'p-5',
            managementIp: '10.90.0.5',
            managementFloatingIp: null,
            dockerEndpoint: 'https://10.90.0.5:2376',
            availabilityZone: 'nova',
            role: 'shared_single',
            state: 'failed',
            usernsRemapEnabled: true,
            leasedRangeInstanceId: null,
            leasedSingleInstanceId: null,
            allocatedPortsJson: {},
            attachedZonesJson: {},
            createdAt: new Date(),
            lastUsedAt: new Date(),
            healthy: false,
          },
        ]),
      },
    };
    const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, poolMock as any);
    const hydrated = await persistence.hydrateWorkspaceHostsIntoPool(OS_SCOPE.cloudWorkspaceId);
    expect(hydrated).toBe(0);
    expect(reservedKeys).toEqual(['mac-lab-pool-single-005']);
    expect(poolMock.registerHost).not.toHaveBeenCalled();
  });
});

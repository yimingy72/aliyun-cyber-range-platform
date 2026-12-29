import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, ConflictException, ForbiddenException, HttpStatus } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CloudAccountContextsController } from '../src/admin/cloud-account-contexts.controller';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { OpenStackCatalogController } from '../src/admin/openstack-catalog.controller';
import type { OpenStackClient } from '../src/admin/openstack-client';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  ContainerExecTerminalService,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  ContainerRuntimeController,
  HostBootstrapTokenService,
  RealOpenStackContainerHostDriver,
  mergeWorkspaceContainerHostInfrastructure,
  type ContainerHostRecord,
  type OpenStackContainerHostDriver,
  type OpenStackContainerNetworkZoneSpec,
  type OpenStackContainerNodeSpec,
  type PlannedContainerNftablesPolicy,
  type PoolInfrastructureContract,
  type PrecreatedOpenTofuHostZonePort,
  type ProvisionWarmHostRequest,
} from '../src/container-runtime';
import { LaunchSingleContainerDto } from '../src/container-runtime/container-runtime.controller';
import { createGate } from './support/aliyun-harness';
import { createFakeDockerClient, makeContainerHostRecord as mkHost } from './support/docker-harness';
import {
  DUMMY_SERVER_CERT as DUMMY_CERT,
  DUMMY_SERVER_KEY as DUMMY_KEY,
  VALID_TEST_CA_CERT as DUMMY_CA,
} from './support/openstack-harness';

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-resilience',
  provider: 'openstack' as const,
  accountUid: 'acct-os-res',
  displayName: 'OS',
  isReadOnly: false,
  selectedCloudAccountContextId: 'ctx-1',
};

function createHarness() {
  let hostSeq = 0;
  let failDetach = false;
  let failNetns = false;
  const events: string[] = [];
  const destroyedHostKeys: string[] = [];
  const detachedPorts: Array<{ instanceId: string; portId: string }> = [];
  const appliedNetns: Array<{ pid: number; nodeKey: string }> = [];
  const removedNetns: Array<{ pid: number; nodeKey: string }> = [];
  const appliedGuards: string[] = [];
  const provisioned: Array<{ hostKey: string; role: string; usernsRemapRequired: boolean }> = [];
  const clients = new Map<string, ReturnType<typeof createFakeDockerClient>>();
  const ensureClient = (k: string) => {
    let c = clients.get(k);
    if (!c) {
      c = createFakeDockerClient(k);
      clients.set(k, c);
    }
    return c;
  };
  const makeHost = (
    hostKey: string,
    state: ContainerHostRecord['state'],
    opts?: { usernsRemapEnabled?: boolean; managementFloatingIp?: string | null },
  ) => {
    hostSeq += 1;
    return mkHost(hostKey, state, {
      instanceId: `nova-inst-${hostSeq}`,
      managementPortId: `mgmt-port-${hostSeq}`,
      managementIp: `10.240.0.${10 + hostSeq}`,
      managementFloatingIp:
        opts?.managementFloatingIp === undefined ? `203.0.113.${10 + hostSeq}` : opts.managementFloatingIp,
      dockerEndpoint: `https://10.240.0.${10 + hostSeq}:2376`,
      usernsRemapEnabled: opts?.usernsRemapEnabled ?? state === 'shared_single',
    });
  };
  const driver: OpenStackContainerHostDriver = {
    provisionWarmHost: jest.fn(async ({ hostKey, role, usernsRemapRequired }) => {
      provisioned.push({ hostKey, role, usernsRemapRequired });
      return makeHost(
        hostKey,
        role === 'shared_single'
          ? 'shared_single'
          : role === 'dedicated'
            ? 'leased_dedicated_single'
            : 'warm',
        { usernsRemapEnabled: usernsRemapRequired || role === 'shared_single' },
      );
    }),
    destroyHost: jest.fn(async (h) => {
      events.push(`destroy_host:${h.hostKey}`);
      destroyedHostKeys.push(h.hostKey);
    }),
    attachPortToHost: jest.fn(async (_id, portId) => {
      events.push(`attach_port:${portId}`);
      return { portId, macAddress: `fa:16:3e:aa:bb:${portId.slice(-2)}` };
    }),
    detachPortFromHost: jest.fn(async (instanceId, portId) => {
      if (failDetach) throw Object.assign(new Error('Nova 500'), { statusCode: 500 });
      events.push(`detach_port:${portId}`);
      detachedPorts.push({ instanceId, portId });
    }),
    prepareIpvlanParentByMac: jest.fn(async (_h, mac) => {
      events.push(`prepare_mac:${mac}`);
      return `ens_${mac.slice(-2)}`;
    }),
    applyParentNetdevGuard: jest.fn(async (_h, dev) => {
      events.push(`apply_netdev:${dev}`);
      appliedGuards.push(dev);
    }),
    removeParentNetdevGuard: jest.fn(async (_h, dev) => {
      events.push(`remove_netdev:${dev}`);
    }),
    applyContainerNetnsNftables: jest.fn(async (_h, pid: number, p: PlannedContainerNftablesPolicy) => {
      if (failNetns) throw new Error(`nsenter nft failed for ${p.nodeKey}`);
      events.push(`apply_netns:${p.nodeKey}:${pid}`);
      appliedNetns.push({ pid, nodeKey: p.nodeKey });
    }),
    removeContainerNetnsNftables: jest.fn(async (_h, pid: number, p: PlannedContainerNftablesPolicy) => {
      events.push(`remove_netns:${p.nodeKey}:${pid}`);
      removedNetns.push({ pid, nodeKey: p.nodeKey });
    }),
  };
  const service = new ContainerHostPoolService(
    {
      poolId: 'pool-a',
      minWarmHosts: 1,
      maxPoolHosts: 4,
      idleTtlMs: 60_000,
      maxSingleContainersPerHost: 2,
      dockerMtu: 1450,
      privateRegistryUrl: 'https://registry.range.internal:5000',
      managementSubnetCidr: '10.240.0.0/24',
      controlPlaneCidrs: ['10.10.0.0/24'],
      singleContainerProxyPortMin: 30000,
      singleContainerProxyPortMax: 30099,
      singleContainerTcpForwardPortMin: 45000,
      singleContainerTcpForwardPortMax: 45099,
    },
    driver,
    (h) => ensureClient(h.hostKey).client,
    () => new Date('2026-12-14T10:00:00.000Z'),
  );
  return {
    service,
    events,
    makeHost,
    ensureClient,
    setFailDetach: (v: boolean) => {
      failDetach = v;
    },
    setFailNetns: (v: boolean) => {
      failNetns = v;
    },
    destroyedHostKeys,
    detachedPorts,
    appliedNetns,
    removedNetns,
    appliedGuards,
    provisioned,
  };
}

describe('ContainerHostPoolService, Persistence, Driver & Controller Security', () => {
  const zones: OpenStackContainerNetworkZoneSpec[] = [
    {
      zoneKey: 'dmz',
      networkId: 'net-dmz-1',
      subnetId: 'subnet-dmz-1',
      cidr: '192.168.10.0/24',
      gatewayIp: '192.168.10.1',
      vmFixedIps: ['192.168.10.10'],
    },
  ];
  const precreated: Record<string, PrecreatedOpenTofuHostZonePort> = {
    dmz: {
      zoneKey: 'dmz',
      portId: 'tofu-zone-port-01',
      macAddress: 'fa:16:3e:aa:bb:01',
      networkId: 'net-dmz-1',
      subnetId: 'subnet-dmz-1',
      noFixedIp: true,
      reservedContainerPortIds: ['tofu-res-port-20', 'tofu-res-port-21'],
    },
  };
  const nodes: OpenStackContainerNodeSpec[] = [
    {
      nodeKey: 'web-01',
      name: 'Web 01',
      image: 'nginx:1.27',
      zoneKey: 'dmz',
      fixedIp: '192.168.10.20',
      subnetCidr: '192.168.10.0/24',
      gatewayIp: '192.168.10.1',
      securityRules: [
        {
          direction: 'ingress',
          protocol: 'tcp',
          portRangeMin: 80,
          portRangeMax: 80,
          remoteIpPrefix: '0.0.0.0/0',
          action: 'accept',
        },
      ],
    },
    {
      nodeKey: 'api-01',
      name: 'API 01',
      image: 'node:22-alpine',
      zoneKey: 'dmz',
      fixedIp: '192.168.10.21',
      subnetCidr: '192.168.10.0/24',
      gatewayIp: '192.168.10.1',
    },
  ];
  const baseSingleNode: OpenStackContainerNodeSpec = {
    nodeKey: 'single-container',
    name: 'Alpine',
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

  it('attaches OpenTofu ports by MAC, enforces netns nftables/rollback/detach-500 guard, re-injects on start/restart/reset & snapshots', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-01', 'warm'));
    const deployed = await h.service.leaseHostForRange({
      rangeInstanceId: 'range-001',
      ownerId: 'user-a',
      networkZones: zones,
      containerNodes: nodes,
      precreatedHostZonePorts: precreated,
    });
    expect(deployed.hostKey).toBe('warm-01');
    expect(deployed.containers).toHaveLength(2);
    expect(h.appliedGuards).toEqual(['ens_01']);
    expect(h.appliedNetns.map((p) => p.nodeKey)).toEqual(['api-01', 'web-01']);
    expect(h.ensureClient('warm-01').state.ipvlanNetworks[0].spec.mtu).toBe(1450);

    h.events.length = 0;
    expect(await h.service.destroyRangeContainers('range-001')).toEqual({
      destroyedHostKey: 'warm-01',
      detachedPortIds: ['tofu-zone-port-01'],
      readyForOpenTofuDestroy: true,
    });
    expect(h.events).toEqual([
      'remove_netns:api-01:10102',
      'remove_netns:web-01:10103',
      'remove_netdev:ens_01',
      'detach_port:tofu-zone-port-01',
      'destroy_host:warm-01',
    ]);
    expect(h.ensureClient('warm-01').state.isClosed()).toBe(true);

    // Non-404 detach failure must NOT destroy host
    const hDet = createHarness();
    hDet.service.registerHost(hDet.makeHost('warm-det', 'warm'));
    await hDet.service.leaseHostForRange({
      rangeInstanceId: 'r-det',
      networkZones: zones,
      containerNodes: [nodes[0]],
      precreatedHostZonePorts: precreated,
    });
    hDet.setFailDetach(true);
    await expect(hDet.service.destroyRangeContainers('r-det')).rejects.toThrow(/500/);
    expect(hDet.destroyedHostKeys).not.toContain('warm-det');

    // Netns failure rolls back container, ipvlan, port, host & closes client
    const hNet = createHarness();
    hNet.service.registerHost(hNet.makeHost('warm-net', 'warm'));
    hNet.setFailNetns(true);
    await expect(
      hNet.service.leaseHostForRange({
        rangeInstanceId: 'r-net',
        networkZones: zones,
        containerNodes: [nodes[0]],
        precreatedHostZonePorts: precreated,
      }),
    ).rejects.toThrow(/nsenter nft failed/);
    expect(hNet.ensureClient('warm-net').state.removedIds).toHaveLength(1);
    expect(hNet.ensureClient('warm-net').state.removedNetworks).toHaveLength(1);
    expect(hNet.detachedPorts).toHaveLength(1);
    expect(hNet.destroyedHostKeys).toContain('warm-net');
    expect(hNet.ensureClient('warm-net').state.isClosed()).toBe(true);

    // Start/restart/reset re-inject netns nftables with fresh PIDs + snapshot pushes to private registry
    const hOps = createHarness();
    hOps.service.registerHost(hOps.makeHost('warm-ops', 'warm'));
    const dep = await hOps.service.leaseHostForRange({
      rangeInstanceId: 'r-ops',
      ownerId: 'u',
      networkZones: zones,
      containerNodes: [nodes[0]],
      precreatedHostZonePorts: precreated,
    });
    const origId = dep.containers[0].containerId;
    const pid0 = dep.containers[0].containerPid!;
    await hOps.service.stopContainerNode({ instanceId: 'r-ops', nodeKey: 'web-01' });
    expect(
      (await hOps.service.startContainerNode({ instanceId: 'r-ops', nodeKey: 'web-01' })).containerPid,
    ).toBe(pid0 + 100);
    expect(
      (await hOps.service.restartContainerNode({ instanceId: 'r-ops', nodeKey: 'web-01' })).containerPid,
    ).toBe(pid0 + 200);
    const reset = await hOps.service.resetContainerNode(
      { instanceId: 'r-ops', nodeKey: 'web-01' },
      { pullImage: true },
    );
    expect(reset.containerId).not.toBe(origId);
    expect(reset.fixedIp).toBe('192.168.10.20');
    expect(hOps.appliedNetns.filter((p) => p.nodeKey === 'web-01').map((p) => p.pid)).toEqual([
      pid0,
      pid0 + 100,
      pid0 + 200,
      reset.containerPid,
    ]);
    expect(
      await hOps.service.snapshotContainerNode(
        { instanceId: 'r-ops', nodeKey: 'web-01' },
        { targetRepo: 'challenges/web-patched', targetTag: '20261214' },
      ),
    ).toMatchObject({
      imageRef: 'registry.range.internal:5000/challenges/web-patched:20261214',
      digest: 'sha256:pushed-digest',
    });
    hOps.service.close();
  });

  it('enforces userns-remap promotion safety, dedicated fallback for privileged containers, disjoint HTTP/TCP port ranges & FIP conflict checks', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-no-userns', 'warm', { usernsRemapEnabled: false }));
    const safe = await h.service.scheduleSingleContainer({
      singleInstanceId: 's-safe',
      ownerId: 'u',
      node: nodes[0],
    });
    expect(safe.hostKey).not.toBe('warm-no-userns');
    expect(h.service.getHost(safe.hostKey)?.usernsRemapEnabled).toBe(true);
    expect(h.provisioned[0]).toMatchObject({ role: 'shared_single', usernsRemapRequired: true });

    const hPriv = createHarness();
    hPriv.service.registerHost(hPriv.makeHost('shared-01', 'shared_single', { usernsRemapEnabled: true }));
    hPriv.service.registerHost(hPriv.makeHost('warm-01', 'warm', { usernsRemapEnabled: false }));
    const priv = await hPriv.service.scheduleSingleContainer({
      singleInstanceId: 's-priv',
      ownerId: 'u',
      node: { ...nodes[0], privileged: true, capabilitiesAdd: ['NET_ADMIN'] },
    });
    expect(priv).toMatchObject({ hostKey: 'warm-01', placement: 'dedicated_fallback' });
    await hPriv.service.destroySingleContainer('s-priv');
    expect(hPriv.destroyedHostKeys).toContain('warm-01');

    // Disjoint HTTP proxy vs TCP forward + externalPort conflict + missing FIP rejection
    const hNet = createHarness();
    hNet.service.registerHost(
      hNet.makeHost('shared-01', 'shared_single', {
        usernsRemapEnabled: true,
        managementFloatingIp: '203.0.113.11',
      }),
    );
    const d1 = await hNet.service.scheduleSingleContainer({
      singleInstanceId: 's-http',
      ownerId: 'u1',
      node: { ...nodes[0], publicAccess: { mode: 'http_proxy', containerPort: 8080, pathPrefix: '/lab/u1' } },
    });
    expect(d1.externalAccess).toMatchObject({
      mode: 'http_proxy',
      hostPort: 30000,
      upstreamUrl: 'http://10.240.0.11:30000',
      requirePlatformUserAuth: true,
    });
    const d2 = await hNet.service.scheduleSingleContainer({
      singleInstanceId: 's-tcp',
      ownerId: 'u2',
      node: {
        ...nodes[0],
        publicAccess: { mode: 'tcp_port_forward', containerPort: 2222, protocol: 'tcp', externalPort: 45123 },
      },
    });
    expect(d2.externalAccess).toMatchObject({
      mode: 'tcp_port_forward',
      hostFloatingIp: '203.0.113.11',
      internalPort: 45000,
      externalPort: 45123,
      containerPort: 2222,
    });
    await hNet.service.destroySingleContainer('s-http');
    await expect(
      hNet.service.scheduleSingleContainer({
        singleInstanceId: 's-conflict',
        ownerId: 'u3',
        node: {
          ...nodes[0],
          publicAccess: {
            mode: 'tcp_port_forward',
            containerPort: 2222,
            protocol: 'tcp',
            externalPort: 45123,
          },
        },
      }),
    ).rejects.toThrow(/P1-3 port conflict/);

    const hNoFip = createHarness();
    hNoFip.service.registerHost(
      hNoFip.makeHost('shared-nofip', 'shared_single', {
        usernsRemapEnabled: true,
        managementFloatingIp: null,
      }),
    );
    await expect(
      hNoFip.service.scheduleSingleContainer({
        singleInstanceId: 's-nofip',
        ownerId: 'u4',
        node: { ...nodes[0], publicAccess: { mode: 'tcp_port_forward', containerPort: 2222 } },
      }),
    ).rejects.toThrow(/no managementFloatingIp/);
  });

  it('persists displayName/ownerUsername, isolates workspaces, single-flights cold boots, notifies observers & handles async 202/cancel/driver hardening', async () => {
    // 1. Persistence displayName/storageQuotaGb + ownerUsername resolution
    const createdLeases: any[] = [];
    const pStub = {
      containerHostPoolNode: {
        findFirst: jest.fn(async () => ({ id: 'host-node-1' })),
        upsert: jest.fn(async () => ({ id: 'host-node-1' })),
      },
      containerHostLease: {
        create: jest.fn(async ({ data }: any) => {
          const r = {
            id: `l-${createdLeases.length + 1}`,
            ...data,
            releasedAt: null,
            billingEndAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          createdLeases.push(r);
          return r;
        }),
        findMany: jest.fn(async () => [
          ...createdLeases,
          {
            id: 'l-leg',
            cloudWorkspaceId: 'ws-os-1',
            hostPoolNodeId: 'host-node-1',
            hostKey: 'host-1',
            leaseKind: 'single_isolated',
            instanceId: 'ctr-legacy',
            ownerUserId: 'missing-999',
            deploymentDetails: { containerName: 'legacy', image: 'nginx:alpine' },
            reservedPortIds: [],
            externalAccess: { mode: 'none' },
            billingStartAt: new Date(),
            billingEndAt: null,
            status: 'active',
            releasedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      },
      platformUser: { findMany: jest.fn(async () => [{ id: 'user-alice-uuid', username: 'alice' }]) },
    };
    const pSvc = new ContainerHostPoolPersistenceService(pStub as never);
    await pSvc.recordSingleDeployment(
      'ws-os-1',
      undefined,
      {
        instanceId: 'ctr-dvwa-1',
        ownerId: 'user-alice-uuid',
        hostKey: 'host-1',
        nodeKey: 'single-container',
        zoneKey: 'single',
        containerId: 'dc1',
        containerName: 'cr-1',
        dockerNetworkName: 'n1',
        dockerNetworkId: 'ni1',
        deploymentMode: 'single_isolated',
        status: 'running',
        spec: { ...baseSingleNode, name: 'DVWA 实操容器', storageQuotaGb: 25 },
      } as never,
      { mode: 'http_proxy', containerPort: 80, upstreamUrl: 'http://10.0.0.5:30080' } as never,
    );
    const listed = await pSvc.listLeases('ws-os-1');
    expect(listed[0]).toMatchObject({
      instanceId: 'ctr-dvwa-1',
      ownerUsername: 'alice',
      storageQuotaGb: 25,
      deploymentDetails: expect.objectContaining({ displayName: 'DVWA 实操容器', storageQuotaGb: 25 }),
    });
    expect(listed[1]).toMatchObject({
      instanceId: 'ctr-legacy',
      ownerUsername: '未记录',
      storageQuotaGb: 10,
    });

    // 2. Workspace isolation + registryAuth.serveraddress + cold-boot single-flight + observer notifications + failed DB hostKey reservation
    const destroyed: Array<{ hostKey: string; cloudWorkspaceId?: string }> = [];
    const pulls: Array<{ image: string; serveraddress?: string }> = [];
    const isoDriver = {
      provisionWarmHost: jest.fn(),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(),
      destroyHost: jest.fn(async () => undefined),
      resolveWorkspaceRuntimeConfig: jest.fn(async (wsId?: string) => ({
        privateRegistryPullHost: wsId === 'ws-a' ? 'reg-a.example.com:8443' : 'reg-b.example.com:8443',
      })),
    };
    const isoPool = new ContainerHostPoolService(
      {
        poolId: 'p1',
        minWarmHosts: 0,
        maxPoolHosts: 8,
        idleTtlMs: 1000,
        maxSingleContainersPerHost: 16,
        privateRegistryUrl: 'http://registry:5000',
      },
      isoDriver as never,
      (h) => {
        const c = createFakeDockerClient(h.hostKey).client;
        c.pullImage = jest.fn(async (image, auth) => {
          pulls.push({ image, serveraddress: auth?.serveraddress });
          return { image, statusLines: [] };
        });
        return c;
      },
    );
    isoPool.setHostLifecycleObserver({
      onHostDestroyed: async (hostKey, cloudWorkspaceId) => {
        destroyed.push({ hostKey, cloudWorkspaceId });
      },
    });
    isoPool.registerHost(
      mkHost('shared-01', 'shared_single', { cloudWorkspaceId: 'ws-a', managementIp: '10.10.1.10' }),
    );
    isoPool.registerHost(
      mkHost('shared-01', 'shared_single', { cloudWorkspaceId: 'ws-b', managementIp: '10.20.2.20' }),
    );
    isoPool.registerHost(mkHost('unbound-01', 'warm', { cloudWorkspaceId: undefined }));
    isoPool.registerHost(mkHost('only-a', 'warm', { cloudWorkspaceId: 'ws-a' }));
    expect(isoPool.getHost('shared-01', 'ws-a')?.managementIp).toBe('10.10.1.10');
    expect(isoPool.getHost('shared-01', 'ws-b')?.managementIp).toBe('10.20.2.20');
    expect(isoPool.getHost('unbound-01', 'ws-a')).toBeUndefined();
    await isoPool.destroyHostByKey('only-a', 'ws-b');
    expect(isoDriver.destroyHost).not.toHaveBeenCalled();
    await isoPool.scheduleSingleContainer({
      singleInstanceId: 'ia',
      ownerId: 'u1',
      cloudWorkspaceId: 'ws-a',
      registryAuth: { username: 'p', password: 's', serveraddress: 'default:5000' },
      node: baseSingleNode,
    });
    expect(pulls[0]).toEqual({
      image: 'reg-a.example.com:8443/lab/alpine-web:v1',
      serveraddress: 'reg-a.example.com:8443',
    });
    await isoPool.destroyHostByKey('shared-01', 'ws-b');
    expect(destroyed).toContainEqual({ hostKey: 'shared-01', cloudWorkspaceId: 'ws-b' });
    await isoPool.reconcileIdlePool(new Date());
    expect(destroyed).toContainEqual({ hostKey: 'only-a', cloudWorkspaceId: 'ws-a' });

    // Single-flight cold boot + persist before pull + failed DB hostKey reservation
    let sfProv = 0;
    let failPull = true;
    const sfEvents: string[] = [];
    const sfNodes = new Map<string, any>();
    const sfPrisma = {
      containerHostPoolNode: {
        upsert: jest.fn(async ({ create, update, where }: any) => {
          const k = where.cloudWorkspaceId_hostKey.hostKey;
          const next = sfNodes.get(k) ? { ...sfNodes.get(k), ...update } : { id: `n-${k}`, ...create };
          sfNodes.set(k, next);
          sfEvents.push(`db:${k}:${next.state}`);
          return next;
        }),
        findFirst: jest.fn(async ({ where }: any) => sfNodes.get(where.hostKey) ?? null),
        findMany: jest.fn(async () => [
          {
            hostKey: 'pool-single-005',
            novaServerId: 'srv-f',
            poolId: 'pool',
            managementPortId: 'p',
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
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    const sfDriver: OpenStackContainerHostDriver = {
      provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest) => {
        sfProv += 1;
        await new Promise((r) => setTimeout(r, 15));
        const p = mkHost(req.hostKey, 'provisioning', {
          instanceId: `nova-${sfProv}`,
          role: req.role,
          usernsRemapEnabled: true,
          healthy: false,
        });
        await req.onServerCreated?.(p);
        return { ...p, state: 'shared_single' as const, healthy: true };
      }),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(),
    };
    const sfPool = new ContainerHostPoolService(
      {
        poolId: 'pool-r',
        minWarmHosts: 0,
        maxPoolHosts: 5,
        idleTtlMs: 60_000,
        maxSingleContainersPerHost: 8,
        privateRegistryUrl: 'https://registry:5000',
        privateRegistryPullHost: '10.37.129.2:5050',
      },
      sfDriver,
      (h) => {
        const c = createFakeDockerClient(h.hostKey).client;
        c.ping = jest.fn(async () => h.hostKey !== 'stale-01');
        c.pullImage = jest.fn(async (img) => {
          sfEvents.push(`pull:${img}`);
          if (failPull) {
            failPull = false;
            throw new Error('manifest unknown');
          }
          return { image: img, statusLines: [] };
        });
        return c;
      },
    );
    new ContainerHostPoolPersistenceService(sfPrisma as any, sfPool);
    sfPool.registerHost(
      mkHost('stale-01', 'shared_single', { poolId: 'pool-r', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }),
    );
    await runInCloudWorkspace(OS_SCOPE, async () => {
      await expect(
        sfPool.scheduleSingleContainer({ singleInstanceId: 'c-f', ownerId: 'u1', node: baseSingleNode }),
      ).rejects.toThrow('manifest unknown');
      expect(sfEvents.findIndex((e) => e.endsWith(':ready'))).toBeGreaterThanOrEqual(0);
      expect(sfEvents.findIndex((e) => e.endsWith(':ready'))).toBeLessThan(
        sfEvents.findIndex((e) => e.startsWith('pull:')),
      );
      const [d1, d2] = await Promise.all([
        sfPool.scheduleSingleContainer({ singleInstanceId: 'c-1', ownerId: 'u1', node: baseSingleNode }),
        sfPool.scheduleSingleContainer({ singleInstanceId: 'c-2', ownerId: 'u2', node: baseSingleNode }),
      ]);
      expect(sfProv).toBe(1);
      expect(d1.hostKey).toBe(d2.hostKey);
      expect(d1.hostKey).not.toBe('stale-01');
    });
    const reserved: string[] = [];
    expect(
      await new ContainerHostPoolPersistenceService(
        sfPrisma as any,
        {
          getHost: jest.fn(),
          registerHost: jest.fn(),
          reserveHostKey: (k: string) => reserved.push(k),
        } as any,
      ).hydrateWorkspaceHostsIntoPool(OS_SCOPE.cloudWorkspaceId),
    ).toBe(0);
    expect(reserved).toEqual(['pool-single-005']);

    // 3. Async 202 creating lease, never-started billing skip, cancelled lease guard, driver timeout & auto-init single-flight/SG rollback/reconcile
    const asyncLeases: any[] = [];
    const billingCreate = jest.fn();
    const upsertHost = jest.fn();
    const aPrisma = {
      cloudWorkspace: { findUnique: jest.fn(async () => ({ accountUid: 'acct-1' })) },
      billingLedgerResource: {
        findFirst: jest.fn(async () => null),
        create: billingCreate,
        update: jest.fn(),
      },
      containerHostPoolNode: {
        findFirst: jest.fn(async () => ({ id: 'n1' })),
        findMany: jest.fn(async () => []),
        upsert: upsertHost,
      },
      containerHostLease: {
        create: jest.fn(async ({ data }: any) => {
          const r = {
            id: `l-${asyncLeases.length + 1}`,
            ...data,
            releasedAt: null,
            billingEndAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          asyncLeases.push(r);
          return r;
        }),
        findFirst: jest.fn(
          async ({ where }: any) =>
            asyncLeases.find(
              (l) =>
                l.instanceId === where.instanceId && (!where.status?.not || l.status !== where.status.not),
            ) ?? null,
        ),
        findMany: jest.fn(async () => asyncLeases),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const row = asyncLeases.find(
            (l) =>
              (where.id ? l.id === where.id : l.instanceId === where.instanceId) &&
              (!where.status?.not || l.status !== where.status.not),
          );
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      platformUser: { findMany: jest.fn(async () => [{ id: 'admin-1', username: 'admin' }]) },
    };
    let rejectSched!: (e: Error) => void;
    const aPool = {
      scheduleSingleContainer: jest.fn(
        () =>
          new Promise((_r, rej) => {
            rejectSched = rej;
          }),
      ),
      getHost: jest.fn(),
      getSingleDeployment: jest.fn(),
      destroySingleContainer: jest.fn(async () => undefined),
    };
    const aPersist = new ContainerHostPoolPersistenceService(aPrisma as any, aPool as any);
    const aCtrl = new ContainerRuntimeController(
      aPool as any,
      aPersist,
      new ContainerExecTerminalService({ tokenSecret: 'x'.repeat(48) }, { resolveDockerClient: jest.fn() }),
    );
    await runInCloudWorkspace(OS_SCOPE, async () => {
      let code = 0;
      const acc = await aCtrl.launchSingleContainer(
        { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any,
        { instanceId: 'ctr-fail-async', node: baseSingleNode, pullImage: true },
        undefined,
        {
          status: (c: number) => {
            code = c;
          },
        } as any,
      );
      expect(code).toBe(HttpStatus.ACCEPTED);
      expect(acc.status).toBe('creating');
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      rejectSched(new Error('lookup registry: server misbehaving'));
      await new Promise((r) => setTimeout(r, 15));
      expect(asyncLeases[0].status).toBe('failed');
      await aCtrl.destroyContainer(
        { adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any,
        'ctr-fail-async',
      );
      expect(billingCreate).not.toHaveBeenCalled();
      expect(await aPersist.listLeasesForBilling(OS_SCOPE.cloudWorkspaceId)).toEqual([]);
    });
    expect(
      (
        await aPersist.completePendingSingleLease({
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          leaseId: 'missing',
          host: mkHost('h-c', 'leased_dedicated_single'),
          container: {
            deploymentMode: 'single_dedicated_fallback',
            instanceId: 'c-x',
            ownerId: 'u1',
            hostKey: 'h-c',
            nodeKey: 'web',
            zoneKey: 'single',
            containerId: 'dc',
            containerName: 'cr',
            dockerNetworkName: 'n',
            dockerNetworkId: 'ni',
            status: 'running',
            spec: baseSingleNode,
          },
          externalAccess: { mode: 'none' },
        })
      ).updated,
    ).toBe(false);
    expect(upsertHost).not.toHaveBeenCalled();

    // Driver timeout cleanup, no private key in user_data, /0 rejection, auto-init single-flight, SG rollback & reconciliation
    const delSrv: string[] = [];
    const delPort: string[] = [];
    const createdPayloads: any[] = [];
    const baseInfra: PoolInfrastructureContract = {
      poolId: 'p1',
      resourceNamePrefix: 'cr',
      managementNetworkId: 'n1',
      managementSubnetId: 's1',
      managementSubnetCidr: '10.99.0.0/24',
      managementSecurityGroupId: 'sg1',
      dockerTlsPort: 2376,
      controlPlaneCidrs: ['10.99.0.2/32'],
      bootstrapEndpointUrl: 'http://api:3001/internal/openstack/container-hosts/bootstrap-tls',
      dockerTlsCaCertPem: DUMMY_CA,
      goldenImageId: 'img1',
      flavorName: 'm1.medium',
    };
    const tDriver = new RealOpenStackContainerHostDriver(
      undefined,
      async () =>
        ({
          listFlavors: jest.fn(async () => [{ id: 'f1', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 }]),
          createPort: jest.fn(async () => ({ id: 'p-t1', fixedIps: [{ ipAddress: '10.99.0.15' }] })),
          createServer: jest.fn(async (p: any) => {
            createdPayloads.push(p);
            return { id: 's-t1' };
          }),
          getServer: jest.fn(async () => ({ id: 's-t1', status: 'BUILD' })),
          deleteServer: jest.fn(async (id: string) => {
            delSrv.push(id);
          }),
          deletePort: jest.fn(async (id: string) => {
            delPort.push(id);
          }),
        }) as any,
      new HostBootstrapTokenService({ tokenSecret: 'c'.repeat(40) }),
      { pollIntervalMs: 5, maxWaitMs: 25 },
    );
    await expect(
      tDriver.provisionWarmHost({
        poolId: 'p1',
        hostKey: 'h-t',
        role: 'warm',
        usernsRemapRequired: true,
        dockerMtu: 1450,
        bootstrapServerCertPem: DUMMY_CERT,
        bootstrapServerKeyPem: DUMMY_KEY,
        infrastructure: baseInfra,
        metadata: {},
      }),
    ).rejects.toThrow(/timed out/);
    expect(delSrv).toEqual(['s-t1']);
    expect(delPort).toEqual(['p-t1']);
    expect(Buffer.from(createdPayloads[0].userDataBase64, 'base64').toString('utf8')).not.toContain(
      'PRIVATE KEY',
    );
    await expect(
      tDriver.provisionWarmHost({
        poolId: 'p1',
        hostKey: 'h-bad',
        role: 'shared_single',
        usernsRemapRequired: true,
        dockerMtu: 1450,
        metadata: {},
        infrastructure: {
          ...baseInfra,
          externalPlatformMode: true,
          externalNetworkId: 'ext-1',
          controlPlaneCidrs: ['10.0.0.0/0'],
          platformSourceCidrs: ['10.0.0.0/0'],
        },
      }),
    ).rejects.toThrow(/\/0|wildcard/i);

    const merged = mergeWorkspaceContainerHostInfrastructure(undefined, {
      defaultZoneId: 'nova',
      providerConfig: {
        authUrl: 'https://k.example.com:5000/v3',
        authType: 'application_credential',
        containerHostPool: {
          externalPlatformMode: true,
          platformSourceCidrs: ['203.0.113.10/32'],
          bootstrapEndpointUrl: 'https://p.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
        },
      },
    });
    const autoInfra: PoolInfrastructureContract = {
      ...merged.infrastructure,
      managementNetworkId: '',
      managementSubnetId: '',
      managementSecurityGroupId: '',
      dockerTlsCaCertPem: DUMMY_CA,
      goldenImageId: 'img-1',
      externalNetworkId: 'ext-1',
      singleContainerProxyPortMin: 30000,
      singleContainerProxyPortMax: 44999,
      controlPlaneCidrs: ['203.0.113.10/32'],
    };
    const createNet = jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { id: 'net-a', name: 'cr-chost-mgmt-net' };
    });
    const concClient = {
      listNetworks: jest.fn(async () => []),
      createNetwork: createNet,
      listSubnets: jest.fn(async () => []),
      createSubnet: jest.fn(async () => ({
        id: 'sub-a',
        name: 'cr-chost-mgmt-subnet',
        cidr: '10.240.0.0/24',
      })),
      listRouters: jest.fn(async () => [
        { id: 'rtr-1', name: 'cr-chost-mgmt-router', externalGatewayInfo: { networkId: 'ext-1' } },
      ]),
      createRouter: jest.fn(),
      listPorts: jest.fn(async () => []),
      addRouterInterface: jest.fn(async () => undefined),
      listSecurityGroups: jest.fn(async () => []),
      createSecurityGroup: jest.fn(async () => ({
        id: 'sg-a',
        name: 'cr-chost-mgmt-sg',
        securityGroupRules: [],
      })),
      createSecurityGroupRule: jest.fn(async () => ({})),
      deleteSecurityGroup: jest.fn(async () => undefined),
    } as unknown as OpenStackClient;
    const ensureFn = (
      new RealOpenStackContainerHostDriver(undefined, async () => concClient) as any
    ).ensureContainerHostInfrastructure.bind(
      new RealOpenStackContainerHostDriver(undefined, async () => concClient),
    );
    const [r1, r2] = await Promise.all([
      ensureFn(concClient, autoInfra, undefined, 'RegionOne', 'ws-lk'),
      ensureFn(concClient, autoInfra, undefined, 'RegionOne', 'ws-lk'),
    ]);
    expect([r1.managementNetworkId, r2.managementNetworkId]).toEqual(['net-a', 'net-a']);
    expect(createNet).toHaveBeenCalledTimes(1);

    const delSg = jest.fn(async () => undefined);
    await expect(
      ensureFn(
        {
          ...concClient,
          listNetworks: jest.fn(async () => [{ id: 'ne', name: 'cr-chost-mgmt-net' }]),
          listSubnets: jest.fn(async () => [
            { id: 'se', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24', ipVersion: 4 },
          ]),
          createSecurityGroup: jest.fn(async () => ({
            id: 'sg-orphan',
            name: 'cr-chost-mgmt-sg',
            securityGroupRules: [],
          })),
          createSecurityGroupRule: jest.fn(async () => {
            throw new Error('Neutron quota exceeded');
          }),
          deleteSecurityGroup: delSg,
        } as unknown as OpenStackClient,
        autoInfra,
        undefined,
        'RegionOne',
        'ws-rb',
      ),
    ).rejects.toThrow(/quota/i);
    expect(delSg).toHaveBeenCalledWith('sg-orphan', { ignoreNotFound: true, regionId: 'RegionOne' });

    const recRules: any[] = [];
    const attachRtr = jest.fn(async () => undefined);
    const reuseRes = await ensureFn(
      {
        listNetworks: jest.fn(async () => [{ id: 'np', name: 'cr-chost-mgmt-net' }]),
        listSubnets: jest.fn(async () => [
          { id: 'sp', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24', ipVersion: 4 },
        ]),
        listRouters: jest.fn(async () => [
          { id: 'rp', name: 'cr-chost-mgmt-router', externalGatewayInfo: { networkId: 'ext-1' } },
        ]),
        createRouter: jest.fn(),
        listPorts: jest.fn(async () => []),
        addRouterInterface: attachRtr,
        listSecurityGroups: jest.fn(async () => [
          {
            id: 'sg-pre',
            name: 'cr-chost-mgmt-sg',
            securityGroupRules: [
              {
                direction: 'ingress',
                protocol: 'tcp',
                port_range_min: 2376,
                port_range_max: 2376,
                remote_ip_prefix: '203.0.113.10/32',
              },
            ],
          },
        ]),
        createSecurityGroupRule: jest.fn(async (i: any) => {
          recRules.push(i);
          return {};
        }),
      } as unknown as OpenStackClient,
      autoInfra,
      undefined,
      'RegionOne',
      'ws-reuse',
    );
    expect(reuseRes.managementSecurityGroupId).toBe('sg-pre');
    expect(attachRtr).toHaveBeenCalledWith('rp', { subnetId: 'sp' }, 'RegionOne');
    expect(recRules).toEqual([
      expect.objectContaining({
        securityGroupId: 'sg-pre',
        portRangeMin: 30000,
        portRangeMax: 44999,
        remoteIpPrefix: '203.0.113.10/32',
      }),
    ]);
  });

  it('covers hybrid teardown draining/destroyed (never warm), on-demand hydration, 409 retry, concurrent cap/reset & controller security boundaries', async () => {
    const failUps: any[] = [];
    const failPersist = new ContainerHostPoolPersistenceService(
      {
        containerHostPoolNode: {
          findMany: jest.fn(async () => [
            {
              hostKey: 'rh-1',
              novaServerId: 'srv-1',
              managementPortId: 'm1',
              attachedPortIds: ['pz-1'],
              attachedZonesJson: { dmz: { portId: 'pz-2' } },
            },
          ]),
          findFirst: jest.fn(async () => null),
          updateMany: jest.fn(async (a: any) => {
            failUps.push(a);
            return { count: 1 };
          }),
        },
        containerHostLease: {
          findMany: jest.fn(async () => []),
          findFirst: jest.fn(async () => null),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
      } as any,
      {
        listRangeDeployments: jest.fn(() => []),
        destroyRangeContainers: jest.fn(async () => {
          throw new Error('lost');
        }),
        getHost: jest.fn(() => ({ hostKey: 'rh-1' })),
        destroyHostByKey: jest.fn(async () => {
          throw new Error('Nova 503');
        }),
      } as any,
    );
    await expect(
      failPersist.cleanupRangeContainers({
        rangeInstanceId: 'r-99',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        account: { provider: 'alibaba_cloud' } as any,
        resources: [
          {
            type: 'openstack_port',
            id: 'pz-1',
            containerPortKind: 'container_host_port',
            containerHostPoolId: 'p1',
            attachedInstanceId: 'srv-1',
          },
        ],
      }),
    ).rejects.toThrow(/draining/);
    expect(failUps.some((u) => u.data.state === 'draining' && u.data.healthy === false)).toBe(true);
    expect(failUps.some((u) => u.data.state === 'warm')).toBe(false);

    const okUps: any[] = [];
    const relAll = jest.fn(async () => ({ releasedCount: 0 }));
    const relScoped = jest.fn(async () => ({ releasedCount: 1 }));
    const okRes = await new ContainerHostPoolPersistenceService(
      {
        containerHostPoolNode: {
          findMany: jest.fn(async () => [
            {
              hostKey: 'rh-ok',
              novaServerId: 'srv-ok',
              managementPortId: 'm-ok',
              attachedPortIds: ['pz-ok'],
            },
          ]),
          findFirst: jest.fn(async () => null),
          updateMany: jest.fn(async (a: any) => {
            okUps.push(a);
            return { count: 1 };
          }),
        },
        containerHostLease: {
          findMany: jest.fn(async () => []),
          findFirst: jest.fn(async () => null),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
      } as any,
      {
        listRangeDeployments: jest.fn(() => [{ rangeInstanceId: 'r-100' }]),
        destroyRangeContainers: jest.fn(async () => undefined),
      } as any,
      { releaseAllMappingsForResourceId: relAll, releaseMappingsForResource: relScoped } as any,
    ).cleanupRangeContainers({
      rangeInstanceId: 'r-100',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      account: {
        provider: 'openstack',
        accountUidResolved: true,
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        defaultRegion: 'RegionOne',
        providerConfig: { authUrl: 'https://k/v3', authType: 'application_credential' },
      } as any,
      preserveVmPortMappings: true,
      resources: [],
    });
    expect((okRes as any).releasedViaPool).toEqual({ attempted: true, released: true, error: null });
    expect(okUps.some((u) => u.data.state === 'destroyed')).toBe(true);
    expect(okUps.some((u) => u.data.state === 'warm')).toBe(false);
    expect(relAll).not.toHaveBeenCalled();
    expect(relScoped).toHaveBeenCalledWith(OS_SCOPE.cloudWorkspaceId, 'single_container', 'r-100');

    // On-demand hydration + 409 PortInUse retry + concurrent cap + reset orphan cleanup
    const hDocker = createFakeDockerClient('hy').client;
    const hDriver = {
      provisionWarmHost: jest.fn(),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(async () => undefined),
    };
    const hPool = new ContainerHostPoolService(
      { poolId: 'p-hy', minWarmHosts: 0, maxPoolHosts: 4, idleTtlMs: 60_000, maxSingleContainersPerHost: 4 },
      hDriver,
      () => hDocker,
    );
    const sLease = {
      id: 'ls-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostPoolNodeId: 'n1',
      hostKey: 'single-1',
      leaseKind: 'single_isolated',
      instanceId: 'inst-s1',
      ownerUserId: 'u1',
      status: 'active',
      deploymentDetails: {
        containerId: 'ctr-old',
        containerName: 'cr-s1',
        nodeKey: 'web',
        zoneKey: 'single',
        dockerNetworkName: 'n1',
        dockerNetworkId: 'ni1',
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
    const rLease = {
      id: 'lr-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostPoolNodeId: 'n2',
      hostKey: 'range-1',
      leaseKind: 'range_hybrid',
      instanceId: 'inst-r1',
      ownerUserId: 'u1',
      status: 'active',
      deploymentDetails: {
        attachedZones: [{ zoneKey: 'dmz', portId: 'p-dmz', linuxInterfaceName: 'eth1' }],
        deployments: [
          {
            nodeKey: 'app',
            zoneKey: 'dmz',
            hostKey: 'range-1',
            containerId: 'ctr-r1',
            containerName: 'cr-r1',
            image: 'nginx:alpine',
          },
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
    const hyCtrl = new ContainerRuntimeController(
      hPool,
      new ContainerHostPoolPersistenceService(
        {
          containerHostPoolNode: {
            findFirst: jest.fn(async ({ where }: any) => ({
              cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
              hostKey: where.hostKey,
              novaServerId: `srv-${where.hostKey}`,
              poolId: 'p-hy',
              managementPortId: 'm1',
              managementIp: '10.90.0.10',
              managementFloatingIp: null,
              dockerEndpoint: 'https://10.90.0.10:2376',
              availabilityZone: 'nova',
              role: where.hostKey === 'range-1' ? 'leased_range' : 'shared_single',
              state: 'ready',
              usernsRemapEnabled: true,
              leasedRangeInstanceId: where.hostKey === 'range-1' ? 'inst-r1' : null,
              leasedSingleInstanceId: null,
              allocatedPortsJson: {},
              attachedZonesJson:
                where.hostKey === 'range-1'
                  ? {
                      dmz: {
                        zoneKey: 'dmz',
                        portId: 'p-dmz',
                        linuxInterfaceName: 'eth1',
                        dockerNetworkId: 'dn1',
                        dockerNetworkName: 'cr-dmz',
                        macAddress: 'aa:bb:cc:dd:ee:ff',
                        networkId: 'n1',
                        subnetId: 's1',
                        noFixedIp: true,
                        portOwner: 'opentofu_range_state',
                        allowedAddressPairs: [],
                        reservedContainerPortIds: [],
                      },
                    }
                  : {},
              createdAt: new Date(),
              lastUsedAt: new Date(),
              healthy: true,
            })),
            upsert: jest.fn(async () => ({})),
            updateMany: jest.fn(async () => ({ count: 1 })),
          },
          containerHostLease: {
            findMany: jest.fn(async ({ where }: any) =>
              [sLease, rLease].filter((l) => l.instanceId === where.instanceId),
            ),
            findFirst: jest.fn(
              async ({ where }: any) =>
                [sLease, rLease].find((l) => l.instanceId === where.instanceId) ?? null,
            ),
            updateMany: jest.fn(async () => ({ count: 1 })),
          },
        } as any,
        hPool,
      ),
      {} as any,
      {} as any,
    );
    await runInCloudWorkspace(OS_SCOPE, async () => {
      const req = { adminUser: { id: 'u1', role: 'user', isPlatformManager: false } } as any;
      expect((await hyCtrl.stopContainer(req, 'inst-s1')).status).toBe('stopped');
      expect((await hyCtrl.startContainer(req, 'inst-s1')).status).toBe('running');
      expect((await hyCtrl.resetContainer(req, 'inst-s1')).container.containerId).toMatch(/^hy-ctr-/);
      expect(
        (await hyCtrl.snapshotContainer(req, 'inst-s1', { targetRepo: 'users/u1/app', targetTag: 'v2' }))
          .imageRef,
      ).toContain('users/u1/app:v2');
      expect((await hyCtrl.destroyContainer(req, 'inst-r1')).status).toBe('released');
      expect(hDriver.detachPortFromHost).toHaveBeenCalledWith(
        'srv-range-1',
        'p-dmz',
        OS_SCOPE.cloudWorkspaceId,
      );
    });

    let getCalls = 0;
    let delPortCalls = 0;
    await new RealOpenStackContainerHostDriver(
      undefined,
      async () =>
        ({
          deleteServer: jest.fn(async () => undefined),
          getServer: jest.fn(async () => (++getCalls === 1 ? { id: 'srv-1', status: 'ACTIVE' } : null)),
          deletePort: jest.fn(async () => {
            if (++delPortCalls < 3) throw Object.assign(new Error('409 PortInUse'), { status: 409 });
          }),
        }) as any,
      undefined,
      { pollIntervalMs: 1, maxWaitMs: 500 },
    ).destroyHost(mkHost('h-409', 'warm', { instanceId: 'srv-1', managementPortId: 'pm-1' }));
    expect([getCalls, delPortCalls]).toEqual([2, 3]);

    const pullGate = createGate();
    let pulls = 0;
    const capDocker = createFakeDockerClient('cap').client;
    capDocker.pullImage = jest.fn(async (image) => {
      if (++pulls === 1) await pullGate.promise;
      return { image, statusLines: [] };
    });
    const capDriver = {
      provisionWarmHost: jest.fn(async (req) =>
        mkHost(req.hostKey, 'shared_single', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }),
      ),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(),
      detachPortFromHost: jest.fn(),
    };
    const capPool = new ContainerHostPoolService(
      { poolId: 'p-cap', minWarmHosts: 0, maxPoolHosts: 2, idleTtlMs: 60_000, maxSingleContainersPerHost: 1 },
      capDriver,
      () => capDocker,
    );
    capPool.registerHost(
      mkHost('single-1', 'shared_single', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }),
    );
    const pA = capPool.scheduleSingleContainer({
      singleInstanceId: 'ia',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      ownerId: 'u1',
      node: {
        nodeKey: 'n1',
        name: 'n1',
        image: 'nginx:alpine',
        zoneKey: 'single',
        fixedIp: '172.30.0.2',
        subnetCidr: '172.30.0.0/24',
      },
    });
    const pB = capPool.scheduleSingleContainer({
      singleInstanceId: 'ib',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      ownerId: 'u2',
      node: {
        nodeKey: 'n2',
        name: 'n2',
        image: 'nginx:alpine',
        zoneKey: 'single',
        fixedIp: '172.30.0.3',
        subnetCidr: '172.30.0.0/24',
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    pullGate.release();
    const [cA, cB] = await Promise.all([pA, pB]);
    expect(cA.hostKey).not.toBe(cB.hostKey);

    let starts = 0;
    const rDocker = createFakeDockerClient('rst');
    rDocker.client.startContainer = jest.fn(async () => {
      if (++starts === 2) throw new Error('OCI start failure');
    });
    const rstPool = new ContainerHostPoolService(
      { poolId: 'p-rst', minWarmHosts: 0, maxPoolHosts: 2, idleTtlMs: 60_000, maxSingleContainersPerHost: 4 },
      capDriver,
      () => rDocker.client,
    );
    rstPool.registerHost(
      mkHost('single-r', 'shared_single', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }),
    );
    await rstPool.scheduleSingleContainer({
      singleInstanceId: 'ir1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      ownerId: 'u1',
      node: {
        nodeKey: 'web',
        name: 'web',
        image: 'nginx:alpine',
        zoneKey: 'single',
        fixedIp: '172.30.0.2',
        subnetCidr: '172.30.0.0/24',
      },
    });
    await expect(rstPool.resetContainerNode({ instanceId: 'ir1' })).rejects.toThrow(/OCI start failure/);
    expect(rDocker.state.removedIds).toContain('rst-ctr-2');
    const retried = await rstPool.resetContainerNode({ instanceId: 'ir1' });
    expect(retried.status).toBe('running');
    expect(rstPool.getHost('single-r', OS_SCOPE.cloudWorkspaceId)!.activeSingleContainerIds).toEqual([
      retried.containerId,
    ]);

    // Controller security boundaries (permissions, DTO breakout ban, snapshot/exec-token, flavors, contexts, workspace delete)
    expect(apiPermissionRule('GET', '/admin/openstack/flavors')).toEqual({
      method: 'GET',
      path: /^\/admin\/openstack\/flavors$/,
      all: ['module.range.access'],
    });
    expect(apiPermissionRule('POST', '/admin/openstack/containers/inst-1/snapshot')).toMatchObject({
      all: ['range.instance.control', 'range.image.write'],
    });
    expect(apiPermissionRule('POST', '/admin/openstack/containers/inst-1/exec-token')).toMatchObject({
      all: ['range.instance.control', 'range.credentials.read'],
    });
    expect(
      (
        await validate(
          plainToInstance(LaunchSingleContainerDto, {
            instanceId: 'inst-1',
            node: { image: 'nginx:alpine', cpuLimit: 100 },
          }),
        )
      ).length,
    ).toBeGreaterThan(0);

    const userReq = {
      adminUser: { id: 'u1', username: 'u1', role: 'user', isPlatformManager: false },
    } as any;
    const adminReq = {
      adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
    } as any;
    const secLease = {
      id: 'ls',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'single-1',
      leaseKind: 'single_isolated',
      instanceId: 'inst-snap',
      ownerUserId: 'u1',
      status: 'active',
      deploymentDetails: { containerId: 'c1' },
      externalAccess: {},
    };
    const secCtrl = new ContainerRuntimeController(
      {
        getSingleDeployment: () => undefined,
        listRangeDeployments: () => [],
        snapshotContainerNode: jest.fn(),
      } as any,
      {
        listLeases: async () => [
          secLease,
          { ...secLease, id: 'lc', instanceId: 'inst-creating', status: 'creating' },
          { ...secLease, id: 'lt', instanceId: 'inst-teaching', status: 'active' },
        ],
        hydrateLeaseIntoPool: async () => true,
      } as any,
      { issueExecToken: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      {
        openStackContainerImage: {
          findFirst: jest.fn(async () => ({ id: 'ip', ownerUserId: 'admin-1', visibility: 'platform' })),
        },
        rangeInstance: {
          findUnique: jest.fn(async ({ where }: any) => ({
            teachingAttemptId: where.id === 'inst-teaching' ? 'att-1' : null,
            teachingPaperItemId: where.id === 'inst-teaching' ? 'item-1' : null,
          })),
        },
      } as any,
    );
    await runInCloudWorkspace(OS_SCOPE, async () => {
      await expect(
        secCtrl.launchSingleContainer(userReq, {
          instanceId: 'i1',
          node: { image: 'nginx:alpine', bindMounts: [{ source: '/', target: '/host' }] },
        } as any),
      ).rejects.toThrow(BadRequestException);
      await expect(
        secCtrl.launchSingleContainer(adminReq, {
          instanceId: 'i2',
          node: { image: 'nginx:alpine', hostNetwork: true },
        } as any),
      ).rejects.toThrow(BadRequestException);
      await expect(
        secCtrl.launchSingleContainer(userReq, {
          instanceId: 'i3',
          node: { image: 'nginx:alpine', ports: [{ containerPort: 80, hostPort: 8080 }] },
        } as any),
      ).rejects.toThrow(BadRequestException);
      await expect(
        secCtrl.launchSingleContainer(userReq, {
          instanceId: 'i4',
          node: { image: 'nginx:alpine', privileged: true },
        } as any),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        secCtrl.snapshotContainer(userReq, 'inst-snap', {
          targetRepo: 'users/u1/app',
          targetTag: 'v1',
          push: false,
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        secCtrl.snapshotContainer(userReq, 'inst-snap', { targetRepo: 'lab/dvwa', targetTag: 'v1' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        secCtrl.snapshotContainer(userReq, 'inst-snap', { targetRepo: 'alpine', targetTag: '3.20' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        secCtrl.snapshotContainer(userReq, 'inst-snap', { targetRepo: 'users/u1/shared', targetTag: 'v1' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(secCtrl.issueExecToken(userReq, 'inst-creating', {})).rejects.toThrow(BadRequestException);
      await expect(secCtrl.issueExecToken(userReq, 'inst-teaching', {})).rejects.toThrow(ForbiddenException);
    });

    const tmplSvc = new RangeTemplatesService({} as any);
    expect(() =>
      (tmplSvc as any).assertTemplateContainerSecurityPolicy(
        {
          compiledProvisionSpec: {
            containers: [{ key: 'c1', bindMounts: [{ source: '/etc', target: '/etc' }] }],
          },
        },
        { id: 'admin-1', isPlatformManager: true },
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      (tmplSvc as any).assertTemplateContainerSecurityPolicy(
        { compiledProvisionSpec: { containers: [{ key: 'c1', privileged: true }] } },
        { id: 'u1', isPlatformManager: false },
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      (tmplSvc as any).assertTemplateContainerSecurityPolicy(
        { compiledProvisionSpec: { containers: [{ key: 'c1', privileged: true }] } },
        { id: 'admin-1', isPlatformManager: true },
      ),
    ).not.toThrow();

    const ctxSvc = new CloudAccountContextsService({
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({
          id: OS_SCOPE.cloudWorkspaceId,
          provider: 'openstack',
          archivedAt: null,
          activeCloudAccountContextId: 'ctx-secret',
        })),
      },
      cloudAccountContext: { findFirst: jest.fn(async () => ({ id: 'ctx-secret' })) },
    } as never);
    jest
      .spyOn(ctxSvc, 'listOpenStackFlavors')
      .mockResolvedValueOnce({
        provider: 'openstack',
        cloudAccountContextId: 'ctx-secret',
        regionId: 'RegionOne',
        flavors: [{ id: 'f1', name: 'm1.small', vcpus: 2, ram: 2048, disk: 20 }],
      });
    expect(
      await runInCloudWorkspace(OS_SCOPE, () =>
        new OpenStackCatalogController(ctxSvc).listWorkspaceFlavors(),
      ),
    ).not.toHaveProperty('cloudAccountContextId');
    expect(
      (
        await new CloudAccountContextsController(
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
                providerConfig: { authUrl: 'https://k/v3' },
                lastError: 'internal',
                status: 'ready',
                isActive: true,
              },
            ],
          } as any,
          {} as any,
          {} as any,
        ).list(userReq)
      )[0],
    ).toMatchObject({ accountUid: '', imageImportBucket: '', providerConfig: null, lastError: null });

    const delTx = {
      $executeRaw: jest.fn(async () => 0),
      platformUser: {
        findUnique: jest.fn(async () => ({
          id: 'admin-1',
          isPlatformManager: true,
          selectedCloudWorkspaceId: 'ws-other',
        })),
      },
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({
          id: 'ws-os',
          displayName: 'OS',
          provider: 'openstack',
          accountUid: 'a:b',
          isReadOnly: false,
          archivedAt: null,
        })),
        findUniqueOrThrow: jest.fn(async () => ({
          id: 'ws-os',
          displayName: 'OS',
          provider: 'openstack',
          accountUid: 'a:b',
          isReadOnly: false,
          archivedAt: null,
        })),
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
    await expect(
      new CloudWorkspacesService({
        ...delTx,
        $transaction: jest.fn(async (fn: any) => fn(delTx)),
      } as never).remove(
        { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
        'ws-os',
      ),
    ).rejects.toThrow(ConflictException);
    expect(
      readFileSync(join(__dirname, '../src/gateway/platform-ingress-gateway-main.ts'), 'utf8'),
    ).toContain('cloudWorkspace: { archivedAt: null }');
  });
});

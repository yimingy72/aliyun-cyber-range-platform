import { HttpStatus } from '@nestjs/common';
import type { OpenStackClient } from '../src/admin/openstack-client';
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
  type DockerContainerCreateOptions,
  type DockerIpvlanNetworkCreateSpec,
  type DockerIsolatedBridgeNetworkSpec,
  type DockerMtlsClientLike,
  type OpenStackContainerHostDriver,
  type OpenStackContainerNetworkZoneSpec,
  type OpenStackContainerNodeSpec,
  type PlannedContainerNftablesPolicy,
  type PoolInfrastructureContract,
  type PrecreatedOpenTofuHostZonePort,
  type ProvisionWarmHostRequest,
} from '../src/container-runtime';

function createFakeDockerClient(hostKey: string) {
  let seq = 0;
  const createdContainers: Array<{ id: string; pid: number; options: DockerContainerCreateOptions }> = [];
  const startedIds: string[] = [];
  const stoppedIds: string[] = [];
  const restartedIds: string[] = [];
  const removedIds: string[] = [];
  const ipvlanNetworks: Array<{ id: string; spec: DockerIpvlanNetworkCreateSpec }> = [];
  const bridgeNetworks: Array<{ id: string; spec: DockerIsolatedBridgeNetworkSpec }> = [];
  const removedNetworks: string[] = [];
  const pulledImages: string[] = [];
  const committed: Array<{ containerId: string; repo: string; tag: string }> = [];
  const pushed: Array<{ repo: string; tag: string }> = [];
  let failOnCreateName: string | null = null;
  let closed = false;
  let healthy = true;

  const client: DockerMtlsClientLike = {
    ping: jest.fn(async () => healthy),
    pullImage: jest.fn(async (image: string) => {
      pulledImages.push(image);
      return { image, statusLines: ['Downloaded'] };
    }),
    createContainer: jest.fn(async (options: DockerContainerCreateOptions) => {
      if (failOnCreateName && options.name.includes(failOnCreateName)) {
        throw new Error(`Simulated Docker create failure on ${options.name}`);
      }
      seq += 1;
      const id = `${hostKey}-ctr-${seq}`;
      const pid = 10_000 + seq;
      createdContainers.push({ id, pid, options });
      return { id, warnings: [] };
    }),
    startContainer: jest.fn(async (id: string) => {
      startedIds.push(id);
      const found = createdContainers.find((c) => c.id === id);
      if (found) found.pid += 100;
    }),
    stopContainer: jest.fn(async (id: string) => {
      stoppedIds.push(id);
    }),
    restartContainer: jest.fn(async (id: string) => {
      restartedIds.push(id);
      const found = createdContainers.find((c) => c.id === id);
      if (found) found.pid += 100;
    }),
    removeContainer: jest.fn(async (id: string) => {
      removedIds.push(id);
    }),
    inspectContainer: jest.fn(async (id: string) => {
      const found = createdContainers.find((c) => c.id === id);
      return {
        Id: id,
        Name: `/${id}`,
        State: { Running: true, Status: 'running', Pid: found?.pid ?? 12_345 },
      };
    }),
    listContainers: jest.fn(async () => []),
    commitContainer: jest.fn(async ({ containerId, repo, tag }) => {
      committed.push({ containerId, repo, tag });
      return { id: `sha256:commit-${containerId}`, imageRef: `${repo}:${tag}` };
    }),
    pushImage: jest.fn(async ({ repo, tag }) => {
      pushed.push({ repo, tag });
      return { imageRef: `${repo}:${tag}`, digest: 'sha256:pushed-digest', statusLines: ['Pushed'] };
    }),
    createIpvlanNetwork: jest.fn(async (spec: DockerIpvlanNetworkCreateSpec) => {
      seq += 1;
      const id = `${hostKey}-ipvlan-${seq}`;
      ipvlanNetworks.push({ id, spec });
      return { id };
    }),
    createIsolatedBridgeNetwork: jest.fn(async (spec: DockerIsolatedBridgeNetworkSpec) => {
      seq += 1;
      const id = `${hostKey}-bridge-${seq}`;
      bridgeNetworks.push({ id, spec });
      return { id };
    }),
    inspectNetwork: jest.fn(async (id: string) => ({ Id: id, Name: id, Driver: 'bridge' })),
    removeNetwork: jest.fn(async (id: string) => {
      removedNetworks.push(id);
    }),
    createExec: jest.fn(async () => ({ id: 'exec-1' })),
    startExecStream: jest.fn(),
    resizeExec: jest.fn(async () => undefined),
    inspectExec: jest.fn(async () => ({ ID: 'exec-1', Running: false, ExitCode: 0 })),
    close: jest.fn(() => {
      closed = true;
    }),
  };

  return {
    client,
    state: {
      createdContainers,
      startedIds,
      stoppedIds,
      restartedIds,
      removedIds,
      ipvlanNetworks,
      bridgeNetworks,
      removedNetworks,
      pulledImages,
      committed,
      pushed,
      isClosed: () => closed,
      setFailOnCreateName: (name: string | null) => {
        failOnCreateName = name;
      },
      setHealthy: (v: boolean) => {
        healthy = v;
      },
    },
  };
}

function createHarness(initialNow = new Date('2026-12-14T10:00:00.000Z')) {
  let now = new Date(initialNow);
  let hostSeq = 0;
  let failDetachWith500 = false;
  let failNetnsApply = false;
  const events: string[] = [];
  const destroyedHostKeys: string[] = [];
  const attachedPorts: Array<{ instanceId: string; portId: string }> = [];
  const detachedPorts: Array<{ instanceId: string; portId: string }> = [];
  const appliedNetnsPolicies: Array<{ pid: number; nodeKey: string }> = [];
  const removedNetnsPolicies: Array<{ pid: number; nodeKey: string }> = [];
  const appliedParentGuards: string[] = [];
  const provisionedRequests: Array<{ hostKey: string; role: string; usernsRemapRequired: boolean; metadata: Record<string, string> }> = [];
  const clientsByHost = new Map<string, ReturnType<typeof createFakeDockerClient>>();

  const ensureClient = (hostKey: string) => {
    let existing = clientsByHost.get(hostKey);
    if (!existing) {
      existing = createFakeDockerClient(hostKey);
      clientsByHost.set(hostKey, existing);
    }
    return existing;
  };

  const makeHost = (
    hostKey: string,
    state: ContainerHostRecord['state'],
    options?: { usernsRemapEnabled?: boolean; managementFloatingIp?: string | null; createdAt?: string },
  ): ContainerHostRecord => {
    hostSeq += 1;
    const createdAt = options?.createdAt ?? now.toISOString();
    return {
      hostKey,
      instanceId: `nova-inst-${hostSeq}`,
      poolId: 'pool-a',
      managementPortId: `mgmt-port-${hostSeq}`,
      managementIp: `10.240.0.${10 + hostSeq}`,
      managementFloatingIp: options?.managementFloatingIp === undefined ? `203.0.113.${10 + hostSeq}` : options.managementFloatingIp,
      dockerEndpoint: `https://10.240.0.${10 + hostSeq}:2376`,
      availabilityZone: 'nova',
      state,
      usernsRemapEnabled: options?.usernsRemapEnabled ?? (state === 'shared_single'),
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      createdAt,
      lastUsedAt: createdAt,
      healthy: true,
    };
  };

  const driver: OpenStackContainerHostDriver = {
    provisionWarmHost: jest.fn(async ({ hostKey, role, usernsRemapRequired, metadata }) => {
      provisionedRequests.push({ hostKey, role, usernsRemapRequired, metadata });
      const state =
        role === 'shared_single' ? 'shared_single' : role === 'dedicated' ? 'leased_dedicated_single' : 'warm';
      return makeHost(hostKey, state, { usernsRemapEnabled: usernsRemapRequired || role === 'shared_single' });
    }),
    destroyHost: jest.fn(async (host) => {
      events.push(`destroy_host:${host.hostKey}`);
      destroyedHostKeys.push(host.hostKey);
    }),
    attachPortToHost: jest.fn(async (instanceId, portId) => {
      events.push(`attach_port:${portId}`);
      attachedPorts.push({ instanceId, portId });
      return {
        portId,
        macAddress: `fa:16:3e:aa:bb:${portId.slice(-2)}`,
      };
    }),
    detachPortFromHost: jest.fn(async (instanceId, portId) => {
      if (failDetachWith500) {
        const err = new Error('Nova API 500 Internal Server Error during detach') as Error & { statusCode?: number };
        err.statusCode = 500;
        throw err;
      }
      events.push(`detach_port:${portId}`);
      detachedPorts.push({ instanceId, portId });
    }),
    prepareIpvlanParentByMac: jest.fn(async (_host, mac) => {
      events.push(`prepare_mac:${mac}`);
      return `ens_${mac.slice(-2)}`;
    }),
    applyParentNetdevGuard: jest.fn(async (_host, dev) => {
      events.push(`apply_netdev:${dev}`);
      appliedParentGuards.push(dev);
    }),
    removeParentNetdevGuard: jest.fn(async (_host, dev) => {
      events.push(`remove_netdev:${dev}`);
    }),
    applyContainerNetnsNftables: jest.fn(async (_host, pid: number, policy: PlannedContainerNftablesPolicy) => {
      if (failNetnsApply) {
        throw new Error(`nsenter nft failed for ${policy.nodeKey}`);
      }
      events.push(`apply_netns:${policy.nodeKey}:${pid}`);
      appliedNetnsPolicies.push({ pid, nodeKey: policy.nodeKey });
    }),
    removeContainerNetnsNftables: jest.fn(async (_host, pid: number, policy: PlannedContainerNftablesPolicy) => {
      events.push(`remove_netns:${policy.nodeKey}:${pid}`);
      removedNetnsPolicies.push({ pid, nodeKey: policy.nodeKey });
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
    (host) => ensureClient(host.hostKey).client,
    () => now,
  );

  return {
    service,
    driver,
    events,
    makeHost,
    ensureClient,
    setFailDetachWith500: (v: boolean) => {
      failDetachWith500 = v;
    },
    setFailNetnsApply: (v: boolean) => {
      failNetnsApply = v;
    },
    advanceMs: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    destroyedHostKeys,
    attachedPorts,
    detachedPorts,
    appliedNetnsPolicies,
    removedNetnsPolicies,
    appliedParentGuards,
    provisionedRequests,
  };
}

describe('ContainerHostPoolService', () => {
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

  const precreatedPorts: Record<string, PrecreatedOpenTofuHostZonePort> = {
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
        { direction: 'ingress', protocol: 'tcp', portRangeMin: 80, portRangeMax: 80, remoteIpPrefix: '0.0.0.0/0', action: 'accept' },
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

  it('enforces P0-2, Redlines #6/#8/#9/#12: attaches OpenTofu no-fixed-IP ports by MAC, applies parent netdev guard + container netns nftables by PID, and closes Docker agent on teardown', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-01', 'warm'));

    const deployed = await h.service.leaseHostForRange({
      rangeInstanceId: 'range-001',
      ownerId: 'user-a',
      networkZones: zones,
      containerNodes: nodes,
      precreatedHostZonePorts: precreatedPorts,
    });

    expect(deployed.hostKey).toBe('warm-01');
    expect(deployed.containers).toHaveLength(2);
    expect(deployed.containers.every((c) => typeof c.containerPid === 'number' && c.containerPid > 1)).toBe(true);
    expect(h.appliedParentGuards).toEqual(['ens_01']);
    expect(h.appliedNetnsPolicies.map((p) => p.nodeKey)).toEqual(['api-01', 'web-01']);

    const docker = h.ensureClient('warm-01').state;
    expect(docker.ipvlanNetworks[0].spec.mtu).toBe(1450);

    // Teardown: remove container netns nftables -> stop/remove containers -> remove ipvlan -> remove netdev guard -> detach port -> destroy host + close client agent
    h.events.length = 0;
    const tornDown = await h.service.destroyRangeContainers('range-001');
    expect(tornDown).toEqual({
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
    expect(docker.isClosed()).toBe(true);
  });

  it('P1-8: throws on non-404 detach failure and NEVER claims readyForOpenTofuDestroy or destroys host with attached port', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-detach-fail', 'warm'));

    await h.service.leaseHostForRange({
      rangeInstanceId: 'range-detach-fail',
      networkZones: zones,
      containerNodes: [nodes[0]],
      precreatedHostZonePorts: precreatedPorts,
    });

    h.setFailDetachWith500(true);
    await expect(h.service.destroyRangeContainers('range-detach-fail')).rejects.toThrow(/500/);
    // Host must NOT have been destroyed while port is still attached!
    expect(h.destroyedHostKeys).not.toContain('warm-detach-fail');
    expect(h.service.getHost('warm-detach-fail')).toBeDefined();
  });

  it('P0-2: rolls back container, ipvlan network, parent guard, and detaches port if container netns nftables injection fails', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-netns-fail', 'warm'));
    h.setFailNetnsApply(true);

    await expect(
      h.service.leaseHostForRange({
        rangeInstanceId: 'range-netns-fail',
        networkZones: zones,
        containerNodes: [nodes[0]],
        precreatedHostZonePorts: precreatedPorts,
      }),
    ).rejects.toThrow(/nsenter nft failed/);

    const docker = h.ensureClient('warm-netns-fail').state;
    expect(docker.removedIds).toHaveLength(1);
    expect(docker.removedNetworks).toHaveLength(1);
    expect(h.detachedPorts).toHaveLength(1);
    expect(h.destroyedHostKeys).toContain('warm-netns-fail');
    expect(docker.isClosed()).toBe(true);
  });

  it('P0-4: NEVER promotes a non-userns-remap warm host to shared_single; provisions a userns-remap=true host instead', async () => {
    const h = createHarness();
    // Register an ordinary warm host WITHOUT userns-remap
    h.service.registerHost(h.makeHost('warm-no-userns', 'warm', { usernsRemapEnabled: false }));

    const deployed = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-safe-01',
      ownerId: 'user-safe',
      node: nodes[0],
    });

    // Must NOT use warm-no-userns; must provision a fresh shared_single host with usernsRemapRequired=true!
    expect(deployed.hostKey).not.toBe('warm-no-userns');
    expect(h.service.getHost('warm-no-userns')?.state).toBe('warm');
    expect(h.service.getHost(deployed.hostKey)?.usernsRemapEnabled).toBe(true);
    expect(h.provisionedRequests[0]).toMatchObject({
      role: 'shared_single',
      usernsRemapRequired: true,
    });
  });

  it('Redline #5: automatically routes high-risk single containers to a dedicated host instead of shared_single', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('shared-01', 'shared_single', { usernsRemapEnabled: true }));
    h.service.registerHost(h.makeHost('warm-01', 'warm', { usernsRemapEnabled: false }));

    const deployed = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-priv-01',
      ownerId: 'user-ctf',
      node: {
        ...nodes[0],
        privileged: true,
        capabilitiesAdd: ['NET_ADMIN'],
      },
    });

    expect(deployed.hostKey).toBe('warm-01');
    expect(deployed.placement).toBe('dedicated_fallback');
    expect(h.service.getHost('shared-01')?.activeSingleContainerIds).toHaveLength(0);

    await h.service.destroySingleContainer('single-priv-01');
    expect(h.destroyedHostKeys).toContain('warm-01');
  });

  it('P1-3 & #11: enforces disjoint HTTP proxy (30000-30099) vs TCP forward (45000-45099) ranges, requires FIP, and blocks externalPort conflicts', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('shared-01', 'shared_single', { usernsRemapEnabled: true, managementFloatingIp: '203.0.113.11' }));

    const d1 = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-http-u1',
      ownerId: 'user-1',
      node: {
        ...nodes[0],
        publicAccess: { mode: 'http_proxy', containerPort: 8080, pathPrefix: '/lab/u1' },
      },
    });
    expect(d1.externalAccess).toMatchObject({
      mode: 'http_proxy',
      hostPort: 30000,
      upstreamUrl: 'http://10.240.0.11:30000',
      requirePlatformUserAuth: true,
    });

    const d2 = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-tcp-u2',
      ownerId: 'user-2',
      node: {
        ...nodes[0],
        publicAccess: { mode: 'tcp_port_forward', containerPort: 2222, protocol: 'tcp', externalPort: 45123 },
      },
    });
    expect(d2.externalAccess).toEqual({
      mode: 'tcp_port_forward',
      singleInstanceId: 'single-tcp-u2',
      ownerId: 'user-2',
      hostManagementPortId: 'mgmt-port-1',
      hostFloatingIp: '203.0.113.11',
      internalIp: '10.240.0.11',
      internalPort: 45000,
      externalPort: 45123,
      containerPort: 2222,
      protocol: 'tcp',
    });

    // Free a slot on shared-01 and verify conflicting (FIP, tcp, 45123) is rejected!
    await h.service.destroySingleContainer('single-http-u1');
    await expect(
      h.service.scheduleSingleContainer({
        singleInstanceId: 'single-tcp-conflict',
        ownerId: 'user-3',
        node: {
          ...nodes[0],
          publicAccess: { mode: 'tcp_port_forward', containerPort: 2222, protocol: 'tcp', externalPort: 45123 },
        },
      }),
    ).rejects.toThrow(/P1-3 port conflict/);

    // Host without managementFloatingIp rejects tcp_port_forward
    const hNoFip = createHarness();
    hNoFip.service.registerHost(
      hNoFip.makeHost('shared-nofip', 'shared_single', { usernsRemapEnabled: true, managementFloatingIp: null }),
    );
    await expect(
      hNoFip.service.scheduleSingleContainer({
        singleInstanceId: 'single-nofip',
        ownerId: 'user-4',
        node: {
          ...nodes[0],
          publicAccess: { mode: 'tcp_port_forward', containerPort: 2222 },
        },
      }),
    ).rejects.toThrow(/no managementFloatingIp/);
  });

  it('re-injects container netns nftables on startContainerNode, restartContainerNode, and resetContainerNode with fresh PIDs (P1-A)', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-ops', 'warm'));

    const deployed = await h.service.leaseHostForRange({
      rangeInstanceId: 'range-ops',
      ownerId: 'user-ops',
      networkZones: zones,
      containerNodes: [nodes[0]],
      precreatedHostZonePorts: precreatedPorts,
    });
    const originalId = deployed.containers[0].containerId;
    const initialPid = deployed.containers[0].containerPid!;
    expect(initialPid).toBeGreaterThan(1);

    // P1-A: stop -> start allocates a fresh netns & PID and re-injects container-netns nftables
    await h.service.stopContainerNode({ instanceId: 'range-ops', nodeKey: 'web-01' });
    const started = await h.service.startContainerNode({ instanceId: 'range-ops', nodeKey: 'web-01' });
    expect(started.containerPid).toBe(initialPid + 100);

    // P1-A: restart allocates another fresh netns & PID and re-injects container-netns nftables
    const restarted = await h.service.restartContainerNode({ instanceId: 'range-ops', nodeKey: 'web-01' });
    expect(restarted.containerPid).toBe(initialPid + 200);

    const reset = await h.service.resetContainerNode(
      { instanceId: 'range-ops', nodeKey: 'web-01' },
      { pullImage: true },
    );
    expect(reset.containerId).not.toBe(originalId);
    expect(reset.fixedIp).toBe('192.168.10.20');
    // Initial start + stop/start + restart + reset = 4 container-netns nftables injections!
    const webNetnsCalls = h.appliedNetnsPolicies.filter((p) => p.nodeKey === 'web-01');
    expect(webNetnsCalls).toHaveLength(4);
    expect(webNetnsCalls[1].pid).toBe(initialPid + 100);
    expect(webNetnsCalls[2].pid).toBe(initialPid + 200);
    expect(h.removedNetnsPolicies.filter((p) => p.nodeKey === 'web-01')).toHaveLength(1);

    const snap = await h.service.snapshotContainerNode(
      { instanceId: 'range-ops', nodeKey: 'web-01' },
      { targetRepo: 'challenges/web-patched', targetTag: '20261214' },
    );
    expect(snap.imageRef).toBe('registry.range.internal:5000/challenges/web-patched:20261214');
    expect(snap.digest).toBe('sha256:pushed-digest');

    h.service.close();
  });

  it('persists displayName/storageQuotaGb in recordSingleDeployment and resolves ownerUsername in listLeases', async () => {
    const createdLeases: Array<Record<string, unknown>> = [];
    const prismaStub = {
      containerHostPoolNode: {
        findFirst: jest.fn(async () => ({ id: 'host-node-1' })),
        upsert: jest.fn(async () => ({ id: 'host-node-1' })),
      },
      containerHostLease: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            id: `lease-${createdLeases.length + 1}`,
            ...data,
            releasedAt: null,
            billingEndAt: null,
            createdAt: new Date('2026-12-15T01:00:00Z'),
            updatedAt: new Date('2026-12-15T01:00:00Z'),
          };
          createdLeases.push(row);
          return row;
        }),
        findMany: jest.fn(async () => [
          ...createdLeases,
          {
            id: 'lease-unknown-owner',
            cloudWorkspaceId: 'ws-os-1',
            hostPoolNodeId: 'host-node-1',
            hostKey: 'host-1',
            leaseKind: 'single_isolated',
            instanceId: 'ctr-legacy',
            ownerUserId: 'missing-uuid-999',
            deploymentDetails: { containerName: 'legacy-ctr', image: 'nginx:alpine', cpuLimit: 1, memoryLimitMb: 256 },
            reservedPortIds: [],
            externalAccess: { mode: 'none' },
            billingStartAt: new Date('2026-12-15T00:30:00Z'),
            billingEndAt: null,
            status: 'active',
            releasedAt: null,
            createdAt: new Date('2026-12-15T00:30:00Z'),
            updatedAt: new Date('2026-12-15T00:30:00Z'),
          },
        ]),
      },
      platformUser: {
        findMany: jest.fn(async () => [{ id: 'user-alice-uuid', username: 'alice' }]),
      },
    };

    const persistence = new ContainerHostPoolPersistenceService(prismaStub as never);
    await persistence.recordSingleDeployment(
      'ws-os-1',
      undefined,
      {
        instanceId: 'ctr-dvwa-1',
        ownerId: 'user-alice-uuid',
        hostKey: 'host-1',
        nodeKey: 'single-container',
        zoneKey: 'single',
        containerId: 'docker-ctr-id-1',
        containerName: 'cr-single-ctr-dvwa-1',
        dockerNetworkName: 'cr-net-1',
        dockerNetworkId: 'net-id-1',
        deploymentMode: 'single_isolated',
        status: 'running',
        spec: {
          nodeKey: 'single-container',
          name: 'DVWA 实操容器',
          image: 'registry.local/dvwa:latest',
          zoneKey: 'single',
          fixedIp: '172.30.0.10',
          subnetCidr: '172.30.0.0/24',
          cpuLimit: 2,
          memoryLimitMb: 1024,
          storageQuotaGb: 25,
        },
      } as never,
      { mode: 'http_proxy', containerPort: 80, upstreamUrl: 'http://10.0.0.5:30080' } as never,
    );

    const leases = await persistence.listLeases('ws-os-1');
    expect(prismaStub.platformUser.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: expect.arrayContaining(['user-alice-uuid', 'missing-uuid-999']) },
        OR: [{ cloudWorkspaceId: 'ws-os-1' }, { isPlatformManager: true, cloudWorkspaceId: null }],
      },
      select: { id: true, username: true },
    });
    expect(leases[0]).toMatchObject({
      instanceId: 'ctr-dvwa-1',
      ownerUsername: 'alice',
      storageQuotaGb: 25,
      deploymentDetails: expect.objectContaining({
        displayName: 'DVWA 实操容器',
        storageQuotaGb: 25,
      }),
    });
    expect(leases[1]).toMatchObject({
      instanceId: 'ctr-legacy',
      ownerUsername: '未记录',
      storageQuotaGb: 10,
    });
  });

  describe('Launch resilience, workspace isolation, observer notifications & host driver hardening', () => {
    const DUMMY_CA = '-----BEGIN CERTIFICATE-----\nMIIB_TEST_CA\n-----END CERTIFICATE-----';
    const DUMMY_CERT = '-----BEGIN CERTIFICATE-----\nMIIB_TEST_SRV\n-----END CERTIFICATE-----';
    const DUMMY_KEY = '-----BEGIN PRIVATE KEY-----\nMIIB_TEST_KEY\n-----END PRIVATE KEY-----';
    const OS_SCOPE = { cloudWorkspaceId: 'ws-os-resilience', provider: 'openstack' as const, accountUid: 'acct-os-res', displayName: 'OS', isReadOnly: false, selectedCloudAccountContextId: 'ctx-1' };
    const baseSingleNode: OpenStackContainerNodeSpec = { nodeKey: 'single-container', name: 'Alpine', image: 'registry:5000/lab/alpine-web:v1', zoneKey: 'single', fixedIp: '172.30.0.10', subnetCidr: '172.30.0.0/24', ports: [{ containerPort: 80, protocol: 'tcp' }], cpuLimit: 1, memoryLimitMb: 512, storageQuotaGb: 10, publicAccess: { mode: 'http_proxy', containerPort: 80, protocol: 'tcp' } };
    const mkHost = (hostKey: string, state: ContainerHostRecord['state'], extra: Partial<ContainerHostRecord> = {}): ContainerHostRecord => ({
      hostKey, instanceId: `srv-${hostKey}`, poolId: 'pool-1', managementPortId: `p-${hostKey}`, managementIp: '10.90.0.10', dockerEndpoint: 'https://10.90.0.10:2376', availabilityZone: 'nova', role: state, state, usernsRemapEnabled: true, leasedRangeInstanceId: null, leasedSingleInstanceId: null, activeSingleContainerIds: [], allocatedProxyPorts: {}, allocatedTcpForwardPorts: {}, attachedZonePorts: {}, createdAt: '2026-12-15T00:00:00Z', lastUsedAt: '2026-12-15T00:00:00Z', healthy: true, ...extra,
    });

    it('P0-2/P2-a: isolates pool by (cloudWorkspaceId, hostKey), blocks cross-workspace destroy/unbound reuse & aligns registryAuth.serveraddress', async () => {
      const destroyed: Array<{ hostKey: string; cloudWorkspaceId?: string }> = [];
      const pulls: Array<{ image: string; serveraddress?: string }> = [];
      const driver = {
        provisionWarmHost: jest.fn(), attachPortToHost: jest.fn(), detachPortFromHost: jest.fn(), destroyHost: jest.fn(async () => undefined),
        resolveWorkspaceRuntimeConfig: jest.fn(async (wsId?: string) => ({ privateRegistryPullHost: wsId === 'ws-a' ? 'reg-a.example.com:8443' : 'reg-b.example.com:8443' })),
      };
      const pool = new ContainerHostPoolService(
        { poolId: 'pool-1', minWarmHosts: 0, maxPoolHosts: 8, idleTtlMs: 1000, maxSingleContainersPerHost: 16, privateRegistryUrl: 'http://registry:5000' },
        driver as never,
        (h) => { const c = createFakeDockerClient(h.hostKey).client; c.pullImage = jest.fn(async (image, auth) => { pulls.push({ image, serveraddress: auth?.serveraddress }); return { image, statusLines: [] }; }); return c; },
      );
      pool.setHostLifecycleObserver({ onHostDestroyed: async (hostKey, cloudWorkspaceId) => { destroyed.push({ hostKey, cloudWorkspaceId }); } });

      pool.registerHost(mkHost('shared-01', 'shared_single', { cloudWorkspaceId: 'ws-a', managementIp: '10.10.1.10' }));
      pool.registerHost(mkHost('shared-01', 'shared_single', { cloudWorkspaceId: 'ws-b', managementIp: '10.20.2.20' }));
      pool.registerHost(mkHost('unbound-01', 'warm', { cloudWorkspaceId: undefined, managementIp: '10.99.9.99' }));
      pool.registerHost(mkHost('only-a', 'warm', { cloudWorkspaceId: 'ws-a', managementIp: '10.10.1.11' }));

      expect(pool.getHost('shared-01', 'ws-a')?.managementIp).toBe('10.10.1.10');
      expect(pool.getHost('shared-01', 'ws-b')?.managementIp).toBe('10.20.2.20');
      expect(pool.getHost('unbound-01', 'ws-a')).toBeUndefined();

      await pool.destroyHostByKey('only-a', 'ws-b');
      expect(driver.destroyHost).not.toHaveBeenCalled();

      await pool.scheduleSingleContainer({ singleInstanceId: 'inst-a1', ownerId: 'u1', cloudWorkspaceId: 'ws-a', registryAuth: { username: 'p', password: 's', serveraddress: 'default:5000' }, node: baseSingleNode });
      expect(pulls[0]).toEqual({ image: 'reg-a.example.com:8443/lab/alpine-web:v1', serveraddress: 'reg-a.example.com:8443' });

      await pool.destroyHostByKey('shared-01', 'ws-b');
      expect(pool.getHost('shared-01', 'ws-a')?.managementIp).toBe('10.10.1.10');
      expect(destroyed).toContainEqual({ hostKey: 'shared-01', cloudWorkspaceId: 'ws-b' });
      await pool.reconcileIdlePool(new Date());
      expect(destroyed).toContainEqual({ hostKey: 'only-a', cloudWorkspaceId: 'ws-a' });
    });

    it('persists host before docker pull, single-flights concurrent cold boots, notifies destroy/rollback/reconcile & reserves failed DB hostKeys', async () => {
      const events: string[] = [];
      const nodes = new Map<string, any>();
      const prismaMock = {
        containerHostPoolNode: {
          upsert: jest.fn(async ({ create, update, where }: any) => { const k = where.cloudWorkspaceId_hostKey.hostKey; const next = nodes.get(k) ? { ...nodes.get(k), ...update } : { id: `n-${k}`, ...create }; nodes.set(k, next); events.push(`db:${k}:${next.state}`); return next; }),
          findFirst: jest.fn(async ({ where }: any) => nodes.get(where.hostKey) ?? null),
          findMany: jest.fn(async () => [{ hostKey: 'pool-single-005', novaServerId: 'srv-fail', poolId: 'pool', managementPortId: 'p', managementIp: '10.90.0.5', managementFloatingIp: null, dockerEndpoint: 'https://10.90.0.5:2376', availabilityZone: 'nova', role: 'shared_single', state: 'failed', usernsRemapEnabled: true, leasedRangeInstanceId: null, leasedSingleInstanceId: null, allocatedPortsJson: {}, attachedZonesJson: {}, createdAt: new Date(), lastUsedAt: new Date(), healthy: false }]),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
      };
      let provisions = 0; let failPull = true;
      const driver: OpenStackContainerHostDriver = {
        provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest) => {
          provisions += 1;
          await new Promise((r) => setTimeout(r, 15));
          const partial = mkHost(req.hostKey, 'provisioning', { instanceId: `nova-${provisions}`, role: req.role, healthy: false });
          await req.onServerCreated?.(partial);
          return { ...partial, state: 'shared_single' as const, healthy: true };
        }),
        destroyHost: jest.fn(async () => undefined),
        attachPortToHost: jest.fn(), detachPortFromHost: jest.fn(),
      };
      const pool = new ContainerHostPoolService(
        { poolId: 'pool-r', minWarmHosts: 0, maxPoolHosts: 5, idleTtlMs: 60_000, maxSingleContainersPerHost: 8, privateRegistryUrl: 'https://registry:5000', privateRegistryPullHost: '10.37.129.2:5050' },
        driver,
        (h) => {
          const c = createFakeDockerClient(h.hostKey).client;
          c.pullImage = jest.fn(async (img) => { events.push(`pull:${img}`); if (failPull) { failPull = false; throw new Error('manifest unknown'); } return { image: img, statusLines: [] }; });
          return c;
        },
      );
      new ContainerHostPoolPersistenceService(prismaMock as any, pool);

      await runInCloudWorkspace(OS_SCOPE, async () => {
        await expect(pool.scheduleSingleContainer({ singleInstanceId: 'c-fail', ownerId: 'u1', node: baseSingleNode })).rejects.toThrow('manifest unknown');
        expect(events.indexOf('db:pool-r-single-001:ready')).toBeLessThan(events.findIndex((e) => e.startsWith('pull:')));
        // Reuse already-persisted ready host without cold-booting a second VM
        const [d1, d2] = await Promise.all([
          pool.scheduleSingleContainer({ singleInstanceId: 'c-ok1', ownerId: 'u1', node: baseSingleNode }),
          pool.scheduleSingleContainer({ singleInstanceId: 'c-ok2', ownerId: 'u2', node: baseSingleNode }),
        ]);
        expect(provisions).toBe(1);
        expect(d1.hostKey).toBe(d2.hostKey);
      });

      // P1-4: fresh pool with stale-01 (async ping() -> false) strictly single-flights concurrent cold boots
      let sfProvisions = 0;
      const sfDriver: OpenStackContainerHostDriver = {
        provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest) => {
          sfProvisions += 1;
          await new Promise((r) => setTimeout(r, 25));
          return mkHost(req.hostKey, 'shared_single', { instanceId: `srv-sf-${sfProvisions}`, poolId: 'pool-sf', role: req.role });
        }),
        destroyHost: jest.fn(async () => undefined),
        attachPortToHost: jest.fn(), detachPortFromHost: jest.fn(),
      };
      const sfPool = new ContainerHostPoolService(
        { poolId: 'pool-sf', minWarmHosts: 0, maxPoolHosts: 5, idleTtlMs: 600_000, maxSingleContainersPerHost: 8 },
        sfDriver,
        (h) => {
          const c = createFakeDockerClient(h.hostKey).client;
          c.ping = jest.fn(async () => { await new Promise((r) => setTimeout(r, 10)); return h.hostKey !== 'stale-01'; });
          return c;
        },
      );
      sfPool.registerHost(mkHost('stale-01', 'shared_single', { poolId: 'pool-sf' }));
      const [sf1, sf2] = await Promise.all([
        sfPool.scheduleSingleContainer({ singleInstanceId: 'sf-1', ownerId: 'u1', node: baseSingleNode }),
        sfPool.scheduleSingleContainer({ singleInstanceId: 'sf-2', ownerId: 'u2', node: baseSingleNode }),
      ]);
      expect(sfProvisions).toBe(1);
      expect(sf1.hostKey).toBe(sf2.hostKey);
      expect(sf1.hostKey).not.toBe('stale-01');

      // P1-2: observer notifications across destroyRangeContainers, rollbackRangeLease (ok + failed destroy) & plain/tiered reconcileIdlePool
      const destroyedKeys: string[] = [];
      const failedCalls: Array<{ hostKey: string; cleanedUp: boolean }> = [];
      const baseTime = new Date('2026-12-15T00:00:00Z');
      let failNextDestroy = false;
      let failCreateCtr = false;
      const obsDriver: OpenStackContainerHostDriver = {
        provisionWarmHost: jest.fn(),
        destroyHost: jest.fn(async () => { if (failNextDestroy) { failNextDestroy = false; throw new Error('Nova 503'); } }),
        attachPortToHost: jest.fn(async (_id, portId) => ({ portId, macAddress: 'fa:16:3e:00:00:01', linuxInterfaceName: 'eth1' })),
        detachPortFromHost: jest.fn(async () => undefined),
      };
      const makeObsDocker = (hostKey: string) => {
        const c = createFakeDockerClient(hostKey).client;
        const origCreate = c.createContainer;
        c.createContainer = jest.fn(async (opts) => { if (failCreateCtr) throw new Error('container create boom'); return origCreate(opts); });
        return c;
      };
      const obsPool = new ContainerHostPoolService(
        { poolId: 'pool-p12', minWarmHosts: 0, maxPoolHosts: 10, idleTtlMs: 60_000, maxSingleContainersPerHost: 8 },
        obsDriver,
        (h) => makeObsDocker(h.hostKey),
        () => baseTime,
      );
      obsPool.setHostLifecycleObserver({
        onHostDestroyed: async (hostKey) => { destroyedKeys.push(hostKey); },
        onHostProvisionFailed: async (host, info) => { failedCalls.push({ hostKey: host.hostKey, cleanedUp: info.cleanedUp }); },
      });
      const zones = [{ zoneKey: 'dmz', cidr: '192.168.10.0/24', gatewayIp: '192.168.10.1' }];
      const rangeNodes: OpenStackContainerNodeSpec[] = [{ nodeKey: 'web', name: 'web', image: 'nginx:alpine', zoneKey: 'dmz', fixedIp: '192.168.10.20', subnetCidr: '192.168.10.0/24' }];
      const precreated = { dmz: { zoneKey: 'dmz', portId: 'p-1', macAddress: 'fa:16:3e:00:00:01', networkId: 'n-1', subnetId: 's-1', noFixedIp: true as const } };

      obsPool.registerHost(mkHost('warm-range-ok', 'warm', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }));
      await obsPool.leaseHostForRange({ rangeInstanceId: 'range-ok', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, networkZones: zones, containerNodes: rangeNodes, precreatedHostZonePorts: precreated });
      await obsPool.destroyRangeContainers('range-ok');
      expect(destroyedKeys).toContain('warm-range-ok');

      failCreateCtr = true;
      obsPool.registerHost(mkHost('warm-rb-ok', 'warm', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }));
      await expect(obsPool.leaseHostForRange({ rangeInstanceId: 'range-rb-ok', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, networkZones: zones, containerNodes: rangeNodes, precreatedHostZonePorts: precreated })).rejects.toThrow('container create boom');
      expect(destroyedKeys).toContain('warm-rb-ok');

      obsPool.registerHost(mkHost('warm-rb-fail', 'warm', { cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }));
      failNextDestroy = true;
      await expect(obsPool.leaseHostForRange({ rangeInstanceId: 'range-rb-fail', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, networkZones: zones, containerNodes: rangeNodes, precreatedHostZonePorts: precreated })).rejects.toThrow('container create boom');
      expect(failedCalls).toContainEqual({ hostKey: 'warm-rb-fail', cleanedUp: false });

      obsPool.registerHost(mkHost('warm-idle-plain', 'warm', { createdAt: baseTime.toISOString(), lastUsedAt: baseTime.toISOString() }));
      await obsPool.reconcileIdlePool(new Date(baseTime.getTime() + 120_000));
      expect(destroyedKeys).toContain('warm-idle-plain');

      const tieredPool = new ContainerHostPoolService(
        { poolId: 'pool-tiered', minWarmHosts: 0, maxPoolHosts: 5, idleTtlMs: 60_000, maxSingleContainersPerHost: 8, warmTiers: [{ tierKey: 'small', flavorName: 'cr.2c2g', vcpus: 2, memoryMb: 2048, diskGb: 20, minWarmCount: 0 }] },
        obsDriver,
        (h) => createFakeDockerClient(h.hostKey).client,
        () => baseTime,
      );
      tieredPool.setHostLifecycleObserver({ onHostDestroyed: async (hostKey) => { destroyedKeys.push(hostKey); } });
      tieredPool.registerHost(mkHost('warm-idle-tiered', 'warm', { flavorTierKey: 'small', createdAt: baseTime.toISOString(), lastUsedAt: baseTime.toISOString() }));
      await tieredPool.reconcileIdlePool(new Date(baseTime.getTime() + 120_000));
      expect(destroyedKeys).toContain('warm-idle-tiered');

      // Failed DB hostKey is reserved rather than registered on hydration
      const reserved: string[] = [];
      const hydratePersistence = new ContainerHostPoolPersistenceService(prismaMock as any, { getHost: jest.fn(), registerHost: jest.fn(), reserveHostKey: (k: string) => reserved.push(k) } as any);
      expect(await hydratePersistence.hydrateWorkspaceHostsIntoPool(OS_SCOPE.cloudWorkspaceId)).toBe(0);
      expect(reserved).toEqual(['pool-single-005']);
    });

    it('async 202 creating lease, never-started billing skip (P1-1), cancelled lease guard (P1-3) & host driver timeout/auto-init/CIDR hardening', async () => {
      // Async 202 + never-started lease skip + cancelled lease guard
      const leases: any[] = [];
      const billingCreate = jest.fn();
      const upsertHost = jest.fn();
      const prismaMock = {
        cloudWorkspace: { findUnique: jest.fn(async () => ({ accountUid: 'acct-1' })) },
        billingLedgerResource: { findFirst: jest.fn(async () => null), create: billingCreate, update: jest.fn() },
        containerHostPoolNode: { findFirst: jest.fn(async () => ({ id: 'n1' })), findMany: jest.fn(async () => []), upsert: upsertHost },
        containerHostLease: {
          create: jest.fn(async ({ data }: any) => { const r = { id: `l-${leases.length + 1}`, ...data, releasedAt: null, billingEndAt: null, createdAt: new Date(), updatedAt: new Date() }; leases.push(r); return r; }),
          findFirst: jest.fn(async ({ where }: any) => leases.find((l) => l.instanceId === where.instanceId && (!where.status?.not || l.status !== where.status.not)) ?? null),
          findMany: jest.fn(async () => leases),
          updateMany: jest.fn(async ({ where, data }: any) => { const row = leases.find((l) => (where.id ? l.id === where.id : l.instanceId === where.instanceId) && (!where.status?.not || l.status !== where.status.not)); if (!row) return { count: 0 }; Object.assign(row, data); return { count: 1 }; }),
        },
        platformUser: { findMany: jest.fn(async () => [{ id: 'admin-1', username: 'admin' }]) },
      };
      let rejectSched!: (e: Error) => void;
      const poolMock = { scheduleSingleContainer: jest.fn(() => new Promise((_r, rej) => { rejectSched = rej; })), getHost: jest.fn(), getSingleDeployment: jest.fn(), destroySingleContainer: jest.fn(async () => undefined) };
      const persistence = new ContainerHostPoolPersistenceService(prismaMock as any, poolMock as any);
      const ctrl = new ContainerRuntimeController(poolMock as any, persistence, new ContainerExecTerminalService({ tokenSecret: 'x'.repeat(48) }, { resolveDockerClient: jest.fn() }));
      await runInCloudWorkspace(OS_SCOPE, async () => {
        let code = 0;
        const accepted = await ctrl.launchSingleContainer({ adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any, { instanceId: 'ctr-fail-async', node: baseSingleNode, pullImage: true }, undefined, { status: (c: number) => { code = c; } } as any);
        expect(code).toBe(HttpStatus.ACCEPTED);
        expect(accepted.status).toBe('creating');
        await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
        rejectSched(new Error('lookup registry: server misbehaving'));
        await new Promise((r) => setTimeout(r, 15));
        expect(leases[0].status).toBe('failed');
        await ctrl.destroyContainer({ adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true } } as any, 'ctr-fail-async');
        expect(billingCreate).not.toHaveBeenCalled();
        expect(await persistence.listLeasesForBilling(OS_SCOPE.cloudWorkspaceId)).toEqual([]);
      });
      const cancelled = await persistence.completePendingSingleLease({ cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, leaseId: 'missing-cancelled', host: mkHost('h-c', 'leased_dedicated_single'), container: { deploymentMode: 'single_dedicated_fallback', instanceId: 'c-x', ownerId: 'u1', hostKey: 'h-c', nodeKey: 'web', zoneKey: 'single', containerId: 'dc', containerName: 'cr', dockerNetworkName: 'n', dockerNetworkId: 'ni', status: 'running', spec: baseSingleNode }, externalAccess: { mode: 'none' } });
      expect(cancelled.updated).toBe(false);
      expect(upsertHost).not.toHaveBeenCalled();

      // Host driver timeout cleanup + no private key in user_data + /0 rejection + concurrent auto-init single-flight
      const deletedServers: string[] = []; const deletedPorts: string[] = []; const createdPayloads: any[] = [];
      const timeoutClient = {
        listFlavors: jest.fn(async () => [{ id: 'f1', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 }]),
        createPort: jest.fn(async () => ({ id: 'p-t1', fixedIps: [{ ipAddress: '10.99.0.15' }] })),
        createServer: jest.fn(async (p: any) => { createdPayloads.push(p); return { id: 's-t1' }; }),
        getServer: jest.fn(async () => ({ id: 's-t1', status: 'BUILD' })),
        deleteServer: jest.fn(async (id: string) => { deletedServers.push(id); }),
        deletePort: jest.fn(async (id: string) => { deletedPorts.push(id); }),
      };
      const driver = new RealOpenStackContainerHostDriver(undefined, async () => timeoutClient as any, new HostBootstrapTokenService({ tokenSecret: 'c'.repeat(40) }), { pollIntervalMs: 5, maxWaitMs: 25 });
      const baseInfra: PoolInfrastructureContract = { poolId: 'p1', resourceNamePrefix: 'cr', managementNetworkId: 'n1', managementSubnetId: 's1', managementSubnetCidr: '10.99.0.0/24', managementSecurityGroupId: 'sg1', dockerTlsPort: 2376, controlPlaneCidrs: ['10.99.0.2/32'], bootstrapEndpointUrl: 'http://api:3001/internal/openstack/container-hosts/bootstrap-tls', dockerTlsCaCertPem: DUMMY_CA, goldenImageId: 'img1', flavorName: 'm1.medium' };
      await expect(driver.provisionWarmHost({ poolId: 'p1', hostKey: 'h-t', role: 'warm', usernsRemapRequired: true, dockerMtu: 1450, bootstrapServerCertPem: DUMMY_CERT, bootstrapServerKeyPem: DUMMY_KEY, infrastructure: baseInfra, metadata: {} })).rejects.toThrow(/timed out/);
      expect(deletedServers).toEqual(['s-t1']);
      expect(deletedPorts).toEqual(['p-t1']);
      expect(Buffer.from(createdPayloads[0].userDataBase64, 'base64').toString('utf8')).not.toContain('PRIVATE KEY');

      // /0 wildcard CIDR rejected
      await expect(driver.provisionWarmHost({ poolId: 'p1', hostKey: 'h-bad', role: 'shared_single', usernsRemapRequired: true, dockerMtu: 1450, metadata: {}, infrastructure: { ...baseInfra, externalPlatformMode: true, externalNetworkId: 'ext-1', controlPlaneCidrs: ['10.0.0.0/0'], platformSourceCidrs: ['10.0.0.0/0'] } })).rejects.toThrow(/\/0|wildcard/i);

      // Concurrent auto-init single-flight, SG rule failure rollback, SG reconciliation & router interface attachment
      const merged = mergeWorkspaceContainerHostInfrastructure(undefined, { defaultZoneId: 'nova', providerConfig: { authUrl: 'https://k.example.com:5000/v3', authType: 'application_credential', containerHostPool: { externalPlatformMode: true, platformSourceCidrs: ['203.0.113.10/32'], bootstrapEndpointUrl: 'https://p.example.com/api/internal/openstack/container-hosts/bootstrap-tls' } } });
      const autoInfra: PoolInfrastructureContract = { ...merged.infrastructure, managementNetworkId: '', managementSubnetId: '', managementSecurityGroupId: '', dockerTlsCaCertPem: DUMMY_CA, goldenImageId: 'img-1', externalNetworkId: 'ext-1', singleContainerProxyPortMin: 30000, singleContainerProxyPortMax: 44999, controlPlaneCidrs: ['203.0.113.10/32'] };
      const createNet = jest.fn(async () => { await new Promise((r) => setTimeout(r, 15)); return { id: 'net-a', name: 'cr-chost-mgmt-net' }; });
      const concClient = { listNetworks: jest.fn(async () => []), createNetwork: createNet, listSubnets: jest.fn(async () => []), createSubnet: jest.fn(async () => ({ id: 'sub-a', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24' })), listRouters: jest.fn(async () => [{ id: 'rtr-1', name: 'cr-chost-mgmt-router', externalGatewayInfo: { networkId: 'ext-1' } }]), createRouter: jest.fn(), listPorts: jest.fn(async () => []), addRouterInterface: jest.fn(async () => undefined), listSecurityGroups: jest.fn(async () => []), createSecurityGroup: jest.fn(async () => ({ id: 'sg-a', name: 'cr-chost-mgmt-sg', securityGroupRules: [] })), createSecurityGroupRule: jest.fn(async () => ({})), deleteSecurityGroup: jest.fn(async () => undefined) } as unknown as OpenStackClient;
      const autoDriver = new RealOpenStackContainerHostDriver(undefined, async () => concClient);
      const ensureFn = (autoDriver as any).ensureContainerHostInfrastructure.bind(autoDriver);
      const [r1, r2] = await Promise.all([ensureFn(concClient, autoInfra, undefined, 'RegionOne', 'ws-lk'), ensureFn(concClient, autoInfra, undefined, 'RegionOne', 'ws-lk')]);
      expect(r1.managementNetworkId).toBe('net-a'); expect(r2.managementNetworkId).toBe('net-a'); expect(createNet).toHaveBeenCalledTimes(1);

      // SG rule quota failure rolls back newly created empty SG
      const deleteSecurityGroup = jest.fn(async () => undefined);
      const rollbackClient = {
        ...concClient,
        listNetworks: jest.fn(async () => [{ id: 'net-existing', name: 'cr-chost-mgmt-net' }]),
        listSubnets: jest.fn(async () => [{ id: 'sub-existing', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24', ipVersion: 4 }]),
        listSecurityGroups: jest.fn(async () => []),
        createSecurityGroup: jest.fn(async () => ({ id: 'sg-orphan', name: 'cr-chost-mgmt-sg', securityGroupRules: [] })),
        createSecurityGroupRule: jest.fn(async () => { throw new Error('Neutron quota exceeded'); }),
        deleteSecurityGroup,
      } as unknown as OpenStackClient;
      await expect(ensureFn(rollbackClient, autoInfra, undefined, 'RegionOne', 'ws-rb')).rejects.toThrow(/quota/i);
      expect(deleteSecurityGroup).toHaveBeenCalledWith('sg-orphan', { ignoreNotFound: true, regionId: 'RegionOne' });

      // Existing SG missing 30000-44999 gets reconciled without duplicating 2376, and unattached subnet gets router attached
      const reconcileRuleCalls: Array<Record<string, unknown>> = [];
      const attachPreRouter = jest.fn(async () => undefined);
      const reuseClient = {
        listNetworks: jest.fn(async () => [{ id: 'net-pre', name: 'cr-chost-mgmt-net' }]),
        listSubnets: jest.fn(async () => [{ id: 'sub-pre', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24', ipVersion: 4 }]),
        listRouters: jest.fn(async () => [{ id: 'rtr-pre', name: 'cr-chost-mgmt-router', externalGatewayInfo: { networkId: 'ext-1' } }]),
        createRouter: jest.fn(),
        listPorts: jest.fn(async () => []),
        addRouterInterface: attachPreRouter,
        listSecurityGroups: jest.fn(async () => [{ id: 'sg-pre', name: 'cr-chost-mgmt-sg', securityGroupRules: [{ direction: 'ingress', protocol: 'tcp', port_range_min: 2376, port_range_max: 2376, remote_ip_prefix: '203.0.113.10/32' }] }]),
        createSecurityGroupRule: jest.fn(async (input: Record<string, unknown>) => { reconcileRuleCalls.push(input); return {}; }),
      } as unknown as OpenStackClient;
      const resReuse = await ensureFn(reuseClient, autoInfra, undefined, 'RegionOne', 'ws-reuse');
      expect(resReuse.managementSecurityGroupId).toBe('sg-pre');
      expect(attachPreRouter).toHaveBeenCalledWith('rtr-pre', { subnetId: 'sub-pre' }, 'RegionOne');
      expect(reconcileRuleCalls).toHaveLength(1);
      expect(reconcileRuleCalls[0]).toMatchObject({ securityGroupId: 'sg-pre', portRangeMin: 30000, portRangeMax: 44999, remoteIpPrefix: '203.0.113.10/32' });
    });
  });
});

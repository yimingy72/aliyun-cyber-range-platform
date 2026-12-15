import {
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  type ContainerHostRecord,
  type DockerContainerCreateOptions,
  type DockerIpvlanNetworkCreateSpec,
  type DockerIsolatedBridgeNetworkSpec,
  type DockerMtlsClientLike,
  type OpenStackContainerHostDriver,
  type OpenStackContainerNetworkZoneSpec,
  type OpenStackContainerNodeSpec,
  type PlannedContainerNftablesPolicy,
  type PrecreatedOpenTofuHostZonePort,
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
});

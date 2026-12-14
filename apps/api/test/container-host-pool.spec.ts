import {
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
  const createdContainers: Array<{ id: string; options: DockerContainerCreateOptions }> = [];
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
      createdContainers.push({ id, options });
      return { id, warnings: [] };
    }),
    startContainer: jest.fn(async (id: string) => {
      startedIds.push(id);
    }),
    stopContainer: jest.fn(async (id: string) => {
      stoppedIds.push(id);
    }),
    restartContainer: jest.fn(async (id: string) => {
      restartedIds.push(id);
    }),
    removeContainer: jest.fn(async (id: string) => {
      removedIds.push(id);
    }),
    inspectContainer: jest.fn(async (id: string) => ({
      Id: id,
      Name: `/${id}`,
      State: { Running: true, Status: 'running' },
    })),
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
    close: jest.fn(),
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
  const events: string[] = [];
  const destroyedHostKeys: string[] = [];
  const attachedPorts: Array<{ instanceId: string; portId: string }> = [];
  const detachedPorts: Array<{ instanceId: string; portId: string }> = [];
  const appliedNftables: PlannedContainerNftablesPolicy[][] = [];
  const removedNftables: PlannedContainerNftablesPolicy[][] = [];
  const provisionedRoles: Array<{ hostKey: string; role: string; metadata: Record<string, string> }> = [];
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
    createdAt = now.toISOString(),
  ): ContainerHostRecord => {
    hostSeq += 1;
    return {
      hostKey,
      instanceId: `nova-inst-${hostSeq}`,
      poolId: 'pool-a',
      managementPortId: `mgmt-port-${hostSeq}`,
      managementIp: `10.240.0.${10 + hostSeq}`,
      managementFloatingIp: `203.0.113.${10 + hostSeq}`,
      dockerEndpoint: `https://10.240.0.${10 + hostSeq}:2376`,
      availabilityZone: 'nova',
      state,
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedHostPorts: {},
      attachedZonePorts: {},
      createdAt,
      lastUsedAt: createdAt,
      healthy: true,
    };
  };

  const driver: OpenStackContainerHostDriver = {
    provisionWarmHost: jest.fn(async ({ hostKey, role, metadata }) => {
      provisionedRoles.push({ hostKey, role, metadata });
      const state =
        role === 'shared_single' ? 'shared_single' : role === 'dedicated' ? 'leased_dedicated_single' : 'warm';
      return makeHost(hostKey, state);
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
      events.push(`detach_port:${portId}`);
      detachedPorts.push({ instanceId, portId });
    }),
    prepareIpvlanParentByMac: jest.fn(async (_host, mac) => {
      events.push(`prepare_mac:${mac}`);
      return `ens_${mac.slice(-2)}`;
    }),
    applyContainerNftables: jest.fn(async (_host, policies) => {
      events.push(`apply_nftables:${policies.length}`);
      appliedNftables.push(policies);
    }),
    removeContainerNftables: jest.fn(async (_host, policies) => {
      events.push(`remove_nftables:${policies.length}`);
      removedNftables.push(policies);
    }),
  };

  const service = new ContainerHostPoolService(
    {
      poolId: 'pool-a',
      minWarmHosts: 1,
      maxPoolHosts: 4,
      idleTtlMs: 60_000,
      maxSingleContainersPerHost: 2,
      privateRegistryUrl: 'https://registry.range.internal:5000',
      managementSubnetCidr: '10.240.0.0/24',
      controlPlaneCidrs: ['10.10.0.0/24'],
      singleContainerProxyPortMin: 30000,
      singleContainerProxyPortMax: 30100,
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
    advanceMs: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    destroyedHostKeys,
    attachedPorts,
    detachedPorts,
    appliedNftables,
    removedNftables,
    provisionedRoles,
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

  it('enforces Redlines #6, #8, #9: attaches OpenTofu-owned no-fixed-IP zone ports by MAC, applies nftables, and detaches before OpenTofu destroy', async () => {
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
    expect(deployed.attachedZones[0].portOwner).toBe('opentofu_range_state');
    expect(deployed.attachedZones[0].noFixedIp).toBe(true);
    expect(h.attachedPorts).toEqual([{ instanceId: 'nova-inst-1', portId: 'tofu-zone-port-01' }]);
    expect(h.appliedNftables).toHaveLength(1);
    expect(h.appliedNftables[0]).toHaveLength(2);

    const docker = h.ensureClient('warm-01').state;
    expect(docker.ipvlanNetworks).toHaveLength(1);
    expect(docker.ipvlanNetworks[0].spec.parentInterface).toBe('ens_01');

    // Teardown: remove containers -> remove nftables -> remove ipvlan -> detach port (NEVER delete) -> destroy host
    h.events.length = 0;
    const tornDown = await h.service.destroyRangeContainers('range-001');
    expect(tornDown).toEqual({
      destroyedHostKey: 'warm-01',
      detachedPortIds: ['tofu-zone-port-01'],
      readyForOpenTofuDestroy: true,
    });
    expect(h.events).toEqual([
      'remove_nftables:2',
      'detach_port:tofu-zone-port-01',
      'destroy_host:warm-01',
    ]);
    expect(h.service.getHost('warm-01')).toBeUndefined();
  });

  it('rejects missing OpenTofu precreated zone ports and rolls back via detach-only on mid-flight failure', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-rollback', 'warm'));

    await expect(
      h.service.leaseHostForRange({
        rangeInstanceId: 'range-missing-port',
        networkZones: zones,
        containerNodes: nodes,
        precreatedHostZonePorts: {},
      }),
    ).rejects.toThrow(/Redline #6/);

    h.ensureClient('warm-rollback').state.setFailOnCreateName('web-01');
    await expect(
      h.service.leaseHostForRange({
        rangeInstanceId: 'range-fail',
        networkZones: zones,
        containerNodes: nodes,
        precreatedHostZonePorts: precreatedPorts,
      }),
    ).rejects.toThrow('Simulated Docker create failure');

    const docker = h.ensureClient('warm-rollback').state;
    expect(docker.removedIds).toHaveLength(1);
    expect(docker.removedNetworks).toHaveLength(1);
    expect(h.removedNftables).toHaveLength(1);
    expect(h.detachedPorts).toHaveLength(1);
    expect(h.destroyedHostKeys).toContain('warm-rollback');
  });

  it('automatically routes high-risk single containers to a dedicated host instead of shared_single (Redline #5)', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('shared-01', 'shared_single'));
    h.service.registerHost(h.makeHost('warm-01', 'warm'));

    const deployed = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-priv-01',
      ownerId: 'user-ctf',
      node: {
        ...nodes[0],
        privileged: true,
        capabilitiesAdd: ['NET_ADMIN'],
      },
    });

    // Must NOT land on shared-01; automatically routed to dedicated warm-01!
    expect(deployed.hostKey).toBe('warm-01');
    expect(deployed.placement).toBe('dedicated_fallback');
    expect(deployed.isolationFallbackReasons.length).toBeGreaterThanOrEqual(2);
    expect(h.service.getHost('shared-01')?.activeSingleContainerIds).toHaveLength(0);
    expect(h.service.getHost('warm-01')?.state).toBe('leased_dedicated_single');

    // Teardown destroys the dedicated host so no privileged residue remains
    await h.service.destroySingleContainer('single-priv-01');
    expect(h.destroyedHostKeys).toContain('warm-01');
    expect(h.service.getHost('warm-01')).toBeUndefined();
  });

  it('schedules safe single containers on shared_single with per-user networks and dual external access channels (Addition #11)', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('shared-01', 'shared_single'));

    const d1 = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-http-u1',
      ownerId: 'user-1',
      node: {
        ...nodes[0],
        publicAccess: { mode: 'http_proxy', containerPort: 8080, pathPrefix: '/lab/u1' },
      },
    });
    const d2 = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-tcp-u2',
      ownerId: 'user-2',
      node: {
        ...nodes[0],
        publicAccess: { mode: 'tcp_port_forward', containerPort: 2222, protocol: 'tcp', externalPort: 42222 },
      },
    });

    expect(d1.placement).toBe('shared_single');
    expect(d1.hostKey).toBe('shared-01');
    expect(d2.hostKey).toBe('shared-01');
    expect(d1.container.dockerNetworkName).not.toBe(d2.container.dockerNetworkName);

    // Channel 1: HTTP/WS Caddy reverse proxy upstream bound to management IP + controlled high port
    expect(d1.externalAccess).toEqual({
      mode: 'http_proxy',
      singleInstanceId: 'single-http-u1',
      ownerId: 'user-1',
      targetHostIp: '10.240.0.11',
      hostPort: 30000,
      containerPort: 8080,
      upstreamUrl: 'http://10.240.0.11:30000',
      pathPrefix: '/lab/u1',
      requirePlatformUserAuth: true,
    });

    // Channel 2: Pure TCP Floating IP + Neutron port forwarding plan
    expect(d2.externalAccess).toEqual({
      mode: 'tcp_port_forward',
      singleInstanceId: 'single-tcp-u2',
      ownerId: 'user-2',
      hostManagementPortId: 'mgmt-port-1',
      hostFloatingIp: '203.0.113.11',
      internalIp: '10.240.0.11',
      internalPort: 30001,
      externalPort: 42222,
      containerPort: 2222,
      protocol: 'tcp',
    });

    // 3rd safe single container exceeds maxSingleContainersPerHost=2 -> scales out via Nova API
    const d3 = await h.service.scheduleSingleContainer({
      singleInstanceId: 'single-u3',
      ownerId: 'user-3',
      node: nodes[0],
    });
    expect(d3.hostKey).not.toBe('shared-01');
    expect(h.provisionedRoles[0].metadata.CreatedBy).toBe('cyber-range-platform');
    expect(h.provisionedRoles[0].metadata.ContainerHostPoolId).toBe('pool-a');

    // Destroy releases high port and removes dedicated network
    await h.service.destroySingleContainer('single-http-u1');
    expect(h.service.getHost('shared-01')?.allocatedHostPorts).not.toHaveProperty('single-http-u1');
  });

  it('supports start, stop, restart, reset (preserving fixed IP & ipvlan network), and snapshot commit+push to private registry', async () => {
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

    await h.service.stopContainerNode({ instanceId: 'range-ops', nodeKey: 'web-01' });
    await h.service.startContainerNode({ instanceId: 'range-ops', nodeKey: 'web-01' });
    await h.service.restartContainerNode({ instanceId: 'range-ops', nodeKey: 'web-01' });

    const reset = await h.service.resetContainerNode(
      { instanceId: 'range-ops', nodeKey: 'web-01' },
      { pullImage: true },
    );
    expect(reset.containerId).not.toBe(originalId);
    expect(reset.fixedIp).toBe('192.168.10.20');
    expect(reset.dockerNetworkName).toBe(deployed.containers[0].dockerNetworkName);

    const snap = await h.service.snapshotContainerNode(
      { instanceId: 'range-ops', nodeKey: 'web-01' },
      { targetRepo: 'challenges/web-patched', targetTag: '20261214' },
    );
    expect(snap.imageRef).toBe('registry.range.internal:5000/challenges/web-patched:20261214');
    expect(snap.digest).toBe('sha256:pushed-digest');
  });

  it('reconciles idle hosts past idleTtlMs and replenishes warm hosts via Nova API (Redline #7)', async () => {
    const h = createHarness();
    h.service.registerHost(h.makeHost('warm-1', 'warm'));
    h.service.registerHost(h.makeHost('warm-2', 'warm'));
    h.service.registerHost(h.makeHost('shared-empty', 'shared_single'));

    h.advanceMs(120_000);
    const summary = await h.service.reconcileIdlePool();
    expect(summary.reclaimedHostKeys).toEqual(expect.arrayContaining(['shared-empty', 'warm-1']));
    expect(summary.warmHostCount).toBe(1);

    await h.service.leaseHostForRange({
      rangeInstanceId: 'range-replenish',
      networkZones: zones,
      containerNodes: [nodes[0]],
      precreatedHostZonePorts: precreatedPorts,
    });
    const replenish = await h.service.reconcileIdlePool();
    expect(replenish.provisionedHostKeys).toHaveLength(1);
    expect(replenish.warmHostCount).toBe(1);
    expect(replenish.leasedRangeHostCount).toBe(1);
  });
});

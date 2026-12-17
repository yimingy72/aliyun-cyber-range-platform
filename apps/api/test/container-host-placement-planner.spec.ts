import {
  ContainerHostPlacementError,
  ContainerHostPoolService,
  planRangeContainerHostPlacement,
  type ContainerHostFlavorTier,
  type OpenStackContainerHostDriver,
  type OpenStackContainerNodeSpec,
  type ProvisionWarmHostRequest,
} from '../src/container-runtime';

const FLAVOR_TIERS: ContainerHostFlavorTier[] = [
  { tierKey: '1c2g', flavorName: 'cr.1c2g', vcpus: 1, memoryMb: 2048, diskGb: 20, minWarmCount: 1 },
  { tierKey: '2c4g', flavorName: 'cr.2c4g', vcpus: 2, memoryMb: 4096, diskGb: 40, minWarmCount: 1 },
  { tierKey: '4c8g', flavorName: 'cr.4c8g', vcpus: 4, memoryMb: 8192, diskGb: 80, minWarmCount: 0 },
];

function makeNode(overrides: Partial<OpenStackContainerNodeSpec> & { nodeKey: string; zoneKey: string; fixedIp: string }): OpenStackContainerNodeSpec {
  return {
    name: overrides.nodeKey,
    image: 'registry:5000/lab/web:v1',
    subnetCidr: '10.50.0.0/24',
    cpuLimit: 0.5,
    memoryLimitMb: 512,
    diskQuotaGb: 4,
    ...overrides,
  };
}

describe('Elastic Multi-Host Container Host Placement Planner & Tiered Warm Pool', () => {
  it('1. No split: selects smallest sufficient flavor (1C2G) for small lab topology', () => {
    const plan = planRangeContainerHostPlacement({
      rangeInstanceId: 'range-small',
      nodes: [
        makeNode({ nodeKey: 'web', zoneKey: 'dmz', fixedIp: '10.50.1.10', cpuLimit: 0.5, memoryLimitMb: 512, diskQuotaGb: 5 }),
      ],
      flavorTiers: FLAVOR_TIERS,
      systemReserve: { cpu: 0.25, memoryMb: 512, diskGb: 10 },
    });

    expect(plan.splitRequired).toBe(false);
    expect(plan.splitReasons).toEqual([]);
    expect(plan.hostSlots).toHaveLength(1);
    expect(plan.hostSlots[0]!.flavorTier.tierKey).toBe('1c2g');
    expect(plan.openTofuContainerHostPorts).toHaveLength(1);
    expect(plan.openTofuContainerHostPorts[0]!.key).toBe('host-1:dmz');
    expect(plan.openTofuContainerHostPorts[0]!.host_slot_key).toBe('host-1');
    expect(plan.openTofuContainerHostPorts[0]!.allowed_address_pairs).toEqual(['10.50.1.10']);
  });

  it('2. Resource capacity split: splits across multiple dedicated hosts when total CPU/RAM/Disk exceeds max flavor', () => {
    // Max tier is 4c8g (usable 3.75c / 7680MiB / 70GiB); 3 containers * 2c / 3072MiB -> needs 2 hosts!
    const plan = planRangeContainerHostPlacement({
      rangeInstanceId: 'range-cap-split',
      nodes: [
        makeNode({ nodeKey: 'app-1', zoneKey: 'app', fixedIp: '10.50.2.11', cpuLimit: 2, memoryLimitMb: 3072, diskQuotaGb: 20 }),
        makeNode({ nodeKey: 'app-2', zoneKey: 'app', fixedIp: '10.50.2.12', cpuLimit: 2, memoryLimitMb: 3072, diskQuotaGb: 20 }),
        makeNode({ nodeKey: 'db-1', zoneKey: 'db', fixedIp: '10.50.3.11', cpuLimit: 2, memoryLimitMb: 3072, diskQuotaGb: 20 }),
      ],
      flavorTiers: FLAVOR_TIERS,
      systemReserve: { cpu: 0.25, memoryMb: 512, diskGb: 10 },
    });

    expect(plan.splitRequired).toBe(true);
    expect(plan.splitReasons).toContain('resource_capacity');
    expect(plan.hostSlots.length).toBeGreaterThanOrEqual(2);
    // Every host slot fits within its right-sized flavor tier
    for (const slot of plan.hostSlots) {
      expect(slot.requiredHostCpu).toBeLessThanOrEqual(slot.flavorTier.vcpus + 1e-9);
      expect(slot.requiredHostMemoryMb).toBeLessThanOrEqual(slot.flavorTier.memoryMb);
      expect(slot.requiredHostDiskGb).toBeLessThanOrEqual(slot.flavorTier.diskGb);
    }
    // Each host only attaches subnets of containers placed on that host
    for (const slot of plan.hostSlots) {
      const expectedZones = [...new Set(slot.nodes.map((n) => n.zoneKey))].sort();
      expect(slot.zoneKeys).toEqual(expectedZones);
    }
  });

  it('3. NIC count split: splits automatically when unique subnets exceed maxRangeNicsPerHost (num_pcie_ports cap)', () => {
    const nodes: OpenStackContainerNodeSpec[] = [];
    for (let i = 1; i <= 25; i += 1) {
      nodes.push(
        makeNode({
          nodeKey: `c-${i}`,
          zoneKey: `zone-${String(i).padStart(2, '0')}`,
          fixedIp: `10.60.${i}.10`,
          subnetCidr: `10.60.${i}.0/24`,
          cpuLimit: 0.1,
          memoryLimitMb: 128,
          diskQuotaGb: 1,
        }),
      );
    }

    const plan = planRangeContainerHostPlacement({
      rangeInstanceId: 'range-nic-split',
      nodes,
      flavorTiers: FLAVOR_TIERS,
      maxRangeNicsPerHost: 20,
    });

    expect(plan.splitRequired).toBe(true);
    expect(plan.splitReasons).toContain('max_range_nics');
    expect(plan.hostSlots).toHaveLength(2);
    expect(plan.hostSlots[0]!.zoneKeys.length).toBeLessThanOrEqual(20);
    expect(plan.hostSlots[1]!.zoneKeys.length).toBeLessThanOrEqual(20);
    expect(plan.hostSlots[0]!.zoneKeys.length + plan.hostSlots[1]!.zoneKeys.length).toBe(25);
  });

  it('4. Same-subnet cross-host split: creates independent no_fixed_ip ports with strictly disjoint allowed_address_pairs', () => {
    // All 3 containers live in the SAME subnet `dmz`, each needs 2.5C -> max 1 per 4C host (3 hosts total in `dmz`)!
    const plan = planRangeContainerHostPlacement({
      rangeInstanceId: 'range-same-subnet',
      nodes: [
        makeNode({ nodeKey: 'web-a', zoneKey: 'dmz', fixedIp: '10.10.1.101', cpuLimit: 2.5, memoryLimitMb: 2048, diskQuotaGb: 10 }),
        makeNode({ nodeKey: 'web-b', zoneKey: 'dmz', fixedIp: '10.10.1.102', cpuLimit: 2.5, memoryLimitMb: 2048, diskQuotaGb: 10 }),
        makeNode({ nodeKey: 'web-c', zoneKey: 'dmz', fixedIp: '10.10.1.103', cpuLimit: 2.5, memoryLimitMb: 2048, diskQuotaGb: 10 }),
      ],
      flavorTiers: FLAVOR_TIERS,
      systemReserve: { cpu: 0.25, memoryMb: 512, diskGb: 10 },
    });

    expect(plan.splitRequired).toBe(true);
    expect(plan.hostSlots).toHaveLength(3);
    expect(plan.openTofuContainerHostPorts).toHaveLength(3);

    const allSeenIps = new Set<string>();
    for (const port of plan.openTofuContainerHostPorts) {
      expect(port.zone_key).toBe('dmz');
      expect(port.allowed_address_pairs).toHaveLength(1);
      // Disjoint check: no container IP may appear on two different host ports
      for (const ip of port.allowed_address_pairs) {
        expect(allSeenIps.has(ip)).toBe(false);
        allSeenIps.add(ip);
      }
    }
    expect([...allSeenIps].sort()).toEqual(['10.10.1.101', '10.10.1.102', '10.10.1.103']);
  });

  it('5. Oversized single container pre-flight: throws clear Chinese error before scheduling', () => {
    expect(() =>
      planRangeContainerHostPlacement({
        rangeInstanceId: 'range-oversized',
        nodes: [
          makeNode({ nodeKey: 'monster-db', zoneKey: 'db', fixedIp: '10.10.9.10', cpuLimit: 6, memoryLimitMb: 12000, diskQuotaGb: 100 }),
        ],
        flavorTiers: FLAVOR_TIERS,
        systemReserve: { cpu: 0.25, memoryMb: 512, diskGb: 10 },
      }),
    ).toThrow(ContainerHostPlacementError);

    try {
      planRangeContainerHostPlacement({
        rangeInstanceId: 'range-oversized',
        nodes: [
          makeNode({ nodeKey: 'monster-db', zoneKey: 'db', fixedIp: '10.10.9.10', cpuLimit: 6, memoryLimitMb: 12000, diskQuotaGb: 100 }),
        ],
        flavorTiers: FLAVOR_TIERS,
        systemReserve: { cpu: 0.25, memoryMb: 512, diskGb: 10 },
      });
    } catch (err: any) {
      expect(err.code).toBe('SINGLE_CONTAINER_EXCEEDS_MAX_FLAVOR');
      expect(err.message).toContain('monster-db');
      expect(err.message).toContain('CPU 配额');
      expect(err.message).toContain('内存配额');
      expect(err.message).toContain('磁盘配额');
      expect(err.message).toContain('已拦截调度');
    }
  });

  it('6. Tiered warm standby pool hits matching warm tier, falls back to on-demand when tier empty, and tears down all split hosts', async () => {
    let seq = 0;
    const provisionedRequests: ProvisionWarmHostRequest[] = [];
    const attachedPorts: Array<{ instanceId: string; portId: string }> = [];
    const detachedPorts: Array<{ instanceId: string; portId: string }> = [];
    const destroyedHosts: string[] = [];

    const driver: OpenStackContainerHostDriver = {
      provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest) => {
        seq += 1;
        provisionedRequests.push(req);
        return {
          hostKey: req.hostKey,
          instanceId: `nova-vm-${seq}`,
          poolId: req.poolId,
          flavorTierKey: req.flavorTierKey,
          managementPortId: `mgmt-port-${seq}`,
          managementIp: `10.99.0.${10 + seq}`,
          dockerEndpoint: `https://10.99.0.${10 + seq}:2376`,
          availabilityZone: 'nova',
          state: 'warm' as const,
          usernsRemapEnabled: false,
          leasedRangeInstanceId: null,
          activeSingleContainerIds: [],
          attachedZonePorts: {},
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          healthy: true,
        };
      }),
      destroyHost: jest.fn(async (host) => {
        destroyedHosts.push(host.hostKey);
      }),
      attachPortToHost: jest.fn(async (instanceId, portId) => {
        attachedPorts.push({ instanceId, portId });
        return { portId, macAddress: `fa:16:3e:00:00:0${attachedPorts.length}`, linuxInterfaceName: `eth${attachedPorts.length}` };
      }),
      detachPortFromHost: jest.fn(async (instanceId, portId) => {
        detachedPorts.push({ instanceId, portId });
      }),
    };

    const fakeDockerClient = {
      ping: jest.fn(async () => true),
      pullImage: jest.fn(async () => undefined),
      createIpvlanNetwork: jest.fn(async () => ({ id: `dnet-${Math.random()}` })),
      removeNetwork: jest.fn(async () => undefined),
      createContainer: jest.fn(async () => ({ id: `cid-${Math.random()}` })),
      startContainer: jest.fn(async () => undefined),
      inspectContainer: jest.fn(async (id: string) => ({ id, running: true, pid: 1234, status: 'running' })),
      stopContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      close: jest.fn(),
    };

    const pool = new ContainerHostPoolService(
      {
        poolId: 'tiered-pool',
        minWarmHosts: 0,
        maxPoolHosts: 10,
        idleTtlMs: 600_000,
        maxSingleContainersPerHost: 8,
        warmTiers: [
          { tierKey: '1c2g', flavorName: 'cr.1c2g', vcpus: 1, memoryMb: 2048, diskGb: 20, minWarmCount: 1 },
          { tierKey: '4c8g', flavorName: 'cr.4c8g', vcpus: 4, memoryMb: 8192, diskGb: 80, minWarmCount: 1 },
        ],
      },
      driver,
      () => fakeDockerClient as any,
    );

    // 1. Reconcile warms 1 host per configured tier (1c2g + 4c8g)
    const reconcile = await pool.reconcileIdlePool();
    expect(reconcile.warmHostCount).toBe(2);
    expect(provisionedRequests.map((r) => r.flavorTierKey)).toEqual(['1c2g', '4c8g']);

    // 2. Lease 2 slots both requiring 4c8g: slot 1 hits the warm 4c8g host, slot 2 provisions on-demand 4c8g!
    const multi = await pool.leaseHostsForRangePlan({
      rangeInstanceId: 'range-multi-1',
      ownerId: 'user-a',
      networkZones: [{ zoneKey: 'dmz', cidr: '10.10.1.0/24', gatewayIp: '10.10.1.1' }],
      slots: [
        {
          hostSlotKey: 'host-1',
          flavorTier: { tierKey: '4c8g', flavorName: 'cr.4c8g' },
          containerNodes: [makeNode({ nodeKey: 'web-1', zoneKey: 'dmz', fixedIp: '10.10.1.101', subnetCidr: '10.10.1.0/24' })],
          precreatedHostZonePorts: {
            'host-1:dmz': { zoneKey: 'dmz', networkId: 'net-dmz', subnetId: 'sub-dmz', portId: 'port-h1-dmz', macAddress: 'fa:16:3e:11:11:01', noFixedIp: true },
          },
        },
        {
          hostSlotKey: 'host-2',
          flavorTier: { tierKey: '4c8g', flavorName: 'cr.4c8g' },
          containerNodes: [makeNode({ nodeKey: 'web-2', zoneKey: 'dmz', fixedIp: '10.10.1.102', subnetCidr: '10.10.1.0/24' })],
          precreatedHostZonePorts: {
            'host-2:dmz': { zoneKey: 'dmz', networkId: 'net-dmz', subnetId: 'sub-dmz', portId: 'port-h2-dmz', macAddress: 'fa:16:3e:11:11:02', noFixedIp: true },
          },
        },
      ],
    });

    expect(multi.hostDeployments).toHaveLength(2);
    // Warm 1c2g host MUST remain untouched; 1 warm 4c8g was reused + 1 on-demand 4c8g was created!
    expect(provisionedRequests).toHaveLength(3);
    expect(provisionedRequests[2]!.flavorTierKey).toBe('4c8g');
    expect(attachedPorts.map((p) => p.portId)).toEqual(['port-h1-dmz', 'port-h2-dmz']);

    // 3. Destroy range tears down BOTH dedicated hosts and detaches BOTH ports before OpenTofu destroy!
    const teardown = await pool.destroyRangeContainers('range-multi-1');
    expect(teardown.readyForOpenTofuDestroy).toBe(true);
    expect(teardown.destroyedHostKeys).toHaveLength(2);
    expect(teardown.detachedPortIds.sort()).toEqual(['port-h1-dmz', 'port-h2-dmz']);
    expect(destroyedHosts).toHaveLength(2);
  });

  it('7. P1-R1: multi-host range supports getDeployment and start/stop/restart/reset on non-first split host with container-netns nftables re-injection', async () => {
    let seq = 0;
    let pidCounter = 2000;
    const netnsApplied: Array<{ hostKey: string; pid: number; nodeKey: string }> = [];
    const netnsRemoved: Array<{ hostKey: string; pid: number; nodeKey: string }> = [];

    const driver: OpenStackContainerHostDriver = {
      provisionWarmHost: jest.fn(async (req: ProvisionWarmHostRequest) => {
        seq += 1;
        return {
          hostKey: req.hostKey,
          instanceId: `nova-vm-${seq}`,
          poolId: req.poolId,
          flavorTierKey: req.flavorTierKey,
          managementPortId: `mgmt-port-${seq}`,
          managementIp: `10.99.1.${10 + seq}`,
          dockerEndpoint: `https://10.99.1.${10 + seq}:2376`,
          availabilityZone: 'nova',
          state: 'warm' as const,
          usernsRemapEnabled: false,
          leasedRangeInstanceId: null,
          activeSingleContainerIds: [],
          attachedZonePorts: {},
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          healthy: true,
        };
      }),
      destroyHost: jest.fn(async () => undefined),
      attachPortToHost: jest.fn(async (_instanceId, portId) => ({
        portId,
        macAddress: `fa:16:3e:22:00:0${seq}`,
        linuxInterfaceName: `eth${seq}`,
      })),
      detachPortFromHost: jest.fn(async () => undefined),
      applyContainerNetnsNftables: jest.fn(async (host, pid, policy) => {
        netnsApplied.push({ hostKey: host.hostKey, pid, nodeKey: policy.nodeKey });
      }),
      removeContainerNetnsNftables: jest.fn(async (host, pid, policy) => {
        netnsRemoved.push({ hostKey: host.hostKey, pid, nodeKey: policy.nodeKey });
      }),
    };

    const fakeDockerClient = {
      ping: jest.fn(async () => true),
      pullImage: jest.fn(async () => undefined),
      createIpvlanNetwork: jest.fn(async () => ({ id: `dnet-${Math.random()}` })),
      removeNetwork: jest.fn(async () => undefined),
      createContainer: jest.fn(async () => ({ id: `cid-${++pidCounter}` })),
      startContainer: jest.fn(async () => undefined),
      stopContainer: jest.fn(async () => undefined),
      restartContainer: jest.fn(async () => undefined),
      removeContainer: jest.fn(async () => undefined),
      inspectContainer: jest.fn(async (id: string) => ({ id, State: { Running: true, Pid: ++pidCounter } })),
      close: jest.fn(),
    };

    const pool = new ContainerHostPoolService(
      {
        poolId: 'multi-lifecycle-pool',
        minWarmHosts: 0,
        maxPoolHosts: 10,
        idleTtlMs: 600_000,
        maxSingleContainersPerHost: 8,
      },
      driver,
      () => fakeDockerClient as any,
    );

    const multi = await pool.leaseHostsForRangePlan({
      rangeInstanceId: 'range-multi-life',
      ownerId: 'user-a',
      networkZones: [{ zoneKey: 'dmz', cidr: '10.10.1.0/24', gatewayIp: '10.10.1.1' }],
      slots: [
        {
          hostSlotKey: 'host-1',
          flavorTier: { tierKey: '4c8g', flavorName: 'cr.4c8g' },
          containerNodes: [makeNode({ nodeKey: 'web-h1', zoneKey: 'dmz', fixedIp: '10.10.1.101', subnetCidr: '10.10.1.0/24' })],
          precreatedHostZonePorts: {
            'host-1:dmz': { zoneKey: 'dmz', networkId: 'net-dmz', subnetId: 'sub-dmz', portId: 'p-h1', macAddress: 'fa:16:3e:22:11:01', noFixedIp: true },
          },
        },
        {
          hostSlotKey: 'host-2',
          flavorTier: { tierKey: '4c8g', flavorName: 'cr.4c8g' },
          containerNodes: [makeNode({ nodeKey: 'web-h2', zoneKey: 'dmz', fixedIp: '10.10.1.102', subnetCidr: '10.10.1.0/24' })],
          precreatedHostZonePorts: {
            'host-2:dmz': { zoneKey: 'dmz', networkId: 'net-dmz', subnetId: 'sub-dmz', portId: 'p-h2', macAddress: 'fa:16:3e:22:11:02', noFixedIp: true },
          },
        },
      ],
    });

    // Every container deployment MUST carry the real rangeInstanceId (not rangeInstanceId::hostSlotKey)
    expect(multi.hostDeployments[1]!.containers[0]!.instanceId).toBe('range-multi-life');
    const depH2 = pool.getDeployment({ instanceId: 'range-multi-life', nodeKey: 'web-h2' });
    expect(depH2?.instanceId).toBe('range-multi-life');
    expect(depH2?.hostKey).toBe(multi.hostDeployments[1]!.hostKey);

    const appliedBefore = netnsApplied.filter((e) => e.nodeKey === 'web-h2').length;
    expect(appliedBefore).toBe(1);

    // Stop + Start on non-first host re-injects container-netns nftables!
    await pool.stopContainerNode({ instanceId: 'range-multi-life', nodeKey: 'web-h2' });
    await pool.startContainerNode({ instanceId: 'range-multi-life', nodeKey: 'web-h2' });
    expect(netnsApplied.filter((e) => e.nodeKey === 'web-h2').length).toBe(2);

    // Restart on non-first host re-injects container-netns nftables!
    await pool.restartContainerNode({ instanceId: 'range-multi-life', nodeKey: 'web-h2' });
    expect(netnsApplied.filter((e) => e.nodeKey === 'web-h2').length).toBe(3);

    // Reset on non-first host removes old netns nftables and re-injects on new container PID!
    const resetDep = await pool.resetContainerNode({ instanceId: 'range-multi-life', nodeKey: 'web-h2' });
    expect(resetDep.containerId).not.toBe(depH2?.containerId);
    expect(netnsRemoved.filter((e) => e.nodeKey === 'web-h2').length).toBe(1);
    expect(netnsApplied.filter((e) => e.nodeKey === 'web-h2').length).toBe(4);
  });

  it('8. P2: rejects invalid/empty container fixedIp and computes per-dimension maxima across non-monotonic flavors', () => {
    expect(() =>
      planRangeContainerHostPlacement({
        rangeInstanceId: 'range-bad-ip',
        nodes: [makeNode({ nodeKey: 'bad-ip-node', zoneKey: 'dmz', fixedIp: 'not-an-ip' })],
        flavorTiers: FLAVOR_TIERS,
      }),
    ).toThrow(ContainerHostPlacementError);

    // Non-monotonic flavors: compute-optimized 8C4G + memory-optimized 2C16G
    const nonMonotonicTiers: ContainerHostFlavorTier[] = [
      { tierKey: 'mem-opt', flavorName: 'cr.2c16g', vcpus: 2, memoryMb: 16384, diskGb: 40 },
      { tierKey: 'cpu-opt', flavorName: 'cr.8c4g', vcpus: 8, memoryMb: 4096, diskGb: 40 },
    ];
    const plan = planRangeContainerHostPlacement({
      rangeInstanceId: 'range-non-mono',
      nodes: [
        makeNode({ nodeKey: 'mem-heavy', zoneKey: 'app', fixedIp: '10.10.2.10', cpuLimit: 1, memoryLimitMb: 12288, diskQuotaGb: 10 }),
        makeNode({ nodeKey: 'cpu-heavy', zoneKey: 'app', fixedIp: '10.10.2.11', cpuLimit: 6, memoryLimitMb: 2048, diskQuotaGb: 10 }),
      ],
      flavorTiers: nonMonotonicTiers,
      systemReserve: { cpu: 0.25, memoryMb: 512, diskGb: 10 },
    });
    expect(plan.splitRequired).toBe(true);
    expect(plan.hostSlots.map((s) => s.flavorTier.tierKey).sort()).toEqual(['cpu-opt', 'mem-opt']);
  });
});

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { HttpException, UnauthorizedException } from '@nestjs/common';
import {
  assertNoPrivateKeyInCloudInit,
  ContainerExecAuthError,
  ContainerExecTerminalService,
  ContainerHostBootstrapController,
  ContainerHostPlacementError,
  ContainerHostPoolService,
  demuxDockerStreamChunk,
  deriveContainerRuntimeSubkey,
  DockerMtlsClient,
  DockerMtlsError,
  HostBootstrapTokenError,
  HostBootstrapTokenService,
  InMemoryBootstrapTokenStore,
  planRangeContainerHostPlacement,
  planRangeContainerIpvlan,
  planSingleContainerIsolation,
  resolveTrustedBootstrapSourceIp,
  sanitizeDockerErrorMessage,
  type ContainerHostFlavorTier,
  type OpenStackContainerNetworkZoneSpec,
  type OpenStackContainerNodeSpec,
} from '../src/container-runtime';
import { normalizeRegistryHostForMatch } from '../src/container-runtime/registry-endpoint';
import {
  createExecDockerClient,
  createFakeContainerHostDriver,
  createFakeDockerClient,
  createMockExecTransport,
} from './support/docker-harness';

const FLAVOR_TIERS: ContainerHostFlavorTier[] = [
  { tierKey: '1c2g', flavorName: 'cr.1c2g', vcpus: 1, memoryMb: 2048, diskGb: 20, minWarmCount: 1 },
  { tierKey: '2c4g', flavorName: 'cr.2c4g', vcpus: 2, memoryMb: 4096, diskGb: 40, minWarmCount: 1 },
  { tierKey: '4c8g', flavorName: 'cr.4c8g', vcpus: 4, memoryMb: 8192, diskGb: 80, minWarmCount: 0 },
];
const RESERVE = { cpu: 0.25, memoryMb: 512, diskGb: 10 };
const makeNode = (
  o: Partial<OpenStackContainerNodeSpec> & { nodeKey: string; zoneKey: string; fixedIp: string },
): OpenStackContainerNodeSpec => ({
  name: o.nodeKey,
  image: 'registry:5000/lab/web:v1',
  subnetCidr: '10.50.0.0/24',
  cpuLimit: 0.5,
  memoryLimitMb: 512,
  diskQuotaGb: 4,
  ...o,
});

const IPVLAN_ZONES: OpenStackContainerNetworkZoneSpec[] = [
  {
    zoneKey: 'dmz',
    networkId: 'net-dmz',
    subnetId: 'subnet-dmz',
    cidr: '192.168.10.0/24',
    gatewayIp: '192.168.10.1',
    vmFixedIps: ['192.168.10.10', '192.168.10.11'],
  },
  {
    zoneKey: 'corp',
    networkId: 'net-corp',
    subnetId: 'subnet-corp',
    cidr: '10.10.20.0/24',
    gatewayIp: '10.10.20.1',
    vmFixedIps: ['10.10.20.5'],
    internalOnly: true,
    hostInterfaceHint: 'ens5',
  },
  {
    zoneKey: 'db-vm-only',
    networkId: 'net-db',
    subnetId: 'subnet-db',
    cidr: '10.10.30.0/24',
    gatewayIp: '10.10.30.1',
    vmFixedIps: ['10.10.30.10'],
  },
];
const IPVLAN_NODES: OpenStackContainerNodeSpec[] = [
  {
    nodeKey: 'web-nginx',
    name: 'Web',
    image: 'registry.internal:5000/web/nginx:1.27',
    zoneKey: 'dmz',
    fixedIp: '192.168.10.20',
    subnetCidr: '192.168.10.0/24',
    gatewayIp: '192.168.10.1',
  },
  {
    nodeKey: 'waf-proxy',
    name: 'WAF',
    image: 'registry.internal:5000/sec/waf:1.0',
    zoneKey: 'dmz',
    fixedIp: '192.168.10.21',
    subnetCidr: '192.168.10.0/24',
    gatewayIp: '192.168.10.1',
  },
  {
    nodeKey: 'internal-api',
    name: 'API',
    image: 'registry.internal:5000/app/api:2.1',
    zoneKey: 'corp',
    fixedIp: '10.10.20.50',
    subnetCidr: '10.10.20.0/24',
    gatewayIp: '10.10.20.1',
  },
];

const EXEC_SECRET = '0123456789abcdef0123456789abcdef-container-exec-secret';
const BOOT_SECRET = '0123456789abcdef0123456789abcdef-host-bootstrap-secret';
const SAMPLE_CERT =
  '-----BEGIN CERTIFICATE-----\nMIIBFjCBvaADAgECAgEAMAoGCCqGSM49BAMCMBIxEDAOBgNVBAMMB3Rlc3Q=\n-----END CERTIFICATE-----';
const SAMPLE_KEY =
  '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgAAAAAAAAAAAA\n-----END PRIVATE KEY-----';

describe('Container runtime planners, exec terminal & host bootstrap token security', () => {
  // ── 1. Elastic Multi-Host Placement Planner & Tiered Warm Pool ──
  it('plans smallest/split/NIC/same-subnet/non-monotonic host placements, rejects oversized/bad-IP, and runs tiered warm pool lifecycle', async () => {
    const small = planRangeContainerHostPlacement({
      rangeInstanceId: 'r-sm',
      nodes: [makeNode({ nodeKey: 'web', zoneKey: 'dmz', fixedIp: '10.50.1.10', diskQuotaGb: 5 })],
      flavorTiers: FLAVOR_TIERS,
      systemReserve: RESERVE,
    });
    expect(small).toMatchObject({ splitRequired: false, splitReasons: [] });
    expect(small.hostSlots[0]!.flavorTier.tierKey).toBe('1c2g');
    expect(small.openTofuContainerHostPorts[0]).toMatchObject({
      key: 'host-1:dmz',
      allowed_address_pairs: ['10.50.1.10'],
    });

    const cap = planRangeContainerHostPlacement({
      rangeInstanceId: 'r-cap',
      nodes: [
        makeNode({
          nodeKey: 'a1',
          zoneKey: 'app',
          fixedIp: '10.50.2.11',
          cpuLimit: 2,
          memoryLimitMb: 3072,
          diskQuotaGb: 20,
        }),
        makeNode({
          nodeKey: 'a2',
          zoneKey: 'app',
          fixedIp: '10.50.2.12',
          cpuLimit: 2,
          memoryLimitMb: 3072,
          diskQuotaGb: 20,
        }),
        makeNode({
          nodeKey: 'd1',
          zoneKey: 'db',
          fixedIp: '10.50.3.11',
          cpuLimit: 2,
          memoryLimitMb: 3072,
          diskQuotaGb: 20,
        }),
      ],
      flavorTiers: FLAVOR_TIERS,
      systemReserve: RESERVE,
    });
    expect(
      cap.splitRequired && cap.splitReasons.includes('resource_capacity') && cap.hostSlots.length >= 2,
    ).toBe(true);
    for (const s of cap.hostSlots)
      expect(
        s.requiredHostCpu <= s.flavorTier.vcpus + 1e-9 &&
          s.requiredHostMemoryMb <= s.flavorTier.memoryMb &&
          s.requiredHostDiskGb <= s.flavorTier.diskGb,
      ).toBe(true);

    const nicPlan = planRangeContainerHostPlacement({
      rangeInstanceId: 'r-nic',
      nodes: Array.from({ length: 25 }, (_, i) =>
        makeNode({
          nodeKey: `c-${i + 1}`,
          zoneKey: `zone-${String(i + 1).padStart(2, '0')}`,
          fixedIp: `10.60.${i + 1}.10`,
          subnetCidr: `10.60.${i + 1}.0/24`,
          cpuLimit: 0.1,
          memoryLimitMb: 128,
          diskQuotaGb: 1,
        }),
      ),
      flavorTiers: FLAVOR_TIERS,
      maxRangeNicsPerHost: 20,
    });
    expect(
      nicPlan.splitRequired &&
        nicPlan.splitReasons.includes('max_range_nics') &&
        nicPlan.hostSlots.length === 2,
    ).toBe(true);
    expect(nicPlan.hostSlots[0]!.zoneKeys.length + nicPlan.hostSlots[1]!.zoneKeys.length).toBe(25);

    const sameSub = planRangeContainerHostPlacement({
      rangeInstanceId: 'r-sub',
      nodes: ['101', '102', '103'].map((o, i) =>
        makeNode({
          nodeKey: `w-${i}`,
          zoneKey: 'dmz',
          fixedIp: `10.10.1.${o}`,
          cpuLimit: 2.5,
          memoryLimitMb: 2048,
          diskQuotaGb: 10,
        }),
      ),
      flavorTiers: FLAVOR_TIERS,
      systemReserve: RESERVE,
    });
    expect(sameSub.openTofuContainerHostPorts.flatMap((p) => p.allowed_address_pairs).sort()).toEqual([
      '10.10.1.101',
      '10.10.1.102',
      '10.10.1.103',
    ]);

    const nonMono = planRangeContainerHostPlacement({
      rangeInstanceId: 'r-nm',
      nodes: [
        makeNode({
          nodeKey: 'mem',
          zoneKey: 'app',
          fixedIp: '10.10.2.10',
          cpuLimit: 1,
          memoryLimitMb: 12288,
          diskQuotaGb: 10,
        }),
        makeNode({
          nodeKey: 'cpu',
          zoneKey: 'app',
          fixedIp: '10.10.2.11',
          cpuLimit: 6,
          memoryLimitMb: 2048,
          diskQuotaGb: 10,
        }),
      ],
      flavorTiers: [
        { tierKey: 'mem-opt', flavorName: 'cr.2c16g', vcpus: 2, memoryMb: 16384, diskGb: 40 },
        { tierKey: 'cpu-opt', flavorName: 'cr.8c4g', vcpus: 8, memoryMb: 4096, diskGb: 40 },
      ],
      systemReserve: RESERVE,
    });
    expect(nonMono.hostSlots.map((s) => s.flavorTier.tierKey).sort()).toEqual(['cpu-opt', 'mem-opt']);

    let caught: any;
    try {
      planRangeContainerHostPlacement({
        rangeInstanceId: 'r-big',
        nodes: [
          makeNode({
            nodeKey: 'monster-db',
            zoneKey: 'db',
            fixedIp: '10.10.9.10',
            cpuLimit: 6,
            memoryLimitMb: 12000,
            diskQuotaGb: 100,
          }),
        ],
        flavorTiers: FLAVOR_TIERS,
        systemReserve: RESERVE,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ContainerHostPlacementError);
    expect(caught.code).toBe('SINGLE_CONTAINER_EXCEEDS_MAX_FLAVOR');
    for (const part of ['monster-db', 'CPU 配额', '内存配额', '磁盘配额', '已拦截调度'])
      expect(caught.message).toContain(part);
    expect(() =>
      planRangeContainerHostPlacement({
        rangeInstanceId: 'r-ip',
        nodes: [makeNode({ nodeKey: 'bad', zoneKey: 'dmz', fixedIp: 'not-an-ip' })],
        flavorTiers: FLAVOR_TIERS,
      }),
    ).toThrow(ContainerHostPlacementError);

    // Tiered warm pool + P1-R1 non-first split host lifecycle + netns nftables + teardown
    const drv = createFakeContainerHostDriver({ withNetnsHooks: true });
    const docker = createFakeDockerClient('tiered');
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
      drv.driver,
      () => docker.client,
    );
    expect((await pool.reconcileIdlePool()).warmHostCount).toBe(2);
    const mkSlot = (idx: 1 | 2) => ({
      hostSlotKey: `host-${idx}`,
      flavorTier: { tierKey: '4c8g', flavorName: 'cr.4c8g' },
      containerNodes: [
        makeNode({
          nodeKey: `web-${idx}`,
          zoneKey: 'dmz',
          fixedIp: `10.10.1.10${idx}`,
          subnetCidr: '10.10.1.0/24',
        }),
      ],
      precreatedHostZonePorts: {
        [`host-${idx}:dmz`]: {
          zoneKey: 'dmz',
          networkId: 'net-dmz',
          subnetId: 'sub-dmz',
          portId: `port-h${idx}-dmz`,
          macAddress: `fa:16:3e:11:11:0${idx}`,
          noFixedIp: true as const,
        },
      },
    });
    const multi = await pool.leaseHostsForRangePlan({
      rangeInstanceId: 'range-multi-1',
      ownerId: 'user-a',
      networkZones: [{ zoneKey: 'dmz', cidr: '10.10.1.0/24', gatewayIp: '10.10.1.1' }],
      slots: [mkSlot(1), mkSlot(2)],
    });
    expect([
      multi.hostDeployments.length,
      drv.provisionedRequests.length,
      multi.hostDeployments[1]!.containers[0]!.instanceId,
    ]).toEqual([2, 3, 'range-multi-1']);
    const depH2 = pool.getDeployment({ instanceId: 'range-multi-1', nodeKey: 'web-2' })!;
    const countApplied = () => drv.netnsApplied.filter((e) => e.nodeKey === 'web-2').length;
    expect(countApplied()).toBe(1);
    await pool.stopContainerNode({ instanceId: 'range-multi-1', nodeKey: 'web-2' });
    await pool.startContainerNode({ instanceId: 'range-multi-1', nodeKey: 'web-2' });
    await pool.restartContainerNode({ instanceId: 'range-multi-1', nodeKey: 'web-2' });
    const resetDep = await pool.resetContainerNode({ instanceId: 'range-multi-1', nodeKey: 'web-2' });
    expect([
      resetDep.containerId !== depH2.containerId,
      drv.netnsRemoved.filter((e) => e.nodeKey === 'web-2').length,
      countApplied(),
    ]).toEqual([true, 1, 4]);
    const td = await pool.destroyRangeContainers('range-multi-1');
    expect(
      td.readyForOpenTofuDestroy && td.destroyedHostKeys?.length === 2 && drv.destroyedHosts.length === 2,
    ).toBe(true);
    expect(td.detachedPortIds.sort()).toEqual(['port-h1-dmz', 'port-h2-dmz']);
  });

  // ── 2. IPvlan Planner, Multi-Tenant Isolation, Netns nftables & Reserved-Port FIPs ──
  it('plans IPvlan networks, isolates multi-tenant names, rejects IP/rule violations & renders container-netns nftables/FIPs', () => {
    const planA = planRangeContainerIpvlan({
      rangeInstanceId: 'range-alpha',
      ownerId: 'alice',
      networkZones: IPVLAN_ZONES,
      containerNodes: IPVLAN_NODES,
    });
    expect([planA.portOwnershipMode, planA.dockerMtu, planA.zoneAttachments.map((z) => z.zoneKey)]).toEqual([
      'opentofu_single_owner',
      1450,
      ['corp', 'dmz'],
    ]);
    expect(planA.zoneAttachments[0]).toMatchObject({
      interfaceMatchStrategy: 'explicit_name',
      disableDhcpOnHostInterface: true,
      forbidDefaultRoute: true,
      dockerIpvlanNetwork: { parentInterface: 'ens5', internal: true },
    });
    expect(
      planA.reservedPorts.every(
        (p) =>
          p.deviceOwner === '' &&
          p.owner === 'opentofu_range_state' &&
          p.tags.includes('PlatformResourceType=container-reserved-port'),
      ),
    ).toBe(true);
    expect(
      planA.containerBindings.find((b) => b.nodeKey === 'web-nginx')!.networkingConfig.EndpointsConfig[
        planA.zoneAttachments[1].dockerIpvlanNetwork.name
      ],
    ).toMatchObject({ IPAMConfig: { IPv4Address: '192.168.10.20' } });

    const planB = planRangeContainerIpvlan({
      rangeInstanceId: 'range-team-b',
      ownerId: 'team-b',
      networkZones: IPVLAN_ZONES,
      containerNodes: IPVLAN_NODES,
    });
    expect(planA.tenantIsolationKey).not.toBe(planB.tenantIsolationKey);
    for (const [aV, bV] of [
      [
        planA.zoneAttachments.map((z) => z.dockerIpvlanNetwork.name),
        planB.zoneAttachments.map((z) => z.dockerIpvlanNetwork.name),
      ],
      [planA.reservedPorts.map((p) => p.portName), planB.reservedPorts.map((p) => p.portName)],
      [
        planA.containerBindings.map((b) => b.containerName),
        planB.containerBindings.map((b) => b.containerName),
      ],
    ]) {
      const sA = new Set(aV);
      for (const v of bV) expect(sA.has(v)).toBe(false);
    }
    const s1 = planSingleContainerIsolation({
      singleInstanceId: 's1',
      ownerId: 'st1',
      node: IPVLAN_NODES[0],
    });
    const s2 = planSingleContainerIsolation({
      singleInstanceId: 's2',
      ownerId: 'st2',
      node: IPVLAN_NODES[0],
    });
    expect(
      s1.network.name !== s2.network.name &&
        s1.containerName !== s2.containerName &&
        s1.network.labels?.['cyber-range.owner-id'] === 'st1',
    ).toBe(true);

    for (const [nodes, pat] of [
      [[{ ...IPVLAN_NODES[0], fixedIp: '192.168.10.10' }], /IP conflict.*vm:192\.168\.10\.10/],
      [
        [IPVLAN_NODES[0], { ...IPVLAN_NODES[1], fixedIp: '192.168.10.20' }],
        /IP conflict.*container:web-nginx/,
      ],
      [[{ ...IPVLAN_NODES[0], fixedIp: '192.168.10.1' }], /IP conflict.*gateway:dmz/],
      [[{ ...IPVLAN_NODES[0], fixedIp: '192.168.10.0' }], /network or broadcast/],
      [[{ ...IPVLAN_NODES[0], fixedIp: '192.168.10.255' }], /network or broadcast/],
      [[{ ...IPVLAN_NODES[0], fixedIp: '192.168.11.20' }], /outside zone/],
      [[{ ...IPVLAN_NODES[0], subnetCidr: '192.168.99.0/24' }], /does not match zone/],
      [
        [
          {
            ...IPVLAN_NODES[0],
            securityRules: [
              { direction: 'ingress' as const, protocol: 'tcp; drop' as 'tcp', action: 'accept' as const },
            ],
          },
        ],
        /Invalid container security rule protocol/,
      ],
    ] as const) {
      expect(() =>
        planRangeContainerIpvlan({
          rangeInstanceId: 'r-inv',
          networkZones: IPVLAN_ZONES,
          containerNodes: nodes as any,
        }),
      ).toThrow(pat);
    }

    const nft = planRangeContainerIpvlan({
      rangeInstanceId: 'r-nft',
      dockerMtu: 1450,
      networkZones: [{ ...IPVLAN_ZONES[0], ipvlanFlag: 'private' }],
      managementSubnetCidr: '10.240.0.0/24',
      controlPlaneCidrs: ['10.10.0.0/24'],
      containerNodes: [
        {
          ...IPVLAN_NODES[0],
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
          publicAccess: { mode: 'reserved_port_floating_ip', containerPort: 80, protocol: 'tcp' },
        },
        {
          ...IPVLAN_NODES[1],
          securityRules: [
            {
              direction: 'ingress',
              protocol: 'tcp',
              portRangeMin: 443,
              portRangeMax: 443,
              remoteIpPrefix: '192.168.10.0/24',
              action: 'accept',
            },
            {
              direction: 'egress',
              protocol: 'tcp',
              portRangeMin: 25,
              portRangeMax: 25,
              remoteIpPrefix: '0.0.0.0/0',
              action: 'drop',
            },
          ],
        },
      ],
    });
    expect(nft.zoneAttachments[0].parentNetdevGuard.renderApplyScript('ens4')).toContain(
      '169.254.169.254/32',
    );
    expect(
      nft.zoneAttachments[0].hostPortSpec.neutronUnionSecurityRules
        .filter((r) => r.direction === 'ingress')
        .map((r) => r.portRangeMin)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([80, 443]);
    const webNft = nft.containerNftablesPolicies.find((p) => p.nodeKey === 'web-nginx')!;
    expect(webNft.outputRules).toEqual(
      expect.arrayContaining([
        'ip daddr 169.254.169.254/32 drop',
        'ip daddr 10.240.0.0/24 drop',
        'ip daddr 10.10.0.0/24 drop',
      ]),
    );
    expect([webNft.executionMode, webNft.inputRules.at(-1)]).toEqual(['container_netns', 'drop']);
    expect(nft.containerNftablesPolicies.find((p) => p.nodeKey === 'waf-proxy')!.outputRules).toContain(
      'ip daddr 0.0.0.0/0 tcp dport 25 drop',
    );
    expect(nft.floatingIpBindings[0]).toMatchObject({
      targetNeutronPortType: 'container_reserved_port',
      nodeKey: 'web-nginx',
      fixedIp: '192.168.10.20',
      containerPort: 80,
    });
  });

  // ── 3. ContainerExecTerminalService (Token Auth, UTF-8, PTY/Resize, FD Cleanup & Idle) ──
  it('enforces exec token security, preserves split UTF-8, validates PTY/resize, cleans mid-handshake FDs & closes idle sessions', async () => {
    const baseIssue = {
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      hostKey: 'host-01',
      containerId: 'ctr-web',
    };
    const validCtx = {
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      containerId: 'ctr-web',
    };
    const mkExec = (
      o: { idleMs?: number; maxBytes?: number; delayStartMs?: number; now?: () => Date } = {},
    ) => {
      const docker = createExecDockerClient(o.delayStartMs ? { delayStartMs: o.delayStartMs } : undefined);
      const transportMock = createMockExecTransport();
      const service = new ContainerExecTerminalService(
        {
          tokenSecret: EXEC_SECRET,
          ...(o.idleMs ? { defaultIdleTimeoutMs: o.idleMs } : {}),
          ...(o.maxBytes ? { maxInputFrameBytes: o.maxBytes } : {}),
        },
        { resolveDockerClient: async () => docker.dockerClient },
        o.now,
      );
      return { docker, transportMock, service };
    };

    expect(
      () =>
        new ContainerExecTerminalService({ tokenSecret: 'too-short' }, { resolveDockerClient: jest.fn() }),
    ).toThrow('at least 32 bytes');
    let now = new Date('2026-12-14T12:00:00.000Z');
    const authFx = mkExec({ now: () => now });
    expect(() => authFx.service.issueExecToken({ ...baseIssue, ttlSeconds: 301 })).toThrow(
      ContainerExecAuthError,
    );
    const issued = authFx.service.issueExecToken({ ...baseIssue, ttlSeconds: 60 });
    expect(authFx.service.verifyExecToken(issued.token, validCtx).action).toBe('container_exec');
    for (const [tok, ctx, pat] of [
      [
        issued.token,
        { userId: '', workspaceId: 'ws-alpha', instanceId: 'rng-100' },
        /expectedContext are required/,
      ],
      [issued.token, { ...validCtx, userId: 'user-2' }, /does not belong/],
      [issued.token, { ...validCtx, instanceId: 'rng-999' }, /instance mismatch/],
      [`${issued.token.slice(0, -2)}AA`, validCtx, /signature/],
    ] as const) {
      expect(() => authFx.service.verifyExecToken(tok, ctx)).toThrow(pat);
    }
    authFx.service.verifyExecToken(issued.token, validCtx, { consume: true });
    expect(() => authFx.service.verifyExecToken(issued.token, validCtx)).toThrow(/already been used/);
    const expTok = authFx.service.issueExecToken({ ...baseIssue, ttlSeconds: 30 });
    now = new Date(now.getTime() + 31_000);
    expect(() => authFx.service.verifyExecToken(expTok.token, validCtx)).toThrow(/expired/);

    // Split UTF-8, frame caps, resize validation, raw PTY, disconnect cleanup
    const { docker, transportMock, service } = mkExec({ idleMs: 60_000, maxBytes: 128 });
    (docker.dockerClient.resizeExec as jest.Mock).mockRejectedValueOnce(new Error('not yet attached'));
    const t2 = service.issueExecToken({
      ...baseIssue,
      hostKey: 'host-secret-mgmt-10.240.0.11',
      shell: ['/bin/bash'],
    });
    const closed: string[] = [];
    const sess = await service.openTerminalSession({
      token: t2.token,
      expectedContext: { userId: 'user-1', workspaceId: 'ws-alpha', instanceId: 'rng-100' },
      transport: transportMock.transport,
      onClosed: (r) => closed.push(r),
    });
    expect(sess.info).not.toHaveProperty('managementIp');
    expect(transportMock.sentMessages[0]).not.toContain('10.240.0.11');

    const utf8 = Buffer.from('靶场测试', 'utf8');
    docker.stream.write(utf8.subarray(0, 2));
    docker.stream.write(utf8.subarray(2));
    await new Promise((r) => setImmediate(r));
    expect(
      transportMock
        .parsedMessages()
        .filter((m) => m.type === 'output')
        .map((m) => m.data)
        .join(''),
    ).toBe('靶场测试');

    transportMock.emitClientMessage({ type: 'input', data: 'x'.repeat(200) });
    expect(transportMock.parsedMessages()).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'INPUT_TOO_LARGE' }),
    );
    for (const raw of ['null', '[1]']) transportMock.emitClientMessage(raw);
    expect(transportMock.parsedMessages().filter((m) => m.code === 'INVALID_CONTROL_FRAME')).toHaveLength(2);
    for (const bad of [
      { cols: 9, rows: 24 },
      { cols: 501, rows: 24 },
      { cols: 80, rows: 3 },
      { cols: 80, rows: 201 },
      { cols: 80.5, rows: 24 },
    ])
      transportMock.emitClientMessage({ type: 'resize', ...bad });
    expect(transportMock.parsedMessages().filter((m) => m.code === 'INVALID_RESIZE')).toHaveLength(5);

    const seqs = ['whoami\n', 'ls', '\t', '\r', '\x03', '\x04', '\x7f', '\x1b[A'];
    for (const data of seqs) transportMock.emitClientMessage({ type: 'input', data });
    transportMock.emitClientMessage({ type: 'resize', cols: 100, rows: 30 });
    await new Promise((r) => setImmediate(r));
    transportMock.emitClientMessage({ type: 'resize', cols: 132, rows: 42 });
    transportMock.emitClientMessage({ type: 'ping' });
    await new Promise((r) => setImmediate(r));
    expect(docker.writtenInputs).toEqual(seqs);
    expect(docker.resizes).toEqual([{ execId: 'exec-abc', cols: 132, rows: 42 }]);
    transportMock.emitClientClose();
    expect([docker.isStreamClosed(), service.listActiveSessions().length, closed]).toEqual([
      true,
      0,
      ['client_disconnected'],
    ]);

    // Mid-handshake disconnect FD cleanup + idle timeout
    const race = mkExec({ delayStartMs: 60 });
    const openP = race.service.openTerminalSession({
      token: race.service.issueExecToken(baseIssue).token,
      expectedContext: validCtx,
      transport: race.transportMock.transport,
    });
    await new Promise((r) => setTimeout(r, 20));
    race.transportMock.emitClientClose();
    await expect(openP).rejects.toThrow(/Client disconnected/);
    expect([race.docker.isStreamClosed(), race.service.listActiveSessions().length]).toEqual([true, 0]);

    const idle = mkExec({ idleMs: 100 });
    await idle.service.openTerminalSession({
      token: idle.service.issueExecToken(baseIssue).token,
      expectedContext: validCtx,
      transport: idle.transportMock.transport,
    });
    await new Promise((r) => setTimeout(r, 170));
    expect([idle.docker.isStreamClosed(), idle.transportMock.closeEvents[0]?.code]).toEqual([true, 4008]);
  });

  // ── 4. HostBootstrapTokenService (Redline #4, NAT Allowlist, HKDF, XFF & Atomic DB Exchange) ──
  it('enforces Redline #4 cloud-init checks, NAT CIDR/XFF allowlists, HKDF subkeys, and atomic bootstrap TLS exchange + rate limit', async () => {
    expect(() => new HostBootstrapTokenService({ tokenSecret: 'short' })).toThrow('at least 32 bytes');
    expect(() => new HostBootstrapTokenService({ tokenSecret: BOOT_SECRET, defaultTtlSeconds: 301 })).toThrow(
      'between 1 and 300',
    );

    let now = new Date('2026-12-14T13:00:00.000Z');
    const svc = new HostBootstrapTokenService(
      { tokenSecret: BOOT_SECRET },
      () => now,
      new InMemoryBootstrapTokenStore(),
    );
    const issue = (hostKey: string, ttlSeconds = 180) =>
      svc.issueBootstrapToken({
        poolId: 'pool-a',
        hostKey,
        hostRole: 'warm',
        serverCertPem: SAMPLE_CERT,
        serverKeyPem: SAMPLE_KEY,
        expectedManagementIp: '10.240.0.15',
        ttlSeconds,
      });
    const issued = issue('warm-01');
    expect(Buffer.from(issued.token.split('.')[1], 'base64url').toString('utf8')).not.toContain(
      'PRIVATE KEY',
    );

    for (const [ctx, pat] of [
      [{ poolId: 'pool-a', hostKey: 'warm-01', sourceIp: '' }, /Fail-closed/],
      [{ poolId: 'pool-a', hostKey: 'warm-01', sourceIp: '10.240.0.99' }, /source IP/],
      [{ poolId: 'pool-a', hostKey: 'other', sourceIp: '10.240.0.15' }, /hostKey mismatch/],
    ] as const) {
      expect(() => svc.consumeBootstrapToken(issued.token, ctx)).toThrow(pat);
    }
    const okCtx = { poolId: 'pool-a', hostKey: 'warm-01', sourceIp: '10.240.0.15' };
    expect(svc.consumeBootstrapToken(issued.token, okCtx)).toMatchObject({
      hostKey: 'warm-01',
      serverCertPem: SAMPLE_CERT,
      serverKeyPem: SAMPLE_KEY,
    });
    expect(() => svc.consumeBootstrapToken(issued.token, okCtx)).toThrow(HostBootstrapTokenError);

    const expTok = issue('warm-exp', 60);
    const revTok = issue('warm-rev', 300);
    expect(svc.revokeBootstrapToken(revTok.jti)).toBe(true);
    expect(() =>
      svc.consumeBootstrapToken(revTok.token, {
        poolId: 'pool-a',
        hostKey: 'warm-rev',
        sourceIp: '10.240.0.15',
      }),
    ).toThrow(/already been consumed/);
    now = new Date(now.getTime() + 61_000);
    expect(() =>
      svc.consumeBootstrapToken(expTok.token, {
        poolId: 'pool-a',
        hostKey: 'warm-exp',
        sourceIp: '10.240.0.15',
      }),
    ).toThrow(/expired/);

    // Redline #4: plaintext & base64 private keys rejected in cloud-init
    expect(() => assertNoPrivateKeyInCloudInit('#cloud-config\nwrite_files: []\n')).not.toThrow();
    expect(() => assertNoPrivateKeyInCloudInit(`#cloud-config\ncontent: |\n${SAMPLE_KEY}\n`)).toThrow(
      /Redline #4/,
    );
    expect(() =>
      assertNoPrivateKeyInCloudInit(
        `#cloud-config\n  encoding: b64\n  content: ${Buffer.from(SAMPLE_KEY, 'utf8').toString('base64')}\n`,
      ),
    ).toThrow(/base64-encoded private key/);

    // NAT CIDR allowlist, HKDF subkeys & trusted XFF proxy rules
    const prevNat = process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS;
    const natSvc = new HostBootstrapTokenService(
      { tokenSecret: BOOT_SECRET },
      () => new Date('2026-12-14T13:00:00.000Z'),
    );
    const issueNat = (h: string) =>
      natSvc.issueBootstrapToken({
        poolId: 'pool-a',
        hostKey: h,
        hostRole: 'warm',
        serverCertPem: SAMPLE_CERT,
        serverKeyPem: SAMPLE_KEY,
        expectedManagementIp: '10.240.0.15',
      });
    try {
      process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS = '115.196.131.0/24, 198.51.100.7/32';
      expect(
        natSvc.consumeBootstrapToken(issueNat('w-c').token, {
          poolId: 'pool-a',
          hostKey: 'w-c',
          sourceIp: '::ffff:115.196.131.21',
        }).hostKey,
      ).toBe('w-c');
      expect(() =>
        natSvc.consumeBootstrapToken(issueNat('w-o').token, {
          poolId: 'pool-a',
          hostKey: 'w-o',
          sourceIp: '115.196.132.21',
        }),
      ).toThrow(/source IP/);
      process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS = '0.0.0.0/0, 115.0.0.0/0, ::/0, 115.196.131.0/33';
      expect(() =>
        natSvc.consumeBootstrapToken(issueNat('w-w').token, {
          poolId: 'pool-a',
          hostKey: 'w-w',
          sourceIp: '115.196.131.21',
        }),
      ).toThrow(/source IP/);
    } finally {
      if (prevNat === undefined) delete process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS;
      else process.env.OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS = prevNat;
    }

    const keys = (['host_bootstrap', 'container_exec', 'container_proxy_cookie'] as const).map((p) =>
      deriveContainerRuntimeSubkey(p, {
        env: {
          NODE_ENV: 'development',
          PLATFORM_IMAGE_SECRET_KEY: 'a-very-strong-root-secret-material-32-bytes',
        },
      }),
    );
    expect(new Set(keys).size === 3 && keys[0].length === 64).toBe(true);
    expect(() =>
      deriveContainerRuntimeSubkey('host_bootstrap', {
        env: { NODE_ENV: 'production', PLATFORM_IMAGE_SECRET_KEY: 'change-this-before-production' },
      }),
    ).toThrow(/Missing strong secret material/);

    const untrustedReq = { socket: { remoteAddress: '::ffff:198.51.100.77' } } as any;
    const caddyReq = { socket: { remoteAddress: '::ffff:172.18.0.10' } } as any;
    expect(resolveTrustedBootstrapSourceIp(untrustedReq, '10.99.0.5', '172.18.0.0/16, 127.0.0.1, ::1')).toBe(
      '198.51.100.77',
    );
    expect(
      resolveTrustedBootstrapSourceIp(caddyReq, '1.2.3.4, 115.196.131.21, 172.18.0.9', '172.18.0.0/16'),
    ).toBe('115.196.131.21');
    for (const bad of ['0.0.0.0/0', '172.18.0.0/0', '::/0', '172.18.0.0/33', '172.18.0.0/abc'])
      expect(resolveTrustedBootstrapSourceIp(caddyReq, '10.99.0.5', bad)).toBe('172.18.0.10');

    // Atomic async DB store + rate limit (P0-3)
    const pending = new Map<string, { bundle: any; consumed: boolean }>();
    const asyncSvc = new HostBootstrapTokenService(
      { tokenSecret: 'b'.repeat(40) },
      () => new Date(),
      undefined,
      {
        putPendingAsync: jest.fn(async (k: string, bundle: any) => {
          pending.set(k, { bundle, consumed: false });
        }),
        takePendingOnceAsync: jest.fn(async (k: string) => {
          const r = pending.get(k);
          if (!r) return { status: 'missing' as const };
          if (r.consumed) return { status: 'replayed' as const };
          r.consumed = true;
          return { status: 'consumed' as const, bundle: r.bundle };
        }),
        revokeAsync: jest.fn(async () => true),
        pruneExpiredAsync: jest.fn(async () => 0),
      },
    );
    const aTok = await asyncSvc.issueBootstrapTokenAsync({
      poolId: 'pool-1',
      hostKey: 'host-1',
      hostRole: 'warm',
      expectedManagementIp: '10.99.0.5',
      serverCertPem: SAMPLE_CERT,
      serverKeyPem: SAMPLE_KEY,
    });
    const ctrl = new ContainerHostBootstrapController(asyncSvc);
    await expect(
      ctrl.exchangeBootstrapTls(
        { token: aTok.token, poolId: 'pool-1', hostKey: 'host-1' },
        { socket: { remoteAddress: '203.0.113.9' } } as any,
        '10.99.0.5',
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(
      (
        await ctrl.exchangeBootstrapTls(
          { token: aTok.token, poolId: 'pool-1', hostKey: 'host-1' },
          { socket: { remoteAddress: '10.99.0.5' } } as any,
          undefined,
        )
      ).serverCertPem,
    ).toContain('BEGIN CERTIFICATE');
    await expect(
      ctrl.exchangeBootstrapTls(
        { token: aTok.token, poolId: 'pool-1', hostKey: 'host-1' },
        { socket: { remoteAddress: '10.99.0.5' } } as any,
        undefined,
      ),
    ).rejects.toThrow(UnauthorizedException);
    for (let i = 0; i < 10; i += 1)
      await ctrl
        .exchangeBootstrapTls(
          { token: 'bad', poolId: 'pool-1', hostKey: 'host-1' },
          { socket: { remoteAddress: '198.51.100.88' } } as any,
          undefined,
        )
        .catch(() => undefined);
    await expect(
      ctrl.exchangeBootstrapTls(
        { token: 'bad', poolId: 'pool-1', hostKey: 'host-1' },
        { socket: { remoteAddress: '198.51.100.88' } } as any,
        undefined,
      ),
    ).rejects.toThrow(HttpException);
  });
});

describe('DockerMtlsClient', () => {
  let pki: Record<string, string>;
  let server: https.Server;
  let endpoint: string;
  let lastBody: Record<string, unknown> | null = null;
  let lastHeaders: IncomingMessage['headers'] = {};
  let lastResizeQuery = '';
  let delayNextPingMs = 0;

  const mkClient = (ov: Record<string, unknown> = {}) =>
    new DockerMtlsClient({
      endpoint,
      caCertPem: pki.caCertPem,
      clientCertPem: pki.clientCertPem,
      clientKeyPem: pki.clientKeyPem,
      ...ov,
    } as any);

  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-mtls-spec-'));
    const ssl = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    const rd = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
    fs.writeFileSync(
      path.join(dir, 'server-ext.cnf'),
      'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
    );
    fs.writeFileSync(path.join(dir, 'client-ext.cnf'), 'extendedKeyUsage=clientAuth\n');
    for (const [ca, cn, sKey, sOut, ext] of [
      ['', '/CN=TestDockerCA', 'ca.key', 'ca.crt', ''],
      ['', '/CN=RogueCA', 'rogue-ca.key', 'rogue-ca.crt', ''],
    ] as const) {
      void ca;
      void ext;
      ssl([
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        sKey,
        '-out',
        sOut,
        '-days',
        '2',
        '-subj',
        cn,
      ]);
    }
    for (const [caCrt, caKey, subj, keyF, csrF, crtF, ext] of [
      ['ca.crt', 'ca.key', '/CN=localhost', 'server.key', 'server.csr', 'server.crt', 'server-ext.cnf'],
      ['ca.crt', 'ca.key', '/CN=platform-api', 'client.key', 'client.csr', 'client.crt', 'client-ext.cnf'],
      [
        'rogue-ca.crt',
        'rogue-ca.key',
        '/CN=rogue-client',
        'rogue-client.key',
        'rogue-client.csr',
        'rogue-client.crt',
        'client-ext.cnf',
      ],
    ] as const) {
      ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyF, '-out', csrF, '-subj', subj]);
      ssl([
        'x509',
        '-req',
        '-in',
        csrF,
        '-CA',
        caCrt,
        '-CAkey',
        caKey,
        '-CAcreateserial',
        '-out',
        crtF,
        '-days',
        '2',
        '-extfile',
        ext,
      ]);
    }
    pki = {
      dir,
      caCertPem: rd('ca.crt'),
      serverCertPem: rd('server.crt'),
      serverKeyPem: rd('server.key'),
      clientCertPem: rd('client.crt'),
      clientKeyPem: rd('client.key'),
      rogueCaCertPem: rd('rogue-ca.crt'),
      rogueClientCertPem: rd('rogue-client.crt'),
      rogueClientKeyPem: rd('rogue-client.key'),
    };
    const json = (res: ServerResponse, status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
      res.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    };
    server = https.createServer(
      {
        key: pki.serverKeyPem,
        cert: pki.serverCertPem,
        ca: pki.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        lastHeaders = req.headers;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          lastBody = raw ? JSON.parse(raw) : null;
          const u = new URL(req.url ?? '/', 'https://localhost'),
            key = `${req.method} ${u.pathname}`;
          if (u.pathname === '/_ping') {
            const send = () => {
              res.writeHead(200, { 'Content-Type': 'text/plain' });
              res.end('OK');
            };
            if (delayNextPingMs > 0) {
              const ms = delayNextPingMs;
              delayNextPingMs = 0;
              setTimeout(send, ms).unref();
              return;
            }
            return send();
          }
          if (key === 'POST /v1.45/images/create')
            return json(
              res,
              200,
              `${JSON.stringify({ status: 'Pulling from library/nginx' })}\n${JSON.stringify({ status: 'Status: Downloaded newer image' })}\n`,
            );
          if (key === 'POST /v1.45/containers/create') return json(res, 201, { Id: 'ctr-001', Warnings: [] });
          if (
            [
              'POST /v1.45/containers/ctr-001/start',
              'POST /v1.45/containers/ctr-001/restart',
              'DELETE /v1.45/containers/ctr-001',
              'DELETE /v1.45/networks/net-001',
            ].includes(key)
          )
            return json(res, 204);
          if (key === 'POST /v1.45/containers/ctr-001/stop') return json(res, 304);
          if (key === 'GET /v1.45/containers/ctr-001/json')
            return json(res, 200, {
              Id: 'ctr-001',
              Name: '/web-01',
              State: { Running: true, Status: 'running' },
            });
          if (key === 'GET /v1.45/containers/json')
            return json(res, 200, [
              {
                Id: 'ctr-001',
                Names: ['/web-01'],
                Image: 'nginx:1.27',
                State: 'running',
                Status: 'Up 1m',
                Labels: {},
              },
            ]);
          if (key === 'POST /v1.45/commit') return json(res, 201, { Id: 'sha256:commit-abc123' });
          if (req.method === 'POST' && u.pathname.endsWith('/push'))
            return json(
              res,
              200,
              `${JSON.stringify({ status: 'Pushing' })}\n${JSON.stringify({ aux: { Digest: 'sha256:deadbeef' } })}\n`,
            );
          if (key === 'POST /v1.45/networks/create') return json(res, 201, { Id: 'net-001', Warning: '' });
          if (key === 'GET /v1.45/networks/net-001')
            return json(res, 200, { Id: 'net-001', Name: 'cr-ipvlan-net', Driver: 'ipvlan' });
          if (key === 'POST /v1.45/containers/ctr-001/exec') return json(res, 201, { Id: 'exec-001' });
          if (key === 'POST /v1.45/exec/exec-001/resize') {
            lastResizeQuery = u.search;
            return json(res, 200);
          }
          if (key === 'GET /v1.45/exec/exec-001/json')
            return json(res, 200, { ID: 'exec-001', Running: false, ExitCode: 0 });
          if (u.pathname === '/v1.45/containers/secret-leak-err/json')
            return json(res, 500, {
              message:
                'failed with DB_PASSWORD=supersecret and -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
            });
          return json(res, 404, { message: `Not found: ${u.pathname}` });
        });
      },
    );
    server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      if (req.url !== '/v1.45/exec/exec-001/start') {
        socket.destroy();
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nwelcome# ',
      );
      socket.on('data', (c: Buffer) => {
        const t = c.toString('utf8');
        if (t.includes('exit')) {
          socket.write('bye\n');
          socket.end();
        } else socket.write(`echo:${t}`);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    endpoint = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(pki.dir, { recursive: true, force: true });
  });

  it('enforces mTLS, CRUD, Redline #5/#10 hardening, exec 101 stream, demux, secret redaction & X-Registry-Auth origin lock', async () => {
    expect(() => mkClient({ endpoint: 'http://127.0.0.1:2376' })).toThrow('https://');
    expect(() => mkClient({ endpoint: 'https://127.0.0.1:2375' })).toThrow('2375');
    const ok = mkClient(),
      badCa = mkClient({ caCertPem: pki.rogueCaCertPem }),
      badCert = mkClient({ clientCertPem: pki.rogueClientCertPem, clientKeyPem: pki.rogueClientKeyPem });
    try {
      await expect(ok.ping()).resolves.toBe(true);
      await expect(badCa.ping()).rejects.toThrow(DockerMtlsError);
      await expect(badCert.ping()).rejects.toThrow(DockerMtlsError);
      expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).not.toBe('0');

      expect((await ok.pullImage('nginx:1.27')).statusLines).toContain('Status: Downloaded newer image');
      expect(
        (
          await ok.createIpvlanNetwork({
            name: 'cr-ipvlan-test-dmz',
            parentInterface: 'ens4',
            subnetCidr: '192.168.10.0/24',
            gatewayIp: '192.168.10.1',
            ipvlanFlag: 'private',
            mtu: 1450,
            internal: false,
          })
        ).id,
      ).toBe('net-001');
      expect(lastBody).toMatchObject({
        Driver: 'ipvlan',
        Options: {
          parent: 'ens4',
          ipvlan_mode: 'l2',
          ipvlan_flag: 'private',
          'com.docker.network.driver.mtu': '1450',
        },
      });
      await ok.createIsolatedBridgeNetwork({ name: 'cr-single-user1', internal: true });
      expect(lastBody).toMatchObject({
        Driver: 'bridge',
        Internal: true,
        Options: { 'com.docker.network.bridge.enable_icc': 'false', 'com.docker.network.driver.mtu': '1450' },
      });

      const baseOpts = {
        name: 'cr-web-01',
        image: 'nginx:1.27',
        instanceId: 'rng-100',
        nodeKey: 'web-01',
        ownerId: 'user-1',
        networkName: 'cr-ipvlan-test-dmz',
      };
      expect(
        (
          await ok.createContainer({
            ...baseOpts,
            fixedIp: '192.168.10.20',
            cpuLimit: 1.5,
            memoryLimitMb: 1024,
            pidLimit: 128,
          })
        ).id,
      ).toBe('ctr-001');
      expect(lastBody).toMatchObject({
        Labels: { 'cyber-range.managed': 'true', 'cyber-range.instance-id': 'rng-100' },
        HostConfig: {
          Memory: 1024 ** 3,
          NanoCpus: 1_500_000_000,
          PidsLimit: 128,
          Privileged: false,
          StorageOpt: { size: '20G' },
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
        },
      });

      await ok.createContainer({
        ...baseOpts,
        name: 'cr-shared',
        hostPlacement: 'shared_single',
        networkName: 'cr-single-user1',
        ports: [{ containerPort: 22, hostIp: '0.0.0.0', hostPort: 2222 }],
        platformAllocatedPorts: [{ containerPort: 80, hostIp: '10.240.0.11', hostPort: 30005 }],
        capabilitiesAdd: ['NET_BIND_SERVICE'],
      });
      expect(lastBody).toMatchObject({
        HostConfig: {
          StorageOpt: { size: '10G' },
          CapAdd: ['NET_BIND_SERVICE'],
          PortBindings: { '80/tcp': [{ HostIp: '10.240.0.11', HostPort: '30005' }] },
        },
      });
      expect((lastBody?.HostConfig as any)?.PortBindings).not.toHaveProperty('22/tcp');
      await ok.createContainer({
        ...baseOpts,
        name: 'cr-q32',
        hostPlacement: 'shared_single',
        networkName: 'cr-single-user1',
        storageQuotaGb: 32,
      });
      expect(lastBody).toMatchObject({ HostConfig: { StorageOpt: { size: '32G' } } });

      await expect(
        ok.createExec('ctr-001', { hostPlacement: 'shared_single', privileged: true }),
      ).rejects.toThrow(/P1-2/);
      for (const cap of ['BPF', 'SYS_ADMIN'])
        await expect(ok.createContainer({ ...baseOpts, capabilitiesAdd: [cap] })).rejects.toThrow(cap);
      for (const bad of [
        { privileged: true },
        { hostNetwork: true },
        { hostPid: true },
        { hostIpc: true },
        { bindMounts: [{ source: '/etc', target: '/host-etc' }] },
        { devices: [{ hostPath: '/dev/kvm', containerPath: '/dev/kvm' }] },
        { capabilitiesAdd: ['NET_RAW'] },
      ]) {
        await expect(
          ok.createContainer({
            ...baseOpts,
            hostPlacement: 'shared_single',
            networkName: 'cr-single-user1',
            ...bad,
          }),
        ).rejects.toThrow(/Redline #5/);
      }

      await ok.startContainer('ctr-001');
      await ok.stopContainer('ctr-001', 5);
      await ok.restartContainer('ctr-001', 5);
      expect((await ok.inspectContainer('ctr-001')).State?.Running).toBe(true);
      expect(
        await ok.listContainers({ labelFilters: { 'cyber-range.instance-id': 'rng-100' } }),
      ).toHaveLength(1);
      expect(
        await ok.commitContainer({
          containerId: 'ctr-001',
          repo: 'registry.internal:5000/snapshots/web',
          tag: 'v1',
        }),
      ).toEqual({ id: 'sha256:commit-abc123', imageRef: 'registry.internal:5000/snapshots/web:v1' });
      expect(
        (
          await ok.pushImage({
            repo: 'registry.internal:5000/snapshots/web',
            tag: 'v1',
            registryAuth: {
              username: 'range-bot',
              password: 'secret',
              serveraddress: 'registry.internal:5000',
            },
          })
        ).digest,
      ).toBe('sha256:deadbeef');
      expect(lastHeaders['x-registry-auth']).toBeTruthy();

      const exec = await ok.createExec('ctr-001', { cmd: ['/bin/sh'], tty: true });
      const handle = await ok.startExecStream(exec.id, { tty: true });
      const recv: string[] = [];
      await new Promise<void>((resolve, reject) => {
        handle.stream.on('data', (c: Buffer) => {
          const t = c.toString('utf8');
          recv.push(t);
          if (t.includes('welcome# ')) handle.write('id\n');
          else if (t.includes('echo:id\n')) handle.write('exit\n');
        });
        handle.stream.on('end', resolve);
        handle.stream.on('error', reject);
      });
      expect(recv.join('')).toMatch(/welcome# .*echo:id\n.*bye\n/s);
      handle.close();
      await ok.resizeExec(exec.id, 120, 40);
      expect([lastResizeQuery, (await ok.inspectExec(exec.id)).ExitCode]).toEqual(['?w=120&h=40', 0]);

      const pld = Buffer.from('hello-stderr', 'utf8'),
        hdr = Buffer.alloc(8);
      hdr[0] = 2;
      hdr.writeUInt32BE(pld.length, 4);
      const { frames, remainder } = demuxDockerStreamChunk(Buffer.concat([hdr, pld, Buffer.from([1, 0])]));
      expect([frames.map((f) => f.toString('utf8')), remainder.length]).toEqual([['hello-stderr'], 2]);
      expect(() => demuxDockerStreamChunk(Buffer.from([9, 1, 2, 3, 0, 0, 0, 4, 65, 66, 67, 68]))).toThrow(
        /Invalid Docker multiplexed stream frame header/,
      );
      const huge = Buffer.alloc(8);
      huge[0] = 1;
      huge.writeUInt32BE(1024, 4);
      expect(() => demuxDockerStreamChunk(huge, 512)).toThrow(/exceeds maximum/);
      await ok.removeContainer('ctr-001', { force: true });
      expect((await ok.inspectNetwork('net-001')).Driver).toBe('ipvlan');
      await ok.removeNetwork('net-001');
    } finally {
      ok.close();
      badCa.close();
      badCert.close();
    }

    const tClient = mkClient({ timeoutMs: 120, maxIdempotentRetries: 0 });
    try {
      delayNextPingMs = 350;
      await expect(tClient.ping()).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      const err = await tClient.inspectContainer('secret-leak-err').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DockerMtlsError);
      expect((err as Error).message).not.toMatch(/supersecret|BEGIN PRIVATE KEY/);
      expect((err as Error).message).toContain('[REDACTED]');
      expect((err as Error).message).toContain('[REDACTED_PEM]');
      expect(sanitizeDockerErrorMessage('API_KEY=abc123')).toBe('API_KEY=[REDACTED]');
    } finally {
      tClient.close();
    }

    expect([
      normalizeRegistryHostForMatch('https://Harbor.Example.COM:443'),
      normalizeRegistryHostForMatch('harbor.example.com:443'),
      normalizeRegistryHostForMatch('harbor.example.com:80'),
    ]).toEqual(['harbor.example.com', 'harbor.example.com', 'harbor.example.com:80']);
    const maint = mkClient({
      endpoint: 'https://10.90.0.10:2376',
      privateRegistryPullHost: '10.37.129.10:5000',
    });
    const reqs: Array<{ path: string; body?: any; headers?: Record<string, string> }> = [];
    jest.spyOn(maint as any, 'requestRaw').mockImplementation(async (m: any, p: any, o: any) => {
      reqs.push({ path: p, body: o?.body, headers: o?.headers });
      if (m === 'POST' && String(p).startsWith('/containers/create'))
        return { statusCode: 201, body: JSON.stringify({ Id: 'maint-1' }), headers: {} };
      if (m === 'POST' && String(p).includes('/wait'))
        return { statusCode: 200, body: JSON.stringify({ StatusCode: 0 }), headers: {} };
      return { statusCode: 200, body: '{"status":"ok"}', headers: {} };
    });
    const prevReg = process.env.OPENSTACK_REGISTRY_URL;
    process.env.OPENSTACK_REGISTRY_URL = 'http://registry.internal:5000';
    try {
      expect(
        (
          await maint.runHostMaintenanceCommand({
            image: 'registry.internal:5000/cyber-range/alpine:3.20',
            command: ['echo ok'],
          })
        ).exitCode,
      ).toBe(0);
      expect(reqs[0]!.path).toBe(
        `/images/${encodeURIComponent('10.37.129.10:5000/cyber-range/alpine:3.20')}/json`,
      );
      const auth = { username: 'robot', password: 'secret', serveraddress: '10.37.129.10:5000' };
      reqs.length = 0;
      await maint.pullImage('evil.attacker.tld/exfil:latest', auth);
      await maint.pullImage('10.37.129.10:5000/cyber-range/dvwa:v1', auth);
      expect([reqs[0]?.headers?.['X-Registry-Auth'], Boolean(reqs[1]?.headers?.['X-Registry-Auth'])]).toEqual(
        [undefined, true],
      );

      const portClient = mkClient({
        endpoint: 'https://127.0.0.1:2376',
        privateRegistryPullHost: 'harbor.example.com:443',
      });
      const portHdrs: Array<Record<string, string>> = [];
      jest
        .spyOn(portClient as any, 'requestRaw')
        .mockImplementation(async (_m: unknown, _p: unknown, o: any) => {
          portHdrs.push(o?.headers ?? {});
          return { statusCode: 200, headers: {}, body: '' };
        });
      const pAuth = { serveraddress: 'harbor.example.com:443', username: 'robot', password: 'secret' };
      await portClient.pullImage('harbor.example.com/lab/app:v1', pAuth);
      await portClient.pullImage('harbor.example.com:80/lab/app:v1', pAuth);
      expect([Boolean(portHdrs[0]?.['X-Registry-Auth']), portHdrs[1]?.['X-Registry-Auth']]).toEqual([
        true,
        undefined,
      ]);
      portClient.close();
    } finally {
      if (prevReg === undefined) delete process.env.OPENSTACK_REGISTRY_URL;
      else process.env.OPENSTACK_REGISTRY_URL = prevReg;
      maint.close();
    }
  });
});

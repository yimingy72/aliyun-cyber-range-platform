import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import {
  normalizePlatformIngressHost,
  sanitizeOpenStackProviderConfig,
  type OpenStackProviderConfig,
} from '../src/admin/openstack-types';
import {
  PlatformPortMappingService,
  sanitizeExtraMappedPorts,
} from '../src/admin/platform-port-mapping.service';
import {
  isAllowedForwardTarget,
  validateForwardTarget,
} from '../src/gateway/port-mapping-target-guard';

type MappingRow = {
  id: string;
  cloudWorkspaceId: string;
  resourceType: string;
  resourceId: string;
  nodeKey: string | null;
  label: string;
  protocol: string;
  publicHost: string;
  publicPort: number;
  targetIp: string;
  targetPort: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  releasedAt: Date | null;
};

function createMemoryPortMappingPrisma(options?: {
  workspaceProvider?: 'openstack' | 'alibaba_cloud';
  providerConfig?: OpenStackProviderConfig | null;
  instances?: Array<{
    id: string;
    cloudWorkspaceId: string;
    cloudProvider: string;
    instanceMode?: string;
    status: string;
    ownerUserId: string | null;
    createdBy: string | null;
    accessEntry?: Record<string, unknown> | null;
    resourceSummary?: Record<string, unknown> | null;
    singleInstanceConfig?: Record<string, unknown> | null;
    runtimeCredentials?: Record<string, unknown> | null;
  }>;
  injectRaceOnPorts?: Set<number>;
}) {
  const rows: MappingRow[] = [];
  let seq = 1;
  const workspaceProvider = options?.workspaceProvider ?? 'openstack';
  const providerConfig =
    options?.providerConfig === undefined
      ? {
          authUrl: 'http://192.168.100.10:5000/v3',
          authType: 'application_credential' as const,
          targetAccessMode: 'platform_port_mapping' as const,
          platformIngressHost: '39.107.114.93',
        }
      : options.providerConfig;

  const matchesWhere = (row: MappingRow, where: Record<string, any> = {}): boolean => {
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      const val = (row as Record<string, any>)[key];
      if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
        if ('in' in cond && !cond.in.includes(val)) return false;
        if ('not' in cond && val === cond.not) return false;
        if ('gte' in cond && !(val >= cond.gte)) return false;
        if ('lte' in cond && !(val <= cond.lte)) return false;
      } else if (val !== cond) {
        return false;
      }
    }
    return true;
  };

  const prisma: any = {
    rows,
    cloudWorkspace: {
      findUnique: jest.fn(async ({ where }: any) => ({
        id: where.id,
        provider: workspaceProvider,
        activeCloudAccountContextId: 'ctx-1',
      })),
    },
    cloudAccountContext: {
      findUnique: jest.fn(async () => ({ providerConfig })),
      findFirst: jest.fn(async () => ({ providerConfig })),
    },
    rangeInstance: {
      findFirst: jest.fn(async ({ where }: any) =>
        (options?.instances ?? []).find(
          (i) => i.id === where.id && (!where.cloudWorkspaceId || i.cloudWorkspaceId === where.cloudWorkspaceId),
        ) ?? null,
      ),
    },
    containerHostLease: {
      findFirst: jest.fn(async () => null),
    },
    platformPortMapping: {
      findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matchesWhere(r, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matchesWhere(r, where))),
      create: jest.fn(async ({ data }: any) => {
        if (options?.injectRaceOnPorts?.has(data.publicPort)) {
          options.injectRaceOnPorts.delete(data.publicPort);
          const err: any = new Error('Unique constraint failed on the fields: (`publicPort`)');
          err.code = 'P2002';
          throw err;
        }
        const collision = rows.find((r) => r.status === 'active' && r.publicPort === data.publicPort);
        if (collision) {
          const err: any = new Error('Unique constraint failed on the fields: (`publicPort`)');
          err.code = 'P2002';
          throw err;
        }
        const now = new Date();
        const created: MappingRow = {
          id: `pm-${seq++}`,
          cloudWorkspaceId: data.cloudWorkspaceId,
          resourceType: data.resourceType,
          resourceId: data.resourceId,
          nodeKey: data.nodeKey ?? null,
          label: data.label,
          protocol: data.protocol ?? 'tcp',
          publicHost: data.publicHost,
          publicPort: data.publicPort,
          targetIp: data.targetIp,
          targetPort: data.targetPort,
          status: data.status ?? 'active',
          createdAt: now,
          updatedAt: now,
          releasedAt: null,
        };
        rows.push(created);
        return created;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) throw new Error('Not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of rows) {
          if (matchesWhere(row, where)) {
            Object.assign(row, data, { updatedAt: new Date() });
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
  return prisma;
}

describe('PlatformPortMappingService & OpenStackProviderConfig port mapping extensions', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32000';
    process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32005';
    delete process.env.OPENSTACK_PORT_MAPPING_PUBLIC_HOST;
    delete process.env.OPENSTACK_PORT_MAPPING_GATEWAY_REFRESH_URL;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  describe('OpenStackProviderConfig validation', () => {
    it('accepts targetAccessMode and valid platformIngressHost, and rejects invalid host formats', () => {
      const cfg = sanitizeOpenStackProviderConfig({
        authUrl: 'http://192.168.100.10:5000/v3',
        authType: 'application_credential',
        targetAccessMode: 'platform_port_mapping',
        platformIngressHost: 'Range.School.Edu',
      });
      expect(cfg.targetAccessMode).toBe('platform_port_mapping');
      expect(cfg.platformIngressHost).toBe('range.school.edu');

      expect(normalizePlatformIngressHost('39.107.114.93')).toBe('39.107.114.93');
      expect(normalizePlatformIngressHost('localhost')).toBe('localhost');

      for (const bad of [
        'http://39.107.114.93',
        '39.107.114.93:32000',
        'range.school.edu/path',
        'range.school.edu\nfoo',
        'range school.edu',
      ]) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            authUrl: 'http://192.168.100.10:5000/v3',
            authType: 'application_credential',
            platformIngressHost: bad,
          }),
        ).toThrow();
      }
    });
  });

  describe('Port pool allocation, idempotency, concurrent P2002 retry, exhaustion & release', () => {
    it('allocates ports sequentially, reuses idempotently, retries on P2002 race, and throws ConflictException when exhausted', async () => {
      process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32000';
      process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32002'; // 3 ports total: 32000, 32001, 32002

      // Inject a concurrent P2002 conflict on port 32000
      const prisma = createMemoryPortMappingPrisma({ injectRaceOnPorts: new Set([32000]) });
      const service = new PlatformPortMappingService(prisma);

      const first = await service.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-1',
        nodeKey: 'single-ecs-1',
        label: 'SSH',
        targetIp: '10.37.129.11',
        targetPort: 22,
      });
      // Retried past P2002 on 32000 -> landed on 32001
      expect(first.publicPort).toBe(32001);
      expect(first.accessAddress).toBe('39.107.114.93:32001');

      // Idempotent repeat returns exact same mapping without consuming a new port
      const repeat = await service.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-1',
        nodeKey: 'single-ecs-1',
        label: 'SSH',
        targetIp: '10.37.129.11',
        targetPort: 22,
      });
      expect(repeat.id).toBe(first.id);
      expect(repeat.publicPort).toBe(32001);

      // Fill remaining 2 ports (32000 and 32002)
      const second = await service.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-2',
        nodeKey: 'single-ecs-1',
        label: 'SSH',
        targetIp: '10.37.129.12',
        targetPort: 22,
      });
      const third = await service.allocateMapping({
        cloudWorkspaceId: 'ws-2',
        resourceType: 'single_container',
        resourceId: 'lease-1',
        label: 'TCP :80',
        targetIp: '10.37.129.13',
        targetPort: 25001,
      });
      expect(new Set([first.publicPort, second.publicPort, third.publicPort])).toEqual(
        new Set([32000, 32001, 32002]),
      );

      // Pool exhausted -> clear Chinese ConflictException
      await expect(
        service.allocateMapping({
          cloudWorkspaceId: 'ws-1',
          resourceType: 'single_vm',
          resourceId: 'vm-3',
          label: 'SSH',
          targetIp: '10.37.129.14',
          targetPort: 22,
        }),
      ).rejects.toThrow(ConflictException);

      // Releasing vm-1 frees port 32001 for reuse
      const released = await service.releaseMappingsForResource('ws-1', 'single_vm', 'vm-1');
      expect(released.releasedCount).toBe(1);

      const reused = await service.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-3',
        label: 'SSH',
        targetIp: '10.37.129.14',
        targetPort: 22,
      });
      expect(reused.publicPort).toBe(32001);
    });
  });

  describe('Strict SSRF, forbidden range, port 2376, and control-plane protection', () => {
    it('blocks loopback, 0/8, metadata 169.254/16, multicast/broadcast, IPv6 mapped, port 2376, control-plane & internal DB IPs', async () => {
      process.env.DATABASE_URL = 'postgresql://user:pass@10.99.0.5:5432/cyber_range';

      const blockedCases: Array<[string, number]> = [
        ['127.0.0.1', 22],
        ['127.0.1.1', 80],
        ['0.0.0.0', 22],
        ['0.1.2.3', 80],
        ['169.254.169.254', 80],
        ['224.0.0.1', 80],
        ['239.255.255.250', 80],
        ['255.255.255.255', 80],
        ['::1', 22],
        ['::ffff:127.0.0.1', 22],
        ['postgres', 5432],
        ['10.37.129.20', 2376],
        ['10.37.129.20', 2375],
        ['10.37.129.20', 0],
        ['10.37.129.20', 65536],
        ['192.168.100.10', 5000], // Keystone control plane port
        ['192.168.100.10', 8774], // Nova control plane port
        ['192.168.100.10', 9696], // Neutron control plane port
        ['10.99.0.5', 5432], // Platform internal DB IP
      ];

      const prisma = createMemoryPortMappingPrisma();
      const service = new PlatformPortMappingService(prisma);

      for (const [ip, port] of blockedCases) {
        await expect(
          service.allocateMapping({
            cloudWorkspaceId: 'ws-1',
            resourceType: 'single_vm',
            resourceId: 'vm-sec',
            label: 'Bad',
            targetIp: ip,
            targetPort: port,
          }),
        ).rejects.toThrow(BadRequestException);
      }

      // Allowed unicast OpenStack floating IP & normal port
      expect(isAllowedForwardTarget('10.37.129.50', 22)).toBe(true);
      expect(isAllowedForwardTarget('10.37.129.50', 3389)).toBe(true);
      expect(validateForwardTarget('10.37.129.50', 2376).ok).toBe(false);
      expect(() => sanitizeExtraMappedPorts([80, 2376])).toThrow(BadRequestException);
      expect(() => sanitizeExtraMappedPorts([80, 81, 82, 83, 84, 85])).toThrow(BadRequestException);
    });
  });

  describe('Lifecycle helpers, custom VM port limit (max 5), and ownership 403', () => {
    it('auto-maps Linux SSH / Windows RDP + extraMappedPorts, enforces max 5 custom ports and rejects foreign user with 403', async () => {
      process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32000';
      process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32050';

      const prisma = createMemoryPortMappingPrisma({
        instances: [
          {
            id: 'vm-owner-1',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'single',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-a',
            accessEntry: { hostRole: 'single-ecs-1', publicIp: '10.37.129.40', privateIp: '10.0.1.5' },
            singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu 22.04' },
            runtimeCredentials: { 'single-ecs-1': { username: 'root' } },
          },
        ],
      });
      const service = new PlatformPortMappingService(prisma);

      // Auto-map Linux VM default SSH + 1 extra port
      const linuxMappings = await service.ensureSingleVmMappings({
        cloudWorkspaceId: 'ws-1',
        instanceId: 'vm-owner-1',
        hostKey: 'single-ecs-1',
        targetIp: '10.37.129.40',
        username: 'root',
        extraMappedPorts: [80],
      });
      expect(linuxMappings.map((m) => [m.label, m.targetPort])).toEqual([
        ['SSH', 22],
        ['TCP :80', 80],
      ]);

      // Auto-map Windows VM default RDP
      const winMappings = await service.ensureSingleVmMappings({
        cloudWorkspaceId: 'ws-1',
        instanceId: 'vm-win-1',
        hostKey: 'single-ecs-1',
        targetIp: '10.37.129.41',
        username: 'Administrator',
      });
      expect(winMappings.map((m) => [m.label, m.targetPort])).toEqual([['RDP', 3389]]);

      const ownerActor: any = { id: 'user-a', username: 'alice', role: 'user' };
      const foreignActor: any = { id: 'user-b', username: 'bob', role: 'user' };

      // Foreign user cannot add or delete mappings on user-a's instance (403)
      await expect(
        service.createCustomVmMappingForUser(foreignActor, 'ws-1', {
          resourceId: 'vm-owner-1',
          targetPort: 8080,
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.deleteCustomMappingForUser(foreignActor, 'ws-1', linuxMappings[1]!.id),
      ).rejects.toThrow(ForbiddenException);

      // Owner can add 4 more custom ports (total 5 custom ports: 80, 443, 8080, 8443, 3306)
      for (const port of [443, 8080, 8443, 3306]) {
        const added = await service.createCustomVmMappingForUser(ownerActor, 'ws-1', {
          resourceId: 'vm-owner-1',
          targetPort: port,
        });
        expect(added.targetPort).toBe(port);
      }

      // 6th custom port must fail with 400 BadRequestException
      await expect(
        service.createCustomVmMappingForUser(ownerActor, 'ws-1', {
          resourceId: 'vm-owner-1',
          targetPort: 9000,
        }),
      ).rejects.toThrow(BadRequestException);

      // Port 2376 must be rejected
      await expect(
        service.createCustomVmMappingForUser(ownerActor, 'ws-1', {
          resourceId: 'vm-owner-1',
          targetPort: 2376,
        }),
      ).rejects.toThrow(BadRequestException);

      // Owner can delete one custom port and then add 9000
      const delRes = await service.deleteCustomMappingForUser(ownerActor, 'ws-1', linuxMappings[1]!.id);
      expect(delRes.released).toBe(true);

      const added9000 = await service.createCustomVmMappingForUser(ownerActor, 'ws-1', {
        resourceId: 'vm-owner-1',
        targetPort: 9000,
      });
      expect(added9000.targetPort).toBe(9000);
    });

    it('syncs range DNAT & VM EIP mappings and releases removed DNAT entries on topology update', async () => {
      process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32010';
      process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32050';
      const prisma = createMemoryPortMappingPrisma();
      const service = new PlatformPortMappingService(prisma);

      const initial = await service.syncRangeMappings({
        cloudWorkspaceId: 'ws-1',
        rangeInstanceId: 'range-1',
        accessEntry: {
          dnatEndpoints: [
            { key: 'dnat-web', externalIp: '10.37.129.60', externalPort: 8080, internalPort: 80, protocol: 'tcp' },
            { key: 'dnat-ssh', externalIp: '10.37.129.60', externalPort: 2222, internalPort: 22, protocol: 'tcp' },
          ],
        },
        resourceSummary: {
          hostDetails: {
            bastion: { name: 'Bastion', publicIp: '10.37.129.61' },
          },
        },
        runtimeCredentials: { bastion: { username: 'root' } },
      });
      expect(initial).toHaveLength(3);

      // Topology update removes dnat-ssh and adds dnat-api
      const updated = await service.syncRangeMappings({
        cloudWorkspaceId: 'ws-1',
        rangeInstanceId: 'range-1',
        accessEntry: {
          dnatEndpoints: [
            { key: 'dnat-web', externalIp: '10.37.129.60', externalPort: 8080, internalPort: 80, protocol: 'tcp' },
            { key: 'dnat-api', externalIp: '10.37.129.60', externalPort: 9090, internalPort: 9000, protocol: 'tcp' },
          ],
        },
        resourceSummary: {
          hostDetails: {
            bastion: { name: 'Bastion', publicIp: '10.37.129.61' },
          },
        },
        runtimeCredentials: { bastion: { username: 'root' } },
      });

      const activeGrouped = await service.listActiveMappingsForResources(
        'ws-1',
        ['range_dnat', 'range_vm'],
        ['range-1'],
      );
      const activeList = activeGrouped.get('range-1') ?? [];
      expect(activeList.map((m) => m.targetPort).sort((a, b) => a - b)).toEqual([22, 8080, 9090]);
      // Existing dnat-web kept its original publicPort
      const originalWeb = initial.find((m) => m.targetPort === 8080)!;
      const updatedWeb = updated.find((m) => m.targetPort === 8080)!;
      expect(updatedWeb.publicPort).toBe(originalWeb.publicPort);
    });
  });
});

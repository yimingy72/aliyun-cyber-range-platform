import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import {
  getCurrentCloudWorkspaceScope,
  runInCloudWorkspace,
} from '../src/auth/cloud-workspace-scope';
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
  collectPlatformInternalIps,
  isAllowedForwardTarget,
  parseIpv4Cidr,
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
    teachingAttemptId?: string | null;
    teachingPaperItemId?: string | null;
    accessEntry?: Record<string, unknown> | null;
    resourceSummary?: Record<string, unknown> | null;
    singleInstanceConfig?: Record<string, unknown> | null;
    runtimeCredentials?: Record<string, unknown> | null;
  }>;
  leases?: Array<{
    id: string;
    instanceId: string;
    cloudWorkspaceId: string;
    ownerUserId: string | null;
  }>;
  injectRaceOnPorts?: Set<number>;
  injectOneShotPortRace?: boolean;
  injectTargetRaceOnce?: boolean;
  onQueryScope?: (model: string, op: string, scope: ReturnType<typeof getCurrentCloudWorkspaceScope>) => void;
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

  let targetRacePending = options?.injectTargetRaceOnce === true;
  let oneShotPortRacePending = options?.injectOneShotPortRace === true;

  const prisma: any = {
    rows,
    cloudWorkspace: {
      findUnique: jest.fn(async ({ where }: any) => {
        options?.onQueryScope?.('cloudWorkspace', 'findUnique', getCurrentCloudWorkspaceScope());
        return {
          id: where.id,
          provider: workspaceProvider,
          activeCloudAccountContextId: 'ctx-1',
        };
      }),
    },
    cloudAccountContext: {
      findUnique: jest.fn(async () => ({ providerConfig })),
      findFirst: jest.fn(async () => ({ providerConfig })),
    },
    rangeInstance: {
      findFirst: jest.fn(async ({ where }: any) => {
        options?.onQueryScope?.('rangeInstance', 'findFirst', getCurrentCloudWorkspaceScope());
        return (
          (options?.instances ?? []).find(
            (i) => i.id === where.id && (!where.cloudWorkspaceId || i.cloudWorkspaceId === where.cloudWorkspaceId),
          ) ?? null
        );
      }),
    },
    containerHostLease: {
      findFirst: jest.fn(async ({ where }: any) => {
        options?.onQueryScope?.('containerHostLease', 'findFirst', getCurrentCloudWorkspaceScope());
        return (
          (options?.leases ?? []).find((l) => {
            if (where.cloudWorkspaceId && l.cloudWorkspaceId !== where.cloudWorkspaceId) return false;
            if (Array.isArray(where.OR)) {
              return where.OR.some((cond: any) => (cond.id && l.id === cond.id) || (cond.instanceId && l.instanceId === cond.instanceId));
            }
            return true;
          }) ?? null
        );
      }),
    },
    platformPortMapping: {
      findFirst: jest.fn(async ({ where }: any) => {
        options?.onQueryScope?.('platformPortMapping', 'findFirst', getCurrentCloudWorkspaceScope());
        return rows.find((r) => matchesWhere(r, where)) ?? null;
      }),
      findMany: jest.fn(async ({ where }: any) => {
        options?.onQueryScope?.('platformPortMapping', 'findMany', getCurrentCloudWorkspaceScope());
        return rows.filter((r) => matchesWhere(r, where));
      }),
      create: jest.fn(async ({ data }: any) => {
        options?.onQueryScope?.('platformPortMapping', 'create', getCurrentCloudWorkspaceScope());
        if (targetRacePending) {
          targetRacePending = false;
          // Simulate concurrent insert winning the active_target_key race right before our insert
          const now = new Date();
          rows.push({
            id: `pm-raced-${seq++}`,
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
            status: 'active',
            createdAt: now,
            updatedAt: now,
            releasedAt: null,
          });
          const err: any = new Error('Unique constraint failed on the constraint: `PlatformPortMapping_active_target_key`');
          err.code = 'P2002';
          throw err;
        }
        if (oneShotPortRacePending) {
          oneShotPortRacePending = false;
          const err: any = new Error('Unique constraint failed on the fields: (`publicPort`)');
          err.code = 'P2002';
          throw err;
        }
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
        const targetCollision = rows.find(
          (r) =>
            r.status === 'active' &&
            r.cloudWorkspaceId === data.cloudWorkspaceId &&
            r.resourceType === data.resourceType &&
            r.resourceId === data.resourceId &&
            (r.nodeKey ?? '') === (data.nodeKey ?? '') &&
            r.protocol === (data.protocol ?? 'tcp') &&
            r.targetIp === data.targetIp &&
            r.targetPort === data.targetPort,
        );
        if (targetCollision) {
          const err: any = new Error('Unique constraint failed on the constraint: `PlatformPortMapping_active_target_key`');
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

      // Inject a one-shot P2002 port race on the very first create call so allocateMapping must retry another free port
      const prisma = createMemoryPortMappingPrisma({ injectOneShotPortRace: true });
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
      expect(prisma.platformPortMapping.create).toHaveBeenCalledTimes(2);
      expect([32000, 32001, 32002]).toContain(first.publicPort);
      expect(first.accessAddress).toBe(`39.107.114.93:${first.publicPort}`);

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
      expect(repeat.publicPort).toBe(first.publicPort);

      // Fill remaining 2 ports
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

      // Releasing vm-1 frees first.publicPort for reuse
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
      expect(reused.publicPort).toBe(first.publicPort);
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

  describe('Security audit regressions (P0-2, P0-3, P0-5, P1-1..P1-4, P2-1)', () => {
    it('P0-2: ignores arbitrary client nodeKey on single_vm so 5-port cap cannot be bypassed', async () => {
      process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32000';
      process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32049';
      const prisma = createMemoryPortMappingPrisma({
        instances: [
          {
            id: 'vm-single-cap',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'single',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-a',
            accessEntry: { hostRole: 'single-ecs-1', publicIp: '10.37.129.70' },
            singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu 22.04' },
            runtimeCredentials: { 'single-ecs-1': { username: 'root' } },
          },
        ],
      });
      const service = new PlatformPortMappingService(prisma);
      const actor: any = { id: 'user-a', username: 'alice', role: 'user' };

      const ports = [8001, 8002, 8003, 8004, 8005];
      for (let i = 0; i < ports.length; i += 1) {
        const res = await service.createCustomVmMappingForUser(actor, 'ws-1', {
          resourceType: 'single_vm',
          resourceId: 'vm-single-cap',
          nodeKey: `attacker-fake-node-${i}`,
          targetPort: ports[i]!,
        });
        expect(res.nodeKey).toBe('single-ecs-1');
      }

      // 6th port with yet another forged nodeKey MUST be blocked by the 5-port cap
      await expect(
        service.createCustomVmMappingForUser(actor, 'ws-1', {
          resourceType: 'single_vm',
          resourceId: 'vm-single-cap',
          nodeKey: 'attacker-fake-node-bypass',
          targetPort: 8006,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('P0-3: rejects mismatched resourceType vs instance.instanceMode', async () => {
      const prisma = createMemoryPortMappingPrisma({
        instances: [
          {
            id: 'single-1',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'single',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-a',
            accessEntry: { hostRole: 'single-ecs-1', publicIp: '10.37.129.71' },
            singleInstanceConfig: { hostKey: 'single-ecs-1' },
          },
          {
            id: 'range-1',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'range',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-a',
            accessEntry: { hostRole: 'dmz', publicIp: '10.37.129.72' },
            resourceSummary: { hostDetails: { dmz: { publicIp: '10.37.129.72' } } },
          },
        ],
      });
      const service = new PlatformPortMappingService(prisma);
      const actor: any = { id: 'user-a', username: 'alice', role: 'user' };

      await expect(
        service.createCustomVmMappingForUser(actor, 'ws-1', {
          resourceType: 'range_vm',
          resourceId: 'single-1',
          targetPort: 8080,
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createCustomVmMappingForUser(actor, 'ws-1', {
          resourceType: 'single_vm',
          resourceId: 'range-1',
          targetPort: 8080,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('P1-1: blocks ALL ports on OpenStack control plane IPs, local host IPs, Docker bridge CIDRs, and real repo env vars', () => {
      const envIps = collectPlatformInternalIps({
        KEYCLOAK_ADMIN_BASE_URL: 'http://10.88.1.2:8080',
        OIDC_JWKS_URL: 'http://10.88.1.3:8080/certs',
        OIDC_TOKEN_ENDPOINT: 'http://10.88.1.4:8080/token',
        OIDC_ISSUER: 'http://10.88.1.5:8080/realms/cr',
        PLATFORM_API_BASE_URL: 'http://10.88.1.6:3001',
        OPENSTACK_PRIVATE_REGISTRY_URL: 'https://10.88.1.7:5000',
      });
      expect([...envIps]).toEqual(
        expect.arrayContaining([
          '10.88.1.2',
          '10.88.1.3',
          '10.88.1.4',
          '10.88.1.5',
          '10.88.1.6',
          '10.88.1.7',
        ]),
      );

      const bridgeCidr = parseIpv4Cidr('172.18.0.0/16')!;
      // Control plane SSH (22), Skyline (80/443), RabbitMQ (15672) are ALL blocked
      for (const port of [22, 80, 443, 5000, 15672]) {
        expect(
          validateForwardTarget('192.168.100.10', port, {
            blockedControlPlaneIps: new Set(['192.168.100.10']),
          }).ok,
        ).toBe(false);
      }
      // Local host IP blocks ALL ports including high ports (self-loop) and SSH
      for (const port of [22, 3001, 3099, 32000]) {
        expect(
          validateForwardTarget('10.0.0.5', port, {
            blockedLocalIps: new Set(['10.0.0.5']),
          }).ok,
        ).toBe(false);
      }
      // Docker bridge CIDR blocks sibling containers while allowing remote OpenStack FIPs
      expect(
        validateForwardTarget('172.18.0.9', 5432, { blockedInternalCidrs: [bridgeCidr] }).ok,
      ).toBe(false);
      expect(
        validateForwardTarget('10.37.129.50', 22, { blockedInternalCidrs: [bridgeCidr] }).ok,
      ).toBe(true);
    });

    it('P1-2 & P1-3 & P2-1: keeps user reads/checks inside workspace scope, enforces canAccessAllInstanceOwners, blocks teaching/non-owner/default-port deletes, and auto-detects container leases', async () => {
      const recordedScopes: Array<{ model: string; op: string; isSystem: boolean }> = [];
      const prisma = createMemoryPortMappingPrisma({
        instances: [
          {
            id: 'vm-owned-a',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'single',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-creator-other',
            accessEntry: { hostRole: 'single-ecs-1', publicIp: '10.37.129.80' },
            singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu' },
            runtimeCredentials: { 'single-ecs-1': { username: 'root' } },
          },
          {
            id: 'vm-teaching-1',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'single',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-a',
            teachingAttemptId: 'attempt-1',
            teachingPaperItemId: 'item-1',
            accessEntry: { hostRole: 'single-ecs-1', publicIp: '10.37.129.81' },
            singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu' },
            runtimeCredentials: { 'single-ecs-1': { username: 'root' } },
          },
        ],
        leases: [
          {
            id: 'lease-ctr-1',
            instanceId: 'ctr-inst-1',
            cloudWorkspaceId: 'ws-1',
            ownerUserId: 'user-a',
          },
        ],
        onQueryScope: (model, op, scope) => {
          recordedScopes.push({ model, op, isSystem: Boolean(scope && 'system' in scope) });
        },
      });
      const service = new PlatformPortMappingService(prisma);

      await runInCloudWorkspace(
        { cloudWorkspaceId: 'ws-1', provider: 'openstack', accountUid: 'acc-1' },
        async () => {
          // Seed default SSH, custom 8080, and system container mapping
          const sshMap = await service.allocateMapping({
            cloudWorkspaceId: 'ws-1',
            resourceType: 'single_vm',
            resourceId: 'vm-owned-a',
            nodeKey: 'single-ecs-1',
            label: 'SSH',
            targetIp: '10.37.129.80',
            targetPort: 22,
          });
          const ctrMap = await service.allocateMapping({
            cloudWorkspaceId: 'ws-1',
            resourceType: 'single_container',
            resourceId: 'lease-ctr-1',
            label: 'TCP :80',
            targetIp: '10.37.129.82',
            targetPort: 25010,
          });

          recordedScopes.length = 0;

          // P1-3: rbacMode=enforce + role=admin WITHOUT isPlatformManager is NOT admin
          const fakeAdmin: any = {
            id: 'user-b',
            username: 'bob',
            role: 'admin',
            rbacMode: 'enforce',
            isPlatformManager: false,
          };
          await expect(
            service.createCustomVmMappingForUser(fakeAdmin, 'ws-1', {
              resourceId: 'vm-owned-a',
              targetPort: 8080,
            }),
          ).rejects.toThrow(ForbiddenException);

          // P1-3: createdBy differs from ownerUserId -> ownerUserId is authoritative, createdBy is rejected
          const nonOwnerCreator: any = { id: 'user-creator-other', username: 'creator', role: 'user' };
          await expect(
            service.createCustomVmMappingForUser(nonOwnerCreator, 'ws-1', {
              resourceId: 'vm-owned-a',
              targetPort: 8080,
            }),
          ).rejects.toThrow(ForbiddenException);

          // P1-3: Teaching instance cannot be mutated by non-admin owner
          const ownerA: any = { id: 'user-a', username: 'alice', role: 'user', rbacMode: 'enforce', isPlatformManager: false };
          await expect(
            service.createCustomVmMappingForUser(ownerA, 'ws-1', {
              resourceId: 'vm-teaching-1',
              targetPort: 8080,
            }),
          ).rejects.toThrow(ForbiddenException);

          // P2-1: Non-admin cannot delete default SSH (22) or single_container mappings
          await expect(
            service.deleteCustomMappingForUser(ownerA, 'ws-1', sshMap.id),
          ).rejects.toThrow(ForbiddenException);
          await expect(
            service.deleteCustomMappingForUser(ownerA, 'ws-1', ctrMap.id),
          ).rejects.toThrow(ForbiddenException);

          // P2-1: listMappingsForUser with only resourceId (no resourceType) works for single_container leases
          const ctrList = await service.listMappingsForUser(ownerA, 'ws-1', { resourceId: 'lease-ctr-1' });
          expect(ctrList.items).toHaveLength(1);
          expect(ctrList.items[0]!.id).toBe(ctrMap.id);

          // P1-2: None of the user-facing rangeInstance/containerHostLease/platformPortMapping reads escalated to system scope
          const escalatedUserChecks = recordedScopes.filter(
            (s) => s.isSystem && ['rangeInstance', 'containerHostLease', 'platformPortMapping'].includes(s.model),
          );
          expect(escalatedUserChecks).toEqual([]);
        },
      );
    });

    it('P1-4: returns existing active row on active_target_key P2002 race and serializes concurrent custom port creation against the 5-port cap', async () => {
      process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32000';
      process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32049';

      // 1. active_target_key P2002 race returns existing active record idempotently
      const racePrisma = createMemoryPortMappingPrisma({ injectTargetRaceOnce: true });
      const raceService = new PlatformPortMappingService(racePrisma);
      const raced = await raceService.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-race',
        nodeKey: 'single-ecs-1',
        label: 'SSH',
        targetIp: '10.37.129.90',
        targetPort: 22,
      });
      expect(raced.id).toMatch(/^pm-raced-/);
      expect(racePrisma.rows.filter((r: any) => r.status === 'active')).toHaveLength(1);

      // 2. Concurrent createCustomVmMappingForUser calls racing past 5-port cap -> strictly 5 succeed, 1 fails
      const capPrisma = createMemoryPortMappingPrisma({
        instances: [
          {
            id: 'vm-concurrent',
            cloudWorkspaceId: 'ws-1',
            cloudProvider: 'openstack',
            instanceMode: 'single',
            status: 'running',
            ownerUserId: 'user-a',
            createdBy: 'user-a',
            accessEntry: { hostRole: 'single-ecs-1', publicIp: '10.37.129.91' },
            singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu' },
            runtimeCredentials: { 'single-ecs-1': { username: 'root' } },
          },
        ],
      });
      const capService = new PlatformPortMappingService(capPrisma);
      const owner: any = { id: 'user-a', username: 'alice', role: 'user' };
      const results = await Promise.allSettled(
        [8011, 8012, 8013, 8014, 8015, 8016].map((port) =>
          capService.createCustomVmMappingForUser(owner, 'ws-1', {
            resourceId: 'vm-concurrent',
            targetPort: port,
          }),
        ),
      );
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(5);
      expect(rejected).toHaveLength(1);
    });

    it('P0-5: tunnel scripts reject /0 CIDRs, invalid octets, bad WG pubkeys, and shell/newline injections in --validate-only mode', () => {
      const repoRoot = path.resolve(__dirname, '../../..');
      const hubScript = path.join(repoRoot, 'scripts/openstack/tunnel/setup-platform-wg-hub.sh');
      const spokeScript = path.join(repoRoot, 'scripts/openstack/tunnel/setup-openstack-wg-spoke.sh');
      const verifyScript = path.join(repoRoot, 'scripts/openstack/tunnel/verify-tunnel.sh');
      const validPubKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

      const runScript = (script: string, extraEnv: Record<string, string>) =>
        spawnSync('bash', [script, '--validate-only'], {
          env: { PATH: process.env.PATH, ...extraEnv },
          encoding: 'utf8',
        });

      // Valid multi-CIDR & valid pubkey pass
      expect(
        runScript(hubScript, {
          PLATFORM_PUBLIC_HOST: '39.107.114.93',
          OPENSTACK_MGMT_CIDR: '192.168.100.0/24,10.0.0.0/24',
          OPENSTACK_FIP_CIDR: '10.37.129.0/24',
          WG_SPOKE_PUBLIC_KEY: validPubKey,
        }).status,
      ).toBe(0);

      expect(
        runScript(spokeScript, {
          WG_HUB_PUBLIC_KEY: validPubKey,
          WG_HUB_ENDPOINT: '39.107.114.93:51820',
          OPENSTACK_MGMT_CIDR: '192.168.100.0/24,10.0.0.0/24',
          OPENSTACK_FIP_CIDR: '10.37.129.0/24',
        }).status,
      ).toBe(0);

      expect(
        runScript(verifyScript, {
          OPENSTACK_CONTROLLER_IP: '192.168.100.10',
          OPENSTACK_FIP_PROBE_IP: '10.37.129.10',
          OPENSTACK_FIP_PROBE_PORT: '22',
        }).status,
      ).toBe(0);

      // Negative cases: /0 lockout, invalid octet, injection payloads, newlines
      expect(runScript(hubScript, { OPENSTACK_FIP_CIDR: '0.0.0.0/0' }).status).not.toBe(0);
      expect(runScript(hubScript, { OPENSTACK_FIP_CIDR: '10.37.129.0/0' }).status).not.toBe(0);
      expect(runScript(hubScript, { OPENSTACK_FIP_CIDR: '999.1.2.3/24' }).status).not.toBe(0);
      expect(
        runScript(hubScript, { WG_SPOKE_PUBLIC_KEY: `${validPubKey}\nPostUp = id` }).status,
      ).not.toBe(0);
      expect(
        runScript(spokeScript, {
          WG_HUB_PUBLIC_KEY: validPubKey,
          WG_HUB_ENDPOINT: '39.107.114.93:51820;id',
        }).status,
      ).not.toBe(0);
      expect(
        runScript(spokeScript, {
          WG_HUB_PUBLIC_KEY: validPubKey,
          WG_HUB_ENDPOINT: '39.107.114.93:51820',
          OPENSTACK_FIP_CIDR: '10.37.129.0/24;touch /tmp/pwn',
        }).status,
      ).not.toBe(0);
      expect(
        runScript(spokeScript, {
          WG_HUB_PUBLIC_KEY: validPubKey,
          WG_HUB_ENDPOINT: '39.107.114.93:51820',
          WG_HUB_TUNNEL_SUBNET: '0.0.0.0/0',
        }).status,
      ).not.toBe(0);
      expect(
        runScript(verifyScript, {
          OPENSTACK_FIP_PROBE_IP: '10.37.129.10;id',
          OPENSTACK_FIP_PROBE_PORT: '22',
        }).status,
      ).not.toBe(0);
    });

    it('rejects cross-workspace access inside runScopedForWorkspace when a non-system scope is active', async () => {
      const prisma = createMemoryPortMappingPrisma();
      const service = new PlatformPortMappingService(prisma);
      await expect(
        runInCloudWorkspace(
          {
            cloudWorkspaceId: 'ws-other',
            provider: 'openstack',
            accountUid: 'other-account',
            isReadOnly: false,
            actorUserId: 'user-1',
          },
          () => service.listActiveMappingsForResources('ws-1', 'single_vm', ['vm-1']),
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});

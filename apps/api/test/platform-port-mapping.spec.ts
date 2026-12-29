import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import { getCurrentCloudWorkspaceScope, runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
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
import { saveEnv } from './support/aliyun-harness';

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

const mkVm = (id: string, ip: string, extra: Record<string, unknown> = {}) => ({
  id,
  cloudWorkspaceId: 'ws-1',
  cloudProvider: 'openstack',
  instanceMode: 'single',
  status: 'running',
  ownerUserId: 'user-a',
  createdBy: 'user-a',
  accessEntry: { hostRole: 'single-ecs-1', publicIp: ip, privateIp: '10.0.1.5' },
  singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu 22.04' },
  runtimeCredentials: { 'single-ecs-1': { username: 'root' } },
  ...extra,
});

function createMemoryPortMappingPrisma(opts?: {
  workspaceProvider?: 'openstack' | 'alibaba_cloud';
  providerConfig?: OpenStackProviderConfig | null;
  instances?: Array<Record<string, any>>;
  leases?: Array<{ id: string; instanceId: string; cloudWorkspaceId: string; ownerUserId: string | null }>;
  injectOneShotPortRace?: boolean;
  injectTargetRaceOnce?: boolean;
  onQueryScope?: (model: string, op: string, scope: ReturnType<typeof getCurrentCloudWorkspaceScope>) => void;
}) {
  const rows: MappingRow[] = [];
  let seq = 1,
    targetRacePending = opts?.injectTargetRaceOnce === true,
    oneShotPortRacePending = opts?.injectOneShotPortRace === true;
  const providerConfig =
    opts?.providerConfig === undefined
      ? {
          authUrl: 'http://192.168.100.10:5000/v3',
          authType: 'application_credential' as const,
          targetAccessMode: 'platform_port_mapping' as const,
          platformIngressHost: '39.107.114.93',
        }
      : opts.providerConfig;
  const matches = (row: MappingRow, where: Record<string, any> = {}) =>
    Object.entries(where).every(([k, c]) => {
      if (c === undefined) return true;
      const v = (row as Record<string, any>)[k];
      if (c && typeof c === 'object' && !Array.isArray(c) && !(c instanceof Date))
        return (
          (!('in' in c) || c.in.includes(v)) &&
          (!('not' in c) || v !== c.not) &&
          (!('gte' in c) || v >= c.gte) &&
          (!('lte' in c) || v <= c.lte)
        );
      return v === c;
    });
  const p2002 = (msg: string) => Object.assign(new Error(msg), { code: 'P2002' });
  const pushRow = (data: any, idPrefix = 'pm'): MappingRow => {
    const now = new Date(),
      row: MappingRow = {
        id: `${idPrefix}-${seq++}`,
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
    rows.push(row);
    return row;
  };
  return {
    rows,
    cloudWorkspace: {
      findUnique: jest.fn(async ({ where }: any) => {
        opts?.onQueryScope?.('cloudWorkspace', 'findUnique', getCurrentCloudWorkspaceScope());
        return {
          id: where.id,
          provider: opts?.workspaceProvider ?? 'openstack',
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
        opts?.onQueryScope?.('rangeInstance', 'findFirst', getCurrentCloudWorkspaceScope());
        return (
          (opts?.instances ?? []).find(
            (i) =>
              i.id === where.id && (!where.cloudWorkspaceId || i.cloudWorkspaceId === where.cloudWorkspaceId),
          ) ?? null
        );
      }),
    },
    containerHostLease: {
      findFirst: jest.fn(async ({ where }: any) => {
        opts?.onQueryScope?.('containerHostLease', 'findFirst', getCurrentCloudWorkspaceScope());
        return (
          (opts?.leases ?? []).find(
            (l) =>
              (!where.cloudWorkspaceId || l.cloudWorkspaceId === where.cloudWorkspaceId) &&
              (!Array.isArray(where.OR) ||
                where.OR.some(
                  (c: any) => (c.id && l.id === c.id) || (c.instanceId && l.instanceId === c.instanceId),
                )),
          ) ?? null
        );
      }),
    },
    platformPortMapping: {
      findFirst: jest.fn(async ({ where }: any) => {
        opts?.onQueryScope?.('platformPortMapping', 'findFirst', getCurrentCloudWorkspaceScope());
        return rows.find((r) => matches(r, where)) ?? null;
      }),
      findMany: jest.fn(async ({ where }: any) => {
        opts?.onQueryScope?.('platformPortMapping', 'findMany', getCurrentCloudWorkspaceScope());
        return rows.filter((r) => matches(r, where));
      }),
      create: jest.fn(async ({ data }: any) => {
        opts?.onQueryScope?.('platformPortMapping', 'create', getCurrentCloudWorkspaceScope());
        if (targetRacePending) {
          targetRacePending = false;
          pushRow(data, 'pm-raced');
          throw p2002('Unique constraint failed on the constraint: `PlatformPortMapping_active_target_key`');
        }
        if (oneShotPortRacePending) {
          oneShotPortRacePending = false;
          throw p2002('Unique constraint failed on the fields: (`publicPort`)');
        }
        if (rows.some((r) => r.status === 'active' && r.publicPort === data.publicPort))
          throw p2002('Unique constraint failed on the fields: (`publicPort`)');
        if (
          rows.some(
            (r) =>
              r.status === 'active' &&
              r.cloudWorkspaceId === data.cloudWorkspaceId &&
              r.resourceType === data.resourceType &&
              r.resourceId === data.resourceId &&
              (r.nodeKey ?? '') === (data.nodeKey ?? '') &&
              r.protocol === (data.protocol ?? 'tcp') &&
              r.targetIp === data.targetIp &&
              r.targetPort === data.targetPort,
          )
        )
          throw p2002('Unique constraint failed on the constraint: `PlatformPortMapping_active_target_key`');
        return pushRow(data);
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const r = rows.find((x) => x.id === where.id);
        if (!r) throw new Error('Not found');
        Object.assign(r, data, { updatedAt: new Date() });
        return r;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of rows)
          if (matches(r, where)) {
            Object.assign(r, data, { updatedAt: new Date() });
            count += 1;
          }
        return { count };
      }),
    },
  } as any;
}

describe('PlatformPortMappingService & OpenStackProviderConfig port mapping extensions', () => {
  let restoreEnv: () => void;
  const ownerA: any = {
    id: 'user-a',
    username: 'alice',
    role: 'user',
    rbacMode: 'enforce',
    isPlatformManager: false,
  };
  const foreignB: any = { id: 'user-b', username: 'bob', role: 'user' };

  beforeEach(() => {
    restoreEnv = saveEnv(
      'OPENSTACK_PORT_MAPPING_RANGE_START',
      'OPENSTACK_PORT_MAPPING_RANGE_END',
      'OPENSTACK_PORT_MAPPING_PUBLIC_HOST',
      'OPENSTACK_PORT_MAPPING_GATEWAY_REFRESH_URL',
      'DATABASE_URL',
    );
    process.env.OPENSTACK_PORT_MAPPING_RANGE_START = '32000';
    process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32050';
    delete process.env.OPENSTACK_PORT_MAPPING_PUBLIC_HOST;
    delete process.env.OPENSTACK_PORT_MAPPING_GATEWAY_REFRESH_URL;
  });
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('validates platformIngressHost, allocates ports with P2002 retry/idempotency/exhaustion/release, and blocks SSRF/control-plane/internal targets', async () => {
    const cfg = sanitizeOpenStackProviderConfig({
      authUrl: 'http://192.168.100.10:5000/v3',
      authType: 'application_credential',
      targetAccessMode: 'platform_port_mapping',
      platformIngressHost: 'Range.School.Edu',
    });
    expect(cfg).toMatchObject({
      targetAccessMode: 'platform_port_mapping',
      platformIngressHost: 'range.school.edu',
    });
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

    // Pool allocation + P2002 retry + idempotency + exhaustion + reuse
    process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32002';
    const prisma = createMemoryPortMappingPrisma({ injectOneShotPortRace: true });
    const svc = new PlatformPortMappingService(prisma);
    const m1 = await svc.allocateMapping({
      cloudWorkspaceId: 'ws-1',
      resourceType: 'single_vm',
      resourceId: 'vm-1',
      nodeKey: 'single-ecs-1',
      label: 'SSH',
      targetIp: '10.37.129.11',
      targetPort: 22,
    });
    expect(prisma.platformPortMapping.create).toHaveBeenCalledTimes(2);
    expect([32000, 32001, 32002]).toContain(m1.publicPort);
    expect(m1.accessAddress).toBe(`39.107.114.93:${m1.publicPort}`);
    expect(
      await svc.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-1',
        nodeKey: 'single-ecs-1',
        label: 'SSH',
        targetIp: '10.37.129.11',
        targetPort: 22,
      }),
    ).toMatchObject({ id: m1.id, publicPort: m1.publicPort });

    const m2 = await svc.allocateMapping({
      cloudWorkspaceId: 'ws-1',
      resourceType: 'single_vm',
      resourceId: 'vm-2',
      nodeKey: 'single-ecs-1',
      label: 'SSH',
      targetIp: '10.37.129.12',
      targetPort: 22,
    });
    const m3 = await svc.allocateMapping({
      cloudWorkspaceId: 'ws-2',
      resourceType: 'single_container',
      resourceId: 'lease-1',
      label: 'TCP :80',
      targetIp: '10.37.129.13',
      targetPort: 25001,
    });
    expect(new Set([m1.publicPort, m2.publicPort, m3.publicPort])).toEqual(new Set([32000, 32001, 32002]));
    await expect(
      svc.allocateMapping({
        cloudWorkspaceId: 'ws-1',
        resourceType: 'single_vm',
        resourceId: 'vm-3',
        label: 'SSH',
        targetIp: '10.37.129.14',
        targetPort: 22,
      }),
    ).rejects.toThrow(ConflictException);
    expect((await svc.releaseMappingsForResource('ws-1', 'single_vm', 'vm-1')).releasedCount).toBe(1);
    expect(
      (
        await svc.allocateMapping({
          cloudWorkspaceId: 'ws-1',
          resourceType: 'single_vm',
          resourceId: 'vm-3',
          label: 'SSH',
          targetIp: '10.37.129.14',
          targetPort: 22,
        })
      ).publicPort,
    ).toBe(m1.publicPort);

    // SSRF / control-plane / Docker bridge / internal DB guards
    process.env.DATABASE_URL = 'postgresql://user:pass@10.99.0.5:5432/cyber_range';
    process.env.OPENSTACK_PORT_MAPPING_RANGE_END = '32050';
    const secSvc = new PlatformPortMappingService(createMemoryPortMappingPrisma());
    for (const [ip, port] of [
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
      ['192.168.100.10', 5000],
      ['192.168.100.10', 8774],
      ['192.168.100.10', 9696],
      ['10.99.0.5', 5432],
    ] as Array<[string, number]>) {
      await expect(
        secSvc.allocateMapping({
          cloudWorkspaceId: 'ws-1',
          resourceType: 'single_vm',
          resourceId: 'vm-sec',
          label: 'Bad',
          targetIp: ip,
          targetPort: port,
        }),
      ).rejects.toThrow(BadRequestException);
    }
    expect(isAllowedForwardTarget('10.37.129.50', 22)).toBe(true);
    expect(isAllowedForwardTarget('10.37.129.50', 3389)).toBe(true);
    expect(validateForwardTarget('10.37.129.50', 2376).ok).toBe(false);
    expect(() => sanitizeExtraMappedPorts([80, 2376])).toThrow(BadRequestException);
    expect(() => sanitizeExtraMappedPorts([80, 81, 82, 83, 84, 85])).toThrow(BadRequestException);

    const envIps = collectPlatformInternalIps({
      KEYCLOAK_ADMIN_BASE_URL: 'http://10.88.1.2:8080',
      OIDC_JWKS_URL: 'http://10.88.1.3:8080/certs',
      OIDC_TOKEN_ENDPOINT: 'http://10.88.1.4:8080/token',
      OIDC_ISSUER: 'http://10.88.1.5:8080/realms/cr',
      PLATFORM_API_BASE_URL: 'http://10.88.1.6:3001',
      OPENSTACK_PRIVATE_REGISTRY_URL: 'https://10.88.1.7:5000',
    });
    expect([...envIps]).toEqual(
      expect.arrayContaining(['10.88.1.2', '10.88.1.3', '10.88.1.4', '10.88.1.5', '10.88.1.6', '10.88.1.7']),
    );
    const bridge = parseIpv4Cidr('172.18.0.0/16')!;
    for (const p of [22, 80, 443, 5000, 15672])
      expect(
        validateForwardTarget('192.168.100.10', p, { blockedControlPlaneIps: new Set(['192.168.100.10']) })
          .ok,
      ).toBe(false);
    for (const p of [22, 3001, 3099, 32000])
      expect(validateForwardTarget('10.0.0.5', p, { blockedLocalIps: new Set(['10.0.0.5']) }).ok).toBe(false);
    expect(validateForwardTarget('172.18.0.9', 5432, { blockedInternalCidrs: [bridge] }).ok).toBe(false);
    expect(validateForwardTarget('10.37.129.50', 22, { blockedInternalCidrs: [bridge] }).ok).toBe(true);
  });

  it('auto-maps SSH/RDP + custom ports (max 5 + forged nodeKey + mode mismatch + race) and syncs range DNAT/VM mappings', async () => {
    const svc = new PlatformPortMappingService(
      createMemoryPortMappingPrisma({
        instances: [
          mkVm('vm-owner-1', '10.37.129.40'),
          mkVm('vm-single-cap', '10.37.129.70'),
          mkVm('range-1', '10.37.129.72', {
            instanceMode: 'range',
            accessEntry: { hostRole: 'dmz', publicIp: '10.37.129.72' },
            resourceSummary: { hostDetails: { dmz: { publicIp: '10.37.129.72' } } },
          }),
        ],
      }),
    );

    const linux = await svc.ensureSingleVmMappings({
      cloudWorkspaceId: 'ws-1',
      instanceId: 'vm-owner-1',
      hostKey: 'single-ecs-1',
      targetIp: '10.37.129.40',
      username: 'root',
      extraMappedPorts: [80],
    });
    expect(linux.map((m) => [m.label, m.targetPort])).toEqual([
      ['SSH', 22],
      ['TCP :80', 80],
    ]);
    expect(
      (
        await svc.ensureSingleVmMappings({
          cloudWorkspaceId: 'ws-1',
          instanceId: 'vm-win-1',
          hostKey: 'single-ecs-1',
          targetIp: '10.37.129.41',
          username: 'Administrator',
        })
      ).map((m) => [m.label, m.targetPort]),
    ).toEqual([['RDP', 3389]]);

    await expect(
      svc.createCustomVmMappingForUser(foreignB, 'ws-1', { resourceId: 'vm-owner-1', targetPort: 8080 }),
    ).rejects.toThrow(ForbiddenException);
    await expect(svc.deleteCustomMappingForUser(foreignB, 'ws-1', linux[1]!.id)).rejects.toThrow(
      ForbiddenException,
    );
    for (const p of [443, 8080, 8443, 3306])
      expect(
        (await svc.createCustomVmMappingForUser(ownerA, 'ws-1', { resourceId: 'vm-owner-1', targetPort: p }))
          .targetPort,
      ).toBe(p);
    await expect(
      svc.createCustomVmMappingForUser(ownerA, 'ws-1', { resourceId: 'vm-owner-1', targetPort: 9000 }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.createCustomVmMappingForUser(ownerA, 'ws-1', { resourceId: 'vm-owner-1', targetPort: 2376 }),
    ).rejects.toThrow(BadRequestException);
    expect((await svc.deleteCustomMappingForUser(ownerA, 'ws-1', linux[1]!.id)).released).toBe(true);
    expect(
      (await svc.createCustomVmMappingForUser(ownerA, 'ws-1', { resourceId: 'vm-owner-1', targetPort: 9000 }))
        .targetPort,
    ).toBe(9000);

    // P0-2 forged nodeKey cannot bypass 5-port cap; P0-3 resourceType vs instanceMode mismatch rejected
    for (const [i, p] of [8001, 8002, 8003, 8004, 8005].entries()) {
      expect(
        (
          await svc.createCustomVmMappingForUser(ownerA, 'ws-1', {
            resourceType: 'single_vm',
            resourceId: 'vm-single-cap',
            nodeKey: `attacker-${i}`,
            targetPort: p,
          })
        ).nodeKey,
      ).toBe('single-ecs-1');
    }
    await expect(
      svc.createCustomVmMappingForUser(ownerA, 'ws-1', {
        resourceType: 'single_vm',
        resourceId: 'vm-single-cap',
        nodeKey: 'attacker-bypass',
        targetPort: 8006,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.createCustomVmMappingForUser(ownerA, 'ws-1', {
        resourceType: 'range_vm',
        resourceId: 'vm-owner-1',
        targetPort: 8080,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.createCustomVmMappingForUser(ownerA, 'ws-1', {
        resourceType: 'single_vm',
        resourceId: 'range-1',
        targetPort: 8080,
      }),
    ).rejects.toThrow(BadRequestException);

    // Range DNAT & VM EIP sync preserves existing ports and releases removed entries
    const init = await svc.syncRangeMappings({
      cloudWorkspaceId: 'ws-1',
      rangeInstanceId: 'range-1',
      accessEntry: {
        dnatEndpoints: [
          {
            key: 'dnat-web',
            externalIp: '10.37.129.60',
            externalPort: 8080,
            internalPort: 80,
            protocol: 'tcp',
          },
          {
            key: 'dnat-ssh',
            externalIp: '10.37.129.60',
            externalPort: 2222,
            internalPort: 22,
            protocol: 'tcp',
          },
        ],
      },
      resourceSummary: { hostDetails: { bastion: { name: 'Bastion', publicIp: '10.37.129.61' } } },
      runtimeCredentials: { bastion: { username: 'root' } },
    });
    expect(init).toHaveLength(3);
    const upd = await svc.syncRangeMappings({
      cloudWorkspaceId: 'ws-1',
      rangeInstanceId: 'range-1',
      accessEntry: {
        dnatEndpoints: [
          {
            key: 'dnat-web',
            externalIp: '10.37.129.60',
            externalPort: 8080,
            internalPort: 80,
            protocol: 'tcp',
          },
          {
            key: 'dnat-api',
            externalIp: '10.37.129.60',
            externalPort: 9090,
            internalPort: 9000,
            protocol: 'tcp',
          },
        ],
      },
      resourceSummary: { hostDetails: { bastion: { name: 'Bastion', publicIp: '10.37.129.61' } } },
      runtimeCredentials: { bastion: { username: 'root' } },
    });
    const active =
      (await svc.listActiveMappingsForResources('ws-1', ['range_dnat', 'range_vm'], ['range-1'])).get(
        'range-1',
      ) ?? [];
    expect(active.map((m) => m.targetPort).sort((a, b) => a - b)).toEqual([22, 8080, 9090]);
    expect(upd.find((m) => m.targetPort === 8080)!.publicPort).toBe(
      init.find((m) => m.targetPort === 8080)!.publicPort,
    );

    // P1-4: active_target_key P2002 race returns existing active row & concurrent custom port creation enforces 5-port cap
    const racePrisma = createMemoryPortMappingPrisma({ injectTargetRaceOnce: true });
    const raced = await new PlatformPortMappingService(racePrisma).allocateMapping({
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

    const capSvc = new PlatformPortMappingService(
      createMemoryPortMappingPrisma({ instances: [mkVm('vm-concurrent', '10.37.129.91')] }),
    );
    const settled = await Promise.allSettled(
      [8011, 8012, 8013, 8014, 8015, 8016].map((targetPort) =>
        capSvc.createCustomVmMappingForUser(ownerA, 'ws-1', { resourceId: 'vm-concurrent', targetPort }),
      ),
    );
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('enforces workspace scope, RBAC/ownership/teaching/default-port guards, cross-workspace rejection, and tunnel script validation (P0-5, P1-2/3, P2-1)', async () => {
    const scopes: Array<{ model: string; isSystem: boolean }> = [];
    const svc = new PlatformPortMappingService(
      createMemoryPortMappingPrisma({
        instances: [
          mkVm('vm-owned-a', '10.37.129.80', { createdBy: 'user-creator-other' }),
          mkVm('vm-teaching-1', '10.37.129.81', {
            teachingAttemptId: 'attempt-1',
            teachingPaperItemId: 'item-1',
          }),
        ],
        leases: [
          { id: 'lease-ctr-1', instanceId: 'ctr-inst-1', cloudWorkspaceId: 'ws-1', ownerUserId: 'user-a' },
        ],
        onQueryScope: (model, _op, scope) =>
          scopes.push({ model, isSystem: Boolean(scope && 'system' in scope) }),
      }),
    );

    await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-1', provider: 'openstack', accountUid: 'acc-1' },
      async () => {
        const ssh = await svc.allocateMapping({
          cloudWorkspaceId: 'ws-1',
          resourceType: 'single_vm',
          resourceId: 'vm-owned-a',
          nodeKey: 'single-ecs-1',
          label: 'SSH',
          targetIp: '10.37.129.80',
          targetPort: 22,
        });
        const ctr = await svc.allocateMapping({
          cloudWorkspaceId: 'ws-1',
          resourceType: 'single_container',
          resourceId: 'lease-ctr-1',
          label: 'TCP :80',
          targetIp: '10.37.129.82',
          targetPort: 25010,
        });
        scopes.length = 0;

        const fakeAdmin: any = {
          id: 'user-b',
          username: 'bob',
          role: 'admin',
          rbacMode: 'enforce',
          isPlatformManager: false,
        };
        await expect(
          svc.createCustomVmMappingForUser(fakeAdmin, 'ws-1', { resourceId: 'vm-owned-a', targetPort: 8080 }),
        ).rejects.toThrow(ForbiddenException);
        await expect(
          svc.createCustomVmMappingForUser(
            { id: 'user-creator-other', username: 'c', role: 'user' } as any,
            'ws-1',
            { resourceId: 'vm-owned-a', targetPort: 8080 },
          ),
        ).rejects.toThrow(ForbiddenException);
        await expect(
          svc.createCustomVmMappingForUser(ownerA, 'ws-1', { resourceId: 'vm-teaching-1', targetPort: 8080 }),
        ).rejects.toThrow(ForbiddenException);
        await expect(svc.deleteCustomMappingForUser(ownerA, 'ws-1', ssh.id)).rejects.toThrow(
          ForbiddenException,
        );
        await expect(svc.deleteCustomMappingForUser(ownerA, 'ws-1', ctr.id)).rejects.toThrow(
          ForbiddenException,
        );
        expect(
          (await svc.listMappingsForUser(ownerA, 'ws-1', { resourceId: 'lease-ctr-1' })).items.map(
            (i) => i.id,
          ),
        ).toEqual([ctr.id]);
        expect(
          scopes.filter(
            (s) =>
              s.isSystem && ['rangeInstance', 'containerHostLease', 'platformPortMapping'].includes(s.model),
          ),
        ).toEqual([]);
      },
    );

    await expect(
      runInCloudWorkspace(
        {
          cloudWorkspaceId: 'ws-other',
          provider: 'openstack',
          accountUid: 'other',
          isReadOnly: false,
          actorUserId: 'user-1',
        },
        () => svc.listActiveMappingsForResources('ws-1', 'single_vm', ['vm-1']),
      ),
    ).rejects.toThrow(ForbiddenException);

    // Tunnel scripts --validate-only positive & negative cases
    const dir = path.resolve(__dirname, '../../../scripts/openstack/tunnel');
    const hub = path.join(dir, 'setup-platform-wg-hub.sh'),
      spoke = path.join(dir, 'setup-openstack-wg-spoke.sh'),
      verify = path.join(dir, 'verify-tunnel.sh');
    const pub = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const run = (script: string, env: Record<string, string>) =>
      spawnSync('bash', [script, '--validate-only'], {
        env: { PATH: process.env.PATH, ...env },
        encoding: 'utf8',
      }).status;

    expect(
      run(hub, {
        PLATFORM_PUBLIC_HOST: '39.107.114.93',
        OPENSTACK_MGMT_CIDR: '192.168.100.0/24,10.0.0.0/24',
        OPENSTACK_FIP_CIDR: '10.37.129.0/24',
        WG_SPOKE_PUBLIC_KEY: pub,
      }),
    ).toBe(0);
    expect(
      run(spoke, {
        WG_HUB_PUBLIC_KEY: pub,
        WG_HUB_ENDPOINT: '39.107.114.93:51820',
        OPENSTACK_MGMT_CIDR: '192.168.100.0/24,10.0.0.0/24',
        OPENSTACK_FIP_CIDR: '10.37.129.0/24',
      }),
    ).toBe(0);
    expect(
      run(verify, {
        OPENSTACK_CONTROLLER_IP: '192.168.100.10',
        OPENSTACK_FIP_PROBE_IP: '10.37.129.10',
        OPENSTACK_FIP_PROBE_PORT: '22',
      }),
    ).toBe(0);
    for (const [script, env] of [
      [hub, { OPENSTACK_FIP_CIDR: '0.0.0.0/0' }],
      [hub, { OPENSTACK_FIP_CIDR: '10.37.129.0/0' }],
      [hub, { OPENSTACK_FIP_CIDR: '999.1.2.3/24' }],
      [hub, { WG_SPOKE_PUBLIC_KEY: `${pub}\nPostUp = id` }],
      [spoke, { WG_HUB_PUBLIC_KEY: pub, WG_HUB_ENDPOINT: '39.107.114.93:51820;id' }],
      [
        spoke,
        {
          WG_HUB_PUBLIC_KEY: pub,
          WG_HUB_ENDPOINT: '39.107.114.93:51820',
          OPENSTACK_FIP_CIDR: '10.37.129.0/24;touch /tmp/pwn',
        },
      ],
      [
        spoke,
        { WG_HUB_PUBLIC_KEY: pub, WG_HUB_ENDPOINT: '39.107.114.93:51820', WG_HUB_TUNNEL_SUBNET: '0.0.0.0/0' },
      ],
      [verify, { OPENSTACK_FIP_PROBE_IP: '10.37.129.10;id', OPENSTACK_FIP_PROBE_PORT: '22' }],
    ] as Array<[string, Record<string, string>]>)
      expect(run(script, env)).not.toBe(0);
  });
});

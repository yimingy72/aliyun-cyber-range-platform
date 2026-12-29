import type { SystemCloudAccountContext } from '../../src/admin/system-config.service';

export function saveEnv(...keys: string[]): () => void {
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  return () => {
    for (const k of keys)
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
  };
}

export const ecsTags = (v: Record<string, string>) =>
  Object.entries(v).map(([TagKey, TagValue]) => ({ TagKey, TagValue }));

export const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export function createGate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

export const makeAliyunAccount = (
  overrides: Partial<SystemCloudAccountContext> = {},
): SystemCloudAccountContext & { accountUid: string; cloudAccountContextId: string } =>
  ({
    provider: 'alibaba_cloud',
    accountUid: '100000000001',
    accountUidResolved: true,
    cloudAccountContextId: 'ctx-ali-1',
    defaultRegion: 'cn-hangzhou',
    defaultZoneId: 'cn-hangzhou-h',
    accessKeyId: 'fixture-ak',
    accessKeySecret: 'fixture-sk',
    imageImportBucket: '',
    ...overrides,
  }) as SystemCloudAccountContext & { accountUid: string; cloudAccountContextId: string };

export const makeAliyunAvailableZonesResponse = (
  available: Array<{ value: string; status?: 'Available' | 'SoldOut' }>,
  regionId = 'cn-hangzhou',
  zoneId = 'cn-hangzhou-h',
) => ({
  AvailableZones: {
    AvailableZone: [
      {
        RegionId: regionId,
        ZoneId: zoneId,
        AvailableResources: {
          AvailableResource: [
            {
              Type: 'InstanceType',
              SupportedResources: {
                SupportedResource: available.map(({ value, status = 'Available' }) => ({
                  Status: status,
                  Value: value,
                })),
              },
            },
          ],
        },
      },
    ],
  },
});

export const makeAliyunInstanceTypesResponse = (
  types: Array<{ id: string; cpu: number; mem: number; family: string; gen: string; arch?: string }>,
) => ({
  TotalCount: types.length,
  PageNumber: 1,
  PageSize: 100,
  InstanceTypes: {
    InstanceType: types.map((t) => ({
      InstanceTypeId: t.id,
      CpuCoreCount: t.cpu,
      MemorySize: t.mem,
      InstanceTypeFamily: t.family,
      Generation: t.gen,
      CpuArchitecture: t.arch ?? 'X86',
    })),
  },
});

export function makeOpenTofuRunnerStub(overrides: Record<string, jest.Mock> = {}) {
  const ok = { stdout: '', stderr: '' };
  return {
    init: jest.fn().mockResolvedValue(ok),
    validate: jest.fn().mockResolvedValue(ok),
    plan: jest.fn().mockResolvedValue(ok),
    showPlan: jest.fn().mockResolvedValue({ format_version: '1.2', resource_changes: [] }),
    apply: jest.fn().mockResolvedValue(ok),
    output: jest.fn().mockResolvedValue({}),
    destroy: jest.fn().mockResolvedValue(ok),
    ...overrides,
  };
}

export function makeSystemConfigStub(
  account: Partial<SystemCloudAccountContext> = {},
  opts: { instanceTypeId?: string; overrides?: Record<string, unknown> } = {},
) {
  const ctx = makeAliyunAccount(account);
  const avail = {
    exactAvailable: true,
    matches: [{ instanceTypeId: opts.instanceTypeId ?? 'ecs.e-c1m1.large' }],
    warning: null,
  };
  return {
    getSnapshot: jest.fn().mockResolvedValue(ctx),
    getAccountContext: jest.fn().mockResolvedValue(ctx),
    getAccountContextById: jest.fn().mockResolvedValue(ctx),
    getExecutionAccountContext: jest.fn().mockResolvedValue(ctx),
    getInstanceTypeAvailabilityInContext: jest.fn().mockResolvedValue(avail),
    ...opts.overrides,
  };
}

export const makeSimpleTopologySpec = (vpcPrefix = '10.0', hostKey = 'entry', zoneSubnet = '10') => ({
  vpcCidr: `${vpcPrefix}.0.0/16`,
  networkZones: [
    {
      key: 'dmz',
      name: 'DMZ',
      purpose: 'public-entry',
      cidr: `${vpcPrefix}.${zoneSubnet}.0/24`,
      isPublicEntry: true,
    },
  ],
  hosts: [
    {
      key: hostKey,
      name: 'Entry',
      zoneKey: 'dmz',
      role: 'entry',
      privateIp: `${vpcPrefix}.${zoneSubnet}.10`,
      exposePublic: true,
    },
  ],
  publicEntry: { hostKey, protocols: [{ protocol: 'ssh', port: 22 }] },
});

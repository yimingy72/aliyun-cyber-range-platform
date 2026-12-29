import { buildAliyunSignedRpcQuery } from '../admin/aliyun-rpc-client';
import { inventoryDiskIds, type AttachedDiskInventory } from '../admin/instance-disk-inventory';
import { OpenStackRequestError } from '../admin/openstack-client';
import { isProvisionResourceCreationJob } from '../admin/provision-job-intent';
import type { ProvisionJobRecord, RangeInstanceRecord, RangeResourceSummary } from '../admin/admin-record.types';
import { readRecord, sleep } from '../common/value-parsers';
import type { PrismaService } from '../database/prisma.service';
import { createOpenStackClientForProvisioning } from './openstack-flavor-scheduler';
import { isAliyunReadThrottlingCode, retryReadOnlyCloudRequest } from './provision-perf.utils';
import type { RangeProvisionDestroyInput, RangeResourceCreatedEvent, ResolvedProvisioningRuntimeConfig } from './provisioning.types';
import { aliyunRangeHostAddress, hasAliyunRangeStockRejection, validRangeResourceCreatedEvent } from './range-resource-creation-receipts';

export const ALICLOUD_ECS_API_VERSION = '2014-05-26';
export const ALICLOUD_VPC_API_VERSION = '2016-04-28';
const DESTROY_VERIFICATION_ATTEMPTS = 12;
const DESTROY_VERIFICATION_INTERVAL_MS = 5_000;
const REQUEST_ID_RE = /^[a-zA-Z0-9-]{1,128}$/;

export class AliyunVerificationRequestError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly code: string | null,
    readonly requestId: string | null,
  ) {
    super(`Aliyun ${action} request failed with status ${status}${code ? ` (${code})` : ''}`);
  }
}

export type AliyunRpcRequestInput = {
  endpoint: string;
  version: string;
  action: string;
  accessKeyId: string;
  accessKeySecret: string;
  parameters?: Record<string, string>;
};
export type AliyunRpcExecutor = <T>(input: AliyunRpcRequestInput) => Promise<T>;
export type DestroyRuntimeConfig = {
  accessKeyId: string;
  accessKeySecret: string;
  defaultRegion: string;
  provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  accountUid?: string | null;
  cloudAccountContextId?: string | null;
  defaultZoneId?: string;
  accountUidResolved?: boolean;
};

export async function performAliyunVerificationRpc<ResponsePayload>(input: AliyunRpcRequestInput): Promise<ResponsePayload> {
  const execute = async (): Promise<ResponsePayload> => {
    const query = buildAliyunSignedRpcQuery({
      action: input.action, accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret,
      version: input.version, parameters: input.parameters,
    });
    const response = await fetch(`https://${input.endpoint}/?${query}`, {
      method: 'GET', signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' },
    });
    const payload: unknown = await response.json().catch(() => null);
    const object = readRecord(payload);
    if (!response.ok || object?.Code) {
      const code = typeof object?.Code === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(object.Code) ? object.Code : null;
      const requestId = typeof object?.RequestId === 'string' && REQUEST_ID_RE.test(object.RequestId) ? object.RequestId : null;
      throw new AliyunVerificationRequestError(input.action, response.status, code, requestId);
    }
    if (!object) throw new Error(`Aliyun ${input.action} returned an invalid JSON object`);
    return payload as ResponsePayload;
  };
  if (!input.action.startsWith('Describe')) return execute();
  return retryReadOnlyCloudRequest(execute, {
    isRetryable: (error) => error instanceof AliyunVerificationRequestError && isAliyunReadThrottlingCode(error.code, error.status),
  });
}

export function isFrozenAliyunInventory(
  summary: RangeResourceSummary,
  account: { provider?: string; accountUid?: string | null; cloudAccountContextId?: string | null; defaultRegion: string; defaultZoneId?: string; accountUidResolved?: boolean },
): boolean {
  const bound = summary.executionContext;
  return (
    account.provider === 'alibaba_cloud' && account.accountUidResolved === true && Boolean(bound) &&
    (!bound!.provider || bound!.provider === account.provider) &&
    Boolean(bound!.cloudAccountUid) && bound!.cloudAccountUid === account.accountUid &&
    Boolean(bound!.cloudAccountContextId) && bound!.cloudAccountContextId === account.cloudAccountContextId &&
    bound!.regionId === account.defaultRegion && Boolean(bound!.zoneId) && bound!.zoneId === account.defaultZoneId
  );
}

export function readVerificationPage(payload: unknown, items: unknown, field: string, ids: string[]): Record<string, string>[] {
  const page = readRecord(payload);
  const rows = Array.isArray(items) ? items : items && typeof items === 'object' ? [items] : null;
  if (
    !page || typeof page.RequestId !== 'string' || !page.RequestId.trim() || page.Code || !rows ||
    !Number.isInteger(page.TotalCount) || page.TotalCount !== rows.length || Number(page.PageNumber) !== 1 ||
    !Number.isInteger(Number(page.PageSize)) || Number(page.PageSize) < rows.length || Number(page.PageSize) < 1 ||
    (page.NextToken !== undefined && page.NextToken !== '') ||
    rows.some((row) => !row || typeof row[field] !== 'string' || !ids.includes(row[field])) ||
    new Set(rows.map((row) => row[field])).size !== rows.length
  ) {
    throw new Error('Cloud destroy verification response is incomplete or contains unexpected resource identities');
  }
  return rows;
}

export async function readOpenStackAttachedDiskInventory(context: ResolvedProvisioningRuntimeConfig, instanceId: string): Promise<AttachedDiskInventory> {
  const attachments = await createOpenStackClientForProvisioning(context).listServerVolumeAttachments(instanceId, context.defaultRegion);
  const systemDiskIds: string[] = [];
  const dataDiskIds: string[] = [];
  const proofs: AttachedDiskInventory['proofs'] = {};
  const rootIndex = attachments.findIndex((att) => att.device && /^\/dev\/(?:vda|sda|hda|xvda)$/i.test(att.device.trim()));
  attachments.forEach((att, idx) => {
    if (!att.volumeId) return;
    const isRoot = rootIndex >= 0 ? idx === rootIndex : idx === 0 && attachments.length === 1;
    (isRoot ? systemDiskIds : dataDiskIds).push(att.volumeId);
    proofs[att.volumeId] = { instanceId, method: 'persisted', deleteWithInstance: att.deleteOnTermination ?? true };
  });
  return { complete: true, systemDiskIds, dataDiskIds, unverifiedDisks: [], proofs };
}

export async function verifyDestroyCompletion(params: {
  instance: RangeInstanceRecord;
  runtimeConfig: DestroyRuntimeConfig;
  findResidual: (summary: RangeResourceSummary | null, config: DestroyRuntimeConfig, rangeInstanceId?: string) => Promise<string[]>;
}): Promise<void> {
  for (let attempt = 0; attempt < DESTROY_VERIFICATION_ATTEMPTS; attempt += 1) {
    const residual = await params.findResidual(params.instance.resourceSummary, params.runtimeConfig, params.instance.id);
    if (!residual.length) return;
    if (attempt < DESTROY_VERIFICATION_ATTEMPTS - 1) {
      await sleep(DESTROY_VERIFICATION_INTERVAL_MS);
      continue;
    }
    throw new Error(`Residual cloud resources still exist after destroy: ${residual.join(', ')}`);
  }
}

export async function findOpenStackResidualResources(
  summary: RangeResourceSummary,
  account: ResolvedProvisioningRuntimeConfig,
  rangeInstanceId?: string,
): Promise<string[]> {
  if (!account.providerConfig) {
    throw new Error('OpenStack residual cloud resource verification requires providerConfig; absence cannot be confirmed');
  }
  const client = createOpenStackClientForProvisioning(account);
  const region = account.defaultRegion;
  const residual = new Set<string>();
  const ext = summary as RangeResourceSummary & {
    networkIds?: Record<string, string> | null; portIds?: Record<string, string> | null;
    routerIds?: Record<string, string> | null; floatingIpIds?: Record<string, string> | null;
  };
  const uniq = (values: Array<string | null | undefined>) => [...new Set(values.filter((v): v is string => Boolean(v)))];
  const hostIds = uniq(Object.values(summary.hostIds ?? {}));
  const diskIds = uniq(inventoryDiskIds(summary));
  const floatingIpIds = uniq([summary.eipAllocationId, ...Object.values(summary.eipAllocationIds ?? {}), ...Object.values(ext.floatingIpIds ?? {})]);
  const routerIds = uniq([...Object.values(summary.natGatewayIds ?? {}), ...Object.values(ext.routerIds ?? {})]);
  const subnetIds = uniq(Object.values(summary.subnetIds ?? {}));
  const sgIds = uniq(Object.values(summary.securityGroupIds ?? {}));
  const portIds = uniq([...Object.values(ext.portIds ?? {}), ...Object.values(summary.secondaryNetworkInterfaceIds ?? {})]);
  const networkIds = uniq([summary.vpcId?.trim(), ...Object.values(ext.networkIds ?? {})]);

  const expectedTag = rangeInstanceId ? `RangeInstanceId=${rangeInstanceId}`.replace(/,/g, '_').slice(0, 60) : null;
  const matchesMarker = (tags?: string[], description?: string) =>
    Boolean(
      rangeInstanceId &&
        ((expectedTag && Array.isArray(tags) && tags.includes(expectedTag)) ||
          (typeof description === 'string' && (description.includes(`RangeInstanceId=${rangeInstanceId}`) || description.includes(`(${rangeInstanceId})`)))),
    );
  const matchesMeta = (meta?: Record<string, string>) =>
    Boolean(rangeInstanceId && (meta?.RangeInstanceId === rangeInstanceId || meta?.range_instance_id === rangeInstanceId));

  const [serversById, volumesById, allServers, allVolumes, floatingIps, routers, subnets, secgroups, networks, ports] = await Promise.all([
    Promise.all(hostIds.map((id) => client.getServer(id, region))),
    Promise.all(diskIds.map((id) => client.getVolume(id, region))),
    rangeInstanceId ? client.listServers({}, region) : Promise.resolve([]),
    rangeInstanceId
      ? client.listVolumes({}, region).catch((error) => {
          if (error instanceof OpenStackRequestError && error.code === 'ENDPOINT_NOT_FOUND') return [];
          throw error;
        })
      : Promise.resolve([]),
    floatingIpIds.length || rangeInstanceId ? client.listFloatingIps({}, region) : Promise.resolve([]),
    routerIds.length || rangeInstanceId ? client.listRouters({}, region) : Promise.resolve([]),
    subnetIds.length || rangeInstanceId ? client.listSubnets({}, region) : Promise.resolve([]),
    sgIds.length || rangeInstanceId ? client.listSecurityGroups({}, region) : Promise.resolve([]),
    networkIds.length || rangeInstanceId ? client.listNetworks({}, region) : Promise.resolve([]),
    portIds.length || rangeInstanceId ? client.listPorts({}, region) : Promise.resolve([]),
  ]);

  for (const s of serversById) if (s) residual.add(`ecs:${s.id}`);
  for (const s of allServers) if (matchesMeta(s.metadata)) residual.add(`ecs:${s.id}`);
  for (const v of volumesById) if (v) residual.add(`disk:${v.id}`);
  for (const v of allVolumes) if (matchesMeta(v.metadata)) residual.add(`disk:${v.id}`);
  const collect = (items: Array<{ id: string; tags?: string[]; description?: string }>, knownIds: string[], prefix: string) => {
    for (const item of items) if (knownIds.includes(item.id) || matchesMarker(item.tags, item.description)) residual.add(`${prefix}:${item.id}`);
  };
  collect(floatingIps, floatingIpIds, 'eip');
  collect(routers, routerIds, 'router');
  collect(subnets, subnetIds, 'vswitch');
  collect(secgroups, sgIds, 'security_group');
  collect(networks, networkIds, 'vpc');
  collect(ports, portIds, 'port');

  if (summary.retiredResources) {
    for (const item of await findOpenStackResidualResources({ ...summary.retiredResources, retiredResources: null }, account, rangeInstanceId)) {
      residual.add(item);
    }
  }
  return [...residual];
}

export async function findResidualCloudResources(
  resourceSummary: RangeResourceSummary | null,
  runtimeConfig: DestroyRuntimeConfig,
  rpc: AliyunRpcExecutor,
  rangeInstanceId?: string,
): Promise<string[]> {
  if (!resourceSummary || resourceSummary.mode === 'dry-run') return [];
  if (runtimeConfig.provider === 'openstack') {
    return findOpenStackResidualResources(resourceSummary, runtimeConfig as ResolvedProvisioningRuntimeConfig, rangeInstanceId);
  }
  const regionId = runtimeConfig.defaultRegion;
  const frozen = isFrozenAliyunInventory(resourceSummary, runtimeConfig);
  const residualResources: string[] = [];

  const vpcId = resourceSummary.vpcId?.trim();
  if (vpcId && (await checkVpcExists(vpcId, runtimeConfig, regionId, rpc, frozen))) residualResources.push(`vpc:${vpcId}`);

  const checks: Array<() => Promise<string[]>> = [];
  for (const subnetId of new Set(Object.values(resourceSummary.subnetIds ?? {}).filter(Boolean))) {
    checks.push(async () => ((await checkVSwitchExists(subnetId, runtimeConfig, regionId, rpc, frozen)) ? [`vswitch:${subnetId}`] : []));
  }
  checks.push(async () => {
    const existing = await findExistingBatchIds(
      'DescribeInstances',
      'InstanceIds',
      'Instances',
      'Instance',
      'InstanceId',
      Object.values(resourceSummary.hostIds ?? {}).filter(Boolean),
      runtimeConfig,
      regionId,
      rpc,
    );
    return existing.map((id) => `instance:${id}`);
  });
  checks.push(async () =>
    (await findExistingBatchIds('DescribeDisks', 'DiskIds', 'Disks', 'Disk', 'DiskId', inventoryDiskIds(resourceSummary), runtimeConfig, regionId, rpc)).map((id) => `disk:${id}`),
  );
  for (const id of new Set(Object.values(resourceSummary.secondaryNetworkInterfaceIds ?? {}).filter(Boolean))) {
    checks.push(async () => {
      const exists = await checkSingleAliyunResource({
        service: 'ecs',
        action: 'DescribeNetworkInterfaces',
        paramKey: 'NetworkInterfaceId.1',
        collection: 'NetworkInterfaceSets',
        item: 'NetworkInterfaceSet',
        field: 'NetworkInterfaceId',
        pageSize: '100',
        id,
        runtimeConfig,
        regionId,
        rpc,
      });
      return exists ? [`eni:${id}`] : [];
    });
  }
  for (const id of new Set(Object.values(resourceSummary.natGatewayIds ?? {}).filter(Boolean))) {
    checks.push(async () => {
      const exists = await checkSingleAliyunResource({
        service: 'vpc',
        action: 'DescribeNatGateways',
        paramKey: 'NatGatewayId',
        collection: 'NatGateways',
        item: 'NatGateway',
        field: 'NatGatewayId',
        pageSize: '50',
        id,
        runtimeConfig,
        regionId,
        rpc,
      });
      return exists ? [`nat:${id}`] : [];
    });
  }
  for (const [field, kind] of [['securityGroupIds', 'security_group'], ['networkAclIds', 'network_acl'], ['snatEntryIds', 'snat_entry'], ['dnatEntryIds', 'dnat_entry']] as const) {
    for (const id of new Set(Object.values(resourceSummary[field] ?? {}).filter(Boolean))) {
      checks.push(async () => ((await checkAliyunRecordedNetworkResource(kind, id, runtimeConfig, regionId, rpc)) ? [`${kind}:${id}`] : []));
    }
  }
  for (const id of new Set([resourceSummary.eipAllocationId, ...Object.values(resourceSummary.eipAllocationIds ?? {})].filter((v): v is string => Boolean(v)))) {
    checks.push(async () => {
      const exists = await checkSingleAliyunResource({
        service: 'vpc',
        action: 'DescribeEipAddresses',
        paramKey: 'AllocationId',
        collection: 'EipAddresses',
        item: 'EipAddress',
        field: 'AllocationId',
        pageSize: '100',
        id,
        runtimeConfig,
        regionId,
        rpc,
      });
      return exists ? [`eip:${id}`] : [];
    });
  }

  const results: string[][] = new Array(checks.length);
  let index = 0;
  const outcomes = await Promise.allSettled(
    Array.from({ length: Math.min(4, checks.length) }, async () => {
      while (index < checks.length) {
        const current = index++;
        results[current] = await checks[current]();
      }
    }),
  );
  const failed = outcomes.find((o): o is PromiseRejectedResult => o.status === 'rejected');
  if (failed) throw failed.reason;
  residualResources.push(...results.flat());

  if (resourceSummary.retiredResources) {
    residualResources.push(...(await findResidualCloudResources({ ...resourceSummary.retiredResources, retiredResources: null }, runtimeConfig, rpc)));
  }
  return residualResources;
}

async function findExistingBatchIds(
  action: 'DescribeInstances' | 'DescribeDisks', paramKey: 'InstanceIds' | 'DiskIds',
  collection: 'Instances' | 'Disks', item: 'Instance' | 'Disk', field: 'InstanceId' | 'DiskId',
  ids: string[], runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string, rpc: AliyunRpcExecutor,
): Promise<string[]> {
  if (!ids.length) return [];
  const unique = [...new Set(ids)];
  const existing: string[] = [];
  for (let offset = 0; offset < unique.length; offset += 100) {
    const requested = unique.slice(offset, offset + 100);
    const payload = await rpc<Record<string, any>>({
      endpoint: `ecs.${regionId}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action,
      accessKeyId: runtimeConfig.accessKeyId, accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: { RegionId: regionId, [paramKey]: JSON.stringify(requested), PageSize: '100', PageNumber: '1' },
    });
    existing.push(...readVerificationPage(payload, payload[collection]?.[item], field, requested).map((row) => row[field]));
  }
  return existing;
}

async function checkSingleAliyunResource(params: {
  service: 'ecs' | 'vpc'; action: string; paramKey: string; collection: string; item: string; field: string;
  pageSize: string; id: string; runtimeConfig: { accessKeyId: string; accessKeySecret: string }; regionId: string; rpc: AliyunRpcExecutor;
}): Promise<boolean> {
  const payload = await params.rpc<Record<string, any>>({
    endpoint: `${params.service}.${params.regionId}.aliyuncs.com`,
    version: params.service === 'ecs' ? ALICLOUD_ECS_API_VERSION : ALICLOUD_VPC_API_VERSION,
    action: params.action, accessKeyId: params.runtimeConfig.accessKeyId, accessKeySecret: params.runtimeConfig.accessKeySecret,
    parameters: { RegionId: params.regionId, [params.paramKey]: params.id, PageSize: params.pageSize, PageNumber: '1' },
  });
  return readVerificationPage(payload, payload[params.collection]?.[params.item], params.field, [params.id]).length > 0;
}

async function checkVpcExists(
  vpcId: string, runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string,
  rpc: AliyunRpcExecutor, hasFrozenInventory = false,
): Promise<boolean> {
  let payload: { RequestId?: string; VpcId?: string; RegionId?: string; Code?: unknown };
  try {
    payload = await rpc<typeof payload>({
      endpoint: `vpc.${regionId}.aliyuncs.com`, version: ALICLOUD_VPC_API_VERSION, action: 'DescribeVpcAttribute',
      accessKeyId: runtimeConfig.accessKeyId, accessKeySecret: runtimeConfig.accessKeySecret,
      parameters: { RegionId: regionId, VpcId: vpcId },
    });
  } catch (error) {
    if (
      hasFrozenInventory && /^vpc-[a-zA-Z0-9]+$/.test(vpcId) && error instanceof AliyunVerificationRequestError &&
      error.requestId && error.action === 'DescribeVpcAttribute' &&
      ((error.status === 400 && error.code === 'Forbidden.VpcNotFound') || (error.status === 404 && error.code === 'InvalidVpcId.NotFound'))
    ) return false;
    throw error;
  }

  const validReceipt = Boolean(payload) && !payload.Code && typeof payload.RequestId === 'string' && REQUEST_ID_RE.test(payload.RequestId);
  const validRegion = payload.RegionId === undefined || payload.RegionId === '' || payload.RegionId === regionId;
  if (validReceipt && validRegion && hasFrozenInventory && /^vpc-[a-zA-Z0-9]+$/.test(vpcId) && (!payload.VpcId || payload.VpcId === '')) {
    return findVpcInCompleteRegionalInventory(vpcId, runtimeConfig, regionId, rpc);
  }
  if (!validReceipt || !validRegion || payload.VpcId !== vpcId) {
    const safe = (v: unknown) => v === undefined ? 'missing' : v === '' ? 'empty' : typeof v === 'string' && REQUEST_ID_RE.test(v) ? v : 'invalid';
    throw new Error(
      `Cloud VPC destroy verification returned an unexpected resource identity (`
      + `expectedVpcId=${safe(vpcId)}, VpcId=${safe(payload?.VpcId)}, `
      + `RegionId=${safe(payload?.RegionId)}, RequestId=${safe(payload?.RequestId)})`,
    );
  }
  return true;
}

async function findVpcInCompleteRegionalInventory(
  vpcId: string, runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string, rpc: AliyunRpcExecutor,
): Promise<boolean> {
  const snapshot = async () => {
    const ids = new Set<string>();
    const counts: number[] = [];
    let queriedPages = 0;
    for (const isDefault of ['true', 'false']) {
      let total: number | null = null;
      const categoryIds = new Set<string>();
      for (let pageNumber = 1; ; pageNumber += 1) {
        if (++queriedPages > 50) throw new Error('Cloud VPC inventory exceeds the complete verification page limit');
        const payload = await rpc<Record<string, unknown>>({
          endpoint: `vpc.${regionId}.aliyuncs.com`, version: ALICLOUD_VPC_API_VERSION, action: 'DescribeVpcs', ...runtimeConfig,
          parameters: { RegionId: regionId, IsDefault: isDefault, PageSize: '50', PageNumber: String(pageNumber) },
        });
        const rows = readRecord(payload.Vpcs)?.Vpc;
        if (
          payload.Code || typeof payload.RequestId !== 'string' || !REQUEST_ID_RE.test(payload.RequestId) ||
          !Number.isInteger(payload.TotalCount) || Number(payload.TotalCount) < 0 || Number(payload.TotalCount) > 2500 ||
          payload.PageNumber !== pageNumber || payload.PageSize !== 50 || !Array.isArray(rows) ||
          (payload.NextToken !== undefined && payload.NextToken !== '') || (total !== null && total !== payload.TotalCount)
        ) throw new Error('Cloud VPC inventory pagination is incomplete or changed during verification');
        total = Number(payload.TotalCount);
        if (rows.length !== Math.min(50, Math.max(0, total - (pageNumber - 1) * 50))) {
          throw new Error('Cloud VPC inventory pagination is incomplete or changed during verification');
        }
        for (const value of rows) {
          const row = readRecord(value);
          if (
            !row || typeof row.VpcId !== 'string' || !/^vpc-[a-zA-Z0-9]+$/.test(row.VpcId) ||
            categoryIds.has(row.VpcId) || (row.RegionId !== undefined && row.RegionId !== '' && row.RegionId !== regionId)
          ) throw new Error('Cloud VPC inventory contains an invalid, duplicated or foreign-region identity');
          categoryIds.add(row.VpcId);
          ids.add(row.VpcId);
        }
        if (categoryIds.size === total) break;
      }
      counts.push(total!);
    }
    return JSON.stringify({ counts, ids: [...ids].sort() });
  };
  const first = await snapshot();
  if (first !== (await snapshot())) throw new Error('Cloud VPC inventory changed between complete verification reads');
  return (JSON.parse(first) as { ids: string[] }).ids.includes(vpcId);
}

async function checkVSwitchExists(
  vSwitchId: string, runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string,
  rpc: AliyunRpcExecutor, hasFrozenInventory = false,
): Promise<boolean> {
  try {
    return await checkSingleAliyunResource({
      service: 'vpc', action: 'DescribeVSwitches', paramKey: 'VSwitchId', collection: 'VSwitches',
      item: 'VSwitch', field: 'VSwitchId', pageSize: '50', id: vSwitchId, runtimeConfig, regionId, rpc,
    });
  } catch (error) {
    if (
      hasFrozenInventory && /^vsw-[a-zA-Z0-9]+$/.test(vSwitchId) && error instanceof AliyunVerificationRequestError &&
      error.requestId && error.action === 'DescribeVSwitches' && error.status === 404 && error.code === 'InvalidVSwitchId.NotFound'
    ) return false;
    throw error;
  }
}

async function checkAliyunRecordedNetworkResource(
  kind: 'security_group' | 'network_acl' | 'snat_entry' | 'dnat_entry',
  recordedId: string, runtimeConfig: { accessKeyId: string; accessKeySecret: string }, regionId: string, rpc: AliyunRpcExecutor,
): Promise<boolean> {
  const spec = {
    security_group: {
      service: 'ecs', action: 'DescribeSecurityGroups', collection: 'SecurityGroups',
      item: 'SecurityGroup', field: 'SecurityGroupId', prefix: 'sg', parent: null,
    },
    network_acl: {
      service: 'vpc', action: 'DescribeNetworkAcls', collection: 'NetworkAcls',
      item: 'NetworkAcl', field: 'NetworkAclId', prefix: 'nacl', parent: null,
    },
    snat_entry: {
      service: 'vpc', action: 'DescribeSnatTableEntries', collection: 'SnatTableEntries',
      item: 'SnatTableEntry', field: 'SnatEntryId', prefix: 'snat', parent: 'SnatTableId',
    },
    dnat_entry: {
      service: 'vpc', action: 'DescribeForwardTableEntries', collection: 'ForwardTableEntries',
      item: 'ForwardTableEntry', field: 'ForwardEntryId', prefix: 'fwd', parent: 'ForwardTableId',
    },
  }[kind];
  const parts = recordedId.split(':');
  const id = parts.at(-1)!;
  if (
    parts.length > 2 || !new RegExp(`^${spec.prefix}-[a-zA-Z0-9]+$`).test(id) || (!spec.parent && parts.length !== 1) ||
    (spec.parent && parts.length === 2 && !new RegExp(`^${kind === 'snat_entry' ? 'stb' : 'ftb'}-[a-zA-Z0-9]+$`).test(parts[0]))
  ) throw new Error('Cloud network verification requires an exact recorded resource and parent identity');

  const parameters: Record<string, string> = { RegionId: regionId, [spec.field]: id, PageSize: '50', PageNumber: '1' };
  if (spec.parent && parts.length === 2) parameters[spec.parent] = parts[0];
  let payload: Record<string, any>;
  try {
    payload = await rpc({
      endpoint: `${spec.service}.${regionId}.aliyuncs.com`,
      version: spec.service === 'ecs' ? ALICLOUD_ECS_API_VERSION : ALICLOUD_VPC_API_VERSION,
      action: spec.action, ...runtimeConfig, parameters,
    });
  } catch (error) {
    if (
      error instanceof AliyunVerificationRequestError && error.requestId && error.action === spec.action && [400, 404].includes(error.status) &&
      (error.code === `Invalid${spec.field}.NotFound` || (spec.parent && parts.length === 2 && error.code === `Invalid${spec.parent}.NotFound`))
    ) return false;
    throw error;
  }
  const numeric = (v: unknown) =>
    (typeof v === 'number' || typeof v === 'string') && /^\d+$/.test(String(v)) && Number.isSafeInteger(Number(v)) ? Number(v) : NaN;
  const rows = Array.isArray(payload[spec.collection]) ? payload[spec.collection] : payload[spec.collection]?.[spec.item];
  const checked = readVerificationPage(
    { ...payload, TotalCount: numeric(payload.TotalCount), PageNumber: numeric(payload.PageNumber), PageSize: numeric(payload.PageSize) },
    rows, spec.field, [id],
  );
  if (
    checked.some(
      (row) =>
        (spec.parent && row[spec.parent] !== undefined && row[spec.parent] !== parameters[spec.parent]) ||
        (row.RegionId !== undefined && row.RegionId !== regionId),
    )
  ) {
    throw new Error('Cloud network verification returned a foreign region or parent identity');
  }
  return checked.length > 0;
}

function readRangeCreationReceipt(message: string | null): RangeResourceCreatedEvent[] | null {
  try {
    const resources: unknown = JSON.parse(message ?? '').resources;
    return Array.isArray(resources) && resources.every((r) => validRangeResourceCreatedEvent(r, 'alibaba_cloud')) ? (resources as RangeResourceCreatedEvent[]) : null;
  } catch {
    return null;
  }
}

export async function verifyAlibabaUnknownApplyAbsent(params: {
  prisma: PrismaService;
  instance: RangeInstanceRecord;
  job: ProvisionJobRecord;
  account: ResolvedProvisioningRuntimeConfig;
  intent: Parameters<NonNullable<RangeProvisionDestroyInput['verifyUnresolvedApplyAbsence']>>[0];
  signal?: AbortSignal;
  ownsClaim: (job: ProvisionJobRecord) => Promise<boolean>;
  findResidual: (summary: RangeResourceSummary | null, account: DestroyRuntimeConfig) => Promise<string[]>;
  rpc: AliyunRpcExecutor;
}): Promise<void> {
  const { prisma, instance, job, account, intent, signal, ownsClaim, findResidual, rpc } = params;
  const summary = instance.resourceSummary;
  const source = (await prisma.provisionJob.findUnique({ where: { id: intent.sourceProvisionJobId } })) as unknown as ProvisionJobRecord | null;
  const submittedAt = Date.parse(intent.submittedAt);
  const originalApply =
    Number.isFinite(submittedAt) && source &&
    (((source.retryCount ?? 0) === 0 && source.startedAt && source.startedAt.getTime() <= submittedAt) ||
      (await prisma.provisionJobStepLog.findMany({ where: { jobId: source.id }, orderBy: { createdAt: 'asc' } })).some(
        (log) => log.jobId === source.id && log.stepName === 'tofu_apply' && log.startedAt && log.startedAt.getTime() <= submittedAt && !log.message?.startsWith('Dry-run'),
      ));
  if (
    !summary || !isFrozenAliyunInventory(summary, account) || !summary.vpcId || !instance.cloudWorkspaceId ||
    !source || source.rangeInstanceId !== instance.id || source.cloudWorkspaceId !== instance.cloudWorkspaceId ||
    !isProvisionResourceCreationJob(source) || !source.startedAt || !Number.isFinite(submittedAt) || !originalApply ||
    (source.jobType === 'update' && source.topologySnapshot?.operation !== 'update') ||
    !intent.hostKeys.length || new Set(intent.hostKeys).size !== intent.hostKeys.length
  ) {
    throw new Error('Alibaba unknown apply absence requires the original job, frozen account and complete host/disk inventory');
  }

  const missing = intent.hostKeys.filter((k) => !summary.hostIds?.[k] || summary.diskInventoryHostIds?.[k] !== summary.hostIds[k] || !summary.systemDiskIds?.[k]);
  let checkUnrecordedComputeResources = false;
  if (missing.length) {
    const logs = (await prisma.provisionJobStepLog.findMany({ where: { jobId: source.id }, orderBy: { createdAt: 'asc' } }))
      .filter((log) => log.jobId === source.id && log.cloudWorkspaceId === source.cloudWorkspaceId);
    const firstCreate = source.jobType === 'create' && (source.retryCount ?? 0) === 0;
    const failedApplies = logs.filter((log) => log.stepName === 'tofu_apply' && log.status === 'failed');
    const originalCreate =
      firstCreate &&
      (source.status === 'failed' ||
        (source.status === 'running' && job.id === source.id && job.startedAt?.getTime() === source.startedAt.getTime()));
    const submissionFailures = failedApplies.filter((log) => log.startedAt && log.startedAt.getTime() <= submittedAt && log.finishedAt && log.finishedAt.getTime() >= submittedAt);
    const rejectedCloudInit =
      firstCreate &&
      source.status === 'failed' &&
      failedApplies.some((log) => /\bCode:\s*ImageNotSupportCloudInit(?:\\n|\s|$)/.test(log.stdoutExcerpt ?? ''));
    const nativeReceipts = logs
      .filter((log) => log.stepName === 'range_resource_creation_receipt' && log.status === 'succeeded')
      .map((log) => readRangeCreationReceipt(log.message));

    for (const key of missing) {
      const address = aliyunRangeHostAddress(key);
      const noPhysicalReceipt = !summary.hostIds?.[key] && !summary.systemDiskIds?.[key] && !summary.diskInventoryHostIds?.[key] &&
        nativeReceipts.every((receipts) => receipts && !receipts.some((r) => r.address === address));
      if (originalCreate && noPhysicalReceipt) {
        const duplicateIpFailure =
          missing.length === 1 &&
          submissionFailures.some((log) =>
            /\bCode:\s*InvalidPrivateIpAddress\.Duplicated(?:\\[nr]|\s|$)/.test(`${log.stdoutExcerpt ?? ''}\n${log.stderrExcerpt ?? ''}`),
          );
        if (duplicateIpFailure) {
          checkUnrecordedComputeResources = true;
          continue;
        }
        const stockRejected =
          intent.newHostKeys?.includes(key) &&
          submissionFailures.some((log) => hasAliyunRangeStockRejection(log.stdoutExcerpt ?? '', address, account.defaultRegion, submittedAt));
        if (stockRejected) {
          continue;
        }
      }
      const hosts = source.topologySnapshot?.compiledProvisionSpec?.hosts;
      if (!rejectedCloudInit || !Array.isArray(hosts)) throw new Error('Alibaba missing hosts have no definitive creation rejection evidence');
      const frozen = hosts.filter((h: any) => h?.key === key);
      if (summary.hostIds?.[key] || summary.systemDiskIds?.[key] || frozen.length !== 1 || !frozen[0].dns || typeof frozen[0].imageId !== 'string') {
        throw new Error('Alibaba missing host has incomplete physical inventory or frozen DNS image identity');
      }
      const response = await rpc<Record<string, any>>({
        endpoint: `ecs.${account.defaultRegion}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION, action: 'DescribeImages',
        accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
        parameters: { RegionId: account.defaultRegion, ImageId: frozen[0].imageId, Status: 'ALL', PageNumber: '1', PageSize: '100' },
      });
      const images = readVerificationPage(response, response.Images?.Image, 'ImageId', [frozen[0].imageId]) as Record<string, unknown>[];
      if (
        response.TotalCount !== 1 ||
        images.length !== 1 ||
        images[0].ImageId !== frozen[0].imageId ||
        images[0].Status !== 'Available' ||
        images[0].IsSupportCloudinit !== false
      ) {
        throw new Error('Alibaba original image does not prove its userdata creation request was rejected');
      }
    }
  }

  if (Object.values(summary.unverifiedDiskIds ?? {}).length || inventoryDiskIds(summary).some((id) => !summary.diskOwnershipProofs?.[id])) {
    throw new Error('Alibaba unknown apply disk ownership evidence is incomplete');
  }
  const ledger = await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } });
  const billableIds = [
    ...Object.values(summary.hostIds ?? {}), ...inventoryDiskIds(summary), ...Object.values(summary.natGatewayIds ?? {}),
    ...(summary.eipAllocationId ? [summary.eipAllocationId] : []), ...Object.values(summary.eipAllocationIds ?? {}),
  ];
  const matchesOwnerAccount = (row: (typeof ledger)[number]) =>
    row.cloudProvider === account.provider && row.cloudAccountUid === account.accountUid &&
    row.regionId === account.defaultRegion && row.ownerUserId === instance.ownerUserId;
  if (billableIds.some((id) => !ledger.some((row) => row.cloudResourceId === id && matchesOwnerAccount(row)))) {
    throw new Error('Alibaba unknown apply billing inventory is incomplete');
  }
  const eipIds = new Set([summary.eipAllocationId, ...Object.values(summary.eipAllocationIds ?? {})].filter(Boolean));
  for (const row of ledger.filter((r) => !r.releasedAt && !['image', 'snapshot'].includes(r.cloudResourceType))) {
    if (row.rangeInstanceId !== instance.id || !matchesOwnerAccount(row)) throw new Error('Alibaba unknown apply ledger differs from its original owner or account');
    if (!['ecs', 'disk', 'eip', 'nat_gateway', 'snat_entry', 'dnat_entry'].includes(row.cloudResourceType)) {
      throw new Error('Alibaba unknown apply ledger has an unsupported resource type');
    }
    if (row.cloudResourceType === 'eip') eipIds.add(row.cloudResourceId);
    if (
      (row.cloudResourceType === 'disk' && !inventoryDiskIds(summary).includes(row.cloudResourceId)) ||
      (row.cloudResourceType === 'ecs' && !Object.values(summary.hostIds ?? {}).includes(row.cloudResourceId)) ||
      (row.cloudResourceType === 'nat_gateway' && !Object.values(summary.natGatewayIds ?? {}).includes(row.cloudResourceId))
    ) throw new Error('Alibaba unknown apply ledger has resources outside its recorded inventory');
  }

  const assertCurrent = async () => {
    signal?.throwIfAborted();
    if (!(await ownsClaim(job))) throw new Error('Range absence recovery claim is no longer active');
  };
  for (let round = 0; round < 2; round++) {
    await assertCurrent();
    if ((await findResidual(summary, account)).length) throw new Error('Alibaba original tracked resources remain; preserve unknown apply evidence');
    if (checkUnrecordedComputeResources) {
      await assertCurrent();
      await assertAlibabaTaggedComputeResourcesAbsent(instance.id, account, rpc);
    }
    let total: number | null = null;
    const seen = new Set<string>();
    for (let page = 1; ; page++) {
      if (page > 50) throw new Error('Alibaba regional EIP inventory exceeds complete recovery bound');
      await assertCurrent();
      const payload = await rpc<Record<string, unknown>>({
        endpoint: `vpc.${account.defaultRegion}.aliyuncs.com`, version: ALICLOUD_VPC_API_VERSION, action: 'DescribeEipAddresses',
        accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
        parameters: { RegionId: account.defaultRegion, PageSize: '50', PageNumber: String(page) },
      });
      const rows = readRecord(payload.EipAddresses)?.EipAddress;
      if (
        !payload.RequestId || typeof payload.RequestId !== 'string' || !REQUEST_ID_RE.test(payload.RequestId) ||
        !Number.isSafeInteger(payload.TotalCount) || Number(payload.TotalCount) < 0 || Number(payload.TotalCount) > 2500 ||
        payload.PageNumber !== page || payload.PageSize !== 50 || !Array.isArray(rows) ||
        (payload.NextToken !== undefined && payload.NextToken !== '') || (total !== null && payload.TotalCount !== total)
      ) throw new Error('Alibaba regional EIP recovery receipt is incomplete or changed');
      total = Number(payload.TotalCount);
      if (rows.length !== Math.min(50, Math.max(0, total - (page - 1) * 50))) throw new Error('Alibaba regional EIP recovery pagination is incomplete');
      for (const raw of rows) {
        const row = readRecord(raw);
        if (
          !row || typeof row.AllocationId !== 'string' || !/^eip-[a-zA-Z0-9]+$/.test(row.AllocationId) ||
          seen.has(row.AllocationId) || typeof row.Name !== 'string' || (row.RegionId !== undefined && row.RegionId !== account.defaultRegion)
        ) throw new Error('Alibaba regional EIP recovery returned malformed or foreign identities');
        seen.add(row.AllocationId);
        const rawTags = readRecord(row.Tags)?.Tag;
        if (rawTags !== undefined && !Array.isArray(rawTags)) throw new Error('Alibaba regional EIP recovery tags are malformed');
        const tags: Record<string, string> = Object.create(null);
        for (const rawTag of rawTags ?? []) {
          const tag = readRecord(rawTag);
          if (!tag || typeof tag.Key !== 'string' || !tag.Key || typeof tag.Value !== 'string' || Object.hasOwn(tags, tag.Key)) {
            throw new Error('Alibaba regional EIP recovery tags are malformed');
          }
          tags[tag.Key] = tag.Value;
        }
        if (
          eipIds.has(row.AllocationId) || tags.RangeInstanceId === instance.id || tags.range_instance_id === instance.id ||
          (intent.eipNames.includes(row.Name) && !(await isEipRecordedForAnotherRange(prisma, row.AllocationId, tags, instance, account)))
        ) throw new Error('Alibaba original EIP candidate remains; preserve unknown apply evidence');
      }
      if (seen.size === total) break;
    }
  }
  await assertCurrent();
}

async function assertAlibabaTaggedComputeResourcesAbsent(rangeInstanceId: string, account: ResolvedProvisioningRuntimeConfig, rpc: AliyunRpcExecutor): Promise<void> {
  const request = {
    endpoint: `ecs.${account.defaultRegion}.aliyuncs.com`, version: ALICLOUD_ECS_API_VERSION,
    accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret,
    parameters: { RegionId: account.defaultRegion, 'Tag.1.Key': 'RangeInstanceId', 'Tag.1.Value': rangeInstanceId, PageNumber: '1', PageSize: '100' },
  };
  const [instances, disks] = await Promise.all([
    rpc<{ Instances?: { Instance?: unknown } }>({ ...request, action: 'DescribeInstances' }),
    rpc<{ Disks?: { Disk?: unknown } }>({ ...request, action: 'DescribeDisks' }),
  ]);
  readVerificationPage(instances, instances.Instances?.Instance, 'InstanceId', []);
  readVerificationPage(disks, disks.Disks?.Disk, 'DiskId', []);
}

async function isEipRecordedForAnotherRange(
  prisma: PrismaService, id: string, tags: Record<string, string>, current: RangeInstanceRecord, account: ResolvedProvisioningRuntimeConfig,
): Promise<boolean> {
  const rangeId = tags.RangeInstanceId;
  if (!rangeId || rangeId === current.id || (tags.range_instance_id && tags.range_instance_id !== rangeId)) return false;
  const other = (await prisma.rangeInstance.findUnique({ where: { id: rangeId } })) as unknown as RangeInstanceRecord | null;
  const bound = other?.resourceSummary?.executionContext;
  if (
    !other || other.cloudWorkspaceId !== current.cloudWorkspaceId || other.cloudProvider !== account.provider ||
    !bound || bound.provider !== account.provider || bound.cloudAccountUid !== account.accountUid ||
    bound.regionId !== account.defaultRegion || !bound.cloudAccountContextId || !bound.zoneId
  ) return false;

  const expected = {
    CreatedBy: 'cyber-range-platform', PlatformManaged: 'true', CloudProvider: 'alibaba_cloud',
    CloudAccountUid: account.accountUid, CloudAccountContextId: bound.cloudAccountContextId,
    PlatformResourceType: 'eip', PlatformScope: other.ownerUserId ? 'user' : 'platform',
    ...(other.ownerUserId ? { PlatformUserId: other.ownerUserId } : {}),
  };
  if (Object.entries(expected).some(([k, v]) => tags[k] !== v) || (!other.ownerUserId && tags.PlatformUserId)) return false;

  const rows = await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: other.id }, orderBy: { createdAt: 'desc' } });
  const ledger = rows.find(
    (row) =>
      row.cloudWorkspaceId === current.cloudWorkspaceId && row.rangeInstanceId === other.id &&
      row.cloudProvider === account.provider && row.cloudAccountUid === account.accountUid &&
      row.regionId === account.defaultRegion && row.cloudResourceType === 'eip' && row.cloudResourceId === id &&
      !row.releasedAt && row.ownerUserId === other.ownerUserId && row.billingScope === expected.PlatformScope,
  );
  if (!ledger?.sourceProvisionJobId || !tags.PlatformCreateJobId) return false;
  for (const jobId of new Set([ledger.sourceProvisionJobId, tags.PlatformCreateJobId])) {
    const source = (await prisma.provisionJob.findUnique({ where: { id: jobId } })) as unknown as ProvisionJobRecord | null;
    if (
      !source || source.rangeInstanceId !== other.id || source.cloudWorkspaceId !== current.cloudWorkspaceId ||
      !source.startedAt || !isProvisionResourceCreationJob(source) ||
      (source.jobType === 'update' && source.topologySnapshot?.operation !== 'update')
    ) return false;
  }
  return true;
}

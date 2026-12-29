import { BadGatewayException, ConflictException } from '@nestjs/common';
import type { BillingLedgerResourceRecord, BillingLedgerResourceType, RangeInstanceRecord, RangeResourceSummary } from './admin-record.types';
import type { PrismaDb } from '../database/admin-transactions.service';
import { isOpenStackIdentifier } from './openstack-types';
import { createOpenStackClientForProvisioning } from '../provisioning/openstack-flavor-scheduler';
import type { SystemCloudAccountContext } from './system-config.service';

const kinds = { ecs: 'ecs', disk: 'disk', eip: 'eip', nat_gateway: 'nat' } as const;
type SupportedType = keyof typeof kinds;
type RecordedResource = { cloudResourceType: SupportedType; cloudResourceId: string; sources: Array<'inventory' | 'ledger'>; ledgerIds: string[]; exists: boolean };
function fail(): never { throw new ConflictException('Recorded cloud resource evidence differs from its frozen instance ownership or account'); }
function object(value: unknown): Record<string, any> { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(); return value as Record<string, any>; }
function identity(value: unknown): string {
  if (typeof value !== 'string' || !isOpenStackIdentifier(value)) fail();
  return value;
}
function sameWorkspace(a: { cloudWorkspaceId?: string }, b: { cloudWorkspaceId?: string }) { return (a.cloudWorkspaceId ?? 'legacy-unbound') === (b.cloudWorkspaceId ?? 'legacy-unbound'); }

export async function readOpenStackSingleRecordedResourceStatus(
  instance: RangeInstanceRecord,
  account: SystemCloudAccountContext,
  prisma: PrismaDb,
) {
  const config = instance.singleInstanceConfig;
  if (
    account.provider !== 'openstack' ||
    !account.accountUidResolved ||
    !account.providerConfig ||
    instance.instanceMode !== 'single' ||
    instance.cloudProvider !== 'openstack' ||
    !config ||
    config.executionBackend !== 'opentofu' ||
    config.cloudAccountContextId !== account.cloudAccountContextId ||
    config.cloudAccountUid !== account.accountUid ||
    config.regionId !== account.defaultRegion
  ) {
    fail();
  }
  const contextMatches = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const context = value as Record<string, unknown>;
    return (
      context.provider === 'openstack' &&
      context.cloudAccountContextId === config.cloudAccountContextId &&
      context.cloudAccountUid === config.cloudAccountUid &&
      context.regionId === config.regionId
    );
  };
  const rows = await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } }) as unknown as BillingLedgerResourceRecord[];
  for (const row of rows) {
    if (
      !sameWorkspace(row, instance) ||
      row.rangeInstanceId !== instance.id ||
      row.cloudProvider !== instance.cloudProvider ||
      row.cloudAccountUid !== config.cloudAccountUid ||
      row.regionId !== config.regionId ||
      row.ownerUserId !== instance.ownerUserId ||
      row.singleInstanceBatchId !== (instance.singleInstanceBatchId ?? null) ||
      row.billingScope !== (instance.ownerUserId ? 'user' : 'platform')
    ) {
      fail();
    }
    for (const [key, expected] of Object.entries({
      CloudAccountContextId: config.cloudAccountContextId,
      CloudAccountUid: config.cloudAccountUid,
      RangeInstanceId: instance.id,
    })) {
      if (row.tagsSnapshot[key] !== undefined && row.tagsSnapshot[key] !== expected) fail();
    }
  }
  const resources = new Map<string, RecordedResource>();
  const unverifiedDisks = new Set<string>();
  const add = (type: SupportedType, value: unknown, source: 'inventory' | 'ledger', ledgerId?: string) => {
    const id = identity(value);
    const key = `${type}:${id}`;
    const record = resources.get(key) ?? {
      cloudResourceType: type,
      cloudResourceId: id,
      sources: [],
      ledgerIds: [],
      exists: false,
    };
    if (!record.sources.includes(source)) record.sources.push(source);
    if (ledgerId && !record.ledgerIds.includes(ledgerId)) record.ledgerIds.push(ledgerId);
    resources.set(key, record);
  };
  const seen = new Set<RangeResourceSummary>();
  const inventory = (summary: RangeResourceSummary | null | undefined, depth = 0) => {
    if (!summary) return;
    if (seen.has(summary) || depth > 8 || !contextMatches(summary.executionContext)) fail();
    seen.add(summary);
    const map = (value: unknown) =>
      value == null ? [] : Object.values(object(value)).filter(Boolean).map((id) => identity(id));
    const unverified = map(summary.unverifiedDiskIds);
    for (const id of unverified) unverifiedDisks.add(id);
    for (const id of map(summary.hostIds)) add('ecs', id, 'inventory');
    for (const id of [...map(summary.systemDiskIds), ...map(summary.dataDiskIds)]) {
      if (!unverified.includes(id)) add('disk', id, 'inventory');
    }
    for (const id of map(summary.eipAllocationIds)) add('eip', id, 'inventory');
    if (summary.eipAllocationId) add('eip', summary.eipAllocationId, 'inventory');
    for (const id of map(summary.natGatewayIds)) add('nat_gateway', id, 'inventory');
    inventory(summary.retiredResources, depth + 1);
  };
  inventory(instance.resourceSummary);
  const unsupportedLedgerResourceTypes = [
    ...new Set(rows.filter((row) => !(row.cloudResourceType in kinds)).map((row) => row.cloudResourceType)),
  ];
  for (const row of rows) {
    if (!(row.cloudResourceType in kinds)) continue;
    add(row.cloudResourceType as SupportedType, row.cloudResourceId, 'ledger', row.id);
  }
  const excludedUnverifiedDiskIds = [...unverifiedDisks].filter((id) => !resources.has(`disk:${id}`));
  try {
    const client = createOpenStackClientForProvisioning(account);
    const region = account.defaultRegion;
    const ecsIds = [...resources.values()].filter((r) => r.cloudResourceType === 'ecs').map((r) => r.cloudResourceId);
    const diskIds = [...resources.values()].filter((r) => r.cloudResourceType === 'disk').map((r) => r.cloudResourceId);
    const eipIds = [...resources.values()].filter((r) => r.cloudResourceType === 'eip').map((r) => r.cloudResourceId);
    const natIds = [...resources.values()].filter((r) => r.cloudResourceType === 'nat_gateway').map((r) => r.cloudResourceId);
    const [servers, volumes, fips, routers] = await Promise.all([
      Promise.all(ecsIds.map((id) => client.getServer(id, region))),
      Promise.all(diskIds.map((id) => client.getVolume(id, region))),
      eipIds.length ? client.listFloatingIps({}, region) : Promise.resolve([]),
      natIds.length ? client.listRouters({}, region) : Promise.resolve([]),
    ]);
    for (const server of servers) {
      if (server && resources.has(`ecs:${server.id}`)) resources.get(`ecs:${server.id}`)!.exists = true;
    }
    for (const volume of volumes) {
      if (volume && resources.has(`disk:${volume.id}`)) resources.get(`disk:${volume.id}`)!.exists = true;
    }
    for (const fip of fips) {
      if (resources.has(`eip:${fip.id}`)) resources.get(`eip:${fip.id}`)!.exists = true;
    }
    for (const router of routers) {
      if (resources.has(`nat_gateway:${router.id}`)) resources.get(`nat_gateway:${router.id}`)!.exists = true;
    }
  } catch {
    throw new BadGatewayException(
      'Recorded cloud resource query failed or returned incomplete evidence; absence is unverified',
    );
  }
  const checked = [...resources.values()];
  return {
    provider: 'openstack' as const,
    cloudAccountContextId: config.cloudAccountContextId!,
    cloudAccountUid: config.cloudAccountUid!,
    regionId: config.regionId!,
    checkedAt: new Date().toISOString(),
    coverage: 'persisted_instance_compute_resource_ids' as const,
    allKnownAbsent:
      checked.length && !excludedUnverifiedDiskIds.length && !unsupportedLedgerResourceTypes.length
        ? checked.every((row) => !row.exists)
        : null,
    resources: checked,
    evidence: [] as Array<Record<string, unknown>>,
    excludedUnverifiedDiskIds,
    unsupportedLedgerResourceTypes: unsupportedLedgerResourceTypes as BillingLedgerResourceType[],
  };
}

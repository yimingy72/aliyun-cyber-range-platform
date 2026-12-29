import fs from 'node:fs/promises';
import path from 'node:path';
import type { HostCloudReleaseDeadline, RangeInstanceRecord } from './admin-record.types';
import { isOpenStackIdentifier } from './openstack-types';
import type { NormalizedInstanceDetail } from './single-instance-execution-helpers';
import type { SystemCloudAccountContext } from './system-config.service';
import {
  assertOpenStackImagesAvailable,
  assertOpenStackNetworkAndVolumeQuotas,
  createOpenStackClientForProvisioning,
  probeOpenStackCinderAvailability,
  selectOpenStackHostFlavors,
} from '../provisioning/openstack-flavor-scheduler';
import { buildOpenStackSingleCreationIntent } from '../provisioning/renderers/openstack-opentofu-renderer';

export const OPENSTACK_BATCH_RESOURCE_TYPES = new Set([
  'openstack_networking_port_v2',
  'openstack_compute_instance_v2',
  'openstack_networking_floatingip_v2',
  'openstack_networking_floatingip_associate_v2',
]);

export type StateMember = {
  id: string;
  diskId: string;
  privateIp: string | null;
  publicIp: string | null;
  floatingIpId?: string | null;
  status: string;
  tainted: boolean;
  tags: Record<string, string>;
};

export function buildOpenStackSingleBatchMemberTargets(id: string, includeFloatingIp: boolean): string[] {
  const quoted = JSON.stringify(id);
  const targets = [
    `module.single_batch.openstack_networking_port_v2.members[${quoted}]`,
    `module.single_batch.openstack_compute_instance_v2.members[${quoted}]`,
  ];
  if (includeFloatingIp) {
    targets.push(
      `module.single_batch.openstack_networking_floatingip_v2.members[${quoted}]`,
      `module.single_batch.openstack_networking_floatingip_associate_v2.members[${quoted}]`,
    );
  }
  return targets;
}

export async function readOpenTofuJson<T>(file: string): Promise<T | null> {
  const contents = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new Error('OpenTofu workspace material cannot be read');
  });
  if (contents === null) return null;
  try {
    const value: unknown = JSON.parse(contents);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
    return value as T;
  } catch {
    throw new Error('OpenTofu workspace material is malformed');
  }
}

export async function fileExists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

export async function assertCompleteOpenTofuStateMaterial(workspace: string): Promise<void> {
  if (
    (await fileExists(path.join(workspace, 'errored.tfstate'))) ||
    (!(await fileExists(path.join(workspace, 'terraform.tfstate'))) &&
      (await fileExists(path.join(workspace, 'terraform.tfstate.backup'))))
  ) {
    throw new Error('OpenTofu workspace has unresolved durable state recovery material');
  }
}

export async function readSingleBatchOpenTofuState(params: {
  workspace: string;
  batchId: string;
  identity: { provider?: 'openstack'; ownerId: string | null; contextId: string; accountUid: string };
  members: Record<string, { sourceJobId: string; definition: { client_token?: string } }>;
  knownIds: Map<string, string[]>;
}): Promise<{
  members: Map<string, StateMember>;
  partialStateMemberIds: Set<string>;
  partialFloatingIpMemberIds: Set<string>;
}> {
  await assertCompleteOpenTofuStateMaterial(params.workspace);
  const state = await readOpenTofuJson<{
    version: number;
    lineage: string;
    resources?: Array<{
      mode: string;
      type: string;
      name: string;
      module: string;
      instances: Array<{ index_key: string; status?: string; deposed?: string; attributes: Record<string, unknown> }>;
    }>;
  }>(path.join(params.workspace, 'terraform.tfstate'));

  const members = new Map<string, StateMember>();
  const partialStateMemberIds = new Set<string>();
  const partialFloatingIpMemberIds = new Set<string>();
  if (!state) return { members, partialStateMemberIds, partialFloatingIpMemberIds };
  if (state.version !== 4 || !state.lineage || !Array.isArray(state.resources)) {
    throw new Error('OpenTofu batch state identity is malformed');
  }

  const isOpenStack = params.identity.provider === 'openstack';
  const expectedType = isOpenStack ? 'openstack_compute_instance_v2' : 'alicloud_instance';
  const portIpsByKey = new Map<string, string>();
  const floatingIpByKey = new Map<string, { id: string; address: string }>();

  if (isOpenStack) {
    for (const resource of state.resources) {
      if (resource.mode === 'data' && resource.module === 'module.single_batch') continue;
      if (
        resource.mode !== 'managed' ||
        resource.module !== 'module.single_batch' ||
        !OPENSTACK_BATCH_RESOURCE_TYPES.has(resource.type) ||
        resource.name !== 'members' ||
        !Array.isArray(resource.instances)
      ) {
        throw new Error('OpenTofu state contains resources outside this ECS batch');
      }
      if (resource.type === 'openstack_networking_port_v2') {
        for (const entry of resource.instances) {
          if (typeof entry.index_key === 'string' && entry.index_key) partialStateMemberIds.add(entry.index_key);
          const fixedIps = Array.isArray(entry.attributes?.all_fixed_ips) ? entry.attributes.all_fixed_ips : [];
          if (typeof fixedIps[0] === 'string' && fixedIps[0]) portIpsByKey.set(entry.index_key, fixedIps[0]);
        }
      } else if (resource.type === 'openstack_networking_floatingip_v2') {
        for (const entry of resource.instances) {
          if (typeof entry.index_key === 'string' && entry.index_key) {
            partialStateMemberIds.add(entry.index_key);
            partialFloatingIpMemberIds.add(entry.index_key);
          }
          if (typeof entry.attributes?.id === 'string' && typeof entry.attributes?.address === 'string') {
            floatingIpByKey.set(entry.index_key, { id: entry.attributes.id, address: entry.attributes.address });
          }
        }
      } else if (resource.type === 'openstack_networking_floatingip_associate_v2') {
        for (const entry of resource.instances) {
          if (typeof entry.index_key === 'string' && entry.index_key) {
            partialStateMemberIds.add(entry.index_key);
            partialFloatingIpMemberIds.add(entry.index_key);
          }
        }
      }
    }
  }

  for (const resource of state.resources) {
    if (isOpenStack && resource.mode === 'data' && resource.module === 'module.single_batch') continue;
    if (isOpenStack && resource.type !== expectedType) continue;
    if (
      resource.mode !== 'managed' ||
      resource.type !== expectedType ||
      resource.name !== 'members' ||
      resource.module !== 'module.single_batch' ||
      !Array.isArray(resource.instances)
    ) {
      throw new Error('OpenTofu state contains resources outside this ECS batch');
    }
    for (const entry of resource.instances) {
      const frozen = params.members[entry.index_key];
      const attrs = entry.attributes;
      const tags = (isOpenStack ? attrs?.metadata : attrs?.tags) as Record<string, string> | undefined;
      const validId = typeof attrs?.id === 'string' && (isOpenStack ? isOpenStackIdentifier(attrs.id) : /^i-[A-Za-z0-9-]{1,125}$/.test(attrs.id));
      if (
        !frozen ||
        !validId ||
        !tags ||
        tags.CloudAccountUid !== params.identity.accountUid ||
        tags.CloudAccountContextId !== params.identity.contextId ||
        tags.ExecutionBackend !== 'opentofu' ||
        (isOpenStack && (tags.CreationIntentId !== frozen.definition.client_token || tags.CloudProvider !== 'openstack')) ||
        tags.PlatformCreateJobId !== frozen.sourceJobId ||
        tags.RangeInstanceId !== entry.index_key ||
        tags.SingleInstanceBatchId !== params.batchId ||
        tags.PlatformScope !== (params.identity.ownerId ? 'user' : 'platform') ||
        (tags.PlatformUserId || null) !== params.identity.ownerId ||
        tags.CreatedBy !== 'cyber-range-platform'
      ) {
        throw new Error('OpenTofu member state ownership cannot be verified');
      }
      if (members.has(entry.index_key)) {
        throw new Error('OpenTofu member has multiple or deposed physical instances; recovery is required');
      }
      const fip = isOpenStack ? floatingIpByKey.get(entry.index_key) : undefined;
      members.set(entry.index_key, {
        id: attrs.id as string,
        diskId: typeof attrs.system_disk_id === 'string' ? attrs.system_disk_id : '',
        privateIp: isOpenStack
          ? (portIpsByKey.get(entry.index_key) ?? (typeof attrs.access_ip_v4 === 'string' && attrs.access_ip_v4 ? attrs.access_ip_v4 : null))
          : (typeof attrs.private_ip === 'string' && attrs.private_ip ? attrs.private_ip : null),
        publicIp: isOpenStack ? (fip?.address ?? null) : (typeof attrs.public_ip === 'string' && attrs.public_ip ? attrs.public_ip : null),
        ...(fip?.id ? { floatingIpId: fip.id } : {}),
        status: String(attrs.instance_status ?? attrs.power_state ?? attrs.status ?? ''),
        tainted: entry.status === 'tainted' || Boolean(entry.deposed),
        tags,
      });
    }
  }
  if (new Set([...members.values()].map((m) => m.id)).size !== members.size) {
    throw new Error('OpenTofu batch has duplicate cloud IDs');
  }
  for (const [id, member] of members) {
    params.knownIds.set(id, [...new Set([...(params.knownIds.get(id) ?? []), member.id])]);
  }
  return { members, partialStateMemberIds, partialFloatingIpMemberIds };
}

export function sameCloudReleaseDeadline(a: HostCloudReleaseDeadline, b: HostCloudReleaseDeadline): boolean {
  return ['provider', 'platformExpiresAt', 'creationPhaseStartedAt', 'cloudReleaseAt', 'sourceProvisionJobId'].every(
    (key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key],
  );
}

export function matchesCloudSingleInstance(detail: NormalizedInstanceDetail, instance: RangeInstanceRecord): boolean {
  const cfg = instance.singleInstanceConfig;
  return (
    detail.tags.RangeInstanceId === instance.id &&
    detail.tags.SingleInstanceBatchId === instance.singleInstanceBatchId &&
    detail.tags.CloudAccountUid === cfg?.cloudAccountUid &&
    detail.tags.CloudAccountContextId === cfg?.cloudAccountContextId &&
    detail.tags.ExecutionBackend === 'opentofu' &&
    detail.tags.PlatformCreateJobId === cfg?.opentofuCreateJobId &&
    (instance.cloudProvider !== 'openstack' ||
      (Boolean(cfg?.opentofuCreateJobId) &&
        detail.tags.PlatformCreateJobId === cfg!.opentofuCreateJobId &&
        detail.tags.CreationIntentId === buildOpenStackSingleCreationIntent(instance, cfg!.opentofuCreateJobId!) &&
        detail.tags.CloudProvider === 'openstack')) &&
    detail.tags.CreatedBy === 'cyber-range-platform' &&
    (detail.tags.PlatformUserId || null) === instance.ownerUserId &&
    detail.tags.PlatformScope === (instance.ownerUserId ? 'user' : 'platform')
  );
}

export function sanitizeOpenTofuError(error: unknown, secrets: string[]): string {
  let text = error instanceof Error ? error.message : 'OpenTofu batch operation failed';
  const stdout = (error as { stdout?: unknown } | null)?.stdout;
  if (typeof stdout === 'string') {
    for (const line of stdout.split('\n')) {
      try {
        const event = JSON.parse(line);
        if (event?.type !== 'diagnostic' || event.diagnostic?.severity !== 'error') continue;
        const diagnostic = [event.diagnostic.summary, event.diagnostic.detail].filter((v) => typeof v === 'string').join(': ');
        if (diagnostic) text += `\n${diagnostic.slice(0, 16_384)}`;
      } catch {
        /* Ignore non-JSON progress output. */
      }
    }
  }
  const encoded = secrets
    .flatMap((v) => [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1)])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const secret of encoded) text = text.split(secret).join('[REDACTED]');
  return text;
}

export async function preflightOpenStackSingleBatchCreate(params: {
  account: SystemCloudAccountContext;
  valid: Array<{ instance: RangeInstanceRecord }>;
  state: Map<string, StateMember>;
  members: Record<string, { definition: { boot_from_volume?: boolean } }>;
  runCommand: <T>(work: () => Promise<T>) => Promise<T>;
}): Promise<void> {
  const { account, valid, state, members, runCommand } = params;
  const osClient = createOpenStackClientForProvisioning(account);
  const uniqueImageIds = [...new Set(valid.map((item) => item.instance.singleInstanceConfig!.imageId))];
  const metadata = await runCommand(() => assertOpenStackImagesAvailable(account, uniqueImageIds, { client: osClient }));
  for (const item of valid) {
    const cfg = item.instance.singleInstanceConfig!;
    const minDisk = metadata[cfg.imageId]?.minimumSystemDiskSize ?? 0;
    if (cfg.systemDiskSize < minDisk) {
      throw new Error(`OpenStack 镜像至少需要 ${minDisk} GiB 系统盘，当前设置为 ${cfg.systemDiskSize} GiB。`);
    }
  }
  const newItems = valid.filter((item) => !state.has(item.instance.id));
  if (!newItems.length) return;
  const allocatePublicIp = Boolean(
    account.providerConfig?.externalNetworkName?.trim() || account.providerConfig?.externalNetworkId?.trim(),
  );
  await runCommand(async () => {
    const cinderAvailable = await probeOpenStackCinderAvailability(osClient, account.defaultRegion);
    const selectedFlavors = await selectOpenStackHostFlavors(
      account,
      newItems.map((item) => {
        const cfg = item.instance.singleInstanceConfig!;
        const explicit = cfg.resolvedInstanceType?.trim();
        return {
          key: item.instance.id,
          vcpus: cfg.cpu,
          memoryGiB: cfg.memory,
          systemDiskGiB: cfg.systemDiskSize,
          ...(cfg.bootFromVolume !== undefined ? { bootFromVolume: cfg.bootFromVolume } : {}),
          ...(explicit ? (isOpenStackIdentifier(explicit) ? { flavorId: explicit } : { flavorName: explicit }) : {}),
        };
      }),
      { client: osClient, cinderAvailable },
    );
    for (const item of newItems) {
      const resolvedBfv = selectedFlavors[item.instance.id]?.bootFromVolume;
      const member = members[item.instance.id];
      if (member && resolvedBfv !== undefined && member.definition.boot_from_volume === undefined) {
        member.definition.boot_from_volume = resolvedBfv;
      }
    }
    const bfvItems = newItems.filter((item) => selectedFlavors[item.instance.id]?.bootFromVolume === true);
    await assertOpenStackNetworkAndVolumeQuotas(
      account,
      {
        network: { port: newItems.length, floatingip: allocatePublicIp ? newItems.length : 0 },
        volume: bfvItems.length
          ? {
              volumes: bfvItems.length,
              gigabytes: bfvItems.reduce((sum, item) => sum + Math.max(10, item.instance.singleInstanceConfig!.systemDiskSize), 0),
            }
          : undefined,
      },
      { client: osClient },
    );
  });
}

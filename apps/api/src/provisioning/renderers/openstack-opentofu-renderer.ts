import { createHash } from 'node:crypto';
import type { RangeInstanceRecord } from '../../admin/admin-record.types';
import { isOpenStackIdentifier } from '../../admin/openstack-types';
import { buildOpenStackUserData } from '../openstack-user-data';

export type OpenStackSingleInstanceMemberInput = {
  rangeInstanceId: string;
  ownerUserId: string;
  creationIntentId: string;
  instanceName: string;
  hostName?: string;
  imageId: string;
  flavorId?: string;
  flavorName?: string;
  availabilityZone?: string;
  subnetId?: string;
  fixedIp?: string;
  securityGroupIds?: string[];
  bootFromVolume?: boolean;
  systemDiskSize?: number;
  volumeType?: string;
  allocatePublicIp?: boolean;
  keyPair?: string;
  configDrive?: boolean;
  username?: string;
  password: string;
  windows?: boolean;
  tags?: Record<string, string>;
  metadata?: Record<string, string>;
};

export type OpenStackSingleInstanceBatchRendererInput = {
  batchId: string;
  cloudAccountUid: string;
  cloudAccountContextId?: string;
  region: string;
  zoneId?: string;
  networkId: string;
  subnetId: string;
  securityGroupId: string;
  securityGroupIds?: string[];
  externalNetworkName?: string;
  externalNetworkId?: string;
  defaultKeyPair?: string;
  defaultConfigDrive?: boolean;
  neutronTagsSupported?: boolean;
  members: OpenStackSingleInstanceMemberInput[];
};

export type OpenStackSingleInstanceRenderedMember = {
  instance_name: string;
  host_name: string;
  image_id: string;
  flavor_id: string;
  flavor_name: string;
  availability_zone: string;
  subnet_id: string;
  fixed_ip: string;
  security_group_ids: string[];
  boot_from_volume: boolean;
  system_disk_size: number;
  volume_type: string;
  allocate_public_ip: boolean;
  key_pair: string;
  config_drive: boolean;
  user_data: string;
  creation_intent_id: string;
  owner_user_id: string;
  platform_user_id: string;
  platform_scope: 'user' | 'platform';
  metadata: Record<string, string>;
  tags: Record<string, string>;
};

export type OpenStackOpenTofuRenderedVariables = {
  batch_id: string;
  cloud_account_uid: string;
  cloud_account_context_id: string;
  region: string;
  zone_id: string;
  network_id: string;
  subnet_id: string;
  security_group_id: string;
  security_group_ids: string[];
  external_network_name: string;
  external_network_id: string;
  default_key_pair: string;
  default_config_drive: boolean;
  enable_neutron_tags: boolean;
  members: Record<string, OpenStackSingleInstanceRenderedMember>;
  member_user_data: Record<string, string>;
};

const IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$/;
const IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function requireIdentity(value: string, field: string): void {
  if (!IDENTITY_PATTERN.test(value)) {
    throw new Error(`Invalid OpenStack ${field}`);
  }
}

function requireOpenStackId(value: string, field: string): void {
  if (!isOpenStackIdentifier(value)) {
    throw new Error(`Invalid OpenStack ${field}`);
  }
}

export function buildOpenStackSingleCreationIntent(
  instance: RangeInstanceRecord,
  sourceJobId: string,
): string {
  const config = instance.singleInstanceConfig;
  if (
    !config?.cloudAccountContextId ||
    !config.cloudAccountUid ||
    !config.regionId ||
    !instance.singleInstanceBatchId ||
    !sourceJobId
  ) {
    throw new Error('OpenStack creation intent requires a frozen workspace/account/region/batch/job');
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        'openstack',
        config.cloudAccountContextId,
        config.cloudAccountUid,
        config.regionId,
        config.zoneId ?? '',
        instance.singleInstanceBatchId,
        instance.id,
        sourceJobId,
      ]),
    )
    .digest('hex')
    .slice(0, 32);
}

export class OpenStackOpenTofuRenderer {
  render(input: OpenStackSingleInstanceBatchRendererInput): OpenStackOpenTofuRenderedVariables {
    requireIdentity(input.batchId, 'batch ID');
    requireIdentity(input.cloudAccountUid, 'account UID');
    if (!input.region?.trim()) {
      throw new Error('OpenStack region must be non-empty');
    }
    requireOpenStackId(input.networkId, 'network ID');
    requireOpenStackId(input.subnetId, 'subnet ID');
    requireOpenStackId(input.securityGroupId, 'security group ID');
    if (input.members.length > 99) {
      throw new Error('OpenStack batch cannot exceed 99 members');
    }

    const externalNetworkName = input.externalNetworkName?.trim() ?? '';
    const externalNetworkId = input.externalNetworkId?.trim() ?? '';
    if (externalNetworkId) {
      requireOpenStackId(externalNetworkId, 'external network ID');
    }
    const hasExternalNetwork = Boolean(externalNetworkName || externalNetworkId);

    const members: Record<string, OpenStackSingleInstanceRenderedMember> = Object.create(null);
    const memberUserData: Record<string, string> = Object.create(null);
    const creationIntents = new Set<string>();

    for (const member of input.members) {
      requireIdentity(member.rangeInstanceId, 'member ID');
      requireIdentity(member.ownerUserId, 'owner ID');
      requireIdentity(member.creationIntentId, 'creation intent ID');
      if (
        Object.hasOwn(members, member.rangeInstanceId) ||
        creationIntents.has(member.creationIntentId)
      ) {
        throw new Error('OpenStack member IDs and creation intent IDs must be unique');
      }
      creationIntents.add(member.creationIntentId);

      requireOpenStackId(member.imageId, 'image ID');
      const subnetId = member.subnetId?.trim() || input.subnetId;
      requireOpenStackId(subnetId, 'subnet ID');

      const flavorId = member.flavorId?.trim() ?? '';
      const flavorName = member.flavorName?.trim() ?? '';
      if (!flavorId && !flavorName) {
        throw new Error(`OpenStack member ${member.rangeInstanceId} requires flavorId or flavorName`);
      }

      const instanceName = member.instanceName.trim();
      if (!instanceName || instanceName.length > 128 || /[\u0000-\u001f\u007f]/.test(instanceName)) {
        throw new Error('Invalid OpenStack instance name');
      }
      const hostName = member.hostName?.trim() ?? '';

      const fixedIp = member.fixedIp?.trim() ?? '';
      if (fixedIp && !IPV4_PATTERN.test(fixedIp)) {
        throw new Error(`Invalid OpenStack fixed IP for member ${member.rangeInstanceId}`);
      }

      const bootFromVolume = member.bootFromVolume === true;
      const diskSize = member.systemDiskSize ?? 40;
      if (bootFromVolume && (!Number.isInteger(diskSize) || diskSize < 10 || diskSize > 2048)) {
        throw new Error('OpenStack boot_from_volume system disk size must be an integer between 10 and 2048 GiB');
      }

      const allocatePublicIp = member.allocatePublicIp ?? hasExternalNetwork;
      if (allocatePublicIp && !hasExternalNetwork) {
        throw new Error(
          `OpenStack member ${member.rangeInstanceId} requests a public Floating IP, but externalNetworkId/externalNetworkName is not configured`,
        );
      }

      const isWindows = member.windows === true;
      const username = member.username?.trim() || (isWindows ? 'Administrator' : 'root');
      const renderedUserData = buildOpenStackUserData({
        username,
        password: member.password,
        isWindows,
        hostName: hostName || undefined,
      });

      const isPlatformScope = member.ownerUserId === 'platform';
      const platformScope: 'user' | 'platform' = isPlatformScope ? 'platform' : 'user';
      const baseTags: Record<string, string> = {
        ...member.tags,
        CloudProvider: 'openstack',
        CloudAccountUid: input.cloudAccountUid,
        ...(input.cloudAccountContextId ? { CloudAccountContextId: input.cloudAccountContextId } : {}),
        RangeInstanceId: member.rangeInstanceId,
        SingleInstanceBatchId: input.batchId,
        OwnerUserId: member.ownerUserId,
        ...(isPlatformScope ? {} : { PlatformUserId: member.ownerUserId }),
        PlatformScope: platformScope,
        CreationIntentId: member.creationIntentId,
        CreatedBy: 'cyber-range-platform',
        ExecutionBackend: 'opentofu',
        PlatformManaged: 'true',
        PlatformResourceType: 'ecs',
      };

      members[member.rangeInstanceId] = {
        instance_name: instanceName,
        host_name: hostName,
        image_id: member.imageId,
        flavor_id: flavorId,
        flavor_name: flavorId ? '' : flavorName,
        availability_zone: member.availabilityZone?.trim() ?? '',
        subnet_id: subnetId,
        fixed_ip: fixedIp,
        security_group_ids: member.securityGroupIds ?? [],
        boot_from_volume: bootFromVolume,
        system_disk_size: diskSize,
        volume_type: member.volumeType?.trim() ?? '',
        allocate_public_ip: allocatePublicIp,
        key_pair: member.keyPair?.trim() ?? '',
        config_drive: member.configDrive ?? input.defaultConfigDrive ?? true,
        user_data: '',
        creation_intent_id: member.creationIntentId,
        owner_user_id: member.ownerUserId,
        platform_user_id: isPlatformScope ? '' : member.ownerUserId,
        platform_scope: platformScope,
        metadata: { ...(member.metadata ?? {}) },
        tags: baseTags,
      };
      memberUserData[member.rangeInstanceId] = renderedUserData;
    }

    return {
      batch_id: input.batchId,
      cloud_account_uid: input.cloudAccountUid,
      cloud_account_context_id: input.cloudAccountContextId ?? '',
      region: input.region.trim(),
      zone_id: input.zoneId?.trim() ?? '',
      network_id: input.networkId,
      subnet_id: input.subnetId,
      security_group_id: input.securityGroupId,
      security_group_ids: input.securityGroupIds ?? [],
      external_network_name: externalNetworkName,
      external_network_id: externalNetworkId,
      default_key_pair: input.defaultKeyPair?.trim() ?? '',
      default_config_drive: input.defaultConfigDrive ?? true,
      enable_neutron_tags: input.neutronTagsSupported !== false,
      members,
      member_user_data: memberUserData,
    };
  }
}

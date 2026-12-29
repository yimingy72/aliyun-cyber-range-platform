import { ConflictException } from '@nestjs/common';
import { resolveOpenStackNoVncPublicBaseUrlFromEnv } from '../config/platform-public-url';
import type { RangeInstanceRecord } from './admin-record.types';
import { OpenStackClient } from './openstack-client';
import {
  buildOpenStackAccountUid,
  isOpenStackIdentifier,
  type OpenStackServer,
} from './openstack-types';
import type { SystemCloudAccountContext } from './system-config.service';

export function resolveOpenStackNoVncPublicBaseUrl(
  account: Pick<SystemCloudAccountContext, 'providerConfig'>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromConfig = account.providerConfig?.novncPublicBaseUrl?.trim();
  if (fromConfig) return fromConfig;
  const fromEnv = resolveOpenStackNoVncPublicBaseUrlFromEnv(env);
  if (fromEnv) return fromEnv;
  const caddyHost = env.CADDY_PUBLIC_HOST?.trim();
  if (caddyHost && !caddyHost.includes('://')) {
    return `https://${caddyHost}/vnc-proxy`;
  }
  return undefined;
}

export type OpenStackClientOverrides = {
  timeoutMs?: number;
  maxRetries?: number;
};

export function createOpenStackClient(
  account: SystemCloudAccountContext,
  regionId?: string,
  overrides?: OpenStackClientOverrides,
): OpenStackClient {
  if (account.provider !== 'openstack' || !account.accountUidResolved || !account.providerConfig) {
    throw new ConflictException('OpenStack 云账号配置不完整或未核验。');
  }
  if (!account.accessKeyId?.trim() || !account.accessKeySecret) {
    throw new ConflictException('OpenStack 云账号缺少有效认证凭据。');
  }
  const novncPublicBaseUrl = resolveOpenStackNoVncPublicBaseUrl(account);
  return new OpenStackClient({
    ...account.providerConfig,
    ...(novncPublicBaseUrl ? { novncPublicBaseUrl } : {}),
    accessKeyId: account.accessKeyId,
    accessKeySecret: account.accessKeySecret,
    regionId: regionId ?? account.defaultRegion,
    ...(overrides?.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
    ...(overrides?.maxRetries !== undefined ? { maxRetries: overrides.maxRetries } : {}),
  });
}

export async function verifyOpenStackAccountIdentity(
  account: SystemCloudAccountContext,
  regionId?: string,
  errorMessage = 'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
  overrides?: OpenStackClientOverrides,
) {
  const client = createOpenStackClient(account, regionId, overrides);
  const session = await client.authenticate();
  const actualUid = buildOpenStackAccountUid(account.providerConfig!.authUrl, session.projectId);
  if (!account.accountUid || actualUid !== account.accountUid) {
    throw new Error(errorMessage);
  }
  return { client, session };
}

export function parseOpenStackNeutronTags(tags: readonly string[] | undefined): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!Array.isArray(tags)) return result;
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('=');
    if (sep > 0) {
      const key = trimmed.slice(0, sep).trim();
      const value = trimmed.slice(sep + 1).trim();
      if (key) result[key] = value;
    } else {
      result[trimmed] = 'true';
    }
  }
  return result;
}

export function extractOpenStackServerIps(server: OpenStackServer): {
  floatingIps: string[];
  fixedIps: string[];
} {
  const floatingIps: string[] = [];
  const fixedIps: string[] = [];
  for (const entries of Object.values(server.addresses ?? {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const addr = entry?.addr?.trim();
      if (!addr) continue;
      if (entry.type === 'floating') {
        if (!floatingIps.includes(addr)) floatingIps.push(addr);
      } else {
        if (!fixedIps.includes(addr)) fixedIps.push(addr);
      }
    }
  }
  return { floatingIps, fixedIps };
}

export function mapOpenStackServerPowerState(server: Pick<OpenStackServer, 'status' | 'taskState'>): {
  status: 'Running' | 'Stopped' | 'Starting' | 'Stopping' | string;
  stoppedMode: 'StopCharging' | 'KeepCharging' | null;
} {
  const rawStatus = String(server.status ?? '').toUpperCase();
  const taskState = String(server.taskState ?? '').toLowerCase();

  if (
    taskState === 'powering-off' ||
    taskState === 'shelving' ||
    taskState === 'shelving_image_uploading' ||
    taskState === 'shelving_offloading' ||
    rawStatus === 'STOPPING' ||
    rawStatus === 'SHELVING'
  ) {
    return { status: 'Stopping', stoppedMode: null };
  }
  if (
    taskState === 'powering-on' ||
    taskState === 'unshelving' ||
    taskState === 'spawning' ||
    taskState === 'rebuilding' ||
    rawStatus === 'BUILD' ||
    rawStatus === 'REBUILD' ||
    rawStatus === 'REBOOT' ||
    rawStatus === 'HARD_REBOOT'
  ) {
    return { status: 'Starting', stoppedMode: null };
  }
  if (rawStatus === 'ACTIVE') {
    return { status: 'Running', stoppedMode: null };
  }
  if (rawStatus === 'SHELVED_OFFLOADED' || rawStatus === 'SHELVED') {
    return { status: 'Stopped', stoppedMode: 'StopCharging' };
  }
  if (rawStatus === 'SHUTOFF') {
    return { status: 'Stopped', stoppedMode: 'KeepCharging' };
  }
  return { status: rawStatus || 'UNKNOWN', stoppedMode: null };
}

export function assertOpenStackOwnedServer(
  instance: RangeInstanceRecord,
  account: SystemCloudAccountContext,
  server: OpenStackServer,
  nodeId?: string,
): void {
  const metadata = server.metadata ?? {};
  if (metadata.RangeInstanceId !== instance.id) {
    throw new ConflictException('OpenStack 云主机归属与当前实例不符。');
  }
  if (metadata.CreatedBy !== undefined && metadata.CreatedBy !== 'cyber-range-platform') {
    throw new ConflictException('OpenStack 云主机创建标记与平台不符。');
  }
  if (metadata.CloudAccountUid !== undefined && metadata.CloudAccountUid !== account.accountUid) {
    throw new ConflictException('OpenStack 云主机所属项目与冻结账号不符。');
  }
  if (
    metadata.CloudAccountContextId !== undefined &&
    account.cloudAccountContextId &&
    metadata.CloudAccountContextId !== account.cloudAccountContextId
  ) {
    throw new ConflictException('OpenStack 云主机所属云账号上下文与冻结账号不符。');
  }
  if (nodeId && metadata.PlatformHostKey !== undefined && metadata.PlatformHostKey !== nodeId) {
    throw new ConflictException('OpenStack 云主机节点标识与目标节点不符。');
  }
  if (instance.ownerUserId) {
    if (metadata.PlatformUserId !== undefined && metadata.PlatformUserId !== instance.ownerUserId) {
      throw new ConflictException('OpenStack 云主机归属用户与当前实例不符。');
    }
  } else if (metadata.PlatformUserId) {
    throw new ConflictException('OpenStack 平台级云主机存在冲突的用户归属标记。');
  }
}

export function isOpenStackCompositeOrUuid(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isOpenStackIdentifier(trimmed as unknown)) return true;
  const parts = trimmed.split(':');
  return parts.length === 2 && parts.every((part) => isOpenStackIdentifier(part));
}

export type OpenStackPowerStopMode = 'os-stop' | 'shelve';

/**
 * OpenStack economical stop defaults to `os-stop` to avoid uploading ephemeral root disks to Glance.
 * `shelve` is opt-in via explicit option, providerConfig.powerStopMode, or OPENSTACK_ECONOMICAL_STOP_MODE=shelve.
 */
export function resolveOpenStackPowerStopMode(
  account: Pick<SystemCloudAccountContext, 'providerConfig'>,
  explicitMode?: OpenStackPowerStopMode,
): OpenStackPowerStopMode {
  if (explicitMode === 'shelve' || explicitMode === 'os-stop') {
    return explicitMode;
  }
  const fromConfig = account.providerConfig?.powerStopMode;
  if (fromConfig === 'shelve' || fromConfig === 'os-stop') {
    return fromConfig;
  }
  if (process.env.OPENSTACK_ECONOMICAL_STOP_MODE?.trim().toLowerCase() === 'shelve') {
    return 'shelve';
  }
  return 'os-stop';
}

/** Protects Nova auto-generated `*-shelved` images from orphan detection or deletion. */
export function isOpenStackShelvedImage(image: {
  name?: string | null;
  properties?: Record<string, unknown> | null;
}): boolean {
  if (typeof image.name === 'string' && /-shelved$/i.test(image.name.trim())) {
    return true;
  }
  const props = image.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    if (typeof props.shelved_at === 'string' && props.shelved_at.trim()) {
      return true;
    }
    if (typeof props.shelved_host === 'string' && props.shelved_host.trim()) {
      return true;
    }
  }
  return false;
}

const PROTECTED_CONTAINER_POOL_STATES = new Set([
  'idle',
  'warm',
  'standby',
  'available',
  'ready',
  'active',
  'active_lease',
  'leased',
  'pooled',
]);

/**
 * Fail-closed protection for container host pool VMs (carrying `ContainerHostPoolId`).
 * Any server with `ContainerHostPoolId` is protected by default and MUST NEVER be treated
 * as an ordinary range orphan or deleted unless it explicitly carries the platform
 * decommission marker (`ContainerHostDecommissioned=true`), is bound to a `RangeInstanceId`,
 * and is verified not to be in an active/idle pool or active lease state.
 */
export function isProtectedOpenStackContainerHost(
  metadata: Record<string, string> | null | undefined,
): boolean {
  if (!metadata || !metadata.ContainerHostPoolId?.trim()) {
    return false;
  }
  const decommissioned =
    (metadata.ContainerHostDecommissioned ?? '').trim().toLowerCase() === 'true';
  if (!decommissioned || !metadata.RangeInstanceId?.trim()) {
    return true;
  }
  if (metadata.ContainerHostPoolIdle === 'true' || metadata.ContainerHostActiveLease === 'true') {
    return true;
  }
  const poolState = (metadata.ContainerHostPoolState ?? '').trim().toLowerCase();
  const leaseState = (metadata.ContainerHostLeaseState ?? '').trim().toLowerCase();
  if (PROTECTED_CONTAINER_POOL_STATES.has(poolState) || PROTECTED_CONTAINER_POOL_STATES.has(leaseState)) {
    return true;
  }
  return false;
}

export type OpenStackContainerPortKind = 'reserved' | 'hotplug' | null;

export function classifyOpenStackContainerPort(input: {
  tags: Record<string, string>;
  deviceId?: string | null;
  deviceOwner?: string | null;
  containerHostServerIds?: ReadonlySet<string>;
}): OpenStackContainerPortKind {
  const { tags, deviceId, deviceOwner, containerHostServerIds } = input;
  const role = (tags.ContainerPortRole ?? tags.ContainerPort ?? '').trim().toLowerCase();
  const resourceType = (tags.PlatformResourceType ?? '').trim().toLowerCase();
  const hasDevice = Boolean(deviceId && deviceId.trim());
  const isComputeAttached = Boolean(
    hasDevice && (!deviceOwner || deviceOwner.startsWith('compute:')),
  );

  if (
    isComputeAttached &&
    (tags.ContainerHotplugPort === 'true' ||
      role === 'hotplug' ||
      resourceType === 'container_hotplug_port' ||
      Boolean(tags.ContainerHostServerId && tags.ContainerHostServerId === deviceId) ||
      Boolean(deviceId && containerHostServerIds?.has(deviceId)))
  ) {
    return 'hotplug';
  }

  if (
    !hasDevice &&
    (tags.ContainerReserved === 'true' ||
      role === 'reserved' ||
      resourceType === 'container_reserved_port' ||
      Boolean(tags.ContainerReservationId?.trim()))
  ) {
    return 'reserved';
  }

  return null;
}

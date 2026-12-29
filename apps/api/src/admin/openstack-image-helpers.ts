import { BadRequestException } from '@nestjs/common';
import type { CloudImageScope, UpsertImageSnapshotInput } from './admin-record.types';
import { OpenStackClient, OpenStackRequestError } from './openstack-client';
import type { OpenStackImage, OpenStackProviderConfig } from './openstack-types';

const GIB_BYTES = 1024 * 1024 * 1024;
const DEFAULT_OPENSTACK_MIN_DISK_GIB = 20;

export const OPENSTACK_IMAGE_FORMATS = ['qcow2', 'raw', 'vmdk', 'vhd', 'iso'] as const;
export const OPENSTACK_HW_DISK_BUS_VALUES = ['virtio', 'sata', 'ide', 'scsi'] as const;
export const OPENSTACK_HW_VIF_MODEL_VALUES = ['virtio', 'e1000', 'rtl8139'] as const;
export const OPENSTACK_HW_MACHINE_TYPE_VALUES = ['pc', 'q35'] as const;
export const OPENSTACK_HW_VIDEO_MODEL_VALUES = ['cirrus', 'vga', 'qxl', 'virtio'] as const;
export const OPENSTACK_OS_TYPE_VALUES = ['linux', 'windows'] as const;
export const OPENSTACK_QEMU_GUEST_AGENT_VALUES = ['yes', 'no'] as const;
export const OPENSTACK_COMPATIBILITY_PRESETS = ['default', 'legacy_os'] as const;

export type OpenStackCompatibilityPreset = (typeof OPENSTACK_COMPATIBILITY_PRESETS)[number];
export type OpenStackGlanceHardwareProperties = {
  hw_disk_bus?: (typeof OPENSTACK_HW_DISK_BUS_VALUES)[number];
  hw_vif_model?: (typeof OPENSTACK_HW_VIF_MODEL_VALUES)[number];
  hw_machine_type?: (typeof OPENSTACK_HW_MACHINE_TYPE_VALUES)[number];
  hw_video_model?: (typeof OPENSTACK_HW_VIDEO_MODEL_VALUES)[number];
  os_type?: (typeof OPENSTACK_OS_TYPE_VALUES)[number];
  hw_qemu_guest_agent?: (typeof OPENSTACK_QEMU_GUEST_AGENT_VALUES)[number];
};
export type OpenStackGlanceHardwarePropertiesPatch = {
  hw_disk_bus?: (typeof OPENSTACK_HW_DISK_BUS_VALUES)[number] | null;
  hw_vif_model?: (typeof OPENSTACK_HW_VIF_MODEL_VALUES)[number] | null;
  hw_machine_type?: (typeof OPENSTACK_HW_MACHINE_TYPE_VALUES)[number] | null;
  hw_video_model?: (typeof OPENSTACK_HW_VIDEO_MODEL_VALUES)[number] | null;
  os_type?: (typeof OPENSTACK_OS_TYPE_VALUES)[number];
  hw_qemu_guest_agent?: (typeof OPENSTACK_QEMU_GUEST_AGENT_VALUES)[number] | null;
};
export type OpenStackNonNullHardwarePropertiesInput = {
  compatibilityPreset?: OpenStackCompatibilityPreset;
  osType?: string;
  hwDiskBus?: string;
  hwVifModel?: string;
  hwMachineType?: string;
  hwVideoModel?: string;
  hwQemuGuestAgent?: string;
};

export type OpenStackHardwarePropertiesInput = {
  compatibilityPreset?: OpenStackCompatibilityPreset;
  osType?: string;
  hwDiskBus?: string | null;
  hwVifModel?: string | null;
  hwMachineType?: string | null;
  hwVideoModel?: string | null;
  hwQemuGuestAgent?: string | null;
};

export type OpenStackImageClientContext = {
  accessKeyId: string;
  accessKeySecret: string;
  regionId?: string;
  defaultRegion?: string;
  accountUid?: string | null;
  providerConfig?: OpenStackProviderConfig | null;
};

export type OpenStackBlockDeviceMappingInfo = {
  snapshotIds: string[];
  bootVolumeSizeGiB: number | null;
  maxVolumeSizeGiB: number | null;
};

export const LEGACY_OS_GLANCE_PROPERTIES: Readonly<Pick<OpenStackGlanceHardwareProperties, 'hw_disk_bus' | 'hw_vif_model' | 'hw_machine_type' | 'hw_video_model'>> = {
  hw_disk_bus: 'ide', hw_vif_model: 'e1000', hw_machine_type: 'pc', hw_video_model: 'vga',
};

function assertAllowed<T extends string>(value: string | null | undefined, allowed: readonly T[], fieldName: string, nullable: boolean): T | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return nullable ? null : undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return nullable ? null : undefined;
  if (!(allowed as readonly string[]).includes(normalized)) throw new BadRequestException(`无效的 Glance 硬件属性 ${fieldName}：允许值 ${allowed.join(' / ')}。`);
  return normalized as T;
}

export function resolveOpenStackHardwareProperties(input: OpenStackNonNullHardwarePropertiesInput): OpenStackGlanceHardwareProperties;
export function resolveOpenStackHardwareProperties(input: OpenStackHardwarePropertiesInput): OpenStackGlanceHardwarePropertiesPatch;
export function resolveOpenStackHardwareProperties(input: OpenStackHardwarePropertiesInput): OpenStackGlanceHardwarePropertiesPatch {
  const result: OpenStackGlanceHardwarePropertiesPatch = {};
  if (input.compatibilityPreset !== undefined) {
    assertAllowed(input.compatibilityPreset, OPENSTACK_COMPATIBILITY_PRESETS, 'compatibilityPreset', false);
    if (input.compatibilityPreset === 'legacy_os') Object.assign(result, LEGACY_OS_GLANCE_PROPERTIES);
  }
  const fields: Array<[keyof OpenStackGlanceHardwarePropertiesPatch, string | null | undefined, readonly string[], boolean]> = [
    ['hw_disk_bus', input.hwDiskBus, OPENSTACK_HW_DISK_BUS_VALUES, true],
    ['hw_vif_model', input.hwVifModel, OPENSTACK_HW_VIF_MODEL_VALUES, true],
    ['hw_machine_type', input.hwMachineType, OPENSTACK_HW_MACHINE_TYPE_VALUES, true],
    ['hw_video_model', input.hwVideoModel, OPENSTACK_HW_VIDEO_MODEL_VALUES, true],
    ['os_type', input.osType, OPENSTACK_OS_TYPE_VALUES, false],
    ['hw_qemu_guest_agent', input.hwQemuGuestAgent, OPENSTACK_QEMU_GUEST_AGENT_VALUES, true],
  ];
  for (const [key, raw, allowed, nullable] of fields) {
    const resolved = assertAllowed(raw, allowed, key, nullable);
    if (resolved !== undefined) (result as Record<string, unknown>)[key] = resolved;
  }
  return result;
}

export function extractOpenStackHardwareProperties(image: Pick<OpenStackImage, 'osType' | 'properties'>): OpenStackGlanceHardwareProperties {
  const props = image.properties ?? {};
  const pick = <T extends string>(raw: unknown, allowed: readonly T[]): T | undefined => {
    const n = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return (allowed as readonly string[]).includes(n) ? (n as T) : undefined;
  };
  const hw_disk_bus = pick(props.hw_disk_bus, OPENSTACK_HW_DISK_BUS_VALUES);
  const hw_vif_model = pick(props.hw_vif_model, OPENSTACK_HW_VIF_MODEL_VALUES);
  const hw_machine_type = pick(props.hw_machine_type, OPENSTACK_HW_MACHINE_TYPE_VALUES);
  const hw_video_model = pick(props.hw_video_model, OPENSTACK_HW_VIDEO_MODEL_VALUES);
  const os_type = pick(image.osType ?? props.os_type, OPENSTACK_OS_TYPE_VALUES);
  const hw_qemu_guest_agent = pick(props.hw_qemu_guest_agent, OPENSTACK_QEMU_GUEST_AGENT_VALUES);
  return {
    ...(hw_disk_bus ? { hw_disk_bus } : {}), ...(hw_vif_model ? { hw_vif_model } : {}),
    ...(hw_machine_type ? { hw_machine_type } : {}), ...(hw_video_model ? { hw_video_model } : {}),
    ...(os_type ? { os_type } : {}), ...(hw_qemu_guest_agent ? { hw_qemu_guest_agent } : {}),
  };
}

export function createOpenStackImageClient(context: OpenStackImageClientContext, regionIdOverride?: string): OpenStackClient {
  if (!context.providerConfig) throw new BadRequestException('OpenStack 云账号缺少端点配置（providerConfig），无法执行镜像操作。');
  return new OpenStackClient({
    ...context.providerConfig, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret,
    regionId: regionIdOverride?.trim() || context.regionId?.trim() || context.defaultRegion?.trim() || undefined,
  });
}

export function extractOpenStackProjectId(context: Pick<OpenStackImageClientContext, 'accountUid' | 'providerConfig'>): string | null {
  const configured = context.providerConfig?.projectId?.trim();
  if (configured) return configured;
  const uid = context.accountUid?.trim();
  const sep = uid ? uid.indexOf(':') : -1;
  return uid && sep >= 0 && sep < uid.length - 1 ? uid.slice(sep + 1).trim() || null : null;
}

export function classifyOpenStackImageScope(image: Pick<OpenStackImage, 'visibility' | 'owner'>, projectId: string | null): CloudImageScope | null {
  const visibility = image.visibility?.trim().toLowerCase();
  if (visibility === 'private') {
    const owner = image.owner?.trim();
    return !owner || !projectId || owner.toLowerCase() === projectId.toLowerCase() ? 'custom' : null;
  }
  return visibility === 'public' || visibility === 'shared' || visibility === 'community' ? 'public' : null;
}

export const isOpenStackImageActiveStatus = (raw: string | null | undefined) => (raw ?? '').trim().toLowerCase() === 'active';
export const isOpenStackImageCreatingStatus = (raw: string | null | undefined) => ['queued', 'saving', 'importing'].includes((raw ?? '').trim().toLowerCase());
export const isOpenStackImageFailedStatus = (raw: string | null | undefined) => ['killed', 'deleted', 'deactivated', 'pending_delete'].includes((raw ?? '').trim().toLowerCase());

export function normalizeOpenStackImageStatus(rawStatus: string | null | undefined): string {
  const n = (rawStatus ?? '').trim().toLowerCase();
  if (n === 'active') return 'Available';
  if (n === 'queued' || n === 'saving' || n === 'importing') return 'Creating';
  if (n === 'deleted' || n === 'pending_delete') return 'Deleted';
  if (n === 'killed' || n === 'deactivated') return 'Failed';
  return rawStatus?.trim() || 'Unknown';
}

function readOptionalPropString(properties: Record<string, unknown> | undefined, ...keys: string[]): string | null {
  if (!properties) return null;
  for (const key of keys) if (typeof properties[key] === 'string' && (properties[key] as string).trim()) return (properties[key] as string).trim();
  return null;
}

function readPositiveNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value.trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseRawBdmEntries(raw: unknown): Array<Record<string, unknown>> {
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      value = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e)));
  return value && typeof value === 'object' ? [value as Record<string, unknown>] : [];
}

export function parseOpenStackBlockDeviceMapping(image: Pick<OpenStackImage, 'properties'>): OpenStackBlockDeviceMappingInfo {
  const properties = image.properties ?? {};
  const entries = [...parseRawBdmEntries(properties.block_device_mapping), ...parseRawBdmEntries(properties.block_device_mapping_v2), ...parseRawBdmEntries(properties.bdm_v2)];
  const snapshotIds: string[] = [];
  const seen = new Set<string>();
  let bootVolumeSizeGiB: number | null = null;
  let maxVolumeSizeGiB: number | null = null;

  const addSnapshotId = (rawId: unknown) => {
    const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
    if (!trimmed || /\s/.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    snapshotIds.push(trimmed);
  };
  for (const entry of entries) {
    addSnapshotId(entry.snapshot_id ?? entry.snapshotId);
    const volumeSize = readPositiveNumber(entry.volume_size ?? entry.volumeSize);
    if (volumeSize !== null) {
      const ceiled = Math.ceil(volumeSize);
      const bootIndex = entry.boot_index ?? entry.bootIndex;
      if (bootIndex === 0 || bootIndex === '0') bootVolumeSizeGiB = ceiled;
      maxVolumeSizeGiB = maxVolumeSizeGiB === null ? ceiled : Math.max(maxVolumeSizeGiB, ceiled);
    }
  }
  addSnapshotId(properties.snapshot_id ?? properties.cinder_snapshot_id);
  return { snapshotIds, bootVolumeSizeGiB, maxVolumeSizeGiB };
}

export function resolveOpenStackImageDiskSizeGiB(image: Pick<OpenStackImage, 'minDisk' | 'virtualSize' | 'size' | 'properties'>, fallbackDiskSizeGiB?: number | null): number {
  const minDisk = readPositiveNumber(image.minDisk);
  if (minDisk !== null) return Math.ceil(minDisk);
  const bdm = parseOpenStackBlockDeviceMapping(image);
  const bdmSize = bdm.bootVolumeSizeGiB ?? bdm.maxVolumeSizeGiB;
  if (bdmSize !== null && bdmSize > 0) return bdmSize;
  const rawBytes = readPositiveNumber(image.virtualSize) ?? readPositiveNumber(image.size);
  if (rawBytes !== null) return Math.max(1, Math.ceil(rawBytes / GIB_BYTES));
  const fallback = readPositiveNumber(fallbackDiskSizeGiB);
  return fallback !== null ? Math.ceil(fallback) : DEFAULT_OPENSTACK_MIN_DISK_GIB;
}

export function resolveOpenStackImageOsType(image: Pick<OpenStackImage, 'osType' | 'osDistro' | 'name' | 'properties'>): string | null {
  const explicit = (typeof image.osType === 'string' && image.osType.trim()) || readOptionalPropString(image.properties, 'os_type');
  if (explicit) {
    const lower = explicit.toLowerCase();
    return lower.includes('win') ? 'windows' : lower.includes('linux') ? 'linux' : lower;
  }
  const distro = (typeof image.osDistro === 'string' && image.osDistro.trim()) || readOptionalPropString(image.properties, 'os_distro') || '';
  return /windows/i.test(`${distro} ${image.name ?? ''}`) ? 'windows' : distro ? 'linux' : null;
}

export const resolveOpenStackImagePlatform = (image: Pick<OpenStackImage, 'osDistro' | 'properties'>): string | null =>
  (typeof image.osDistro === 'string' && image.osDistro.trim()) || readOptionalPropString(image.properties, 'os_distro') || null;

export const resolveOpenStackImageArchitecture = (image: Pick<OpenStackImage, 'architecture' | 'properties'>): string | null =>
  (typeof image.architecture === 'string' && image.architecture.trim()) || readOptionalPropString(image.properties, 'hw_architecture', 'architecture') || null;

export function mapOpenStackImageToSnapshot(image: OpenStackImage, lastSyncedAt: Date, fallbackDiskSizeGiB?: number | null): UpsertImageSnapshotInput {
  return {
    imageId: image.id, sourceImageName: image.name?.trim() || image.id,
    osType: resolveOpenStackImageOsType(image), platform: resolveOpenStackImagePlatform(image),
    architecture: resolveOpenStackImageArchitecture(image),
    minimumSystemDiskSize: resolveOpenStackImageDiskSizeGiB(image, fallbackDiskSizeGiB),
    status: normalizeOpenStackImageStatus(image.status),
    isAvailable: isOpenStackImageActiveStatus(image.status), lastSyncedAt,
  };
}

export function sanitizeOpenStackErrorMessage(error: unknown, secrets: readonly (string | null | undefined)[], fallbackMessage: string): string {
  if (error instanceof OpenStackRequestError) {
    return `${fallbackMessage}（${sanitizeTextSnippet(error.code || `HTTP_${error.status}`, secrets)}）`;
  }
  if (error instanceof Error && error.message.trim()) return sanitizeTextSnippet(error.message, secrets) || fallbackMessage;
  return fallbackMessage;
}

function sanitizeTextSnippet(raw: string, secrets: readonly (string | null | undefined)[]): string {
  let clean = raw.split('\n')[0]!.replace(/[\r\t]+/g, ' ').replace(/x-auth-token\s*[:=]\s*\S+/gi, 'X-Auth-Token=***').replace(/bearer\s+\S+/gi, 'Bearer ***').trim().slice(0, 240);
  for (const secret of secrets) if (secret && secret.length >= 4 && clean.includes(secret)) clean = clean.split(secret).join('***');
  return clean;
}

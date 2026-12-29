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

export const LEGACY_OS_GLANCE_PROPERTIES: Readonly<Pick<
  OpenStackGlanceHardwareProperties,
  'hw_disk_bus' | 'hw_vif_model' | 'hw_machine_type' | 'hw_video_model'
>> = {
  hw_disk_bus: 'ide',
  hw_vif_model: 'e1000',
  hw_machine_type: 'pc',
  hw_video_model: 'vga',
};

function assertAllowedProperty<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fieldName: string,
): T | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (!(allowed as readonly string[]).includes(normalized)) {
    throw new BadRequestException(`无效的 Glance 硬件属性 ${fieldName}：允许值 ${allowed.join(' / ')}。`);
  }
  return normalized as T;
}

function assertAllowedNullableProperty<T extends string>(
  value: string | null | undefined,
  allowed: readonly T[],
  fieldName: string,
): T | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (!(allowed as readonly string[]).includes(normalized)) {
    throw new BadRequestException(`无效的 Glance 硬件属性 ${fieldName}：允许值 ${allowed.join(' / ')}。`);
  }
  return normalized as T;
}

export function resolveOpenStackHardwareProperties(
  input: OpenStackNonNullHardwarePropertiesInput,
): OpenStackGlanceHardwareProperties;
export function resolveOpenStackHardwareProperties(
  input: OpenStackHardwarePropertiesInput,
): OpenStackGlanceHardwarePropertiesPatch;
export function resolveOpenStackHardwareProperties(
  input: OpenStackHardwarePropertiesInput,
): OpenStackGlanceHardwarePropertiesPatch {
  const result: OpenStackGlanceHardwarePropertiesPatch = {};
  if (input.compatibilityPreset !== undefined) {
    assertAllowedProperty(input.compatibilityPreset, OPENSTACK_COMPATIBILITY_PRESETS, 'compatibilityPreset');
    if (input.compatibilityPreset === 'legacy_os') {
      Object.assign(result, LEGACY_OS_GLANCE_PROPERTIES);
    }
  }
  const hwDiskBus = assertAllowedNullableProperty(input.hwDiskBus, OPENSTACK_HW_DISK_BUS_VALUES, 'hw_disk_bus');
  const hwVifModel = assertAllowedNullableProperty(input.hwVifModel, OPENSTACK_HW_VIF_MODEL_VALUES, 'hw_vif_model');
  const hwMachineType = assertAllowedNullableProperty(
    input.hwMachineType,
    OPENSTACK_HW_MACHINE_TYPE_VALUES,
    'hw_machine_type',
  );
  const hwVideoModel = assertAllowedNullableProperty(input.hwVideoModel, OPENSTACK_HW_VIDEO_MODEL_VALUES, 'hw_video_model');
  const osType = assertAllowedProperty(input.osType, OPENSTACK_OS_TYPE_VALUES, 'os_type');
  const hwQemuGuestAgent = assertAllowedNullableProperty(
    input.hwQemuGuestAgent,
    OPENSTACK_QEMU_GUEST_AGENT_VALUES,
    'hw_qemu_guest_agent',
  );

  if (hwDiskBus !== undefined) result.hw_disk_bus = hwDiskBus;
  if (hwVifModel !== undefined) result.hw_vif_model = hwVifModel;
  if (hwMachineType !== undefined) result.hw_machine_type = hwMachineType;
  if (hwVideoModel !== undefined) result.hw_video_model = hwVideoModel;
  if (osType !== undefined) result.os_type = osType;
  if (hwQemuGuestAgent !== undefined) result.hw_qemu_guest_agent = hwQemuGuestAgent;
  return result;
}

export function extractOpenStackHardwareProperties(
  image: Pick<OpenStackImage, 'osType' | 'properties'>,
): OpenStackGlanceHardwareProperties {
  const props = image.properties ?? {};
  const pick = <T extends string>(raw: unknown, allowed: readonly T[]): T | undefined => {
    if (typeof raw !== 'string') return undefined;
    const normalized = raw.trim().toLowerCase();
    return (allowed as readonly string[]).includes(normalized) ? (normalized as T) : undefined;
  };
  const hw_disk_bus = pick(props.hw_disk_bus, OPENSTACK_HW_DISK_BUS_VALUES);
  const hw_vif_model = pick(props.hw_vif_model, OPENSTACK_HW_VIF_MODEL_VALUES);
  const hw_machine_type = pick(props.hw_machine_type, OPENSTACK_HW_MACHINE_TYPE_VALUES);
  const hw_video_model = pick(props.hw_video_model, OPENSTACK_HW_VIDEO_MODEL_VALUES);
  const os_type = pick(image.osType ?? props.os_type, OPENSTACK_OS_TYPE_VALUES);
  const hw_qemu_guest_agent = pick(props.hw_qemu_guest_agent, OPENSTACK_QEMU_GUEST_AGENT_VALUES);
  return {
    ...(hw_disk_bus ? { hw_disk_bus } : {}),
    ...(hw_vif_model ? { hw_vif_model } : {}),
    ...(hw_machine_type ? { hw_machine_type } : {}),
    ...(hw_video_model ? { hw_video_model } : {}),
    ...(os_type ? { os_type } : {}),
    ...(hw_qemu_guest_agent ? { hw_qemu_guest_agent } : {}),
  };
}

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

export function createOpenStackImageClient(
  context: OpenStackImageClientContext,
  regionIdOverride?: string,
): OpenStackClient {
  if (!context.providerConfig) {
    throw new BadRequestException('OpenStack 云账号缺少端点配置（providerConfig），无法执行镜像操作。');
  }
  const regionId = regionIdOverride?.trim() || context.regionId?.trim() || context.defaultRegion?.trim() || undefined;
  return new OpenStackClient({
    ...context.providerConfig,
    accessKeyId: context.accessKeyId,
    accessKeySecret: context.accessKeySecret,
    regionId,
  });
}

export function extractOpenStackProjectId(
  context: Pick<OpenStackImageClientContext, 'accountUid' | 'providerConfig'>,
): string | null {
  const configured = context.providerConfig?.projectId?.trim();
  if (configured) return configured;
  const uid = context.accountUid?.trim();
  if (!uid) return null;
  const separator = uid.indexOf(':');
  if (separator >= 0 && separator < uid.length - 1) {
    return uid.slice(separator + 1).trim() || null;
  }
  return null;
}

export function classifyOpenStackImageScope(
  image: Pick<OpenStackImage, 'visibility' | 'owner'>,
  projectId: string | null,
): CloudImageScope | null {
  const visibility = image.visibility?.trim().toLowerCase();
  if (visibility === 'private') {
    const owner = image.owner?.trim();
    if (!owner || !projectId || owner.toLowerCase() === projectId.toLowerCase()) {
      return 'custom';
    }
    return null;
  }
  if (visibility === 'public' || visibility === 'shared' || visibility === 'community') {
    return 'public';
  }
  return null;
}

export function isOpenStackImageActiveStatus(rawStatus: string | null | undefined): boolean {
  return (rawStatus ?? '').trim().toLowerCase() === 'active';
}

export function isOpenStackImageCreatingStatus(rawStatus: string | null | undefined): boolean {
  const normalized = (rawStatus ?? '').trim().toLowerCase();
  return normalized === 'queued' || normalized === 'saving' || normalized === 'importing';
}

export function isOpenStackImageFailedStatus(rawStatus: string | null | undefined): boolean {
  const normalized = (rawStatus ?? '').trim().toLowerCase();
  return (
    normalized === 'killed' ||
    normalized === 'deleted' ||
    normalized === 'deactivated' ||
    normalized === 'pending_delete'
  );
}

/**
 * Normalizes Glance v2 image status to the platform snapshot status contract.
 * Critical: active images MUST map to 'Available' so SQL checks (`lower(s.status) = 'available'`)
 * in teaching-image-source.ts and catalog views treat them as launchable.
 */
export function normalizeOpenStackImageStatus(rawStatus: string | null | undefined): string {
  const normalized = (rawStatus ?? '').trim().toLowerCase();
  if (normalized === 'active') return 'Available';
  if (normalized === 'queued' || normalized === 'saving' || normalized === 'importing') return 'Creating';
  if (normalized === 'deleted' || normalized === 'pending_delete') return 'Deleted';
  if (normalized === 'killed' || normalized === 'deactivated') return 'Failed';
  return rawStatus?.trim() || 'Unknown';
}

function readOptionalPropString(properties: Record<string, unknown> | undefined, ...keys: string[]): string | null {
  if (!properties) return null;
  for (const key of keys) {
    const value = properties[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function readPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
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
  if (Array.isArray(value)) {
    return value.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
    );
  }
  if (value && typeof value === 'object') {
    return [value as Record<string, unknown>];
  }
  return [];
}

/**
 * Robustly extracts Cinder snapshot IDs and volume sizes from Glance image properties
 * (`block_device_mapping`, `block_device_mapping_v2`, `bdm_v2`, or top-level `snapshot_id`).
 * Compatible with both JSON-stringified and pre-parsed array/object shapes.
 */
export function parseOpenStackBlockDeviceMapping(
  image: Pick<OpenStackImage, 'properties'>,
): OpenStackBlockDeviceMappingInfo {
  const properties = image.properties ?? {};
  const entries = [
    ...parseRawBdmEntries(properties.block_device_mapping),
    ...parseRawBdmEntries(properties.block_device_mapping_v2),
    ...parseRawBdmEntries(properties.bdm_v2),
  ];

  const snapshotIds: string[] = [];
  const seen = new Set<string>();
  let bootVolumeSizeGiB: number | null = null;
  let maxVolumeSizeGiB: number | null = null;

  const addSnapshotId = (rawId: unknown) => {
    if (typeof rawId !== 'string') return;
    const trimmed = rawId.trim();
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
      if (bootIndex === 0 || bootIndex === '0') {
        bootVolumeSizeGiB = ceiled;
      }
      maxVolumeSizeGiB = maxVolumeSizeGiB === null ? ceiled : Math.max(maxVolumeSizeGiB, ceiled);
    }
  }

  addSnapshotId(properties.snapshot_id ?? properties.cinder_snapshot_id);

  return { snapshotIds, bootVolumeSizeGiB, maxVolumeSizeGiB };
}

/**
 * Computes minimum system disk size (GiB) for an OpenStack Glance image, guaranteeing >= 1 GiB
 * (never persisting 0 GiB which would fail downstream flavor/volume launches):
 * 1. Glance `min_disk` (> 0)
 * 2. Cinder `block_device_mapping` root (`boot_index === 0`) or max `volume_size` (> 0)
 * 3. `Math.ceil((virtual_size || size) / 1GiB)` (> 0)
 * 4. Explicit fallback disk size (e.g. source volume/flavor size or import systemDiskSize, > 0)
 * 5. Floor default of 20 GiB
 */
export function resolveOpenStackImageDiskSizeGiB(
  image: Pick<OpenStackImage, 'minDisk' | 'virtualSize' | 'size' | 'properties'>,
  fallbackDiskSizeGiB?: number | null,
): number {
  const minDisk = readPositiveNumber(image.minDisk);
  if (minDisk !== null) {
    return Math.ceil(minDisk);
  }

  const bdm = parseOpenStackBlockDeviceMapping(image);
  const bdmSize = bdm.bootVolumeSizeGiB ?? bdm.maxVolumeSizeGiB;
  if (bdmSize !== null && bdmSize > 0) {
    return bdmSize;
  }

  const virtualBytes = readPositiveNumber(image.virtualSize);
  const rawBytes = virtualBytes ?? readPositiveNumber(image.size);
  if (rawBytes !== null) {
    return Math.max(1, Math.ceil(rawBytes / GIB_BYTES));
  }

  const fallback = readPositiveNumber(fallbackDiskSizeGiB);
  if (fallback !== null) {
    return Math.ceil(fallback);
  }

  return DEFAULT_OPENSTACK_MIN_DISK_GIB;
}

export function resolveOpenStackImageOsType(
  image: Pick<OpenStackImage, 'osType' | 'osDistro' | 'name' | 'properties'>,
): string | null {
  const explicit =
    (typeof image.osType === 'string' && image.osType.trim()) ||
    readOptionalPropString(image.properties, 'os_type');
  if (explicit) {
    const lower = explicit.toLowerCase();
    if (lower.includes('win')) return 'windows';
    if (lower.includes('linux')) return 'linux';
    return lower;
  }
  const distro =
    (typeof image.osDistro === 'string' && image.osDistro.trim()) ||
    readOptionalPropString(image.properties, 'os_distro') ||
    '';
  const probe = `${distro} ${image.name ?? ''}`;
  if (/windows/i.test(probe)) return 'windows';
  if (distro) return 'linux';
  return null;
}

export function resolveOpenStackImagePlatform(
  image: Pick<OpenStackImage, 'osDistro' | 'properties'>,
): string | null {
  return (
    (typeof image.osDistro === 'string' && image.osDistro.trim()) ||
    readOptionalPropString(image.properties, 'os_distro') ||
    null
  );
}

export function resolveOpenStackImageArchitecture(
  image: Pick<OpenStackImage, 'architecture' | 'properties'>,
): string | null {
  return (
    (typeof image.architecture === 'string' && image.architecture.trim()) ||
    readOptionalPropString(image.properties, 'hw_architecture', 'architecture') ||
    null
  );
}

export function mapOpenStackImageToSnapshot(
  image: OpenStackImage,
  lastSyncedAt: Date,
  fallbackDiskSizeGiB?: number | null,
): UpsertImageSnapshotInput {
  const status = normalizeOpenStackImageStatus(image.status);
  return {
    imageId: image.id,
    sourceImageName: image.name?.trim() || image.id,
    osType: resolveOpenStackImageOsType(image),
    platform: resolveOpenStackImagePlatform(image),
    architecture: resolveOpenStackImageArchitecture(image),
    minimumSystemDiskSize: resolveOpenStackImageDiskSizeGiB(image, fallbackDiskSizeGiB),
    status,
    isAvailable: isOpenStackImageActiveStatus(image.status),
    lastSyncedAt,
  };
}

export function sanitizeOpenStackErrorMessage(
  error: unknown,
  secrets: readonly (string | null | undefined)[],
  fallbackMessage: string,
): string {
  if (error instanceof OpenStackRequestError) {
    const code = sanitizeTextSnippet(error.code || `HTTP_${error.status}`, secrets);
    return `${fallbackMessage}（${code}）`;
  }
  if (error instanceof Error && error.message.trim()) {
    const clean = sanitizeTextSnippet(error.message, secrets);
    return clean || fallbackMessage;
  }
  return fallbackMessage;
}

function sanitizeTextSnippet(raw: string, secrets: readonly (string | null | undefined)[]): string {
  let clean = raw
    .split('\n')[0]
    .replace(/[\r\t]+/g, ' ')
    .replace(/x-auth-token\s*[:=]\s*\S+/gi, 'X-Auth-Token=***')
    .replace(/bearer\s+\S+/gi, 'Bearer ***')
    .trim()
    .slice(0, 240);
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && clean.includes(secret)) {
      clean = clean.split(secret).join('***');
    }
  }
  return clean;
}

import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

const PLATFORM_IMAGE_VIEWS = ['platform', 'mine', 'selectable'] as const;
const PLATFORM_IMAGE_VISIBILITIES = ['private', 'platform'] as const;
const COMPATIBILITY_PRESETS = ['default', 'legacy_os'] as const;
const HW_DISK_BUSES = ['virtio', 'sata', 'ide', 'scsi'] as const;
const HW_VIF_MODELS = ['virtio', 'e1000', 'rtl8139'] as const;
const HW_MACHINE_TYPES = ['pc', 'q35'] as const;
const HW_VIDEO_MODELS = ['cirrus', 'vga', 'qxl', 'virtio'] as const;
const OS_TYPES = ['linux', 'windows'] as const;
const QEMU_GUEST_AGENT_VALUES = ['yes', 'no'] as const;
const normalizeNullableHardwareProperty = ({ value }: { value: unknown }) => {
  if (value === null) return null;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized ? normalized : null;
  }
  return value;
};
export type PlatformImageView = (typeof PLATFORM_IMAGE_VIEWS)[number];
export type PlatformImageVisibility = (typeof PLATFORM_IMAGE_VISIBILITIES)[number];

export class ListPlatformImagesDto {
  @IsOptional()
  @IsIn(['me'])
  creator?: 'me';

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(192)
  assetId?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsIn(PLATFORM_IMAGE_VIEWS)
  view?: PlatformImageView;
}

export class CollectPlatformImageDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  snapshotId!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  displayName!: string;

  @IsOptional()
  @IsIn(['private'])
  visibility?: 'private';
}

export class UpdatePlatformImageDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  displayName?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsIn(PLATFORM_IMAGE_VISIBILITIES)
  visibility?: PlatformImageVisibility;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsIn(COMPATIBILITY_PRESETS)
  compatibilityPreset?: (typeof COMPATIBILITY_PRESETS)[number];

  @IsOptional()
  @Transform(normalizeNullableHardwareProperty)
  @IsIn(HW_DISK_BUSES)
  hwDiskBus?: (typeof HW_DISK_BUSES)[number] | null;

  @IsOptional()
  @Transform(normalizeNullableHardwareProperty)
  @IsIn(HW_VIF_MODELS)
  hwVifModel?: (typeof HW_VIF_MODELS)[number] | null;

  @IsOptional()
  @Transform(normalizeNullableHardwareProperty)
  @IsIn(HW_MACHINE_TYPES)
  hwMachineType?: (typeof HW_MACHINE_TYPES)[number] | null;

  @IsOptional()
  @Transform(normalizeNullableHardwareProperty)
  @IsIn(HW_VIDEO_MODELS)
  hwVideoModel?: (typeof HW_VIDEO_MODELS)[number] | null;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsIn(OS_TYPES)
  osType?: (typeof OS_TYPES)[number];

  @IsOptional()
  @Transform(normalizeNullableHardwareProperty)
  @IsIn(QEMU_GUEST_AGENT_VALUES)
  hwQemuGuestAgent?: (typeof QEMU_GUEST_AGENT_VALUES)[number] | null;
}

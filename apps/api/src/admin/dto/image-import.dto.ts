import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const IMAGE_FORMATS = ['qcow2', 'raw', 'vhd', 'vmdk', 'iso'] as const;
const OS_TYPES = ['linux', 'windows'] as const;
const ARCHITECTURES = ['x86_64', 'arm64'] as const;
const BOOT_MODES = ['BIOS', 'UEFI'] as const;
const COMPATIBILITY_PRESETS = ['default', 'legacy_os'] as const;
const HW_DISK_BUSES = ['virtio', 'sata', 'ide', 'scsi'] as const;
const HW_VIF_MODELS = ['virtio', 'e1000', 'rtl8139'] as const;
const HW_MACHINE_TYPES = ['pc', 'q35'] as const;
const HW_VIDEO_MODELS = ['cirrus', 'vga', 'qxl', 'virtio'] as const;
const QEMU_GUEST_AGENT_VALUES = ['yes', 'no'] as const;
const UPLOAD_STRATEGIES = ['auto', 'stream', 'swift_slo'] as const;

function trimString(value: unknown) {
  return typeof value === 'string' ? value.trim() : value;
}

function lowerCaseString(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

function upperCaseString(value: unknown) {
  return typeof value === 'string' ? value.trim().toUpperCase() : value;
}

export class CreateImageImportDto {
  @ValidateIf((_object, value) => value !== undefined)
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty()
  cloudContextId?: string;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty()
  displayName!: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  defaultHostName?: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  defaultPassword?: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  description?: string;

  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(OS_TYPES)
  osType!: (typeof OS_TYPES)[number];

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  platform?: string;

  @Transform(({ value }) => trimString(value))
  @IsIn(ARCHITECTURES)
  architecture!: (typeof ARCHITECTURES)[number];

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(128)
  osVersion?: string;

  @Transform(({ value }) => upperCaseString(value))
  @IsIn(BOOT_MODES)
  bootMode!: (typeof BOOT_MODES)[number];

  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(IMAGE_FORMATS)
  imageFormat!: (typeof IMAGE_FORMATS)[number];

  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(2048)
  systemDiskSize!: number;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty()
  sourceFileName!: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  sourceContentType?: string;

  @Transform(({ value }) => Number(value))
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(1)
  sourceSizeBytes!: number;

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(COMPATIBILITY_PRESETS)
  compatibilityPreset?: (typeof COMPATIBILITY_PRESETS)[number];

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(HW_DISK_BUSES)
  hwDiskBus?: (typeof HW_DISK_BUSES)[number];

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(HW_VIF_MODELS)
  hwVifModel?: (typeof HW_VIF_MODELS)[number];

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(HW_MACHINE_TYPES)
  hwMachineType?: (typeof HW_MACHINE_TYPES)[number];

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(HW_VIDEO_MODELS)
  hwVideoModel?: (typeof HW_VIDEO_MODELS)[number];

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(QEMU_GUEST_AGENT_VALUES)
  hwQemuGuestAgent?: (typeof QEMU_GUEST_AGENT_VALUES)[number];

  @IsOptional()
  @Transform(({ value }) => lowerCaseString(value))
  @IsIn(UPLOAD_STRATEGIES)
  uploadStrategy?: (typeof UPLOAD_STRATEGIES)[number];

  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1024)
  @Max(1024 * 1024 * 1024)
  segmentSizeBytes?: number;
}

export class SignImageImportSegmentDto {
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(1000)
  partNumber!: number;
}

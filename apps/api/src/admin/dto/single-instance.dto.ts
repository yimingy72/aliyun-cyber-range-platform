import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsISO8601, IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';

export class LaunchSingleInstanceDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  hostName?: string;

  @IsString()
  @IsNotEmpty()
  platformImageAssetId!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  flavorName?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  cpu!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  memory!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  systemDiskSize?: number;

  @IsOptional()
  @IsISO8601()
  expiresAt?: string;

  @IsOptional()
  @IsString()
  password?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(99)
  quantity!: number;

  @IsOptional()
  @IsString()
  remark?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(65535, { each: true })
  extraMappedPorts?: number[];
}

export class TriggerSingleInstanceActionDto {
  @IsOptional()
  @IsString()
  displayName?: string;

  @IsOptional()
  @IsString()
  defaultHostName?: string;

  @IsOptional()
  @IsString()
  defaultPassword?: string;

  @IsOptional()
  @IsString()
  description?: string;
}

export class TriggerSingleInstanceDestroyDto {}

export class TriggerSingleInstanceBatchDestroyDto {}

import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  NotEquals,
  ValidateNested,
} from 'class-validator';

export class OpenStackProviderConfigDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(512)
  authUrl!: string;

  @IsIn(['application_credential', 'password'])
  authType!: 'application_credential' | 'password';

  @IsOptional()
  @IsString()
  @MaxLength(128)
  projectId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  projectName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  userDomainName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  projectDomainName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  externalNetworkId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  externalNetworkName?: string;

  @IsOptional()
  @IsBoolean()
  insecure?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(32768)
  caCert?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  novncPublicBaseUrl?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  dnsNameservers?: string[];

  @IsOptional()
  @IsBoolean()
  bootFromVolume?: boolean;

  @IsOptional()
  @IsIn(['public', 'internal'])
  endpointInterface?: 'public' | 'internal';
}

export class BackupBucketDto {
  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, { message: '请输入有效的 OSS 存储桶名称。' })
  bucket?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-z]{2}(?:-[a-z0-9]+)+$/, { message: '请输入 OSS 桶所在的地域 ID。' })
  regionId?: string;
}

export class SaveCloudAccountContextDto {
  @IsIn(['alibaba_cloud', 'tencent_cloud', 'openstack'])
  provider!: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(192)
  cloudWorkspaceId?: string;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(80)
  displayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(63)
  imageImportBucket?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => OpenStackProviderConfigDto)
  providerConfig?: OpenStackProviderConfigDto;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(64)
  regionId?: string;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(80)
  zoneId?: string;

  @IsString()
  @Matches(/\S/)
  @NotEquals('********')
  @MaxLength(128)
  accessKeyId!: string;

  @IsString()
  @Matches(/\S/)
  @NotEquals('********')
  @MaxLength(128)
  accessKeySecret!: string;
}

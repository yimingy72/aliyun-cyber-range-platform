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

export class OpenStackEndpointOverridesDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  identity?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  compute?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  network?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  image?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  volumev3?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  objectStore?: string;
}

export class OpenStackContainerHostPoolConfigDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  managementNetworkId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  managementSubnetId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  managementSubnetCidr?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  managementSecurityGroupId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  goldenImageId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  flavorName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  availabilityZone?: string;

  @IsOptional()
  @IsBoolean()
  externalPlatformMode?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(32)
  @IsString({ each: true })
  platformSourceCidrs?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(32)
  @IsString({ each: true })
  controlPlaneCidrs?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(512)
  bootstrapEndpointUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  registryPullHost?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32768)
  registryCaCertPem?: string;
}

export class OpenStackContainerRegistryConfigDto {
  @IsOptional()
  @IsIn(['harbor', 'oci_registry'])
  type?: 'harbor' | 'oci_registry';

  @IsOptional()
  @IsString()
  @MaxLength(512)
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  pullHost?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  project?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  username?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  password?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32768)
  caCertPem?: string;

  @IsOptional()
  @IsBoolean()
  insecureSkipVerify?: boolean;
}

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
  @IsString()
  @MaxLength(512)
  novncUpstreamUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  swiftPublicBaseUrl?: string;

  @IsOptional()
  @IsBoolean()
  swiftBrowserDirect?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => OpenStackContainerHostPoolConfigDto)
  containerHostPool?: OpenStackContainerHostPoolConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => OpenStackContainerRegistryConfigDto)
  containerRegistry?: OpenStackContainerRegistryConfigDto;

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

  @IsOptional()
  @IsIn(['os-stop', 'shelve'])
  powerStopMode?: 'os-stop' | 'shelve';

  @IsOptional()
  @ValidateNested()
  @Type(() => OpenStackEndpointOverridesDto)
  endpointOverrides?: OpenStackEndpointOverridesDto;

  @IsOptional()
  @IsIn(['direct_fip', 'platform_port_mapping'])
  targetAccessMode?: 'direct_fip' | 'platform_port_mapping';

  @IsOptional()
  @IsString()
  @MaxLength(253)
  platformIngressHost?: string;
}

export class BackupBucketDto {
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,128}$/, { message: '请输入有效的备份桶/容器名称。' })
  bucket?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9._-]{1,64}$/, { message: '请输入有效的地域 ID。' })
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

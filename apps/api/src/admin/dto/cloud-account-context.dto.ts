import { applyDecorators } from '@nestjs/common';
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

const OptStr = (max: number) => applyDecorators(IsOptional(), IsString(), MaxLength(max));
const OptNonBlankStr = (max: number) => applyDecorators(IsOptional(), IsString(), Matches(/\S/), MaxLength(max));
const OptStrArray = (maxSize: number) => applyDecorators(IsOptional(), IsArray(), ArrayMaxSize(maxSize), IsString({ each: true }));
const OptBool = () => applyDecorators(IsOptional(), IsBoolean());

export class OpenStackEndpointOverridesDto {
  @OptStr(512) identity?: string;
  @OptStr(512) compute?: string;
  @OptStr(512) network?: string;
  @OptStr(512) image?: string;
  @OptStr(512) volumev3?: string;
  @OptStr(512) objectStore?: string;
}

export class OpenStackContainerHostPoolConfigDto {
  @OptStr(128) managementNetworkId?: string;
  @OptStr(128) managementSubnetId?: string;
  @OptStr(64) managementSubnetCidr?: string;
  @OptStr(128) managementSecurityGroupId?: string;
  @OptStr(128) goldenImageId?: string;
  @OptStr(128) flavorName?: string;
  @OptStr(128) availabilityZone?: string;
  @OptBool() externalPlatformMode?: boolean;
  @OptStrArray(32) platformSourceCidrs?: string[];
  @OptStrArray(32) controlPlaneCidrs?: string[];
  @OptStr(512) bootstrapEndpointUrl?: string;
  @OptStr(256) registryPullHost?: string;
  @OptStr(32768) registryCaCertPem?: string;
}

export class OpenStackContainerRegistryConfigDto {
  @IsOptional() @IsIn(['harbor', 'oci_registry']) type?: 'harbor' | 'oci_registry';
  @OptStr(512) url?: string;
  @OptStr(256) pullHost?: string;
  @OptStr(64) project?: string;
  @OptStr(128) username?: string;
  @OptStr(256) password?: string;
  @OptStr(32768) caCertPem?: string;
  @OptBool() insecureSkipVerify?: boolean;
}

export class OpenStackProviderConfigDto {
  @IsString() @Matches(/\S/) @MaxLength(512) authUrl!: string;
  @IsIn(['application_credential', 'password']) authType!: 'application_credential' | 'password';
  @OptStr(128) projectId?: string;
  @OptStr(128) projectName?: string;
  @OptStr(128) userDomainName?: string;
  @OptStr(128) projectDomainName?: string;
  @OptStr(128) externalNetworkId?: string;
  @OptStr(128) externalNetworkName?: string;
  @OptBool() insecure?: boolean;
  @OptStr(32768) caCert?: string;
  @OptStr(512) novncPublicBaseUrl?: string;
  @OptStr(512) novncUpstreamUrl?: string;
  @OptStr(512) swiftPublicBaseUrl?: string;
  @OptBool() swiftBrowserDirect?: boolean;
  @IsOptional() @ValidateNested() @Type(() => OpenStackContainerHostPoolConfigDto) containerHostPool?: OpenStackContainerHostPoolConfigDto;
  @IsOptional() @ValidateNested() @Type(() => OpenStackContainerRegistryConfigDto) containerRegistry?: OpenStackContainerRegistryConfigDto;
  @OptStrArray(8) dnsNameservers?: string[];
  @OptBool() bootFromVolume?: boolean;
  @IsOptional() @IsIn(['public', 'internal']) endpointInterface?: 'public' | 'internal';
  @IsOptional() @IsIn(['os-stop', 'shelve']) powerStopMode?: 'os-stop' | 'shelve';
  @IsOptional() @ValidateNested() @Type(() => OpenStackEndpointOverridesDto) endpointOverrides?: OpenStackEndpointOverridesDto;
  @IsOptional() @IsIn(['direct_fip', 'platform_port_mapping']) targetAccessMode?: 'direct_fip' | 'platform_port_mapping';
  @OptStr(253) platformIngressHost?: string;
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
  @IsIn(['alibaba_cloud', 'tencent_cloud', 'openstack']) provider!: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  @OptNonBlankStr(192) cloudWorkspaceId?: string;
  @OptNonBlankStr(80) displayName?: string;
  @OptStr(63) imageImportBucket?: string;
  @IsOptional() @ValidateNested() @Type(() => OpenStackProviderConfigDto) providerConfig?: OpenStackProviderConfigDto;
  @OptNonBlankStr(64) regionId?: string;
  @OptNonBlankStr(80) zoneId?: string;
  @IsString() @Matches(/\S/) @NotEquals('********') @MaxLength(128) accessKeyId!: string;
  @IsString() @Matches(/\S/) @NotEquals('********') @MaxLength(128) accessKeySecret!: string;
}

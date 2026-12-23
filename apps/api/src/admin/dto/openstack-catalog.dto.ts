import { Type } from 'class-transformer';
import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  NotEquals,
  ValidateNested,
} from 'class-validator';

import {
  OpenStackContainerRegistryConfigDto,
  OpenStackProviderConfigDto,
} from './cloud-account-context.dto';

export class OpenStackConnectionTestDto {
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

  @ValidateNested()
  @Type(() => OpenStackProviderConfigDto)
  providerConfig!: OpenStackProviderConfigDto;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(64)
  regionId?: string;
}

export class OpenStackDiscoverDto {
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(192)
  cloudAccountContextId?: string;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @NotEquals('********')
  @MaxLength(128)
  accessKeyId?: string;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @NotEquals('********')
  @MaxLength(128)
  accessKeySecret?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => OpenStackProviderConfigDto)
  providerConfig?: OpenStackProviderConfigDto;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(64)
  regionId?: string;
}

export class OpenStackRegistryTestDto {
  @ValidateNested()
  @Type(() => OpenStackContainerRegistryConfigDto)
  containerRegistry!: OpenStackContainerRegistryConfigDto;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(192)
  cloudWorkspaceId?: string;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(192)
  cloudAccountContextId?: string;
}

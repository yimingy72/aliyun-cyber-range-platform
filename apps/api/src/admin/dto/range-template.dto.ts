import { applyDecorators } from '@nestjs/common';
import { Type } from 'class-transformer';
import { isHostDnsDomain, isHostDnsIpv4 } from '@aliyun-cyber-range/scenario-runtime/compiled';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDefined,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const ReqStr = () => applyDecorators(IsString(), IsNotEmpty());
const ReqObj = () => applyDecorators(IsDefined(), IsObject());
const OptObj = () => applyDecorators(IsOptional(), IsObject());

class RangeTemplateHostDnsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(4) @ArrayUnique()
  @ValidateBy({ name: 'isHostDnsIpv4', validator: { validate: isHostDnsIpv4, defaultMessage: () => 'each DNS server must be a usable IPv4 address' } }, { each: true })
  servers!: string[];

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(16) @ArrayUnique()
  @IsString({ each: true }) @IsNotEmpty({ each: true }) @MaxLength(128, { each: true }) @Matches(/^[^\x00-\x1f\x7f]+$/, { each: true })
  nicIds!: string[];

  @ValidateIf((_object, value) => value !== undefined) @IsDefined()
  @ValidateBy({ name: 'isHostDnsDomain', validator: { validate: isHostDnsDomain, defaultMessage: () => 'DNS domain must be a valid ASCII domain name' } })
  domain?: string;
}

class RangeTemplateNetworkZoneDto {
  @ReqStr() key!: string;
  @ReqStr() name!: string;
  @ReqStr() purpose!: string;
  @ReqStr() cidr!: string;
  @IsOptional() @IsBoolean() isPublicEntry?: boolean;
}

class RangeTemplateHostDto {
  @ReqStr() key!: string;
  @ReqStr() name!: string;
  @IsOptional() @ReqStr() hostName?: string;
  @ReqStr() zoneKey!: string;
  @ReqStr() role!: string;
  @ReqStr() privateIp!: string;
  @IsOptional() @IsBoolean() exposePublic?: boolean;
  @ValidateIf((_object, value) => value !== undefined) @IsDefined() @IsObject() @ValidateNested() @Type(() => RangeTemplateHostDnsDto)
  dns?: RangeTemplateHostDnsDto;
}

class RangeTemplateEntryProtocolDto {
  @ReqStr() protocol!: string;
  @IsInt() @Min(1) @Max(65535) port!: number;
}

class RangeTemplatePublicEntryDto {
  @ReqStr() hostKey!: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => RangeTemplateEntryProtocolDto)
  protocols!: RangeTemplateEntryProtocolDto[];
}

class RangeTemplateTopologySpecDto {
  @ReqStr() vpcCidr!: string;
  @IsDefined() @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => RangeTemplateNetworkZoneDto)
  networkZones!: RangeTemplateNetworkZoneDto[];
  @IsDefined() @IsArray() @ValidateNested({ each: true }) @Type(() => RangeTemplateHostDto)
  hosts!: RangeTemplateHostDto[];
  @IsOptional() @IsArray() containers?: Record<string, unknown>[];
  @IsDefined() @ValidateNested() @Type(() => RangeTemplatePublicEntryDto) publicEntry!: RangeTemplatePublicEntryDto;
  @OptObj() executionPolicies?: Record<string, unknown>;
}

class RangeTemplateTopologyPayloadDto {
  @IsDefined() @ValidateNested() @Type(() => RangeTemplateTopologySpecDto) topologySpec!: RangeTemplateTopologySpecDto;
  @ReqObj() topologyGraph!: Record<string, unknown>;
  @ReqObj() scenarioTemplateSpec!: Record<string, unknown>;
  @ReqObj() compiledProvisionSpec!: Record<string, unknown>;
  @ReqObj() compiledSpec!: Record<string, unknown>;
}

export class CreateRangeTemplateDto extends RangeTemplateTopologyPayloadDto {
  @ReqStr() name!: string;
  @IsOptional() @IsString() description?: string;
  @OptObj() variableSchema?: Record<string, unknown>;
  @OptObj() outputSchema?: Record<string, unknown>;
  @OptObj() defaultNetworkPolicy?: Record<string, unknown>;
}

export class UpdateRangeTemplateDto {
  @IsInt() @Min(1) expectedRevision!: number;
  @IsOptional() @ReqStr() name?: string;
  @IsOptional() @IsString() description?: string;
}

export class SaveRangeTemplateTopologyDto extends RangeTemplateTopologyPayloadDto {
  @IsInt() @Min(1) expectedRevision!: number;
}

export class RangeTemplateRevisionDto {
  @IsInt() @Min(1) expectedRevision!: number;
}

import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';

export class PlatformRoleQueryDto {
  @IsOptional() @IsString() @Matches(/^[1-9]\d*$/) page?: string;
  @IsOptional() @IsString() @Matches(/^[1-9]\d*$/) pageSize?: string;
  @IsOptional() @IsString() @MaxLength(192) search?: string;
  @IsOptional() @IsIn(['all', 'preset', 'custom']) type?: 'all' | 'preset' | 'custom';
}

export class CreatePlatformRoleDto {
  @IsOptional() @IsUUID() operationId?: string;
  @IsString() @MinLength(1) @MaxLength(40) name!: string;
  @IsOptional() @IsString() @MaxLength(120) description?: string;
  @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) permissions!: string[];
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
  @IsOptional() @IsInt() @Min(1) expectedRevision?: number;
}
export class AssignPlatformRoleDto {
  @IsString() @MinLength(1) @MaxLength(192) userId!: string;
  @IsString() @MinLength(1) @MaxLength(192) roleKey!: string;
  @IsIn(['platform', 'workspace', 'class']) scopeType!: 'platform' | 'workspace' | 'class';
  @IsString() @MaxLength(192) scopeId!: string;
  @ValidateIf((_object, value) => value !== undefined) @IsInt() @Min(1) expectedRevision?: number;
}
export class BindAccountWorkspaceDto {
  @IsString() @MinLength(1) @MaxLength(192) cloudWorkspaceId!: string;
}

export class AccountRoleAccessInputDto {
  @IsString() @MinLength(1) @MaxLength(192) roleKey!: string;
  @IsIn(['platform', 'workspace', 'class']) scopeType!: 'platform' | 'workspace' | 'class';
  @IsString() @MaxLength(192) scopeId!: string;
  @ValidateIf((_object, value) => value !== undefined) @IsInt() @Min(1) expectedRevision?: number;
}

export class AccountPermissionOverrideInputDto {
  @IsString() @MinLength(1) @MaxLength(192) permission!: string;
  @IsIn(['grant', 'deny']) effect!: 'grant' | 'deny';
}

export class UpdateAccountAccessDto {
  @IsOptional() @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => AccountRoleAccessInputDto)
  roles?: AccountRoleAccessInputDto[];

  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => AccountPermissionOverrideInputDto)
  permissionOverrides?: AccountPermissionOverrideInputDto[];
}

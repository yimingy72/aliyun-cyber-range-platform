import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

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

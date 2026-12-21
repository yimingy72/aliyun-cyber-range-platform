import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

export class AccountRoleInputDto {
  @IsString() @MinLength(1) @MaxLength(192) roleKey!: string;
  @IsIn(['platform', 'workspace', 'class']) scopeType!: 'platform' | 'workspace' | 'class';
  @IsString() @MaxLength(192) scopeId!: string;
  @IsOptional() @IsInt() @Min(1) expectedRevision?: number;
}
export class CreatePlatformAccountDto {
  @IsString() @MinLength(8) @MaxLength(192) operationId!: string;
  @IsString() @MinLength(1) @MaxLength(64) username!: string;
  @IsString() @MinLength(1) @MaxLength(80) displayName!: string;
  @IsOptional() @IsString() @MaxLength(256) password?: string;
  @IsOptional() @IsString() @MaxLength(192) cloudWorkspaceId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => AccountRoleInputDto) roles!: AccountRoleInputDto[];
}
export class CreateTeachingTeacherDto {
  @IsString() @MinLength(8) @MaxLength(192) operationId!: string;
  @IsString() @MinLength(1) @MaxLength(64) username!: string;
  @IsString() @MinLength(1) @MaxLength(80) displayName!: string;
  @IsOptional() @IsString() @MaxLength(256) password?: string;
}
export class AdoptPlatformAccountDto {
  @IsString() @MinLength(8) @MaxLength(192) operationId!: string;
  @IsString() @MinLength(1) @MaxLength(192) subject!: string;
  @IsOptional() @IsString() @MaxLength(192) cloudWorkspaceId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => AccountRoleInputDto) roles!: AccountRoleInputDto[];
}
export class UpdatePlatformAccountDto {
  @IsOptional() @IsString() @MinLength(8) @MaxLength(192) operationId?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) username?: string;
  @IsString() @MinLength(1) @MaxLength(80) displayName!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}
export class PlatformAccountStatusDto {
  @IsString() @MinLength(8) @MaxLength(192) operationId!: string;
  @IsIn(['active', 'disabled']) status!: 'active' | 'disabled';
  @IsOptional() @IsBoolean() confirmExternalDisabled?: boolean;
}
export class PlatformAccountPasswordDto {
  @IsString() @MinLength(8) @MaxLength(192) operationId!: string;
  @IsOptional() @IsString() @MaxLength(256) password?: string;
}
export class ReconcilePlatformAccountOperationDto {
  @IsOptional() @IsString() @MaxLength(40) expectedUpdatedAt?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(192) subject?: string;
  @IsOptional() @IsBoolean() confirmExternalDisabled?: boolean;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => AccountRoleInputDto) roles?: AccountRoleInputDto[];
}

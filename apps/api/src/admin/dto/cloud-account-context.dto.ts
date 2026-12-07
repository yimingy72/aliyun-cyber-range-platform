import { IsIn, IsOptional, IsString, Matches, MaxLength, NotEquals } from 'class-validator';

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
  @IsIn(['alibaba_cloud', 'tencent_cloud'])
  provider!: 'alibaba_cloud' | 'tencent_cloud';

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

import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdminAuthGuard } from './admin-auth.guard';
import { PlatformPortMappingService } from './platform-port-mapping.service';

export class CreatePlatformPortMappingDto {
  @IsOptional()
  @IsIn(['single_vm', 'range_vm'])
  resourceType?: 'single_vm' | 'range_vm';

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  resourceId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  nodeKey?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  targetPort!: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  label?: string;
}

function requireOpenStackWorkspaceScope() {
  const scope = getCurrentCloudWorkspaceScope();
  if (!scope || 'system' in scope) {
    throw new ForbiddenException('Cloud workspace scope is required.');
  }
  if (scope.provider !== 'openstack') {
    throw new ForbiddenException('仅 OpenStack 工作空间支持平台动态端口映射。');
  }
  return scope;
}

@Controller('admin/openstack/port-mappings')
@UseGuards(AdminAuthGuard)
export class PlatformPortMappingController {
  constructor(private readonly portMappings: PlatformPortMappingService) {}

  @Get()
  list(
    @Req() request: AuthenticatedPlatformRequest,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
  ) {
    const scope = requireOpenStackWorkspaceScope();
    return this.portMappings.listMappingsForUser(request.adminUser, scope.cloudWorkspaceId, {
      resourceType,
      resourceId,
    });
  }

  @Post()
  create(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() body: CreatePlatformPortMappingDto,
  ) {
    const scope = requireOpenStackWorkspaceScope();
    if (scope.isReadOnly) {
      throw new ForbiddenException('只读工作空间不可创建端口映射。');
    }
    return this.portMappings.createCustomVmMappingForUser(
      request.adminUser,
      scope.cloudWorkspaceId,
      body,
    );
  }

  @Delete(':id')
  remove(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    const scope = requireOpenStackWorkspaceScope();
    if (scope.isReadOnly) {
      throw new ForbiddenException('只读工作空间不可删除端口映射。');
    }
    return this.portMappings.deleteCustomMappingForUser(
      request.adminUser,
      scope.cloudWorkspaceId,
      id,
    );
  }
}

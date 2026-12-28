import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdminAuthGuard } from './admin-auth.guard';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import {
  OpenStackConnectionTestDto,
  OpenStackDiscoverDto,
  OpenStackRegistryTestDto,
} from './dto/openstack-catalog.dto';

@Controller('admin/openstack')
@UseGuards(AdminAuthGuard)
export class OpenStackCatalogController {
  constructor(private readonly cloudAccountContextsService: CloudAccountContextsService) {}

  @Post('test-connection')
  testConnection(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() payload: OpenStackConnectionTestDto,
  ) {
    if (!request.adminUser.isPlatformManager) {
      throw new ForbiddenException('仅管理员可测试 OpenStack 账号连通性。');
    }
    return this.cloudAccountContextsService.testOpenStackConnection(payload);
  }

  @Post('test-registry')
  testRegistryConnection(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() payload: OpenStackRegistryTestDto,
  ) {
    if (!request.adminUser.isPlatformManager) {
      throw new ForbiddenException('仅管理员可测试容器镜像仓库连通性。');
    }
    return this.cloudAccountContextsService.testOpenStackRegistryConnection(payload);
  }

  @Post('discover')
  discover(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() payload: OpenStackDiscoverDto,
  ) {
    if (!request.adminUser.isPlatformManager) {
      throw new ForbiddenException('仅管理员可发现 OpenStack 集群资源。');
    }
    return this.cloudAccountContextsService.discoverOpenStackResources(payload);
  }

  @Post('contexts/:contextId/test-connection')
  testSavedConnection(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('contextId') contextId: string,
  ) {
    if (!request.adminUser.isPlatformManager) {
      throw new ForbiddenException('仅管理员可测试 OpenStack 账号连通性。');
    }
    return this.cloudAccountContextsService.testSavedOpenStackConnection(contextId);
  }

  @Get('contexts/:contextId/regions')
  listRegions(@Param('contextId') contextId: string) {
    return this.cloudAccountContextsService.listOpenStackRegions(contextId);
  }

  @Get('contexts/:contextId/availability-zones')
  listAvailabilityZones(
    @Param('contextId') contextId: string,
    @Query('regionId') regionId?: string,
  ) {
    return this.cloudAccountContextsService.listOpenStackAvailabilityZones(contextId, regionId);
  }

  @Get('contexts/:contextId/external-networks')
  listExternalNetworks(
    @Param('contextId') contextId: string,
    @Query('regionId') regionId?: string,
  ) {
    return this.cloudAccountContextsService.listOpenStackExternalNetworks(contextId, regionId);
  }

  @Get('flavors')
  listWorkspaceFlavors(@Query('regionId') regionId?: string) {
    return this.cloudAccountContextsService.listCurrentWorkspaceOpenStackFlavors(regionId);
  }

  @Get('contexts/:contextId/flavors')
  listFlavors(
    @Param('contextId') contextId: string,
    @Query('regionId') regionId?: string,
  ) {
    return this.cloudAccountContextsService.listOpenStackFlavors(contextId, regionId);
  }
}

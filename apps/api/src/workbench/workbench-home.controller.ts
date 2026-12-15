import { Controller, Get, Header, Query, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { WorkbenchHomeService } from './workbench-home.service';

@Controller('admin/workbench')
@UseGuards(AdminAuthGuard)
export class WorkbenchHomeController {
  constructor(private readonly home: WorkbenchHomeService) {}

  @Get('home')
  @Header('Cache-Control', 'private, no-store')
  get(
    @Req() request: AuthenticatedPlatformRequest,
    @Query('instanceView') instanceView?: string,
    @Query('includeInstances') includeInstances?: string,
    @Query('includeMaterials') includeMaterials?: string,
  ) {
    return this.home.get(
      request.adminUser,
      request.headers['x-cloud-workspace-id'],
      instanceView,
      includeInstances !== '0',
      includeMaterials !== '0',
    );
  }

  @Get('instances')
  @Header('Cache-Control', 'private, no-store')
  getInstances(@Req() request: AuthenticatedPlatformRequest, @Query('page') page?: string, @Query('instanceView') view?: string) {
    return this.home.getInstancePage(request.adminUser, request.headers['x-cloud-workspace-id'], page, view);
  }

  @Get('templates')
  @Header('Cache-Control', 'private, no-store')
  getTemplates(
    @Req() request: AuthenticatedPlatformRequest,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('q') q?: string,
  ) {
    return this.home.getTemplatePage(request.adminUser, request.headers['x-cloud-workspace-id'], page, pageSize, q);
  }

  @Get('images')
  @Header('Cache-Control', 'private, no-store')
  getImages(
    @Req() request: AuthenticatedPlatformRequest,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('q') q?: string,
  ) {
    return this.home.getImagePage(request.adminUser, request.headers['x-cloud-workspace-id'], page, pageSize, q);
  }
}

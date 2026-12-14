import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdminAuthGuard } from './admin-auth.guard';
import {
  OpenStackContainerImagesService,
  type RegisterOpenStackContainerImageInput,
} from './openstack-container-images.service';

@Controller('admin/openstack/container-images')
@UseGuards(AdminAuthGuard)
export class OpenStackContainerImagesController {
  constructor(private readonly service: OpenStackContainerImagesService) {}

  @Get()
  list(@Req() request: AuthenticatedPlatformRequest, @Query('search') search?: string) {
    return this.service.list(request.adminUser, { search });
  }

  @Post('sync')
  @HttpCode(200)
  sync(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() body?: { registryUrl?: string },
  ) {
    return this.service.syncFromRegistry(request.adminUser, {
      registryUrl: body?.registryUrl,
    });
  }

  @Post()
  register(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() body: RegisterOpenStackContainerImageInput,
  ) {
    return this.service.register(body, request.adminUser);
  }

  @Delete(':id')
  @HttpCode(200)
  remove(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Query('deleteFromRegistry') deleteFromRegistry?: string,
  ) {
    return this.service.remove(id, request.adminUser, {
      deleteFromRegistry: deleteFromRegistry === 'true' || deleteFromRegistry === '1',
    });
  }
}

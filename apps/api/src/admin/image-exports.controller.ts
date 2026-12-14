import type { IncomingMessage, ServerResponse } from 'node:http';

import { Body, Controller, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from './admin-auth.guard';
import { CurrentAdminUser } from './current-admin-user.decorator';
import type { SessionUserProfile } from './admin-user-auth';
import { CreateImageExportDto } from './dto/image-export.dto';
import { ImageExportsService } from './image-exports.service';

@Controller('admin/image-exports')
@UseGuards(AdminAuthGuard)
export class ImageExportsController {
  constructor(private readonly imageExportsService: ImageExportsService) {}

  @Get()
  list(@CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageExportsService.listExports(currentUser);
  }

  @Post()
  create(@Body() body: CreateImageExportDto, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageExportsService.createExport(body, currentUser);
  }

  @Get(':id')
  get(@Param('id') id: string, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageExportsService.getExport(id, currentUser);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageExportsService.cancelExport(id, currentUser);
  }

  @Get(':id/download-stream')
  downloadStream(
    @Param('id') id: string,
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @CurrentAdminUser() currentUser: SessionUserProfile,
  ) {
    const controller = new AbortController();
    const onAborted = () => controller.abort();
    request.once('aborted', onAborted);
    return this.imageExportsService
      .streamFallbackDownload(id, currentUser, response, controller.signal)
      .finally(() => {
        request.off('aborted', onAborted);
      });
  }
}

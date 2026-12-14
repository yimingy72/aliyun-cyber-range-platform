import type { IncomingMessage } from 'node:http';

import { Body, Controller, Get, Param, Post, Put, Req, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from './admin-auth.guard';
import { CurrentAdminUser } from './current-admin-user.decorator';
import type { SessionUserProfile } from './admin-user-auth';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { CreateImageImportDto } from './dto/image-import.dto';
import { ImageImportsService } from './image-imports.service';

@Controller('admin/image-imports')
@UseGuards(AdminAuthGuard)
export class ImageImportsController {
  constructor(private readonly imageImportsService: ImageImportsService) {}

  @Get()
  list(@CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageImportsService.list(currentUser);
  }

  @Post()
  create(@Body() body: CreateImageImportDto, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageImportsService.createUpload(body, currentUser);
  }

  @Get(':id')
  get(@Param('id') id: string, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageImportsService.get(id, currentUser);
  }

  @Post(':id/complete')
  complete(@Param('id') id: string, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageImportsService.completeUpload(id, currentUser);
  }

  @Post(':id/retry')
  retry(@Param('id') id: string, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageImportsService.retry(id, currentUser);
  }

  @Put(':id/upload-stream')
  uploadStream(
    @Param('id') id: string,
    @Req() request: IncomingMessage & AuthenticatedPlatformRequest,
    @CurrentAdminUser() currentUser: SessionUserProfile,
  ) {
    const controller = new AbortController();
    const onAborted = () => controller.abort();
    const onClose = () => {
      if (!request.complete && !request.readableEnded) {
        controller.abort();
      }
    };
    request.once('aborted', onAborted);
    request.once('close', onClose);
    return this.imageImportsService
      .uploadOpenStackStream(
        id,
        request,
        {
          contentLengthHeader: request.headers['content-length'],
          uploadSessionToken: request.headers['x-upload-session-token'],
          abortSignal: controller.signal,
        },
        currentUser,
      )
      .finally(() => {
        request.off('aborted', onAborted);
        request.off('close', onClose);
      });
  }
}

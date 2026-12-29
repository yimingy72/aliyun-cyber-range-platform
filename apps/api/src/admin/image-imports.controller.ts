import type { IncomingMessage } from 'node:http';

import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Put, Req, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from './admin-auth.guard';
import { CurrentAdminUser } from './current-admin-user.decorator';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { CreateImageImportDto, SignImageImportSegmentDto } from './dto/image-import.dto';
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

  @Post(':id/slo/segment-url')
  @HttpCode(200)
  signSloSegmentUrl(
    @Param('id') id: string,
    @Body() body: SignImageImportSegmentDto,
    @CurrentAdminUser() currentUser: SessionUserProfile,
  ) {
    return this.imageImportsService.signOpenStackSloSegmentUrl(id, body.partNumber, currentUser);
  }

  @Get(':id/slo/segments')
  listSloSegments(@Param('id') id: string, @CurrentAdminUser() currentUser: SessionUserProfile) {
    return this.imageImportsService.listOpenStackSloSegments(id, currentUser);
  }

  @Put(':id/upload-stream')
  uploadStream(
    @Param('id') id: string,
    @Req() request: IncomingMessage & AuthenticatedPlatformRequest,
    @CurrentAdminUser() currentUser: SessionUserProfile,
  ) {
    const rawContentType = request.headers['content-type'];
    const contentType = (Array.isArray(rawContentType) ? rawContentType[0] : rawContentType ?? '').toLowerCase();
    if (contentType.includes('application/json') || contentType.includes('application/x-www-form-urlencoded')) {
      throw new BadRequestException('流式上传接口仅接受二进制流（如 application/octet-stream），不接受 JSON 或表单编码。');
    }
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

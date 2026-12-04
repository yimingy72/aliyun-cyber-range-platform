import { Body, Controller, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingImportPreviewService } from './teaching-import-preview.service';

@Controller('admin/teaching')
@UseGuards(AdminAuthGuard)
export class TeachingImportPreviewController {
  constructor(private readonly imports: TeachingImportPreviewService) {}

  @Post('classes/:classId/imports/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  preview(@Req() request: AuthenticatedPlatformRequest, @Param('classId') classId: string, @Body() body: unknown) {
    return this.imports.preview(request, classId, body, request.headers['x-cloud-workspace-id']);
  }
}

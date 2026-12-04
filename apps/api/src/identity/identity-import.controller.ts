import { BadRequestException, ConflictException, Body, Controller, Get, Header, Param, Post, Req, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { IdentityImportService } from './identity-import.service';

@Controller('admin/identity')
@UseGuards(AdminAuthGuard)
export class IdentityImportController {
  constructor(private readonly imports: IdentityImportService) {}

  @Post('imports/preview')
  preview(@Req() request: AuthenticatedPlatformRequest, @Body() body: { filename?: string; contentBase64?: string }) {
    return this.imports.preview(request.adminUser, body.filename ?? 'import.csv', this.bytes(body.contentBase64), request.headers['x-cloud-workspace-id']);
  }

  @Post('imports')
  confirm(@Req() request: AuthenticatedPlatformRequest, @Body() body: { filename?: string; contentBase64?: string }) {
    throw new ConflictException({ code: 'LEGACY_IMPORT_READ_ONLY', message: '旧同步导入已停止执行，请从教学管理的单班导入入口创建持久批次。' });
  }

  @Post('imports/:batchId/rows/:operationKey/retry')
  retry(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') batchId: string, @Param('operationKey') operationKey: string) {
    throw new ConflictException({ code: 'LEGACY_IMPORT_READ_ONLY', message: '旧批次保留只读记录，未决身份请由管理员核验原操作，不能重新执行同步建号。' });
  }

  @Get('imports/:batchId/result')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  result(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') batchId: string) {
    return this.imports.result(request.adminUser, batchId, request.headers['x-cloud-workspace-id']);
  }

  private bytes(contentBase64?: string) {
    if (!contentBase64 || contentBase64.length > 2_000_000) throw new BadRequestException('请上传 CSV 或工作表。');
    return Buffer.from(contentBase64, 'base64');
  }
}

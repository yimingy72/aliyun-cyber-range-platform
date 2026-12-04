import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, StreamableFile, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingDurableImportsService } from './teaching-durable-imports.service';

@Controller('admin/teaching')
@UseGuards(AdminAuthGuard)
export class TeachingDurableImportsController {
  constructor(private readonly imports: TeachingDurableImportsService) {}
  @Post('classes/:classId/imports') @HttpCode(202) @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  confirm(@Req() request: AuthenticatedPlatformRequest, @Param('classId') classId: string,
    @Body() input: { operationId: string; expectedVersion: number; filename: string; contentBase64: string; createLineNumbers: number[]; skipLineNumbers: number[] }) {
    return this.imports.confirm(request, classId, input, request.headers['x-cloud-workspace-id']);
  }
  @Get('imports') @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedPlatformRequest, @Query() query: { page?: string; pageSize?: string; classId?: string }) { return this.imports.list(request, query, request.headers['x-cloud-workspace-id']); }
  @Get('imports/:batchId') @Header('Cache-Control', 'no-store')
  detail(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string, @Query() query: { page?: string; pageSize?: string }) { return this.imports.detail(request, id, query, request.headers['x-cloud-workspace-id']); }
  @Post('imports/:batchId/retry') @Header('Cache-Control', 'no-store')
  retry(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string, @Body() input: { expectedRevision?: number }) { return this.imports.retry(request, id, input, request.headers['x-cloud-workspace-id']); }
  @Post('imports/:batchId/stop') @Header('Cache-Control', 'no-store')
  stop(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string, @Body() input: { expectedRevision?: number }) { return this.imports.stop(request, id, input, request.headers['x-cloud-workspace-id']); }
  @Post('imports/:batchId/rows/:rowId/renew-credential') @Header('Cache-Control', 'no-store')
  renew(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string, @Param('rowId') rowId: string, @Body() input: { expectedUpdatedAt?: string; password?: string }) { return this.imports.renewCredential(request, id, rowId, input, request.headers['x-cloud-workspace-id']); }
  @Get('imports/:batchId/result') @Header('Cache-Control', 'no-store') @Header('Content-Type', 'text/csv; charset=utf-8') @Header('Content-Disposition', 'attachment; filename="import-result.csv"')
  result(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string) { return this.imports.result(request, id, request.headers['x-cloud-workspace-id']); }
  @Post('imports/:batchId/password-records') @HttpCode(200) @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  passwordRecords(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string, @Body() input: { operationIds?: string[] }) {
    return this.imports.passwordRecords(request, id, input, request.headers['x-cloud-workspace-id']);
  }
  @Post('imports/:batchId/credentials') @HttpCode(200) @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  async credentials(@Req() request: AuthenticatedPlatformRequest, @Param('batchId') id: string, @Body() input: { operationIds?: string[] }) {
    return new StreamableFile(await this.imports.credentials(request, id, input, request.headers['x-cloud-workspace-id']), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="initial-credentials.xlsx"',
    });
  }
}

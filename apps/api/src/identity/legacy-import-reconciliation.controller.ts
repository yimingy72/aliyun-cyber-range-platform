import { Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingLegacyImportReconciliationService } from './legacy-import-reconciliation.service';
@Controller('admin/identity/imports')
@UseGuards(AdminAuthGuard)
export class TeachingLegacyImportReconciliationController {
  constructor(private readonly imports: TeachingLegacyImportReconciliationService) {}
  @Get('legacy') @Header('Cache-Control', 'no-store')
  list(@Req() req: AuthenticatedPlatformRequest, @Query() query: { classId?: string; page?: string; pageSize?: string }) { return this.imports.list(req, query, req.headers['x-cloud-workspace-id']); }
  @Get(':batchId/rows/:operationKey/reconciliation') @Header('Cache-Control', 'no-store')
  detail(@Req() req: AuthenticatedPlatformRequest, @Param('batchId') batchId: string, @Param('operationKey') key: string) { return this.imports.detail(req, batchId, key, req.headers['x-cloud-workspace-id']); }
  @Post(':batchId/rows/:operationKey/reconciliation') @Header('Cache-Control', 'no-store')
  reconcile(@Req() req: AuthenticatedPlatformRequest, @Param('batchId') batchId: string, @Param('operationKey') key: string, @Body() input: { expectedSnapshot?: string; subject?: string; issuer?: string }) { return this.imports.reconcile(req, batchId, key, input, req.headers['x-cloud-workspace-id']); }
}

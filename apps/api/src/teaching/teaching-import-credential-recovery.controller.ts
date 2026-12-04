import { Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingImportCredentialRecoveryService } from './teaching-import-credential-recovery.service';
@Controller('admin/teaching/imports/:batchId')
@UseGuards(AdminAuthGuard)
export class TeachingImportCredentialRecoveryController {
  constructor(private readonly recoveries: TeachingImportCredentialRecoveryService) {}
  @Get('credential-recoveries') @Header('Cache-Control', 'no-store')
  list(@Req() req: AuthenticatedPlatformRequest, @Param('batchId') batchId: string) { return this.recoveries.list(req, batchId, req.headers['x-cloud-workspace-id']); }
  @Get('credential-recoveries/:recoveryId') @Header('Cache-Control', 'no-store')
  detail(@Req() req: AuthenticatedPlatformRequest, @Param('batchId') batchId: string, @Param('recoveryId') recoveryId: string, @Query() query: { page?: string; pageSize?: string }) { return this.recoveries.detail(req, batchId, recoveryId, query, req.headers['x-cloud-workspace-id']); }
  @Post('credential-recoveries/:recoveryId/stop') @Header('Cache-Control', 'no-store')
  stop(@Req() req: AuthenticatedPlatformRequest, @Param('batchId') batchId: string, @Param('recoveryId') recoveryId: string) { return this.recoveries.stop(req, batchId, recoveryId, req.headers['x-cloud-workspace-id']); }
  @Post('credential-recoveries/:recoveryId/retry') @Header('Cache-Control', 'no-store')
  retry(@Req() req: AuthenticatedPlatformRequest, @Param('batchId') batchId: string, @Param('recoveryId') recoveryId: string, @Body() input: { regenerateExpiredMaterial?: boolean }) { return this.recoveries.retry(req, batchId, recoveryId, input, req.headers['x-cloud-workspace-id']); }
}

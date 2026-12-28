import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, StreamableFile, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingLearnerLifecycleService } from './teaching-learner-lifecycle.service';
import { TeachingLearnerAccountsService } from './teaching-learner-accounts.service';
@Controller('admin/teaching')
@UseGuards(AdminAuthGuard)
export class TeachingLearnerAccountsController {
  constructor(private readonly accounts: TeachingLearnerAccountsService, private readonly lifecycle: TeachingLearnerLifecycleService) {}
  @Get('learners/:id/account-actions') @Header('Cache-Control', 'no-store')
  actions(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.lifecycle.actions(req, id, req.headers['x-cloud-workspace-id']); }
  @Post('learners/:id/account-status') @Header('Cache-Control', 'no-store')
  status(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { operationId: string; expectedVersion: number; status: 'active' | 'disabled'; classId?: string }) { return this.lifecycle.status(req, id, body, req.headers['x-cloud-workspace-id']); }
  @Post('learners/:id/reset-password') @Header('Cache-Control', 'no-store')
  password(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { operationId: string; expectedVersion: number; password?: string; classId?: string }) { return this.lifecycle.password(req, id, body, req.headers['x-cloud-workspace-id']); }
  @Post('learners/:id/delete-account') @Header('Cache-Control', 'no-store')
  deleteAccount(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { operationId: string; expectedVersion: number; classId?: string }) { return this.lifecycle.deleteAccount(req, id, body, req.headers['x-cloud-workspace-id']); }
  @Get('learner-operations') @Header('Cache-Control', 'no-store')
  list(@Req() req: AuthenticatedPlatformRequest, @Query() query: { page?: string; pageSize?: string; classId?: string; userId?: string; scope?: string }) {
    return this.accounts.list(req, query, req.headers['x-cloud-workspace-id']);
  }
  @Post('classes/:id/learners/create') create(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { operationId: string; username: string; displayName?: string; password?: string; studentNo?: string; email?: string; expectedVersion?: number }) { return this.accounts.create(req,id,body,req.headers['x-cloud-workspace-id']); }
  @Get('learner-operations/:id') @Header('Cache-Control','no-store') operation(@Req() req: AuthenticatedPlatformRequest,@Param('id') id: string) { return this.accounts.operation(req,id,req.headers['x-cloud-workspace-id']); }
  @Post('learner-operations/:id/retry') retry(@Req() req: AuthenticatedPlatformRequest,@Param('id') id: string) { return this.accounts.retry(req,id,req.headers['x-cloud-workspace-id']); }
  @Post('learner-operations/:id/reconcile') reconcile(@Req() req: AuthenticatedPlatformRequest,@Param('id') id: string,@Body() body: { subject?: string; expectedUpdatedAt?: string; resetExpiredCredential?: boolean; password?: string }) { return this.accounts.reconcile(req,id,body,req.headers['x-cloud-workspace-id']); }
  @Post('learners/:id/password-record') @Header('Cache-Control','no-store') @Header('Pragma','no-cache')
  passwordRecord(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.accounts.passwordRecord(req, id, req.headers['x-cloud-workspace-id']); }
  @Post('classes/:id/learners/accounts.xlsx') @HttpCode(200) @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  async classAccountWorkbook(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { userIds?: string[] }) {
    return new StreamableFile(await this.accounts.classAccountWorkbook(req, id, body?.userIds, req.headers['x-cloud-workspace-id']), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="learner-accounts.xlsx"',
    });
  }
  @Post('learner-operations/:id/credential') @Header('Cache-Control','no-store') @Header('Pragma','no-cache') credential(@Req() req: AuthenticatedPlatformRequest,@Param('id') id: string) { return this.accounts.credential(req,id,req.headers['x-cloud-workspace-id']); }
}

import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, StreamableFile, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingLearnerPasswordResetsService } from './teaching-learner-password-resets.service';

@Controller('admin/teaching/learner-password-resets')
@UseGuards(AdminAuthGuard)
export class TeachingLearnerPasswordResetsController {
  constructor(private readonly resets: TeachingLearnerPasswordResetsService) {}

  @Post() @HttpCode(202) @Header('Cache-Control', 'no-store')
  create(@Req() request: AuthenticatedPlatformRequest,
    @Body() input: { operationId: string; confirmPasswordReplacement: boolean; items: { userId: string; expectedIdentityVersion: number; expectedCredentialVersion: number }[] }) {
    return this.resets.create(request, input, request.headers['x-cloud-workspace-id']);
  }

  @Get(':id') @Header('Cache-Control', 'no-store')
  get(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query() query: { page?: string; pageSize?: string }) {
    return this.resets.get(request, id, query, request.headers['x-cloud-workspace-id']);
  }

  @Post(':id/password-records') @HttpCode(200) @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  passwordRecords(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: { operationIds?: string[] }) {
    return this.resets.passwordRecords(request, id, input, request.headers['x-cloud-workspace-id']);
  }

  @Post(':id/password-records.xlsx') @HttpCode(200) @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  async passwordWorkbook(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: { operationIds?: string[] }) {
    return new StreamableFile(await this.resets.passwordWorkbook(request, id, input, request.headers['x-cloud-workspace-id']), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="password-reset-results.xlsx"',
    });
  }
}

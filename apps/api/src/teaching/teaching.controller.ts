import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingClassService } from './teaching-class.service';

@Controller('admin/teaching')
@UseGuards(AdminAuthGuard)
export class TeachingController {
  constructor(private readonly classes: TeachingClassService) {}

  @Get('classes')
  list(@Req() request: AuthenticatedPlatformRequest, @Query() query: { scope?: string; page?: string; pageSize?: string; search?: string; status?: string; teacherId?: string }) {
    if (query.page !== undefined || query.pageSize !== undefined) return this.classes.page(request.adminUser, request.headers['x-cloud-workspace-id'], query);
    return this.classes.list(request.adminUser, request.headers['x-cloud-workspace-id'], query.scope);
  }

  @Post('classes')
  create(@Req() request: AuthenticatedPlatformRequest, @Body() body: { name?: string; expiresAt?: string; operationId?: string; teacherIds?: string[] }) {
    return this.classes.create(request.adminUser, body.name ?? '', request.headers['x-cloud-workspace-id'], body.expiresAt, request, body);
  }

  @Post('classes/:id/workspace')
  bindWorkspace(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.classes.bindWorkspace(request.adminUser, id, request.headers['x-cloud-workspace-id'], request);
  }

  @Get('classes/teachers/candidates')
  createTeacherCandidates(@Req() request: AuthenticatedPlatformRequest, @Query('search') search?: string) {
    return this.classes.createTeacherCandidates(request.adminUser, search, request.headers['x-cloud-workspace-id']);
  }

  @Get('classes/:id')
  get(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('includeLearners') includeLearners?: string) {
    return this.classes.get(request.adminUser, id, request.headers['x-cloud-workspace-id'], includeLearners !== '0');
  }

  @Patch('classes/:id')
  rename(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { name?: string; expiresAt?: string; expectedVersion?: number; impactToken?: string; confirmImpact?: boolean }) {
    return this.classes.update(request.adminUser, id, body, request.headers['x-cloud-workspace-id'], request);
  }

  @Get('classes/:id/expiry-impact')
  expiryImpact(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('expiresAt') at: string) {
    return this.classes.expiryImpact(request.adminUser, id, at, request.headers['x-cloud-workspace-id']);
  }

  @Get('classes/:id/teachers/candidates')
  teacherCandidates(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('search') search?: string) {
    return this.classes.teacherCandidates(request.adminUser, id, search, request.headers['x-cloud-workspace-id']);
  }

  @Post('classes/:id/teachers')
  bindTeacher(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { userId?: string }) {
    return this.classes.bindTeacher(request.adminUser, id, body.userId ?? '', request.headers['x-cloud-workspace-id'], request);
  }

  @Delete('classes/:id/teachers/:userId')
  unbindTeacher(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Query('confirmSelf') confirmSelf?: string,
  ) {
    return this.classes.unbindTeacher(request.adminUser, id, userId, confirmSelf === '1', request.headers['x-cloud-workspace-id'], request);
  }

  @Delete('classes/:id')
  remove(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.classes.remove(request.adminUser, id, request.headers['x-cloud-workspace-id'], request);
  }

  @Get('learners')
  learners(@Req() request: AuthenticatedPlatformRequest, @Query() query: { scope?: string; classId?: string; status?: string; search?: string; page?: string; pageSize?: string }) {
    if (query.page !== undefined || query.pageSize !== undefined) return this.classes.learnerPage(request.adminUser, request.headers['x-cloud-workspace-id'], query);
    return this.classes.learners(request.adminUser, request.headers['x-cloud-workspace-id'], query.scope, query);
  }

  @Get('learners/lookup')
  lookup(@Req() request: AuthenticatedPlatformRequest, @Query('username') username?: string, @Query('studentNo') studentNo?: string) {
    return this.classes.lookup(request.adminUser, { username, studentNo }, request.headers['x-cloud-workspace-id']);
  }

  @Get('learners/:userId')
  learnerDetail(@Req() request: AuthenticatedPlatformRequest, @Param('userId') userId: string) {
    return this.classes.learnerDetail(request.adminUser, userId, request.headers['x-cloud-workspace-id']);
  }

  @Patch('learners/:userId')
  updateLearner(@Req() request: AuthenticatedPlatformRequest, @Param('userId') userId: string, @Body() body: { displayName?: string }) {
    return this.classes.updateLearner(request.adminUser, userId, body, request.headers['x-cloud-workspace-id'], request);
  }

  @Post('classes/:id/learners/:userId/transfer')
  transfer(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('userId') userId: string, @Body() body: { targetClassId?: string; username?: string; expectedVersion?: number; targetExpectedVersion?: number }) {
    return this.classes.transferLearner(request.adminUser, id, userId, body, request.headers['x-cloud-workspace-id'], request);
  }

  @Post('classes/:id/learners/:userId/restore')
  restore(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('userId') userId: string, @Body() body: { username?: string; expectedVersion?: number }) {
    return this.classes.restoreLearner(request.adminUser, id, userId, body, request.headers['x-cloud-workspace-id'], request);
  }

  @Post('classes/:id/learners')
  addLearner(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: { userId?: string; username?: string }) {
    return this.classes.addLearner(request.adminUser, id, body.userId ?? '', request.headers['x-cloud-workspace-id'], request, body.username);
  }

  @Delete('classes/:id/learners/:userId')
  removeLearner(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('userId') userId: string) {
    return this.classes.removeLearner(request.adminUser, id, userId, request.headers['x-cloud-workspace-id'], request);
  }
}

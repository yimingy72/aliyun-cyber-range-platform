import { Body, Controller, Get, Header, HttpCode, NotFoundException, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { attachmentFile } from '../teaching/practical-attachment';
import { TheoryAssessmentService } from './theory-assessment.service';

type ListQuery = { page?: string; pageSize?: string; search?: string; classId?: string; kind?: string };
type Revision = { expectedRevision?: unknown };

@Controller('admin/teaching/theory')
@UseGuards(AdminAuthGuard)
export class TeachingTheoryAssessmentController {
  constructor(private readonly assessment: TheoryAssessmentService) {}

  @Get('classes') @Header('Cache-Control', 'no-store')
  classes(@Req() request: AuthenticatedPlatformRequest) { return this.assessment.classChoices(request); }

  @Get('schedule') @Header('Cache-Control', 'no-store')
  schedule(@Req() request: AuthenticatedPlatformRequest, @Query('timeZone') timeZone?: string) {
    return this.assessment.schedule(request, timeZone);
  }

  @Get('tasks') @Header('Cache-Control', 'no-store')
  tasks(@Req() request: AuthenticatedPlatformRequest, @Query() query: Parameters<TheoryAssessmentService['tasks']>[1]) { return this.assessment.tasks(request, query); }

  @Get('grades/tasks') @Header('Cache-Control', 'no-store')
  gradeTasks(@Req() request: AuthenticatedPlatformRequest, @Query() query: Parameters<TheoryAssessmentService['tasks']>[1]) { return this.assessment.tasks(request, query, true); }

  @Post('tasks') @Header('Cache-Control', 'no-store')
  create(@Req() request: AuthenticatedPlatformRequest, @Body() body: Parameters<TheoryAssessmentService['createTask']>[1]) {
    return this.assessment.createTask(request, body ?? {});
  }

  @Get('tasks/:taskId') @Header('Cache-Control', 'no-store')
  task(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string) {
    return this.assessment.task(request, taskId);
  }

  @Get('tasks/:taskId/paper') @Header('Cache-Control', 'no-store')
  paper(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string) {
    return this.assessment.publishedPaper(request, taskId);
  }

  @Patch('tasks/:taskId') @Header('Cache-Control', 'no-store')
  updateTask(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string,
    @Body() body: Parameters<TheoryAssessmentService['updateTask']>[2]) {
    return this.assessment.updateTask(request, taskId, body ?? {});
  }

  @Post('tasks/:taskId/publish') @HttpCode(200) @Header('Cache-Control', 'no-store')
  publish(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Body() body: Revision) {
    return this.assessment.publish(request, taskId, body?.expectedRevision);
  }

  @Get('tasks/:taskId/participants') @Header('Cache-Control', 'no-store')
  participants(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Query() query: ListQuery) {
    return this.assessment.participants(request, taskId, query);
  }

  @Get('tasks/:taskId/graded-roster') @Header('Cache-Control', 'no-store')
  gradedRoster(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Query() query: ListQuery) {
    return this.assessment.participants(request, taskId, query, true);
  }

  @Get('tasks/:taskId/results') @Header('Cache-Control', 'no-store')
  results(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Query() query: ListQuery) {
    return this.assessment.results(request, taskId, query);
  }

  @Get('tasks/:taskId/results/:attemptId') @Header('Cache-Control', 'no-store')
  result(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Param('attemptId') attemptId: string) {
    return this.assessment.result(request, taskId, attemptId);
  }

  @Post('tasks/:taskId/publish-results') @HttpCode(200) @Header('Cache-Control', 'no-store')
  publishResults(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Body() body: Revision) {
    return this.assessment.publishResults(request, taskId, body?.expectedRevision);
  }

  @Post('tasks/:taskId/participants/:userId/revoke') @HttpCode(200) @Header('Cache-Control', 'no-store')
  revoke(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Param('userId') userId: string, @Body() body: Revision) {
    return this.assessment.revoke(request, taskId, userId, body?.expectedRevision);
  }
}

@Controller('admin/learning/theory')
@UseGuards(AdminAuthGuard)
export class LearningTheoryAssessmentController {
  constructor(private readonly assessment: TheoryAssessmentService) {}

  @Get('schedule') @Header('Cache-Control', 'no-store')
  schedule(@Req() request: AuthenticatedPlatformRequest, @Query('timeZone') timeZone?: string) {
    return this.assessment.learnerSchedule(request, timeZone);
  }

  @Get('tasks') @Header('Cache-Control', 'no-store')
  tasks(@Req() request: AuthenticatedPlatformRequest, @Query() query: Parameters<TheoryAssessmentService['learnerTasks']>[1]) { return this.assessment.learnerTasks(request, query); }

  @Get('tasks/:taskId') @Header('Cache-Control', 'no-store')
  task(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string) { return this.assessment.learnerTask(request, taskId); }

  @Post('tasks/:taskId/attempts') @HttpCode(200) @Header('Cache-Control', 'no-store')
  start(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Body() body: { operationId?: unknown }) {
    return this.assessment.start(request, taskId, body?.operationId);
  }

  @Post('tasks/:taskId/attempts/restart') @HttpCode(200) @Header('Cache-Control', 'no-store')
  restart(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string,
    @Body() body: Revision & { operationId?: unknown; attemptId?: unknown }) {
    return this.assessment.start(request, taskId, body?.operationId, {
      attemptId: body?.attemptId, expectedRevision: body?.expectedRevision,
    });
  }

  @Get('attempts/:attemptId') @Header('Cache-Control', 'no-store')
  attempt(@Req() request: AuthenticatedPlatformRequest, @Param('attemptId') attemptId: string) { return this.assessment.attempt(request, attemptId); }

  @Get('attempts/:attemptId/questions/:questionId/attachments/:attachmentId')
  @Header('Cache-Control', 'private, no-store') @Header('X-Content-Type-Options', 'nosniff')
  async attachment(@Req() request: AuthenticatedPlatformRequest, @Param('attemptId') attemptId: string,
    @Param('questionId') questionId: string, @Param('attachmentId') attachmentId: string) {
    const file = await this.assessment.attachment(request, attemptId, questionId, attachmentId);
    if (!file) throw new NotFoundException('附件不存在或当前不能下载。');
    return attachmentFile(file);
  }

  @Put('attempts/:attemptId/answers/:questionId') @Header('Cache-Control', 'no-store')
  save(@Req() request: AuthenticatedPlatformRequest, @Param('attemptId') attemptId: string, @Param('questionId') questionId: string,
    @Body() body: Revision & { selectedOptionIds?: unknown; textAnswer?: unknown }) {
    return this.assessment.save(request, attemptId, questionId, body?.expectedRevision, body?.selectedOptionIds, body?.textAnswer);
  }

  @Post('attempts/:attemptId/submit') @HttpCode(200) @Header('Cache-Control', 'no-store')
  submit(@Req() request: AuthenticatedPlatformRequest, @Param('attemptId') attemptId: string, @Body() body: Revision) {
    return this.assessment.submit(request, attemptId, body?.expectedRevision);
  }

  @Get('records') @Header('Cache-Control', 'no-store')
  records(@Req() request: AuthenticatedPlatformRequest, @Query() query: Parameters<TheoryAssessmentService['records']>[1]) {
    return this.assessment.records(request, query);
  }

  @Get('records/:attemptId') @Header('Cache-Control', 'private, no-store')
  record(@Req() request: AuthenticatedPlatformRequest, @Param('attemptId') attemptId: string) {
    return this.assessment.record(request, attemptId);
  }
}

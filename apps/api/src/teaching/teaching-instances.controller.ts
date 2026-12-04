import { RangeDnsVerificationService } from '../admin/range-dns-verification.service';
import { RangeInstancesService } from '../admin/range-instances.service';
import { TeachingEnvironmentRebuildService } from './teaching-environment-rebuild.service';
import { Body, Controller, Get, Header, HttpCode, NotFoundException, Optional, Param, Post, Query, Req, StreamableFile, UseGuards } from '@nestjs/common';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import { RangeNodeResetService, type RangeNodeResetInput } from '../admin/range-node-reset.service';
import { InstancePowerService } from '../admin/instance-power.service';
import { LearnerRangeNodePowerService } from './learner-range-node-power.service';
import { TeachingInstancesService, teachingInstanceMode } from './teaching-instances.service';

@Controller('admin/teaching/instances')
@UseGuards(AdminAuthGuard)
export class TeachingInstancesController {
  constructor(private readonly instances: TeachingInstancesService, private readonly instancePower: InstancePowerService,
    @Optional() private readonly rangePower?: LearnerRangeNodePowerService, @Optional() private readonly resets?: RangeNodeResetService,
    @Optional() private readonly rebuilds?: TeachingEnvironmentRebuildService, @Optional() private readonly ranges?: RangeInstancesService,
    @Optional() private readonly dns?: RangeDnsVerificationService) {}
  @Get('task/:taskId/summary')
  @Header('Cache-Control', 'private, no-store')
  taskSummary(@Req() request: AuthenticatedPlatformRequest, @Param('taskId') taskId: string, @Query('classId') classId: string) {
    return this.instances.taskSummary(request, taskId, classId);
  }

  @Get(':mode')
  @Header('Cache-Control', 'private, no-store')
  list(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('mode') mode: string,
    @Query() query: Parameters<TeachingInstancesService['list']>[2],
  ) {
    return this.instances.list(request, teachingInstanceMode(mode), query);
  }

  @Get(':mode/task-export')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="task-instances.csv"')
  taskExport(@Req() request: AuthenticatedPlatformRequest, @Param('mode') mode: string,
    @Query() query: Parameters<TeachingInstancesService['exportTaskList']>[2]) {
    return this.instances.exportTaskList(request, teachingInstanceMode(mode), query);
  }

  @Post(':mode/task-credentials.xlsx')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Header('Pragma', 'no-cache')
  async taskCredentials(@Req() request: AuthenticatedPlatformRequest, @Param('mode') mode: string,
    @Query() query: Parameters<TeachingInstancesService['exportTaskCredentials']>[2]) {
    return new StreamableFile(await this.instances.exportTaskCredentials(request, teachingInstanceMode(mode), query), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="task-credentials.xlsx"',
    });
  }

  @Get(':mode/:id/activity')
  @Header('Cache-Control', 'private, no-store')
  activity(@Req() request: AuthenticatedPlatformRequest, @Param('mode') mode: string,
    @Param('id') id: string, @Query('page') page?: string) {
    return this.instances.activity(request, teachingInstanceMode(mode), id, page);
  }

  @Get('range/:id/node-power')
  @Header('Cache-Control', 'private, no-store')
  inspectNodes(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    if (!this.rangePower) throw new NotFoundException();
    return this.rangePower.inspectTeaching(request, id);
  }

  @Get('range/:id/nodes/:nodeId/reset-preview')
  @Header('Cache-Control', 'private, no-store')
  resetPreview(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('nodeId') nodeId: string) {
    if (!this.resets) throw new NotFoundException();
    return this.resets.teachingNode(request.adminUser.id, request.headers['x-cloud-workspace-id'], id, nodeId);
  }

  @Post('range/:id/nodes/:nodeId/reset')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  reset(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('nodeId') nodeId: string, @Body() body: RangeNodeResetInput) {
    if (!this.resets) throw new NotFoundException();
    const resets: RangeNodeResetService = this.resets;
    resets.validateInput(body);
    return this.resets.teachingNode(request.adminUser.id, request.headers['x-cloud-workspace-id'], id, nodeId, body);
  }

  @Get('range/:id/topology/draft')
  @Header('Cache-Control', 'private, no-store')
  draft(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    if (!this.ranges) throw new NotFoundException();
    return this.ranges.teachingDraft(request.adminUser, request.headers['x-cloud-workspace-id'], id, 'read');
  }

  @Post('range/:id/topology/draft/:action')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  changeDraft(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('action') action: string,
    @Body() body: Parameters<RangeInstancesService['teachingDraft']>[4]) {
    if (!this.ranges || (action !== 'save' && action !== 'preview' && action !== 'apply' && action !== 'discard' && action !== 'copy' && action !== 'sync')) throw new NotFoundException();
    return this.ranges.teachingDraft(request.adminUser, request.headers['x-cloud-workspace-id'], id, action, body);
  }

  @Post('range/:id/nodes/:nodeId/dns/:action')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  dnsAction(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('nodeId') nodeId: string,
    @Param('action') action: string, @Body() body: { policyHash?: string }) {
    if (!this.dns || !['verify','apply'].includes(action) || typeof body?.policyHash !== 'string') throw new NotFoundException();
    return this.dns.teachingDns(id, nodeId, request.adminUser.id, request.headers['x-cloud-workspace-id'], action === 'apply', body.policyHash);
  }

  @Get('range/:id/topology')
  @Header('Cache-Control', 'private, no-store')
  topology(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.instances.topology(request, id);
  }

  @Post('range/:id/nodes/:nodeId/power')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  changeNodePower(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('nodeId') nodeId: string,
    @Body() body: { action?: unknown; expectedVersion?: unknown; requestId?: unknown }) {
    if (!this.rangePower) throw new NotFoundException();
    return this.rangePower.send(request, { id, nodeId, teaching: true }, body);
  }

  @Get('range/:id/nodes/:nodeId/power/:requestId')
  @Header('Cache-Control', 'private, no-store')
  nodePowerStatus(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('nodeId') nodeId: string,
    @Param('requestId') requestId: string) {
    if (!this.rangePower) throw new NotFoundException();
    return this.rangePower.status(request, { id, nodeId, teaching: true }, requestId);
  }

  @Post('single/:id/reboot')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  reboot(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string,
    @Body() body: { expectedVersion?: unknown; requestId?: unknown }) {
    return this.instances.reboot(request, id, body?.expectedVersion, body?.requestId);
  }

  @Get('single/:id/reboot/:requestId')
  @Header('Cache-Control', 'private, no-store')
  rebootStatus(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('requestId') requestId: string) {
    return this.instances.rebootStatus(request, id, requestId);
  }

  @Post('single/:id/power')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  power(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string,
    @Body() body: { expectedVersion?: unknown; requestId?: unknown; action?: unknown }) {
    return this.instances.power(request, id, body, this.instancePower);
  }

  @Get('single/:id/power/:requestId')
  @Header('Cache-Control', 'private, no-store')
  powerStatus(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('requestId') requestId: string) {
    return this.instances.powerStatus(request, id, requestId);
  }

  @Get(':mode/:id/rebuild')
  @Header('Cache-Control', 'private, no-store')
  rebuildStatus(@Req() request: AuthenticatedPlatformRequest, @Param('mode') mode: string, @Param('id') id: string) {
    if (!this.rebuilds) throw new NotFoundException();
    return this.rebuilds.status(request, teachingInstanceMode(mode), id);
  }

  @Post(':mode/:id/rebuild')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  rebuild(@Req() request: AuthenticatedPlatformRequest, @Param('mode') mode: string, @Param('id') id: string,
    @Body() body: { expectedVersion?: unknown; confirmedName?: unknown }) {
    if (!this.rebuilds) throw new NotFoundException();
    return this.rebuilds.start(request, teachingInstanceMode(mode), id, body);
  }

  @Post(':mode/:id/rebuild/retry')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  rebuildRetry(@Req() request: AuthenticatedPlatformRequest, @Param('mode') mode: string, @Param('id') id: string) {
    if (!this.rebuilds) throw new NotFoundException();
    return this.rebuilds.retry(request, teachingInstanceMode(mode), id);
  }

  @Post(':mode/:id/release')
  @Header('Cache-Control', 'no-store')
  release(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('mode') mode: string,
    @Param('id') id: string,
    @Body() body: { expectedVersion?: unknown },
  ) {
    return this.instances.release(request, teachingInstanceMode(mode), id, body?.expectedVersion);
  }
}

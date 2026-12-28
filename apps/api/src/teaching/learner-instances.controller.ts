import { BadRequestException, Body, Controller, Get, Header, Headers, HttpException, HttpCode, NotFoundException, Optional, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import { InstancePowerService } from '../admin/instance-power.service';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import type { IssueContainerExecTokenDto } from '../container-runtime/container-runtime.controller';
import { TeachingInstancesService } from './teaching-instances.service';
import { LearnerEnvironmentService } from './learner-environment.service';
import { LearnerRangeNodePowerService } from './learner-range-node-power.service';
import type { LearnerInstanceTarget } from './learner-instance-scope';

async function learnerResponse<T>(operation: Promise<T>): Promise<T> {
  try { return await operation; }
  catch (error) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const messages: Record<number, string> = {
      400: '操作请求参数无效。', 403: '当前账号无权操作此环境。', 404: '未找到可用环境或原请求。',
      409: '环境状态已变化，请核对当前状态。',
    };
    throw new HttpException(messages[status] ?? '暂时无法核对环境，请稍后重试。', status);
  }
}

type LearnerActionBody = { requestId?: unknown; expectedVersion?: unknown };
function actionBody(value: LearnerActionBody) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['requestId', 'expectedVersion'].includes(key)))
    throw new BadRequestException('操作请求参数无效。');
  return value;
}

@Controller('admin/learning/theory/attempts/:attemptId/questions/:paperItemId/instances')
@UseGuards(AdminAuthGuard)
export class LearnerInstancesController {
  constructor(private readonly instances: TeachingInstancesService, private readonly power: InstancePowerService,
    @Optional() private readonly environment?: LearnerEnvironmentService,
    @Optional() private readonly rangePower?: LearnerRangeNodePowerService) {}

  @Get() @Header('Cache-Control', 'private, no-store')
  list(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget) {
    return learnerResponse(this.instances.learnerInstances(request, target));
  }

  @Post() @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  launch(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget, @Body() body: { requestId?: unknown }) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'requestId'))
      throw new BadRequestException('操作请求参数无效。');
    if (!this.environment) throw new NotFoundException();
    return learnerResponse(this.environment.launch(request, target, body.requestId));
  }

  @Get('launch/:requestId') @Header('Cache-Control', 'private, no-store')
  launchStatus(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { requestId: string }) {
    if (!this.environment) throw new NotFoundException();
    return learnerResponse(this.environment.status(request, target, target.requestId));
  }

  @Post(':id/nodes/:nodeId/power') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  changeNodePower(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string; nodeId: string },
    @Body() body: { action?: unknown; expectedVersion?: unknown; requestId?: unknown }) {
    if (!this.rangePower) throw new NotFoundException();
    return learnerResponse(this.rangePower.send(request, target, body));
  }

  @Get(':id/nodes/:nodeId/power/:requestId') @Header('Cache-Control', 'private, no-store')
  nodePowerStatus(@Req() request: AuthenticatedPlatformRequest,
    @Param() target: LearnerInstanceTarget & { id: string; nodeId: string; requestId: string }) {
    if (!this.rangePower) throw new NotFoundException();
    return learnerResponse(this.rangePower.status(request, target, target.requestId));
  }

  @Post(':id/power') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  async changePower(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string },
    @Body() body: { action?: unknown; expectedVersion?: unknown; requestId?: unknown }) {
    const result = await learnerResponse(this.instances.power(request, target.id, body, this.power, target));
    return { requestId: result.requestId, action: result.action, status: result.status };
  }

  @Get(':id/power/:requestId') @Header('Cache-Control', 'private, no-store')
  async status(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string; requestId: string }) {
    const result = await learnerResponse(this.instances.powerStatus(request, target.id, target.requestId, target));
    return { requestId: result.requestId, action: result.action, status: result.status };
  }
  @Post(':id/reboot') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  reboot(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string }, @Body() raw: LearnerActionBody) {
    const body = actionBody(raw);
    return learnerResponse(this.instances.reboot(request, target.id, body.expectedVersion, body.requestId, target));
  }

  @Get(':id/reboot/:requestId') @Header('Cache-Control', 'private, no-store')
  rebootStatus(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string; requestId: string }) {
    return learnerResponse(this.instances.rebootStatus(request, target.id, target.requestId, target));
  }

  @Post(':id/release') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  release(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string }, @Body() raw: LearnerActionBody) {
    const body = actionBody(raw);
    return learnerResponse(this.instances.learnerRelease(request, target, target.id, body.expectedVersion, body.requestId));
  }

  @Get(':id/release/:requestId') @Header('Cache-Control', 'private, no-store')
  releaseStatus(@Req() request: AuthenticatedPlatformRequest, @Param() target: LearnerInstanceTarget & { id: string; requestId: string }) {
    return learnerResponse(this.instances.learnerReleaseStatus(request, target, target.id, target.requestId));
  }

}

@Controller('learner/instances')
@UseGuards(AdminAuthGuard)
export class LearnerInstanceAccessController {
  constructor(private readonly instances: TeachingInstancesService) {}

  @Post(':id/open-vnc')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  openSingleVnc(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Headers('x-forwarded-proto') forwardedProto?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    return learnerResponse(this.instances.learnerOpenSingleVnc(request, id, forwardedProto, response));
  }

  @Post(':id/nodes/:nodeId/open-vnc')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  openNodeVnc(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
    @Headers('x-forwarded-proto') forwardedProto?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    return learnerResponse(this.instances.learnerOpenRangeNodeVnc(request, id, nodeId, forwardedProto, response));
  }

  @Post(':id/containers/proxy-session')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  issueContainerProxySession(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Headers('x-forwarded-proto') forwardedProto: string | undefined,
    @Res({ passthrough: true }) response: Response,
    @Query('nodeKey') queryNodeKey?: string,
    @Query('nodeId') queryNodeId?: string,
    @Body() body?: { nodeKey?: string; nodeId?: string },
  ) {
    const requestedNodeKey = body?.nodeKey ?? body?.nodeId ?? queryNodeKey ?? queryNodeId;
    return learnerResponse(
      this.instances.learnerIssueContainerProxySession(request, id, forwardedProto, response, requestedNodeKey),
    );
  }

  @Post(':id/containers/exec-token')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  issueContainerExecToken(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Body() body?: IssueContainerExecTokenDto,
  ) {
    return learnerResponse(
      this.instances.learnerIssueContainerExecToken(request, id, {
        nodeKey: body?.nodeKey,
        shell: body?.shell,
        ttlSeconds: body?.ttlSeconds,
      }),
    );
  }
}

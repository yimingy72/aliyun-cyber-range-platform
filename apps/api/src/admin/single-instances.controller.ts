import { BadRequestException, Body, ConflictException, Controller, Get, Header, Headers, HttpCode, Optional, Param, Post, Query, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';

import { AdminAuthGuard } from './admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import {
  LaunchSingleInstanceDto,
  TriggerSingleInstanceBatchDestroyDto,
  TriggerSingleInstanceDestroyDto,
} from './dto/single-instance.dto';
import { SingleInstancesService } from './single-instances.service';
import { SingleInstanceNetworkService } from './single-instance-network.service';
import { InstancePowerService } from './instance-power.service';
import { OperationControlService, readOperationRequestMetadata } from '../operations/operation-control.service';
import { VncProxyAuthService } from '../container-runtime/vnc-proxy-auth.service';

type AuthenticatedAdminRequest = AuthenticatedPlatformRequest;

const DEFAULT_SINGLE_INSTANCE_EXPIRY_MS = 8 * 60 * 60 * 1_000;

@Controller('admin/instances')
@UseGuards(AdminAuthGuard)
export class SingleInstancesController {
  constructor(
    private readonly singleInstancesService: SingleInstancesService,
    private readonly operationControlService: OperationControlService,
    private readonly networks: SingleInstanceNetworkService,
    @Optional() private readonly power?: InstancePowerService,
    @Optional() private readonly vncProxyAuth?: VncProxyAuthService,
  ) {}

  @Get()
  list(@Req() request: AuthenticatedAdminRequest, @Query('view') view?: 'active' | 'history', @Query('owner') owner?: string, @Query('creator') creator?: string, @Query('instanceId') instanceId?: string, @Query('source') source?: string, @Query('historyJobs') historyJobs?: string) {
    return creator !== undefined || instanceId !== undefined || source !== undefined || historyJobs === 'true'
      ? this.singleInstancesService.list(request.adminUser, view, owner, { creator, id: instanceId, source, ...(historyJobs === 'true' ? { historyJobs: true } : {}) })
      : this.singleInstancesService.list(request.adminUser, view, owner);
  }

  @Get('networks')
  listNetworks(@Req() request:AuthenticatedAdminRequest) {return this.networks.list(request.adminUser);}

  @Post('networks/ensure')
  ensureNetwork(@Req() request:AuthenticatedAdminRequest,@Body() _body:Record<string,never>) {
    if(request.authContext.source==='mcp') return this.operationControlService.executeConfirmed({
      context:request.authContext,metadata:readOperationRequestMetadata(request),toolName:'single_instance_network_create',
      arguments:{},targetType:'single_instance_network',resolveConfirmation:()=>this.networks.prepareEnsure(request.adminUser),
      execute:async()=>{const profile=await this.networks.ensure(request.adminUser);return {networkProfileId:profile.id,status:profile.status,
        vpcId:profile.vpcId,vswitchIds:profile.vswitchIds,securityGroupId:profile.securityGroupId};},
    });
    return this.networks.ensure(request.adminUser);
  }

  @Post('networks/:id/register-cleanup')
  registerNetworkCleanup(@Req() request:AuthenticatedAdminRequest,@Param('id') id:string,@Body() body:{runId:string;createdAfter:string;ownerUserIds:string[]}) {
    return this.networks.registerCleanup(id,body.runId,body.createdAfter,body.ownerUserIds,request.adminUser);
  }

  @Post('networks/:id/destroy')
  destroyNetwork(@Req() request:AuthenticatedAdminRequest,@Param('id') id:string,@Body() body:{cleanupRunId:string}) {
    if(request.authContext.source==='mcp') return this.operationControlService.executeConfirmed({
      context:request.authContext,metadata:readOperationRequestMetadata(request),toolName:'single_instance_network_destroy',
      arguments:{networkProfileId:id,cleanupRunId:body.cleanupRunId},targetType:'single_instance_network',targetId:id,
      resolveConfirmation:()=>this.networks.prepareDestroy(id,request.adminUser),execute:()=>this.networks.destroy(id,request.adminUser,body.cleanupRunId),
    });
    return this.networks.destroy(id,request.adminUser,body.cleanupRunId);
  }

  @Get(':id/cloud-resource-status')
  getCloudResourceStatus(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string) {
    return this.singleInstancesService.getCloudResourceStatus(id, request.adminUser);
  }

  @Get(':id')
  getById(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string) {
    return this.singleInstancesService.getById(id, request.adminUser);
  }

  @Get(':id/access')
  async getAccess(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string) {
    const result = await this.singleInstancesService.getAccessById(id, request.adminUser);
    if (request.authContext.source === 'mcp') {
      const metadata = readOperationRequestMetadata(request);
      await this.operationControlService.audit({
        operationId: `request:${metadata.requestId}`,
        requestId: metadata.requestId,
        actorUserId: request.adminUser.id,
        source: 'mcp',
        oauthClientId: request.authContext.oauthClientId,
        toolName: 'single_instance_get_access',
        phase: 'succeeded',
        targetType: 'single_instance',
        targetId: id,
      });
    }
    return result;
  }

  @Post('launch')
  launch(@Req() request: AuthenticatedAdminRequest, @Body() body: LaunchSingleInstanceDto) {
    const input: LaunchSingleInstanceDto & { expiresAt: string } = {
      ...body,
      expiresAt: body.expiresAt ?? new Date(Date.now() + DEFAULT_SINGLE_INSTANCE_EXPIRY_MS).toISOString(),
    };

    if (request.authContext.source === 'mcp') {
      const metadata = readOperationRequestMetadata(request);
      return this.operationControlService.executeConfirmed({
        context: request.authContext,
        metadata,
        toolName: 'single_instance_batch_launch',
        arguments: input as unknown as Record<string, unknown>,
        targetType: 'single_instance_batch',
        resolveConfirmation: () => this.singleInstancesService.prepareLaunchConfirmation(input, request.adminUser.id),
        execute: async () => {
          const result = await this.singleInstancesService.launch(input, request.adminUser.id);
          return { batchId: result.batch.id, instanceIds: result.instances.map((instance) => instance.id) };
        },
      });
    }
    return this.operationControlService.executeIdempotent({
      context: request.authContext, metadata: readOperationRequestMetadata(request),
      toolName: 'web_single_instance_batch_launch', arguments: body as unknown as Record<string, unknown>,
      targetType: 'single_instance_batch',
      execute: () => this.singleInstancesService.launch(input, request.adminUser.id),
    });
  }

  @Post(':id/destroy')
  destroy(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Body() _body: TriggerSingleInstanceDestroyDto) {
    if (request.authContext.source === 'mcp') return this.confirmMcpDestroy(request, id);
    return this.singleInstancesService.destroy(id, request.adminUser);
  }

  private async confirmMcpDestroy(request: AuthenticatedAdminRequest, id: string) {
    const delegated = await this.singleInstancesService.mcpUsesDelegation(request, id, 'release');
    return this.operationControlService.executeConfirmed({
      context: request.authContext,
      metadata: readOperationRequestMetadata(request),
      toolName: 'single_instance_destroy',
      arguments: { singleInstanceId: id },
      targetType: 'single_instance',
      targetId: id,
      resolveConfirmation: () => delegated
        ? this.singleInstancesService.prepareWorkspaceConfirmation(request, id, 'release', randomUUID())
        : this.singleInstancesService.prepareDestroyConfirmation(id, request.adminUser),
      execute: async target => {
        if (delegated) {
          if (target?.mode !== 'workspace' || target.targetId !== id)
            throw new ConflictException('实例管理范围已变化，请重新确认。');
          const receipt = await this.singleInstancesService.workspaceRelease(request, id, target.expectedVersion, target.requestId);
          return { singleInstanceId: id, ...receipt };
        }
        if (target?.mode === 'workspace') throw new ConflictException('实例管理范围已变化，请重新确认。');
        const job = await this.singleInstancesService.destroy(id, request.adminUser);
        return { singleInstanceId: id, jobId: job.id };
      },
    });
  }

  @Post('batches/:id/destroy-all')
  destroyBatch(
    @Req() request: AuthenticatedAdminRequest,
    @Param('id') id: string,
    @Body() _body: TriggerSingleInstanceBatchDestroyDto,
  ) {
    if (request.authContext.source === 'mcp') {
      const metadata = readOperationRequestMetadata(request);
      return this.operationControlService.executeConfirmed({
        context: request.authContext,
        metadata,
        toolName: 'single_instance_batch_destroy',
        arguments: { batchId: id },
        targetType: 'single_instance_batch',
        targetId: id,
        resolveConfirmation: () => this.singleInstancesService.prepareDestroyBatchConfirmation(id, request.adminUser),
        execute: () => this.singleInstancesService.destroyBatch(id, request.adminUser),
      });
    }
    return this.singleInstancesService.destroyBatch(id, request.adminUser);
  }

  @Post(':id/retry')
  retry(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Body() _body: TriggerSingleInstanceDestroyDto) {
    if (request.authContext.source === 'mcp') {
      const metadata = readOperationRequestMetadata(request);
      return this.operationControlService.executeConfirmed({
        context: request.authContext,
        metadata,
        toolName: 'single_instance_retry',
        arguments: { singleInstanceId: id },
        targetType: 'single_instance',
        targetId: id,
        resolveConfirmation: () => this.singleInstancesService.prepareRetryConfirmation(id, request.adminUser),
        execute: async () => {
          const job = await this.singleInstancesService.retry(id, request.adminUser);
          return { singleInstanceId: id, jobId: job.id };
        },
      });
    }
    return this.singleInstancesService.retry(id, request.adminUser);
  }

  @Post(':id/reboot')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  workspaceReboot(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string,
    @Body() body: { expectedVersion?: unknown; requestId?: unknown }) {
    return this.singleInstancesService.workspaceReboot(request, id, body?.expectedVersion, body?.requestId);
  }

  @Get(':id/reboot/:requestId')
  @Header('Cache-Control', 'private, no-store')
  workspaceRebootStatus(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Param('requestId') requestId: string) {
    return this.singleInstancesService.workspaceRebootStatus(request, id, requestId);
  }

  @Post(':id/power')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  workspacePower(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string,
    @Body() body: Parameters<SingleInstancesService['workspacePower']>[2]) {
    if (!this.power) throw new ServiceUnavailableException('委派电源入口不可用。');
    return this.singleInstancesService.workspacePower(request, id, body, this.power);
  }

  @Get(':id/power/:requestId')
  @Header('Cache-Control', 'no-store')
  workspacePowerStatus(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Param('requestId') requestId: string) {
    return this.singleInstancesService.workspacePowerStatus(request, id, requestId);
  }

  @Post(':id/lifecycle/jobs/:jobId/verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  verifyLifecycle(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Param('jobId') jobId: string,
    @Body() body: { expectedVersion?: unknown }) {
    return this.singleInstancesService.workspaceLifecycleVerify(request, id, jobId, body?.expectedVersion);
  }

  @Post(':id/power/jobs/:jobId/verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  workspacePowerVerify(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Param('jobId') jobId: string,
    @Body() body: { expectedVersion?: unknown }) {
    if (!this.power) throw new ServiceUnavailableException('委派电源入口不可用。');
    return this.singleInstancesService.workspacePowerVerify(request, id, jobId, body?.expectedVersion, this.power);
  }

  @Post(':id/release')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  workspaceRelease(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string,
    @Body() body: { expectedVersion?: unknown; requestId?: unknown }) {
    if (!body || Object.keys(body).some(key => key !== 'expectedVersion' && key !== 'requestId'))
      throw new BadRequestException('需要原实例版本和回收请求编号。');
    return this.singleInstancesService.workspaceRelease(request, id, body.expectedVersion, body.requestId);
  }

  @Get(':id/release/:requestId')
  @Header('Cache-Control', 'no-store')
  workspaceReleaseStatus(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Param('requestId') requestId: string) {
    return this.singleInstancesService.workspaceReleaseStatus(request, id, requestId);
  }

  @Post(':id/actions/power')
  @HttpCode(200)
  async immediatePower(@Req() request: AuthenticatedAdminRequest, @Param('id') id: string, @Body() body: { action?: unknown }) {
    const power: InstancePowerService | undefined = this.power;
    if (!power) throw new ServiceUnavailableException('电源操作暂不可用。');
    if (!body || Object.keys(body).length !== 1) throw new BadRequestException('请选择单机电源动作。');
    const action = body.action;
    if (action !== 'economical_stop' && action !== 'resume') throw new BadRequestException('请选择节省停机或恢复开机。');
    const target = power.validateTarget('single', id);
    // Recheck object access before an idempotent replay may return an existing receipt.
    const delegated = await this.singleInstancesService.mcpUsesDelegation(request, id, 'power');
    if (!delegated) await power.targets(target, request.adminUser);
    return this.operationControlService.executeConfirmed<Record<string, unknown>>({
      context: request.authContext, metadata: readOperationRequestMetadata(request), toolName: 'single_instance_power',
      targetType: 'single_instance', targetId: id, arguments: { singleInstanceId: id, action },
      resolveConfirmation: async () => {
        if (delegated) return this.singleInstancesService.prepareWorkspacePowerConfirmation(request, id, action);
        const preview = await power.preview(target, action, request.adminUser);
        return { targetId: id, targetSnapshot: { mode: 'direct', targetId: id, action, planDigest: preview.planDigest },
          summary: { targetName: preview.plans[0]?.instanceName, action, warnings: preview.warnings } };
      },
      execute: async snapshot => {
        if (snapshot?.targetId !== id || snapshot.action !== action || snapshot.mode !== (delegated ? 'workspace' : 'direct'))
          throw new ConflictException('实例或管理范围已变化，请重新确认。');
        if (delegated) return this.singleInstancesService.workspacePower(request, id,
          { action, expectedVersion: snapshot.expectedVersion, requestId: snapshot.requestId }, power);
        if (typeof snapshot.planDigest !== 'string') throw new ConflictException('原计划摘要不可用，请重新确认。');
        const result = await power.submit(target, action, request.adminUser, snapshot.planDigest);
        return { status: result.status, jobId: result.items[0]?.jobId };
      },
    });
  }

  @Post(':id/actions/:action')
  runAction(
    @Req() request: AuthenticatedAdminRequest,
    @Param('id') id: string,
    @Param('action') action: 'reboot' | 'open-vnc' | 'pack-image',
    @Body() body: Record<string, unknown>,
    @Headers('x-forwarded-proto') forwardedProto?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const payload = this.sanitizeActionPayload(body);
    if (request.authContext.source === 'mcp' && action === 'open-vnc') {
      const metadata = readOperationRequestMetadata(request);
      return this.singleInstancesService.runAction(id, action, request.adminUser, payload).then(async (result) => {
        await this.operationControlService.audit({
          operationId: `request:${metadata.requestId}`,
          requestId: metadata.requestId,
          actorUserId: request.adminUser.id,
          source: 'mcp',
          oauthClientId: request.authContext.oauthClientId,
          toolName: 'single_instance_open_vnc',
          phase: 'succeeded',
          targetType: 'single_instance',
          targetId: id,
        });
        return result;
      });
    }
    if (request.authContext.source === 'mcp' && action === 'reboot')
      return this.confirmMcpReboot(request, id, payload);
    if (request.authContext.source === 'mcp' && action === 'pack-image') {
      const metadata = readOperationRequestMetadata(request);
      return this.operationControlService.executeConfirmed({
        context: request.authContext,
        metadata,
        toolName: `single_instance_${action}`,
        arguments: { singleInstanceId: id, ...payload },
        targetType: 'single_instance',
        targetId: id,
        resolveConfirmation: () => this.singleInstancesService.prepareActionConfirmation(id, action, request.adminUser),
        execute: () => this.singleInstancesService.runAction(id, action, request.adminUser, payload),
      });
    }
    return this.singleInstancesService.runAction(id, action, request.adminUser, {
      ...payload,
    }).then(async (result) => {
      if (action === 'open-vnc' && response) {
        const vncUrl = (result as { vncUrl?: string | null; webTerminalUrl?: string | null })?.vncUrl
          ?? (result as { webTerminalUrl?: string | null })?.webTerminalUrl;
        await this.vncProxyAuth?.issueCookieForOpenVnc(response, {
          userId: request.adminUser.id,
          instanceId: id,
          forwardedProto,
          vncUrl,
        });
      }
      return result;
    });
  }

  private async confirmMcpReboot(request: AuthenticatedAdminRequest, id: string, payload: Record<string, string>) {
    const delegated = await this.singleInstancesService.mcpUsesDelegation(request, id, 'reboot');
    return this.operationControlService.executeConfirmed<Record<string, unknown>>({
      context: request.authContext,
      metadata: readOperationRequestMetadata(request),
      toolName: 'single_instance_reboot',
      arguments: { singleInstanceId: id, ...payload },
      targetType: 'single_instance',
      targetId: id,
      resolveConfirmation: () => delegated
        ? this.singleInstancesService.prepareWorkspaceConfirmation(request, id, 'reboot', randomUUID())
        : this.singleInstancesService.prepareActionConfirmation(id, 'reboot', request.adminUser),
      execute: (target) => {
        if (delegated) {
          if (target?.mode !== 'workspace' || target.targetId !== id)
            throw new ConflictException('实例管理范围已变化，请重新确认。');
          return this.singleInstancesService.workspaceReboot(request, id, target.expectedVersion, target.requestId);
        }
        if (target?.mode === 'workspace') throw new ConflictException('实例管理范围已变化，请重新确认。');
        return this.singleInstancesService.runAction(id, 'reboot', request.adminUser, payload);
      },
      receiptSettlement: result => {
        if (delegated && result.status === 'needs_review') return { status: 'accepted', errorCode: 'REBOOT_RECEIPT_UNCONFIRMED' };
        if (delegated && result.status === 'rejected') return { status: 'failed', errorCode: 'REBOOT_NOT_SENT' };
        return { status: 'succeeded' };
      },
    });
  }

  private sanitizeActionPayload(body: Record<string, unknown>) {
    const keys = ['displayName', 'defaultHostName', 'defaultPassword', 'description'] as const;
    const payload: Record<string, string> = {};

    for (const key of keys) {
      const value = body[key];

      if (value === undefined) {
        continue;
      }

      if (typeof value !== 'string') {
        throw new BadRequestException(`${key} must be a string`);
      }

      payload[key] = value;
    }

    return payload;
  }
}

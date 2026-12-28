import { PlatformBackupService } from './platform-backup.service';
import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Optional, Param, Post, Query, Req, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from './admin-auth.guard';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import { BackupBucketDto, SaveCloudAccountContextDto } from './dto/cloud-account-context.dto';
import { redactCloudAccountAuditPayload } from './openstack-types';
import { SystemConfigService } from './system-config.service';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { OperationControlService, readOperationRequestMetadata } from '../operations/operation-control.service';

@Controller('admin/cloud-contexts')
@UseGuards(AdminAuthGuard)
export class CloudAccountContextsController {
  constructor(
    private readonly cloudAccountContextsService: CloudAccountContextsService,
    private readonly systemConfigService: SystemConfigService,
    private readonly operationControl: OperationControlService,
    @Optional() private readonly backups?: PlatformBackupService,
  ) {}

  @Get()
  async list(@Req() request: AuthenticatedPlatformRequest, @Query('includeInactive') includeInactive?: string) {
    if (includeInactive !== undefined && !['true', 'false'].includes(includeInactive)) {
      throw new BadRequestException('includeInactive 必须为 true 或 false。');
    }
    const isAdmin =
      request.adminUser?.isPlatformManager === true ||
      Boolean(request.adminUser?.permissions?.includes('platform.settings.manage'));
    if (includeInactive === 'true' && !isAdmin && request.adminUser?.role !== 'admin') {
      throw new ForbiddenException('仅管理员可查看未启用的云账号。');
    }
    const contexts = await this.cloudAccountContextsService.list({ includeInactive: includeInactive === 'true' });
    if (isAdmin) {
      return contexts;
    }
    return contexts.map((ctx) => ({
      ...ctx,
      accountUid: '',
      imageImportBucket: '',
      providerConfig: null,
      lastError: null,
    }));
  }

  @Post()
  async save(@Req() request: AuthenticatedPlatformRequest, @Body() payload: SaveCloudAccountContextDto) {
    if (!request.adminUser.isPlatformManager) throw new ForbiddenException('仅管理员可绑定或更新云账号。');
    const metadata = readOperationRequestMetadata(request);
    const execute = () => this.cloudAccountContextsService.saveAccountBinding(payload);
    const toolName = 'cloud_account_bind';
    const redactedPayload = redactCloudAccountAuditPayload({ ...payload });
    if (request.authContext.source === 'mcp') {
      return this.operationControl.executeConfirmed({
        context: request.authContext, metadata, toolName, arguments: redactedPayload,
        targetType: 'cloud_account_context',
        resolveConfirmation: async () => ({
          targetId: payload.cloudWorkspaceId ?? null, targetSnapshot: { provider: payload.provider, regionId: payload.regionId, zoneId: payload.zoneId },
          summary: { targetName: `${payload.provider === 'alibaba_cloud' ? '阿里云' : payload.provider === 'tencent_cloud' ? '腾讯云' : 'OpenStack'}账号`, regionId: payload.regionId, zoneId: payload.zoneId, switchesWorkspace: false },
        }),
        execute: async () => ({ result: await execute() }),
      });
    }
    const audit = { requestId: metadata.requestId, operationId: metadata.requestId, actorUserId: request.adminUser.id,
      source: request.authContext.source, oauthClientId: request.authContext.oauthClientId, toolName, targetType: 'cloud_account_context', sanitizedInput: redactedPayload };
    await this.operationControl.audit({ ...audit, phase: 'requested' });
    try {
      const result = await execute();
      await this.operationControl.audit({ ...audit, phase: 'succeeded', targetId: result.id });
      return result;
    } catch (error) {
      await this.operationControl.audit({ ...audit, phase: 'failed', errorCode: 'CLOUD_ACCOUNT_BIND_FAILED' });
      throw error;
    }
  }

  @Get(':workspaceId/backup') @Header('Cache-Control', 'no-store')
  status(@Req() request: AuthenticatedPlatformRequest, @Param('workspaceId') workspaceId: string) {
    if (request.authContext.source !== 'web' || !request.adminUser.isPlatformManager) throw new ForbiddenException();
    return this.backups!.run(workspaceId, 'status', request.adminUser);
  }

  @Post(':workspaceId/backup/:action')
  async backup(@Req() request: AuthenticatedPlatformRequest, @Param('workspaceId') workspaceId: string, @Param('action') action: string, @Body() target: BackupBucketDto) {
    if (request.authContext.source !== 'web' || !request.adminUser.isPlatformManager) throw new ForbiddenException();
    if (action !== 'backup' && action !== 'discover' && action !== 'bind') throw new BadRequestException('备份操作无效。');
    const { requestId } = readOperationRequestMetadata(request);
    const audit = { requestId, operationId: requestId, actorUserId: request.adminUser.id, source: request.authContext.source,
      oauthClientId: request.authContext.oauthClientId, toolName: `platform_backup_${action}`, targetType: 'cloud_workspace', targetId: workspaceId, sanitizedInput: {} };
    await this.operationControl.audit({ ...audit, phase: 'requested' });
    return this.backups!.run(workspaceId, action, request.adminUser, target);
  }

  @Get(':id/instance-type-availability')
  async getInstanceTypeAvailability(@Param('id') id: string, @Query('cpu') cpuText?: string, @Query('memory') memoryText?: string) {
    const cpu = Number(cpuText);
    const memory = Number(memoryText);
    if (!cpuText || !memoryText || !/^\d+$/.test(cpuText) || !/^\d+$/.test(memoryText)
      || !Number.isSafeInteger(cpu) || cpu <= 0 || !Number.isSafeInteger(memory) || memory <= 0) {
      throw new BadRequestException('cpu 和 memory 必须是大于 0 的整数');
    }
    const context = await this.systemConfigService.getAccountContextById(id);
    return this.systemConfigService.getInstanceTypeAvailabilityInContext({ cpu, memory }, context);
  }

  @Post(':id/test-connection')
  async testConnection(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    if (!request.adminUser.isPlatformManager) {
      throw new ForbiddenException('仅管理员可测试云账号连通性。');
    }
    return this.cloudAccountContextsService.testSavedOpenStackConnection(id);
  }
}

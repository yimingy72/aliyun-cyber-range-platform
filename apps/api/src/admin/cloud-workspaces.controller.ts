import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Optional, Param, Post, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { IsString, Length } from 'class-validator';

import { KeycloakIdentityService, usesKeycloakRoles } from '../auth/keycloak-identity.service';
import { PrismaService } from '../database/prisma.service';
import { changeOwnPassword } from '../identity/change-own-password';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdminAuthGuard } from './admin-auth.guard';
import { CloudWorkspacesService } from './cloud-workspaces.service';
import { OperationControlService, readOperationRequestMetadata } from '../operations/operation-control.service';
import { PlatformAccessService } from '../authorization/platform-access.service';

@Controller('admin/cloud-workspaces')
@UseGuards(AdminAuthGuard)
export class CloudWorkspacesController {
  constructor(private readonly spaces: CloudWorkspacesService, private readonly operationControl: OperationControlService) {}

  @Get()
  list(@Req() request: AuthenticatedPlatformRequest) { return this.spaces.list(request.adminUser); }

  @Get('current')
  @Header('Content-Type', 'application/json')
  async current(@Req() request: AuthenticatedPlatformRequest) {
    // Nest otherwise turns null into an empty body, which cannot be parsed as JSON.
    return await this.spaces.current(request.adminUser, request.headers['x-cloud-workspace-id']) ?? 'null';
  }

  @Post(':id/switch')
  switch(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.spaces.switch(request.adminUser, id);
  }

  @Delete(':id')
  async remove(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    if (!request.adminUser.isPlatformManager) throw new ForbiddenException('仅管理员可删除云账号绑定。');
    const metadata = readOperationRequestMetadata(request);
    const toolName = 'cloud_account_remove';
    if (request.authContext.source === 'mcp') {
      return this.operationControl.executeConfirmed({ context: request.authContext, metadata, toolName,
        arguments: { cloudWorkspaceId: id }, targetType: 'cloud_workspace', targetId: id,
        resolveConfirmation: async () => {
          const target = await this.spaces.removalTarget(request.adminUser, id);
          return { targetId: id, targetSnapshot: target,
            summary: { ...target, targetName: target.displayName, removesCredentials: true, retainsData: true, destroysCloudResources: false,
              stopsBillingSync: true, lateBillsRequireRebinding: true } };
        }, execute: async () => ({ result: await this.spaces.remove(request.adminUser, id) }) });
    }
    const audit = { requestId: metadata.requestId, operationId: metadata.requestId, actorUserId: request.adminUser.id,
      source: request.authContext.source, oauthClientId: request.authContext.oauthClientId, toolName,
      targetType: 'cloud_workspace', targetId: id, sanitizedInput: { cloudWorkspaceId: id } };
    await this.operationControl.audit({ ...audit, phase: 'requested' });
    try {
      const result = await this.spaces.remove(request.adminUser, id);
      await this.operationControl.audit({ ...audit, phase: 'succeeded' });
      return result;
    } catch (error) {
      await this.operationControl.audit({ ...audit, phase: 'failed', errorCode: 'CLOUD_ACCOUNT_REMOVE_FAILED' });
      throw error;
    }
  }
}

class ChangeOwnPasswordDto {
  @IsString() @Length(1, 4096) currentPassword!: string;
  @IsString() @Length(1, 4096) newPassword!: string;
  @IsString() @Length(1, 4096) confirmPassword!: string;
}

@Controller('admin/session')
@UseGuards(AdminAuthGuard)
export class PlatformSessionController {
  constructor(@Optional() private readonly access?: PlatformAccessService, @Optional() private readonly identity?: KeycloakIdentityService,
    @Optional() private readonly prisma?: PrismaService) {}

  @Get()
  async get(@Req() request: AuthenticatedPlatformRequest) {
    if (!this.access) return request.adminUser;
    return { ...request.adminUser, ...await this.access.summarize(request.adminUser.id) };
  }

  @Post('password')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  changePassword(@Req() request: AuthenticatedPlatformRequest, @Body() input: ChangeOwnPasswordDto) {
    if (request.authContext.source !== 'web' || !request.headers.authorization) throw new ForbiddenException('请在当前网页登录后修改本人密码。');
    if (!usesKeycloakRoles() || !this.identity || !this.prisma) throw new ServiceUnavailableException('账号服务未配置。');
    if (input.newPassword !== input.confirmPassword) throw new BadRequestException('两次输入的新密码不一致。');
    if (input.currentPassword === input.newPassword) throw new BadRequestException('新密码必须与当前密码不同。');
    return changeOwnPassword(this.prisma, this.identity, request, request.headers.authorization, input.currentPassword, input.newPassword);
  }
}

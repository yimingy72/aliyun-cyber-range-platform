import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { ContainerExecTerminalService } from './container-exec-terminal.service';
import { ContainerHostPoolPersistenceService } from './container-host-pool-persistence.service';
import { ContainerHostPoolService } from './container-host-pool.service';
import {
  CONTAINER_PROXY_COOKIE_NAME,
  ContainerProxyAuthService,
  normalizeBareContainerUpstream,
} from './container-proxy-auth.service';
import type { OpenStackContainerNodeSpec } from './container-runtime.types';

export type LaunchSingleContainerDto = {
  instanceId: string;
  node: OpenStackContainerNodeSpec;
  internalOnly?: boolean;
  subnetCidr?: string;
  pullImage?: boolean;
};

export type SnapshotSingleContainerDto = {
  targetRepo: string;
  targetTag: string;
  comment?: string;
  push?: boolean;
};

export type IssueContainerExecTokenDto = {
  nodeKey?: string;
  shell?: string[];
  user?: string;
  ttlSeconds?: number;
};

function requireOpenStackScope() {
  const scope = getCurrentCloudWorkspaceScope();
  if (!scope || 'system' in scope) {
    throw new ForbiddenException('Cloud workspace scope is required.');
  }
  if (scope.provider !== 'openstack') {
    throw new ForbiddenException('仅 OpenStack 工作空间支持容器运行时管理。');
  }
  return scope;
}

@Controller('admin/openstack/containers')
@UseGuards(AdminAuthGuard)
export class ContainerRuntimeController {
  constructor(
    private readonly poolService: ContainerHostPoolService,
    private readonly persistence: ContainerHostPoolPersistenceService,
    private readonly execTerminal: ContainerExecTerminalService,
    @Optional() private readonly proxyAuth?: ContainerProxyAuthService,
  ) {}

  private resolveRegistryAuth() {
    const username = process.env.OPENSTACK_REGISTRY_USERNAME?.trim();
    const password = process.env.OPENSTACK_REGISTRY_PASSWORD?.trim();
    const registryUrl =
      process.env.OPENSTACK_CONTAINER_REGISTRY_ENDPOINT?.trim() ||
      process.env.OPENSTACK_REGISTRY_URL?.trim() ||
      '';
    const serveraddress = registryUrl.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (!username || !password || !serveraddress) return undefined;
    return { username, password, serveraddress };
  }

  @Get('hosts')
  async listHosts(@Req() request: AuthenticatedPlatformRequest, @Query('poolId') poolId?: string) {
    const scope = requireOpenStackScope();
    if (request.adminUser.role !== 'admin' && request.adminUser.isPlatformManager !== true) {
      throw new ForbiddenException('仅平台管理员可查看容器宿主机池状态。');
    }
    const persisted = await this.persistence.listHostNodes(scope.cloudWorkspaceId, poolId);
    return {
      stats: this.poolService.getPoolStats(),
      hosts: persisted,
    };
  }

  @Post('hosts/:hostKey/destroy')
  @HttpCode(200)
  async destroyHostNode(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('hostKey') hostKey: string,
  ) {
    const scope = requireOpenStackScope();
    if (request.adminUser.role !== 'admin' && request.adminUser.isPlatformManager !== true) {
      throw new ForbiddenException('仅平台管理员可销毁容器宿主机。');
    }
    const key = hostKey.trim();
    await this.persistence.hydrateHostIntoPool(key, scope.cloudWorkspaceId);
    await this.poolService.destroyHostByKey(key);
    await this.persistence.markHostDestroyed(scope.cloudWorkspaceId, key);
    return { ok: true, hostKey: key, status: 'destroyed' };
  }

  @Get('leases')
  async listLeases(
    @Req() request: AuthenticatedPlatformRequest,
    @Query('includeReleased') includeReleased?: string,
  ) {
    const scope = requireOpenStackScope();
    const isAdmin = request.adminUser.role === 'admin' || request.adminUser.isPlatformManager === true;
    const leases = await this.persistence.listLeases(scope.cloudWorkspaceId, {
      ...(isAdmin ? {} : { ownerUserId: request.adminUser.id }),
      includeReleased: includeReleased === 'true' || includeReleased === '1',
    });
    return { items: leases };
  }

  @Post('single')
  async launchSingleContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() body: LaunchSingleContainerDto,
  ) {
    const scope = requireOpenStackScope();
    if (scope.isReadOnly) {
      throw new ForbiddenException('只读工作空间不可创建容器实例。');
    }
    if (!body?.instanceId?.trim() || !body?.node?.image?.trim()) {
      throw new BadRequestException('instanceId 与 node.image 为必填项。');
    }

    const result = await this.poolService.scheduleSingleContainer({
      singleInstanceId: body.instanceId.trim(),
      ownerId: request.adminUser.id,
      node: body.node,
      internalOnly: body.internalOnly,
      subnetCidr: body.subnetCidr,
      pullImage: body.pullImage,
      registryAuth: this.resolveRegistryAuth(),
    });

    const host = this.poolService.getHost(result.hostKey);
    const lease = await this.persistence.recordSingleDeployment(
      scope.cloudWorkspaceId,
      host,
      result.container,
      result.externalAccess,
    );

    return {
      ...result,
      leaseId: lease.id,
    };
  }

  @Post(':instanceId/start')
  @HttpCode(200)
  async startContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    await this.poolService.startContainerNode({ instanceId: lease.instanceId });
    await this.persistence.updateLeaseStatus(scope.cloudWorkspaceId, lease.instanceId, 'active');
    return { ok: true, instanceId: lease.instanceId, status: 'running' };
  }

  @Post(':instanceId/stop')
  @HttpCode(200)
  async stopContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    await this.poolService.stopContainerNode({ instanceId: lease.instanceId });
    await this.persistence.updateLeaseStatus(scope.cloudWorkspaceId, lease.instanceId, 'stopped');
    return { ok: true, instanceId: lease.instanceId, status: 'stopped' };
  }

  @Post(':instanceId/reset')
  @HttpCode(200)
  async resetContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    const deployment = await this.poolService.resetContainerNode({ instanceId: lease.instanceId });
    await this.persistence.updateLeaseStatus(scope.cloudWorkspaceId, lease.instanceId, 'active', {
      deploymentDetails: {
        ...lease.deploymentDetails,
        containerId: deployment.containerId,
        status: deployment.status,
      },
    });
    return { ok: true, instanceId: lease.instanceId, container: deployment };
  }

  @Post(':instanceId/destroy')
  @HttpCode(200)
  async destroyContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    if (lease.leaseKind === 'range_hybrid') {
      await this.poolService.destroyRangeContainers(lease.instanceId);
    } else {
      await this.poolService.destroySingleContainer(lease.instanceId);
    }
    const now = new Date();
    await this.persistence.updateLeaseStatus(scope.cloudWorkspaceId, lease.instanceId, 'released', {
      releasedAt: now,
      billingEndAt: now,
    });
    const host = this.poolService.getHost(lease.hostKey);
    if (host) {
      await this.persistence.upsertHostNode(scope.cloudWorkspaceId, host);
    }
    return { ok: true, instanceId: lease.instanceId, status: 'released' };
  }

  @Post(':instanceId/snapshot')
  @HttpCode(200)
  async snapshotContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
    @Body() body: SnapshotSingleContainerDto,
  ) {
    const { lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    if (!body?.targetRepo?.trim() || !body?.targetTag?.trim()) {
      throw new BadRequestException('targetRepo 和 targetTag 为必填项。');
    }
    const snapshot = await this.poolService.snapshotContainerNode(
      { instanceId: lease.instanceId },
      {
        targetRepo: body.targetRepo.trim(),
        targetTag: body.targetTag.trim(),
        comment: body.comment,
        author: request.adminUser.username,
        push: body.push,
        registryAuth: this.resolveRegistryAuth(),
      },
    );
    return snapshot;
  }

  @Post(':instanceId/exec-token')
  @HttpCode(200)
  async issueExecToken(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
    @Body() body: IssueContainerExecTokenDto,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId, body?.nodeKey);
    const deployment =
      this.poolService.getSingleDeployment(lease.instanceId) ??
      (body?.nodeKey
        ? this.poolService
            .listRangeDeployments(lease.instanceId)
            .find((d) => d.nodeKey === body.nodeKey)
        : this.poolService.listRangeDeployments(lease.instanceId)[0]);

    const detailsDeployments = Array.isArray(lease.deploymentDetails.deployments)
      ? (lease.deploymentDetails.deployments as Array<{ nodeKey?: string; containerId?: string; hostKey?: string }>)
      : [];
    const matchedDetailsDep = body?.nodeKey
      ? detailsDeployments.find((d) => d.nodeKey === body.nodeKey)
      : detailsDeployments[0];

    const containerId =
      deployment?.containerId ??
      matchedDetailsDep?.containerId ??
      (typeof lease.deploymentDetails.containerId === 'string'
        ? lease.deploymentDetails.containerId
        : '');
    if (!containerId) {
      throw new NotFoundException('容器实例当前没有运行中的容器 ID。');
    }

    const issued = this.execTerminal.issueExecToken({
      userId: request.adminUser.id,
      workspaceId: scope.cloudWorkspaceId,
      instanceId: lease.instanceId,
      hostKey: deployment?.hostKey ?? matchedDetailsDep?.hostKey ?? lease.hostKey,
      containerId,
      shell: body?.shell,
      user: body?.user,
      ttlSeconds: body?.ttlSeconds,
    });

    return {
      ...issued,
      wsPath: `/ws/openstack/containers/${encodeURIComponent(lease.instanceId)}/exec`,
    };
  }

  /**
   * Issues a short-lived HttpOnly cookie scoped to `/container-proxy/<instanceId>` so browsers can load
   * target web UI pages, CSS/JS/img subresources, and WebSockets through Caddy without 401.
   */
  @Post(':instanceId/proxy-session')
  @HttpCode(200)
  async issueContainerProxySession(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
    @Headers('x-forwarded-proto') forwardedProto: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    const external = lease.externalAccess as { mode?: string; upstreamUrl?: string } | undefined;
    if (external?.mode !== 'http_proxy' || !external.upstreamUrl) {
      throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');
    }
    const authSvc = this.proxyAuth ?? new ContainerProxyAuthService();
    const issued = authSvc.issueProxyCookieToken({
      userId: request.adminUser.id,
      workspaceId: scope.cloudWorkspaceId,
      instanceId: lease.instanceId,
    });
    const proxyPath = `/container-proxy/${encodeURIComponent(lease.instanceId)}`;
    const isHttps = (forwardedProto ?? 'https').toLowerCase() !== 'http';
    const cookieParts = [
      `${CONTAINER_PROXY_COOKIE_NAME}=${issued.token}`,
      'HttpOnly',
      'SameSite=Lax',
      `Path=${proxyPath}`,
      `Max-Age=${issued.ttlSeconds}`,
      ...(isHttps ? ['Secure'] : []),
    ];
    response.setHeader('Set-Cookie', cookieParts.join('; '));
    return {
      ok: true,
      instanceId: lease.instanceId,
      proxyPath: `${proxyPath}/`,
      expiresAt: issued.expiresAt,
    };
  }

  /**
   * Bearer-compatible proxy-auth check for `/container-proxy/<instanceId>/*`.
   * Returns bare `host:port` (no scheme) in `X-Container-Upstream`.
   */
  @Get('proxy-auth')
  async verifyContainerProxyAuth(
    @Req() request: AuthenticatedPlatformRequest,
    @Headers('x-forwarded-uri') forwardedUri: string | undefined,
    @Query('instanceId') queryInstanceId: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const match = forwardedUri?.match(/^\/container-proxy\/([A-Za-z0-9_.-]+)(?:\/|$)/);
    const instanceId = (queryInstanceId?.trim() || match?.[1] || '').trim();
    if (!instanceId) {
      throw new BadRequestException('Missing container instanceId for proxy authentication.');
    }
    const { lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    const external = lease.externalAccess as { mode?: string; upstreamUrl?: string } | undefined;
    if (external?.mode !== 'http_proxy' || !external.upstreamUrl) {
      throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');
    }
    let bareUpstream: string;
    try {
      bareUpstream = normalizeBareContainerUpstream(external.upstreamUrl);
    } catch {
      throw new ForbiddenException('容器代理上游地址无效。');
    }
    response.setHeader('X-Container-Upstream', bareUpstream);
    response.setHeader('X-Container-Owner-Id', lease.ownerUserId ?? '');
    return { authorized: true, instanceId: lease.instanceId, upstream: bareUpstream };
  }

  private async requireOwnedOrAdminLease(
    request: AuthenticatedPlatformRequest,
    instanceId: string,
    nodeKey?: string,
  ) {
    const scope = requireOpenStackScope();
    const isAdmin =
      request.adminUser.role === 'admin' || request.adminUser.isPlatformManager === true;
    const allLeases = await this.persistence.listLeases(scope.cloudWorkspaceId, {
      ...(isAdmin ? {} : { ownerUserId: request.adminUser.id }),
      includeReleased: false,
    });
    const matching = allLeases.filter((l) => l.instanceId === instanceId.trim());
    let lease: (typeof matching)[number] | null = matching[0] ?? null;
    if (nodeKey && matching.length > 1) {
      const byNode = matching.find((l) => {
        const deps = Array.isArray(l.deploymentDetails.deployments)
          ? (l.deploymentDetails.deployments as Array<{ nodeKey?: string }>)
          : [];
        return deps.some((d) => d.nodeKey === nodeKey) || l.deploymentDetails.nodeKey === nodeKey;
      });
      if (byNode) lease = byNode;
    }
    if (!lease) {
      lease = await this.persistence.findActiveLeaseByInstanceId(
        scope.cloudWorkspaceId,
        instanceId.trim(),
      );
    }
    if (!lease) {
      throw new NotFoundException(`未找到容器租约：${instanceId}`);
    }
    if (!isAdmin && lease.ownerUserId !== request.adminUser.id) {
      throw new ForbiddenException('无权操作其他用户的容器实例。');
    }
    return { scope, lease };
  }
}

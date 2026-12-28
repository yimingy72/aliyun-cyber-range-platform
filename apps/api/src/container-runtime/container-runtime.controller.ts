import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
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
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import { assertPrivateInstanceUse } from '../admin/instance-list-source';
import {
  PlatformPortMappingService,
  type PlatformAccessEntry,
} from '../admin/platform-port-mapping.service';
import type { OpenStackTargetAccessMode } from '../admin/openstack-types';
import { SystemConfigService } from '../admin/system-config.service';
import {
  getCurrentCloudWorkspaceScope,
  runInCloudWorkspace,
} from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { PrismaService } from '../database/prisma.service';
import {
  buildDockerRegistryAuth,
  resolveWorkspaceContainerRegistryConfig,
} from './container-registry-client';
import { ContainerExecTerminalService } from './container-exec-terminal.service';
import { ContainerHostPoolPersistenceService } from './container-host-pool-persistence.service';
import { ContainerHostPoolService } from './container-host-pool.service';
import {
  CONTAINER_PROXY_COOKIE_NAME,
  ContainerProxyAuthService,
  normalizeBareContainerUpstream,
} from './container-proxy-auth.service';
import type { OpenStackContainerNodeSpec } from './container-runtime.types';
import {
  evaluateSharedHostCompatibility,
  sanitizeDockerErrorMessage,
} from './docker-mtls-client';
import {
  extractImageRegistryHost,
  extractRegistryHostPort,
  normalizeRegistryHostForMatch,
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from './registry-endpoint';

export class ContainerPortExposureDto {
  @IsInt()
  @Min(1)
  @Max(65535)
  containerPort!: number;

  @IsOptional()
  @IsIn(['tcp', 'udp'])
  protocol?: 'tcp' | 'udp';

  @IsOptional()
  @IsInt()
  hostPort?: number;

  @IsOptional()
  @IsString()
  hostIp?: string;
}

export class ContainerPublicAccessDto {
  @IsIn(['none', 'http_proxy', 'tcp_port_forward', 'reserved_port_floating_ip'])
  mode!: 'none' | 'http_proxy' | 'tcp_port_forward' | 'reserved_port_floating_ip';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  containerPort?: number;

  @IsOptional()
  @IsIn(['tcp', 'udp'])
  protocol?: 'tcp' | 'udp';

  @IsOptional()
  @IsString()
  @MaxLength(128)
  pathPrefix?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  externalPort?: number;
}

export class ContainerSecurityRuleDto {
  @IsIn(['ingress', 'egress'])
  direction!: 'ingress' | 'egress';

  @IsIn(['tcp', 'udp', 'icmp', 'all'])
  protocol!: 'tcp' | 'udp' | 'icmp' | 'all';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  portRangeMin?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  portRangeMax?: number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  remoteIpPrefix?: string;

  @IsIn(['accept', 'drop'])
  action!: 'accept' | 'drop';

  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;
}

export class LaunchSingleContainerNodeDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  nodeKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;

  @IsString()
  @MaxLength(512)
  image!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  zoneKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  fixedIp?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  subnetCidr?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  gatewayIp?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ContainerPortExposureDto)
  ports?: ContainerPortExposureDto[];

  @IsOptional()
  @IsObject()
  env?: Record<string, string>;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  command?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  entrypoint?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(512)
  workingDir?: string;

  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(64)
  cpuLimit?: number;

  @IsOptional()
  @IsNumber()
  @Min(64)
  @Max(262144)
  memoryLimitMb?: number;

  @IsOptional()
  @IsInt()
  @Min(16)
  @Max(4096)
  pidLimit?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  storageQuotaGb?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  diskQuotaGb?: number;

  @IsOptional()
  @IsBoolean()
  privileged?: boolean;

  @IsOptional()
  @IsBoolean()
  hostNetwork?: boolean;

  @IsOptional()
  @IsBoolean()
  hostPid?: boolean;

  @IsOptional()
  @IsBoolean()
  hostIpc?: boolean;

  @IsOptional()
  @IsArray()
  bindMounts?: unknown[];

  @IsOptional()
  @IsArray()
  devices?: unknown[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  capabilitiesAdd?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  capabilitiesDrop?: string[];

  @IsOptional()
  @IsBoolean()
  readonlyRootfs?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ContainerSecurityRuleDto)
  securityRules?: ContainerSecurityRuleDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ContainerPublicAccessDto)
  publicAccess?: ContainerPublicAccessDto;

  @IsOptional()
  @IsObject()
  labels?: Record<string, string>;
}

export class LaunchSingleContainerDto {
  @IsString()
  @MaxLength(128)
  instanceId!: string;

  @ValidateNested()
  @Type(() => LaunchSingleContainerNodeDto)
  node!: LaunchSingleContainerNodeDto;

  @IsOptional()
  @IsBoolean()
  internalOnly?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  subnetCidr?: string;

  @IsOptional()
  @IsBoolean()
  pullImage?: boolean;
}

export class SnapshotSingleContainerDto {
  @IsString()
  @MaxLength(255)
  targetRepo!: string;

  @IsString()
  @MaxLength(128)
  targetTag!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;

  @IsOptional()
  @IsBoolean()
  push?: boolean;
}

export class IssueContainerExecTokenDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  nodeKey?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  shell?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(128)
  user?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(300)
  ttlSeconds?: number;
}

const OCI_SNAPSHOT_REPO_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const OCI_SNAPSHOT_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function sanitizeUserSnapshotNamespace(userId: string): string {
  const cleaned = userId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  return `users/${cleaned || 'member'}`;
}

function assertSafeApiContainerNodeSpec(
  node: LaunchSingleContainerNodeDto,
  isPlatformManager: boolean,
): void {
  if (Array.isArray(node.bindMounts) && node.bindMounts.length > 0) {
    throw new BadRequestException('禁止在容器实例中挂载宿主机目录（bindMounts）。');
  }
  if (Array.isArray(node.devices) && node.devices.length > 0) {
    throw new BadRequestException('禁止在容器实例中透传宿主机设备（devices）。');
  }
  if (node.hostNetwork === true || node.hostPid === true || node.hostIpc === true) {
    throw new BadRequestException('禁止开启宿主机命名空间共享（hostNetwork / hostPid / hostIpc）。');
  }
  if (Array.isArray(node.capabilitiesDrop) && node.capabilitiesDrop.length > 0) {
    throw new BadRequestException('禁止通过接口覆写默认能力裁剪策略（capabilitiesDrop）。');
  }
  if (Array.isArray(node.ports) && node.ports.some((p) => p?.hostIp !== undefined || p?.hostPort !== undefined)) {
    throw new BadRequestException('禁止指定宿主机端口映射（ports.hostIp / ports.hostPort），请使用平台访问模式配置。');
  }
  if (
    !isPlatformManager &&
    (node.privileged === true || (Array.isArray(node.capabilitiesAdd) && node.capabilitiesAdd.length > 0))
  ) {
    throw new ForbiddenException('仅平台管理员可创建特权模式（privileged）或附加 Linux 能力（capabilitiesAdd）的容器。');
  }
}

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

function formatSingleContainerLaunchError(error: unknown): { userMessage: string; rawMessage: string } {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  const sanitized = sanitizeDockerErrorMessage(raw).slice(0, 800);
  if (/lookup\s+.+:|server misbehaving|no such host|EAI_AGAIN|ENOTFOUND/i.test(sanitized)) {
    return {
      userMessage: `镜像仓库域名解析失败，请检查私有 Registry 地址与网络连通性（${sanitized}）`,
      rawMessage: sanitized,
    };
  }
  if (/manifest unknown|not found|pull access denied|unauthorized|authentication required/i.test(sanitized)) {
    return {
      userMessage: `拉取容器镜像失败（镜像不存在或仓库鉴权失败）：${sanitized}`,
      rawMessage: sanitized,
    };
  }
  if (/exhausted|no userns-remap|no free .* ports/i.test(sanitized)) {
    return {
      userMessage: `容器宿主机池资源或端口不足：${sanitized}`,
      rawMessage: sanitized,
    };
  }
  if (/timed out|ETIMEDOUT|ECONNREFUSED|mTLS|\/_ping/i.test(sanitized)) {
    return {
      userMessage: `容器宿主机冷启动或 Docker mTLS 连接超时：${sanitized}`,
      rawMessage: sanitized,
    };
  }
  return {
    userMessage: `容器启动失败：${sanitized}`,
    rawMessage: sanitized,
  };
}

@Controller('admin/openstack/containers')
@UseGuards(AdminAuthGuard)
export class ContainerRuntimeController {
  private readonly logger = new Logger(ContainerRuntimeController.name);

  constructor(
    private readonly poolService: ContainerHostPoolService,
    private readonly persistence: ContainerHostPoolPersistenceService,
    private readonly execTerminal: ContainerExecTerminalService,
    @Optional() private readonly proxyAuth?: ContainerProxyAuthService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
    @Optional() private readonly systemConfig?: SystemConfigService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  private async resolveWorkspaceRegistryRuntime() {
    if (this.systemConfig) {
      const account = await this.systemConfig.getExecutionAccountContext().catch(() => null);
      const resolved = resolveWorkspaceContainerRegistryConfig(account);
      return {
        pullHost: resolved.pullHost || undefined,
        project: resolved.project || undefined,
        registryAuth: buildDockerRegistryAuth(resolved),
      };
    }
    const username = process.env.OPENSTACK_REGISTRY_USERNAME?.trim();
    const password = process.env.OPENSTACK_REGISTRY_PASSWORD?.trim();
    const serveraddress = resolveRegistryPullHost();
    return {
      pullHost: serveraddress || undefined,
      project: undefined,
      registryAuth: username && password && serveraddress ? { username, password, serveraddress } : undefined,
    };
  }

  @Get('hosts')
  async listHosts(@Req() request: AuthenticatedPlatformRequest, @Query('poolId') poolId?: string) {
    const scope = requireOpenStackScope();
    if (request.adminUser.role !== 'admin' && request.adminUser.isPlatformManager !== true) {
      throw new ForbiddenException('仅平台管理员可查看容器宿主机池状态。');
    }
    const persisted = await this.persistence.listHostNodes(scope.cloudWorkspaceId, poolId);
    return {
      stats: this.poolService.getPoolStats(scope.cloudWorkspaceId),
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
    const hydrated = await this.persistence.hydrateHostIntoPool(key, scope.cloudWorkspaceId);
    const ownedHost = this.poolService.getHost(key, scope.cloudWorkspaceId);
    if (!hydrated && !ownedHost) {
      throw new NotFoundException(`当前工作空间未找到容器宿主机：${key}`);
    }
    await this.poolService.destroyHostByKey(key, scope.cloudWorkspaceId);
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
    let targetAccessMode: OpenStackTargetAccessMode = 'direct_fip';
    let mappingsByLeaseId = new Map<string, PlatformAccessEntry[]>();
    if (this.portMappings) {
      const [cfg, grouped] = await Promise.all([
        this.portMappings.resolveWorkspaceAccessConfig(scope.cloudWorkspaceId),
        this.portMappings.listActiveMappingsForResources(
          scope.cloudWorkspaceId,
          'single_container',
          leases.map((lease) => lease.id),
        ),
      ]).catch(() => [null, null] as const);
      if (cfg) targetAccessMode = cfg.targetAccessMode;
      if (grouped) mappingsByLeaseId = grouped;
    }
    return {
      targetAccessMode,
      items: leases.map((lease) => ({
        ...lease,
        targetAccessMode,
        platformPortMappings: mappingsByLeaseId.get(lease.id) ?? [],
      })),
    };
  }

  @Post('single')
  async launchSingleContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Body() body: LaunchSingleContainerDto,
    @Query('wait') wait?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const scope = requireOpenStackScope();
    if (scope.isReadOnly) {
      throw new ForbiddenException('只读工作空间不可创建容器实例。');
    }
    if (!body?.instanceId?.trim() || !body?.node?.image?.trim()) {
      throw new BadRequestException('instanceId 与 node.image 为必填项。');
    }
    assertSafeApiContainerNodeSpec(body.node, request.adminUser.isPlatformManager === true);
    const singleInstanceId = body.instanceId.trim();
    if (body.node.publicAccess?.mode === 'reserved_port_floating_ip') {
      throw new BadRequestException(
        '单容器不支持 reserved_port_floating_ip，请选择 http_proxy、tcp_port_forward 或 none。',
      );
    }
    if (
      body.node.publicAccess &&
      body.node.publicAccess.mode !== 'none' &&
      body.node.publicAccess.containerPort !== undefined
    ) {
      const port = Number(body.node.publicAccess.containerPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new BadRequestException('容器服务端口必须为 1-65535 的整数。');
      }
    }
    const cpuLimit = body.node.cpuLimit !== undefined ? Number(body.node.cpuLimit) : 1;
    const memoryLimitMb = body.node.memoryLimitMb !== undefined ? Number(body.node.memoryLimitMb) : 512;
    const storageQuotaGb =
      body.node.storageQuotaGb !== undefined
        ? Number(body.node.storageQuotaGb)
        : body.node.diskQuotaGb !== undefined
          ? Number(body.node.diskQuotaGb)
          : 10;
    if (!Number.isFinite(cpuLimit) || cpuLimit <= 0 || cpuLimit > 64) {
      throw new BadRequestException('CPU 配额必须为大于 0 且不超过 64 的数值。');
    }
    if (!Number.isFinite(memoryLimitMb) || memoryLimitMb < 64 || memoryLimitMb > 262144) {
      throw new BadRequestException('内存配额必须在 64 MiB 到 262144 MiB 之间。');
    }
    if (!Number.isInteger(storageQuotaGb) || storageQuotaGb < 1 || storageQuotaGb > 500) {
      throw new BadRequestException('磁盘配额必须为 1-500 GiB 的整数。');
    }

    const existingLease = await this.persistence.findActiveLeaseByInstanceId(
      scope.cloudWorkspaceId,
      singleInstanceId,
    );
    if (existingLease) {
      throw new ConflictException(`容器实例 “${singleInstanceId}” 已存在，请勿重复创建。`);
    }

    const workspaceRegistry = await this.resolveWorkspaceRegistryRuntime();
    const normalizedImage = rewritePrivateRegistryImageRef(body.node.image.trim(), {
      pullHost: workspaceRegistry.pullHost,
    });
    const imageRegistryHost = normalizeRegistryHostForMatch(extractImageRegistryHost(normalizedImage));
    const configuredPullHost = normalizeRegistryHostForMatch(workspaceRegistry.pullHost);
    const matchedRegistryAuth =
      imageRegistryHost && configuredPullHost && imageRegistryHost === configuredPullHost
        ? workspaceRegistry.registryAuth
        : undefined;
    const sanitizedPorts = Array.isArray(body.node.ports)
      ? body.node.ports.map((p) => ({
          containerPort: p.containerPort,
          ...(p.protocol ? { protocol: p.protocol } : {}),
        }))
      : undefined;
    const normalizedNode: OpenStackContainerNodeSpec = {
      nodeKey: body.node.nodeKey || 'single-container',
      name: body.node.name?.trim() || singleInstanceId,
      image: normalizedImage,
      zoneKey: body.node.zoneKey || 'single',
      fixedIp: body.node.fixedIp ?? '',
      subnetCidr: body.node.subnetCidr ?? '',
      ...(body.node.gatewayIp ? { gatewayIp: body.node.gatewayIp } : {}),
      ...(sanitizedPorts ? { ports: sanitizedPorts } : {}),
      ...(body.node.env ? { env: body.node.env } : {}),
      ...(body.node.command ? { command: body.node.command } : {}),
      ...(body.node.entrypoint ? { entrypoint: body.node.entrypoint } : {}),
      ...(body.node.workingDir ? { workingDir: body.node.workingDir } : {}),
      cpuLimit,
      memoryLimitMb,
      ...(body.node.pidLimit !== undefined ? { pidLimit: body.node.pidLimit } : {}),
      storageQuotaGb,
      diskQuotaGb: storageQuotaGb,
      ...(request.adminUser.isPlatformManager === true && body.node.privileged === true ? { privileged: true } : {}),
      ...(request.adminUser.isPlatformManager === true && body.node.capabilitiesAdd?.length
        ? { capabilitiesAdd: body.node.capabilitiesAdd }
        : {}),
      ...(body.node.readonlyRootfs !== undefined ? { readonlyRootfs: body.node.readonlyRootfs } : {}),
      ...(body.node.securityRules ? { securityRules: body.node.securityRules } : {}),
      ...(body.node.publicAccess ? { publicAccess: body.node.publicAccess } : {}),
      ...(body.node.labels ? { labels: body.node.labels } : {}),
    };
    const sharedCompat = evaluateSharedHostCompatibility(normalizedNode);
    const leaseKind = sharedCompat.allowed ? 'single_isolated' : 'single_dedicated_fallback';
    const initialExternalAccess: Record<string, unknown> =
      normalizedNode.publicAccess && normalizedNode.publicAccess.mode !== 'none'
        ? {
            mode: normalizedNode.publicAccess.mode,
            containerPort: normalizedNode.publicAccess.containerPort ?? normalizedNode.ports?.[0]?.containerPort ?? 80,
            protocol: normalizedNode.publicAccess.protocol ?? 'tcp',
          }
        : { mode: 'none' };

    const pendingLease = await this.persistence.createPendingSingleLease({
      cloudWorkspaceId: scope.cloudWorkspaceId,
      instanceId: singleInstanceId,
      leaseKind,
      ownerUserId: request.adminUser.id,
      ownerUsername: request.adminUser.username,
      displayName: normalizedNode.name?.trim() || singleInstanceId,
      image: normalizedImage,
      nodeKey: normalizedNode.nodeKey || 'single-container',
      zoneKey: normalizedNode.zoneKey || 'single',
      cpuLimit,
      memoryLimitMb,
      storageQuotaGb,
      externalAccess: initialExternalAccess,
    });

    const waitSync = wait === 'true' || wait === '1';
    const launchArgs = {
      scope: { ...scope },
      pendingLeaseId: pendingLease.id,
      singleInstanceId,
      ownerId: request.adminUser.id,
      ownerUsername: request.adminUser.username,
      node: normalizedNode,
      internalOnly: body.internalOnly,
      subnetCidr: body.subnetCidr,
      pullImage: body.pullImage,
      registryAuth: matchedRegistryAuth,
    };

    if (waitSync) {
      const result = await this.executeSingleContainerLaunch(launchArgs, true);
      return {
        ...result,
        leaseId: pendingLease.id,
      };
    }

    response?.status?.(HttpStatus.ACCEPTED);
    setImmediate(() => {
      void this.executeSingleContainerLaunch(launchArgs, false);
    });

    return {
      accepted: true,
      status: 'creating',
      singleInstanceId,
      instanceId: singleInstanceId,
      leaseId: pendingLease.id,
      lease: pendingLease,
    };
  }

  private async executeSingleContainerLaunch(
    args: {
      scope: ReturnType<typeof requireOpenStackScope>;
      pendingLeaseId: string;
      singleInstanceId: string;
      ownerId: string;
      ownerUsername: string;
      node: OpenStackContainerNodeSpec;
      internalOnly?: boolean;
      subnetCidr?: string;
      pullImage?: boolean;
      registryAuth?: { username: string; password: string; serveraddress: string };
    },
    rethrowOnError: boolean,
  ) {
    return runInCloudWorkspace(args.scope, async () => {
      try {
        if (typeof this.persistence.hydrateWorkspaceHostsIntoPool === 'function') {
          await this.persistence
            .hydrateWorkspaceHostsIntoPool(args.scope.cloudWorkspaceId)
            .catch(() => undefined);
        }
        const result = await this.poolService.scheduleSingleContainer({
          singleInstanceId: args.singleInstanceId,
          cloudWorkspaceId: args.scope.cloudWorkspaceId,
          ownerId: args.ownerId,
          node: args.node,
          internalOnly: args.internalOnly,
          subnetCidr: args.subnetCidr,
          pullImage: args.pullImage,
          registryAuth: args.registryAuth,
        });

        const host = this.poolService.getHost(result.hostKey, args.scope.cloudWorkspaceId);
        const completed = await this.persistence.completePendingSingleLease({
          cloudWorkspaceId: args.scope.cloudWorkspaceId,
          leaseId: args.pendingLeaseId,
          host,
          container: result.container,
          externalAccess: result.externalAccess,
          ownerUsername: args.ownerUsername,
        });
        if (!completed.updated) {
          this.logger.warn(
            `Single container ${args.singleInstanceId} finished launching after its lease ${args.pendingLeaseId} was already cancelled/released; cleaning up container.`,
          );
          await this.poolService.destroySingleContainer(args.singleInstanceId).catch(() => undefined);
          await this.portMappings
            ?.releaseMappingsForResource(args.scope.cloudWorkspaceId, 'single_container', args.pendingLeaseId)
            .catch(() => undefined);
        } else if (
          this.portMappings &&
          result.externalAccess?.mode === 'tcp_port_forward'
        ) {
          const tcpAccess = result.externalAccess;
          await this.portMappings
            .ensureSingleContainerTcpMapping({
              cloudWorkspaceId: args.scope.cloudWorkspaceId,
              leaseId: args.pendingLeaseId,
              nodeKey: args.node.nodeKey || 'single-container',
              hostFloatingIp: tcpAccess.hostFloatingIp,
              tcpHostPort: tcpAccess.internalPort,
              containerPort: tcpAccess.containerPort,
              protocol: tcpAccess.protocol,
            })
            .catch((mapErr) => {
              this.logger.warn(
                `Failed to allocate platform port mapping for single container ${args.singleInstanceId}: ${
                  mapErr instanceof Error ? mapErr.message : String(mapErr)
                }`,
              );
            });
        }
        return result;
      } catch (error) {
        const formatted = formatSingleContainerLaunchError(error);
        this.logger.error(
          `Async single container launch failed for ${args.singleInstanceId}: ${formatted.rawMessage}`,
        );
        await this.portMappings
          ?.releaseMappingsForResource(args.scope.cloudWorkspaceId, 'single_container', args.pendingLeaseId)
          .catch(() => undefined);
        await this.persistence
          .failPendingSingleLease({
            cloudWorkspaceId: args.scope.cloudWorkspaceId,
            leaseId: args.pendingLeaseId,
            instanceId: args.singleInstanceId,
            errorMessage: formatted.userMessage,
            lastError: formatted.rawMessage,
          })
          .catch((persistErr) => {
            this.logger.error(
              `Failed to persist error state for container lease ${args.pendingLeaseId}: ${
                persistErr instanceof Error ? persistErr.message : String(persistErr)
              }`,
            );
          });
        if (rethrowOnError) {
          throw error;
        }
        return undefined;
      }
    });
  }

  private assertLeaseOperational(lease: { status: string }) {
    if (lease.status === 'creating') {
      throw new BadRequestException('容器正在创建中，请等待创建完成后再执行该操作。');
    }
    if (lease.status === 'failed') {
      throw new BadRequestException('容器创建失败，无法执行该操作，请销毁后重新创建。');
    }
  }

  private async ensureDeploymentHydrated(cloudWorkspaceId: string, instanceId: string): Promise<void> {
    const hasSingle = Boolean(this.poolService.getSingleDeployment?.(instanceId));
    const hasRange = (this.poolService.listRangeDeployments?.(instanceId)?.length ?? 0) > 0;
    if (!hasSingle && !hasRange && typeof this.persistence.hydrateLeaseIntoPool === 'function') {
      await this.persistence.hydrateLeaseIntoPool(cloudWorkspaceId, instanceId).catch(() => false);
    }
  }

  @Post(':instanceId/start')
  @HttpCode(200)
  async startContainer(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('instanceId') instanceId: string,
  ) {
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    this.assertLeaseOperational(lease);
    await this.ensureDeploymentHydrated(scope.cloudWorkspaceId, lease.instanceId);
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
    this.assertLeaseOperational(lease);
    await this.ensureDeploymentHydrated(scope.cloudWorkspaceId, lease.instanceId);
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
    this.assertLeaseOperational(lease);
    await this.ensureDeploymentHydrated(scope.cloudWorkspaceId, lease.instanceId);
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
    this.execTerminal.closeSessionsForInstance?.(lease.instanceId, 'container_destroyed');
    await this.ensureDeploymentHydrated(scope.cloudWorkspaceId, lease.instanceId);
    if (lease.leaseKind === 'range_hybrid') {
      await this.poolService.destroyRangeContainers(lease.instanceId);
    } else if (this.poolService.getSingleDeployment?.(lease.instanceId)) {
      await this.poolService.destroySingleContainer(lease.instanceId);
    } else if (
      lease.status !== 'failed' &&
      lease.status !== 'creating' &&
      lease.hostKey &&
      lease.hostKey !== 'pending'
    ) {
      // Fallback cleanup when API restarted and in-memory singleDeployments was cleared.
      const hydrated = await this.persistence
        .hydrateHostIntoPool(lease.hostKey, scope.cloudWorkspaceId)
        .catch(() => false);
      if (hydrated) {
        try {
          const client = this.poolService.getDockerClientForHost(lease.hostKey, scope.cloudWorkspaceId);
          const containerId =
            typeof lease.deploymentDetails.containerId === 'string'
              ? lease.deploymentDetails.containerId
              : '';
          const dockerNetworkId =
            typeof lease.deploymentDetails.dockerNetworkId === 'string'
              ? lease.deploymentDetails.dockerNetworkId
              : '';
          if (containerId) {
            await client.stopContainer(containerId, 5).catch(() => undefined);
            await client
              .removeContainer(containerId, { force: true, removeVolumes: true })
              .catch(() => undefined);
          }
          if (dockerNetworkId) {
            await client.removeNetwork(dockerNetworkId).catch(() => undefined);
          }
          if (typeof this.poolService.releaseDetachedSingleContainerFromHost === 'function') {
            await this.poolService.releaseDetachedSingleContainerFromHost(lease.hostKey, lease.instanceId, {
              containerId: containerId || undefined,
              isDedicated: lease.leaseKind === 'single_dedicated_fallback',
              cloudWorkspaceId: scope.cloudWorkspaceId,
            });
          }
        } catch (err) {
          this.logger.warn(
            `Best-effort container cleanup during destroy for ${lease.instanceId} returned warning: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
    const now = new Date();
    const priorHistory = Array.isArray(lease.deploymentDetails?.stateHistory)
      ? lease.deploymentDetails.stateHistory
      : [];
    const neverStarted =
      lease.hostKey === 'pending' ||
      lease.deploymentDetails?.neverStarted === true ||
      ((lease.status === 'creating' || lease.status === 'failed') && priorHistory.length === 0);
    await this.persistence.updateLeaseStatus(scope.cloudWorkspaceId, lease.instanceId, 'released', {
      releasedAt: now,
      billingEndAt: neverStarted ? lease.billingStartAt : now,
      ...(neverStarted ? { deploymentDetails: { neverStarted: true } } : {}),
    });
    if (this.portMappings) {
      await this.portMappings
        .releaseMappingsForResource(scope.cloudWorkspaceId, 'single_container', lease.id)
        .catch(() => undefined);
      if (lease.instanceId !== lease.id) {
        await this.portMappings
          .releaseMappingsForResource(scope.cloudWorkspaceId, 'single_container', lease.instanceId)
          .catch(() => undefined);
      }
    }
    if (lease.hostKey && lease.hostKey !== 'pending') {
      const host = this.poolService.getHost?.(lease.hostKey, scope.cloudWorkspaceId);
      if (host) {
        await this.persistence.upsertHostNode(scope.cloudWorkspaceId, host, {
          stateOverride: host.state === 'destroyed' ? 'destroyed' : 'ready',
          roleOverride: host.role ?? host.state,
        });
      }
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
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId);
    this.assertLeaseOperational(lease);
    const rawRepo = body?.targetRepo?.trim() ?? '';
    const rawTag = body?.targetTag?.trim() ?? '';
    if (!rawRepo || !rawTag) {
      throw new BadRequestException('targetRepo 和 targetTag 为必填项。');
    }
    if (!OCI_SNAPSHOT_TAG_PATTERN.test(rawTag)) {
      throw new BadRequestException('容器镜像标签（targetTag）格式无效。');
    }
    if (body.push === false && lease.leaseKind === 'single_isolated') {
      throw new BadRequestException('共享单容器宿主机不允许 push=false 仅本地提交镜像标签。');
    }

    const isAdmin = request.adminUser.isPlatformManager === true;
    const workspaceRegistry = await this.resolveWorkspaceRegistryRuntime();
    const configuredPullHost = normalizeRegistryHostForMatch(workspaceRegistry.pullHost);

    let repoPath = rawRepo.replace(/^\/+|\/+$/g, '');
    const explicitHost = normalizeRegistryHostForMatch(extractImageRegistryHost(repoPath));
    if (explicitHost) {
      if (!configuredPullHost || explicitHost !== configuredPullHost) {
        throw new ForbiddenException('禁止将容器快照推送到工作空间配置之外的外部镜像仓库。');
      }
      repoPath = repoPath.slice(repoPath.indexOf('/') + 1);
    }
    if (!OCI_SNAPSHOT_REPO_PATTERN.test(repoPath) || repoPath.length > 255 || repoPath.includes('..')) {
      throw new BadRequestException('容器镜像仓库名（targetRepo）格式无效，仅允许小写字母、数字、/、._-。');
    }

    const helperImageRaw = (process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() || 'alpine:3.20').toLowerCase();
    const helperNormalized = rewritePrivateRegistryImageRef(helperImageRaw, {
      pullHost: workspaceRegistry.pullHost,
    }).toLowerCase();
    const candidateShort = `${repoPath}:${rawTag}`.toLowerCase();
    const candidateFull = configuredPullHost
      ? `${configuredPullHost}/${workspaceRegistry.project && !repoPath.startsWith(`${workspaceRegistry.project}/`) ? `${workspaceRegistry.project}/` : ''}${repoPath}:${rawTag}`.toLowerCase()
      : candidateShort;
    if (
      candidateShort === 'alpine:3.20' ||
      candidateShort === helperImageRaw ||
      candidateFull === helperNormalized
    ) {
      throw new ForbiddenException('禁止覆盖平台维护辅助镜像标签。');
    }

    if (!isAdmin) {
      const userNamespace = sanitizeUserSnapshotNamespace(request.adminUser.id);
      const projectPrefixedNamespace = workspaceRegistry.project
        ? `${workspaceRegistry.project}/${userNamespace}`
        : null;
      const inOwnNamespace =
        repoPath.startsWith(`${userNamespace}/`) ||
        (projectPrefixedNamespace !== null && repoPath.startsWith(`${projectPrefixedNamespace}/`));
      if (!inOwnNamespace) {
        throw new ForbiddenException(`非平台管理员仅可将快照保存到个人命名空间（${userNamespace}/...）。`);
      }
    }

    if (typeof this.prisma?.openStackContainerImage?.findFirst === 'function') {
      const repoCandidates = [
        repoPath,
        ...(workspaceRegistry.project && !repoPath.startsWith(`${workspaceRegistry.project}/`)
          ? [`${workspaceRegistry.project}/${repoPath}`]
          : []),
      ];
      const existing = await this.prisma.openStackContainerImage.findFirst({
        where: {
          cloudWorkspaceId: scope.cloudWorkspaceId,
          repository: { in: repoCandidates },
          tag: rawTag,
        },
        select: { id: true, ownerUserId: true, visibility: true },
      });
      if (existing && !isAdmin && (existing.visibility === 'platform' || existing.ownerUserId !== request.adminUser.id)) {
        throw new ForbiddenException('无权覆写平台共享或其他用户的容器镜像标签。');
      }
    }

    await this.ensureDeploymentHydrated(scope.cloudWorkspaceId, lease.instanceId);
    const snapshot = await this.poolService.snapshotContainerNode(
      { instanceId: lease.instanceId },
      {
        targetRepo: repoPath,
        targetTag: rawTag,
        comment: body.comment,
        author: request.adminUser.username,
        push: body.push,
        registryAuth: workspaceRegistry.registryAuth,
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
    this.assertLeaseOperational(lease);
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

  private resolveHttpProxyExternalAccess(
    lease: {
      leaseKind?: string;
      externalAccess?: Record<string, unknown>;
      deploymentDetails?: Record<string, unknown>;
    },
    requestedNodeKey?: string,
  ): { mode?: string; upstreamUrl?: string; nodeKey?: string } | undefined {
    const details = lease.deploymentDetails ?? {};
    const trimmed = requestedNodeKey?.trim();
    const top = lease.externalAccess as { mode?: string; upstreamUrl?: string; nodeKey?: string } | undefined;
    if (trimmed) {
      const nodeMap =
        details.nodeExternalAccess &&
        typeof details.nodeExternalAccess === 'object' &&
        !Array.isArray(details.nodeExternalAccess)
          ? (details.nodeExternalAccess as Record<string, { mode?: string; upstreamUrl?: string; nodeKey?: string }>)
          : undefined;
      if (nodeMap?.[trimmed]?.mode === 'http_proxy' && nodeMap[trimmed]?.upstreamUrl) {
        return { ...nodeMap[trimmed], nodeKey: trimmed };
      }
      const deployments = Array.isArray(details.deployments)
        ? (details.deployments as Array<{
            nodeKey?: string;
            externalAccess?: { mode?: string; upstreamUrl?: string; nodeKey?: string };
          }>)
        : [];
      const matched = deployments.find((d) => d?.nodeKey === trimmed)?.externalAccess;
      if (matched?.mode === 'http_proxy' && matched.upstreamUrl) {
        return { ...matched, nodeKey: trimmed };
      }
      // Fail-closed when a specific nodeKey was requested and did not match nodeExternalAccess/deployments:
      // only fall back to top-level externalAccess if it explicitly belongs to the requested nodeKey
      // (or on non-hybrid single leases whose details.nodeKey matches).
      const topNodeKey = typeof top?.nodeKey === 'string' && top.nodeKey.trim() ? top.nodeKey.trim() : undefined;
      const detailsNodeKey =
        typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
      const deploymentKeys = new Set(
        deployments
          .map((d) => (typeof d?.nodeKey === 'string' ? d.nodeKey.trim() : ''))
          .filter(Boolean),
      );
      const hasNodeExternalMap = Boolean(nodeMap && Object.keys(nodeMap).length > 0);
      const isSoleUnambiguousNode =
        !topNodeKey &&
        !hasNodeExternalMap &&
        ((lease.leaseKind !== 'range_hybrid' && detailsNodeKey === trimmed) ||
          (deploymentKeys.size === 1 && deploymentKeys.has(trimmed)));
      if (
        top?.mode === 'http_proxy' &&
        top.upstreamUrl &&
        (topNodeKey === trimmed || isSoleUnambiguousNode)
      ) {
        return { ...top, nodeKey: trimmed };
      }
      return undefined;
    }
    return top;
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
    @Query('nodeKey') queryNodeKey?: string,
    @Query('nodeId') queryNodeId?: string,
    @Body() body?: { nodeKey?: string; nodeId?: string },
  ) {
    const requestedNodeKey = (body?.nodeKey ?? body?.nodeId ?? queryNodeKey ?? queryNodeId)?.trim() || undefined;
    const { scope, lease } = await this.requireOwnedOrAdminLease(request, instanceId, requestedNodeKey);
    const external = this.resolveHttpProxyExternalAccess(lease, requestedNodeKey);
    if (external?.mode !== 'http_proxy' || !external.upstreamUrl) {
      throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');
    }
    const resolvedNodeKey = requestedNodeKey ?? external.nodeKey;
    const authSvc = this.proxyAuth ?? new ContainerProxyAuthService();
    const issued = authSvc.issueProxyCookieToken({
      userId: request.adminUser.id,
      workspaceId: scope.cloudWorkspaceId,
      instanceId: lease.instanceId,
      ...(resolvedNodeKey ? { nodeKey: resolvedNodeKey } : {}),
    });
    const proxyPath = `/container-proxy/${encodeURIComponent(lease.instanceId)}`;
    const primaryProto = (forwardedProto ?? 'https').split(',')[0]?.trim().toLowerCase() ?? 'https';
    const isHttps = primaryProto !== 'http';
    const cookieParts = [
      `${CONTAINER_PROXY_COOKIE_NAME}=${issued.token}`,
      'HttpOnly',
      'SameSite=Lax',
      `Path=${proxyPath}`,
      `Max-Age=${issued.ttlSeconds}`,
      ...(isHttps ? ['Secure'] : []),
    ];
    const cookieValue = cookieParts.join('; ');
    const existingCookie =
      typeof response.getHeader === 'function' ? response.getHeader('Set-Cookie') : undefined;
    if (Array.isArray(existingCookie)) {
      response.setHeader('Set-Cookie', [...existingCookie, cookieValue]);
    } else if (typeof existingCookie === 'string' && existingCookie) {
      response.setHeader('Set-Cookie', [existingCookie, cookieValue]);
    } else {
      response.setHeader('Set-Cookie', cookieValue);
    }
    return {
      ok: true,
      instanceId: lease.instanceId,
      ...(resolvedNodeKey ? { nodeKey: resolvedNodeKey } : {}),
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
    @Query('nodeKey') queryNodeKey?: string,
  ) {
    const match = forwardedUri?.match(/^\/container-proxy\/([A-Za-z0-9_.-]+)(?:\/|$)/);
    const instanceId = (queryInstanceId?.trim() || match?.[1] || '').trim();
    if (!instanceId) {
      throw new BadRequestException('Missing container instanceId for proxy authentication.');
    }
    const { lease } = await this.requireOwnedOrAdminLease(request, instanceId, queryNodeKey);
    const external = this.resolveHttpProxyExternalAccess(lease, queryNodeKey);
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
    const allLeases =
      typeof this.persistence.listLeases === 'function'
        ? await this.persistence.listLeases(scope.cloudWorkspaceId, {
            ...(isAdmin ? {} : { ownerUserId: request.adminUser.id }),
            includeReleased: false,
          })
        : [];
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
    if (!isAdmin && typeof this.prisma?.rangeInstance?.findUnique === 'function') {
      const linkedInstance = await this.prisma.rangeInstance
        .findUnique({
          where: { id: lease.instanceId },
          select: { teachingAttemptId: true, teachingPaperItemId: true },
        })
        .catch(() => null);
      if (linkedInstance) {
        assertPrivateInstanceUse(linkedInstance, '从通用容器入口操作');
      }
    }
    return { scope, lease };
  }
}

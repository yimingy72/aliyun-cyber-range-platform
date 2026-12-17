import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Response } from 'express';
import type { Prisma, RangeInstanceMode } from '@aliyun-cyber-range/database/generated/client';
import { workspaceInstanceOperationScope } from '../admin/instance-list-owner';
import { RangeInstanceNodeActionsService } from '../admin/range-instance-node-actions.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { VncProxyAuthService } from '../container-runtime/vnc-proxy-auth.service';
import { PrismaService } from '../database/prisma.service';
import { TeachingMaintenanceAccess } from './teaching-maintenance-access';
import { deployedTeachingNodes } from './teaching-topology-draft';

type Area = 'teaching' | 'workspace';
const permissions = {
  credentials: { teaching: 'teaching.instance.read_credentials', workspace: 'range.credentials.class_read_all' },
  vnc: { teaching: 'teaching.instance.open_vnc', workspace: 'range.credentials.class_vnc_all' },
} as const;

function fields(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

@Injectable()
export class ClassHostAccessService {
  constructor(
    private readonly db: PrismaService,
    private readonly maintenance: TeachingMaintenanceAccess,
    private readonly nodes: RangeInstanceNodeActionsService,
    @Optional() private readonly vncProxyAuth?: VncProxyAuthService,
  ) {}

  private authorize(request: AuthenticatedPlatformRequest, area: Area, mode: RangeInstanceMode, id: string, action: string) {
    if (action !== 'credentials' && action !== 'vnc') throw new NotFoundException('没有此靶机操作。');
    if (request.authContext.source !== 'web' || request.authContext.delegatedScopes) throw new ForbiddenException('请从平台实例管理页面访问。');
    const rights = permissions[action];
    const workspace = area === 'workspace' ? workspaceInstanceOperationScope(request.adminUser, [rights.workspace]) : null;
    if (area === 'workspace' && !workspace) throw new ForbiddenException('当前账号没有此空间的靶机访问权限。');
    return async (tx: Prisma.TransactionClient, lock: boolean) => {
      const { row, scope, source, eligible } = await this.maintenance.resolve(tx, request.adminUser.id,
        request.headers['x-cloud-workspace-id'], id, mode, workspace ? { workspace, permission: rights.workspace } : rights.teaching, undefined, lock);
      const resources = fields(row.resourceSummary);
      if (row.status !== 'running' || !['ecs-native', 'opentofu'].includes(String(resources.mode)) || source.cloudWorkspaceId !== scope.workspaceId)
        throw new ConflictException('当前环境没有可访问的已开通靶机。');
      const hosts = fields(resources.hostIds);
      const singleKey = fields(row.singleInstanceConfig).hostKey;
      const candidates = 'nodes' in source ? deployedTeachingNodes(source.nodes, row.runtimeTopologyGraph, resources)
        : typeof singleKey === 'string' ? [{ key: singleKey, name: row.name }] : [];
      const available = candidates.filter(node => Object.hasOwn(hosts, node.key) && typeof hosts[node.key] === 'string' && hosts[node.key]);
      const cloud = await tx.cloudAccountContext.findFirst({ where: { id: source.cloudAccountContextId, cloudWorkspaceId: scope.workspaceId,
        provider: source.provider, accountUid: source.cloudAccountUid, regionId: source.regionId, status: 'ready',
        cloudWorkspace: { provider: source.provider, accountUid: source.cloudAccountUid, archivedAt: null, isReadOnly: false } }, select: { updatedAt: true } });
      if (!cloud) throw new ConflictException('原靶机的云账号或区域不可用。');
      return { available, hosts, scope, source, taskId: eligible.taskId, version: row.updatedAt.toISOString(), accountVersion: cloud.updatedAt.getTime() };
    };
  }

  directory(request: AuthenticatedPlatformRequest, id: string, action: string) {
    const authorize = this.authorize(request, 'workspace', 'range', id, action);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const target = await authorize(tx, false);
      return { nodes: target.available.map(node => ({ id: node.key, label: node.name })) };
    }));
  }

  async access(
    request: AuthenticatedPlatformRequest,
    area: Area,
    mode: RangeInstanceMode,
    id: string,
    action: string,
    nodeId?: string,
    forwardedProto?: string,
    response?: Response,
  ) {
    if (mode === 'range' && (typeof nodeId !== 'string' || !nodeId) || mode === 'single' && nodeId !== undefined)
      throw new BadRequestException('请指定该编排中的一台靶机，单实例无需选择节点。');
    const authorize = this.authorize(request, area, mode, id, action);
    const target = async (tx: Prisma.TransactionClient, lock: boolean) => {
      const { available, hosts, scope, source, taskId, version, accountVersion } = await authorize(tx, lock);
      const key = mode === 'single' ? available[0]?.key : available.find(node => node.key === nodeId)?.key;
      const hostId = key && hosts[key];
      if (!key || typeof hostId !== 'string' || Object.values(hosts).filter(host => host === hostId).length !== 1)
        throw new NotFoundException('未找到本轮可访问的靶机。');
      const audit = (event: string) => recordPlatformAudit(tx, request, event, id, { area, mode, nodeId: key, classId: scope.classId,
        taskId, attemptId: scope.attemptId, learnerId: scope.learnerId, workspaceId: scope.workspaceId }, 'teaching_instance');
      return { key, hostId, version, scope, source, accountVersion, audit };
    };
    if (action === 'credentials') return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const current = await target(tx, true);
      const [row] = await tx.$queryRaw<{ login: Prisma.JsonValue }[]>`SELECT "runtimeCredentials" -> ${current.key}::text AS login
        FROM "RangeInstance" WHERE id = ${id} AND "cloudWorkspaceId" = ${current.scope.workspaceId}`;
      const { username, password } = fields(row?.login);
      if (typeof username !== 'string' || !username || typeof password !== 'string' || !password)
        throw new ConflictException('这台靶机暂无可查看的登录密码。');
      await current.audit('teaching_instance_host_credentials_read');
      return { username, password };
    }));
    const current = await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const current = await target(tx, false);
      await current.audit('teaching_instance_host_vnc_request');
      return { key: current.key, hostId: current.hostId, version: current.version, scope: current.scope,
        source: current.source, accountVersion: current.accountVersion };
    }));
    const { scope, source } = current;
    if (source.provider !== 'alibaba_cloud' && source.provider !== 'tencent_cloud' && source.provider !== 'openstack') throw new ConflictException('当前云厂商未提供 VNC。');
    const webTerminalUrl = await runInCloudWorkspace({ cloudWorkspaceId: scope.workspaceId, provider: source.provider,
      accountUid: source.cloudAccountUid, actorUserId: request.adminUser.id }, () => this.nodes.openVerifiedClassVnc({ instanceId: id,
      workspaceId: scope.workspaceId, ownerUserId: scope.learnerId, version: current.version, mode, nodeId: current.key, hostId: current.hostId }));
    const result = await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const latest = await target(tx, true);
      if (latest.hostId !== current.hostId || latest.version !== current.version || latest.accountVersion !== current.accountVersion
        || latest.source.cloudAccountContextId !== source.cloudAccountContextId || latest.scope.learnerId !== scope.learnerId
        || latest.scope.attemptId !== scope.attemptId || latest.scope.classId !== scope.classId || latest.scope.paperItemId !== scope.paperItemId)
        throw new ConflictException('靶机或本轮作答已变化，请重新打开实例详情。');
      await latest.audit('teaching_instance_host_vnc_open');
      return { webTerminalUrl };
    }));
    if (source.provider === 'openstack') {
      await this.vncProxyAuth?.issueCookieForOpenVnc(response, {
        userId: request.adminUser.id,
        workspaceId: scope.workspaceId,
        cloudAccountContextId: source.cloudAccountContextId,
        forwardedProto,
        vncUrl: webTerminalUrl,
      });
    }
    return result;
  }
}

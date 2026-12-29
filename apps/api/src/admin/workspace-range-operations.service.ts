import { deployedTeachingNodes } from '../teaching/teaching-topology-draft';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PlatformAccessService, workspaceOperatorGrants } from '../authorization/platform-access.service';
import { hasPermission } from '../authorization/platform-access';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PrismaService } from '../database/prisma.service';
import { OperationControlService, readOperationRequestMetadata } from '../operations/operation-control.service';
import { enqueueTeachingInstanceDestroy } from '../teaching/teaching-instance-destroy';
import { learnerRangeInstanceWhere, lockLearnerAttemptScope, resolveLearnerInstanceTarget } from '../teaching/learner-instance-scope';
import { rangeLaunchConfiguration } from '../teaching/learner-environment-state';
import { LearnerRangeNodePowerService, teachingRangeNodePowerTools, workspaceNodePowerTool, type WorkspaceNodeResolver } from '../teaching/learner-range-node-power.service';
import { instanceListSource } from './instance-list-source';
import { workspaceInstanceOperationScope } from './instance-list-owner';
import { powerHash } from './instance-power-types';
import { patrolResourceIdentities, readPatrolInventories } from './resource-patrol-inventory';
import type { ProvisionJobRecord, ProvisionJobStepLogRecord, RangeInstanceRecord } from './admin-record.types';

const readPermissions = ['range.orchestration.read', 'range.orchestration.read_all'] as const;
type Action = 'release' | 'node';
type ClassNodes = { nodes: { key: string; name: string }[]; deadline: Date };
type TargetWork<T> = (tx: Prisma.TransactionClient, row: RangeInstanceRecord, scope: CloudWorkspaceScope, classroom?: ClassNodes) => Promise<T>;

@Injectable()
export class WorkspaceRangeOperationsService {
  constructor(private readonly db: PrismaService, private readonly access: PlatformAccessService, private readonly operations: OperationControlService, private readonly nodes: LearnerRangeNodePowerService) {}

  private scope(request: AuthenticatedPlatformRequest, action: Action) {
    const scope = workspaceInstanceOperationScope(request.adminUser, [...readPermissions, action === 'release' ? 'range.orchestration.destroy' : 'range.orchestration.control']);
    if (!scope) throw new ForbiddenException('没有此空间的编排运维权限。');
    return scope;
  }

  private withTarget<T>(request: AuthenticatedPlatformRequest, id: string, lock: boolean, work: TargetWork<T>) {
    const scope = this.scope(request, 'release');
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(tx => this.inTransaction(tx, request, scope, id, 'release', lock, work)));
  }

  private async inTransaction<T>(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest, scope: CloudWorkspaceScope,
    id: string, action: Action, lock: boolean, work: TargetWork<T>) {
    const actor = request.adminUser;
      if (lock) await tx.$executeRaw`LOCK TABLE "UserRoleAssignment", "PlatformRole", "PlatformRolePermission", "PlatformUser", "WorkspaceMembership", "CloudWorkspace", "CloudAccountContext", "ClassTeacher", "ClassEnrollment", "TeachingClass", "IdentityProvisioning" IN SHARE MODE`;
      const grants = await workspaceOperatorGrants(this.access, tx, actor.id, scope);
      const bound = await tx.rangeInstance.findFirst({ where: { id, instanceMode: 'range', cloudWorkspaceId: scope.cloudWorkspaceId }, select: { teachingAttemptId: true, lastJobId: true } });
      if (!bound) throw new NotFoundException('未找到获权的编排实例。');
      if (lock) {
        if (bound.teachingAttemptId) await lockLearnerAttemptScope(tx, bound.teachingAttemptId);
        if (bound.lastJobId) await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${bound.lastJobId} AND "rangeInstanceId" = ${id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} AND "cloudWorkspaceId" = ${scope.cloudWorkspaceId} FOR UPDATE`;
      }
      return runInCloudWorkspace(scope, async () => {
        const row = await tx.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null;
        if (!row || row.instanceMode !== 'range' || !row.ownerUserId || row.cloudWorkspaceId !== scope.cloudWorkspaceId || row.cloudProvider !== scope.provider)
          throw new NotFoundException('未找到获权的编排实例。');
        const source = instanceListSource(row);
        const permission = action === 'release' ? source === 'private' ? 'range.orchestration.private_destroy_all' : 'range.orchestration.class_destroy_all'
          : source === 'private' ? 'range.orchestration.private_node_power_all' : 'range.orchestration.class_node_power_all';
        if (source === 'unknown' || !([...readPermissions, action === 'release' ? 'range.orchestration.destroy' : 'range.orchestration.control', permission] as const).every(key => hasPermission(grants, actor.id, key, { type: 'workspace', id: scope.cloudWorkspaceId })))
          throw new ForbiddenException('当前账号没有此类编排的操作权限。');
        let classroom: ClassNodes | undefined;
        if (source === 'class') {
          const target = { attemptId: row.teachingAttemptId!, paperItemId: row.teachingPaperItemId! };
          // Attempts are scoped through their task's class, not through a column on the attempt.
          const learnerId = row.ownerUserId;
          const eligibility = await runInSystemCloudWorkspaceScope(() =>
            resolveLearnerInstanceTarget(tx, learnerId, scope.cloudWorkspaceId, target));
          const where = learnerRangeInstanceWhere(eligibility, true), range = rangeLaunchConfiguration(eligibility), source = range?.source;
          const context = row.resourceSummary?.executionContext;
          if (!where || !source || !context || source.cloudAccountContextId !== context.cloudAccountContextId || source.cloudAccountUid !== context.cloudAccountUid
            || source.regionId !== context.regionId || source.zoneId !== context.zoneId || !await tx.rangeInstance.findFirst({ where: { id, ...where }, select: { id: true } })
            || !await tx.classEnrollment.findFirst({ where: { classId: eligibility.classId, userId: row.ownerUserId, removedAt: null }, select: { id: true } }))
            throw new ConflictException('编排与原班级、题面或作答的关联已变化。');
          classroom = { nodes: deployedTeachingNodes(source.nodes, row.runtimeTopologyGraph, row.resourceSummary), deadline: eligibility.deadline };
        }
        return work(tx, row, scope, classroom);
      });
  }

  private nodeTarget(request: AuthenticatedPlatformRequest, id: string) {
    const scope = this.scope(request, 'node');
    const resolveWorkspaceNode: WorkspaceNodeResolver = (tx, nodeId, lock) => this.inTransaction(tx, request, scope, id, 'node', lock, async (_tx, row, space, classroom) => {
      const config = row.resourceSummary?.executionContext, hosts = row.resourceSummary?.hostIds;
      const deadline = Math.min(row.expiresAt?.valueOf() ?? Infinity, classroom?.deadline.valueOf() ?? Infinity);
      if (!config || !hosts || row.resourceSummary?.mode !== 'opentofu' || !Number.isFinite(deadline) || deadline <= Date.now() || !space.accountUid
        || config.cloudAccountUid !== space.accountUid || row.status !== 'running') throw new ConflictException('原编排来源或运行期限不可用。');
      const account = await tx.cloudAccountContext.findFirst({ where: { id: config.cloudAccountContextId, cloudWorkspaceId: space.cloudWorkspaceId,
        provider: space.provider, accountUid: space.accountUid, regionId: config.regionId, status: 'ready' }, select: { updatedAt: true } });
      if (!account) throw new ConflictException('原编排的云账号或地域不可用。');
      const raw = row.runtimeTopologyGraph?.nodes;
      const privateNodes = Array.isArray(raw) ? raw.flatMap(node => node && node.kind === 'ecs' && typeof node.id === 'string' && hosts[node.id]
        ? [{ key: node.id as string, name: typeof node.label === 'string' && node.label || node.id as string }] : []) : [];
      const nodes = classroom?.nodes ?? privateNodes;
      if (nodeId && !nodes.some(node => node.key === nodeId)) throw new NotFoundException('未找到可操作的节点。');
      return { row, nodes, eligibility: { workspaceId: space.cloudWorkspaceId, deadline: new Date(deadline) },
        source: { cloudAccountContextId: config.cloudAccountContextId, cloudAccountUid: space.accountUid, provider: space.provider,
          versionFingerprint: powerHash([row.ownerUserId, row.sourceTemplateVersionId, config, nodes, hosts]) },
        accountVersion: account.updatedAt.toISOString(), hostId: nodeId ? hosts[nodeId] : undefined, cloudWorkspaceId: space.cloudWorkspaceId,
        actorUserId: request.adminUser.id, toolName: workspaceNodePowerTool };
    });
    return { id, resolveWorkspaceNode };
  }

  async inspectNodes(request: AuthenticatedPlatformRequest, id: string) {
    const view = await this.nodes.inspect(request, this.nodeTarget(request, id));
    return { version: view.version, nodes: view.nodes.map(({ ip: _ip, ...node }) => node) };
  }

  nodeReceipt(request: AuthenticatedPlatformRequest, id: string, nodeId: string, requestId: string) {
    return this.nodes.status(request, { ...this.nodeTarget(request, id), nodeId }, requestId);
  }

  async controlNode(request: AuthenticatedPlatformRequest, id: string, nodeId: string, body: { action?: unknown; expectedVersion?: unknown; requestId?: unknown }) {
    const target = { ...this.nodeTarget(request, id), nodeId };
    if (request.authContext.source !== 'mcp') return this.nodes.send(request, target, body);
    const action = body?.action;
    if (!body || Object.keys(body).length !== 1 || action !== 'start' && action !== 'stop' && action !== 'reboot') throw new BadRequestException('请选择一个节点电源动作。');
    await runInSystemCloudWorkspaceScope(() => this.db.$transaction(tx => target.resolveWorkspaceNode(tx, nodeId, false)));
    return this.operations.executeConfirmed<Record<string, unknown>>({ context: request.authContext, metadata: readOperationRequestMetadata(request),
      toolName: 'range_instance_delegated_node_power', targetType: 'range_instance', targetId: id, arguments: { rangeInstanceId: id, nodeId, action },
      resolveConfirmation: async () => {
        const view = await this.nodes.inspect(request, target), node = view.nodes.find(item => item.id === nodeId);
        if (!node || !(action === 'start' ? node.canStart : action === 'stop' ? node.canStop : node.canReboot)) throw new ConflictException('节点状态不允许当前操作。');
        return { targetId: id, targetSnapshot: { expectedVersion: view.version, requestId: randomUUID() }, summary: { rangeInstanceId: id, nodeId, name: node.name, action } };
      },
      execute: saved => this.nodes.send(request, target, { action, requestId: saved?.requestId, expectedVersion: saved?.expectedVersion }),
      receiptSettlement: received => received.status === 'needs_review' ? { status: 'accepted', errorCode: 'NODE_RECEIPT_UNCONFIRMED' }
        : received.status === 'rejected' ? { status: 'failed', errorCode: 'NODE_NOT_SENT' } : { status: 'succeeded' },
    });
  }

  private async evidence(tx: Prisma.TransactionClient, row: RangeInstanceRecord, scope: CloudWorkspaceScope) {
    const context = row.resourceSummary?.executionContext, source = instanceListSource(row);
    if (!context || !scope.accountUid || row.resourceSummary?.mode !== 'opentofu' || context.cloudAccountUid !== scope.accountUid ||
      !['running', 'destroy_failed'].includes(row.status) || row.powerControl?.phase) throw new ConflictException('当前编排状态或冻结来源不支持委派回收。');
    const account = await tx.cloudAccountContext.findFirst({ where: { id: context.cloudAccountContextId, cloudWorkspaceId: scope.cloudWorkspaceId,
      provider: scope.provider, accountUid: scope.accountUid, regionId: context.regionId, status: 'ready' }, select: { id: true } });
    const jobs = await tx.provisionJob.findMany({ where: { rangeInstanceId: row.id }, orderBy: { createdAt: 'desc' } }) as unknown as ProvisionJobRecord[];
    if (!account || jobs.some(job => job.status === 'pending' || job.status === 'running') || await tx.idempotentOperation.count({ where: {
      cloudWorkspaceId: scope.cloudWorkspaceId, status: 'accepted', toolName: { in: teachingRangeNodePowerTools }, result: { path: ['instanceId'], equals: row.id },
    } })) throw new ConflictException('原账号不可用或编排还有进行中的作业。');
    const inventories = await readPatrolInventories({
      listProvisionJobStepLogs: (jobId) => tx.provisionJobStepLog.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
    }, [row], jobs, { provider: scope.provider, accountUid: scope.accountUid, cloudWorkspaceId: scope.cloudWorkspaceId });
    const proof = inventories.find(entry => entry.context.cloudAccountContextId === account.id && entry.context.regionId === context.regionId && entry.context.zoneId === context.zoneId);
    const resources = patrolResourceIdentities(row.resourceSummary).map(item => `${item.type}:${item.id}`).sort();
    const hostCount = resources.filter(key => key.startsWith('ecs:')).length;
    if (!hostCount || !proof || resources.some(key => !proof.proven.has(key))) throw new ConflictException('已登记资源与原创建回执无法逐项对应。');
    return { targetId: row.id, targetSnapshot: { digest: powerHash([row.id, row.ownerUserId, row.updatedAt, row.lastJobId, context, source, resources]) },
      summary: { rangeInstanceId: row.id, name: row.name, source, hostCount, resourceCount: resources.length } };
  }

  async release(request: AuthenticatedPlatformRequest, id: string) {
    // The same live scope check protects the first challenge and every receipt replay.
    await this.withTarget(request, id, false, async () => undefined);
    return this.operations.executeConfirmed({ context: request.authContext, metadata: readOperationRequestMetadata(request),
      toolName: 'range_instance_delegated_release', targetType: 'range_instance', targetId: id, arguments: { rangeInstanceId: id },
      resolveConfirmation: () => this.withTarget(request, id, false, (tx, row, scope) => this.evidence(tx, row, scope)),
      execute: snapshot => this.withTarget(request, id, true, async (tx, row, scope) => {
        const current = await this.evidence(tx, row, scope);
        if (current.targetSnapshot.digest !== snapshot?.digest) throw new ConflictException('编排或原始来源已变化，请重新核对。');
        const job = await enqueueTeachingInstanceDestroy(tx, { id, cloudWorkspaceId: scope.cloudWorkspaceId, singleInstanceBatchId: null }, request.adminUser.id);
        await recordPlatformAudit(tx, request, 'range_instance_delegated_release', id, { jobId: job.id, ownerUserId: row.ownerUserId }, 'range_instance');
        return { rangeInstanceId: id, jobId: job.id, status: 'pending_destroy' };
      }),
    });
  }
}

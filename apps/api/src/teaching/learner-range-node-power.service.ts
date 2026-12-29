import { deployedTeachingNodes } from './teaching-topology-draft';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { randomUUID } from 'node:crypto';
import type { RangeInstanceRecord } from '../admin/admin-record.types';
import { powerHash } from '../admin/instance-power-types';
import type { OpenStackTargetAccessMode } from '../admin/openstack-types';
import { PlatformPortMappingService, type PlatformAccessEntry } from '../admin/platform-port-mapping.service';
import { RangeInstanceNodeActionsService, type TeachingNodePowerAction } from '../admin/range-instance-node-actions.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PrismaService } from '../database/prisma.service';
import { rangeLaunchConfiguration } from './learner-environment-state';
import { learnerRangeInstanceWhere, lockLearnerAttemptScope, resolveLearnerInstanceTarget, type LearnerInstanceTarget } from './learner-instance-scope';
import { TeachingClassService } from './teaching-class.service';

const toolName = 'learning_range_node_power';
const teachingTool = 'teaching_range_node_power';
export const workspaceNodePowerTool = 'workspace_range_node_dispatch';
export const teachingRangeNodePowerTools = [toolName, teachingTool, workspaceNodePowerTool];
const busyJobs = ['pending', 'running'] as const;
const opSelect = { id: true, argumentsHash: true, status: true, result: true } satisfies Prisma.IdempotentOperationSelect;
type Operation = Prisma.IdempotentOperationGetPayload<{ select: typeof opSelect }>;
export type WorkspaceNodeResolver = (tx: Prisma.TransactionClient, nodeId: string | undefined, lock: boolean) => Promise<{
  eligibility: { workspaceId: string; deadline: Date }; row: RangeInstanceRecord;
  source: { cloudAccountContextId: string; cloudAccountUid: string; provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack'; versionFingerprint: string };
  nodes: { key: string; name: string }[]; accountVersion: string; hostId?: string; cloudWorkspaceId: string; actorUserId: string; toolName: string;
}>;
type InstanceTarget = (LearnerInstanceTarget | { teaching: true } | { resolveWorkspaceNode: WorkspaceNodeResolver }) & { id: string };
type Target = InstanceTarget & { nodeId: string };
type Status = 'accepted' | 'needs_review' | 'rejected';

function requestKey(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new BadRequestException('操作请求编号无效。');
  return value.toLowerCase();
}

function isPowerAction(value: unknown): value is TeachingNodePowerAction {
  return value === 'start' || value === 'stop' || value === 'reboot';
}

function result(operation: Operation, target: Target, requestId: string) {
  const persisted = operation.result;
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted) || persisted.instanceId !== target.id
    || persisted.nodeId !== target.nodeId || !isPowerAction(persisted.action)) throw new NotFoundException('未找到原节点请求。');
  const status: Status = operation.status === 'succeeded' ? 'accepted' : operation.status === 'failed' ? 'rejected' : 'needs_review';
  return { requestId, action: persisted.action, status, ...('teaching' in target && typeof persisted.nextVersion === 'string' ? { nextVersion: persisted.nextVersion } : {}) };
}

function matchesRangeNodePortMapping(entry: PlatformAccessEntry, nodeKey: string): boolean {
  const key = entry.nodeKey?.trim() || '';
  if (!key) return false;
  return key === nodeKey || key.startsWith(`dnat-${nodeKey}-`) || key.endsWith(`-${nodeKey}`);
}

@Injectable()
export class LearnerRangeNodePowerService {
  constructor(
    private readonly db: PrismaService,
    private readonly actions: RangeInstanceNodeActionsService,
    private readonly classes: TeachingClassService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
  ) {}

  async send(request: AuthenticatedPlatformRequest, target: Target, body: { action?: unknown; expectedVersion?: unknown; requestId?: unknown }) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['action', 'expectedVersion', 'requestId'].includes(key)))
      throw new BadRequestException('节点操作请求参数无效。');
    const { action, expectedVersion } = body;
    if (!isPowerAction(action) || typeof expectedVersion !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expectedVersion))
      throw new BadRequestException('节点操作请求参数无效。');
    const requestId = requestKey(body.requestId);
    const argumentsHash = powerHash([target.id, target.nodeId, action, expectedVersion]);
    const intake = await this.transaction(async tx => {
      const current = await this.target(tx, request, target, true);
      const key = this.operationKey(current, requestId);
      const previous = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: key }, select: opSelect });
      if (previous) {
        if (previous.argumentsHash !== argumentsHash) throw new ConflictException('请求已用于另一节点操作。');
        return { previous } as const;
      }
      await this.requireAvailable(tx, current, target, expectedVersion);
      const pending = await tx.idempotentOperation.count({ where: { cloudWorkspaceId: key.cloudWorkspaceId, toolName: { in: teachingRangeNodePowerTools },
        status: 'accepted', AND: [{ result: { path: ['instanceId'], equals: target.id } }, { result: { path: ['nodeId'], equals: target.nodeId } }] } });
      if (pending) throw new ConflictException('原节点操作仍待核验。');
      const operation = await tx.idempotentOperation.create({ data: { ...key, operationId: randomUUID(), argumentsHash,
        result: { instanceId: target.id, nodeId: target.nodeId, action } }, select: opSelect });
      await recordPlatformAudit(tx, request, key.toolName, target.id, { action, nodeId: target.nodeId, requestId }, 'resolveWorkspaceNode' in target ? 'range_instance' : 'teaching_instance');
      return { current, operation } as const;
    });
    if (intake.previous) return result(intake.previous, target, requestId);
    const { current, operation } = intake;
    let flight: Promise<Status> | undefined;
    try {
      const send = await runInCloudWorkspace({ cloudWorkspaceId: current.eligibility.workspaceId, cloudAccountContextId: current.source.cloudAccountContextId,
        provider: current.source.provider, accountUid: current.source.cloudAccountUid, actorUserId: request.adminUser.id },
      () => this.actions.prepareTeachingRangeNodePower(current.row as unknown as RangeInstanceRecord, target.nodeId, action, 'resolveWorkspaceNode' in target));
      await this.transaction(async tx => {
        const latest = await this.target(tx, request, target, true);
        await this.requireAvailable(tx, latest, target, expectedVersion);
        if (latest.hostId !== current.hostId || latest.accountVersion !== current.accountVersion
          || latest.source.versionFingerprint !== current.source.versionFingerprint || Date.now() >= current.eligibility.deadline.valueOf())
          throw new ConflictException('原节点或作答期限已变化。');
        flight = send().then(() => 'accepted', () => 'needs_review');
      });
    } catch { /* A started request must retain its original receipt even if the local lock was lost. */ }
    const status: Status = flight ? await flight : 'rejected';
    return this.transaction(async tx => {
      let nextVersion: string | undefined;
      if (status === 'accepted') {
        const updatedAt = new Date(Math.max(Date.now(), current.row.updatedAt.valueOf() + 1));
        const changed = await tx.rangeInstance.updateMany({ where: { id: target.id, cloudWorkspaceId: current.eligibility.workspaceId,
          updatedAt: current.row.updatedAt, status: 'running' }, data: { updatedAt } });
        if (changed.count === 1 && 'teaching' in target) nextVersion = updatedAt.toISOString();
      }
      const saved = await tx.idempotentOperation.update({ where: { id: operation.id }, data: {
        status: status === 'accepted' ? 'succeeded' : status === 'rejected' ? 'failed' : 'accepted',
        ...(nextVersion ? { result: { instanceId: target.id, nodeId: target.nodeId, action, nextVersion } } : {}),
        errorCode: status === 'needs_review' ? 'TEACHING_NODE_RESULT_UNCONFIRMED' : status === 'rejected' ? 'TEACHING_NODE_NOT_SENT' : null }, select: opSelect });
      return result(saved, target, requestId);
    });
  }

  status(request: AuthenticatedPlatformRequest, target: Target, rawRequestId: unknown) {
    const requestId = requestKey(rawRequestId);
    return this.transaction(async tx => {
      const cloudWorkspaceId = 'teaching' in target
        ? (await this.teacherRange(tx, request, target.id, false)).cloudWorkspaceId
        : (await this.target(tx, request, target, false)).eligibility.workspaceId;
      const key = this.operationKey({ cloudWorkspaceId, actorUserId: request.adminUser.id, toolName: 'resolveWorkspaceNode' in target ? workspaceNodePowerTool : 'teaching' in target ? teachingTool : toolName }, requestId);
      const operation = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: key }, select: opSelect });
      if (!operation) throw new NotFoundException('未找到原节点请求。');
      return result(operation, target, requestId);
    });
  }

  inspectTeaching(request: AuthenticatedPlatformRequest, id: string) {
    return this.inspect(request, { id, teaching: true });
  }

  async inspect(request: AuthenticatedPlatformRequest, target: InstanceTarget) {
    const id = target.id;
    const current = await this.transaction(tx => this.target(tx, request, target, false));
    if (!current.accountVersion || current.row.status !== 'running') throw new ConflictException('编排实例尚不可核对节点。');
    const keys = current.nodes.map(node => node.key);
    const { facts } = await runInCloudWorkspace({ cloudWorkspaceId: current.eligibility.workspaceId,
      provider: current.source.provider, accountUid: current.source.cloudAccountUid, cloudAccountContextId: current.source.cloudAccountContextId,
      actorUserId: request.adminUser.id }, () => this.actions.readTeachingRangeNodes(current.row as unknown as RangeInstanceRecord, keys, 'resolveWorkspaceNode' in target));
    return this.transaction(async tx => {
      const latest = await this.target(tx, request, target, false);
      const version = latest.row.updatedAt.toISOString();
      if (latest.row.updatedAt.valueOf() !== current.row.updatedAt.valueOf() || latest.accountVersion !== current.accountVersion
        || latest.source.versionFingerprint !== current.source.versionFingerprint) throw new ConflictException('编排实例已变化，请重新读取。');
      const [busy, pending, openStackPortState] = await Promise.all([
        tx.provisionJob.count({ where: { rangeInstanceId: id, cloudWorkspaceId: latest.eligibility.workspaceId, status: { in: [...busyJobs] } } }),
        tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: latest.eligibility.workspaceId, status: 'accepted',
          toolName: { in: teachingRangeNodePowerTools }, result: { path: ['instanceId'], equals: id } },
          select: { result: true, actorUserId: true, idempotencyKey: true } }),
        latest.source.provider === 'openstack' && this.portMappings
          ? Promise.all([
              this.portMappings.resolveWorkspaceAccessConfig(latest.eligibility.workspaceId),
              this.portMappings.listActiveMappingsForResources(latest.eligibility.workspaceId, ['range_dnat', 'range_vm'], [id]),
            ])
              .then(([cfg, grouped]) => ({
                targetAccessMode: cfg.targetAccessMode as OpenStackTargetAccessMode,
                entries: grouped.get(id) ?? [],
              }))
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const byNode = new Map(pending.flatMap(operation => {
        const info = operation.result;
        return info && typeof info === 'object' && !Array.isArray(info) && typeof info.nodeId === 'string' && isPowerAction(info.action)
          ? [[info.nodeId, { actorUserId: operation.actorUserId, requestId: operation.idempotencyKey, action: info.action }] as const] : [];
      }));
      const hideRawFip = openStackPortState?.targetAccessMode === 'platform_port_mapping';
      return {
        version,
        ...(openStackPortState
          ? {
              targetAccessMode: openStackPortState.targetAccessMode,
              platformPortMappings: openStackPortState.entries,
            }
          : {}),
        nodes: latest.nodes.map(node => {
          const fact = facts.get(node.key), original = byNode.get(node.key);
          const canOperate = !busy && !original;
          const nodeMappings = openStackPortState
            ? openStackPortState.entries.filter(entry => matchesRangeNodePortMapping(entry, node.key))
            : undefined;
          return {
            id: node.key,
            name: node.name,
            state: fact?.state ?? 'unknown',
            ip: hideRawFip ? null : (fact?.ip ?? null),
            ...(openStackPortState
              ? {
                  targetAccessMode: openStackPortState.targetAccessMode,
                  platformPortMappings: nodeMappings ?? [],
                }
              : {}),
            canStart: canOperate && fact?.state === 'stopped',
            canStop: canOperate && fact?.state === 'running',
            canReboot: canOperate && fact?.state === 'running',
            operation: original?.actorUserId === request.adminUser.id ? { action: original.action, requestId: original.requestId, status: 'needs_review' } : null,
          };
        }),
      };
    });
  }

  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(work));
  }

  private operationKey({ cloudWorkspaceId, actorUserId, toolName }: { cloudWorkspaceId: string; actorUserId: string; toolName: string }, requestId: string) {
    return { cloudWorkspaceId, actorUserId, toolName, idempotencyKey: requestId };
  }

  private async teacherRange(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest, id: string, write: boolean) {
    const permissions = ['module.teaching.access', 'teaching.instance.read', 'teaching.instance.node_power'] as const;
    const classes = await this.classes.authorizedClassScope(request.adminUser, request.headers['x-cloud-workspace-id'], permissions, write, tx, 'all');
    const row = await tx.rangeInstance.findFirst({ where: { id, instanceMode: 'range', teachingPaperItemId: { not: null },
      teachingAttempt: { participant: { task: { class: classes.where } } } },
      select: { ownerUserId: true, cloudWorkspaceId: true, teachingAttemptId: true, teachingPaperItemId: true,
        teachingAttempt: { select: { participant: { select: { task: { select: { class: { select: { cloudWorkspaceId: true } } } } } } } } } });
    if (!row?.ownerUserId || !row.teachingAttemptId || !row.teachingPaperItemId
      || row.teachingAttempt?.participant.task.class.cloudWorkspaceId !== row.cloudWorkspaceId)
      throw new NotFoundException('未找到可操作的班级编排实例。');
    return { ownerUserId: row.ownerUserId, cloudWorkspaceId: row.cloudWorkspaceId,
      attemptId: row.teachingAttemptId, paperItemId: row.teachingPaperItemId };
  }

  private async target(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest, target: InstanceTarget & { nodeId?: string }, lock: boolean) {
    if ('resolveWorkspaceNode' in target) return target.resolveWorkspaceNode(tx, target.nodeId, lock);
    const teaching = 'teaching' in target;
    let ref = teaching ? await this.teacherRange(tx, request, target.id, true)
      : { attemptId: target.attemptId, paperItemId: target.paperItemId, ownerUserId: request.adminUser.id };
    if (lock) {
      await lockLearnerAttemptScope(tx, ref.attemptId);
      if (teaching) {
        const latest = await this.teacherRange(tx, request, target.id, true);
        if (latest.attemptId !== ref.attemptId || latest.paperItemId !== ref.paperItemId || latest.ownerUserId !== ref.ownerUserId)
          throw new ConflictException('班级实例归属已变化。');
        ref = latest;
      }
    }
    const { attemptId, paperItemId, ownerUserId } = ref;
    const eligibility = await resolveLearnerInstanceTarget(tx, ownerUserId, request.headers['x-cloud-workspace-id'], { attemptId, paperItemId });
    if (teaching && !await tx.classEnrollment.findFirst({ where: { userId: ownerUserId, classId: eligibility.classId, removedAt: null }, select: { id: true } }))
      throw new NotFoundException('学员的当前班级已变化。');
    const range = rangeLaunchConfiguration(eligibility);
    const where = learnerRangeInstanceWhere(eligibility, true);
    if (!where || !range) throw new NotFoundException('未找到可操作的节点。');
    if (lock) await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${target.id} AND "cloudWorkspaceId" = ${eligibility.workspaceId} FOR UPDATE`;
    const row = await tx.rangeInstance.findFirst({ where: { ...where, id: target.id } });
    if (!row) throw new NotFoundException('未找到可操作的节点。');
    const nodes = teaching ? deployedTeachingNodes(range.source.nodes, row.runtimeTopologyGraph, row.resourceSummary) : range.nodes;
    if (target.nodeId && !nodes.some(node => node.key === target.nodeId)) throw new NotFoundException('未找到可操作的节点。');
    const config = (row as unknown as RangeInstanceRecord).resourceSummary;
    const account = config?.executionContext;
    const { source } = range;
    const context = account && account.cloudAccountContextId === source.cloudAccountContextId && account.cloudAccountUid === source.cloudAccountUid
      && account.regionId === source.regionId && account.zoneId === source.zoneId && row.cloudProvider === source.provider
      ? await tx.cloudAccountContext.findFirst({ where: { id: account.cloudAccountContextId, cloudWorkspaceId: eligibility.workspaceId,
        status: 'ready', provider: source.provider, accountUid: source.cloudAccountUid, regionId: source.regionId, zoneId: source.zoneId }, select: { updatedAt: true } }) : null;
    return { eligibility, row, source, nodes, accountVersion: context?.updatedAt.toISOString(),
      hostId: target.nodeId ? config?.hostIds?.[target.nodeId] : undefined, cloudWorkspaceId: eligibility.workspaceId,
      actorUserId: request.adminUser.id, toolName: teaching ? teachingTool : toolName };
  }

  private async requireAvailable(tx: Prisma.TransactionClient, current: Awaited<ReturnType<LearnerRangeNodePowerService['target']>>,
    target: Target, expectedVersion: string) {
    if (current.row.status !== 'running' || current.row.updatedAt.toISOString() !== expectedVersion || !current.hostId || !current.accountVersion
      || await tx.provisionJob.count({ where: { rangeInstanceId: target.id, cloudWorkspaceId: current.eligibility.workspaceId, status: { in: [...busyJobs] } } }))
      throw new ConflictException('节点仍在处理或已变化，请核对环境。');
  }
}

import { deployedTeachingNodes } from './teaching-topology-draft';
import { hasTeachingCreator, rebuildOrigin } from './teaching-instance-origin';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, RangeInstanceMode } from '@aliyun-cyber-range/database/generated/client';
import { runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PlatformAccessService, workspaceOperatorGrants } from '../authorization/platform-access.service';
import { hasPermission } from '../authorization/platform-access';
import { PrismaService } from '../database/prisma.service';
import { launchConfiguration, rangeLaunchConfiguration } from './learner-environment-state';
import { lockLearnerAttemptScope, resolveLearnerInstanceTarget } from './learner-instance-scope';
import { TeachingClassService } from './teaching-class.service';

export type TeachingMaintenancePermission = 'teaching.instance.node_reset' | 'teaching.instance.rebuild' | 'teaching.instance.topology_write';
export type TeachingHostPermission = 'teaching.instance.read_credentials' | 'teaching.instance.open_vnc';
export type WorkspaceHostPermission = 'range.credentials.class_read_all' | 'range.credentials.class_vnc_all';
type AccessRule = TeachingMaintenancePermission | TeachingHostPermission | { workspace: CloudWorkspaceScope; permission: WorkspaceHostPermission };
export type TeachingMaintenanceTarget = {
  workspaceId: string; classId: string; learnerId: string; attemptId: string; paperItemId: string; deadline: string;
};

@Injectable()
export class TeachingMaintenanceAccess {
  constructor(private readonly db: PrismaService, private readonly classes: TeachingClassService, private readonly roles: PlatformAccessService = new PlatformAccessService(db)) {}

  check(actorId: string, workspaceId: string | undefined, id: string, mode: RangeInstanceMode, permission: TeachingMaintenancePermission, nodeId?: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(tx => this.resolve(tx, actorId, workspaceId, id, mode, permission, nodeId)));
  }

  guard(actorId: string, id: string, permission: TeachingMaintenancePermission, binding: TeachingMaintenanceTarget, nodeId?: string) {
    return (tx: Prisma.TransactionClient) => runInSystemCloudWorkspaceScope(async () => {
      const { scope } = await this.resolve(tx, actorId, binding.workspaceId, id, 'range', permission, nodeId, true);
      await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} AND "cloudWorkspaceId" = ${binding.workspaceId} FOR UPDATE`;
      const pending = await tx.idempotentOperation.findFirst({ where: { cloudWorkspaceId: binding.workspaceId, status: 'accepted',
        toolName: { in: ['learning_range_node_power','teaching_range_node_power','workspace_range_node_dispatch'] },
        AND: [{ result: { path: ['instanceId'], equals: id } }, ...(nodeId ? [{ result: { path: ['nodeId'], equals: nodeId } }] : [])] }, select: { id: true } });
      if (pending) throw new ConflictException('原节点有待核验的电源操作。');
      if (binding.classId !== scope.classId || binding.learnerId !== scope.learnerId || binding.attemptId !== scope.attemptId
        || binding.paperItemId !== scope.paperItemId || Date.parse(binding.deadline) <= Date.now()) throw new ConflictException('本轮教学运维范围已变化。');
    });
  }

  async templateAuthor(tx: Prisma.TransactionClient, actorId: string, workspaceId: string, id: string, templateId: string, revision: number) {
    return runInSystemCloudWorkspaceScope(async () => {
      const target = await this.resolve(tx, actorId, workspaceId, id, 'range', 'teaching.instance.topology_write', undefined, true);
      const author = { id: actorId, role: 'user' as const };
      const scope = { type: 'workspace' as const, id: workspaceId };
      if (target.row.templateId !== templateId || !(await this.roles.allows(author, 'range.template.write', scope, false, tx)).ok
        || !(await this.roles.allows(author, 'module.range.access', scope, false, tx)).ok) throw new NotFoundException('未找到可维护的拓扑原稿。');
      const [owned] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "RangeTemplate" WHERE id = ${templateId} AND "cloudWorkspaceId" = ${workspaceId}
        AND "ownerUserId" = ${actorId} AND revision = ${revision} FOR SHARE`;
      if (!owned) throw new ConflictException('原稿归属或版本已变化。');
    });
  }

  private async classScope(tx: Prisma.TransactionClient, actorId: string, workspaceId: string | undefined,
    mode: RangeInstanceMode, rule: AccessRule) {
    if (typeof rule !== 'string') {
      const workspace = rule.workspace;
      const grants = await workspaceOperatorGrants(this.roles, tx, actorId, workspace);
      const read = mode === 'single' ? 'range.instance.read' : 'range.orchestration.read';
      const target = { type: 'workspace', id: workspace.cloudWorkspaceId } as const;
      if (!([read, `${read}_all`, rule.permission] as const).every(key => hasPermission(grants, actorId, key, target)))
        throw new ForbiddenException('当前账号没有此靶机的访问权限。');
      return { workspaceId: workspace.cloudWorkspaceId, where: { cloudWorkspaceId: workspace.cloudWorkspaceId, deletedAt: null } };
    }
    const classes = await this.classes.authorizedClassScope({ id: actorId, role: 'user' }, workspaceId,
      ['module.teaching.access', 'teaching.instance.read', rule], true, tx, 'all');
    if (!classes.scope.platformAdmin && (rule === 'teaching.instance.read_credentials' || rule === 'teaching.instance.open_vnc'))
      classes.where.teachers = { some: { userId: actorId } };
    return classes;
  }

  async resolve(tx: Prisma.TransactionClient, actorId: string, workspaceId: string | undefined, id: string,
    mode: RangeInstanceMode, permission: AccessRule, nodeId?: string, lock = false) {
    const ref = await tx.rangeInstance.findUnique({ where: { id }, select: { teachingAttemptId: true } });
    if (!ref?.teachingAttemptId) throw new NotFoundException('未找到可维护的教学实例。');
    if (lock) await lockLearnerAttemptScope(tx, ref.teachingAttemptId);
    const classes = await this.classScope(tx, actorId, workspaceId, mode, permission);
    const hostAccess = typeof permission !== 'string' || permission === 'teaching.instance.read_credentials' || permission === 'teaching.instance.open_vnc';
    if (lock && hostAccess) await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} AND "cloudWorkspaceId" = ${classes.workspaceId} FOR SHARE`;
    const row = await tx.rangeInstance.findFirst({ where: { id, instanceMode: mode, cloudWorkspaceId: classes.workspaceId,
      teachingAttemptId: ref.teachingAttemptId, teachingAttempt: { participant: { task: { class: classes.where } } } }, select: {
      id: true, name: true, ownerUserId: true, creatorUserId: true, rebuildOrigin, teachingAttemptId: true, teachingPaperItemId: true, teachingPaperItem: { select: { paperVersionId: true } },
      templateId: true, sourceTemplateVersionId: true, cloudWorkspaceId: true, cloudProvider: true, status: true, expiresAt: true, updatedAt: true,
      lastJobId: true, singleInstanceBatchId: true, singleInstanceConfig: true, resourceSummary: true, ...(nodeId || hostAccess && mode === 'range' ? { runtimeTopologyGraph: true } : {}),
    } });
    if (!row?.ownerUserId || !hasTeachingCreator(row) || !row.teachingPaperItemId || !row.expiresAt)
      throw new NotFoundException('未找到可维护的教学实例。');
    const target = { attemptId: ref.teachingAttemptId, paperItemId: row.teachingPaperItemId };
    const eligible = await resolveLearnerInstanceTarget(tx, row.ownerUserId, row.cloudWorkspaceId, target);
    if (row.teachingPaperItem?.paperVersionId !== eligible.paperVersionId || !await tx.classEnrollment.findFirst({
      where: { classId: eligible.classId, userId: row.ownerUserId, removedAt: null }, select: { id: true },
    })) throw new NotFoundException('当前班级或作答轮次已变化。');
    const range = mode === 'range' ? rangeLaunchConfiguration(eligible) : null;
    const source = range?.source ?? (mode === 'single' ? launchConfiguration(eligible)?.source : null);
    const config = mode === 'single' ? row.singleInstanceConfig : row.resourceSummary;
    const record = (value: Prisma.JsonValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const binding = mode === 'single' ? record(config) : record(record(config).executionContext);
    if (!source || binding.cloudAccountContextId !== source.cloudAccountContextId || binding.cloudAccountUid !== source.cloudAccountUid
      || binding.regionId !== source.regionId || binding.zoneId !== source.zoneId || row.cloudProvider !== source.provider
      || (range && (row.templateId !== range.source.templateId || row.sourceTemplateVersionId !== range.source.versionId))
      || (source && 'assetId' in source && (binding.platformImageAssetId !== source.assetId || binding.imageId !== source.imageId))
      || (nodeId && !deployedTeachingNodes(range?.source.nodes ?? [], row.runtimeTopologyGraph, row.resourceSummary).some(node => node.key === nodeId))) throw new ConflictException('原题的镜像、编排或节点来源已变化。');
    const deadline = new Date(Math.min(row.expiresAt.valueOf(), eligible.deadline.valueOf()));
    if (deadline.valueOf() <= Date.now()) throw new ConflictException('本轮环境已到期。');
    const scope: TeachingMaintenanceTarget = { ...target, classId: eligible.classId, learnerId: row.ownerUserId, workspaceId: row.cloudWorkspaceId, deadline: deadline.toISOString() };
    return { row, scope, eligible, source };
  }
}

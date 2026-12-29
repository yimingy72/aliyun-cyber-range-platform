import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { ProvisionJobRecord, RangeInstanceRecord } from '../admin/admin-record.types';
import { workspaceInstanceOperationScope } from '../admin/instance-list-owner';
import type { InstancePowerService } from '../admin/instance-power.service';
import { isPowerJob, powerHash, type PowerAction, type TeachingPowerBinding, type WorkspaceTiming } from '../admin/instance-power-types';
import { readProvenSingleInstanceIds } from '../admin/single-instance-resource-origin';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest as Request } from '../auth/request-auth-context';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { hasPermission } from '../authorization/platform-access';
import { workspaceOperatorGrants, type PlatformAccessService } from '../authorization/platform-access.service';
import type { ContainerExecTerminalService } from '../container-runtime/container-exec-terminal.service';
import type { PrismaService } from '../database/prisma.service';
import { enqueueTeachingInstanceDestroy, learnerReleaseStatus } from './teaching-instance-destroy';
import { hasTeachingCreator } from './teaching-instance-origin';
import {
  activeJobs, boundAccountId, delegatedReleasable, instanceVersion, jsonMap, operationSelect,
  powerBinding, powerTool, privateRebootTool, rebootTool, rebootToolFor, releaseOrigin,
  requestIdentifier, TEACHING_INSTANCE_SELECT, verifiedJob, workspaceReleaseTool,
  workspaceSinglePermissions, type FrozenAccount, type RebootAvailability, type RebootOperation,
  type ScopedActor, type ScopedRequest, type SingleOperation, type TeachingInstanceRow, type Tx,
  type WorkspaceListAction, type WorkspacePowerAvailability, type WorkspaceReleaseAvailability,
  type WorkspaceReleaseReceipt, type WorkspaceSingleActions,
} from './teaching-instances-helpers';

export type WorkspaceOpsHost = {
  db: PrismaService;
  access?: PlatformAccessService;
  containerExecTerminal?: ContainerExecTerminalService;
  lockSingleTarget: (
    tx: Tx,
    request: ScopedRequest,
    id: string,
    action: keyof typeof workspaceSinglePermissions,
    learner?: undefined,
    workspace?: CloudWorkspaceScope,
    classTiming?: boolean,
  ) => Promise<TeachingInstanceRow>;
  readyPower: (
    tx: Tx,
    row: TeachingInstanceRow,
    action: SingleOperation,
    jobId?: string,
    learnerActor?: boolean,
    workspace?: CloudWorkspaceScope,
  ) => Promise<{ deadline: number; account: FrozenAccount }>;
  workspaceSingleFacts: (
    tx: Tx,
    rows: TeachingInstanceRow[],
    scope: CloudWorkspaceScope,
    action: SingleOperation,
    currentJobId?: string,
  ) => Promise<Map<string, { deadline: number; account: FrozenAccount }>>;
  rebootAvailability: (
    tx: Tx,
    rows: TeachingInstanceRow[],
    learner: boolean,
    workspace?: { scope: CloudWorkspaceScope; operations: RebootOperation[] },
  ) => Promise<Map<string, RebootAvailability>>;
  operationsFor: (row: Pick<TeachingInstanceRow, 'id' | 'cloudWorkspaceId'>, toolName?: string) => Prisma.IdempotentOperationWhereInput;
  readReleaseReceipt: (
    tx: Tx,
    row: Pick<TeachingInstanceRow, 'id' | 'status' | 'cloudWorkspaceId'>,
    value: Prisma.JsonValue | null,
    requestId: string,
  ) => Promise<WorkspaceReleaseReceipt>;
};

export async function workspaceSingleAccessOp(
  access: PlatformAccessService | undefined,
  tx: Tx,
  actor: ScopedActor,
  scope: CloudWorkspaceScope,
  requested: readonly (keyof typeof workspaceSinglePermissions)[],
) {
  const target = { type: 'workspace', id: scope.cloudWorkspaceId } as const;
  const grants = await workspaceOperatorGrants(access, tx, actor.id, scope);
  const allowed = new Set(requested.filter((action) => workspaceSinglePermissions[action].every((permission) => hasPermission(grants, actor.id, permission, target))));
  if (!allowed.size) throw new ForbiddenException('当前账号没有此实例的委派操作权限。');
  const where = {
    cloudWorkspaceId: target.id, instanceMode: 'single', ownerUserId: { not: null },
    OR: [
      { teachingAttemptId: null, teachingPaperItemId: null },
      { teachingAttemptId: { not: null }, teachingPaperItemId: { not: null }, teachingAttempt: { participant: { task: { class: { cloudWorkspaceId: target.id } } } } },
    ],
  } satisfies Prisma.RangeInstanceWhereInput;
  return { allowed, where };
}

export function requireWorkspaceSingleScopeOp(actor: SessionUserProfile, action: keyof typeof workspaceSinglePermissions) {
  const scope = workspaceInstanceOperationScope(actor, workspaceSinglePermissions[action]);
  if (!scope) throw new ForbiddenException('当前账号没有此实例的委派操作权限。');
  return scope;
}

async function workspacePowerAvailabilityOp(
  host: WorkspaceOpsHost,
  tx: Tx,
  rows: TeachingInstanceRow[],
  scope: CloudWorkspaceScope,
  actorId: string,
  rebooting: ReadonlySet<unknown>,
) {
  const result = new Map<string, WorkspacePowerAvailability>();
  const powerJobs = rows.flatMap((row) => {
    const job = verifiedJob(row);
    return job?.jobType === 'economical_stop' || job?.jobType === 'resume' ? [job] : [];
  });
  const [stops, resumes, operations] = await Promise.all([
    host.workspaceSingleFacts(tx, rows.filter((row) => boundAccountId(row, 'economical_stop')), scope, 'economical_stop'),
    host.workspaceSingleFacts(tx, rows.filter((row) => boundAccountId(row, 'resume')), scope, 'resume'),
    powerJobs.length
      ? tx.idempotentOperation.findMany({
          where: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            actorUserId: actorId,
            toolName: powerTool,
            OR: powerJobs.map((job) => ({ result: { path: ['jobId'], equals: job.id } })),
          },
          select: { idempotencyKey: true, result: true },
        })
      : [],
  ]);
  const jobsById = new Map(powerJobs.map((job) => [job.id, job]));
  const operationsByInstance = new Map(
    operations.flatMap((operation) => {
      const jobId = jsonMap(operation.result).jobId;
      const job = typeof jobId === 'string' ? jobsById.get(jobId) : null;
      return job ? [[job.rangeInstanceId, { requestId: operation.idempotencyKey, jobId: job.id, action: job.jobType as PowerAction, status: job.status }] as const] : [];
    }),
  );
  for (const row of rows) {
    const operation = operationsByInstance.get(row.id) ?? null;
    const action = rebooting.has(row.id) ? null : stops.has(row.id) ? 'economical_stop' : resumes.has(row.id) ? 'resume' : null;
    if (operation || action) result.set(row.id, { version: row.updatedAt.toISOString(), action, operation });
  }
  return result;
}

async function workspaceReleaseAvailabilityOp(
  tx: Tx,
  rows: TeachingInstanceRow[],
  scope: CloudWorkspaceScope,
  actorId: string,
  rebooting: ReadonlySet<unknown>,
) {
  const result = new Map<string, WorkspaceReleaseAvailability>();
  const originalJobs = new Map(rows.flatMap((row) => {
    const job = verifiedJob(row);
    return job?.jobType === 'destroy' ? [[job.id, { job, row }] as const] : [];
  }));
  const [active, receipts] = await Promise.all([
    tx.provisionJob.findMany({ where: { rangeInstanceId: { in: rows.map((row) => row.id) }, status: activeJobs }, select: { rangeInstanceId: true } }),
    originalJobs.size
      ? tx.idempotentOperation.findMany({
          where: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            actorUserId: actorId,
            toolName: workspaceReleaseTool,
            OR: [...originalJobs.keys()].map((jobId) => ({ result: { path: ['jobId'], equals: jobId } })),
          },
          select: { idempotencyKey: true, result: true },
        })
      : [],
  ]);
  const busy = new Set(active.map((job) => job.rangeInstanceId));
  for (const row of rows) {
    const origin = releaseOrigin(row);
    const canRelease =
      delegatedReleasable.includes(row.status) &&
      !busy.has(row.id) &&
      !rebooting.has(row.id) &&
      origin?.accountUid === scope.accountUid &&
      row.cloudProvider === scope.provider;
    if (canRelease) result.set(row.id, { version: row.updatedAt.toISOString(), canRelease, operation: null });
  }
  for (const receipt of receipts) {
    const jobId = jsonMap(receipt.result).jobId;
    const original = typeof jobId === 'string' ? originalJobs.get(jobId) : null;
    if (!original) continue;
    const { job, row } = original;
    const status = learnerReleaseStatus(row.status, job.status);
    result.set(row.id, {
      version: row.updatedAt.toISOString(),
      canRelease: status === 'needs_review' && result.get(row.id)?.canRelease === true,
      operation: { requestId: receipt.idempotencyKey, jobId: job.id, status },
    });
  }
  return result;
}

export async function workspaceSingleActionsOp(
  host: WorkspaceOpsHost,
  actor: SessionUserProfile,
  ids: string[],
  requested: WorkspaceListAction[] = ['reboot', 'power', 'power_verify', 'lifecycle_verify', 'release'],
) {
  const result = new Map<string, WorkspaceSingleActions>();
  const scope = workspaceInstanceOperationScope(actor, []);
  const requestedActions = requested.filter((action) => workspaceSinglePermissions[action].every((permission) => actor.permissions?.includes(permission)));
  if (!scope || !ids.length || !requestedActions.length) return result;
  return runInSystemCloudWorkspaceScope(() => host.db.$transaction(async (tx) => {
    let access;
    try {
      access = await workspaceSingleAccessOp(host.access, tx, actor, scope, requestedActions);
    } catch (error) {
      if (error instanceof ForbiddenException) return result;
      throw error;
    }
    const { allowed, where } = access;
    const rows = await tx.rangeInstance.findMany({ where: { ...where, id: { in: ids } }, select: TEACHING_INSTANCE_SELECT });
    if (!rows.length) return result;
    const operations = allowed.has('reboot') || allowed.has('power') || allowed.has('release')
      ? await tx.idempotentOperation.findMany({
          where: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            status: 'accepted',
            toolName: { in: [rebootTool, privateRebootTool] },
          },
          select: operationSelect,
        })
      : [];
    const rebooting = new Set(operations.map((op) => jsonMap(op.result).instanceId));
    const [reboot, power, release] = await Promise.all([
      allowed.has('reboot') && host.rebootAvailability(tx, rows, false, { scope, operations }),
      allowed.has('power') && workspacePowerAvailabilityOp(host, tx, rows, scope, actor.id, rebooting),
      allowed.has('release') && workspaceReleaseAvailabilityOp(tx, rows, scope, actor.id, rebooting),
    ]);
    for (const row of rows) {
      const version = row.updatedAt.toISOString();
      const job = verifiedJob(row);
      const restart = reboot && reboot.get(row.id);
      const review = allowed.has('power_verify') && row.status === 'running' && job?.status === 'failed' && isPowerJob(job) && jsonMap(row.powerControl).jobId === job.id;
      const lifecycleFailed =
        allowed.has('lifecycle_verify') &&
        job?.status === 'failed' &&
        ((row.status === 'create_failed' && ['create', 'retry'].includes(job.jobType)) ||
          (row.status === 'destroy_failed' && ['destroy', 'retry'].includes(job.jobType)));
      result.set(row.id, {
        workspaceLifecycleReview: lifecycleFailed ? { version, jobId: job.id } : undefined,
        workspaceReboot: restart && (restart.canReboot || restart.rebootOperation) ? { ...restart, version } : undefined,
        workspacePower: power ? power.get(row.id) : undefined,
        workspacePowerReview: review ? { version, jobId: job.id } : undefined,
        workspaceRelease: release ? release.get(row.id) : undefined,
      });
    }
    return result;
  }, { isolationLevel: 'RepeatableRead' }));
}

export async function withWorkspaceTimingOp<T>(
  host: WorkspaceOpsHost,
  actorId: string,
  scope: CloudWorkspaceScope,
  id: string,
  action: WorkspaceTiming,
  work: (db: PrismaService, row: RangeInstanceRecord, binding?: TeachingPowerBinding) => Promise<T>,
  options: { jobId?: string; cancel?: boolean; classTiming?: boolean } = {},
) {
  return runInSystemCloudWorkspaceScope(() => host.db.$transaction(async (tx) => {
    const actor = await tx.platformUser.findUnique({ where: { id: actorId }, select: { id: true, role: true } });
    if (!actor) throw new ForbiddenException('操作账号已失效。');
    const row = await host.lockSingleTarget(
      tx,
      { adminUser: actor, headers: { 'x-cloud-workspace-id': scope.cloudWorkspaceId } },
      id,
      action,
      undefined,
      scope,
      options.classTiming,
    );
    if (options.classTiming && (row.cloudWorkspaceId !== scope.cloudWorkspaceId || !row.teachingAttemptId || !row.teachingPaperItem)) throw new NotFoundException('未找到原班级单机。');
    let binding: TeachingPowerBinding | undefined;
    if (!options.cancel) {
      const ready = await host.readyPower(tx, row, action, options.jobId, false, options.classTiming ? undefined : scope);
      if (!['alibaba_cloud', 'openstack'].includes(ready.account.provider) || ready.account.provider !== scope.provider || ready.account.accountUid !== scope.accountUid
        || ready.account.cloudWorkspaceId !== scope.cloudWorkspaceId || (scope.cloudAccountContextId && ready.account.id !== scope.cloudAccountContextId)) {
        throw new ConflictException('实例的原云账号已变化。');
      }
      if (row.teachingAttempt) binding = powerBinding(row, ready.deadline);
    }
    return runInCloudWorkspace({ ...scope, actorUserId: actorId }, async () => {
      const db = tx as unknown as PrismaService;
      const instance = (await db.rangeInstance.findUnique({ where: { id } })) as unknown as RangeInstanceRecord | null;
      if (!instance) throw new NotFoundException('原实例不存在。');
      return work(db, instance, binding);
    });
  }));
}

export async function workspaceLifecycleVerifyOp(
  host: WorkspaceOpsHost,
  request: Request,
  id: string,
  jobId: string,
  expectedVersion: unknown,
  observe: (row: RangeInstanceRecord) => Promise<{ regionId: string; matchedInstances: { instanceId: string; ownerUserId: string | null }[] }>,
) {
  const scope = requireWorkspaceSingleScopeOp(request.adminUser, 'lifecycle_verify');
  const version = instanceVersion(expectedVersion);
  const withOrigin = <T>(work: (tx: Tx, db: PrismaService, row: RangeInstanceRecord, proven: string[]) => Promise<T>) =>
    runInSystemCloudWorkspaceScope(() => host.db.$transaction(async (tx) => {
      const row = await host.lockSingleTarget(tx, request, id, 'lifecycle_verify', undefined, scope);
      const current = verifiedJob(row), config = jsonMap(row.singleInstanceConfig);
      if (current?.id !== jobId || current.status !== 'failed' || row.updatedAt.toISOString() !== version || !['create_failed', 'destroy_failed'].includes(row.status)) {
        throw new ConflictException('原失败作业或实例版本已变化。');
      }
      const teachingPaperVersionId = (row.teachingAttempt?.paperSnapshot ?? row.teachingAttempt?.participant.task)?.paperVersionId;
      const teachingOriginMismatch =
        Boolean(row.teachingAttemptId) &&
        (row.ownerUserId !== row.teachingAttempt?.userId ||
          !hasTeachingCreator(row) ||
          row.teachingPaperItem?.paperVersionId !== teachingPaperVersionId);
      if (
        row.cloudProvider !== scope.provider ||
        config.cloudAccountUid !== scope.accountUid ||
        !config.regionId ||
        !config.cloudAccountContextId ||
        teachingOriginMismatch
      ) {
        throw new ConflictException('实例的账号、地域或教学归属无法核验。');
      }
      return runInCloudWorkspace(scope, async () => {
        const db = tx as unknown as PrismaService;
        const [instance, job] = await Promise.all([
          db.rangeInstance.findUnique({ where: { id } }) as unknown as Promise<RangeInstanceRecord | null>,
          db.provisionJob.findUnique({ where: { id: jobId } }) as unknown as Promise<ProvisionJobRecord | null>,
        ]);
        const operation = job?.jobType === 'retry' ? job.topologySnapshot?.operation : job?.jobType;
        if (!instance || operation !== (row.status === 'create_failed' ? 'create' : 'destroy')) throw new ConflictException('作业用途与当前失败状态不一致。');
        const sourceId = config.opentofuCreateJobId ?? config.nativeCreateJobId;
        const source = typeof sourceId === 'string' ? ((await db.provisionJob.findUnique({ where: { id: sourceId } })) as unknown as ProvisionJobRecord | null) : null;
        const isValidSourceCreate =
          Boolean(source?.startedAt) &&
          source?.rangeInstanceId === id &&
          source?.cloudWorkspaceId === scope.cloudWorkspaceId &&
          (source.jobType === 'create' || (source.jobType === 'retry' && source.topologySnapshot?.operation === 'create'));
        const proven = isValidSourceCreate
          ? [...(await readProvenSingleInstanceIds(db, instance, { independentOnly: true }))].sort()
          : [];
        return work(tx, db, instance, proven);
      });
    }));
  const initial = await withOrigin(async (_tx, _db, row, proven) => ({ row, proven }));
  const observation = initial.proven.length ? await observe(initial.row) : null;
  const checkedAt = new Date();
  return withOrigin(async (tx, db, row, proven) => {
    if (JSON.stringify(proven) !== JSON.stringify(initial.proven) || (observation && observation.regionId !== row.singleInstanceConfig?.regionId)) {
      throw new ConflictException('实例来源在核验期间发生变化。');
    }
    const matches = observation?.matchedInstances ?? [];
    const verified = proven.length === 1 && matches.length === 1 && matches[0].instanceId === proven[0] && matches[0].ownerUserId === row.ownerUserId;
    const result = { jobId, checkedAt: checkedAt.toISOString(), state: verified ? 'matched' : 'unconfirmed', message: verified ? '已核对原创建回执、云账号、地域和当前云主机。' : '现有回执和云端记录不足以确认原主机。' };
    await db.provisionJobStepLog.create({
      data: {
        cloudWorkspaceId: scope.cloudWorkspaceId,
        jobId,
        stepName: 'workspace_lifecycle_source_observation',
        status: 'succeeded',
        message: JSON.stringify({ ...result, actorUserId: request.adminUser.id }),
        finishedAt: checkedAt,
      },
    });
    await recordPlatformAudit(tx, request, 'workspace_single_instance_lifecycle_verify', id, { jobId, state: result.state }, 'single_instance');
    return result;
  });
}

export function workspacePowerVerifyOp(host: WorkspaceOpsHost, request: Request, id: string, jobId: string, expectedVersion: unknown, service: InstancePowerService) {
  const scope = requireWorkspaceSingleScopeOp(request.adminUser, 'power_verify');
  const version = instanceVersion(expectedVersion);
  return runInSystemCloudWorkspaceScope(() => host.db.$transaction(async (tx) => {
    const row = await host.lockSingleTarget(tx, request, id, 'power_verify', undefined, scope);
    const current = verifiedJob(row);
    if (!current || current.id !== jobId || !isPowerJob(current) || jsonMap(row.powerControl).jobId !== jobId) throw new NotFoundException('未找到当前实例的原电源作业。');
    if (current.status === 'failed' && row.updatedAt.toISOString() !== version) throw new ConflictException('实例状态已变化，请核对当前状态。');
    const result = await runInCloudWorkspace(scope, async () => {
      const db = tx as unknown as PrismaService;
      const [instance, job] = await Promise.all([
        db.rangeInstance.findUnique({ where: { id } }) as unknown as Promise<RangeInstanceRecord | null>,
        db.provisionJob.findUnique({ where: { id: jobId } }) as unknown as Promise<ProvisionJobRecord | null>,
      ]);
      if (!instance || !job) throw new NotFoundException('未找到当前实例的原电源作业。');
      return service.reconcileOriginalPowerJob(db, instance, job);
    });
    if (result.observeOnly) {
      await recordPlatformAudit(
        tx,
        request,
        'workspace_single_instance_power_verify',
        id,
        { jobId },
        row.teachingAttemptId ? 'teaching_instance' : 'single_instance',
      );
    }
    return result;
  }));
}

export function workspaceReleaseStatusOp(host: WorkspaceOpsHost, request: Request, id: string, rawRequestId: unknown) {
  const scope = requireWorkspaceSingleScopeOp(request.adminUser, 'release');
  const requestId = requestIdentifier(rawRequestId);
  return runInSystemCloudWorkspaceScope(() => host.db.$transaction(async (tx) => {
    const where = (await workspaceSingleAccessOp(host.access, tx, request.adminUser, scope, ['release'])).where;
    const row = await tx.rangeInstance.findFirst({ where: { ...where, id }, select: { id: true, status: true, cloudWorkspaceId: true } });
    if (!row) throw new NotFoundException('未找到可管理的单机。');
    const operation = await tx.idempotentOperation.findUnique({
      where: {
        cloudWorkspaceId_actorUserId_toolName_idempotencyKey: {
          cloudWorkspaceId: row.cloudWorkspaceId,
          actorUserId: request.adminUser.id,
          toolName: workspaceReleaseTool,
          idempotencyKey: requestId,
        },
      },
      select: { result: true },
    });
    return host.readReleaseReceipt(tx, row, operation?.result ?? null, requestId);
  }));
}

export function workspaceReleaseOp(host: WorkspaceOpsHost, request: Request, id: string, rawVersion: unknown, rawRequestId: unknown) {
  const scope = requireWorkspaceSingleScopeOp(request.adminUser, 'release');
  const version = instanceVersion(rawVersion);
  const requestId = requestIdentifier(rawRequestId);
  const actorId = request.adminUser.id;
  const argumentsHash = powerHash([id, version]);
  return runInSystemCloudWorkspaceScope(() => host.db.$transaction(async (tx) => {
    const row = await host.lockSingleTarget(tx, request, id, 'release', undefined, scope);
    const use = { cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: actorId, toolName: workspaceReleaseTool, idempotencyKey: requestId };
    const prior = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: use } });
    if (prior) {
      if (prior.argumentsHash !== argumentsHash) throw new ConflictException('回收请求编号对应其他实例或版本。');
      return host.readReleaseReceipt(tx, row, prior.result, requestId);
    }
    if (row.updatedAt.toISOString() !== version || !delegatedReleasable.includes(row.status)) throw new ConflictException('实例状态已变化，请刷新后核对。');
    const origin = releaseOrigin(row);
    if (!origin || origin.accountUid !== scope.accountUid || row.cloudProvider !== scope.provider) throw new ConflictException('缺少原创建账号或实例来源，暂不能回收。');
    const [account, reboot, packing] = await Promise.all([
      tx.cloudAccountContext.findFirst({
        where: {
          id: origin.id,
          accountUid: scope.accountUid,
          cloudWorkspaceId: row.cloudWorkspaceId,
          provider: scope.provider,
          regionId: origin.regionId,
          status: 'ready',
        },
        select: { id: true },
      }),
      tx.idempotentOperation.count({ where: { ...host.operationsFor(row, rebootToolFor(row)), status: 'accepted' } }),
      tx.packedImageArtifact.count({ where: { sourceRangeInstanceId: row.id, status: { in: ['pending', 'creating', 'deleting'] } } }),
    ]);
    if (!account) throw new ConflictException('原创建云账号不可用，请核对账号。');
    if (reboot || packing) throw new ConflictException('请核对原重启或等待镜像任务结束后回收。');
    const existing = await runInCloudWorkspace(scope, async () => {
      const db = tx as unknown as PrismaService;
      const instance = (await db.rangeInstance.findUnique({ where: { id: row.id } })) as unknown as RangeInstanceRecord | null;
      if (!instance) return false;
      try { return (await readProvenSingleInstanceIds(db, instance, { independentOnly: true })).has(origin.host); }
      catch { return false; }
    });
    if (!existing) throw new ConflictException('未能核验原开通作业与主机来源。');
    const job = await enqueueTeachingInstanceDestroy(tx, row, actorId);
    host.containerExecTerminal?.closeSessionsForInstance(row.id, 'instance_release_queued');
    await tx.idempotentOperation.create({ data: { ...use, argumentsHash, operationId: randomUUID(), status: 'succeeded', result: { instanceId: row.id, jobId: job.id } } });
    const classId = row.teachingAttempt?.participant.task.classId;
    await recordPlatformAudit(
      tx,
      request,
      workspaceReleaseTool,
      id,
      { jobId: job.id, requestId, ...(classId ? { classId } : {}) },
      classId ? 'teaching_instance' : 'single_instance',
    );
    return { requestId, jobId: job.id, status: 'pending_destroy' as const };
  }));
}

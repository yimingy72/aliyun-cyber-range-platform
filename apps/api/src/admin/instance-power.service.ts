import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ProvisionJobRecord, ProvisionJobStepLogRecord, RangeInstanceRecord, UpdateRangeInstanceInput } from './admin-record.types';
import { PrismaService } from '../database/prisma.service';
import { AdminTransactionsService, findVisiblePlatformUserById, listRangeLaunchReceiptsQuery, type PrismaDb } from '../database/admin-transactions.service';
import { listInstancePowerHistoryQuery, listSingleInstanceBatchesWithInstancesQuery } from '../database/admin-queries';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { getCurrentCloudWorkspaceId, requireCurrentCloudWorkspaceId, runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { WORKSPACE_SINGLE_TIMING_PERMISSIONS } from '../authorization/permission-catalog';
import { runInExecutionCloudWorkspace } from '../auth/background-cloud-workspace';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';
import { InstancePowerCloudClient } from './instance-power-cloud';
import { rangeLaunchBatches } from './range-launch-batches';
import { readProvenSingleInstanceIds } from './single-instance-resource-origin';
import { readPatrolInventories } from './resource-patrol-inventory';
import { AliyunImageRpcError } from './aliyun-image-rpc';
import { NodeResetCloudError } from './range-node-reset-cloud.client';
import { OpenStackRequestError } from './openstack-client';
import { TeachingInstancesService } from '../teaching/teaching-instances.service';
import { instanceListSource, isTeachingRange } from './instance-list-source';
import { canAccessAllInstanceOwners, workspaceInstanceOperationScope } from './instance-list-owner';
import { isPowerJob, POWER_WARNINGS, RESUME_WARNINGS, powerHash, powerSourceDigest, powerSourceVersion, matchesPowerPreview, publicPowerControl, type InstancePowerControl, type PowerAction, type PowerHost, type PowerHostFact, type PowerPlan, type PowerTarget, type TeachingPowerBinding, type WorkspaceTiming } from './instance-power-types';

type Actor = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager' | 'permissions' | 'cloudWorkspaceId'>;
const active = (job: ProvisionJobRecord) => ['pending', 'running'].includes(job.status);
const emptyControl = (): InstancePowerControl => ({ version: 1, state: 'running' });
const sorted = (values: string[]) => [...values].sort();
const snapshot = (plan: PowerPlan) => ({ draftRevision: 0, topologyGraph: {}, topologySpec: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: '', powerPlan: plan });

@Injectable()
export class InstancePowerService {
  private readonly adminTx: AdminTransactionsService;
  constructor(private readonly prisma: PrismaService,
    private readonly config: SystemConfigService, private readonly cloud: InstancePowerCloudClient,
    @Optional() private readonly teaching?: TeachingInstancesService,
    @Optional() adminTx?: AdminTransactionsService) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  validateTarget(kind: string, id: string): PowerTarget {
    if (!['single', 'single_batch', 'range', 'range_batch', 'teaching_single'].includes(kind) || !id || id.length > 1024 || /[\x00-\x1f\x7f]/.test(id))
      throw new BadRequestException('电源目标必须是准确的实例或批次。');
    return kind === 'teaching_single' ? { kind: 'single', id, classTiming: true } : { kind: kind as PowerTarget['kind'], id };
  }

  validateAction(action: unknown): asserts action is PowerAction {
    if (action !== 'economical_stop' && action !== 'resume') throw new BadRequestException('只支持节省停机或恢复原实例。');
  }

  private runAt(value?: string) {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      || !Number.isFinite(Date.parse(value)) || Date.parse(value) <= Date.now()) throw new BadRequestException('预约必须是带时区的有效未来时间。');
    return new Date(value).toISOString();
  }

  timingScope(target: PowerTarget, row: RangeInstanceRecord, actor: Actor, timing: WorkspaceTiming) {
    const supportedTimingProvider = (provider: string) => provider === 'alibaba_cloud' || provider === 'openstack';
    if (target.classTiming) {
      const scope = workspaceInstanceOperationScope(actor, []);
      if (!this.teaching || target.kind !== 'single' || !scope || !supportedTimingProvider(scope.provider) || row.cloudProvider !== scope.provider ||
        row.cloudWorkspaceId !== scope.cloudWorkspaceId || instanceListSource(row) !== 'class') throw new ForbiddenException('此时间操作仅限当前班级的阿里云或 OpenStack 单机。');
      return scope;
    }
    if (target.kind !== 'single' || instanceListSource(row) === 'private'
      && (row.ownerUserId === actor.id || canAccessAllInstanceOwners(actor))) return null;
    const scope = workspaceInstanceOperationScope(actor, WORKSPACE_SINGLE_TIMING_PERMISSIONS[timing]);
    if (!this.teaching || !scope || !supportedTimingProvider(scope.provider) || row.cloudProvider !== scope.provider
      || scope.cloudWorkspaceId !== row.cloudWorkspaceId || instanceListSource(row) === 'unknown') {
      throw new ForbiddenException('当前账号不能为此私人或班级实例执行该时间操作。');
    }
    return scope;
  }

  async targets(target: PowerTarget, actor: Actor, timing?: WorkspaceTiming, db: PrismaService = this.prisma) {
    if (target.classTiming && !timing) throw new ForbiddenException('教学时间操作需要明确的预约或改期。');
    let rows: RangeInstanceRecord[];
    if (target.kind === 'single_batch') {
      const [batch] = target.id ? await listSingleInstanceBatchesWithInstancesQuery(db, target.id) : [];
      if (!batch) throw new NotFoundException('实例批次不存在。');
      rows = batch.instances;
    } else if (target.kind === 'range_batch') {
      const all = await db.rangeInstance.findMany({ where: { instanceMode: 'range' }, orderBy: { createdAt: 'desc' } }) as unknown as RangeInstanceRecord[];
      const batches = rangeLaunchBatches(all, await listRangeLaunchReceiptsQuery(db, all.map(row => row.id)));
      rows = all.filter(row => batches.get(row.id)?.id === target.id);
    } else {
      const row = await db.rangeInstance.findUnique({ where: { id: target.id } }) as unknown as RangeInstanceRecord | null;
      rows = row && row.instanceMode === target.kind ? [row] : [];
    }
    if (!rows.length) throw new NotFoundException('实例或已核验的批次不存在。');
    if (rows.some(row => (row.cloudWorkspaceId ?? 'legacy-unbound') !== (getCurrentCloudWorkspaceId() ?? 'legacy-unbound')))
      throw new ForbiddenException('无权操作该账号空间或批次。');
    const scope = timing && this.timingScope(target, rows[0], actor, timing);
    if (target.classTiming && scope && timing) await this.teaching!.assertClassTimingAccess(actor, scope, target.id, timing);
    else if (scope && timing) await this.teaching!.assertWorkspaceAccess(actor, scope, target.id, timing);
    else if (rows.some(row => !canAccessAllInstanceOwners(actor) && (row.ownerUserId !== actor.id || isTeachingRange(row))))
      throw new ForbiddenException('无权操作该账号空间或批次。');
    return rows;
  }

  async list(target: PowerTarget, actor: Actor) {
    // Class managers may use the original immediate-power entry without scheduling rights.
    const useTiming = target.classTiming || actor.rbacMode === 'enforce' && actor.permissions?.includes('range.instance.schedule_all');
    const rows = await this.targets(target, actor, useTiming ? 'schedule' : undefined);
    if (useTiming && this.timingScope(target, rows[0], actor, 'schedule')) {
      const row = rows[0], control = row.powerControl, schedule = control?.schedule;
      return { instances: [{ id: row.id, name: row.name, status: row.status, powerControl: control ? {
        version: control.version, state: control.state, phase: control.phase, schedule: schedule ? {
          id: schedule.id, revision: schedule.revision, at: schedule.at, action: schedule.action ?? 'economical_stop',
          createdAt: schedule.createdAt, updatedAt: schedule.updatedAt, status: schedule.status, message: target.classTiming ? undefined : schedule.message,
        } : null,
      } : null }], jobs: [], warnings: POWER_WARNINGS };
    }
    const jobs = await listInstancePowerHistoryQuery(this.prisma, rows.map(row => row.id));
    return { instances: rows.map(row => ({ id: row.id, name: row.name, status: row.status, powerControl: publicPowerControl(row.powerControl) })),
      jobs: jobs.map(job => ({ id: job.id, rangeInstanceId: job.rangeInstanceId, action: job.jobType,
        status: job.status, error: job.errorSummary, createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
        steps: job.stepLogs.map(step => ({ name: step.stepName, status: step.status, message: step.message, createdAt: step.createdAt })) })),
      warnings: POWER_WARNINGS };
  }

  async preview(target: PowerTarget, action: PowerAction, actor: Actor, scheduledAt?: string, expiryAt?: string) {
    this.validateAction(action);
    if (action === 'resume' && scheduledAt !== undefined && target.kind !== 'single')
      throw new BadRequestException('预约开机请选择一台单实例。');
    const timing = expiryAt ? 'expiry' : scheduledAt !== undefined ? 'schedule' : undefined;
    const at = this.runAt(scheduledAt), all = await this.targets(target, actor, timing);
    const skip = (row: RangeInstanceRecord) => row.status === 'destroyed' || row.status === 'create_failed';
    const skipped = all.filter(skip).map(row => ({ id: row.id, name: row.name, reason: '已回收或创建失败，不属于本次停机目标' }));
    const rows = all.filter(row => !skip(row));
    if (!rows.length) throw new ConflictException('本次没有可操作的存量实例。');
    const plans: PowerPlan[] = [];
    for (const row of rows) {
      try {
        let teaching: TeachingPowerBinding | undefined;
        const scope = timing && this.timingScope(target, row, actor, timing);
        if (scope && timing) {
          teaching = await this.teaching!.withWorkspaceTiming(actor.id, scope, row.id, timing, async (_tx, current, binding) => {
            if (current.updatedAt.valueOf() !== row.updatedAt.valueOf()) throw new ConflictException('实例已变化，请重新核对。');
            this.assertTeachingTime(binding, timing, expiryAt ?? at!);
            return binding;
          }, { classTiming: target.classTiming });
        } else if (instanceListSource(row) !== 'private') {
          if (target.kind !== 'single' || at) throw new ConflictException('班级单机仅支持立即对一台实例启停。');
          if (!canAccessAllInstanceOwners(actor) || !this.teaching) throw new ForbiddenException('当前账号无权从靶场操作班级单机。');
          teaching = await this.teaching.previewRangePower(actor, row.id, requireCurrentCloudWorkspaceId(), action);
        }
        const plan = await this.prepare(row, target, action, at, teaching, Boolean(scope));
        if (scope && timing) plan.workspaceTiming = timing;
        plans.push(plan);
      }
      catch (error) {
        if (error instanceof ConflictException || error instanceof ForbiddenException || error instanceof NotFoundException) throw error;
        throw new ConflictException(this.failure(error));
      }
    }
    const version = rows.map(powerSourceVersion);
    const planDigest = powerHash({ target, action, at, plans, version });
    return { target, action, scheduledAt: at, planDigest, plans, skipped, sourceVersions: version, warnings: action === 'resume' ? RESUME_WARNINGS : POWER_WARNINGS,
      replacingSchedule: rows.some(row => row.powerControl?.schedule?.status === 'scheduled') };
  }

  private assertTeachingTime(binding: TeachingPowerBinding | undefined, timing: WorkspaceTiming, at: string) {
    if (binding && Date.parse(at) + (timing === 'schedule' ? 60_000 : 0) > Date.parse(binding.deadline))
      throw new ConflictException('所选时间超过本轮作答、班级或任务的有效期限。');
  }

  async withTimingPlan<T>(plan: PowerPlan, actorId: string, at: string,
    work: (tx: PrismaService, row: RangeInstanceRecord) => Promise<T>, job?: ProvisionJobRecord) {
    const timing = plan.workspaceTiming;
    if (!timing || !this.teaching || plan.target.kind !== 'single' || plan.target.id !== plan.instanceId || plan.hosts.length !== 1)
      throw new ForbiddenException('无法核验原单机时间操作。');
    const scope: CloudWorkspaceScope = { cloudWorkspaceId: plan.cloudWorkspaceId, cloudAccountContextId: plan.cloudAccountContextId,
      provider: plan.provider ?? 'alibaba_cloud', accountUid: plan.accountUid };
    return this.teaching.withWorkspaceTiming(actorId, scope, plan.instanceId, timing, async (tx, row, binding) => {
      if (row.ownerUserId !== plan.ownerUserId || powerSourceDigest(row) !== plan.sourceDigest
        || row.singleInstanceConfig?.hostKey !== plan.hosts[0].nodeId
        || row.resourceSummary?.hostIds?.[plan.hosts[0].nodeId] !== plan.hosts[0].instanceId
        || binding?.attemptId !== plan.teaching?.attemptId || binding?.paperItemId !== plan.teaching?.paperItemId
        || binding?.classId !== plan.teaching?.classId) throw new ConflictException('原实例、归属或作答已变化。');
      this.assertTeachingTime(binding, timing, at);
      this.assertTeachingTime(plan.teaching, timing, at);
      if (plan.teaching && Date.parse(plan.teaching.deadline) <= Date.now()) throw new ConflictException('原作答期限已到。');
      if (job) {
        const current = await tx.provisionJob.findUnique({ where: { id: job.id } }) as unknown as ProvisionJobRecord | null;
        if (row.lastJobId !== job.id || current?.rangeInstanceId !== row.id || current.status !== 'running'
          || current.jobType !== job.jobType || current.triggeredBy !== actorId || !job.startedAt
          || current.startedAt?.valueOf() !== job.startedAt.valueOf()) throw new ConflictException('原作业已变化。');
      }
      return work(tx, row);
    }, { jobId: job?.id, classTiming: plan.target.classTiming });
  }

  private async saveSchedule(tx: PrismaService, row: RangeInstanceRecord, plan: PowerPlan, action: PowerAction, actorId: string, at: string) {
    await this.assertNotPacking(tx, row.id);
    const control = { ...(row.powerControl ?? emptyControl()) }, old = control.schedule;
    const now = new Date().toISOString();
    control.schedule = { id: old?.status === 'scheduled' ? old.id : randomUUID(), revision: old?.status === 'scheduled' ? old.revision + 1 : 1,
      at, action, triggeredBy: actorId, createdAt: old?.status === 'scheduled' ? old.createdAt : now,
      updatedAt: now, status: 'scheduled', plan };
    return this.adminTx.forClient(tx).saveInstancePowerControl(row.id, row.updatedAt, control);
  }

  async submit(target: PowerTarget, action: PowerAction, actor: Actor, planDigest: string, scheduledAt?: string) {
    const preview = await this.preview(target, action, actor, scheduledAt);
    if (preview.planDigest !== planDigest) throw new ConflictException('实例、来源或预约已变化，请重新预览并确认。');
    const delegated = preview.plans.find(plan => plan.workspaceTiming === 'schedule');
    if (delegated && preview.scheduledAt) {
      const at = preview.scheduledAt;
      return this.withTimingPlan(delegated, actor.id, at, async (tx, row) => {
        if (!matchesPowerPreview(row, delegated, preview.sourceVersions[0])
          || !await this.saveSchedule(tx, row, delegated, action, actor.id, at)) throw new ConflictException('实例或预约已变化，请重新预览。');
        return { status: 'scheduled', items: [{ instanceId: row.id, jobId: null, scheduledAt: at }] };
      });
    }
    const teachingPlan = preview.plans.find(plan => plan.teaching);
    if (teachingPlan) {
      if (!this.teaching || !canAccessAllInstanceOwners(actor) || preview.plans.length !== 1) throw new ForbiddenException('当前账号无权从靶场操作班级单机。');
      const job = await this.teaching.queueRangePower(actor, teachingPlan, action, preview.sourceVersions[0].updatedAt, this);
      return { status: 'accepted', items: [{ instanceId: teachingPlan.instanceId, jobId: job.id, scheduledAt: null }] };
    }
    const versions = new Map(preview.sourceVersions.map(version => [version.id, version]));
    return this.adminTx.withSingleInstanceControlTransaction(async tx => {
      const refreshed = await this.targets(target, actor, undefined, tx), byId = new Map(refreshed.map(row => [row.id, row]));
      const changed = [];
      for (const plan of preview.plans) {
        const row = byId.get(plan.instanceId);
        if (!row || row.status !== 'running' || !matchesPowerPreview(row, plan, versions.get(row.id))) throw new ConflictException('实例来源发生变化。');
        const result = preview.scheduledAt ? await this.saveSchedule(tx, row, plan, action, actor.id, preview.scheduledAt)
          : await this.queueTask(tx, row, plan, action, actor.id);
        if (!result) throw new ConflictException('实例已被其他操作更新，未提交本次任务。');
        changed.push({ instanceId: row.id, jobId: result.job?.id ?? null, scheduledAt: preview.scheduledAt });
      }
      return { status: preview.scheduledAt ? 'scheduled' : 'accepted', items: changed };
    });
  }

  async cancel(target: PowerTarget, actor: Actor, expected: Array<{ instanceId: string; scheduleId: string; revision: number }>) {
    if (!Array.isArray(expected) || !expected.length || expected.length > 99 || new Set(expected.map(row => row.instanceId)).size !== expected.length) throw new BadRequestException('取消预约必须包含准确实例、预约 ID 及版本。');
    const checked = await this.targets(target, actor, 'schedule');
    const scope = this.timingScope(target, checked[0], actor, 'schedule');
    const cancelOne = async (tx: PrismaService, row: RangeInstanceRecord | undefined, item: typeof expected[number]) => {
      const schedule = row?.powerControl?.schedule;
      if (!row || row.id !== item.instanceId || schedule?.status !== 'scheduled' || schedule.id !== item.scheduleId || schedule.revision !== item.revision)
        throw new ConflictException('预约已变化或开始执行，不能报告已取消。');
      const control = { ...row.powerControl!, schedule: { ...schedule, status: 'cancelled' as const, revision: schedule.revision + 1,
        updatedAt: new Date().toISOString(), message: '用户已取消预约' } };
      if (!await this.adminTx.forClient(tx).saveInstancePowerControl(row.id, row.updatedAt, control)) throw new ConflictException('取消预约发生并发冲突，请刷新。');
    };
    if (scope) {
      if (expected.length !== 1) throw new BadRequestException('请选择此单机的预约。');
      await this.teaching!.withWorkspaceTiming(actor.id, scope, target.id, 'schedule',
        (tx, row) => cancelOne(tx, row, expected[0]), { cancel: true, classTiming: target.classTiming });
      return { status: 'cancelled', instanceIds: [target.id] };
    }
    return this.adminTx.withSingleInstanceControlTransaction(async tx => {
      const rows = await this.targets(target, actor, undefined, tx), byId = new Map(rows.map(row => [row.id, row]));
      for (const item of expected) await cancelOne(tx, byId.get(item.instanceId), item);
      return { status: 'cancelled', instanceIds: expected.map(row => row.instanceId) };
    });
  }

  async reconcile(target: PowerTarget, actor: Actor, jobId: string) {
    return this.adminTx.withSingleInstanceControlTransaction(async tx => {
      const rows = await this.targets(target, actor, undefined, tx), job = await tx.provisionJob.findUnique({ where: { id: jobId } }) as unknown as ProvisionJobRecord | null;
      const row = job && rows.find(source => source.id === job.rangeInstanceId);
      if (!row || !job) throw new NotFoundException('原电源任务不存在或不属于此目标。');
      return this.reconcileOriginalPowerJob(tx, row, job);
    });
  }

  async reconcileOriginalPowerJob(db: PrismaService, row: RangeInstanceRecord, job: ProvisionJobRecord) {
    if (!isPowerJob(job) || !job.topologySnapshot?.powerPlan || job.rangeInstanceId !== row.id || job.cloudWorkspaceId !== row.cloudWorkspaceId)
      throw new NotFoundException('原电源任务不存在或不属于此目标。');
    if (active(job)) return { status: 'processing', jobId: job.id };
    if (job.status !== 'failed') return { status: job.status, jobId: job.id };
    if (row.status !== 'running' || row.lastJobId !== job.id || row.powerControl?.jobId !== job.id)
      throw new ConflictException('实例已进入其他操作，不能核验旧任务。');
    const current = await db.provisionJob.findUnique({ where: { id: job.id } }) as unknown as ProvisionJobRecord | null;
    if (current?.status !== 'failed' || current.updatedAt.getTime() !== job.updatedAt.getTime()) throw new ConflictException('原任务已变化，请刷新。');
    await db.provisionJob.update({ where: { id: job.id }, data: { status: 'pending', startedAt: null, finishedAt: null, availableAt: new Date(),
      topologySnapshot: { ...job.topologySnapshot, powerObserveOnly: true } as any } });
    const control: InstancePowerControl = { ...row.powerControl, phase: job.jobType === 'economical_stop' ? 'stopping' : 'starting', error: null };
    if (!await this.adminTx.forClient(db).saveInstancePowerControl(row.id, row.updatedAt, control)) throw new ConflictException('原任务核验发生并发冲突。');
    return { status: 'accepted', jobId: job.id, observeOnly: true };
  }

  async prepareTeachingSingle(id: string, action: PowerAction, teaching: TeachingPowerBinding) {
    const row = await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null;
    if (!row || row.instanceMode !== 'single' || row.teachingAttemptId !== teaching.attemptId
      || row.teachingPaperItemId !== teaching.paperItemId) throw new ConflictException('原教学实例已变化。');
    return this.prepare(row, { kind: 'single', id }, action, null, teaching);
  }

  async prepareWorkspaceSingle(id: string, action: PowerAction, teaching?: TeachingPowerBinding) {
    const row = await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null;
    if (!row || row.instanceMode !== 'single' || (row.teachingAttemptId ?? undefined) !== teaching?.attemptId
      || (row.teachingPaperItemId ?? undefined) !== teaching?.paperItemId) throw new ConflictException('原实例或教学归属已变化。');
    const plan = await this.prepare(row, { kind: 'single', id }, action, null, teaching);
    return { ...plan, workspaceDelegated: true as const };
  }

  async assertNotPacking(db: PrismaDb, id: string) {
    if (await db.packedImageArtifact.findFirst({ where: { sourceRangeInstanceId: id, status: { in: ['pending', 'creating', 'deleting'] } }, select: { id: true } })) {
      throw new ConflictException('实例存在未结束的镜像任务，请等待完成后操作。');
    }
  }

  async queueTask(db: PrismaService, row: RangeInstanceRecord, plan: PowerPlan, action: PowerAction, actorId: string) {
    const control = { ...(row.powerControl ?? emptyControl()) };
    if (control.schedule?.status === 'scheduled') throw new ConflictException('已有未来预约，请先明确修改或取消该预约。');
    if (row.id !== plan.instanceId || row.ownerUserId !== plan.ownerUserId || row.status !== 'running'
      || row.lastJobId !== plan.previousJobId || powerSourceDigest(row) !== plan.sourceDigest)
      throw new ConflictException('原实例已变化。');
    await this.assertNotPacking(db, row.id);
    control.phase = action === 'economical_stop' ? 'stopping' : 'starting';
    control.error = null;
    return this.adminTx.forClient(db).saveInstancePowerControl(row.id, row.updatedAt, control, {
      rangeInstanceId: row.id, jobType: action, triggeredBy: actorId, topologySnapshot: snapshot(plan),
    });
  }

  private async prepare(row: RangeInstanceRecord, target: PowerTarget, action: PowerAction, at: string | null, teaching?: TeachingPowerBinding,
    independentOnly = false): Promise<PowerPlan> {
    if (!teaching && instanceListSource(row) !== 'private') throw new ConflictException('班级实例须通过教学电源操作核对当前作答。');
    const supportedProvider = row.cloudProvider === 'alibaba_cloud' || row.cloudProvider === 'openstack';
    if (row.status !== 'running' || !supportedProvider || !row.ownerUserId || !['opentofu', 'ecs-native'].includes(row.resourceSummary?.mode ?? ''))
      throw new ConflictException('节省停机只支持已创建的阿里云或 OpenStack 存量实例；不支持 dry-run、腾讯云或正在销毁的实例。');
    if (row.expiresAt && row.expiresAt.getTime() <= (at ? Date.parse(at) : Date.now()) + 60_000) throw new ConflictException('操作或预约必须在原到期销毁时间至少一分钟前。');
    const jobs = await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: row.id }, orderBy: { createdAt: 'desc' } }) as unknown as ProvisionJobRecord[];
    if (jobs.some(active)) throw new ConflictException('实例有活动任务，请等待完成后操作。');
    if (row.powerControl?.phase || row.powerControl?.state === 'unknown') throw new ConflictException('上次电源操作尚未确认，请先核验原任务。');
    await this.assertNotPacking(this.prisma, row.id);
    const source = row.instanceMode === 'single' ? row.singleInstanceConfig : row.resourceSummary!.executionContext;
    if (!source?.cloudAccountContextId || !source.cloudAccountUid || !source.regionId) throw new ConflictException('缺少原冻结云账号和地域，不能猜用当前账号。');
    const isOpenStack = row.cloudProvider === 'openstack';
    const plan: PowerPlan = { version: 1, ...(isOpenStack ? { provider: 'openstack' as const } : {}), target, instanceId: row.id, instanceName: row.name, instanceMode: row.instanceMode,
      cloudWorkspaceId: requireCurrentCloudWorkspaceId(), ownerUserId: row.ownerUserId, cloudAccountContextId: source.cloudAccountContextId,
      accountUid: source.cloudAccountUid, regionId: source.regionId, sourceDigest: powerSourceDigest(row), expiresAt: row.expiresAt?.toISOString() ?? null,
      hosts: [], previousJobId: row.lastJobId, ...(teaching ? { teaching } : {}) };
    const account = await this.account(row, plan); await this.cloud.verifyAccount(account);
    const ids = row.resourceSummary!.hostIds ?? {};
    if (!Object.keys(ids).length || row.instanceMode === 'single' && Object.keys(ids).length !== 1) throw new ConflictException('缺少准确的已部署主机清单。');
    const proven = row.instanceMode === 'single' ? await readProvenSingleInstanceIds(this.prisma, row, { independentOnly }) : null;
    const inventories = row.instanceMode === 'range' ? await readPatrolInventories({
      listProvisionJobStepLogs: (jobId) => this.prisma.provisionJobStepLog.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
    }, [row], jobs,
      { provider: row.cloudProvider, accountUid: source.cloudAccountUid, cloudWorkspaceId: plan.cloudWorkspaceId }) : [];
    for (const [nodeId, instanceId] of Object.entries(ids)) {
      const inventory = inventories.find(item => item.context.cloudAccountContextId === source.cloudAccountContextId && item.context.regionId === source.regionId && item.proven.has('ecs:' + instanceId));
      const sourceJobId = row.instanceMode === 'single' ? row.singleInstanceConfig?.opentofuCreateJobId ?? row.singleInstanceConfig?.nativeCreateJobId : inventory?.birthSources.get('ecs:' + instanceId);
      if (!sourceJobId || proven && !proven.has(instanceId) || row.instanceMode === 'range' && !inventory) throw new ConflictException('主机缺少同来源创建证明，不能仅凭标签执行电源操作。');
      const host = await this.cloud.host(account, instanceId), tags = this.cloud.tags(host);
      const tagJobId = isOpenStack ? (tags.PlatformCreateJobId ?? sourceJobId) : tags.PlatformCreateJobId;
      if (!jobs.some(job => job.id === tagJobId && job.rangeInstanceId === row.id && job.cloudWorkspaceId === row.cloudWorkspaceId && ['create', 'retry', 'update'].includes(job.jobType))) throw new Error('POWER_TAG_JOB_UNVERIFIED');
      this.assertTags(row, instanceId, host, plan);
      if (!['Running', 'Stopped'].includes(host.Status)) throw new ConflictException('主机电源正在变化，请稍后重新核验。');
      if (action === 'economical_stop') {
        if (host.Status === 'Stopped' && host.StoppedMode !== 'StopCharging') throw new ConflictException('存在普通停机的主机，请先恢复开机，再明确执行节省停机。');
        await this.cloud.assertEconomicalSupported(account, host);
      }
      if (host.AutoReleaseTime && Date.parse(host.AutoReleaseTime) <= (at ? Date.parse(at) : Date.now()) + 60_000) throw new ConflictException('操作或预约晚于原云端自动释放期限。');
      const disks = await this.cloud.disks(account, instanceId);
      if ((!isOpenStack && !disks.length) || disks.some(disk => disk.InstanceId !== instanceId || !['system', 'data'].includes(disk.Type))) throw new Error('POWER_DISK_BINDINGS_UNVERIFIED');
      const nodes = (row.runtimeTopologyGraph as { nodes?: Array<{ id: string; label?: string }> } | null)?.nodes;
      plan.hosts.push({ nodeId, name: nodes?.find(node => node.id === nodeId)?.label ?? row.name, instanceId, sourceJobId, tagJobId,
        autoReleaseTime: host.AutoReleaseTime ?? null,
        networkDigest: this.cloud.networkDigest(host), diskIds: sorted(disks.map(disk => disk.DiskId)), originalStatus: host.Status, originalStoppedMode: host.StoppedMode ?? null });
    }
    return plan;
  }

  private async account(row: RangeInstanceRecord, plan: PowerPlan) {
    const account = await this.config.getAccountContextById(plan.cloudAccountContextId);
    const expectedProvider = plan.provider ?? 'alibaba_cloud';
    if (account.provider !== expectedProvider || !['alibaba_cloud', 'openstack'].includes(account.provider) || !account.accountUidResolved || account.cloudAccountContextId !== plan.cloudAccountContextId
      || account.accountUid !== plan.accountUid || account.defaultRegion !== plan.regionId || powerSourceDigest(row) !== plan.sourceDigest
      || row.ownerUserId !== plan.ownerUserId || row.cloudWorkspaceId !== plan.cloudWorkspaceId) throw new Error('POWER_SOURCE_ACCOUNT_CHANGED');
    return account;
  }

  private assertTags(row: RangeInstanceRecord, id: string, host: Record<string, any>, plan: PowerPlan, target?: PowerHost) {
    const tags = this.cloud.tags(host);
    if ((plan.provider ?? 'alibaba_cloud') === 'openstack') {
      if (host.InstanceId !== id || tags.RangeInstanceId !== row.id
        || (tags.CreatedBy !== undefined && tags.CreatedBy !== 'cyber-range-platform')
        || (tags.PlatformUserId !== undefined && tags.PlatformUserId !== plan.ownerUserId)
        || (target && tags.PlatformCreateJobId !== undefined && tags.PlatformCreateJobId !== target.tagJobId)) {
        throw new Error('POWER_CLOUD_OWNER_CHANGED');
      }
      return;
    }
    if (host.InstanceId !== id || tags.CreatedBy !== 'cyber-range-platform' || tags.RangeInstanceId !== row.id
      || tags.PlatformUserId !== plan.ownerUserId || target && tags.PlatformCreateJobId !== target.tagJobId) throw new Error('POWER_CLOUD_OWNER_CHANGED');
  }

  async processSchedules(now = new Date()) {
    const rows = await runInSystemCloudWorkspaceScope(() => this.prisma.rangeInstance.findMany({
      where: { AND: [{ powerControl: { path: ['schedule', 'status'], equals: 'scheduled' } }, { OR: [{ status: { not: 'running' } }, { powerControl: { path: ['schedule', 'at'], lte: now.toISOString() } }] }] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }) as unknown as Promise<RangeInstanceRecord[]>);
    for (const row of rows) {
      const expected = row.powerControl?.schedule;
      if (expected?.status !== 'scheduled') continue;
      const { plan } = expected;
      try {
        await runInExecutionCloudWorkspace(this.config, row.cloudWorkspaceId, async () => {
          const queue = async (tx: PrismaService, current: RangeInstanceRecord) => {
            const schedule = current.powerControl?.schedule;
            if (schedule?.status !== 'scheduled' || schedule.id !== expected.id || schedule.revision !== expected.revision) return;
            if (current.status !== 'running' || current.expiresAt && current.expiresAt <= now || powerSourceDigest(current) !== schedule.plan.sourceDigest)
              throw new ConflictException('实例状态、来源或回收时间已变化，预约未执行。');
            if (Date.parse(schedule.at) > now.getTime()) return;
            if (now.getTime() - Date.parse(schedule.at) > 5 * 60_000) throw new ConflictException('预约错过执行窗口（5 分钟），请重新设置。');
            if (!plan.workspaceTiming) {
              const actor = await findVisiblePlatformUserById(tx, schedule.triggeredBy);
              if (!actor || actor.status !== 'active' || actor.role !== 'admin' && actor.id !== current.ownerUserId)
                throw new ForbiddenException('预约创建人的当前权限或状态已失效。');
            }
            if (await tx.provisionJob.findFirst({ where: { rangeInstanceId: current.id, status: { in: ['pending', 'running'] } }, select: { id: true } })
              || await tx.packedImageArtifact.findFirst({ where: { sourceRangeInstanceId: current.id, status: { in: ['pending', 'creating', 'deleting'] } }, select: { id: true } })) return;
            const action = schedule.action ?? 'economical_stop';
            if (action !== 'economical_stop' && action !== 'resume') throw new ConflictException('预约动作无效。');
            const control: InstancePowerControl = { ...current.powerControl!, phase: action === 'resume' ? 'starting' : 'stopping',
              schedule: { ...schedule, status: 'queued', updatedAt: now.toISOString() } };
            await this.adminTx.forClient(tx).saveInstancePowerControl(current.id, current.updatedAt, control, { rangeInstanceId: current.id,
              jobType: action, triggeredBy: schedule.triggeredBy, topologySnapshot: snapshot(schedule.plan) });
          };
          if (plan.workspaceTiming === 'schedule') {
            if (Date.parse(expected.at) <= now.getTime() && now.getTime() - Date.parse(expected.at) <= 5 * 60_000
              && await this.prisma.provisionJob.findFirst({ where: { rangeInstanceId: row.id, status: { in: ['pending', 'running'] } }, select: { id: true } })) return;
            await this.withTimingPlan(plan, expected.triggeredBy, expected.at, queue);
          } else {
            await this.adminTx.withSingleInstanceControlTransaction(async tx => {
              const current = await tx.rangeInstance.findUnique({ where: { id: row.id } }) as unknown as RangeInstanceRecord | null;
              if (current) await queue(tx, current);
            });
          }
        }, { provider: plan.provider ?? 'alibaba_cloud', accountUid: plan.accountUid });
      } catch (error) {
        if (error instanceof ConflictException && error.message.includes('实例操作正在执行') && now.getTime() - Date.parse(expected.at) <= 5 * 60_000) continue;
        await runInSystemCloudWorkspaceScope(async () => {
          const current = await this.prisma.rangeInstance.findUnique({ where: { id: row.id } }) as unknown as RangeInstanceRecord | null, schedule = current?.powerControl?.schedule;
          if (!current || schedule?.status !== 'scheduled' || schedule.id !== expected.id || schedule.revision !== expected.revision) return;
          await this.adminTx.saveInstancePowerControl(current.id, current.updatedAt, { ...current.powerControl!, schedule: { ...schedule,
            status: 'failed', message: error instanceof ConflictException || error instanceof ForbiddenException ? error.message : '预约账号或工作空间不可执行，请核对原账号和权限。', updatedAt: now.toISOString() } });
        });
      }
    }
  }

  async execute(job: ProvisionJobRecord, assertClaim: () => Promise<void>, observeOnly = false) {
    const plan = job.topologySnapshot?.powerPlan;
    if (!isPowerJob(job) || !plan || plan.version !== 1) throw new Error('POWER_PLAN_MISSING');
    const row = await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    if (!row || row.status !== 'running' || row.lastJobId !== job.id || row.powerControl?.jobId !== job.id
      || plan.expiresAt && Date.parse(plan.expiresAt) <= Date.now()) throw new Error('POWER_SOURCE_CHANGED_OR_EXPIRED');
    if (instanceListSource(row) !== 'private' && !plan.teaching) throw new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED');
    if (!observeOnly) await this.assertExecutionActor(job, row, plan);
    const account = await this.account(row, plan); await this.cloud.verifyAccount(account);
    const facts: Record<string, PowerHostFact> = {}, failures: string[] = [];
    let waiting = false;
    for (const target of plan.hosts) {
      await assertClaim();
      let host = await this.cloud.host(account, target.instanceId);
      this.assertTags(row, target.instanceId, host, plan, target);
      if (this.cloud.networkDigest(host) !== target.networkDigest) throw new Error('POWER_NETWORK_OR_DEADLINE_CHANGED');
      const disks = await this.cloud.disks(account, target.instanceId);
      if (JSON.stringify(sorted(disks.map(disk => disk.DiskId))) !== JSON.stringify(target.diskIds) || disks.some(disk => disk.InstanceId !== target.instanceId)) throw new Error('POWER_DISK_BINDINGS_CHANGED');
      const desired = job.jobType === 'economical_stop' ? host.Status === 'Stopped' && host.StoppedMode === 'StopCharging' : this.cloud.runningReady(host);
      const steps = await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } }) as unknown as ProvisionJobStepLogRecord[];
      const intent = steps.find(step => step.stepName === 'power_intent:' + target.nodeId);
      const rejected = steps.find(step => step.stepName === 'power_rejected:' + target.nodeId);
      if (!desired && !intent && !observeOnly && !(job.jobType === 'resume' && host.Status === 'Running')) {
        if (row.powerControl?.schedule?.jobId === job.id && Date.now() - Date.parse(row.powerControl.schedule.at) > 5 * 60_000) throw new Error('POWER_SCHEDULE_WINDOW_MISSED');
        if (job.jobType === 'economical_stop') await this.cloud.assertEconomicalSupported(account, host);
        if (host.Status !== (job.jobType === 'economical_stop' ? 'Running' : 'Stopped')) throw new Error('POWER_HOST_TRANSITION_UNVERIFIED');
        await this.assertNativeAllowed(job, plan, host);
        await this.step(job, 'power_intent:' + target.nodeId, 'succeeded', '已持久记录本主机唯一电源请求意图；未知结果只观察原实例，不自动重发。');
        await assertClaim();
        await this.assertNativeAllowed(job, plan, host);
        try {
          const dispatch = () => job.jobType === 'economical_stop' ? this.cloud.stopEconomical(account, target.instanceId) : this.cloud.start(account, target.instanceId);
          const receipt = plan.workspaceTiming === 'schedule' ? await this.dispatchScheduled(job, row, plan, dispatch)
            : plan.teaching || plan.workspaceDelegated ? await this.teaching!.dispatchPower(job, plan, dispatch) : await dispatch();
          await this.step(job, 'power_receipt:' + target.nodeId, 'succeeded', JSON.stringify(receipt));
        } catch (error) {
          const known = error instanceof AliyunImageRpcError && error.cloudStatus >= 400 && error.cloudStatus < 500 && Boolean(error.requestId)
            || error instanceof NodeResetCloudError && error.rejected
            || error instanceof OpenStackRequestError && error.status >= 400 && error.status < 500;
          await this.step(job, (known ? 'power_rejected:' : 'power_unconfirmed:') + target.nodeId, 'failed', this.failure(error));
        }
        host = await this.cloud.host(account, target.instanceId);
      }
      facts[target.nodeId] = this.cloud.fact(host);
      const complete = job.jobType === 'economical_stop' ? host.Status === 'Stopped' && host.StoppedMode === 'StopCharging' : this.cloud.runningReady(host);
      if (complete) {
        if (this.cloud.networkDigest(host) !== target.networkDigest) throw new Error('POWER_NETWORK_OR_DEADLINE_CHANGED');
        const retained = await this.cloud.disks(account, target.instanceId);
        if (JSON.stringify(sorted(retained.map(disk => disk.DiskId))) !== JSON.stringify(target.diskIds) || retained.some(disk => disk.InstanceId !== target.instanceId)) throw new Error('POWER_DISK_BINDINGS_CHANGED');
      }
      if (complete) await this.step(job, 'power_verified:' + target.nodeId, 'succeeded', job.jobType === 'economical_stop' ? '已核验 Stopped + StopCharging；实例、磁盘和私网身份保留。' : '已核验原 ECS 恢复 Running。');
      else if (job.jobType === 'economical_stop' && host.Status === 'Stopped') failures.push(target.name + '：已停止但未返回 StopCharging，不能确认节省停机。');
      else if (rejected) failures.push(target.name + '：' + rejected.message);
      else waiting = true;
    }
    const firstIntent = (await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } })).find(step => step.stepName.startsWith('power_intent:'));
    const timedOut = Date.now() - (firstIntent?.createdAt ?? job.createdAt).getTime() > 10 * 60_000;
    const control: InstancePowerControl = { ...(row.powerControl ?? emptyControl()), jobId: job.id, checkedAt: new Date().toISOString(), hosts: facts,
      state: Object.values(facts).every(fact => fact.status === 'Running') ? 'running'
        : Object.values(facts).every(fact => fact.status === 'Stopped' && fact.stoppedMode === 'StopCharging') ? 'economical_stopped'
        : Object.values(facts).every(fact => fact.status === 'Stopped') ? 'stopped_standard' : 'partial',
      ...(waiting && !timedOut ? { phase: job.jobType === 'economical_stop' ? 'stopping' as const : 'starting' as const } : { phase: undefined }),
      error: failures.length ? failures.join('\n') : timedOut ? '电源请求结果尚未确认，不能自动重发；请核验原任务。' : null };
    if (waiting && timedOut) control.state = 'unknown';
    const pending = !observeOnly && waiting && !timedOut && !failures.length;
    const failed = failures.length > 0 || Boolean(timedOut && waiting) || observeOnly && waiting;
    if (observeOnly && waiting) {
      control.error = '原任务目标状态仍未完整确认；本次仅核验，未补发任何停机或开机请求。';
      if (firstIntent) control.state = 'unknown';
    }
    if (!pending) delete control.phase;
    if (control.schedule?.jobId === job.id) control.schedule = { ...control.schedule, status: pending ? 'queued' : failed ? 'failed' : 'succeeded', ...(control.error ? { message: control.error } : {}) };
    await assertClaim();
    const updated = await this.adminTx.updateInstancePowerForClaim(job.id, job.startedAt!, this.sourceUpdate(row, control),
      pending ? { status: 'pending', availableAt: new Date(Date.now() + 5000), startedAt: null, errorSummary: null }
        : { status: failed ? 'failed' : 'succeeded', finishedAt: new Date(), errorSummary: control.error });
    if (!updated) throw new Error('POWER_CLAIM_LOST');
    return { pending, failed };
  }

  private async assertNativeAllowed(job: ProvisionJobRecord, plan: PowerPlan, host: Record<string, any>) {
    const current = await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    if (!current || current.status !== 'running' || current.lastJobId !== job.id || current.powerControl?.jobId !== job.id
      || powerSourceDigest(current) !== plan.sourceDigest || current.expiresAt && current.expiresAt.getTime() <= Date.now()
      || host.AutoReleaseTime && Date.parse(host.AutoReleaseTime) <= Date.now()) throw new Error('POWER_SOURCE_CHANGED_OR_EXPIRED');
    await this.assertExecutionActor(job, current, plan);
  }

  private async assertExecutionActor(job: ProvisionJobRecord, row: RangeInstanceRecord, plan: PowerPlan) {
    if (plan.workspaceTiming === 'schedule') {
      await this.dispatchScheduled(job, row, plan);
      return;
    }
    if (plan.teaching || plan.workspaceDelegated) {
      if (!this.teaching) throw new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED');
      await this.teaching.dispatchPower(job, plan);
      return;
    }
    const actor = await findVisiblePlatformUserById(this.prisma, job.triggeredBy);
    if (!actor || actor.status !== 'active' || actor.role !== 'admin' && actor.id !== row.ownerUserId) throw new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED');
  }

  private async dispatchScheduled<T>(job: ProvisionJobRecord, row: RangeInstanceRecord, plan: PowerPlan, send?: () => Promise<T>) {
    const schedule = row.powerControl?.schedule;
    if (schedule?.status !== 'queued' || schedule.jobId !== job.id || schedule.triggeredBy !== job.triggeredBy
      || (schedule.action ?? 'economical_stop') !== job.jobType) throw new ConflictException('预约与原作业不符。');
    return this.dispatchTiming(plan, job, schedule.at, send);
  }

  async dispatchTiming<T>(plan: PowerPlan, job: ProvisionJobRecord, at: string, send?: () => Promise<T>) {
    let flight: Promise<T> | undefined;
    await this.withTimingPlan(plan, job.triggeredBy, at, async () => {
      if (send) {
        flight = send();
        void flight.catch(() => undefined);
      }
    }, job);
    return flight;
  }

  private sourceUpdate(row: RangeInstanceRecord, control: InstancePowerControl): UpdateRangeInstanceInput {
    const input: UpdateRangeInstanceInput = { powerControl: control };
    if (row.instanceMode === 'single' && row.accessEntry) {
      const fact = control.hosts?.[row.singleInstanceConfig?.hostKey ?? ''];
      if (fact) {
        const username = row.runtimeCredentials?.[row.singleInstanceConfig!.hostKey]?.username;
        input.accessEntry = { ...row.accessEntry, publicIp: fact.publicIp, ssh: fact.publicIp && username && username !== 'Administrator' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(username) ? 'ssh ' + username + '@' + fact.publicIp : null };
      }
    }
    return input;
  }

  async fail(job: ProvisionJobRecord, error: unknown, assertClaim: () => Promise<void>) {
    await assertClaim();
    const row = await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    if (!row) return;
    const message = this.failure(error), hasIntent = (await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } })).some(step => step.stepName.startsWith('power_intent:'));
    const control: InstancePowerControl = { ...(row.powerControl ?? emptyControl()), phase: undefined, state: hasIntent ? 'unknown' : row.powerControl?.state ?? 'running', error: message };
    delete control.phase;
    if (control.schedule?.jobId === job.id) control.schedule = { ...control.schedule, status: 'failed', message };
    await this.adminTx.updateInstancePowerForClaim(job.id, job.startedAt!, { powerControl: control }, { status: 'failed', finishedAt: new Date(), errorSummary: message });
  }

  failure(error: unknown) {
    if (error instanceof ConflictException || error instanceof ForbiddenException) return error.message;
    if (error instanceof AliyunImageRpcError) return '阿里云 ' + error.action + '：' + (error.cloudCode ?? 'UNKNOWN') + (error.requestId ? '；请求 ID ' + error.requestId : '；未取得官方回执');
    if (error instanceof NodeResetCloudError) {
      const vendor = ['ShelveServer', 'StopServer', 'StartServer', 'GetServer', 'ListPorts'].includes(error.action) ? 'OpenStack' : '阿里云';
      return vendor + ' ' + error.action + '：' + error.code + (error.requestId ? '；请求 ID ' + error.requestId : '；结果未确认');
    }
    if (error instanceof OpenStackRequestError) {
      return 'OpenStack ' + (error.operation ?? 'compute') + '：' + error.code + (error.requestId ? '；请求 ID ' + error.requestId : '；结果未确认');
    }
    const reasons: Record<string, string> = {
      POWER_REQUIRES_POSTPAID_VPC: '节省停机仅适用于按量付费 VPC 实例。', POWER_INSTANCE_TYPE_UNVERIFIED: '规格元数据不完整，无法确认节省停机条件。',
      POWER_LOCAL_OR_PERSISTENT_MEMORY_UNSUPPORTED: '本地盘或持久内存规格不支持节省停机。', POWER_TAG_JOB_UNVERIFIED: '缺少原创建作业的云标签来源证明。',
      POWER_SOURCE_ACCOUNT_CHANGED: '原冻结账号、地域、owner 或已部署资源身份发生变化。', POWER_ACTOR_NO_LONGER_AUTHORIZED: '任务创建人的当前权限或状态失效。',
      POWER_DISK_BINDINGS_CHANGED: '原磁盘挂载关系发生变化，未继续操作。', POWER_NETWORK_OR_DEADLINE_CHANGED: '私网、网卡或云端自动释放时间发生变化。',
      POWER_CLOUD_OWNER_CHANGED: '云端主机归属或创建来源不匹配。', POWER_SCHEDULE_WINDOW_MISSED: '预约错过 5 分钟执行窗口，未执行启停。',
      POWER_SOURCE_CHANGED_OR_EXPIRED: '实例已进入其他操作或已到期，不再执行电源动作。', POWER_RECEIPT_UNVERIFIED: '未取得可验证的官方回执，请核验原任务。',
    };
    if (error instanceof Error && /^POWER_[A-Z_]+$/.test(error.message)) return error.message + (reasons[error.message] ? '：' + reasons[error.message] : '：来源或请求未完整核验，未继续操作。');
    return '电源操作核验未完成；原实例、来源和请求材料保留，不自动重发或重建。';
  }

  private async step(job: ProvisionJobRecord, name: string, status: 'succeeded' | 'failed', message: string) {
    if ((await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } })).some(step => step.stepName === name && step.status === status)) return;
    await this.prisma.provisionJobStepLog.create({ data: { jobId: job.id, stepName: name, status, message, startedAt: new Date(), finishedAt: new Date() } });
  }
}

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { CloudProvider, HostCloudReleaseDeadline, ProvisionJobRecord, RangeInstanceRecord } from './admin-record.types';
import { PrismaService } from '../database/prisma.service';
import { AdminTransactionsService, findVisiblePlatformUserById } from '../database/admin-transactions.service';
import { appendOperationAuditEventQuery } from '../database/admin-queries';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { SystemConfigService } from './system-config.service';
import { InstancePowerService } from './instance-power.service';
import { InstancePowerCloudClient } from './instance-power-cloud';
import { matchesPowerPreview, powerHash, powerSourceDigest, powerSourceVersion, type PowerPlan, type PowerTarget, type TeachingPowerBinding } from './instance-power-types';
import { AliyunImageRpcError } from './aliyun-image-rpc';
import { NodeResetCloudError } from './range-node-reset-cloud.client';
import { EXPIRY_WARNINGS, type ExpiryPlan } from './instance-expiry-types';
import { ALIBABA_MAX_RELEASE_DELAY_MS, assertPlatformExpirationSupportsCloudDeadline } from '../provisioning/cloud-release-deadlines';
import { assertPrivateInstanceUse } from './instance-list-source';
import { getCurrentCloudWorkspaceScope, requireCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';

type Actor = Pick<SessionUserProfile, 'id' | 'role'>;
const active = (job: ProvisionJobRecord) => ['pending', 'running'].includes(job.status);
const snapshot = (expiryPlan: ExpiryPlan) => ({ draftRevision: 0, topologyGraph: {}, topologySpec: {}, scenarioTemplateSpec: {},
  compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: '', expiryPlan });

@Injectable()
export class InstanceExpiryService {
  private readonly adminTx: AdminTransactionsService;
  constructor(private readonly prisma: PrismaService,
    private readonly power: InstancePowerService, private readonly config: SystemConfigService,
    private readonly cloud: InstancePowerCloudClient, @Optional() adminTx?: AdminTransactionsService) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  private listExpiryJobs(instanceIds: string[], filter: { status?: ProvisionJobRecord['status']; delegatedActorId?: string; take?: number } = {}) {
    return this.prisma.provisionJob.findMany({
      where: {
        rangeInstanceId: { in: instanceIds }, jobType: 'change_expiry', status: filter.status,
        ...(filter.delegatedActorId !== undefined ? { triggeredBy: filter.delegatedActorId, topologySnapshot: { path: ['expiryPlan', 'workspaceTiming'], equals: 'expiry' } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: filter.take,
    }) as unknown as Promise<ProvisionJobRecord[]>;
  }

  validateTime(value: unknown, checkFuture = true, provider: CloudProvider = 'alibaba_cloud'): string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      || !Number.isFinite(Date.parse(value))) throw new BadRequestException('回收时间必须是带时区的有效日期。');
    const date = new Date(value);
    const calendar = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?/)!;
    const local = calendar[1] + ':' + (calendar[2] ?? '00');
    if (new Date(local + 'Z').toISOString().slice(0, 19) !== local) throw new BadRequestException('回收时间包含无效日期。');
    if (!checkFuture) return date.toISOString();
    if (provider === 'openstack') {
      if (date.getTime() <= Date.now()) throw new BadRequestException('新回收时间必须晚于当前时间。');
      if (date.getTime() - Date.now() > ALIBABA_MAX_RELEASE_DELAY_MS) throw new BadRequestException('回收时间不能超过允许上限（1095 天）。');
      return date.toISOString();
    }
    if (date.getTime() < Date.now() + 30 * 60_000) throw new BadRequestException('新回收时间需至少在 30 分钟后，为云端同步预留时间。');
    try { assertPlatformExpirationSupportsCloudDeadline('alibaba_cloud', value); }
    catch { throw new BadRequestException('回收时间过远，需为云端自动释放预留余量，不能超过 1095 天。'); }
    return date.toISOString();
  }

  async list(target: PowerTarget, actor: Actor) {
    const rows = await this.power.targets(target, actor, 'expiry');
    const delegated = this.power.timingScope(target, rows[0], actor, 'expiry');
    const jobs = await this.listExpiryJobs(rows.map(row => row.id), { take: 100, delegatedActorId: delegated ? actor.id : undefined });
    return { instances: rows.map(row => ({ id: row.id, name: row.name, status: row.status, expiresAt: row.expiresAt })),
      jobs: jobs.map(job => ({ id: job.id, instanceId: job.rangeInstanceId, status: job.status,
        previousExpiresAt: job.topologySnapshot?.expiryPlan?.expiresAt, requestedExpiresAt: job.topologySnapshot?.expiryPlan?.requestedExpiresAt,
        createdAt: job.createdAt, error: target.classTiming && job.errorSummary ? '回收改期作业待核验。' : job.errorSummary })), warnings: EXPIRY_WARNINGS };
  }

  private assertWritableWorkspace() {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.isReadOnly) {
      throw new ForbiddenException('当前云账号工作空间为只读状态，禁止修改实例回收时间。');
    }
  }

  async preview(target: PowerTarget, actor: Actor, expiresAt: string) {
    this.assertWritableWorkspace();
    const rows = await this.power.targets(target, actor, 'expiry');
    const provider: CloudProvider = rows[0]?.cloudProvider ?? 'alibaba_cloud';
    const at = this.validateTime(expiresAt, true, provider);
    const candidates = rows.filter(row => !['destroyed', 'create_failed'].includes(row.status));
    if (provider === 'openstack') {
      return this.previewOpenStack(target, actor, rows, candidates, at);
    }
    const jobs = await this.listExpiryJobs(candidates.map(row => row.id), { status: 'failed' });
    for (const row of candidates) {
      if (!this.power.timingScope(target, row, actor, 'expiry')) assertPrivateInstanceUse(row, '修改回收时间');
      if (!row.expiresAt || row.expiresAt.getTime() <= Date.now() + 5 * 60_000) throw new ConflictException('实例已到期或距原回收时间不足 5 分钟，不能再改期。');
      if (row.powerControl?.schedule?.status === 'scheduled') throw new ConflictException('已有启停预约，请先取消预约，修改回收时间后重新预约。');
      for (const job of jobs.filter(job => job.rangeInstanceId === row.id)) {
        const steps = await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } });
        if (steps.some(step => step.stepName.startsWith('expiry_intent:') && !steps.some(other =>
          ['expiry_verified:', 'expiry_rejected:'].some(prefix => other.stepName === prefix + step.stepName.slice('expiry_intent:'.length)))))
          throw new ConflictException('上次回收时间修改结果待核验，请先核验原任务，不能重复提交。');
      }
    }
    // Reuse the same read-only ownership, account, host and active-operation checks as power control.
    const source = await this.power.preview(target, 'resume', actor, undefined, at);
    const cloudReleaseAt = new Date(Math.ceil((Date.parse(at) + 5 * 60_000) / 60_000) * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const plans: ExpiryPlan[] = source.plans.filter(plan => plan.expiresAt !== at).map(plan => ({ ...plan, requestedExpiresAt: at,
      effectiveExpiresAt: new Date(Math.min(Date.parse(plan.expiresAt!), Date.parse(at))).toISOString(), cloudReleaseAt }));
    if (!plans.length) throw new ConflictException('所选实例已是该回收时间，无需重复修改。');
    const skipped = [...source.skipped, ...source.plans.filter(plan => plan.expiresAt === at).map(plan => ({ id: plan.instanceId, name: plan.instanceName, reason: '回收时间未变化' }))];
    const planDigest = powerHash({ target, at, plans, sourceVersions: source.sourceVersions });
    return { target, expiresAt: at, planDigest, plans, sourceVersions: source.sourceVersions, skipped, warnings: EXPIRY_WARNINGS };
  }

  async submit(target: PowerTarget, actor: Actor, expiresAt: string, digest: string) {
    this.assertWritableWorkspace();
    const preview = await this.preview(target, actor, expiresAt);
    if (preview.planDigest !== digest) throw new ConflictException('实例或时间已变化，请重新预览并确认。');
    const versions = new Map(preview.sourceVersions.map(version => [version.id, version]));
    const queue = async (tx: PrismaService, plan: ExpiryPlan, row: RangeInstanceRecord | null) => {
      if (!row || !matchesPowerPreview(row, plan, versions.get(row.id))) throw new ConflictException('实例已变化，本批次未提交。');
      if (row.powerControl?.schedule?.status === 'scheduled') throw new ConflictException('已有启停预约，请先取消预约，修改回收时间后重新预约。');
      await this.power.assertNotPacking(tx, row.id);
      const txAdmin = this.adminTx.forClient(tx);
      if (plan.provider === 'openstack') {
        const now = new Date();
        const nextExpiresAt = new Date(plan.requestedExpiresAt);
        const acceptedPlan = { ...plan, sourceDigest: powerSourceDigest({ ...row, expiresAt: nextExpiresAt }) };
        const job = await txAdmin.queueInstanceExpiryJob(row.id, row.updatedAt, {
          rangeInstanceId: row.id,
          jobType: 'change_expiry',
          triggeredBy: actor.id,
          topologySnapshot: snapshot(acceptedPlan),
        }, nextExpiresAt);
        if (!job) throw new ConflictException('实例已有其他操作，本批次未提交。');
        await tx.provisionJob.update({ where: { id: job.id }, data: { status: 'succeeded', startedAt: now, finishedAt: now, errorSummary: null } });
        await tx.provisionJobStepLog.create({
          data: {
            jobId: job.id,
            stepName: 'expiry_db_only_updated',
            status: 'succeeded',
            message: `OpenStack 私有云实例无云端定时释放器，已直接更新平台回收时间为 ${plan.requestedExpiresAt}，到期由平台定时触发 OpenTofu destroy。`,
            startedAt: now,
            finishedAt: now,
          },
        });
        await appendOperationAuditEventQuery(tx, {
          cloudWorkspaceId: plan.cloudWorkspaceId,
          operationId: job.id,
          requestId: job.id,
          actorUserId: actor.id,
          source: 'web',
          toolName: 'instance_expiry_openstack',
          phase: 'succeeded',
          targetType: 'range_instance',
          targetId: row.id,
          jobId: job.id,
          sanitizedInput: {
            provider: 'openstack',
            mode: 'db_only',
            previousExpiresAt: plan.expiresAt,
            requestedExpiresAt: plan.requestedExpiresAt,
          },
        });
        return { instanceId: row.id, jobId: job.id };
      }
      const acceptedPlan = { ...plan, sourceDigest: powerSourceDigest({ ...row, expiresAt: new Date(plan.effectiveExpiresAt) }) };
      const job = await txAdmin.queueInstanceExpiryJob(row.id, row.updatedAt, { rangeInstanceId: row.id, jobType: 'change_expiry',
        triggeredBy: actor.id, topologySnapshot: snapshot(acceptedPlan) }, new Date(plan.effectiveExpiresAt));
      if (!job) throw new ConflictException('实例已有其他操作，本批次未提交。');
      return { instanceId: row.id, jobId: job.id };
    };
    const delegated = preview.plans.find(plan => plan.workspaceTiming === 'expiry');
    if (delegated) {
      const item = await this.power.withTimingPlan(delegated, actor.id, expiresAt, (tx, row) => queue(tx, delegated, row));
      return { status: 'accepted', items: [item] };
    }
    return this.adminTx.withSingleInstanceControlTransaction(async tx => {
      const items = [];
      for (const plan of preview.plans) {
        items.push(await queue(tx, plan, await tx.rangeInstance.findUnique({ where: { id: plan.instanceId } }) as unknown as RangeInstanceRecord | null));
      }
      return { status: 'accepted', items };
    });
  }

  async verify(target: PowerTarget, actor: Actor, jobId: string) {
    const checked = await this.power.targets(target, actor, 'expiry');
    if (this.power.timingScope(target, checked[0], actor, 'expiry')) {
      const job = await this.prisma.provisionJob.findUnique({ where: { id: jobId } }) as unknown as ProvisionJobRecord | null, plan = job?.topologySnapshot?.expiryPlan;
      if (!job || job.rangeInstanceId !== target.id || job.jobType !== 'change_expiry' || job.triggeredBy !== actor.id
        || plan?.workspaceTiming !== 'expiry' || Boolean(target.classTiming) !== Boolean(plan.target.classTiming)) throw new NotFoundException('原回收时间任务不存在。');
      if (active(job) || job.status === 'succeeded') return { status: job.status, jobId };
      return this.power.withTimingPlan(plan, actor.id, plan.requestedExpiresAt, async (tx, row) => {
        if (row.lastJobId !== job.id || !await this.adminTx.forClient(tx).requeueInstanceExpiryJob(job.id, row.updatedAt, job.updatedAt))
          throw new ConflictException('原任务或实例已变化，请刷新。');
        return { status: 'accepted', jobId, observeOnly: true };
      });
    }
    return this.adminTx.withSingleInstanceControlTransaction(async (tx, txAdmin) => {
      const rows = await this.power.targets(target, actor, undefined, tx), job = await tx.provisionJob.findUnique({ where: { id: jobId } }) as unknown as ProvisionJobRecord | null;
      const row = rows.find(row => row.id === job?.rangeInstanceId);
      if (!row || !job || job.jobType !== 'change_expiry' || !job.topologySnapshot?.expiryPlan) throw new NotFoundException('原回收时间任务不存在。');
      if (active(job) || job.status === 'succeeded') return { status: job.status, jobId };
      if (row.lastJobId !== job.id || row.status !== 'running' || powerSourceDigest(row) !== job.topologySnapshot.expiryPlan.sourceDigest)
        throw new ConflictException('实例已进入其他操作，不能核验旧任务。');
      if (!await txAdmin.requeueInstanceExpiryJob(job.id, row.updatedAt, job.updatedAt)) throw new ConflictException('原任务或实例已变化，请刷新。');
      return { status: 'accepted', jobId, observeOnly: true };
    });
  }

  async execute(job: ProvisionJobRecord, assertClaim: () => Promise<void>) {
    this.assertWritableWorkspace();
    const plan = job.topologySnapshot?.expiryPlan;
    if (!plan || job.jobType !== 'change_expiry') throw new Error('EXPIRY_PLAN_MISSING');
    const row = await this.source(job, plan);
    if (plan.workspaceTiming !== 'expiry') assertPrivateInstanceUse(row, '修改回收时间');
    if (plan.provider === 'openstack') {
      await assertClaim();
      this.validateTime(plan.requestedExpiresAt, true, 'openstack');
      const now = new Date();
      await this.step(job, 'expiry_db_only_updated', 'succeeded', `OpenStack 私有云实例已直接更新平台回收时间为 ${plan.requestedExpiresAt}（纯 DB 更新，不调用公有云定时 API）。`);
      const finishOpenStack = async (tx: PrismaService) => {
        const updated = await this.adminTx.forClient(tx).updateInstancePowerForClaim(
          job.id,
          job.startedAt!,
          { expiresAt: new Date(plan.requestedExpiresAt) },
          { status: 'succeeded', finishedAt: now, errorSummary: null },
        );
        if (updated) {
          await appendOperationAuditEventQuery(tx, {
            cloudWorkspaceId: plan.cloudWorkspaceId,
            operationId: job.id,
            requestId: job.id,
            actorUserId: job.triggeredBy,
            source: 'system',
            toolName: 'instance_expiry_openstack',
            phase: 'succeeded',
            targetType: 'range_instance',
            targetId: row.id,
            jobId: job.id,
            sanitizedInput: {
              provider: 'openstack',
              mode: 'db_only',
              previousExpiresAt: plan.expiresAt,
              requestedExpiresAt: plan.requestedExpiresAt,
            },
          });
        }
        return updated;
      };
      const changed = plan.workspaceTiming === 'expiry'
        ? await this.power.withTimingPlan(plan, job.triggeredBy, plan.requestedExpiresAt, finishOpenStack, job)
        : await finishOpenStack(this.prisma);
      if (!changed) throw new Error('EXPIRY_CLAIM_LOST');
      return;
    }
    const account = await this.config.getAccountContextById(plan.cloudAccountContextId);
    if (account.provider !== 'alibaba_cloud' || !account.accountUidResolved || account.cloudAccountContextId !== plan.cloudAccountContextId
      || account.accountUid !== plan.accountUid || account.defaultRegion !== plan.regionId) throw new ConflictException('原云账号或地域已变化，未继续修改回收时间。');
    await this.cloud.verifyAccount(account);
    let waiting = false;
    for (const target of plan.hosts) {
      await assertClaim();
      await this.source(job, plan);
      let host = await this.cloud.host(account, target.instanceId);
      const assertHost = () => {
        const tags = this.cloud.tags(host);
        if (host.InstanceId !== target.instanceId || tags.CreatedBy !== 'cyber-range-platform' || tags.RangeInstanceId !== row.id
          || tags.PlatformUserId !== plan.ownerUserId || tags.PlatformCreateJobId !== target.tagJobId
          || this.cloud.networkDigest({ ...host, AutoReleaseTime: target.autoReleaseTime }) !== target.networkDigest)
          throw new ConflictException('主机来源或网络身份已变化，未继续修改回收时间。');
      };
      assertHost();
      const steps = await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } });
      const intent = steps.some(step => step.stepName === 'expiry_intent:' + target.nodeId);
      if (Date.parse(host.AutoReleaseTime ?? '') !== Date.parse(plan.cloudReleaseAt) && !intent && !job.topologySnapshot?.expiryObserveOnly) {
        if (Date.parse(host.AutoReleaseTime ?? '') !== Date.parse(target.autoReleaseTime ?? '')
          && (host.AutoReleaseTime || target.autoReleaseTime)) throw new ConflictException('云端回收时间已被其他操作修改，请重新核对。');
        if (Date.parse(plan.cloudReleaseAt) < Date.now() + 31 * 60_000) throw new ConflictException('任务等待过久，已不足云端修改时间窗口；请刷新后重新设置。');
        await this.step(job, 'expiry_intent:' + target.nodeId, 'succeeded', '已记录本主机的改期请求；结果未知时仅核验，不重复发送。');
        await assertClaim();
        await this.source(job, plan);
        try {
          const send = () => this.cloud.modifyReleaseTime(account, target.instanceId, plan.cloudReleaseAt);
          const receipt = plan.workspaceTiming === 'expiry' ? await this.power.dispatchTiming(plan, job, plan.requestedExpiresAt, send) : await send();
          await this.step(job, 'expiry_receipt:' + target.nodeId, 'succeeded', JSON.stringify(receipt));
        } catch (error) {
          const rejected = error instanceof AliyunImageRpcError && error.cloudStatus >= 400 && error.cloudStatus < 500 && Boolean(error.requestId);
          await this.step(job, (rejected ? 'expiry_rejected:' : 'expiry_unconfirmed:') + target.nodeId, 'failed', this.failure(error));
          if (rejected) throw new ConflictException(this.failure(error));
        }
        host = await this.cloud.host(account, target.instanceId);
        assertHost();
      }
      if (Date.parse(host.AutoReleaseTime ?? '') === Date.parse(plan.cloudReleaseAt)) {
        await this.step(job, 'expiry_verified:' + target.nodeId, 'succeeded', '已核验原 ECS 的云端释放时间：' + plan.cloudReleaseAt);
      } else waiting = true;
    }
    await assertClaim();
    const current = await this.source(job, plan);
    if (waiting) {
      if (job.topologySnapshot?.expiryObserveOnly || Date.now() - job.createdAt.getTime() > 5 * 60_000)
        throw new ConflictException('云端回收时间未全部确认；保留较早的平台回收时间，请核验原任务。');
      await this.adminTx.updateInstancePowerForClaim(job.id, job.startedAt!, {}, { status: 'pending', startedAt: null, availableAt: new Date(Date.now() + 5000) });
      return;
    }
    const deadlines = { ...current.resourceSummary?.cloudReleaseDeadlines };
    for (const host of plan.hosts) {
      const prior = deadlines[host.nodeId] ?? current.singleInstanceConfig?.cloudReleaseDeadline;
      deadlines[host.nodeId] = { provider: 'alibaba_cloud', platformExpiresAt: plan.requestedExpiresAt,
        creationPhaseStartedAt: prior?.creationPhaseStartedAt ?? current.createdAt.toISOString(), sourceProvisionJobId: host.sourceJobId,
        cloudReleaseAt: plan.cloudReleaseAt, instanceId: host.instanceId, status: 'verified',
        verifiedAt: new Date().toISOString(), lastCheckedAt: new Date().toISOString() } satisfies HostCloudReleaseDeadline;
    }
    const finish = (tx: PrismaService) => this.adminTx.forClient(tx).updateInstancePowerForClaim(job.id, job.startedAt!, {
      expiresAt: new Date(plan.requestedExpiresAt), resourceSummary: { ...current.resourceSummary!, cloudReleaseDeadlines: deadlines },
      ...(current.singleInstanceConfig ? { singleInstanceConfig: { ...current.singleInstanceConfig, autoReleaseTime: plan.cloudReleaseAt,
        cloudReleaseDeadline: deadlines[current.singleInstanceConfig.hostKey] } } : {}),
    }, { status: 'succeeded', finishedAt: new Date(), errorSummary: null });
    const changed = plan.workspaceTiming === 'expiry'
      ? await this.power.withTimingPlan(plan, job.triggeredBy, plan.requestedExpiresAt, finish, job) : await finish(this.prisma);
    if (!changed) throw new Error('EXPIRY_CLAIM_LOST');
  }

  private async source(job: ProvisionJobRecord, plan: ExpiryPlan): Promise<RangeInstanceRecord> {
    const row = await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    if (!row || row.status !== 'running' || row.lastJobId !== job.id || row.cloudWorkspaceId !== plan.cloudWorkspaceId || row.ownerUserId !== plan.ownerUserId
      || powerSourceDigest(row) !== plan.sourceDigest || !row.expiresAt || row.expiresAt.getTime() <= Date.now() + 60_000)
      throw new ConflictException('实例来源或回收状态已变化，未继续改期；不会撤销已开始的回收。');
    if (plan.workspaceTiming === 'expiry') {
      await this.power.dispatchTiming(plan, job, plan.requestedExpiresAt);
      return row;
    }
    const actor = await findVisiblePlatformUserById(this.prisma, job.triggeredBy);
    if (!actor || actor.status !== 'active' || actor.role !== 'admin' && actor.id !== row.ownerUserId) throw new ConflictException('操作人的当前权限或状态已失效。');
    return row;
  }

  async fail(job: ProvisionJobRecord, error: unknown) {
    await this.adminTx.updateInstancePowerForClaim(job.id, job.startedAt!, {}, {
      status: 'failed', finishedAt: new Date(), errorSummary: this.failure(error),
    });
  }
  private failure(error: unknown) {
    if (error instanceof ConflictException || error instanceof ForbiddenException) return error.message;
    if (error instanceof AliyunImageRpcError) return '阿里云 ' + error.action + '：' + (error.cloudCode ?? 'UNKNOWN') + (error.requestId ? '；请求 ID ' + error.requestId : '');
    if (error instanceof NodeResetCloudError) return this.power.failure(error);
    return '回收时间修改未完成或结果待核验，平台保留较早的回收时间；请查看原任务。';
  }
  private async previewOpenStack(
    target: PowerTarget,
    actor: Actor,
    all: RangeInstanceRecord[],
    candidates: RangeInstanceRecord[],
    at: string,
  ) {
    const skipped = all
      .filter((row) => ['destroyed', 'create_failed'].includes(row.status))
      .map((row) => ({ id: row.id, name: row.name, reason: '已回收或创建失败，不属于本次改期目标' }));
    if (!candidates.length) throw new ConflictException('本次没有可操作的存量实例。');

    const rawPlans: PowerPlan[] = [];
    for (const row of candidates) {
      if (row.cloudProvider !== 'openstack') {
        throw new ConflictException('批量修改回收时间不支持混合云厂商实例。');
      }
      const scope = this.power.timingScope(target, row, actor, 'expiry');
      if (!scope) assertPrivateInstanceUse(row, '修改回收时间');
      if (row.status !== 'running' || !row.ownerUserId || !['opentofu', 'ecs-native'].includes(row.resourceSummary?.mode ?? '')) {
        throw new ConflictException('修改回收时间只支持已创建的运行中 OpenStack 实例，不支持 dry-run 或正在销毁的实例。');
      }
      if (!row.expiresAt || row.expiresAt.getTime() <= Date.now() + 5 * 60_000) {
        throw new ConflictException('实例已到期或距原回收时间不足 5 分钟，不能再改期。');
      }
      if (row.powerControl?.schedule?.status === 'scheduled') {
        throw new ConflictException('已有启停预约，请先取消预约，修改回收时间后重新预约。');
      }
      if (row.powerControl?.phase || row.powerControl?.state === 'unknown') {
        throw new ConflictException('上次电源操作尚未确认，请先核验原任务。');
      }
      const activeJobs = await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: row.id }, orderBy: { createdAt: 'desc' } }) as unknown as ProvisionJobRecord[];
      if (activeJobs.some(active)) {
        throw new ConflictException('实例有活动任务，请等待完成后操作。');
      }
      await this.power.assertNotPacking(this.prisma, row.id);
      const source = row.instanceMode === 'single' ? row.singleInstanceConfig : row.resourceSummary?.executionContext;
      if (!source?.cloudAccountContextId || !source.cloudAccountUid || !source.regionId) {
        throw new ConflictException('缺少原冻结云账号和地域，不能修改回收时间。');
      }
      let teaching: TeachingPowerBinding | undefined;
      if (scope) {
        teaching = await (this.power as unknown as {
          teaching?: {
            withWorkspaceTiming: (
              actorId: string,
              scope: unknown,
              id: string,
              timing: 'expiry',
              work: (tx: PrismaService, current: RangeInstanceRecord, binding?: TeachingPowerBinding) => Promise<TeachingPowerBinding | undefined>,
              options?: { classTiming?: boolean },
            ) => Promise<TeachingPowerBinding | undefined>;
          };
        }).teaching!.withWorkspaceTiming(actor.id, scope, row.id, 'expiry', async (_tx, current, binding) => {
          if (current.updatedAt.valueOf() !== row.updatedAt.valueOf()) throw new ConflictException('实例已变化，请重新核对。');
          if (binding && Date.parse(at) > Date.parse(binding.deadline)) {
            throw new ConflictException('所选时间超过本轮作答、班级或任务的有效期限。');
          }
          return binding;
        }, { classTiming: target.classTiming });
      }
      const hostIds = row.resourceSummary?.hostIds ?? {};
      const nodes = (row.runtimeTopologyGraph as { nodes?: Array<{ id: string; label?: string }> } | null)?.nodes;
      const hosts = Object.entries(hostIds).map(([nodeId, instanceId]) => ({
        nodeId,
        name: nodes?.find((n) => n.id === nodeId)?.label ?? row.name,
        instanceId,
        sourceJobId: row.lastJobId ?? '',
        tagJobId: row.lastJobId ?? '',
        autoReleaseTime: null,
        networkDigest: 'openstack-db-only',
        diskIds: [],
        originalStatus: 'Running',
        originalStoppedMode: null,
      }));
      rawPlans.push({
        version: 1,
        provider: 'openstack',
        target,
        instanceId: row.id,
        instanceName: row.name,
        instanceMode: row.instanceMode,
        cloudWorkspaceId: row.cloudWorkspaceId ?? requireCurrentCloudWorkspaceId(),
        ownerUserId: row.ownerUserId,
        cloudAccountContextId: source.cloudAccountContextId,
        accountUid: source.cloudAccountUid,
        regionId: source.regionId,
        sourceDigest: powerSourceDigest(row),
        expiresAt: row.expiresAt.toISOString(),
        hosts,
        previousJobId: row.lastJobId,
        ...(teaching ? { teaching } : {}),
        ...(scope ? { workspaceTiming: 'expiry' as const } : {}),
      });
    }

    const sourceVersions = candidates.map(powerSourceVersion);
    const plans: ExpiryPlan[] = rawPlans
      .filter((plan) => plan.expiresAt !== at)
      .map((plan) => ({
        ...plan,
        requestedExpiresAt: at,
        effectiveExpiresAt: at,
        cloudReleaseAt: at,
      }));
    if (!plans.length) throw new ConflictException('所选实例已是该回收时间，无需重复修改。');
    const allSkipped = [
      ...skipped,
      ...rawPlans
        .filter((plan) => plan.expiresAt === at)
        .map((plan) => ({ id: plan.instanceId, name: plan.instanceName, reason: '回收时间未变化' })),
    ];
    const planDigest = powerHash({ target, at, plans, sourceVersions });
    return {
      target,
      expiresAt: at,
      planDigest,
      plans,
      sourceVersions,
      skipped: allSkipped,
      warnings: [
        'OpenStack 私有云实例无云端定时释放器，修改后直接更新平台回收时间，到期由平台自动触发 OpenTofu destroy。',
        '仅修改回收时间，不重启实例，不更改网络、磁盘或登录信息。',
      ],
    };
  }

  private async step(job: ProvisionJobRecord, stepName: string, status: 'succeeded' | 'failed', message: string) {
    await this.prisma.provisionJobStepLog.create({ data: { jobId: job.id, stepName, status, message } });
  }
}

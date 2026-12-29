import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { ProvisionJobRecord, ProvisionJobStepLogRecord, RangeInstanceRecord } from './admin-record.types';
import { PrismaService } from '../database/prisma.service';
import { AdminTransactionsService } from '../database/admin-transactions.service';
import { getIdempotentOperationQuery } from '../database/admin-queries';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { requireCurrentCloudWorkspaceId, runInCloudWorkspace } from '../auth/cloud-workspace-scope';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';
import { readPatrolInventories } from './resource-patrol-inventory';
import { RangeNodeResetCloudClient, NodeResetCloudError, type ResetCloudRow } from './range-node-reset-cloud.client';
import { RangeDnsVerificationService } from './range-dns-verification.service';
import { assertPowerAllowsMutation } from './instance-power-types';
import { canAccessAllInstanceOwners } from './instance-list-owner';
import { TeachingMaintenanceAccess, type TeachingMaintenanceTarget } from '../teaching/teaching-maintenance-access';
import { isTeachingRange } from './instance-list-source';

type Actor = Pick<SessionUserProfile,'id'|'role'|'rbacMode'|'isPlatformManager'>;
export type RangeNodeResetTarget = {
  version:1; provider?:'alibaba_cloud'|'openstack'; cloudWorkspaceId:string; ownerUserId:string|null; nodeId:string; nodeName:string; instanceId:string; systemDiskId:string; imageId:string;
  sourceJobId:string; tagJobId:string; cloudAccountContextId:string; accountUid:string; regionId:string; originalPowerState:'Running'|'Stopped';
  teaching?: TeachingMaintenanceTarget; dataDiskIds:string[]; networkDigest:string; autoReleaseTime:string|null; expiresAt:string|null; hasDns:boolean;
};
export type RangeNodeResetPreview = RangeNodeResetTarget & {rangeInstanceId:string;planDigest:string;destructive:true};
export type RangeNodeResetInput = {planDigest:string;confirmedNodeName:string};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sorted=(values:string[])=>[...values].sort();
const iso=(value:unknown)=>value===undefined||value===null||value===''?null:
  typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():(()=>{throw new Error('RESET_INVALID_DEADLINE');})();
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));

@Injectable()
export class RangeNodeResetService {
  private readonly adminTx: AdminTransactionsService;
  constructor(private readonly prisma: PrismaService,
    private readonly config:SystemConfigService,private readonly cloud:RangeNodeResetCloudClient,
    private readonly dns:RangeDnsVerificationService, @Optional() private readonly maintenance?: TeachingMaintenanceAccess,
    @Optional() adminTx?: AdminTransactionsService) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async assertAccess(rangeId:string,nodeId:string,user:Actor) {
    const instance=await this.prisma.rangeInstance.findUnique({ where: { id: rangeId } }) as unknown as RangeInstanceRecord | null;
    if(!instance) throw new NotFoundException('编排实例不存在。');
    if(!canAccessAllInstanceOwners(user)&&(instance.ownerUserId!==user.id||isTeachingRange(instance))) throw new ForbiddenException('无权重置该实例。');
    const teaching = isTeachingRange(instance) ? (await this.teachingScope(user.id, requireCurrentCloudWorkspaceId(), rangeId, nodeId)).scope : undefined;
    return { ...this.resettable(instance, nodeId), teaching };
  }

  private resettable(instance: RangeInstanceRecord, nodeId: string) {
    if (instance.instanceMode !== 'range' || !['alibaba_cloud', 'openstack'].includes(instance.cloudProvider) || instance.resourceSummary?.mode !== 'opentofu')
      throw new ConflictException('系统盘重置目前仅支持阿里云或 OpenStack 编排实例。');
    const node = this.node(instance, nodeId);
    if (!node) throw new NotFoundException('已部署的 ECS 节点不存在。');
    return { instance, node };
  }

  private teachingScope(actorId: string, workspaceId: string | undefined, id: string, nodeId: string) {
    if (!this.maintenance) throw new ForbiddenException('教学运维权限暂不可核验。');
    return this.maintenance.check(actorId, workspaceId, id, 'range', 'teaching.instance.node_reset', nodeId);
  }

  async teachingNode(actorId: string, workspaceId: string | undefined, rangeId: string, nodeId: string, input?: RangeNodeResetInput) {
    if (input !== undefined) this.validateInput(input);
    const { scope, source } = await this.teachingScope(actorId, workspaceId, rangeId, nodeId);
    return runInCloudWorkspace({ cloudWorkspaceId: scope.workspaceId, provider: source.provider, accountUid: source.cloudAccountUid,
      cloudAccountContextId: source.cloudAccountContextId, actorUserId: actorId }, async () => {
      const instance = await this.prisma.rangeInstance.findUnique({ where: { id: rangeId } }) as unknown as RangeInstanceRecord | null;
      if (!instance || instance.ownerUserId !== scope.learnerId || instance.teachingAttemptId !== scope.attemptId || instance.teachingPaperItemId !== scope.paperItemId)
        throw new ConflictException('原实例归属已变化。');
      this.resettable(instance, nodeId);
      if (input !== undefined) return this.queue(instance, nodeId, input, actorId, scope);
      const { preview } = await this.checkedPrepare(instance, nodeId, scope);
      return { nodeName: preview.nodeName, originalPowerState: preview.originalPowerState, dataDiskCount: preview.dataDiskIds.length,
        hasDns: preview.hasDns, planDigest: preview.planDigest, deadline: scope.deadline };
    });
  }

  async preview(rangeId:string,nodeId:string,user:Actor):Promise<RangeNodeResetPreview> {
    const {instance, teaching}=await this.assertAccess(rangeId,nodeId,user);
    return (await this.checkedPrepare(instance,nodeId,teaching)).preview;
  }
  async enqueue(rangeId:string,nodeId:string,input:RangeNodeResetInput,user:Actor) {
    this.validateInput(input);
    const {instance, teaching}=await this.assertAccess(rangeId,nodeId,user);
    return this.queue(instance, nodeId, input, user.id, teaching);
  }

  private async queue(instance: RangeInstanceRecord, nodeId: string, input: RangeNodeResetInput, actorId: string, teaching?: TeachingMaintenanceTarget) {
    const intake = teaching ? { actorUserId: actorId, cloudWorkspaceId: teaching.workspaceId, toolName: 'teaching_node_reset',
      idempotencyKey: input.planDigest, argumentsHash: hash([instance.id, nodeId, input.confirmedNodeName, teaching.attemptId]), operationId: randomUUID() } : undefined;
    if (intake) {
      const previous = await getIdempotentOperationQuery(this.prisma, actorId, intake.toolName, intake.idempotencyKey);
      if (previous) {
        if (previous.argumentsHash !== intake.argumentsHash || typeof previous.result?.id !== 'string') throw new ConflictException('请核对原重置请求。');
        return { status: 'accepted' as const, action: 'reset' as const, jobId: previous.result.id, nodeId };
      }
    }
    const {preview}=await this.checkedPrepare(instance,nodeId,teaching);
    if(input.planDigest!==preview.planDigest||input.confirmedNodeName!==preview.nodeName)
      throw new ConflictException('节点、磁盘或电源状态已变化，或确认名称不符，请重新核验。');
    const {rangeInstanceId,planDigest,destructive,...target}=preview;
    const job=await this.adminTx.queueRangeInstanceJob({rangeInstanceId:instance.id,jobType:'reset',triggeredBy:actorId,
      ...(teaching ? { verifyTeaching: this.maintenance!.guard(actorId, instance.id, 'teaching.instance.node_reset', teaching, nodeId) } : {}),
      intakeOperation: intake, expectedStatus:'running',expectedOwnerUserId:instance.ownerUserId,expectedUpdatedAt:instance.updatedAt,nextStatus:'running',
      topologySnapshot:{draftRevision:0,topologyGraph:{},topologySpec:{},scenarioTemplateSpec:{},compiledProvisionSpec:{},compiledSpec:{},
        templateModulePath:'',operation:'reset',nodeReset:target}});
    if(!job) throw new ConflictException('实例已有活动任务或来源已变化，未执行重置。');
    return {status:'accepted' as const,action:'reset' as const,jobId:job.id,nodeId};
  }
  private async checkedPrepare(instance:RangeInstanceRecord,nodeId:string,teaching?:TeachingMaintenanceTarget) {
    try { return await this.prepare(instance,nodeId,teaching); }
    catch(error) {
      if(error instanceof ConflictException) throw error;
      throw new ConflictException(`重置前核验未通过，未执行磁盘恢复。${this.failure(error,false)}`);
    }
  }
  validateInput(value:unknown):asserts value is RangeNodeResetInput {
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['planDigest','confirmedNodeName'].includes(key))
      ||typeof (value as any).planDigest!=='string'||!/^[a-f0-9]{64}$/.test((value as any).planDigest)
      ||typeof (value as any).confirmedNodeName!=='string'||!(value as any).confirmedNodeName.trim()||(value as any).confirmedNodeName.length>256)
      throw new BadRequestException('重置必须提供核验摘要及准确节点名称，不接受云资源 ID、密码或脚本。');
  }
  async execute(job:ProvisionJobRecord,assertClaim:()=>Promise<void>) {
    const target=job.topologySnapshot?.nodeReset;
    if(job.jobType!=='reset'||job.topologySnapshot?.operation!=='reset'||!target||target.version!==1) throw new Error('RESET_SNAPSHOT_MISSING');
    const steps=await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } }) as unknown as ProvisionJobStepLogRecord[];
    const intended=steps.some(step=>step.stepName==='node_reset_reinit_intent');
    const received=steps.some(step=>step.stepName==='node_reset_reinit_receipt'&&step.status==='succeeded');
    if(intended&&!received) throw new ConflictException('上次磁盘重置结果未知，禁止自动重发；请核验原任务后处理。');
    const instance=await this.current(job,target,assertClaim);
    const account=await this.account(instance,target);
    await this.cloud.verifyAccount(account);
    const provider = target.provider ?? 'alibaba_cloud';
    if (provider === 'openstack') {
      return this.executeOpenStack(job, target, instance, account, steps, intended, received, assertClaim);
    }
    let reinitIntent=intended;
    let diskReady=false;
    try {
      await this.checkCloud(instance,target,account,received);
      if(!received) {
        const host=await this.cloud.host(account,target.instanceId);
        if(!steps.some(step=>step.stepName==='node_reset_stop')&&host.Status!==target.originalPowerState) throw new Error('RESET_POWER_STATE_CHANGED');
        if(host.Status!=='Stopped') {
          if(host.Status!=='Running'&&host.Status!=='Stopping') throw new Error('RESET_POWER_STATE_CHANGED');
          if(host.Status==='Running') {
            await this.current(job,target,assertClaim);
            await this.step(job,'node_reset_stop','started','正在正常关机，保留计费与网络资源。');
            const receipt=await this.cloud.stop(account,target.instanceId);
            await this.step(job,'node_reset_stop','succeeded',JSON.stringify(receipt));
          }
          await this.waitFor(job,target,account,assertClaim,async()=> (await this.cloud.host(account,target.instanceId)).Status==='Stopped');
        }
        await this.current(job,target,assertClaim);
        await this.checkCloud(instance,target,account,false);
        if((await this.cloud.host(account,target.instanceId)).Status!=='Stopped') throw new Error('RESET_HOST_NOT_STOPPED');
        await this.current(job,target,assertClaim);
        // A lost commit response is also an unknown intent. Never resume the host or resubmit based on it.
        reinitIntent=true;
        const guard = target.teaching ? this.maintenance!.guard(job.triggeredBy, instance.id, 'teaching.instance.node_reset', target.teaching, target.nodeId) : undefined;
        if (!await this.adminTx.claimNodeResetIntent(job, target, guard)) throw new ConflictException('重置请求已记录或作业领取权已变化。');
        let receipt:{requestId:string};
        try { receipt=await this.cloud.reinitialize(account,target.systemDiskId,this.password(instance,target.nodeId)); }
        catch(error) {
          if(error instanceof NodeResetCloudError&&error.rejected) await this.step(job,'node_reset_reinit_rejected','failed',JSON.stringify({code:error.code,requestId:error.requestId,rejected:true}));
          throw error;
        }
        await this.step(job,'node_reset_reinit_receipt','succeeded',JSON.stringify(receipt));
      }
      await this.step(job,'node_reset_verify_disk','started','核验原系统盘恢复完成及原挂载关系。');
      // Read twice after the receipt; never infer completion from HTTP acceptance alone.
      let ready=0;
      await this.waitFor(job,target,account,assertClaim,async()=>{
        const disk=await this.cloud.disk(account,target.systemDiskId);
        if(disk.Type!=='system'||disk.Status!=='ReIniting'&&disk.InstanceId!==target.instanceId) throw new Error('RESET_SYSTEM_DISK_CHANGED');
        ready=disk.Status==='In_use'?ready+1:0;return ready>=2;
      });
      await this.step(job,'node_reset_verify_disk','succeeded','原系统盘已恢复为使用中，磁盘 ID 与挂载主机一致。');
      diskReady=true;
      if(target.originalPowerState==='Running'||target.hasDns) {
        const host=await this.cloud.host(account,target.instanceId);
        if(host.Status==='Stopped') {
          await this.current(job,target,assertClaim);
          const receipt=await this.cloud.start(account,target.instanceId);
          await this.step(job,'node_reset_start','succeeded',JSON.stringify(receipt));
        } else if(host.Status!=='Running'&&host.Status!=='Starting') throw new Error('RESET_POWER_STATE_CHANGED');
        await this.waitFor(job,target,account,assertClaim,async()=> (await this.cloud.host(account,target.instanceId)).Status==='Running');
      }
      if(target.hasDns) {
        await this.current(job,target,assertClaim);
        await this.step(job,'node_reset_dns','started','恢复已部署 DNS 并独立核验。');
        const result=await this.dns.verify(instance.id,target.nodeId,{id:job.triggeredBy,role:'user'},job.id,true,
          async () => { await this.current(job,target,assertClaim); });
        if(result.status!=='verified') throw new Error('RESET_DNS_UNVERIFIED');
        await this.step(job,'node_reset_dns','succeeded','已部署 DNS 核验通过。');
      }
      if(target.originalPowerState==='Stopped'&&(await this.cloud.host(account,target.instanceId)).Status==='Running') {
        await this.current(job,target,assertClaim);
        const receipt=await this.cloud.stop(account,target.instanceId);
        await this.step(job,'node_reset_restore_power','succeeded',JSON.stringify(receipt));
        await this.waitFor(job,target,account,assertClaim,async()=> (await this.cloud.host(account,target.instanceId)).Status==='Stopped');
      }
      await this.current(job,target,assertClaim);
      await this.checkCloud(instance,target,account,false);
      if((await this.cloud.host(account,target.instanceId)).Status!==target.originalPowerState) throw new Error('RESET_POWER_UNVERIFIED');
      await this.step(job,'node_reset_verified','succeeded','系统盘恢复完成；原 ECS、磁盘、网络、到期时间及电源状态已核验。');
    } catch(error) {
      // Never start an original running host on an unknown disk result.
      const rejected=error instanceof NodeResetCloudError&&error.action==='ReInitDisk'&&error.rejected;
      if((!reinitIntent||rejected)&&target.originalPowerState==='Running') {
        try {
          await this.current(job,target,assertClaim);
          await this.checkCloud(instance,target,account,false);
          if((await this.cloud.host(account,target.instanceId)).Status==='Stopped') {
            const receipt=await this.cloud.start(account,target.instanceId);
            await this.step(job,'node_reset_restore_power','succeeded',JSON.stringify(receipt));
          }
        } catch { /* Preserve the failed stage; do not broaden recovery or recreate the host. */ }
      }
      // A stopped node may have been temporarily started for DNS. A DNS failure
      // must not silently leave it running once the reset disk is proven ready.
      if(diskReady&&target.originalPowerState==='Stopped'&&target.hasDns) {
        try {
          await this.current(job,target,assertClaim);
          await this.checkCloud(instance,target,account,false);
          if((await this.cloud.host(account,target.instanceId)).Status==='Running') {
            const receipt=await this.cloud.stop(account,target.instanceId);
            await this.waitFor(job,target,account,assertClaim,async()=>(await this.cloud.host(account,target.instanceId)).Status==='Stopped');
            await this.step(job,'node_reset_restore_power','succeeded',JSON.stringify(receipt));
          }
        } catch { /* Keep the original failure visible; never force-stop or reset again. */ }
      }
      throw new ConflictException(this.failure(error,reinitIntent&&!rejected));
    }
  }

  private async executeOpenStack(
    job: ProvisionJobRecord,
    target: RangeNodeResetTarget,
    instance: RangeInstanceRecord,
    account: SystemCloudAccountContext,
    steps: Array<{ stepName: string; status: string }>,
    intended: boolean,
    received: boolean,
    assertClaim: () => Promise<void>,
  ) {
    let reinitIntent = intended;
    try {
      await this.checkCloud(instance, target, account, received);
      let preRebuildUpdated: string | null = null;
      let sawTransition = received;
      if (!received) {
        const host = await this.cloud.host(account, target.instanceId);
        if (!steps.some((step) => step.stepName === 'node_reset_stop') && host.Status !== target.originalPowerState) {
          throw new Error('RESET_POWER_STATE_CHANGED');
        }
        preRebuildUpdated = typeof host.__updated === 'string' && host.__updated.trim() ? host.__updated.trim() : null;
        if (String(host.__rawStatus ?? '').toUpperCase() !== 'ACTIVE') {
          sawTransition = true;
        }
        await this.current(job, target, assertClaim);
        reinitIntent = true;
        const guard = target.teaching
          ? this.maintenance!.guard(job.triggeredBy, instance.id, 'teaching.instance.node_reset', target.teaching, target.nodeId)
          : undefined;
        if (!(await this.adminTx.claimNodeResetIntent(job, target, guard))) {
          throw new ConflictException('重置请求已记录或作业领取权已变化。');
        }
        const hostNode = this.node(instance, target.nodeId);
        const userData = typeof hostNode?.userData === 'string' && hostNode.userData.trim()
          ? hostNode.userData
          : undefined;
        let receipt: { requestId: string };
        try {
          receipt = await this.cloud.rebuild(account, target.instanceId, {
            imageRef: target.imageId,
            adminPass: this.password(instance, target.nodeId),
            ...(userData ? { userData } : {}),
          });
        } catch (error) {
          if (error instanceof NodeResetCloudError && error.rejected) {
            await this.step(
              job,
              'node_reset_reinit_rejected',
              'failed',
              JSON.stringify({ code: error.code, requestId: error.requestId, rejected: true }),
            );
          }
          throw error;
        }
        await this.step(job, 'node_reset_reinit_receipt', 'succeeded', JSON.stringify(receipt));
      }
      await this.step(job, 'node_reset_verify_disk', 'started', '等待 OpenStack Nova rebuild 完成并收敛为 ACTIVE。');
      let unchangedActivePolls = 0;
      const settleWindowPolls = 3;
      await this.waitFor(job, target, account, assertClaim, async () => {
        const currentHost = await this.cloud.host(account, target.instanceId);
        const rawStatus = String(currentHost.__rawStatus ?? '').toUpperCase();
        const taskState = currentHost.__taskState;
        const currentUpdated =
          typeof currentHost.__updated === 'string' && currentHost.__updated.trim()
            ? currentHost.__updated.trim()
            : null;
        if (rawStatus === 'ERROR') {
          throw new Error('RESET_OPENSTACK_REBUILD_ERROR');
        }
        if (rawStatus === 'REBUILD' || currentHost.Status === 'Starting' || Boolean(taskState)) {
          sawTransition = true;
          return false;
        }
        if (preRebuildUpdated && currentUpdated && currentUpdated !== preRebuildUpdated) {
          sawTransition = true;
        }
        if (rawStatus === 'ACTIVE' && !taskState) {
          if (sawTransition) {
            return true;
          }
          // Guard against false-convergence immediately after 202 Accepted on an already ACTIVE server.
          unchangedActivePolls += 1;
          if (unchangedActivePolls <= settleWindowPolls) {
            return false;
          }
          // If pre-rebuild timestamp was observed and still has not changed, keep waiting for Nova transition/update.
          if (preRebuildUpdated && currentUpdated && currentUpdated === preRebuildUpdated) {
            return false;
          }
          // Cautious verification when server omits `updated`: confirm target image matches after settle window.
          return !target.imageId || !currentHost.ImageId || currentHost.ImageId === target.imageId;
        }
        return false;
      });
      await this.step(job, 'node_reset_verify_disk', 'succeeded', 'Nova rebuild 已收敛为 ACTIVE，原 Server UUID、端口 IP 与安全组已保留。');
      if (target.originalPowerState === 'Stopped') {
        const currentHost = await this.cloud.host(account, target.instanceId);
        if (currentHost.Status === 'Running') {
          await this.current(job, target, assertClaim);
          const receipt = await this.cloud.stop(account, target.instanceId);
          await this.step(job, 'node_reset_restore_power', 'succeeded', JSON.stringify(receipt));
          await this.waitFor(job, target, account, assertClaim, async () => (await this.cloud.host(account, target.instanceId)).Status === 'Stopped');
        }
      }
      await this.current(job, target, assertClaim);
      await this.checkCloud(instance, target, account, false);
      if ((await this.cloud.host(account, target.instanceId)).Status !== target.originalPowerState) {
        throw new Error('RESET_POWER_UNVERIFIED');
      }
      await this.step(job, 'node_reset_verified', 'succeeded', 'OpenStack 系统盘 rebuild 完成；原 Server UUID、Neutron 端口/IP、安全组及电源状态已核验。');
    } catch (error) {
      const rejected = error instanceof NodeResetCloudError && error.action === 'RebuildServer' && error.rejected;
      throw new ConflictException(this.failure(error, reinitIntent && !rejected));
    }
  }

  private async prepare(instance:RangeInstanceRecord,nodeId:string,teaching?:TeachingMaintenanceTarget) {
    assertPowerAllowsMutation(instance);
    if(instance.status!=='running') throw new ConflictException('仅已创建且无活动任务的编排实例可重置节点。');
    this.assertLifetime(instance);
    if (teaching && Date.parse(teaching.deadline) <= Date.now() + 10 * 60_000) throw new ConflictException('本轮剩余时间不足十分钟，无法重置系统盘。');
    const jobs=await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } }) as unknown as ProvisionJobRecord[];
    if(jobs.some(job=>job.rangeInstanceId===instance.id&&['pending','running'].includes(job.status))) throw new ConflictException('实例存在活动任务，请等待完成。');
    for(const job of jobs.filter(job=>job.rangeInstanceId===instance.id&&job.jobType==='reset'&&job.topologySnapshot?.nodeReset?.nodeId===nodeId)) {
      const steps=await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } }) as unknown as ProvisionJobStepLogRecord[];
      if(steps.some(step=>step.stepName==='node_reset_reinit_intent')&&!steps.some(step=>
        step.stepName==='node_reset_reinit_receipt'&&step.status==='succeeded'||step.stepName==='node_reset_reinit_rejected'&&step.status==='failed'))
        throw new ConflictException('该节点上次重置结果未知，不能再次重置；请核验原任务。');
    }
    const summary=instance.resourceSummary!,context=summary.executionContext;
    const host=this.node(instance,nodeId)!;
    const isOpenStack = instance.cloudProvider === 'openstack';
    const instanceId=summary.hostIds?.[nodeId];
    const systemDiskId=summary.systemDiskIds?.[nodeId] ?? (isOpenStack ? instanceId : undefined);
    const imageId=summary.resolvedImageIds?.[nodeId]??host.imageId??host.imageStrategy?.imageId;
    if(!context?.cloudAccountContextId||!context.cloudAccountUid||!context.regionId||!instanceId||!systemDiskId||typeof imageId!=='string')
      throw new ConflictException('缺少已部署主机、镜像或系统盘的准确来源，不能重置。');
    const source=(await readPatrolInventories({
      listProvisionJobStepLogs: (jobId) => this.prisma.provisionJobStepLog.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
    },[instance],jobs,{provider:instance.cloudProvider,accountUid:context.cloudAccountUid,cloudWorkspaceId:requireCurrentCloudWorkspaceId()}))
      .find(row=>row.context.cloudAccountContextId===context.cloudAccountContextId&&row.context.regionId===context.regionId);
    if(isOpenStack) {
      if(!source?.proven.has(`ecs:${instanceId}`)) throw new ConflictException('OpenStack 主机缺少同来源创建证明，不能重置。');
    } else if(!source?.proven.has(`ecs:${instanceId}`)||!source.proven.has(`disk:${systemDiskId}`)
      ||summary.diskInventoryHostIds?.[nodeId]!==instanceId||summary.diskOwnershipProofs?.[systemDiskId]?.instanceId!==instanceId
      ||summary.diskOwnershipProofs?.[systemDiskId]?.method!=='persisted') throw new ConflictException('主机与系统盘缺少同来源创建及挂载证明，不能重置。');
    this.password(instance,nodeId);
    const targetBase={version:1 as const,provider:instance.cloudProvider as 'alibaba_cloud'|'openstack',...(teaching ? { teaching } : {}),cloudWorkspaceId:requireCurrentCloudWorkspaceId(),ownerUserId:instance.ownerUserId,nodeId,
      nodeName:String(host.label??host.name??nodeId),instanceId,systemDiskId,imageId,sourceJobId:source.birthSources.get(`ecs:${instanceId}`)!,
      cloudAccountContextId:context.cloudAccountContextId,accountUid:context.cloudAccountUid,regionId:context.regionId};
    const account=await this.account(instance,targetBase);
    await this.cloud.verifyAccount(account);
    const cloudHost=await this.cloud.host(account,instanceId);
    if(!['Running','Stopped'].includes(cloudHost.Status)) throw new ConflictException('节点正在转换电源状态，暂不能重置。');
    const autoReleaseTime=iso(cloudHost.AutoReleaseTime);
    if(autoReleaseTime&&Date.parse(autoReleaseTime)<=Date.now()+10*60_000) throw new ConflictException('距云端自动释放不足 10 分钟，不能重置系统盘。');
    const disks=await this.cloud.disks(account,instanceId);
    // A topology update can legitimately refresh PlatformCreateJobId on existing
    // hosts. Keep the birth proof separate; an observation never grants creation.
    const hostTags = this.tags(cloudHost);
    const tagJobId = isOpenStack
      ? (hostTags.PlatformCreateJobId ?? targetBase.sourceJobId)
      : hostTags.PlatformCreateJobId;
    const tagJob=jobs.find(job=>job.id===tagJobId&&job.rangeInstanceId===instance.id&&job.cloudWorkspaceId===instance.cloudWorkspaceId
      &&['create','retry','update'].includes(job.jobType));
    if(!tagJob||!source.sourceJobIds.includes(tagJobId)) throw new Error('RESET_TAG_JOB_UNVERIFIED');
    // Other disks are observed solely to prove preservation, never adopted for deletion or billing.
    const dataDiskIds=sorted(disks.filter(disk=>disk.Type==='data').map(disk=>disk.DiskId));
    const target:RangeNodeResetTarget={...targetBase,tagJobId,originalPowerState:cloudHost.Status,dataDiskIds,
      networkDigest:hash(this.network(cloudHost)),autoReleaseTime,expiresAt:instance.expiresAt?.toISOString()??null,
      hasDns:isOpenStack ? false : !!host.dns};
    await this.checkCloud(instance,target,account,false,cloudHost,disks);
    await this.cloud.image(account,imageId);
    const preview:RangeNodeResetPreview={...target,rangeInstanceId:instance.id,planDigest:hash({target,updatedAt:instance.updatedAt.toISOString()}),destructive:true};
    return {preview,account};
  }
  private async account(instance:RangeInstanceRecord,target:Pick<RangeNodeResetTarget,'provider'|'cloudAccountContextId'|'accountUid'|'regionId'>) {
    const context=instance.resourceSummary?.executionContext;
    const expectedProvider = target.provider ?? 'alibaba_cloud';
    const account=await this.config.getExecutionAccountContext({cloudAccountContextId:target.cloudAccountContextId});
    if(account.provider!==expectedProvider||!['alibaba_cloud','openstack'].includes(account.provider)||account.accountUid!==target.accountUid||account.defaultRegion!==target.regionId
      ||account.cloudAccountContextId!==target.cloudAccountContextId||context?.cloudAccountUid!==target.accountUid
      ||context.cloudAccountContextId!==target.cloudAccountContextId||context.regionId!==target.regionId||!account.accountUidResolved)
      throw new ConflictException('原冻结账号、厂商或地域不一致，未执行重置。');
    return account;
  }
  private async checkCloud(instance:RangeInstanceRecord,target:RangeNodeResetTarget,account:SystemCloudAccountContext,transitional:boolean,host?:ResetCloudRow,disks?:ResetCloudRow[]) {
    host??=await this.cloud.host(account,target.instanceId);
    disks??=await this.cloud.disks(account,target.instanceId);
    const tags=this.tags(host);
    if((target.provider ?? 'alibaba_cloud') === 'openstack') {
      if(host.InstanceId!==target.instanceId||host.RegionId!==target.regionId
        ||tags.RangeInstanceId!==instance.id
        ||(tags.CreatedBy!==undefined&&tags.CreatedBy!=='cyber-range-platform')
        ||(tags.CloudAccountUid!==undefined&&tags.CloudAccountUid!==target.accountUid)
        ||(tags.CloudAccountContextId!==undefined&&tags.CloudAccountContextId!==target.cloudAccountContextId)
        ||(tags.PlatformHostKey!==undefined&&tags.PlatformHostKey!==target.nodeId)
        ||(tags.PlatformCreateJobId!==undefined&&tags.PlatformCreateJobId!==target.tagJobId)
        ||(instance.ownerUserId&&tags.PlatformUserId!==undefined&&tags.PlatformUserId!==instance.ownerUserId))
        throw new Error('RESET_HOST_SOURCE_CHANGED');
      if(hash(this.network(host))!==target.networkDigest) throw new Error('RESET_NETWORK_OR_EXPIRY_CHANGED');
      if(JSON.stringify(sorted(disks.filter(disk=>disk.Type==='data').map(disk=>disk.DiskId)))!==JSON.stringify(target.dataDiskIds))
        throw new Error('RESET_DISK_ATTACHMENTS_CHANGED');
      return;
    }
    if(host.InstanceId!==target.instanceId||host.ImageId!==target.imageId||host.RegionId!==target.regionId
      ||tags.CreatedBy!=='cyber-range-platform'||tags.RangeInstanceId!==instance.id||tags.CloudAccountUid!==target.accountUid
      ||tags.PlatformManaged!=='true'||tags.PlatformHostKey!==target.nodeId||tags.PlatformResourceType!=='ecs'
      ||tags.ExecutionBackend!=='opentofu'||tags.CloudProvider!=='alibaba_cloud'
      ||tags.CloudAccountContextId!==target.cloudAccountContextId||tags.PlatformCreateJobId!==target.tagJobId
      ||instance.ownerUserId&&tags.PlatformUserId!==instance.ownerUserId)
      throw new Error('RESET_HOST_SOURCE_CHANGED');
    if(hash(this.network(host))!==target.networkDigest||iso(host.AutoReleaseTime)!==target.autoReleaseTime) throw new Error('RESET_NETWORK_OR_EXPIRY_CHANGED');
    const system=disks.filter(disk=>disk.Type==='system');
    if(transitional&&system.length===0) system.push(await this.cloud.disk(account,target.systemDiskId));
    if(system.length!==1||system[0].DiskId!==target.systemDiskId||system[0].ImageId!==target.imageId
      ||system[0].InstanceId!==target.instanceId&&!(transitional&&system[0].Status==='ReIniting'&&!system[0].InstanceId)
      ||system[0].DeleteWithInstance!==true
      ||system[0].MultiAttach&&system[0].MultiAttach!=='Disabled'
      ||!transitional&&system[0].Status!=='In_use') throw new Error('RESET_SYSTEM_DISK_CHANGED');
    if(disks.some(disk=>disk.InstanceId!==target.instanceId&&!(transitional&&disk.DiskId===target.systemDiskId&&disk.Type==='system'&&disk.Status==='ReIniting'&&!disk.InstanceId)||!['system','data'].includes(disk.Type))
      ||JSON.stringify(sorted(disks.filter(disk=>disk.Type==='data').map(disk=>disk.DiskId)))!==JSON.stringify(target.dataDiskIds))
      throw new Error('RESET_DISK_ATTACHMENTS_CHANGED');
  }
  private async current(job:ProvisionJobRecord,target:RangeNodeResetTarget,assertClaim:()=>Promise<void>) {
    await assertClaim();
    const instance=await this.prisma.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } }) as unknown as RangeInstanceRecord | null;
    const expectedProvider = target.provider ?? 'alibaba_cloud';
    const expectedSystemDiskMatches = expectedProvider === 'openstack'
      ? (instance?.resourceSummary?.systemDiskIds?.[target.nodeId] ?? target.instanceId) === target.systemDiskId
      : instance?.resourceSummary?.systemDiskIds?.[target.nodeId] === target.systemDiskId;
    if(!instance||instance.cloudWorkspaceId!==target.cloudWorkspaceId||instance.ownerUserId!==target.ownerUserId
      ||instance.instanceMode!=='range'||instance.cloudProvider!==expectedProvider||instance.lastJobId!==job.id||instance.status!=='running'
      ||instance.resourceSummary?.hostIds?.[target.nodeId]!==target.instanceId||!expectedSystemDiskMatches
      ||instance.expiresAt?.toISOString()!== (target.expiresAt??undefined)) throw new Error('RESET_SOURCE_CHANGED');
    if (isTeachingRange(instance) || target.teaching) {
      const bound = target.teaching;
      if (!bound || bound.learnerId !== instance.ownerUserId || bound.attemptId !== instance.teachingAttemptId || bound.paperItemId !== instance.teachingPaperItemId
        || Date.parse(bound.deadline) <= Date.now()) throw new ConflictException('本轮重置授权已失效。');
      const { scope } = await this.teachingScope(job.triggeredBy, bound.workspaceId, instance.id, target.nodeId);
      if (scope.classId !== bound.classId || scope.learnerId !== bound.learnerId || scope.attemptId !== bound.attemptId || scope.paperItemId !== bound.paperItemId)
        throw new ConflictException('原教学作答或班级已变化。');
    }
    this.assertLifetime(instance,0);
    if(target.autoReleaseTime&&Date.parse(target.autoReleaseTime)<=Date.now()) throw new Error('RESET_CLOUD_DEADLINE_EXPIRED');
    await this.account(instance,target);
    return instance;
  }
  private node(instance:RangeInstanceRecord,nodeId:string):any {
    const nodes=(instance.runtimeTopologyGraph as any)?.nodes;
    return Array.isArray(nodes)?nodes.find(node=>node.id===nodeId&&node.kind==='ecs'):null;
  }
  private password(instance:RangeInstanceRecord,nodeId:string) {
    const value=instance.runtimeCredentials?.[nodeId]?.password;
    if(typeof value!=='string'||value.length<8||value.length>30||[/[A-Z]/,/[a-z]/,/[0-9]/,/[^A-Za-z0-9]/].filter(pattern=>pattern.test(value)).length<3)
      throw new ConflictException('缺少可恢复的有效节点登录凭据，不能重置系统盘。');
    return value;
  }
  private network(host:ResetCloudRow) {
    if(host.__provider === 'openstack') {
      const ports = Array.isArray(host.__ports)
        ? [...host.__ports]
            .map((port: any) => ({
              id: String(port.id ?? ''),
              networkId: String(port.networkId ?? ''),
              macAddress: port.macAddress ?? null,
              fixedIps: Array.isArray(port.fixedIps)
                ? [...port.fixedIps].map((ip: any) => `${ip.subnetId}:${ip.ipAddress}`).sort()
                : [],
              securityGroups: Array.isArray(port.securityGroups) ? sorted(port.securityGroups.map(String)) : [],
            }))
            .sort((a, b) => a.id.localeCompare(b.id))
        : [];
      const fixedIps = Array.isArray(host.__fixedIps) ? sorted(host.__fixedIps.map(String)) : [];
      if (!ports.length && !fixedIps.length) throw new Error('RESET_NETWORK_UNVERIFIED');
      return { provider: 'openstack', ports, fixedIps };
    }
    const strings=(value:any)=>Array.isArray(value)&&value.every(item=>typeof item==='string')?sorted(value):[];
    const result={vpcId:host.VpcAttributes?.VpcId??null,vswitchId:host.VpcAttributes?.VSwitchId??null,
      privateIps:strings(host.VpcAttributes?.PrivateIpAddress?.IpAddress),publicIps:strings(host.PublicIpAddress?.IpAddress),
      securityGroupIds:strings(host.SecurityGroupIds?.SecurityGroupId),eipId:host.EipAddress?.AllocationId??null,
      eniIds:sorted((host.NetworkInterfaces?.NetworkInterface??[]).map((nic:any)=>String(nic.NetworkInterfaceId)))};
    if(!result.vpcId||!result.vswitchId||!result.privateIps.length||!result.securityGroupIds.length||!result.eniIds.length
      ||result.eniIds.some(id=>!/^eni-[A-Za-z0-9-]+$/.test(id))) throw new Error('RESET_NETWORK_UNVERIFIED');
    return result;
  }
  private tags(host:ResetCloudRow) {
    if(host.__provider === 'openstack') {
      const metadata = host.__metadata;
      if(!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('RESET_TAGS_UNVERIFIED');
      const tags:Record<string,string>=Object.create(null);
      for(const [k,v] of Object.entries(metadata)) {
        if(typeof v === 'string') tags[k] = v;
      }
      return tags;
    }
    const values=host.Tags?.Tag;if(!Array.isArray(values)) throw new Error('RESET_TAGS_UNVERIFIED');
    const tags:Record<string,string>=Object.create(null);
    for(const tag of values){const key=tag?.TagKey??tag?.Key,value=tag?.TagValue??tag?.Value;
      if(typeof key!=='string'||typeof value!=='string'||Object.hasOwn(tags,key)) throw new Error('RESET_TAGS_UNVERIFIED');tags[key]=value;}
    return tags;
  }
  private assertLifetime(instance:RangeInstanceRecord,bufferMs=10*60_000) {
    if(instance.expiresAt&&instance.expiresAt.getTime()<=Date.now()+bufferMs)
      throw new ConflictException(bufferMs?'实例已到期或距到期不足 10 分钟，不能执行系统盘重置。':'实例已到期，停止重置，不延长原到期时间。');
  }
  private async waitFor(job:ProvisionJobRecord,target:RangeNodeResetTarget,account:SystemCloudAccountContext,assertClaim:()=>Promise<void>,done:()=>Promise<boolean>) {
    for(let attempt=0;attempt<120;attempt++) {
      await this.current(job,target,assertClaim);
      if(await done()) return;
      await sleep(process.env.NODE_ENV==='test'?0:5_000);
    }
    throw new Error('RESET_CLOUD_WAIT_TIMEOUT');
  }
  private async step(job:ProvisionJobRecord,stepName:string,status:'started'|'succeeded'|'failed',message:string) {
    if(status!=='started') {
      const prior=(await this.prisma.provisionJobStepLog.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } })).find(step=>step.stepName===stepName&&step.status==='running');
      if(prior) return this.prisma.provisionJobStepLog.update({ where: { id: prior.id }, data: {status,message,finishedAt:new Date()} });
    }
    return this.prisma.provisionJobStepLog.create({ data: {jobId:job.id,stepName,status:status==='started'?'running':status,
      message,startedAt:new Date(),...(status==='started'?{}:{finishedAt:new Date()})} });
  }
  private failure(error:unknown,mayHaveReset:boolean) {
    const providerLabel = error instanceof NodeResetCloudError && ['RebuildServer', 'GetServer', 'StopServer', 'StartServer', 'ListPorts'].includes(error.action)
      ? 'OpenStack' : '阿里云';
    const cloud=error instanceof NodeResetCloudError?`${providerLabel} ${error.action}：${error.code}${error.requestId?`（请求 ID ${error.requestId}）`:''}。`:'';
    const code=error instanceof Error&&/^RESET_[A-Z_]+$/.test(error.message)?`（${error.message}）`:'';
    return `${cloud}${mayHaveReset?'系统盘恢复可能已执行，后续核验未完成；禁止自动重复重置。':'节点重置未完成，未重建或销毁实例。'}${code}请查看原任务阶段与电源状态。`;
  }
}

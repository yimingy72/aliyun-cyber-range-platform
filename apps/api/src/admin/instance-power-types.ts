import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { CloudWorkspaceProvider } from '../auth/cloud-workspace-scope';
import type { RangeInstanceRecord, ProvisionJobRecord } from './admin-record.types';

export type PowerAction = 'economical_stop' | 'resume';
export type WorkspaceTiming = 'schedule' | 'expiry';
export type TeachingPowerBinding = { actor?: 'learner'; attemptId: string; paperItemId: string; classId: string; deadline: string };
export type PowerTarget = { kind: 'single' | 'single_batch' | 'range' | 'range_batch'; id: string; classTiming?: true };
export type PowerHost = {
  nodeId: string; name: string; instanceId: string; sourceJobId: string; tagJobId: string;
  networkDigest: string; diskIds: string[]; originalStatus: string; originalStoppedMode: string | null;
  autoReleaseTime?: string | null;
};
export type PowerPlan = {
  version: 1; provider?: CloudWorkspaceProvider; target: PowerTarget; instanceId: string; instanceName: string; instanceMode: 'single' | 'range';
  cloudWorkspaceId: string; ownerUserId: string; cloudAccountContextId: string; accountUid: string; regionId: string;
  sourceDigest: string; expiresAt: string | null; hosts: PowerHost[]; previousJobId: string | null;
  teaching?: TeachingPowerBinding;
  workspaceDelegated?: true;
  workspaceTiming?: WorkspaceTiming;
};
export type PowerHostFact = { instanceId: string; status: string; stoppedMode: string | null; publicIp: string | null; checkedAt: string };
export type PowerSchedule = {
  id: string; revision: number; at: string; triggeredBy: string; createdAt: string; updatedAt: string;
  /** Older appointments always requested economical_stop. */
  action?: PowerAction;
  status: 'scheduled' | 'queued' | 'succeeded' | 'failed' | 'cancelled'; plan: PowerPlan;
  jobId?: string; message?: string;
};
export type InstancePowerControl = {
  version: 1; state: 'running' | 'economical_stopped' | 'stopped_standard' | 'partial' | 'unknown';
  phase?: 'stopping' | 'starting'; jobId?: string; checkedAt?: string; error?: string | null;
  hosts?: Record<string, PowerHostFact>; schedule?: PowerSchedule | null;
};
export function publicPowerControl(control?: InstancePowerControl | null): (Omit<InstancePowerControl, 'schedule'> & { schedule?: Omit<PowerSchedule, 'plan'> | null }) | null {
  if (!control) return null;
  const { schedule, ...facts } = control;
  if (!schedule) return facts;
  const { plan, ...publicSchedule } = schedule;
  return { ...facts, schedule: publicSchedule };
}
export const POWER_WARNINGS = [
  '此操作正常关机并释放计算资源，不销毁 ECS 或磁盘；未持久化的内存数据及当前连接会丢失。',
  '云盘、快照、EIP、NAT 等保留资源仍可能计费；节省停机不等于整套靶场零费用。',
  '系统分配的公网 IP 可能被回收，恢复开机后会更新平台入口；私网 IP 与磁盘应保留。',
  '再次开机可能因库存不足而失败，平台不会换规格、重建或创建替代实例。',
  '原平台到期销毁时间不变；预约为一次性任务，执行前仍会核对原账号、来源和权限。',
];
export const RESUME_WARNINGS = [
  '开机后恢复原实例的计算费用，云盘和网络资源按各自账单结算。',
  '库存不足时会记录失败，可在启停任务中核对原主机状态。',
];

export function publicTimingPreview<Plan extends PowerPlan, T extends { plans: Plan[] }>(preview: T) {
  if (!preview.plans.some(plan => plan.workspaceTiming)) return preview;
  return { ...preview, plans: preview.plans.map(plan => ({
    instanceId: plan.instanceId, instanceName: plan.instanceName, expiresAt: plan.expiresAt,
    hosts: plan.hosts.map(host => ({ nodeId: host.nodeId, name: host.name,
      originalStatus: host.originalStatus, originalStoppedMode: host.originalStoppedMode })),
  })) };
}
export const powerHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const isPowerJob = (job: Pick<ProvisionJobRecord, 'jobType'> | null | undefined) => job?.jobType === 'economical_stop' || job?.jobType === 'resume';
export function powerSourceVersion(row: RangeInstanceRecord) {
  const schedule = row.powerControl?.schedule;
  return { id: row.id, updatedAt: row.updatedAt.toISOString(), schedule: schedule ? { id: schedule.id, revision: schedule.revision } : null };
}
export function matchesPowerPreview(row: RangeInstanceRecord, plan: PowerPlan, version?: ReturnType<typeof powerSourceVersion>) {
  const schedule = row.powerControl?.schedule;
  return version?.id === row.id && row.updatedAt.toISOString() === version.updatedAt && row.lastJobId === plan.previousJobId
    && schedule?.id === version.schedule?.id && schedule?.revision === version.schedule?.revision && powerSourceDigest(row) === plan.sourceDigest;
}
export function powerSourceDigest(instance: RangeInstanceRecord) {
  const summary = instance.resourceSummary;
  return powerHash({ id: instance.id, workspace: instance.cloudWorkspaceId, owner: instance.ownerUserId, provider: instance.cloudProvider,
    mode: instance.instanceMode, expiresAt: instance.expiresAt?.toISOString(), config: instance.singleInstanceConfig,
    hostIds: summary?.hostIds, systemDiskIds: summary?.systemDiskIds, dataDiskIds: summary?.dataDiskIds,
    secondaryNetworkInterfaceIds: summary?.secondaryNetworkInterfaceIds, context: summary?.executionContext });
}
export function assertPowerAllowsMutation(instance: RangeInstanceRecord) {
  if (instance.powerControl?.phase || instance.powerControl && instance.powerControl.state !== 'running')
    throw new ConflictException('实例正在节省停机、恢复或待核验；请先通过电源任务核验或恢复原实例。');
}

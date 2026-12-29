import { BadRequestException, NotFoundException } from '@nestjs/common';
import { isIP } from 'node:net';
import { Prisma, type RangeInstanceMode } from '@aliyun-cyber-range/database/generated/client';
import type { ProvisionJobRecord } from '../admin/admin-record.types';
import type { PowerAction, TeachingPowerBinding, WorkspaceTiming } from '../admin/instance-power-types';
import type { PlatformAccessEntry } from '../admin/platform-port-mapping.service';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import type { AuthenticatedPlatformRequest as Request } from '../auth/request-auth-context';
import {
  WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_POWER_PERMISSIONS,
  WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  WORKSPACE_SINGLE_RELEASE_PERMISSIONS, WORKSPACE_SINGLE_TIMING_PERMISSIONS,
} from '../authorization/permission-catalog';
import type { PersistedContainerHostLease } from '../container-runtime/container-host-pool-persistence.service';
import type { LearnerReleaseStatus } from './teaching-instance-destroy';
import { hasTeachingCreator, rebuildOrigin } from './teaching-instance-origin';

export type Tx = Prisma.TransactionClient;
export type ScopedActor = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager'>;
export type ScopedRequest = {
  adminUser: ScopedActor;
  headers: Request['headers'];
};
export type ClassInstanceAction = 'release' | 'reboot' | 'power' | 'topology_read' | WorkspaceTiming;
export type Query = {
  view?: string;
  search?: string;
  status?: string;
  classId?: string;
  taskId?: string;
  learnerId?: string;
  page?: string;
  pageSize?: string;
};

export const TEACHING_INSTANCE_SELECT = {
  id: true,
  name: true,
  status: true,
  cloudWorkspaceId: true,
  cloudProvider: true,
  ownerUserId: true,
  creatorUserId: true,
  rebuildOrigin,
  teachingPaperItemId: true,
  instanceMode: true,
  singleInstanceConfig: true,
  singleInstanceBatchId: true,
  accessEntry: true,
  resourceSummary: true,
  powerControl: true,
  updatedAt: true,
  expiresAt: true,
  teachingAttemptId: true,
  teachingAttempt: {
    select: {
      number: true,
      id: true,
      userId: true,
      state: true,
      startedAt: true,
      deadline: true,
      environmentCloseRequestedAt: true,
      paperSnapshot: { select: { paperVersionId: true } },
      participant: {
        select: {
          username: true,
          revokedAt: true,
          task: {
            select: {
              id: true, kind: true, title: true, className: true, classId: true,
              publishedAt: true, opensAt: true, closesAt: true, paperVersionId: true,
              class: {
                select: {
                  expiresAt: true, deletedAt: true, cloudWorkspaceId: true,
                  cloudWorkspace: { select: { provider: true, accountUid: true } },
                },
              },
            },
          },
        },
      },
    },
  },
  teachingPaperItem: { select: { id: true, paperVersionId: true, questionVersion: { select: { title: true, type: true } } } },
  lastJob: { select: { id: true, rangeInstanceId: true, cloudWorkspaceId: true, jobType: true, status: true, startedAt: true, updatedAt: true } },
} satisfies Prisma.RangeInstanceSelect;

export type TeachingInstanceRow = Prisma.RangeInstanceGetPayload<{ select: typeof TEACHING_INSTANCE_SELECT }>;

export const releaseTool = 'learning_single_instance_release';
export const workspaceReleaseTool = 'workspace_single_instance_release';
export const rebootTool = 'teaching_single_instance_reboot';
export const privateRebootTool = 'workspace_single_instance_reboot';
export const powerTool = 'teaching_single_instance_power';

export type PowerReceipt = {
  requestId: string;
  jobId: string;
  action: PowerAction;
  status: ProvisionJobRecord['status'];
};

export type WorkspacePowerAvailability = {
  version: string;
  action: PowerAction | null;
  operation: PowerReceipt | null;
};

export type WorkspaceListAction = 'reboot' | 'power' | 'power_verify' | 'lifecycle_verify' | 'release';

export type WorkspaceSingleActions = {
  workspaceReboot?: RebootAvailability & { version: string };
  workspacePower?: WorkspacePowerAvailability;
  workspaceLifecycleReview?: { version: string; jobId: string };
  workspacePowerReview?: { version: string; jobId: string };
  workspaceRelease?: WorkspaceReleaseAvailability;
};

export type WorkspaceReleaseReceipt = {
  requestId: string;
  jobId: string;
  status: LearnerReleaseStatus;
};

export type WorkspaceReleaseAvailability = {
  version: string;
  canRelease: boolean;
  operation: WorkspaceReleaseReceipt | null;
};

export const workspaceSinglePermissions = {
  ...WORKSPACE_SINGLE_TIMING_PERMISSIONS,
  power: WORKSPACE_SINGLE_POWER_PERMISSIONS,
  power_verify: WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS,
  lifecycle_verify: WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS,
  reboot: WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  release: WORKSPACE_SINGLE_RELEASE_PERMISSIONS,
};

export const learnerReleasable = ['running', 'create_failed', 'destroy_failed'];
export const delegatedReleasable = ['running', 'destroy_failed'];
export const activeJobs = { in: ['pending', 'running'] as ('pending' | 'running')[] };

const powerPhaseWhere = (phase: string): Prisma.RangeInstanceWhereInput => ({ powerControl: { path: ['phase'], equals: phase } });
const powerStateWhere = (state: string): Prisma.RangeInstanceWhereInput => ({ powerControl: { path: ['state'], equals: state } });
const powerTransitionWhere = { OR: [powerPhaseWhere('starting'), powerPhaseWhere('stopping')] };
const noPowerTransitionWhere = { OR: [{ powerControl: { path: ['phase'], equals: Prisma.AnyNull } }, { NOT: powerTransitionWhere }] } satisfies Prisma.RangeInstanceWhereInput;
const stoppedWhere = { OR: [powerStateWhere('economical_stopped'), powerStateWhere('stopped_standard')] };

export const instanceStatusFilters = {
  opening: { status: { in: ['pending_create', 'creating'] } },
  running: {
    status: 'running',
    AND: [noPowerTransitionWhere, { OR: [{ powerControl: { path: ['state'], equals: Prisma.AnyNull } }, { NOT: { OR: [stoppedWhere, powerStateWhere('unknown')] } }] }],
  },
  stopped: { status: 'running', AND: [noPowerTransitionWhere, stoppedWhere] },
  power_transition: { status: 'running', ...powerTransitionWhere },
  power_review: { status: 'running', AND: [noPowerTransitionWhere, powerStateWhere('unknown')] },
  releasing: { status: { in: ['pending_destroy', 'destroying'] } },
  failed: { status: { in: ['create_failed', 'destroy_failed'] } },
} as const satisfies Record<string, Prisma.RangeInstanceWhereInput>;

export type RebootStatus = 'accepted' | 'rejected' | 'needs_review';
export type RebootReceipt = {
  requestId: string;
  status: RebootStatus;
};
export type RebootAvailability = {
  canReboot: boolean;
  rebootOperation: RebootReceipt | null;
};
export const accountSelect = { id: true, accountUid: true, cloudWorkspaceId: true, provider: true, regionId: true, updatedAt: true } as const;
export type FrozenAccount = Prisma.CloudAccountContextGetPayload<{ select: typeof accountSelect }>;
export const operationSelect = { id: true, operationId: true, idempotencyKey: true, argumentsHash: true, status: true, result: true } as const;
export type RebootOperation = Prisma.IdempotentOperationGetPayload<{ select: typeof operationSelect }>;
export type SingleOperation = 'reboot' | PowerAction | WorkspaceTiming;

export function jsonMap(value: Prisma.JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function verifiedJob(row: TeachingInstanceRow) {
  const job = row.lastJob;
  return job && job.rangeInstanceId === row.id && job.cloudWorkspaceId === row.cloudWorkspaceId ? job : null;
}

export function operationReceipt(operation: { idempotencyKey: string; status: 'accepted' | 'succeeded' | 'failed' }): RebootReceipt {
  return {
    requestId: operation.idempotencyKey,
    status: operation.status === 'succeeded' ? 'accepted' : operation.status === 'failed' ? 'rejected' : 'needs_review',
  };
}

export function rebootToolFor(row: Pick<TeachingInstanceRow, 'teachingAttemptId'>) {
  return row.teachingAttemptId ? rebootTool : privateRebootTool;
}

export function requestIdentifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) {
    throw new BadRequestException('操作请求编号无效。');
  }
  return value.toLowerCase();
}

export function instanceVersion(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) {
    throw new BadRequestException('实例版本无效。');
  }
  return value;
}

export function restartBefore(row: TeachingInstanceRow, currentClassExpiry?: Date, includeInstanceExpiry = true) {
  const attempt = row.teachingAttempt;
  const task = attempt?.participant.task;
  const classExpiry = currentClassExpiry ?? task?.class.expiresAt;
  if (!attempt || !task?.publishedAt || !classExpiry || task.class.deletedAt || attempt.participant.revokedAt
    || row.ownerUserId !== attempt.userId || !hasTeachingCreator(row) || task.class.cloudWorkspaceId !== row.cloudWorkspaceId
    || attempt.state !== 'in_progress' || task.opensAt > new Date() || attempt.startedAt > new Date()
    || row.teachingPaperItem?.paperVersionId !== (attempt.paperSnapshot ?? task).paperVersionId
    || row.teachingPaperItem?.questionVersion.type !== 'practical') return null;
  const instanceExpiry = includeInstanceExpiry ? row.expiresAt?.valueOf() : undefined;
  return Math.min(attempt.deadline.valueOf(), task.closesAt.valueOf(), classExpiry.valueOf(), instanceExpiry ?? Infinity);
}

export function boundAccountId(row: TeachingInstanceRow, action: SingleOperation, currentJobId?: string) {
  const settings = jsonMap(row.singleInstanceConfig);
  const resource = jsonMap(row.resourceSummary);
  const power = jsonMap(row.powerControl);
  const hostIds = jsonMap(resource.hostIds);
  if (row.instanceMode !== 'single' || row.status !== 'running' || resource.mode === 'dry-run'
    || typeof settings.hostKey !== 'string' || typeof hostIds[settings.hostKey] !== 'string'
    || typeof settings.cloudAccountUid !== 'string' || !settings.cloudAccountUid
    || typeof settings.regionId !== 'string' || !settings.regionId) return null;
  if (action === 'schedule' || action === 'expiry') {
    if (!row.expiresAt || row.expiresAt.getTime() <= Date.now() || power.state === 'unknown'
      || (currentJobId ? row.lastJob?.id !== currentJobId : Boolean(power.phase))) return null;
  } else if (currentJobId) {
    if (power.jobId !== currentJobId || power.phase !== (action === 'resume' ? 'starting' : 'stopping')) return null;
  } else {
    const validState = action === 'resume' ? power.state === 'economical_stopped' || power.state === 'stopped_standard'
      : !row.powerControl || power.state === 'running';
    if (!validState || power.phase || (action !== 'reboot' && jsonMap(power.schedule).status === 'scheduled')) return null;
  }
  if (action !== 'reboot' && (!['alibaba_cloud', 'openstack'].includes(row.cloudProvider) || !['opentofu', 'ecs-native'].includes(String(resource.mode))
    || Object.keys(hostIds).length !== 1)) return null;
  return typeof settings.cloudAccountContextId === 'string' && settings.cloudAccountContextId ? settings.cloudAccountContextId : null;
}

export function matchesAccount(row: TeachingInstanceRow, account: FrozenAccount | undefined) {
  const settings = jsonMap(row.singleInstanceConfig);
  const workspace = row.teachingAttempt?.participant.task.class.cloudWorkspace;
  return account && account.cloudWorkspaceId === row.cloudWorkspaceId && account.provider === row.cloudProvider
    && workspace?.provider === account.provider && workspace.accountUid === account.accountUid
    && account.accountUid === settings.cloudAccountUid && account.regionId === settings.regionId;
}

export function releaseOrigin(row: TeachingInstanceRow) {
  const config = jsonMap(row.singleInstanceConfig);
  const resources = jsonMap(row.resourceSummary);
  const hosts = jsonMap(resources.hostIds);
  const host = typeof config.hostKey === 'string' ? hosts[config.hostKey] : null;
  if (!['ecs-native', 'opentofu'].includes(String(resources.mode)) || typeof host !== 'string' || Object.keys(hosts).length !== 1
    || typeof config.cloudAccountContextId !== 'string' || typeof config.cloudAccountUid !== 'string'
    || typeof config.regionId !== 'string' || (row.teachingAttemptId && (
      row.teachingAttempt?.userId !== row.ownerUserId || !hasTeachingCreator(row)
      || row.teachingPaperItem?.questionVersion.type !== 'practical'
      || row.teachingPaperItem?.paperVersionId !== (row.teachingAttempt?.paperSnapshot ?? row.teachingAttempt?.participant.task)?.paperVersionId
    ))) return null;
  return { id: config.cloudAccountContextId, accountUid: config.cloudAccountUid, regionId: config.regionId, host };
}

export function powerBinding(row: TeachingInstanceRow, deadline: number): TeachingPowerBinding {
  return {
    attemptId: row.teachingAttempt!.id,
    paperItemId: row.teachingPaperItem!.id,
    classId: row.teachingAttempt!.participant.task.classId,
    deadline: new Date(deadline).toISOString(),
  };
}

export function usageDeadline(attempt: Date, task: Date, classExpiry: Date | null, instanceExpiry: Date | null) {
  return new Date(Math.min(attempt.valueOf(), task.valueOf(), classExpiry?.valueOf() ?? Infinity, instanceExpiry?.valueOf() ?? Infinity));
}

export function presentTeachingInstance(row: TeachingInstanceRow) {
  const attempt = row.teachingAttempt!;
  const { task, username } = attempt.participant;
  const address = jsonMap(row.accessEntry);
  const ip = [address.publicIp, address.privateIp].find((value): value is string => typeof value === 'string' && Boolean(isIP(value))) ?? null;
  const hostIds = jsonMap(jsonMap(row.resourceSummary).hostIds);
  const power = jsonMap(row.powerControl);
  const job = verifiedJob(row);
  return {
    id: row.id, name: row.name, status: row.status, classId: task.classId, className: task.className,
    taskId: task.id, taskName: task.title, taskKind: task.kind, username, round: attempt.number,
    questionName: row.teachingPaperItem!.questionVersion.title,
    deadline: usageDeadline(attempt.deadline, task.closesAt, task.class.expiresAt, row.expiresAt),
    version: row.updatedAt.toISOString(),
    powerState: row.status !== 'running' ? null
      : power.phase === 'stopping' ? 'power_stopping'
        : power.phase === 'starting' ? 'power_starting'
          : power.state === 'unknown' ? 'power_unknown'
            : power.state === 'economical_stopped' || power.state === 'stopped_standard' ? power.state : null,
    ip: row.instanceMode === 'single' && row.status === 'running' ? ip : null,
    nodeCount: row.instanceMode === 'range' && Object.keys(hostIds).length ? Object.keys(hostIds).length : null,
    job: job ? { type: job.jobType, status: job.status, updatedAt: job.updatedAt } : null,
  };
}

export function teachingRangeNodes(row: Pick<TeachingInstanceRow, 'status' | 'resourceSummary' | 'powerControl'> & { runtimeTopologyGraph: Prisma.JsonValue }) {
  const graph = jsonMap(row.runtimeTopologyGraph);
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.map(jsonMap) : [];
  const labels = new Map(nodes.flatMap((node) => (node.kind === 'ecs' && typeof node.id === 'string'
    ? [[node.id, typeof node.label === 'string' && node.label.trim() ? node.label : node.id] as const] : [])));
  const hosts = jsonMap(jsonMap(row.resourceSummary).hostIds);
  const observed = jsonMap(jsonMap(row.powerControl).hosts);
  return [...new Set([...labels.keys(), ...Object.keys(hosts)])].flatMap((key) => {
    const host = hosts[key];
    if (row.status !== 'destroyed' && (typeof host !== 'string' || !host)) return [];
    const fact = jsonMap(observed[key]);
    const verified = typeof host === 'string' && fact.instanceId === host;
    const state = row.status === 'destroyed' ? 'destroyed'
      : verified && ['Running', 'Stopped', 'Starting', 'Stopping'].includes(String(fact.status)) ? String(fact.status).toLowerCase() : null;
    const ip = state === 'running' && typeof fact.publicIp === 'string' && isIP(fact.publicIp) ? fact.publicIp : null;
    return [{ id: key, label: labels.get(key) ?? key, state, ip }];
  });
}

export function pageNumber(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) throw new BadRequestException('分页参数无效。');
  return Number(value);
}

export function teachingInstanceMode(mode: string): RangeInstanceMode {
  if (mode !== 'single' && mode !== 'range') throw new NotFoundException('实例分类不存在。');
  return mode;
}

export function instanceDirectoryFilters(query: Query): Prisma.RangeInstanceWhereInput {
  if (query.view !== undefined && !['current', 'history'].includes(query.view)) throw new BadRequestException('实例视图无效。');
  if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 120)) throw new BadRequestException('搜索内容过长。');
  if (
    query.status !== undefined
    && (typeof query.status !== 'string' || !Object.hasOwn(instanceStatusFilters, query.status))
  ) {
    throw new BadRequestException('实例状态筛选无效。');
  }
  const status = query.status === undefined ? {} : instanceStatusFilters[query.status as keyof typeof instanceStatusFilters];
  for (const id of [query.classId, query.taskId, query.learnerId]) {
    if (id !== undefined && (typeof id !== 'string' || !id || id.length > 192)) throw new BadRequestException('筛选条件无效。');
  }
  const match = { contains: query.search?.trim().replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
  return {
    AND: [
      status,
      {
        status: query.view === 'history' ? 'destroyed' : { not: 'destroyed' },
        teachingAttempt: { userId: query.learnerId, taskId: query.taskId, participant: { task: { classId: query.classId } } },
        ...(match.contains
          ? {
              OR: [
                { name: match },
                { teachingPaperItem: { questionVersion: { title: match } } },
                { teachingAttempt: { participant: { OR: [{ username: match }, { task: { title: match } }, { task: { className: match } }] } } },
              ],
            }
          : {}),
      },
    ],
  };
}

export function matchesRangeNodePortMapping(entry: PlatformAccessEntry, nodeKey: string): boolean {
  const key = entry.nodeKey?.trim() || '';
  const trimmedNodeKey = nodeKey.trim();
  if (!key || !trimmedNodeKey) return false;
  if (key === trimmedNodeKey || key === `dnat-${trimmedNodeKey}`) return true;
  const escaped = trimmedNodeKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^dnat-${escaped}-(?:(?:tcp|udp)-)?\\d+$`, 'i').test(key);
}

export function isAllowedLearnerPortMapping(entry: PlatformAccessEntry, allowedPorts: readonly number[]): boolean {
  return Array.isArray(allowedPorts) && allowedPorts.length > 0 && typeof entry.targetPort === 'number' && allowedPorts.includes(entry.targetPort);
}

export function resolveContainerNodeHttpProxy(
  lease: PersistedContainerHostLease | undefined,
  nodeKey?: string,
): { mode?: string; upstreamUrl?: string; nodeKey?: string } | undefined {
  if (!lease) return undefined;
  const details = jsonMap(lease.deploymentDetails as Prisma.JsonValue);
  const top = jsonMap(lease.externalAccess as Prisma.JsonValue | undefined);
  const topNodeKey = typeof top.nodeKey === 'string' && top.nodeKey.trim() ? top.nodeKey.trim() : undefined;
  const trimmedNodeKey = nodeKey?.trim();
  if (trimmedNodeKey) {
    const nodeMap = jsonMap(details.nodeExternalAccess as Prisma.JsonValue | undefined);
    const fromMap = jsonMap(nodeMap[trimmedNodeKey] as Prisma.JsonValue | undefined);
    if (fromMap.mode === 'http_proxy' && typeof fromMap.upstreamUrl === 'string' && fromMap.upstreamUrl.trim()) {
      return { mode: 'http_proxy', upstreamUrl: fromMap.upstreamUrl.trim(), nodeKey: trimmedNodeKey };
    }
    const deploymentKeys = new Set<string>();
    for (const listKey of ['deployments', 'containers'] as const) {
      const list = details[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const rec = jsonMap(item as Prisma.JsonValue);
        if (typeof rec.nodeKey === 'string' && rec.nodeKey.trim()) deploymentKeys.add(rec.nodeKey.trim());
        if (rec.nodeKey !== trimmedNodeKey) continue;
        const ext = jsonMap(rec.externalAccess as Prisma.JsonValue | undefined);
        if (ext.mode === 'http_proxy' && typeof ext.upstreamUrl === 'string' && ext.upstreamUrl.trim()) {
          return { mode: 'http_proxy', upstreamUrl: ext.upstreamUrl.trim(), nodeKey: trimmedNodeKey };
        }
      }
    }
    const detailsNodeKey = typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
    const isSoleUnambiguousNode = !topNodeKey && Object.keys(nodeMap).length === 0
      && ((lease.leaseKind !== 'range_hybrid' && detailsNodeKey === trimmedNodeKey) || (deploymentKeys.size === 1 && deploymentKeys.has(trimmedNodeKey)));
    if (top.mode === 'http_proxy' && typeof top.upstreamUrl === 'string' && top.upstreamUrl.trim() && (topNodeKey === trimmedNodeKey || isSoleUnambiguousNode)) {
      return { mode: 'http_proxy', upstreamUrl: top.upstreamUrl.trim(), nodeKey: trimmedNodeKey };
    }
    return undefined;
  }
  if (top.mode === 'http_proxy' && typeof top.upstreamUrl === 'string' && top.upstreamUrl.trim()) {
    return { mode: 'http_proxy', upstreamUrl: top.upstreamUrl.trim(), ...(topNodeKey ? { nodeKey: topNodeKey } : {}) };
  }
  return undefined;
}

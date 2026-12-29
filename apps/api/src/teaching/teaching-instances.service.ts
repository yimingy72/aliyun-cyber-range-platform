import { hasTeachingCreator, rebuildOrigin } from './teaching-instance-origin';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { Prisma, type RangeInstanceMode } from '@aliyun-cyber-range/database/generated/client';
import type { ProvisionJobRecord, RangeInstanceRecord } from '../admin/admin-record.types';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { workspaceInstanceOperationScope } from '../admin/instance-list-owner';
import type { InstancePowerService } from '../admin/instance-power.service';
import { isPowerJob, powerHash, type PowerAction, type PowerPlan, type TeachingPowerBinding, type WorkspaceTiming } from '../admin/instance-power-types';
import { RangeInstanceNodeActionsService } from '../admin/range-instance-node-actions.service';
import { readProvenSingleInstanceIds } from '../admin/single-instance-resource-origin';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest as Request } from '../auth/request-auth-context';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { effectivePermissions, type PermissionKey, WORKSPACE_SINGLE_POWER_PERMISSIONS, WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  WORKSPACE_SINGLE_RELEASE_PERMISSIONS, WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_TIMING_PERMISSIONS } from '../authorization/permission-catalog';
import { hasPermission, isPlatformAdmin } from '../authorization/platform-access';
import { workspaceOperatorGrants, PlatformAccessService } from '../authorization/platform-access.service';
import { ContainerExecTerminalService } from '../container-runtime/container-exec-terminal.service';
import {
  ContainerHostPoolPersistenceService,
  type PersistedContainerHostLease,
} from '../container-runtime/container-host-pool-persistence.service';
import { ContainerHostPoolService } from '../container-runtime/container-host-pool.service';
import {
  CONTAINER_PROXY_COOKIE_NAME,
  ContainerProxyAuthService,
} from '../container-runtime/container-proxy-auth.service';
import { VncProxyAuthService } from '../container-runtime/vnc-proxy-auth.service';
import { PlatformPortMappingService, type PlatformAccessEntry } from '../admin/platform-port-mapping.service';
import type { OpenStackTargetAccessMode } from '../admin/openstack-types';
import type { IssueContainerExecTokenDto } from '../container-runtime/container-runtime.controller';
import { PrismaService } from '../database/prisma.service';
import { csvCell, provisioningBlocksAccess } from '../identity/import-policy';
import { readLearnerParticipation } from '../assessment/learner-participation';
import { TeachingClassService } from './teaching-class.service';
import { readTaskCredentialRows } from './teaching-instance-credentials';
import { teachingRuntimeTopology } from './teaching-runtime-topology';
import { textWorkbook } from './text-workbook';
import { teachingRangeNodePowerTools } from './learner-range-node-power.service';
import { verifiedTeachingRelease, enqueueTeachingInstanceDestroy, learnerReleaseStatus, type LearnerReleaseStatus } from './teaching-instance-destroy';
import { learnerAccessEntries, learnerEnvironmentState, rangeLaunchConfiguration } from './learner-environment-state';
import { learnerInstanceWhere, learnerRangeInstanceWhere, learnerSingleInstanceWhere, lockLearnerAttemptScope, resolveLearnerInstanceTarget,
  type LearnerEnvironmentTarget, type LearnerInstanceTarget } from './learner-instance-scope';

type Tx = Prisma.TransactionClient;
type ScopedActor = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager'>;
type ScopedRequest = { adminUser: ScopedActor; headers: Request['headers'] };
type ClassInstanceAction = 'release' | 'reboot' | 'power' | 'topology_read' | WorkspaceTiming;
type Query = {
  view?: string;
  search?: string;
  status?: string;
  classId?: string;
  taskId?: string;
  learnerId?: string;
  page?: string;
  pageSize?: string;
};
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesRangeNodePortMapping(entry: PlatformAccessEntry, nodeKey: string): boolean {
  const key = entry.nodeKey?.trim() || '';
  const trimmedNodeKey = nodeKey.trim();
  if (!key || !trimmedNodeKey) return false;
  if (key === trimmedNodeKey || key === `dnat-${trimmedNodeKey}`) {
    return true;
  }
  const dnatPortPattern = new RegExp(`^dnat-${escapeRegExp(trimmedNodeKey)}-(?:(?:tcp|udp)-)?\\d+$`, 'i');
  return dnatPortPattern.test(key);
}

function isAllowedLearnerPortMapping(entry: PlatformAccessEntry, allowedPorts: readonly number[]): boolean {
  if (!Array.isArray(allowedPorts) || allowedPorts.length === 0) return false;
  return typeof entry.targetPort === 'number' && allowedPorts.includes(entry.targetPort);
}

function resolveContainerNodeHttpProxy(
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
    for (const listKey of ['deployments', 'containers'] as const) {
      const list = details[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const rec = jsonMap(item as Prisma.JsonValue);
        if (rec.nodeKey !== trimmedNodeKey) continue;
        const ext = jsonMap(rec.externalAccess as Prisma.JsonValue | undefined);
        if (ext.mode === 'http_proxy' && typeof ext.upstreamUrl === 'string' && ext.upstreamUrl.trim()) {
          return { mode: 'http_proxy', upstreamUrl: ext.upstreamUrl.trim(), nodeKey: trimmedNodeKey };
        }
      }
    }
    const detailsNodeKey =
      typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
    const deploymentKeys = new Set<string>();
    for (const listKey of ['deployments', 'containers'] as const) {
      const list = details[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const rec = jsonMap(item as Prisma.JsonValue);
        if (typeof rec.nodeKey === 'string' && rec.nodeKey.trim()) {
          deploymentKeys.add(rec.nodeKey.trim());
        }
      }
    }
    const hasNodeExternalMap = Object.keys(nodeMap).length > 0;
    const isSoleUnambiguousNode =
      !topNodeKey &&
      !hasNodeExternalMap &&
      ((lease.leaseKind !== 'range_hybrid' && detailsNodeKey === trimmedNodeKey) ||
        (deploymentKeys.size === 1 && deploymentKeys.has(trimmedNodeKey)));
    if (
      top.mode === 'http_proxy' &&
      typeof top.upstreamUrl === 'string' &&
      top.upstreamUrl.trim() &&
      (topNodeKey === trimmedNodeKey || isSoleUnambiguousNode)
    ) {
      return { mode: 'http_proxy', upstreamUrl: top.upstreamUrl.trim(), nodeKey: trimmedNodeKey };
    }
    return undefined;
  }
  if (top.mode === 'http_proxy' && typeof top.upstreamUrl === 'string' && top.upstreamUrl.trim()) {
    return {
      mode: 'http_proxy',
      upstreamUrl: top.upstreamUrl.trim(),
      ...(topNodeKey ? { nodeKey: topNodeKey } : {}),
    };
  }
  return undefined;
}

const select = {
  id: true,
  name: true,
  status: true,
  cloudWorkspaceId: true,
  cloudProvider: true,
  ownerUserId: true,
  creatorUserId: true, rebuildOrigin, teachingPaperItemId: true,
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
        select: { username: true, revokedAt: true, task: { select: {
          id: true, kind: true, title: true, className: true, classId: true, publishedAt: true, opensAt: true, closesAt: true, paperVersionId: true,
          class: { select: { expiresAt: true, deletedAt: true, cloudWorkspaceId: true,
            cloudWorkspace: { select: { provider: true, accountUid: true } } } },
        } } },
      },
    },
  },
  teachingPaperItem: { select: { id: true, paperVersionId: true, questionVersion: { select: { title: true, type: true } } } },
  lastJob: {
    select: {
      id: true,
      rangeInstanceId: true,
      cloudWorkspaceId: true,
      jobType: true,
      status: true,
      startedAt: true,
      updatedAt: true,
    },
  },
} satisfies Prisma.RangeInstanceSelect;
type Instance = Prisma.RangeInstanceGetPayload<{ select: typeof select }>;
const releaseTool = 'learning_single_instance_release';
const workspaceReleaseTool = 'workspace_single_instance_release';
const rebootTool = 'teaching_single_instance_reboot';
const privateRebootTool = 'workspace_single_instance_reboot';
const powerTool = 'teaching_single_instance_power';
type PowerReceipt = { requestId: string; jobId: string; action: PowerAction; status: ProvisionJobRecord['status'] };
type WorkspacePowerAvailability = { version: string; action: PowerAction | null; operation: PowerReceipt | null };
type WorkspaceListAction = 'reboot' | 'power' | 'power_verify' | 'lifecycle_verify' | 'release';
type WorkspaceSingleActions = {
  workspaceReboot?: RebootAvailability & { version: string };
  workspacePower?: WorkspacePowerAvailability;
  workspaceLifecycleReview?: { version: string; jobId: string };
  workspacePowerReview?: { version: string; jobId: string };
  workspaceRelease?: WorkspaceReleaseAvailability;
};
type WorkspaceReleaseReceipt = { requestId: string; jobId: string; status: LearnerReleaseStatus };
type WorkspaceReleaseAvailability = { version: string; canRelease: boolean; operation: WorkspaceReleaseReceipt | null };
const workspaceSinglePermissions = {
  ...WORKSPACE_SINGLE_TIMING_PERMISSIONS,
  power: WORKSPACE_SINGLE_POWER_PERMISSIONS,
  power_verify: WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS,
  lifecycle_verify: WORKSPACE_SINGLE_LIFECYCLE_VERIFY_PERMISSIONS,
  reboot: WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  release: WORKSPACE_SINGLE_RELEASE_PERMISSIONS,
};
const learnerReleasable = ['running', 'create_failed', 'destroy_failed'];
const delegatedReleasable = ['running', 'destroy_failed'];
const activeJobs = { in: ['pending', 'running'] as ('pending' | 'running')[] };
const powerPhaseWhere = (phase: string): Prisma.RangeInstanceWhereInput => ({ powerControl: { path: ['phase'], equals: phase } });
const powerStateWhere = (state: string): Prisma.RangeInstanceWhereInput => ({ powerControl: { path: ['state'], equals: state } });
const powerTransitionWhere = { OR: [powerPhaseWhere('starting'), powerPhaseWhere('stopping')] };
const noPowerTransitionWhere = { OR: [
  { powerControl: { path: ['phase'], equals: Prisma.AnyNull } }, { NOT: powerTransitionWhere },
] } satisfies Prisma.RangeInstanceWhereInput;
const stoppedWhere = { OR: [powerStateWhere('economical_stopped'), powerStateWhere('stopped_standard')] };
const instanceStatusFilters = {
  opening: { status: { in: ['pending_create', 'creating'] } },
  running: { status: 'running', AND: [noPowerTransitionWhere, { OR: [
    { powerControl: { path: ['state'], equals: Prisma.AnyNull } },
    { NOT: { OR: [stoppedWhere, powerStateWhere('unknown')] } },
  ] }] },
  stopped: { status: 'running', AND: [noPowerTransitionWhere, stoppedWhere] },
  power_transition: { status: 'running', ...powerTransitionWhere },
  power_review: { status: 'running', AND: [noPowerTransitionWhere, powerStateWhere('unknown')] },
  releasing: { status: { in: ['pending_destroy', 'destroying'] } },
  failed: { status: { in: ['create_failed', 'destroy_failed'] } },
} as const satisfies Record<string, Prisma.RangeInstanceWhereInput>;
type RebootStatus = 'accepted' | 'rejected' | 'needs_review';
type RebootReceipt = { requestId: string; status: RebootStatus };
type RebootAvailability = { canReboot: boolean; rebootOperation: RebootReceipt | null };
const accountSelect = { id: true, accountUid: true, cloudWorkspaceId: true, provider: true, regionId: true, updatedAt: true } as const;
type FrozenAccount = Prisma.CloudAccountContextGetPayload<{ select: typeof accountSelect }>;
const operationSelect = { id: true, operationId: true, idempotencyKey: true, argumentsHash: true, status: true, result: true } as const;
type RebootOperation = Prisma.IdempotentOperationGetPayload<{ select: typeof operationSelect }>;
function jsonMap(value: Prisma.JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function verifiedJob(row: Instance) {
  const job = row.lastJob;
  return job && job.rangeInstanceId === row.id && job.cloudWorkspaceId === row.cloudWorkspaceId ? job : null;
}
function operationReceipt(operation: { idempotencyKey: string; status: 'accepted' | 'succeeded' | 'failed' }): RebootReceipt {
  return { requestId: operation.idempotencyKey, status: operation.status === 'succeeded' ? 'accepted'
    : operation.status === 'failed' ? 'rejected' : 'needs_review' };
}
function rebootToolFor(row: Pick<Instance, 'teachingAttemptId'>) {
  return row.teachingAttemptId ? rebootTool : privateRebootTool;
}
function requestIdentifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))
    throw new BadRequestException('操作请求编号无效。');
  return value.toLowerCase();
}
function instanceVersion(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))
    throw new BadRequestException('实例版本无效。');
  return value;
}
function restartBefore(row: Instance, currentClassExpiry?: Date, includeInstanceExpiry = true) {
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
type SingleOperation = 'reboot' | PowerAction | WorkspaceTiming;
function boundAccountId(row: Instance, action: SingleOperation, currentJobId?: string) {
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
    if (!validState || power.phase || action !== 'reboot' && jsonMap(power.schedule).status === 'scheduled') return null;
  }
  if (action !== 'reboot' && (!['alibaba_cloud', 'openstack'].includes(row.cloudProvider) || !['opentofu', 'ecs-native'].includes(String(resource.mode))
    || Object.keys(hostIds).length !== 1)) return null;
  return typeof settings.cloudAccountContextId === 'string' && settings.cloudAccountContextId ? settings.cloudAccountContextId : null;
}
function matchesAccount(row: Instance, account: FrozenAccount | undefined) {
  const settings = jsonMap(row.singleInstanceConfig);
  const workspace = row.teachingAttempt?.participant.task.class.cloudWorkspace;
  return account && account.cloudWorkspaceId === row.cloudWorkspaceId && account.provider === row.cloudProvider
    && workspace?.provider === account.provider && workspace.accountUid === account.accountUid
    && account.accountUid === settings.cloudAccountUid && account.regionId === settings.regionId;
}

function releaseOrigin(row: Instance) {
  const config = jsonMap(row.singleInstanceConfig);
  const resources = jsonMap(row.resourceSummary);
  const hosts = jsonMap(resources.hostIds);
  const host = typeof config.hostKey === 'string' ? hosts[config.hostKey] : null;
  if (!['ecs-native', 'opentofu'].includes(String(resources.mode)) || typeof host !== 'string' || Object.keys(hosts).length !== 1
    || typeof config.cloudAccountContextId !== 'string' || typeof config.cloudAccountUid !== 'string'
    || typeof config.regionId !== 'string' || row.teachingAttemptId && (
      row.teachingAttempt?.userId !== row.ownerUserId || !hasTeachingCreator(row)
      || row.teachingPaperItem?.questionVersion.type !== 'practical'
      || row.teachingPaperItem?.paperVersionId !== (row.teachingAttempt?.paperSnapshot ?? row.teachingAttempt?.participant.task)?.paperVersionId
    )) return null;
  return { id: config.cloudAccountContextId, accountUid: config.cloudAccountUid, regionId: config.regionId, host };
}

function powerBinding(row: Instance, deadline: number): TeachingPowerBinding {
  return { attemptId: row.teachingAttempt!.id, paperItemId: row.teachingPaperItem!.id,
    classId: row.teachingAttempt!.participant.task.classId, deadline: new Date(deadline).toISOString() };
}
function usageDeadline(attempt: Date, task: Date, classExpiry: Date | null, instanceExpiry: Date | null) {
  return new Date(Math.min(attempt.valueOf(), task.valueOf(), classExpiry?.valueOf() ?? Infinity, instanceExpiry?.valueOf() ?? Infinity));
}

function present(row: Instance) {
  const attempt = row.teachingAttempt!;
  const { task, username } = attempt.participant;
  const address = jsonMap(row.accessEntry);
  const ip =
    [address.publicIp, address.privateIp].find(
      (value): value is string => typeof value === 'string' && Boolean(isIP(value)),
    ) ?? null;
  const hostIds = jsonMap(jsonMap(row.resourceSummary).hostIds);
  const power = jsonMap(row.powerControl);
  const job = verifiedJob(row);
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    classId: task.classId,
    className: task.className,
    taskId: task.id,
    taskName: task.title,
    taskKind: task.kind,
    username,
    round: attempt.number,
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

function teachingRangeNodes(row: Pick<Instance, 'status' | 'resourceSummary' | 'powerControl'> & { runtimeTopologyGraph: Prisma.JsonValue }) {
  const graph = jsonMap(row.runtimeTopologyGraph);
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.map(jsonMap) : [];
  const labels = new Map(nodes.flatMap(node => node.kind === 'ecs' && typeof node.id === 'string'
    ? [[node.id, typeof node.label === 'string' && node.label.trim() ? node.label : node.id] as const] : []));
  const hosts = jsonMap(jsonMap(row.resourceSummary).hostIds);
  const observed = jsonMap(jsonMap(row.powerControl).hosts);
  const keys = new Set([...labels.keys(), ...Object.keys(hosts)]);
  return [...keys].flatMap(key => {
    const host = hosts[key];
    if (row.status !== 'destroyed' && (typeof host !== 'string' || !host)) return [];
    const fact = jsonMap(observed[key]);
    const verified = typeof host === 'string' && fact.instanceId === host;
    const state = row.status === 'destroyed' ? 'destroyed' : verified && ['Running', 'Stopped', 'Starting', 'Stopping'].includes(String(fact.status))
      ? String(fact.status).toLowerCase() : null;
    const ip = state === 'running' && typeof fact.publicIp === 'string' && isIP(fact.publicIp) ? fact.publicIp : null;
    return [{ id: key, label: labels.get(key) ?? key, state, ip }];
  });
}

function pageNumber(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max)
    throw new BadRequestException('分页参数无效。');
  return Number(value);
}
export function teachingInstanceMode(mode: string): RangeInstanceMode {
  if (mode !== 'single' && mode !== 'range') throw new NotFoundException('实例分类不存在。');
  return mode;
}
function instanceDirectoryFilters(query: Query): Prisma.RangeInstanceWhereInput {
  if (query.view !== undefined && !['current', 'history'].includes(query.view))
    throw new BadRequestException('实例视图无效。');
  if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 120))
    throw new BadRequestException('搜索内容过长。');
  if (query.status !== undefined && (typeof query.status !== 'string' || !Object.hasOwn(instanceStatusFilters, query.status)))
    throw new BadRequestException('实例状态筛选无效。');
  const status = query.status === undefined ? {} : instanceStatusFilters[query.status as keyof typeof instanceStatusFilters];
  for (const id of [query.classId, query.taskId, query.learnerId])
    if (id !== undefined && (typeof id !== 'string' || !id || id.length > 192))
      throw new BadRequestException('筛选条件无效。');
  const match = { contains: query.search?.trim().replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
  return {
    AND: [
      status,
      {
        status: query.view === 'history' ? 'destroyed' : { not: 'destroyed' },
        teachingAttempt: {
          userId: query.learnerId,
          taskId: query.taskId,
          participant: { task: { classId: query.classId } },
        },
        ...(match.contains
          ? {
              OR: [
                { name: match },
                { teachingPaperItem: { questionVersion: { title: match } } },
                {
                  teachingAttempt: {
                    participant: {
                      OR: [
                        { username: match },
                        { task: { title: match } },
                        { task: { className: match } },
                      ],
                    },
                  },
                },
              ],
            }
          : {}),
      },
    ],
  };
}

@Injectable()
export class TeachingInstancesService {
  constructor(
    private readonly db: PrismaService,
    private readonly classes: TeachingClassService,
    private readonly nodeActions: RangeInstanceNodeActionsService,
    @Optional() private readonly access?: PlatformAccessService,
    @Optional() private readonly containerPool?: ContainerHostPoolService,
    @Optional() private readonly containerPersistence?: ContainerHostPoolPersistenceService,
    @Optional() private readonly containerExecTerminal?: ContainerExecTerminalService,
    @Optional() private readonly containerProxyAuth?: ContainerProxyAuthService,
    @Optional() private readonly vncProxyAuth?: VncProxyAuthService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
  ) {}

  private async instanceClasses(tx: Tx, request: ScopedRequest, action?: ClassInstanceAction, write = Boolean(action)) {
    const permissions: PermissionKey[] = ['module.teaching.access', 'teaching.instance.read'];
    if (action) permissions.push(`teaching.instance.${action}`);
    return (await this.classes.authorizedClassScope(request.adminUser, request.headers['x-cloud-workspace-id'], permissions, write, tx, 'all')).where;
  }

  private async where(tx: Tx, request: ScopedRequest, mode: RangeInstanceMode | { in: RangeInstanceMode[] }, action?: ClassInstanceAction, write = Boolean(action)) {
    return {
      instanceMode: mode,
      teachingPaperItemId: { not: null },
      teachingAttempt: { participant: { task: { class: await this.instanceClasses(tx, request, action, write) } } },
    } satisfies Prisma.RangeInstanceWhereInput;
  }

  private async workspaceSingleAccess(tx: Tx, actor: ScopedActor, scope: CloudWorkspaceScope, requested: readonly (keyof typeof workspaceSinglePermissions)[]) {
    const target = { type: 'workspace', id: scope.cloudWorkspaceId } as const;
    const grants = await workspaceOperatorGrants(this.access, tx, actor.id, scope);
    const allowed = new Set(requested.filter(action => workspaceSinglePermissions[action].every(permission => hasPermission(grants, actor.id, permission, target))));
    if (!allowed.size) throw new ForbiddenException('当前账号没有此实例的委派操作权限。');
    const where = {
      cloudWorkspaceId: target.id, instanceMode: 'single', ownerUserId: { not: null },
      OR: [
        { teachingAttemptId: null, teachingPaperItemId: null },
        { teachingAttemptId: { not: null }, teachingPaperItemId: { not: null },
          teachingAttempt: { participant: { task: { class: { cloudWorkspaceId: target.id } } } } },
      ],
    } satisfies Prisma.RangeInstanceWhereInput;
    return { allowed, where };
  }

  private async workspaceSingleWhere(tx: Tx, actor: ScopedActor, scope: CloudWorkspaceScope, action: keyof typeof workspaceSinglePermissions) {
    return (await this.workspaceSingleAccess(tx, actor, scope, [action])).where;
  }

  private async workspaceSingleFacts(tx: Tx, rows: Instance[], scope: CloudWorkspaceScope, action: SingleOperation, currentJobId?: string) {
    const candidates = rows.flatMap(row => {
      const deadline = row.expiresAt?.valueOf();
      const accountId = !row.teachingAttempt && deadline && deadline > Date.now() && boundAccountId(row, action, currentJobId);
      return accountId && deadline ? [{ row, accountId, deadline }] : [];
    });
    const facts = await this.powerFacts(tx, rows.filter(row => row.teachingAttempt !== null), action, currentJobId);
    if (!candidates.length) return facts;
    const [accounts, busy] = await Promise.all([
      tx.cloudAccountContext.findMany({ where: { id: { in: candidates.map(item => item.accountId) },
        cloudWorkspaceId: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid!, status: 'ready' }, select: accountSelect }),
      tx.provisionJob.findMany({ where: { rangeInstanceId: { in: candidates.map(item => item.row.id) }, status: activeJobs,
        ...(currentJobId ? { id: { not: currentJobId } } : {}) }, select: { rangeInstanceId: true } }),
    ]);
    const byAccount = new Map(accounts.map(account => [account.id, account]));
    const busyIds = new Set(busy.map(job => job.rangeInstanceId));
    for (const { row, accountId, deadline } of candidates) {
      const config = jsonMap(row.singleInstanceConfig);
      const account = byAccount.get(accountId);
      if (account && account.provider === row.cloudProvider && account.accountUid === config.cloudAccountUid
        && account.regionId === config.regionId && !busyIds.has(row.id)) facts.set(row.id, { deadline, account });
    }
    return facts;
  }

  private rebootFacts(tx: Tx, rows: Instance[], learner: boolean, scope?: CloudWorkspaceScope) {
    return scope ? this.workspaceSingleFacts(tx, rows, scope, 'reboot') : this.powerFacts(tx, rows, 'reboot', undefined, learner);
  }

  async workspaceSingleActions(actor: SessionUserProfile, ids: string[], requested: WorkspaceListAction[] = ['reboot', 'power', 'power_verify', 'lifecycle_verify', 'release']) {
    const result = new Map<string, WorkspaceSingleActions>();
    const scope = workspaceInstanceOperationScope(actor, []);
    const requestedActions = requested.filter(action => workspaceSinglePermissions[action].every(permission => actor.permissions?.includes(permission)));
    if (!scope || !ids.length || !requestedActions.length) return result;
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      let access;
      try { access = await this.workspaceSingleAccess(tx, actor, scope, requestedActions); }
      catch (error) { if (error instanceof ForbiddenException) return result; throw error; }
      const { allowed, where } = access;
      const rows = await tx.rangeInstance.findMany({ where: { ...where, id: { in: ids } }, select });
      if (!rows.length) return result;
      const operations = allowed.has('reboot') || allowed.has('power') || allowed.has('release')
        ? await tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId, status: 'accepted',
          toolName: { in: [rebootTool, privateRebootTool] } }, select: operationSelect }) : [];
      const rebooting = new Set(operations.map(op => jsonMap(op.result).instanceId));
      const [reboot, power, release] = await Promise.all([
        allowed.has('reboot') && this.rebootAvailability(tx, rows, false, { scope, operations }),
        allowed.has('power') && this.workspacePowerAvailability(tx, rows, scope, actor.id, rebooting),
        allowed.has('release') && this.workspaceReleaseAvailability(tx, rows, scope, actor.id, rebooting),
      ]);
      for (const row of rows) {
        const version = row.updatedAt.toISOString(), job = verifiedJob(row), restart = reboot && reboot.get(row.id);
        const review = allowed.has('power_verify') && row.status === 'running' && job?.status === 'failed'
          && isPowerJob(job) && jsonMap(row.powerControl).jobId === job.id;
        result.set(row.id, {
          workspaceLifecycleReview: allowed.has('lifecycle_verify') && job?.status === 'failed' &&
            (row.status === 'create_failed' && ['create', 'retry'].includes(job.jobType) || row.status === 'destroy_failed' && ['destroy', 'retry'].includes(job.jobType))
            ? { version, jobId: job.id } : undefined,
          workspaceReboot: restart && (restart.canReboot || restart.rebootOperation) ? { ...restart, version } : undefined,
          workspacePower: power ? power.get(row.id) : undefined, workspacePowerReview: review ? { version, jobId: job.id } : undefined,
          workspaceRelease: release ? release.get(row.id) : undefined,
        });
      }
      return result;
    }, { isolationLevel: 'RepeatableRead' }));
  }

  workspaceReboot(request: Request, id: string, rawVersion: unknown, rawRequestId: unknown) {
    return this.reboot(request, id, rawVersion, rawRequestId, undefined, this.requireWorkspaceSingleScope(request.adminUser, 'reboot'));
  }

  workspaceRebootStatus(request: Request, id: string, rawRequestId: unknown) {
    return this.rebootStatus(request, id, rawRequestId, undefined, this.requireWorkspaceSingleScope(request.adminUser, 'reboot'));
  }

  assertWorkspaceSingleAccess(request: Request, id: string, action: 'reboot' | 'release' | 'power') {
    const scope = this.requireWorkspaceSingleScope(request.adminUser, action);
    return this.assertWorkspaceAccess(request.adminUser, scope, id, action);
  }

  assertWorkspaceAccess(actor: ScopedActor, scope: CloudWorkspaceScope, id: string, action: keyof typeof workspaceSinglePermissions) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const where = await this.workspaceSingleWhere(tx, actor, scope, action);
      if (!await tx.rangeInstance.findFirst({ where: { id, ...where }, select: { id: true } }))
        throw new NotFoundException('未找到可管理的单机。');
    }));
  }

  assertClassTimingAccess(actor: ScopedActor, scope: CloudWorkspaceScope, id: string, action: WorkspaceTiming) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const access = await this.where(tx, { adminUser: actor, headers: { 'x-cloud-workspace-id': scope.cloudWorkspaceId } }, 'single', action);
      if (!await tx.rangeInstance.findFirst({ where: { id, cloudWorkspaceId: scope.cloudWorkspaceId, ...access }, select: { id: true } }))
        throw new NotFoundException('未找到可管理的班级单机。');
    }));
  }

  async withWorkspaceTiming<T>(actorId: string, scope: CloudWorkspaceScope, id: string, action: WorkspaceTiming,
    work: (db: PrismaService, row: RangeInstanceRecord, binding?: TeachingPowerBinding) => Promise<T>,
    options: { jobId?: string; cancel?: boolean; classTiming?: boolean } = {}) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const actor = await tx.platformUser.findUnique({ where: { id: actorId }, select: { id: true, role: true } });
      if (!actor) throw new ForbiddenException('操作账号已失效。');
      const row = await this.lockSingleTarget(tx, { adminUser: actor, headers: { 'x-cloud-workspace-id': scope.cloudWorkspaceId } }, id, action, undefined, scope, options.classTiming);
      if (options.classTiming && (row.cloudWorkspaceId !== scope.cloudWorkspaceId || !row.teachingAttemptId || !row.teachingPaperItem)) throw new NotFoundException('未找到原班级单机。');
      let binding: TeachingPowerBinding | undefined;
      if (!options.cancel) {
        const ready = await this.readyPower(tx, row, action, options.jobId, false, options.classTiming ? undefined : scope);
        if (!['alibaba_cloud', 'openstack'].includes(ready.account.provider) || ready.account.provider !== scope.provider || ready.account.accountUid !== scope.accountUid
          || ready.account.cloudWorkspaceId !== scope.cloudWorkspaceId
          || scope.cloudAccountContextId && ready.account.id !== scope.cloudAccountContextId)
          throw new ConflictException('实例的原云账号已变化。');
        if (row.teachingAttempt) binding = powerBinding(row, ready.deadline);
      }
      return runInCloudWorkspace({ ...scope, actorUserId: actorId }, async () => {
        const db = tx as unknown as PrismaService;
        const instance = await db.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null;
        if (!instance) throw new NotFoundException('原实例不存在。');
        return work(db, instance, binding);
      });
    }));
  }

  private requireWorkspaceSingleScope(actor: SessionUserProfile, action: keyof typeof workspaceSinglePermissions) {
    const scope = workspaceInstanceOperationScope(actor, workspaceSinglePermissions[action]);
    if (!scope) throw new ForbiddenException('当前账号没有此实例的委派操作权限。');
    return scope;
  }

  private async workspacePowerAvailability(tx: Tx, rows: Instance[], scope: CloudWorkspaceScope, actorId: string, rebooting: ReadonlySet<unknown>) {
    const result = new Map<string, WorkspacePowerAvailability>();
    const powerJobs = rows.flatMap(row => {
      const job = verifiedJob(row);
      return job?.jobType === 'economical_stop' || job?.jobType === 'resume' ? [job] : [];
    });
    const [stops, resumes, operations] = await Promise.all([
      this.workspaceSingleFacts(tx, rows.filter(row => boundAccountId(row, 'economical_stop')), scope, 'economical_stop'),
      this.workspaceSingleFacts(tx, rows.filter(row => boundAccountId(row, 'resume')), scope, 'resume'),
      powerJobs.length ? tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId,
        actorUserId: actorId, toolName: powerTool, OR: powerJobs.map(job => ({ result: { path: ['jobId'], equals: job.id } })) },
        select: { idempotencyKey: true, result: true } }) : [],
    ]);
    const jobsById = new Map(powerJobs.map(job => [job.id, job]));
    const operationsByInstance = new Map(operations.flatMap(operation => {
      const jobId = jsonMap(operation.result).jobId;
      const job = typeof jobId === 'string' ? jobsById.get(jobId) : null;
      return job ? [[job.rangeInstanceId, { requestId: operation.idempotencyKey,
        jobId: job.id, action: job.jobType as PowerAction, status: job.status }] as const] : [];
    }));
    for (const row of rows) {
      const operation = operationsByInstance.get(row.id) ?? null;
      const action = rebooting.has(row.id) ? null : stops.has(row.id) ? 'economical_stop' : resumes.has(row.id) ? 'resume' : null;
      if (operation || action) result.set(row.id, { version: row.updatedAt.toISOString(), action, operation });
    }
    return result;
  }

  workspacePower(request: Request, id: string, body: Parameters<TeachingInstancesService['power']>[2], service: InstancePowerService) {
    return this.power(request, id, body, service, undefined, this.requireWorkspaceSingleScope(request.adminUser, 'power'));
  }

  workspacePowerStatus(request: Request, id: string, requestId: unknown) {
    return this.powerStatus(request, id, requestId, undefined, this.requireWorkspaceSingleScope(request.adminUser, 'power'));
  }

  async workspaceLifecycleVerify(request: Request, id: string, jobId: string, expectedVersion: unknown,
    observe: (row: RangeInstanceRecord) => Promise<{ regionId: string; matchedInstances: { instanceId: string; ownerUserId: string | null }[] }>) {
    const scope = this.requireWorkspaceSingleScope(request.adminUser, 'lifecycle_verify');
    const version = instanceVersion(expectedVersion);
    const withOrigin = <T>(work: (tx: Tx, db: PrismaService, row: RangeInstanceRecord, proven: string[]) => Promise<T>) =>
      runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
        const row = await this.lockSingleTarget(tx, request, id, 'lifecycle_verify', undefined, scope);
        const current = verifiedJob(row), config = jsonMap(row.singleInstanceConfig);
        if (current?.id !== jobId || current.status !== 'failed' || row.updatedAt.toISOString() !== version ||
          !['create_failed', 'destroy_failed'].includes(row.status)) throw new ConflictException('原失败作业或实例版本已变化。');
        if (row.cloudProvider !== scope.provider || config.cloudAccountUid !== scope.accountUid || !config.regionId || !config.cloudAccountContextId ||
          row.teachingAttemptId && (row.ownerUserId !== row.teachingAttempt?.userId || !hasTeachingCreator(row) ||
            row.teachingPaperItem?.paperVersionId !== (row.teachingAttempt?.paperSnapshot ?? row.teachingAttempt?.participant.task)?.paperVersionId))
          throw new ConflictException('实例的账号、地域或教学归属无法核验。');
        return runInCloudWorkspace(scope, async () => {
          const db = tx as unknown as PrismaService;
          const [instance, job] = await Promise.all([
            db.rangeInstance.findUnique({ where: { id } }) as unknown as Promise<RangeInstanceRecord | null>,
            db.provisionJob.findUnique({ where: { id: jobId } }) as unknown as Promise<ProvisionJobRecord | null>,
          ]);
          const operation = job?.jobType === 'retry' ? job.topologySnapshot?.operation : job?.jobType;
          if (!instance || operation !== (row.status === 'create_failed' ? 'create' : 'destroy')) throw new ConflictException('作业用途与当前失败状态不一致。');
          const sourceId = config.opentofuCreateJobId ?? config.nativeCreateJobId;
          const source = typeof sourceId === 'string' ? await db.provisionJob.findUnique({ where: { id: sourceId } }) as unknown as ProvisionJobRecord | null : null;
          const proven = source?.startedAt && source.rangeInstanceId === id && source.cloudWorkspaceId === scope.cloudWorkspaceId &&
            (source.jobType === 'create' || source.jobType === 'retry' && source.topologySnapshot?.operation === 'create')
            ? [...await readProvenSingleInstanceIds(db, instance, { independentOnly: true })].sort() : [];
          return work(tx, db, instance, proven);
        });
      }));
    const initial = await withOrigin(async (_tx, _db, row, proven) => ({ row, proven }));
    // Cloud reads run outside database locks. Only an independent creation receipt can identify a matching host.
    const observation = initial.proven.length ? await observe(initial.row) : null;
    const checkedAt = new Date();
    return withOrigin(async (tx, db, row, proven) => {
      if (JSON.stringify(proven) !== JSON.stringify(initial.proven) || observation && observation.regionId !== row.singleInstanceConfig?.regionId)
        throw new ConflictException('实例来源在核验期间发生变化。');
      const matches = observation?.matchedInstances ?? [];
      const verified = proven.length === 1 && matches.length === 1 && matches[0].instanceId === proven[0] && matches[0].ownerUserId === row.ownerUserId;
      const result = { jobId, checkedAt: checkedAt.toISOString(), state: verified ? 'matched' : 'unconfirmed',
        message: verified ? '已核对原创建回执、云账号、地域和当前云主机。' : '现有回执和云端记录不足以确认原主机。' };
      await db.provisionJobStepLog.create({ data: { cloudWorkspaceId: scope.cloudWorkspaceId, jobId, stepName: 'workspace_lifecycle_source_observation',
        status: 'succeeded', message: JSON.stringify({ ...result, actorUserId: request.adminUser.id }), finishedAt: checkedAt } });
      await recordPlatformAudit(tx, request, 'workspace_single_instance_lifecycle_verify', id, { jobId, state: result.state }, 'single_instance');
      return result;
    });
  }

  workspacePowerVerify(request: Request, id: string, jobId: string, expectedVersion: unknown, service: InstancePowerService) {
    const scope = this.requireWorkspaceSingleScope(request.adminUser, 'power_verify');
    const version = instanceVersion(expectedVersion);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const row = await this.lockSingleTarget(tx, request, id, 'power_verify', undefined, scope);
      const current = verifiedJob(row);
      if (!current || current.id !== jobId || !isPowerJob(current) || jsonMap(row.powerControl).jobId !== jobId)
        throw new NotFoundException('未找到当前实例的原电源作业。');
      if (current.status === 'failed' && row.updatedAt.toISOString() !== version)
        throw new ConflictException('实例状态已变化，请核对当前状态。');
      const result = await runInCloudWorkspace(scope, async () => {
        const db = tx as unknown as PrismaService;
        const [instance, job] = await Promise.all([
          db.rangeInstance.findUnique({ where: { id } }) as unknown as Promise<RangeInstanceRecord | null>,
          db.provisionJob.findUnique({ where: { id: jobId } }) as unknown as Promise<ProvisionJobRecord | null>,
        ]);
        if (!instance || !job) throw new NotFoundException('未找到当前实例的原电源作业。');
        return service.reconcileOriginalPowerJob(db, instance, job);
      });
      if (result.observeOnly) await recordPlatformAudit(tx, request, 'workspace_single_instance_power_verify', id,
        { jobId }, row.teachingAttemptId ? 'teaching_instance' : 'single_instance');
      return result;
    }));
  }

  private async workspaceReleaseAvailability(tx: Tx, rows: Instance[], scope: CloudWorkspaceScope, actorId: string, rebooting: ReadonlySet<unknown>) {
    const result = new Map<string, WorkspaceReleaseAvailability>();
    const originalJobs = new Map(rows.flatMap(row => {
      const job = verifiedJob(row);
      return job?.jobType === 'destroy' ? [[job.id, { job, row }] as const] : [];
    }));
    const [active, receipts] = await Promise.all([
      tx.provisionJob.findMany({ where: { rangeInstanceId: { in: rows.map(row => row.id) }, status: activeJobs },
        select: { rangeInstanceId: true } }),
      originalJobs.size ? tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: scope.cloudWorkspaceId, actorUserId: actorId,
        toolName: workspaceReleaseTool, OR: [...originalJobs.keys()].map(id => ({ result: { path: ['jobId'], equals: id } })) },
        select: { idempotencyKey: true, result: true } }) : [],
    ]);
    const busy = new Set(active.map(job => job.rangeInstanceId));
    for (const row of rows) {
      const origin = releaseOrigin(row);
      const canRelease = delegatedReleasable.includes(row.status) && !busy.has(row.id) && !rebooting.has(row.id)
        && origin?.accountUid === scope.accountUid && row.cloudProvider === scope.provider;
      if (canRelease) result.set(row.id, { version: row.updatedAt.toISOString(), canRelease, operation: null });
    }
    for (const receipt of receipts) {
      const jobId = jsonMap(receipt.result).jobId;
      const original = typeof jobId === 'string' ? originalJobs.get(jobId) : null;
      if (!original) continue;
      const { job, row } = original;
      const status = learnerReleaseStatus(row.status, job.status);
      result.set(row.id, { version: row.updatedAt.toISOString(), canRelease: status === 'needs_review' && result.get(row.id)?.canRelease === true,
        operation: { requestId: receipt.idempotencyKey, jobId: job.id, status } });
    }
    return result;
  }

  workspaceReleaseStatus(request: Request, id: string, rawRequestId: unknown) {
    const scope = this.requireWorkspaceSingleScope(request.adminUser, 'release');
    const requestId = requestIdentifier(rawRequestId);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const row = await tx.rangeInstance.findFirst({ where: { ...await this.workspaceSingleWhere(tx, request.adminUser, scope, 'release'), id },
        select: { id: true, status: true, cloudWorkspaceId: true } });
      if (!row) throw new NotFoundException('未找到可管理的单机。');
      const operation = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: {
        cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: request.adminUser.id, toolName: workspaceReleaseTool, idempotencyKey: requestId,
      } }, select: { result: true } });
      return this.readReleaseReceipt(tx, row, operation?.result ?? null, requestId);
    }));
  }

  workspaceRelease(request: Request, id: string, rawVersion: unknown, rawRequestId: unknown) {
    const scope = this.requireWorkspaceSingleScope(request.adminUser, 'release');
    const version = instanceVersion(rawVersion);
    const requestId = requestIdentifier(rawRequestId);
    const actorId = request.adminUser.id;
    const argumentsHash = powerHash([id, version]);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const row = await this.lockSingleTarget(tx, request, id, 'release', undefined, scope);
      const use = { cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: actorId, toolName: workspaceReleaseTool, idempotencyKey: requestId };
      const prior = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: use } });
      if (prior) {
        if (prior.argumentsHash !== argumentsHash) throw new ConflictException('回收请求编号对应其他实例或版本。');
        return this.readReleaseReceipt(tx, row, prior.result, requestId);
      }
      if (row.updatedAt.toISOString() !== version || !delegatedReleasable.includes(row.status))
        throw new ConflictException('实例状态已变化，请刷新后核对。');
      await this.assertReleaseOrigin(tx, row, scope);
      const job = await enqueueTeachingInstanceDestroy(tx, row, actorId);
      this.containerExecTerminal?.closeSessionsForInstance(row.id, 'instance_release_queued');
      await tx.idempotentOperation.create({ data: { ...use, argumentsHash, operationId: randomUUID(), status: 'succeeded',
        result: { instanceId: row.id, jobId: job.id } } });
      const classId = row.teachingAttempt?.participant.task.classId;
      await recordPlatformAudit(tx, request, workspaceReleaseTool, id, { jobId: job.id, requestId, ...(classId ? { classId } : {}) },
        classId ? 'teaching_instance' : 'single_instance');
      return { requestId, jobId: job.id, status: 'pending_destroy' as const };
    }));
  }

  private async assertReleaseOrigin(tx: Tx, row: Instance, scope: CloudWorkspaceScope) {
    const origin = releaseOrigin(row);
    if (!origin || origin.accountUid !== scope.accountUid || row.cloudProvider !== scope.provider)
      throw new ConflictException('缺少原创建账号或实例来源，暂不能回收。');
    const [account, reboot, packing] = await Promise.all([
      tx.cloudAccountContext.findFirst({ where: { id: origin.id, accountUid: scope.accountUid, cloudWorkspaceId: row.cloudWorkspaceId,
        provider: scope.provider, regionId: origin.regionId, status: 'ready' }, select: { id: true } }),
      tx.idempotentOperation.count({ where: { ...this.operationsFor(row, rebootToolFor(row)), status: 'accepted' } }),
      tx.packedImageArtifact.count({ where: { sourceRangeInstanceId: row.id, status: { in: ['pending', 'creating', 'deleting'] } } }),
    ]);
    if (!account) throw new ConflictException('原创建云账号不可用，请核对账号。');
    if (reboot || packing) throw new ConflictException('请核对原重启或等待镜像任务结束后回收。');
    const existing = await runInCloudWorkspace(scope, async () => {
      const db = tx as unknown as PrismaService;
      const instance = await db.rangeInstance.findUnique({ where: { id: row.id } }) as unknown as RangeInstanceRecord | null;
      if (!instance) return false;
      try { return (await readProvenSingleInstanceIds(db, instance, { independentOnly: true })).has(origin.host); }
      catch { return false; }
    });
    if (!existing) throw new ConflictException('未能核验原开通作业与主机来源。');
  }

  private async powerFacts(tx: Tx, rows: Instance[], action: SingleOperation = 'reboot', currentJobId?: string, learnerActor = false) {
    if (!rows.length) return new Map<string, { account: FrozenAccount; deadline: number }>();
    const accountsByInstance = new Map(rows.map(row => [row.id, boundAccountId(row, action, currentJobId)]));
    const accountIds = [...new Set([...accountsByInstance.values()].filter((value): value is string => value !== null))];
    const learnerIds = [...new Set(rows.map(row => row.teachingAttempt!.userId))];
    const [accounts, jobRows, participationByLearner] = await Promise.all([
      tx.cloudAccountContext.findMany({ where: { id: { in: accountIds }, status: 'ready' }, select: accountSelect }),
      tx.provisionJob.findMany({ where: { rangeInstanceId: { in: rows.map(row => row.id) }, status: activeJobs,
        ...(currentJobId ? { id: { not: currentJobId } } : {}) },
        select: { rangeInstanceId: true } }),
      typeof tx.$queryRaw === 'function'
        ? readLearnerParticipation(tx, learnerIds, new Date())
        : (async () => {
            const [learners, provisioning] = await Promise.all([
              tx.platformUser.findMany({ where: { id: { in: learnerIds } }, include: {
                ...accountAccessInclude, roleAssignments: { where: { status: 'active', scopeType: 'platform' },
                  include: { role: { include: { permissions: true } } } },
              } }),
              tx.identityProvisioning.findMany({ where: { platformUserId: { in: learnerIds }, NOT: { phase: 'completed' } },
                select: { platformUserId: true, phase: true } }),
            ]);
            const blocked = new Set(provisioning.filter(row => provisioningBlocksAccess(row.phase)).map(row => row.platformUserId));
            return new Map(learners.map(learner => {
              const permissions = new Set(learner.roleAssignments.flatMap(assignment =>
                effectivePermissions(assignment.role.key, assignment.role.permissions.map(item => item.permission))));
              const ok = learner.lifecycleType === 'class_managed' && !blocked.has(learner.id) && hasCurrentOidcIdentity(learner)
                && !accountAccessIssue(learner) && permissions.has('module.assessment.access') && permissions.has('learning.task.participate');
              const enrollments = learner.classEnrollments.filter(
                e => !e.removedAt && !e.legacyReviewRequired && !e.class.deletedAt,
              );
              const current = enrollments[0] ?? learner.classEnrollments[0];
              return [learner.id, {
                issue: ok ? null : 'denied',
                enrollments,
                current,
                enrollmentForClass: (classId: string) => enrollments.find(e => e.classId === classId),
              }] as const;
            }));
          })(),
    ]);
    const active = new Set(jobRows.map(row => row.rangeInstanceId));
    const accountById = new Map(accounts.map(account => [account.id, account]));
    const nowMs = Date.now();
    return new Map(rows.flatMap(row => {
      const account = accountById.get(accountsByInstance.get(row.id) ?? '');
      const { userId, participant } = row.teachingAttempt!;
      const snapshot = participationByLearner.get(userId);
      if (!snapshot || snapshot.issue) return [];
      const matched = snapshot.enrollmentForClass?.(participant.task.classId)
        ?? snapshot.enrollments?.find(e => e.classId === participant.task.classId);
      const fallback = snapshot.enrollments?.find(
        e => e.class.cloudWorkspaceId === row.cloudWorkspaceId && e.class.expiresAt && e.class.expiresAt.getTime() > nowMs,
      ) ?? snapshot.current;
      const enrolledClass = (matched ?? fallback)?.class;
      if (!enrolledClass?.expiresAt || !matchesAccount(row, account) || active.has(row.id)
        || ((!learnerActor || participant.task.kind === 'practice') && enrolledClass.id !== participant.task.classId)
        || enrolledClass.cloudWorkspaceId !== row.cloudWorkspaceId) return [];
      const deadline = restartBefore(row, learnerActor ? enrolledClass.expiresAt : undefined, action !== 'expiry');
      if (deadline === null || deadline <= nowMs) return [];
      return [[row.id, { deadline, account: account! }] as const];
    }));
  }

  private operationsFor(row: Pick<Instance, 'id' | 'cloudWorkspaceId'>, toolName = rebootTool) {
    return { cloudWorkspaceId: row.cloudWorkspaceId, toolName,
      result: { path: ['instanceId'], equals: row.id } } satisfies Prisma.IdempotentOperationWhereInput;
  }

  private async powerList(tx: Tx, request: ScopedRequest, rows: Instance[], learnerScope?: Prisma.RangeInstanceWhereInput) {
    const actions = new Map<string, PowerAction>();
    const live = learnerScope ? rows : rows.filter(row => (restartBefore(row) ?? 0) > Date.now());
    if (!live.length) return actions;
    let where: Prisma.RangeInstanceWhereInput;
    try { where = learnerScope ?? await this.where(tx, request, 'single', 'power'); }
    catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return actions;
      throw error;
    }
    const [allowedRows, unresolvedReboots] = await Promise.all([
      tx.rangeInstance.findMany({ where: { ...where, id: { in: live.map(row => row.id) } }, select: { id: true } }),
      tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: { in: [...new Set(live.map(row => row.cloudWorkspaceId))] },
        toolName: rebootTool, status: 'accepted' }, select: { result: true } }),
    ]);
    const blocked = new Set(unresolvedReboots.map(row => jsonMap(row.result ?? undefined).instanceId));
    const allowed = new Set(allowedRows.filter(row => !blocked.has(row.id)).map(row => row.id));
    for (const action of ['economical_stop', 'resume'] as const) {
      const candidates = live.filter(row => allowed.has(row.id) && boundAccountId(row, action));
      if (candidates.length) for (const id of (await this.powerFacts(tx, candidates, action, undefined, Boolean(learnerScope))).keys()) actions.set(id, action);
    }
    return actions;
  }

  rangePowerActions(actor: ScopedActor, workspaceId: string, ids: string[]) {
    if (!ids.length) return Promise.resolve(new Map<string, PowerAction>());
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const rows = await tx.rangeInstance.findMany({ where: { id: { in: ids }, cloudWorkspaceId: workspaceId,
        instanceMode: 'single', teachingAttemptId: { not: null }, teachingPaperItemId: { not: null } }, select });
      return this.powerList(tx, { adminUser: actor, headers: { 'x-cloud-workspace-id': workspaceId } }, rows);
    }));
  }

  private async readyPower(tx: Tx, row: Instance, action: SingleOperation, jobId?: string, learnerActor = false, workspace?: CloudWorkspaceScope) {
    const ready = (workspace
      ? await this.workspaceSingleFacts(tx, [row], workspace, action, jobId)
      : await this.powerFacts(tx, [row], action, jobId, learnerActor)).get(row.id);
    if (!ready || ready.deadline <= Date.now()) throw new ConflictException('当前实例、云账号或作答期限不允许此电源操作。');
    if (!jobId && await tx.idempotentOperation.count({ where: { ...this.operationsFor(row, rebootToolFor(row)), status: 'accepted' } }))
      throw new ConflictException('请先核对原重启请求。');
    return ready;
  }

  previewRangePower(actor: ScopedActor, id: string, workspaceId: string, action: PowerAction) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const row = await this.lockSingleTarget(tx, { adminUser: actor, headers: { 'x-cloud-workspace-id': workspaceId } }, id, 'power');
      const ready = await this.readyPower(tx, row, action);
      return powerBinding(row, ready.deadline);
    }));
  }

  queueRangePower(actor: ScopedActor, plan: PowerPlan, action: PowerAction, expectedVersion: string, service: InstancePowerService) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const row = await this.lockSingleTarget(tx, {
        adminUser: actor, headers: { 'x-cloud-workspace-id': plan.cloudWorkspaceId },
      }, plan.instanceId, 'power');
      const ready = await this.readyPower(tx, row, action);
      const binding = powerBinding(row, ready.deadline);
      if (!plan.teaching || plan.target.kind !== 'single' || plan.target.id !== row.id || row.updatedAt.toISOString() !== expectedVersion
        || JSON.stringify(plan.teaching) !== JSON.stringify(binding) || Date.now() >= ready.deadline
        || ready.account.id !== plan.cloudAccountContextId || ready.account.accountUid !== plan.accountUid || ready.account.regionId !== plan.regionId)
        throw new ConflictException('班级实例或作答期限已变化，请重新预览。');
      const job = await this.queuePower(tx, row, ready.account, actor.id, plan, action, service);
      return job;
    }));
  }

  private async queuePower(tx: Tx, row: Instance, account: FrozenAccount, actorId: string, plan: PowerPlan, action: PowerAction, service: InstancePowerService) {
    const result = await runInCloudWorkspace({ cloudWorkspaceId: row.cloudWorkspaceId, provider: account.provider,
      accountUid: account.accountUid, cloudAccountContextId: account.id, actorUserId: actorId }, async () => {
      const db = tx as unknown as PrismaService;
      const original = await db.rangeInstance.findUnique({ where: { id: row.id } }) as unknown as RangeInstanceRecord | null;
      if (!original) throw new NotFoundException('原实例不存在。');
      return service.queueTask(db, original, plan, action, actorId);
    });
    if (!result?.job) throw new ConflictException('原实例已变化，未受理电源任务。');
    return result.job;
  }

  private async storedPower(tx: Tx, row: Instance, requestId: string, actorId: string, argumentsHash?: string): Promise<PowerReceipt | null> {
    const operation = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: {
      cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: actorId, toolName: powerTool, idempotencyKey: requestId,
    } } });
    if (!operation) return null;
    const result = jsonMap(operation.result ?? undefined);
    if (result.instanceId !== row.id || argumentsHash !== undefined && argumentsHash !== operation.argumentsHash)
      throw new ConflictException('电源请求编号对应其他实例、版本或动作。');
    if (typeof result.jobId !== 'string') throw new ConflictException('原电源作业待核对。');
    const job = await tx.provisionJob.findFirst({ where: { id: result.jobId, cloudWorkspaceId: row.cloudWorkspaceId, rangeInstanceId: row.id,
      triggeredBy: actorId, jobType: { in: ['economical_stop', 'resume'] } }, select: { id: true, jobType: true, status: true } });
    if (!job) throw new NotFoundException('未找到原电源作业。');
    return { requestId, jobId: job.id, action: job.jobType as PowerAction, status: job.status };
  }

  getLearnerView(request: Request, target: LearnerInstanceTarget) {
    return this.learnerInstances(request, target);
  }

  async learnerInstances(request: Request, target: LearnerInstanceTarget) {
    const response = await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const actorId = request.adminUser.id;
      const eligibility = await resolveLearnerInstanceTarget(tx, actorId, request.headers['x-cloud-workspace-id'], target);
      const availability = await learnerEnvironmentState(tx, eligibility);
      if (availability.environment.mode === 'range') {
        return { range: await this.learnerRangeView(tx, eligibility), environment: availability.environment };
      }
      const scope = learnerSingleInstanceWhere(eligibility, true);
      const rows = await tx.rangeInstance.findMany({ where: scope, select, orderBy: { id: 'asc' } });
      const current = rows.filter(row => row.status !== 'destroyed');
      const previous = rows.filter(row => row.status === 'destroyed');
      const [actions, restart, busy, releases, creating] = await Promise.all([
        this.powerList(tx, request, current, scope), this.rebootList(tx, request, current, scope),
        tx.provisionJob.findMany({ where: { rangeInstanceId: { in: current.map(row => row.id) }, status: activeJobs }, select: { rangeInstanceId: true } }),
        previous.length ? tx.idempotentOperation.findMany({ where: { actorUserId: actorId, OR: previous.map(row => this.operationsFor(row, releaseTool)) }, select: { result: true } }) : [],
        tx.rangeInstance.findMany({ where: { singleInstanceBatchId: { in: current.flatMap(row => row.singleInstanceBatchId ? [row.singleInstanceBatchId] : []) },
          OR: [{ status: { in: ['pending_create', 'creating'] } }, { jobs: { some: { jobType: { in: ['create', 'retry'] }, status: activeJobs } } }] }, select: { singleInstanceBatchId: true } }),
      ]);
      const openStackSingleIds = rows.filter(row => row.cloudProvider === 'openstack').map(row => row.id);
      const singleLeasesByInstance = new Map<string, PersistedContainerHostLease>();
      if (openStackSingleIds.length > 0 && this.containerPersistence) {
        const leases = await this.containerPersistence
          .listLeases(eligibility.workspaceId, { ownerUserId: actorId })
          .catch(() => [] as PersistedContainerHostLease[]);
        for (const lease of leases) {
          if (openStackSingleIds.includes(lease.instanceId) && !singleLeasesByInstance.has(lease.instanceId)) {
            singleLeasesByInstance.set(lease.instanceId, lease);
          }
        }
      }
      let openStackTargetAccessMode: OpenStackTargetAccessMode = 'direct_fip';
      let openStackSingleMappings = new Map<string, PlatformAccessEntry[]>();
      if (openStackSingleIds.length > 0 && this.portMappings) {
        const leaseIds = [...singleLeasesByInstance.values()].map(lease => lease.id);
        const [cfg, grouped] = await Promise.all([
          this.portMappings.resolveWorkspaceAccessConfig(eligibility.workspaceId),
          this.portMappings.listActiveMappingsForResources(
            eligibility.workspaceId,
            ['single_vm', 'single_container'],
            [...openStackSingleIds, ...leaseIds],
          ),
        ]).catch(() => [null, null] as const);
        if (cfg) openStackTargetAccessMode = cfg.targetAccessMode;
        if (grouped) openStackSingleMappings = grouped;
      }
      const closed = new Set(releases.map(operation => jsonMap(operation.result).instanceId));
      const active = new Set(busy.map(job => job.rangeInstanceId));
      const batches = new Set(creating.map(row => row.singleInstanceBatchId));
      return { environment: availability.environment, items: rows.filter(row => row.status !== 'destroyed' || closed.has(row.id)).map(row => {
        const info = present(row), reboot = restart.get(row.id), job = verifiedJob(row);
        const releasing = ['pending_destroy', 'destroying', 'destroyed'].includes(row.status);
        const state = releasing ? (job?.jobType === 'destroy' ? learnerReleaseStatus(row.status, job.status) : 'needs_review')
          : info.powerState ?? row.status;
        const base = { id: row.id, name: row.name, mode: 'single' as const, state, version: info.version, action: actions.get(row.id) ?? null,
          canReboot: reboot?.canReboot === true,
          canRelease: learnerReleasable.includes(row.status) && !active.has(row.id) && !batches.has(row.singleInstanceBatchId),
          entries: availability.configured ? learnerAccessEntries(row, state, availability.ports) : [] };
        if (row.cloudProvider !== 'openstack') return base;
        const lease = singleLeasesByInstance.get(row.id);
        const config = jsonMap(row.singleInstanceConfig);
        const isContainer = Boolean(lease) || config.kind === 'container' || config.runtimeKind === 'container';
        const isRunning = state === 'running';
        const hideRawFip = openStackTargetAccessMode === 'platform_port_mapping';
        const openStackBase = hideRawFip ? { ...base, entries: [] } : base;
        const allowedSinglePorts = availability.configured ? availability.ports : [];
        if (isContainer) {
          const external = resolveContainerNodeHttpProxy(lease);
          const httpProxyEnabled = external?.mode === 'http_proxy' && Boolean(external.upstreamUrl);
          const rawContainerPortMappings =
            (lease ? openStackSingleMappings.get(lease.id) : undefined) ??
            openStackSingleMappings.get(row.id) ??
            [];
          const containerPortMappings = rawContainerPortMappings.filter((m) =>
            isAllowedLearnerPortMapping(m, allowedSinglePorts),
          );
          return {
            ...openStackBase,
            kind: 'container' as const,
            accessMode: openStackTargetAccessMode,
            targetAccessMode: openStackTargetAccessMode,
            platformPortMappings: containerPortMappings,
            canOpenVnc: false,
            canExecTerminal: isRunning,
            httpProxyEnabled,
            proxyPath: httpProxyEnabled ? `/container-proxy/${encodeURIComponent(row.id)}/` : null,
          };
        }
        const allowedVmPortMappings = (openStackSingleMappings.get(row.id) ?? []).filter((m) =>
          isAllowedLearnerPortMapping(m, allowedSinglePorts),
        );
        return {
          ...openStackBase,
          kind: 'vm' as const,
          accessMode: openStackTargetAccessMode,
          targetAccessMode: openStackTargetAccessMode,
          platformPortMappings: allowedVmPortMappings,
          canOpenVnc: isRunning,
          canExecTerminal: false,
          httpProxyEnabled: false,
          proxyPath: null,
        };
      }) };
    }));
    if (!response.range) return response;
    const { range, environment } = response;
    return { environment, items: await this.projectLearnerRangeNodes(request, target, range) };
  }

  private async learnerRangeView(tx: Tx, eligibility: LearnerEnvironmentTarget) {
    const scope = learnerRangeInstanceWhere(eligibility, true);
    const configuration = rangeLaunchConfiguration(eligibility);
    if (!scope || !configuration) throw new NotFoundException('未找到可操作的编排环境。');
    const rows = await tx.rangeInstance.findMany({ where: scope, select, orderBy: { id: 'asc' } });
    const releases = await tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: eligibility.workspaceId, actorUserId: eligibility.userId,
      toolName: releaseTool, OR: rows.filter(row => row.status === 'destroyed').map(row => this.operationsFor(row, releaseTool)) },
    select: { result: true } });
    const released = new Set(releases.map(operation => jsonMap(operation.result).instanceId));
    const busy = await tx.provisionJob.findMany({ where: { cloudWorkspaceId: eligibility.workspaceId, rangeInstanceId: { in: rows.map(row => row.id) },
      status: activeJobs }, select: { rangeInstanceId: true } });
    const pendingNodeActions = await tx.idempotentOperation.findMany({ where: { cloudWorkspaceId: eligibility.workspaceId,
      toolName: { in: teachingRangeNodePowerTools }, status: 'accepted', OR: rows.map(row => ({ result: { path: ['instanceId'], equals: row.id } })) }, select: { result: true } });
    return { eligibility, configuration, rows: rows.filter(row => row.status !== 'destroyed' || released.has(row.id)),
      busy: new Set(busy.map(job => job.rangeInstanceId)), pendingNodeActions };
  }

  private async projectLearnerRangeNodes(request: Request, target: LearnerInstanceTarget, view: Awaited<ReturnType<TeachingInstancesService['learnerRangeView']>>) {
    const { configuration, eligibility } = view;
    const { source, nodes } = configuration;
    const openStackRangeIds = view.rows.filter(row => row.cloudProvider === 'openstack').map(row => row.id);
    let rangeTargetAccessMode: OpenStackTargetAccessMode = 'direct_fip';
    let rangePortMappingsById = new Map<string, PlatformAccessEntry[]>();
    if (openStackRangeIds.length > 0 && this.portMappings) {
      const [cfg, grouped] = await Promise.all([
        this.portMappings.resolveWorkspaceAccessConfig(eligibility.workspaceId),
        this.portMappings.listActiveMappingsForResources(
          eligibility.workspaceId,
          ['range_dnat', 'range_vm'],
          openStackRangeIds,
        ),
      ]).catch(() => [null, null] as const);
      if (cfg) rangeTargetAccessMode = cfg.targetAccessMode;
      if (grouped) rangePortMappingsById = grouped;
    }
    return Promise.all(view.rows.map(async row => {
      const job = verifiedJob(row), busy = view.busy.has(row.id);
      const state = ['pending_destroy', 'destroying', 'destroyed'].includes(row.status)
        ? job?.jobType === 'destroy' ? learnerReleaseStatus(row.status, job.status) : 'needs_review'
        : row.status;
      const binding = jsonMap(jsonMap(row.resourceSummary).executionContext);
      const vmNodeKeys = nodes.filter(node => node.kind !== 'container').map(node => node.key);
      const mayRead = !busy && row.status === 'running' && binding.cloudAccountContextId === source.cloudAccountContextId
        && binding.cloudAccountUid === source.cloudAccountUid && binding.regionId === source.regionId && binding.zoneId === source.zoneId
        && row.cloudProvider === source.provider && nodes.length > 0;
      let facts: Awaited<ReturnType<RangeInstanceNodeActionsService['readTeachingRangeNodes']>>['facts'] | undefined;
      if (mayRead && vmNodeKeys.length > 0) {
        facts = await runInCloudWorkspace({ cloudWorkspaceId: eligibility.workspaceId, cloudAccountContextId: source.cloudAccountContextId,
          provider: source.provider, accountUid: source.cloudAccountUid, actorUserId: eligibility.userId },
        () => this.nodeActions.readTeachingRangeNodes(row as unknown as RangeInstanceRecord, vmNodeKeys)).then(result => result.facts, () => undefined);
        await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
          const current = await resolveLearnerInstanceTarget(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], target);
          const where = learnerRangeInstanceWhere(current, false);
          if (!where || !await tx.rangeInstance.count({ where: { ...where, id: row.id, updatedAt: row.updatedAt, status: 'running' } }))
            throw new ConflictException('环境状态已变化。');
        }));
      }
      const pending = new Set(view.pendingNodeActions.map(operation => jsonMap(operation.result))
        .filter(result => result.instanceId === row.id).map(result => result.nodeId));
      const isOpenStack = row.cloudProvider === 'openstack';
      const containerNodeKeys = new Set<string>(nodes.filter(node => node.kind === 'container').map(node => node.key));
      const containerDeploymentsByNode = new Map<string, { status: string }>();
      const containerLeaseByNode = new Map<string, PersistedContainerHostLease>();
      let openStackRangeLease: PersistedContainerHostLease | undefined;
      if (isOpenStack) {
        if (this.containerPool) {
          for (const dep of this.containerPool.listRangeDeployments(row.id)) {
            containerNodeKeys.add(dep.nodeKey);
            containerDeploymentsByNode.set(dep.nodeKey, { status: dep.status });
          }
        }
        const [graphRow, leases] = await Promise.all([
          runInSystemCloudWorkspaceScope(() =>
            this.db.rangeInstance
              .findUnique({ where: { id: row.id }, select: { runtimeTopologyGraph: true } })
              .catch(() => null),
          ),
          this.containerPersistence
            ? runInSystemCloudWorkspaceScope(() =>
                this.containerPersistence!
                  .listLeases(row.cloudWorkspaceId, { ownerUserId: eligibility.userId })
                  .catch(() => [] as PersistedContainerHostLease[]),
              )
            : Promise.resolve([] as PersistedContainerHostLease[]),
        ]);
        const graphNodes = Array.isArray(jsonMap(graphRow?.runtimeTopologyGraph ?? undefined).nodes)
          ? (jsonMap(graphRow?.runtimeTopologyGraph ?? undefined).nodes as unknown[]).map(v => jsonMap(v as Prisma.JsonValue))
          : [];
        for (const gn of graphNodes) {
          if (gn.kind === 'container' && typeof gn.id === 'string') containerNodeKeys.add(gn.id);
        }
        const instanceLeases = leases.filter(lease => lease.instanceId === row.id);
        openStackRangeLease = instanceLeases[0];
        for (const lease of instanceLeases) {
          const details = jsonMap(lease.deploymentDetails as Prisma.JsonValue);
          if (typeof details.nodeKey === 'string') {
            containerNodeKeys.add(details.nodeKey);
            containerLeaseByNode.set(details.nodeKey, lease);
          }
          for (const listKey of ['deployments', 'containers'] as const) {
            const detailItems = details[listKey];
            if (Array.isArray(detailItems)) {
              for (const item of detailItems) {
                const rec = jsonMap(item as Prisma.JsonValue);
                if (typeof rec.nodeKey === 'string') {
                  containerNodeKeys.add(rec.nodeKey);
                  containerLeaseByNode.set(rec.nodeKey, lease);
                  if (!containerDeploymentsByNode.has(rec.nodeKey) && typeof rec.status === 'string') {
                    containerDeploymentsByNode.set(rec.nodeKey, { status: rec.status });
                  }
                }
              }
            }
          }
        }
      }
      const rowPortMappings = isOpenStack ? (rangePortMappingsById.get(row.id) ?? []) : [];
      const hideRawRangeFip = isOpenStack && rangeTargetAccessMode === 'platform_port_mapping';
      const filteredNodeMappingsByKey = new Map<string, PlatformAccessEntry[]>();
      const visibleRowPortMappings: PlatformAccessEntry[] = [];
      const seenVisibleMappings = new Set<string>();
      if (isOpenStack) {
        for (const node of nodes) {
          const matched = rowPortMappings.filter(
            (m) => matchesRangeNodePortMapping(m, node.key) && isAllowedLearnerPortMapping(m, node.ports),
          );
          filteredNodeMappingsByKey.set(node.key, matched);
          for (const entry of matched) {
            const dedupKey = `${entry.nodeKey ?? ''}:${entry.publicHost}:${entry.publicPort}:${entry.targetPort}:${entry.protocol}`;
            if (!seenVisibleMappings.has(dedupKey)) {
              seenVisibleMappings.add(dedupKey);
              visibleRowPortMappings.push(entry);
            }
          }
        }
      }
      return { id: row.id, name: row.name, state, mode: 'range' as const, version: row.updatedAt.toISOString(), action: null,
        canReboot: false, canRelease: learnerReleasable.includes(row.status) && !busy, entries: [],
        ...(isOpenStack ? { accessMode: rangeTargetAccessMode, targetAccessMode: rangeTargetAccessMode, platformPortMappings: visibleRowPortMappings } : {}),
        nodes: nodes.map(node => {
          const fact = facts?.get(node.key);
          const running = fact?.state === 'running', canOperate = !pending.has(node.key);
          const nodePortMappings = isOpenStack
            ? (filteredNodeMappingsByKey.get(node.key) ?? [])
            : [];
          const baseNode = { id: node.key, name: node.name, state: fact?.state ?? 'unknown',
            entries: !hideRawRangeFip && fact?.ip ? [{ ip: fact.ip, ports: node.ports }] : [],
            canStart: canOperate && fact?.state === 'stopped', canStop: canOperate && running, canReboot: canOperate && running };
          if (!isOpenStack) return baseNode;
          if (containerNodeKeys.has(node.key)) {
            const nodeLease = containerLeaseByNode.get(node.key) ?? openStackRangeLease;
            const dep = containerDeploymentsByNode.get(node.key);
            const containerRunning = dep ? dep.status === 'running' : row.status === 'running' && nodeLease?.status === 'active';
            const external = resolveContainerNodeHttpProxy(nodeLease, node.key);
            const httpProxyEnabled = external?.mode === 'http_proxy' && Boolean(external.upstreamUrl);
            return {
              ...baseNode,
              state: containerRunning ? ('running' as const) : baseNode.state,
              kind: 'container' as const,
              accessMode: rangeTargetAccessMode,
              targetAccessMode: rangeTargetAccessMode,
              platformPortMappings: nodePortMappings,
              canOpenVnc: false,
              canExecTerminal: containerRunning,
              httpProxyEnabled,
              proxyPath: httpProxyEnabled ? `/container-proxy/${encodeURIComponent(row.id)}/` : null,
            };
          }
          return {
            ...baseNode,
            kind: 'vm' as const,
            accessMode: rangeTargetAccessMode,
            targetAccessMode: rangeTargetAccessMode,
            platformPortMappings: nodePortMappings,
            canOpenVnc: running,
            canExecTerminal: false,
            httpProxyEnabled: false,
            proxyPath: null,
          };
        }),
      };
    }));
  }

  powerStatus(request: Request, id: string, rawRequestId: unknown, learner?: LearnerInstanceTarget, workspace?: CloudWorkspaceScope) {
    const requestId = requestIdentifier(rawRequestId);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const scope = workspace ? await this.workspaceSingleWhere(tx, request.adminUser, workspace, 'power')
        : learner ? await learnerInstanceWhere(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], learner)
          : await this.where(tx, request, 'single', 'power', false);
      const row = await tx.rangeInstance.findFirst({ where: { id, ...scope }, select });
      if (!row) throw new NotFoundException('未找到可管理的单机。');
      const receipt = await this.storedPower(tx, row, requestId, request.adminUser.id);
      if (!receipt) throw new NotFoundException('未找到原电源请求。');
      return receipt;
    }));
  }

  async power(request: Request, id: string, body: { action?: unknown; expectedVersion?: unknown; requestId?: unknown },
    service: InstancePowerService, learner?: LearnerInstanceTarget, workspaceScope?: CloudWorkspaceScope) {
    if (!body || Object.keys(body).some(key => !['action', 'expectedVersion', 'requestId'].includes(key)))
      throw new BadRequestException('只允许对当前单机指定停机或恢复。');
    const { action } = body;
    service.validateAction(action);
    const expectedVersion = instanceVersion(body.expectedVersion), requestId = requestIdentifier(body.requestId);
    const actorId = request.adminUser.id, argumentsHash = powerHash([id, action, expectedVersion]);
    return runInSystemCloudWorkspaceScope(async () => {
      const intake = await this.db.$transaction(async tx => {
        const row = await this.lockSingleTarget(tx, request, id, 'power', learner, workspaceScope);
        const previous = await this.storedPower(tx, row, requestId, actorId, argumentsHash);
        if (previous) return { previous } as const;
        if (row.updatedAt.toISOString() !== expectedVersion) throw new ConflictException('实例状态已变化，请核对当前状态。');
        const ready = await this.readyPower(tx, row, action, undefined, Boolean(learner), workspaceScope);
        return { row, ready } as const;
      });
      if (intake.previous) return intake.previous;
      const { row, ready } = intake;
      const workspace = { cloudWorkspaceId: row.cloudWorkspaceId, provider: ready.account.provider,
        accountUid: ready.account.accountUid, cloudAccountContextId: ready.account.id, actorUserId: actorId };
      const teaching = row.teachingAttempt ? { ...powerBinding(row, ready.deadline), ...(learner ? { actor: 'learner' as const } : {}) } : undefined;
      const plan = await runInCloudWorkspace(workspace, () => workspaceScope
        ? service.prepareWorkspaceSingle(id, action, teaching)
        : service.prepareTeachingSingle(id, action, teaching!));
      return this.db.$transaction(async tx => {
        const current = await this.lockSingleTarget(tx, request, id, 'power', learner, workspaceScope);
        const previous = await this.storedPower(tx, current, requestId, actorId, argumentsHash);
        if (previous) return previous;
        const latest = await this.readyPower(tx, current, action, undefined, Boolean(learner), workspaceScope);
        if (current.updatedAt.toISOString() !== expectedVersion || latest.account.id !== ready.account.id
          || latest.account.updatedAt.valueOf() !== ready.account.updatedAt.valueOf() || latest.deadline < ready.deadline || Date.now() >= ready.deadline)
          throw new ConflictException('实例状态、账号或有效期限已变化，请核对当前状态。');
        const { id: jobId } = await this.queuePower(tx, current, latest.account, actorId, plan, action, service);
        await tx.idempotentOperation.create({ data: { cloudWorkspaceId: current.cloudWorkspaceId, actorUserId: actorId, toolName: powerTool,
          idempotencyKey: requestId, argumentsHash, operationId: randomUUID(), status: 'succeeded', result: { instanceId: id, jobId } } });
        await recordPlatformAudit(tx, request, workspaceScope ? 'workspace_single_instance_power' : learner ? 'learning_single_instance_power' : powerTool, id,
          { action, jobId, requestId, ...(teaching ? { classId: teaching.classId } : {}) }, teaching ? 'teaching_instance' : 'single_instance');
        return { requestId, action, jobId, status: 'pending' } satisfies PowerReceipt;
      });
    });
  }

  async dispatchPower<T>(job: ProvisionJobRecord, plan: PowerPlan, send?: () => Promise<T>) {
    const binding = plan.teaching;
    const deadline = Date.parse(binding?.deadline ?? plan.expiresAt ?? '');
    if ((!binding && !plan.workspaceDelegated) || plan.target.kind !== 'single' || plan.target.id !== job.rangeInstanceId || plan.instanceId !== job.rangeInstanceId
      || plan.cloudWorkspaceId !== job.cloudWorkspaceId || plan.instanceMode !== 'single'
      || job.jobType !== 'economical_stop' && job.jobType !== 'resume' || plan.hosts.length !== 1
      || !Number.isFinite(deadline)) throw new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED');
    const action = job.jobType;
    let flight: Promise<T> | undefined;
    await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const actor = await tx.platformUser.findUnique({ where: { id: job.triggeredBy }, select: { id: true, username: true, role: true } });
      if (!actor) throw new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED');
      const resolvedWorkspaceProvider =
        plan.provider ??
        (typeof tx.cloudWorkspace?.findUnique === 'function'
          ? (await tx.cloudWorkspace.findUnique({ where: { id: plan.cloudWorkspaceId }, select: { provider: true } }))?.provider
          : undefined) ??
        'alibaba_cloud';
      if (!['alibaba_cloud', 'openstack'].includes(resolvedWorkspaceProvider)) {
        throw new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED');
      }
      const workspace: CloudWorkspaceScope | undefined = plan.workspaceDelegated ? {
        cloudWorkspaceId: plan.cloudWorkspaceId, provider: resolvedWorkspaceProvider, accountUid: plan.accountUid,
      } : undefined;
      const request = { adminUser: actor, headers: { 'x-cloud-workspace-id': plan.cloudWorkspaceId } };
      const row = await this.lockSingleTarget(tx, request, job.rangeInstanceId, 'power', binding?.actor === 'learner' ? binding : undefined, workspace);
      const ready = await this.readyPower(tx, row, action, job.id, binding?.actor === 'learner', workspace);
      const currentJob = verifiedJob(row), settings = jsonMap(row.singleInstanceConfig);
      if (currentJob?.id !== job.id || currentJob.status !== 'running' || currentJob.jobType !== action
        || !job.startedAt || currentJob.startedAt?.valueOf() !== job.startedAt.valueOf()
        || row.ownerUserId !== plan.ownerUserId || row.teachingAttempt?.id !== binding?.attemptId
        || row.teachingPaperItem?.id !== binding?.paperItemId || row.teachingAttempt?.participant.task.classId !== binding?.classId
        || ready.account.provider !== resolvedWorkspaceProvider
        || ready.account.id !== plan.cloudAccountContextId || ready.account.accountUid !== plan.accountUid || ready.account.regionId !== plan.regionId
        || plan.hosts[0].nodeId !== settings.hostKey || jsonMap(jsonMap(row.resourceSummary).hostIds)[plan.hosts[0].nodeId] !== plan.hosts[0].instanceId
        || Date.now() >= Math.min(ready.deadline, deadline)) throw new Error('POWER_SOURCE_CHANGED_OR_EXPIRED');
      if (send) {
        flight = send();
        void flight.catch(() => undefined);
      }
    }));
    return flight;
  }

  private async rebootList(tx: Tx, request: Request, rows: Instance[], learnerScope?: Prisma.RangeInstanceWhereInput) {
    if (!rows.length) return new Map<string, RebootAvailability>();
    let allowed: { id: string }[];
    try {
      allowed = await tx.rangeInstance.findMany({ where: { id: { in: rows.map(row => row.id) },
        ...(learnerScope ?? await this.where(tx, request, 'single', 'reboot')) }, select: { id: true } });
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return new Map();
      throw error;
    }
    const ids = new Set(allowed.map(row => row.id));
    return this.rebootAvailability(tx, rows.filter(row => ids.has(row.id)), Boolean(learnerScope));
  }

  private async rebootAvailability(tx: Tx, rows: Instance[], learner: boolean, workspace?: { scope: CloudWorkspaceScope; operations: RebootOperation[] }) {
    if (!rows.length) return new Map<string, RebootAvailability>();
    const [facts, operations] = await Promise.all([
      this.rebootFacts(tx, rows, learner, workspace?.scope),
      workspace?.operations ?? tx.idempotentOperation.findMany({ where: { status: 'accepted', OR: rows.map(row => this.operationsFor(row)) }, select: operationSelect }),
    ]);
    const byInstance = new Map(operations.map(operation => [jsonMap(operation.result).instanceId, operationReceipt(operation)]));
    return new Map(rows.map(row => [row.id, {
      canReboot: facts.has(row.id) && !byInstance.has(row.id),
      rebootOperation: byInstance.get(row.id) ?? null,
    }]));
  }

  taskSummary(request: Request, taskId: string, classId: string) {
    if ([taskId, classId].some(id => typeof id !== 'string' || !id || id.length > 192)) throw new BadRequestException('请选择有效的班级任务。');
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const scope = await this.where(tx, request, { in: ['single', 'range'] });
      const groups = await tx.rangeInstance.groupBy({ by: ['instanceMode', 'status'],
        where: { AND: [scope, { teachingAttempt: { taskId, participant: { task: { classId } } } }] }, _count: { _all: true } });
      const result = { single: { current: 0, history: 0 }, range: { current: 0, history: 0 } };
      for (const group of groups) result[group.instanceMode][group.status === 'destroyed' ? 'history' : 'current'] += group._count._all;
      return result;
    }));
  }

  list(request: Request, mode: RangeInstanceMode, query: Query) {
    const page = pageNumber(query.page, 1, 1000000),
      pageSize = pageNumber(query.pageSize, 20, 100);
    const filters = instanceDirectoryFilters(query);
    return runInSystemCloudWorkspaceScope(() =>
      this.db.$transaction(
        async (tx) => {
          const where = { AND: [await this.where(tx, request, mode), filters] };
          const total = await tx.rangeInstance.count({ where });
          const rows = await tx.rangeInstance.findMany({
            where,
            select,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
          });
          const restart = mode === 'single' ? await this.rebootList(tx, request, rows) : new Map();
          const power = mode === 'single' && query.view !== 'history' ? await this.powerList(tx, request, rows) : new Map<string, PowerAction>();
          const openStackRows = rows.filter(row => row.cloudProvider === 'openstack');
          const openStackAccessByWorkspace = new Map<string, { targetAccessMode: OpenStackTargetAccessMode; grouped: Map<string, PlatformAccessEntry[]> }>();
          if (openStackRows.length > 0 && this.portMappings) {
            const byWs = new Map<string, string[]>();
            for (const row of openStackRows) {
              if (!row.cloudWorkspaceId) continue;
              const list = byWs.get(row.cloudWorkspaceId) ?? [];
              list.push(row.id);
              byWs.set(row.cloudWorkspaceId, list);
            }
            const resourceTypes: Array<'single_vm' | 'single_container' | 'range_dnat' | 'range_vm'> =
              mode === 'single' ? ['single_vm', 'single_container'] : ['range_dnat', 'range_vm'];
            await Promise.all(
              [...byWs.entries()].map(async ([wsId, ids]) => {
                const [cfg, grouped] = await Promise.all([
                  this.portMappings!.resolveWorkspaceAccessConfig(wsId),
                  this.portMappings!.listActiveMappingsForResources(wsId, resourceTypes, ids),
                ]).catch(() => [null, null] as const);
                if (cfg && grouped) {
                  openStackAccessByWorkspace.set(wsId, { targetAccessMode: cfg.targetAccessMode, grouped });
                }
              }),
            );
          }
          return {
            items: rows.map(row => {
              const base = present(row);
              const osState = row.cloudProvider === 'openstack' && row.cloudWorkspaceId
                ? openStackAccessByWorkspace.get(row.cloudWorkspaceId)
                : undefined;
              const hideRawFip = osState?.targetAccessMode === 'platform_port_mapping';
              const rowMappings = osState ? (osState.grouped.get(row.id) ?? []) : [];
              return {
                ...base,
                ...(hideRawFip ? { ip: null } : {}),
                ...(osState ? {
                  accessMode: osState.targetAccessMode,
                  targetAccessMode: osState.targetAccessMode,
                  platformPortMappings: rowMappings,
                } : {}),
                canReboot: false,
                rebootOperation: null,
                ...restart.get(row.id),
                powerAction: restart.get(row.id)?.rebootOperation?.status === 'needs_review' ? null : power.get(row.id) ?? null,
              };
            }),
            total,
            page,
            pageSize,
          };
        },
        { isolationLevel: 'RepeatableRead' },
      ),
    );
  }

  private async taskExportScope(tx: Tx, request: Request, mode: RangeInstanceMode, query: Query, credentials = false) {
    const filters = instanceDirectoryFilters(query);
    if (!query.taskId || !query.classId || Object.keys(query).some(key => !['taskId', 'classId', 'learnerId', 'view', 'status', 'search'].includes(key)))
      throw new BadRequestException('请从班级任务中导出实例清单。');
    const { taskId, classId } = query;
    const now = new Date();
    const permissions: PermissionKey[] = ['module.teaching.access', 'teaching.instance.read'];
    if (credentials) permissions.push('teaching.instance.export_credentials');
    const grant = await this.classes.authorizedClassScope(request.adminUser, request.headers['x-cloud-workspace-id'], permissions, credentials, tx, 'all');
    const classes = grant.where;
    if (credentials) {
      if (query.view === 'history') throw new BadRequestException('只能导出当前任务环境的靶机凭据。');
      classes.expiresAt = { gt: now };
      if (!grant.scope.platformAdmin) classes.teachers = { some: { userId: request.adminUser.id } };
    }
    const task = await tx.theoryAssessmentTask.findFirst({
      where: { id: taskId, classId, class: classes, ...(credentials ? { publishedAt: { not: null }, opensAt: { lte: now }, closesAt: { gt: now } } : {}) },
      select: { title: true, className: true, closesAt: true, paperVersionId: true, class: { select: { expiresAt: true, cloudWorkspaceId: true } } },
    });
    if (!task?.class.cloudWorkspaceId) throw new NotFoundException('未找到可导出的班级任务。');
    const where: Prisma.RangeInstanceWhereInput = { AND: [filters, { instanceMode: mode, cloudWorkspaceId: task.class.cloudWorkspaceId,
      teachingAttempt: { taskId }, teachingPaperItemId: { not: null } }] };
    return { classId, taskId, task, where };
  }

  exportTaskList(request: Request, mode: RangeInstanceMode, query: Query) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const { task, classId, taskId, where } = await this.taskExportScope(tx, request, mode, query);
      const lines = [[mode === 'single' ? '实例名称' : '编排名称', '班级', '学员', '班级任务', '实操题', '作答轮次', '生命周期', '使用截止（UTC）'].map(csvCell).join(',')];
      const states: Record<string, string> = { draft: '草稿', pending_create: '等待开通', creating: '开通中', running: '已开通',
        updating: '更新中', pending_destroy: '等待回收', destroying: '回收中', destroyed: '已回收', create_failed: '开通失败', destroy_failed: '回收失败' };
      let cursor: string | undefined;
      do {
        const rows = await tx.rangeInstance.findMany({
          where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 250, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          select: { id: true, name: true, status: true, expiresAt: true,
            teachingAttempt: { select: { number: true, deadline: true, participant: { select: { username: true } } } },
            teachingPaperItem: { select: { questionVersion: { select: { title: true } } } } },
        });
        for (const row of rows) {
          const attempt = row.teachingAttempt!;
          const deadline = usageDeadline(attempt.deadline, task.closesAt, task.class.expiresAt, row.expiresAt);
          lines.push([row.name, task.className, attempt.participant.username, task.title, row.teachingPaperItem!.questionVersion.title,
            String(attempt.number), states[row.status] ?? row.status, deadline.toISOString()].map(csvCell).join(','));
        }
        cursor = rows.length === 250 ? rows[rows.length - 1].id : undefined;
      } while (cursor);
      await recordPlatformAudit(tx, request, 'teaching_instance_roster_export', taskId, { classId, mode, count: lines.length - 1 }, 'teaching_task');
      return '\uFEFF' + lines.join('\r\n');
    }, { isolationLevel: 'RepeatableRead', timeout: 30_000 }));
  }

  async exportTaskCredentials(request: Request, mode: RangeInstanceMode, query: Query) {
    const rows = await runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const scope = await this.taskExportScope(tx, request, mode, query, true);
      const records = await readTaskCredentialRows(tx, scope.where, scope.classId, scope.task.paperVersionId);
      // Read committed sees a teacher unbinding or permission revocation during a large export.
      await this.taskExportScope(tx, request, mode, query, true);
      if (!records.length) throw new ConflictException('当前筛选范围内暂无可导出的靶机凭据。');
      await recordPlatformAudit(tx, request, 'teaching_instance_credentials_export', scope.taskId,
        { classId: scope.classId, mode, count: records.length }, 'teaching_task');
      return records;
    }, { isolationLevel: 'ReadCommitted', timeout: 30_000 }));
    return textWorkbook([['学员', '实例名称', '作答轮次', '节点', 'IP 地址', '登录名', '密码'], ...rows], '靶机凭据',
      [22, 32, 12, 26, 22, 22, 42]);
  }

  topology(request: Request, id: string) {
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const where = await this.where(tx, request, 'range', 'topology_read', false);
      const row = await tx.rangeInstance.findFirst({ where: { ...where, id }, select: {
        runtimeTopologyGraph: true, resourceSummary: true, cloudWorkspaceId: true, ownerUserId: true, creatorUserId: true, rebuildOrigin, teachingAttemptId: true, teachingPaperItemId: true,
        teachingAttempt: { select: { userId: true, participant: { select: { task: { select: { class: { select: { cloudWorkspaceId: true } } } } } } } },
      } });
      if (!row?.teachingAttempt || row.ownerUserId !== row.teachingAttempt.userId || !hasTeachingCreator(row)
        || row.teachingAttempt.participant.task.class.cloudWorkspaceId !== row.cloudWorkspaceId) throw new NotFoundException('未找到可查看的班级编排。');
      return teachingRuntimeTopology(row.runtimeTopologyGraph, row.resourceSummary);
    }, { isolationLevel: 'RepeatableRead' }));
  }

  activity(request: Request, mode: RangeInstanceMode, id: string, rawPage?: string) {
    const page = pageNumber(rawPage, 1, 1_000_000), pageSize = 8;
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const scope = await this.where(tx, request, mode);
      const row = await tx.rangeInstance.findFirst({ where: { id, ...scope }, select: {
        cloudWorkspaceId: true, cloudProvider: true, status: true, resourceSummary: true, powerControl: true, runtimeTopologyGraph: true,
      } });
      if (!row) throw new NotFoundException('未找到可查看的班级实例。');
      const where = { cloudWorkspaceId: row.cloudWorkspaceId, rangeInstanceId: id };
      const [total, items, openStackPortState] = await Promise.all([
        tx.provisionJob.count({ where }),
        tx.provisionJob.findMany({ where, select: { id: true, jobType: true, status: true, createdAt: true, finishedAt: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: pageSize, skip: (page - 1) * pageSize }),
        mode === 'range' && row.cloudProvider === 'openstack' && row.cloudWorkspaceId && this.portMappings
          ? Promise.all([
              this.portMappings.resolveWorkspaceAccessConfig(row.cloudWorkspaceId),
              this.portMappings.listActiveMappingsForResources(row.cloudWorkspaceId, ['range_dnat', 'range_vm'], [id]),
            ])
              .then(([cfg, grouped]) => ({ targetAccessMode: cfg.targetAccessMode, entries: grouped.get(id) ?? [] }))
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const rawNodes = mode === 'range' ? teachingRangeNodes(row) : [];
      const matchesNodeMapping = (m: PlatformAccessEntry, nodeId: string) => {
        const key = m.nodeKey?.trim() || '';
        if (!key) return false;
        return key === nodeId || key.startsWith(`dnat-${nodeId}-`) || key.endsWith(`-${nodeId}`);
      };
      const nodes = openStackPortState
        ? rawNodes.map(node => ({
            ...node,
            ...(openStackPortState.targetAccessMode === 'platform_port_mapping' ? { ip: null } : {}),
            targetAccessMode: openStackPortState.targetAccessMode,
            platformPortMappings: openStackPortState.entries.filter(m => matchesNodeMapping(m, node.id)),
          }))
        : rawNodes;
      return {
        nodes,
        ...(openStackPortState
          ? {
              targetAccessMode: openStackPortState.targetAccessMode,
              platformPortMappings: openStackPortState.entries,
            }
          : {}),
        jobs: { total, items, page, pageSize },
      };
    }, { isolationLevel: 'RepeatableRead' }));
  }

  private async lockSingleTarget(tx: Tx, request: ScopedRequest, id: string, action: keyof typeof workspaceSinglePermissions,
    learner?: LearnerInstanceTarget, workspace?: CloudWorkspaceScope, classTiming = false) {
    const workspaceOnly = action === 'lifecycle_verify' || action === 'power_verify' || action === 'schedule' || action === 'expiry';
    if (workspaceOnly && !workspace) throw new ForbiddenException('此项操作需要授权空间。');
    await tx.$executeRaw`LOCK TABLE "UserRoleAssignment", "PlatformRole", "PlatformRolePermission", "PlatformUser", "WorkspaceMembership", "CloudWorkspace", "CloudAccountContext", "ClassTeacher", "TeachingClass", "ClassEnrollment", "IdentityProvisioning" IN SHARE MODE`;
    const classroomTime = classTiming && (action === 'expiry' || action === 'schedule') ? action : undefined;
    let where = { id, ...(classroomTime ? await this.where(tx, request, 'single', classroomTime) : workspace ? await this.workspaceSingleWhere(tx, request.adminUser, workspace, action)
      : learner ? await learnerInstanceWhere(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], learner, action === 'release')
        : await this.where(tx, request, 'single', workspaceOnly ? undefined : action)) };
    const candidate = await tx.rangeInstance.findFirst({ where, select: { id: true, teachingAttemptId: true, lastJobId: true } });
    if (!candidate || !workspace && !candidate.teachingAttemptId) throw new NotFoundException('未找到可管理的单机。');
    const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
    if (!lock?.acquired) throw new ConflictException('实例操作正在执行，请稍后核对原请求。');
    if (candidate.teachingAttemptId) {
      await tx.$queryRaw`SELECT task.id FROM "TheoryAssessmentTask" task
        JOIN "TheoryAssessmentAttempt" attempt ON attempt."taskId" = task.id WHERE attempt.id = ${candidate.teachingAttemptId} FOR SHARE OF task`;
      await tx.$queryRaw`SELECT seat."userId" FROM "TheoryAssessmentParticipant" seat
        JOIN "TheoryAssessmentAttempt" attempt ON attempt."taskId" = seat."taskId" AND attempt."userId" = seat."userId"
        WHERE attempt.id = ${candidate.teachingAttemptId} FOR SHARE OF seat`;
      await tx.$queryRaw`SELECT id FROM "TheoryAssessmentAttempt" WHERE id = ${candidate.teachingAttemptId} FOR UPDATE`;
    }
    if (candidate.lastJobId) await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${candidate.lastJobId} AND "rangeInstanceId" = ${id} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} FOR UPDATE`;
    if (learner) where = { id, ...await learnerInstanceWhere(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], learner, action === 'release') };
    const row = await tx.rangeInstance.findFirst({ where, select });
    if (!row || row.teachingAttemptId !== candidate.teachingAttemptId) throw new NotFoundException('未找到可管理的单机。');
    return row;
  }

  private async auditReboot(tx: Tx, request: Request, row: Pick<Instance, 'id' | 'cloudWorkspaceId' | 'teachingAttemptId'>, operation: RebootOperation,
    phase: 'requested' | 'succeeded' | 'failed', errorCode?: string) {
    await tx.operationAuditEvent.create({ data: {
      cloudWorkspaceId: row.cloudWorkspaceId, operationId: operation.operationId, requestId: operation.idempotencyKey,
      actorUserId: request.adminUser.id, source: request.authContext.source, oauthClientId: request.authContext.oauthClientId,
      toolName: rebootToolFor(row), phase, targetType: 'single_instance', targetId: row.id, errorCode,
    } });
  }

  rebootStatus(request: Request, id: string, rawRequestId: unknown, learner?: LearnerInstanceTarget, rebootScope?: CloudWorkspaceScope) {
    const requestId = requestIdentifier(rawRequestId);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const scope = rebootScope ? await this.workspaceSingleWhere(tx, request.adminUser, rebootScope, 'reboot')
        : learner ? await learnerInstanceWhere(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], learner)
          : await this.where(tx, request, 'single', 'reboot', false);
      const row = await tx.rangeInstance.findFirst({ where: { id, ...scope },
        select: { id: true, cloudWorkspaceId: true, teachingAttemptId: true } });
      if (!row) throw new NotFoundException('未找到可管理的单机。');
      const operation = await tx.idempotentOperation.findFirst({ where: { ...this.operationsFor(row, rebootToolFor(row)), idempotencyKey: requestId, ...(learner ? { actorUserId: request.adminUser.id } : {}) },
        select: operationSelect });
      if (!operation) throw new NotFoundException('未找到原重启请求。');
      return operationReceipt(operation);
    }));
  }

  async reboot(request: Request, id: string, rawVersion: unknown, rawRequestId: unknown, learner?: LearnerInstanceTarget, rebootScope?: CloudWorkspaceScope): Promise<RebootReceipt> {
    const expectedVersion = instanceVersion(rawVersion);
    const requestId = requestIdentifier(rawRequestId);
    const argumentsHash = createHash('sha256').update(JSON.stringify([id, expectedVersion])).digest('base64url');
    return runInSystemCloudWorkspaceScope(async () => {
      const intake = await this.db.$transaction(async tx => {
        const row = await this.lockSingleTarget(tx, request, id, 'reboot', learner, rebootScope);
        const use = { cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: request.adminUser.id, toolName: rebootToolFor(row), idempotencyKey: requestId };
        const operations = this.operationsFor(row, use.toolName);
        const previous = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: use },
          select: operationSelect }) ?? await tx.idempotentOperation.findFirst({
          where: { ...operations, idempotencyKey: requestId, ...(learner ? { actorUserId: request.adminUser.id } : {}) }, select: operationSelect,
        });
        if (previous) {
          if (previous.argumentsHash !== argumentsHash) throw new ConflictException('重启请求编号对应其他实例或版本。');
          return { row, operation: previous, duplicate: true };
        }
        if (await tx.idempotentOperation.count({ where: { ...operations, status: 'accepted' } })) {
          throw new ConflictException('此实例的原重启请求仍待核验。');
        }
        const ready = (await this.rebootFacts(tx, [row], Boolean(learner), rebootScope)).get(id);
        if (row.updatedAt.toISOString() !== expectedVersion || !ready) {
          throw new ConflictException('实例当前不允许重启，请核对实例状态、原云账号和作答期限。');
        }
        const operation = await tx.idempotentOperation.create({ data: { ...use, argumentsHash, operationId: randomUUID(),
          result: { instanceId: id } }, select: operationSelect });
        await this.auditReboot(tx, request, row, operation, 'requested');
        return { row, operation, account: ready.account, deadline: ready.deadline, duplicate: false } as const;
      });
      if (intake.duplicate) return operationReceipt(intake.operation);
      const { row, operation, account } = intake;
      if (!account) throw new ConflictException('原云账号已变化。');
      const flight: { outcome?: Promise<RebootStatus> } = {};
      let receiptStatus: RebootStatus;
      try {
        const prepare = await runInCloudWorkspace({ cloudWorkspaceId: row.cloudWorkspaceId, provider: account.provider,
          accountUid: account.accountUid, cloudAccountContextId: account.id, actorUserId: request.adminUser.id },
        () => this.nodeActions.prepareVerifiedSingleInstanceReboot({ instanceId: id, workspaceId: row.cloudWorkspaceId,
          ownerUserId: row.ownerUserId!, version: expectedVersion }));
        await this.db.$transaction(async tx => {
          const current = await this.lockSingleTarget(tx, request, id, 'reboot', learner, rebootScope);
          const ready = (await this.rebootFacts(tx, [current], Boolean(learner), rebootScope)).get(id);
          if (!ready || current.updatedAt.toISOString() !== expectedVersion || Date.now() >= Math.min(ready.deadline, learner || rebootScope ? intake.deadline : Infinity)
            || ready.account.id !== account.id || ready.account.updatedAt.valueOf() !== account.updatedAt.valueOf()) {
            throw new ConflictException('实例状态已变化。');
          }
          flight.outcome = prepare().then(() => 'accepted', () => 'needs_review');
        });
        receiptStatus = flight.outcome ? await flight.outcome : 'rejected';
      } catch {
        receiptStatus = flight.outcome ? await flight.outcome : 'rejected';
      }
      await this.db.$transaction(async tx => {
        const errorCode = receiptStatus === 'needs_review' ? 'REBOOT_RECEIPT_UNCONFIRMED'
          : receiptStatus === 'rejected' ? 'REBOOT_NOT_SENT' : null;
        if (receiptStatus === 'accepted') {
          await tx.rangeInstance.updateMany({ where: { id, updatedAt: row.updatedAt },
            data: { updatedAt: new Date(Math.max(Date.now(), row.updatedAt.valueOf() + 1)) } });
        }
        await tx.idempotentOperation.update({ where: { id: operation.id }, data: {
          status: receiptStatus === 'accepted' ? 'succeeded' : receiptStatus === 'rejected' ? 'failed' : 'accepted',
          errorCode,
        } });
        await this.auditReboot(tx, request, row, operation, receiptStatus === 'accepted' ? 'succeeded' : 'failed', errorCode ?? undefined);
      });
      return { requestId, status: receiptStatus };
    });
  }

  async learnerRelease(request: Request, target: LearnerInstanceTarget, id: string, expectedVersion: unknown, rawRequestId: unknown) {
    const requestId = requestIdentifier(rawRequestId), version = instanceVersion(expectedVersion);
    const actorId = request.adminUser.id, argumentsHash = powerHash([id, target.attemptId, target.paperItemId, version]);
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const row = await this.lockLearnerReleaseTarget(tx, request, target, id);
      const use = { cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: actorId, toolName: releaseTool, idempotencyKey: requestId };
      const previous = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: use } });
      if (previous) {
        if (previous.argumentsHash !== argumentsHash) throw new ConflictException('销毁请求已用于另一操作。');
        return this.readLearnerRelease(tx, row, previous.result, requestId);
      }
      let job = verifiedJob(row);
      if (!(job?.jobType === 'destroy' && ['pending_destroy', 'destroying'].includes(row.status))) {
        if (!learnerReleasable.includes(row.status) || row.updatedAt.toISOString() !== version) throw new ConflictException('请核对实例当前状态。');
        job = await enqueueTeachingInstanceDestroy(tx, row, actorId);
        this.containerExecTerminal?.closeSessionsForInstance(row.id, 'learner_release_queued');
      }
      const result = { instanceId: id, jobId: job.id };
      await tx.idempotentOperation.create({ data: { ...use, argumentsHash, operationId: randomUUID(), status: 'succeeded', result } });
      await recordPlatformAudit(tx, request, releaseTool, id, { jobId: job.id, classId: row.teachingAttempt!.participant.task.classId }, 'teaching_instance');
      return { requestId, status: learnerReleaseStatus(learnerReleasable.includes(row.status) ? 'pending_destroy' : row.status, job.status) };
    }));
  }

  private async lockLearnerReleaseTarget(tx: Tx, request: Request, target: LearnerInstanceTarget, id: string) {
    const learner = () => resolveLearnerInstanceTarget(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], target);
    const initial = await learner();
    if (!learnerRangeInstanceWhere(initial, true)) return this.lockSingleTarget(tx, request, id, 'release', target);
    await lockLearnerAttemptScope(tx, target.attemptId);
    const current = await learner();
    const scope = learnerRangeInstanceWhere(current, true);
    if (!scope) throw new NotFoundException();
    await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} AND "cloudWorkspaceId" = ${current.workspaceId} FOR UPDATE`;
    const row = await tx.rangeInstance.findFirst({ where: { id, ...scope }, select });
    if (!row) throw new NotFoundException();
    return row;
  }

  async learnerReleaseStatus(request: Request, target: LearnerInstanceTarget, id: string, rawRequestId: unknown) {
    const requestId = requestIdentifier(rawRequestId), actorId = request.adminUser.id;
    return runInSystemCloudWorkspaceScope(() => this.db.$transaction(async tx => {
      const eligibility = await resolveLearnerInstanceTarget(tx, actorId, request.headers['x-cloud-workspace-id'], target);
      const scope = learnerRangeInstanceWhere(eligibility, true) ?? learnerSingleInstanceWhere(eligibility, true);
      const row = await tx.rangeInstance.findFirst({ where: { ...scope, id }, select: { id: true, cloudWorkspaceId: true, status: true } });
      if (!row) throw new NotFoundException();
      const receipt = await tx.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: {
        cloudWorkspaceId: row.cloudWorkspaceId, actorUserId: actorId, toolName: releaseTool, idempotencyKey: requestId,
      } }, select: { result: true } });
      return this.readLearnerRelease(tx, row, receipt?.result ?? null, requestId);
    }));
  }

  private async readLearnerRelease(tx: Tx, row: Pick<Instance, 'id' | 'status' | 'cloudWorkspaceId'>, value: Prisma.JsonValue | null, requestId: string) {
    const receipt = await this.readReleaseReceipt(tx, row, value, requestId);
    return { requestId, status: receipt.status };
  }

  private async readReleaseReceipt(tx: Tx, row: Pick<Instance, 'id' | 'status' | 'cloudWorkspaceId'>,
    value: Prisma.JsonValue | null, requestId: string): Promise<WorkspaceReleaseReceipt> {
    const result = jsonMap(value);
    if (result.instanceId !== row.id || typeof result.jobId !== 'string') throw new NotFoundException();
    const job = await tx.provisionJob.findFirst({ where: { id: result.jobId, jobType: 'destroy', rangeInstanceId: row.id,
      cloudWorkspaceId: row.cloudWorkspaceId }, select: { status: true } });
    if (!job) throw new NotFoundException();
    if (job.status === 'failed' && row.status === 'destroyed' && await verifiedTeachingRelease(tx, row, result.jobId))
      return { requestId, jobId: result.jobId, status: 'destroyed' };
    return { requestId, jobId: result.jobId, status: learnerReleaseStatus(row.status, job.status) };
  }

  release(request: Request, mode: RangeInstanceMode, id: string, expectedVersion: unknown) {
    const version = instanceVersion(expectedVersion);
    return runInSystemCloudWorkspaceScope(() =>
      this.db.$transaction(async (tx) => {
        // Keep class/permission changes outside the authorization-to-intake interval.
        await tx.$executeRaw`LOCK TABLE "UserRoleAssignment", "PlatformRole", "PlatformRolePermission", "PlatformUser", "WorkspaceMembership", "CloudWorkspace", "ClassTeacher", "TeachingClass", "ClassEnrollment" IN SHARE MODE`;
        const where = { id, ...(await this.where(tx, request, mode, 'release')) };
        const candidate = await tx.rangeInstance.findFirst({ where, select: { id: true, lastJobId: true } });
        if (!candidate) throw new NotFoundException('未找到可管理的班级实例。');
        if (mode === 'single') {
          const [lock] = await tx.$queryRaw<
            { acquired: boolean }[]
          >`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
          if (!lock?.acquired) throw new ConflictException('实例操作正在执行，请稍后再试。');
        }
        // Same lock order as the original provisioning worker.
        if (candidate.lastJobId)
          await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${candidate.lastJobId} AND "rangeInstanceId" = ${id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "RangeInstance" WHERE id = ${id} FOR UPDATE`;
        const row = await tx.rangeInstance.findFirst({ where, select });
        if (!row) throw new NotFoundException('未找到可管理的班级实例。');
        const previous = verifiedJob(row);
        if (previous?.jobType === 'destroy' && ['pending_destroy', 'destroying', 'destroyed'].includes(row.status))
          return { status: row.status, jobId: previous.id };
        if (row.updatedAt.toISOString() !== version || !['running', 'destroy_failed'].includes(row.status))
          throw new ConflictException('实例状态已变化，请核对当前状态。');
        const job = await enqueueTeachingInstanceDestroy(tx, { ...row, singleInstanceBatchId: mode === 'single' ? row.singleInstanceBatchId : null }, request.adminUser.id);
        this.containerExecTerminal?.closeSessionsForInstance(row.id, 'teaching_release_queued');
        await recordPlatformAudit(
          tx,
          request,
          'teaching_instance_release',
          id,
          { jobId: job.id, classId: row.teachingAttempt!.participant.task.classId },
          'teaching_instance',
        );
        return { status: 'pending_destroy', jobId: job.id };
      }),
    );
  }

  private async assertActiveLearnerParticipationAndDeadline(
    userId: string,
    row: Instance,
  ): Promise<number> {
    const now = Date.now();
    let enrolledClassExpiresAt: Date | undefined;
    if (typeof this.db.$queryRaw === 'function') {
      const snapshot = (await readLearnerParticipation(this.db, [userId], new Date(now))).get(userId);
      const task = row.teachingAttempt?.participant?.task;
      const matched = task ? snapshot?.enrollmentForClass(task.classId) : undefined;
      const fallback = snapshot?.enrollments.find(
        e => e.class.cloudWorkspaceId === row.cloudWorkspaceId && e.class.expiresAt && e.class.expiresAt.getTime() > now,
      ) ?? snapshot?.current;
      const enrollment = task?.kind === 'practice' ? matched : (matched ?? fallback);
      if (task?.kind === 'practice' && snapshot && !snapshot.issue && !matched) {
        throw new ForbiddenException('当前账号不在该练习所属班级内。');
      }
      if (
        !snapshot ||
        snapshot.issue ||
        !enrollment ||
        !enrollment.class.expiresAt ||
        enrollment.class.cloudWorkspaceId !== row.cloudWorkspaceId
      ) {
        throw new ForbiddenException('当前账号或班级无有效学习资格。');
      }
      enrolledClassExpiresAt = enrollment.class.expiresAt;
    }
    if (
      row.teachingAttempt &&
      (row.teachingAttempt.state !== 'in_progress' ||
        row.teachingAttempt.environmentCloseRequestedAt !== null ||
        row.teachingAttempt.participant?.revokedAt !== null)
    ) {
      throw new ForbiddenException('当前作答已结束或无有效访问资格。');
    }
    const deadline = restartBefore(row, enrolledClassExpiresAt);
    const effectiveDeadline =
      row.expiresAt && deadline !== null
        ? Math.min(deadline, row.expiresAt.getTime())
        : deadline;
    if (!effectiveDeadline || effectiveDeadline <= now) {
      throw new ForbiddenException('当前作答已结束或无有效访问资格。');
    }
    return effectiveDeadline;
  }

  private async resolveOwnedRunningOpenStackInstance(
    request: Request,
    instanceId: string,
    expectedMode?: 'single' | 'range',
  ): Promise<{ row: Instance; effectiveDeadline: number }> {
    const trimmedId = instanceId?.trim();
    if (!trimmedId) throw new BadRequestException('实例编号无效。');
    const actorId = request.adminUser.id;
    const requestedWorkspace =
      typeof request.headers['x-cloud-workspace-id'] === 'string' && request.headers['x-cloud-workspace-id'].trim()
        ? request.headers['x-cloud-workspace-id'].trim()
        : undefined;

    return runInSystemCloudWorkspaceScope(async () => {
      const row = await this.db.rangeInstance.findUnique({ where: { id: trimmedId }, select });
      if (!row) throw new NotFoundException('未找到可用环境。');
      if (!row.ownerUserId || row.ownerUserId !== actorId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (requestedWorkspace && requestedWorkspace !== row.cloudWorkspaceId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (!request.adminUser.isPlatformManager) {
        if (!request.adminUser.cloudWorkspaceId || request.adminUser.cloudWorkspaceId !== row.cloudWorkspaceId) {
          throw new ForbiddenException('当前账号无权操作此环境。');
        }
      }
      if (!row.teachingAttemptId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      const effectiveDeadline = await this.assertActiveLearnerParticipationAndDeadline(actorId, row);
      if (row.cloudProvider !== 'openstack') {
        throw new ForbiddenException('当前实例不支持 OpenStack 学员端访问。');
      }
      if (expectedMode && row.instanceMode !== expectedMode) {
        throw new NotFoundException('未找到匹配的实例类型。');
      }
      if (row.status !== 'running') {
        throw new ConflictException('环境当前未处于运行中状态。');
      }
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
        throw new ConflictException('环境已超过使用期限。');
      }
      if (row.instanceMode === 'single') {
        const power = jsonMap(row.powerControl);
        if (power.phase || power.state === 'economical_stopped' || power.state === 'stopped_standard' || power.state === 'unknown') {
          throw new ConflictException('环境当前未处于运行中状态。');
        }
      }
      return { row, effectiveDeadline };
    });
  }

  private async resolveOwnedRunningOpenStackContainerLease(
    request: Request,
    instanceId: string,
    nodeKey?: string,
  ): Promise<{ workspaceId: string; lease: PersistedContainerHostLease; row: Instance; effectiveDeadline: number }> {
    const trimmedId = instanceId?.trim();
    if (!trimmedId) throw new BadRequestException('实例编号无效。');
    if (!this.containerPersistence) {
      throw new NotFoundException('容器运行时持久化服务不可用。');
    }
    const actorId = request.adminUser.id;
    const requestedWorkspace =
      typeof request.headers['x-cloud-workspace-id'] === 'string' && request.headers['x-cloud-workspace-id'].trim()
        ? request.headers['x-cloud-workspace-id'].trim()
        : undefined;

    return runInSystemCloudWorkspaceScope(async () => {
      const row = typeof this.db.rangeInstance?.findUnique === 'function'
        ? await this.db.rangeInstance.findUnique({ where: { id: trimmedId }, select })
        : null;

      if (!row) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (!row.ownerUserId || row.ownerUserId !== actorId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (requestedWorkspace && requestedWorkspace !== row.cloudWorkspaceId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (!request.adminUser.isPlatformManager) {
        if (!request.adminUser.cloudWorkspaceId || request.adminUser.cloudWorkspaceId !== row.cloudWorkspaceId) {
          throw new ForbiddenException('当前账号无权操作此环境。');
        }
      }
      if (!row.teachingAttemptId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      const effectiveDeadline = await this.assertActiveLearnerParticipationAndDeadline(actorId, row);
      if (row.cloudProvider !== 'openstack') {
        throw new ForbiddenException('当前实例不支持 OpenStack 容器访问。');
      }
      if (row.status !== 'running') {
        throw new ConflictException('环境当前未处于运行中状态。');
      }
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
        throw new ConflictException('环境已超过使用期限。');
      }
      const workspaceId = row.cloudWorkspaceId;

      const preferredHostKey =
        nodeKey?.trim() && this.containerPool
          ? this.containerPool.listRangeDeployments(trimmedId).find((d) => d.nodeKey === nodeKey.trim())?.hostKey
          : undefined;

      let lease =
        (preferredHostKey
          ? await this.containerPersistence!.findActiveLeaseByInstanceId(workspaceId, trimmedId, preferredHostKey)
          : null) ?? (await this.containerPersistence!.findActiveLeaseByInstanceId(workspaceId, trimmedId));

      if (nodeKey?.trim() && typeof this.containerPersistence?.listLeases === 'function') {
        const allLeases = await this.containerPersistence.listLeases(workspaceId, { includeReleased: false });
        const byNode = allLeases.find((candidate) => {
          if (candidate.instanceId !== trimmedId) return false;
          const details = candidate.deploymentDetails as {
            deployments?: Array<{ nodeKey?: string }>;
            containers?: Array<{ nodeKey?: string }>;
          };
          const list = Array.isArray(details.deployments)
            ? details.deployments
            : Array.isArray(details.containers)
              ? details.containers
              : [];
          return list.some((item) => item?.nodeKey === nodeKey.trim());
        });
        if (byNode) {
          lease = byNode;
        }
      }

      if (!lease) {
        throw new NotFoundException('未找到可用的容器环境。');
      }
      if (!lease.ownerUserId || lease.ownerUserId !== actorId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (lease.cloudWorkspaceId !== workspaceId) {
        throw new ForbiddenException('当前账号无权操作此环境。');
      }
      if (lease.status !== 'active') {
        throw new ConflictException('容器当前未处于运行中状态。');
      }

      return { workspaceId: lease.cloudWorkspaceId, lease, row, effectiveDeadline };
    });
  }

  private async openLearnerOpenStackVncForRow(
    request: Request,
    row: Instance,
    nodeId: string,
    effectiveDeadline: number,
    forwardedProto?: string,
    response?: Response,
  ) {
    if (!row.teachingAttemptId) {
      throw new ForbiddenException('当前账号无权操作此环境。');
    }
    const resource = jsonMap(row.resourceSummary);
    const hosts = jsonMap(resource.hostIds);
    const hostId = hosts[nodeId];
    if (typeof hostId !== 'string' || !hostId.trim()) {
      throw new NotFoundException('未找到可访问的节点。');
    }
    const source = row.instanceMode === 'single' ? jsonMap(row.singleInstanceConfig) : jsonMap(resource.executionContext);
    const cloudAccountContextId = typeof source.cloudAccountContextId === 'string' ? source.cloudAccountContextId : '';
    const cloudAccountUid = typeof source.cloudAccountUid === 'string' ? source.cloudAccountUid : '';
    if (!cloudAccountContextId || !cloudAccountUid) {
      throw new ConflictException('实例缺少已冻结的 OpenStack 云账号上下文。');
    }

    const scope: CloudWorkspaceScope = {
      cloudWorkspaceId: row.cloudWorkspaceId,
      provider: 'openstack',
      accountUid: cloudAccountUid,
      cloudAccountContextId,
      actorUserId: request.adminUser.id,
    };

    const webTerminalUrl = await runInCloudWorkspace(scope, () =>
      this.nodeActions.openVerifiedClassVnc({
        instanceId: row.id,
        workspaceId: row.cloudWorkspaceId,
        ownerUserId: row.ownerUserId!,
        version: row.updatedAt.toISOString(),
        mode: row.instanceMode,
        nodeId,
        hostId,
      }),
    );
    const remainingSeconds = Math.max(1, Math.floor((effectiveDeadline - Date.now()) / 1000));
    await this.vncProxyAuth?.issueCookieForOpenVnc(response, {
      userId: request.adminUser.id,
      workspaceId: row.cloudWorkspaceId,
      cloudAccountContextId,
      instanceId: row.id,
      ttlSeconds: remainingSeconds,
      forwardedProto,
      vncUrl: webTerminalUrl,
    });
    return {
      status: 'accepted' as const,
      action: 'open-vnc' as const,
      vncUrl: webTerminalUrl,
      webTerminalUrl,
    };
  }

  async learnerOpenSingleVnc(
    request: Request,
    instanceId: string,
    forwardedProto?: string,
    response?: Response,
  ) {
    const { row, effectiveDeadline } = await this.resolveOwnedRunningOpenStackInstance(request, instanceId, 'single');
    const config = jsonMap(row.singleInstanceConfig);
    const hosts = jsonMap(jsonMap(row.resourceSummary).hostIds);
    const nodeId =
      typeof config.hostKey === 'string' && config.hostKey.trim()
        ? config.hostKey.trim()
        : Object.keys(hosts)[0] ?? '';
    if (!nodeId) {
      throw new NotFoundException('未找到可访问的实例节点。');
    }
    return this.openLearnerOpenStackVncForRow(request, row, nodeId, effectiveDeadline, forwardedProto, response);
  }

  private async resolveVisibleTeachingRangeNodeKeys(row: Instance): Promise<Set<string> | null> {
    if (!row.teachingAttemptId || !row.teachingPaperItemId || typeof this.db.theoryAssessmentAttempt?.findUnique !== 'function') {
      return null;
    }
    const attempt = await runInSystemCloudWorkspaceScope(() =>
      this.db.theoryAssessmentAttempt.findUnique({
        where: { id: row.teachingAttemptId! },
        select: {
          paperSnapshot: { select: { questions: true } },
          participant: { select: { task: { select: { questions: true } } } },
        },
      }),
    );
    const questions = attempt?.paperSnapshot?.questions ?? attempt?.participant?.task?.questions;
    if (!Array.isArray(questions)) return null;
    const question = questions.find(
      (q): q is Prisma.JsonObject =>
        Boolean(q && typeof q === 'object' && !Array.isArray(q) && (q as Prisma.JsonObject).id === row.teachingPaperItemId),
    );
    if (!question || !Array.isArray(question.visibleNodes)) return null;
    return new Set(
      question.visibleNodes
        .filter((n): n is Prisma.JsonObject => Boolean(n && typeof n === 'object' && !Array.isArray(n)))
        .map((n) => n.key)
        .filter((key): key is string => typeof key === 'string'),
    );
  }

  private async assertVisibleTeachingRangeNode(row: Instance, nodeId: string) {
    const visibleKeys = await this.resolveVisibleTeachingRangeNodeKeys(row);
    if (visibleKeys && !visibleKeys.has(nodeId)) {
      throw new ForbiddenException('当前账号无权访问此隐藏节点。');
    }
  }

  private async assertVisibleTeachingRangeContainerNodes(row: Instance, nodeKeys: string[]) {
    const visibleKeys = await this.resolveVisibleTeachingRangeNodeKeys(row);
    if (!visibleKeys) return;
    if (nodeKeys.length === 0 || !nodeKeys.some((key) => visibleKeys.has(key))) {
      throw new ForbiddenException('当前账号无权访问此隐藏节点。');
    }
  }

  async learnerOpenRangeNodeVnc(
    request: Request,
    instanceId: string,
    nodeId: string,
    forwardedProto?: string,
    response?: Response,
  ) {
    const trimmedNodeId = nodeId?.trim();
    if (!trimmedNodeId) throw new BadRequestException('节点编号无效。');
    const { row, effectiveDeadline } = await this.resolveOwnedRunningOpenStackInstance(request, instanceId, 'range');
    await this.assertVisibleTeachingRangeNode(row, trimmedNodeId);
    return this.openLearnerOpenStackVncForRow(request, row, trimmedNodeId, effectiveDeadline, forwardedProto, response);
  }

  async learnerIssueContainerProxySession(
    request: Request,
    instanceId: string,
    forwardedProto: string | undefined,
    response: Response,
    requestedNodeKey?: string,
  ) {
    const trimmedNodeKey = requestedNodeKey?.trim() || undefined;
    const { workspaceId, lease, row, effectiveDeadline } = await this.resolveOwnedRunningOpenStackContainerLease(
      request,
      instanceId,
      trimmedNodeKey,
    );
    const external = resolveContainerNodeHttpProxy(lease, trimmedNodeKey);
    if (external?.mode !== 'http_proxy' || !external.upstreamUrl) {
      throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');
    }
    const resolvedNodeKey = trimmedNodeKey ?? external.nodeKey;
    if (row.instanceMode === 'range') {
      if (external.nodeKey) {
        await this.assertVisibleTeachingRangeNode(row, external.nodeKey);
      }
      if (resolvedNodeKey) {
        await this.assertVisibleTeachingRangeNode(row, resolvedNodeKey);
      } else {
        const details = jsonMap(lease.deploymentDetails as Prisma.JsonValue);
        const explicitNodeKey =
          typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
        const candidateKeys = new Set<string>();
        if (explicitNodeKey) {
          candidateKeys.add(explicitNodeKey);
        } else {
          for (const listKey of ['deployments', 'containers'] as const) {
            const items = details[listKey];
            if (Array.isArray(items)) {
              for (const item of items) {
                const rec = jsonMap(item as Prisma.JsonValue);
                if (typeof rec.nodeKey === 'string' && rec.nodeKey.trim()) {
                  candidateKeys.add(rec.nodeKey.trim());
                }
              }
            }
          }
          if (this.containerPool) {
            for (const dep of this.containerPool.listRangeDeployments(lease.instanceId)) {
              if (dep.nodeKey) candidateKeys.add(dep.nodeKey);
            }
          }
        }
        await this.assertVisibleTeachingRangeContainerNodes(row, [...candidateKeys]);
      }
    }
    const remainingSeconds = Math.max(1, Math.floor((effectiveDeadline - Date.now()) / 1000));
    const authSvc = this.containerProxyAuth ?? new ContainerProxyAuthService();
    const issued = authSvc.issueProxyCookieToken({
      userId: request.adminUser.id,
      workspaceId,
      instanceId: lease.instanceId,
      ...(resolvedNodeKey ? { nodeKey: resolvedNodeKey } : {}),
      ttlSeconds: Math.min(900, remainingSeconds),
    });
    const proxyPath = `/container-proxy/${encodeURIComponent(lease.instanceId)}`;
    const primaryProto = (forwardedProto ?? 'https').split(',')[0]?.trim().toLowerCase() ?? 'https';
    const isHttps = primaryProto !== 'http';
    const cookieParts = [
      `${CONTAINER_PROXY_COOKIE_NAME}=${issued.token}`,
      'HttpOnly',
      'SameSite=Lax',
      `Path=${proxyPath}`,
      `Max-Age=${issued.ttlSeconds}`,
      ...(isHttps ? ['Secure'] : []),
    ];
    const cookieValue = cookieParts.join('; ');
    const existingCookie =
      typeof response.getHeader === 'function' ? response.getHeader('Set-Cookie') : undefined;
    if (Array.isArray(existingCookie)) {
      response.setHeader('Set-Cookie', [...existingCookie, cookieValue]);
    } else if (typeof existingCookie === 'string' && existingCookie) {
      response.setHeader('Set-Cookie', [existingCookie, cookieValue]);
    } else {
      response.setHeader('Set-Cookie', cookieValue);
    }
    return {
      ok: true,
      instanceId: lease.instanceId,
      ...(resolvedNodeKey ? { nodeKey: resolvedNodeKey } : {}),
      proxyPath: `${proxyPath}/`,
      expiresAt: issued.expiresAt,
    };
  }

  async learnerIssueContainerExecToken(
    request: Request,
    instanceId: string,
    body?: IssueContainerExecTokenDto,
  ) {
    if (!this.containerExecTerminal) {
      throw new NotFoundException('容器终端服务不可用。');
    }
    const { workspaceId, lease, row, effectiveDeadline } = await this.resolveOwnedRunningOpenStackContainerLease(
      request,
      instanceId,
      body?.nodeKey,
    );
    const deployment = this.containerPool
      ? this.containerPool.getSingleDeployment(lease.instanceId) ??
        (body?.nodeKey
          ? this.containerPool.listRangeDeployments(lease.instanceId).find((d) => d.nodeKey === body.nodeKey)
          : this.containerPool.listRangeDeployments(lease.instanceId)[0])
      : undefined;

    let containerId = deployment?.containerId ?? '';
    if (!containerId && typeof lease.deploymentDetails.containerId === 'string') {
      containerId = lease.deploymentDetails.containerId;
    }
    const detailList = Array.isArray(lease.deploymentDetails.deployments)
      ? (lease.deploymentDetails.deployments as Array<Record<string, unknown>>)
      : Array.isArray(lease.deploymentDetails.containers)
        ? (lease.deploymentDetails.containers as Array<Record<string, unknown>>)
        : [];
    const matched = detailList.length > 0
      ? (body?.nodeKey
          ? detailList.find((item) => item?.nodeKey === body.nodeKey)
          : detailList[0])
      : undefined;
    if (!containerId && typeof matched?.containerId === 'string') {
      containerId = matched.containerId;
    }
    if (row.instanceMode === 'range') {
      const targetNodeKey =
        body?.nodeKey?.trim() ||
        deployment?.nodeKey ||
        (typeof matched?.nodeKey === 'string' ? matched.nodeKey.trim() : '') ||
        (typeof lease.deploymentDetails.nodeKey === 'string' ? lease.deploymentDetails.nodeKey.trim() : '');
      await this.assertVisibleTeachingRangeNode(row, targetNodeKey);
    }
    if (!containerId) {
      throw new NotFoundException('容器实例当前没有运行中的容器 ID。');
    }

    let safeShell: string[] | undefined;
    if (body?.shell !== undefined) {
      if (
        !Array.isArray(body.shell) ||
        body.shell.length !== 1 ||
        typeof body.shell[0] !== 'string' ||
        (body.shell[0] !== '/bin/sh' && body.shell[0] !== '/bin/bash')
      ) {
        throw new BadRequestException('仅允许使用 /bin/sh 或 /bin/bash 启动学员容器终端。');
      }
      safeShell = [body.shell[0]];
    }

    const remainingSeconds = Math.max(1, Math.floor((effectiveDeadline - Date.now()) / 1000));
    const cappedTtlSeconds = Math.min(body?.ttlSeconds ?? 60, remainingSeconds, 300);

    const issued = this.containerExecTerminal.issueExecToken({
      userId: request.adminUser.id,
      workspaceId,
      instanceId: lease.instanceId,
      hostKey: deployment?.hostKey ?? lease.hostKey,
      containerId,
      shell: safeShell,
      // Never forward learner-supplied `user` so Docker always uses the container image's configured USER.
      user: undefined,
      ttlSeconds: cappedTtlSeconds,
      maxSessionEndAt: Math.floor(effectiveDeadline / 1000),
    });

    return {
      ...issued,
      wsPath: `/ws/openstack/containers/${encodeURIComponent(lease.instanceId)}/exec`,
    };
  }
}

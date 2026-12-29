import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { RangeInstanceRecord } from '../admin/admin-record.types';
import type { OpenStackTargetAccessMode } from '../admin/openstack-types';
import type { PlatformAccessEntry, PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import type { RangeInstanceNodeActionsService } from '../admin/range-instance-node-actions.service';
import { readLearnerParticipation } from '../assessment/learner-participation';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest as Request } from '../auth/request-auth-context';
import type { ContainerExecTerminalService } from '../container-runtime/container-exec-terminal.service';
import type { ContainerHostPoolPersistenceService, PersistedContainerHostLease } from '../container-runtime/container-host-pool-persistence.service';
import type { ContainerHostPoolService } from '../container-runtime/container-host-pool.service';
import { CONTAINER_PROXY_COOKIE_NAME, ContainerProxyAuthService } from '../container-runtime/container-proxy-auth.service';
import type { IssueContainerExecTokenDto } from '../container-runtime/container-runtime.controller';
import type { VncProxyAuthService } from '../container-runtime/vnc-proxy-auth.service';
import type { PrismaService } from '../database/prisma.service';
import type { rangeLaunchConfiguration } from './learner-environment-state';
import { learnerRangeInstanceWhere, resolveLearnerInstanceTarget, type LearnerEnvironmentTarget, type LearnerInstanceTarget } from './learner-instance-scope';
import { learnerReleaseStatus } from './teaching-instance-destroy';
import {
  isAllowedLearnerPortMapping, jsonMap, learnerReleasable, matchesRangeNodePortMapping,
  resolveContainerNodeHttpProxy, restartBefore, TEACHING_INSTANCE_SELECT, verifiedJob,
  type TeachingInstanceRow,
} from './teaching-instances-helpers';

export type TeachingOpenStackAccessDeps = {
  db: PrismaService;
  nodeActions: RangeInstanceNodeActionsService;
  containerPool?: ContainerHostPoolService;
  containerPersistence?: ContainerHostPoolPersistenceService;
  containerExecTerminal?: ContainerExecTerminalService;
  containerProxyAuth?: ContainerProxyAuthService;
  vncProxyAuth?: VncProxyAuthService;
  portMappings?: PlatformPortMappingService;
  resolveContainerLease?: (
    request: Request,
    instanceId: string,
    nodeKey?: string,
  ) => Promise<{ workspaceId: string; lease: PersistedContainerHostLease; row: TeachingInstanceRow; effectiveDeadline: number }>;
  resolveVisibleRangeNodeKeys?: (row: TeachingInstanceRow) => Promise<Set<string> | null>;
};

async function assertActiveLearnerParticipationAndDeadline(db: PrismaService, userId: string, row: TeachingInstanceRow): Promise<number> {
  const now = Date.now();
  let enrolledClassExpiresAt: Date | undefined;
  if (typeof db.$queryRaw === 'function') {
    const snapshot = (await readLearnerParticipation(db, [userId], new Date(now))).get(userId);
    const task = row.teachingAttempt?.participant?.task;
    const matched = task ? snapshot?.enrollmentForClass(task.classId) : undefined;
    const fallback =
      snapshot?.enrollments.find((e) => e.class.cloudWorkspaceId === row.cloudWorkspaceId && e.class.expiresAt && e.class.expiresAt.getTime() > now) ??
      snapshot?.current;
    const enrollment = task?.kind === 'practice' ? matched : matched ?? fallback;
    if (task?.kind === 'practice' && snapshot && !snapshot.issue && !matched) {
      throw new ForbiddenException('当前账号不在该练习所属班级内。');
    }
    if (!snapshot || snapshot.issue || !enrollment || !enrollment.class.expiresAt || enrollment.class.cloudWorkspaceId !== row.cloudWorkspaceId) {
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
  const effectiveDeadline = row.expiresAt && deadline !== null ? Math.min(deadline, row.expiresAt.getTime()) : deadline;
  if (!effectiveDeadline || effectiveDeadline <= now) throw new ForbiddenException('当前作答已结束或无有效访问资格。');
  return effectiveDeadline;
}

async function validateOwnedRunningOpenStackRow(
  db: PrismaService,
  request: Request,
  trimmedId: string,
  options: { missingError: 'not_found' | 'forbidden'; unsupportedMessage: string; expectedMode?: 'single' | 'range'; checkSinglePower?: boolean },
): Promise<{ row: TeachingInstanceRow; effectiveDeadline: number }> {
  const actorId = request.adminUser.id;
  const rawWorkspaceHeader = request.headers['x-cloud-workspace-id'];
  const requestedWorkspace = typeof rawWorkspaceHeader === 'string' && rawWorkspaceHeader.trim() ? rawWorkspaceHeader.trim() : undefined;
  const row = typeof db.rangeInstance?.findUnique === 'function'
    ? await db.rangeInstance.findUnique({ where: { id: trimmedId }, select: TEACHING_INSTANCE_SELECT })
    : null;
  if (!row) {
    if (options.missingError === 'not_found') throw new NotFoundException('未找到可用环境。');
    throw new ForbiddenException('当前账号无权操作此环境。');
  }
  if (!row.ownerUserId || row.ownerUserId !== actorId || (requestedWorkspace && requestedWorkspace !== row.cloudWorkspaceId)
    || (!request.adminUser.isPlatformManager && (!request.adminUser.cloudWorkspaceId || request.adminUser.cloudWorkspaceId !== row.cloudWorkspaceId))
    || !row.teachingAttemptId) {
    throw new ForbiddenException('当前账号无权操作此环境。');
  }
  const effectiveDeadline = await assertActiveLearnerParticipationAndDeadline(db, actorId, row);
  if (row.cloudProvider !== 'openstack') throw new ForbiddenException(options.unsupportedMessage);
  if (options.expectedMode && row.instanceMode !== options.expectedMode) throw new NotFoundException('未找到匹配的实例类型。');
  if (row.status !== 'running') throw new ConflictException('环境当前未处于运行中状态。');
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) throw new ConflictException('环境已超过使用期限。');
  if (options.checkSinglePower && row.instanceMode === 'single') {
    const power = jsonMap(row.powerControl);
    if (power.phase || power.state === 'economical_stopped' || power.state === 'stopped_standard' || power.state === 'unknown') {
      throw new ConflictException('环境当前未处于运行中状态。');
    }
  }
  return { row, effectiveDeadline };
}

export async function resolveOwnedRunningOpenStackContainerLeaseOp(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  instanceId: string,
  nodeKey?: string,
): Promise<{ workspaceId: string; lease: PersistedContainerHostLease; row: TeachingInstanceRow; effectiveDeadline: number }> {
  const trimmedId = instanceId?.trim();
  if (!trimmedId) throw new BadRequestException('实例编号无效。');
  if (!deps.containerPersistence) throw new NotFoundException('容器运行时持久化服务不可用。');
  const actorId = request.adminUser.id;
  return runInSystemCloudWorkspaceScope(async () => {
    const { row, effectiveDeadline } = await validateOwnedRunningOpenStackRow(deps.db, request, trimmedId, {
      missingError: 'forbidden', unsupportedMessage: '当前实例不支持 OpenStack 容器访问。',
    });
    const workspaceId = row.cloudWorkspaceId;
    const preferredHostKey = nodeKey?.trim() && deps.containerPool
      ? deps.containerPool.listRangeDeployments(trimmedId).find((d) => d.nodeKey === nodeKey.trim())?.hostKey
      : undefined;
    let lease = (preferredHostKey ? await deps.containerPersistence!.findActiveLeaseByInstanceId(workspaceId, trimmedId, preferredHostKey) : null)
      ?? (await deps.containerPersistence!.findActiveLeaseByInstanceId(workspaceId, trimmedId));
    if (nodeKey?.trim() && typeof deps.containerPersistence?.listLeases === 'function') {
      const allLeases = await deps.containerPersistence.listLeases(workspaceId, { includeReleased: false });
      const byNode = allLeases.find((candidate) => {
        if (candidate.instanceId !== trimmedId) return false;
        const details = candidate.deploymentDetails as { deployments?: Array<{ nodeKey?: string }>; containers?: Array<{ nodeKey?: string }> };
        const list = Array.isArray(details.deployments) ? details.deployments : Array.isArray(details.containers) ? details.containers : [];
        return list.some((item) => item?.nodeKey === nodeKey.trim());
      });
      if (byNode) lease = byNode;
    }
    if (!lease) throw new NotFoundException('未找到可用的容器环境。');
    if (!lease.ownerUserId || lease.ownerUserId !== actorId || lease.cloudWorkspaceId !== workspaceId) {
      throw new ForbiddenException('当前账号无权操作此环境。');
    }
    if (lease.status !== 'active') throw new ConflictException('容器当前未处于运行中状态。');
    return { workspaceId: lease.cloudWorkspaceId, lease, row, effectiveDeadline };
  });
}

export async function resolveVisibleTeachingRangeNodeKeysOp(db: PrismaService, row: TeachingInstanceRow): Promise<Set<string> | null> {
  if (!row.teachingAttemptId || !row.teachingPaperItemId || typeof db.theoryAssessmentAttempt?.findUnique !== 'function') return null;
  const attempt = await runInSystemCloudWorkspaceScope(() =>
    db.theoryAssessmentAttempt.findUnique({
      where: { id: row.teachingAttemptId! },
      select: { paperSnapshot: { select: { questions: true } }, participant: { select: { task: { select: { questions: true } } } } },
    }),
  );
  const questions = attempt?.paperSnapshot?.questions ?? attempt?.participant?.task?.questions;
  if (!Array.isArray(questions)) return null;
  const question = questions.find(
    (q): q is Prisma.JsonObject => Boolean(q && typeof q === 'object' && !Array.isArray(q) && (q as Prisma.JsonObject).id === row.teachingPaperItemId),
  );
  if (!question || !Array.isArray(question.visibleNodes)) return null;
  return new Set(
    question.visibleNodes
      .filter((n): n is Prisma.JsonObject => Boolean(n && typeof n === 'object' && !Array.isArray(n)))
      .map((n) => n.key)
      .filter((key): key is string => typeof key === 'string'),
  );
}

async function assertVisibleTeachingRangeNode(deps: TeachingOpenStackAccessDeps, row: TeachingInstanceRow, nodeId: string) {
  const visibleKeys = await (deps.resolveVisibleRangeNodeKeys ? deps.resolveVisibleRangeNodeKeys(row) : resolveVisibleTeachingRangeNodeKeysOp(deps.db, row));
  if (visibleKeys && !visibleKeys.has(nodeId)) throw new ForbiddenException('当前账号无权访问此隐藏节点。');
}

async function openLearnerOpenStackVncForRow(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  row: TeachingInstanceRow,
  nodeId: string,
  effectiveDeadline: number,
  forwardedProto?: string,
  response?: Response,
) {
  if (!row.teachingAttemptId) throw new ForbiddenException('当前账号无权操作此环境。');
  const resource = jsonMap(row.resourceSummary);
  const hostId = jsonMap(resource.hostIds)[nodeId];
  if (typeof hostId !== 'string' || !hostId.trim()) throw new NotFoundException('未找到可访问的节点。');
  const source = row.instanceMode === 'single' ? jsonMap(row.singleInstanceConfig) : jsonMap(resource.executionContext);
  const cloudAccountContextId = typeof source.cloudAccountContextId === 'string' ? source.cloudAccountContextId : '';
  const cloudAccountUid = typeof source.cloudAccountUid === 'string' ? source.cloudAccountUid : '';
  if (!cloudAccountContextId || !cloudAccountUid) throw new ConflictException('实例缺少已冻结的 OpenStack 云账号上下文。');
  const scope: CloudWorkspaceScope = {
    cloudWorkspaceId: row.cloudWorkspaceId,
    provider: 'openstack',
    accountUid: cloudAccountUid,
    cloudAccountContextId,
    actorUserId: request.adminUser.id,
  };
  const webTerminalUrl = await runInCloudWorkspace(scope, () =>
    deps.nodeActions.openVerifiedClassVnc({
      instanceId: row.id, workspaceId: row.cloudWorkspaceId, ownerUserId: row.ownerUserId!,
      version: row.updatedAt.toISOString(), mode: row.instanceMode, nodeId, hostId,
    }),
  );
  const remainingSeconds = Math.max(1, Math.floor((effectiveDeadline - Date.now()) / 1000));
  await deps.vncProxyAuth?.issueCookieForOpenVnc(response, {
    userId: request.adminUser.id, workspaceId: row.cloudWorkspaceId, cloudAccountContextId,
    instanceId: row.id, ttlSeconds: remainingSeconds, forwardedProto, vncUrl: webTerminalUrl,
  });
  return { status: 'accepted' as const, action: 'open-vnc' as const, vncUrl: webTerminalUrl, webTerminalUrl };
}

export async function learnerOpenSingleVncOp(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  instanceId: string,
  forwardedProto?: string,
  response?: Response,
) {
  const trimmedId = instanceId?.trim();
  if (!trimmedId) throw new BadRequestException('实例编号无效。');
  const { row, effectiveDeadline } = await runInSystemCloudWorkspaceScope(() =>
    validateOwnedRunningOpenStackRow(deps.db, request, trimmedId, {
      missingError: 'not_found', unsupportedMessage: '当前实例不支持 OpenStack 学员端访问。', expectedMode: 'single', checkSinglePower: true,
    }),
  );
  const config = jsonMap(row.singleInstanceConfig);
  const hosts = jsonMap(jsonMap(row.resourceSummary).hostIds);
  const nodeId = typeof config.hostKey === 'string' && config.hostKey.trim() ? config.hostKey.trim() : Object.keys(hosts)[0] ?? '';
  if (!nodeId) throw new NotFoundException('未找到可访问的实例节点。');
  return openLearnerOpenStackVncForRow(deps, request, row, nodeId, effectiveDeadline, forwardedProto, response);
}

export async function learnerOpenRangeNodeVncOp(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  instanceId: string,
  nodeId: string,
  forwardedProto?: string,
  response?: Response,
) {
  const trimmedId = instanceId?.trim();
  const trimmedNodeId = nodeId?.trim();
  if (!trimmedId) throw new BadRequestException('实例编号无效。');
  if (!trimmedNodeId) throw new BadRequestException('节点编号无效。');
  const { row, effectiveDeadline } = await runInSystemCloudWorkspaceScope(() =>
    validateOwnedRunningOpenStackRow(deps.db, request, trimmedId, {
      missingError: 'not_found', unsupportedMessage: '当前实例不支持 OpenStack 学员端访问。', expectedMode: 'range', checkSinglePower: true,
    }),
  );
  await assertVisibleTeachingRangeNode(deps, row, trimmedNodeId);
  return openLearnerOpenStackVncForRow(deps, request, row, trimmedNodeId, effectiveDeadline, forwardedProto, response);
}

export async function learnerIssueContainerProxySessionOp(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  instanceId: string,
  forwardedProto: string | undefined,
  response: Response,
  requestedNodeKey?: string,
) {
  const trimmedNodeKey = requestedNodeKey?.trim() || undefined;
  const { workspaceId, lease, row, effectiveDeadline } = await (deps.resolveContainerLease
    ? deps.resolveContainerLease(request, instanceId, trimmedNodeKey)
    : resolveOwnedRunningOpenStackContainerLeaseOp(deps, request, instanceId, trimmedNodeKey));
  const external = resolveContainerNodeHttpProxy(lease, trimmedNodeKey);
  if (external?.mode !== 'http_proxy' || !external.upstreamUrl) throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');
  const resolvedNodeKey = trimmedNodeKey ?? external.nodeKey;
  if (row.instanceMode === 'range') {
    if (external.nodeKey) await assertVisibleTeachingRangeNode(deps, row, external.nodeKey);
    if (resolvedNodeKey) {
      await assertVisibleTeachingRangeNode(deps, row, resolvedNodeKey);
    } else {
      const details = jsonMap(lease.deploymentDetails as Prisma.JsonValue);
      const explicitNodeKey = typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
      const candidateKeys = new Set<string>();
      if (explicitNodeKey) {
        candidateKeys.add(explicitNodeKey);
      } else {
        for (const listKey of ['deployments', 'containers'] as const) {
          const items = details[listKey];
          if (Array.isArray(items)) {
            for (const item of items) {
              const rec = jsonMap(item as Prisma.JsonValue);
              if (typeof rec.nodeKey === 'string' && rec.nodeKey.trim()) candidateKeys.add(rec.nodeKey.trim());
            }
          }
        }
        if (deps.containerPool) {
          for (const dep of deps.containerPool.listRangeDeployments(lease.instanceId)) {
            if (dep.nodeKey) candidateKeys.add(dep.nodeKey);
          }
        }
      }
      const visibleKeys = await (deps.resolveVisibleRangeNodeKeys ? deps.resolveVisibleRangeNodeKeys(row) : resolveVisibleTeachingRangeNodeKeysOp(deps.db, row));
      if (visibleKeys && (candidateKeys.size === 0 || ![...candidateKeys].some((key) => visibleKeys.has(key)))) {
        throw new ForbiddenException('当前账号无权访问此隐藏节点。');
      }
    }
  }
  const remainingSeconds = Math.max(1, Math.floor((effectiveDeadline - Date.now()) / 1000));
  const authSvc = deps.containerProxyAuth ?? new ContainerProxyAuthService();
  const issued = authSvc.issueProxyCookieToken({
    userId: request.adminUser.id, workspaceId, instanceId: lease.instanceId,
    ...(resolvedNodeKey ? { nodeKey: resolvedNodeKey } : {}), ttlSeconds: Math.min(900, remainingSeconds),
  });
  const proxyPath = `/container-proxy/${encodeURIComponent(lease.instanceId)}`;
  const primaryProto = (forwardedProto ?? 'https').split(',')[0]?.trim().toLowerCase() ?? 'https';
  const cookieValue = [
    `${CONTAINER_PROXY_COOKIE_NAME}=${issued.token}`, 'HttpOnly', 'SameSite=Lax',
    `Path=${proxyPath}`, `Max-Age=${issued.ttlSeconds}`, ...(primaryProto !== 'http' ? ['Secure'] : []),
  ].join('; ');
  const existingCookie = typeof response.getHeader === 'function' ? response.getHeader('Set-Cookie') : undefined;
  const nextCookies = Array.isArray(existingCookie)
    ? [...existingCookie, cookieValue]
    : typeof existingCookie === 'string' && existingCookie
      ? [existingCookie, cookieValue]
      : cookieValue;
  response.setHeader('Set-Cookie', nextCookies);
  return { ok: true, instanceId: lease.instanceId, ...(resolvedNodeKey ? { nodeKey: resolvedNodeKey } : {}), proxyPath: `${proxyPath}/`, expiresAt: issued.expiresAt };
}

export async function learnerIssueContainerExecTokenOp(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  instanceId: string,
  body?: IssueContainerExecTokenDto,
) {
  if (!deps.containerExecTerminal) throw new NotFoundException('容器终端服务不可用。');
  const { workspaceId, lease, row, effectiveDeadline } = await (deps.resolveContainerLease
    ? deps.resolveContainerLease(request, instanceId, body?.nodeKey)
    : resolveOwnedRunningOpenStackContainerLeaseOp(deps, request, instanceId, body?.nodeKey));
  const deployment = deps.containerPool
    ? deps.containerPool.getSingleDeployment(lease.instanceId) ??
      (body?.nodeKey
        ? deps.containerPool.listRangeDeployments(lease.instanceId).find((d) => d.nodeKey === body.nodeKey)
        : deps.containerPool.listRangeDeployments(lease.instanceId)[0])
    : undefined;
  let containerId = deployment?.containerId ?? (typeof lease.deploymentDetails.containerId === 'string' ? lease.deploymentDetails.containerId : '');
  const detailList = Array.isArray(lease.deploymentDetails.deployments) ? (lease.deploymentDetails.deployments as Array<Record<string, unknown>>)
    : Array.isArray(lease.deploymentDetails.containers) ? (lease.deploymentDetails.containers as Array<Record<string, unknown>>) : [];
  const matched = detailList.length > 0 ? (body?.nodeKey ? detailList.find((item) => item?.nodeKey === body.nodeKey) : detailList[0]) : undefined;
  if (!containerId && typeof matched?.containerId === 'string') containerId = matched.containerId;
  if (row.instanceMode === 'range') {
    const targetNodeKey = body?.nodeKey?.trim() || deployment?.nodeKey
      || (typeof matched?.nodeKey === 'string' ? matched.nodeKey.trim() : '')
      || (typeof lease.deploymentDetails.nodeKey === 'string' ? lease.deploymentDetails.nodeKey.trim() : '');
    await assertVisibleTeachingRangeNode(deps, row, targetNodeKey);
  }
  if (!containerId) throw new NotFoundException('容器实例当前没有运行中的容器 ID。');
  let safeShell: string[] | undefined;
  if (body?.shell !== undefined) {
    if (!Array.isArray(body.shell) || body.shell.length !== 1 || typeof body.shell[0] !== 'string' || (body.shell[0] !== '/bin/sh' && body.shell[0] !== '/bin/bash')) {
      throw new BadRequestException('仅允许使用 /bin/sh 或 /bin/bash 启动学员容器终端。');
    }
    safeShell = [body.shell[0]];
  }
  const remainingSeconds = Math.max(1, Math.floor((effectiveDeadline - Date.now()) / 1000));
  const issued = deps.containerExecTerminal.issueExecToken({
    userId: request.adminUser.id, workspaceId, instanceId: lease.instanceId, hostKey: deployment?.hostKey ?? lease.hostKey,
    containerId, shell: safeShell, user: undefined,
    ttlSeconds: Math.min(body?.ttlSeconds ?? 60, remainingSeconds, 300),
    maxSessionEndAt: Math.floor(effectiveDeadline / 1000),
  });
  return { ...issued, wsPath: `/ws/openstack/containers/${encodeURIComponent(lease.instanceId)}/exec` };
}

export async function projectLearnerRangeNodesOp(
  deps: TeachingOpenStackAccessDeps,
  request: Request,
  target: LearnerInstanceTarget,
  view: {
    eligibility: LearnerEnvironmentTarget;
    configuration: NonNullable<ReturnType<typeof rangeLaunchConfiguration>>;
    rows: TeachingInstanceRow[];
    busy: Set<string>;
    pendingNodeActions: Array<{ result: Prisma.JsonValue | null }>;
  },
) {
  const { configuration, eligibility } = view;
  const { source, nodes } = configuration;
  const openStackRangeIds = view.rows.filter((row) => row.cloudProvider === 'openstack').map((row) => row.id);
  let rangeTargetAccessMode: OpenStackTargetAccessMode = 'direct_fip';
  let rangePortMappingsById = new Map<string, PlatformAccessEntry[]>();
  if (openStackRangeIds.length > 0 && deps.portMappings) {
    const [cfg, grouped] = await Promise.all([
      deps.portMappings.resolveWorkspaceAccessConfig(eligibility.workspaceId),
      deps.portMappings.listActiveMappingsForResources(eligibility.workspaceId, ['range_dnat', 'range_vm'], openStackRangeIds),
    ]).catch(() => [null, null] as const);
    if (cfg) rangeTargetAccessMode = cfg.targetAccessMode;
    if (grouped) rangePortMappingsById = grouped;
  }
  return Promise.all(view.rows.map(async (row) => {
    const job = verifiedJob(row), busy = view.busy.has(row.id);
    const state = ['pending_destroy', 'destroying', 'destroyed'].includes(row.status)
      ? job?.jobType === 'destroy' ? learnerReleaseStatus(row.status, job.status) : 'needs_review'
      : row.status;
    const binding = jsonMap(jsonMap(row.resourceSummary).executionContext);
    const vmNodeKeys = nodes.filter((node) => node.kind !== 'container').map((node) => node.key);
    const mayRead = !busy && row.status === 'running' && binding.cloudAccountContextId === source.cloudAccountContextId
      && binding.cloudAccountUid === source.cloudAccountUid && binding.regionId === source.regionId && binding.zoneId === source.zoneId
      && row.cloudProvider === source.provider && nodes.length > 0;
    let facts: Awaited<ReturnType<RangeInstanceNodeActionsService['readTeachingRangeNodes']>>['facts'] | undefined;
    if (mayRead && vmNodeKeys.length > 0) {
      facts = await runInCloudWorkspace(
        {
          cloudWorkspaceId: eligibility.workspaceId,
          cloudAccountContextId: source.cloudAccountContextId,
          provider: source.provider,
          accountUid: source.cloudAccountUid,
          actorUserId: eligibility.userId,
        },
        () => deps.nodeActions.readTeachingRangeNodes(row as unknown as RangeInstanceRecord, vmNodeKeys),
      ).then((result) => result.facts, () => undefined);
      await runInSystemCloudWorkspaceScope(() => deps.db.$transaction(async (tx) => {
        const current = await resolveLearnerInstanceTarget(tx, request.adminUser.id, request.headers['x-cloud-workspace-id'], target);
        const where = learnerRangeInstanceWhere(current, false);
        if (!where || !(await tx.rangeInstance.count({ where: { ...where, id: row.id, updatedAt: row.updatedAt, status: 'running' } }))) {
          throw new ConflictException('环境状态已变化。');
        }
      }));
    }
    const pending = new Set(view.pendingNodeActions.map((op) => jsonMap(op.result ?? undefined)).filter((r) => r.instanceId === row.id).map((r) => r.nodeId));
    const isOpenStack = row.cloudProvider === 'openstack';
    const containerNodeKeys = new Set<string>(nodes.filter((node) => node.kind === 'container').map((node) => node.key));
    const containerDeploymentsByNode = new Map<string, { status: string }>();
    const containerLeaseByNode = new Map<string, PersistedContainerHostLease>();
    let openStackRangeLease: PersistedContainerHostLease | undefined;
    if (isOpenStack) {
      if (deps.containerPool) {
        for (const dep of deps.containerPool.listRangeDeployments(row.id)) {
          containerNodeKeys.add(dep.nodeKey);
          containerDeploymentsByNode.set(dep.nodeKey, { status: dep.status });
        }
      }
      const [graphRow, leases] = await Promise.all([
        runInSystemCloudWorkspaceScope(() => deps.db.rangeInstance.findUnique({ where: { id: row.id }, select: { runtimeTopologyGraph: true } }).catch(() => null)),
        deps.containerPersistence
          ? runInSystemCloudWorkspaceScope(() =>
              deps.containerPersistence!.listLeases(row.cloudWorkspaceId, { ownerUserId: eligibility.userId }).catch(() => [] as PersistedContainerHostLease[]),
            )
          : Promise.resolve([] as PersistedContainerHostLease[]),
      ]);
      const graphNodes = Array.isArray(jsonMap(graphRow?.runtimeTopologyGraph ?? undefined).nodes)
        ? (jsonMap(graphRow?.runtimeTopologyGraph ?? undefined).nodes as unknown[]).map((v) => jsonMap(v as Prisma.JsonValue)) : [];
      for (const gn of graphNodes) if (gn.kind === 'container' && typeof gn.id === 'string') containerNodeKeys.add(gn.id);
      const instanceLeases = leases.filter((lease) => lease.instanceId === row.id);
      openStackRangeLease = instanceLeases[0];
      for (const lease of instanceLeases) {
        const details = jsonMap(lease.deploymentDetails as Prisma.JsonValue);
        if (typeof details.nodeKey === 'string') {
          containerNodeKeys.add(details.nodeKey);
          containerLeaseByNode.set(details.nodeKey, lease);
        }
        for (const listKey of ['deployments', 'containers'] as const) {
          const detailItems = details[listKey];
          if (!Array.isArray(detailItems)) continue;
          for (const item of detailItems) {
            const rec = jsonMap(item as Prisma.JsonValue);
            if (typeof rec.nodeKey === 'string') {
              containerNodeKeys.add(rec.nodeKey);
              containerLeaseByNode.set(rec.nodeKey, lease);
              if (!containerDeploymentsByNode.has(rec.nodeKey) && typeof rec.status === 'string') containerDeploymentsByNode.set(rec.nodeKey, { status: rec.status });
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
        const matched = rowPortMappings.filter((m) => matchesRangeNodePortMapping(m, node.key) && isAllowedLearnerPortMapping(m, node.ports));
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
    return {
      id: row.id, name: row.name, state, mode: 'range' as const, version: row.updatedAt.toISOString(), action: null,
      canReboot: false, canRelease: learnerReleasable.includes(row.status) && !busy, entries: [],
      ...(isOpenStack ? { accessMode: rangeTargetAccessMode, targetAccessMode: rangeTargetAccessMode, platformPortMappings: visibleRowPortMappings } : {}),
      nodes: nodes.map((node) => {
        const fact = facts?.get(node.key);
        const running = fact?.state === 'running', canOperate = !pending.has(node.key);
        const nodePortMappings = isOpenStack ? (filteredNodeMappingsByKey.get(node.key) ?? []) : [];
        const baseNode = {
          id: node.key, name: node.name, state: fact?.state ?? 'unknown',
          entries: !hideRawRangeFip && fact?.ip ? [{ ip: fact.ip, ports: node.ports }] : [],
          canStart: canOperate && fact?.state === 'stopped', canStop: canOperate && running, canReboot: canOperate && running,
        };
        if (!isOpenStack) return baseNode;
        if (containerNodeKeys.has(node.key)) {
          const nodeLease = containerLeaseByNode.get(node.key) ?? openStackRangeLease;
          const dep = containerDeploymentsByNode.get(node.key);
          const containerRunning = dep ? dep.status === 'running' : row.status === 'running' && nodeLease?.status === 'active';
          const external = resolveContainerNodeHttpProxy(nodeLease, node.key);
          const httpProxyEnabled = external?.mode === 'http_proxy' && Boolean(external.upstreamUrl);
          return {
            ...baseNode, state: containerRunning ? ('running' as const) : baseNode.state, kind: 'container' as const,
            accessMode: rangeTargetAccessMode, targetAccessMode: rangeTargetAccessMode, platformPortMappings: nodePortMappings,
            canOpenVnc: false, canExecTerminal: containerRunning, httpProxyEnabled,
            proxyPath: httpProxyEnabled ? `/container-proxy/${encodeURIComponent(row.id)}/` : null,
          };
        }
        return {
          ...baseNode, kind: 'vm' as const, accessMode: rangeTargetAccessMode, targetAccessMode: rangeTargetAccessMode,
          platformPortMappings: nodePortMappings, canOpenVnc: running, canExecTerminal: false, httpProxyEnabled: false, proxyPath: null,
        };
      }),
    };
  }));
}

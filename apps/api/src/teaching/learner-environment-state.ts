import { teachingCreatorSql } from './teaching-instance-origin';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma, RangeInstanceStatus } from '@aliyun-cyber-range/database/generated/client';
import { isIP } from 'node:net';
import type { LearnerEnvironmentTarget } from './learner-instance-scope';
import { frozenTeachingImage, requirePublishedTaskImageSources } from './teaching-image-source';
import { checkedVisibleNodes, frozenTeachingTemplate, requirePublishedTaskTemplateSource } from './teaching-template-source';

export function launchConfiguration(eligibility: LearnerEnvironmentTarget) {
  const source = frozenTeachingImage(eligibility.question.imageSource);
  const ports = eligibility.question.ports ?? [];
  if (!source) return null;
  if (!Array.isArray(ports) || ports.some(port => typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    || new Set(ports).size !== ports.length) throw new ConflictException('固定题目环境配置暂不可用。');
  return { source, ports: ports as number[] };
}

export function rangeLaunchConfiguration(eligibility: LearnerEnvironmentTarget) {
  const source = frozenTeachingTemplate(eligibility.question.templateSource);
  if (!source) return null;
  if (eligibility.question.imageSource) throw new ConflictException('题目环境配置暂不可用。');
  try {
    const visibility = new Map(checkedVisibleNodes(eligibility.question.visibleNodes ?? [], source).map(node => [node.key, node.ports]));
    return {
      source,
      nodes: source.nodes.flatMap(({ key, name, kind }) =>
        visibility.has(key) ? [{ key, name, ...(kind ? { kind } : {}), ports: visibility.get(key)! }] : [],
      ),
    };
  } catch (error) {
    if (!(error instanceof BadRequestException)) throw error;
    throw new ConflictException('题目环境配置暂不可用。');
  }
}

export async function occupiedLearnerEnvironments(tx: Prisma.TransactionClient, eligibility: LearnerEnvironmentTarget, ownReservation?: string) {
  const { taskId, userId, workspaceId, target } = eligibility;
  const [quota] = await tx.$queryRaw<{ used: number; occupied: boolean }[]>`SELECT count(*)::int AS used, COALESCE(bool_or("teachingAttemptId" = ${target.attemptId} AND "teachingPaperItemId" = ${target.paperItemId}), FALSE) AS occupied
    FROM (SELECT i."teachingAttemptId", i."teachingPaperItemId" FROM "RangeInstance" i JOIN "TheoryAssessmentAttempt" a ON a.id = i."teachingAttemptId"
    LEFT JOIN "ProvisionJob" j ON j.id = i."lastJobId" AND j."rangeInstanceId" = i.id AND j."cloudWorkspaceId" = i."cloudWorkspaceId"
    WHERE a."taskId" = ${taskId} AND a."userId" = ${userId} AND i."ownerUserId" = ${userId} AND ${teachingCreatorSql}
      AND i."cloudWorkspaceId" = ${workspaceId} AND i."teachingPaperItemId" IS NOT NULL
      AND NOT COALESCE(i.status = 'destroyed' AND (j.status = 'succeeded' AND (j."jobType" = 'destroy' OR j."jobType" = 'retry' AND (
          j."topologySnapshot"->>'operation' = 'destroy' OR j."topologySnapshot"->>'operation' IS NULL AND EXISTS (
            SELECT 1 FROM "ProvisionJobStepLog" v WHERE v."jobId" = j.id AND v."cloudWorkspaceId" = i."cloudWorkspaceId" AND v."stepName" = 'verify_destroy' AND v.status = 'succeeded')))
        OR j."jobType" = 'create' AND j.status = 'cancelled' AND NULLIF(i."accessEntry", 'null'::jsonb) IS NULL
          AND NULLIF(i."resourceSummary", 'null'::jsonb) IS NULL), FALSE)
    UNION SELECT r."attemptId", r."paperItemId" FROM "TeachingEnvironmentRebuild" r
      WHERE r."cloudWorkspaceId" = ${workspaceId} AND r."learnerId" = ${userId} AND r."taskId" = ${taskId}
        AND r.state IN ('waiting','needs_review') AND r.deadline > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND r.id <> ${ownReservation ?? ''}
    ) occupied_questions`;
  return quota;
}

export async function learnerEnvironmentState(tx: Prisma.TransactionClient, eligibility: LearnerEnvironmentTarget) {
  const quota = await occupiedLearnerEnvironments(tx, eligibility);
  let status: 'ready' | 'unavailable' | 'none' = 'none';
  let ports: number[] = [];
  let configured = false;
  let networkReady = false;
  const mode = eligibility.question.templateSource ? 'range' : eligibility.question.imageSource ? 'single' : null;
  let nodes: NonNullable<ReturnType<typeof rangeLaunchConfiguration>>['nodes'] = [];
  try {
    const range = rangeLaunchConfiguration(eligibility);
    if (range) {
      nodes = range.nodes;
      await requirePublishedTaskTemplateSource(tx, eligibility.workspaceId, range.source);
      status = 'ready';
      networkReady = true;
    }
    const configuration = launchConfiguration(eligibility);
    if (configuration) {
      ports = configuration.ports;
      configured = true;
      const { source } = configuration;
      await requirePublishedTaskImageSources(tx, eligibility.workspaceId, [source]);
      status = 'ready';
      const profile = await tx.singleInstanceNetworkProfile.findFirst({
        where: { cloudWorkspaceId: eligibility.workspaceId, provider: source.provider, cloudAccountUid: source.cloudAccountUid,
          regionId: source.regionId, zoneId: source.zoneId },
        select: { status: true, cloudAccountContextId: true, vpcId: true, securityGroupId: true,
          vswitchIds: true, vswitchCidrs: true, cleanupRunId: true, cleanupOwnerUserIds: true },
      });
      networkReady = !profile || Boolean(profile.status === 'ready' && profile.cloudAccountContextId === source.cloudAccountContextId
        && profile.vpcId && profile.securityGroupId
        && Array.isArray(profile.vswitchIds) && profile.vswitchIds.length === (['tencent_cloud', 'openstack'].includes(source.provider) ? 1 : 3)
        && Array.isArray(profile.vswitchCidrs) && profile.vswitchCidrs.length === profile.vswitchIds.length
        && (!profile.cleanupRunId || Array.isArray(profile.cleanupOwnerUserIds) && profile.cleanupOwnerUserIds.includes(eligibility.userId)));
    }
  } catch (error) {
    if (!(error instanceof ConflictException)) throw error;
    status = 'unavailable';
  }
  return { ports, nodes, configured, environment: { mode, source: status, used: quota.used, limit: eligibility.environmentLimit, deadline: eligibility.deadline.toISOString(),
    canLaunch: status === 'ready' && networkReady && !quota.occupied && quota.used < eligibility.environmentLimit } };
}

type LearnerEntryRow = { status: RangeInstanceStatus; accessEntry: Prisma.JsonValue; singleInstanceConfig: Prisma.JsonValue; resourceSummary: Prisma.JsonValue };
function jsonMap(value: Prisma.JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function learnerAccessEntries(row: LearnerEntryRow, state: string, ports: number[]) {
  if (row.status !== 'running' || state !== 'running') return [];
  const address = jsonMap(row.accessEntry);
  const hostKey = jsonMap(row.singleInstanceConfig).hostKey;
  const hostIds = jsonMap(jsonMap(row.resourceSummary).hostIds);
  if (typeof hostKey !== 'string' || address.hostRole !== hostKey || typeof hostIds[hostKey] !== 'string' || !hostIds[hostKey]) return [];
  const ip = address.publicIp;
  return typeof ip === 'string' && isIP(ip) ? [{ ip, ports }] : [];
}

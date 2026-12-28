import { readLearnerParticipation } from '../assessment/learner-participation';
import { hasTeachingCreator, rebuildOrigin } from './teaching-instance-origin';
import { isIP } from 'node:net';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';

function fields(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// Only this download reads runtimeCredentials. Directory queries also serve read-only staff.
export async function readTaskCredentialRows(tx: Prisma.TransactionClient, scope: Prisma.RangeInstanceWhereInput,
  classId: string, taskPaperVersionId: string) {
  const byInstance = new Map<string, { learnerId: string; updatedAt: number; rows: string[][] }>();
  const currentInstances = (now: Date): Prisma.RangeInstanceWhereInput => ({ AND: [scope, {
    status: 'running', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    ownerUser: { lifecycleType: 'class_managed', status: 'active', accountDeletedAt: null, accessBlockReasons: { isEmpty: true },
      classEnrollments: { some: { classId, removedAt: null, legacyReviewRequired: false } } },
    teachingAttempt: { state: 'in_progress', environmentCloseRequestedAt: null, startedAt: { lte: now }, deadline: { gt: now }, participant: { revokedAt: null } },
    teachingPaperItem: { questionVersion: { type: 'practical' } },
  }] });
  let afterId: string | undefined;
  for (;;) {
    const now = new Date();
    const instances = await tx.rangeInstance.findMany({
      where: { ...currentInstances(now), id: { gt: afterId } },
      orderBy: { id: 'asc' }, take: 250,
      select: { id: true, updatedAt: true, name: true, instanceMode: true, creatorUserId: true, rebuildOrigin, teachingAttemptId: true, teachingPaperItemId: true, ownerUserId: true, cloudWorkspaceId: true,
        ownerUser: { select: { cloudWorkspaceId: true } }, resourceSummary: true, accessEntry: true, powerControl: true,
        singleInstanceConfig: true, runtimeCredentials: true, teachingPaperItem: { select: { paperVersionId: true } },
        teachingAttempt: { select: { number: true, userId: true, paperSnapshot: { select: { paperVersionId: true } },
          participant: { select: { username: true } } } } },
    });
    for (const instance of instances) {
      const attempt = instance.teachingAttempt;
      if (!attempt || instance.ownerUserId !== attempt.userId || !hasTeachingCreator(instance)
        || instance.ownerUser?.cloudWorkspaceId !== instance.cloudWorkspaceId
        || instance.teachingPaperItem?.paperVersionId !== (attempt.paperSnapshot?.paperVersionId ?? taskPaperVersionId)) continue;
      const resources = fields(instance.resourceSummary);
      if (resources.mode !== 'opentofu' && resources.mode !== 'ecs-native') continue;
      const credentials = fields(instance.runtimeCredentials);
      const entry = fields(instance.accessEntry);
      const observed = fields(fields(instance.powerControl).hosts);
      const singleHost = fields(instance.singleInstanceConfig).hostKey;
      const rows: string[][] = [];
      for (const [key, hostId] of Object.entries(fields(resources.hostIds))) {
        if (typeof hostId !== 'string' || !hostId || instance.instanceMode === 'single' && key !== singleHost) continue;
        const { username, password } = fields(credentials[key]);
        if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) continue;
        const fact = fields(observed[key]);
        const addresses = [...(entry.hostRole === key ? [entry.publicIp, entry.privateIp] : []),
          ...(fact.instanceId === hostId ? [fact.publicIp, fact.privateIp] : [])];
        const address = addresses.find((value): value is string => typeof value === 'string' && Boolean(isIP(value)));
        rows.push([attempt.participant.username, instance.name, String(attempt.number), key, address ?? '', username, password]);
      }
      if (rows.length) byInstance.set(instance.id, { learnerId: attempt.userId, updatedAt: instance.updatedAt.getTime(), rows });
    }
    if (instances.length < 250) break;
    afterId = instances[instances.length - 1].id;
  }
  if (!byInstance.size) return [];
  // Recheck each participating identity and live instance before handing credentials to the teacher.
  const now = new Date();
  const userIds = [...new Set(Array.from(byInstance.values(), item => item.learnerId))];
  const [learners, current] = await Promise.all([
    readLearnerParticipation(tx, userIds, now),
    tx.rangeInstance.findMany({ where: currentInstances(now), orderBy: { id: 'asc' }, select: { id: true, updatedAt: true } }),
  ]);
  return current.flatMap(instance => {
    const item = byInstance.get(instance.id);
    const learner = item && learners.get(item.learnerId);
    const enrollment = learner?.enrollmentForClass(classId);
    return item && item.updatedAt === instance.updatedAt.getTime() && learner && !learner.issue && enrollment?.class.expiresAt && enrollment.class.expiresAt > now ? item.rows : [];
  });
}

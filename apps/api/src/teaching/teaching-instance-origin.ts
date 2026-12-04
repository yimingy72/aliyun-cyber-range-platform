import { Prisma } from '@aliyun-cyber-range/database/generated/client';

export const rebuildOrigin = { select: { actorId: true, learnerId: true, cloudWorkspaceId: true, attemptId: true, paperItemId: true } } as const;

type Origin = { ownerUserId: string | null; creatorUserId: string | null; cloudWorkspaceId: string;
  teachingAttemptId?: string | null; teachingPaperItemId?: string | null;
  rebuildOrigin?: Prisma.TeachingEnvironmentRebuildGetPayload<typeof rebuildOrigin> | null };

export function hasTeachingCreator(row: Origin) {
  if (!row.ownerUserId) return false;
  if (row.creatorUserId === row.ownerUserId) return true;
  const rebuild = row.rebuildOrigin;
  return Boolean(rebuild && rebuild.actorId === row.creatorUserId && rebuild.learnerId === row.ownerUserId
    && rebuild.cloudWorkspaceId === row.cloudWorkspaceId && rebuild.attemptId === row.teachingAttemptId && rebuild.paperItemId === row.teachingPaperItemId);
}

// i is the RangeInstance in both the billing and quota queries.
export const teachingCreatorSql = Prisma.sql`(i."creatorUserId" = i."ownerUserId" OR EXISTS (
  SELECT 1 FROM "TeachingEnvironmentRebuild" r WHERE r."newInstanceId" = i.id AND r."actorId" = i."creatorUserId"
  AND r."learnerId" = i."ownerUserId" AND r."cloudWorkspaceId" = i."cloudWorkspaceId"
  AND r."attemptId" = i."teachingAttemptId" AND r."paperItemId" = i."teachingPaperItemId"))`;

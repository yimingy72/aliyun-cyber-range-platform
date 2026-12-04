import { ConflictException } from '@nestjs/common';
import type { Prisma, ProvisionJobStatus, RangeInstanceStatus } from '@aliyun-cyber-range/database/generated/client';

export type LearnerReleaseStatus = 'pending_destroy' | 'destroying' | 'destroyed' | 'needs_review';
export function learnerReleaseStatus(instance: RangeInstanceStatus, job: ProvisionJobStatus): LearnerReleaseStatus {
  if (instance === 'destroyed' && job === 'succeeded') return 'destroyed';
  if (['pending_destroy', 'destroying'].includes(instance) && (job === 'pending' || job === 'running'))
    return job === 'running' || instance === 'destroying' ? 'destroying' : 'pending_destroy';
  return 'needs_review';
}

// Call after locking the current job and instance in that order. The caller checks the authority to release.
export async function enqueueTeachingInstanceDestroy(tx: Prisma.TransactionClient, row: {
  id: string; cloudWorkspaceId: string; singleInstanceBatchId: string | null;
}, actorId: string) {
  if (await tx.provisionJob.count({ where: { rangeInstanceId: row.id, status: { in: ['pending', 'running'] } } }))
    throw new ConflictException('实例仍有作业执行中。');
  if (row.singleInstanceBatchId && await tx.rangeInstance.count({ where: { singleInstanceBatchId: row.singleInstanceBatchId,
    OR: [{ status: { in: ['pending_create', 'creating'] } }, { jobs: { some: { jobType: { in: ['create', 'retry'] }, status: { in: ['pending', 'running'] } } } }],
  } })) throw new ConflictException('同批实例仍在创建。');
  return createTeachingDestroyJob(tx, row, actorId);
}

// Both intake paths use the same job and instance transition after their own eligibility checks and locks.
export async function createTeachingDestroyJob(tx: Prisma.TransactionClient, row: { id: string; cloudWorkspaceId: string }, actorId: string, retryCount = 0) {
  const job = await tx.provisionJob.create({ data: { cloudWorkspaceId: row.cloudWorkspaceId, rangeInstanceId: row.id,
    jobType: 'destroy', triggeredBy: actorId, retryCount } });
  await tx.rangeInstance.update({ where: { id: row.id }, data: { status: 'pending_destroy', lastJobId: job.id } });
  return job;
}

// A later, verified retry can complete a destroy that the original caller still tracks by its first job ID.
export async function verifiedTeachingRelease(tx: Prisma.TransactionClient, row: { id: string; cloudWorkspaceId: string; status: string }, originalJobId: string) {
  if (row.status !== 'destroyed') return null;
  const [evidence] = await tx.$queryRaw<{ id: string }[]>`SELECT j.id FROM "RangeInstance" i
    JOIN "ProvisionJob" j ON j.id = i."lastJobId" AND j."rangeInstanceId" = i.id AND j."cloudWorkspaceId" = i."cloudWorkspaceId"
    JOIN "ProvisionJob" original ON original.id = ${originalJobId} AND original."rangeInstanceId" = i.id AND original."cloudWorkspaceId" = i."cloudWorkspaceId"
    WHERE i.id = ${row.id} AND i."cloudWorkspaceId" = ${row.cloudWorkspaceId} AND i.status = 'destroyed' AND j.status = 'succeeded'
      AND original."jobType" = 'destroy' AND (j.id = original.id OR original.status = 'failed' AND original."finishedAt" <= j."createdAt"
        AND (j."jobType" = 'destroy' OR j."jobType" = 'retry' AND coalesce(j."topologySnapshot"->>'operation','destroy') = 'destroy')
        AND (i."instanceMode" = 'single' AND j."jobType" = 'destroy' AND i."singleInstanceConfig"->>'executionBackend' = 'opentofu'
          OR EXISTS (SELECT 1 FROM "ProvisionJobStepLog" s WHERE s."jobId" = j.id AND s."cloudWorkspaceId" = i."cloudWorkspaceId"
          AND s."stepName" = 'verify_destroy' AND s.status = 'succeeded')))`;
  return evidence?.id ?? null;
}

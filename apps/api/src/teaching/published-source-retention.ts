import { ConflictException } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

// Current task papers, eligible earlier rounds and unreleased environments retain their grants.
export async function assertTeachingSourceCanBeRemoved(tx: Prisma.TransactionClient, workspaceId: string, match: Prisma.Sql) {
  const [record] = await tx.$queryRaw<{ inUse: boolean }[]>(Prisma.sql`
    WITH tasks AS (
      SELECT t.id, t.questions, t."closesAt", c."deletedAt"
      FROM "TheoryAssessmentTask" t JOIN "TeachingClass" c ON c.id=t."classId"
      WHERE t."publishedAt" IS NOT NULL AND c."cloudWorkspaceId"=${workspaceId}
    ), papers AS (
      SELECT t.id, t.questions, t."closesAt", t."deletedAt", NULL::integer AS revision FROM tasks t
      UNION ALL
      SELECT t.id, s.questions, t."closesAt", t."deletedAt", s.revision
      FROM tasks t JOIN "TheoryAssessmentPaperSnapshot" s ON s."taskId"=t.id
    )
    SELECT EXISTS (
      SELECT 1 FROM papers p
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.questions)='array' THEN p.questions ELSE '[]'::jsonb END) q(item)
      WHERE (${match}) AND (
        (p."deletedAt" IS NULL AND p."closesAt">clock_timestamp() AND (p.revision IS NULL OR EXISTS (
          SELECT 1 FROM "TheoryAssessmentAttempt" a WHERE a."taskId"=p.id AND a."paperRevision"=p.revision
            AND a.state='in_progress' AND a.deadline>clock_timestamp()
        ))) OR EXISTS (
          SELECT 1 FROM "TheoryAssessmentAttempt" a JOIN "RangeInstance" i ON i."teachingAttemptId"=a.id
          LEFT JOIN "ProvisionJob" j ON j.id=i."lastJobId" AND j."rangeInstanceId"=i.id AND j."cloudWorkspaceId"=i."cloudWorkspaceId"
          WHERE a."taskId"=p.id AND a."paperRevision" IS NOT DISTINCT FROM p.revision
            AND i."cloudWorkspaceId"=${workspaceId} AND i."teachingPaperItemId"=q.item->>'id'
            AND (NOT COALESCE(i.status='destroyed' AND (j."jobType"='destroy' AND j.status='succeeded'
              OR j."jobType"='create' AND j.status='cancelled' AND NULLIF(i."accessEntry",'null'::jsonb) IS NULL
                AND NULLIF(i."resourceSummary",'null'::jsonb) IS NULL), false)
              OR EXISTS (
                SELECT 1 FROM "ProvisionJob" pending WHERE pending."rangeInstanceId"=i.id
                  AND pending."cloudWorkspaceId"=i."cloudWorkspaceId" AND pending.status IN ('pending', 'running')
              ))
        )
      )
    ) AS "inUse"`);
  if (record.inUse) throw new ConflictException('已发布的教学任务或尚未回收的教学环境仍需使用该资源，暂不能删除。');
}

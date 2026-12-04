import type { Prisma } from '@aliyun-cyber-range/database/generated/client';

export const assessmentPaperSelect = { paperVersionId: true, questions: true } as const;

export async function storeAttemptPaper(tx: Prisma.TransactionClient, taskId: string) {
  await tx.$executeRaw`
    INSERT INTO "TheoryAssessmentPaperSnapshot" ("taskId", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion")
    SELECT "id", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion"
    FROM "TheoryAssessmentTask" WHERE "id" = ${taskId}
    ON CONFLICT ("taskId", "revision") DO NOTHING`;
}

export async function pinLegacyAttemptPapers(tx: Prisma.TransactionClient, taskId: string, revision: number) {
  const where = { taskId, paperRevision: null };
  if (!await tx.theoryAssessmentAttempt.findFirst({ where, select: { id: true } })) return;
  await storeAttemptPaper(tx, taskId);
  await tx.theoryAssessmentAttempt.updateMany({ where, data: { paperRevision: revision } });
}

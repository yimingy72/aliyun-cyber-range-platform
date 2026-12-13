import { Prisma } from '@aliyun-cyber-range/database/generated/client';

export const assessmentPaperSelect = { paperVersionId: true, questions: true } as const;

export async function storeAttemptPaper(tx: Prisma.TransactionClient, taskId: string, revision?: number) {
  if (revision !== undefined) {
    const existing = await tx.theoryAssessmentPaperSnapshot.findUnique({
      where: { taskId_revision: { taskId, revision } },
      select: { taskId: true },
    });
    if (existing) return;
  }
  await tx.$executeRaw`
    INSERT INTO "TheoryAssessmentPaperSnapshot" ("taskId", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion")
    SELECT "id", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion"
    FROM "TheoryAssessmentTask" WHERE "id" = ${taskId}
    ON CONFLICT ("taskId", "revision") DO NOTHING`;
}

export async function storeAttemptPapers(tx: Prisma.TransactionClient, taskIds: string[]) {
  const uniqueIds = [...new Set(taskIds)];
  if (!uniqueIds.length) return;
  await tx.$executeRaw`
    INSERT INTO "TheoryAssessmentPaperSnapshot" ("taskId", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion")
    SELECT "id", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion"
    FROM "TheoryAssessmentTask" WHERE "id" IN (${Prisma.join(uniqueIds)})
    ON CONFLICT ("taskId", "revision") DO NOTHING`;
}

export async function pinLegacyAttemptPapers(tx: Prisma.TransactionClient, taskId: string, revision: number) {
  const where = { taskId, paperRevision: null };
  if (!await tx.theoryAssessmentAttempt.findFirst({ where, select: { id: true } })) return;
  await storeAttemptPaper(tx, taskId, revision);
  await tx.theoryAssessmentAttempt.updateMany({ where, data: { paperRevision: revision } });
}

export async function pinLegacyAttemptPapersBatch(tx: Prisma.TransactionClient, tasks: ReadonlyArray<{ id: string; revision: number }>) {
  if (!tasks.length) return;
  const revisionByTask = new Map(tasks.map(task => [task.id, task.revision]));
  const legacyTasks = await tx.theoryAssessmentAttempt.findMany({
    where: { taskId: { in: [...revisionByTask.keys()] }, paperRevision: null },
    distinct: ['taskId'],
    select: { taskId: true },
  });
  if (!legacyTasks.length) return;
  const legacyIds = legacyTasks.map(row => row.taskId);
  await storeAttemptPapers(tx, legacyIds);
  const values = legacyIds.map(taskId => Prisma.sql`(${taskId}, ${revisionByTask.get(taskId)!}::integer)`);
  await tx.$executeRaw`
    UPDATE "TheoryAssessmentAttempt" AS a
    SET "paperRevision" = v.revision
    FROM (VALUES ${Prisma.join(values)}) AS v("taskId", revision)
    WHERE a."taskId" = v."taskId" AND a."paperRevision" IS NULL`;
}

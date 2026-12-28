import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { readLearnerParticipation } from '../assessment/learner-participation';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { assessmentPaperSelect } from '../assessment/assessment-paper-snapshot';
import { frozenTeachingTemplate } from './teaching-template-source';

export type LearnerInstanceTarget = { attemptId: string; paperItemId: string };

export async function resolveLearnerInstanceTarget(tx: Prisma.TransactionClient, userId: string, workspace: string | undefined, target: LearnerInstanceTarget) {
  const nowDate = new Date();
  const learner = (await readLearnerParticipation(tx, [userId], nowDate)).get(userId);
  const activeEnrollments = learner?.enrollments ?? [];
  const fallbackEnrollment = activeEnrollments.find(e => e.class.expiresAt && e.class.expiresAt > nowDate) ?? learner?.current;
  const workspaceId = fallbackEnrollment?.class.cloudWorkspaceId;
  if (!learner || learner.issue || !fallbackEnrollment || !workspaceId || workspace !== undefined && workspace !== workspaceId)
    throw new ForbiddenException('当前账号或班级无有效学习资格。');
  const practiceClassIds = activeEnrollments
    .filter(e => Boolean(e.username) && e.class.cloudWorkspaceId === workspaceId)
    .map(e => e.classId);
  const attempt = await tx.theoryAssessmentAttempt.findFirst({ where: { id: target.attemptId, userId, state: 'in_progress', environmentCloseRequestedAt: null, participant: {
    revokedAt: null, task: { publishedAt: { not: null }, class: { cloudWorkspaceId: workspaceId, deletedAt: null },
      OR: [{ kind: 'assessment' }, ...(practiceClassIds.length ? [{ kind: 'practice' as const, classId: { in: practiceClassIds } }] : [])] },
  } }, select: { taskId: true, startedAt: true, deadline: true, paperSnapshot: { select: assessmentPaperSelect }, participant: { select: { task: { select: {
    kind: true, opensAt: true, closesAt: true, ...assessmentPaperSelect, environmentLimit: true, classId: true,
    class: { select: { expiresAt: true } },
  } } } } } });
  const task = attempt?.participant.task;
  const paper = attempt?.paperSnapshot ?? task;
  const question = Array.isArray(paper?.questions) ? paper.questions.find(q => q && typeof q === 'object' && !Array.isArray(q)
    && q.id === target.paperItemId && q.type === 'practical') : null;
  const now = Date.now();
  const matchedEnrollment = task ? learner.enrollmentForClass(task.classId) : undefined;
  const effectiveEnrollment = task?.kind === 'practice' ? matchedEnrollment : (matchedEnrollment ?? fallbackEnrollment);
  const classExpiry = effectiveEnrollment?.class.expiresAt;
  const deadline = Math.min(attempt?.deadline.valueOf() ?? 0, task?.closesAt.valueOf() ?? 0,
    classExpiry?.valueOf() ?? 0, task?.class.expiresAt?.valueOf() ?? Infinity);
  if (!attempt || !task || !paper || !effectiveEnrollment || !classExpiry || attempt.startedAt.valueOf() > now || task.opensAt.valueOf() > now
    || now >= deadline
    || !question)
    throw new NotFoundException('未找到可操作的实操题环境。');
  return { userId, workspaceId, target, taskId: attempt.taskId, paperVersionId: paper.paperVersionId,
    classId: task.classId, environmentLimit: task.environmentLimit, question: question as Prisma.JsonObject,
    deadline: new Date(deadline) };
}

export type LearnerEnvironmentTarget = Awaited<ReturnType<typeof resolveLearnerInstanceTarget>>;

export function learnerSingleInstanceWhere(eligibility: LearnerEnvironmentTarget, includeDestroyed: boolean) {
  const { userId, workspaceId, target, paperVersionId } = eligibility;
  return { instanceMode: 'single', status: includeDestroyed ? { not: 'draft' } : { notIn: ['destroyed', 'create_failed'] },
    OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    cloudWorkspaceId: workspaceId, ownerUserId: userId, AND: [{ OR: [{ creatorUserId: userId },
      { rebuildOrigin: { learnerId: userId, cloudWorkspaceId: workspaceId, attemptId: target.attemptId, paperItemId: target.paperItemId } }] }],
    teachingAttemptId: target.attemptId, teachingPaperItemId: target.paperItemId,
    teachingPaperItem: { paperVersionId, questionVersion: { type: 'practical' } },
  } satisfies Prisma.RangeInstanceWhereInput;
}

export function learnerRangeInstanceWhere(eligibility: LearnerEnvironmentTarget, includeDestroyed: boolean) {
  const source = frozenTeachingTemplate(eligibility.question.templateSource);
  if (!source) return null;
  return { ...learnerSingleInstanceWhere(eligibility, includeDestroyed), instanceMode: 'range',
    templateId: source.templateId, sourceTemplateVersionId: source.versionId } satisfies Prisma.RangeInstanceWhereInput;
}

export async function lockLearnerAttemptScope(tx: Prisma.TransactionClient, attemptId: string) {
  await tx.$executeRaw`LOCK TABLE "UserRoleAssignment", "PlatformRole", "PlatformRolePermission", "PlatformUser", "WorkspaceMembership", "CloudWorkspace", "CloudAccountContext", "ClassTeacher", "TeachingClass", "ClassEnrollment", "IdentityProvisioning" IN SHARE MODE`;
  await tx.$queryRaw`SELECT t.id FROM "TheoryAssessmentTask" t JOIN "TheoryAssessmentAttempt" a ON a."taskId" = t.id
    WHERE a.id = ${attemptId} FOR SHARE OF t`;
  await tx.$queryRaw`SELECT p."userId" FROM "TheoryAssessmentParticipant" p JOIN "TheoryAssessmentAttempt" a
    ON a."taskId" = p."taskId" AND a."userId" = p."userId" WHERE a.id = ${attemptId} FOR SHARE OF p`;
  await tx.$queryRaw`SELECT id FROM "TheoryAssessmentAttempt" WHERE id = ${attemptId} FOR UPDATE`;
}

export async function learnerInstanceWhere(tx: Prisma.TransactionClient, userId: string, workspace: string | undefined, target: LearnerInstanceTarget, includeDestroyed = false) {
  return learnerSingleInstanceWhere(await resolveLearnerInstanceTarget(tx, userId, workspace, target), includeDestroyed);
}

import { availablePublishedTemplateQuestions } from '../teaching/teaching-template-source';
import { availableTeachingImageQuestions } from '../teaching/teaching-image-source';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { Prisma, type TheoryAssessmentTask, type TheoryTaskKind } from '@aliyun-cyber-range/database/generated/client';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import { hasPermission, hasTeachingPermission } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { effectivePermissions, type PermissionKey, platformRbacMode } from '../authorization/permission-catalog';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { PrismaService } from '../database/prisma.service';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { isClassBlock } from '../teaching/class-lifecycle-policy';
import { calendarTimeZone } from '../teaching/teaching-calendar-time-zone';
import { TeachingClassService } from '../teaching/teaching-class.service';
import { attachmentSelect } from '../teaching/practical-attachment';
import { objectSelect, readAttachmentObject } from '../teaching/practical-attachment-store';
import { isPracticalAnswer, maxPaperQuestions } from '../teaching/theory-content-input';
import { assessmentPaperSnapshot, TeachingTheoryContentService } from '../teaching/teaching-theory-content.service';
import { storeAttemptPaper } from './assessment-paper-snapshot';
import { learnerExplanations, practiceFeedbackSettings, usesSubmissionFeedback, visibleScoreTasks } from './practice-feedback';
import { frozenQuestions, judgeSubmittedAnswers, publicQuestions, questionView, scoreAttempt, selectedOptions, subquestionAnswerId, supportsScoringVersion } from './theory-assessment-paper';
import { theoryStemPreview } from '../teaching/theory-content-input';

type Tx = Prisma.TransactionClient;
type Request = AuthenticatedPlatformRequest;
type Query = { page?: string; pageSize?: string; search?: string; classId?: string; kind?: string };
type TaskListQuery = Query & { scheduleDate?: string; scheduleDays?: string; timeZone?: string; category?: string };
type LearnerTaskQuery = TaskListQuery & { phase?: string };
type RecordQuery = Query & { taskId?: string };
type TaskInput = { kind?: unknown; operationId?: unknown; expectedRevision?: unknown; classId?: unknown; paperVersionId?: unknown; title?: unknown; description?: unknown;
  opensAt?: unknown; closesAt?: unknown; durationMinutes?: unknown; maxAttempts?: unknown; environmentLimit?: unknown; aggregation?: unknown;
  practiceFeedbackTiming?: unknown; showPracticeExplanations?: unknown };

const attemptInclude = { answers: true, result: true, paperSnapshot: true,
  participant: { include: { task: true } } } satisfies Prisma.TheoryAssessmentAttemptInclude;
type Attempt = Prisma.TheoryAssessmentAttemptGetPayload<{ include: typeof attemptInclude }>;
const ownRound = { id: true, number: true, state: true, deadline: true, result: { select: { status: true, score: true } } } as const;
const roundSummary = {
  attempts: { where: { state: 'in_progress' }, take: 1, select: ownRound },
  _count: { select: { attempts: true } },
} as const satisfies Prisma.TheoryAssessmentParticipantInclude;
const participantInclude = { task: true, ...roundSummary } as const;
const learnerTaskInclude = (userId: string) => ({
  class: { select: { deletedAt: true } }, participants: { where: { userId }, include: roundSummary },
}) satisfies Prisma.TheoryAssessmentTaskInclude;
type LearnerTaskRow = Prisma.TheoryAssessmentTaskGetPayload<{ include: ReturnType<typeof learnerTaskInclude> }>;
type OwnRound = Prisma.TheoryAssessmentAttemptGetPayload<{ select: typeof ownRound }>;
type ScheduleEntry = { id: string; kind: TheoryTaskKind; title: string; className: string; opensAt: Date; closesAt: Date };
type RoundAvailability = { scored: boolean; needsReview: boolean; firstScoredAt: Date | null };
type AggregateRound = {
  taskId: string; userId: string; id: string; state: OwnRound['state']; deadline: Date;
  resultStatus: string | null; score: Prisma.Decimal | null; totalPoints: Prisma.Decimal;
};
const rosterPermissions = ['teaching.task.read', 'teaching.task.manage'] as const;

function taskKind(value: unknown): TheoryTaskKind | undefined {
  if (value === undefined || value === 'assessment' || value === 'practice') return value;
  throw new BadRequestException('任务类型无效。');
}

function identifier(value: unknown, message = '对象编号无效。') {
  if (typeof value !== 'string' || !/^[^\s\x00-\x1f\x7f]{1,192}$/.test(value)) throw new BadRequestException(message);
  return value;
}

function stringValue(value: unknown, length: number, message: string, optional = false) {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || value.trim().length > length || !optional && !value.trim()) throw new BadRequestException(message);
  return value.trim();
}

function boundedInteger(value: unknown, max: number, message: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw new BadRequestException(message);
  return value;
}

function dateTime(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw new BadRequestException('请提供带时区的有效日期。');
  return new Date(value);
}

function draftValues(body: TaskInput) {
  const paperVersionId = identifier(body.paperVersionId);
  const kind = taskKind(body.kind) ?? 'assessment';
  const title = stringValue(body.title, 120, '任务名称须为 1 至 120 字。');
  const description = stringValue(body.description, 4000, '任务说明不能超过 4000 字。', true);
  const opensAt = dateTime(body.opensAt), closesAt = dateTime(body.closesAt);
  const durationMinutes = kind === 'practice' || body.durationMinutes == null ? null
    : boundedInteger(body.durationMinutes, 10080, '个人时长无效。');
  const maxAttempts = kind === 'practice' ? null
    : body.maxAttempts === undefined ? 1 : boundedInteger(body.maxAttempts, 50, '考核次数无效。');
  const environmentLimit = body.environmentLimit === undefined ? 3 :
    boundedInteger(body.environmentLimit, maxPaperQuestions, `同时开启的实操题数须为 1 至 ${maxPaperQuestions} 的整数。`);
  const aggregation = body.aggregation ?? 'highest';
  if (opensAt >= closesAt || aggregation !== 'highest' && aggregation !== 'latest') throw new BadRequestException('考核时段或成绩规则无效。');
  const feedback = practiceFeedbackSettings(kind, body.practiceFeedbackTiming, body.showPracticeExplanations);
  return { kind, paperVersionId, title, description, opensAt, closesAt, durationMinutes, maxAttempts, aggregation, environmentLimit, ...feedback };
}

function verifyDraftWindow(values: { opensAt: Date; closesAt: Date }, classExpiry: string | null | undefined, now: Date) {
  const expiresAt = classExpiry ? new Date(classExpiry) : null;
  if (values.closesAt <= now || !expiresAt || expiresAt <= now || expiresAt <= values.opensAt) {
    throw new ConflictException('考核窗口须在班级有效期内开始，并留有可作答时间。');
  }
}

function pagination(query: Query) {
  const parse = (value: string | undefined, fallback: number, max: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new BadRequestException('分页参数无效。');
    return boundedInteger(Number(value), max, '分页参数无效。');
  };
  const page = parse(query.page, 1, 1000000), pageSize = parse(query.pageSize, 20, 100);
  return { page, pageSize, take: pageSize, skip: (page - 1) * pageSize };
}

function scheduleTimeZone(zone: unknown) {
  const timeZone = calendarTimeZone(zone);
  return /^[+-]/u.test(timeZone) ? Prisma.sql`${timeZone}::interval` : Prisma.sql`${timeZone}`;
}

function scheduleWindow({ scheduleDate, scheduleDays, timeZone }: TaskListQuery) {
  if (scheduleDate === undefined && scheduleDays === undefined && timeZone === undefined) return null;
  if (typeof scheduleDate !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(scheduleDate)
    || (scheduleDays !== '1' && scheduleDays !== '7') || timeZone === undefined) {
    throw new BadRequestException('日程日期范围无效。');
  }
  const start = new Date(`${scheduleDate}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== scheduleDate) {
    throw new BadRequestException('日程日期范围无效。');
  }
  return { date: scheduleDate, days: Number(scheduleDays), timeZone: scheduleTimeZone(timeZone) };
}

async function scheduleBounds(tx: Tx, window: ReturnType<typeof scheduleWindow>) {
  if (!window) return null;
  const [bounds] = await tx.$queryRaw<{ first: Date; last: Date }[]>`
    SELECT (${window.date}::date::timestamp AT TIME ZONE ${window.timeZone}) AS first,
      ((${window.date}::date + ${window.days}::integer)::timestamp AT TIME ZONE ${window.timeZone}) AS last`;
  return bounds;
}

function taskPhase(task: TheoryAssessmentTask, now: Date) {
  if (!task.publishedAt) return 'draft';
  if (task.closesAt <= now) return 'ended';
  return task.opensAt > now ? 'scheduled' : 'open';
}

function resultsAvailableAt(task: TheoryAssessmentTask, now: Date) {
  return task.publishedAt && task.closesAt <= now ? task.resultsPublishedAt ?? task.closesAt : null;
}

function roundResultsAvailableAt(attempt: Attempt, now: Date) {
  const { task, revokedAt } = attempt.participant;
  if (!task.publishedAt || revokedAt || attempt.state === 'abandoned') return null;
  if (usesSubmissionFeedback(task)) return attempt.endedAt && attempt.endedAt <= now ? attempt.endedAt : null;
  return resultsAvailableAt(task, now);
}

type RoundResult = Pick<OwnRound, 'state' | 'result'>;

function scoredRound(attempt: RoundResult) {
  return (attempt.state === 'submitted' || attempt.state === 'auto_submitted') && attempt.result?.status === 'scored'
    ? attempt.result.score : null;
}

function roundNeedsReview(attempt: RoundResult) {
  return attempt.state === 'interrupted' || attempt.result !== null && scoredRound(attempt) == null;
}

function taskView(task: TheoryAssessmentTask, now: Date, participantCount: number, eligibleParticipantCount: number | null = null) {
  return {
    id: task.id, kind: task.kind, classId: task.classId, className: task.className, paperVersionId: task.paperVersionId, paperTitle: task.paperTitle,
    title: task.title, description: task.description, status: task.publishedAt ? 'published' : 'draft', phase: taskPhase(task, now),
    opensAt: task.opensAt, closesAt: task.closesAt, durationMinutes: task.durationMinutes, maxAttempts: task.maxAttempts, environmentLimit: task.environmentLimit,
    practiceFeedbackTiming: task.practiceFeedbackTiming, showPracticeExplanations: task.showPracticeExplanations,
    aggregation: task.aggregation, revision: task.revision, ...taskQuestionCounts(task.questions),
    totalPoints: Number(task.totalPoints), participantCount, eligibleParticipantCount, publishedAt: task.publishedAt,
    resultsPublishedAt: resultsAvailableAt(task, now), serverNow: now,
  };
}

function taskQuestionCounts(value: Prisma.JsonValue) {
  const questions = Array.isArray(value) ? value : [];
  const practicalQuestionCount = questions.filter(question => question && typeof question === 'object' && !Array.isArray(question) && question.type === 'practical').length;
  const hasEnvironmentQuestions = questions.some(question => question && typeof question === 'object' && !Array.isArray(question) && question.type === 'practical' && !!(question.imageSource || question.templateSource));
  return { questionCount: questions.length, practicalQuestionCount, hasEnvironmentQuestions, theoryQuestionCount: questions.length - practicalQuestionCount,
    category: !practicalQuestionCount ? 'theory' : practicalQuestionCount === questions.length ? 'practical' : 'mixed' };
}

function learnerTaskView(task: LearnerTaskRow, now: Date, classDeadline: Date, results?: RoundAvailability) {
  const seat = task.participants[0];
  const usedAttempts = seat?._count.attempts ?? 0;
  const active = seat?.attempts.find(attempt => attempt.deadline > now);
  const revokedAt = seat?.revokedAt;
  const phase = taskPhase(task, now);
  const unavailableReason = revokedAt ? 'eligibility_revoked' : task.class.deletedAt ? 'class_unavailable' : active ? null : phase !== 'open' ? phase
    : classDeadline <= now ? 'class_expired' : task.maxAttempts !== null && usedAttempts >= task.maxAttempts ? 'attempt_limit' : null;
  const immediate = usesSubmissionFeedback(task);
  const availableAt = immediate ? results?.firstScoredAt ?? null : resultsAvailableAt(task, now);
  const resultStatus = !usedAttempts ? 'not_started' : revokedAt ? 'needs_review'
    : active && usedAttempts === 1 ? 'not_submitted' : !immediate && !availableAt ? 'waiting_end'
    : results?.scored ? 'available' : results?.needsReview ? 'needs_review' : immediate && active ? 'not_submitted' : 'grading';
  return {
    id: task.id, kind: task.kind, title: task.title, className: task.className, description: task.description, status: 'published', phase,
    opensAt: task.opensAt, closesAt: task.closesAt, durationMinutes: task.durationMinutes, maxAttempts: task.maxAttempts, environmentLimit: task.environmentLimit,
    aggregation: task.aggregation, ...taskQuestionCounts(task.questions), totalPoints: Number(task.totalPoints),
    publishedAt: task.publishedAt, resultsPublishedAt: availableAt, resultStatus, serverNow: now, usedAttempts,
    practiceFeedbackTiming: task.practiceFeedbackTiming, showPracticeExplanations: task.showPracticeExplanations,
    activeAttemptId: !unavailableReason ? active?.id ?? null : null, canStart: !active && !unavailableReason, unavailableReason,
    availableSeconds: !active && !unavailableReason
      ? Math.floor((Math.min(task.closesAt.getTime(), classDeadline.getTime(),
        task.durationMinutes === null ? Infinity : now.getTime() + task.durationMinutes * 60_000) - now.getTime()) / 1000)
      : null,
  };
}

function answersView(attempt: Attempt, judgments?: ReadonlyMap<string, boolean>) {
  return attempt.answers.map(({ questionId, selectedOptionIds, textAnswer, savedAt }) => {
    const correct = judgments?.get(questionId);
    return { questionId, selectedOptionIds, savedAt, ...(textAnswer === null ? {} : { textAnswer }),
      ...(correct === undefined ? {} : { correct }) };
  });
}

async function attemptView(tx: Tx, attempt: Attempt, now: Date) {
  const task = attempt.participant.task;
  const paper = attempt.paperSnapshot ?? task;
  const graded = scoredRound(attempt);
  const availableAt = roundResultsAvailableAt(attempt, now);
  const scoreStatus = attempt.state === 'abandoned' ? 'abandoned' : roundNeedsReview(attempt) ? 'needs_review'
    : graded != null ? availableAt ? 'published' : 'unpublished'
    : attempt.state !== 'in_progress' && availableAt ? 'grading' : 'not_graded';
  const showQuestions = attempt.state !== 'interrupted' && attempt.state !== 'abandoned' && attempt.result?.status !== 'failed';
  const questions = showQuestions ? frozenQuestions(paper.questions) : [];
  const available = new Set<string>();
  const takingTask = attempt.state === 'in_progress' && now < attempt.deadline && !!task.publishedAt && !attempt.participant.revokedAt;
  if (takingTask) {
    for (const id of await availableTeachingImageQuestions(tx, task.classId, questions)) available.add(id);
    for (const id of await availablePublishedTemplateQuestions(tx, task.classId, questions)) available.add(id);
  }
  const judgments = takingTask && task.kind === 'practice' && supportsScoringVersion(paper.scoringVersion)
    ? judgeSubmittedAnswers(questions, attempt.answers) : undefined;
  return {
    id: attempt.id, taskId: task.id, kind: task.kind, taskTitle: task.title, number: attempt.number, state: attempt.state, endReason: attempt.endReason,
    practiceFeedbackTiming: task.practiceFeedbackTiming, showPracticeExplanations: task.showPracticeExplanations,
    startedAt: attempt.startedAt, deadline: attempt.deadline, endedAt: attempt.endedAt, revision: attempt.revision, serverNow: now, environmentLimit: task.environmentLimit,
    questions: publicQuestions(questions, available),
    answers: attempt.state === 'abandoned' ? [] : answersView(attempt, judgments),
    scoreStatus, totalPoints: Number(paper.totalPoints),
    ...(scoreStatus === 'published' ? { score: Number(graded) } : {}),
  };
}

function teacherResultView(attempt: Attempt, now: Date) {
  const { task, username } = attempt.participant;
  const paper = attempt.paperSnapshot ?? task;
  return {
    attemptId: attempt.id, taskId: task.id, userId: attempt.userId, username, number: attempt.number, state: attempt.state,
    endReason: attempt.endReason, scoreStatus: attempt.state === 'abandoned' ? 'abandoned' : attempt.result?.status ?? 'not_graded',
    totalPoints: Number(paper.totalPoints),
    score: attempt.result?.score == null ? null : Number(attempt.result.score), startedAt: attempt.startedAt, endedAt: attempt.endedAt,
    publishedAt: scoredRound(attempt) != null ? roundResultsAvailableAt(attempt, now) : null,
  };
}

function resultItems(attempt: Attempt) {
  const items = attempt.result?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)
      || typeof item.questionId !== 'string' || typeof item.title !== 'string'
      || typeof item.score !== 'number' || typeof item.possiblePoints !== 'number') return [];
    return [{ questionId: item.questionId, title: item.title, score: item.score, possiblePoints: item.possiblePoints }];
  });
}

function publishedRecord(attempt: Attempt, now: Date, aggregate?: { id: string; score: number }, includeExplanations = false) {
  const { task } = attempt.participant;
  const paper = attempt.paperSnapshot ?? task;
  const explanations = learnerExplanations({ ...task, questions: paper.questions });
  const stems = new Map<string, string>();
  if (Array.isArray(paper.questions)) {
    for (const entry of paper.questions) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.type !== 'practical'
        && typeof entry.id === 'string' && typeof entry.stem === 'string') {
        stems.set(entry.id, theoryStemPreview(entry.stem));
      }
    }
  }
  const items = resultItems(attempt);
  return {
    attemptId: attempt.id, taskId: task.id, kind: task.kind, taskTitle: task.title, className: task.className, number: attempt.number, state: attempt.state,
    endReason: attempt.endReason, score: Number(attempt.result!.score), totalPoints: Number(paper.totalPoints), aggregation: task.aggregation,
    aggregateScore: aggregate?.score ?? null, aggregateAttemptId: aggregate?.id ?? null, endedAt: attempt.endedAt,
    publishedAt: roundResultsAvailableAt(attempt, now), hasExplanations: explanations.size > 0,
    items: items.map(item => {
      const stemPreview = stems.get(item.questionId);
      const learnerExplanation = includeExplanations ? explanations.get(item.questionId) : undefined;
      return { ...item, ...(stemPreview && { stemPreview }), ...(learnerExplanation && { learnerExplanation }) };
    }),
  };
}

function visibleLearnerRecords(userId: string, workspaceId: string | null, now: Date, kind?: TheoryTaskKind): Prisma.TheoryAssessmentAttemptWhereInput {
  return { userId, state: { in: ['submitted', 'auto_submitted'] }, result: { status: 'scored', score: { not: null } },
    participant: { revokedAt: null, task: { ...visibleScoreTasks(now), kind, class: { cloudWorkspaceId: workspaceId } } } };
}

@Injectable()
export class TheoryAssessmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: PlatformAccessService,
    private readonly classes: TeachingClassService,
    private readonly content: TeachingTheoryContentService,
  ) {}

  private transaction<T>(run: (tx: Tx) => Promise<T>, isolationLevel?: Prisma.TransactionIsolationLevel) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      if (platformRbacMode() !== 'enforce') throw new ForbiddenException('考核需要有效的平台授权。');
      await tx.$executeRaw`LOCK TABLE "UserRoleAssignment", "PlatformUser", "PlatformRole", "WorkspaceMembership", "CloudWorkspace", "ClassTeacher", "TeachingClass", "ClassEnrollment" IN SHARE MODE`;
      return run(tx);
    }, { timeout: 15000, isolationLevel }));
  }

  private workspace(request: Request) { return request.headers['x-cloud-workspace-id']; }

  private async verifyTeacher(tx: Tx, request: Request, classId: string, permission: PermissionKey, write = false) {
    const target = await this.classes.manageable(request.adminUser, classId, this.workspace(request), permission, tx, write);
    const { allows } = await this.access.teachingScope(request.adminUser, target.cloudWorkspaceId!, tx);
    if (!allows('module.teaching.access', classId)) {
      throw new NotFoundException('班级不存在。');
    }
    return { target, allows };
  }

  private async lockTask(tx: Tx, taskId: string) {
    await tx.$queryRaw`SELECT "id" FROM "TheoryAssessmentTask" WHERE "id" = ${taskId} FOR UPDATE`;
  }

  private async teacherTask(tx: Tx, request: Request, taskId: string, permission: PermissionKey, write = false) {
    if (write) await this.lockTask(tx, taskId);
    const task = await tx.theoryAssessmentTask.findUnique({ where: { id: taskId }, include: { _count: { select: { participants: true } } } });
    if (!task) throw new NotFoundException('未找到考核。');
    await this.verifyTeacher(tx, request, task.classId, permission, write);
    return task;
  }

  private async requireAnyTeacherPermission(tx: Tx, request: Request, classId: string, permissions: readonly PermissionKey[]) {
    for (const permission of permissions) {
      try {
        await this.verifyTeacher(tx, request, classId, permission);
        return;
      } catch (error) {
        if (!(error instanceof NotFoundException) && !(error instanceof ForbiddenException)) throw error;
      }
    }
    throw new NotFoundException('未找到考核。');
  }

  private async paper(tx: Tx, request: Request, workspaceId: string, classId: string, paperVersionId: string, requireReady = false) {
    const version = await this.content.getPublishablePaperVersion(request, paperVersionId, workspaceId, classId, tx, requireReady);
    return assessmentPaperSnapshot(version);
  }

  async createTask(request: Request, body: TaskInput) {
    const operationId = identifier(body.operationId, '请求编号无效。');
    const classId = identifier(body.classId);
    const values = draftValues(body);
    const { kind, practiceFeedbackTiming, showPracticeExplanations, environmentLimit, ...settings } = values;
    const data = { classId, ...settings };
    // Keep receipts from before task types and feedback settings readable on a retry.
    const hashInput = { ...data, ...(kind === 'practice' ? { kind } : {}),
      ...(practiceFeedbackTiming === 'after_submit' ? { practiceFeedbackTiming } : {}),
      ...(showPracticeExplanations ? { showPracticeExplanations } : {}),
      ...(environmentLimit === 3 ? {} : { environmentLimit }) };
    const requestHash = createHash('sha256').update(JSON.stringify(hashInput)).digest('hex');
    const { paperVersionId } = data;
    return this.transaction(async tx => {
      const actor = request.adminUser;
      const { target } = await this.verifyTeacher(tx, request, classId, 'teaching.task.manage', true);
      await tx.$queryRaw`SELECT true AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${actor.id + ':' + operationId}, 12011))`;
      const previous = await tx.theoryAssessmentTask.findUnique({
        where: { createdByUserId_operationId: { createdByUserId: actor.id, operationId } },
        include: { _count: { select: { participants: true } } },
      });
      const now = new Date();
      if (previous) {
        if (previous.requestHash !== requestHash) throw new ConflictException('请求编号已用于另一份考核草稿。');
        return taskView(previous, now, previous._count.participants);
      }
      verifyDraftWindow(data, target.expiresAt, now);
      const paper = await this.paper(tx, request, target.cloudWorkspaceId!, classId, paperVersionId);
      const task = await tx.theoryAssessmentTask.create({ data: {
        id: randomUUID(), createdByUserId: actor.id, operationId, requestHash, kind, className: target.name,
        ...data, practiceFeedbackTiming, showPracticeExplanations, environmentLimit, ...paper,
      } });
      await recordPlatformAudit(tx, request, 'theory_assessment_create', task.id, { classId, paperVersionId, kind }, 'theory_assessment');
      return taskView(task, now, 0);
    });
  }

  async updateTask(request: Request, taskId: string, body: TaskInput) {
    const expectedRevision = boundedInteger(body.expectedRevision, 2147483647, '任务版本无效。');
    return this.transaction(async tx => {
      const task = await this.teacherTask(tx, request, taskId, 'teaching.task.manage', true);
      if (task.revision !== expectedRevision) throw new ConflictException('任务已有更新，请刷新后再修改。');
      if (body.classId !== undefined && body.classId !== task.classId) throw new ConflictException('任务需使用原班级。');
      const kind = taskKind(body.kind) ?? task.kind;
      const sameKind = kind === task.kind;
      const values = draftValues({
        kind, paperVersionId: task.paperVersionId, title: task.title, description: task.description, opensAt: task.opensAt.toISOString(),
        closesAt: task.closesAt.toISOString(), durationMinutes: sameKind ? task.durationMinutes : undefined, maxAttempts: sameKind ? task.maxAttempts : undefined,
        practiceFeedbackTiming: sameKind ? task.practiceFeedbackTiming : undefined,
        showPracticeExplanations: sameKind ? task.showPracticeExplanations : undefined,
        aggregation: task.aggregation, environmentLimit: task.environmentLimit, ...body,
      });
      const { target } = await this.verifyTeacher(tx, request, task.classId, 'teaching.task.manage', true);
      const now = new Date();
      if (task.publishedAt) {
        if (task.closesAt <= now) throw new ConflictException('任务已结束。');
        if (!sameKind || values.paperVersionId !== task.paperVersionId) {
          throw new ConflictException('已发布任务沿用原任务类型和所绑定的试卷。');
        }
        if (task.opensAt <= now && values.opensAt > now) throw new ConflictException('进行中的任务须保留当前开放状态。');
      }
      verifyDraftWindow(values, target.expiresAt, now);
      const paper = task.publishedAt ? {} : await this.paper(tx, request, target.cloudWorkspaceId!, task.classId, values.paperVersionId);
      const updated = await tx.theoryAssessmentTask.update({ where: { id: task.id }, data: {
        ...values, ...paper, className: target.name, revision: { increment: 1 },
      } });
      if (task.publishedAt && (values.closesAt < task.closesAt || values.durationMinutes !== task.durationMinutes && values.durationMinutes !== null)) {
        await tx.$executeRaw`
          UPDATE "TheoryAssessmentAttempt"
          SET deadline = LEAST(deadline, ${values.closesAt}, "startedAt" + ${values.durationMinutes}::integer * interval '1 minute')
          WHERE "taskId" = ${task.id} AND state = 'in_progress'
            AND deadline > LEAST(${values.closesAt}, "startedAt" + ${values.durationMinutes}::integer * interval '1 minute')`;
      }
      await recordPlatformAudit(tx, request, task.publishedAt ? 'theory_assessment_update_published' : 'theory_assessment_update_draft', task.id, {
        fromRevision: task.revision, revision: updated.revision, paperVersionId: updated.paperVersionId,
      }, 'theory_assessment');
      return taskView(updated, now, task._count.participants);
    });
  }

  private async teacherClassScope(tx: Tx, request: Request, permission: PermissionKey, write = false) {
    const actor = request.adminUser;
    const { where, scope: { grants } } = await this.classes.authorizedClassScope(actor, this.workspace(request), [permission], write, tx);
    if (!hasPermission(grants, actor.id, 'module.teaching.access', { type: 'platform' })
      && !grants.some(grant => grant.scopeType !== 'platform' &&
        hasPermission(grants, actor.id, 'module.teaching.access', { type: grant.scopeType, id: grant.scopeId }))) {
      throw new ForbiddenException('当前账号无教学模块权限。');
    }
    const classes = await tx.teachingClass.findMany({ where, orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, code: true, expiresAt: true, cloudWorkspaceId: true } });
    return classes.filter(row => row.cloudWorkspaceId &&
      hasTeachingPermission(grants, actor.id, 'module.teaching.access', row.cloudWorkspaceId, row.id));
  }

  async schedule(request: Request, zone: unknown) {
    const timeZone = scheduleTimeZone(zone);
    return this.transaction(async tx => {
      const classes = await this.teacherClassScope(tx, request, 'teaching.task.read');
      const scope = classes.length ? Prisma.sql`t."classId" IN (${Prisma.join(classes.map(row => row.id))})` : Prisma.sql`FALSE`;
      return this.readSchedule(tx, new Date(), timeZone, scope);
    });
  }

  async learnerSchedule(request: Request, zone: unknown) {
    const timeZone = scheduleTimeZone(zone);
    return this.transaction(async tx => {
      const now = new Date();
      const current = await this.learnerAccess(tx, request, now);
      const userId = request.adminUser.id;
      const scope = Prisma.sql`c."deletedAt" IS NULL AND c."cloudWorkspaceId" = ${current.cloudWorkspaceId} AND (
        (t.kind = 'practice' AND t."classId" = ${current.id} AND ${Boolean(current.username)}
          AND NOT EXISTS (SELECT 1 FROM "TheoryAssessmentParticipant" p WHERE p."taskId" = t.id
            AND p."userId" = ${userId} AND p."revokedAt" IS NOT NULL)) OR
        (t.kind = 'assessment' AND EXISTS (SELECT 1 FROM "TheoryAssessmentParticipant" p WHERE p."taskId" = t.id
          AND p."userId" = ${userId} AND p."revokedAt" IS NULL)))`;
      return this.readSchedule(tx, now, timeZone, scope);
    });
  }

  private async readSchedule(tx: Tx, now: Date, timeZone: Prisma.Sql, scope: Prisma.Sql) {
    type Bucket = { total: number; more: boolean; items: ScheduleEntry[] };
    const empty = (): Bucket => ({ total: 0, more: false, items: [] });
    const today = { ...empty(), itemsByDeadline: [] as ScheduleEntry[] };
    const upcoming = empty(), days = Array.from({ length: 7 }, empty);
    // Bucket -2 ranks today by deadline; -1 covers the upcoming week, and 0–7 rank each day by start.
    const rows = await tx.$queryRaw<(ScheduleEntry & { bucket: number; total: number })[]>`
      WITH local_date AS (SELECT (${now}::timestamptz AT TIME ZONE ${timeZone})::date AS d),
      windows AS (
        SELECT n, ((d + CASE WHEN n = -1 THEN 1 ELSE GREATEST(n, 0) END)::timestamp AT TIME ZONE ${timeZone}) AT TIME ZONE 'UTC' AS first,
          ((d + CASE WHEN n = -1 THEN 8 ELSE GREATEST(n, 0)+1 END)::timestamp AT TIME ZONE ${timeZone}) AT TIME ZONE 'UTC' AS last
        FROM local_date CROSS JOIN generate_series(-2, 7) n
      ), ranked AS (
        SELECT w.n AS bucket, t.id, t.kind::text AS kind, t.title, c.name AS "className", t."opensAt", t."closesAt",
          (count(*) OVER (PARTITION BY w.n))::int AS total,
          row_number() OVER (PARTITION BY w.n ORDER BY
            CASE WHEN w.n = -2 THEN t."closesAt" ELSE t."opensAt" END,
            CASE WHEN w.n = -2 THEN t."opensAt" ELSE t."closesAt" END, t.id) AS position
        FROM "TheoryAssessmentTask" t JOIN "TeachingClass" c ON c.id=t."classId"
        JOIN windows w ON t."opensAt" < w.last AND t."closesAt" > w.first
        WHERE t."publishedAt" IS NOT NULL AND (${scope})
      ) SELECT bucket, id, kind, title, "className", "opensAt", "closesAt", total FROM ranked WHERE position <= 6 ORDER BY bucket, position`;
    for (const { bucket, total, ...entry } of rows) {
      if (bucket === -2) {
        today.itemsByDeadline.push(entry);
        continue;
      }
      const period = bucket === -1 ? upcoming : bucket === 0 ? today : days[bucket - 1];
      period.total = total;
      period.more = total > 6;
      period.items.push(entry);
    }
    return { today, upcoming, days, serverNow: now };
  }

  async classChoices(request: Request) {
    return this.transaction(async tx => {
      const now = new Date();
      const rows = await this.teacherClassScope(tx, request, 'teaching.task.manage', true);
      return { items: rows.filter(row => row.expiresAt && row.expiresAt > now)
        .map(row => ({ id: row.id, name: row.name, code: row.code, expiresAt: row.expiresAt })), serverNow: now };
    });
  }

  async tasks(request: Request, query: TaskListQuery, gradeOnly = false) {
    const { page, pageSize, take, skip } = pagination(query);
    const search = stringValue(query.search, 120, '搜索关键词过长。', true);
    const window = scheduleWindow(query);
    const category = query.category;
    const kind = taskKind(query.kind);
    if (category !== undefined && category !== 'theory' && category !== 'practical' && category !== 'mixed') {
      throw new BadRequestException('考核试卷分类无效。');
    }
    return this.transaction(async tx => {
      const permission = gradeOnly ? 'teaching.grade.read' : 'teaching.task.read';
      const scope = query.classId
        ? [(await this.verifyTeacher(tx, request, identifier(query.classId), permission)).target]
        : await this.teacherClassScope(tx, request, permission);
      const bounds = await scheduleBounds(tx, window);
      const match = { contains: search.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
      const where = { kind, classId: { in: scope.map(row => row.id) }, ...(gradeOnly || bounds ? { publishedAt: { not: null } } : {}),
        ...(bounds ? { opensAt: { lt: bounds.last }, closesAt: { gt: bounds.first } } : {}),
        ...(category ? { paperVersion: { practicalQuestionCount: category === 'theory' ? 0 : category === 'practical'
          ? { equals: tx.theoryPaperVersion.fields.questionCount } : { gt: 0, lt: tx.theoryPaperVersion.fields.questionCount } } } : {}),
        ...(search ? { OR: [{ title: match }, { className: match }, { paperTitle: match }] } : {}) };
      const orderBy: Prisma.TheoryAssessmentTaskOrderByWithRelationInput[] = bounds
        ? [{ opensAt: 'asc' }, { closesAt: 'asc' }, { id: 'asc' }]
        : [{ createdAt: 'desc' }, { id: 'asc' }];
      const [rows, total] = await Promise.all([
        tx.theoryAssessmentTask.findMany({ where, orderBy, skip, take,
          include: { _count: { select: { participants: true } } } }),
        tx.theoryAssessmentTask.count({ where }),
      ]);
      const now = new Date();
      const counts = rows.length ? await tx.theoryAssessmentParticipant.groupBy({
        by: ['taskId'], where: { taskId: { in: rows.map(row => row.id) }, attempts: { some: {} } }, _count: { _all: true },
      }) : [];
      const startedCounts = new Map(counts.map(row => [row.taskId, row._count._all]));
      return { items: rows.map(row => ({ ...taskView(row, now, row._count.participants), startedParticipantCount: startedCounts.get(row.id) ?? 0 })), total, page, pageSize, serverNow: now };
    });
  }

  async task(request: Request, taskId: string) {
    return this.transaction(async tx => {
      const task = await tx.theoryAssessmentTask.findUnique({
        where: { id: taskId }, include: { _count: { select: { participants: true } } },
      });
      if (!task) throw new NotFoundException('未找到考核。');
      const permissions: PermissionKey[] = [...rosterPermissions];
      if (task.publishedAt) permissions.push('teaching.grade.read', 'teaching.grade.publish');
      await this.requireAnyTeacherPermission(tx, request, task.classId, permissions);
      const now = new Date();
      const eligibleCount = task.publishedAt && task.kind === 'assessment' ? null : (await this.eligibleParticipants(tx, task.classId, now)).length;
      const view = taskView(task, now, task._count.participants, eligibleCount);
      const hasRelatedEnvironments = task.publishedAt && view.practicalQuestionCount === 0 && !!await tx.rangeInstance.findFirst({
        where: { teachingAttempt: { taskId }, teachingPaperItemId: { not: null } }, select: { id: true },
      });
      return { ...view, hasRelatedEnvironments: Boolean(hasRelatedEnvironments) };
    });
  }

  private async eligibleParticipants(tx: Tx, classId: string, now: Date) {
    const members = await tx.classEnrollment.findMany({
      where: { classId, removedAt: null, legacyReviewRequired: false, username: { not: null },
        user: { lifecycleType: 'class_managed', status: 'active' } },
      select: { userId: true, username: true },
    });
    const learners = await this.learners(tx, members.map(member => member.userId), now);
    return members.filter(member => {
      const learner = learners.get(member.userId);
      return learner && !learner.issue && learner.current?.classId === classId;
    }).map(member => ({ userId: member.userId, username: member.username! }));
  }

  async publishedPaper(request: Request, taskId: string) {
    return this.transaction(async tx => {
      const task = await this.teacherTask(tx, request, taskId, 'teaching.task.read');
      if (!task.publishedAt) throw new NotFoundException('任务尚未发布。');
      return { title: task.paperTitle, versionId: task.paperVersionId, totalPoints: Number(task.totalPoints),
        questions: questionView(task.questions) };
    });
  }

  async participants(request: Request, taskId: string, query: Query, withGrades = false) {
    const { page, pageSize, take, skip } = pagination(query);
    const search = stringValue(query.search, 120, '搜索关键词过长。', true);
    return this.transaction(async tx => {
      const task = await tx.theoryAssessmentTask.findUnique({
        where: { id: taskId }, select: { classId: true, publishedAt: true },
      });
      if (!task?.publishedAt) throw new NotFoundException('未找到已发布考核的名单。');
      let startedOnly = false;
      if (withGrades) {
        const { allows } = await this.verifyTeacher(tx, request, task.classId, 'teaching.grade.read');
        startedOnly = !rosterPermissions.some(permission => allows(permission, task.classId));
      } else {
        await this.requireAnyTeacherPermission(tx, request, task.classId, rosterPermissions);
      }
      const where: Prisma.TheoryAssessmentParticipantWhereInput = {
        taskId,
        ...(startedOnly ? { attempts: { some: {} } } : {}),
        ...(search ? { username: { contains: search, mode: 'insensitive' } } : {}),
      };
      const [rows, total] = await Promise.all([
        tx.theoryAssessmentParticipant.findMany({
          where, skip, take, orderBy: [{ username: 'asc' }, { userId: 'asc' }], select: {
            userId: true, username: true, revokedAt: true, _count: { select: { attempts: true } },
            attempts: { orderBy: { number: 'desc' }, take: 1,
              select: { id: true, state: true, deadline: true, endedAt: true, result: { select: { status: true } } } },
          },
        }),
        tx.theoryAssessmentParticipant.count({ where }),
      ]);
      const now = new Date();
      const ranked = withGrades ? await this.aggregateRounds(tx, rows.map(row => row.userId), [taskId], now) : [];
      const grades = new Map(ranked.map(round => [round.userId, round]));
      const items = rows.map(({ userId, username, revokedAt, attempts, _count }) => {
        const latest = attempts[0];
        let status = 'not_started';
        if (revokedAt) status = 'revoked';
        else if (latest?.state === 'abandoned') status = 'abandoned';
        else if (latest?.state === 'interrupted' || latest?.result && latest.result.status !== 'scored') status = 'needs_review';
        else if (latest?.result?.status === 'scored') status = 'submitted';
        else if (latest) status = latest.state === 'in_progress' && latest.deadline > now ? 'in_progress' : 'grading';
        const entry = { userId, username, revokedAt, status, usedAttempts: _count.attempts, latestAttemptId: latest?.id ?? null,
          latestEndedAt: latest?.endedAt ?? null };
        if (!withGrades) return entry;
        const round = grades.get(userId);
        const grade = round ? {
          attemptId: round.id,
          score: round.score === null ? null : Number(round.score),
          totalPoints: Number(round.totalPoints),
          status: round.score !== null ? 'scored' : round.resultStatus && round.resultStatus !== 'scored' ? 'needs_review'
            : round.state === 'in_progress' && round.deadline > now ? 'in_progress' : 'not_graded',
        } : null;
        return { ...entry, grade };
      });
      return { items, total, page, pageSize, serverNow: now };
    }, withGrades ? Prisma.TransactionIsolationLevel.RepeatableRead : undefined);
  }

  async publish(request: Request, taskId: string, expected: unknown) {
    const revision = boundedInteger(expected, 2147483647, '任务版本无效。');
    return this.transaction(async tx => {
      const task = await this.teacherTask(tx, request, taskId, 'teaching.task.manage', true);
      const now = new Date();
      if (task.publishedAt && task.revision === revision + 1) return taskView(task, now, task._count.participants);
      if (task.revision !== revision || task.publishedAt) throw new ConflictException('考核状态已变化，请重新加载。');
      const { target } = await this.verifyTeacher(tx, request, task.classId, 'teaching.task.manage', true);
      const expiresAt = target.expiresAt ? new Date(target.expiresAt) : null;
      if (task.closesAt <= now || !expiresAt || expiresAt <= now || expiresAt <= task.opensAt) {
        throw new ConflictException('考核窗口或班级有效期已变化。');
      }
      const paper = await this.paper(tx, request, target.cloudWorkspaceId!, task.classId, task.paperVersionId, true);
      const participants = (await this.eligibleParticipants(tx, task.classId, now)).map(member => ({ taskId, ...member }));
      if (!participants.length) throw new ConflictException('当前班级没有符合参加资格的学员。');
      if (task.kind === 'assessment') await tx.theoryAssessmentParticipant.createMany({ data: participants });
      const published = await tx.theoryAssessmentTask.update({ where: { id: taskId }, data: {
        ...paper, className: target.name, publishedAt: now, revision: { increment: 1 },
      } });
      await recordPlatformAudit(tx, request, 'theory_assessment_publish', taskId, {
        participants: participants.length, scoringVersion: paper.scoringVersion,
      }, 'theory_assessment');
      return taskView(published, now, task.kind === 'assessment' ? participants.length : 0, task.kind === 'practice' ? participants.length : null);
    });
  }

  private async learners(tx: Tx, userIds: string[], now: Date) {
    const [users, pending] = await Promise.all([
      tx.platformUser.findMany({ where: { id: { in: userIds } }, include: {
        ...accountAccessInclude, roleAssignments: { where: { status: 'active', scopeType: 'platform' }, include: { role: { include: { permissions: true } } } },
      } }),
      tx.identityProvisioning.findMany({ where: { platformUserId: { in: userIds }, NOT: { phase: 'completed' } },
        select: { platformUserId: true, phase: true } }),
    ]);
    const blocked = new Set(pending.filter(row => provisioningBlocksAccess(row.phase)).map(row => row.platformUserId));
    return new Map(users.map(user => {
      const current = user.classEnrollments[0];
      const permissions = new Set(user.roleAssignments.flatMap(row => effectivePermissions(row.role.key, row.role.permissions.map(item => item.permission))));
      const identityValid = user.lifecycleType === 'class_managed' && hasCurrentOidcIdentity(user);
      const participationAllowed = permissions.has('module.assessment.access') && permissions.has('learning.task.participate') && !blocked.has(user.id);
      const issue = !identityValid ? 'identity_unavailable' : !participationAllowed ? 'participation_unavailable' : accountAccessIssue(user, now);
      const classOwnedExpiry = identityValid && participationAllowed && user.accessBlockReasons.every(isClassBlock)
        && (user.status === 'active' || Boolean(user.classDisabledByOperationId && !user.identityDisabledByOperationId))
        && accountAccessIssue({ ...user, status: 'active', accessBlockReasons: [] }, now) === 'class_expired';
      return [user.id, { issue, current, classOwnedExpiry }] as const;
    }));
  }

  private async learnerAccess(tx: Tx, request: Request, now: Date) {
    const userId = request.adminUser.id;
    const learner = (await this.learners(tx, [userId], now)).get(userId);
    if (!learner || learner.issue || !learner.current?.class.expiresAt) throw new ForbiddenException('当前账号或班级无有效考核资格。');
    return { ...learner.current.class, username: learner.current.username };
  }

  private async participant(tx: Tx, taskId: string, userId: string, lock = false) {
    if (lock) {
      await tx.$queryRaw`SELECT "taskId" FROM "TheoryAssessmentParticipant" WHERE "taskId" = ${taskId} AND "userId" = ${userId} FOR UPDATE`;
    }
    const found = await tx.theoryAssessmentParticipant.findUnique({ where: { taskId_userId: { taskId, userId } }, include: participantInclude });
    if (!found?.task.publishedAt) throw new NotFoundException('未找到可参加的考核。');
    return found;
  }

  private async roundAvailability(tx: Tx, rows: LearnerTaskRow[], userId: string, now: Date) {
    const relevant = rows.filter(task => (usesSubmissionFeedback(task) || task.closesAt <= now)
      && task.participants.some(seat => seat._count.attempts)).map(task => task.id);
    if (!relevant.length) return new Map<string, RoundAvailability>();
    const results = await tx.$queryRaw<(RoundAvailability & { taskId: string })[]>`
      SELECT a."taskId", BOOL_OR(a.state IN ('submitted', 'auto_submitted') AND r.status = 'scored' AND r.score IS NOT NULL) AS scored,
        MIN(a."endedAt") FILTER (WHERE a.state IN ('submitted', 'auto_submitted') AND r.status = 'scored' AND r.score IS NOT NULL) AS "firstScoredAt",
        BOOL_OR(a.state = 'interrupted' OR (r."attemptId" IS NOT NULL AND NOT (
          a.state IN ('submitted', 'auto_submitted') AND r.status = 'scored' AND r.score IS NOT NULL))) AS "needsReview"
      FROM "TheoryAssessmentAttempt" a LEFT JOIN "TheoryAssessmentResult" r ON r."attemptId" = a.id
      WHERE a."userId" = ${userId} AND a."taskId" IN (${Prisma.join(relevant)}) GROUP BY a."taskId"`;
    return new Map(results.map(row => [row.taskId, row]));
  }

  async learnerTasks(request: Request, query: LearnerTaskQuery) {
    const { page, pageSize, take, skip } = pagination(query);
    const search = stringValue(query.search, 120, '搜索关键词过长。', true);
    const kind = taskKind(query.kind) ?? 'assessment';
    const window = scheduleWindow(query);
    const phase = query.phase;
    if (phase !== undefined && phase !== 'scheduled' && phase !== 'open' && phase !== 'ended') {
      throw new BadRequestException('任务状态无效。');
    }
    return this.transaction(async tx => {
      const now = new Date();
      const current = await this.learnerAccess(tx, request, now);
      const bounds = await scheduleBounds(tx, window);
      const phaseMatch = phase === 'scheduled' ? { opensAt: { gt: now }, closesAt: { gt: now } }
        : phase === 'open' ? { opensAt: { lte: now }, closesAt: { gt: now } }
        : phase === 'ended' ? { closesAt: { lte: now } } : {};
      const userId = request.adminUser.id;
      const where: Prisma.TheoryAssessmentTaskWhereInput = { publishedAt: { not: null }, kind,
        ...(kind === 'practice' ? { classId: current.username ? current.id : '', participants: { none: { userId, revokedAt: { not: null } } } }
          : { participants: { some: { userId } } }),
        class: { cloudWorkspaceId: current.cloudWorkspaceId },
        AND: [phaseMatch, ...(bounds ? [{ opensAt: { lt: bounds.last }, closesAt: { gt: bounds.first } }] : [])],
        ...(search ? { title: { contains: search.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } } : {}) };
      const [rows, total] = await Promise.all([
        tx.theoryAssessmentTask.findMany({ where, orderBy: [{ opensAt: 'desc' }, { id: 'asc' }], skip, take, include: learnerTaskInclude(userId) }),
        tx.theoryAssessmentTask.count({ where }),
      ]);
      const results = await this.roundAvailability(tx, rows, userId, now);
      return { items: rows.map(row => learnerTaskView(row, now, current.expiresAt!, results.get(row.id))), total, page, pageSize, serverNow: now };
    });
  }

  async learnerTask(request: Request, taskId: string) {
    return this.transaction(async tx => {
      const now = new Date();
      const current = await this.learnerAccess(tx, request, now);
      const userId = request.adminUser.id;
      const task = await tx.theoryAssessmentTask.findUnique({ where: { id: taskId }, include: learnerTaskInclude(userId) });
      if (!task?.publishedAt || (task.kind === 'practice'
        ? task.classId !== current.id || !current.username || task.participants[0]?.revokedAt
        : !task.participants.length)) throw new NotFoundException('未找到可参加的任务。');
      await this.assertTaskWorkspace(tx, task, current.cloudWorkspaceId);
      const results = await this.roundAvailability(tx, [task], userId, now);
      return learnerTaskView(task, now, current.expiresAt!, results.get(task.id));
    });
  }

  private async assertTaskWorkspace(tx: Tx, task: TheoryAssessmentTask, workspaceId: string | null) {
    const target = await tx.teachingClass.findUnique({ where: { id: task.classId } });
    if (!target || !workspaceId || target.cloudWorkspaceId !== workspaceId) throw new NotFoundException('未找到可参加的考核。');
    return target;
  }

  private async readAttempt(tx: Tx, attemptId: string) {
    const attempt = await tx.theoryAssessmentAttempt.findUnique({ where: { id: attemptId }, include: attemptInclude });
    if (!attempt) throw new NotFoundException('未找到该轮作答。');
    return attempt;
  }

  private async lockAttempt(tx: Tx, attemptId: string) {
    await tx.$queryRaw`SELECT "id" FROM "TheoryAssessmentAttempt" WHERE "id" = ${attemptId} FOR UPDATE`;
  }

  async start(request: Request, taskId: string, operation: unknown, replace?: { attemptId: unknown; expectedRevision: unknown }) {
    const operationId = identifier(operation, '请求编号无效。');
    const restart = replace && { attemptId: identifier(replace.attemptId), revision: boundedInteger(replace.expectedRevision, 2147483647, '作答版本无效。') };
    return this.transaction(async tx => {
      const userId = request.adminUser.id;
      const current = await this.learnerAccess(tx, request, new Date());
      await tx.$queryRaw`SELECT id FROM "TheoryAssessmentTask" WHERE id = ${taskId} FOR SHARE`;
      const task = await tx.theoryAssessmentTask.findUnique({ where: { id: taskId } });
      if (!task?.publishedAt || task.kind === 'practice' && (task.classId !== current.id || !current.username)) {
        throw new NotFoundException('未找到可参加的任务。');
      }
      if (restart && task.kind !== 'practice') throw new ConflictException('只有练习允许重新开始当前作答。');
      const originalClass = await this.assertTaskWorkspace(tx, task, current.cloudWorkspaceId);
      if (task.kind === 'practice') {
        if (originalClass.deletedAt) throw new NotFoundException('未找到可参加的任务。');
        const hasSeat = await tx.theoryAssessmentParticipant.findUnique({ where: { taskId_userId: { taskId, userId } }, select: { taskId: true } });
        if (!hasSeat && !restart) {
          if (taskPhase(task, new Date()) !== 'open') throw new ConflictException('当前时间不在练习开放窗口内。');
          await tx.theoryAssessmentParticipant.createMany({ data: { taskId, userId, username: current.username! }, skipDuplicates: true });
        }
      }
      const seat = await this.participant(tx, taskId, userId, true);
      const now = new Date();
      if (!current.expiresAt || current.expiresAt <= now) throw new ForbiddenException('当前班级已到期。');
      if (seat.revokedAt || originalClass.deletedAt) throw new ConflictException('该任务资格已失效。');
      const previous = await tx.theoryAssessmentStartRequest.findUnique({ where: { taskId_userId_operationId: { taskId, userId, operationId } } });
      if (previous) {
        if (previous.replacesAttemptId !== (restart?.attemptId ?? null)) throw new ConflictException('请求编号已用于另一轮作答。');
        await this.lockAttempt(tx, previous.attemptId);
        return attemptView(tx, await this.settle(tx, await this.readAttempt(tx, previous.attemptId), now), now);
      }
      const active = seat.attempts[0];
      if (restart && active?.id !== restart.attemptId) throw new ConflictException('当前练习已变化，请刷新后继续。');
      if (active) {
        await this.lockAttempt(tx, active.id);
        const refreshed = await this.settle(tx, await this.readAttempt(tx, active.id), now);
        if (restart) {
          if (taskPhase(task, now) !== 'open' || refreshed.state !== 'in_progress' || refreshed.revision !== restart.revision) {
            throw new ConflictException('当前练习已变化，请刷新后继续。');
          }
          await tx.theoryAssessmentAttempt.update({ where: { id: refreshed.id }, data: {
            state: 'abandoned', endedAt: now, endReason: 'practice_abandoned', environmentCloseRequestedAt: now, revision: { increment: 1 },
          } });
        } else if (task.kind === 'assessment' || refreshed.state === 'in_progress' || taskPhase(task, now) !== 'open') {
          await tx.theoryAssessmentStartRequest.create({ data: { taskId, userId, operationId, attemptId: refreshed.id } });
          return attemptView(tx, refreshed, now);
        }
      }
      if (taskPhase(task, now) !== 'open') throw new ConflictException('当前时间不在任务开放窗口内。');
      if (task.maxAttempts !== null && seat._count.attempts >= task.maxAttempts) throw new ConflictException('已用完本考核的作答次数。');
      const durationDeadline = task.durationMinutes === null ? Infinity : now.getTime() + task.durationMinutes * 60000;
      const deadline = new Date(Math.min(durationDeadline, current.expiresAt!.getTime(), task.closesAt.getTime()));
      await storeAttemptPaper(tx, taskId);
      const attempt = await tx.theoryAssessmentAttempt.create({ data: {
        id: randomUUID(), taskId, userId, number: seat._count.attempts + 1, startedAt: now, deadline, paperRevision: task.revision,
      }, include: attemptInclude });
      await tx.theoryAssessmentStartRequest.create({ data: { taskId, userId, operationId, attemptId: attempt.id, replacesAttemptId: restart?.attemptId } });
      return attemptView(tx, attempt, now);
    });
  }

  private async settle(tx: Tx, attempt: Attempt, now: Date,
    bulk?: { learners: Awaited<ReturnType<TheoryAssessmentService['learners']>>;
      classes: Map<string, { id: string; deletedAt: Date | null; cloudWorkspaceId: string | null }> }) {
    if (attempt.state !== 'in_progress') return attempt;
    const { revokedAt, task } = attempt.participant;
    if (attempt.endReason === 'practice_membership_changed') {
      return this.finalize(tx, attempt, 'interrupted', attempt.endReason, attempt.deadline);
    }
    if (revokedAt) return this.finalize(tx, attempt, 'interrupted', 'eligibility_revoked', now);
    const learner = (bulk?.learners ?? await this.learners(tx, [attempt.userId], now)).get(attempt.userId);
    const target = bulk ? bulk.classes.get(task.classId) : await tx.teachingClass.findUnique({ where: { id: task.classId } });
    if (!target || target.deletedAt || !learner?.current || learner.current.class.cloudWorkspaceId !== target.cloudWorkspaceId) {
      return this.finalize(tx, attempt, 'interrupted', 'class_unavailable', now);
    }
    if (task.kind === 'practice' && learner.current.classId !== task.classId) {
      return this.finalize(tx, attempt, 'interrupted', 'practice_membership_changed', now);
    }
    const classExpiry = learner.current.class.expiresAt;
    const currentDeadline = classExpiry && classExpiry < task.closesAt ? classExpiry : task.closesAt;
    if (learner.issue && !learner.classOwnedExpiry) return this.finalize(tx, attempt, 'interrupted', 'account_unavailable', now);
    if (currentDeadline < attempt.deadline) {
      attempt = await tx.theoryAssessmentAttempt.update({ where: { id: attempt.id }, data: { deadline: currentDeadline }, include: attemptInclude });
    }
    if (attempt.deadline <= now) return this.finalize(tx, attempt, 'auto_submitted', 'deadline', attempt.deadline);
    return attempt;
  }

  private async finalize(tx: Tx, attempt: Attempt, state: 'submitted' | 'auto_submitted' | 'interrupted', reason: string, endedAt: Date) {
    let result: { status: string; score?: number; items?: Prisma.InputJsonValue } = { status: 'needs_review' };
    if (state !== 'interrupted') {
      try {
        const paper = attempt.paperSnapshot ?? attempt.participant.task;
        result = { status: 'scored', ...scoreAttempt(paper.scoringVersion, paper.questions, attempt.answers) };
      } catch {
        result = { status: 'failed' };
      }
    }
    return tx.theoryAssessmentAttempt.update({ where: { id: attempt.id }, data: {
      state, endedAt, endReason: reason, environmentCloseRequestedAt: new Date(), revision: { increment: 1 }, result: { create: result },
    }, include: attemptInclude });
  }

  private async ownAttempt(tx: Tx, request: Request, attemptId: string) {
    const owner = await tx.theoryAssessmentAttempt.findUnique({ where: { id: attemptId }, select: { userId: true } });
    if (owner?.userId !== request.adminUser.id) throw new NotFoundException('未找到该轮作答。');
    await this.lockAttempt(tx, attemptId);
    const current = await this.learnerAccess(tx, request, new Date());
    const attempt = await this.readAttempt(tx, attemptId);
    await this.assertTaskWorkspace(tx, attempt.participant.task, current.cloudWorkspaceId);
    if (attempt.participant.revokedAt && attempt.state !== 'interrupted') throw new NotFoundException('该轮作答已失去查看资格。');
    const now = new Date();
    return { attempt: await this.settle(tx, attempt, now), now };
  }

  async attempt(request: Request, attemptId: string) {
    return this.transaction(async tx => {
      const { attempt, now } = await this.ownAttempt(tx, request, attemptId);
      return attemptView(tx, attempt, now);
    });
  }

  async attachment(request: Request, attemptId: string, questionId: string, attachmentId: string) {
    const file = await this.transaction(async tx => {
      const { attempt } = await this.ownAttempt(tx, request, attemptId);
      if (attempt.state !== 'in_progress' || attempt.participant.revokedAt) return null;
      const task = attempt.participant.task;
      const question = frozenQuestions((attempt.paperSnapshot ?? task).questions).find(item => item.id === questionId && item.type === 'practical');
      if (!question?.attachments?.some(file => file.id === attachmentId)) return null;
      const workspace = await tx.teachingClass.findUnique({ where: { id: task.classId }, select: { cloudWorkspaceId: true } });
      if (!workspace?.cloudWorkspaceId) return null;
      return tx.teachingQuestionAttachment.findFirst({
        where: { id: attachmentId, cloudWorkspaceId: workspace.cloudWorkspaceId, linkedAt: { not: null } },
        select: { ...attachmentSelect, ...objectSelect },
      });
    });
    return file ? { ...file, bytes: await readAttachmentObject(file) } : null;
  }

  async save(request: Request, attemptId: string, questionId: string, expected: unknown, selection: unknown, textAnswer?: unknown) {
    const revision = boundedInteger(expected, 2147483647, '作答版本无效。');
    return this.transaction(async tx => {
      const { attempt, now } = await this.ownAttempt(tx, request, attemptId);
      if (attempt.state !== 'in_progress') return attemptView(tx, attempt, now);
      const questions = frozenQuestions((attempt.paperSnapshot ?? attempt.participant.task).questions);
      const question = questions.find(item => item.type !== 'practical' && item.id === questionId);
      const practical = questions.some(item => item.subquestions?.some(child => subquestionAnswerId(item.id, child.id) === questionId));
      if (practical && (selection !== undefined || textAnswer !== '' && !isPracticalAnswer(textAnswer))) {
        throw new BadRequestException('请填写有效的小题答案。');
      }
      if (!practical && textAnswer !== undefined) throw new BadRequestException('请选择该题有效的选项。');
      if (!question && !practical) throw new NotFoundException('未找到该轮试卷中的题目。');
      const selectedOptionIds = question ? selectedOptions(question, selection) : [];
      const answer = practical ? textAnswer as string : null;
      const previous = attempt.answers.find(answer => answer.questionId === questionId);
      if (previous && previous.textAnswer === answer && selectedOptionIds.join('\0') === previous.selectedOptionIds.join('\0')) return attemptView(tx, attempt, now);
      if (revision !== attempt.revision) throw new ConflictException('作答已在另一页面更新，请重新载入。');
      const value = { selectedOptionIds, textAnswer: answer, savedAt: now };
      return attemptView(tx, await tx.theoryAssessmentAttempt.update({ where: { id: attempt.id }, data: {
        revision: { increment: 1 },
        answers: { upsert: { where: { attemptId_questionId: { attemptId, questionId } },
          create: { questionId, ...value }, update: value } },
      }, include: attemptInclude }), now);
    });
  }

  async submit(request: Request, attemptId: string, expected: unknown) {
    const revision = boundedInteger(expected, 2147483647, '作答版本无效。');
    return this.transaction(async tx => {
      const { attempt, now } = await this.ownAttempt(tx, request, attemptId);
      if (attempt.state !== 'in_progress') return attemptView(tx, attempt, now);
      if (revision !== attempt.revision) throw new ConflictException('有更新的已保存答案，请重新载入后交卷。');
      return attemptView(tx, await this.finalize(tx, attempt, 'submitted', 'manual_submit', now), now);
    });
  }

  async results(request: Request, taskId: string, query: Query) {
    const { page, pageSize, take, skip } = pagination(query);
    return this.transaction(async tx => {
      await this.teacherTask(tx, request, taskId, 'teaching.grade.read');
      const [rows, total] = await Promise.all([
        tx.theoryAssessmentAttempt.findMany({ where: { taskId }, orderBy: [{ startedAt: 'desc' }, { id: 'asc' }], skip, take, include: attemptInclude }),
        tx.theoryAssessmentAttempt.count({ where: { taskId } }),
      ]);
      const now = new Date();
      return { items: rows.map(row => teacherResultView(row, now)), total, page, pageSize, serverNow: now };
    });
  }

  async result(request: Request, taskId: string, attemptId: string) {
    return this.transaction(async tx => {
      await this.teacherTask(tx, request, taskId, 'teaching.grade.read');
      const attempt = await this.readAttempt(tx, attemptId);
      if (attempt.taskId !== taskId) throw new NotFoundException('未找到该轮作答。');
      let questions: ReturnType<typeof questionView> = [];
      try {
        questions = questionView((attempt.paperSnapshot ?? attempt.participant.task).questions);
      } catch (error) {
        if ((attempt.state !== 'abandoned' && attempt.result?.status !== 'failed')
          || !(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
      }
      const scope = { taskId, userId: attempt.userId };
      const [previous, next] = await Promise.all([
        tx.theoryAssessmentAttempt.findFirst({ where: { ...scope, number: { lt: attempt.number } },
          orderBy: { number: 'desc' }, select: { id: true } }),
        tx.theoryAssessmentAttempt.findFirst({ where: { ...scope, number: { gt: attempt.number } },
          orderBy: { number: 'asc' }, select: { id: true } }),
      ]);
      return { ...teacherResultView(attempt, new Date()), questions, answers: answersView(attempt), items: resultItems(attempt),
        previousAttemptId: previous?.id ?? null, nextAttemptId: next?.id ?? null };
    });
  }

  async publishResults(request: Request, taskId: string, expected: unknown) {
    const revision = boundedInteger(expected, 2147483647, '任务版本无效。');
    return this.transaction(async tx => {
      const task = await this.teacherTask(tx, request, taskId, 'teaching.grade.publish', true);
      const now = new Date();
      const matchesRevision = task.revision === revision || task.resultsPublishedAt !== null && task.revision === revision + 1;
      if (!matchesRevision || !resultsAvailableAt(task, now)) {
        throw new ConflictException('任务未结束或版本已变化，请刷新后核验。');
      }
      return taskView(task, now, task._count.participants);
    });
  }

  async revoke(request: Request, taskId: string, userId: string, expected: unknown) {
    const revision = boundedInteger(expected, 2147483647, '任务版本无效。');
    return this.transaction(async tx => {
      const task = await this.teacherTask(tx, request, taskId, 'teaching.task.manage', true);
      if (task.kind === 'practice') throw new ConflictException('练习参加资格按当前班级关系确定。');
      const seat = await this.participant(tx, taskId, userId, true);
      const now = new Date();
      if (seat.revokedAt && task.revision === revision + 1) return taskView(task, now, task._count.participants);
      if (resultsAvailableAt(task, now) || task.revision !== revision || seat.revokedAt) throw new ConflictException('资格或任务状态已变化，请重新加载。');
      const active = seat.attempts.find(item => item.state === 'in_progress');
      if (active) {
        await this.lockAttempt(tx, active.id);
        const attempt = await this.readAttempt(tx, active.id);
        if (attempt.state === 'in_progress') {
          if (attempt.deadline <= now) await this.settle(tx, attempt, now);
          else await this.finalize(tx, attempt, 'interrupted', 'eligibility_revoked', now);
        }
      }
      await tx.theoryAssessmentParticipant.update({ where: { taskId_userId: { taskId, userId } }, data: { revokedAt: now } });
      const updated = await tx.theoryAssessmentTask.update({ where: { id: taskId }, data: { revision: { increment: 1 } } });
      await recordPlatformAudit(tx, request, 'theory_assessment_revoke_participant', taskId, { userId }, 'theory_assessment');
      return taskView(updated, now, task._count.participants);
    });
  }

  async records(request: Request, query: RecordQuery) {
    const { page, pageSize, take, skip } = pagination(query);
    const taskId = query.taskId === undefined ? undefined : identifier(query.taskId, '任务编号无效。');
    const kind = taskKind(query.kind);
    return this.transaction(async tx => {
      const now = new Date();
      const current = await this.learnerAccess(tx, request, now);
      const userId = request.adminUser.id;
      const where = { ...visibleLearnerRecords(userId, current.cloudWorkspaceId, now, kind), taskId };
      const eligibleTask = { id: taskId, kind, publishedAt: { not: null }, class: { cloudWorkspaceId: current.cloudWorkspaceId, deletedAt: null } };
      const gradingRetryWindow = 30_000;
      const cutoff = new Date(now.getTime() - gradingRetryWindow);
      const [rows, total, nextTask, recentlyClosed] = await Promise.all([
        tx.theoryAssessmentAttempt.findMany({ where, orderBy: [{ endedAt: 'desc' }, { id: 'asc' }], skip, take, include: attemptInclude }),
        tx.theoryAssessmentAttempt.count({ where }),
        tx.theoryAssessmentTask.findFirst({ where: { ...eligibleTask, practiceFeedbackTiming: 'after_close', closesAt: { gt: now },
          participants: { some: { userId, revokedAt: null, attempts: { some: {} } } },
        }, select: { closesAt: true }, orderBy: { closesAt: 'asc' } }),
        tx.theoryAssessmentTask.findFirst({ where: { ...eligibleTask, closesAt: { gt: cutoff, lte: now },
          participants: { some: { userId, revokedAt: null, attempts: { some: { state: 'in_progress' } } } },
        }, select: { closesAt: true }, orderBy: { closesAt: 'desc' } }),
      ]);
      const aggregates = await this.recordAggregates(tx, userId, [...new Set(rows.map(row => row.taskId))], now);
      let nextCheckAt = nextTask?.closesAt ?? null;
      if (recentlyClosed) {
        const retryAt = new Date(Math.min(now.getTime() + 2000, recentlyClosed.closesAt.getTime() + gradingRetryWindow));
        if (!nextCheckAt || retryAt < nextCheckAt) nextCheckAt = retryAt;
      }
      return { items: rows.map(row => publishedRecord(row, now, aggregates.get(row.taskId))), total, page, pageSize, serverNow: now, nextCheckAt };
    }, Prisma.TransactionIsolationLevel.RepeatableRead);
  }

  async record(request: Request, attemptId: string) {
    return this.transaction(async tx => {
      const now = new Date();
      const current = await this.learnerAccess(tx, request, now);
      const userId = request.adminUser.id;
      const attempt = await tx.theoryAssessmentAttempt.findFirst({
        where: { ...visibleLearnerRecords(userId, current.cloudWorkspaceId, now), id: attemptId }, include: attemptInclude,
      });
      if (!attempt) throw new NotFoundException('未找到可查看的成绩。');
      const aggregates = await this.recordAggregates(tx, userId, [attempt.taskId], now);
      return publishedRecord(attempt, now, aggregates.get(attempt.taskId), true);
    }, Prisma.TransactionIsolationLevel.RepeatableRead);
  }

  private async aggregateRounds(tx: Tx, userIds: string[], taskIds: string[], now: Date) {
    if (!taskIds.length || !userIds.length) return [];
    // During open, immediate-feedback practice, a new draft must not erase the learner's earned aggregate.
    return tx.$queryRaw<AggregateRound[]>`
      WITH rounds AS (
        SELECT a."taskId", a."userId", a.id, a.number, a.state, a.deadline, a."paperRevision", t.aggregation,
          t."totalPoints", r.status AS "resultStatus",
          CASE WHEN a.state IN ('submitted', 'auto_submitted') AND r.status = 'scored' THEN r.score END AS score
        FROM "TheoryAssessmentAttempt" a JOIN "TheoryAssessmentTask" t ON t.id = a."taskId"
          LEFT JOIN "TheoryAssessmentResult" r ON r."attemptId" = a.id
        WHERE a."userId" IN (${Prisma.join(userIds)}) AND a."taskId" IN (${Prisma.join(taskIds)}) AND a.state NOT IN ('interrupted', 'abandoned')
          AND NOT (a.state = 'in_progress' AND t.kind = 'practice' AND t."practiceFeedbackTiming" = 'after_submit' AND t."closesAt" > ${now})
      ), selected AS (
        SELECT DISTINCT ON ("taskId", "userId") *
        FROM rounds
        ORDER BY "taskId", "userId", (CASE WHEN aggregation = 'highest' THEN score END) DESC NULLS FIRST, number DESC
      )
      SELECT s."taskId", s."userId", s.id, s.state, s.deadline, s."resultStatus", s.score,
        COALESCE(p."totalPoints", s."totalPoints") AS "totalPoints"
      FROM selected s LEFT JOIN "TheoryAssessmentPaperSnapshot" p
        ON p."taskId" = s."taskId" AND p.revision = s."paperRevision"`;
  }

  private async recordAggregates(tx: Tx, userId: string, taskIds: string[], now: Date) {
    const aggregates = new Map<string, { id: string; score: number }>();
    const selected = await this.aggregateRounds(tx, [userId], taskIds, now);
    for (const row of selected) if (row.score !== null) aggregates.set(row.taskId, { id: row.id, score: Number(row.score) });
    return aggregates;
  }

  async reconcileAttempts(attemptIds: string[]) {
    if (!attemptIds.length) return;
    return this.transaction(async tx => {
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "TheoryAssessmentAttempt"
        WHERE "id" IN (${Prisma.join(attemptIds)}) AND "state" = 'in_progress' ORDER BY "id" FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return;
      const attempts = await tx.theoryAssessmentAttempt.findMany({ where: { id: { in: locked.map(row => row.id) } }, include: attemptInclude });
      const now = new Date();
      const [learners, originalClasses] = await Promise.all([
        this.learners(tx, [...new Set(attempts.map(attempt => attempt.userId))], now),
        tx.teachingClass.findMany({ where: { id: { in: [...new Set(attempts.map(attempt => attempt.participant.task.classId))] } },
          select: { id: true, deletedAt: true, cloudWorkspaceId: true } }),
      ]);
      const classes = new Map(originalClasses.map(row => [row.id, row]));
      for (const attempt of attempts) await this.settle(tx, attempt, now, { learners, classes });
    });
  }
}

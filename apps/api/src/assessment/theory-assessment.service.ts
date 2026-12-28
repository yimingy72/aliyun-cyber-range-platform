import { availablePublishedTemplateQuestions } from '../teaching/teaching-template-source';
import { availableTeachingImageQuestions } from '../teaching/teaching-image-source';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { readLearnerParticipation, type LearnerParticipationSnapshot } from './learner-participation';
import { Prisma, type TheoryAssessmentTask, type TheoryTaskKind } from '@aliyun-cyber-range/database/generated/client';
import { hasPermission, hasTeachingPermission } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { type PermissionKey, platformRbacMode } from '../authorization/permission-catalog';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { PrismaService } from '../database/prisma.service';
import { calendarTimeZone } from '../teaching/teaching-calendar-time-zone';
import { TeachingClassService } from '../teaching/teaching-class.service';
import { attachmentSelect } from '../teaching/practical-attachment';
import { objectSelect, openSavedAttachmentStream, type CheckAttachmentObjects, withVerifiedAttachmentObjects } from '../teaching/practical-attachment-store';
import { isPracticalAnswer, maxPaperQuestions } from '../teaching/theory-content-input';
import { assessmentPaperSnapshot, TeachingTheoryContentService } from '../teaching/teaching-theory-content.service';
import { storeAttemptPaper } from './assessment-paper-snapshot';
import { learnerExplanations, practiceFeedbackSettings, usesSubmissionFeedback, visibleScoreTasks } from './practice-feedback';
import { frozenQuestions, judgeSubmittedAnswers, publicQuestions, questionView, scoreParsedAttempt, selectedOptions, subquestionAnswerId, supportsScoringVersion, type FrozenQuestion } from './theory-assessment-paper';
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

const taskScalarSelect = {
  id: true, classId: true, kind: true, createdByUserId: true, paperVersionId: true, operationId: true, requestHash: true,
  title: true, description: true, className: true, paperTitle: true, totalPoints: true, opensAt: true, closesAt: true,
  durationMinutes: true, maxAttempts: true, environmentLimit: true, aggregation: true,
  practiceFeedbackTiming: true, showPracticeExplanations: true, scoringVersion: true, revision: true,
  publishedAt: true, resultsPublishedAt: true, createdAt: true,
} as const satisfies Prisma.TheoryAssessmentTaskSelect;
type TaskScalar = Prisma.TheoryAssessmentTaskGetPayload<{ select: typeof taskScalarSelect }>;
type TaskQuestionStats = {
  questionCount: number; practicalQuestionCount: number; hasEnvironmentQuestions: boolean;
  theoryQuestionCount: number; category: 'theory' | 'practical' | 'mixed';
};

const attemptSelect = {
  id: true, taskId: true, userId: true, number: true, state: true, revision: true,
  startedAt: true, deadline: true, endedAt: true, endReason: true, paperRevision: true, environmentCloseRequestedAt: true,
  answers: true,
  result: true,
  paperSnapshot: true,
  participant: { select: { taskId: true, userId: true, username: true, revokedAt: true, task: { select: taskScalarSelect } } },
} as const satisfies Prisma.TheoryAssessmentAttemptSelect;
type RawAttempt = Prisma.TheoryAssessmentAttemptGetPayload<{ select: typeof attemptSelect }>;
type Attempt = Omit<RawAttempt, 'participant'> & {
  participant: Omit<RawAttempt['participant'], 'task'> & { task: TaskScalar & { questions?: Prisma.JsonValue } };
};
const recordSelect = {
  id: true, taskId: true, userId: true, number: true, state: true, endReason: true, endedAt: true, paperRevision: true,
  result: { select: { status: true, score: true, items: true } },
  paperSnapshot: { select: { totalPoints: true, questions: true } },
  participant: { select: { revokedAt: true, task: { select: taskScalarSelect } } },
} as const satisfies Prisma.TheoryAssessmentAttemptSelect;
type RawRecordAttempt = Prisma.TheoryAssessmentAttemptGetPayload<{ select: typeof recordSelect }>;
type RecordAttempt = Omit<RawRecordAttempt, 'participant'> & {
  participant: Omit<RawRecordAttempt['participant'], 'task'> & { task: TaskScalar & { questions?: Prisma.JsonValue } };
};
const teacherResultSelect = {
  id: true, taskId: true, userId: true, number: true, state: true, endReason: true, startedAt: true, endedAt: true,
  participant: { select: { username: true, revokedAt: true } },
  paperSnapshot: { select: { totalPoints: true } },
  result: { select: { status: true, score: true } },
} as const satisfies Prisma.TheoryAssessmentAttemptSelect;
type TeacherResultRow = Prisma.TheoryAssessmentAttemptGetPayload<{ select: typeof teacherResultSelect }>;
const ownRound = { id: true, number: true, state: true, deadline: true, result: { select: { status: true, score: true } } } as const;
const roundSummary = {
  attempts: { where: { state: 'in_progress' }, take: 1, select: ownRound },
  _count: { select: { attempts: true } },
} as const satisfies Prisma.TheoryAssessmentParticipantInclude;
const participantInclude = { task: { select: taskScalarSelect }, ...roundSummary } as const;
const learnerTaskSelect = (userId: string) => ({
  ...taskScalarSelect,
  class: { select: { deletedAt: true } },
  participants: { where: { userId }, include: roundSummary },
}) satisfies Prisma.TheoryAssessmentTaskSelect;
type LearnerTaskRow = Prisma.TheoryAssessmentTaskGetPayload<{ select: ReturnType<typeof learnerTaskSelect> }>;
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
    || !Number.isFinite(Date.parse(value))
    || new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new BadRequestException('请提供带时区的有效日期。');
  }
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

function taskPhase(task: Pick<TheoryAssessmentTask, 'publishedAt' | 'opensAt' | 'closesAt'>, now: Date) {
  if (!task.publishedAt) return 'draft';
  if (task.closesAt <= now) return 'ended';
  return task.opensAt > now ? 'scheduled' : 'open';
}

function resultsAvailableAt(task: Pick<TheoryAssessmentTask, 'publishedAt' | 'closesAt' | 'resultsPublishedAt'>, now: Date) {
  return task.publishedAt && task.closesAt <= now ? task.resultsPublishedAt ?? task.closesAt : null;
}

function roundResultsAvailableAt(
  attempt: { state: OwnRound['state']; endedAt: Date | null; participant: { revokedAt: Date | null; task: Pick<TheoryAssessmentTask, 'publishedAt' | 'closesAt' | 'resultsPublishedAt' | 'kind' | 'practiceFeedbackTiming'> } },
  now: Date,
) {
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

function formatQuestionStats(questionCount: number, practicalQuestionCount: number, hasEnvironmentQuestions: boolean): TaskQuestionStats {
  return {
    questionCount,
    practicalQuestionCount,
    hasEnvironmentQuestions,
    theoryQuestionCount: questionCount - practicalQuestionCount,
    category: !practicalQuestionCount ? 'theory' : practicalQuestionCount === questionCount ? 'practical' : 'mixed',
  };
}

function taskQuestionCounts(value: Prisma.JsonValue): TaskQuestionStats {
  const questions = Array.isArray(value) ? value : [];
  const practicalQuestionCount = questions.filter(question => question && typeof question === 'object' && !Array.isArray(question) && question.type === 'practical').length;
  const hasEnvironmentQuestions = questions.some(question => question && typeof question === 'object' && !Array.isArray(question) && question.type === 'practical' && !!(question.imageSource || question.templateSource));
  return formatQuestionStats(questions.length, practicalQuestionCount, hasEnvironmentQuestions);
}

async function loadTaskQuestionStats(tx: Tx, taskIds: string[]): Promise<Map<string, TaskQuestionStats>> {
  const uniqueIds = [...new Set(taskIds)];
  if (!uniqueIds.length) return new Map();
  const rows = await tx.$queryRaw<{ id: string; questionCount: number; practicalQuestionCount: number; hasEnvironmentQuestions: boolean }[]>`
    SELECT t.id,
      CASE WHEN jsonb_typeof(t.questions) = 'array' THEN jsonb_array_length(t.questions) ELSE 0 END::int AS "questionCount",
      COALESCE((SELECT count(*)::int FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.questions) = 'array' THEN t.questions ELSE '[]'::jsonb END) q
        WHERE jsonb_typeof(q) = 'object' AND q->>'type' = 'practical'), 0) AS "practicalQuestionCount",
      COALESCE((SELECT bool_or(jsonb_typeof(q) = 'object' AND q->>'type' = 'practical'
        AND (COALESCE(jsonb_typeof(q->'imageSource'), 'null') NOT IN ('null', 'boolean')
          OR COALESCE(jsonb_typeof(q->'templateSource'), 'null') NOT IN ('null', 'boolean')))
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.questions) = 'array' THEN t.questions ELSE '[]'::jsonb END) q), false) AS "hasEnvironmentQuestions"
    FROM "TheoryAssessmentTask" t WHERE t.id IN (${Prisma.join(uniqueIds)})`;
  return new Map(rows.map(row => [row.id, formatQuestionStats(row.questionCount, row.practicalQuestionCount, row.hasEnvironmentQuestions)]));
}

function taskView(
  task: TaskScalar & { questions?: Prisma.JsonValue },
  now: Date,
  participantCount: number,
  eligibleParticipantCount: number | null = null,
  stats?: TaskQuestionStats,
) {
  return {
    id: task.id, kind: task.kind, classId: task.classId, className: task.className, paperVersionId: task.paperVersionId, paperTitle: task.paperTitle,
    title: task.title, description: task.description, status: task.publishedAt ? 'published' : 'draft', phase: taskPhase(task, now),
    opensAt: task.opensAt, closesAt: task.closesAt, durationMinutes: task.durationMinutes, maxAttempts: task.maxAttempts, environmentLimit: task.environmentLimit,
    practiceFeedbackTiming: task.practiceFeedbackTiming, showPracticeExplanations: task.showPracticeExplanations,
    aggregation: task.aggregation, revision: task.revision, ...(stats ?? taskQuestionCounts(task.questions ?? [])),
    totalPoints: Number(task.totalPoints), participantCount, eligibleParticipantCount, publishedAt: task.publishedAt,
    resultsPublishedAt: resultsAvailableAt(task, now), serverNow: now,
  };
}

function learnerTaskView(task: LearnerTaskRow, now: Date, classDeadline: Date, stats: TaskQuestionStats, results?: RoundAvailability) {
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
    aggregation: task.aggregation, ...stats, totalPoints: Number(task.totalPoints),
    publishedAt: task.publishedAt, resultsPublishedAt: availableAt, resultStatus, serverNow: now, usedAttempts,
    practiceFeedbackTiming: task.practiceFeedbackTiming, showPracticeExplanations: task.showPracticeExplanations,
    activeAttemptId: !unavailableReason ? active?.id ?? null : null, canStart: !active && !unavailableReason, unavailableReason,
    availableSeconds: !active && !unavailableReason
      ? Math.floor((Math.min(task.closesAt.getTime(), classDeadline.getTime(),
        task.durationMinutes === null ? Infinity : now.getTime() + task.durationMinutes * 60_000) - now.getTime()) / 1000)
      : null,
  };
}

function answersView(attempt: Pick<Attempt, 'answers'>, judgments?: ReadonlyMap<string, boolean>) {
  return attempt.answers.map(({ questionId, selectedOptionIds, textAnswer, savedAt }) => {
    const correct = judgments?.get(questionId);
    return { questionId, selectedOptionIds, savedAt, ...(textAnswer === null ? {} : { textAnswer }),
      ...(correct === undefined ? {} : { correct }) };
  });
}

async function attemptView(
  tx: Tx,
  attempt: Attempt,
  now: Date,
  opts?: { questions?: FrozenQuestion[]; cloudWorkspaceId?: string | null },
) {
  const task = attempt.participant.task;
  const paper = attempt.paperSnapshot ?? task;
  const graded = scoredRound(attempt);
  const availableAt = roundResultsAvailableAt(attempt, now);
  const scoreStatus = attempt.state === 'abandoned' ? 'abandoned' : roundNeedsReview(attempt) ? 'needs_review'
    : graded != null ? availableAt ? 'published' : 'unpublished'
    : attempt.state !== 'in_progress' && availableAt ? 'grading' : 'not_graded';
  const showQuestions = attempt.state !== 'interrupted' && attempt.state !== 'abandoned' && attempt.result?.status !== 'failed';
  const questions = showQuestions ? (opts?.questions ?? frozenQuestions(paper.questions ?? [])) : [];
  const available = new Set<string>();
  const takingTask = attempt.state === 'in_progress' && now < attempt.deadline && !!task.publishedAt && !attempt.participant.revokedAt;
  if (takingTask && questions.some(q => q.imageSource || q.templateSource)) {
    const [imageIds, templateIds] = await Promise.all([
      availableTeachingImageQuestions(tx, task.classId, questions, opts?.cloudWorkspaceId),
      availablePublishedTemplateQuestions(tx, task.classId, questions, opts?.cloudWorkspaceId),
    ]);
    for (const id of imageIds) available.add(id);
    for (const id of templateIds) available.add(id);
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

function teacherResultView(
  attempt: TeacherResultRow & { participant: TeacherResultRow['participant'] & { task: Pick<TaskScalar, 'id' | 'publishedAt' | 'closesAt' | 'resultsPublishedAt' | 'kind' | 'practiceFeedbackTiming' | 'totalPoints'> } },
  now: Date,
) {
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

function resultItems(attempt: { result: { items: Prisma.JsonValue | null } | null }) {
  const items = attempt.result?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)
      || typeof item.questionId !== 'string' || typeof item.title !== 'string'
      || typeof item.score !== 'number' || typeof item.possiblePoints !== 'number') return [];
    return [{ questionId: item.questionId, title: item.title, score: item.score, possiblePoints: item.possiblePoints }];
  });
}

type PaperRecordMeta = { stems: Map<string, string>; explanations: Map<string, string> };

function extractPaperRecordMeta(task: Pick<TaskScalar, 'kind' | 'showPracticeExplanations'>, questions: Prisma.JsonValue): PaperRecordMeta {
  const explanations = learnerExplanations({ ...task, questions } as TheoryAssessmentTask);
  const stems = new Map<string, string>();
  if (Array.isArray(questions)) {
    for (const entry of questions) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.type !== 'practical'
        && typeof entry.id === 'string' && typeof entry.stem === 'string') {
        stems.set(entry.id, theoryStemPreview(entry.stem));
      }
    }
  }
  return { stems, explanations };
}

function publishedRecord(
  attempt: RecordAttempt,
  now: Date,
  aggregate?: { id: string; score: number },
  includeExplanations = false,
  metaCache?: Map<string, PaperRecordMeta>,
) {
  const { task } = attempt.participant;
  const paper = attempt.paperSnapshot ?? task;
  const cacheKey = `${task.id}:${attempt.paperRevision ?? 'task'}`;
  let meta = metaCache?.get(cacheKey);
  if (!meta) {
    meta = extractPaperRecordMeta(task, paper.questions ?? []);
    metaCache?.set(cacheKey, meta);
  }
  const items = resultItems(attempt);
  return {
    attemptId: attempt.id, taskId: task.id, kind: task.kind, taskTitle: task.title, className: task.className, number: attempt.number, state: attempt.state,
    endReason: attempt.endReason, score: Number(attempt.result!.score), totalPoints: Number(paper.totalPoints), aggregation: task.aggregation,
    aggregateScore: aggregate?.score ?? null, aggregateAttemptId: aggregate?.id ?? null, endedAt: attempt.endedAt,
    publishedAt: roundResultsAvailableAt(attempt, now), hasExplanations: meta.explanations.size > 0,
    items: items.map(item => {
      const stemPreview = meta!.stems.get(item.questionId);
      const learnerExplanation = includeExplanations ? meta!.explanations.get(item.questionId) : undefined;
      return { ...item, ...(stemPreview && { stemPreview }), ...(learnerExplanation && { learnerExplanation }) };
    }),
  };
}

function visibleLearnerRecords(userId: string, workspaceId: string | null, now: Date, kind?: TheoryTaskKind): Prisma.TheoryAssessmentAttemptWhereInput {
  return { userId, state: { in: ['submitted', 'auto_submitted'] }, result: { status: 'scored', score: { not: null } },
    participant: { revokedAt: null, task: { ...visibleScoreTasks(now), kind, class: { cloudWorkspaceId: workspaceId } } } };
}

type ReconcileSlot = {
  promise: Promise<void>;
  failed: boolean;
  finalizedIds: Set<string>;
  trailingById: Map<string, ReconcileSlot>;
};
const RECONCILE_CHUNK_SIZE = 500;

@Injectable()
export class TheoryAssessmentService {
  private readonly reconcileInFlight = new Map<string, ReconcileSlot>();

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
    return this.classes.authorizeClassAccess(request.adminUser, classId, this.workspace(request), [permission], tx, write);
  }

  private async lockTask(tx: Tx, taskId: string) {
    await tx.$queryRaw`SELECT "id" FROM "TheoryAssessmentTask" WHERE "id" = ${taskId} FOR UPDATE`;
  }

  private async teacherTask(tx: Tx, request: Request, taskId: string, permission: PermissionKey, write = false) {
    if (write) await this.lockTask(tx, taskId);
    const task = await tx.theoryAssessmentTask.findUnique({
      where: { id: taskId },
      select: { ...taskScalarSelect, _count: { select: { participants: true } } },
    });
    if (!task) throw new NotFoundException('未找到考核。');
    const auth = await this.verifyTeacher(tx, request, task.classId, permission, write);
    return { task, ...auth };
  }

  private async requireAnyTeacherPermission(tx: Tx, request: Request, classId: string, permissions: readonly PermissionKey[]) {
    try {
      await this.classes.authorizeClassAccess(request.adminUser, classId, this.workspace(request), permissions, tx, false);
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ForbiddenException) {
        throw new NotFoundException('未找到考核。');
      }
      throw error;
    }
  }

  private async paper(tx: Tx, request: Request, workspaceId: string, classId: string, paperVersionId: string, checkObjects?: CheckAttachmentObjects) {
    const version = await this.content.getPublishablePaperVersion(request, paperVersionId, workspaceId, classId, tx, checkObjects);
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
      const { task, target } = await this.teacherTask(tx, request, taskId, 'teaching.task.manage', true);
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
      }, select: { ...taskScalarSelect, ...(task.publishedAt ? {} : { questions: true }) } });
      if (task.publishedAt) {
        await storeAttemptPaper(tx, task.id);
      }
      if (task.publishedAt && (values.closesAt < task.closesAt || values.durationMinutes !== task.durationMinutes && values.durationMinutes !== null)) {
        // Wait for in-flight answer saves before fixing the effective time of the change.
        await tx.$queryRaw`SELECT id FROM "TheoryAssessmentAttempt" WHERE "taskId" = ${task.id}
          AND state = 'in_progress' ORDER BY id FOR UPDATE`;
        const effectiveAt = new Date();
        const cutoff = Prisma.sql`GREATEST(${effectiveAt}::timestamp, LEAST(${values.closesAt}::timestamp,
          "startedAt" + ${values.durationMinutes}::integer * interval '1 minute'))`;
        await tx.$executeRaw`UPDATE "TheoryAssessmentAttempt" SET deadline = ${cutoff}
          WHERE "taskId" = ${task.id} AND state = 'in_progress' AND deadline > ${cutoff}`;
      }
      const stats = task.publishedAt ? (await loadTaskQuestionStats(tx, [task.id])).get(task.id) : undefined;
      await recordPlatformAudit(tx, request, task.publishedAt ? 'theory_assessment_update_published' : 'theory_assessment_update_draft', task.id, {
        fromRevision: task.revision, revision: updated.revision, paperVersionId: updated.paperVersionId,
      }, 'theory_assessment');
      return taskView(updated, now, task._count.participants, null, stats);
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
        tx.theoryAssessmentTask.findMany({
          where, orderBy, skip, take,
          select: { ...taskScalarSelect, _count: { select: { participants: true } } },
        }),
        tx.theoryAssessmentTask.count({ where }),
      ]);
      const now = new Date();
      const rowIds = rows.map(row => row.id);
      const [counts, statsById] = rowIds.length ? await Promise.all([
        tx.theoryAssessmentParticipant.groupBy({
          by: ['taskId'], where: { taskId: { in: rowIds }, attempts: { some: {} } }, _count: { _all: true },
        }),
        loadTaskQuestionStats(tx, rowIds),
      ]) : [[], new Map<string, TaskQuestionStats>()];
      const startedCounts = new Map(counts.map(row => [row.taskId, row._count._all]));
      return {
        items: rows.map(row => ({
          ...taskView(row, now, row._count.participants, null, statsById.get(row.id)),
          startedParticipantCount: startedCounts.get(row.id) ?? 0,
        })),
        total, page, pageSize, serverNow: now,
      };
    });
  }

  async task(request: Request, taskId: string) {
    return this.transaction(async tx => {
      const task = await tx.theoryAssessmentTask.findUnique({
        where: { id: taskId },
        select: { ...taskScalarSelect, _count: { select: { participants: true } } },
      });
      if (!task) throw new NotFoundException('未找到考核。');
      const permissions: PermissionKey[] = [...rosterPermissions];
      if (task.publishedAt) permissions.push('teaching.grade.read', 'teaching.grade.publish');
      await this.requireAnyTeacherPermission(tx, request, task.classId, permissions);
      const now = new Date();
      const [statsById, eligibleCount] = await Promise.all([
        loadTaskQuestionStats(tx, [taskId]),
        task.publishedAt && task.kind === 'assessment'
          ? Promise.resolve(null)
          : this.eligibleParticipants(tx, task.classId, now).then(list => list.length),
      ]);
      const view = taskView(task, now, task._count.participants, eligibleCount, statsById.get(taskId));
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
    const learners = await readLearnerParticipation(tx, members.map(member => member.userId), now);
    return members.filter(member => {
      const learner = learners.get(member.userId);
      const enrollment = learner?.enrollmentForClass(classId);
      return Boolean(learner && !learner.issue && enrollment?.class.expiresAt && enrollment.class.expiresAt > now);
    }).map(member => ({ userId: member.userId, username: member.username! }));
  }

  async publishedPaper(request: Request, taskId: string) {
    return this.transaction(async tx => {
      const { task } = await this.teacherTask(tx, request, taskId, 'teaching.task.read');
      if (!task.publishedAt) throw new NotFoundException('任务尚未发布。');
      const row = await tx.theoryAssessmentTask.findUniqueOrThrow({ where: { id: taskId }, select: { questions: true } });
      return { title: task.paperTitle, versionId: task.paperVersionId, totalPoints: Number(task.totalPoints),
        questions: questionView(row.questions) };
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
      const startedUserIds = withGrades ? rows.filter(row => row._count.attempts > 0).map(row => row.userId) : [];
      const ranked = startedUserIds.length ? await this.aggregateRounds(tx, startedUserIds, [taskId], now) : [];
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
    return withVerifiedAttachmentObjects(check => this.transaction(async tx => {
      const { task, target } = await this.teacherTask(tx, request, taskId, 'teaching.task.manage', true);
      const now = new Date();
      if (task.publishedAt && task.revision === revision + 1) {
        const stats = (await loadTaskQuestionStats(tx, [taskId])).get(taskId);
        return taskView(task, now, task._count.participants, null, stats);
      }
      if (task.revision !== revision || task.publishedAt) throw new ConflictException('考核状态已变化，请重新加载。');
      const expiresAt = target.expiresAt ? new Date(target.expiresAt) : null;
      if (task.closesAt <= now || !expiresAt || expiresAt <= now || expiresAt <= task.opensAt) {
        throw new ConflictException('考核窗口或班级有效期已变化。');
      }
      const paper = await this.paper(tx, request, target.cloudWorkspaceId!, task.classId, task.paperVersionId, check);
      const participants = (await this.eligibleParticipants(tx, task.classId, now)).map(member => ({ taskId, ...member }));
      if (!participants.length) throw new ConflictException('当前班级没有符合参加资格的学员。');
      if (task.kind === 'assessment') await tx.theoryAssessmentParticipant.createMany({ data: participants });
      const published = await tx.theoryAssessmentTask.update({ where: { id: taskId }, data: {
        ...paper, className: target.name, publishedAt: now, revision: { increment: 1 },
      }, select: { ...taskScalarSelect, questions: true } });
      await storeAttemptPaper(tx, taskId);
      await recordPlatformAudit(tx, request, 'theory_assessment_publish', taskId, {
        participants: participants.length, scoringVersion: paper.scoringVersion,
      }, 'theory_assessment');
      return taskView(published, now, task.kind === 'assessment' ? participants.length : 0, task.kind === 'practice' ? participants.length : null);
    }), this.content.storageForFile);
  }

  private async learnerAccessWithMap(tx: Tx, request: Request, now: Date) {
    const userId = request.adminUser.id;
    const learners = await readLearnerParticipation(tx, [userId], now);
    const learner = learners.get(userId);
    const active = learner?.enrollments.find(e => e.class.expiresAt && e.class.expiresAt > now) ?? learner?.current;
    if (!learner || learner.issue || !active?.class.expiresAt || !active.class.cloudWorkspaceId) {
      throw new ForbiddenException('当前账号或班级无有效考核资格。');
    }
    return { current: { ...active.class, username: active.username }, learners, learner };
  }

  private async learnerAccess(tx: Tx, request: Request, now: Date) {
    return (await this.learnerAccessWithMap(tx, request, now)).current;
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
      const { current, learner } = await this.learnerAccessWithMap(tx, request, now);
      const bounds = await scheduleBounds(tx, window);
      const phaseMatch = phase === 'scheduled' ? { opensAt: { gt: now }, closesAt: { gt: now } }
        : phase === 'open' ? { opensAt: { lte: now }, closesAt: { gt: now } }
        : phase === 'ended' ? { closesAt: { lte: now } } : {};
      const userId = request.adminUser.id;
      const practiceClassIds = learner.enrollments
        .filter(e => Boolean(e.username) && e.class.cloudWorkspaceId === current.cloudWorkspaceId)
        .map(e => e.classId);
      const where: Prisma.TheoryAssessmentTaskWhereInput = { publishedAt: { not: null }, kind,
        ...(kind === 'practice' ? { classId: { in: practiceClassIds }, participants: { none: { userId, revokedAt: { not: null } } } }
          : { participants: { some: { userId } } }),
        class: { cloudWorkspaceId: current.cloudWorkspaceId },
        AND: [phaseMatch, ...(bounds ? [{ opensAt: { lt: bounds.last }, closesAt: { gt: bounds.first } }] : [])],
        ...(search ? { title: { contains: search.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } } : {}) };
      const [rows, total] = await Promise.all([
        tx.theoryAssessmentTask.findMany({ where, orderBy: [{ opensAt: 'desc' }, { id: 'asc' }], skip, take, select: learnerTaskSelect(userId) }),
        tx.theoryAssessmentTask.count({ where }),
      ]);
      const [results, statsById] = await Promise.all([
        this.roundAvailability(tx, rows, userId, now),
        loadTaskQuestionStats(tx, rows.map(row => row.id)),
      ]);
      return {
        items: rows.map(row => {
          const matched = learner.enrollmentForClass(row.classId);
          const classDeadline = matched ? (matched.class.expiresAt ?? new Date(0)) : current.expiresAt!;
          return learnerTaskView(row, now, classDeadline, statsById.get(row.id) ?? formatQuestionStats(0, 0, false), results.get(row.id));
        }),
        total, page, pageSize, serverNow: now,
      };
    });
  }

  async learnerTask(request: Request, taskId: string) {
    return this.transaction(async tx => {
      const now = new Date();
      const { current, learner } = await this.learnerAccessWithMap(tx, request, now);
      const userId = request.adminUser.id;
      const task = await tx.theoryAssessmentTask.findUnique({ where: { id: taskId }, select: learnerTaskSelect(userId) });
      const matched = task ? learner.enrollmentForClass(task.classId) : undefined;
      if (!task?.publishedAt || (task.kind === 'practice'
        ? !matched || !matched.username || task.participants[0]?.revokedAt
        : !task.participants.length)) throw new NotFoundException('未找到可参加的任务。');
      await this.assertTaskWorkspace(tx, task, current.cloudWorkspaceId);
      const [results, statsById] = await Promise.all([
        this.roundAvailability(tx, [task], userId, now),
        loadTaskQuestionStats(tx, [task.id]),
      ]);
      const classDeadline = matched ? (matched.class.expiresAt ?? new Date(0)) : current.expiresAt!;
      return learnerTaskView(task, now, classDeadline, statsById.get(task.id) ?? formatQuestionStats(0, 0, false), results.get(task.id));
    });
  }

  private async assertTaskWorkspace(tx: Tx, task: Pick<TaskScalar, 'classId'>, workspaceId: string | null) {
    const target = await tx.teachingClass.findUnique({
      where: { id: task.classId },
      select: { id: true, deletedAt: true, cloudWorkspaceId: true },
    });
    if (!target || !workspaceId || target.cloudWorkspaceId !== workspaceId) throw new NotFoundException('未找到可参加的考核。');
    return target;
  }

  private async hydrateLegacyAttemptQuestions(tx: Tx, attempt: Attempt): Promise<Attempt> {
    if (attempt.paperSnapshot || attempt.participant.task.questions !== undefined) return attempt;
    const row = await tx.theoryAssessmentTask.findUnique({ where: { id: attempt.taskId }, select: { questions: true } });
    return {
      ...attempt,
      participant: { ...attempt.participant, task: { ...attempt.participant.task, questions: row?.questions ?? [] } },
    };
  }

  private async readAttemptOrNull(tx: Tx, attemptId: string): Promise<Attempt | null> {
    const attempt = await tx.theoryAssessmentAttempt.findUnique({ where: { id: attemptId }, select: attemptSelect });
    if (!attempt) return null;
    return this.hydrateLegacyAttemptQuestions(tx, attempt);
  }

  private async readAttempt(tx: Tx, attemptId: string): Promise<Attempt> {
    const attempt = await this.readAttemptOrNull(tx, attemptId);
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
      const access = await this.learnerAccessWithMap(tx, request, new Date());
      const { current, learner } = access;
      await tx.$queryRaw`SELECT id FROM "TheoryAssessmentTask" WHERE id = ${taskId} FOR SHARE`;
      const task = await tx.theoryAssessmentTask.findUnique({ where: { id: taskId }, select: taskScalarSelect });
      const matched = task ? learner.enrollmentForClass(task.classId) : undefined;
      if (!task?.publishedAt || task.kind === 'practice' && (!matched || !matched.username)) {
        throw new NotFoundException('未找到可参加的任务。');
      }
      if (restart && task.kind !== 'practice') throw new ConflictException('只有练习允许重新开始当前作答。');
      const originalClass = await this.assertTaskWorkspace(tx, task, current.cloudWorkspaceId);
      if (task.kind === 'practice') {
        if (originalClass.deletedAt) throw new NotFoundException('未找到可参加的任务。');
        const hasSeat = await tx.theoryAssessmentParticipant.findUnique({ where: { taskId_userId: { taskId, userId } }, select: { taskId: true } });
        if (!hasSeat && !restart) {
          if (taskPhase(task, new Date()) !== 'open') throw new ConflictException('当前时间不在练习开放窗口内。');
          await tx.theoryAssessmentParticipant.createMany({ data: { taskId, userId, username: matched!.username! }, skipDuplicates: true });
        }
      }
      const seat = await this.participant(tx, taskId, userId, true);
      if (seat.revokedAt || originalClass.deletedAt) throw new ConflictException('该任务资格已失效。');
      const previous = await tx.theoryAssessmentStartRequest.findUnique({ where: { taskId_userId_operationId: { taskId, userId, operationId } } });
      const active = seat.attempts[0];
      if (previous && previous.replacesAttemptId !== (restart?.attemptId ?? null)) throw new ConflictException('请求编号已用于另一轮作答。');
      if (!previous && restart && active?.id !== restart.attemptId) throw new ConflictException('当前练习已变化，请刷新后继续。');
      const attemptId = previous?.attemptId ?? active?.id;
      if (attemptId) await this.lockAttempt(tx, attemptId);
      const now = new Date();
      const evaluated = access.learner.evaluateAt(now);
      const bulkLearners = new Map<string, LearnerParticipationSnapshot>([
        [userId, { ...access.learner, ...evaluated }],
      ]);
      const bulk = { learners: bulkLearners, classes: new Map([[originalClass.id, originalClass]]) };
      const taskClassExpiry = matched ? matched.class.expiresAt : current.expiresAt;
      if (attemptId) {
        const refreshed = await this.settle(tx, await this.readAttempt(tx, attemptId), now, bulk);
        if (previous) return attemptView(tx, refreshed, now, { cloudWorkspaceId: originalClass.cloudWorkspaceId });
        if (restart && refreshed.state === 'auto_submitted' && (taskPhase(task, now) !== 'open' || !taskClassExpiry || taskClassExpiry <= now)) {
          await tx.theoryAssessmentStartRequest.create({ data: { taskId, userId, operationId, attemptId, replacesAttemptId: restart.attemptId } });
          return attemptView(tx, refreshed, now, { cloudWorkspaceId: originalClass.cloudWorkspaceId });
        }
        if (restart && refreshed.state !== 'auto_submitted') {
          if (taskPhase(task, now) !== 'open' || refreshed.state !== 'in_progress' || refreshed.revision !== restart.revision) {
            throw new ConflictException('当前练习已变化，请刷新后继续。');
          }
          await tx.theoryAssessmentAttempt.update({ where: { id: refreshed.id }, data: {
            state: 'abandoned', endedAt: now, endReason: 'practice_abandoned', environmentCloseRequestedAt: now, revision: { increment: 1 },
          } });
        } else if (task.kind === 'assessment' || refreshed.state === 'in_progress' || taskPhase(task, now) !== 'open') {
          await tx.theoryAssessmentStartRequest.create({ data: { taskId, userId, operationId, attemptId: refreshed.id } });
          return attemptView(tx, refreshed, now, { cloudWorkspaceId: originalClass.cloudWorkspaceId });
        }
      }
      if (!taskClassExpiry || taskClassExpiry <= now) throw new ForbiddenException('当前班级已到期。');
      if (taskPhase(task, now) !== 'open') throw new ConflictException('当前时间不在任务开放窗口内。');
      if (task.maxAttempts !== null && seat._count.attempts >= task.maxAttempts) throw new ConflictException('已用完本考核的作答次数。');
      const durationDeadline = task.durationMinutes === null ? Infinity : now.getTime() + task.durationMinutes * 60000;
      const deadline = new Date(Math.min(durationDeadline, taskClassExpiry.getTime(), task.closesAt.getTime()));
      await storeAttemptPaper(tx, taskId, task.revision);
      const created = await tx.theoryAssessmentAttempt.create({
        data: {
          id: randomUUID(), taskId, userId, number: seat._count.attempts + 1, startedAt: now, deadline, paperRevision: task.revision,
        },
        select: {
          id: true, taskId: true, userId: true, number: true, state: true, revision: true,
          startedAt: true, deadline: true, endedAt: true, endReason: true, paperRevision: true, environmentCloseRequestedAt: true,
          paperSnapshot: true,
        },
      });
      await tx.theoryAssessmentStartRequest.create({ data: { taskId, userId, operationId, attemptId: created.id, replacesAttemptId: restart?.attemptId } });
      const attempt: Attempt = {
        ...created,
        answers: [],
        result: null,
        participant: { taskId, userId, username: seat.username, revokedAt: seat.revokedAt, task },
      };
      return attemptView(tx, attempt, now, { cloudWorkspaceId: originalClass.cloudWorkspaceId });
    });
  }

  private async settle(tx: Tx, attempt: Attempt, now: Date,
    bulk?: { learners: Map<string, LearnerParticipationSnapshot>;
      classes: Map<string, { id: string; deletedAt: Date | null; cloudWorkspaceId: string | null }> }) {
    if (attempt.state !== 'in_progress') return attempt;
    const { revokedAt, task } = attempt.participant;
    if (attempt.endReason === 'practice_membership_changed') {
      return this.finalize(tx, attempt, 'interrupted', attempt.endReason, attempt.deadline);
    }
    if (revokedAt) return this.finalize(tx, attempt, 'interrupted', 'eligibility_revoked', now);
    const learner = (bulk?.learners ?? await readLearnerParticipation(tx, [attempt.userId], now)).get(attempt.userId);
    const target = bulk ? bulk.classes.get(task.classId) : await tx.teachingClass.findUnique({
      where: { id: task.classId }, select: { id: true, deletedAt: true, cloudWorkspaceId: true },
    });
    const matched = learner?.enrollmentForClass(task.classId);
    const sameWorkspaceEnrollment = matched
      ?? learner?.enrollments.find(e => e.class.cloudWorkspaceId === target?.cloudWorkspaceId && e.class.expiresAt && e.class.expiresAt > now)
      ?? learner?.enrollments.find(e => e.class.cloudWorkspaceId === target?.cloudWorkspaceId);
    if (!target || target.deletedAt || !sameWorkspaceEnrollment || sameWorkspaceEnrollment.class.cloudWorkspaceId !== target.cloudWorkspaceId) {
      return this.finalize(tx, attempt, 'interrupted', 'class_unavailable', now);
    }
    if (task.kind === 'practice' && !matched) {
      return this.finalize(tx, attempt, 'interrupted', 'practice_membership_changed', now);
    }
    const classExpiry = (matched ?? sameWorkspaceEnrollment).class.expiresAt;
    const currentDeadline = classExpiry && classExpiry < task.closesAt ? classExpiry : task.closesAt;
    if (learner!.issue && !learner!.classOwnedExpiry) return this.finalize(tx, attempt, 'interrupted', 'account_unavailable', now);
    if (currentDeadline < attempt.deadline) {
      await tx.theoryAssessmentAttempt.update({ where: { id: attempt.id }, data: { deadline: currentDeadline }, select: { id: true } });
      attempt = { ...attempt, deadline: currentDeadline };
    }
    if (attempt.deadline <= now) return this.finalize(tx, attempt, 'auto_submitted', 'deadline', attempt.deadline);
    return attempt;
  }

  private async finalize(
    tx: Tx,
    attempt: Attempt,
    state: 'submitted' | 'auto_submitted' | 'interrupted',
    reason: string,
    endedAt: Date,
    parsedQuestions?: FrozenQuestion[],
  ): Promise<Attempt> {
    let result: { status: string; score?: number; items?: Prisma.InputJsonValue } = { status: 'needs_review' };
    if (state !== 'interrupted') {
      try {
        const paper = attempt.paperSnapshot ?? attempt.participant.task;
        const questions = parsedQuestions ?? frozenQuestions(paper.questions ?? []);
        result = { status: 'scored', ...scoreParsedAttempt(paper.scoringVersion, questions, attempt.answers) };
      } catch {
        result = { status: 'failed' };
      }
    }
    const closeRequestedAt = new Date();
    const updated = await tx.theoryAssessmentAttempt.update({
      where: { id: attempt.id },
      data: {
        state, endedAt, endReason: reason, environmentCloseRequestedAt: closeRequestedAt, revision: { increment: 1 }, result: { create: result },
      },
      select: { revision: true, environmentCloseRequestedAt: true, result: true },
    });
    return {
      ...attempt,
      state,
      endedAt,
      endReason: reason,
      environmentCloseRequestedAt: updated.environmentCloseRequestedAt,
      revision: updated.revision,
      result: updated.result,
    };
  }

  private async ownAttempt(tx: Tx, request: Request, attemptId: string) {
    const [owned] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "TheoryAssessmentAttempt" WHERE "id" = ${attemptId} AND "userId" = ${request.adminUser.id} FOR UPDATE`;
    if (!owned) throw new NotFoundException('未找到该轮作答。');
    const now = new Date();
    const [access, attempt] = await Promise.all([
      this.learnerAccessWithMap(tx, request, now),
      this.readAttemptOrNull(tx, attemptId),
    ]);
    if (!attempt) throw new NotFoundException('未找到该轮作答。');
    const originalClass = await this.assertTaskWorkspace(tx, attempt.participant.task, access.current.cloudWorkspaceId);
    if (attempt.participant.revokedAt && attempt.state !== 'interrupted') throw new NotFoundException('该轮作答已失去查看资格。');
    const bulk = { learners: access.learners, classes: new Map([[originalClass.id, originalClass]]) };
    return { attempt: await this.settle(tx, attempt, now, bulk), now, cloudWorkspaceId: originalClass.cloudWorkspaceId };
  }

  async attempt(request: Request, attemptId: string) {
    return this.transaction(async tx => {
      const { attempt, now, cloudWorkspaceId } = await this.ownAttempt(tx, request, attemptId);
      return attemptView(tx, attempt, now, { cloudWorkspaceId });
    });
  }

  async attachment(request: Request, attemptId: string, questionId: string, attachmentId: string) {
    const file = await this.transaction(async tx => {
      const { attempt, cloudWorkspaceId } = await this.ownAttempt(tx, request, attemptId);
      if (attempt.state !== 'in_progress' || attempt.participant.revokedAt) return null;
      const task = attempt.participant.task;
      const question = frozenQuestions((attempt.paperSnapshot ?? task).questions ?? []).find(item => item.id === questionId && item.type === 'practical');
      if (!question?.attachments?.some(file => file.id === attachmentId)) return null;
      if (!cloudWorkspaceId) return null;
      return tx.teachingQuestionAttachment.findFirst({
        where: { id: attachmentId, cloudWorkspaceId, linkedAt: { not: null } },
        select: { ...attachmentSelect, ...objectSelect },
      });
    });
    if (!file) return null;
    const { stream } = await openSavedAttachmentStream(file, this.content.storageForFile);
    return { ...file, stream };
  }

  async save(request: Request, attemptId: string, questionId: string, expected: unknown, selection: unknown, textAnswer?: unknown) {
    const revision = boundedInteger(expected, 2147483647, '作答版本无效。');
    return this.transaction(async tx => {
      const { attempt, now, cloudWorkspaceId } = await this.ownAttempt(tx, request, attemptId);
      if (attempt.state !== 'in_progress') return attemptView(tx, attempt, now, { cloudWorkspaceId });
      const questions = frozenQuestions((attempt.paperSnapshot ?? attempt.participant.task).questions ?? []);
      const question = questions.find(item => item.type !== 'practical' && item.id === questionId);
      const practical = questions.some(item => item.subquestions?.some(child => subquestionAnswerId(item.id, child.id) === questionId));
      if (practical && (selection !== undefined || textAnswer !== '' && !isPracticalAnswer(textAnswer))) {
        throw new BadRequestException('请填写有效的小题答案。');
      }
      if (!practical && textAnswer !== undefined) throw new BadRequestException('请选择该题有效的选项。');
      if (!question && !practical) throw new NotFoundException('未找到该轮试卷中的题目。');
      const selectedOptionIds = question ? selectedOptions(question, selection) : [];
      const answer = practical ? textAnswer as string : null;
      const previous = attempt.answers.find(item => item.questionId === questionId);
      if (previous && previous.textAnswer === answer && selectedOptionIds.join('\0') === previous.selectedOptionIds.join('\0')) {
        return attemptView(tx, attempt, now, { questions, cloudWorkspaceId });
      }
      if (revision !== attempt.revision) throw new ConflictException('作答已在另一页面更新，请重新载入。');
      const value = { selectedOptionIds, textAnswer: answer, savedAt: now };
      const updated = await tx.theoryAssessmentAttempt.update({
        where: { id: attempt.id },
        data: {
          revision: { increment: 1 },
          answers: { upsert: { where: { attemptId_questionId: { attemptId, questionId } },
            create: { questionId, ...value }, update: value } },
        },
        select: { revision: true },
      });
      const savedEntry = { attemptId: attempt.id, questionId, ...value };
      const nextAnswers = previous
        ? attempt.answers.map(item => (item.questionId === questionId ? savedEntry : item))
        : [...attempt.answers, savedEntry];
      return attemptView(tx, { ...attempt, revision: updated.revision, answers: nextAnswers }, now, { questions, cloudWorkspaceId });
    });
  }

  async submit(request: Request, attemptId: string, expected: unknown) {
    const revision = boundedInteger(expected, 2147483647, '作答版本无效。');
    return this.transaction(async tx => {
      const { attempt, now, cloudWorkspaceId } = await this.ownAttempt(tx, request, attemptId);
      if (attempt.state !== 'in_progress') return attemptView(tx, attempt, now, { cloudWorkspaceId });
      if (revision !== attempt.revision) throw new ConflictException('有更新的已保存答案，请重新载入后交卷。');
      return attemptView(tx, await this.finalize(tx, attempt, 'submitted', 'manual_submit', now), now, { cloudWorkspaceId });
    });
  }

  async results(request: Request, taskId: string, query: Query) {
    const { page, pageSize, take, skip } = pagination(query);
    return this.transaction(async tx => {
      const { task } = await this.teacherTask(tx, request, taskId, 'teaching.grade.read');
      const [rows, total] = await Promise.all([
        tx.theoryAssessmentAttempt.findMany({ where: { taskId }, orderBy: [{ startedAt: 'desc' }, { id: 'asc' }], skip, take, select: teacherResultSelect }),
        tx.theoryAssessmentAttempt.count({ where: { taskId } }),
      ]);
      const now = new Date();
      return {
        items: rows.map(row => teacherResultView({ ...row, participant: { ...row.participant, task } }, now)),
        total, page, pageSize, serverNow: now,
      };
    });
  }

  async result(request: Request, taskId: string, attemptId: string) {
    return this.transaction(async tx => {
      await this.teacherTask(tx, request, taskId, 'teaching.grade.read');
      const attempt = await this.readAttempt(tx, attemptId);
      if (attempt.taskId !== taskId) throw new NotFoundException('未找到该轮作答。');
      let questions: ReturnType<typeof questionView> = [];
      try {
        questions = questionView((attempt.paperSnapshot ?? attempt.participant.task).questions ?? []);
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
      const { task } = await this.teacherTask(tx, request, taskId, 'teaching.grade.publish', true);
      const now = new Date();
      const matchesRevision = task.revision === revision || task.resultsPublishedAt !== null && task.revision === revision + 1;
      if (!matchesRevision || !resultsAvailableAt(task, now)) {
        throw new ConflictException('任务未结束或版本已变化，请刷新后核验。');
      }
      const stats = (await loadTaskQuestionStats(tx, [taskId])).get(taskId);
      return taskView(task, now, task._count.participants, null, stats);
    });
  }

  async revoke(request: Request, taskId: string, userId: string, expected: unknown) {
    const revision = boundedInteger(expected, 2147483647, '任务版本无效。');
    return this.transaction(async tx => {
      const { task } = await this.teacherTask(tx, request, taskId, 'teaching.task.manage', true);
      if (task.kind === 'practice') throw new ConflictException('练习参加资格按当前班级关系确定。');
      const seat = await this.participant(tx, taskId, userId, true);
      const now = new Date();
      if (seat.revokedAt && task.revision === revision + 1) {
        const stats = (await loadTaskQuestionStats(tx, [taskId])).get(taskId);
        return taskView(task, now, task._count.participants, null, stats);
      }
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
      const updated = await tx.theoryAssessmentTask.update({
        where: { id: taskId }, data: { revision: { increment: 1 } }, select: taskScalarSelect,
      });
      await storeAttemptPaper(tx, taskId);
      const stats = (await loadTaskQuestionStats(tx, [taskId])).get(taskId);
      await recordPlatformAudit(tx, request, 'theory_assessment_revoke_participant', taskId, { userId }, 'theory_assessment');
      return taskView(updated, now, task._count.participants, null, stats);
    });
  }

  private async hydrateLegacyRecordQuestions(tx: Tx, rows: RecordAttempt[]): Promise<RecordAttempt[]> {
    const legacyTaskIds = [...new Set(rows.filter(row => !row.paperSnapshot).map(row => row.taskId))];
    if (!legacyTaskIds.length) return rows;
    const legacyTasks = await tx.theoryAssessmentTask.findMany({
      where: { id: { in: legacyTaskIds } }, select: { id: true, questions: true },
    });
    const questionsByTask = new Map(legacyTasks.map(row => [row.id, row.questions]));
    return rows.map(row => (row.paperSnapshot ? row : {
      ...row,
      participant: { ...row.participant, task: { ...row.participant.task, questions: questionsByTask.get(row.taskId) ?? [] } },
    }));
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
      const [rawRows, total, nextTask, recentlyClosed] = await Promise.all([
        tx.theoryAssessmentAttempt.findMany({ where, orderBy: [{ endedAt: 'desc' }, { id: 'asc' }], skip, take, select: recordSelect }),
        tx.theoryAssessmentAttempt.count({ where }),
        tx.theoryAssessmentTask.findFirst({ where: { ...eligibleTask, practiceFeedbackTiming: 'after_close', closesAt: { gt: now },
          participants: { some: { userId, revokedAt: null, attempts: { some: {} } } },
        }, select: { closesAt: true }, orderBy: { closesAt: 'asc' } }),
        tx.theoryAssessmentTask.findFirst({ where: { ...eligibleTask, closesAt: { gt: cutoff, lte: now },
          participants: { some: { userId, revokedAt: null, attempts: { some: { state: 'in_progress' } } } },
        }, select: { closesAt: true }, orderBy: { closesAt: 'desc' } }),
      ]);
      const [rows, aggregates] = await Promise.all([
        this.hydrateLegacyRecordQuestions(tx, rawRows),
        this.recordAggregates(tx, userId, [...new Set(rawRows.map(row => row.taskId))], now),
      ]);
      let nextCheckAt = nextTask?.closesAt ?? null;
      if (recentlyClosed) {
        const retryAt = new Date(Math.min(now.getTime() + 2000, recentlyClosed.closesAt.getTime() + gradingRetryWindow));
        if (!nextCheckAt || retryAt < nextCheckAt) nextCheckAt = retryAt;
      }
      const metaCache = new Map<string, PaperRecordMeta>();
      return {
        items: rows.map(row => publishedRecord(row, now, aggregates.get(row.taskId), false, metaCache)),
        total, page, pageSize, serverNow: now, nextCheckAt,
      };
    }, Prisma.TransactionIsolationLevel.RepeatableRead);
  }

  async record(request: Request, attemptId: string) {
    return this.transaction(async tx => {
      const now = new Date();
      const current = await this.learnerAccess(tx, request, now);
      const userId = request.adminUser.id;
      const rawAttempt = await tx.theoryAssessmentAttempt.findFirst({
        where: { ...visibleLearnerRecords(userId, current.cloudWorkspaceId, now), id: attemptId }, select: recordSelect,
      });
      if (!rawAttempt) throw new NotFoundException('未找到可查看的成绩。');
      const [[attempt], aggregates] = await Promise.all([
        this.hydrateLegacyRecordQuestions(tx, [rawAttempt]),
        this.recordAggregates(tx, userId, [rawAttempt.taskId], now),
      ]);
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

  private async executeReconcileBatch(uniqueIds: string[]): Promise<{ processed: number; finalizedIds: Set<string> }> {
    if (!uniqueIds.length) return { processed: 0, finalizedIds: new Set() };
    return this.transaction(async tx => {
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "TheoryAssessmentAttempt"
        WHERE "id" IN (${Prisma.join(uniqueIds)}) AND "state" = 'in_progress' ORDER BY "id" FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return { processed: 0, finalizedIds: new Set<string>() };
      const lockedIds = locked.map(row => row.id);
      const attempts = await tx.theoryAssessmentAttempt.findMany({
        where: { id: { in: lockedIds } },
        select: {
          id: true, taskId: true, userId: true, state: true, deadline: true, endReason: true, paperRevision: true,
          participant: { select: { revokedAt: true } },
          answers: { select: { questionId: true, selectedOptionIds: true, textAnswer: true } },
        },
      });
      if (!attempts.length) return { processed: 0, finalizedIds: new Set<string>() };

      const now = new Date();
      const taskIds = [...new Set(attempts.map(attempt => attempt.taskId))];
      const userIds = [...new Set(attempts.map(attempt => attempt.userId))];
      const legacyTaskIds = [...new Set(attempts.filter(attempt => attempt.paperRevision === null).map(attempt => attempt.taskId))];
      const snapshotPairMap = new Map<string, { taskId: string; revision: number }>();
      for (const attempt of attempts) {
        if (attempt.paperRevision !== null) {
          snapshotPairMap.set(`${attempt.taskId}:${attempt.paperRevision}`, { taskId: attempt.taskId, revision: attempt.paperRevision });
        }
      }
      const snapshotPairs = [...snapshotPairMap.values()];

      const [tasks, snapshots, legacyQuestions, learners] = await Promise.all([
        tx.theoryAssessmentTask.findMany({
          where: { id: { in: taskIds } },
          select: { id: true, classId: true, kind: true, closesAt: true, scoringVersion: true },
        }),
        snapshotPairs.length
          ? tx.theoryAssessmentPaperSnapshot.findMany({
              where: { OR: snapshotPairs.map(pair => ({ taskId: pair.taskId, revision: pair.revision })) },
              select: { taskId: true, revision: true, scoringVersion: true, questions: true },
            })
          : Promise.resolve([]),
        legacyTaskIds.length
          ? tx.theoryAssessmentTask.findMany({
              where: { id: { in: legacyTaskIds } },
              select: { id: true, questions: true },
            })
          : Promise.resolve([]),
        readLearnerParticipation(tx, userIds, now),
      ]);

      const classIds = [...new Set(tasks.map(task => task.classId))];
      const originalClasses = classIds.length
        ? await tx.teachingClass.findMany({
            where: { id: { in: classIds } },
            select: { id: true, deletedAt: true, cloudWorkspaceId: true },
          })
        : [];

      const tasksById = new Map(tasks.map(task => [task.id, task]));
      const snapshotsByKey = new Map(snapshots.map(snap => [`${snap.taskId}:${snap.revision}`, snap]));
      const legacyQuestionsByTask = new Map(legacyQuestions.map(task => [task.id, task.questions]));
      const classesById = new Map(originalClasses.map(row => [row.id, row]));
      const parsedPapers = new Map<string, { ok: true; questions: FrozenQuestion[]; scoringVersion: string } | { ok: false }>();

      const resolveParsedPaper = (taskId: string, paperRevision: number | null) => {
        const key = `${taskId}:${paperRevision ?? 'task'}`;
        const cached = parsedPapers.get(key);
        if (cached) return cached;
        const snap = paperRevision !== null ? snapshotsByKey.get(key) : undefined;
        const task = tasksById.get(taskId);
        const scoringVersion = snap?.scoringVersion ?? task?.scoringVersion ?? '';
        const rawQuestions = snap ? snap.questions : legacyQuestionsByTask.get(taskId);
        try {
          const entry = { ok: true as const, questions: frozenQuestions(rawQuestions ?? []), scoringVersion };
          parsedPapers.set(key, entry);
          return entry;
        } catch {
          const entry = { ok: false as const };
          parsedPapers.set(key, entry);
          return entry;
        }
      };

      const toCapDeadline: Array<{ id: string; deadline: Date }> = [];
      const toFinalize: Array<{
        id: string;
        state: 'auto_submitted' | 'interrupted';
        deadline: Date;
        endedAt: Date;
        endReason: string;
        result: { status: string; score?: number; items?: Prisma.InputJsonValue };
      }> = [];

      for (const attempt of attempts) {
        if (attempt.state !== 'in_progress') continue;
        const task = tasksById.get(attempt.taskId);
        if (!task) continue;

        if (attempt.endReason === 'practice_membership_changed') {
          toFinalize.push({
            id: attempt.id, state: 'interrupted', deadline: attempt.deadline, endedAt: attempt.deadline,
            endReason: attempt.endReason, result: { status: 'needs_review' },
          });
          continue;
        }
        if (attempt.participant.revokedAt) {
          toFinalize.push({
            id: attempt.id, state: 'interrupted', deadline: attempt.deadline, endedAt: now,
            endReason: 'eligibility_revoked', result: { status: 'needs_review' },
          });
          continue;
        }
        const learner = learners.get(attempt.userId);
        const target = classesById.get(task.classId);
        const matched = learner?.enrollmentForClass(task.classId);
        const sameWorkspaceEnrollment = matched
          ?? learner?.enrollments.find(e => e.class.cloudWorkspaceId === target?.cloudWorkspaceId && e.class.expiresAt && e.class.expiresAt > now)
          ?? learner?.enrollments.find(e => e.class.cloudWorkspaceId === target?.cloudWorkspaceId);
        if (!target || target.deletedAt || !sameWorkspaceEnrollment || sameWorkspaceEnrollment.class.cloudWorkspaceId !== target.cloudWorkspaceId) {
          toFinalize.push({
            id: attempt.id, state: 'interrupted', deadline: attempt.deadline, endedAt: now,
            endReason: 'class_unavailable', result: { status: 'needs_review' },
          });
          continue;
        }
        if (task.kind === 'practice' && !matched) {
          toFinalize.push({
            id: attempt.id, state: 'interrupted', deadline: attempt.deadline, endedAt: now,
            endReason: 'practice_membership_changed', result: { status: 'needs_review' },
          });
          continue;
        }
        if (learner!.issue && !learner!.classOwnedExpiry) {
          toFinalize.push({
            id: attempt.id, state: 'interrupted', deadline: attempt.deadline, endedAt: now,
            endReason: 'account_unavailable', result: { status: 'needs_review' },
          });
          continue;
        }

        const classExpiry = (matched ?? sameWorkspaceEnrollment).class.expiresAt;
        const currentDeadline = classExpiry && classExpiry < task.closesAt ? classExpiry : task.closesAt;
        const effectiveDeadline = currentDeadline < attempt.deadline ? currentDeadline : attempt.deadline;

        if (effectiveDeadline <= now) {
          let result: { status: string; score?: number; items?: Prisma.InputJsonValue } = { status: 'failed' };
          const paper = resolveParsedPaper(attempt.taskId, attempt.paperRevision);
          if (paper.ok) {
            try {
              result = { status: 'scored', ...scoreParsedAttempt(paper.scoringVersion, paper.questions, attempt.answers) };
            } catch {
              result = { status: 'failed' };
            }
          }
          toFinalize.push({
            id: attempt.id, state: 'auto_submitted', deadline: effectiveDeadline, endedAt: effectiveDeadline,
            endReason: 'deadline', result,
          });
        } else if (effectiveDeadline < attempt.deadline) {
          toCapDeadline.push({ id: attempt.id, deadline: effectiveDeadline });
        }
      }

      if (toCapDeadline.length) {
        const capValues = toCapDeadline.map(row => Prisma.sql`(${row.id}, ${row.deadline}::timestamp)`);
        await tx.$executeRaw`
          UPDATE "TheoryAssessmentAttempt" AS a
          SET "deadline" = v."deadline"
          FROM (VALUES ${Prisma.join(capValues)}) AS v("id", "deadline")
          WHERE a."id" = v."id" AND a."state" = 'in_progress' AND a."deadline" > v."deadline"`;
      }

      const finalizedIds = new Set<string>();
      if (toFinalize.length) {
        const closeRequestedAt = new Date();
        await tx.theoryAssessmentResult.createMany({
          data: toFinalize.map(row => ({
            attemptId: row.id,
            status: row.result.status,
            score: row.result.score ?? null,
            items: row.result.items ?? Prisma.DbNull,
          })),
        });
        const finalizeValues = toFinalize.map(row => Prisma.sql`(
          ${row.id},
          ${row.state}::"TheoryAssessmentState",
          ${row.deadline}::timestamp,
          ${row.endedAt}::timestamp,
          ${row.endReason}
        )`);
        await tx.$executeRaw`
          UPDATE "TheoryAssessmentAttempt" AS a
          SET "state" = v."state",
              "deadline" = v."deadline",
              "endedAt" = v."endedAt",
              "endReason" = v."endReason",
              "environmentCloseRequestedAt" = ${closeRequestedAt}::timestamp,
              "revision" = a."revision" + 1
          FROM (VALUES ${Prisma.join(finalizeValues)}) AS v("id", "state", "deadline", "endedAt", "endReason")
          WHERE a."id" = v."id" AND a."state" = 'in_progress'`;
        for (const row of toFinalize) finalizedIds.add(row.id);
      }

      return { processed: attempts.length, finalizedIds };
    });
  }

  private launchReconcileSlot(ids: string[], attachTrailingFrom?: ReadonlyArray<{ id: string; slot: ReconcileSlot }>) {
    let resolveDone!: () => void;
    const slot: ReconcileSlot = {
      promise: new Promise<void>(resolve => { resolveDone = resolve; }),
      failed: false,
      finalizedIds: new Set<string>(),
      trailingById: new Map<string, ReconcileSlot>(),
    };
    for (const id of ids) this.reconcileInFlight.set(id, slot);
    if (attachTrailingFrom) {
      for (const entry of attachTrailingFrom) entry.slot.trailingById.set(entry.id, slot);
    }
    const rawPromise = (async () => {
      try {
        const outcome = await this.executeReconcileBatch(ids);
        slot.finalizedIds = outcome.finalizedIds;
        return outcome.processed;
      } catch (error) {
        slot.failed = true;
        throw error;
      } finally {
        for (const id of ids) {
          if (this.reconcileInFlight.get(id) === slot) this.reconcileInFlight.delete(id);
        }
        resolveDone();
      }
    })();
    return { slot, rawPromise };
  }

  private async drainOverlapping(
    initial: Array<{ id: string; slot: ReconcileSlot; mode?: 'initial' | 'trailing' }>,
  ): Promise<number> {
    let processed = 0;
    let pending: Array<{ id: string; slot: ReconcileSlot; mode: 'initial' | 'trailing' }> = initial.map(
      entry => ({ id: entry.id, slot: entry.slot, mode: entry.mode ?? 'initial' }),
    );

    while (pending.length) {
      await Promise.all(new Set(pending.map(entry => entry.slot.promise)));

      const nextPending: typeof pending = [];
      const toLaunch: Array<{ id: string; slot: ReconcileSlot }> = [];

      for (const entry of pending) {
        const { id, slot, mode } = entry;
        if (!slot.failed && (mode === 'trailing' || slot.finalizedIds.has(id))) {
          continue;
        }
        const existingTrailing = slot.trailingById.get(id) ?? this.reconcileInFlight.get(id);
        if (existingTrailing && existingTrailing !== slot) {
          nextPending.push({ id, slot: existingTrailing, mode: 'trailing' });
        } else {
          toLaunch.push({ id, slot });
        }
      }

      if (toLaunch.length) {
        const launchIds = toLaunch.map(entry => entry.id);
        const { rawPromise } = this.launchReconcileSlot(launchIds, toLaunch);
        if (nextPending.length) {
          const [launchRes, waitRes] = await Promise.allSettled([rawPromise, this.drainOverlapping(nextPending)]);
          if (launchRes.status === 'fulfilled') processed += launchRes.value;
          if (waitRes.status === 'fulfilled') processed += waitRes.value;
          if (launchRes.status === 'rejected') throw launchRes.reason;
          if (waitRes.status === 'rejected') throw waitRes.reason;
          return processed;
        }
        processed += await rawPromise;
        return processed;
      }

      pending = nextPending;
    }

    return processed;
  }

  private async reconcileChunk(chunkIds: string[]): Promise<number> {
    const overlapping: Array<{ id: string; slot: ReconcileSlot }> = [];
    const freshIds: string[] = [];
    for (const id of chunkIds) {
      const existing = this.reconcileInFlight.get(id);
      if (existing) {
        overlapping.push({ id, slot: existing });
      } else {
        freshIds.push(id);
      }
    }

    const freshTask = freshIds.length ? this.launchReconcileSlot(freshIds).rawPromise : Promise.resolve(0);
    const overlapTask = overlapping.length ? this.drainOverlapping(overlapping) : Promise.resolve(0);

    const [freshRes, overlapRes] = await Promise.allSettled([freshTask, overlapTask]);
    let processed = 0;
    if (freshRes.status === 'fulfilled') processed += freshRes.value;
    if (overlapRes.status === 'fulfilled') processed += overlapRes.value;
    if (freshRes.status === 'rejected') throw freshRes.reason;
    if (overlapRes.status === 'rejected') throw overlapRes.reason;
    return processed;
  }

  async reconcileAttempts(attemptIds: string[]): Promise<number> {
    const uniqueIds = [...new Set(attemptIds)];
    if (!uniqueIds.length) return 0;
    let processed = 0;
    for (let offset = 0; offset < uniqueIds.length; offset += RECONCILE_CHUNK_SIZE) {
      processed += await this.reconcileChunk(uniqueIds.slice(offset, offset + RECONCILE_CHUNK_SIZE));
    }
    return processed;
  }
}

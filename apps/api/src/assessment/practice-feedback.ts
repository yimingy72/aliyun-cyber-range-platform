import { BadRequestException } from '@nestjs/common';
import type { Prisma, PracticeFeedbackTiming, TheoryAssessmentTask, TheoryTaskKind } from '@aliyun-cyber-range/database/generated/client';
import { subquestionAnswerId, type FrozenQuestion } from './theory-assessment-paper';

type FeedbackSettings = Pick<TheoryAssessmentTask, 'practiceFeedbackTiming' | 'showPracticeExplanations'>;

export function practiceFeedbackSettings(kind: TheoryTaskKind, timing: unknown = 'after_close', explanations: unknown = false): FeedbackSettings {
  if ((timing !== 'after_close' && timing !== 'after_submit') || typeof explanations !== 'boolean') {
    throw new BadRequestException('练习反馈设置无效。');
  }
  if (kind !== 'practice' && (timing !== 'after_close' || explanations)) {
    throw new BadRequestException('只有练习可以设置交卷反馈。');
  }
  return { practiceFeedbackTiming: timing, showPracticeExplanations: explanations };
}

export function usesSubmissionFeedback(task: { kind: TheoryTaskKind; practiceFeedbackTiming: PracticeFeedbackTiming }) {
  return task.kind === 'practice' && task.practiceFeedbackTiming === 'after_submit';
}

export function visibleScoreTasks(now: Date): Prisma.TheoryAssessmentTaskWhereInput {
  return { publishedAt: { not: null }, OR: [{ closesAt: { lte: now } }, { kind: 'practice', practiceFeedbackTiming: 'after_submit' }] };
}

export function learnerExplanations(task: TheoryAssessmentTask) {
  const explanations = new Map<string, string>();
  if (task.kind !== 'practice' || !task.showPracticeExplanations || !Array.isArray(task.questions)) return explanations;
  for (const entry of task.questions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const question = entry as Partial<FrozenQuestion>;
    if (typeof question.id !== 'string' || typeof question.learnerExplanation !== 'string' || !question.learnerExplanation) continue;
    const first = question.type === 'practical' ? question.subquestions?.[0] : undefined;
    const itemId = first ? subquestionAnswerId(question.id, first.id) : question.id;
    explanations.set(itemId, question.learnerExplanation);
  }
  return explanations;
}

import { checkedVisibleNodes, frozenTeachingTemplate, type TeachingTemplateSource, type VisibleNode } from '../teaching/teaching-template-source';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma, TheoryQuestionType } from '@aliyun-cyber-range/database/generated/client';
import type { AttachmentSummary, PracticalSubquestion } from '../teaching/theory-content-contract';
import { frozenTeachingImage, type TeachingImageSource } from '../teaching/teaching-image-source';
import { isPracticalAnswer, maxPaperQuestions } from '../teaching/theory-content-input';

type Option = { id: string; text: string };
export const theoryScoringVersion = 'exact_set_v1';
export const practicalScoringVersion = 'exact_set_and_text_v1';
export type FrozenQuestion = {
  id: string;
  type: TheoryQuestionType;
  title: string;
  stem: string;
  points: number;
  options: Option[];
  correctOptionIds: string[];
  learnerExplanation?: string;
  subquestions?: PracticalSubquestion[];
  attachments?: AttachmentSummary[];
  imageSource?: TeachingImageSource;
  templateSource?: TeachingTemplateSource;
  visibleNodes?: VisibleNode[];
  ports?: number[];
};

export function subquestionAnswerId(questionId: string, subquestionId: string) {
  return `${questionId}:${subquestionId}`;
}

function validPracticalQuestion(question: FrozenQuestion) {
  const { subquestions, attachments } = question;
  if (question.templateSource && question.imageSource) return false;
  const template=frozenTeachingTemplate(question.templateSource);
  if (question.visibleNodes !== undefined) checkedVisibleNodes(question.visibleNodes,template);
  if (question.imageSource !== undefined) frozenTeachingImage(question.imageSource);
  if (question.ports !== undefined && (!Array.isArray(question.ports) || !question.imageSource && question.ports.length > 0
    || question.ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535) || new Set(question.ports).size !== question.ports.length)) return false;
  return Array.isArray(subquestions) && subquestions.length > 0 && subquestions.length <= 30
    && subquestions.every(item => item && typeof item.id === 'string' && typeof item.prompt === 'string'
      && Number.isFinite(item.points) && item.points > 0 && Array.isArray(item.answers) && item.answers.length > 0 && item.answers.every(isPracticalAnswer))
    && new Set(subquestions.map(item => item.id)).size === subquestions.length
    && subquestions.reduce((sum, item) => sum + Math.round(item.points * 100), 0) === Math.round(question.points * 100)
    && Array.isArray(attachments) && attachments.length <= 5
    && attachments.every(item => item && typeof item.id === 'string' && typeof item.name === 'string' && Number.isInteger(item.size) && item.size > 0);
}

function validQuestion(question: FrozenQuestion) {
  if (typeof question.id !== 'string' || typeof question.title !== 'string' || typeof question.stem !== 'string'
    || !Number.isFinite(question.points) || question.points < 0) return false;
  if (question.type === 'practical') return validPracticalQuestion(question);
  const correct = question.correctOptionIds;
  const options = question.options;
  if (!Array.isArray(options) || !Array.isArray(correct)) return false;
  const ids = new Set(options.filter(option => option && typeof option.id === 'string' && typeof option.text === 'string').map(option => option.id));
  return options.length >= 2 && options.length === ids.size
    && correct.length > 0 && new Set(correct).size === correct.length && correct.every(id => ids.has(id))
    && (question.type === 'multiple_choice'
      || question.type === 'single_choice' && correct.length === 1
      || question.type === 'true_false' && correct.length === 1 && options.length === 2);
}

export function checkPaper(questions: FrozenQuestion[]) {
  if (!questions.length || questions.length > maxPaperQuestions || new Set(questions.map(question => question.id)).size !== questions.length
    || !questions.every(validQuestion)) throw new ConflictException('固定试卷的题目或答案配置不可用，请调整试卷后重试。');
  return questions;
}

const parsedFrozenQuestions = new WeakMap<object, FrozenQuestion[]>();

export function frozenQuestions(value: Prisma.JsonValue) {
  if (!Array.isArray(value)) {
    throw new ConflictException('固定试卷暂时无法读取。');
  }
  const cached = parsedFrozenQuestions.get(value);
  if (cached) return cached;
  if (!value.every(question => question && typeof question === 'object')) {
    throw new ConflictException('固定试卷暂时无法读取。');
  }
  const validated = checkPaper(value as unknown as FrozenQuestion[]);
  parsedFrozenQuestions.set(value, validated);
  return validated;
}

export function questionView(value: Prisma.JsonValue) {
  return publicQuestions(frozenQuestions(value));
}

export function publicQuestions(questions: FrozenQuestion[], availableImages?: ReadonlySet<string>) {
  return questions.map(({ id, type, title, stem, points, options, subquestions, attachments, imageSource, templateSource, visibleNodes, ports }) => ({
    id, type, title, stem, points, options: type === 'practical' ? [] : options.map(option => ({ id: option.id, text: option.text })),
    ...(type === 'practical' ? {
      canCreateEnvironment: !!(imageSource || templateSource) && (availableImages?.has(id) ?? true),
      environmentMode: templateSource ? 'range' : imageSource ? 'single' : null, ports: imageSource ? ports ?? [] : [],
      ...(templateSource ? {visibleNodes:(visibleNodes ?? []).map(({key,ports})=>({key,name:templateSource.nodes.find(n=>n.key===key)!.name,ports}))} : {}),
      subquestions: subquestions!.map(item => ({ id: subquestionAnswerId(id, item.id), prompt: item.prompt, points: item.points })),
      attachments: attachments!.map(item => ({ id: item.id, name: item.name, size: item.size })),
    } : {}),
  }));
}

export function selectedOptions(question: FrozenQuestion, value: unknown) {
  if (!Array.isArray(value) || value.length > question.options.length
    || question.type !== 'multiple_choice' && value.length > 1
    || new Set(value).size !== value.length
    || value.some(id => typeof id !== 'string' || !question.options.some(option => option.id === id))) {
    throw new BadRequestException('请选择该题有效的选项。');
  }
  return (value as string[]).sort();
}

type SavedAnswer = { questionId: string; selectedOptionIds: string[]; textAnswer?: string | null };

export function supportsScoringVersion(version: string) {
  return version === theoryScoringVersion || version === practicalScoringVersion;
}

export function judgeSubmittedAnswers(questions: FrozenQuestion[], answers: SavedAnswer[]) {
  const selected = new Map(answers.map(answer => [answer.questionId, answer]));
  const judgments = new Map<string, boolean>();
  for (const question of questions) {
    if (question.type === 'practical') {
      for (const item of question.subquestions!) {
        const id = subquestionAnswerId(question.id, item.id);
        const submitted = selected.get(id)?.textAnswer;
        if (isPracticalAnswer(submitted)) judgments.set(id, item.answers.includes(submitted));
      }
    } else {
      const options = selectedOptions(question, selected.get(question.id)?.selectedOptionIds ?? []);
      if (options.length) {
        judgments.set(question.id, options.length === question.correctOptionIds.length
          && options.every(id => question.correctOptionIds.includes(id)));
      }
    }
  }
  return judgments;
}

export function scoreParsedAttempt(version: string, questions: FrozenQuestion[], answers: SavedAnswer[]) {
  if (!supportsScoringVersion(version)) throw new Error('Unsupported scoring version');
  const judgments = judgeSubmittedAnswers(questions, answers);
  const items = questions.flatMap(question => {
    if (question.type === 'practical') {
      if (version !== practicalScoringVersion || (!question.attachments?.length && !frozenTeachingImage(question.imageSource) && !frozenTeachingTemplate(question.templateSource))) throw new Error('Incomplete practical scoring configuration');
      return question.subquestions!.map((item, offset) => {
        const questionId = subquestionAnswerId(question.id, item.id);
        return { questionId, title: `${question.title} · ${offset + 1}. ${item.prompt}`, possiblePoints: item.points,
          score: judgments.get(questionId) ? item.points : 0 };
      });
    }
    return [{ questionId: question.id, title: question.title, score: judgments.get(question.id) ? question.points : 0, possiblePoints: question.points }];
  });
  return { items, score: items.reduce((sum, item) => sum + Math.round(item.score * 100), 0) / 100 };
}

export function scoreAttempt(version: string, value: Prisma.JsonValue, answers: SavedAnswer[]) {
  if (!supportsScoringVersion(version)) throw new Error('Unsupported scoring version');
  return scoreParsedAttempt(version, frozenQuestions(value), answers);
}

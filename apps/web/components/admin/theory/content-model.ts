type ContentRow = {
  id: string;
  versionId: string;
  version: number;
  title: string;
  description: string;
  visibility: 'public' | 'private';
  createdAt: string;
  updatedAt: string;
  createdByUserId: string;
  creator: { id: string; displayName: string };
  allowedActions: { edit: boolean; delete: boolean; copy: boolean };
};
type Option = { id: string; text: string };
export type Subquestion = { id: string; prompt: string; points: number; answers: string[] };
export type TeachingTemplateVersion = { id: string; versionId: string; name: string; version?: string; publishedAt?: string | null };
export type TeachingTemplate = TeachingTemplateVersion & { nodes: { key: string; name: string }[] };
export type TeachingNodePorts = { key: string; ports?: number[] };
export type TeachingImage = { id: string; name: string; regionId?: string };
export type Attachment = { id: string; name: string; size: number };
export type QuestionRow = ContentRow & {
  type: 'single_choice' | 'multiple_choice' | 'true_false' | 'practical';
  stemPreview?: string;
  tags: string[];
  knowledgeType: string | null;
  defaultPoints: number;
  hasWp?: boolean;
  readiness?: 'ready' | 'preparing';
};
export type Question = QuestionRow & {
  prompt: string;
  options: Option[];
  correctOptionIds: string[];
  explanation: string;
  learnerExplanation?: string;
  subquestions?: Subquestion[];
  attachments?: Attachment[];
  teacherWp?: string;
  teacherWpFilename?: string | null;
  image?: TeachingImage | null;
  template?: TeachingTemplate | null;
  visibleNodes?: TeachingNodePorts[];
  ports?: number[];
};
export type PaperRow = ContentRow & {
  hasEnvironmentQuestions?: boolean;
  category: QuestionCategory | 'mixed';
  questionCount: number; totalPoints: number; theoryQuestionCount: number; theoryPoints: number;
  practicalQuestionCount: number; practicalPoints: number;
};
export type Paper = PaperRow & {
  items: {
    id: string;
    questionId: string;
    position: number;
    points: number;
    subquestionPoints?: Record<string, number>;
    questionVersionId: string;
    question: Pick<
      Question,
      'title' | 'description' | 'prompt' | 'type' | 'knowledgeType' | 'tags' | 'defaultPoints' | 'options'
    > & { hasWp?: boolean; subquestions?: Omit<Subquestion, 'answers'>[]; attachments?: Attachment[] };
  }[];
};
export const kinds = [
  ['single_choice', '单选题'],
  ['multiple_choice', '多选题'],
  ['true_false', '判断题'],
] as const;
export const visibilityChoices = [
  ['public', '公开'],
  ['private', '私有'],
] as const;
export type QuestionCategory = 'theory' | 'practical';
export const questionCategory = (type: QuestionRow['type']): QuestionCategory => type === 'practical' ? 'practical' : 'theory';
export const kindName = (value: string) => value === 'practical' ? '实操题' : kinds.find(([key]) => key === value)?.[1] ?? '未知题型';
export function questionDisplayText({ type, title, prompt, stemPreview }: {
  type: string; title: string; prompt?: string; stemPreview?: string;
}) {
  return type === 'practical' ? title : prompt?.trim() || stemPreview || title;
}
export const PAPER_QUESTION_LIMIT = 500;
export const contentApi = '/admin/teaching/theory';
export const selectionScoresPath = `${contentApi}/questions/selection-scores`;

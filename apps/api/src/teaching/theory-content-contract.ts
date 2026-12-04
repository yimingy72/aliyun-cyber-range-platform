export type TheoryVisibility = 'public' | 'private';
export type TheoryType = 'single_choice' | 'multiple_choice' | 'true_false' | 'practical';
export type ContentCategory = 'theory' | 'practical' | 'mixed';
export type TheoryChoice = { id: string; text: string };
export type TemplateNodeInput = { key: string; ports?: number[] };
export type TeacherTemplate = { id: string; versionId: string; name: string; nodes: {key: string; name: string}[] };
export type AttachmentSummary = { id: string; name: string; size: number };
export type PracticalSubquestion = { id: string; prompt: string; points: number; answers: string[] };

export type TheoryListQuery = {
  view?: 'platform' | 'mine';
  page?: string;
  pageSize?: string;
  search?: string;
  q?: string;
  timeZone?: string;
  visibility?: TheoryVisibility;
  authorId?: string;
  type?: TheoryType;
  category?: ContentCategory;
  knowledgeType?: string;
  tag?: string;
};

export type TheoryQuestionInput = {
  title?: string;
  prompt: string;
  description?: string;
  type: TheoryType;
  options?: TheoryChoice[];
  correctOptionIds?: string[];
  subquestions?: (Omit<PracticalSubquestion, 'prompt'> & { prompt?: string })[];
  templateVersionId?: string | null;
  visibleNodes?: TemplateNodeInput[];
  imageAssetId?: string | null;
  reselectImage?: true;
  ports?: number[];
  attachmentIds?: string[];
  teacherWp?: string;
  teacherWpFile?: { name: string; content: string };
  defaultPoints?: number;
  knowledgeType?: string | null;
  tags?: string[];
  explanation?: string;
  learnerExplanation?: string;
  visibility?: TheoryVisibility;
  expectedVersion?: number;
};

export type TheoryPaperInput = {
  title: string;
  description?: string;
  visibility?: TheoryVisibility;
  items: { questionVersionId: string; points?: number; subquestionPoints?: Record<string, number> }[];
  expectedVersion?: number;
};

export type TheoryVisibilityInput = { visibility: TheoryVisibility; expectedVersion: number };
export type TheoryCopyInput = { title?: string; versionId?: string };
export type TheoryPage<Row> = { items: Row[]; total: number; page: number; pageSize: number };
type ContentRow = {
  id: string;
  versionId: string;
  version: number;
  title: string;
  description: string;
  visibility: TheoryVisibility;
  createdAt: Date;
  updatedAt: Date;
  createdByUserId: string;
  creator: { id: string; displayName: string };
  allowedActions: { edit: boolean; delete: boolean; copy: boolean };
};
export type TheoryQuestionRow = ContentRow & {
  type: TheoryType;
  stemPreview?: string;
  knowledgeType: string | null;
  tags: string[];
  defaultPoints: number;
  category: Exclude<ContentCategory, 'mixed'>;
  readiness?: 'ready' | 'preparing';
  hasWp?: boolean;
};
export type TheoryQuestionDetail = TheoryQuestionRow & {
  prompt: string;
  options: TheoryChoice[];
  correctOptionIds: string[];
  explanation: string;
  learnerExplanation: string;
  subquestions?: PracticalSubquestion[];
  attachments?: AttachmentSummary[];
  template?: TeacherTemplate | null;
  visibleNodes?: TemplateNodeInput[];
  image?: { id: string; name: string; regionId: string } | null;
  ports?: number[];
  teacherWp?: string;
  teacherWpFilename?: string | null;
};
export type TheoryPaperRow = ContentRow & {
  hasEnvironmentQuestions: boolean;
  questionCount: number; totalPoints: number; category: ContentCategory;
  theoryQuestionCount: number; theoryPoints: number; practicalQuestionCount: number; practicalPoints: number;
};
export type TheoryPaperDetail = TheoryPaperRow & {
  items: {
    id: string;
    position: number;
    points: number;
    subquestionPoints?: Record<string, number>;
    questionVersionId: string;
    questionId: string;
    question: {
      title: string;
      description: string;
      prompt: string;
      type: TheoryType;
      knowledgeType: string | null;
      tags: string[];
      defaultPoints: number;
      options: TheoryChoice[];
      readiness?: TheoryQuestionRow['readiness'];
      hasWp?: boolean;
      subquestions?: Omit<PracticalSubquestion, 'answers'>[];
      attachments?: AttachmentSummary[];
  template?: TeacherTemplate | null;
  visibleNodes?: TemplateNodeInput[];
  image?: { id: string; name: string; regionId: string } | null;
  ports?: number[];
    };
  }[];
};

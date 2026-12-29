export const environmentLimitLabel = '每名学员同时开启的实操题数';
export const learningApi = '/admin/learning/theory';
export type TaskKind = 'assessment' | 'practice';
export function taskKindLabel(kind: TaskKind | undefined) { return kind === 'practice' ? '练习' : '考核'; }
export type PracticeFeedback = {
  practiceFeedbackTiming?: 'after_submit' | 'after_close';
  showPracticeExplanations?: boolean;
};
export type Task = PracticeFeedback & {
  id: string;
  kind: TaskKind;
  title: string;
  description: string;
  classId: string;
  className: string;
  paperTitle: string;
  paperVersionId: string;
  phase: string;
  publishedAt: string | null;
  resultsPublishedAt: string | null;
  opensAt: string;
  closesAt: string;
  durationMinutes: number | null;
  maxAttempts: number | null;
  environmentLimit?: number;
  hasEnvironmentQuestions?: boolean;
  hasRelatedEnvironments?: boolean;
  aggregation: 'highest' | 'latest';
  revision: number;
  questionCount: number;
  category?: 'theory' | 'practical' | 'mixed';
  theoryQuestionCount?: number;
  practicalQuestionCount?: number;
  totalPoints: number;
  participantCount: number;
  startedParticipantCount?: number;
  eligibleParticipantCount: number | null;
  serverNow: string;
};
export type LearnerTask = Pick<
  Task,
  | 'id'
  | 'kind'
  | 'title'
  | 'description'
  | 'className'
  | 'phase'
  | 'opensAt'
  | 'closesAt'
  | 'durationMinutes'
  | 'questionCount'
  | 'category'
  | 'theoryQuestionCount'
  | 'practicalQuestionCount'
  | 'hasEnvironmentQuestions'
  | 'environmentLimit'
  | 'totalPoints'
  | 'maxAttempts'
  | 'serverNow'
> & PracticeFeedback & {
  activeAttemptId: string | null;
  usedAttempts: number;
  canStart: boolean;
  unavailableReason: string | null;
  resultStatus: 'not_submitted' | 'not_started' | 'waiting_end' | 'available' | 'grading' | 'needs_review';
  availableSeconds?: number | null;
};
export type Participant = {
  userId: string;
  username: string;
  status: string;
  usedAttempts: number;
  latestAttemptId: string | null;
  latestEndedAt: string | null;
  grade?: { attemptId: string; score: number | null; totalPoints: number; status: string } | null;
};
export type Attempt = PracticeFeedback & {
  id: string;
  kind: TaskKind;
  taskId: string;
  taskTitle: string;
  number: number;
  state: string;
  revision: number;
  deadline: string;
  serverNow: string;
  scoreStatus: string;
  score?: number;
  totalPoints: number;
  questions: {
    id: string;
    title: string;
    stem: string;
    type: string;
    points: number;
    options: { id: string; text: string }[];
    subquestions?: { id: string; prompt: string; points: number }[];
    attachments?: { id: string; name: string; size: number }[];
  }[];
  answers: { questionId: string; selectedOptionIds: string[]; textAnswer?: string; savedAt: string; correct?: boolean }[];
};
export type TeacherRoundResult = Pick<Attempt, 'number' | 'state' | 'scoreStatus' | 'totalPoints' | 'questions' | 'answers'> & {
  score: number | null;
  items: { questionId: string; score: number }[];
  previousAttemptId: string | null;
  nextAttemptId: string | null;
};
export type PublishedRecord = {
  attemptId: string;
  kind: TaskKind;
  taskId: string;
  taskTitle: string;
  className: string;
  number: number;
  score: number;
  totalPoints: number;
  aggregation: string;
  aggregateScore: number | null;
  endedAt: string | null;
  publishedAt: string;
  hasExplanations?: boolean;
  items: { questionId: string; title: string; stemPreview?: string; score: number; possiblePoints: number; learnerExplanation?: string }[];
};
const names: Record<string, string> = {
  draft: '草稿',
  scheduled: '待开始',
  open: '进行中',
  ended: '已结束',
  in_progress: '作答中',
  submitted: '已交卷',
  auto_submitted: '已自动收卷',
  interrupted: '已中断',
  abandoned: '已放弃',
  scored: '已判分',
  unpublished: '考核结束后可查看成绩',
  published: '成绩可查看',
  not_graded: '待判分',
  needs_review: '判分待核验',
  failed: '判分失败',
  eligibility_revoked: '参加资格已撤销',
  class_expired: '班级已到期',
  class_unavailable: '班级已不可用',
  attempt_limit: '本次可用轮次已用完',
  not_started: '尚未开始',
  grading: '正在判分',
  revoked: '资格已撤销',
};
export function stateName(value: string) {
  return names[value] ?? '状态待确认';
}

export function assessmentCategory(value: string | undefined) {
  return value === 'mixed' ? '理论与实操' : value === 'practical' ? '实操' : '理论';
}

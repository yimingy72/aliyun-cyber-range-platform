import { calendarTimeZone } from './teaching-calendar-time-zone';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { TheoryChoice, TheoryListQuery, TheoryPaperInput, TheoryQuestionInput, TheoryType, TheoryVisibility } from './theory-content-contract';

const questionTypes: TheoryType[] = ['single_choice', 'multiple_choice', 'true_false', 'practical'];
export const maxPracticalAnswerLength = 2_000;
export const maxPaperQuestions = 500;

function text(value: unknown, max: number, label: string, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > max || required && !value.trim() || value.includes('\0')) {
    throw new BadRequestException(`${label}需要填写有效文字，最多 ${max} 字。`);
  }
  return value.trim();
}

function optionalText(value: unknown, max: number, label: string) {
  return value === null ? null : text(value, max, label) || null;
}

function identifier(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[^\s\x00-\x1f]{1,192}$/.test(value)) throw new BadRequestException(`${label}无效。`);
  return value;
}

export function contentVersionId(value: unknown, fallback: string | null) {
  return value === undefined ? fallback ?? '' : identifier(value, '内容版本');
}

function positivePoints(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 10_000) throw new BadRequestException('分值应为 0.01 至 10000。');
  const decimal = new Prisma.Decimal(value);
  if (decimal.decimalPlaces() > 2) throw new BadRequestException('分值最多保留两位小数。');
  return decimal;
}

function questionType(value: TheoryType) {
  if (!questionTypes.includes(value)) throw new BadRequestException('请选择有效题型。');
  return value;
}

export function contentVisibility(value: TheoryVisibility | undefined, fallback: TheoryVisibility) {
  if (value === undefined) return fallback;
  return contentVisibilityChange(value);
}

export function contentVisibilityChange(value: unknown) {
  if (value !== 'public' && value !== 'private') throw new BadRequestException('题卷公开范围无效。');
  return value;
}

export function questionTagSearch(value: unknown) {
  return text(value, 160, '搜索词');
}

export function contentCopyTitle(title: unknown, sourceTitle: string) {
  return title === undefined ? `${sourceTitle.slice(0, 156)}（副本）` : text(title, 160, '标题', true);
}

export function expectContentVersion(value: unknown, current: number) {
  if (value !== current) throw new ConflictException({ code: 'CONTENT_VERSION_CHANGED', message: '原稿已经更新，请重新加载后再保存。' });
}

export function contentListQuery(query: TheoryListQuery, resource: 'questions' | 'papers') {
  const page = Number(query.page ?? 1);
  const pageSize = Number(query.pageSize ?? 25);
  if (!Number.isInteger(page) || page < 1 || page > 10_000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new BadRequestException('分页参数无效。');
  }
  if (query.view !== undefined && query.view !== 'mine' && query.view !== 'platform') throw new BadRequestException('请选择平台或我的内容。');
  if (query.category !== undefined && query.category !== 'theory' && query.category !== 'practical'
    && !(resource === 'papers' && query.category === 'mixed')) throw new BadRequestException('内容分类无效。');
  return {
    page, pageSize, view: query.view ?? 'platform',
    search: optionalText(query.search, 160, '搜索词'),
    keyword: optionalText(query.q, 160, '搜索词'),
    timeZone: calendarTimeZone(query.timeZone),
    visibility: query.visibility === undefined ? undefined : contentVisibility(query.visibility, 'private'),
    authorId: query.authorId === undefined ? undefined : identifier(query.authorId, '创建人'),
    type: query.type === undefined ? undefined : questionType(query.type),
    category: query.category,
    knowledgeType: optionalText(query.knowledgeType, 80, '知识类型'),
    tag: optionalText(query.tag, 48, '标签'),
  } as const;
}

export function theoryStemPreview(prompt: string) {
  return prompt.trim().replace(/\s+/gu, ' ').slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
}

export function newQuestionVersion(input: TheoryQuestionInput) {
  if (!input || typeof input !== 'object') throw new BadRequestException('请填写题目资料。');
  const type = questionType(input.type);
  let options: TheoryChoice[] = [];
  if (type === 'practical') {
    if (input.options?.length || input.correctOptionIds?.length) throw new BadRequestException('实操题请填写小题答案。');
  } else if (type === 'true_false') {
    options = [{ id: 'true', text: '正确' }, { id: 'false', text: '错误' }];
  } else {
    if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 20) throw new BadRequestException('请填写 2 至 20 个选项。');
    options = input.options.map(option => ({
      id: identifier(option?.id, '选项标识'),
      text: text(option?.text, 4_000, '选项内容', true),
    }));
  }
  const optionIds = new Set(options.map(option => option.id));
  if (optionIds.size !== options.length) throw new BadRequestException('题目选项不能使用重复标识。');
  const correctOptionIds = type === 'practical' ? [] : input.correctOptionIds;
  if (type !== 'practical' && (!Array.isArray(correctOptionIds) || !correctOptionIds.length || correctOptionIds.length > options.length
    || new Set(correctOptionIds).size !== correctOptionIds.length || correctOptionIds.some(id => !optionIds.has(id))
    || type !== 'multiple_choice' && correctOptionIds.length !== 1)) {
    throw new BadRequestException('请选择有效的正确答案。');
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length > 20)) throw new BadRequestException('至多添加 20 个标签。');
  const subquestions = type === 'practical' ? practicalSubquestions(input.subquestions) : [];
  const attachmentIds = type === 'practical' ? practicalAttachmentIds(input.attachmentIds) : [];
  const imageAssetId = input.imageAssetId == null ? input.imageAssetId : identifier(input.imageAssetId, '镜像');
  const templateVersionId = input.templateVersionId == null ? input.templateVersionId : identifier(input.templateVersionId, '模板版本');
  if (templateVersionId && imageAssetId) throw new BadRequestException('每道实操题只能选择一种环境。');
  if (type !== 'practical' && (templateVersionId || input.visibleNodes?.length)) throw new BadRequestException('只有实操题可选择模板。');
  const reselectImage = input.reselectImage;
  if (reselectImage !== undefined && (reselectImage !== true || !imageAssetId || type !== 'practical')) {
    throw new BadRequestException('重新选择镜像时请指定实操题的候选镜像。');
  }
  const ports = input.ports;
  if (ports !== undefined && (!Array.isArray(ports) || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)
    || new Set(ports).size !== ports.length)) throw new BadRequestException('端口请填写 1 至 65535 之间的不重复整数。');
  if (type !== 'practical' && (imageAssetId || ports?.length)) throw new BadRequestException('只有实操题可配置镜像和端口。');
  const teacherWp = type === 'practical' ? practicalWp(input) : '';
  const prompt = text(input.prompt, 32_000, '题干', true);
  const title = type !== 'practical' && input.title === undefined ? theoryStemPreview(prompt) : text(input.title, 160, '题名', true);
  return {
    title, prompt,
    description: text(input.description, 300, '简介'), type, options, correctOptionIds: correctOptionIds ?? [],
    explanation: text(input.explanation, 16_000, '评分说明'),
    learnerExplanation: text(input.learnerExplanation, 4_000, '练习解析'),
    defaultPoints: type === 'practical'
      ? subquestions.reduce((total, item) => total.plus(item.points), new Prisma.Decimal(0))
      : positivePoints(input.defaultPoints ?? 1),
    subquestions, attachmentIds, teacherWp, templateVersionId, visibleNodes: input.visibleNodes, imageAssetId, reselectImage, ports,
    knowledgeType: optionalText(input.knowledgeType, 80, '知识类型'),
    tags: [...new Set((input.tags ?? []).map(tag => text(tag, 48, '标签', true)))],
  };
}

function practicalWp(input: TheoryQuestionInput) {
  const file = input.teacherWpFile;
  if (file !== undefined && (input.teacherWp !== undefined || !file || typeof file.name !== 'string'
    || file.name.length > 180 || /[\\/\x00-\x1f\x7f\uD800-\uDFFF]/u.test(file.name) || !/\.(md|markdown)$/i.test(file.name))) {
    throw new BadRequestException('请选择一个 Markdown 格式的 WP 文件。');
  }
  const content = file === undefined ? input.teacherWp : file.content;
  if (file === undefined && content === undefined) return '';
  if (typeof content !== 'string' || content.length > 32_000 || Buffer.byteLength(content, 'utf8') > 96_000 || content.includes('\0')) {
    throw new BadRequestException('WP 需要有效文字，最多 32,000 字和 96,000 字节。');
  }
  if (file && (!content.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uD800-\uDFFF]/u.test(content))) {
    throw new BadRequestException('WP 文件需要有效的 Markdown 文本。');
  }
  return content;
}

export function isPracticalAnswer(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxPracticalAnswerLength && !value.includes('\0');
}

function practicalSubquestions(value: TheoryQuestionInput['subquestions']) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 30) throw new BadRequestException('请填写 1 至 30 道实操小题。');
  const items = value.map((item, index) => {
    const answers = item?.answers;
    if (!Array.isArray(answers) || answers.length < 1 || answers.length > 20 || !answers.every(isPracticalAnswer)
      || new Set(answers).size !== answers.length) throw new BadRequestException('每道实操小题需填写 1 至 20 个不重复的答案。');
    return { id: identifier(item?.id, '小题标识'), prompt: text(item?.prompt, 4_000, 'Flag 说明') || `Flag ${index + 1}`,
      points: positivePoints(item?.points).toNumber(), answers };
  });
  if (new Set(items.map(item => item.id)).size !== items.length) throw new BadRequestException('实操小题标识不能重复。');
  return items;
}

function practicalAttachmentIds(value: TheoryQuestionInput['attachmentIds']) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5 || new Set(value).size !== value.length) throw new BadRequestException('每题至多添加 5 个不同附件。');
  return value.map(id => identifier(id, '附件标识'));
}

function paperSubquestionPoints(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 30) {
    throw new BadRequestException('实操小题分值无效。');
  }
  return Object.fromEntries(Object.entries(value).map(([id, points]) => [identifier(id, '小题标识'), positivePoints(points).toNumber()]));
}

export function newPaperVersion(input: TheoryPaperInput) {
  if (!input || typeof input !== 'object') throw new BadRequestException('请填写试卷资料。');
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > maxPaperQuestions) throw new BadRequestException(`每份试卷需要选入 1 至 ${maxPaperQuestions} 道题。`);
  return {
    title: text(input.title, 160, '卷名', true), description: text(input.description, 4_000, '试卷说明'),
    items: input.items.map(item => ({
      questionVersionId: identifier(item?.questionVersionId, '题目版本'),
      points: item?.points === undefined ? undefined : positivePoints(item.points),
      subquestionPoints: paperSubquestionPoints(item?.subquestionPoints),
    })),
  };
}

import * as z from 'zod/v4';

import { defineTool, requireClientMethod } from './framework';
import { resultOutputSchema } from './output-schemas';
import type { ToolDefinition } from './tool-context';

const pageQueryFields = {
  search: z.string().trim().max(128).optional().describe('关键词筛选。'),
  page: z.number().int().min(1).max(10000).optional().describe('页码，从 1 开始。'),
  pageSize: z.union([z.literal(20), z.literal(50), z.literal(100)]).optional().describe('每页条数。'),
};
const classId = z.string().trim().min(1).max(192).optional().describe('按班级 ID 筛选。');
const genericResult = resultOutputSchema(z.unknown());

export const teachingTools: ToolDefinition[] = [
  defineTool('teaching_class_list', {
    requiredScopes: ['teaching:read'],
    inputSchema: z.strictObject({ ...pageQueryFields, status: z.enum(['all', 'active', 'expired', 'pending']).optional().describe('班级状态筛选。') }),
    outputSchema: genericResult,
    call: ({ client }, args) => requireClientMethod(client, 'listTeachingClasses', '教学班级查询接口不可用')(args),
  }),
  defineTool('teaching_learner_list', {
    requiredScopes: ['teaching:read'],
    inputSchema: z.strictObject({ ...pageQueryFields, classId, status: z.enum(['all', 'active', 'disabled']).optional().describe('学员状态筛选。') }),
    outputSchema: genericResult,
    call: ({ client }, args) => requireClientMethod(client, 'listTeachingLearners', '班级学员查询接口不可用')(args),
  }),
  defineTool('teaching_question_list', {
    requiredScopes: ['teaching:read'],
    inputSchema: z.strictObject({
      ...pageQueryFields,
      type: z.enum(['single_choice', 'multiple_choice', 'true_false', 'practical']).optional().describe('题型筛选。'),
      visibility: z.enum(['all', 'mine', 'public']).optional().describe('可见性筛选。'),
    }),
    outputSchema: genericResult,
    call: ({ client }, args) => requireClientMethod(client, 'listTeachingQuestions', '教学题库查询接口不可用')(args),
  }),
  defineTool('teaching_paper_list', {
    requiredScopes: ['teaching:read'],
    inputSchema: z.strictObject({ ...pageQueryFields, visibility: z.enum(['all', 'mine', 'public']).optional().describe('可见性筛选。') }),
    outputSchema: genericResult,
    call: ({ client }, args) => requireClientMethod(client, 'listTeachingPapers', '教学试卷查询接口不可用')(args),
  }),
  defineTool('teaching_task_list', {
    requiredScopes: ['teaching:read'],
    inputSchema: z.strictObject({ ...pageQueryFields, classId, kind: z.enum(['exam', 'practice']).optional().describe('任务类型筛选。') }),
    outputSchema: genericResult,
    call: ({ client }, args) => requireClientMethod(client, 'listTeachingTasks', '班级任务查询接口不可用')(args),
  }),
  defineTool('teaching_instance_list', {
    requiredScopes: ['teaching:read'],
    inputSchema: z.strictObject({
      mode: z.enum(['single', 'range']).default('single').describe('实例模式：single 单机实例，range 编排实例。'),
      classId,
      ...pageQueryFields,
    }),
    outputSchema: genericResult,
    call({ client }, args) {
      const { mode = 'single', ...query } = args as { mode?: 'single' | 'range'; classId?: string; search?: string; page?: number; pageSize?: number };
      return requireClientMethod(client, 'listTeachingInstances', '教学实例查询接口不可用')(mode, query);
    },
  }),
];

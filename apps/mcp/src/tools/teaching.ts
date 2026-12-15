import * as z from 'zod/v4';

import { resultOutputSchema } from './output-schemas';
import type { ToolDefinition } from './tool-context';

const pageQueryFields = {
  search: z.string().trim().max(128).optional().describe('关键词筛选。'),
  page: z.number().int().min(1).max(10000).optional().describe('页码，从 1 开始。'),
  pageSize: z.union([z.literal(20), z.literal(50), z.literal(100)]).optional().describe('每页条数。'),
};

const classIdSchema = z.string().trim().min(1).max(192).optional().describe('按班级 ID 筛选。');
const genericResultSchema = resultOutputSchema(z.unknown());

export const teachingTools: ToolDefinition[] = [
  {
    name: 'teaching_class_list',
    title: '查询教学班级',
    description: '只读查询当前账号有权限查看的教学班级列表、学员数量及到期状态。',
    requiredScopes: ['teaching:read'],
    readOnlyHint: true,
    inputSchema: z.strictObject({
      ...pageQueryFields,
      status: z.enum(['all', 'active', 'expired', 'pending']).optional().describe('班级状态筛选。'),
    }),
    outputSchema: genericResultSchema,
    call(context, args) {
      if (!context.client.listTeachingClasses) throw new Error('教学班级查询接口不可用');
      return context.client.listTeachingClasses(args as { search?: string; status?: string; page?: number; pageSize?: number });
    },
  },
  {
    name: 'teaching_learner_list',
    title: '查询班级学员',
    description: '只读查询所管班级的学员名单与账号状态，不返回任何明文密码。',
    requiredScopes: ['teaching:read'],
    readOnlyHint: true,
    inputSchema: z.strictObject({
      ...pageQueryFields,
      classId: classIdSchema,
      status: z.enum(['all', 'active', 'disabled']).optional().describe('学员状态筛选。'),
    }),
    outputSchema: genericResultSchema,
    call(context, args) {
      if (!context.client.listTeachingLearners) throw new Error('班级学员查询接口不可用');
      return context.client.listTeachingLearners(args as { classId?: string; search?: string; status?: string; page?: number; pageSize?: number });
    },
  },
  {
    name: 'teaching_question_list',
    title: '查询教学题库',
    description: '只读查询当前可见的教学题库题目列表与题型分类。',
    requiredScopes: ['teaching:read'],
    readOnlyHint: true,
    inputSchema: z.strictObject({
      ...pageQueryFields,
      type: z.enum(['single_choice', 'multiple_choice', 'true_false', 'practical']).optional().describe('题型筛选。'),
      visibility: z.enum(['all', 'mine', 'public']).optional().describe('可见性筛选。'),
    }),
    outputSchema: genericResultSchema,
    call(context, args) {
      if (!context.client.listTeachingQuestions) throw new Error('教学题库查询接口不可用');
      return context.client.listTeachingQuestions(args as { search?: string; type?: string; visibility?: string; page?: number; pageSize?: number });
    },
  },
  {
    name: 'teaching_paper_list',
    title: '查询教学试卷',
    description: '只读查询当前可见的教学试卷列表与发布状态。',
    requiredScopes: ['teaching:read'],
    readOnlyHint: true,
    inputSchema: z.strictObject({
      ...pageQueryFields,
      visibility: z.enum(['all', 'mine', 'public']).optional().describe('可见性筛选。'),
    }),
    outputSchema: genericResultSchema,
    call(context, args) {
      if (!context.client.listTeachingPapers) throw new Error('教学试卷查询接口不可用');
      return context.client.listTeachingPapers(args as { search?: string; visibility?: string; page?: number; pageSize?: number });
    },
  },
  {
    name: 'teaching_task_list',
    title: '查询班级考核任务',
    description: '只读查询所管班级的考核与练习任务列表及状态。',
    requiredScopes: ['teaching:read'],
    readOnlyHint: true,
    inputSchema: z.strictObject({
      ...pageQueryFields,
      classId: classIdSchema,
      kind: z.enum(['exam', 'practice']).optional().describe('任务类型筛选。'),
    }),
    outputSchema: genericResultSchema,
    call(context, args) {
      if (!context.client.listTeachingTasks) throw new Error('班级任务查询接口不可用');
      return context.client.listTeachingTasks(args as { classId?: string; search?: string; kind?: string; page?: number; pageSize?: number });
    },
  },
  {
    name: 'teaching_instance_list',
    title: '查询教学学员实例',
    description: '只读查询所管班级的学员单机或编排实训环境列表，不返回密码或 VNC 凭据。',
    requiredScopes: ['teaching:read'],
    readOnlyHint: true,
    inputSchema: z.strictObject({
      mode: z.enum(['single', 'range']).default('single').describe('实例模式：single 单机实例，range 编排实例。'),
      classId: classIdSchema,
      ...pageQueryFields,
    }),
    outputSchema: genericResultSchema,
    call(context, args) {
      if (!context.client.listTeachingInstances) throw new Error('教学实例查询接口不可用');
      const { mode = 'single', ...query } = args as { mode?: 'single' | 'range'; classId?: string; search?: string; page?: number; pageSize?: number };
      return context.client.listTeachingInstances(mode, query);
    },
  },
];

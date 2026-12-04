import * as z from 'zod/v4';
import { identifier, isoDateTime, operationSchema } from './input-schemas';
import { actionOutputSchema, resultOutputSchema } from './output-schemas';
import type { ToolDefinition } from './tool-context';

const powerAction = z.enum(['economical_stop', 'resume']);
const immediateInput = operationSchema.extend({ singleInstanceId: identifier, action: powerAction });
const timingFields = {
  singleInstanceId: identifier,
  action: z.enum(['economical_stop', 'resume', 'change_expiry']),
  at: isoDateTime.describe('预约执行或新回收时间，带时区。'),
};
const statusInput = z.strictObject({ singleInstanceId: identifier, kind: z.enum(['power', 'expiry']) });
const previewInput = z.strictObject(timingFields);
const commitInput = operationSchema.extend({ ...timingFields, planDigest: z.string().regex(/^[a-f0-9]{64}$/) });
const cancelInput = operationSchema.extend({ singleInstanceId: identifier, scheduleId: identifier, revision: z.number().int().positive() });

const appointment = z.object({ id: z.string(), revision: z.number().int(), action: powerAction.default('economical_stop'),
  at: z.string(), status: z.string(), message: z.string().optional() });
const statusResult = z.object({
  instances: z.array(z.object({ id: z.string(), name: z.string(), status: z.string(), expiresAt: z.string().nullable().optional(),
    powerControl: z.object({ state: z.string(), phase: z.string().optional(), schedule: appointment.nullish() }).nullish() })),
  jobs: z.array(z.object({ id: z.string(), status: z.string(), createdAt: z.string(), action: powerAction.optional(),
    requestedExpiresAt: z.string().nullish(), previousExpiresAt: z.string().nullish() })),
});
const previewResult = z.object({
  target: z.object({ kind: z.literal('single'), id: z.string() }), planDigest: z.string(), warnings: z.array(z.string()),
  expiresAt: z.string().optional(), scheduledAt: z.string().optional(), action: powerAction.optional(), replacingSchedule: z.boolean().optional(),
  plans: z.array(z.object({ instanceId: z.string(), instanceName: z.string(), expiresAt: z.string().nullable(),
    hosts: z.array(z.object({ name: z.string(), originalStatus: z.string() })) })),
});

export const singleInstanceTimingTools: ToolDefinition[] = [
  {
    name: 'single_instance_power', title: '立即启停一台单实例',
    description: '明确选择节省停机或恢复开机，核对原实例并确认提交。返回原作业编号供查询。',
    requiredScopes: ['instances:control'], annotations: { destructiveHint: true, idempotentHint: true },
    inputSchema: immediateInput, outputSchema: actionOutputSchema,
    async call({ client }, args) {
      const { singleInstanceId, action, ...operation } = immediateInput.parse(args);
      return client.changeSingleInstancePower(singleInstanceId, action, operation);
    },
  },
  {
    name: 'single_instance_timing_status', title: '查看单机预约或回收改期记录',
    description: '查询指定单机的当前预约、版本和执行状态，或查询回收时间及改期作业。',
    requiredScopes: ['instances:read'], readOnlyHint: true, inputSchema: statusInput, outputSchema: resultOutputSchema(statusResult),
    async call({ client }, args) {
      const { singleInstanceId, kind } = statusInput.parse(args);
      return statusResult.parse(await client.getSingleInstanceTiming(singleInstanceId, kind));
    },
  },
  {
    name: 'single_instance_timing_preview', title: '预览单机预约或回收改期',
    description: '核对指定单机、时间、影响和原主机状态，返回本次确认所需的计划摘要。',
    requiredScopes: ['instances:control'], readOnlyHint: true, inputSchema: previewInput, outputSchema: resultOutputSchema(previewResult),
    async call({ client }, args) {
      const { singleInstanceId, action, at } = previewInput.parse(args);
      return previewResult.parse(await client.previewSingleInstanceTiming(singleInstanceId, action, at));
    },
  },
  {
    name: 'single_instance_timing_submit', title: '确认单机预约或回收改期',
    description: '提交原预览的动作、时间及摘要。核对服务端确认后保存一次性启停预约或受理回收时间修改。',
    requiredScopes: ['instances:control'], annotations: { destructiveHint: true, idempotentHint: true },
    inputSchema: commitInput, outputSchema: actionOutputSchema,
    async call({ client }, args) {
      const { singleInstanceId, action, at, planDigest, ...operation } = commitInput.parse(args);
      return client.submitSingleInstanceTiming(singleInstanceId, action, at, planDigest, operation);
    },
  },
  {
    name: 'single_instance_schedule_cancel', title: '取消单机启停预约',
    description: '按单机、原预约 ID 和版本确认取消尚未执行的预约。',
    requiredScopes: ['instances:control'], annotations: { idempotentHint: true },
    inputSchema: cancelInput, outputSchema: actionOutputSchema,
    async call({ client }, args) {
      const { singleInstanceId, scheduleId, revision, ...operation } = cancelInput.parse(args);
      return client.cancelSingleInstanceSchedule(singleInstanceId, scheduleId, revision, operation);
    },
  },
];

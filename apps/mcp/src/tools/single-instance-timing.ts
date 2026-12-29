import * as z from 'zod/v4';

import { defineTool, pickOperation } from './framework';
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

const appointment = z.object({ id: z.string(), revision: z.number().int(), action: powerAction.default('economical_stop'), at: z.string(), status: z.string(), message: z.string().optional() });
const statusResult = z.object({
  instances: z.array(z.object({ id: z.string(), name: z.string(), status: z.string(), expiresAt: z.string().nullable().optional(), powerControl: z.object({ state: z.string(), phase: z.string().optional(), schedule: appointment.nullish() }).nullish() })),
  jobs: z.array(z.object({ id: z.string(), status: z.string(), createdAt: z.string(), action: powerAction.optional(), requestedExpiresAt: z.string().nullish(), previousExpiresAt: z.string().nullish() })),
});
const previewResult = z.object({
  target: z.object({ kind: z.literal('single'), id: z.string() }), planDigest: z.string(), warnings: z.array(z.string()),
  expiresAt: z.string().optional(), scheduledAt: z.string().optional(), action: powerAction.optional(), replacingSchedule: z.boolean().optional(),
  plans: z.array(z.object({ instanceId: z.string(), instanceName: z.string(), expiresAt: z.string().nullable(), hosts: z.array(z.object({ name: z.string(), originalStatus: z.string() })) })),
});

export const singleInstanceTimingTools: ToolDefinition[] = [
  defineTool('single_instance_power', {
    requiredScopes: ['instances:control'],
    inputSchema: immediateInput,
    outputSchema: actionOutputSchema,
    call: ({ client }, args) => {
      const { singleInstanceId, action } = immediateInput.parse(args);
      return client.changeSingleInstancePower(singleInstanceId, action, pickOperation(args));
    },
  }),
  defineTool('single_instance_timing_status', {
    requiredScopes: ['instances:read'],
    inputSchema: statusInput,
    outputSchema: resultOutputSchema(statusResult),
    call: async ({ client }, args) => {
      const { singleInstanceId, kind } = statusInput.parse(args);
      return statusResult.parse(await client.getSingleInstanceTiming(singleInstanceId, kind));
    },
  }),
  defineTool('single_instance_timing_preview', {
    requiredScopes: ['instances:control'],
    inputSchema: previewInput,
    outputSchema: resultOutputSchema(previewResult),
    call: async ({ client }, args) => {
      const { singleInstanceId, action, at } = previewInput.parse(args);
      return previewResult.parse(await client.previewSingleInstanceTiming(singleInstanceId, action, at));
    },
  }),
  defineTool('single_instance_timing_submit', {
    requiredScopes: ['instances:control'],
    inputSchema: commitInput,
    outputSchema: actionOutputSchema,
    call: ({ client }, args) => {
      const { singleInstanceId, action, at, planDigest } = commitInput.parse(args);
      return client.submitSingleInstanceTiming(singleInstanceId, action, at, planDigest, pickOperation(args));
    },
  }),
  defineTool('single_instance_schedule_cancel', {
    requiredScopes: ['instances:control'],
    inputSchema: cancelInput,
    outputSchema: actionOutputSchema,
    call: ({ client }, args) => {
      const { singleInstanceId, scheduleId, revision } = cancelInput.parse(args);
      return client.cancelSingleInstanceSchedule(singleInstanceId, scheduleId, revision, pickOperation(args));
    },
  }),
];

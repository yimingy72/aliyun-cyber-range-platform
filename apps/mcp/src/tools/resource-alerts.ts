import type { ResourceAlertStatus } from '@aliyun-cyber-range/platform-api-client';
import * as z from 'zod/v4';

import { defineTool, pickOperation } from './framework';
import { operationSchema } from './input-schemas';
import { resultOutputSchema } from './output-schemas';
import type { ToolDefinition } from './tool-context';

const id = z.string().trim().min(1).max(192);
const status = z.enum(['pending', 'unverified', 'reclaiming', 'failed', 'resolved']);
const provider = z.enum(['alibaba_cloud', 'tencent_cloud', 'openstack']);
const resource = z.object({ type: z.string(), id });
const alert = z.object({
  id, cloudWorkspaceId: id, provider, accountUid: z.string(), regionId: z.string(),
  type: z.string(), resourceId: id, rangeInstanceId: id.nullable(), rangeName: z.string().nullable(),
  reason: z.string(), status, firstSeenAt: z.string(), lastSeenAt: z.string(),
  evidenceSummary: z.object({ recordedInventory: z.boolean(), sourceJobIds: z.array(id), accountVerified: z.boolean() }),
  remainingResources: z.array(resource), errorSummary: z.string().nullable(), jobId: id.nullable(),
});
const patrol = z.object({
  managerUserId: id.nullable(), managerUsername: z.string().nullable(),
  cloudWorkspaceId: id.nullable(), provider: provider.nullable(), accountUid: z.string().nullable(),
  status: z.enum(['not_configured', 'unavailable', 'failed', 'ready', 'pending']),
  lastScanAt: z.string().nullable(), lastScanError: z.string().nullable(), regions: z.array(z.string()),
  lastCompleted: z.object({ at: z.string(), regions: z.array(z.string()), succeeded: z.boolean() }).nullable(),
});
const preview = z.object({
  alertId: id, cloudWorkspaceId: id, provider, accountUid: z.string(), regionId: z.string(),
  rangeInstanceId: id.nullable(), resources: z.array(resource), planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  reclaimable: z.boolean(), reason: z.string().nullable(),
});

export const resourceAlertTools: ToolDefinition[] = [
  defineTool('resource_patrol_get', {
    requiredScopes: ['settings:read'],
    inputSchema: z.strictObject({}),
    outputSchema: resultOutputSchema(patrol),
    call: async ({ client }) => patrol.parse(await client.getResourcePatrol()),
  }),
  defineTool('resource_patrol_manager_set', {
    requiredScopes: ['settings:write'],
    inputSchema: z.strictObject({ managerUserId: id.optional() }),
    outputSchema: resultOutputSchema(patrol),
    call: async ({ client }, args) => patrol.parse(await client.setResourcePatrolManager(args.managerUserId as string | undefined)),
  }),
  defineTool('resource_alert_list', {
    requiredScopes: ['settings:read'],
    inputSchema: z.strictObject({ status: status.optional() }),
    outputSchema: resultOutputSchema(z.array(alert)),
    call: async ({ client }, args) => z.array(alert).parse(await client.listResourceAlerts(args.status as ResourceAlertStatus | undefined)),
  }),
  defineTool('resource_alert_reclaim_preview', {
    requiredScopes: ['settings:read'],
    inputSchema: z.strictObject({ alertId: id }),
    outputSchema: resultOutputSchema(preview),
    call: async ({ client }, args) => preview.parse(await client.previewResourceReclaim(args.alertId as string)),
  }),
  defineTool('resource_alert_reclaim', {
    requiredScopes: ['settings:write', 'ranges:destroy', 'instances:destroy'],
    inputSchema: operationSchema.extend({ alertId: id, planDigest: z.string().regex(/^[a-f0-9]{64}$/), idempotencyKey: z.string().min(1).max(128) }).strict(),
    outputSchema: resultOutputSchema(z.object({ alertId: id, status: z.literal('reclaiming'), jobId: id })),
    call: ({ client }, args) => client.reclaimResourceAlert(args.alertId as string, args.planDigest as string, pickOperation(args)),
  }),
];

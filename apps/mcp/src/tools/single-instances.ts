import { escapeCsvCell } from '@aliyun-cyber-range/scenario-runtime';
import * as z from 'zod/v4';

import { defineTool, pickOperation, requireClientMethod } from './framework';
import {
  operationSchema,
  singleInstanceBatchDestroyInputSchema,
  singleInstanceBatchExportCsvInputSchema,
  singleInstanceDestroyInputSchema,
  singleInstanceIdInputSchema,
  singleInstanceLaunchInputSchema,
  singleInstanceListInputSchema,
  singleInstanceOpenVncInputSchema,
  singleInstancePackImageInputSchema,
  singleInstanceRebootInputSchema,
  singleInstanceRetryInputSchema,
} from './input-schemas';
import { actionOutputSchema, csvExportOutputSchema, nullableResourceOutputSchema, resourceSchema, resultOutputSchema } from './output-schemas';
import { singleInstanceTimingTools } from './single-instance-timing';
import type { ToolDefinition } from './tool-context';
import { redactSensitiveFields } from './tool-result';

const singleInstanceListOutput = resultOutputSchema(z.object({
  batches: z.array(z.object({ batch: resourceSchema, instances: z.array(resourceSchema) })),
  standaloneInstances: z.array(resourceSchema),
}));
const singleInstanceAccessOutput = resultOutputSchema(z.object({
  publicIp: z.string().nullable().optional(), privateIp: z.string().nullable().optional(),
}).passthrough());
const singleInstanceCloudResourceStatusOutput = resultOutputSchema(z.object({
  singleInstanceId: z.string(), regionId: z.string(), exists: z.boolean(),
  instanceIds: z.array(z.string()), checkedAt: z.string(),
  matchedInstances: z.array(z.object({ instanceId: z.string(), ownerUserId: z.string().nullable(), tags: z.record(z.string(), z.string()) })).optional(),
  recordedResourceStatus: z.object({
    provider: z.literal('tencent_cloud'), cloudAccountContextId: z.string(), cloudAccountUid: z.string(), regionId: z.string(), checkedAt: z.string(),
    coverage: z.literal('persisted_instance_compute_resource_ids'), allKnownAbsent: z.boolean().nullable(),
    resources: z.array(z.object({ cloudResourceType: z.enum(['ecs', 'disk', 'eip', 'nat_gateway']), cloudResourceId: z.string(), sources: z.array(z.enum(['inventory', 'ledger'])), ledgerIds: z.array(z.string()), exists: z.boolean() })),
    evidence: z.array(z.object({ provider: z.literal('tencent_cloud'), cloudAccountContextId: z.string(), accountUid: z.string(), regionId: z.string(), action: z.string(), requestIds: z.array(z.string()), observedAt: z.string() })),
    excludedUnverifiedDiskIds: z.array(z.string()), unsupportedLedgerResourceTypes: z.array(z.string()),
  }).optional(),
}));

function readSingleInstanceCredential(instance: Record<string, unknown>) {
  const config = (instance.singleInstanceConfig ?? null) as Record<string, unknown> | null;
  const runtimeCredentials = (instance.runtimeCredentials ?? null) as Record<string, Record<string, unknown>> | null;
  const hostKey = typeof config?.hostKey === 'string' && config.hostKey.trim() ? config.hostKey.trim() : Object.keys(runtimeCredentials ?? {})[0] ?? '';
  const credential = hostKey ? runtimeCredentials?.[hostKey] : null;
  const username = typeof credential?.username === 'string' ? credential.username.trim() : '';
  const password = typeof credential?.password === 'string' ? credential.password.trim() : '';
  const imageName = String(config?.imageDisplayName ?? config?.imageId ?? '').toLowerCase();
  return { username: (username === 'root' && imageName.includes('windows') ? 'Administrator' : username) || '暂无', password: password || '暂无' };
}

export const singleInstanceTools: ToolDefinition[] = [
  ...singleInstanceTimingTools,
  defineTool('single_instance_network_list', {
    requiredScopes: ['settings:read'], inputSchema: z.strictObject({}), outputSchema: resultOutputSchema(z.array(resourceSchema)),
    call: ({ client }) => requireClientMethod(client, 'listSingleInstanceNetworks', 'Network lifecycle API unavailable')(),
  }),
  defineTool('single_instance_network_create', {
    requiredScopes: ['settings:write', 'instances:create'], inputSchema: operationSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => requireClientMethod(client, 'createSingleInstanceNetwork', 'Network lifecycle API unavailable')(pickOperation(args)),
  }),
  defineTool('single_instance_network_cleanup_register', {
    requiredScopes: ['settings:write'],
    inputSchema: z.strictObject({ networkProfileId: z.string().min(1), runId: z.string().min(1), createdAfter: z.string().datetime({ offset: true }), ownerUserIds: z.array(z.string().min(1)).min(1).max(99) }),
    outputSchema: actionOutputSchema,
    call({ client }, args) {
      const { networkProfileId, runId, createdAfter, ownerUserIds } = args as { networkProfileId: string; runId: string; createdAfter: string; ownerUserIds: string[] };
      return requireClientMethod(client, 'registerSingleInstanceNetworkCleanup', 'Network registration API unavailable')(networkProfileId, { runId, createdAfter, ownerUserIds });
    },
  }),
  defineTool('single_instance_network_destroy', {
    requiredScopes: ['settings:write', 'instances:destroy'],
    inputSchema: singleInstanceDestroyInputSchema.omit({ singleInstanceId: true }).extend({ networkProfileId: z.string().min(1), cleanupRunId: z.string().min(1) }),
    outputSchema: actionOutputSchema,
    call: ({ client }, args) => requireClientMethod(client, 'destroySingleInstanceNetwork', 'Network lifecycle API unavailable')(args.networkProfileId as string, args.cleanupRunId as string, pickOperation(args)),
  }),
  defineTool('single_instance_list', {
    requiredScopes: ['instances:read'], inputSchema: singleInstanceListInputSchema, outputSchema: singleInstanceListOutput,
    call: ({ client }, args) => {
      const { view = 'active', owner, source } = singleInstanceListInputSchema.parse(args);
      return client.listSingleInstances(view, owner, source).then((res) => redactSensitiveFields(res));
    },
  }),
  defineTool('single_instance_get', {
    requiredScopes: ['instances:read'], inputSchema: singleInstanceIdInputSchema, outputSchema: nullableResourceOutputSchema,
    call: ({ client }, args) => client.getSingleInstance(args.singleInstanceId as string).then((res) => redactSensitiveFields(res)),
  }),
  defineTool('single_instance_cloud_resource_status', {
    requiredScopes: ['instances:read'], inputSchema: singleInstanceIdInputSchema.strict(), outputSchema: singleInstanceCloudResourceStatusOutput,
    call: ({ client }, args) => client.getSingleInstanceCloudResourceStatus(args.singleInstanceId as string),
  }),
  defineTool('single_instance_get_access', {
    requiredScopes: ['instances:read', 'instances:credentials:read'], inputSchema: singleInstanceIdInputSchema, outputSchema: singleInstanceAccessOutput,
    call: ({ client }, args) => client.getSingleInstanceAccess(args.singleInstanceId as string),
  }),
  defineTool('single_instance_spec_check', {
    requiredScopes: ['instances:read'],
    inputSchema: z.strictObject({ cpu: z.number().int().positive(), memory: z.number().int().positive() }),
    outputSchema: resultOutputSchema(z.object({
      cpu: z.number().int().positive(), memory: z.number().int().positive(), regionId: z.string(), zoneId: z.string(),
      exactAvailable: z.boolean(), matches: z.array(z.object({ instanceTypeId: z.string(), cpu: z.number(), memoryGiB: z.number() }).passthrough()), warning: z.string().nullable(),
    })),
    call: ({ client }, args) => client.getInstanceTypeAvailability(args.cpu as number, args.memory as number),
  }),
  defineTool('single_instance_batch_launch', {
    requiredScopes: ['instances:read', 'instances:create'], inputSchema: singleInstanceLaunchInputSchema, outputSchema: actionOutputSchema,
    async call({ client }, args) {
      const { idempotencyKey: _i, confirmationId: _c, ...payload } = args as {
        name: string; hostName?: string; platformImageAssetId: string; cpu: number; memory: number;
        systemDiskSize?: number; expiresAt: string; password?: string; quantity: number; remark?: string;
        idempotencyKey?: string; confirmationId?: string;
      };
      const availability = await client.getInstanceTypeAvailability(payload.cpu, payload.memory);
      if (availability.exactAvailable !== true) {
        throw new Error(availability.warning ?? `The requested ${payload.cpu} CPU / ${payload.memory} GiB specification is not currently available.`);
      }
      return client.launchSingleInstances(payload, pickOperation(args));
    },
  }),
  defineTool('single_instance_destroy', {
    requiredScopes: ['instances:destroy'], inputSchema: singleInstanceDestroyInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.destroySingleInstance(args.singleInstanceId as string, pickOperation(args)),
  }),
  defineTool('single_instance_batch_destroy', {
    requiredScopes: ['instances:destroy'], inputSchema: singleInstanceBatchDestroyInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.destroySingleInstanceBatch(args.batchId as string, pickOperation(args)),
  }),
  defineTool('single_instance_retry', {
    requiredScopes: ['instances:control'], inputSchema: singleInstanceRetryInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.retrySingleInstance(args.singleInstanceId as string, pickOperation(args)),
  }),
  defineTool('single_instance_reboot', {
    requiredScopes: ['instances:control'], inputSchema: singleInstanceRebootInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.rebootSingleInstance(args.singleInstanceId as string, {}, pickOperation(args)),
  }),
  defineTool('single_instance_open_vnc', {
    requiredScopes: ['instances:read', 'instances:credentials:read'], inputSchema: singleInstanceOpenVncInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.openSingleInstanceVnc(args.singleInstanceId as string),
  }),
  defineTool('single_instance_pack_image', {
    requiredScopes: ['instances:control', 'images:write'], inputSchema: singleInstancePackImageInputSchema, outputSchema: actionOutputSchema,
    call({ client }, args) {
      const { singleInstanceId, displayName, defaultHostName, defaultPassword, description } = args as {
        singleInstanceId: string; displayName?: string; defaultHostName?: string; defaultPassword?: string; description?: string;
      };
      return client.packSingleInstanceImage(singleInstanceId, { displayName, defaultHostName, defaultPassword, description }, pickOperation(args))
        .then((res) => redactSensitiveFields(res));
    },
  }),
  defineTool('single_instance_batch_export_csv', {
    requiredScopes: ['instances:read', 'instances:credentials:read'], inputSchema: singleInstanceBatchExportCsvInputSchema, outputSchema: csvExportOutputSchema,
    async call({ client }, args) {
      const input = singleInstanceBatchExportCsvInputSchema.parse(args);
      const list = (view: 'active' | 'history') => client.listSingleInstances(view, ...(input.owner ? [input.owner] as const : []));
      const lists = input.view ? [await list(input.view)] : await Promise.all([list('active'), list('history')]);
      const matches = lists.flatMap((l) => l.batches).filter((entry) => entry.batch.id === input.batchId);
      const group = matches[0] ? { batch: matches[0].batch, instances: [...new Map(matches.flatMap((e) => e.instances).map((i) => [i.id, i])).values()] } : null;
      if (!group) throw new Error('Single instance batch not found');

      const rows = await Promise.all(group.instances.map(async (instance) => {
        const access = await client.getSingleInstanceAccess(instance.id);
        const credential = readSingleInstanceCredential({ ...instance, ...access });
        const accessEntry = (access.accessEntry ?? null) as Record<string, unknown> | null;
        const publicIp = typeof accessEntry?.publicIp === 'string' && accessEntry.publicIp.trim() ? accessEntry.publicIp.trim() : '暂无';
        const name = typeof instance.name === 'string' && instance.name.trim() ? instance.name.trim() : instance.id;
        return [name, publicIp, credential.username, credential.password].map((cell) => escapeCsvCell(cell)).join(',');
      }));
      const batchName = typeof group.batch.name === 'string' && group.batch.name.trim() ? group.batch.name.trim() : group.batch.id;
      return {
        batchId: group.batch.id, batchName, fileName: `${batchName}-instances.csv`,
        rowCount: group.instances.length, csv: [['实例名', '公网 IP', '账号', '密码'].join(','), ...rows].join('\n'),
      };
    },
  }),
];

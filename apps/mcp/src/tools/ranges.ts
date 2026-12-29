import type { RangeInstanceNodeActionPayload } from '@aliyun-cyber-range/platform-api-client';
import type { ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime';
import * as z from 'zod/v4';

import { defineTool, pickOperation, requireClientMethod } from './framework';
import {
  rangeDestroyInputSchema,
  rangeInstanceGetInputSchema,
  rangeInstanceIdInputSchema,
  rangeLaunchInputSchema,
  rangeListInputSchema,
  rangeNodeActionInputSchema,
  rangeNodeOpenVncInputSchema,
  rangeNodePackImageInputSchema,
  rangeNodeResetInputSchema,
  rangeNodeResetPreviewInputSchema,
  rangeNodeVerifyDnsInputSchema,
  rangeRetryInputSchema,
  rangeSaveAsTemplateInputSchema,
  rangeSyncTemplateInputSchema,
  rangeTopologyApplyInputSchema,
  rangeTopologyChangeInputSchema,
  rangeTopologyPreviewInputSchema,
} from './input-schemas';
import {
  actionOutputSchema,
  rangeInstanceDetailOutputSchema,
  rangeNodeResetPreviewOutputSchema,
  resourceListOutputSchema,
  resourceOutputSchema,
  resultOutputSchema,
} from './output-schemas';
import { compileTemplateTopology, type TemplateAuthoringMetadata } from './template-authoring';
import { resolveToolImageOsHints } from './template-image-os-hints';
import type { ToolContext, ToolDefinition } from './tool-context';
import { redactSensitiveFields } from './tool-result';

const delegatedNodePowerInput = rangeNodeActionInputSchema.extend({ action: z.enum(['start', 'stop', 'reboot']) });

const nodePowerTool = (name: string, action: 'start' | 'stop' | 'reboot') =>
  defineTool(name, {
    requiredScopes: ['ranges:control'],
    inputSchema: rangeNodeActionInputSchema,
    outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.runRangeInstanceNodeAction(args.rangeInstanceId as string, args.nodeId as string, action, {}, pickOperation(args)),
  });

export const rangeTools: ToolDefinition[] = [
  defineTool('range_instance_list', {
    requiredScopes: ['ranges:read'], inputSchema: rangeListInputSchema, outputSchema: resourceListOutputSchema,
    call: async ({ client }, args) => {
      const { view = 'active', owner, source } = rangeListInputSchema.parse(args);
      return redactSensitiveFields(await client.listRangeInstances(view, owner, source));
    },
  }),
  defineTool('range_instance_get', {
    requiredScopes: ['ranges:read'], inputSchema: rangeInstanceGetInputSchema, outputSchema: rangeInstanceDetailOutputSchema,
    call: async ({ client }, args) => {
      const { rangeInstanceId, includeNetworkDiagnostics } = args as { rangeInstanceId: string; includeNetworkDiagnostics?: boolean };
      return redactSensitiveFields(await client.getRangeInstance(rangeInstanceId, includeNetworkDiagnostics === undefined ? undefined : { includeNetworkDiagnostics }));
    },
  }),
  defineTool('range_instance_get_access', {
    requiredScopes: ['ranges:read', 'instances:credentials:read'], inputSchema: rangeInstanceIdInputSchema,
    outputSchema: resultOutputSchema(z.object({ publicIp: z.string().nullable().optional(), privateIp: z.string().nullable().optional() }).passthrough()),
    call: ({ client }, args) => client.getRangeInstanceAccess(args.rangeInstanceId as string),
  }),
  defineTool('range_instance_launch', {
    requiredScopes: ['ranges:create'], inputSchema: rangeLaunchInputSchema, outputSchema: resourceOutputSchema,
    call: async ({ client }, args) => withResourceId(
      await client.launchRange({ templateId: args.templateId as string, name: args.name as string, expiresAt: args.expiresAt as string }, pickOperation(args)),
      'rangeInstanceId',
    ),
  }),
  defineTool('range_instance_topology_save', {
    requiredScopes: ['ranges:write'], inputSchema: rangeTopologyChangeInputSchema, outputSchema: resourceOutputSchema,
    call: async (context, args) => redactSensitiveFields(await saveRangeInstanceTopology(context, args as RangeTopologyChangeInput)),
  }),
  defineTool('range_instance_topology_discard', {
    requiredScopes: ['ranges:write'], inputSchema: rangeTopologyPreviewInputSchema, outputSchema: resourceOutputSchema,
    call: async ({ client }, args) => redactSensitiveFields(
      await requireClientMethod(client, 'discardRangeInstanceDraft', '草稿放弃服务尚未配置')(args.rangeInstanceId as string, args.expectedDraftRevision as number),
    ),
  }),
  defineTool('range_instance_topology_preview', {
    requiredScopes: ['ranges:read'], inputSchema: rangeTopologyPreviewInputSchema, outputSchema: resourceOutputSchema,
    call: ({ client }, args) => client.previewRangeInstanceDraft(args.rangeInstanceId as string, args.expectedDraftRevision as number),
  }),
  defineTool('range_instance_topology_apply', {
    requiredScopes: ['ranges:write', 'ranges:control'], inputSchema: rangeTopologyApplyInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.applyRangeInstanceDraft(args.rangeInstanceId as string, args.expectedDraftRevision as number, args.previewToken as string, pickOperation(args)),
  }),
  defineTool('range_instance_save_as_template', {
    requiredScopes: ['ranges:read', 'templates:write'], inputSchema: rangeSaveAsTemplateInputSchema, outputSchema: resourceOutputSchema,
    call({ client }, args) {
      const { rangeInstanceId, idempotencyKey, ...payload } = args as { rangeInstanceId: string; name: string; description?: string; expectedDraftRevision: number; idempotencyKey: string };
      return client.saveRangeInstanceAsTemplate(rangeInstanceId, payload, { idempotencyKey });
    },
  }),
  defineTool('range_instance_sync_template', {
    requiredScopes: ['ranges:write', 'templates:write'], inputSchema: rangeSyncTemplateInputSchema, outputSchema: resourceOutputSchema,
    call: async ({ client }, args) => withResourceId(
      await client.syncRangeInstanceTemplate(args.rangeInstanceId as string, args.expectedDraftRevision as number, args.expectedTemplateRevision as number, pickOperation(args)),
      'templateId',
    ),
  }),
  defineTool('range_instance_retry', {
    requiredScopes: ['ranges:control'], inputSchema: rangeRetryInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.retryRangeInstance(args.rangeInstanceId as string, pickOperation(args)),
  }),
  nodePowerTool('range_instance_node_start', 'start'),
  nodePowerTool('range_instance_node_stop', 'stop'),
  nodePowerTool('range_instance_node_reboot', 'reboot'),
  defineTool('range_instance_node_reset_preview', {
    requiredScopes: ['ranges:read'], inputSchema: rangeNodeResetPreviewInputSchema, outputSchema: rangeNodeResetPreviewOutputSchema,
    call: ({ client }, args) => requireClientMethod(client, 'previewRangeInstanceNodeReset', '节点重置核验接口不可用。')(args.rangeInstanceId as string, args.nodeId as string),
  }),
  defineTool('range_instance_node_reset', {
    requiredScopes: ['ranges:control'], inputSchema: rangeNodeResetInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.runRangeInstanceNodeAction(
      args.rangeInstanceId as string, args.nodeId as string, 'reset',
      { planDigest: args.planDigest as string, confirmedNodeName: args.confirmedNodeName as string }, pickOperation(args),
    ),
  }),
  defineTool('range_instance_node_verify_dns', {
    requiredScopes: ['ranges:control'], inputSchema: rangeNodeVerifyDnsInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.runRangeInstanceNodeAction(args.rangeInstanceId as string, args.nodeId as string, 'verify-dns', {}, pickOperation(args)),
  }),
  defineTool('range_instance_node_apply_dns', {
    requiredScopes: ['ranges:control'], inputSchema: rangeNodeVerifyDnsInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.runRangeInstanceNodeAction(args.rangeInstanceId as string, args.nodeId as string, 'apply-dns', {}, pickOperation(args)),
  }),
  defineTool('range_instance_node_open_vnc', {
    requiredScopes: ['ranges:read', 'instances:credentials:read'], inputSchema: rangeNodeOpenVncInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.runRangeInstanceNodeAction(args.rangeInstanceId as string, args.nodeId as string, 'open-vnc'),
  }),
  defineTool('range_instance_node_pack_image', {
    requiredScopes: ['ranges:control', 'images:write'], inputSchema: rangeNodePackImageInputSchema, outputSchema: actionOutputSchema,
    async call({ client }, args) {
      const input = args as { rangeInstanceId: string; nodeId: string } & RangeInstanceNodeActionPayload;
      const payload: RangeInstanceNodeActionPayload = {
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.defaultHostName ? { defaultHostName: input.defaultHostName } : {}),
        ...(input.defaultPassword ? { defaultPassword: input.defaultPassword } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      };
      return redactSensitiveFields(await client.runRangeInstanceNodeAction(input.rangeInstanceId, input.nodeId, 'pack-image', payload, pickOperation(args)));
    },
  }),
  defineTool('range_instance_delegated_nodes', {
    requiredScopes: ['ranges:control'], inputSchema: rangeInstanceIdInputSchema,
    outputSchema: resultOutputSchema(z.object({
      version: z.string(),
      nodes: z.array(z.object({
        id: z.string(), name: z.string(), state: z.string(),
        canStart: z.boolean(), canStop: z.boolean(), canReboot: z.boolean(),
        operation: z.object({ action: z.string(), requestId: z.string(), status: z.string() }).nullable(),
      })),
    })),
    call: ({ client }, args) => client.listDelegatedRangeNodes(rangeInstanceIdInputSchema.parse(args).rangeInstanceId),
  }),
  defineTool('range_instance_delegated_node_power', {
    requiredScopes: ['ranges:control'], inputSchema: delegatedNodePowerInput, outputSchema: actionOutputSchema,
    call({ client }, args) {
      const input = delegatedNodePowerInput.parse(args);
      return client.changeDelegatedRangeNode(input.rangeInstanceId, input.nodeId, input.action, pickOperation(args));
    },
  }),
  defineTool('range_instance_delegated_release', {
    requiredScopes: ['ranges:destroy'], inputSchema: rangeDestroyInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.releaseDelegatedRange(rangeDestroyInputSchema.parse(args).rangeInstanceId, pickOperation(args)),
  }),
  defineTool('range_instance_destroy', {
    requiredScopes: ['ranges:destroy'], inputSchema: rangeDestroyInputSchema, outputSchema: actionOutputSchema,
    call: ({ client }, args) => client.destroyRange(args.rangeInstanceId as string, pickOperation(args)),
  }),
];

type RangeTopologyChangeInput = {
  rangeInstanceId: string;
  expectedDraftRevision: number;
  topologyGraph: ScenarioGraphDraft;
  publicEntryProtocols?: TemplateAuthoringMetadata['publicEntryProtocols'];
};

async function saveRangeInstanceTopology(context: ToolContext, input: RangeTopologyChangeInput) {
  const instance = await context.client.getRangeInstance(input.rangeInstanceId);
  if (typeof instance.draftRevision !== 'number' || !Number.isInteger(instance.draftRevision) || instance.draftRevision < 0) {
    throw new Error('实例详情缺少有效草稿版本，无法安全保存');
  }
  if (instance.draftRevision !== input.expectedDraftRevision) {
    throw new Error('实例草稿版本已变化，请刷新后再保存；未覆盖新草稿');
  }
  const metadata = {
    ...metadataFromRangeInstance(instance),
    ...(input.publicEntryProtocols ? { publicEntryProtocols: input.publicEntryProtocols } : {}),
  };
  const imageOsHints = await resolveToolImageOsHints(context.client, input.topologyGraph as Record<string, unknown>, instance.draftTopologyGraph as Record<string, unknown> | null);
  const compiled = JSON.parse(JSON.stringify(compileTemplateTopology(input.topologyGraph, metadata, imageOsHints))) as ReturnType<typeof compileTemplateTopology>;
  return context.client.saveRangeInstanceDraft(input.rangeInstanceId, {
    draftTopologyGraph: compiled.topologyGraph,
    draftTopologySpec: compiled.topologySpec,
    draftScenarioTemplateSpec: compiled.scenarioTemplateSpec,
    draftCompiledProvisionSpec: compiled.compiledProvisionSpec,
    expectedDraftRevision: input.expectedDraftRevision,
  });
}

function metadataFromRangeInstance(instance: Record<string, unknown>): TemplateAuthoringMetadata {
  const spec = asRecord(instance.draftScenarioTemplateSpec) ?? asRecord(instance.runtimeScenarioTemplateSpec) ?? {};
  const meta = asRecord(spec.metadata) ?? {};
  const topo = asRecord(spec.topology) ?? {};
  const cloudProvider = meta.cloudProvider === 'openstack' || instance.cloudProvider === 'openstack'
    ? 'openstack'
    : meta.cloudProvider === 'alibaba_cloud' || instance.cloudProvider === 'alibaba_cloud'
      ? 'alibaba_cloud'
      : (() => { throw new Error('编排实例缺少已识别的 cloudProvider 元数据，无法安全推导云厂商。'); })();
  return {
    name: readStr(meta.name) ?? readStr(instance.name) ?? 'range-instance',
    slug: readStr(meta.slug) ?? readStr(instance.id) ?? 'range-instance',
    version: readStr(meta.version) ?? 'v1',
    cloudProvider,
    iacType: meta.iacType === 'terraform' ? 'terraform' : 'opentofu',
    description: readStr(meta.description),
    modulePathOrRef: 'runtime/range-instance',
    primaryVpcCidr: readStr(topo.vpcCidr),
    publicEntryProtocols: (asRecord(asRecord(instance.draftTopologySpec ?? instance.runtimeTopologySpec)?.publicEntry)?.protocols) as TemplateAuthoringMetadata['publicEntryProtocols'],
    defaultRegion: readStr(topo.defaultRegion),
    defaultZoneId: readStr(topo.defaultZoneId),
  };
}

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const readStr = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
const withResourceId = (v: unknown, field: 'rangeInstanceId' | 'templateId') => {
  const rec = asRecord(v);
  if (!rec) return v;
  const id = readStr(rec.id) ?? readStr(rec[field]);
  return id ? { ...rec, id } : rec;
};

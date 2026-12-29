import type { CreateRangeTemplateInput, UpdateRangeTemplateInput } from '@aliyun-cyber-range/platform-api-client';
import type { ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime';
import * as z from 'zod/v4';

import { defineTool, pickOperation } from './framework';
import {
  nullableResourceOutputSchema,
  removedOutputSchema,
  resourceListOutputSchema,
  resourceOutputSchema,
  resourceSchema,
  resultOutputSchema,
} from './output-schemas';
import { compileTemplateTopology, graphFromTemplate, metadataFromTemplate, type TemplateAuthoringMetadata } from './template-authoring';
import { resolveToolImageOsHints } from './template-image-os-hints';
import {
  templateCloneInputSchema,
  templateCreateInputSchema,
  templateDetectAndSaveInputSchema,
  templateGetInputSchema,
  templateLifecycleInputSchema,
  templateListInputSchema,
  templateUpdateInputSchema,
} from './template-schemas';
import type { ToolDefinition } from './tool-context';
import { redactSensitiveFields } from './tool-result';

const TEMPLATE_SECRET_KEYS = new Set(['custompassword', 'password', 'defaultpassword']);
const redactTemplate = <T>(v: T) => redactSensitiveFields(v, TEMPLATE_SECRET_KEYS);
const internalCreateMetadata = { slug: 'mcp-template', version: 'v1', iacType: 'opentofu' as const };
const templateModulePath = (provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack') =>
  provider === 'openstack' ? 'infra/opentofu/modules/openstack-enterprise-range' : 'infra/opentofu/modules/alicloud-enterprise-range';

export const templateTools: ToolDefinition[] = [
  defineTool('range_template_list', {
    requiredScopes: ['templates:read'], inputSchema: templateListInputSchema, outputSchema: resourceListOutputSchema,
    call: async ({ client }, args) => (await client.listRangeTemplates((args.view as 'platform' | 'mine' | undefined) ?? 'platform')).map(redactTemplate),
  }),
  defineTool('range_template_get', {
    requiredScopes: ['templates:read'], inputSchema: templateGetInputSchema, outputSchema: nullableResourceOutputSchema,
    async call({ client }, args) {
      const template = await client.getRangeTemplate(args.templateId as string);
      return template ? redactTemplate(template) : null;
    },
  }),
  defineTool('range_template_create', {
    requiredScopes: ['templates:write'], inputSchema: templateCreateInputSchema, outputSchema: resourceOutputSchema,
    async call({ client }, args) {
      const input = args as {
        name: string; description?: string; publicEntryProtocols?: TemplateAuthoringMetadata['publicEntryProtocols'];
        topologyGraph: ScenarioGraphDraft; variableSchema?: Record<string, unknown>;
        outputSchema?: Record<string, unknown>; defaultNetworkPolicy?: Record<string, unknown>;
      };
      const workspace = await client.getCurrentCloudWorkspace();
      if (!workspace || workspace.isReadOnly || !['alibaba_cloud', 'openstack'].includes(workspace.provider) || !workspace.capabilities?.provisioning) {
        throw new Error('模板创建需要当前已验证且可执行的云账号工作空间。');
      }
      const imageOsHints = await resolveToolImageOsHints(client, input.topologyGraph as Record<string, unknown>);
      const compiled = compileTemplateTopology(input.topologyGraph, {
        ...internalCreateMetadata, cloudProvider: workspace.provider, modulePathOrRef: templateModulePath(workspace.provider),
        name: input.name, ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.publicEntryProtocols ? { publicEntryProtocols: input.publicEntryProtocols } : {}),
      }, imageOsHints);
      const payload: CreateRangeTemplateInput = {
        name: input.name, ...(input.description !== undefined ? { description: input.description } : {}), ...compiled,
        ...(input.variableSchema ? { variableSchema: input.variableSchema } : {}),
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
        ...(input.defaultNetworkPolicy ? { defaultNetworkPolicy: input.defaultNetworkPolicy } : {}),
      };
      return redactTemplate(await client.createRangeTemplate(payload, pickOperation(args)));
    },
  }),
  defineTool('range_template_update', {
    requiredScopes: ['templates:write'], inputSchema: templateUpdateInputSchema, outputSchema: resourceOutputSchema,
    async call({ client }, args) {
      const input = args as { templateId: string; updates: UpdateRangeTemplateInput; expectedRevision: number };
      return redactTemplate(await client.updateRangeTemplate(input.templateId, { ...input.updates, expectedRevision: input.expectedRevision }, pickOperation(args)));
    },
  }),
  defineTool('range_template_clone', {
    requiredScopes: ['templates:write'], inputSchema: templateCloneInputSchema, outputSchema: resourceOutputSchema,
    call: async ({ client }, args) => redactTemplate(await client.cloneRangeTemplate(args.templateId as string, pickOperation(args))),
  }),
  defineTool('range_template_topology_detect_and_save', {
    requiredScopes: ['templates:write'], inputSchema: templateDetectAndSaveInputSchema,
    outputSchema: resultOutputSchema(z.object({ valid: z.literal(true), template: resourceSchema })),
    async call({ client }, args) {
      const input = args as { templateId: string; topologyGraph: ScenarioGraphDraft; expectedRevision: number; publicEntryProtocols?: TemplateAuthoringMetadata['publicEntryProtocols'] };
      const current = await requireTemplate(client.getRangeTemplate(input.templateId), input.templateId);
      if (readTemplateRevision(current) !== input.expectedRevision) throw new Error('模板版本已变化，请刷新后再保存；未覆盖新拓扑');
      const currentGraph = graphFromTemplate(current);
      const topologyGraph = preserveRedactedCustomPasswords(currentGraph, input.topologyGraph);
      const imageOsHints = await resolveToolImageOsHints(client, topologyGraph as Record<string, unknown>, currentGraph as Record<string, unknown>);
      const { primaryVpcCidr: _p, secondaryVpcCidrs: _s, vpcCidr: _v, ...meta } = metadataFromTemplate(withServerOwnedMetadata(current));
      const compiled = compileTemplateTopology(topologyGraph, {
        ...meta, ...(input.publicEntryProtocols ? { publicEntryProtocols: input.publicEntryProtocols } : {}),
      }, imageOsHints);
      const template = await client.saveRangeTemplateTopology(input.templateId, { ...compiled, expectedRevision: input.expectedRevision }, pickOperation(args));
      return redactTemplate({ valid: true, template });
    },
  }),
  defineTool('range_template_publish', {
    requiredScopes: ['templates:publish'], inputSchema: templateLifecycleInputSchema, outputSchema: resourceOutputSchema,
    async call({ client }, args) {
      const templateId = args.templateId as string;
      const current = await requireTemplate(client.getRangeTemplate(templateId), templateId);
      return redactTemplate(await client.publishRangeTemplate(templateId, readTemplateRevision(current), pickOperation(args)));
    },
  }),
  defineTool('range_template_return_to_private', {
    requiredScopes: ['templates:publish'], inputSchema: templateLifecycleInputSchema, outputSchema: resourceOutputSchema,
    async call({ client }, args) {
      const templateId = args.templateId as string;
      const current = await requireTemplate(client.getRangeTemplate(templateId), templateId);
      return redactTemplate(await client.returnRangeTemplateToPrivate(templateId, readTemplateRevision(current), pickOperation(args)));
    },
  }),
  defineTool('range_template_delete', {
    requiredScopes: ['templates:delete'], inputSchema: templateLifecycleInputSchema, outputSchema: removedOutputSchema('templateId'),
    async call({ client }, args) {
      const templateId = args.templateId as string;
      await client.removeRangeTemplate(templateId, pickOperation(args));
      return { removed: true, templateId };
    },
  }),
];

function withServerOwnedMetadata(template: Record<string, unknown>) {
  const spec = template.scenarioTemplateSpec && typeof template.scenarioTemplateSpec === 'object' ? template.scenarioTemplateSpec as Record<string, unknown> : null;
  const meta = spec?.metadata && typeof spec.metadata === 'object' ? spec.metadata as Record<string, unknown> : null;
  const provider = template.cloudProvider === 'openstack' ? 'openstack' : 'alibaba_cloud';
  const nonEmpty = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  return {
    ...template,
    version: nonEmpty(template.version) ?? nonEmpty(meta?.version) ?? internalCreateMetadata.version,
    modulePathOrRef: nonEmpty(template.modulePathOrRef) ?? templateModulePath(provider),
  };
}

function readTemplateRevision(template: Record<string, unknown>) {
  if (typeof template.revision !== 'number' || !Number.isInteger(template.revision) || template.revision < 1) {
    throw new Error('模板详情缺少有效 revision，无法安全写入');
  }
  return template.revision;
}

async function requireTemplate(promise: Promise<Record<string, unknown> | null>, templateId: string) {
  const result = await promise;
  if (!result) throw new Error(`模板不存在或无访问权限：${templateId}`);
  return result;
}

function preserveRedactedCustomPasswords(currentGraph: ScenarioGraphDraft, requestedGraph: ScenarioGraphDraft): ScenarioGraphDraft {
  const currentEcsById = new Map(currentGraph.nodes.filter((n) => n.kind === 'ecs').map((n) => [n.id, n]));
  return {
    ...requestedGraph,
    nodes: requestedGraph.nodes.map((node) => {
      if (node.kind !== 'ecs' || typeof node.customPassword === 'string') return node;
      const currentNode = currentEcsById.get(node.id);
      return typeof currentNode?.customPassword === 'string' && currentNode.customPassword.length > 0
        ? { ...node, customPassword: currentNode.customPassword }
        : node;
    }),
  };
}

import type { OperationRequest, PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import {
  getMcpToolCatalogEntry,
  queryMcpToolSchema,
  type McpToolCatalogEntry,
  type McpToolSchemaLeafExtra,
  type McpToolSchemaQueryOptions,
} from '@aliyun-cyber-range/scenario-runtime';
import * as z from 'zod/v4';

import type { PlatformScope, ToolContext, ToolDefinition } from './tool-context';

export type ManagedToolSpec<TArgs = Record<string, unknown>> = {
  description?: string;
  requiredScopes: PlatformScope[];
  inputSchema: z.ZodType;
  outputSchema?: z.ZodType;
  useWhen?: string;
  avoidWhen?: string;
  call(context: ToolContext, args: TArgs): Promise<unknown>;
};

export function defineTool<TArgs = Record<string, unknown>>(
  name: string,
  spec: ManagedToolSpec<TArgs>,
): ToolDefinition<TArgs> {
  const catalog = getMcpToolCatalogEntry(name);
  if (!catalog) {
    throw new Error(`MCP tool "${name}" is missing from MCP_TOOL_CATALOG`);
  }
  return {
    name: catalog.name,
    title: catalog.title,
    description: spec.description ?? catalog.description,
    requiredScopes: spec.requiredScopes,
    adminOnly: catalog.adminOnly,
    readOnlyHint: catalog.annotations.readOnlyHint,
    annotations: {
      destructiveHint: catalog.annotations.destructiveHint,
      idempotentHint: catalog.annotations.idempotentHint,
      openWorldHint: catalog.annotations.openWorldHint,
    },
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    call: spec.call,
  };
}

export function pickOperation(args: Record<string, unknown>): OperationRequest {
  return {
    idempotencyKey: args.idempotencyKey as string | undefined,
    confirmationId: args.confirmationId as string | undefined,
  };
}

export function requireClientMethod<K extends keyof PlatformApiClientLike>(
  client: PlatformApiClientLike,
  key: K,
  message?: string,
): NonNullable<PlatformApiClientLike[K]> {
  const fn = client[key];
  if (typeof fn !== 'function') {
    throw new Error(message ?? `Platform API client method "${String(key)}" is unavailable`);
  }
  return fn.bind(client) as NonNullable<PlatformApiClientLike[K]>;
}

function extractParametersFromZod(schema: z.ZodType): {
  parameters: Record<string, unknown>;
  constraints: Record<string, unknown>;
} {
  try {
    const jsonSchema = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
    const properties = (jsonSchema.properties && typeof jsonSchema.properties === 'object'
      ? jsonSchema.properties
      : {}) as Record<string, unknown>;
    const required = Array.isArray(jsonSchema.required)
      ? jsonSchema.required.filter((item): item is string => typeof item === 'string')
      : [];
    const constraints: Record<string, unknown> = {
      strictUnknownKeysRejected: jsonSchema.additionalProperties === false,
      ...(required.length ? { required } : {}),
    };
    return { parameters: properties, constraints };
  } catch {
    return { parameters: {}, constraints: { strictUnknownKeysRejected: true } };
  }
}

export function buildRuntimeSchemaIndex(
  tools: readonly ToolDefinition[],
): Map<string, McpToolSchemaLeafExtra> {
  const index = new Map<string, McpToolSchemaLeafExtra>();
  for (const tool of tools) {
    const catalog: McpToolCatalogEntry | undefined = getMcpToolCatalogEntry(tool.name);
    const { parameters, constraints } = extractParametersFromZod(tool.inputSchema);
    index.set(tool.name, {
      description: tool.description,
      requiredScopes: tool.requiredScopes,
      parameters,
      constraints: {
        ...constraints,
        ...(catalog?.confirmation === 'user_required' ? { requiresUserConfirmation: true } : {}),
      },
    });
  }
  return index;
}

export function queryRuntimeToolSchema(
  tools: readonly ToolDefinition[],
  options: Omit<McpToolSchemaQueryOptions, 'runtimeDetailsByName'> = {},
) {
  return queryMcpToolSchema({
    ...options,
    runtimeDetailsByName: buildRuntimeSchemaIndex(tools),
  });
}

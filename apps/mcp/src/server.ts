import { PlatformApiError, type PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import {
  canAccessMcpTool,
  getMcpToolCatalogEntry,
  type McpToolAccessContext,
} from '@aliyun-cyber-range/scenario-runtime';

import { billingTools } from './tools/billing';
import { imageTools } from './tools/images';
import { jobTools } from './tools/jobs';
import { resultOutputSchema } from './tools/output-schemas';
import { rangeTools } from './tools/ranges';
import { resourceAlertTools } from './tools/resource-alerts';
import { settingsTools } from './tools/settings';
import { singleInstanceTools } from './tools/single-instances';
import { teachingTools } from './tools/teaching';
import { templateTools } from './tools/templates';
import type { ToolContext, ToolDefinition } from './tools/tool-context';
import { classifyToolError, sanitizeThrownError, sanitizeToolError, toToolResult } from './tools/tool-result';
import { DEFAULT_RUNTIME_POLICY, type McpRuntimePolicy } from './runtime-policy';

const tools: readonly ToolDefinition[] = [
  ...imageTools,
  ...singleInstanceTools,
  ...templateTools,
  ...rangeTools,
  ...teachingTools,
  ...billingTools,
  ...settingsTools,
  ...jobTools,
  ...resourceAlertTools,
];
const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
const genericOutputSchema = resultOutputSchema();

export const MCP_SERVER_DISABLED_MESSAGE = 'MCP Server 已被平台管理员关闭';
export const MCP_TOOL_DISABLED_MESSAGE = '该 MCP 工具已被管理员禁用';
export const MCP_TOOL_FORBIDDEN_MESSAGE = '当前账号没有该 MCP 工具的使用权限';

export function getRegisteredTools(_authMode: string | undefined = process.env.PLATFORM_AUTH_MODE): readonly ToolDefinition[] {
  return tools;
}

export type ToolRegistryOptions = {
  runtimePolicy?: McpRuntimePolicy;
};

export function createToolRegistry(client: PlatformApiClientLike, options: ToolRegistryOptions = {}) {
  const available = getRegisteredTools();
  const policy = options.runtimePolicy ?? DEFAULT_RUNTIME_POLICY;
  const disabledSet = new Set(policy.disabledTools);

  return {
    listTools(scopes: string[], role?: 'admin' | 'user', access?: McpToolAccessContext) {
      if (policy.enabled === false) return [];
      const scopeSet = new Set(scopes);
      return available
        .filter((tool) => !disabledSet.has(tool.name) && canAccess(tool, scopeSet, role, access))
        .map((tool) => describe(tool));
    },
    getRejectionReason(name: string, scopes: string[], role?: 'admin' | 'user', access?: McpToolAccessContext): string | null {
      if (policy.enabled === false) return MCP_SERVER_DISABLED_MESSAGE;
      if (disabledSet.has(name)) return MCP_TOOL_DISABLED_MESSAGE;
      const tool = toolsByName.get(name);
      if (!tool) return `Unknown tool: ${name}`;
      if (!canAccess(tool, new Set(scopes), role, access)) return MCP_TOOL_FORBIDDEN_MESSAGE;
      return null;
    },
    async callTool(
      name: string,
      scopes: string[],
      args: Record<string, unknown>,
      role?: 'admin' | 'user',
      access?: McpToolAccessContext,
    ) {
      if (policy.enabled === false) throw new Error(MCP_SERVER_DISABLED_MESSAGE);
      if (disabledSet.has(name)) throw new Error(MCP_TOOL_DISABLED_MESSAGE);
      const tool = toolsByName.get(name);
      if (!tool) throw new Error(`Unknown tool: ${name}`);

      const scopeSet = new Set(scopes);
      if (!canAccess(tool, scopeSet, role, access)) throw new Error(`Forbidden tool: ${name}`);

      const parsed = tool.inputSchema.safeParse(args);
      if (!parsed.success) {
        const details = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
          .join('; ');
        throw sanitizeThrownError(new Error(`Invalid input for ${name}: ${details}`), args);
      }

      try {
        const result = await tool.call({ client, scopes: scopeSet } satisfies ToolContext, parsed.data as Record<string, unknown>);
        return toToolResult(result);
      } catch (error) {
        if (error instanceof PlatformApiError) {
          const sanitized = sanitizeToolError(error.details ?? { status: error.status, message: error.message }, parsed.data);
          const errorClassification = classifyToolError(error, parsed.data, name);
          return toToolResult({ error: sanitized }, true, { errorClassification });
        }
        throw sanitizeThrownError(error, parsed.data);
      }
    },
  };
}

function canAccess(tool: ToolDefinition, scopes: Set<string>, role?: 'admin' | 'user', access?: McpToolAccessContext) {
  if (!tool.requiredScopes.every((scope) => scopes.has(scope))) return false;
  if (access?.rbacMode === 'enforce' && access.permissions) {
    const entry = getMcpToolCatalogEntry(tool.name);
    return entry ? canAccessMcpTool(entry, access) : false;
  }
  return !tool.adminOnly || role === 'admin';
}

function describe(tool: ToolDefinition) {
  const entry = getMcpToolCatalogEntry(tool.name);
  return {
    name: tool.name,
    title: tool.title ?? entry?.title ?? tool.name,
    description: tool.description,
    annotations: {
      readOnlyHint: entry ? entry.annotations.readOnlyHint : tool.readOnlyHint === true,
      destructiveHint: entry ? entry.annotations.destructiveHint : tool.annotations?.destructiveHint ?? false,
      idempotentHint: entry ? entry.annotations.idempotentHint : tool.annotations?.idempotentHint ?? tool.readOnlyHint === true,
      openWorldHint: entry ? entry.annotations.openWorldHint : tool.annotations?.openWorldHint ?? true,
    },
    requiredScopes: tool.requiredScopes,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? genericOutputSchema,
  };
}

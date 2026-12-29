import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import type { PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import type { McpToolAccessContext } from '@aliyun-cyber-range/scenario-runtime';

import type { McpRuntimePolicy } from './runtime-policy';
import { createToolRegistry, getRegisteredTools } from './server';
import { queryRuntimeToolSchema } from './tools/framework';
import { classifyToolError, sanitizeThrownError } from './tools/tool-result';

export type SdkServerOptions = {
  runtimePolicy?: McpRuntimePolicy;
  accessContext?: McpToolAccessContext;
};

function registerSchemaResources(server: McpServer, allowedToolNames: ReadonlySet<string>) {
  const tools = getRegisteredTools().filter((tool) => allowedToolNames.has(tool.name));
  const jsonContent = (uri: string, data: unknown) => ({
    contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
  });

  const requireLevel = (
    target: string,
    expectedLevel: 'domain' | 'group' | 'leaf',
  ) => {
    const trimmed = target.trim();
    if (!trimmed) {
      throw new McpError(ErrorCode.InvalidParams, `Schema ${expectedLevel} target must not be empty.`);
    }
    const result = queryRuntimeToolSchema(tools, {
      target: trimmed,
      compact: true,
      allowedToolNames,
    });
    if (result.level !== expectedLevel) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Schema resource mismatch or unauthorized target "${trimmed}" (expected ${expectedLevel}, got ${result.level}).`,
      );
    }
    return result;
  };

  server.registerResource(
    'schema-domains',
    'cyber-range://schema',
    { title: 'Cyber Range MCP Schema Domains', description: 'Level 1 progressive schema overview of authorized domains and owning skills.', mimeType: 'application/json' },
    async (uri) => jsonContent(uri.href, queryRuntimeToolSchema(tools, { compact: true, allowedToolNames })),
  );

  server.registerResource(
    'schema-domain',
    new ResourceTemplate('cyber-range://schema/domains/{domain}', { list: undefined }),
    { title: 'Cyber Range MCP Domain Schema', description: 'Level 2 compact tool listing for one authorized domain.', mimeType: 'application/json' },
    async (uri, vars) => jsonContent(uri.href, requireLevel(String(vars.domain ?? ''), 'domain')),
  );

  server.registerResource(
    'schema-group',
    new ResourceTemplate('cyber-range://schema/groups/{group}', { list: undefined }),
    { title: 'Cyber Range MCP Group Schema', description: 'Level 3 compact tool listing filtered by authorized group or tool prefix.', mimeType: 'application/json' },
    async (uri, vars) => jsonContent(uri.href, requireLevel(String(vars.group ?? ''), 'group')),
  );

  server.registerResource(
    'schema-tool',
    new ResourceTemplate('cyber-range://schema/tools/{toolName}', { list: undefined }),
    { title: 'Cyber Range MCP Tool Leaf Schema', description: 'Level 4 exact tool contract for one authorized tool.', mimeType: 'application/json' },
    async (uri, vars) => jsonContent(uri.href, requireLevel(String(vars.toolName ?? ''), 'leaf')),
  );
}

export function createSdkServer(
  client: PlatformApiClientLike,
  scopes: string[],
  role?: 'admin' | 'user',
  options: SdkServerOptions = {},
) {
  const registry = createToolRegistry(client, { runtimePolicy: options.runtimePolicy });
  const server = new McpServer({
    name: 'aliyun-cyber-range-platform',
    version: '0.0.0',
  });

  const listedTools = registry.listTools(scopes, role, options.accessContext);
  const allowedNames = new Set(listedTools.map((tool) => tool.name));

  registerSchemaResources(server, allowedNames);

  const resolveRequestAuth = (extra: { authInfo?: unknown }) => {
    const authScopes = extra.authInfo ? pickScopes(extra.authInfo).filter((scope) => scopes.includes(scope)) : scopes;
    const requestRole = extra.authInfo ? pickRole(extra.authInfo) : role;
    const effectiveRole = role === 'user' ? 'user' : requestRole;
    const requestAccess = extra.authInfo ? pickAccessContext(extra.authInfo, options.accessContext) : options.accessContext;
    return { authScopes, effectiveRole, requestAccess };
  };

  for (const tool of listedTools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      },
      async (args, extra) => {
        const { authScopes, effectiveRole, requestAccess } = resolveRequestAuth(extra);
        try {
          return await registry.callTool(tool.name, authScopes, args as Record<string, unknown>, effectiveRole, requestAccess);
        } catch (error) {
          throw sanitizeThrownError(error, args);
        }
      },
    );
  }

  const rejectUnlisted = (toolName: string, extra: { authInfo?: unknown }) => {
    const { authScopes, effectiveRole, requestAccess } = resolveRequestAuth(extra);
    const reason = registry.getRejectionReason(toolName, authScopes, effectiveRole, requestAccess)
      ?? `Tool ${toolName} not found`;
    return {
      isError: true,
      content: [{ type: 'text' as const, text: reason }],
      _meta: { errorClassification: classifyToolError(new Error(reason), undefined, toolName) },
    };
  };

  if (listedTools.length === 0) {
    server.server.registerCapabilities({ tools: { listChanged: true } });
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
      rejectUnlisted(request.params.name, extra),
    );
  } else {
    const internalHandlers = (server.server as unknown as {
      _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<unknown>>;
    })._requestHandlers;
    const defaultCallHandler = internalHandlers?.get('tools/call');
    if (defaultCallHandler) {
      server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        if (!allowedNames.has(request.params.name)) {
          return rejectUnlisted(request.params.name, extra);
        }
        return defaultCallHandler(request, extra) as ReturnType<typeof registry.callTool>;
      });
    }
  }

  return server;
}

export function pickRole(authInfo: unknown): 'admin' | 'user' | undefined {
  const extra = (authInfo as { extra?: { role?: unknown; isPlatformManager?: unknown } } | undefined)?.extra;
  if (extra?.isPlatformManager === false) return 'user';
  const role = extra?.role;
  return role === 'admin' || role === 'user' ? role : undefined;
}

export function pickAccessContext(authInfo: unknown, fallback?: McpToolAccessContext): McpToolAccessContext | undefined {
  const extra = (authInfo as {
    extra?: {
      role?: unknown;
      isPlatformManager?: unknown;
      rbacMode?: unknown;
      platformPermissions?: unknown;
    };
  } | undefined)?.extra;
  if (!extra) return fallback;
  const permissions = Array.isArray(extra.platformPermissions)
    ? extra.platformPermissions.filter((item): item is string => typeof item === 'string')
    : undefined;
  const rbacMode = extra.rbacMode === 'enforce' || extra.rbacMode === 'shadow' || extra.rbacMode === 'off'
    ? extra.rbacMode
    : fallback?.rbacMode;
  if (!permissions && !rbacMode && fallback === undefined) return undefined;
  return {
    isPlatformManager: extra.isPlatformManager === true,
    role: extra.role === 'admin' || extra.role === 'user' ? extra.role : fallback?.role,
    rbacMode,
    permissions: permissions ?? fallback?.permissions,
  };
}

function pickScopes(authInfo: unknown) {
  if (!authInfo || typeof authInfo !== 'object' || !('scopes' in authInfo)) return [];
  const scopes = (authInfo as { scopes?: unknown }).scopes;
  return Array.isArray(scopes) ? scopes.filter((item): item is string => typeof item === 'string') : [];
}

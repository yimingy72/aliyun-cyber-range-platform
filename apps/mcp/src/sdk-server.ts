import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import type { PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import type { McpToolAccessContext } from '@aliyun-cyber-range/scenario-runtime';

import type { McpRuntimePolicy } from './runtime-policy';
import { createToolRegistry } from './server';

export type SdkServerOptions = {
  runtimePolicy?: McpRuntimePolicy;
  accessContext?: McpToolAccessContext;
};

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
        const authScopes = extra.authInfo ? pickScopes(extra.authInfo).filter(scope => scopes.includes(scope)) : scopes;
        const requestRole = extra.authInfo ? pickRole(extra.authInfo) : role;
        const effectiveRole = role === 'user' ? 'user' : requestRole;
        const requestAccess = extra.authInfo ? pickAccessContext(extra.authInfo, options.accessContext) : options.accessContext;
        return registry.callTool(tool.name, authScopes, args as Record<string, unknown>, effectiveRole, requestAccess);
      },
    );
  }

  if (listedTools.length === 0) {
    server.server.registerCapabilities({ tools: { listChanged: true } });
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const authScopes = extra.authInfo ? pickScopes(extra.authInfo).filter((scope) => scopes.includes(scope)) : scopes;
      const requestRole = extra.authInfo ? pickRole(extra.authInfo) : role;
      const effectiveRole = role === 'user' ? 'user' : requestRole;
      const requestAccess = extra.authInfo ? pickAccessContext(extra.authInfo, options.accessContext) : options.accessContext;
      const reason = registry.getRejectionReason(request.params.name, authScopes, effectiveRole, requestAccess)
        ?? `Tool ${request.params.name} not found`;
      return {
        isError: true,
        content: [{ type: 'text' as const, text: reason }],
      };
    });
  } else {
    const internalHandlers = (server.server as unknown as {
      _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<unknown>>;
    })._requestHandlers;
    const defaultCallHandler = internalHandlers?.get('tools/call');
    if (defaultCallHandler) {
      server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        if (!allowedNames.has(request.params.name)) {
          const authScopes = extra.authInfo ? pickScopes(extra.authInfo).filter((scope) => scopes.includes(scope)) : scopes;
          const requestRole = extra.authInfo ? pickRole(extra.authInfo) : role;
          const effectiveRole = role === 'user' ? 'user' : requestRole;
          const requestAccess = extra.authInfo ? pickAccessContext(extra.authInfo, options.accessContext) : options.accessContext;
          const reason = registry.getRejectionReason(request.params.name, authScopes, effectiveRole, requestAccess)
            ?? `Tool ${request.params.name} not found`;
          return {
            isError: true,
            content: [{ type: 'text' as const, text: reason }],
          };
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
  if (!authInfo || typeof authInfo !== 'object' || !('scopes' in authInfo)) {
    return [];
  }

  const scopes = (authInfo as { scopes?: unknown }).scopes;

  return Array.isArray(scopes) ? scopes.filter((item): item is string => typeof item === 'string') : [];
}

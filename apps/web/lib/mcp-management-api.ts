import type {
  McpManagementConfigView,
  McpServiceHealthStatus,
  UpdateMcpConfigInput,
} from '@aliyun-cyber-range/platform-api-client';
import { renderMcpAgentPrompt } from '@aliyun-cyber-range/scenario-runtime';

import { createAdminHeaders, readJson } from './admin-api';

export type {
  McpManagementConfigView,
  McpServiceHealthStatus,
  UpdateMcpConfigInput,
};

export async function fetchMcpManagementConfig(
  apiBaseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<McpManagementConfigView> {
  const response = await fetch(`${apiBaseUrl}/admin/mcp/config`, {
    headers: createAdminHeaders(token, null),
    cache: 'no-store',
    signal,
  });
  return readJson<McpManagementConfigView>(response);
}

export async function updateMcpManagementConfig(
  apiBaseUrl: string,
  token: string,
  payload: UpdateMcpConfigInput,
): Promise<McpManagementConfigView> {
  const response = await fetch(`${apiBaseUrl}/admin/mcp/config`, {
    method: 'PATCH',
    headers: createAdminHeaders(token, null),
    body: JSON.stringify(payload),
  });
  return readJson<McpManagementConfigView>(response);
}

export function resolveMcpEndpointUrl(mcpPublicUrl: string | null | undefined): string {
  const configured = mcpPublicUrl?.trim();
  if (configured) return configured;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/mcp`;
  }
  return 'http://localhost:8787/mcp';
}

export function buildRenderedAgentPrompt(
  template: string | null | undefined,
  options: { mcpUrl: string; roleLabel: string; usableToolCount: number },
): string {
  return renderMcpAgentPrompt(template, options);
}

export type McpCliCommandItem = {
  id: 'claude' | 'codex' | 'orca';
  label: string;
  command: string;
};

export function buildMcpCliCommands(mcpUrl: string): readonly McpCliCommandItem[] {
  return [
    {
      id: 'claude',
      label: 'Claude Code',
      command: `claude mcp add --transport http aliyun-cyber-range ${mcpUrl}`,
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      command: `codex mcp add aliyun-cyber-range --url ${mcpUrl}`,
    },
    {
      id: 'orca',
      label: '通用 / Orca',
      command: `mcp add --name aliyun-cyber-range --transport http --url ${mcpUrl}`,
    },
  ];
}

export function buildMcpClientJson(mcpUrl: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        'aliyun-cyber-range': {
          type: 'http',
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
}

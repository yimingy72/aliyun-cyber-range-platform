export type McpToolOperationType = 'read' | 'write' | 'destructive';

export type McpToolGroupId =
  | 'workspace_settings'
  | 'images'
  | 'templates'
  | 'single_instances'
  | 'ranges'
  | 'teaching'
  | 'billing_patrol';

export type McpRoleBadge = '平台管理员' | '靶场制作员' | '靶场管理员' | '教师' | '教学管理员';

export type McpServiceHealthStatus = {
  reachable: boolean;
  ok: boolean;
  mcpEnabled: boolean | null;
  checkedAt: string;
  error: string | null;
};

export type McpToolStateItem = {
  name: string;
  title: string;
  description: string;
  group: McpToolGroupId;
  groupLabel: string;
  operationType: McpToolOperationType;
  requiredPermissions: readonly string[];
  roleLabels: readonly McpRoleBadge[];
  adminOnly: boolean;
  enabled: boolean;
  allowedForCurrentUser: boolean;
  usableForCurrentUser: boolean;
};

export type McpToolGroupSummary = {
  id: McpToolGroupId;
  label: string;
  totalCount: number;
  enabledCount: number;
  usableCount: number;
};

export type McpRuntimePolicySnapshot = {
  enabled: boolean;
  disabledTools: string[];
  updatedAt: string | null;
};

export type McpManagementConfigView = {
  enabled: boolean;
  agentPrompt: string;
  customAgentPrompt: string | null;
  defaultAgentPrompt: string;
  renderedAgentPrompt: string;
  mcpPublicUrl: string | null;
  disabledTools: string[];
  updatedAt: string | null;
  updatedByUserId: string | null;
  updatedByUsername: string | null;
  canManage: boolean;
  roleLabel: string;
  serviceStatus: McpServiceHealthStatus;
  summary: {
    totalTools: number;
    enabledTools: number;
    disabledTools: number;
    usableTools: number;
  };
  groups: McpToolGroupSummary[];
  tools: McpToolStateItem[];
};

export type UpdateMcpConfigInput = {
  enabled?: boolean;
  agentPrompt?: string | null;
  resetAgentPrompt?: boolean;
  disabledTools?: string[];
  toolToggle?: { name: string; enabled: boolean };
  groupToggle?: { group: McpToolGroupId; enabled: boolean };
  presetAction?: 'enable_all' | 'read_only_only';
};

import { BadRequestException, ForbiddenException, Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import {
  canAccessMcpTool,
  DEFAULT_MCP_AGENT_PROMPT,
  getActiveMcpToolCatalog,
  MCP_TOOL_CATALOG_BY_NAME,
  MCP_TOOL_GROUP_LABELS,
  MCP_TOOL_GROUPS,
  renderMcpAgentPrompt,
  type McpRoleBadge,
  type McpToolGroupId,
  type McpToolOperationType,
} from '@aliyun-cyber-range/scenario-runtime/compiled';

import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { usesKeycloakRoles } from '../auth/keycloak-identity.service';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { platformRbacMode } from '../authorization/permission-catalog';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { PrismaService } from '../database/prisma.service';
import type { SessionUserProfile } from './admin-user-auth';

export const MCP_CONFIG_ROW_ID = 'default';
const MAX_AGENT_PROMPT_LENGTH = 2000;
const HEALTH_PROBE_TIMEOUT_MS = 2000;

export interface McpServiceHealthStatus {
  reachable: boolean;
  ok: boolean;
  mcpEnabled: boolean | null;
  checkedAt: string;
  error: string | null;
}

export interface McpToolStateItem {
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
}

export interface McpToolGroupSummary {
  id: McpToolGroupId;
  label: string;
  totalCount: number;
  enabledCount: number;
  usableCount: number;
}

export interface McpRuntimePolicySnapshot {
  enabled: boolean;
  disabledTools: string[];
  updatedAt: string | null;
}

export interface McpManagementConfigView {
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
}

export interface UpdateMcpConfigPayload {
  enabled?: boolean;
  agentPrompt?: string | null;
  resetAgentPrompt?: boolean;
  disabledTools?: string[];
  toolToggle?: { name: string; enabled: boolean };
  groupToggle?: { group: string; enabled: boolean };
  presetAction?: 'enable_all' | 'read_only_only';
}

type StoredMcpConfig = {
  enabled: boolean;
  agentPrompt: string | null;
  disabledTools: string[];
  updatedByUserId: string | null;
  updatedAt: Date | null;
};

type ResolvedMcpAccess = {
  rbacMode: 'off' | 'shadow' | 'enforce';
  isPlatformManager: boolean;
  canManage: boolean;
  canView: boolean;
  permissions: Set<string> | null;
  roleLabel: string;
};

export type McpHealthProbeFn = () => Promise<McpServiceHealthStatus>;

@Injectable()
export class McpManagementService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly access?: PlatformAccessService,
  ) {}

  async getRuntimePolicy(request: AuthenticatedPlatformRequest): Promise<McpRuntimePolicySnapshot> {
    const resolved = await this.resolveAccess(request.adminUser, { allowRangeLegacyFallback: true });
    if (!resolved.canView) {
      throw new ForbiddenException('当前账号没有查看和使用 MCP 的权限。');
    }
    const stored = await this.readStoredConfig();
    return {
      enabled: stored.enabled,
      disabledTools: stored.disabledTools,
      updatedAt: stored.updatedAt ? stored.updatedAt.toISOString() : null,
    };
  }

  async getStatus(
    request: AuthenticatedPlatformRequest,
    probe: McpHealthProbeFn = () => this.probeMcpHealth(),
  ): Promise<{ enabled: boolean; serviceStatus: McpServiceHealthStatus; updatedAt: string | null }> {
    const resolved = await this.resolveAccess(request.adminUser);
    if (!resolved.canView) {
      throw new ForbiddenException('当前账号没有查看和使用 MCP 的权限。');
    }
    const [stored, serviceStatus] = await Promise.all([this.readStoredConfig(), probe()]);
    return {
      enabled: stored.enabled,
      serviceStatus,
      updatedAt: stored.updatedAt ? stored.updatedAt.toISOString() : null,
    };
  }

  async getTools(request: AuthenticatedPlatformRequest): Promise<{
    enabled: boolean;
    canManage: boolean;
    summary: McpManagementConfigView['summary'];
    groups: McpToolGroupSummary[];
    tools: McpToolStateItem[];
  }> {
    const resolved = await this.resolveAccess(request.adminUser);
    if (!resolved.canView) {
      throw new ForbiddenException('当前账号没有查看和使用 MCP 的权限。');
    }
    const stored = await this.readStoredConfig();
    const catalogView = this.buildToolCatalogView(stored, resolved, request.adminUser.role);
    return {
      enabled: stored.enabled,
      canManage: resolved.canManage,
      ...catalogView,
    };
  }

  async getConfig(
    request: AuthenticatedPlatformRequest,
    probe: McpHealthProbeFn = () => this.probeMcpHealth(),
  ): Promise<McpManagementConfigView> {
    const resolved = await this.resolveAccess(request.adminUser);
    if (!resolved.canView) {
      throw new ForbiddenException('当前账号没有查看和使用 MCP 的权限。');
    }
    const [stored, serviceStatus] = await Promise.all([this.readStoredConfig(), probe()]);
    const updatedByUsername = stored.updatedByUserId
      ? await this.findUsername(stored.updatedByUserId)
      : null;
    const mcpPublicUrl = this.resolveMcpPublicUrl();
    const catalogView = this.buildToolCatalogView(stored, resolved, request.adminUser.role);
    const effectiveTemplate = stored.agentPrompt?.trim() ? stored.agentPrompt.trim() : DEFAULT_MCP_AGENT_PROMPT;
    const renderedAgentPrompt = renderMcpAgentPrompt(effectiveTemplate, {
      mcpUrl: mcpPublicUrl ?? 'https://<平台域名>/mcp',
      roleLabel: resolved.roleLabel,
      usableToolCount: catalogView.summary.usableTools,
    });

    return {
      enabled: stored.enabled,
      agentPrompt: effectiveTemplate,
      customAgentPrompt: stored.agentPrompt,
      defaultAgentPrompt: DEFAULT_MCP_AGENT_PROMPT,
      renderedAgentPrompt,
      mcpPublicUrl,
      disabledTools: resolved.canManage ? stored.disabledTools : [],
      updatedAt: stored.updatedAt ? stored.updatedAt.toISOString() : null,
      updatedByUserId: stored.updatedByUserId,
      updatedByUsername,
      canManage: resolved.canManage,
      roleLabel: resolved.roleLabel,
      serviceStatus,
      ...catalogView,
    };
  }

  async updateConfig(
    request: AuthenticatedPlatformRequest,
    input: UpdateMcpConfigPayload,
    probe: McpHealthProbeFn = () => this.probeMcpHealth(),
  ): Promise<McpManagementConfigView> {
    const resolved = await this.resolveAccess(request.adminUser);
    if (!resolved.canManage) {
      throw new ForbiddenException('仅平台管理员或拥有 MCP 管理权限的账号可修改 MCP 配置。');
    }

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('MCP 配置更新参数无效。');
    }

    const activeCatalog = getActiveMcpToolCatalog(usesKeycloakRoles() ? 'keycloak' : 'legacy');
    const activeNames = new Set(activeCatalog.map((tool) => tool.name));

    await runInSystemCloudWorkspaceScope(() =>
      this.prisma.$transaction(async (tx) => {
        const current = await this.readStoredConfig(tx);
        let nextEnabled = current.enabled;
        let nextAgentPrompt = current.agentPrompt;
        const nextDisabledSet = new Set(current.disabledTools);

        let toggledServer = false;
        let updatedPrompt = false;
        let updatedTools = false;

        if (input.enabled !== undefined) {
          if (typeof input.enabled !== 'boolean') {
            throw new BadRequestException('enabled 必须为布尔值。');
          }
          if (input.enabled !== current.enabled) {
            toggledServer = true;
          }
          nextEnabled = input.enabled;
        }

        if (input.resetAgentPrompt === true) {
          nextAgentPrompt = null;
          updatedPrompt = true;
        } else if (input.agentPrompt !== undefined) {
          if (input.agentPrompt === null) {
            nextAgentPrompt = null;
            updatedPrompt = true;
          } else if (typeof input.agentPrompt === 'string') {
            const trimmed = input.agentPrompt.trim();
            if (trimmed.length > MAX_AGENT_PROMPT_LENGTH) {
              throw new BadRequestException(`给 Agent 的一句话长度不能超过 ${MAX_AGENT_PROMPT_LENGTH} 字。`);
            }
            nextAgentPrompt = trimmed.length > 0 ? trimmed : null;
            updatedPrompt = true;
          } else {
            throw new BadRequestException('agentPrompt 必须为字符串或 null。');
          }
        }

        if (input.disabledTools !== undefined) {
          if (!Array.isArray(input.disabledTools)) {
            throw new BadRequestException('disabledTools 必须为工具名称数组。');
          }
          nextDisabledSet.clear();
          for (const rawName of input.disabledTools) {
            if (typeof rawName !== 'string' || !MCP_TOOL_CATALOG_BY_NAME.has(rawName)) {
              throw new BadRequestException(`未知的 MCP 工具：${String(rawName)}`);
            }
            nextDisabledSet.add(rawName);
          }
          updatedTools = true;
        }

        if (input.toolToggle !== undefined) {
          const { name, enabled } = input.toolToggle ?? {};
          if (typeof name !== 'string' || !MCP_TOOL_CATALOG_BY_NAME.has(name) || typeof enabled !== 'boolean') {
            throw new BadRequestException('工具开关参数无效。');
          }
          if (enabled) {
            nextDisabledSet.delete(name);
          } else {
            nextDisabledSet.add(name);
          }
          updatedTools = true;
        }

        if (input.groupToggle !== undefined) {
          const { group, enabled } = input.groupToggle ?? {};
          const validGroup = MCP_TOOL_GROUPS.some((item) => item.id === group);
          if (!validGroup || typeof enabled !== 'boolean') {
            throw new BadRequestException('工具分组开关参数无效。');
          }
          for (const tool of activeCatalog) {
            if (tool.group !== group) continue;
            if (enabled) nextDisabledSet.delete(tool.name);
            else nextDisabledSet.add(tool.name);
          }
          updatedTools = true;
        }

        if (input.presetAction !== undefined) {
          if (input.presetAction === 'enable_all') {
            for (const name of activeNames) nextDisabledSet.delete(name);
            updatedTools = true;
          } else if (input.presetAction === 'read_only_only') {
            for (const tool of activeCatalog) {
              if (tool.operationType === 'read') nextDisabledSet.delete(tool.name);
              else nextDisabledSet.add(tool.name);
            }
            updatedTools = true;
          } else {
            throw new BadRequestException('不支持的快捷策略。');
          }
        }

        const nextDisabledTools = [...nextDisabledSet].sort();

        await tx.mcpRuntimeConfig.upsert({
          where: { id: MCP_CONFIG_ROW_ID },
          create: {
            id: MCP_CONFIG_ROW_ID,
            enabled: nextEnabled,
            agentPrompt: nextAgentPrompt,
            disabledTools: nextDisabledTools,
            updatedByUserId: request.adminUser.id,
          },
          update: {
            enabled: nextEnabled,
            agentPrompt: nextAgentPrompt,
            disabledTools: nextDisabledTools,
            updatedByUserId: request.adminUser.id,
          },
        });

        const changeKinds = [toggledServer, updatedPrompt, updatedTools].filter(Boolean).length;
        const auditAction =
          changeKinds === 1 && toggledServer
            ? 'mcp_server_toggle'
            : changeKinds === 1 && updatedPrompt
              ? 'mcp_agent_prompt_update'
              : changeKinds === 1 && updatedTools
                ? 'mcp_tools_update'
                : 'mcp_config_update';

        await recordPlatformAudit(
          tx,
          request,
          auditAction,
          MCP_CONFIG_ROW_ID,
          {
            name: 'MCP 服务配置',
            before: {
              status: current.enabled ? '已开启' : '已关闭',
              disabledToolsCount: current.disabledTools.length,
              hasCustomPrompt: Boolean(current.agentPrompt),
            },
            after: {
              status: nextEnabled ? '已开启' : '已关闭',
              disabledToolsCount: nextDisabledTools.length,
              hasCustomPrompt: Boolean(nextAgentPrompt),
            },
            ...(input.toolToggle ? { toolName: input.toolToggle.name, toolEnabled: input.toolToggle.enabled } : {}),
            ...(input.groupToggle ? { group: input.groupToggle.group, groupEnabled: input.groupToggle.enabled } : {}),
            ...(input.presetAction ? { presetAction: input.presetAction } : {}),
          },
          'mcp_runtime_config',
        );
      }),
    );

    return this.getConfig(request, probe);
  }

  async probeMcpHealth(): Promise<McpServiceHealthStatus> {
    const checkedAt = new Date().toISOString();
    const internalBase = (process.env.MCP_INTERNAL_URL?.trim() || 'http://mcp:8787').replace(/\/$/, '');
    try {
      const response = await fetch(`${internalBase}/healthz`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          reachable: false,
          ok: false,
          mcpEnabled: null,
          checkedAt,
          error: `MCP 健康检查返回 HTTP ${response.status}`,
        };
      }
      const payload = (await response.json().catch(() => null)) as { ok?: unknown; mcpEnabled?: unknown } | null;
      return {
        reachable: true,
        ok: payload?.ok === true,
        mcpEnabled: typeof payload?.mcpEnabled === 'boolean' ? payload.mcpEnabled : null,
        checkedAt,
        error: null,
      };
    } catch {
      return {
        reachable: false,
        ok: false,
        mcpEnabled: null,
        checkedAt,
        error: '暂未连接到 MCP 服务进程',
      };
    }
  }

  private resolveMcpPublicUrl(): string | null {
    const raw = process.env.MCP_PUBLIC_URL?.trim();
    return raw && raw.length > 0 ? raw : null;
  }

  private async readStoredConfig(db: Prisma.TransactionClient = this.prisma): Promise<StoredMcpConfig> {
    const row = await runInSystemCloudWorkspaceScope(() =>
      db.mcpRuntimeConfig.findUnique({ where: { id: MCP_CONFIG_ROW_ID } }),
    );
    if (!row) {
      return {
        enabled: true,
        agentPrompt: null,
        disabledTools: [],
        updatedByUserId: null,
        updatedAt: null,
      };
    }
    const disabledTools = Array.isArray(row.disabledTools)
      ? row.disabledTools.filter((item): item is string => typeof item === 'string' && MCP_TOOL_CATALOG_BY_NAME.has(item))
      : [];
    return {
      enabled: row.enabled,
      agentPrompt: row.agentPrompt,
      disabledTools: [...new Set(disabledTools)].sort(),
      updatedByUserId: row.updatedByUserId,
      updatedAt: row.updatedAt,
    };
  }

  private async findUsername(userId: string): Promise<string | null> {
    try {
      const user = await runInSystemCloudWorkspaceScope(() =>
        this.prisma.platformUser.findUnique({
          where: { id: userId },
          select: { displayName: true, loginUsername: true, username: true },
        }),
      );
      return user?.displayName?.trim() || user?.loginUsername?.trim() || user?.username?.trim() || null;
    } catch {
      return null;
    }
  }

  private async resolveAccess(
    actor: SessionUserProfile,
    options: { allowRangeLegacyFallback?: boolean } = {},
  ): Promise<ResolvedMcpAccess> {
    const rbacMode = platformRbacMode();
    if (rbacMode !== 'enforce') {
      const isPlatformManager = actor.isPlatformManager === true && actor.role === 'admin';
      return {
        rbacMode,
        isPlatformManager,
        canManage: isPlatformManager,
        canView: true,
        permissions: null,
        roleLabel: isPlatformManager ? '平台管理员' : '靶场制作员',
      };
    }

    if (!this.access) {
      throw new ForbiddenException('平台权限服务不可用。');
    }

    const [summary, isAdmin] = await Promise.all([
      this.access.summarize(actor.id),
      this.access.platformAdmin(actor),
    ]);

    const allPermissions = new Set<string>();
    const platformPermissions = new Set<string>();
    const roleNames: string[] = [];
    if (summary.rbacMode === 'enforce') {
      for (const permission of summary.permissions ?? []) {
        allPermissions.add(permission);
        platformPermissions.add(permission);
      }
      for (const grant of summary.permissionGrants ?? []) {
        for (const permission of grant.permissions) {
          allPermissions.add(permission);
          if (grant.scopeType === 'platform') {
            platformPermissions.add(permission);
          }
        }
      }
      for (const role of summary.roles ?? []) {
        if (role.name) roleNames.push(role.name);
      }
    }

    const canManage = isAdmin || platformPermissions.has('platform.mcp.manage');
    const canView =
      canManage ||
      allPermissions.has('platform.mcp.use') ||
      (options.allowRangeLegacyFallback === true && allPermissions.has('module.range.access'));
    const roleLabel = roleNames.length > 0 ? roleNames.join('、') : isAdmin ? '平台管理员' : '平台成员';

    return {
      rbacMode,
      isPlatformManager: isAdmin,
      canManage,
      canView,
      permissions: allPermissions,
      roleLabel,
    };
  }

  private buildToolCatalogView(
    stored: StoredMcpConfig,
    resolved: ResolvedMcpAccess,
    role: 'admin' | 'user',
  ): {
    summary: McpManagementConfigView['summary'];
    groups: McpToolGroupSummary[];
    tools: McpToolStateItem[];
  } {
    const activeCatalog = getActiveMcpToolCatalog(usesKeycloakRoles() ? 'keycloak' : 'legacy');
    const disabledSet = new Set(stored.disabledTools);

    const evaluated: McpToolStateItem[] = activeCatalog.map((tool) => {
      const enabled = !disabledSet.has(tool.name);
      const allowedForCurrentUser = canAccessMcpTool(tool, {
        isPlatformManager: resolved.isPlatformManager,
        rbacMode: resolved.rbacMode,
        role,
        permissions: resolved.permissions,
      });
      return {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        group: tool.group,
        groupLabel: MCP_TOOL_GROUP_LABELS[tool.group],
        operationType: tool.operationType,
        requiredPermissions: tool.requiredPermissions,
        roleLabels: tool.roleLabels,
        adminOnly: tool.adminOnly,
        enabled,
        allowedForCurrentUser,
        usableForCurrentUser: stored.enabled && enabled && allowedForCurrentUser,
      };
    });

    // Non-admins only receive enabled tools they are permitted to use.
    const visibleTools = resolved.canManage
      ? evaluated
      : evaluated.filter((tool) => tool.allowedForCurrentUser && tool.enabled);

    const totalTools = evaluated.length;
    const enabledTools = evaluated.filter((tool) => tool.enabled).length;
    const disabledTools = totalTools - enabledTools;
    const usableTools = evaluated.filter((tool) => tool.usableForCurrentUser).length;

    const groups: McpToolGroupSummary[] = MCP_TOOL_GROUPS.map((group) => {
      const groupAll = evaluated.filter((tool) => tool.group === group.id);
      const groupVisible = visibleTools.filter((tool) => tool.group === group.id);
      return {
        id: group.id,
        label: group.label,
        totalCount: resolved.canManage ? groupAll.length : groupVisible.length,
        enabledCount: resolved.canManage ? groupAll.filter((tool) => tool.enabled).length : groupVisible.length,
        usableCount: groupAll.filter((tool) => tool.usableForCurrentUser).length,
      };
    }).filter((group) => (resolved.canManage ? group.totalCount > 0 : group.totalCount > 0));

    return {
      summary: {
        totalTools,
        enabledTools,
        disabledTools,
        usableTools,
      },
      groups,
      tools: visibleTools,
    };
  }
}

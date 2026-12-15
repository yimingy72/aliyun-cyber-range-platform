import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { McpManagementService, type McpServiceHealthStatus } from '../src/admin/mcp-management.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PRESET_ROLES, type PresetRoleKey } from '../src/authorization/permission-catalog';
import type { PlatformAccessService } from '../src/authorization/platform-access.service';
import type { PrismaService } from '../src/database/prisma.service';

type StoredRow = {
  id: string;
  enabled: boolean;
  agentPrompt: string | null;
  disabledTools: string[];
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function createHarness() {
  let storedRow: StoredRow | null = null;
  const auditEvents: Array<Record<string, unknown>> = [];
  const users = new Map<string, { id: string; displayName: string; loginUsername: string; username: string }>([
    ['admin-1', { id: 'admin-1', displayName: '平台超管', loginUsername: 'admin', username: 'admin' }],
    ['teacher-1', { id: 'teacher-1', displayName: '张老师', loginUsername: 'teacher1', username: 'teacher1' }],
    ['author-1', { id: 'author-1', displayName: '李制作员', loginUsername: 'author1', username: 'author1' }],
    ['learner-1', { id: 'learner-1', displayName: '王同学', loginUsername: 'learner1', username: 'learner1' }],
    ['mcp-mgr-1', { id: 'mcp-mgr-1', displayName: 'MCP专员', loginUsername: 'mcpmgr', username: 'mcpmgr' }],
  ]);

  const tx = {
    mcpRuntimeConfig: {
      findUnique: jest.fn(async () => storedRow),
      upsert: jest.fn(async ({ create, update }: { create: Partial<StoredRow>; update: Partial<StoredRow> }) => {
        const now = new Date('2026-12-15T06:00:00.000Z');
        if (!storedRow) {
          storedRow = {
            id: 'default',
            enabled: create.enabled ?? true,
            agentPrompt: create.agentPrompt ?? null,
            disabledTools: (create.disabledTools as string[]) ?? [],
            updatedByUserId: create.updatedByUserId ?? null,
            createdAt: now,
            updatedAt: now,
          };
        } else {
          storedRow = {
            ...storedRow,
            enabled: update.enabled ?? storedRow.enabled,
            agentPrompt: update.agentPrompt !== undefined ? update.agentPrompt : storedRow.agentPrompt,
            disabledTools: (update.disabledTools as string[]) ?? storedRow.disabledTools,
            updatedByUserId: update.updatedByUserId ?? storedRow.updatedByUserId,
            updatedAt: now,
          };
        }
        return storedRow;
      }),
    },
    platformAuditEvent: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        auditEvents.push(data);
        return { id: `audit-${auditEvents.length}`, ...data };
      }),
    },
    platformUser: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
    },
  };

  const prisma = {
    ...tx,
    $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  } as unknown as PrismaService;

  const summaries = new Map<string, { isAdmin: boolean; summary: Record<string, unknown> }>();
  const registerPresetUser = (userId: string, roleKey: PresetRoleKey, scopeType: 'platform' | 'workspace' = 'workspace') => {
    const role = PRESET_ROLES[roleKey];
    const isAdmin = roleKey === 'platform_admin';
    summaries.set(userId, {
      isAdmin,
      summary: {
        rbacMode: 'enforce',
        roles: [{ id: `role-${roleKey}`, name: role.name }],
        permissions: scopeType === 'platform' ? [...role.permissions] : [],
        permissionGrants: [
          {
            scopeType,
            scopeId: scopeType === 'platform' ? '' : 'ws-1',
            permissions: [...role.permissions],
          },
        ],
      },
    });
  };

  registerPresetUser('admin-1', 'platform_admin', 'platform');
  registerPresetUser('teacher-1', 'teacher', 'workspace');
  registerPresetUser('author-1', 'range_author', 'workspace');
  registerPresetUser('learner-1', 'learner', 'platform');
  summaries.set('mcp-mgr-1', {
    isAdmin: false,
    summary: {
      rbacMode: 'enforce',
      roles: [{ id: 'role-custom-mcp', name: 'MCP 管理员' }],
      permissions: ['module.workbench.access', 'platform.mcp.use', 'platform.mcp.manage'],
      permissionGrants: [
        {
          scopeType: 'platform',
          scopeId: '',
          permissions: ['module.workbench.access', 'platform.mcp.use', 'platform.mcp.manage'],
        },
      ],
    },
  });

  const access = {
    summarize: jest.fn(async (userId: string) => summaries.get(userId)?.summary ?? { rbacMode: 'enforce', roles: [], permissions: [], permissionGrants: [] }),
    platformAdmin: jest.fn(async (actor: { id: string }) => summaries.get(actor.id)?.isAdmin === true),
  } as unknown as PlatformAccessService;

  const healthyProbe = jest.fn(async (): Promise<McpServiceHealthStatus> => ({
    reachable: true,
    ok: true,
    mcpEnabled: storedRow ? storedRow.enabled : true,
    checkedAt: '2026-12-15T06:00:00.000Z',
    error: null,
  }));

  const service = new McpManagementService(prisma, access);

  const req = (userId: string, role: 'admin' | 'user', isPlatformManager = false): AuthenticatedPlatformRequest =>
    ({
      headers: { 'x-request-id': `req-${userId}` },
      adminUser: { id: userId, username: userId, role, isPlatformManager, cloudWorkspaceId: 'ws-1' },
      authContext: {
        user: { id: userId, username: userId, role, isPlatformManager, cloudWorkspaceId: 'ws-1' },
        source: 'web',
        oauthClientId: 'cyber-range',
      },
    }) as unknown as AuthenticatedPlatformRequest;

  return { service, auditEvents, healthyProbe, req, getStoredRow: () => storedRow };
}

describe('McpManagementService', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      PLATFORM_RBAC_MODE: 'enforce',
      PLATFORM_AUTH_MODE: 'keycloak',
      MCP_PUBLIC_URL: 'https://range.example.com/mcp',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns default config and full tool catalog for platform_admin', async () => {
    const { service, healthyProbe, req } = createHarness();
    const config = await service.getConfig(req('admin-1', 'admin', true), healthyProbe);

    expect(config.enabled).toBe(true);
    expect(config.canManage).toBe(true);
    expect(config.mcpPublicUrl).toBe('https://range.example.com/mcp');
    expect(config.renderedAgentPrompt).toContain('https://range.example.com/mcp');
    expect(config.serviceStatus).toMatchObject({ reachable: true, ok: true, mcpEnabled: true });
    expect(config.tools.some((t) => t.name === 'billing_summary_get')).toBe(true);
    expect(config.tools.some((t) => t.name === 'range_template_list')).toBe(true);
    expect(config.tools.some((t) => t.name === 'teaching_class_list')).toBe(true);
    // Legacy admin_user_* tools are hidden in keycloak mode.
    expect(config.tools.some((t) => t.name === 'admin_user_list')).toBe(false);
  });

  it('filters tools strictly by role permissions for teacher and range_author, and rejects learner', async () => {
    const { service, healthyProbe, req } = createHarness();

    const teacherConfig = await service.getConfig(req('teacher-1', 'user', false), healthyProbe);
    expect(teacherConfig.canManage).toBe(false);
    expect(teacherConfig.tools.length).toBe(6);
    expect(teacherConfig.tools.every((t) => t.group === 'teaching')).toBe(true);
    expect(teacherConfig.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['teaching_class_list', 'teaching_question_list', 'teaching_paper_list', 'teaching_task_list', 'teaching_instance_list']),
    );

    const authorConfig = await service.getConfig(req('author-1', 'user', false), healthyProbe);
    expect(authorConfig.canManage).toBe(false);
    expect(authorConfig.tools.some((t) => t.name === 'range_template_list')).toBe(true);
    expect(authorConfig.tools.some((t) => t.name === 'platform_image_list')).toBe(true);
    expect(authorConfig.tools.some((t) => t.name === 'single_instance_list')).toBe(true);
    expect(authorConfig.tools.some((t) => t.name === 'range_instance_list')).toBe(true);
    expect(authorConfig.tools.some((t) => t.name === 'billing_summary_get')).toBe(false);
    expect(authorConfig.tools.some((t) => t.name === 'cloud_account_bind')).toBe(false);
    expect(authorConfig.tools.some((t) => t.name === 'teaching_class_list')).toBe(false);

    await expect(service.getConfig(req('learner-1', 'user', false), healthyProbe)).rejects.toThrow(ForbiddenException);
  });

  it('blocks non-admin mutations with 403 Forbidden', async () => {
    const { service, healthyProbe, req } = createHarness();

    await expect(service.updateConfig(req('teacher-1', 'user', false), { enabled: false }, healthyProbe)).rejects.toThrow(ForbiddenException);
    await expect(service.updateConfig(req('author-1', 'user', false), { toolToggle: { name: 'range_template_list', enabled: false } }, healthyProbe)).rejects.toThrow(ForbiddenException);
    await expect(service.updateConfig(req('learner-1', 'user', false), { agentPrompt: 'hijack' }, healthyProbe)).rejects.toThrow(ForbiddenException);
  });

  it('persists server toggle, tool toggle, group toggle, preset policies, prompt edits, and writes audit logs', async () => {
    const { service, auditEvents, healthyProbe, req } = createHarness();
    const adminReq = req('admin-1', 'admin', true);

    const disabled = await service.updateConfig(adminReq, { enabled: false }, healthyProbe);
    expect(disabled.enabled).toBe(false);
    expect(auditEvents[0]).toMatchObject({ action: 'mcp_server_toggle', targetType: 'mcp_runtime_config', actorUserId: 'admin-1' });

    const singleToolOff = await service.updateConfig(
      adminReq,
      { enabled: true, toolToggle: { name: 'teaching_class_list', enabled: false } },
      healthyProbe,
    );
    expect(singleToolOff.disabledTools).toContain('teaching_class_list');
    // Teacher no longer sees disabled tool.
    const teacherAfterDisable = await service.getConfig(req('teacher-1', 'user', false), healthyProbe);
    expect(teacherAfterDisable.tools.some((t) => t.name === 'teaching_class_list')).toBe(false);
    expect(teacherAfterDisable.tools.length).toBe(5);

    const readOnlyOnly = await service.updateConfig(adminReq, { presetAction: 'read_only_only' }, healthyProbe);
    expect(readOnlyOnly.tools.filter((t) => t.enabled).every((t) => t.operationType === 'read')).toBe(true);
    expect(auditEvents[auditEvents.length - 1]).toMatchObject({ action: 'mcp_tools_update' });

    const allEnabled = await service.updateConfig(adminReq, { presetAction: 'enable_all' }, healthyProbe);
    expect(allEnabled.disabledTools).toEqual([]);

    const customPrompt = await service.updateConfig(
      adminReq,
      { agentPrompt: '请连接 {{mcpUrl}}，仅执行只读核查。' },
      healthyProbe,
    );
    expect(customPrompt.customAgentPrompt).toBe('请连接 {{mcpUrl}}，仅执行只读核查。');
    expect(customPrompt.renderedAgentPrompt).toBe('请连接 https://range.example.com/mcp，仅执行只读核查。');
    expect(auditEvents[auditEvents.length - 1]).toMatchObject({ action: 'mcp_agent_prompt_update' });

    const resetPrompt = await service.updateConfig(adminReq, { resetAgentPrompt: true }, healthyProbe);
    expect(resetPrompt.customAgentPrompt).toBeNull();
    expect(resetPrompt.agentPrompt).toBe(resetPrompt.defaultAgentPrompt);

    // Custom role with platform.mcp.manage is also allowed to update.
    const customMgr = await service.updateConfig(
      req('mcp-mgr-1', 'user', false),
      { groupToggle: { group: 'billing_patrol', enabled: false } },
      healthyProbe,
    );
    expect(customMgr.canManage).toBe(true);
    expect(customMgr.tools.filter((t) => t.group === 'billing_patrol').every((t) => !t.enabled)).toBe(true);
  });

  it('rejects unknown tool names and invalid payloads with 400 BadRequest', async () => {
    const { service, healthyProbe, req } = createHarness();
    const adminReq = req('admin-1', 'admin', true);

    await expect(service.updateConfig(adminReq, { disabledTools: ['nonexistent_tool'] }, healthyProbe)).rejects.toThrow(BadRequestException);
    await expect(service.updateConfig(adminReq, { toolToggle: { name: 'nonexistent_tool', enabled: false } }, healthyProbe)).rejects.toThrow(BadRequestException);
    await expect(service.updateConfig(adminReq, { groupToggle: { group: 'invalid_group', enabled: false } }, healthyProbe)).rejects.toThrow(BadRequestException);
    await expect(service.updateConfig(adminReq, { agentPrompt: 'a'.repeat(2001) }, healthyProbe)).rejects.toThrow(BadRequestException);
  });
});

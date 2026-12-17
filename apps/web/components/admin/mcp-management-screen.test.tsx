import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpManagementConfigView } from '@aliyun-cyber-range/platform-api-client';

const apiMocks = vi.hoisted(() => ({
  fetchConfig: vi.fn(),
  updateConfig: vi.fn(),
}));

const sessionState = vi.hoisted(() => ({
  value: {
    isReady: true,
    token: 'test-token',
    profile: { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true },
  },
}));

const workspaceState = vi.hoisted(() => ({
  value: {
    isReady: true,
    isSwitching: false,
    profile: { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true },
    workspace: { id: 'ws-1', displayName: '默认空间' },
  },
}));

vi.mock('@/lib/mcp-management-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/mcp-management-api')>('@/lib/mcp-management-api');
  return {
    ...actual,
    fetchMcpManagementConfig: apiMocks.fetchConfig,
    updateMcpManagementConfig: apiMocks.updateConfig,
  };
});

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => sessionState.value,
}));

vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => workspaceState.value,
}));

import { McpManagementScreen } from './mcp-management-screen';

function buildAdminConfig(overrides: Partial<McpManagementConfigView> = {}): McpManagementConfigView {
  return {
    enabled: true,
    agentPrompt: '请连接综合靶场平台 MCP 服务（{{mcpUrl}}），在授权范围内协助我操作。',
    customAgentPrompt: null,
    defaultAgentPrompt: '请连接综合靶场平台 MCP 服务（{{mcpUrl}}），在授权范围内协助我操作。',
    renderedAgentPrompt: '请连接综合靶场平台 MCP 服务（https://range.example.com/mcp），在授权范围内协助我操作。',
    mcpPublicUrl: 'https://range.example.com/mcp',
    disabledTools: [],
    updatedAt: '2026-12-15T05:00:00.000Z',
    updatedByUserId: 'admin-1',
    updatedByUsername: '平台管理员',
    canManage: true,
    roleLabel: '平台管理员',
    serviceStatus: {
      reachable: true,
      ok: true,
      mcpEnabled: true,
      checkedAt: '2026-12-15T05:00:00.000Z',
      error: null,
    },
    summary: {
      totalTools: 3,
      enabledTools: 3,
      disabledTools: 0,
      usableTools: 3,
    },
    groups: [
      { id: 'templates', label: '拓扑模板', totalCount: 1, enabledCount: 1, usableCount: 1 },
      { id: 'teaching', label: '教学与考核', totalCount: 1, enabledCount: 1, usableCount: 1 },
      { id: 'billing_patrol', label: '账单与巡检', totalCount: 1, enabledCount: 1, usableCount: 1 },
    ],
    tools: [
      {
        name: 'range_template_list',
        title: '查询靶场模板',
        description: '查询当前可查看的平台模板或我的私有模板。',
        group: 'templates',
        groupLabel: '拓扑模板',
        operationType: 'read',
        requiredPermissions: ['module.range.access', 'range.template.read'],
        roleLabels: ['平台管理员', '靶场制作员'],
        adminOnly: false,
        enabled: true,
        allowedForCurrentUser: true,
        usableForCurrentUser: true,
      },
      {
        name: 'teaching_class_list',
        title: '查询教学班级',
        description: '查询当前账号有权限查看的教学班级列表。',
        group: 'teaching',
        groupLabel: '教学与考核',
        operationType: 'read',
        requiredPermissions: ['module.teaching.access', 'teaching.class.read'],
        roleLabels: ['平台管理员', '教师', '教学管理员'],
        adminOnly: false,
        enabled: true,
        allowedForCurrentUser: true,
        usableForCurrentUser: true,
      },
      {
        name: 'billing_sync',
        title: '同步账单数据',
        description: '按账期从云厂商刷新当前空间账单数据。',
        group: 'billing_patrol',
        groupLabel: '账单与巡检',
        operationType: 'write',
        requiredPermissions: ['platform.settings.manage'],
        roleLabels: ['平台管理员'],
        adminOnly: true,
        enabled: true,
        allowedForCurrentUser: true,
        usableForCurrentUser: true,
      },
    ],
    ...overrides,
  };
}

describe('McpManagementScreen', () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    apiMocks.fetchConfig.mockReset();
    apiMocks.updateConfig.mockReset();
    writeText.mockClear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('supports full admin interactions: server off confirmation, tool toggle, prompt edit/reset, and config copy', async () => {
    const initial = buildAdminConfig();
    apiMocks.fetchConfig.mockResolvedValue(initial);
    apiMocks.updateConfig.mockImplementation(async (_base, _token, payload) => {
      if (payload.enabled === false) {
        return buildAdminConfig({
          enabled: false,
          serviceStatus: { ...initial.serviceStatus, mcpEnabled: false },
          summary: { ...initial.summary, usableTools: 0 },
        });
      }
      if (payload.toolToggle?.name === 'billing_sync') {
        return buildAdminConfig({
          disabledTools: ['billing_sync'],
          summary: { totalTools: 3, enabledTools: 2, disabledTools: 1, usableTools: 2 },
          tools: initial.tools.map((t) => (t.name === 'billing_sync' ? { ...t, enabled: false, usableForCurrentUser: false } : t)),
        });
      }
      if (payload.agentPrompt) {
        return buildAdminConfig({
          agentPrompt: payload.agentPrompt,
          customAgentPrompt: payload.agentPrompt,
          renderedAgentPrompt: payload.agentPrompt.replaceAll('{{mcpUrl}}', 'https://range.example.com/mcp'),
        });
      }
      if (payload.resetAgentPrompt) {
        return initial;
      }
      return initial;
    });

    render(<McpManagementScreen />);

    expect(await screen.findByText('MCP 服务运行中')).toBeTruthy();
    expect(screen.getByText('https://range.example.com/mcp')).toBeTruthy();
    expect(screen.getByText('查询靶场模板')).toBeTruthy();

    // 1. Toggle global MCP Server off -> opens confirm dialog first.
    fireEvent.click(screen.getByRole('switch', { name: '全局 MCP Server 开关' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('关闭 MCP Server？')).toBeTruthy();
    expect(apiMocks.updateConfig).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '确认关闭' }));
    await waitFor(() => expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', { enabled: false }));
    expect(await within(screen.getByTestId('mcp-status-bar')).findByText('MCP 服务已关闭')).toBeTruthy();

    // 2. Toggle single tool switch.
    fireEvent.click(screen.getByRole('switch', { name: '禁用 同步账单数据' }));
    await waitFor(() =>
      expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', {
        toolToggle: { name: 'billing_sync', enabled: false },
      }),
    );

    // 3. Edit and save agent prompt, then restore default.
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const textarea = screen.getByLabelText('编辑给 Agent 的一句话');
    fireEvent.change(textarea, { target: { value: '自定义提示 {{mcpUrl}}' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', {
        agentPrompt: '自定义提示 {{mcpUrl}}',
      }),
    );
    expect((await screen.findByTestId('mcp-rendered-prompt')).textContent).toContain('自定义提示 https://range.example.com/mcp');

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() =>
      expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', {
        resetAgentPrompt: true,
      }),
    );

    // 4. Switch to client JSON and copy; verify copy button sits inside JSON code block, not in the header switcher bar.
    const configCard = screen.getByTestId('mcp-client-config-card');
    const switcherGroup = configCard.querySelector('[role="group"][aria-label="接入配置格式"]');
    const headerActions = switcherGroup?.parentElement;
    expect(headerActions?.querySelectorAll('button').length).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: '客户端 JSON' }));
    expect(headerActions?.querySelectorAll('button').length).toBe(2);
    expect(screen.getByTestId('mcp-client-json').textContent).toContain('https://range.example.com/mcp');
    fireEvent.click(screen.getByRole('button', { name: '复制 JSON' }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
  });

  it('renders a strictly read-only access view for teacher/range_author with zero config controls', async () => {
    const teacherConfig = buildAdminConfig({
      canManage: false,
      roleLabel: '老师',
      enabled: false,
      serviceStatus: {
        reachable: true,
        ok: true,
        mcpEnabled: false,
        checkedAt: '2026-12-15T05:00:00.000Z',
        error: null,
      },
      summary: { totalTools: 3, enabledTools: 3, disabledTools: 0, usableTools: 0 },
      groups: [{ id: 'teaching', label: '教学与考核', totalCount: 1, enabledCount: 1, usableCount: 0 }],
      tools: [
        {
          name: 'teaching_class_list',
          title: '查询教学班级',
          description: '查询当前账号有权限查看的教学班级列表。',
          group: 'teaching',
          groupLabel: '教学与考核',
          operationType: 'read',
          requiredPermissions: ['module.teaching.access', 'teaching.class.read'],
          roleLabels: ['平台管理员', '教师', '教学管理员'],
          adminOnly: false,
          enabled: true,
          allowedForCurrentUser: true,
          usableForCurrentUser: false,
        },
      ],
    });
    apiMocks.fetchConfig.mockResolvedValue(teacherConfig);

    render(<McpManagementScreen />);

    expect(await screen.findByText('查询教学班级')).toBeTruthy();
    // Shows disabled server notice for non-admin.
    expect(screen.getByText(/平台管理员已暂时关闭 MCP Server/)).toBeTruthy();
    // Shows one-click copy for prompt and CLI/JSON.
    expect(screen.getByRole('button', { name: '一键复制' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '客户端 JSON' })).toBeTruthy();
    // ZERO admin configuration controls rendered.
    expect(screen.queryByTestId('mcp-server-switch-control')).toBeNull();
    expect(screen.queryByTestId('mcp-admin-quick-actions')).toBeNull();
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    expect(screen.queryByRole('button', { name: '全部启用' })).toBeNull();
    expect(screen.queryByRole('button', { name: '仅保留只读' })).toBeNull();
  });
});

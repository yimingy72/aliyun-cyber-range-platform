import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpManagementConfigView } from '@aliyun-cyber-range/platform-api-client';

const apiMocks = vi.hoisted(() => ({ fetchConfig: vi.fn(), updateConfig: vi.fn() }));
vi.mock('@/lib/mcp-management-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/mcp-management-api')>('@/lib/mcp-management-api')),
  fetchMcpManagementConfig: apiMocks.fetchConfig,
  updateMcpManagementConfig: apiMocks.updateConfig,
}));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ isReady: true, token: 'test-token', profile: { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true } }),
}));
vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => ({ isReady: true, isSwitching: false, profile: { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true }, workspace: { id: 'ws-1', displayName: '默认空间' } }),
}));
import { McpManagementScreen } from './mcp-management-screen';

function buildConfig(overrides: Partial<McpManagementConfigView> = {}): McpManagementConfigView {
  return {
    enabled: true,
    agentPrompt: '连接 {{mcpUrl}}',
    customAgentPrompt: null,
    defaultAgentPrompt: '连接 {{mcpUrl}}',
    renderedAgentPrompt: '连接 https://range.example.com/mcp',
    mcpPublicUrl: 'https://range.example.com/mcp',
    disabledTools: [],
    updatedAt: '2026-12-15T05:00:00.000Z',
    updatedByUserId: 'admin-1',
    updatedByUsername: '平台管理员',
    canManage: true,
    roleLabel: '平台管理员',
    serviceStatus: { reachable: true, ok: true, mcpEnabled: true, checkedAt: '2026-12-15T05:00:00.000Z', error: null },
    summary: { totalTools: 2, enabledTools: 2, disabledTools: 0, usableTools: 2 },
    groups: [
      { id: 'teaching', label: '教学与考核', totalCount: 1, enabledCount: 1, usableCount: 1 },
      { id: 'billing_patrol', label: '账单与巡检', totalCount: 1, enabledCount: 1, usableCount: 1 },
    ],
    tools: [
      { name: 'teaching_class_list', title: '查询教学班级', description: '查询班级', group: 'teaching', groupLabel: '教学与考核', operationType: 'read', requiredPermissions: ['teaching.class.read'], roleLabels: ['教师'], adminOnly: false, enabled: true, allowedForCurrentUser: true, usableForCurrentUser: true },
      { name: 'billing_sync', title: '同步账单数据', description: '刷新账单', group: 'billing_patrol', groupLabel: '账单与巡检', operationType: 'write', requiredPermissions: ['platform.settings.manage'], roleLabels: ['平台管理员'], adminOnly: true, enabled: true, allowedForCurrentUser: true, usableForCurrentUser: true },
    ],
    ...overrides,
  };
}

describe('McpManagementScreen', () => {
  beforeEach(() => {
    apiMocks.fetchConfig.mockReset();
    apiMocks.updateConfig.mockReset();
  });
  afterEach(cleanup);

  it('requires confirmation before disabling MCP server, toggles tools, and edits/resets prompt', async () => {
    const initial = buildConfig();
    apiMocks.fetchConfig.mockResolvedValue(initial);
    apiMocks.updateConfig.mockImplementation(async (_base, _token, payload) => {
      if (payload.enabled === false) return buildConfig({ enabled: false, serviceStatus: { ...initial.serviceStatus, mcpEnabled: false } });
      if (payload.agentPrompt) return buildConfig({ agentPrompt: payload.agentPrompt, customAgentPrompt: payload.agentPrompt, renderedAgentPrompt: payload.agentPrompt.replaceAll('{{mcpUrl}}', 'https://range.example.com/mcp') });
      return initial;
    });

    render(<McpManagementScreen />);
    await screen.findByText('MCP 服务运行中');

    fireEvent.click(screen.getByRole('switch', { name: '全局 MCP Server 开关' }));
    const dialog = await screen.findByRole('dialog');
    expect(apiMocks.updateConfig).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认关闭' }));
    await waitFor(() => expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', { enabled: false }));

    fireEvent.click(screen.getByRole('switch', { name: '禁用 同步账单数据' }));
    await waitFor(() => expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', { toolToggle: { name: 'billing_sync', enabled: false } }));

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑给 Agent 的一句话'), { target: { value: '自定义 {{mcpUrl}}' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', { agentPrompt: '自定义 {{mcpUrl}}' }));

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(apiMocks.updateConfig).toHaveBeenCalledWith(expect.any(String), 'test-token', { resetAgentPrompt: true }));
  });

  it('renders a strictly read-only view with zero admin controls for non-managers', async () => {
    apiMocks.fetchConfig.mockResolvedValue(buildConfig({ canManage: false, roleLabel: '老师', enabled: false }));
    render(<McpManagementScreen />);
    await screen.findByText('查询教学班级');
    expect(screen.queryByTestId('mcp-server-switch-control')).toBeNull();
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
  });

  it('locks other tool switches while a toggle mutation is in flight to prevent concurrent races', async () => {
    let resolveToggle!: (value: McpManagementConfigView) => void;
    apiMocks.fetchConfig.mockResolvedValue(buildConfig());
    apiMocks.updateConfig.mockImplementationOnce(() => new Promise<McpManagementConfigView>(resolve => { resolveToggle = resolve; }));
    render(<McpManagementScreen />);
    await screen.findByText('MCP 服务运行中');

    fireEvent.click(screen.getByRole('switch', { name: '禁用 同步账单数据' }));
    const otherSwitch = screen.getByRole('switch', { name: '禁用 查询教学班级' }) as HTMLButtonElement;
    expect(otherSwitch.disabled).toBe(true);
    resolveToggle(buildConfig());
    await waitFor(() => expect(otherSwitch.disabled).toBe(false));
  });
});

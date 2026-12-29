'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import { Pencil, RefreshCw, RotateCcw, Terminal } from 'lucide-react';
import type { McpToolGroupId, McpToolOperationType, McpToolStateItem } from '@aliyun-cyber-range/platform-api-client';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { formatAdminMinute } from '@/lib/admin-screen';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { getErrorMessage, useClipboardCopy } from '@/lib/ui-utils';
import {
  buildMcpCliCommands,
  buildMcpClientJson,
  buildRenderedAgentPrompt,
  fetchMcpManagementConfig,
  resolveMcpEndpointUrl,
  updateMcpManagementConfig,
  type McpManagementConfigView,
  type UpdateMcpConfigInput,
} from '@/lib/mcp-management-api';
import { useAdminData } from './use-admin-data';
import { useAdminSession } from './use-admin-session';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminListSearch } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { AdminSelectField } from './shared/admin-select-field';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { AdminRoutePlaceholder } from './shared/content-activity';
import { CopyActionButton } from './shared/form-fields';
import { StatusBadge } from './shared/status-badge';
import { TableLoadingState } from './shared/table-loading-state';
import { useLatestRef } from './shared/use-async-helpers';
import styles from './mcp-management-screen.module.css';

const operationTypeMeta: Record<McpToolOperationType, { label: string; variant: 'secondary' | 'outline' | 'destructive' }> = {
  read: { label: '只读', variant: 'secondary' },
  write: { label: '写入', variant: 'outline' },
  destructive: { label: '高危', variant: 'destructive' },
};

const adminColumns: readonly AdminDataColumn[] = [
  { id: 'tool', label: '工具', priority: 'primary', width: '40%', minWidth: '15rem' },
  { id: 'group', label: '分组', priority: 'secondary', width: '13%', minWidth: '7rem' },
  { id: 'type', label: '类型', priority: 'secondary', width: '9%', minWidth: '5rem' },
  { id: 'roles', label: '适用角色', priority: 'tertiary', width: '18%', minWidth: '9.5rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: '10%', minWidth: '5.5rem' },
  { id: 'toggle', label: '开关', priority: 'primary', width: '10%', minWidth: '4.5rem', align: 'right' },
];

const readonlyColumns: readonly AdminDataColumn[] = [
  { id: 'tool', label: '可用功能', priority: 'primary', width: '58%', minWidth: '15rem' },
  { id: 'group', label: '分组', priority: 'secondary', width: '18%', minWidth: '7.5rem' },
  { id: 'type', label: '类型', priority: 'secondary', width: '12%', minWidth: '5.5rem' },
  { id: 'status', label: '状态', priority: 'primary', width: '12%', minWidth: '6rem' },
];

const TYPE_OPTIONS = [
  { value: 'all', label: '全部类型' },
  { value: 'read', label: '只读' },
  { value: 'write', label: '写入' },
  { value: 'destructive', label: '高危' },
] as const;

const STATUS_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已禁用' },
] as const;

function ToggleSwitch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={styles.switchControl}
      onClick={() => onToggle(!checked)}
    >
      <span aria-hidden="true" className={styles.switchThumb} />
    </button>
  );
}

export function McpManagementScreen() {
  const session = useAdminSession();
  const workspace = useCloudWorkspace();
  const ready = Boolean(session.isReady && session.token && (!workspace || workspace.isReady));
  const loader = useCallback(
    (base: string, token: string, signal: AbortSignal) => fetchMcpManagementConfig(base, token, signal),
    [],
  );
  const { data, setData, error, reload } = useAdminData(loader, ready, 'workbench:mcp-config');

  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);
  const [editingPrompt, setEditingPrompt] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');
  const [connectTab, setConnectTab] = useState<'cli' | 'json'>('cli');
  const { copiedKey: copiedId, copy } = useClipboardCopy(2000);
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const canManage = data?.canManage === true;
  const endpointUrl = useMemo(() => resolveMcpEndpointUrl(data?.mcpPublicUrl), [data?.mcpPublicUrl]);
  const renderedPrompt = useMemo(
    () =>
      data
        ? buildRenderedAgentPrompt(data.agentPrompt, {
            mcpUrl: endpointUrl,
            roleLabel: data.roleLabel,
            usableToolCount: data.summary.usableTools,
          })
        : '',
    [data, endpointUrl],
  );
  const cliCommands = useMemo(() => buildMcpCliCommands(endpointUrl), [endpointUrl]);
  const clientJson = useMemo(() => buildMcpClientJson(endpointUrl), [endpointUrl]);

  const filteredTools = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return (data?.tools ?? []).filter((tool) => {
      if (groupFilter !== 'all' && tool.group !== groupFilter) return false;
      if (typeFilter !== 'all' && tool.operationType !== typeFilter) return false;
      if (canManage && statusFilter === 'enabled' && !tool.enabled) return false;
      if (canManage && statusFilter === 'disabled' && tool.enabled) return false;
      if (
        keyword
        && !`${tool.name} ${tool.title} ${tool.description} ${tool.groupLabel} ${tool.roleLabels.join(' ')}`
          .toLowerCase()
          .includes(keyword)
      ) {
        return false;
      }
      return true;
    });
  }, [data?.tools, search, groupFilter, typeFilter, statusFilter, canManage]);

  const handleCopy = useCallback(
    async (id: string, value: string, label: string) => {
      if (await copy(value, id)) {
        setActionError(null);
        setNotice(`已复制${label}。`);
      } else {
        setActionError('复制失败，请手动选中复制。');
      }
    },
    [copy],
  );

  const handleRefresh = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    setActionError(null);
    try {
      await reload();
    } finally {
      setIsRefreshing(false);
    }
  }, [isRefreshing, reload]);

  const mutationSeqRef = useRef(0);
  const tokenRef = useLatestRef(session.token);

  const applyMutation = useCallback(
    async (key: string, payload: UpdateMcpConfigInput, successMessage: string): Promise<McpManagementConfigView | null> => {
      const activeToken = tokenRef.current;
      if (!activeToken) return null;
      const seq = ++mutationSeqRef.current;
      setPendingKey(key);
      setActionError(null);
      try {
        const updated = await updateMcpManagementConfig(resolveAdminApiBaseUrl(), activeToken, payload);
        if (mutationSeqRef.current !== seq) return null;
        setData(updated);
        setNotice(successMessage);
        return updated;
      } catch (err) {
        if (mutationSeqRef.current === seq) setActionError(getErrorMessage(err, '保存 MCP 配置失败。'));
        return null;
      } finally {
        if (mutationSeqRef.current === seq) setPendingKey(null);
      }
    },
    [setData, tokenRef],
  );

  if (!ready) return <AdminRoutePlaceholder label="正在加载 MCP 管理" />;

  const serviceStatusLabel = !data
    ? '状态加载中'
    : !data.enabled
      ? 'MCP 服务已关闭'
      : data.serviceStatus.reachable && data.serviceStatus.ok
        ? 'MCP 服务运行中'
        : 'MCP 进程未连接';
  const statusDotClass = !data
    ? styles.statusDot
    : !data.enabled
      ? `${styles.statusDot} ${styles.statusDotStopped}`
      : data.serviceStatus.reachable && data.serviceStatus.ok
        ? `${styles.statusDot} ${styles.statusDotRunning}`
        : `${styles.statusDot} ${styles.statusDotOffline}`;

  const headerMetrics = data
    ? canManage
      ? [
          { label: '启用工具', value: data.summary.enabledTools, tone: 'green' as const },
          { label: '总工具', value: data.summary.totalTools },
          { label: '当前可用', value: data.summary.usableTools, tone: 'blue' as const },
        ]
      : [{ label: '当前可用工具', value: data.summary.usableTools, tone: 'green' as const }]
    : undefined;

  const selectedGroupMeta = groupFilter !== 'all' ? data?.groups.find((group) => group.id === groupFilter) : undefined;
  const activeColumns = canManage ? adminColumns : readonlyColumns;
  const promptBusy = pendingKey === 'prompt' || pendingKey === 'prompt-reset';

  const groupOptions = data
    ? [
        { value: 'all', label: `全部分组（${data.tools.length}）` },
        ...data.groups.map((group) => ({
          value: group.id,
          label: `${group.label}（${canManage ? `${group.enabledCount}/${group.totalCount}` : group.totalCount}）`,
        })),
      ]
    : [];

  return (
    <div className={`admin-screen admin-pagination-screen ${styles.screen}`} data-testid="mcp-management-screen">
      <section className={`admin-workbench-surface admin-pagination-surface ${styles.surface}`}>
        <AdminPageHeader
          title="MCP 管理"
          overview={headerMetrics ? { label: 'MCP 工具概览', metrics: headerMetrics, minimumDigits: 1 } : undefined}
          action={
            <>
              {canManage && data ? (
                <div className={styles.serverSwitchWrap} data-testid="mcp-server-switch-control">
                  <span>{data.enabled ? 'MCP 服务已开启' : 'MCP 服务已关闭'}</span>
                  <ToggleSwitch
                    checked={data.enabled}
                    disabled={pendingKey === 'server'}
                    label="全局 MCP Server 开关"
                    onToggle={(next) => {
                      if (!next) {
                        setConfirmDisableOpen(true);
                        return;
                      }
                      void applyMutation('server', { enabled: true }, '已开启 MCP Server，外部 Agent 可立即连接使用。');
                    }}
                  />
                </div>
              ) : null}
              <Button size="sm" variant="outline" disabled={isRefreshing} onClick={() => void handleRefresh()}>
                <RefreshCw aria-hidden="true" className="size-3.5" />
                刷新
              </Button>
            </>
          }
        />

        <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
        {actionError ? <AdminNotice tone="error">{actionError}</AdminNotice> : null}
        {error ? (
          <AdminNotice
            tone="error"
            actions={
              <Button size="sm" variant="outline" onClick={() => void handleRefresh()}>
                重试加载
              </Button>
            }
          >
            {error}
          </AdminNotice>
        ) : null}

        {data ? (
          <>
            {!canManage && !data.enabled ? <AdminNotice tone="warning">管理员已关闭 MCP Server，暂不可用。</AdminNotice> : null}

            <div className={styles.statusBar} data-testid="mcp-status-bar">
              <div className={styles.statusCluster}>
                <span className={styles.statusIndicator}>
                  <span aria-hidden="true" className={statusDotClass} />
                  {serviceStatusLabel}
                </span>
                <div className={styles.endpointGroup}>
                  <code className={styles.endpointCode} title={endpointUrl}>
                    {endpointUrl}
                  </code>
                  <CopyActionButton
                    copied={copiedId === 'endpoint'}
                    label="复制地址"
                    onClick={() => void handleCopy('endpoint', endpointUrl, ' MCP 接入地址')}
                  />
                </div>
              </div>
              <div className={styles.metaCluster}>
                <span>当前角色：{data.roleLabel}</span>
                {canManage ? (
                  <span>
                    最近更新：{formatAdminMinute(data.updatedAt, '未修改')}
                    {data.updatedByUsername ? ` · ${data.updatedByUsername}` : ''}
                  </span>
                ) : null}
              </div>
            </div>

            <div className={styles.connectGrid}>
              <section aria-label="给 Agent 的一句话" className={styles.panel} data-testid="mcp-agent-prompt-card">
                <div className={styles.panelHeader}>
                  <h2 className={styles.panelTitle}>给 Agent 的一句话</h2>
                  <div className={styles.panelActions}>
                    <CopyActionButton
                      copied={copiedId === 'prompt'}
                      variant={editingPrompt ? 'outline' : 'default'}
                      label="一键复制"
                      onClick={() => void handleCopy('prompt', renderedPrompt, '给 Agent 的一句话')}
                    />
                    {canManage && !editingPrompt ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setPromptDraft(data.agentPrompt);
                          setEditingPrompt(true);
                        }}
                      >
                        <Pencil aria-hidden="true" className="size-3.5" />
                        编辑
                      </Button>
                    ) : null}
                  </div>
                </div>

                {canManage && editingPrompt ? (
                  <div className={styles.promptEditor}>
                    <Textarea
                      aria-label="编辑给 Agent 的一句话"
                      rows={4}
                      value={promptDraft}
                      onChange={(e) => setPromptDraft(e.target.value)}
                    />
                    <p className={styles.promptHint}>
                      支持占位符 <code>{'{{mcpUrl}}'}</code>，复制时自动填入当前站点 MCP 地址。
                    </p>
                    <div className={styles.panelActions}>
                      <Button
                        size="sm"
                        disabled={promptBusy}
                        onClick={() =>
                          void applyMutation('prompt', { agentPrompt: promptDraft }, '已保存给 Agent 的一句话配置。').then((u) => {
                            if (u) setEditingPrompt(false);
                          })
                        }
                      >
                        保存
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={promptBusy}
                        onClick={() =>
                          void applyMutation('prompt-reset', { resetAgentPrompt: true }, '已恢复默认的一句话配置。').then((u) => {
                            if (u) {
                              setPromptDraft(u.agentPrompt);
                              setEditingPrompt(false);
                            }
                          })
                        }
                      >
                        <RotateCcw aria-hidden="true" className="size-3.5" />
                        恢复默认
                      </Button>
                      <Button size="sm" variant="ghost" disabled={promptBusy} onClick={() => setEditingPrompt(false)}>
                        取消
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className={styles.promptPreview} data-testid="mcp-rendered-prompt">
                    {renderedPrompt}
                  </p>
                )}
              </section>

              <section aria-label="快捷接入配置" className={styles.panel} data-testid="mcp-client-config-card">
                <div className={styles.panelHeader}>
                  <h2 className={styles.panelTitle}>快捷接入配置</h2>
                  <div className={styles.panelActions}>
                    <div className={styles.segmented} role="group" aria-label="接入配置格式">
                      {([
                        ['cli', '一键命令'],
                        ['json', '客户端 JSON'],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className={styles.segmentedButton}
                          aria-pressed={connectTab === key}
                          onClick={() => setConnectTab(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className={styles.connectTabBody}>
                  {connectTab === 'cli' ? (
                    <div className={styles.cliList}>
                      {cliCommands.map((item) => (
                        <div className={styles.cliRow} key={item.id}>
                          <span className={styles.cliLabel}>
                            <Terminal aria-hidden="true" className="mr-1 inline size-3.5 align-text-bottom" />
                            {item.label}
                          </span>
                          <code className={styles.cliCode}>{item.command}</code>
                          <CopyActionButton
                            copied={copiedId === `cli-${item.id}`}
                            label="复制"
                            ariaLabel={`复制 ${item.label} 命令`}
                            onClick={() => void handleCopy(`cli-${item.id}`, item.command, ` ${item.label} 命令`)}
                          />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className={styles.jsonContainer}>
                      <CopyActionButton
                        copied={copiedId === 'client-json'}
                        label="复制 JSON"
                        className={styles.jsonCopyButton}
                        onClick={() => void handleCopy('client-json', clientJson, '客户端 JSON 配置')}
                      />
                      <pre className={styles.jsonBlock} data-testid="mcp-client-json">
                        {clientJson}
                      </pre>
                    </div>
                  )}
                </div>
              </section>
            </div>

            <section aria-label={canManage ? 'MCP 工具管理列表' : '当前角色可用功能清单'} className={styles.toolsSection}>
              <div className={styles.toolsToolbar}>
                <div className={styles.toolsFilters}>
                  <AdminListSearch
                    searchLabel="搜索 MCP 工具"
                    searchPlaceholder="搜索工具名、中文名或说明"
                    searchValue={search}
                    onSearchChange={setSearch}
                  />
                  <AdminSelectField
                    ariaLabel="按分组筛选"
                    className="w-44"
                    value={groupFilter}
                    options={groupOptions}
                    onValueChange={setGroupFilter}
                  />
                  <AdminSelectField
                    ariaLabel="按操作类型筛选"
                    className="w-32"
                    value={typeFilter}
                    options={TYPE_OPTIONS}
                    onValueChange={setTypeFilter}
                  />
                  {canManage ? (
                    <AdminSelectField
                      ariaLabel="按启用状态筛选"
                      className="w-32"
                      value={statusFilter}
                      options={STATUS_OPTIONS}
                      onValueChange={setStatusFilter}
                    />
                  ) : null}
                </div>

                {canManage ? (
                  <div className={styles.toolsQuickActions} data-testid="mcp-admin-quick-actions">
                    {selectedGroupMeta ? (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pendingKey !== null}
                          onClick={() =>
                            void applyMutation(
                              `group:${selectedGroupMeta.id}`,
                              { groupToggle: { group: selectedGroupMeta.id as McpToolGroupId, enabled: true } },
                              `已启用分组「${selectedGroupMeta.label}」全部工具。`,
                            )
                          }
                        >
                          启用本组
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pendingKey !== null}
                          onClick={() =>
                            void applyMutation(
                              `group:${selectedGroupMeta.id}`,
                              { groupToggle: { group: selectedGroupMeta.id as McpToolGroupId, enabled: false } },
                              `已禁用分组「${selectedGroupMeta.label}」全部工具。`,
                            )
                          }
                        >
                          禁用本组
                        </Button>
                      </>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pendingKey !== null}
                      onClick={() =>
                        void applyMutation('preset:enable_all', { presetAction: 'enable_all' }, '已启用全部 MCP 工具。')
                      }
                    >
                      全部启用
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pendingKey !== null}
                      onClick={() =>
                        void applyMutation(
                          'preset:read_only_only',
                          { presetAction: 'read_only_only' },
                          '已切换为仅保留只读工具。',
                        )
                      }
                    >
                      仅保留只读
                    </Button>
                  </div>
                ) : null}
              </div>

              <AdminPaginatedList scrollKey="workbench:mcp-tools" rowsReady={Boolean(data)}>
                <AdminDataTable
                  label={canManage ? 'MCP 工具列表' : '当前账号可用 MCP 功能'}
                  columns={activeColumns}
                  isRefreshing={isRefreshing}
                >
                  {(tableColumns, visible) =>
                    filteredTools.length === 0 ? (
                      <AdminDataTableState
                        columns={tableColumns}
                        variant="empty"
                        title={data.tools.length === 0 ? '当前账号暂无可用 MCP 工具' : '没有匹配的 MCP 工具'}
                        description={
                          data.tools.length === 0
                            ? '当前角色暂无已启用的 MCP 工具，如需更多能力请联系平台管理员。'
                            : '调整搜索词或筛选条件后查看。'
                        }
                      />
                    ) : (
                      filteredTools.map((tool: McpToolStateItem) => {
                        const opMeta = operationTypeMeta[tool.operationType];
                        return (
                          <TableRow key={tool.name} data-tool-name={tool.name}>
                            {visible.map((column) => (
                              <AdminDataTableCell key={column.id} column={column}>
                                {column.id === 'tool' ? (
                                  <div className={styles.toolNameBlock}>
                                    <div className={styles.toolTitleRow}>
                                      <span className={styles.toolTitle}>{tool.title}</span>
                                      <code className={styles.toolKey}>{tool.name}</code>
                                    </div>
                                    <span className={styles.toolDesc}>{tool.description}</span>
                                  </div>
                                ) : null}
                                {column.id === 'group' ? <AdminDataTableText>{tool.groupLabel}</AdminDataTableText> : null}
                                {column.id === 'type' ? <Badge variant={opMeta.variant}>{opMeta.label}</Badge> : null}
                                {column.id === 'roles' ? (
                                  <div className={styles.roleList}>
                                    {tool.roleLabels.map((roleLabel) => (
                                      <Badge key={roleLabel} variant="outline">
                                        {roleLabel}
                                      </Badge>
                                    ))}
                                  </div>
                                ) : null}
                                {column.id === 'status' ? (
                                  canManage ? (
                                    <StatusBadge status={tool.enabled ? 'enabled' : 'disabled'} />
                                  ) : (
                                    <Badge variant={data.enabled ? 'default' : 'secondary'}>
                                      {data.enabled ? '可用' : '服务已关闭'}
                                    </Badge>
                                  )
                                ) : null}
                                {column.id === 'toggle' && canManage ? (
                                  <ToggleSwitch
                                    checked={tool.enabled}
                                    disabled={Boolean(pendingKey)}
                                    label={`${tool.enabled ? '禁用' : '启用'} ${tool.title}`}
                                    onToggle={(next) =>
                                      void applyMutation(
                                        `tool:${tool.name}`,
                                        { toolToggle: { name: tool.name, enabled: next } },
                                        `${next ? '已启用' : '已禁用'}工具「${tool.title}」。`,
                                      )
                                    }
                                  />
                                ) : null}
                              </AdminDataTableCell>
                            ))}
                          </TableRow>
                        );
                      })
                    )
                  }
                </AdminDataTable>
              </AdminPaginatedList>
            </section>
          </>
        ) : !error ? (
          <AdminPaginatedList>
            <AdminDataTable label="MCP 工具列表" columns={adminColumns}>
              {(tableColumns) => <TableLoadingState columnCount={tableColumns.length} rowCount={6} label="正在加载 MCP 配置" />}
            </AdminDataTable>
          </AdminPaginatedList>
        ) : null}

        {canManage ? (
          <ConfirmActionDialog
            open={confirmDisableOpen}
            title="关闭 MCP Server？"
            description="关闭后外部 MCP 调用将被拒绝，随时可重新开启。"
            confirmLabel="确认关闭"
            pending={pendingKey === 'server'}
            onOpenChange={setConfirmDisableOpen}
            onConfirm={() =>
              void applyMutation('server', { enabled: false }, '已关闭 MCP Server，外部 Agent 工具调用已拦截。').then((u) => {
                if (u) setConfirmDisableOpen(false);
              })
            }
          />
        ) : null}
      </section>
    </div>
  );
}

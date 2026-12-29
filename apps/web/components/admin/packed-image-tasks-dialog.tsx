'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { TableCell, TableRow } from '@/components/ui/table';
import { fetchPackedImageTasks, verifyPackedImageTask } from '@/lib/admin-api';
import type { PackedImageTask } from '@/lib/admin-types';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import { getErrorMessage } from '@/lib/ui-utils';
import { startVisibilityPolling } from '@/lib/visibility-polling';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { cloudProviderLabel, useCloudWorkspace } from './cloud-workspace-provider';
import { AdminDataTable, AdminDataTableCell, TableEmptyState, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { TableLoadingState } from './shared/table-loading-state';
import { useLatestRef } from './shared/use-async-helpers';

const exportColumns: readonly AdminDataColumn[] = [
  { id: 'name', label: '镜像 / 来源', priority: 'primary', width: '38%', minWidth: '10rem' },
  { id: 'createdAt', label: '创建时间', priority: 'secondary', width: '25%', minWidth: '10.5rem', align: 'left' },
  { id: 'status', label: '状态', priority: 'secondary', width: '22%', minWidth: '9rem' },
  { id: 'actions', label: '操作', priority: 'primary', width: '15%', minWidth: '7rem' },
];

const STATES: Record<PackedImageTask['state'], string> = {
  pending: '等待回执', creating: '创建 / 核验中', unconfirmed: '提交结果待确认', blocked: '核验受阻',
  rejected: '云端已拒绝', failed: '导出失败', available: '已完成', needs_review: '配置待核对', deleting: '回收中', deleted: '已回收',
};
const PHASES: Record<string, string> = {
  unknown: '历史记录未提供阶段', source_disk_inventory: '源磁盘清单核验', create_image: '云端创建镜像',
  create_response: '接收创建回执', persist_image: '保存镜像标识', persist_asset: '恢复平台镜像资产',
  account_context: '原云账号与地域核验', describe_image: '查询原云镜像', rejection_audit: '查询原请求官方审计回执',
  verify_image: '镜像唯一来源与归属核验', snapshot_verify: '镜像依赖快照核验', snapshot_ledger: '保存快照计费来源',
  snapshot_tagging: '快照来源标记', persist_catalog: '收录平台镜像目录', cleanup: '回收镜像及所属快照',
};

const EXACT_HINTS: Record<string, string> = {
  IncorrectInstanceStatus: '源实例当前状态不支持导出，请在状态稳定后重新发起。',
  SnapshotBindingsIncomplete: '镜像已生成，关联快照尚未全部确认，请稍后核验。',
  MultipleImagesMatched: '同一任务匹配到多个云镜像，需要人工确认正确来源。',
  ImageNotVisible: '暂时无法查询到该镜像，请核对原云账号、地域和镜像可见性。',
  OriginalDefaultsMissing: '原始默认配置不完整，请到“我的镜像”核对配置与启用状态。',
  OriginalConfigUnverifiable: '原镜像配置无法读取，需要恢复平台加密密钥后核验。',
  AuditUnavailable: '暂时无法读取云端审计回执，请检查 ActionTrail 查询权限后再核验。',
};

export function packedImageFailureHint(task: PackedImageTask) {
  const code = task.diagnostic?.cloudErrorCode;
  if (!code || code === 'UNKNOWN') return '暂未取得云端错误码，请根据失败阶段核对原账号配置和网络。';
  if (EXACT_HINTS[code]) return EXACT_HINTS[code];
  if (/Forbidden|Unauthorized|AuthFailure|InvalidAccessKey|SignatureDoesNotMatch/.test(code)) return '云账号授权或认证未通过。修正权限后，核验此导出任务。';
  if (/Throttl|LimitExceeded|RequestLimit/.test(code)) return '云接口限流，请稍后点击“核验并恢复”。';
  if (/InvalidImageName/.test(code)) return '云端不接受此镜像名称，请核对命名规则后从源实例重新导出。';
  if (/^(SourceAccount|AssetSource|AssetOwnership|AssetBinding)Mismatch$/.test(code)) return '云账号、地域或镜像来源与原记录不一致，需要人工核对。';
  return '请根据错误码和云请求 ID 核对原因，再核验此任务。';
}

const time = (value: string | null) => (value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—');
const badgeVariant = (state: PackedImageTask['state']) => (['failed', 'rejected'].includes(state) ? 'destructive' : state === 'available' ? 'default' : 'secondary');

type Props = {
  apiBaseUrl: string; token: string; open: boolean; onOpenChange: (open: boolean) => void;
  sourceRangeInstanceId?: string; initialTaskId?: string | null; canVerifyImages?: boolean;
};

export function PackedImageTasksDialog({ apiBaseUrl, token, open, onOpenChange, sourceRangeInstanceId, initialTaskId, canVerifyImages = true }: Props) {
  const workspace = useCloudWorkspace()?.workspace;
  const scope = JSON.stringify([apiBaseUrl, token, workspace?.id, readCloudWorkspaceSelection(), sourceRangeInstanceId, canVerifyImages]);
  const scopeRef = useLatestRef(scope);
  const openRef = useLatestRef(open);
  const requestRef = useRef(0);
  const readScopeRef = useRef<string | null>(null);
  const verifyingRef = useRef<string | null>(null);
  const [tasks, setTasks] = useState<PackedImageTask[]>([]);
  const [loadedScope, setLoadedScope] = useState(scope);
  const tasksRef = useLatestRef(tasks);
  const [selectedId, setSelectedId] = useState<string | null>(initialTaskId ?? null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(open);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const { pageSize, setPageSize } = useAdminPageSize();

  useEffect(() => {
    if (!open || !token) return;
    let disposed = false, reading = false;
    if (readScopeRef.current !== scope) {
      setTasks([]); setPage(1); setSearch(''); setSelectedId(initialTaskId ?? null);
      readScopeRef.current = scope;
    }
    setError(null); setNotice(null); setPendingId(null); verifyingRef.current = null;
    const read = async () => {
      if (disposed || reading || verifyingRef.current) return;
      reading = true;
      const request = ++requestRef.current;
      setLoading(true);
      try {
        const result = await fetchPackedImageTasks(apiBaseUrl, token, sourceRangeInstanceId);
        if (!disposed && requestRef.current === request) { setTasks(result); setLoadedScope(scope); setError(null); }
      } catch (failure) {
        if (!disposed && requestRef.current === request) setError(getErrorMessage(failure, '导出记录读取失败，请稍后刷新。'));
      } finally {
        reading = false;
        if (!disposed && requestRef.current === request) setLoading(false);
      }
    };
    void read();
    const stop = startVisibilityPolling({
      intervalMs: 5000, refreshOnVisible: false,
      onPoll: () => { if (tasksRef.current.some((t) => ['pending', 'creating', 'deleting'].includes(t.status))) return read(); },
    });
    return () => { disposed = true; ++requestRef.current; stop(); };
  }, [open, scope, attempt, initialTaskId]);

  async function verify(task: PackedImageTask) {
    if (!canVerifyImages || verifyingRef.current || !task.canVerify || workspace?.isReadOnly) return;
    verifyingRef.current = task.id;
    const request = ++requestRef.current;
    setPendingId(task.id); setError(null); setNotice(null);
    try {
      const result = await verifyPackedImageTask(apiBaseUrl, token, task.id);
      if (openRef.current && scopeRef.current === scope && requestRef.current === request) {
        setTasks((rows) => rows.map((row) => (row.id === result.id ? result : row)));
        setNotice(result.state === 'available' ? '核验通过，镜像已可用。' : `核验结果：${STATES[result.state]}。`);
      }
    } catch (failure) {
      if (openRef.current && scopeRef.current === scope && requestRef.current === request) setError(getErrorMessage(failure, '原任务核验未完成，请稍后继续核验同一任务。'));
    } finally {
      if (scopeRef.current === scope && requestRef.current === request) { verifyingRef.current = null; setPendingId(null); setLoading(false); }
    }
  }

  const normalizedSearch = search.trim().toLowerCase();
  const visibleTasks = loadedScope === scope ? tasks : [];
  const filtered = visibleTasks.filter((t) => `${t.displayName} ${t.sourceName} ${t.sourceHostKey} ${t.id} ${t.imageId ?? ''}`.toLowerCase().includes(normalizedSearch));
  const showCount = loadedScope === scope && (filtered.length > 0 || (!loading && !error));
  const pagination = getPagination(filtered.length, page, pageSize);
  const selected = visibleTasks.find((t) => t.id === selectedId);
  const initialMissing = initialTaskId && !loading && !error && !tasks.some((t) => t.id === initialTaskId);

  return (
    <AdminDialog open={open} onOpenChange={onOpenChange} title="镜像导出" size="wide"
      className="sm:w-[52rem]! h-[min(42rem,calc(100dvh-5rem))] [&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0 [&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden"
      footer={<Button type="button" variant="outline" onClick={() => onOpenChange(false)}>关闭</Button>}>
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {selected ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedId(null)}>
              <ArrowLeft aria-hidden="true" />返回导出记录
            </Button>
          ) : (
            <Input
              aria-label="搜索导出记录" placeholder="镜像、来源或任务 ID" value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }} className="min-w-0 max-w-sm flex-1"
            />
          )}
          {!selected && showCount ? <span className="sr-only" role="status">共 {filtered.length} 项</span> : null}
          <Button type="button" variant="outline" size="sm" disabled={loading || Boolean(pendingId)} onClick={() => setAttempt((v) => v + 1)}>
            <RefreshCw aria-hidden="true" />{loading ? '刷新中…' : '刷新'}
          </Button>
        </div>
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
        {notice ? <AdminNotice tone="info">{notice}</AdminNotice> : null}
        {initialMissing ? <AdminNotice tone="warning" role="alert">当前账号未找到任务 {initialTaskId}，请核对账号与访问权限。</AdminNotice> : null}
        {selected ? (
          <section id="packed-image-task-detail" className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1" aria-label="镜像导出详情">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
              <div className="min-w-0 flex-1 space-y-2">
                <h3 className="break-words text-lg font-semibold">{selected.displayName}</h3>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={badgeVariant(selected.state)}>{STATES[selected.state]}</Badge>
                  {selected.cloudImageStatus ? <span className="text-xs text-muted-foreground">云端：{selected.cloudImageStatus}</span> : null}
                </div>
                <p className="text-sm text-muted-foreground">{selected.message}</p>
              </div>
              {canVerifyImages && selected.canVerify ? (
                <Button
                  type="button" disabled={Boolean(pendingId) || workspace?.isReadOnly}
                  onClick={() => void verify(selected)} title="核对原请求的云端结果并恢复镜像收录"
                >
                  {pendingId === selected.id ? '核验中…' : '核验并恢复'}
                </Button>
              ) : null}
            </div>
            {selected.diagnostic ? (
              <section className="space-y-2 border-l-2 border-destructive/60 pl-3 text-sm" aria-label="失败原因">
                <h4 className="font-medium">{PHASES[selected.diagnostic.phase] ?? '未知阶段'}未完成</h4>
                <p className="break-all font-mono text-xs">{selected.diagnostic.cloudErrorCode}</p>
                <p className="text-muted-foreground">{packedImageFailureHint(selected)}</p>
              </section>
            ) : selected.state !== 'available' ? <p className="text-sm text-muted-foreground">{selected.nextStep}</p> : null}
            <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
              {([
                ['来源实例', selected.sourceName, 'break-words'],
                ['来源节点', selected.instanceMode === 'single' ? '单实例' : selected.sourceHostKey, 'break-words'],
                ['云账号地域', `${cloudProviderLabel(selected.cloudProvider)} · ${selected.regionId}`, ''],
                ['镜像 ID', selected.imageId || '等待云端回执', 'break-all font-mono text-xs'],
                ['创建时间', time(selected.createdAt), ''],
                ['最近核验', time(selected.lastPolledAt), ''],
                ...(selected.completedAt ? [['完成时间', time(selected.completedAt), '']] : []),
              ] as const).map(([label, value, cls]) => (
                <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className={`mt-1 ${cls}`.trim()}>{value}</dd></div>
              ))}
            </dl>
            <details className="border-t pt-3">
              <summary className="cursor-pointer text-sm font-medium">技术信息与快照</summary>
              <dl className="mt-3 grid gap-3 text-xs">
                {([
                  ['任务 ID', selected.id, 'font-mono'],
                  ['源云实例 ID', selected.sourceInstanceId, 'font-mono'],
                  ...(selected.diagnostic ? [
                    ['云请求 ID', selected.diagnostic.cloudRequestId || '未返回', 'font-mono'],
                    ...(selected.diagnostic.verificationCheck ? [['来源检查项', selected.diagnostic.verificationCheck, '']] : []),
                  ] : []),
                  [
                    '关联快照',
                    [
                      selected.backingSnapshotIds.length ? selected.backingSnapshotIds.join('、') : '尚未返回',
                      selected.deletedSnapshotIds.length ? `（已回收 ${selected.deletedSnapshotIds.length} 项）` : '',
                    ].join(''),
                    'font-mono',
                  ],
                ] as const).map(([label, value, cls]) => (
                  <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className={`mt-1 break-all ${cls}`.trim()}>{value}</dd></div>
                ))}
              </dl>
              {selected.state === 'available' ? <p className="mt-3 text-xs text-muted-foreground">镜像和关联快照保留期间可能继续计费。</p> : null}
            </details>
          </section>
        ) : (
          <>
            <div className="admin-table-scroll min-h-0 flex-1" role="region" tabIndex={0} aria-label="镜像导出记录">
              <AdminDataTable label="镜像导出记录" columns={exportColumns}>
                {([nameColumn, createdColumn, statusColumn, actionsColumn], visible) => <>
                  {!filtered.length && (loading ? <TableLoadingState columnCount={exportColumns.length} rowCount={2} label="正在读取导出记录" />
                    : error ? <TableRow><TableCell colSpan={exportColumns.length}>记录暂不可读，请刷新重试。</TableCell></TableRow>
                    : <TableEmptyState columnCount={exportColumns.length} title={search ? '没有匹配的导出记录。' : '暂无导出记录。'} description={search ? undefined : '可从实例的“打包为镜像”操作创建。'} />)}
                  {filtered.slice(pagination.startIndex, pagination.endIndex).map((task) => {
                    const state = (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <Badge variant={badgeVariant(task.state)}>{STATES[task.state]}</Badge>
                        {task.cloudImageStatus ? <span className="break-all text-xs text-muted-foreground">云端：{task.cloudImageStatus}</span> : null}
                      </div>
                    );
                    const created = time(task.createdAt);
                    return (
                      <TableRow key={task.id}>
                        <AdminDataTableCell column={nameColumn}>
                          <strong className="block truncate" title={task.displayName}>{task.displayName}</strong>
                          <p className="truncate text-xs font-normal text-muted-foreground" title={`${task.sourceName} · ${task.sourceHostKey}`}>
                            {task.sourceName} · {task.sourceHostKey}
                          </p>
                          {!visible.includes(statusColumn) && (
                            <div className="mt-0.5 space-y-0.5 font-normal whitespace-normal">
                              {state}
                              <time className="block text-xs text-muted-foreground" dateTime={task.createdAt}>
                                <span className="sr-only">创建时间</span>{created}
                              </time>
                            </div>
                          )}
                        </AdminDataTableCell>
                        <AdminDataTableCell column={createdColumn} className="whitespace-normal text-xs"><time dateTime={task.createdAt}>{created}</time></AdminDataTableCell>
                        <AdminDataTableCell column={statusColumn} className="whitespace-normal">{state}</AdminDataTableCell>
                        <AdminDataTableCell column={actionsColumn}>
                          <Button type="button" size="sm" variant="outline" aria-label={`查看详情 ${task.displayName}`} onClick={() => setSelectedId(task.id)}>
                            查看详情
                          </Button>
                        </AdminDataTableCell>
                      </TableRow>
                    );
                  })}
                </>}
              </AdminDataTable>
            </div>
            {showCount && (
              <AdminPaginationControls
                label="镜像导出分页" pageSize={pageSize} pagination={pagination}
                onPageSizeChange={(v) => { setPageSize(v); setPage(1); }} onPageSelect={setPage}
              />
            )}
          </>
        )}
      </div>
    </AdminDialog>
  );
}

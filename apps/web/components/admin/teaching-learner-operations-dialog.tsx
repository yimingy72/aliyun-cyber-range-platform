'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { fetchTeachingLearnerOperation, fetchTeachingLearnerOperations, type TeachingLearnerOperation, type TeachingLearnerOperationPage } from '@/lib/teaching-api';
import { FixedPagePagination } from './admin-pagination';
import { AdminDialog } from './shared/admin-dialog';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, type AdminDataColumn } from './shared/admin-data-table';
import { AdminNotice } from './shared/admin-notice';
import { TableLoadingState } from './shared/table-loading-state';
import { teachingErrorMessage } from './teaching-workspace-scope';
import { localDateTime } from './teaching-display';
import styles from './teaching-lists.module.css';

const columns: readonly AdminDataColumn[] = [
  { id: 'learner', label: '学员 / 班级', priority: 'primary', width: '28%', minWidth: '7.5rem', align: 'left' },
  { id: 'state', label: '账号操作 / 结果', priority: 'primary', width: '34%', minWidth: '8.5rem', align: 'left' },
  { id: 'time', label: '创建时间', priority: 'secondary', width: '24%', minWidth: '10.5rem', align: 'left' },
  { id: 'actions', label: '回执', priority: 'primary', width: '14%', minWidth: '6.5rem', align: 'left' },
];

export function TeachingLearnerOperationsDialog({ token, workspaceId, isPlatformAdmin, userId, classId, actorId, onClose, onSelect }: {
  token: string; workspaceId: string; isPlatformAdmin: boolean; userId?: string; classId?: string; actorId?: string; onClose: () => void; onSelect: (operation: TeachingLearnerOperation) => void;
}) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<TeachingLearnerOperationPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [recovered, setRecovered] = useState<TeachingLearnerOperation[]>([]);
  const [unresolved, setUnresolved] = useState<string[]>([]);
  const retry = useCallback(() => setRefresh(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(null);
    void fetchTeachingLearnerOperations(resolveAdminApiBaseUrl(), token, page, { workspaceId, userId, classId, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(failure => { if (!controller.signal.aborted) setError(teachingErrorMessage(failure instanceof Error ? failure.message : '账号操作记录加载失败。', isPlatformAdmin)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, workspaceId, userId, classId, page, refresh, isPlatformAdmin]);
  useEffect(() => {
    if (!actorId) return;
    const controller = new AbortController();
    let ids: string[] = [];
    try {
      const saved: unknown = JSON.parse(window.sessionStorage.getItem(`teaching-learner-operations:${actorId}:${workspaceId}`) ?? '[]');
      if (Array.isArray(saved)) ids = saved.filter((item): item is string => typeof item === 'string').slice(0, 10);
    } catch { /* Recovery IDs contain no credentials. */ }
    setUnresolved(ids);
    void Promise.allSettled(ids.map(id => fetchTeachingLearnerOperation(resolveAdminApiBaseUrl(), token, id, { workspaceId, signal: controller.signal }))).then(results => {
      if (controller.signal.aborted) return;
      setRecovered(results.flatMap(result => result.status === 'fulfilled' && (!userId || result.value.userId === userId) && (!classId || result.value.classId === classId) ? [result.value] : []));
      setUnresolved(ids.filter((_, index) => results[index].status === 'rejected'));
    });
    return () => controller.abort();
  }, [actorId, workspaceId, token, userId, classId, refresh]);
  return <AdminDialog open size="wide" title="学员账号操作记录" className="h-[min(40rem,calc(100dvh-5rem))] [&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0 [&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:gap-3 [&>.admin-dialog-body]:overflow-hidden" onOpenChange={open => { if (!open) onClose(); }}
    footer={<Button variant="outline" onClick={onClose}>关闭</Button>}>
    {unresolved.length ? <AdminNotice tone="warning" actions={<Button variant="outline" disabled={loading} onClick={retry}>核验原操作</Button>}><span>本机有 {unresolved.length} 项提交结果尚未确认，请核验原操作后继续。</span><p className="mt-2 text-xs">服务端没有回执时，本机仅保留编号，无法重发已清除的请求内容，请先核验受理结果。</p><details className="mt-2"><summary className="cursor-pointer">操作编号</summary>{unresolved.map(id => <p className="break-all font-mono text-xs" key={id}>{id}</p>)}</details></AdminNotice> : null}
    {recovered.filter(item => !data?.items.some(row => row.id === item.id)).map(item => <div className="flex items-center justify-between gap-3" key={item.id}><span className="text-sm">{item.username} · {item.message}</span><Button variant="outline" size="sm" onClick={() => onSelect(item)}>继续原操作</Button></div>)}
    <div className={`admin-table-scroll min-h-0 flex-1 ${styles.list}`} role="region" aria-label="操作记录列表" tabIndex={0}>
    <AdminDataTable label="学员账号操作记录" columns={columns}>{tableColumns => loading ? <TableLoadingState columnCount={tableColumns.length} rowCount={3} label="正在加载账号操作记录" /> : error ? <AdminDataTableState columns={tableColumns} variant="error" title="记录加载失败" description={error} onRetry={retry} /> : data?.items.length ? data.items.map(operation => <TableRow key={operation.id}>{tableColumns.map(column => <AdminDataTableCell column={column} key={column.id}>
      {column.id === 'learner' ? <div className="grid gap-1 whitespace-normal wrap-anywhere">
        <span>{operation.username || operation.displayName}</span>
        <span className="text-xs text-muted-foreground">{operation.className} {operation.classCode}</span>
      </div> : null}
      {column.id === 'state' ? <div className="grid gap-1 whitespace-normal wrap-anywhere">
        <span>{operation.type === 'learner_delete' ? '删除账号' : operation.type === 'learner_password' ? '重置密码' : operation.type === 'learner_status' ? operation.action === 'enable' ? '启用账号' : '禁用账号' : '创建账号'}</span>
        <span className="text-xs text-muted-foreground">{operation.message}</span>
        <span className="font-mono text-xs text-muted-foreground @min-[45rem]:hidden">{localDateTime(operation.createdAt ?? null)}</span>
      </div> : null}
      {column.id === 'time' ? <span className="font-mono text-xs">{localDateTime(operation.createdAt ?? null) || '—'}</span> : null}
      {column.id === 'actions' ? <Button size="sm" variant="outline" onClick={() => onSelect(operation)}>查看记录</Button> : null}
    </AdminDataTableCell>)}</TableRow>) : <AdminDataTableState columns={tableColumns} variant="empty" title="暂无账号操作记录" />}</AdminDataTable>
    </div>
    <FixedPagePagination label="学员账号操作记录分页" page={page} pageSize={data?.pageSize ?? 25}
      total={loading || error ? undefined : data?.total} isPending={loading} onPageSelect={next => { setLoading(true); setPage(next); }} />
  </AdminDialog>;
}

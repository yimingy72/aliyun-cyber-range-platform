'use client';

import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useCallback, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import { teachingImportHref, teachingReturnPath } from '@/lib/platform-management-navigation';
import {
  fetchTeachingClasses,
  fetchTeachingImports,
  hasTeachingPermission,
  type TeachingImportBatch,
} from '@/lib/teaching-api';
import { readTeachingImportRecovery } from '@/lib/teaching-import-recovery';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableState,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { useAdminRouter } from './shared/admin-route-link';
import { ContentActivity } from './shared/content-activity';
import { TableLoadingState } from './shared/table-loading-state';
import { useLatestRef } from './shared/use-async-helpers';
import { localDateTime } from './teaching-display';
import { TeachingImportDetailView } from './teaching-import-dialog-detail';
import { ImportPagination } from './teaching-import-pagination';
import styles from './teaching-lists.module.css';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';
import { useUnsavedChanges } from './use-unsaved-changes';

export { TeachingImportDetailView } from './teaching-import-dialog-detail';

const batchLabels = {
  confirming: '确认核验中',
  rejected: '确认未受理',
  running: '处理中',
  needs_attention: '需处理',
  completed: '已完成',
  stopped: '已停止',
};

const batchColumns: readonly AdminDataColumn[] = [
  { id: 'class', label: '班级', priority: 'primary', width: '32%', minWidth: '9rem', align: 'left' },
  { id: 'counts', label: '创建 / 跳过 / 待处理', priority: 'secondary', width: '22%', minWidth: '10rem', align: 'left' },
  { id: 'time', label: '确认时间', priority: 'secondary', width: '20%', minWidth: '10.5rem', align: 'left' },
  { id: 'result', label: '状态', priority: 'primary', width: '13%', minWidth: '6.5rem', align: 'left' },
  { id: 'actions', label: '操作', priority: 'primary', width: '13%', minWidth: '7rem', align: 'left' },
];

const TeachingLegacyImports = dynamic(
  () => import('./teaching-legacy-imports').then((module) => module.TeachingLegacyImports),
  { loading: () => <ContentActivity label="正在加载历史导入记录" /> },
);

function batchCounts(batch: TeachingImportBatch) {
  const remaining = batch.summary.pending + batch.summary.running + batch.summary.failed + batch.summary.unknown;
  return `${batch.summary.created} / ${batch.summary.skipped} / ${remaining}`;
}

export interface TeachingImportsHistoryViewProps {
  context: ReturnType<typeof useTeachingWorkspaceScope>;
  classId?: string;
  initialSubView?: 'batches' | 'legacy';
  inDialog?: boolean;
  onSelectBatch: (batchId: string) => void;
}

export function TeachingImportsHistoryView({
  context,
  classId = '',
  initialSubView = 'batches',
  inDialog = false,
  onSelectBatch,
}: TeachingImportsHistoryViewProps) {
  const [page, setPage] = useState(1);
  const [subView, setSubView] = useState<'batches' | 'legacy'>(
    initialSubView === 'legacy' && context.isPlatformAdmin ? 'legacy' : 'batches',
  );
  const legacy = subView === 'legacy' && context.isPlatformAdmin;
  const workspaceId = context.workspace?.id;
  const [loading, setLoading] = useState(true);
  const [recoveries, setRecoveries] = useState<ReturnType<typeof readTeachingImportRecovery>>([]);
  const profileRef = useLatestRef(context.profile);

  const loader = useCallback(
    async (base: string, token: string, signal: AbortSignal) => {
      setLoading(true);
      setRecoveries([]);
      try {
        const result = await fetchTeachingImports(base, token, {
          workspaceId, classId: classId || undefined, page, pageSize: 25, signal,
        });
        const actorId = profileRef.current?.id;
        const cached =
          actorId && workspaceId
            ? readTeachingImportRecovery(actorId, workspaceId).filter((item) => !classId || item.classId === classId)
            : [];
        if (cached.length && !signal.aborted) {
          void fetchTeachingClasses(base, token, { workspaceId, scope: 'current', signal })
            .then((classes) => {
              if (signal.aborted) return;
              const managedIds = new Set(
                classes
                  .filter(
                    (row) =>
                      row.cloudWorkspaceId === workspaceId &&
                      hasTeachingPermission(profileRef.current, 'teaching.class.manage', workspaceId, row.id),
                  )
                  .map((row) => row.id),
              );
              setRecoveries(cached.filter((item) => managedIds.has(item.classId)));
            })
            .catch(() => {
              /* 目录不可核验时隐藏本机引用，保留原缓存。 */
            });
        }
        return result;
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [workspaceId, classId, page, profileRef],
  );

  const { data: loadedData, error, reload: reloadData } = useAdminData(
    loader,
    context.canLoad && Boolean(workspaceId) && !legacy,
  );
  const data = !loading && !error && context.canLoad && workspaceId ? loadedData : null;
  const reload = () => {
    setLoading(true);
    void reloadData();
  };

  function switchSubView(next: 'batches' | 'legacy') {
    setSubView(next);
    setPage(1);
  }

  const missingRecoveries = data
    ? recoveries.filter((item) => !data.items.some((batch) => batch.id === item.operationId))
    : [];

  return (
    <div className={inDialog ? 'flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden' : 'flex min-h-0 flex-1 flex-col gap-3'}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        {context.isPlatformAdmin ? (
          <div className="flex gap-2">
            <Button size="sm" variant={legacy ? 'outline' : 'default'} onClick={() => switchSubView('batches')}>
              导入批次
            </Button>
            <Button size="sm" variant={legacy ? 'default' : 'outline'} onClick={() => switchSubView('legacy')}>
              历史待核验
            </Button>
          </div>
        ) : (
          <span className="text-sm font-medium text-foreground">导入批次</span>
        )}
        {!legacy ? <Button size="sm" variant="outline" onClick={reload}>刷新记录</Button> : null}
      </div>

      {legacy ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <TeachingLegacyImports context={context} classId={classId} page={page} onPage={setPage} />
        </div>
      ) : (
        <AdminPaginatedList
          className={`min-h-0 flex-1 ${styles.list}`}
          footer={
            <ImportPagination
              page={page} total={data?.total} pageSize={data?.pageSize ?? 25}
              loading={loading && context.canLoad && Boolean(workspaceId)} onPage={setPage}
            />
          }
        >
          <AdminDataTable label="学员导入记录" columns={batchColumns}>
            {(columns, visible) =>
              loading && context.canLoad && workspaceId ? (
                <TableLoadingState columnCount={columns.length} rowCount={3} label="正在加载导入记录" />
              ) : error ? (
                <AdminDataTableState
                  columns={columns} variant="error" title="导入记录加载失败"
                  description={teachingErrorMessage(error, context.isPlatformAdmin)} onRetry={reload}
                />
              ) : !context.canLoad || !workspaceId ? (
                <AdminDataTableState
                  columns={columns} variant="empty" title="当前无法读取导入记录"
                  description={context.isPlatformAdmin ? '请在工作台的「基础配置」核对账号配置。' : '请联系管理员核验账号配置。'}
                />
              ) : !data ? (
                <TableLoadingState columnCount={columns.length} rowCount={3} label="正在加载导入记录" />
              ) : (
                <>
                  {missingRecoveries.length ? (
                    <TableRow>
                      <TableCell colSpan={columns.length}>
                        <AdminNotice tone="warning">
                          提交结果待确认，可查询原批次。
                          <div className="mt-2 flex flex-wrap gap-2">
                            {missingRecoveries.map((item) => (
                              <Button key={item.operationId} size="sm" variant="outline" onClick={() => onSelectBatch(item.operationId)}>
                                核验原批次 {item.operationId.slice(0, 8)}
                              </Button>
                            ))}
                          </div>
                        </AdminNotice>
                      </TableCell>
                    </TableRow>
                  ) : null}
                  {data.items.length ? (
                    data.items.map((batch) => (
                      <TableRow key={batch.id}>
                        {columns.map((column) => (
                          <AdminDataTableCell key={column.id} column={column}>
                            {column.id === 'class' ? (
                              <div className="grid gap-1">
                                <span className="line-clamp-2 whitespace-normal wrap-anywhere" title={batch.class.name}>{batch.class.name}</span>
                                <span className="text-xs text-muted-foreground whitespace-normal wrap-anywhere">{batch.class.code}</span>
                                {visible.length < columns.length ? (
                                  <span className="text-xs text-muted-foreground whitespace-normal">{localDateTime(batch.confirmedAt)}</span>
                                ) : null}
                              </div>
                            ) : null}
                            {column.id === 'result' ? (
                              <>
                                <span className={`admin-pill admin-pill-${batch.status === 'completed' ? 'success' : 'warning'}`}>
                                  {batchLabels[batch.status]}
                                </span>
                                {visible.length < columns.length ? (
                                  <span className="mt-1 block text-xs text-muted-foreground whitespace-normal">
                                    创建 {batch.summary.created} · 跳过 {batch.summary.skipped}
                                    <br />
                                    待处理 {batch.summary.pending + batch.summary.running + batch.summary.failed + batch.summary.unknown}
                                  </span>
                                ) : null}
                              </>
                            ) : null}
                            {column.id === 'counts' ? <span className="font-mono">{batchCounts(batch)}</span> : null}
                            {column.id === 'time' ? <span className="font-mono text-xs">{localDateTime(batch.confirmedAt)}</span> : null}
                            {column.id === 'actions' ? (
                              <Button size="sm" variant="outline" onClick={() => onSelectBatch(batch.id)}>查看进度</Button>
                            ) : null}
                          </AdminDataTableCell>
                        ))}
                      </TableRow>
                    ))
                  ) : (
                    <AdminDataTableState columns={columns} variant="empty" title="暂无导入记录" />
                  )}
                </>
              )
            }
          </AdminDataTable>
        </AdminPaginatedList>
      )}
    </div>
  );
}

export function TeachingImportsScreen() {
  const context = useTeachingWorkspaceScope();
  const params = useSearchParams();
  const router = useAdminRouter();
  const returnTo = teachingReturnPath(params.get('returnTo'), 'learners');
  const classId = params.get('classId') ?? '';
  return (
    <div className="admin-screen admin-pagination-screen">
      <section className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title="导入记录"
          action={
            <Button variant="outline" onClick={() => router.push(returnTo)}>
              {returnTo.startsWith('/admin/teaching/classes/') ? '返回班级' : '返回学员'}
            </Button>
          }
        />
        <TeachingImportsHistoryView
          key={`${context.source}:${classId}`}
          context={context}
          classId={classId}
          initialSubView={params.get('view') === 'legacy' ? 'legacy' : 'batches'}
          onSelectBatch={(batchId) => router.push(teachingImportHref(batchId, returnTo, classId || undefined))}
        />
      </section>
    </div>
  );
}

export function TeachingImportDetailScreen({ batchId }: { batchId: string }) {
  const context = useTeachingWorkspaceScope();
  const params = useSearchParams();
  const router = useAdminRouter();
  const returnTo = teachingReturnPath(params.get('returnTo'), 'learners');
  const classId = params.get('classId') ?? '';
  const dirty = useRef(false);
  const leave = useUnsavedChanges({
    when: () => dirty.current,
    onClose: () => router.push(teachingImportHref(null, returnTo, classId || undefined)),
    title: '放弃原确认文件',
  });
  return (
    <div className="admin-screen">
      <section className="admin-workbench-surface">
        <AdminPageHeader
          title="学员导入进度"
          action={<Button variant="outline" onClick={leave.close}>返回导入记录</Button>}
        />
        <TeachingImportDetailView
          key={`${context.source}:${batchId}`}
          context={context}
          batchId={batchId}
          onDirtyChange={(next) => { dirty.current = next; }}
          onRetryPreflight={(targetClassId) =>
            router.push(`/admin/teaching/imports/new?${new URLSearchParams({ classId: targetClassId, returnTo })}`)
          }
        />
        {leave.confirmation}
      </section>
    </div>
  );
}

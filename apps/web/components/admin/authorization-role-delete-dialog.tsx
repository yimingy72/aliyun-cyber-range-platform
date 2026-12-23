'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { TableRow } from '@/components/ui/table';
import { AdminApiError } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { deletePlatformRole, fetchPlatformRole, fetchRoleDeletionImpact, scopeLabels, type PlatformRole, type RoleDeletionImpact } from '@/lib/platform-accounts-api';
import { AdminPaginationControls, getPagination } from './admin-pagination';
import { AdminDataTable, AdminDataTableCell, AdminDataTableText, type AdminDataColumn } from './shared/admin-data-table';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminPaginatedList } from './shared/admin-paginated-list';

const singleAccountColumn: AdminDataColumn = { id: 'login', label: '账号', priority: 'primary', width: '100%', minWidth: '10rem' };
const scopedAccountColumns: readonly AdminDataColumn[] = [
  { id: 'login', label: '账号', priority: 'primary', width: '48%', minWidth: '10rem' },
  { id: 'scope', label: '授权范围', priority: 'primary', width: '52%', minWidth: '10rem' },
];
const changedMessage = '角色或关联授权已变化，请重新核对受影响的账号。';

export function DeleteRoleDialog({ role, token, workspaceId, onClose, onDeleted, onMissing }: {
  role: PlatformRole;
  token: string;
  workspaceId?: string;
  onClose: () => void;
  onDeleted: (name: string) => void;
  onMissing: () => void;
}) {
  const base = resolveAdminApiBaseUrl();
  const [name, setName] = useState(role.name);
  const [impact, setImpact] = useState<RoleDeletionImpact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const request = useRef<AbortController | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const loadImpact = useCallback(async (page = 1, previous?: RoleDeletionImpact) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    if (!previous) setImpact(null);
    setError(null);
    setLoading(true);
    try {
      const result = await fetchRoleDeletionImpact(base, token, role.id, page, controller.signal, workspaceId);
      if (controller.signal.aborted) return;
      if (result.blockedReason) throw new Error(result.blockedReason
        .replace('请先在基础配置选择当前工作空间', '请先在工作台的「基础配置」核对账号配置')
        .replace('请在基础配置切换到对应工作空间，核对并撤销后再删除角色', '请在基础配置切换到相应账号，核对并撤销这些授权后再删除角色'));
      if (previous && (result.revision !== previous.revision || result.impactToken !== previous.impactToken || result.total !== previous.total)) {
        throw new Error(changedMessage);
      }
      // A changed revision may include a rename while this list was open.
      if (!previous) {
        const current = result.revision === role.revision ? role : await fetchPlatformRole(base, token, role.id, controller.signal);
        if (controller.signal.aborted) return;
        if (current.preset || current.revision !== result.revision) throw new Error(changedMessage);
        setName(current.name);
      }
      if (result.total > 0 && !result.impactToken) throw new Error(changedMessage);
      setImpact(result);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof AdminApiError && failure.status === 404) {
          onMissing();
        } else {
          setImpact(null);
          setError(failure instanceof Error ? failure.message : '删除影响暂时无法读取。');
        }
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [base, role, token, workspaceId, onMissing]);

  useEffect(() => {
    void loadImpact();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [loadImpact]);

  async function remove() {
    if (!impact || loading || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setDeleting(true);
    try {
      const result = await deletePlatformRole(base, token, role.id, impact.revision, controller.signal,
        { workspaceId, impactToken: impact.total > 0 ? impact.impactToken : undefined });
      if (!result.deleted) throw new Error('角色删除结果未确认，请重新核对删除影响。');
      if (!controller.signal.aborted) onDeleted(name);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setImpact(null);
        setError(failure instanceof Error && !(failure instanceof TypeError) ? failure.message : '角色删除结果未确认，请重新核对删除影响。');
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setDeleting(false);
    }
  }

  const confirmLabel = impact && impact.total > 0 ? '强制删除角色' : '确认删除';
  const hasImpactedAccounts = Boolean(impact && impact.total > 0);
  const columns = impact?.items.some(account => account.scopeLabels?.length) ? scopedAccountColumns : [singleAccountColumn];
  return <AdminDialog open size={hasImpactedAccounts ? 'standard' : 'compact'} title="删除角色" className={hasImpactedAccounts ? 'h-[min(32rem,calc(100dvh-5rem))] [&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0 [&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden' : undefined} pending={deleting} initialFocusRef={cancel} returnFocusId={`role-actions-${role.id}`}
    onOpenChange={open => { if (!open) onClose(); }}
    footer={<><Button ref={cancel} variant="outline" disabled={deleting} onClick={onClose}>取消</Button>
      <Button variant="destructive" disabled={!impact || loading || deleting} onClick={() => void remove()}>{deleting ? '正在删除…' : confirmLabel}</Button></>}>
    <div className={hasImpactedAccounts ? 'flex min-h-0 flex-1 flex-col gap-3 text-sm' : 'grid gap-3 text-sm'}>
      {!impact ? <p className="break-words">确认删除角色「{name}」？</p> : null}
      {loading && !impact && <p role="status" className="text-muted-foreground">正在检查关联账号…</p>}
      {error && <AdminNotice tone="error" actions={<Button variant="outline" size="sm" onClick={() => void loadImpact()}>重新核对</Button>}>{error}</AdminNotice>}
      {impact && (impact.total === 0 ? <p className="break-words">确认删除角色「{name}」？（暂无关联账号）</p> : <>
        <p className="break-words">删除角色「{name}」将撤销以下 {impact.total} 个账号的该角色授权，账号不受影响。</p>
        <section aria-label="受影响的账号" className="flex min-h-0 flex-1 flex-col gap-2">
          <h3 className="font-semibold">受影响的账号（{impact.total} 个）</h3>
          <AdminPaginatedList className="min-h-0 flex-1"
            footer={impact.total > impact.pageSize ? <AdminPaginationControls label="受影响账号分页" pageSize={impact.pageSize}
              isPending={loading} pagination={getPagination(impact.total, impact.page, impact.pageSize)} onPageSelect={page => { if (!deleting) void loadImpact(page, impact); }} /> : null}>
            <AdminDataTable label="受影响账号名单" columns={columns} isRefreshing={loading}>{visibleColumns => impact.items.map(account =>
              <TableRow key={account.id}>
                <AdminDataTableCell column={visibleColumns[0]!}><AdminDataTableText className="font-medium">
                  {account.loginUsername || account.displayName || '未记录账号名'}
                  {account.loginUsername && account.displayName && account.displayName !== account.loginUsername &&
                    <span className="ml-2 font-normal text-muted-foreground">{account.displayName}</span>}
                </AdminDataTableText></AdminDataTableCell>
                {visibleColumns[1] && <AdminDataTableCell column={visibleColumns[1]}>{account.scopeLabels?.map(label => label.startsWith('工作空间 · ') ? scopeLabels.workspace : label).join('、') || '—'}</AdminDataTableCell>}
              </TableRow>)}</AdminDataTable>
          </AdminPaginatedList>
        </section></>)}
    </div>
  </AdminDialog>;
}

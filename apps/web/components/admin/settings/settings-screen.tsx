'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminNotice } from '../shared/admin-notice';
import { AdminActionNotice } from '../shared/admin-action-notice';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Plus, RefreshCw } from 'lucide-react';
import { deleteCloudAccount, fetchCloudWorkspaces, saveCloudAccount, saveCloudConfig } from '@/lib/admin-api';
import { isUnauthorizedAdminError } from '@/lib/admin-screen';
import type { CloudWorkspaceView, SaveCloudAccountInput } from '@/lib/admin-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useAdminRouteIsActive } from '../admin-page-cache';
import { useAdminSession } from '../use-admin-session';
import { cloudProviderLabel, useCloudWorkspace } from '../cloud-workspace-provider';
import { usePlatformTheme } from '../platform-theme-menu';
import { AdminWorkbenchControls } from '../shared/admin-workbench-controls';
import { AdminPageHeader } from '../shared/admin-page-header';
import { AdminDataTable, AdminDataTableCell, AdminDataTableState, AdminDataTableText, type AdminDataColumn } from '../shared/admin-data-table';
import { AdminPaginatedList } from '../shared/admin-paginated-list';
import { TableLoadingState } from '../shared/table-loading-state';
import { ConfirmActionDialog } from '../shared/confirm-action-dialog';
import { AdminDialog } from '../shared/admin-dialog';
import { PlatformBackupSheet } from './platform-backup-sheet';
import {
  buildOpenStackSaveInput,
  createEmptyOpenStackForm,
  OpenStackAccountFormFields,
  type OpenStackFormState,
} from './openstack-account-form';

const accountColumn: AdminDataColumn = { id: 'account', label: '云账号', priority: 'primary', width: '36%', minWidth: '10rem' };
const accountUidColumn: AdminDataColumn = { id: 'accountUid', label: '账号 UID', priority: 'secondary', width: '28%', minWidth: '10rem', align: 'left' };
const statusColumn: AdminDataColumn = { id: 'status', label: '状态', priority: 'secondary', width: '18%', minWidth: '7rem' };
const actionsColumn: AdminDataColumn = { id: 'actions', label: '操作', priority: 'primary', width: '18%', minWidth: '8rem' };
const columns: readonly AdminDataColumn[] = [accountColumn, accountUidColumn, statusColumn, actionsColumn];
const denseColumns: readonly AdminDataColumn[] = [accountColumn, accountUidColumn, statusColumn, { ...actionsColumn, minWidth: '11.5rem' }];
const emptyForm = { accessKeyId: '', accessKeySecret: '' };

export function SettingsScreen({ apiBaseUrl = 'http://localhost:3001' }: { apiBaseUrl?: string }) {
  const router = useAdminRouter();
  const session = useAdminSession();
  const current = useCloudWorkspace();
  const legacyActive = useAdminRouteIsActive('/admin/settings/cloud');
  const workbenchActive = useAdminRouteIsActive('/admin/workbench/settings');
  const isPageActive = legacyActive || workbenchActive;
  const theme = usePlatformTheme();
  const isDense = theme === 'data-dense';
  const [workspaces, setWorkspaces] = useState<CloudWorkspaceView[]>([]);
  const [provider, setProvider] = useState<CloudWorkspaceView['provider']>(current?.workspace?.provider ?? 'alibaba_cloud');
  const [form, setForm] = useState(emptyForm);
  const [openStackForm, setOpenStackForm] = useState<OpenStackFormState>(() => createEmptyOpenStackForm());
  const [editing, setEditing] = useState<CloudWorkspaceView | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [backupTarget, setBackupTarget] = useState<string | null>(null);
  const [bucketTarget, setBucketTarget] = useState<{ workspaceId: string; name: string } | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [deleting, setDeleting] = useState<CloudWorkspaceView | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const saving = useRef(false);
  const removing = useRef(false);
  const alive = useRef(true);
  const accessKeyRef = useRef<HTMLInputElement>(null);
  const source = session.profile?.id ?? '';
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const workspaceRef = useRef(current?.workspace?.id);
  workspaceRef.current = current?.workspace?.id;
  const canBind = current?.isReady === true && current.profile?.isPlatformManager === true;

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!isPageActive || !canBind) {
      setBucketTarget(null); setBackupTarget(null);
      setShowForm(false); setEditing(null); setForm(emptyForm); setOpenStackForm(createEmptyOpenStackForm()); setActionError(null);
    }
    if (!isPageActive) setSuccess(null);
  }, [isPageActive, canBind]);
  useEffect(() => {
    if (!isPageActive || !session.isReady || !session.token || !canBind) return;
    let active = true;
    setIsLoading(true);
    setError(null);
    const token = session.token;
    queueMicrotask(async () => {
      if (!active) return;
      try {
        const items = await fetchCloudWorkspaces(apiBaseUrl, token);
        if (active) setWorkspaces(items.filter(item => item.accountUid && item.id !== 'legacy-unbound'));
      } catch (failure) {
        if (!active) return;
        if (isUnauthorizedAdminError(failure)) { session.logout(); router.replace('/admin/login'); }
        else setError(failure instanceof Error ? failure.message : '绑定云账号加载失败。');
      } finally { if (active) setIsLoading(false); }
    });
    return () => { active = false; };
  }, [apiBaseUrl, isPageActive, refresh, session.isReady, session.token, canBind]);

  function changeProvider(value: string) {
    if (value !== 'alibaba_cloud' && value !== 'tencent_cloud' && value !== 'openstack') return;
    setProvider(value); setBackupTarget(null); setBucketTarget(null); setForm(emptyForm); setOpenStackForm(createEmptyOpenStackForm()); setEditing(null); setShowForm(false); setDeleting(null); setActionError(null); setSuccess(null);
  }
  function edit(workspace: CloudWorkspaceView) {
    setEditing(workspace); setShowForm(true); setActionError(null); setSuccess(null);
    setForm(emptyForm);
    const activeCtx = workspace.contexts.find(item => item.id === workspace.activeCloudAccountContextId) ?? workspace.contexts[0];
    setOpenStackForm(createEmptyOpenStackForm(activeCtx, workspace.displayName));
  }
  function closeAccountForm() {
    if (saving.current) return;
    setShowForm(false); setEditing(null); setForm(emptyForm); setOpenStackForm(createEmptyOpenStackForm()); setActionError(null);
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session.token || !canBind || saving.current) return;
    saving.current = true; setIsSaving(true); setActionError(null); setSuccess(null);
    const requestSource = source;
    try {
      const input: SaveCloudAccountInput = provider === 'openstack'
        ? buildOpenStackSaveInput(openStackForm, editing?.id)
        : { provider, ...form, ...(editing ? { cloudWorkspaceId: editing.id } : {}) };
      const result = await saveCloudAccount(apiBaseUrl, session.token, input);
      if (!alive.current || sourceRef.current !== requestSource) return;
      if (result.provider !== provider || !result.cloudWorkspaceId || (editing && result.cloudWorkspaceId !== editing.id)) throw new Error('保存返回的绑定账号不一致，请刷新核对。');
      if (result.cloudWorkspaceId === current?.workspace?.id) await current.refreshCurrent();
      if (!alive.current || sourceRef.current !== requestSource) return;
      setForm(emptyForm); setOpenStackForm(createEmptyOpenStackForm()); setEditing(null); setShowForm(false); setRefresh(value => value + 1);
      setSuccess('账号已保存。');
    } catch (failure) {
      if (!alive.current || sourceRef.current !== requestSource) return;
      if (isUnauthorizedAdminError(failure)) { session.logout(); router.replace('/admin/login'); }
      else setActionError(failure instanceof Error ? failure.message : '云账号保存失败。');
    } finally { saving.current = false; if (alive.current && sourceRef.current === requestSource) setIsSaving(false); }
  }
  async function select(workspace: CloudWorkspaceView) {
    if (!current || !canBind) return;
    setActionError(null); setSuccess(null);
    try { await current.switchTo(workspace.id); } catch (failure) { if (alive.current) setActionError(failure instanceof Error ? failure.message : '云账号切换失败。'); }
  }
  async function remove() {
    const target = deleting;
    if (!session.token || !canBind || !target || removing.current || target.id === workspaceRef.current) return;
    removing.current = true; setIsDeleting(true); setActionError(null); setSuccess(null);
    const requestSource = source;
    try {
      const result = await deleteCloudAccount(apiBaseUrl, session.token, target.id);
      if (!alive.current || sourceRef.current !== requestSource) return;
      if (result.id !== target.id || result.provider !== target.provider || result.accountUid !== target.accountUid || result.retainedData !== true) {
        throw new Error('删除返回的账号不一致，请刷新核对。');
      }
      setWorkspaces(items => items.filter(item => item.id !== target.id));
      if (editing?.id === target.id) { setEditing(null); setShowForm(false); setForm(emptyForm); }
      setSuccess('账号已删除，历史数据已保留。');
      setRefresh(value => value + 1);
    } catch (failure) {
      if (!alive.current || sourceRef.current !== requestSource) return;
      if (isUnauthorizedAdminError(failure)) { session.logout(); router.replace('/admin/login'); }
      else setActionError(failure instanceof Error ? failure.message : '云账号删除失败。');
    } finally {
      removing.current = false;
      if (alive.current && sourceRef.current === requestSource) { setIsDeleting(false); setDeleting(null); }
    }
  }
  if (!session.isReady || !session.token) return null;
  if (!canBind) return <p className="admin-empty">当前账号无权访问基础配置。</p>;
  const visible = workspaces.filter(workspace => workspace.provider === provider);
  const backupSpace = workspaces.find(item => item.id === backupTarget && (item.provider === 'alibaba_cloud' || item.provider === 'openstack' || item.capabilities?.platformBackup === true));
  const isBusy = isSaving || isDeleting || current?.isSwitching === true;

  const providerTabs = <Tabs value={provider} onValueChange={changeProvider}><TabsList aria-label="云厂商" variant="line"><TabsTrigger disabled={isBusy} value="alibaba_cloud">阿里云</TabsTrigger><TabsTrigger disabled={isBusy} value="tencent_cloud">腾讯云</TabsTrigger><TabsTrigger disabled={isBusy} value="openstack">OpenStack</TabsTrigger></TabsList></Tabs>;
  const refreshAction = <Button aria-label="刷新账号" disabled={isLoading || isBusy} size="icon-sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}><RefreshCw aria-hidden="true" /></Button>;
  const bindAction = canBind ? <Button id="range-bind-cloud-account" aria-label={'绑定' + cloudProviderLabel(provider) + '账号'} disabled={isBusy} onClick={() => { setEditing(null); setForm(emptyForm); setOpenStackForm(createEmptyOpenStackForm()); setShowForm(true); setActionError(null); setSuccess(null); }}><Plus aria-hidden="true" />绑定账号</Button> : null;

  return <div className="admin-screen admin-pagination-screen"><section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
    <AdminPageHeader title="基础配置" description="镜像按可访问区域同步。"
      action={bindAction} overview={{ metrics: [
        { label: '阿里云', tone: 'green', value: isLoading || error ? null : workspaces.filter(item => item.provider === 'alibaba_cloud').length },
        { label: '腾讯云', tone: 'blue', value: isLoading || error ? null : workspaces.filter(item => item.provider === 'tencent_cloud').length },
        { label: 'OpenStack', tone: 'red', value: isLoading || error ? null : workspaces.filter(item => item.provider === 'openstack').length },
      ] }} />
    <AdminWorkbenchControls title="云账号清单" views={providerTabs} actions={refreshAction} />
    {actionError && !showForm ? <AdminNotice tone="error" className="mt-4">{actionError}</AdminNotice> : null}
    {isPageActive ? <AdminActionNotice message={success} onDismiss={() => setSuccess(null)} /> : null}
    <AdminPaginatedList className="mt-4"><AdminDataTable rangeDirectory columns={isDense ? denseColumns : columns} contentVersion={refresh} isRefreshing={isLoading} label="已绑定云账号">
      {(allColumns, visibleColumns) => isLoading ? <TableLoadingState columnCount={allColumns.length} rowCount={3} label="正在加载绑定云账号" /> : error ? <AdminDataTableState columns={allColumns} title="云账号加载失败" description={error} variant="error" onRetry={() => setRefresh(value => value + 1)} /> : !visible.length ? <AdminDataTableState columns={allColumns} title={`尚未绑定${cloudProviderLabel(provider)}账号`} description={canBind ? '点击“绑定账号”添加。' : '联系平台管理员绑定云账号。'} variant="empty" /> : visible.map(workspace => {
        const context = workspace.contexts.find(item => item.id === workspace.activeCloudAccountContextId) ?? workspace.contexts[0];
        const selected = workspace.id === current?.workspace?.id;
        const showUidColumn = visibleColumns.some(item => item.id === 'accountUid');
        const showStatusColumn = visibleColumns.some(item => item.id === 'status');
        const statusBadges = <div className="flex flex-wrap items-center gap-1.5">
          {selected ? <span className="admin-pill admin-pill-success">当前</span> : null}
          {workspace.isReadOnly ? <span className="admin-pill admin-pill-neutral">只读</span>
            : context?.status !== 'ready' ? <span className="admin-pill admin-pill-warning">待配置</span>
              : !selected ? <span className="admin-pill admin-pill-neutral">已绑定</span> : null}
        </div>;
        return <TableRow key={workspace.id}>{allColumns.map(column => <AdminDataTableCell column={column} key={column.id}>
          {column.id === 'account' ? <div className="grid min-w-0 gap-1">
            <div className="flex min-w-0 items-center gap-2"><div className="min-w-0"><AdminDataTableText className="font-medium">{workspace.displayName}</AdminDataTableText></div>{!showStatusColumn && selected ? <span className="admin-pill admin-pill-success shrink-0">当前</span> : null}</div>
            {!showUidColumn ? <span className="text-xs break-all whitespace-normal text-muted-foreground" data-numeric>{workspace.accountUid}</span> : null}
            {!showStatusColumn ? (workspace.isReadOnly ? <span className="text-xs text-muted-foreground">只读</span> : context?.status !== 'ready' ? <span className="text-xs text-amber-700">待配置</span> : null) : null}
          </div> : column.id === 'accountUid' ? (
            <AdminDataTableText className="font-mono text-xs tabular-nums">{workspace.accountUid}</AdminDataTableText>
          ) : column.id === 'status' ? statusBadges : <div className="flex items-center justify-start gap-1">
            {!selected ? <Button aria-label={`切换到此账号：${workspace.displayName}`} disabled={isBusy} size="sm" variant="outline" onClick={() => void select(workspace)}>切换</Button> : null}
            {isDense && canBind && workspace.accountUid && !workspace.isReadOnly
              ? <Button id={`range-edit-cloud-account-${workspace.id}`} disabled={isBusy} size="sm" variant="outline" onClick={() => edit(workspace)}>编辑配置</Button> : null}
            {canBind && workspace.accountUid && !workspace.isReadOnly ? <DropdownMenu>
              <DropdownMenuTrigger asChild><Button id={`range-cloud-account-menu-${workspace.id}`} aria-label={`账号“${workspace.displayName}”的更多操作`} disabled={isBusy} size="icon-sm" variant="ghost"><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {!isDense && <>
                  <DropdownMenuItem onSelect={() => edit(workspace)}>编辑配置</DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>}
                {(provider === 'alibaba_cloud' || provider === 'openstack' || workspace.capabilities?.platformBackup === true) && <DropdownMenuItem onSelect={() => setBackupTarget(workspace.id)}>平台数据备份</DropdownMenuItem>}
                {selected && provider === 'alibaba_cloud' && context?.status === 'ready' && <DropdownMenuItem onSelect={() => setBucketTarget({ workspaceId: workspace.id, name: context.imageImportBucket })}>镜像导入存储桶</DropdownMenuItem>}
                <DropdownMenuItem disabled={selected} variant="destructive" onSelect={() => { setDeleting(workspace); setActionError(null); setSuccess(null); }}>删除账号{selected ? '（先切换到其他账号）' : ''}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu> : null}
          </div>}
        </AdminDataTableCell>)}</TableRow>;
      })}
    </AdminDataTable></AdminPaginatedList>
    {backupSpace && session.token && isPageActive && <PlatformBackupSheet key={`${source}:${backupSpace.id}`} apiBaseUrl={apiBaseUrl} token={session.token}
      workspaceId={backupSpace.id} name={backupSpace.displayName} provider={backupSpace.provider} onClose={() => setBackupTarget(null)} />}
    {bucketTarget && current?.workspace?.id === bucketTarget.workspaceId && session.token && isPageActive && <ImportBucketForm key={`${source}:${bucketTarget.workspaceId}`} initial={bucketTarget.name} returnFocusId={`range-cloud-account-menu-${bucketTarget.workspaceId}`}
      onClose={() => setBucketTarget(null)} onSave={async name => {
        await saveCloudConfig(apiBaseUrl, session.token!, { imageImportBucket: name }, bucketTarget.workspaceId);
        if (workspaceRef.current === bucketTarget.workspaceId && sourceRef.current === source) {
          await current.refreshCurrent(); setRefresh(value => value + 1); setSuccess('镜像导入存储桶配置已保存。');
        }
      }} />}
    <AdminDialog
      size={provider === 'openstack' ? 'wide' : 'compact'}
      closeLabel="关闭弹窗"
      open={showForm && canBind && isPageActive}
      returnFocusId={editing ? `${isDense ? 'range-edit-cloud-account' : 'range-cloud-account-menu'}-${editing.id}` : 'range-bind-cloud-account'}
      title={`${editing ? '编辑' : '绑定'}${provider === 'openstack' ? ' OpenStack ' : cloudProviderLabel(provider)}账号`}
      description={editing ? '请重新输入该账号凭据。' : undefined}
      initialFocusRef={accessKeyRef}
      pending={isSaving}
      onOpenChange={open => { if (!open) closeAccountForm(); }}
      footer={<><Button disabled={isBusy} type="button" variant="outline" onClick={closeAccountForm}>取消</Button><Button disabled={isBusy} type="submit" form="cloud-account-form">{isSaving ? '正在验证…' : '验证并保存'}</Button></>}
    >
      <form id="cloud-account-form" className="grid gap-3" aria-label="云账号绑定表单" aria-busy={isSaving} onSubmit={save}>
        {provider === 'openstack' ? (
          <OpenStackAccountFormFields
            apiBaseUrl={apiBaseUrl}
            token={session.token}
            state={openStackForm}
            onChange={next => { setOpenStackForm(next); setActionError(null); }}
            disabled={isBusy}
            cloudWorkspaceId={editing?.id}
            firstInputRef={accessKeyRef}
          />
        ) : (
          (['accessKeyId', 'accessKeySecret'] as const).map(field => {
            const secret = field === 'accessKeySecret';
            const label = provider === 'tencent_cloud' ? (secret ? 'SecretKey' : 'SecretId') : (secret ? 'AccessKey Secret' : 'AccessKey ID');
            return <div className="grid gap-1.5" key={field}>
              <Label htmlFor={`cloud-account-${field}`}>{label}</Label>
              <Input ref={secret ? undefined : accessKeyRef} id={`cloud-account-${field}`} name={field}
                autoComplete={secret ? 'new-password' : 'off'} disabled={isBusy} required type={secret ? 'password' : 'text'}
                value={form[field]} onChange={event => { setForm({ ...form, [field]: event.target.value }); setActionError(null); }} />
            </div>;
          })
        )}
        {actionError ? <AdminNotice tone="error">{actionError}</AdminNotice> : null}
      </form>
    </AdminDialog>
    <ConfirmActionDialog
      open={Boolean(deleting)} title="删除云账号" confirmLabel={isDeleting ? '正在删除…' : '删除账号'} pending={isDeleting}
      description={`删除${deleting ? cloudProviderLabel(deleting.provider) : ''}账号“${deleting?.displayName ?? ''}”（UID ${deleting?.accountUid ?? ''}）的绑定与凭据，历史数据保留，不影响云上资源。`}
      onOpenChange={open => { if (!open && !isDeleting) setDeleting(null); }} onConfirm={() => void remove()}
    />
  </section></div>;
}

function ImportBucketForm({ initial, returnFocusId, onClose, onSave }: { initial: string; returnFocusId: string; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving.current) return;
    saving.current = true; setPending(true); setError('');
    try { await onSave(name.trim()); onClose(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '存储桶配置保存失败。'); }
    finally { saving.current = false; setPending(false); }
  }
  return <AdminDialog open size="compact" title="镜像导入存储桶" closeLabel="关闭弹窗" returnFocusId={returnFocusId} pending={pending} onOpenChange={open => { if (!open && !saving.current) onClose(); }}
    footer={<><Button variant="outline" disabled={pending} onClick={onClose}>取消</Button><Button form="image-import-bucket-form" type="submit" disabled={pending}>保存</Button></>}>
    <form className="grid gap-2" id="image-import-bucket-form" onSubmit={submit}>
      <Label htmlFor="image-import-bucket">OSS Bucket 名称</Label><Input id="image-import-bucket" value={name} disabled={pending} onChange={event => setName(event.target.value)} />
      {error && <AdminNotice tone="error">{error}</AdminNotice>}
    </form>
  </AdminDialog>;
}

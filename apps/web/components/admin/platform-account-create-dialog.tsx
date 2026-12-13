'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import type { CloudWorkspaceView } from '@/lib/admin-types';
import { adoptPlatformAccount, createPlatformAccount, fetchIdentityOperation, previewPlatformIdentity, roleDescription, roleScopeTypes, scopeLabels,
  type AccountRoleInput, type IdentityOperation, type IdentityPreview, type PlatformRole, type RoleScope } from '@/lib/platform-accounts-api';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { useAccountDraft } from './use-account-draft';

export function PlatformAccountCreateDialog({ mode, token, roles, workspace, returnFocusId, onIntent, onClose, onSubmitted }: {
  mode: 'create' | 'adopt'; token: string; roles: PlatformRole[]; workspace?: CloudWorkspaceView | null; returnFocusId?: string;
  onIntent: (id: string) => void; onClose: () => void; onSubmitted: (operation: IdentityOperation) => void;
}) {
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [selection, setSelection] = useState<{ roleKey: string; scopeType: RoleScope }[]>([]);
  const [subject, setSubject] = useState('');
  const [preview, setPreview] = useState<IdentityPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const operationId = useRef<string | null>(null);
  const dirty = Boolean(username || displayName || password || subject || selection.length);
  const draft = useAccountDraft(dirty && !operationId.current, onClose);
  const locked = busy || Boolean(error && operationId.current);
  const resetSubmission = () => { operationId.current = null; setError(null); };
  useEffect(() => () => request.current?.abort(), []);
  const offeredRoles = roles.filter(role => role.key !== 'learner' && roleScopeTypes(role).some(scope => scope !== 'class'));
  const isAdmin = selection.some(item => item.roleKey === 'platform_admin');
  const requiresWorkspace = !isAdmin || selection.some(item => item.scopeType === 'workspace');
  const workspaceId = workspace && !workspace.isReadOnly && workspace.id !== 'legacy-unbound' ? workspace.id : undefined;
  const ready = selection.length > 0 && (!requiresWorkspace || Boolean(workspaceId))
    && (mode === 'create' ? Boolean(username.trim() && displayName.trim()) : Boolean(preview && confirmed && preview.enabled && !preview.managedUserId && preview.subject === subject.trim()));
  async function showPreview() {
    if (!subject.trim() || busy) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null); setPreview(null); setConfirmed(false);
    try {
      const result = await previewPlatformIdentity(resolveAdminApiBaseUrl(), token, subject.trim(), controller.signal);
      if (!controller.signal.aborted) setPreview(result);
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '身份核验失败，请重试。'); }
    finally { if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (!ready || busy) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null);
    operationId.current ??= crypto.randomUUID();
    onIntent(operationId.current);
    const grants: AccountRoleInput[] = selection.map(item => ({ ...item, scopeId: item.scopeType === 'platform' ? '' : workspaceId!,
      expectedRevision: roles.find(role => role.key === item.roleKey)!.revision }));
    const common = { operationId: operationId.current, roles: grants, ...(requiresWorkspace ? { cloudWorkspaceId: workspaceId } : {}) };
    try {
      const operation = mode === 'adopt'
        ? await adoptPlatformAccount(resolveAdminApiBaseUrl(), token, { ...common, subject: preview!.subject }, controller.signal, workspace?.id)
        : await createPlatformAccount(resolveAdminApiBaseUrl(), token, { ...common, username: username.trim(), displayName: displayName.trim(), ...(password ? { password } : {}) }, controller.signal, workspace?.id);
      if (!controller.signal.aborted) { setPassword(''); onSubmitted(operation); }
    } catch (failure) {
      if (!controller.signal.aborted) {
        try {
          const operation = await fetchIdentityOperation(resolveAdminApiBaseUrl(), token, operationId.current!, controller.signal);
          if (!controller.signal.aborted) { setPassword(''); onSubmitted(operation); }
        } catch { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '提交结果未确认，请重试本次提交。'); }
      }
    }
    finally { if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }
  return <><AdminDialog open title={mode === 'create' ? '创建职工账号' : '纳管已有身份'} size="wide" pending={busy} returnFocusId={returnFocusId}
    description={mode === 'adopt' ? '请核对身份编号。相同用户名可能属于不同身份。' : undefined}
    onOpenChange={open => { if (!open) draft.close(); }} footer={<><Button variant="outline" disabled={busy} onClick={draft.close}>{error && operationId.current ? '关闭并稍后核验' : '取消'}</Button><Button type="submit" form="platform-account-create" disabled={busy || !ready}>{busy ? '正在处理…' : error && operationId.current ? '重试本次提交' : mode === 'create' ? '创建账号' : '确认纳管'}</Button></>}>
    <form id="platform-account-create" className="grid gap-5" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      {mode === 'create' ? <div className="grid gap-4 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">用户名<Input aria-label="用户名" autoComplete="off" required maxLength={64} disabled={locked} value={username} onChange={event => { setUsername(event.target.value); resetSubmission(); }} /></label>
        <label className="grid gap-1 text-sm">姓名<Input aria-label="姓名" required maxLength={80} disabled={locked} value={displayName} onChange={event => { setDisplayName(event.target.value); resetSubmission(); }} /></label>
        <label className="grid gap-1 text-sm sm:col-span-2">初始密码（可选）<Input aria-label="初始密码" autoComplete="new-password" type="password" maxLength={256} disabled={locked} value={password} onChange={event => { setPassword(event.target.value); resetSubmission(); }} /><span className="text-xs text-muted-foreground">留空将生成随机密码。开通后可查看、复制或下载。</span></label>
      </div> : <section className="grid gap-3" aria-label="身份核验">
        <label className="grid gap-1 text-sm">身份编号（Keycloak subject）<div className="flex gap-2"><Input aria-label="身份编号" required autoComplete="off" className="font-mono" maxLength={192} value={subject} disabled={locked} onChange={event => { setSubject(event.target.value); setPreview(null); setConfirmed(false); resetSubmission(); }} /><Button type="button" variant="outline" disabled={locked || !subject.trim()} onClick={() => void showPreview()}>读取身份</Button></div></label>
        {preview ? <div className="grid gap-3 border border-border p-3"><dl className="grid grid-cols-[5rem_1fr] gap-2 text-sm"><dt className="text-muted-foreground">用户名</dt><dd className="font-mono">{preview.username}</dd><dt className="text-muted-foreground">姓名</dt><dd>{preview.displayName || '未填写'}</dd><dt className="text-muted-foreground">身份来源</dt><dd className="break-all font-mono text-xs">{preview.issuer}</dd><dt className="text-muted-foreground">身份编号</dt><dd className="break-all font-mono text-xs">{preview.subject}</dd><dt className="text-muted-foreground">状态</dt><dd>{preview.enabled ? '可用' : '已停用'}</dd></dl>
          {!preview.enabled || preview.managedUserId ? <AdminNotice tone="warning">{preview.managedUserId ? '此身份已被平台纳管，请从现有账号详情处理。' : '此身份已停用，请先核对身份状态。'}</AdminNotice>
            : <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="确认纳管身份" disabled={locked} checked={confirmed} onCheckedChange={value => { setConfirmed(value === true); resetSubmission(); }} /><span>我已核对以上身份，确认将此账号纳入平台管理。</span></label>}
        </div> : null}
      </section>}
      <fieldset className="grid gap-3"><legend className="mb-3 text-sm font-semibold">角色（可组合）</legend>
        <div className="grid gap-3 sm:grid-cols-2">{offeredRoles.map(role => {
          const selected = selection.find(item => item.roleKey === role.key);
          const description = roleDescription(role);
          const scopes = roleScopeTypes(role).filter(scope => scope !== 'class' && (role.key !== 'teacher' || scope === 'workspace'));
          return <div className="grid gap-2 border border-border p-3" key={role.id}><label className="flex items-start gap-2 text-sm"><Checkbox aria-label={`选择${role.name}`} disabled={locked || !scopes.length} checked={Boolean(selected)} onCheckedChange={value => {
            setSelection(current => value === true ? [...current, { roleKey: role.key, scopeType: scopes.includes('workspace') ? 'workspace' : scopes[0]! }] : current.filter(item => item.roleKey !== role.key)); resetSubmission();
          }} /><span><span className="font-medium">{role.name}</span>{description && <span className="mt-1 block text-xs text-muted-foreground">{description}</span>}</span></label>
            {selected ? <div className="ml-6 text-xs">{scopes.length > 1 ? <Select value={selected.scopeType} disabled={locked} onValueChange={value => { setSelection(current => current.map(item => item.roleKey === role.key ? { ...item, scopeType: value as RoleScope } : item)); resetSubmission(); }}><SelectTrigger aria-label={`${role.name}授权范围`}><SelectValue /></SelectTrigger><SelectContent>{scopes.map(scope => <SelectItem key={scope} value={scope}>{scopeLabels[scope]}</SelectItem>)}</SelectContent></Select> : scopeLabels[selected.scopeType]}</div> : null}
          </div>;
        })}</div>
      </fieldset>
      {requiresWorkspace && !workspaceId && <p className="text-sm">请先在工作台的「基础配置」完成配置，再开通此账号。</p>}
    </form>
  </AdminDialog>{draft.confirmation}</>;
}

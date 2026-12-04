'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { fetchPermissionCatalog, fetchPlatformRoles, previewPlatformIdentity, reconcileIdentityOperation, scopeLabels,
  type IdentityOperation, type IdentityPreview, type PermissionItem, type PlatformRole } from '@/lib/platform-accounts-api';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';

export function IdentityOperationReconcileDialog({ operation, token, writable, onClose, onComplete }: {
  operation: IdentityOperation; token: string; writable: boolean; onClose: () => void; onComplete: (operation: IdentityOperation) => void;
}) {
  const snapshot = operation.reconciliation;
  const [subject, setSubject] = useState(snapshot.subject ?? '');
  const [preview, setPreview] = useState<IdentityPreview | null>(null);
  const [roles, setRoles] = useState<PlatformRole[] | null>(null);
  const [catalog, setCatalog] = useState<PermissionItem[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmExternal, setConfirmExternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const hasRoles = snapshot.roles.length > 0;
  const isProvision = operation.kind === 'create' || operation.kind === 'adopt';
  const external = operation.errorCode === 'external_disabled';
  const validIdentity = preview !== null && preview.subject === subject.trim()
    && (!snapshot.subject || preview.subject === snapshot.subject)
    && (!snapshot.username || snapshot.username === preview.username)
    && (!isProvision || !preview.managedUserId);
  const validRoles = !hasRoles || roles !== null && snapshot.roles.every(grant => {
    const role = roles.find(item => item.key === grant.roleKey);
    return role?.availableScopes.includes(grant.scopeType) && (grant.scopeType !== 'workspace' || grant.scopeId === snapshot.cloudWorkspaceId);
  });
  const canReconcile = writable && operation.allowedActions.includes('reconcile');
  const ready = canReconcile && validIdentity && validRoles && confirmed && (!external || confirmExternal);
  async function inspect() {
    if (busy || !canReconcile || !subject.trim()) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setConfirmed(false); setConfirmExternal(false); setError(null); setPreview(null); setRoles(null);
    try {
      const base = resolveAdminApiBaseUrl();
      const [identity, currentRoles, permissions] = await Promise.all([
        previewPlatformIdentity(base, token, subject.trim(), controller.signal),
        hasRoles ? fetchPlatformRoles(base, token, controller.signal) : Promise.resolve([]),
        hasRoles ? fetchPermissionCatalog(base, token, controller.signal) : Promise.resolve([]),
      ]);
      if (!controller.signal.aborted) { setPreview(identity); setRoles(currentRoles); setCatalog(permissions); }
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '核验资料加载失败，请重试。'); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (busy || !ready) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError(null);
    try {
      const result = await reconcileIdentityOperation(resolveAdminApiBaseUrl(), token, operation.id, {
        expectedUpdatedAt: snapshot.expectedUpdatedAt, subject: preview!.subject,
        ...(external && confirmExternal ? { confirmExternalDisabled: true } : {}),
        ...(hasRoles ? { roles: snapshot.roles.map(grant => ({ ...grant, expectedRevision: roles!.find(role => role.key === grant.roleKey)!.revision })) } : {}),
      }, controller.signal);
      if (!controller.signal.aborted) onComplete(result);
    } catch (failure) { if (!controller.signal.aborted) { setError(failure instanceof Error ? failure.message : '核验未完成，请刷新原操作后重试。'); setConfirmed(false); } }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <AdminDialog open title="核验并继续" size="wide" pending={busy} onOpenChange={open => { if (!open) onClose(); }}
    description="读取并核对真实身份与当前角色后，继续原账号操作。不会重新创建或更换已确认的身份。"
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button disabled={busy || !ready} onClick={() => void submit()}>{busy ? '正在处理…' : '确认核验并继续'}</Button></>}>
    <div className="grid gap-4">{!canReconcile ? <AdminNotice tone="warning">当前操作已不允许核验继续，请关闭并刷新原操作。</AdminNotice> : null}{error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      <label className="grid gap-1 text-sm">身份编号（Keycloak subject）<div className="flex gap-2"><Input aria-label="核验身份编号" className="font-mono" value={subject} readOnly={Boolean(snapshot.subject)} disabled={busy} maxLength={192} onChange={event => { setSubject(event.target.value); setPreview(null); setConfirmed(false); }} /><Button variant="outline" disabled={busy || !canReconcile || !subject.trim()} onClick={() => void inspect()}>读取并核对</Button></div></label>
      {snapshot.username ? <p className="text-sm">本次操作目标用户名：<span className="font-mono">{snapshot.username}</span></p> : null}
      {preview ? <><dl className="grid grid-cols-[6rem_1fr] gap-2 text-sm"><dt className="text-muted-foreground">真实用户名</dt><dd className="font-mono">{preview.username}</dd><dt className="text-muted-foreground">姓名</dt><dd>{preview.displayName || '未填写'}</dd><dt className="text-muted-foreground">身份状态</dt><dd>{preview.enabled ? '启用' : '停用'}</dd><dt className="text-muted-foreground">身份来源</dt><dd className="break-all font-mono text-xs">{preview.issuer}</dd><dt className="text-muted-foreground">身份编号</dt><dd className="break-all font-mono text-xs">{preview.subject}</dd></dl>
        {!validIdentity ? <AdminNotice tone="error">读取到的身份与本次目标不一致，或已有关联。请核对原操作，不能在此接管其它账号。</AdminNotice> : null}
        {hasRoles && roles ? <section className="grid gap-3 border-t border-border pt-3"><h3 className="text-sm font-semibold">重新确认原角色与当前功能</h3>{snapshot.roles.map(grant => {
          const role = roles.find(item => item.key === grant.roleKey);
          return <div className="grid gap-1 text-sm" key={`${grant.roleKey}:${grant.scopeType}:${grant.scopeId}`}><span className="font-medium">{role?.name ?? '角色已不存在'} · {scopeLabels[grant.scopeType]}</span><span className="text-xs text-muted-foreground">{role?.permissions.map(key => catalog.find(item => item.key === key)?.label ?? '待更新功能').join('、')}</span></div>;
        })}{!validRoles ? <AdminNotice tone="error">原角色已删除或范围不再适用。请调整角色定义后，关闭并刷新原操作重新核验。</AdminNotice> : null}</section> : null}
        {external ? <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="核验外部停用原因" checked={confirmExternal} disabled={busy} onCheckedChange={value => setConfirmExternal(value === true)} /><span>我已核验外部停用原因，明确同意解除此次外部停用。</span></label> : null}
        <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="确认核验结果" checked={confirmed} disabled={busy || !canReconcile || !validIdentity || !validRoles} onCheckedChange={value => setConfirmed(value === true)} /><span>我已核对真实身份、目标账号与角色范围，确认继续原操作。核验已有身份不代表知晓原密码。</span></label>
      </> : null}
    </div>
  </AdminDialog>;
}

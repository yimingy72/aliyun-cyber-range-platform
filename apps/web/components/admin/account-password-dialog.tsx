'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { invalidateAdminSessionForLogout, readAdminSession } from '@/lib/admin-auth-storage';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { clearPendingAdminOidcLogin } from '@/lib/admin-oidc';
import { AdminDialog } from './shared/admin-dialog';
import { AdminFormField } from './shared/admin-form-field';
import { AdminNotice } from './shared/admin-notice';
import { confirmAdminNavigation } from './use-unsaved-changes';

export function AccountPasswordDialog({ open, onOpenChange, returnFocusId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusId: string;
}) {
  return open ? <PasswordForm onOpenChange={onOpenChange} returnFocusId={returnFocusId} /> : null;
}

function PasswordForm({ onOpenChange, returnFocusId }: {
  onOpenChange: (open: boolean) => void;
  returnFocusId: string;
}) {
  const router = useAdminRouter();
  const formId = useId();
  const firstField = useRef<HTMLInputElement | null>(null);
  const pendingRequest = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRequest.current) return;
    const form = new FormData(event.currentTarget);
    const currentPassword = String(form.get('currentPassword') ?? '');
    const newPassword = String(form.get('newPassword') ?? '');
    const confirmPassword = String(form.get('confirmPassword') ?? '');
    if (newPassword !== confirmPassword) return setError('两次输入的新密码不一致。');
    if (currentPassword === newPassword) return setError('新密码必须与当前密码不同。');
    const current = readAdminSession();
    if (!current) return setError('当前登录已失效，请重新登录。');
    const path = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const login = parseAdminReturnTo(path) ? `/admin/login?${new URLSearchParams({ returnTo: path })}` : '/admin/login';
    setError(null);
    confirmAdminNavigation(async () => {
      if (pendingRequest.current) return;
      pendingRequest.current = true;
      setPending(true);
      try {
        const response = await fetch(`${resolveAdminApiBaseUrl()}/admin/session/password`, {
          method: 'POST',
          cache: 'no-store',
          headers: { Authorization: `Bearer ${current.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
        });
        if (response.status !== 204) {
          const details = await response.json().catch(() => null);
          setError(typeof details?.message === 'string' ? details.message : '暂时无法修改密码，请稍后重试。');
          return;
        }
        const active = readAdminSession();
        if (!active || active.profile.id !== current.profile.id || active.sessionGeneration !== current.sessionGeneration) return;
        invalidateAdminSessionForLogout();
        clearPendingAdminOidcLogin();
        router.replace(login);
      } catch {
        setError('暂时无法确认修改结果。若会话已结束，请用新密码重新登录核对。');
      } finally {
        pendingRequest.current = false;
        setPending(false);
      }
    });
  }

  return <AdminDialog
    open
    size="compact"
    title="修改密码"
    description="修改成功后，请使用新密码重新登录。"
    pending={pending}
    initialFocusRef={firstField}
    returnFocusId={returnFocusId}
    onOpenChange={onOpenChange}
    footer={<>
      <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>取消</Button>
      <Button type="submit" form={formId} disabled={pending}>{pending ? '正在修改…' : '修改密码'}</Button>
    </>}
  >
    <form id={formId} className="grid gap-3" onSubmit={submit}>
      <AdminFormField label="当前密码" htmlFor={`${formId}-current`}>
        <Input id={`${formId}-current`} ref={firstField} name="currentPassword" type="password" autoComplete="current-password" maxLength={4096} required readOnly={pending} />
      </AdminFormField>
      <AdminFormField label="新密码" htmlFor={`${formId}-new`}>
        <Input id={`${formId}-new`} name="newPassword" type="password" autoComplete="new-password" maxLength={4096} required readOnly={pending} />
      </AdminFormField>
      <AdminFormField label="确认新密码" htmlFor={`${formId}-confirm`}>
        <Input id={`${formId}-confirm`} name="confirmPassword" type="password" autoComplete="new-password" maxLength={4096} required readOnly={pending} />
      </AdminFormField>
      {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
    </form>
  </AdminDialog>;
}

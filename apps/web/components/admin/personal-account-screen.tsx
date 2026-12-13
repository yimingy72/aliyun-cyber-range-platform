"use client";

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useState } from 'react';
import { AccountPasswordDialog } from './account-password-dialog';
import { Button } from '@/components/ui/button';
import { useAdminSession } from './use-admin-session';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { platformRoleNames } from '@/lib/admin-modules';
import { useCloudWorkspace } from './cloud-workspace-provider';

export function PersonalAccountScreen() {
  const session = useAdminSession();
  const workspace = useCloudWorkspace();
  const profile = workspace?.profile?.id === session.profile?.id ? workspace?.profile : null;
  const roleNames = platformRoleNames(profile ?? session.profile);
  const classManaged = (profile ?? session.profile)?.accountLifecycle === 'class_managed';
  const classLoading = !profile && !workspace?.error;
  const currentClass = profile?.currentClass;
  const [passwordOpen, setPasswordOpen] = useState(false);
  return <div className="admin-screen"><section className="admin-workbench-surface max-w-2xl" aria-labelledby="personal-account-title">
    <AdminPageHeader titleId="personal-account-title" title="个人账号" action={
      <Button id="personal-account-password" onClick={() => setPasswordOpen(true)}>修改密码</Button>
    } />
    <dl className="my-4 grid grid-cols-[5rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm [overflow-wrap:anywhere] sm:grid-cols-[7rem_minmax(0,1fr)]">
      <dt className="text-muted-foreground">用户名</dt><dd className="min-w-0 break-words">{profile?.username ?? (classLoading ? <ContentActivity label="正在加载账号资料" /> : '暂未获取到用户名')}</dd>
      {roleNames ? <><dt className="text-muted-foreground">平台角色</dt><dd>{roleNames}</dd></> : null}
      {classManaged ? <>
        <dt className="text-muted-foreground">当前班级</dt><dd className="min-w-0 break-words">{classLoading ? <ContentActivity label="正在加载账号资料" /> : currentClass?.name ?? '暂未获取到当前班级'}</dd>
        <dt className="text-muted-foreground">到期时间</dt><dd className="font-mono">{classLoading ? <ContentActivity label="正在加载账号资料" /> : currentClass?.expiresAt
          ? new Date(currentClass.expiresAt).toLocaleString('zh-CN', { hour12: false }) : '暂未获取到到期时间'}</dd>
      </> : null}
    </dl>
    {!profile && workspace?.error ? <AdminNotice tone="error">
      {classManaged ? '当前班级及账号资料加载失败。' : '账号资料加载失败。'}<Button size="sm" variant="outline" onClick={workspace.retry}>重试</Button>
    </AdminNotice> : null}
    <AccountPasswordDialog key={session.profile?.id} open={passwordOpen} onOpenChange={setPasswordOpen} returnFocusId="personal-account-password" />
  </section></div>;
}

'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import dynamic from 'next/dynamic';
import { useCallback, useState } from 'react';
import { Button } from '@/components/ui/button';
import { fetchTeachingClass, hasTeachingPermission } from '@/lib/teaching-api';
import { workbenchReturnHref } from './shared/workbench-resource-context';
import { teachingReturnPath } from '@/lib/platform-management-navigation';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { TeachingConfigSheet } from './teaching-config-sheet';
import { localDateTime } from './teaching-display';
import { TeachingLearnersScreen } from './teaching-learners-screen';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useAdminData } from './use-admin-data';

const TeachingClassesScreen = dynamic(() => import('./teaching-classes-screen').then(module => module.TeachingClassesScreen));
const TeachingClassDetailDialog = dynamic(() => import('./teaching-class-detail-dialog').then(module => module.TeachingClassDetailDialog));

export function TeachingClassDetailScreen({
  classId,
  returnTo,
  initialTab = 'learners',
  returnLabel,
}: {
  classId: string;
  returnTo?: string;
  initialTab?: 'learners' | 'teachers';
  returnLabel?: string;
}) {
  const context = useTeachingWorkspaceScope();
  const destination = teachingReturnPath(returnTo, 'classes');
  const backPath = destination.split('?')[0];
  const label =
    returnLabel ??
    (workbenchReturnHref(destination)
      ? '返回工作台'
      : backPath === '/admin/teaching/teachers'
        ? '返回教师列表'
        : backPath === '/admin/teaching/learners'
          ? '返回学员列表'
          : '返回班级列表');
  return (
    <ClassDetailContent
      key={`${context.source}:${classId}`}
      context={context}
      classId={classId}
      returnTo={destination}
      returnLabel={label}
      initialTab={initialTab}
    />
  );
}

function ClassDetailContent({
  context,
  classId,
  returnTo,
  returnLabel,
  initialTab,
}: {
  context: ReturnType<typeof useTeachingWorkspaceScope>;
  classId: string;
  returnTo: string;
  returnLabel: string;
  initialTab: 'learners' | 'teachers';
}) {
  const router = useAdminRouter();
  const [notice, setNotice] = useState<string | null>(null);
  const workspaceId = context.workspace?.id;
  const loader = useCallback(
    (base: string, token: string, signal: AbortSignal) => fetchTeachingClass(base, token, classId, { workspaceId, signal }),
    [classId, workspaceId],
  );
  const canLoad = context.canLoad && Boolean(workspaceId);
  const { data, setData, error: loadError, reload } = useAdminData(loader, canLoad);
  const error = loadError ?? (data && data.id !== classId ? '班级详情返回异常，请重新加载。' : null);
  const close = () => router.push(returnTo);
  const teachers = initialTab === 'teachers';
  const state = !canLoad ? (
    <AdminNotice className="mt-4" tone="error">当前账号或教学范围不可用，请返回列表后重新选择。</AdminNotice>
  ) : error ? (
    <AdminNotice
      className="mt-4"
      tone="error"
      actions={<Button variant="outline" onClick={() => { setData(null); void reload(); }}>重试加载</Button>}
    >
      {teachingErrorMessage(error, context.isPlatformAdmin)}
    </AdminNotice>
  ) : (
    <ContentActivity label="正在加载班级详情" />
  );
  const verifiedClass = canLoad && !error && data?.id === classId ? data : null;
  if (teachers) {
    return (
      <>
        <AdminActionNotice message={notice} onDismiss={() => setNotice(null)} />
        <TeachingClassesScreen initialQuery={returnTo.split('?')[1] ?? ''} />
        {verifiedClass && context.session.token && workspaceId ? (
          <TeachingClassDetailDialog
            initiallyLoaded
            initialTab="teachers"
            classRow={verifiedClass}
            token={context.session.token}
            profile={context.profile}
            workspaceId={workspaceId}
            isPlatformAdmin={context.isPlatformAdmin}
            writable={context.writableWorkspace}
            onClose={close}
            onChanged={() => {}}
            onNotice={setNotice}
          />
        ) : (
          <TeachingConfigSheet title="老师管理" onClose={close}>{state}</TeachingConfigSheet>
        )}
      </>
    );
  }

  const canReadRoster =
    canLoad &&
    !error &&
    Boolean(verifiedClass || (context.profile && hasTeachingPermission(context.profile, 'teaching.class.read', workspaceId, classId)));
  const deadline = verifiedClass ? localDateTime(verifiedClass.expiresAt) : '';
  return (
    <div className="admin-screen admin-pagination-screen">
      <section className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title={verifiedClass ? `${verifiedClass.name} · 学员管理` : '班级详情'}
          description={verifiedClass ? (deadline ? `班级到期时间 ${deadline}` : '班级到期时间待确认') : undefined}
          action={<Button variant="outline" onClick={close}>{returnLabel}</Button>}
        />
        {!verifiedClass && state}
        {canReadRoster ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <TeachingLearnersScreen routeClassId={classId} embedded embeddedClass={verifiedClass} onChanged={() => void reload()} />
          </div>
        ) : null}
      </section>
    </div>
  );
}

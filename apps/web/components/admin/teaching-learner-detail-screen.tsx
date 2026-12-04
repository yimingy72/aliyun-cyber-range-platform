'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminRoutePlaceholder } from './shared/content-activity';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import { teachingReturnPath } from '@/lib/platform-management-navigation';
import type { TeachingLearnerOperation } from '@/lib/teaching-api';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminNotice, type AdminNoticeTone } from './shared/admin-notice';
import { Button } from '@/components/ui/button';
import { TeachingLearnerAccountDialog } from './teaching-learner-account-dialog';
import { TeachingLearnerDetailDialog } from './teaching-learner-detail-dialog';
import { teachingErrorMessage, useTeachingWorkspaceScope } from './teaching-workspace-scope';
import { useTeachingClassCatalog } from './use-teaching-class-catalog';

const TeachingPasswordResetDialog = dynamic(() => import('./teaching-password-reset-dialog').then(module => module.TeachingPasswordResetDialog));
const TeachingLearnerOperationsDialog = dynamic(() => import('./teaching-learner-operations-dialog').then(module => module.TeachingLearnerOperationsDialog));
const TeachingLearnerCreateDialog = dynamic(() => import('./teaching-learner-create-dialog').then(module => module.TeachingLearnerCreateDialog));

export function TeachingLearnerDetailScreen({ learnerId, returnTo }: { learnerId: string; returnTo?: string }) {
  const context = useTeachingWorkspaceScope();
  return <LearnerDetailContent key={`${context.source}:${learnerId}`} learnerId={learnerId} returnTo={teachingReturnPath(returnTo, 'learners')} context={context} />;
}

function LearnerDetailContent({ learnerId, returnTo, context }: { learnerId: string; returnTo: string; context: ReturnType<typeof useTeachingWorkspaceScope> }) {
  const router = useAdminRouter();
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<AdminNoticeTone>('success');
  const [operationsOpen, setOperationsOpen] = useState(false);
  const [resetBatchId, setResetBatchId] = useState<string | null>(null);
  const [operation, setOperation] = useState<TeachingLearnerOperation | null>(null);
  const [revoked, setRevoked] = useState(false);
  const { session, workspace, profile, scope, canLoad, writableWorkspace, isPlatformAdmin } = context;
  const classes = useTeachingClassCatalog(workspace?.id, scope, canLoad, false);
  if (!context.ready || !session.isReady) return <AdminRoutePlaceholder />;
  if (!canLoad || !session.token || !workspace) return <div className="admin-screen"><AdminNotice tone="info">当前账号无法访问学员资料，请联系管理员。</AdminNotice></div>;
  return <div className="admin-screen">
    <AdminActionNotice message={notice} tone={noticeTone} onDismiss={() => setNotice(null)} />
    {classes.error ? <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => void classes.reload()}>重新加载班级</Button>}>{teachingErrorMessage(classes.error, isPlatformAdmin)}</AdminNotice> : null}
    {revoked ? <AdminNotice tone="error" actions={<Button variant="outline" onClick={() => router.push(returnTo)}>返回列表</Button>}>账号管理范围已变化，请返回学员列表重新核验。</AdminNotice> : <TeachingLearnerDetailDialog presentation="page" learner={{ id: learnerId, username: '', displayName: null, studentNo: null, classes: [] }}
      classes={classes.data ?? []} token={session.token} profile={profile} workspaceId={workspace.id}
      writable={writableWorkspace && scope === 'current' && Boolean(classes.data)} isPlatformAdmin={isPlatformAdmin}
      onOpenOperations={() => setOperationsOpen(true)} onClose={() => router.push(returnTo)} onChanged={() => void classes.reload()} onNotice={(message, tone = 'success') => { setNotice(message); setNoticeTone(tone); }} />}
    {operationsOpen ? <TeachingLearnerOperationsDialog actorId={profile?.id} token={session.token} workspaceId={workspace.id} userId={learnerId} isPlatformAdmin={isPlatformAdmin} onClose={() => setOperationsOpen(false)} onSelect={selected => { setOperationsOpen(false); if (selected.passwordResetBatchId) setResetBatchId(selected.passwordResetBatchId); else setOperation(selected); }} /> : null}
    {resetBatchId ? <TeachingPasswordResetDialog key={resetBatchId} initialBatchId={resetBatchId} returnTo={returnTo} actorId={profile?.id} token={session.token} workspaceId={workspace.id} isPlatformAdmin={isPlatformAdmin} onClose={() => setResetBatchId(null)} onAccepted={() => void classes.reload()} onRevoked={() => { setResetBatchId(null); setOperationsOpen(false); setNotice(null); setRevoked(true); }} /> : null}
    {operation && operation.type && operation.type !== 'learner_create' ? <TeachingLearnerAccountDialog key={operation.id} actorId={profile?.id} initialOperation={operation} token={session.token} workspaceId={workspace.id} isPlatformAdmin={isPlatformAdmin} onClose={() => setOperation(null)} onChanged={result => { void classes.reload(); setNotice(result.message); setNoticeTone(result.state === 'completed' ? 'success' : result.state === 'failed' ? 'error' : 'warning'); }} onRevoked={() => { setOperation(null); setOperationsOpen(false); setNotice(null); setRevoked(true); }} /> : null}
    {operation && (!operation.type || operation.type === 'learner_create') ? <TeachingLearnerCreateDialog actorId={profile?.id} classes={classes.data ?? []} initialOperation={operation} token={session.token} workspaceId={workspace.id} isPlatformAdmin={isPlatformAdmin} onClose={() => setOperation(null)} onCreated={() => void classes.reload()} /> : null}
  </div>;
}

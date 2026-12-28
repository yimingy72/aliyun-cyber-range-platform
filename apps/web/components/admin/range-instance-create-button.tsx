'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { RangeActionHint } from './range-action-hint';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { AdminApiError, fetchRangeTemplates, launchRangeInstance } from '@/lib/admin-api';
import { clearRangeLaunchBatch, readRangeLaunchBatch, saveRangeLaunchBatch, submitRangeLaunchBatch, type RangeLaunchBatchRequest } from '@/lib/range-launch-batch';
import { cloudExpiryError } from '@/lib/cloud-execution-policy';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { isUnauthorizedAdminError } from '@/lib/admin-screen';
import { Button } from '@/components/ui/button';
import { parseLocalDate } from '@/components/ui/date-time-picker';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { useAdminSession } from './use-admin-session';
import { canUseRangePermission } from '@/lib/admin-modules';
import { useAdminRouteIsActive } from './admin-page-cache';

const RangeInstanceCreateDialog = dynamic(
  () => import('./shared/range-instance-create-dialog').then(module => module.RangeInstanceCreateDialog),
);

export function RangeInstanceCreateButton({ apiBaseUrl, onCreated }: { apiBaseUrl: string; onCreated?: () => void }) {
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const active = useAdminRouteIsActive('/admin/ranges');
  const router = useAdminRouter();
  const cache = useAdminScreenCache();
  const permissionContext = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadTemplates = canUseRangePermission(session.profile, 'range.template.read', permissionContext);
  const canCreate = canUseRangePermission(session.profile, 'range.orchestration.create', permissionContext) && (!workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning &&
    (workspace.capabilities.rangeProvisioning ?? (workspace.provider === 'alibaba_cloud' || workspace.provider === 'openstack'))));
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [options, setOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ templateId: '', name: '', expiresAt: '', quantity: '1' });
  const [acceptedCount, setAcceptedCount] = useState(0);
  const scope = JSON.stringify([apiBaseUrl, session.profile?.id, workspace?.id]);
  const accessScope = JSON.stringify([scope, session.profile?.role, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, workspace?.isReadOnly, session.profile?.rbacMode, session.profile?.modules, session.profile?.permissionGrants]);
  const current = useRef({ scope, accessScope, token: session.token, active });
  current.current = { scope, accessScope, token: session.token, active };
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const request = useRef<RangeLaunchBatchRequest | null>(null);
  const fingerprint = JSON.stringify([scope, draft.templateId, draft.name.trim(), draft.expiresAt.trim(), draft.quantity]);
  const canReplay = request.current?.fingerprint === fingerprint;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (!active || !canCreate) setOpen(false); }, [active, canCreate]);
  useEffect(() => { setOpen(false); setPending(false); request.current = null; }, [accessScope]);

  useEffect(() => {
    if (!open || !canCreate || !session.token) return;
    if (!canReadTemplates) { setOptions([]); setLoading(false); setTemplateError('当前没有读取拓扑的权限。'); return; }
    let live = true;
    setLoading(true); setTemplateError(null); setOptions([]);
    const accessCacheSuffix = session.profile?.rbacMode === 'enforce'
      ? `:access:${JSON.stringify(session.profile.permissionGrants)}`
      : '';
    Promise.all((canUseRangePermission(session.profile, 'range.template.private.read', permissionContext) ? ['mine', 'platform'] as const : ['platform'] as const).map((view) => {
      const load = () => fetchRangeTemplates(apiBaseUrl, session.token!, view);
      return cache ? cache.load(apiBaseUrl, session.token!, `templates:${view}${accessCacheSuffix}`, load, { force: attempt > 0 }) : load();
    })).then((lists) => {
      if (live) setOptions([...new Map(lists.flat().map((template) => [template.id, { value: template.id, label: template.name?.trim() || template.slug }])).values()]);
    }).catch((failure) => { if (live) setTemplateError(isUnauthorizedAdminError(failure) ? '登录已失效，请重新登录。' : '模板读取失败，请重试。'); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [apiBaseUrl, session.token, open, accessScope, attempt, canCreate, canReadTemplates]);

  async function create() {
    if (!canCreate || !session.token || inFlight.current || loading || !draft.templateId) return;
    const name = draft.name.trim();
    if (!name) { setError('请填写实例名。'); return; }
    if (!canReplay) {
      const quantity = Number(draft.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) { setError('创建数量必须是 1–99 的整数。'); return; }
      const date = parseLocalDate(draft.expiresAt);
      if (!date) { setError('请选择有效的到期时间。'); return; }
      const expiryError = cloudExpiryError(draft.expiresAt, workspace?.provider ?? 'alibaba_cloud');
      if (expiryError) { setError(expiryError); return; }
      request.current = { fingerprint, key: createClientUuid(), payload: { templateId: draft.templateId, name, expiresAt: date.toISOString() }, quantity, expiresAtInput: draft.expiresAt, accepted: [] };
    }
    const original = request.current!;
    inFlight.current = true; setPending(true); setError(null);
    try {
      saveRangeLaunchBatch(scope, original);
      const results = await submitRangeLaunchBatch(original,
        (payload, key) => launchRangeInstance(apiBaseUrl, session.token!, payload, key),
        () => mounted.current && current.current.accessScope === accessScope && current.current.active,
        (count) => { saveRangeLaunchBatch(scope, original); if (mounted.current && current.current.accessScope === accessScope) setAcceptedCount(count); });
      if (!mounted.current || current.current.accessScope !== accessScope) return;
      request.current = null;
      clearRangeLaunchBatch(scope, original.key);
      cache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      onCreated?.();
      setOpen(false);
      if (current.current.active) router.push(results.length === 1 ? `/admin/ranges/${results[0]!.id}` : '/admin/ranges');
    } catch (failure) {
      if (!mounted.current || current.current.accessScope !== accessScope) return;
      cache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      onCreated?.();
      if (isUnauthorizedAdminError(failure)) {
        if (current.current.token !== session.token) return;
        session.logout(); router.replace('/admin/login');
      } else setError(failure instanceof AdminApiError ? failure.message : '创建结果尚未确认，可重试当前提交查询原任务；请勿新建重复编排。');
    } finally {
      inFlight.current = false;
      if (mounted.current && current.current.accessScope === accessScope) setPending(false);
    }
  }

  if (!canUseRangePermission(session.profile, 'range.orchestration.create', permissionContext)) return null;
  const createReason = canCreate ? undefined : workspace?.isReadOnly ? '当前仅可查看编排实例。' : '当前未启用编排实例创建。';

  return <>
    <RangeActionHint reason={createReason}>
      <Button aria-description={createReason} disabled={!canCreate} type="button" onClick={() => { const original = readRangeLaunchBatch(scope); request.current = original; setDraft(original ? { templateId: original.payload.templateId, name: original.payload.name, expiresAt: original.expiresAtInput, quantity: String(original.quantity) } : { templateId: '', name: '', expiresAt: '', quantity: '1' }); setAcceptedCount(original?.accepted.length ?? 0); setError(original ? '创建结果尚未确认，请继续查询原请求；已受理的实例不会重复提交。' : null); setOpen(true); }}><Plus aria-hidden="true" />创建实例</Button>
    </RangeActionHint>
    {open && active ? <RangeInstanceCreateDialog open pending={pending} canCreate={canCreate} canReplay={canReplay} onOpenChange={setOpen} onConfirm={() => void create()} name={draft.name} expiresAt={draft.expiresAt} quantity={draft.quantity} acceptedCount={acceptedCount} onQuantityChange={(quantity) => setDraft((value) => ({ ...value, quantity }))} onNameChange={(name) => setDraft((value) => ({ ...value, name }))} onExpiryChange={(expiresAt) => setDraft((value) => ({ ...value, expiresAt }))} templateId={draft.templateId} templateOptions={options} loadingTemplates={loading} templateError={templateError} onRetryTemplates={() => setAttempt((value) => value + 1)} onTemplateChange={(templateId) => setDraft((value) => ({ ...value, templateId }))} error={error} tencentCloud={workspace?.provider === 'tencent_cloud'} /> : null}
  </>;
}

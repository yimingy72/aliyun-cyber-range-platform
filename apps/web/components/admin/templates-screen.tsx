'use client';

import { type MouseEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { TableRow } from '@/components/ui/table';
import { createClientUuid } from '@/lib/client-uuid';
import { canUseRangePermission } from '@/lib/admin-modules';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { workspaceStorageKey } from '@/lib/cloud-workspace-selection';
import { clearRangeLaunchBatch, readRangeLaunchBatch, saveRangeLaunchBatch, submitRangeLaunchBatch, type RangeLaunchBatchRequest } from '@/lib/range-launch-batch';
import {
  AdminApiError,
  cloneRangeTemplate,
  deleteRangeTemplate,
  fetchRangeTemplates,
  launchRangeInstance,
  shareRangeTemplate,
  unshareRangeTemplate,
  updateRangeTemplate,
} from '@/lib/admin-api';
import type { RangeTemplateView, Scenario } from '@/lib/admin-types';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { AdminPaginationControls, getPagination, useAdminPageSize } from './admin-pagination';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { RangeActionHint } from './range-action-hint';
import { AdminActionNotice } from './shared/admin-action-notice';
import { AdminDataTable, AdminDataTableCell, AdminDataTableRevalidationNotice, AdminDataTableState, AdminDataTableText } from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminNotice } from './shared/admin-notice';
import { AdminPageHeader } from './shared/admin-page-header';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { useAdminRouter } from './shared/admin-route-link';
import { AdminSelectField } from './shared/admin-select-field';
import { AdminRoutePlaceholder } from './shared/content-activity';
import { StatusBadge } from './shared/status-badge';
import { TableLoadingState } from './shared/table-loading-state';
import { WorkbenchResourceContext, workbenchReturnHref } from './shared/workbench-resource-context';
import { useAdminSession } from './use-admin-session';
import {
  EMPTY_LAUNCH_INSTANCE_DRAFT,
  EMPTY_TEMPLATE_DRAFT,
  TEMPLATE_COLUMNS,
  TemplatesScreenDialogs,
  buildRangeInstanceName,
  getScenarioDescription,
  getScenarioDisplayName,
  isPublishedScenario,
  matchesLaunchTarget,
  readHostCount,
  readNodeCount,
  readTemplateView,
  readZoneCount,
  removeScenario,
  templateCreator,
  upsertScenario,
  type LaunchInstanceDraft,
  type TemplateConfirmState,
  type TemplateDraft,
} from './templates-screen-dialogs';

type TemplatesScreenProps = { apiBaseUrl?: string };

export function TemplatesScreen(props: TemplatesScreenProps) {
  return <ReadAdminRouteQuery>{(query) => <TemplatesScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function TemplatesScreenRoute({ query, ...props }: TemplatesScreenProps & { query: AdminRouteQuery }) {
  const creatorScope = query.get('creator') === 'me' ? 'me' : '';
  const workspace = useCloudWorkspace()?.workspace;
  const session = useAdminSession();
  const templateId = query.get('templateId');
  const scope = JSON.stringify([workspace?.id, creatorScope, templateId, templateId ? query.get('view') : null, session.profile?.id, session.profile?.role, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, workspace?.isReadOnly, session.profile?.rbacMode, session.profile?.modules, session.profile?.permissionGrants]);
  return <TemplatesScreenList {...props} key={scope} searchParams={query} />;
}

const TemplatesScreenList = memo(function TemplatesScreenList({
  apiBaseUrl = 'http://localhost:3001',
  searchParams,
}: TemplatesScreenProps & { searchParams: AdminRouteQuery }) {
  const router = useAdminRouter();
  const requestedAction = searchParams.get('action');
  const creator = searchParams.get('creator') === 'me' ? ('me' as const) : undefined;
  const templateId = searchParams.get('templateId')?.slice(0, 192) || undefined;
  const session = useAdminSession();
  const creatorSuffix = (creator ? ':created' : '') + (templateId ? `:id:${templateId}` : '') + (session.profile?.rbacMode === 'enforce' ? `:access:${JSON.stringify(session.profile.permissionGrants)}` : '');
  const workspace = useCloudWorkspace()?.workspace;
  const permCtx = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadMine = canUseRangePermission(session.profile, 'range.template.private.read', permCtx);
  const canWrite = canUseRangePermission(session.profile, 'range.template.write', permCtx);
  const canPublish = canUseRangePermission(session.profile, 'range.template.publish', permCtx);
  const canDelete = canUseRangePermission(session.profile, 'range.template.delete', permCtx);
  const canProvision = !workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning);
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permCtx);
  const canCreateTemplate = canWrite && canReadMine && canReadImages && canProvision;
  const canCreateRange = canUseRangePermission(session.profile, 'range.orchestration.create', permCtx);
  const canLaunchRange = canCreateRange && canProvision && (!workspace || (workspace.capabilities.rangeProvisioning ?? workspace.provider === 'alibaba_cloud'));
  const isPageActive = useAdminRouteIsActive('/admin/scenarios');

  const [activeView, setActiveView] = useState<RangeTemplateView>(() => (canReadMine ? readTemplateView(searchParams.get('view')) : 'platform'));
  const screenCache = useAdminScreenCache();
  const cachedPlatform = screenCache?.read<Scenario[]>(apiBaseUrl, session.token, `templates:platform${creatorSuffix}`);
  const cachedMine = canReadMine ? screenCache?.read<Scenario[]>(apiBaseUrl, session.token, `templates:mine${creatorSuffix}`) : null;
  const cachedActive = activeView === 'platform' ? cachedPlatform : cachedMine;
  const [platformTemplates, setPlatformTemplates] = useState<Scenario[]>(() => cachedPlatform?.data ?? []);
  const [myTemplates, setMyTemplates] = useState<Scenario[]>(() => cachedMine?.data ?? []);
  const [loadedViews, setLoadedViews] = useState<Record<RangeTemplateView, boolean>>(() => ({ platform: Boolean(cachedPlatform), mine: Boolean(cachedMine) }));
  const [tableContentVersions, setTableContentVersions] = useState<Record<RangeTemplateView, number>>({ platform: 0, mine: 0 });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [revalidationErrorMessage, setRevalidationErrorMessage] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [actionErrorMessage, setActionErrorMessage] = useState<string | null>(null);
  const [actionSuccessMessage, setActionSuccessMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(() => !cachedActive);
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<TemplateConfirmState>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const launchScope = JSON.stringify([apiBaseUrl, session.profile?.id, workspace?.id]);
  const launchContextRef = useRef({ scope: launchScope, token: session.token, active: isPageActive });
  launchContextRef.current = { scope: launchScope, token: session.token, active: isPageActive };
  const launchMountedRef = useRef(true);
  useEffect(() => { launchMountedRef.current = true; return () => { launchMountedRef.current = false; }; }, []);
  const isCurrentLaunch = () => launchMountedRef.current && launchContextRef.current.scope === launchScope;
  const launchPendingRef = useRef(false);
  const launchRequestRef = useRef<RangeLaunchBatchRequest | null>(null);
  const [launchAcceptedCount, setLaunchAcceptedCount] = useState(0);
  const [launchConflict, setLaunchConflict] = useState<RangeLaunchBatchRequest | null>(null);
  const [pendingEditorTemplateId, setPendingEditorTemplateId] = useState<string | null>(null);
  const [searchName, setSearchName] = useState(searchParams.get('search') ?? '');
  const [creatorFilter, setCreatorFilter] = useState(searchParams.get('author') ?? '');
  const [createDraft, setCreateDraft] = useState<TemplateDraft>(EMPTY_TEMPLATE_DRAFT);
  const [editDraft, setEditDraft] = useState<TemplateDraft>(EMPTY_TEMPLATE_DRAFT);
  const [launchDraft, setLaunchDraft] = useState<LaunchInstanceDraft>(EMPTY_LAUNCH_INSTANCE_DRAFT);
  const launchFingerprint = JSON.stringify([launchScope, launchDraft.templateId, launchDraft.name.trim(), launchDraft.expiresAt.trim(), launchDraft.quantity, ...(launchDraft.usePublishedVersion ? ['platform'] : [])]);
  const canReplayLaunch = Boolean(launchRequestRef.current && matchesLaunchTarget(launchRequestRef.current, launchDraft) && launchRequestRef.current.fingerprint === launchFingerprint);
  const createNameRef = useRef<HTMLInputElement>(null);
  const launchNameRef = useRef<HTMLInputElement>(null);
  const [viewPages, setViewPages] = useState<Record<RangeTemplateView, number>>({ platform: Math.max(1, Number(searchParams.get('page')) || 1), mine: Math.max(1, Number(searchParams.get('page')) || 1) });
  const { pageSize, setPageSize } = useAdminPageSize();

  useLayoutEffect(() => { if (isPageActive) setPendingEditorTemplateId(null); }, [isPageActive]);

  useEffect(() => {
    if (requestedAction !== 'create' || !isPageActive || !session.isReady || !session.token) return;
    const url = new URL(window.location.href);
    if (url.pathname !== '/admin/scenarios' || url.searchParams.get('action') !== 'create') return;
    url.searchParams.delete('action');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    if (canReadMine && url.searchParams.get('view') === 'mine') setActiveView('mine');
    if (canCreateTemplate) setIsCreateDialogOpen(true);
  }, [requestedAction, isPageActive, session.isReady, session.token, canReadMine, canCreateTemplate]);

  useEffect(() => {
    if (!isPageActive || !session.isReady) return;
    if (!session.token) {
      setPlatformTemplates([]); setMyTemplates([]); setLoadedViews({ platform: false, mine: false });
      setTableContentVersions({ platform: 0, mine: 0 }); setErrorMessage(null); setRevalidationErrorMessage(null);
      setActionErrorMessage(null); setActionSuccessMessage(null); setIsLoading(false);
    }
  }, [apiBaseUrl, isPageActive, session.isReady, session.token]);

  useEffect(() => {
    if (!isPageActive || !session.isReady || !session.token) return;
    const cached = screenCache?.read<Scenario[]>(apiBaseUrl, session.token, `templates:${activeView}${creatorSuffix}`);
    if (loadedViews[activeView] && (!screenCache || (cached?.isFresh && loadAttempt === 0))) { setIsLoading(false); return; }
    let active = true;
    const token = session.token;
    const hasSnapshot = loadedViews[activeView];
    if (hasSnapshot) setRevalidationErrorMessage(null); else setErrorMessage(null);
    setActionErrorMessage(null); setActionSuccessMessage(null); setIsLoading(true);
    const load = () => (creator || templateId ? fetchRangeTemplates(apiBaseUrl, token, activeView, { creator, templateId }) : fetchRangeTemplates(apiBaseUrl, token, activeView));
    const req = screenCache ? screenCache.load(apiBaseUrl, token, `templates:${activeView}${creatorSuffix}`, load, { force: loadAttempt > 0 }) : load();
    req.then((next) => {
      if (!active) return;
      if (activeView === 'platform') setPlatformTemplates(next); else setMyTemplates(next);
      setLoadedViews((c) => ({ ...c, [activeView]: true }));
      setTableContentVersions((c) => ({ ...c, [activeView]: c[activeView] + 1 }));
      if (loadAttempt > 0) setLoadAttempt(0);
    }).catch(() => {
      if (!active) return;
      const msg = '编排中心加载失败，请刷新页面后重试。';
      if (hasSnapshot) setRevalidationErrorMessage(msg); else setErrorMessage(msg);
    }).finally(() => { if (active) setIsLoading(false); });
    return () => { active = false; };
  }, [activeView, apiBaseUrl, isPageActive, loadAttempt, loadedViews.mine, loadedViews.platform, screenCache, session.isReady, session.token, creator, creatorSuffix, templateId]);

  const scenarios = activeView === 'platform' ? platformTemplates : myTemplates;
  const templateSourceView = (t: Scenario): RangeTemplateView => (!creator ? activeView : t.ownerUserId === session.profile?.id ? 'mine' : 'platform');
  const canModerateTemplate = (t: Scenario) => session.isAdmin && !workspace?.isReadOnly && isPublishedScenario(t);
  const canMaintainOwnedTemplate = (t: Scenario) => !workspace?.isReadOnly && Boolean(t.canManage === true || (session.profile?.id && t.ownerUserId === session.profile.id));
  const canManageTemplate = (t: Scenario) => canWrite && !workspace?.isReadOnly && (t.canManage ?? Boolean(session.profile?.id && t.ownerUserId === session.profile.id));

  const openLaunchDialog = (template: Scenario) => {
    if (!canLaunchRange) return;
    const target = { templateId: template.id, usePublishedVersion: templateSourceView(template) === 'platform', templateName: getScenarioDisplayName(template) };
    const original = readRangeLaunchBatch(launchScope);
    if (original && !matchesLaunchTarget(original, target)) { setLaunchDraft(EMPTY_LAUNCH_INSTANCE_DRAFT); setActionErrorMessage(null); setLaunchConflict(original); return; }
    setLaunchConflict(null); launchRequestRef.current = original; setLaunchAcceptedCount(original?.accepted.length ?? 0);
    setActionErrorMessage(original ? '创建结果尚未确认，请继续查询原请求；已受理的实例不会重复提交。' : null);
    setLaunchDraft({ ...target, name: original?.payload.name ?? buildRangeInstanceName(template), expiresAt: original?.expiresAtInput ?? '', quantity: String(original?.quantity ?? 1) });
  };

  useEffect(() => {
    if (requestedAction !== 'launch' || !templateId || !isPageActive || !session.token || isLoading || !loadedViews[activeView]) return;
    const url = new URL(window.location.href);
    if (url.pathname !== '/admin/scenarios' || url.searchParams.get('action') !== 'launch' || url.searchParams.get('templateId') !== templateId) return;
    url.searchParams.delete('action');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    const target = scenarios.find((t) => t.id === templateId);
    if (target && canLaunchRange && (activeView === 'mine' || isPublishedScenario(target))) openLaunchDialog(target);
  }, [activeView, canLaunchRange, isLoading, isPageActive, loadedViews, requestedAction, scenarios, session.token, templateId]);

  const creatorOptions = useMemo(() => [...new Set(scenarios.map(templateCreator))].sort((a, b) => a.localeCompare(b, 'zh-CN')).map((v) => ({ value: v, label: v })), [scenarios]);
  const filteredTemplates = useMemo(() => {
    const q = searchName.trim().toLowerCase();
    return scenarios.filter((s) => (!creatorFilter || templateCreator(s) === creatorFilter) && (!q || getScenarioDisplayName(s).toLowerCase().includes(q)));
  }, [creatorFilter, searchName, scenarios]);

  const prevFilters = useRef([activeView, creatorFilter, searchName]);
  useEffect(() => {
    if (JSON.stringify(prevFilters.current) === JSON.stringify([activeView, creatorFilter, searchName])) return;
    prevFilters.current = [activeView, creatorFilter, searchName];
    setViewPages((c) => ({ ...c, [activeView]: 1 }));
  }, [activeView, creatorFilter, searchName]);

  const activePagination = getPagination(filteredTemplates.length, viewPages[activeView], pageSize);
  const pagedTemplates = filteredTemplates.slice(activePagination.startIndex, activePagination.endIndex);
  useEffect(() => { if (loadedViews[activeView] && viewPages[activeView] !== activePagination.page) setViewPages((c) => ({ ...c, [activeView]: activePagination.page })); }, [activePagination.page, activeView, viewPages, loadedViews]);

  const editingTemplate = useMemo(
    () => (editingTemplateId ? scenarios.find((s) => s.id === editingTemplateId) ?? myTemplates.find((s) => s.id === editingTemplateId) ?? platformTemplates.find((s) => s.id === editingTemplateId) ?? null : null),
    [editingTemplateId, scenarios, myTemplates, platformTemplates],
  );

  const syncOwnedTemplate = (saved: Scenario, opts: { addToMyTemplates?: boolean } = {}) => {
    screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
    setMyTemplates((prev) => {
      if (creator && saved.ownerUserId !== session.profile?.id && !isPublishedScenario(saved)) return removeScenario(prev, saved.id);
      return prev.some((s) => s.id === saved.id) || opts.addToMyTemplates ? upsertScenario(prev, saved) : prev;
    });
    setPlatformTemplates((prev) => (saved.visibility === 'platform' ? upsertScenario(prev, saved) : removeScenario(prev, saved.id)));
  };

  async function runTemplateAction(fn: () => Promise<void>, fallback: string, withSubmitting = false) {
    setActionErrorMessage(null); setActionSuccessMessage(null);
    if (withSubmitting) setIsSubmitting(true);
    try { await fn(); }
    catch (error: unknown) { setActionErrorMessage(error instanceof Error && error.message ? error.message : fallback); }
    finally { if (withSubmitting) setIsSubmitting(false); }
  }

  async function handleCreateTemplate() {
    if (!canCreateTemplate) return;
    const payload = { draftId: createClientUuid(), name: createDraft.name.trim(), description: createDraft.description.trim() };
    if (!payload.name) { setActionErrorMessage('请至少填写拓扑名称。'); return; }
    window.sessionStorage.setItem(workspaceStorageKey('template-editor:new-template'), JSON.stringify(payload));
    setIsCreateDialogOpen(false); setActionErrorMessage(null); setCreateDraft(EMPTY_TEMPLATE_DRAFT);
    router.push('/admin/scenarios/new');
  }

  const handleUpdateTemplate = (id: string) => {
    if (!editingTemplate || !canManageTemplate(editingTemplate) || !session.token) return;
    void runTemplateAction(async () => {
      const saved = await updateRangeTemplate(apiBaseUrl, session.token!, id, { name: editDraft.name.trim(), description: editDraft.description.trim(), expectedRevision: editingTemplate.revision ?? 0 });
      syncOwnedTemplate(saved); setEditingTemplateId(null); setEditDraft(EMPTY_TEMPLATE_DRAFT); setActionSuccessMessage('拓扑信息已保存。');
    }, '编排中心保存失败，请检查输入后重试。', true);
  };

  const handleToggleShare = (template: Scenario, share: boolean) => {
    if (!canPublish || !(canMaintainOwnedTemplate(template) || canModerateTemplate(template)) || !session.token) return;
    void runTemplateAction(async () => {
      const saved = await (share ? shareRangeTemplate : unshareRangeTemplate)(apiBaseUrl, session.token!, template.id, { expectedRevision: template.revision });
      syncOwnedTemplate(saved); setActionSuccessMessage(share ? '已发布到平台。' : '已回退为私有。');
    }, share ? '发布到平台失败，请稍后重试。' : '回退为私有失败，请稍后重试。');
  };

  const handleDeleteTemplate = (id: string) => {
    const target = scenarios.find((i) => i.id === id);
    if (!canDelete || !target || !(canMaintainOwnedTemplate(target) || canModerateTemplate(target)) || !session.token) return;
    void runTemplateAction(async () => {
      try {
        await deleteRangeTemplate(apiBaseUrl, session.token!, id);
        screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
        setMyTemplates((p) => removeScenario(p, id)); setPlatformTemplates((p) => removeScenario(p, id));
        setConfirmState(null); setActionSuccessMessage('拓扑已删除。');
      } catch (err) {
        if (err instanceof AdminApiError && err.status === 409) throw new Error('当前拓扑仍有关联的未销毁实例，请先销毁这些实例后再删除拓扑。已销毁实例历史会继续保留。');
        throw err;
      }
    }, '编排中心删除失败，请稍后重试。', true);
  };

  const handleCloneTemplate = (scenario: Scenario) => {
    if (!canWrite || !canProvision || !session.token) return;
    void runTemplateAction(async () => {
      const saved = await cloneRangeTemplate(apiBaseUrl, session.token!, scenario.id, ...(templateSourceView(scenario) === 'platform' ? (['platform'] as const) : []));
      syncOwnedTemplate(saved, { addToMyTemplates: true }); setActionSuccessMessage('拓扑副本已创建。');
    }, '编排复制失败，请稍后重试。', true);
  };

  const handleOpenTemplateEditor = (template: Scenario) => {
    if (pendingEditorTemplateId) return;
    setPendingEditorTemplateId(template.id);
    const listQuery = new URLSearchParams(searchParams.toString());
    listQuery.set('view', activeView);
    if (searchName) listQuery.set('search', searchName); else listQuery.delete('search');
    if (creatorFilter) listQuery.set('author', creatorFilter); else listQuery.delete('author');
    listQuery.set('page', String(activePagination.page));
    const detailQuery = new URLSearchParams({ listReturnTo: `/admin/scenarios?${listQuery}` });
    const returnTo = workbenchReturnHref(searchParams.get('returnTo'));
    if (returnTo) detailQuery.set('returnTo', returnTo);
    router.push(`/admin/scenarios/${template.id}?${detailQuery}`);
  };

  async function handleLaunchInstance() {
    if (!canLaunchRange || !launchDraft.templateId || launchPendingRef.current || !session.token) return;
    const name = launchDraft.name.trim(), expiresAt = launchDraft.expiresAt.trim();
    if (!name) { setActionErrorMessage('请填写实例名。'); return; }
    if (!expiresAt) { setActionErrorMessage('请选择到期时间。'); return; }
    const original = readRangeLaunchBatch(launchScope) ?? launchRequestRef.current;
    if (original && !matchesLaunchTarget(original, launchDraft)) { setLaunchDraft(EMPTY_LAUNCH_INSTANCE_DRAFT); setActionErrorMessage(null); setLaunchConflict(original); return; }
    let request = original;
    if (original?.fingerprint !== launchFingerprint) {
      const quantity = Number(launchDraft.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) { setActionErrorMessage('创建数量必须是 1–99 的整数。'); return; }
      if (!Number.isFinite(Date.parse(expiresAt))) { setActionErrorMessage('请选择有效的到期时间。'); return; }
      if (original) { setActionErrorMessage('当前拓扑有创建请求待核验，请关闭并重新打开此拓扑的创建窗口，继续查询原请求。'); return; }
      request = {
        fingerprint: launchFingerprint, key: createClientUuid(),
        payload: { templateId: launchDraft.templateId, name, expiresAt: new Date(expiresAt).toISOString(), ...(launchDraft.usePublishedVersion ? { usePublishedVersion: true } : {}) },
        templateName: launchDraft.templateName, quantity, expiresAtInput: launchDraft.expiresAt, accepted: [],
      };
    }
    if (!request) return;
    launchRequestRef.current = request; launchPendingRef.current = true;
    setActionErrorMessage(null); setActionSuccessMessage(null); setIsSubmitting(true);
    try {
      saveRangeLaunchBatch(launchScope, request);
      const instances = await submitRangeLaunchBatch(
        request,
        (payload, key) => launchRangeInstance(apiBaseUrl, session.token!, payload, key),
        () => isCurrentLaunch() && launchContextRef.current.active,
        (count) => { saveRangeLaunchBatch(launchScope, request!); if (isCurrentLaunch()) setLaunchAcceptedCount(count); },
      );
      if (!isCurrentLaunch()) return;
      launchRequestRef.current = null; clearRangeLaunchBatch(launchScope, request.key);
      screenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      setLaunchDraft(EMPTY_LAUNCH_INSTANCE_DRAFT);
      router.push(instances.length === 1 ? `/admin/ranges/${instances[0]!.id}` : '/admin/ranges');
    } catch (error: unknown) {
      if (isCurrentLaunch()) setActionErrorMessage(error instanceof AdminApiError ? error.message : '创建结果尚未确认，可重试当前提交查询原任务；请勿新建重复编排。');
    } finally { launchPendingRef.current = false; if (isCurrentLaunch()) setIsSubmitting(false); }
  }

  if (!session.isReady) return null;
  if (!session.token) return <AdminRoutePlaceholder />;

  const isActiveViewLoading = !loadedViews[activeView] && !errorMessage;
  const createReason = canCreateTemplate ? undefined : workspace?.isReadOnly ? '当前仅可查看拓扑。' : '当前未启用拓扑创建。';
  const retryActiveView = () => { setErrorMessage(null); setRevalidationErrorMessage(null); setLoadAttempt((c) => c + 1); };
  const originalLaunchHref = (orig: RangeLaunchBatchRequest) => {
    const q = new URLSearchParams({ view: orig.payload.usePublishedVersion ? 'platform' : 'mine', templateId: orig.payload.templateId, action: 'launch' });
    const returnTo = workbenchReturnHref(searchParams.get('returnTo'));
    if (returnTo) q.set('returnTo', returnTo);
    return `/admin/scenarios?${q}`;
  };

  return (
    <div className="admin-screen template-workbench-screen admin-pagination-screen" onClickCapture={(e: MouseEvent<HTMLDivElement>) => { if (actionSuccessMessage && e.target instanceof Element && e.target.closest('button')) setActionSuccessMessage(null); }}>
      {actionErrorMessage && !launchDraft.templateId && !isCreateDialogOpen && !editingTemplate ? <AdminNotice tone="error" className="mb-3">{actionErrorMessage}</AdminNotice> : null}
      {isPageActive ? <AdminActionNotice message={actionSuccessMessage} onDismiss={() => setActionSuccessMessage(null)} /> : null}

      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader
          title="编排中心"
          action={canWrite ? (
            <RangeActionHint reason={createReason}>
              <Button id="range-create-template" aria-description={createReason} disabled={!canCreateTemplate} onClick={() => { setActionErrorMessage(null); setIsCreateDialogOpen(true); }} type="button"><Plus aria-hidden="true" />新建拓扑</Button>
            </RangeActionHint>
          ) : undefined}
          overview={{ metrics: [
            { label: '已发布', tone: 'green', value: loadedViews[activeView] ? scenarios.filter((i) => i.status === 'published').length : null },
            { label: '当前视图', tone: 'blue', value: loadedViews[activeView] ? scenarios.length : null },
            { label: '未发布', tone: 'red', value: loadedViews[activeView] ? scenarios.filter((i) => i.status === 'private').length : null },
          ] }}
        />
        <WorkbenchResourceContext />
        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col">
          <AdminListToolbar
            listTitle="拓扑清单"
            activeView={activeView}
            onSearchChange={setSearchName}
            onViewChange={(v) => {
              if (v !== 'mine' && v !== 'platform') return;
              if (v === 'mine' && !canReadMine) return;
              setCreatorFilter(''); setErrorMessage(null); setRevalidationErrorMessage(null); setActiveView(v);
              const next = new URLSearchParams(searchParams.toString()); next.set('view', v);
              window.history.replaceState(null, '', `${window.location.pathname}?${next.toString()}`);
            }}
            searchLabel="筛选拓扑名称"
            searchPlaceholder="筛选拓扑名称"
            searchValue={searchName}
            searchControls={creator ? undefined : <AdminSelectField ariaLabel="按创建人筛选" className="w-full sm:w-40" emptyOptionLabel="全部创建人" onValueChange={setCreatorFilter} options={creatorOptions} value={creatorFilter} />}
            views={creator ? [{ label: '我创建的拓扑', value: activeView }] : [{ label: '平台拓扑', value: 'platform' }, ...(canReadMine ? [{ label: '我的拓扑', value: 'mine' }] : [])]}
            compactViewAction
          >
            <AdminPaginatedList className="mt-4" footer={filteredTemplates.length ? <AdminPaginationControls label="拓扑列表分页" pageSize={pageSize} pagination={activePagination} onPageSelect={(p) => setViewPages((c) => ({ ...c, [activeView]: p }))} onPageSizeChange={(n) => { setPageSize(n); setViewPages({ platform: 1, mine: 1 }); }} /> : null}>
              <AdminDataTable rangeDirectory columns={TEMPLATE_COLUMNS} contentVersion={tableContentVersions[activeView]} isRefreshing={isLoading || isActiveViewLoading} label="拓扑列表">
                {(columns, visibleColumns) => {
                  const [templateCol, topologyCol, descCol, creatorCol, statusCol, actionsCol] = columns;
                  const inlineStatus = !visibleColumns.includes(statusCol!);
                  if (errorMessage) return <AdminDataTableState columns={columns} description={errorMessage} onRetry={retryActiveView} title="无法加载拓扑列表" variant="error" />;
                  if (isActiveViewLoading) return <TableLoadingState columnCount={columns.length} label="正在加载拓扑列表" rowCount={5} />;
                  const revalRow = revalidationErrorMessage ? <AdminDataTableRevalidationNotice columns={columns} description={revalidationErrorMessage} key="revalidation-error" onRetry={retryActiveView} /> : null;
                  if (!pagedTemplates.length) {
                    return <>{revalRow}<AdminDataTableState columns={columns} description={searchName.trim() || creatorFilter ? '请调整拓扑名称或创建人。' : activeView === 'mine' ? '你可以新建一个拓扑并开始编排。' : '平台暂时没有可用的已发布拓扑。'} title={searchName.trim() || creatorFilter ? '当前筛选条件下没有拓扑' : activeView === 'mine' ? '暂无我的拓扑' : '暂无平台拓扑'} variant="empty" /></>;
                  }
                  const rows = pagedTemplates.map((template) => {
                    const isPublished = isPublishedScenario(template);
                    const isShared = template.visibility === 'platform';
                    const mine = templateSourceView(template) === 'mine';
                    const canManageCur = mine && canManageTemplate(template);
                    const canMod = !mine && canModerateTemplate(template);
                    const canConsume = canMaintainOwnedTemplate(template) || isPublished;
                    const canPubCur = canPublish && (canMaintainOwnedTemplate(template) || canMod);
                    const canDelCur = canDelete && (canMaintainOwnedTemplate(template) || canMod);
                    const name = getScenarioDisplayName(template);
                    const status = <StatusBadge status={isPublished ? 'published' : 'private'} />;
                    return (
                      <TableRow key={template.id} data-state={templateId === template.id ? 'selected' : undefined}>
                        <AdminDataTableCell className="font-medium" column={templateCol!}>
                          <div className="grid min-w-0 gap-1">
                            <AdminDataTableText asChild><button id={`template-name-${template.id}`} data-detail-opener="" className="text-left admin-list-link" type="button" onClick={() => handleOpenTemplateEditor(template)}>{name}</button></AdminDataTableText>
                            {inlineStatus && <span>{status}</span>}
                          </div>
                        </AdminDataTableCell>
                        <AdminDataTableCell column={topologyCol!}>
                          <span className="flex flex-wrap gap-x-1.5 text-xs tabular-nums text-muted-foreground"><span>区域 {readZoneCount(template)}</span><span>主机 {readHostCount(template)}</span><span>节点 {readNodeCount(template)}</span></span>
                        </AdminDataTableCell>
                        <AdminDataTableCell className="text-muted-foreground" column={descCol!}>{getScenarioDescription(template)}</AdminDataTableCell>
                        <AdminDataTableCell column={creatorCol!}>{templateCreator(template)}</AdminDataTableCell>
                        <AdminDataTableCell column={statusCol!}>{!inlineStatus && status}</AdminDataTableCell>
                        <AdminDataTableCell column={actionsCol!}>
                          <div className="flex items-center gap-1.5">
                            {mine || !canLaunchRange ? (
                              <Button disabled={isSubmitting || pendingEditorTemplateId !== null} id={`template-open-${template.id}`} data-detail-opener="" size="sm" type="button" onClick={() => handleOpenTemplateEditor(template)}>
                                {pendingEditorTemplateId === template.id ? '进入中…' : canManageCur && canReadImages ? '进入编排' : '查看拓扑'}
                              </Button>
                            ) : (
                              <Button disabled={isSubmitting || !canLaunchRange || !isPublished} size="sm" type="button" variant="outline" onClick={() => { if (!template.id) { setActionErrorMessage('当前拓扑缺少有效标识，无法创建实例。'); return; } openLaunchDialog(template); }}>创建实例</Button>
                            )}
                            {canConsume && (canWrite || canPubCur || canDelCur || (mine && canLaunchRange)) ? (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild><Button id={`range-edit-template-menu-${template.id}`} aria-label="更多操作" disabled={isSubmitting} size="icon-sm" type="button" variant="ghost"><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  {canWrite ? <DropdownMenuItem disabled={workspace?.isReadOnly} onSelect={() => handleCloneTemplate(template)}>复制拓扑</DropdownMenuItem> : null}
                                  {canManageCur ? <DropdownMenuItem onSelect={() => { setActionErrorMessage(null); setEditingTemplateId(template.id); setEditDraft({ name: template.name?.trim() || template.slug, description: getScenarioDescription(template) === '暂无描述' ? '' : getScenarioDescription(template) }); }}>编辑信息</DropdownMenuItem> : null}
                                  {canPubCur ? <DropdownMenuItem onSelect={() => handleToggleShare(template, !isShared)}>{isShared ? '回退为私有' : '发布到平台'}</DropdownMenuItem> : null}
                                  {mine && canLaunchRange && <DropdownMenuItem onSelect={() => { if (!template.id) { setActionErrorMessage('当前拓扑缺少有效标识，无法创建实例。'); return; } openLaunchDialog(template); }}>创建实例</DropdownMenuItem>}
                                  {canDelCur ? <DropdownMenuItem variant="destructive" onSelect={() => setConfirmState({ type: 'delete', template })}>删除拓扑</DropdownMenuItem> : null}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ) : null}
                          </div>
                        </AdminDataTableCell>
                      </TableRow>
                    );
                  });
                  return revalRow ? [revalRow, ...rows] : rows;
                }}
              </AdminDataTable>
            </AdminPaginatedList>
          </AdminListToolbar>
        </div>
      </section>

      <TemplatesScreenDialogs
        isPageActive={isPageActive} isSubmitting={isSubmitting} actionErrorMessage={actionErrorMessage}
        isCreateDialogOpen={isCreateDialogOpen} createNameRef={createNameRef} createDraft={createDraft} onCreateDraftChange={setCreateDraft}
        onCloseCreate={() => { setIsCreateDialogOpen(false); setActionErrorMessage(null); setCreateDraft(EMPTY_TEMPLATE_DRAFT); }} onConfirmCreate={() => void handleCreateTemplate()}
        editingTemplate={editingTemplate} editingTemplateId={editingTemplateId} editDraft={editDraft} onEditDraftChange={setEditDraft}
        onCloseEdit={() => { setEditingTemplateId(null); setActionErrorMessage(null); setEditDraft(EMPTY_TEMPLATE_DRAFT); }} onSaveEdit={handleUpdateTemplate}
        launchConflict={launchConflict} originalLaunchHref={originalLaunchHref} onCloseLaunchConflict={() => setLaunchConflict(null)}
        launchDraft={launchDraft} launchNameRef={launchNameRef} canLaunchRange={canLaunchRange} canReplayLaunch={canReplayLaunch} launchAcceptedCount={launchAcceptedCount}
        onLaunchDraftChange={setLaunchDraft} onCloseLaunch={() => setLaunchDraft(EMPTY_LAUNCH_INSTANCE_DRAFT)} onConfirmLaunch={() => void handleLaunchInstance()}
        confirmState={confirmState} onCloseConfirm={() => setConfirmState(null)} onConfirmDelete={handleDeleteTemplate}
      />
    </div>
  );
});

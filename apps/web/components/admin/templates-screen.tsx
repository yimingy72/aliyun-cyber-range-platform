'use client';

import { AdminRoutePlaceholder } from './shared/content-activity';
import { AdminNotice } from './shared/admin-notice';
import { AdminActionNotice } from './shared/admin-action-notice';
import { Fragment, type MouseEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AdminRouteLink, useAdminRouter } from './shared/admin-route-link';
import { ChevronDown, MoreHorizontal, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { RangeInstanceCreateDialog } from './shared/range-instance-create-dialog';
import { AdminDialog } from './shared/admin-dialog';
import { Label } from '@/components/ui/label';
import { TableCell, TableRow } from '@/components/ui/table';

import {
  AdminApiError,
  cloneRangeTemplate,
  deleteRangeTemplate,
  fetchRangeTemplates,
  launchRangeInstance,
  shareRangeTemplate,
  unshareRangeTemplate,
  updateRangeTemplate,
} from '../../lib/admin-api';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import { workspaceStorageKey } from '../../lib/cloud-workspace-selection';
import { cloudExpiryError } from '@/lib/cloud-execution-policy';
import { clearRangeLaunchBatch, readRangeLaunchBatch, saveRangeLaunchBatch, submitRangeLaunchBatch, type RangeLaunchBatchRequest } from '@/lib/range-launch-batch';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { isUnauthorizedAdminError } from '../../lib/admin-screen';
import type {
  RangeTemplateView,
  Scenario,
  ScenarioUpdateInput,
} from '../../lib/admin-types';
import {
  AdminPaginationControls,

  getPagination,
  useAdminPageSize,
} from './admin-pagination';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { AdminPageHeader } from './shared/admin-page-header';
import {
  AdminDataTable,
  AdminDataTableCell,
  AdminDataTableRevalidationNotice,
  AdminDataTableState,
  AdminDataTableText,
  ADMIN_TABLE_WIDTHS,
  type AdminDataColumn,
} from './shared/admin-data-table';
import { AdminListToolbar } from './shared/admin-list-toolbar';
import { AdminSelectField } from './shared/admin-select-field';
import { TemplateMetadataDialog } from './resource-metadata-dialogs';
import { RangeActionHint } from './range-action-hint';
import { AdminPaginatedList } from './shared/admin-paginated-list';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { WorkbenchResourceContext, workbenchReturnHref } from './shared/workbench-resource-context';
import { StatusBadge } from './shared/status-badge';
import { TableLoadingState } from './shared/table-loading-state';
import { useAdminSession } from './use-admin-session';
import { canUseRangePermission } from '@/lib/admin-modules';

type TemplatesScreenProps = {
  apiBaseUrl?: string;
};

type TemplateDraft = {
  name: string;
  description: string;
};

type CreateTemplateDraft = {
  name: string;
  description: string;
};

type LaunchInstanceDraft = {
  usePublishedVersion?: boolean;
  templateId: string;
  templateName: string;
  name: string;
  expiresAt: string;
  quantity: string;
};

type TemplateConfirmState =
  | {
      type: 'delete';
      template: Scenario;
    }
  | null;

const EMPTY_TEMPLATE_DRAFT: TemplateDraft = {
  name: '',
  description: '',
};

const EMPTY_CREATE_TEMPLATE_DRAFT: CreateTemplateDraft = {
  name: '',
  description: '',
};

const EMPTY_LAUNCH_INSTANCE_DRAFT: LaunchInstanceDraft = {
  templateId: '',
  templateName: '',
  name: '',
  expiresAt: '',
  quantity: '1',
};

function matchesLaunchTarget(request: RangeLaunchBatchRequest, target: Pick<LaunchInstanceDraft, 'templateId' | 'usePublishedVersion'>) {
  return request.payload.templateId === target.templateId
    && Boolean(request.payload.usePublishedVersion) === Boolean(target.usePublishedVersion);
}

const TEMPLATE_COLUMNS: readonly AdminDataColumn[] = [
  { id: 'template', label: '拓扑名称', priority: 'primary', width: 'auto', minWidth: '8rem' },
  { id: 'status', label: '状态', priority: 'secondary', width: ADMIN_TABLE_WIDTHS.status },
  { id: 'topology', label: '拓扑概览', priority: 'secondary', width: '14rem' },
  { id: 'creator', label: '创建人', priority: 'tertiary', width: 'clamp(10rem, 14vw, 16rem)' },
  { id: 'description', label: '拓扑描述', priority: 'detail', width: 'clamp(20rem, 30vw, 36rem)' },
  { id: 'actions', label: '操作', priority: 'primary', minWidth: 'calc(10.25rem * var(--range-column-scale, 1))' },
];

function readTemplateView(value: string | null): RangeTemplateView {
  return value === 'mine' ? 'mine' : 'platform';
}

function createNewTemplateDraftId() {
  if (typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }

  return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readNodeCount(scenario: Scenario) {
  if (typeof scenario.nodeCount === 'number') {
    return scenario.nodeCount;
  }

  const graph = scenario.topologyGraph;

  if (!graph || typeof graph !== 'object') {
    return 0;
  }

  const nodes = 'nodes' in graph ? graph.nodes : null;
  return Array.isArray(nodes) ? nodes.length : 0;
}

function readZoneCount(scenario: Scenario) {
  if (typeof scenario.zoneCount === 'number') {
    return scenario.zoneCount;
  }

  const zones = scenario.topologySpec?.networkZones;
  return Array.isArray(zones) ? zones.length : 0;
}

function readHostCount(scenario: Scenario) {
  if (typeof scenario.hostCount === 'number') {
    return scenario.hostCount;
  }

  const hosts = scenario.topologySpec?.hosts;
  return Array.isArray(hosts) ? hosts.length : 0;
}

function getScenarioDisplayName(scenario: Scenario) {
  return scenario.name?.trim() || scenario.slug;
}

function getScenarioDescription(scenario: Scenario) {
  return (scenario as Scenario & { description?: string | null }).description?.trim() || '暂无描述';
}

function buildRangeInstanceName(template: Scenario) {
  return `${getScenarioDisplayName(template)} 实例`;
}

function isPublishedScenario(scenario: Scenario) {
  return scenario.status === 'published';
}

function upsertScenario(items: Scenario[], nextScenario: Scenario) {
  return items.some((scenario) => scenario.id === nextScenario.id)
    ? items.map((scenario) => (scenario.id === nextScenario.id ? nextScenario : scenario))
    : [nextScenario, ...items];
}

function removeScenario(items: Scenario[], scenarioId: string) {
  return items.filter((scenario) => scenario.id !== scenarioId);
}

function templateCreator(template: Scenario) {
  return template.createdBy?.trim() || '未记录';
}

export function TemplatesScreen(props: TemplatesScreenProps) {
  return <ReadAdminRouteQuery>{query => <TemplatesScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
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
  const creator = searchParams.get('creator') === 'me' ? 'me' as const : undefined;
  const templateId = searchParams.get('templateId')?.slice(0, 192) || undefined;
  const session = useAdminSession();
  const creatorSuffix = (creator ? ':created' : '') + (templateId ? `:id:${templateId}` : '') + (session.profile?.rbacMode === 'enforce' ? `:access:${JSON.stringify(session.profile.permissionGrants)}` : '');
  const workspace = useCloudWorkspace()?.workspace;
  const permissionContext = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canReadMine = canUseRangePermission(session.profile, 'range.template.private.read', permissionContext);
  const canWrite = canUseRangePermission(session.profile, 'range.template.write', permissionContext);
  const canPublish = canUseRangePermission(session.profile, 'range.template.publish', permissionContext);
  const canDelete = canUseRangePermission(session.profile, 'range.template.delete', permissionContext);
  const canProvision = !workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning);
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permissionContext);
  const canCreateTemplate = canWrite && canReadMine && canReadImages && canProvision;
  const canCreateRange = canUseRangePermission(session.profile, 'range.orchestration.create', permissionContext);
  const canLaunchRange = canCreateRange && canProvision && (!workspace || (workspace.capabilities.rangeProvisioning ?? workspace.provider === 'alibaba_cloud'));
  const isPageActive = useAdminRouteIsActive('/admin/scenarios');
  const [activeView, setActiveView] = useState<RangeTemplateView>(() => canReadMine ? readTemplateView(searchParams.get('view')) : 'platform');
  const screenCache = useAdminScreenCache();
  const cachedPlatformTemplates = screenCache?.read<Scenario[]>(apiBaseUrl, session.token, `templates:platform${creatorSuffix}`);
  const cachedMyTemplates = canReadMine ? screenCache?.read<Scenario[]>(apiBaseUrl, session.token, `templates:mine${creatorSuffix}`) : null;
  const cachedActiveTemplates = activeView === 'platform' ? cachedPlatformTemplates : cachedMyTemplates;
  const [platformTemplates, setPlatformTemplates] = useState<Scenario[]>(() => cachedPlatformTemplates?.data ?? []);
  const [myTemplates, setMyTemplates] = useState<Scenario[]>(() => cachedMyTemplates?.data ?? []);
  const [loadedViews, setLoadedViews] = useState<Record<RangeTemplateView, boolean>>(() => ({
    platform: cachedPlatformTemplates !== null && cachedPlatformTemplates !== undefined,
    mine: cachedMyTemplates !== null && cachedMyTemplates !== undefined,
  }));
  const [tableContentVersions, setTableContentVersions] = useState<Record<RangeTemplateView, number>>({
    platform: 0,
    mine: 0,
  });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [revalidationErrorMessage, setRevalidationErrorMessage] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [actionErrorMessage, setActionErrorMessage] = useState<string | null>(null);
  const [actionSuccessMessage, setActionSuccessMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(() => !cachedActiveTemplates);
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [expandedTemplateId, setExpandedTemplateId] = useState<string | null>(null);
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
  const [createDraft, setCreateDraft] = useState<CreateTemplateDraft>(EMPTY_CREATE_TEMPLATE_DRAFT);
  const [editDraft, setEditDraft] = useState<TemplateDraft>(EMPTY_TEMPLATE_DRAFT);
  const [launchDraft, setLaunchDraft] = useState<LaunchInstanceDraft>(EMPTY_LAUNCH_INSTANCE_DRAFT);
  const launchFingerprint = JSON.stringify([launchScope, launchDraft.templateId, launchDraft.name.trim(), launchDraft.expiresAt.trim(), launchDraft.quantity, ...(launchDraft.usePublishedVersion ? ['platform'] : [])]);
  const canReplayLaunch = !!launchRequestRef.current && matchesLaunchTarget(launchRequestRef.current, launchDraft)
    && launchRequestRef.current.fingerprint === launchFingerprint;
  const createNameRef = useRef<HTMLInputElement>(null);
  const launchNameRef = useRef<HTMLInputElement>(null);
  const [viewPages, setViewPages] = useState<Record<RangeTemplateView, number>>({ platform: Math.max(1, Number(searchParams.get('page')) || 1), mine: Math.max(1, Number(searchParams.get('page')) || 1) });
  const { pageSize, setPageSize } = useAdminPageSize();

  useEffect(() => {
    if (requestedAction !== 'create' || !isPageActive || !session.isReady || !session.token) return;

    const url = new URL(window.location.href);
    if (url.pathname !== '/admin/scenarios' || url.searchParams.get('action') !== 'create') return;
    url.searchParams.delete('action');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);

    if (canReadMine && url.searchParams.get('view') === 'mine') setActiveView('mine');
    if (canCreateTemplate) setIsCreateDialogOpen(true);
  }, [requestedAction, isPageActive, session.isReady, session.token, canReadMine, canCreateTemplate]);

  function markTableContentUpdated(view: RangeTemplateView) {
    setTableContentVersions((current) => ({
      ...current,
      [view]: current[view] + 1,
    }));
  }

  useLayoutEffect(() => {
    if (isPageActive) {
      setPendingEditorTemplateId(null);
    }
  }, [isPageActive]);

  useEffect(() => {
    if (!isPageActive || !session.isReady) {
      return;
    }

    if (!session.token) {
      setPlatformTemplates([]);
      setMyTemplates([]);
      setLoadedViews({ platform: false, mine: false });
      setTableContentVersions({ platform: 0, mine: 0 });
      setErrorMessage(null);
      setRevalidationErrorMessage(null);
      setActionErrorMessage(null);
      setActionSuccessMessage(null);
      setIsLoading(false);
      return;
    }
  }, [apiBaseUrl, isPageActive, session.isReady, session.token]);

  useEffect(() => {
    if (!isPageActive || !session.isReady || !session.token) {
      return;
    }

    const cachedTemplates = screenCache?.read<Scenario[]>(apiBaseUrl, session.token, `templates:${activeView}${creatorSuffix}`);

    if (
      loadedViews[activeView] &&
      (!screenCache || (cachedTemplates?.isFresh && loadAttempt === 0))
    ) {
      setIsLoading(false);
      return;
    }

    let isActive = true;
    const token = session.token;

    const hasActiveViewSnapshot = loadedViews[activeView];

    if (hasActiveViewSnapshot) {
      setRevalidationErrorMessage(null);
    } else {
      setErrorMessage(null);
    }
    setActionErrorMessage(null);
    setActionSuccessMessage(null);
    setIsLoading(true);

    const loadTemplates = () => creator || templateId ? fetchRangeTemplates(apiBaseUrl, token, activeView, { creator, templateId }) : fetchRangeTemplates(apiBaseUrl, token, activeView);
    const request = screenCache
      ? screenCache.load(apiBaseUrl, token, `templates:${activeView}${creatorSuffix}`, loadTemplates, {
          force: loadAttempt > 0,
        })
      : loadTemplates();

    request
      .then((nextTemplates) => {
        if (!isActive) {
          return;
        }

        if (activeView === 'platform') {
          setPlatformTemplates(nextTemplates);
        } else {
          setMyTemplates(nextTemplates);
        }
        setLoadedViews((current) => ({
          ...current,
          [activeView]: true,
        }));
        markTableContentUpdated(activeView);
        if (loadAttempt > 0) {
          setLoadAttempt(0);
        }
      })
      .catch((error: unknown) => {
        if (!isActive) {
          return;
        }

        if (isUnauthorizedAdminError(error)) {
          session.logout();
          router.replace('/admin/login');
          return;
        }

        const message = '编排中心加载失败，请刷新页面后重试。';

        if (hasActiveViewSnapshot) {
          setRevalidationErrorMessage(message);
          return;
        }

        setErrorMessage(message);
      })
      .finally(() => {
        if (!isActive) {
          return;
        }

        setIsLoading(false);
      });

    return () => {
      isActive = false;
    };
  }, [
    activeView,
    apiBaseUrl,
    isPageActive,
    loadAttempt,
    loadedViews.mine,
    loadedViews.platform,
    router,
    screenCache,
    session.isReady,
    session.token,
    creator,
    creatorSuffix,
    templateId,
  ]);

  const scenarios = activeView === 'platform' ? platformTemplates : myTemplates;
  useEffect(() => {
    if (requestedAction !== 'launch' || !templateId || !isPageActive || !session.token || isLoading || !loadedViews[activeView]) return;
    const url = new URL(window.location.href);
    if (url.pathname !== '/admin/scenarios' || url.searchParams.get('action') !== 'launch' || url.searchParams.get('templateId') !== templateId) return;
    url.searchParams.delete('action');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    const target = scenarios.find(template => template.id === templateId);
    if (target && canLaunchRange && (activeView === 'mine' || isPublishedScenario(target))) openLaunchDialog(target);
  }, [activeView, canLaunchRange, isLoading, isPageActive, loadedViews, requestedAction, scenarios, session.token, templateId]);

  const creatorOptions = useMemo(() =>
    [...new Set(scenarios.map(templateCreator))]
      .sort((left, right) => left.localeCompare(right, 'zh-CN'))
      .map((creator) => ({ value: creator, label: creator })),
  [scenarios]);

  const filteredTemplates = useMemo(() => {
    const query = searchName.trim().toLowerCase();
    return scenarios.filter((scenario) =>
      (!creatorFilter || templateCreator(scenario) === creatorFilter) &&
      (!query || getScenarioDisplayName(scenario).toLowerCase().includes(query)),
    );
  }, [creatorFilter, searchName, scenarios]);

  const previousFilters = useRef([activeView, creatorFilter, searchName]);
  useEffect(() => {
    if (JSON.stringify(previousFilters.current) === JSON.stringify([activeView, creatorFilter, searchName])) return;
    previousFilters.current = [activeView, creatorFilter, searchName];
    setViewPages((current) => ({
      ...current,
      [activeView]: 1,
    }));
  }, [activeView, creatorFilter, searchName]);

  const activePagination = getPagination(filteredTemplates.length, viewPages[activeView], pageSize);
  const pagedTemplates = filteredTemplates.slice(activePagination.startIndex, activePagination.endIndex);

  useEffect(() => {
    if (loadedViews[activeView] && viewPages[activeView] !== activePagination.page) {
      setViewPages((current) => ({
        ...current,
        [activeView]: activePagination.page,
      }));
    }
  }, [activePagination.page, activeView, viewPages, loadedViews]);

  function handlePageSizeChange(nextValue: 20 | 50 | 100) {
    setPageSize(nextValue);
    setViewPages({ platform: 1, mine: 1 });
  }

  function setActiveViewWithUrl(nextView: RangeTemplateView) {
    if (nextView === 'mine' && !canReadMine) return;
    setErrorMessage(null);
    setRevalidationErrorMessage(null);
    setActiveView(nextView);

    const nextSearchParams = new URLSearchParams(searchParams.toString());
    nextSearchParams.set('view', nextView);

    const nextQuery = nextSearchParams.toString();
    window.history.replaceState(
      null,
      '',
      nextQuery ? `${window.location.pathname}?${nextQuery}` : window.location.pathname,
    );
  }

  function retryActiveView() {
    setErrorMessage(null);
    setRevalidationErrorMessage(null);
    setLoadAttempt((current) => current + 1);
  }

  const editingTemplate = useMemo(() => {
    if (!editingTemplateId) {
      return null;
    }

    return (
      scenarios.find((scenario) => scenario.id === editingTemplateId) ??
      myTemplates.find((scenario) => scenario.id === editingTemplateId) ??
      platformTemplates.find((scenario) => scenario.id === editingTemplateId) ??
      null
    );
  }, [editingTemplateId, scenarios, myTemplates, platformTemplates]);

  function syncOwnedTemplate(savedScenario: Scenario, options: { addToMyTemplates?: boolean } = {}) {
    screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
    setMyTemplates((previous) => {
      if (creator && savedScenario.ownerUserId !== session.profile?.id && !isPublishedScenario(savedScenario)) {
        return removeScenario(previous, savedScenario.id);
      }
      return previous.some(scenario => scenario.id === savedScenario.id) || options.addToMyTemplates
        ? upsertScenario(previous, savedScenario) : previous;
    });
    setPlatformTemplates((previous) =>
      savedScenario.visibility === 'platform' ? upsertScenario(previous, savedScenario) : removeScenario(previous, savedScenario.id),
    );
  }

  function removeTemplateFromViews(id: string) {
    screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
    setMyTemplates((previous) => removeScenario(previous, id));
    setPlatformTemplates((previous) => removeScenario(previous, id));
  }

  function handleProtectedActionError(error: unknown, fallbackMessage: string): never {
    if (isUnauthorizedAdminError(error)) {
      session.logout();
      router.replace('/admin/login');
      throw error;
    }

    const nextMessage =
      error instanceof AdminApiError || error instanceof Error
        ? error.message || fallbackMessage
        : fallbackMessage;

    setActionErrorMessage(nextMessage);
    throw error instanceof Error ? error : new Error(fallbackMessage);
  }

  function getDeleteTemplateConflictMessage(error: unknown) {
    if (error instanceof AdminApiError && error.status === 409) {
      return '当前拓扑仍有关联的未销毁实例，请先销毁这些实例后再删除拓扑。已销毁实例历史会继续保留。';
    }

    return null;
  }

  function handleScreenClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (!actionSuccessMessage) {
      return;
    }

    if (event.target instanceof Element && event.target.closest('button')) {
      setActionSuccessMessage(null);
    }
  }

  function closeCreateDialog() {
    setIsCreateDialogOpen(false);
    setActionErrorMessage(null);
    setCreateDraft(EMPTY_CREATE_TEMPLATE_DRAFT);
  }

  function openEditDialog(scenario: Scenario) {
    if (!canManageTemplate(scenario)) return;
    setActionErrorMessage(null);
    setEditingTemplateId(scenario.id);
    setEditDraft({
      name: scenario.name?.trim() || scenario.slug,
      description: getScenarioDescription(scenario) === '暂无描述' ? '' : getScenarioDescription(scenario),
    });
  }

  function closeEditDialog() {
    setEditingTemplateId(null);
    setActionErrorMessage(null);
    setEditDraft(EMPTY_TEMPLATE_DRAFT);
  }

  function templateSourceView(template: Scenario): RangeTemplateView {
    if (!creator) return activeView;
    return template.ownerUserId === session.profile?.id ? 'mine' : 'platform';
  }

  function openLaunchDialog(template: Scenario) {
    if (!canLaunchRange) return;
    const target = {
      templateId: template.id,
      usePublishedVersion: templateSourceView(template) === 'platform',
      templateName: getScenarioDisplayName(template),
    };
    const original = readRangeLaunchBatch(launchScope);
    if (original && !matchesLaunchTarget(original, target)) {
      showLaunchConflict(original);
      return;
    }
    setLaunchConflict(null);
    launchRequestRef.current = original;
    setLaunchAcceptedCount(original?.accepted.length ?? 0);
    setActionErrorMessage(original ? '创建结果尚未确认，请继续查询原请求；已受理的实例不会重复提交。' : null);
    setLaunchDraft({
      ...target,
      name: original?.payload.name ?? buildRangeInstanceName(template),
      expiresAt: original?.expiresAtInput ?? '',
      quantity: String(original?.quantity ?? 1),
    });
  }

  function showLaunchConflict(original: RangeLaunchBatchRequest) {
    setLaunchDraft(EMPTY_LAUNCH_INSTANCE_DRAFT);
    setActionErrorMessage(null);
    setLaunchConflict(original);
  }

  function originalLaunchHref(original: RangeLaunchBatchRequest) {
    const query = new URLSearchParams({
      view: original.payload.usePublishedVersion ? 'platform' : 'mine',
      templateId: original.payload.templateId,
      action: 'launch',
    });
    const returnTo = workbenchReturnHref(searchParams.get('returnTo'));
    if (returnTo) query.set('returnTo', returnTo);
    return `/admin/scenarios?${query}`;
  }

  function closeLaunchDialog() {
    setLaunchDraft(EMPTY_LAUNCH_INSTANCE_DRAFT);
  }

  function closeConfirmDialog() {
    setConfirmState(null);
  }

  function openConfirmDialog(type: 'delete', template: Scenario) {
    if (!canDelete || !(canMaintainOwnedTemplate(template) || canModerateTemplate(template))) return;
    setConfirmState({ type, template });
  }

  async function handleCreateTemplate() {
    if (!canCreateTemplate) return;
    const payload = {
      draftId: createNewTemplateDraftId(),
      name: createDraft.name.trim(),
      description: createDraft.description.trim(),
    };

    if (!payload.name) {
      setActionErrorMessage('请至少填写拓扑名称。');
      return;
    }

    window.sessionStorage.setItem(workspaceStorageKey('template-editor:new-template'), JSON.stringify(payload));
    closeCreateDialog();
    router.push('/admin/scenarios/new');
  }

  async function handleUpdateTemplate(id: string) {
    if (!editingTemplate || !canManageTemplate(editingTemplate)) return;
    if (!session.token) {
      throw new Error('admin session missing');
    }

    const payload: ScenarioUpdateInput = {
      name: editDraft.name.trim(),
      description: editDraft.description.trim(),
      expectedRevision: editingTemplate?.revision ?? 0,
    };

    setActionErrorMessage(null);
    setActionSuccessMessage(null);
    setIsSubmitting(true);

    try {
      const savedTemplate = await updateRangeTemplate(apiBaseUrl, session.token, id, payload);
      syncOwnedTemplate(savedTemplate);
      closeEditDialog();
      setActionSuccessMessage('拓扑信息已保存。');
    } catch (error: unknown) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        router.replace('/admin/login');
      } else {
        setActionErrorMessage(error instanceof Error && error.message ? error.message : '编排中心保存失败，请检查输入后重试。');
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleShareTemplate(template: Scenario): Promise<Scenario> {
    if (!canPublish || !(canMaintainOwnedTemplate(template) || canModerateTemplate(template))) return template;
    if (!session.token) {
      throw new Error('admin session missing');
    }

    setActionErrorMessage(null);
    setActionSuccessMessage(null);

    try {
      const savedTemplate = await shareRangeTemplate(apiBaseUrl, session.token, template.id, {
        expectedRevision: template.revision,
      });
      syncOwnedTemplate(savedTemplate);
      setActionSuccessMessage('已发布到平台。');
      return savedTemplate;
    } catch (error: unknown) {
      return handleProtectedActionError(error, '发布到平台失败，请稍后重试。');
    }
  }

  async function handleUnshareTemplate(template: Scenario): Promise<Scenario> {
    if (!canPublish || !(canMaintainOwnedTemplate(template) || canModerateTemplate(template))) return template;
    if (!session.token) {
      throw new Error('admin session missing');
    }

    setActionErrorMessage(null);
    setActionSuccessMessage(null);

    try {
      const savedTemplate = await unshareRangeTemplate(apiBaseUrl, session.token, template.id, {
        expectedRevision: template.revision,
      });
      syncOwnedTemplate(savedTemplate);
      setActionSuccessMessage('已回退为私有。');
      return savedTemplate;
    } catch (error: unknown) {
      return handleProtectedActionError(error, '回退为私有失败，请稍后重试。');
    }
  }

  async function handleDeleteTemplate(id: string): Promise<void> {
    const target = scenarios.find((item) => item.id === id);
    if (!canDelete || !target || !(canMaintainOwnedTemplate(target) || canModerateTemplate(target))) return;
    if (!session.token) {
      throw new Error('admin session missing');
    }

    setActionErrorMessage(null);
    setActionSuccessMessage(null);
    setIsSubmitting(true);

    try {
      await deleteRangeTemplate(apiBaseUrl, session.token, id);
      removeTemplateFromViews(id);
      closeConfirmDialog();
      setActionSuccessMessage('拓扑已删除。');
    } catch (error: unknown) {
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        router.replace('/admin/login');
        throw error;
      }

      const conflictMessage = getDeleteTemplateConflictMessage(error);
      setActionErrorMessage(conflictMessage ?? '编排中心删除失败，请稍后重试。');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function cloneTemplateToOwnedScenario(scenario: Scenario) {
    if (!session.token) {
      throw new Error('admin session missing');
    }

    setActionErrorMessage(null);
    setActionSuccessMessage(null);
    setIsSubmitting(true);

    try {
      const savedTemplate = await cloneRangeTemplate(apiBaseUrl, session.token, scenario.id, ...(templateSourceView(scenario) === 'platform' ? ['platform'] as const : []));
      syncOwnedTemplate(savedTemplate, { addToMyTemplates: true });
      return savedTemplate;
    } catch (error: unknown) {
      return handleProtectedActionError(error, '编排复制失败，请稍后重试。');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleCloneTemplate(scenario: Scenario) {
    if (!canWrite || !canProvision) return;
    await cloneTemplateToOwnedScenario(scenario);
    setActionSuccessMessage('拓扑副本已创建。');
  }

  function handleOpenTemplateEditor(template: Scenario) {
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
  }

  async function handleOpenGenerateInstance(template: Scenario) {
    if (!session.token) {
      throw new Error('admin session missing');
    }

    if (!template.id) {
      setActionErrorMessage('当前拓扑缺少有效标识，无法创建实例。');
      return;
    }

    openLaunchDialog(template);
  }

  async function handleLaunchInstance() {
    if (!canLaunchRange || !launchDraft.templateId || launchPendingRef.current) return;
    if (!session.token) {
      throw new Error('admin session missing');
    }

    const name = launchDraft.name.trim();
    const expiresAt = launchDraft.expiresAt.trim();

    if (!name) {
      setActionErrorMessage('请填写实例名。');
      return;
    }

    if (!expiresAt) {
      setActionErrorMessage('请选择到期时间。');
      return;
    }

    const original = readRangeLaunchBatch(launchScope) ?? launchRequestRef.current;
    if (original && !matchesLaunchTarget(original, launchDraft)) {
      showLaunchConflict(original);
      return;
    }
    let request = original;
    if (original?.fingerprint !== launchFingerprint) {
      const quantity = Number(launchDraft.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) { setActionErrorMessage('创建数量必须是 1–99 的整数。'); return; }
      if (!Number.isFinite(Date.parse(expiresAt))) { setActionErrorMessage('请选择有效的到期时间。'); return; }
      const expiryError = workspace?.provider === 'tencent_cloud' ? cloudExpiryError(expiresAt, workspace.provider) : null;
      if (expiryError) { setActionErrorMessage(expiryError); return; }
      if (original) { setActionErrorMessage('当前拓扑有创建请求待核验，请关闭并重新打开此拓扑的创建窗口，继续查询原请求。'); return; }
      const payload = { templateId: launchDraft.templateId, name, expiresAt: new Date(expiresAt).toISOString(),
        ...(launchDraft.usePublishedVersion ? { usePublishedVersion: true } : {}) };
      request = { fingerprint: launchFingerprint, key: crypto.randomUUID(), payload, templateName: launchDraft.templateName,
        quantity, expiresAtInput: launchDraft.expiresAt, accepted: [] };
    }
    if (!request) return;
    launchRequestRef.current = request;
    launchPendingRef.current = true;
    setActionErrorMessage(null);
    setActionSuccessMessage(null);
    setIsSubmitting(true);

    try {
      saveRangeLaunchBatch(launchScope, request);
      const instances = await submitRangeLaunchBatch(request,
        (payload, key) => launchRangeInstance(apiBaseUrl, session.token!, payload, key), () => isCurrentLaunch() && launchContextRef.current.active,
        (count) => { saveRangeLaunchBatch(launchScope, request); if (isCurrentLaunch()) setLaunchAcceptedCount(count); });
      if (!isCurrentLaunch()) return;
      launchRequestRef.current = null;
      clearRangeLaunchBatch(launchScope, request.key);
      screenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      closeLaunchDialog();
      router.push(instances.length === 1 ? `/admin/ranges/${instances[0]!.id}` : '/admin/ranges');
    } catch (error: unknown) {
      if (!isCurrentLaunch()) return;
      if (isUnauthorizedAdminError(error)) {
        if (launchContextRef.current.token !== session.token) return;
        session.logout();
        router.replace('/admin/login');
      } else {
        setActionErrorMessage(error instanceof AdminApiError ? error.message : '创建结果尚未确认，可重试当前提交查询原任务；请勿新建重复编排。');
      }
    } finally {
      launchPendingRef.current = false;
      if (isCurrentLaunch()) setIsSubmitting(false);
    }
  }

  if (!session.isReady) {
    return null;
  }

  if (!session.token) {
    return <AdminRoutePlaceholder />;
  }

  const isActiveViewLoading = !loadedViews[activeView] && !errorMessage;
  const createReason = canCreateTemplate ? undefined : workspace?.isReadOnly ? '当前仅可查看拓扑。' : '当前未启用拓扑创建。';
  const createTemplateAction = canWrite ? <RangeActionHint reason={createReason}>
    <Button id="range-create-template" aria-description={createReason} disabled={!canCreateTemplate} onClick={() => { setActionErrorMessage(null); setIsCreateDialogOpen(true); }} type="button"><Plus aria-hidden="true" />新建拓扑</Button>
  </RangeActionHint> : undefined;

  function canModerateTemplate(template: Scenario) {
    return session.isAdmin && !workspace?.isReadOnly && isPublishedScenario(template);
  }

  function canMaintainOwnedTemplate(template: Scenario) {
    return !workspace?.isReadOnly && Boolean(template.canManage === true || session.profile?.id && template.ownerUserId === session.profile.id);
  }

  function canManageTemplate(template: Scenario) {
    return canWrite && !workspace?.isReadOnly && (template.canManage ?? Boolean(session.profile?.id && template.ownerUserId === session.profile.id));
  }

  return (
    <div className="admin-screen template-workbench-screen admin-pagination-screen" onClickCapture={handleScreenClickCapture}>
      {actionErrorMessage && !launchDraft.templateId && !isCreateDialogOpen && !editingTemplate ? <AdminNotice tone="error" className="mb-3">{actionErrorMessage}</AdminNotice> : null}
      {isPageActive ? <AdminActionNotice message={actionSuccessMessage} onDismiss={() => setActionSuccessMessage(null)} /> : null}

      <section data-workbench-directory="" className="admin-workbench-surface admin-pagination-surface">
        <AdminPageHeader title="编排中心" action={createTemplateAction}
          overview={{ metrics: [
            { label: '已发布', tone: 'green', value: loadedViews[activeView] ? scenarios.filter(item => item.status === 'published').length : null },
            { label: '当前视图', tone: 'blue', value: loadedViews[activeView] ? scenarios.length : null },
            { label: '未发布', tone: 'red', value: loadedViews[activeView] ? scenarios.filter(item => item.status === 'private').length : null },
          ] }} />
        <WorkbenchResourceContext />
        <div className="admin-workbench-list mt-4 flex min-h-0 flex-1 flex-col">
          <AdminListToolbar
            listTitle="拓扑清单"
            activeView={activeView}
            onSearchChange={setSearchName}
            onViewChange={(nextView) => {
              if (nextView === 'mine' || nextView === 'platform') {
                setCreatorFilter('');
                setActiveViewWithUrl(nextView);
              }
            }}
            searchLabel="筛选拓扑名称"
            searchPlaceholder="筛选拓扑名称"
            searchValue={searchName}
            searchControls={creator ? undefined :
              <AdminSelectField
                ariaLabel="按创建人筛选"
                className="w-full sm:w-40"
                emptyOptionLabel="全部创建人"
                onValueChange={setCreatorFilter}
                options={creatorOptions}
                value={creatorFilter}
              />
            }
            views={creator ? [{ label: '我创建的拓扑', value: activeView }] : [
              { label: '平台拓扑', value: 'platform' },
              ...(canReadMine ? [{ label: '我的拓扑', value: 'mine' }] : []),
            ]}
            compactViewAction
          >
            <AdminPaginatedList
              className="mt-4"
              footer={
                filteredTemplates.length ? (
                  <AdminPaginationControls
                    label="拓扑列表分页"
                    pageSize={pageSize}
                    pagination={activePagination}
                    onPageSelect={(pageNumber) =>
                      setViewPages((current) => ({
                        ...current,
                        [activeView]: pageNumber,
                      }))
                    }
                    onPageSizeChange={handlePageSizeChange}
                  />
                ) : null
              }
            >
              <AdminDataTable rangeDirectory
                columns={TEMPLATE_COLUMNS}
                contentVersion={tableContentVersions[activeView]}
                isRefreshing={isLoading || isActiveViewLoading}
                label="拓扑列表"
              >
                {(columns, visibleColumns) => {
                  const [templateColumn, statusColumn, topologyColumn, creatorColumn, descriptionColumn, actionsColumn] = columns;
                  const inlineStatus = !visibleColumns.includes(statusColumn!);

                  if (errorMessage) {
                    return (
                      <AdminDataTableState
                        columns={columns}
                        description={errorMessage}
                        onRetry={retryActiveView}
                        title="无法加载拓扑列表"
                        variant="error"
                      />
                    );
                  }

                  if (isActiveViewLoading) {
                    return <TableLoadingState columnCount={columns.length} label="正在加载拓扑列表" rowCount={5} />;
                  }

                  const revalidationErrorRow = revalidationErrorMessage ? (
                    <AdminDataTableRevalidationNotice
                      columns={columns}
                      description={revalidationErrorMessage}
                      key="revalidation-error"
                      onRetry={retryActiveView}
                    />
                  ) : null;

                  if (!pagedTemplates.length) {
                    return (
                      <>
                        {revalidationErrorRow}
                        <AdminDataTableState
                          columns={columns}
                          description={
                            searchName.trim() || creatorFilter
                              ? '请调整拓扑名称或创建人。'
                              : activeView === 'mine'
                              ? '你可以新建一个拓扑并开始编排。'
                              : '平台暂时没有可用的已发布拓扑。'
                          }
                          title={searchName.trim() || creatorFilter ? '当前筛选条件下没有拓扑' : activeView === 'mine' ? '暂无我的拓扑' : '暂无平台拓扑'}
                          variant="empty"
                        />
                      </>
                    );
                  }

                  const rows = pagedTemplates.map((template) => {
                    const isPublished = isPublishedScenario(template);
                    const isShared = template.visibility === 'platform';
                    const mine = templateSourceView(template) === 'mine';
                    const canManageCurrentTemplate = mine && canManageTemplate(template);
                    const canModerate = !mine && canModerateTemplate(template);
                    const canConsumeTemplate = canMaintainOwnedTemplate(template) || isPublished;
                    const canPublishCurrentTemplate = canPublish && (canMaintainOwnedTemplate(template) || canModerate);
                    const canDeleteCurrentTemplate = canDelete && (canMaintainOwnedTemplate(template) || canModerate);
                    const expanded = expandedTemplateId === template.id;
                    const name = getScenarioDisplayName(template);
                    const status = <StatusBadge status={isPublished ? 'published' : 'private'} />;
                    const counts = (
                      <span className="flex flex-wrap gap-x-2 text-xs tabular-nums text-muted-foreground">
                        <span>区域 {readZoneCount(template)}</span>
                        <span>主机 {readHostCount(template)}</span>
                        <span>节点 {readNodeCount(template)}</span>
                      </span>
                    );

                    return (
                      <Fragment key={template.id}>
                      <TableRow data-state={templateId === template.id ? 'selected' : undefined}>
                        <AdminDataTableCell className="font-medium" column={templateColumn!}>
                          <div className="flex items-center gap-1">
                            <button type="button" className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-muted"
                              aria-label={`${expanded ? '收起' : '展开'}拓扑详情 ${name}`} aria-expanded={expanded}
                              onClick={() => setExpandedTemplateId(expanded ? null : template.id)}>
                              <ChevronDown aria-hidden="true" className={expanded ? 'size-4' : 'size-4 -rotate-90'} />
                            </button>
                            <div className="grid min-w-0 gap-1">
                              <AdminDataTableText asChild>
                                <button id={`template-name-${template.id}`} data-detail-opener="" className="text-left admin-list-link" type="button" onClick={() => handleOpenTemplateEditor(template)}>{name}</button>
                              </AdminDataTableText>
                              {inlineStatus && <span>{status}</span>}
                            </div>
                          </div>
                        </AdminDataTableCell>
                        <AdminDataTableCell column={statusColumn!}>{!inlineStatus && status}</AdminDataTableCell>
                        <AdminDataTableCell column={topologyColumn!}>{counts}</AdminDataTableCell>
                        <AdminDataTableCell column={creatorColumn!}>
                          {templateCreator(template)}
                        </AdminDataTableCell>
                        <AdminDataTableCell className="text-muted-foreground" column={descriptionColumn!}>
                          {getScenarioDescription(template)}
                        </AdminDataTableCell>
                        <AdminDataTableCell column={actionsColumn!}>
                          <div className="flex items-center gap-1.5">
                            {mine || !canLaunchRange ? (
                              <Button
                                disabled={isSubmitting || pendingEditorTemplateId !== null}
                                id={`template-open-${template.id}`} data-detail-opener=""
                                size="sm"
                                type="button"
                                onClick={() => handleOpenTemplateEditor(template)}
                              >
                                {pendingEditorTemplateId === template.id ? '进入中…' : canManageCurrentTemplate && canReadImages ? '进入编排' : '查看拓扑'}
                              </Button>
                            ) : (
                              <Button disabled={isSubmitting || !canLaunchRange || !isPublished} size="sm" type="button" variant="outline"
                                onClick={() => void handleOpenGenerateInstance(template)}>创建实例</Button>
                            )}
                            {canConsumeTemplate && (canWrite || canPublishCurrentTemplate || canDeleteCurrentTemplate || mine && canLaunchRange) ? (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    id={`range-edit-template-menu-${template.id}`}
                                    aria-label="更多操作"
                                    disabled={isSubmitting}
                                    size="icon-sm"
                                    type="button"
                                    variant="ghost"
                                  >
                                    <MoreHorizontal aria-hidden="true" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  {canWrite ? <DropdownMenuItem disabled={workspace?.isReadOnly} onSelect={() => void handleCloneTemplate(template)}>
                                    复制拓扑
                                  </DropdownMenuItem> : null}
                                  {canManageCurrentTemplate ? (
                                    <DropdownMenuItem onSelect={() => openEditDialog(template)}>
                                      编辑信息
                                    </DropdownMenuItem>
                                  ) : null}
                                  {canPublishCurrentTemplate ? isShared ? (
                                    <DropdownMenuItem onSelect={() => void handleUnshareTemplate(template)}>
                                      回退为私有
                                    </DropdownMenuItem>
                                  ) : (
                                    <DropdownMenuItem onSelect={() => void handleShareTemplate(template)}>
                                      发布到平台
                                    </DropdownMenuItem>
                                  ) : null}
                                  {mine && canLaunchRange && <DropdownMenuItem onSelect={() => void handleOpenGenerateInstance(template)}>
                                    创建实例
                                  </DropdownMenuItem>}
                                  {canDeleteCurrentTemplate ? (
                                    <DropdownMenuItem
                                      variant="destructive"
                                      onSelect={() => openConfirmDialog('delete', template)}
                                    >
                                      删除拓扑
                                    </DropdownMenuItem>
                                  ) : null}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ) : null}
                          </div>
                        </AdminDataTableCell>
                      </TableRow>
                      {expanded && <TableRow>
                        <TableCell colSpan={columns.length} className="whitespace-normal">
                          <div className="grid gap-1.5 [overflow-wrap:anywhere]">
                            <strong>{name}</strong>
                            {counts}
                            <span>创建人 {templateCreator(template)}</span>
                            <span className="whitespace-pre-wrap text-muted-foreground">{getScenarioDescription(template)}</span>
                          </div>
                        </TableCell>
                      </TableRow>}
                      </Fragment>
                    );
                  });

                  return revalidationErrorRow ? [revalidationErrorRow, ...rows] : rows;
                }}
              </AdminDataTable>
            </AdminPaginatedList>
          </AdminListToolbar>
        </div>
      </section>

      <AdminDialog
        size="compact"
        returnFocusId="range-create-template"
        footer={
          <>
            <Button disabled={isSubmitting} type="button" variant="outline" onClick={closeCreateDialog}>
              取消
            </Button>
            <Button disabled={isSubmitting} type="button" onClick={() => void handleCreateTemplate()}>
              创建并进入编排
            </Button>
          </>
        }
        initialFocusRef={createNameRef}
        open={isCreateDialogOpen}
        pending={isSubmitting}
        title="新建拓扑"
        onOpenChange={(open) => {
          if (!open) {
            closeCreateDialog();
          }
        }}
      >
          <div className="grid gap-3">
            {actionErrorMessage ? <AdminNotice tone="error">{actionErrorMessage}</AdminNotice> : null}
            <div className="grid gap-1.5">
              <Label htmlFor="create-template-name">拓扑名称</Label>
              <Input
                id="create-template-name"
                ref={createNameRef}
                value={createDraft.name}
                onChange={(event) => setCreateDraft((previous) => ({ ...previous, name: event.target.value }))}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="create-template-description">拓扑描述</Label>
              <Input
                id="create-template-description"
                value={createDraft.description}
                onChange={(event) => setCreateDraft((previous) => ({ ...previous, description: event.target.value }))}
              />
            </div>
          </div>
      </AdminDialog>

      {editingTemplate ? <TemplateMetadataDialog draft={editDraft} onChange={setEditDraft} error={actionErrorMessage}
        returnFocusId={`range-edit-template-menu-${editingTemplateId}`} pending={isSubmitting}
        onClose={closeEditDialog} onSave={() => void handleUpdateTemplate(editingTemplate.id)} /> : null}

      {launchConflict && isPageActive ? <AdminDialog open size="compact" title="原创建请求待核验"
        onOpenChange={open => { if (!open) setLaunchConflict(null); }}
        footer={<>
          <Button type="button" variant="outline" onClick={() => setLaunchConflict(null)}>取消</Button>
          <Button asChild><AdminRouteLink href={originalLaunchHref(launchConflict)}>返回原拓扑核验</AdminRouteLink></Button>
        </>}>
        <p className="text-sm">「{launchConflict.templateName || launchConflict.payload.templateId}」的创建结果尚未确认。
          请从{launchConflict.payload.usePublishedVersion ? '平台发布版' : '我的拓扑'}查询原请求。</p>
      </AdminDialog> : null}

      <RangeInstanceCreateDialog
        title="创建实例"
        confirmLabel="确认创建"
        initialFocusRef={launchNameRef}
        open={Boolean(launchDraft.templateId)}
        pending={isSubmitting}
        canCreate={canLaunchRange}
        canReplay={canReplayLaunch}
        onOpenChange={(open) => { if (!open) closeLaunchDialog(); }}
        onConfirm={() => void handleLaunchInstance()}
        name={launchDraft.name}
        expiresAt={launchDraft.expiresAt}
        quantity={launchDraft.quantity}
        acceptedCount={launchAcceptedCount}
        onQuantityChange={(quantity) => setLaunchDraft((previous) => ({ ...previous, quantity }))}
        onNameChange={(name) => setLaunchDraft((previous) => ({ ...previous, name }))}
        onExpiryChange={(expiresAt) => setLaunchDraft((previous) => ({ ...previous, expiresAt }))}
        tencentCloud={workspace?.provider === 'tencent_cloud'}
        error={actionErrorMessage}
      />

      <ConfirmActionDialog
        confirmLabel="删除拓扑"
        description={
          confirmState
            ? `删除“${getScenarioDisplayName(confirmState.template)}”后将无法恢复。如果存在未销毁实例，必须先销毁这些实例后才能删除拓扑；已销毁实例历史会保留。`
            : ''
        }
        open={confirmState?.type === 'delete'}
        pending={isSubmitting}
        title="删除拓扑"
        onConfirm={() => confirmState && void handleDeleteTemplate(confirmState.template.id)}
        onOpenChange={(open) => {
          if (!open) {
            closeConfirmDialog();
          }
        }}
      />
    </div>
  );
});

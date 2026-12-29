import type {
  ResourceAlert,
  ResourceAlertStatus,
  ResourcePatrol,
  ResourceReclaimPreview,
  ResourceReclaimResult,
} from './resource-alerts';
import type { McpRuntimePolicySnapshot } from './mcp-management';
import type {
  AcrImageCatalog,
  BillingAnomaly,
  BillingDateRange,
  BillingEntriesInput,
  BillingGroupInput,
  BillingLaunchGroup,
  BillingLineItem,
  BillingSummary,
  BillingSyncResult,
  BillingUserSummary,
  BillingWindowInput,
  BindOssBillingInput,
  CloudAccountContext,
  CloudAccountRemovalResult,
  CloudConfigSnapshot,
  CloudWorkspaceView,
  CollectPlatformImageInput,
  CreateRangeTemplateInput,
  GetRangeInstanceOptions,
  ImageCatalogScope,
  ImageCatalogScopePayload,
  ImageImportJob,
  ImageImportJobListPayload,
  InstanceMode,
  InstanceOwnerFilter,
  InstanceSource,
  InstanceTypeAvailabilitySnapshot,
  InstanceView,
  LaunchRangeInput,
  LaunchSingleInstancesInput,
  OpenStackConnectionTestInput,
  OpenStackConnectionTestResult,
  OpenStackDiscoverInput,
  OpenStackDiscoveryPayload,
  OpenStackPricingListResponse,
  OpenStackRegistryTestInput,
  OpenStackRegistryTestResult,
  OperationRequest,
  OssBillingBinding,
  PaginatedResult,
  PlatformApiClientLike,
  PlatformApiClientOptions,
  PlatformContainerImage,
  PlatformImageAsset,
  PlatformImageTag,
  PlatformImageView,
  ProvisionJob,
  RangeAccessPayload,
  RangeInstance,
  RangeInstanceChangePreview,
  RangeInstanceNodeActionPayload,
  RangeNodeAction,
  RangeNodeResetPreview,
  RangeTemplate,
  RangeTemplateView,
  SaveCloudAccountInput,
  SaveRangeInstanceAsTemplateInput,
  SaveRangeInstanceAsTemplateResult,
  SaveRangeInstanceDraftInput,
  SaveRangeTemplateTopologyInput,
  SingleInstanceActionPayload,
  SingleInstanceCloudResourceStatus,
  SingleInstanceListPayload,
  SingleTimingAction,
  TeachingListQuery,
  UpdateRangeTemplateInput,
} from './types';

type QueryValue = string | number | boolean | undefined;
type RequestInitOptions = {
  method?: string;
  body?: string;
  operation?: OperationRequest;
  signal?: AbortSignal;
};

const seg = (id: string) => encodeURIComponent(id);

const BILLING_DATE_KEYS = ['startAt', 'endAt'] as const;
const BILLING_WINDOW_KEYS = ['startAt', 'endAt', 'page', 'pageSize'] as const;
const BILLING_GROUP_KEYS = ['startAt', 'endAt', 'page', 'pageSize', 'userId'] as const;
const BILLING_ENTRIES_KEYS = ['startAt', 'endAt', 'page', 'pageSize', 'userId', 'view', 'groupBy', 'billStatus'] as const;
const BILLING_OMIT_FALSY_KEYS = ['startAt', 'endAt', 'userId', 'view', 'groupBy', 'billStatus'] as const;

function withQuery(path: string, params?: Record<string, QueryValue>): string {
  if (!params) return path;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    query.set(key, String(value));
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

function pickQuery<T extends Record<string, unknown>, K extends keyof T & string>(
  input: T | undefined,
  keys: readonly K[],
  omitFalsy: readonly string[] = [],
): Record<string, QueryValue> | undefined {
  if (!input) return undefined;
  const falsySet = omitFalsy.length > 0 ? new Set(omitFalsy) : null;
  const params: Record<string, QueryValue> = {};
  for (const key of keys) {
    const value = input[key];
    if (value === undefined) continue;
    if (falsySet?.has(key) && !value) continue;
    params[key] = value as QueryValue;
  }
  return params;
}

const pickTruthyQuery = <T extends Record<string, unknown>, K extends keyof T & string>(
  input: T | undefined,
  keys: readonly K[],
) => pickQuery(input, keys, keys);

const pickBillingQuery = <T extends Record<string, unknown>, K extends keyof T & string>(
  input: T | undefined,
  keys: readonly K[],
) => pickQuery(input, keys, BILLING_OMIT_FALSY_KEYS);

export class PlatformApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'PlatformApiError';
  }
}

export class PlatformApiClient implements PlatformApiClientLike {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cloudWorkspaceId: string | undefined;

  constructor(options: PlatformApiClientOptions) {
    if (options.cloudWorkspaceId !== undefined && (!options.cloudWorkspaceId.trim() || options.cloudWorkspaceId.length > 192)) {
      throw new Error('Invalid cloud workspace selection');
    }
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.cloudWorkspaceId = options.cloudWorkspaceId?.trim();
  }

  // ---- Container / ACR / Resource Alerts ----

  async listPlatformContainerImages() {
    return (await this.get<{ items: PlatformContainerImage[] }>('/admin/platform-container-images')).items;
  }

  listAcrImageCatalog(filters: { page?: number; pageSize?: 20 | 50 | 100; search?: string } = {}) {
    return this.get<AcrImageCatalog>('/admin/image-catalog/acr', pickQuery(filters, ['page', 'pageSize', 'search'], ['search']));
  }

  syncAcrImageCatalog() {
    return this.post<{ state: 'running' }>('/admin/image-catalog/acr/sync');
  }

  getResourcePatrol() {
    return this.get<ResourcePatrol>('/admin/resource-alerts/patrol');
  }

  setResourcePatrolManager(managerUserId?: string) {
    return this.post<ResourcePatrol>('/admin/resource-alerts/patrol', { managerUserId });
  }

  listResourceAlerts(status?: ResourceAlertStatus) {
    return this.get<ResourceAlert[]>('/admin/resource-alerts', { status: status || undefined });
  }

  previewResourceReclaim(alertId: string) {
    return this.get<ResourceReclaimPreview>(`/admin/resource-alerts/${seg(alertId)}/preview`);
  }

  reclaimResourceAlert(alertId: string, planDigest: string, operation: OperationRequest) {
    return this.post<ResourceReclaimResult>(`/admin/resource-alerts/${seg(alertId)}/reclaim`, { planDigest }, operation);
  }

  // ---- Range Templates ----

  listRangeTemplates(view: RangeTemplateView = 'platform') {
    return this.get<RangeTemplate[]>('/admin/scenarios', { view });
  }

  getRangeTemplate(id: string) {
    return this.getOrNull<RangeTemplate>(`/admin/scenarios/${seg(id)}`);
  }

  createRangeTemplate(payload: CreateRangeTemplateInput, operation?: OperationRequest) {
    return this.post<RangeTemplate>('/admin/scenarios', payload, operation);
  }

  updateRangeTemplate(id: string, payload: UpdateRangeTemplateInput, operation?: OperationRequest) {
    return this.patch<RangeTemplate>(`/admin/scenarios/${seg(id)}`, payload, operation);
  }

  cloneRangeTemplate(id: string, operation?: OperationRequest) {
    return this.post<RangeTemplate>(`/admin/scenarios/${seg(id)}/clone`, {}, operation);
  }

  saveRangeTemplateTopology(id: string, payload: SaveRangeTemplateTopologyInput, operation?: OperationRequest) {
    return this.post<RangeTemplate>(`/admin/scenarios/${seg(id)}/validate-and-save`, payload, operation);
  }

  publishRangeTemplate(id: string, expectedRevision: number, operation?: OperationRequest) {
    return this.post<RangeTemplate>(`/admin/scenarios/${seg(id)}/share`, { expectedRevision }, operation);
  }

  returnRangeTemplateToPrivate(id: string, expectedRevision: number, operation?: OperationRequest) {
    return this.post<RangeTemplate>(`/admin/scenarios/${seg(id)}/unshare`, { expectedRevision }, operation);
  }

  async removeRangeTemplate(id: string, operation?: OperationRequest) {
    await this.del<void>(`/admin/scenarios/${seg(id)}`, operation);
  }

  // ---- Platform Images & Catalog ----

  async listPlatformImages(view: PlatformImageView = 'platform') {
    return (await this.get<{ items: PlatformImageAsset[] }>('/admin/platform-images', { view })).items;
  }

  async listPlatformImageTags() {
    return (await this.get<{ items: PlatformImageTag[] }>('/admin/platform-image-tags')).items;
  }

  createPlatformImageTag(name: string, operation?: OperationRequest) {
    return this.post<PlatformImageTag>('/admin/platform-image-tags', { name }, operation);
  }

  deletePlatformImageTag(id: string, operation?: OperationRequest) {
    return this.del<{ removed: boolean; platformImageTagId: string }>(`/admin/platform-image-tags/${seg(id)}`, operation);
  }

  setPlatformImageTags(id: string, tagIds: string[], operation?: OperationRequest) {
    return this.put<PlatformImageAsset>(`/admin/platform-images/${seg(id)}/tags`, { tagIds }, operation);
  }

  collectPlatformImage(payload: CollectPlatformImageInput, operation?: OperationRequest) {
    return this.post<PlatformImageAsset>('/admin/platform-images', payload, operation);
  }

  renamePlatformImage(id: string, displayName: string, operation?: OperationRequest) {
    return this.patch<PlatformImageAsset>(`/admin/platform-images/${seg(id)}`, { displayName }, operation);
  }

  publishPlatformImage(id: string, operation?: OperationRequest) {
    return this.post<PlatformImageAsset>(`/admin/platform-images/${seg(id)}/publish`, {}, operation);
  }

  unpublishPlatformImage(id: string, operation?: OperationRequest) {
    return this.post<PlatformImageAsset>(`/admin/platform-images/${seg(id)}/unpublish`, {}, operation);
  }

  deleteOwnedPlatformImage(id: string, operation?: OperationRequest) {
    return this.del<{ removed: boolean; snapshotId: string }>(`/admin/platform-images/${seg(id)}/cloud-image`, operation);
  }

  async removePlatformImage(id: string, operation?: OperationRequest) {
    await this.del<void>(`/admin/platform-images/${seg(id)}`, operation);
  }

  listImageCatalog(scope: ImageCatalogScope) {
    return this.get<ImageCatalogScopePayload>(`/admin/image-catalog/${scope}`);
  }

  syncImageCatalog(scope: ImageCatalogScope) {
    return this.post<ImageCatalogScopePayload>(`/admin/image-catalog/${scope}/sync`, {});
  }

  removeCustomImageSnapshot(snapshotId: string, options?: { deleteOwnedSnapshots?: boolean }, operation?: OperationRequest) {
    return this.del<Record<string, unknown>>(
      withQuery(`/admin/image-catalog/custom/${seg(snapshotId)}`, {
        deleteOwnedSnapshots: options?.deleteOwnedSnapshots ? true : undefined,
      }),
      operation,
    );
  }

  listImageImportJobs() {
    return this.get<ImageImportJobListPayload>('/admin/image-imports');
  }

  retryImageImport(id: string) {
    return this.post<ImageImportJob>(`/admin/image-imports/${seg(id)}/retry`, {});
  }

  // ---- Range Instances ----

  listRangeInstances(view: InstanceView = 'active', owner?: InstanceOwnerFilter, source?: InstanceSource) {
    return this.get<RangeInstance[]>('/admin/ranges', { view, owner: owner || undefined, source: source || undefined });
  }

  getRangeInstance(id: string, options?: GetRangeInstanceOptions) {
    return this.get<RangeInstance>(`/admin/ranges/${seg(id)}`, {
      includeNetworkDiagnostics: options?.includeNetworkDiagnostics === true ? true : undefined,
    });
  }

  getRangeInstanceAccess(id: string): Promise<RangeAccessPayload> {
    return this.get<RangeAccessPayload>(`/admin/ranges/${seg(id)}/access`);
  }

  saveRangeInstanceAsTemplate(
    id: string,
    payload: SaveRangeInstanceAsTemplateInput,
    operation: OperationRequest & { idempotencyKey: string },
  ) {
    return this.post<SaveRangeInstanceAsTemplateResult>(`/admin/ranges/${seg(id)}/templates`, payload, operation);
  }

  saveRangeInstanceDraft(id: string, payload: SaveRangeInstanceDraftInput, operation?: OperationRequest) {
    return this.patch<RangeInstance>(`/admin/ranges/${seg(id)}/draft`, payload, operation);
  }

  discardRangeInstanceDraft(id: string, expectedDraftRevision: number) {
    return this.del<RangeInstance>(withQuery(`/admin/ranges/${seg(id)}/draft`, { expectedDraftRevision }));
  }

  previewRangeInstanceDraft(id: string, expectedDraftRevision: number) {
    return this.post<RangeInstanceChangePreview>(`/admin/ranges/${seg(id)}/preview`, { expectedDraftRevision });
  }

  applyRangeInstanceDraft(id: string, expectedDraftRevision: number, previewToken: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/ranges/${seg(id)}/apply`, { expectedDraftRevision, previewToken }, operation);
  }

  syncRangeInstanceTemplate(
    id: string,
    expectedDraftRevision: number,
    expectedTemplateRevision: number,
    operation?: OperationRequest,
  ) {
    return this.post<RangeTemplate>(
      `/admin/ranges/${seg(id)}/sync-template`,
      { expectedDraftRevision, expectedTemplateRevision },
      operation,
    );
  }

  retryRangeInstance(id: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/ranges/${seg(id)}/retry`, {}, operation);
  }

  runRangeInstanceNodeAction(
    rangeInstanceId: string,
    nodeId: string,
    action: RangeNodeAction,
    payload: RangeInstanceNodeActionPayload = {},
    operation?: OperationRequest,
  ) {
    const signal =
      action === 'verify-dns'
        ? AbortSignal.timeout(180_000)
        : action === 'apply-dns'
          ? AbortSignal.timeout(240_000)
          : undefined;
    return this.post<Record<string, unknown>>(
      `/admin/ranges/${seg(rangeInstanceId)}/nodes/${seg(nodeId)}/actions/${action}`,
      payload,
      operation,
      signal,
    );
  }

  previewRangeInstanceNodeReset(rangeInstanceId: string, nodeId: string) {
    return this.get<RangeNodeResetPreview>(`/admin/ranges/${seg(rangeInstanceId)}/nodes/${seg(nodeId)}/reset-preview`);
  }

  launchRange(payload: LaunchRangeInput, operation?: OperationRequest) {
    return this.post<RangeInstance>('/admin/ranges/launch', payload, operation);
  }

  listDelegatedRangeNodes(id: string) {
    return this.get<Record<string, unknown>>(`/admin/ranges/${seg(id)}/delegated/node-power`);
  }

  changeDelegatedRangeNode(id: string, nodeId: string, action: 'start' | 'stop' | 'reboot', operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(
      `/admin/ranges/${seg(id)}/delegated/nodes/${seg(nodeId)}/power`,
      { action },
      operation,
    );
  }

  releaseDelegatedRange(rangeInstanceId: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/ranges/${seg(rangeInstanceId)}/delegated-release`, {}, operation);
  }

  destroyRange(rangeInstanceId: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/ranges/${seg(rangeInstanceId)}/destroy`, {}, operation);
  }

  // ---- Single Instances & Networks ----

  listSingleInstanceNetworks() {
    return this.get<Record<string, unknown>[]>('/admin/instances/networks');
  }

  createSingleInstanceNetwork(operation?: OperationRequest) {
    return this.post<Record<string, unknown>>('/admin/instances/networks/ensure', {}, operation);
  }

  registerSingleInstanceNetworkCleanup(id: string, payload: { runId: string; createdAfter: string; ownerUserIds: string[] }) {
    return this.post<Record<string, unknown>>(`/admin/instances/networks/${seg(id)}/register-cleanup`, payload);
  }

  destroySingleInstanceNetwork(id: string, cleanupRunId: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/networks/${seg(id)}/destroy`, { cleanupRunId }, operation);
  }

  listSingleInstances(view: InstanceView = 'active', owner?: InstanceOwnerFilter, source?: InstanceSource) {
    return this.get<SingleInstanceListPayload>('/admin/instances', { view, owner: owner || undefined, source: source || undefined });
  }

  getSingleInstance(id: string) {
    return this.getOrNull<RangeInstance>(`/admin/instances/${seg(id)}`);
  }

  getSingleInstanceCloudResourceStatus(id: string): Promise<SingleInstanceCloudResourceStatus> {
    return this.get<SingleInstanceCloudResourceStatus>(`/admin/instances/${seg(id)}/cloud-resource-status`);
  }

  getSingleInstanceAccess(id: string): Promise<RangeAccessPayload> {
    return this.get<RangeAccessPayload>(`/admin/instances/${seg(id)}/access`);
  }

  launchSingleInstances(payload: LaunchSingleInstancesInput, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>('/admin/instances/launch', payload, operation);
  }

  destroySingleInstance(id: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/${seg(id)}/destroy`, {}, operation);
  }

  destroySingleInstanceBatch(id: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/batches/${seg(id)}/destroy-all`, {}, operation);
  }

  retrySingleInstance(id: string, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/${seg(id)}/retry`, {}, operation);
  }

  rebootSingleInstance(id: string, payload: SingleInstanceActionPayload = {}, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/${seg(id)}/actions/reboot`, payload, operation);
  }

  changeSingleInstancePower(id: string, action: 'economical_stop' | 'resume', operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/${seg(id)}/actions/power`, { action }, operation);
  }

  getSingleInstanceTiming(id: string, kind: 'power' | 'expiry') {
    return this.get<Record<string, unknown>>(`/admin/instance-${kind}/single/${seg(id)}`);
  }

  previewSingleInstanceTiming(id: string, action: SingleTimingAction, at: string) {
    const expiry = action === 'change_expiry';
    return this.get<Record<string, unknown>>(
      `/admin/instance-${expiry ? 'expiry' : 'power'}/single/${seg(id)}/preview`,
      expiry ? { expiresAt: at } : { action, scheduledAt: at },
    );
  }

  submitSingleInstanceTiming(id: string, action: SingleTimingAction, at: string, planDigest: string, operation?: OperationRequest) {
    const expiry = action === 'change_expiry';
    return this.post<Record<string, unknown>>(
      `/admin/instance-${expiry ? 'expiry' : 'power'}/single/${seg(id)}`,
      expiry ? { expiresAt: at, planDigest } : { action, scheduledAt: at, planDigest },
      operation,
    );
  }

  cancelSingleInstanceSchedule(id: string, scheduleId: string, revision: number, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(
      `/admin/instance-power/single/${seg(id)}/cancel`,
      { schedules: [{ instanceId: id, scheduleId, revision }] },
      operation,
    );
  }

  openSingleInstanceVnc(id: string, payload: SingleInstanceActionPayload = {}) {
    return this.post<Record<string, unknown>>(`/admin/instances/${seg(id)}/actions/open-vnc`, payload);
  }

  packSingleInstanceImage(id: string, payload: SingleInstanceActionPayload = {}, operation?: OperationRequest) {
    return this.post<Record<string, unknown>>(`/admin/instances/${seg(id)}/actions/pack-image`, payload, operation);
  }

  // ---- Jobs, Settings, Workspaces & OpenStack ----

  getInstanceTypeAvailability(cpu: number, memory: number) {
    return this.get<InstanceTypeAvailabilitySnapshot>('/admin/system-config/instance-type-availability', { cpu, memory });
  }

  listProvisionJobs(instanceMode?: InstanceMode) {
    return this.get<ProvisionJob[]>('/admin/provision-jobs', { instanceMode: instanceMode || undefined });
  }

  getProvisionJob(id: string, options?: { includeEvidence?: boolean; includeCloudEvents?: boolean; cloudResourceIds?: string[] }) {
    return this.get<ProvisionJob>(`/admin/provision-jobs/${seg(id)}`, {
      includeEvidence: options?.includeEvidence,
      includeCloudEvents: options?.includeCloudEvents,
      cloudResourceIds: options?.cloudResourceIds !== undefined ? options.cloudResourceIds.join(',') : undefined,
    });
  }

  fetchCloudConfig() {
    return this.get<CloudConfigSnapshot>('/admin/system-config');
  }

  saveCloudConfig(payload: CloudConfigSnapshot, operation?: OperationRequest) {
    return this.patch<CloudConfigSnapshot>('/admin/system-config', payload, operation);
  }

  getMcpRuntimePolicy() {
    return this.get<McpRuntimePolicySnapshot>('/admin/mcp/runtime-policy');
  }

  listCloudAccountContexts(includeInactive = false) {
    return this.get<CloudAccountContext[]>('/admin/cloud-contexts', {
      includeInactive: includeInactive ? true : undefined,
    });
  }

  saveCloudAccountBinding(payload: SaveCloudAccountInput, operation?: OperationRequest) {
    return this.post<CloudAccountContext>('/admin/cloud-contexts', payload, operation);
  }

  listCloudWorkspaces() {
    return this.get<CloudWorkspaceView[]>('/admin/cloud-workspaces');
  }

  getCurrentCloudWorkspace() {
    return this.get<CloudWorkspaceView | null>('/admin/cloud-workspaces/current');
  }

  switchCloudWorkspace(id: string) {
    return this.post<CloudWorkspaceView>(`/admin/cloud-workspaces/${seg(id)}/switch`, {});
  }

  deleteCloudWorkspace(id: string, operation?: OperationRequest) {
    return this.del<CloudAccountRemovalResult>(`/admin/cloud-workspaces/${seg(id)}`, operation);
  }

  getCloudAccountInstanceTypeAvailability(id: string, cpu: number, memory: number) {
    return this.get<InstanceTypeAvailabilitySnapshot>(`/admin/cloud-contexts/${seg(id)}/instance-type-availability`, { cpu, memory });
  }

  testOpenStackConnection(payload: OpenStackConnectionTestInput) {
    return this.post<OpenStackConnectionTestResult>('/admin/openstack/test-connection', payload);
  }

  testSavedOpenStackConnection(contextId: string) {
    return this.post<OpenStackConnectionTestResult>(`/admin/openstack/contexts/${seg(contextId)}/test-connection`);
  }

  testOpenStackRegistryConnection(payload: OpenStackRegistryTestInput) {
    return this.post<OpenStackRegistryTestResult>('/admin/openstack/test-registry', payload);
  }

  discoverOpenStackResources(payload: OpenStackDiscoverInput) {
    return this.post<OpenStackDiscoveryPayload>('/admin/openstack/discover', payload);
  }

  getOpenStackPricing() {
    return this.get<OpenStackPricingListResponse>('/admin/billing/openstack-pricing');
  }

  // ---- Teaching ----

  listTeachingClasses(query?: TeachingListQuery & { status?: string }) {
    return this.get<unknown>('/admin/teaching/classes', pickTruthyQuery(query, ['search', 'status', 'page', 'pageSize']));
  }

  listTeachingLearners(query?: TeachingListQuery & { classId?: string; status?: string }) {
    return this.get<unknown>('/admin/teaching/learners', pickTruthyQuery(query, ['classId', 'search', 'status', 'page', 'pageSize']));
  }

  listTeachingQuestions(query?: TeachingListQuery & { type?: string; visibility?: string }) {
    return this.get<unknown>('/admin/teaching/theory/questions', pickTruthyQuery(query, ['search', 'type', 'visibility', 'page', 'pageSize']));
  }

  listTeachingPapers(query?: TeachingListQuery & { visibility?: string }) {
    return this.get<unknown>('/admin/teaching/theory/papers', pickTruthyQuery(query, ['search', 'visibility', 'page', 'pageSize']));
  }

  listTeachingTasks(query?: TeachingListQuery & { classId?: string; kind?: string }) {
    return this.get<unknown>('/admin/teaching/theory/tasks', pickTruthyQuery(query, ['classId', 'search', 'kind', 'page', 'pageSize']));
  }

  listTeachingInstances(mode: 'single' | 'range', query?: TeachingListQuery & { classId?: string }) {
    return this.get<unknown>(`/admin/teaching/instances/${mode}`, pickTruthyQuery(query, ['classId', 'search', 'page', 'pageSize']));
  }

  // ---- Billing ----

  getBillingSummary(input: BillingWindowInput = {}) {
    return this.get<BillingSummary>('/admin/billing/summary', pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  listBillingEntries(input: BillingEntriesInput = {}) {
    return this.get<Record<string, unknown>>('/admin/billing/entries', pickBillingQuery(input, BILLING_ENTRIES_KEYS));
  }

  getBillingEntryDetail(entryId: string, input: BillingDateRange = {}) {
    return this.get<Record<string, unknown>>(`/admin/billing/entries/${seg(entryId)}`, pickBillingQuery(input, BILLING_DATE_KEYS));
  }

  diagnoseBillingMonth(input: { billingCycle: string; ledgerIds: string[] }) {
    return this.get<Record<string, unknown>>('/admin/billing/diagnostics/monthly', {
      billingCycle: input.billingCycle,
      ledgerIds: input.ledgerIds.join(','),
    });
  }

  listBillingUsers(input: BillingWindowInput = {}) {
    return this.get<PaginatedResult<BillingUserSummary>>('/admin/billing/users', pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  getBillingUserSummary(userId: string, input: BillingWindowInput = {}) {
    return this.get<BillingUserSummary>(`/admin/billing/users/${seg(userId)}`, pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  listBillingUserGroups(input: BillingGroupInput = {}) {
    return this.get<PaginatedResult<BillingLaunchGroup>>('/admin/billing/user-groups', pickBillingQuery(input, BILLING_GROUP_KEYS));
  }

  listBillingPlatformGroups(input: BillingWindowInput = {}) {
    return this.get<PaginatedResult<BillingLaunchGroup>>('/admin/billing/platform/groups', pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  listBillingUserItems(userId: string, input: BillingWindowInput = {}) {
    return this.get<BillingLineItem[]>(`/admin/billing/users/${seg(userId)}/items`, pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  listBillingPlatformItems(input: BillingWindowInput = {}) {
    return this.get<BillingLineItem[]>('/admin/billing/platform/items', pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  listBillingAnomalies(input: BillingWindowInput = {}) {
    return this.get<BillingAnomaly[]>('/admin/billing/anomalies', pickBillingQuery(input, BILLING_WINDOW_KEYS));
  }

  syncBilling(input: BillingDateRange = {}) {
    return this.post<BillingSyncResult>('/admin/billing/sync', input);
  }

  listOssBillingBindings() {
    return this.get<OssBillingBinding[]>('/admin/billing/oss-binding');
  }

  bindOssBilling(payload: BindOssBillingInput, operation?: OperationRequest) {
    return this.post<OssBillingBinding>('/admin/billing/oss-binding', payload, operation);
  }

  createDedicatedOssBucket(payload: { dedicated: true }, operation?: OperationRequest) {
    return this.post<OssBillingBinding>('/admin/billing/oss-binding/create', payload, operation);
  }

  endOssBillingBinding(ledgerId: string, operation?: OperationRequest) {
    return this.post<OssBillingBinding>(`/admin/billing/oss-binding/${seg(ledgerId)}/end`, {}, operation);
  }

  exportPlatformBillingCsv(input: BillingDateRange = {}) {
    return this.requestText(withQuery('/admin/billing/export/platform.csv', pickBillingQuery(input, BILLING_DATE_KEYS)));
  }

  exportBillingUsersCsv(input: BillingDateRange = {}) {
    return this.requestText(withQuery('/admin/billing/export/users.csv', pickBillingQuery(input, BILLING_DATE_KEYS)));
  }

  exportBillingUserItemsCsv(userId: string, input: BillingDateRange = {}) {
    return this.requestText(withQuery(`/admin/billing/export/users/${seg(userId)}.csv`, pickBillingQuery(input, BILLING_DATE_KEYS)));
  }

  // ---- HTTP Transport Helpers ----

  private get<T>(path: string, query?: Record<string, QueryValue>) {
    return this.request<T>(withQuery(path, query));
  }

  private async getOrNull<T>(path: string): Promise<T | null> {
    try {
      return await this.request<T>(path);
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 404) return null;
      throw error;
    }
  }

  private post<T>(path: string, body?: unknown, operation?: OperationRequest, signal?: AbortSignal) {
    return this.request<T>(path, {
      method: 'POST',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      operation,
      signal,
    });
  }

  private put<T>(path: string, body: unknown, operation?: OperationRequest) {
    return this.request<T>(path, { method: 'PUT', body: JSON.stringify(body), operation });
  }

  private patch<T>(path: string, body: unknown, operation?: OperationRequest) {
    return this.request<T>(path, { method: 'PATCH', body: JSON.stringify(body), operation });
  }

  private del<T>(path: string, operation?: OperationRequest) {
    return this.request<T>(path, { method: 'DELETE', operation });
  }

  private async send(path: string, init?: RequestInitOptions): Promise<Response> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init?.method ?? 'GET',
      headers: this.buildHeaders(init?.operation),
      body: init?.body,
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    if (response.ok) return response;

    let details: unknown = null;
    try {
      details = await response.json();
    } catch {
      details = await response.text().catch(() => null);
    }
    const message =
      details && typeof details === 'object' && 'message' in details && typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message
        : `Platform API request failed with status ${response.status}`;
    throw new PlatformApiError(response.status, message, details);
  }

  private async request<T>(path: string, init?: RequestInitOptions): Promise<T> {
    const response = await this.send(path, init);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text.trim()) return undefined as T;
    return unwrapConfirmedOperationResult(JSON.parse(text)) as T;
  }

  private async requestText(path: string): Promise<string> {
    const response = await this.send(path);
    return response.text();
  }

  private buildHeaders(operation?: OperationRequest) {
    return {
      Authorization: `Bearer ${this.token}`,
      ...(this.cloudWorkspaceId ? { 'x-cloud-workspace-id': this.cloudWorkspaceId } : {}),
      'Content-Type': 'application/json',
      ...(operation?.idempotencyKey ? { 'x-idempotency-key': operation.idempotencyKey } : {}),
      ...(operation?.confirmationId ? { 'x-confirmation-id': operation.confirmationId } : {}),
    };
  }
}

function unwrapConfirmedOperationResult(value: unknown): unknown {
  let current = value;
  let unwrappedOperation = false;
  let replayId: string | undefined;

  // Confirmed MCP writes include operation metadata around the business response.
  while (
    current &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    'operationId' in current &&
    typeof current.operationId === 'string' &&
    'result' in current &&
    (current as { result?: unknown }).result !== null
  ) {
    if ('status' in current && 'errorCode' in current) replayId = current.operationId;
    current = (current as { result: unknown }).result;
    unwrappedOperation = true;
  }

  while (
    unwrappedOperation &&
    current &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    Object.keys(current).length === 1 &&
    'result' in current &&
    (current as { result?: unknown }).result !== null
  ) {
    current = (current as { result: unknown }).result;
  }

  if (replayId && current && typeof current === 'object' && 'jobId' in current && typeof current.jobId === 'string') {
    return { ...current, operationId: replayId };
  }
  return current;
}

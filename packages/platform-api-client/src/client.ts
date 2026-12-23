import type { ResourceAlert, ResourceAlertStatus, ResourcePatrol, ResourceReclaimPreview, ResourceReclaimResult } from './resource-alerts';
import type {
  AdminUser,
  BillingAnomaly,
  BillingEntriesInput,
  BillingGroupInput,
  BillingLaunchGroup,
  BillingLineItem,
  BillingSummary,
  BillingSyncResult,
  BillingUserSummary,
  BillingWindowInput,
  BindOssBillingInput,
  OssBillingBinding,
  CloudConfigSnapshot,
  CloudAccountContext,
  SaveTencentCloudAccountInput,
  SaveCloudAccountInput,
  CloudWorkspaceView,
  CloudAccountRemovalResult,
  TencentCloudRegionsInput,
  TencentCloudRegionsPayload,
  TencentCloudImagesInput,
  TencentCloudImagesPayload,
  CollectPlatformImageInput,
  CreateRangeTemplateInput,
  SaveRangeInstanceAsTemplateInput,
  RangeInstanceChangePreview,
  SaveRangeInstanceAsTemplateResult,
  CreateAdminUserInput,
  GetRangeInstanceOptions,
  InstanceMode,
  InstanceTypeAvailabilitySnapshot,
  InstanceView,
  InstanceOwnerFilter,
  InstanceSource,
  ImageCatalogScope,
  ImageCatalogScopePayload,
  ImageImportJob,
  ImageImportJobListPayload,
  LaunchRangeInput,
  LaunchSingleInstancesInput,
  OperationRequest,
  SingleTimingAction,
  PaginatedResult,
  PlatformApiClientLike,
  PlatformApiClientOptions,
  PlatformImageAsset,
  PlatformContainerImage,
  AcrImageCatalog,
  MogongContainerPreview,
  MogongContainerCollectResult,
  PlatformImageTag,
  PlatformImageView,
  ProvisionJob,
  RangeAccessPayload,
  RangeInstance,
  RangeInstanceNodeActionPayload,
  RangeNodeResetPreview,
  RangeTemplate,
  RangeTemplateView,
  ResetAdminUserPasswordInput,
  SingleInstanceActionPayload,
  SingleInstanceListPayload,
  SaveRangeInstanceDraftInput,
  SaveRangeTemplateTopologyInput,
  SingleInstanceCloudResourceStatus,
  UpdateAdminUserRoleInput,
  UpdateAdminUserStatusInput,
  UpdateRangeTemplateInput,
  OpenStackConnectionTestInput,
  OpenStackConnectionTestResult,
  OpenStackDiscoverInput,
  OpenStackDiscoveryPayload,
  OpenStackPricingListResponse,
  CreateOpenStackPricingVersionInput,
  OpenStackPricingVersion,
  OpenStackContainerImage,
  OpenStackContainerImageListResponse,
  OpenStackRegistryTestInput,
  OpenStackRegistryTestResult,
  RegisterOpenStackContainerImageInput,
} from './types';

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
  async listPlatformContainerImages() {
    return (await this.request<{ items: PlatformContainerImage[] }>('/admin/platform-container-images')).items;
  }
  listAcrImageCatalog(filters: { page?: number; pageSize?: 20 | 50 | 100; search?: string } = {}) {
    const query = new URLSearchParams();
    if (filters.page !== undefined) query.set('page', String(filters.page));
    if (filters.pageSize !== undefined) query.set('pageSize', String(filters.pageSize));
    if (filters.search) query.set('search', filters.search);
    return this.request<AcrImageCatalog>(`/admin/image-catalog/acr${query.size ? '?' + query : ''}`);
  }
  syncAcrImageCatalog() {
    return this.request<{ state: 'running' }>('/admin/image-catalog/acr/sync', { method: 'POST' });
  }
  previewMogongContainers() {
    return this.request<MogongContainerPreview>('/admin/image-catalog/mogong/containers/preview');
  }
  collectMogongContainers(catalogDigest: string, operation?: OperationRequest) {
    return this.request<MogongContainerCollectResult>('/admin/image-catalog/mogong/containers/collect-all', {
      method: 'POST', body: JSON.stringify({ catalogDigest }), operation,
    });
  }
  getResourcePatrol() { return this.request<ResourcePatrol>('/admin/resource-alerts/patrol'); }
  setResourcePatrolManager(managerUserId?: string) {
    return this.request<ResourcePatrol>('/admin/resource-alerts/patrol', { method: 'POST', body: JSON.stringify({ managerUserId }) });
  }
  listResourceAlerts(status?: ResourceAlertStatus) {
    return this.request<ResourceAlert[]>(`/admin/resource-alerts${status ? `?status=${encodeURIComponent(status)}` : ''}`);
  }
  previewResourceReclaim(alertId: string) {
    return this.request<ResourceReclaimPreview>(`/admin/resource-alerts/${encodeURIComponent(alertId)}/preview`);
  }
  reclaimResourceAlert(alertId: string, planDigest: string, operation: OperationRequest) {
    return this.request<ResourceReclaimResult>(`/admin/resource-alerts/${encodeURIComponent(alertId)}/reclaim`,
      { method: 'POST', body: JSON.stringify({ planDigest }), operation });
  }
  renameTeachingLearner(userId: string, displayName: string) {
    return this.request<Record<string, unknown>>(`/admin/teaching/learners/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ displayName }),
    });
  }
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

  listRangeTemplates(view: RangeTemplateView = 'platform') {
    return this.request<RangeTemplate[]>(`/admin/scenarios?view=${encodeURIComponent(view)}`);
  }

  async getRangeTemplate(id: string) {
    try {
      return await this.request<RangeTemplate>(`/admin/scenarios/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 404) {
        return null;
      }

      throw error;
    }
  }

  createRangeTemplate(payload: CreateRangeTemplateInput, operation?: OperationRequest) {
    return this.request<RangeTemplate>('/admin/scenarios', {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  updateRangeTemplate(id: string, payload: UpdateRangeTemplateInput, operation?: OperationRequest) {
    return this.request<RangeTemplate>(`/admin/scenarios/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
      operation,
    });
  }

  cloneRangeTemplate(id: string, operation?: OperationRequest) {
    return this.templateAction<RangeTemplate>(id, 'clone', operation);
  }

  saveRangeTemplateTopology(id: string, payload: SaveRangeTemplateTopologyInput, operation?: OperationRequest) {
    return this.request<RangeTemplate>(`/admin/scenarios/${encodeURIComponent(id)}/validate-and-save`, {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  publishRangeTemplate(id: string, expectedRevision: number, operation?: OperationRequest) {
    return this.templateRevisionAction(id, 'share', expectedRevision, operation);
  }

  returnRangeTemplateToPrivate(id: string, expectedRevision: number, operation?: OperationRequest) {
    return this.templateRevisionAction(id, 'unshare', expectedRevision, operation);
  }

  async removeRangeTemplate(id: string, operation?: OperationRequest) {
    await this.request<void>(`/admin/scenarios/${encodeURIComponent(id)}`, { method: 'DELETE', operation });
  }

  async listPlatformImages(view: PlatformImageView = 'platform') {
    const result = await this.request<{ items: PlatformImageAsset[] }>(`/admin/platform-images?view=${encodeURIComponent(view)}`);
    return result.items;
  }

  async listPlatformImageTags() {
    const result = await this.request<{ items: PlatformImageTag[] }>('/admin/platform-image-tags');
    return result.items;
  }

  createPlatformImageTag(name: string, operation?: OperationRequest) {
    return this.request<PlatformImageTag>('/admin/platform-image-tags', { method: 'POST', body: JSON.stringify({ name }), operation });
  }

  deletePlatformImageTag(id: string, operation?: OperationRequest) {
    return this.request<{ removed: boolean; platformImageTagId: string }>(`/admin/platform-image-tags/${encodeURIComponent(id)}`, { method: 'DELETE', operation });
  }

  setPlatformImageTags(id: string, tagIds: string[], operation?: OperationRequest) {
    return this.request<PlatformImageAsset>(`/admin/platform-images/${encodeURIComponent(id)}/tags`, { method: 'PUT', body: JSON.stringify({ tagIds }), operation });
  }

  collectPlatformImage(payload: CollectPlatformImageInput, operation?: OperationRequest) {
    return this.request<PlatformImageAsset>('/admin/platform-images', {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  renamePlatformImage(id: string, displayName: string, operation?: OperationRequest) {
    return this.request<PlatformImageAsset>(`/admin/platform-images/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ displayName }),
      operation,
    });
  }

  publishPlatformImage(id: string, operation?: OperationRequest) {
    return this.request<PlatformImageAsset>(`/admin/platform-images/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  unpublishPlatformImage(id: string, operation?: OperationRequest) {
    return this.request<PlatformImageAsset>(`/admin/platform-images/${encodeURIComponent(id)}/unpublish`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  deleteOwnedPlatformImage(id: string, operation?: OperationRequest) {
    return this.request<{ removed: boolean; snapshotId: string }>(`/admin/platform-images/${encodeURIComponent(id)}/cloud-image`, {
      method: 'DELETE',
      operation,
    });
  }

  async removePlatformImage(id: string, operation?: OperationRequest) {
    await this.request<void>(`/admin/platform-images/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      operation,
    });
  }

  listImageCatalog(scope: ImageCatalogScope) {
    return this.request<ImageCatalogScopePayload>(`/admin/image-catalog/${scope}`);
  }

  syncImageCatalog(scope: ImageCatalogScope) {
    return this.request<ImageCatalogScopePayload>(`/admin/image-catalog/${scope}/sync`, {
      method: 'POST',
      body: '{}',
    });
  }

  async removeCustomImageSnapshot(snapshotId: string, options?: { deleteOwnedSnapshots?: boolean }, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/image-catalog/custom/${encodeURIComponent(snapshotId)}${options?.deleteOwnedSnapshots ? '?deleteOwnedSnapshots=true' : ''}`, {
      method: 'DELETE',
      operation,
    });
  }

  listImageImportJobs() {
    return this.request<ImageImportJobListPayload>('/admin/image-imports');
  }

  retryImageImport(id: string) {
    return this.request<ImageImportJob>(`/admin/image-imports/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: '{}',
    });
  }

  listRangeInstances(view: InstanceView = 'active', owner?: InstanceOwnerFilter, source?: InstanceSource) {
    const query = new URLSearchParams({ view });
    if (owner) query.set('owner', owner);
    if (source) query.set('source', source);
    return this.request<RangeInstance[]>(`/admin/ranges?${query}`);
  }

  getRangeInstance(id: string, options?: GetRangeInstanceOptions) {
    const query = options?.includeNetworkDiagnostics === true ? '?includeNetworkDiagnostics=true' : '';
    return this.request<RangeInstance>(`/admin/ranges/${encodeURIComponent(id)}${query}`);
  }

  validateRangeInstanceNodePackImage(rangeInstanceId: string, nodeId: string, payload: Pick<RangeInstanceNodeActionPayload, 'displayName' | 'description'>) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(rangeInstanceId)}/nodes/${encodeURIComponent(nodeId)}/pack-image-validation`, {
      method: 'POST', body: JSON.stringify(payload),
    });
  }

  async getRangeInstanceAccess(id: string): Promise<RangeAccessPayload> {
    return this.request<RangeAccessPayload>(`/admin/ranges/${encodeURIComponent(id)}/access`);
  }

  saveRangeInstanceAsTemplate(id: string, payload: SaveRangeInstanceAsTemplateInput, operation: OperationRequest & { idempotencyKey: string }) {
    return this.request<SaveRangeInstanceAsTemplateResult>(`/admin/ranges/${encodeURIComponent(id)}/templates`, {
      method: 'POST', body: JSON.stringify(payload), operation,
    });
  }

  saveRangeInstanceDraft(id: string, payload: SaveRangeInstanceDraftInput, operation?: OperationRequest) {
    return this.request<RangeInstance>(`/admin/ranges/${encodeURIComponent(id)}/draft`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
      operation,
    });
  }

  discardRangeInstanceDraft(id: string, expectedDraftRevision: number) {
    return this.request<RangeInstance>(`/admin/ranges/${encodeURIComponent(id)}/draft?expectedDraftRevision=${encodeURIComponent(expectedDraftRevision)}`, { method: 'DELETE' });
  }

  previewRangeInstanceDraft(id: string, expectedDraftRevision: number) {
    return this.request<RangeInstanceChangePreview>(`/admin/ranges/${encodeURIComponent(id)}/preview`, { method: 'POST', body: JSON.stringify({ expectedDraftRevision }) });
  }

  applyRangeInstanceDraft(id: string, expectedDraftRevision: number, previewToken: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(id)}/apply`, {
      method: 'POST',
      body: JSON.stringify({ expectedDraftRevision, previewToken }),
      operation,
    });
  }

  syncRangeInstanceTemplate(
    id: string,
    expectedDraftRevision: number,
    expectedTemplateRevision: number,
    operation?: OperationRequest,
  ) {
    return this.request<RangeTemplate>(`/admin/ranges/${encodeURIComponent(id)}/sync-template`, {
      method: 'POST',
      body: JSON.stringify({ expectedDraftRevision, expectedTemplateRevision }),
      operation,
    });
  }

  retryRangeInstance(id: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  runRangeInstanceNodeAction(
    rangeInstanceId: string,
    nodeId: string,
    action: 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns' | 'apply-dns' | 'reset',
    payload: RangeInstanceNodeActionPayload = {},
    operation?: OperationRequest,
  ) {
    return this.request<Record<string, unknown>>(
      `/admin/ranges/${encodeURIComponent(rangeInstanceId)}/nodes/${encodeURIComponent(nodeId)}/actions/${action}`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        operation,
        ...(action === 'verify-dns' ? { signal: AbortSignal.timeout(180_000) } : {}),
        ...(action === 'apply-dns' ? { signal: AbortSignal.timeout(240_000) } : {}),
      },
    );
  }

  previewRangeInstanceNodeReset(rangeInstanceId:string,nodeId:string) {
    return this.request<RangeNodeResetPreview>(`/admin/ranges/${encodeURIComponent(rangeInstanceId)}/nodes/${encodeURIComponent(nodeId)}/reset-preview`);
  }

  listSingleInstanceNetworks() {return this.request<Record<string,unknown>[]>('/admin/instances/networks');}
  createSingleInstanceNetwork(operation?:OperationRequest) {return this.request<Record<string,unknown>>('/admin/instances/networks/ensure',{method:'POST',body:'{}',operation});}
  registerSingleInstanceNetworkCleanup(id:string,payload:{runId:string;createdAfter:string;ownerUserIds:string[]}) {return this.request<Record<string,unknown>>(`/admin/instances/networks/${encodeURIComponent(id)}/register-cleanup`,{method:'POST',body:JSON.stringify(payload)});}
  destroySingleInstanceNetwork(id:string,cleanupRunId:string,operation?:OperationRequest) {
    return this.request<Record<string,unknown>>(`/admin/instances/networks/${encodeURIComponent(id)}/destroy`,{method:'POST',body:JSON.stringify({cleanupRunId}),operation});
  }

  listSingleInstances(view: InstanceView = 'active', owner?: InstanceOwnerFilter, source?: InstanceSource) {
    const query = new URLSearchParams({ view });
    if (owner) query.set('owner', owner);
    if (source) query.set('source', source);
    return this.request<SingleInstanceListPayload>(`/admin/instances?${query}`);
  }

  async getSingleInstance(id: string) {
    try { return await this.request<RangeInstance>(`/admin/instances/${encodeURIComponent(id)}`); }
    catch (error) { if (error instanceof PlatformApiError && error.status === 404) return null; throw error; }
  }

  getSingleInstanceCloudResourceStatus(id: string): Promise<SingleInstanceCloudResourceStatus> {
    return this.request<SingleInstanceCloudResourceStatus>(
      `/admin/instances/${encodeURIComponent(id)}/cloud-resource-status`,
    );
  }

  async getSingleInstanceAccess(id: string): Promise<RangeAccessPayload> {
    return this.request<RangeAccessPayload>(`/admin/instances/${encodeURIComponent(id)}/access`);
  }

  getInstanceTypeAvailability(cpu: number, memory: number) {
    return this.request<InstanceTypeAvailabilitySnapshot>(
      `/admin/system-config/instance-type-availability?cpu=${encodeURIComponent(cpu)}&memory=${encodeURIComponent(memory)}`,
    );
  }

  listProvisionJobs(instanceMode?: InstanceMode) {
    const query = instanceMode ? `?instanceMode=${encodeURIComponent(instanceMode)}` : '';
    return this.request<ProvisionJob[]>(`/admin/provision-jobs${query}`);
  }

  getProvisionJob(id: string, options?: { includeEvidence?: boolean; includeCloudEvents?: boolean; cloudResourceIds?: string[] }) {
    const query = new URLSearchParams();
    if (options?.includeEvidence !== undefined) query.set('includeEvidence', String(options.includeEvidence));
    if (options?.includeCloudEvents !== undefined) query.set('includeCloudEvents', String(options.includeCloudEvents));
    if (options?.cloudResourceIds !== undefined) query.set('cloudResourceIds', options.cloudResourceIds.join(','));
    return this.request<ProvisionJob>(`/admin/provision-jobs/${encodeURIComponent(id)}${query.size ? '?' + query : ''}`);
  }

  fetchCloudConfig() {
    return this.request<CloudConfigSnapshot>('/admin/system-config');
  }

  getMcpConfig() {
    return this.request<import('./mcp-management').McpManagementConfigView>('/admin/mcp/config');
  }

  getMcpStatus() {
    return this.request<{ enabled: boolean; serviceStatus: import('./mcp-management').McpServiceHealthStatus; updatedAt: string | null }>('/admin/mcp/status');
  }

  getMcpTools() {
    return this.request<{ enabled: boolean; canManage: boolean; summary: import('./mcp-management').McpManagementConfigView['summary']; groups: import('./mcp-management').McpToolGroupSummary[]; tools: import('./mcp-management').McpToolStateItem[] }>('/admin/mcp/tools');
  }

  getMcpRuntimePolicy() {
    return this.request<import('./mcp-management').McpRuntimePolicySnapshot>('/admin/mcp/runtime-policy');
  }

  updateMcpConfig(payload: import('./mcp-management').UpdateMcpConfigInput) {
    return this.request<import('./mcp-management').McpManagementConfigView>('/admin/mcp/config', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  listTeachingClasses(query?: { search?: string; status?: string; page?: number; pageSize?: number }) {
    const params = new URLSearchParams();
    if (query?.search) params.set('search', query.search);
    if (query?.status) params.set('status', query.status);
    if (query?.page) params.set('page', String(query.page));
    if (query?.pageSize) params.set('pageSize', String(query.pageSize));
    return this.request<unknown>(`/admin/teaching/classes${params.size ? `?${params}` : ''}`);
  }

  listTeachingLearners(query?: { classId?: string; search?: string; status?: string; page?: number; pageSize?: number }) {
    const params = new URLSearchParams();
    if (query?.classId) params.set('classId', query.classId);
    if (query?.search) params.set('search', query.search);
    if (query?.status) params.set('status', query.status);
    if (query?.page) params.set('page', String(query.page));
    if (query?.pageSize) params.set('pageSize', String(query.pageSize));
    return this.request<unknown>(`/admin/teaching/learners${params.size ? `?${params}` : ''}`);
  }

  listTeachingQuestions(query?: { search?: string; type?: string; visibility?: string; page?: number; pageSize?: number }) {
    const params = new URLSearchParams();
    if (query?.search) params.set('search', query.search);
    if (query?.type) params.set('type', query.type);
    if (query?.visibility) params.set('visibility', query.visibility);
    if (query?.page) params.set('page', String(query.page));
    if (query?.pageSize) params.set('pageSize', String(query.pageSize));
    return this.request<unknown>(`/admin/teaching/theory/questions${params.size ? `?${params}` : ''}`);
  }

  listTeachingPapers(query?: { search?: string; visibility?: string; page?: number; pageSize?: number }) {
    const params = new URLSearchParams();
    if (query?.search) params.set('search', query.search);
    if (query?.visibility) params.set('visibility', query.visibility);
    if (query?.page) params.set('page', String(query.page));
    if (query?.pageSize) params.set('pageSize', String(query.pageSize));
    return this.request<unknown>(`/admin/teaching/theory/papers${params.size ? `?${params}` : ''}`);
  }

  listTeachingTasks(query?: { classId?: string; search?: string; kind?: string; page?: number; pageSize?: number }) {
    const params = new URLSearchParams();
    if (query?.classId) params.set('classId', query.classId);
    if (query?.search) params.set('search', query.search);
    if (query?.kind) params.set('kind', query.kind);
    if (query?.page) params.set('page', String(query.page));
    if (query?.pageSize) params.set('pageSize', String(query.pageSize));
    return this.request<unknown>(`/admin/teaching/theory/tasks${params.size ? `?${params}` : ''}`);
  }

  listTeachingInstances(mode: 'single' | 'range', query?: { classId?: string; search?: string; page?: number; pageSize?: number }) {
    const params = new URLSearchParams();
    if (query?.classId) params.set('classId', query.classId);
    if (query?.search) params.set('search', query.search);
    if (query?.page) params.set('page', String(query.page));
    if (query?.pageSize) params.set('pageSize', String(query.pageSize));
    return this.request<unknown>(`/admin/teaching/instances/${mode}${params.size ? `?${params}` : ''}`);
  }

  listCloudAccountContexts(includeInactive = false) {
    return this.request<CloudAccountContext[]>(`/admin/cloud-contexts${includeInactive ? '?includeInactive=true' : ''}`);
  }

  saveTencentCloudAccount(payload: SaveTencentCloudAccountInput, operation?: OperationRequest) {
    return this.request<CloudAccountContext>('/admin/cloud-contexts', { method: 'POST', body: JSON.stringify(payload), operation });
  }

  saveCloudAccountBinding(payload: SaveCloudAccountInput, operation?: OperationRequest) {
    return this.request<CloudAccountContext>('/admin/cloud-contexts', { method: 'POST', body: JSON.stringify(payload), operation });
  }

  listCloudWorkspaces() { return this.request<CloudWorkspaceView[]>('/admin/cloud-workspaces'); }
  getCurrentCloudWorkspace() { return this.request<CloudWorkspaceView | null>('/admin/cloud-workspaces/current'); }
  switchCloudWorkspace(id: string) {
    return this.request<CloudWorkspaceView>(`/admin/cloud-workspaces/${encodeURIComponent(id)}/switch`, { method: 'POST', body: '{}' });
  }
  deleteCloudWorkspace(id: string, operation?: OperationRequest) {
    return this.request<CloudAccountRemovalResult>(`/admin/cloud-workspaces/${encodeURIComponent(id)}`, { method: 'DELETE', operation });
  }

  discoverTencentCloudRegions(payload: TencentCloudRegionsInput) {
    return this.request<TencentCloudRegionsPayload>('/admin/tencent-cloud/regions/query', { method: 'POST', body: JSON.stringify(payload) });
  }

  listTencentCloudImages(input: TencentCloudImagesInput) {
    const params = new URLSearchParams({ scope: input.scope });
    if (input.offset !== undefined) params.set('offset', String(input.offset));
    if (input.limit !== undefined) params.set('limit', String(input.limit));
    return this.request<TencentCloudImagesPayload>(`/admin/tencent-cloud/contexts/${encodeURIComponent(input.cloudAccountContextId)}/images?${params}`);
  }

  testOpenStackConnection(payload: OpenStackConnectionTestInput) {
    return this.request<OpenStackConnectionTestResult>('/admin/openstack/test-connection', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  testSavedOpenStackConnection(contextId: string) {
    return this.request<OpenStackConnectionTestResult>(
      `/admin/openstack/contexts/${encodeURIComponent(contextId)}/test-connection`,
      { method: 'POST' },
    );
  }

  testOpenStackRegistryConnection(payload: OpenStackRegistryTestInput) {
    return this.request<OpenStackRegistryTestResult>('/admin/openstack/test-registry', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  discoverOpenStackResources(payload: OpenStackDiscoverInput) {
    return this.request<OpenStackDiscoveryPayload>('/admin/openstack/discover', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getOpenStackPricing() {
    return this.request<OpenStackPricingListResponse>('/admin/billing/openstack-pricing');
  }

  createOpenStackPricingVersion(
    payload: CreateOpenStackPricingVersionInput,
    operation?: OperationRequest,
  ) {
    return this.request<OpenStackPricingVersion>('/admin/billing/openstack-pricing', {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  listOpenStackContainerImages(search?: string) {
    const query = search ? `?search=${encodeURIComponent(search)}` : '';
    return this.request<OpenStackContainerImageListResponse>(
      `/admin/openstack/container-images${query}`,
    );
  }

  syncOpenStackContainerImages(registryUrl?: string) {
    return this.request<{
      registryUrl: string;
      repositoriesScanned: number;
      syncedCount: number;
      items: OpenStackContainerImage[];
    }>('/admin/openstack/container-images/sync', {
      method: 'POST',
      body: JSON.stringify(registryUrl ? { registryUrl } : {}),
    });
  }

  registerOpenStackContainerImage(payload: RegisterOpenStackContainerImageInput) {
    return this.request<OpenStackContainerImage>('/admin/openstack/container-images', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  deleteOpenStackContainerImage(id: string, deleteFromRegistry = false) {
    const query = deleteFromRegistry ? '?deleteFromRegistry=true' : '';
    return this.request<{
      removed: boolean;
      id: string;
      imageReference: string;
      deletedFromRegistry: boolean;
    }>(`/admin/openstack/container-images/${encodeURIComponent(id)}${query}`, {
      method: 'DELETE',
    });
  }

  listOpenStackContainerHosts(poolId?: string) {
    const query = poolId ? `?poolId=${encodeURIComponent(poolId)}` : '';
    return this.request<{ stats: Record<string, unknown>; hosts: Record<string, unknown>[] }>(
      `/admin/openstack/containers/hosts${query}`,
    );
  }

  listOpenStackContainerLeases(includeReleased = false) {
    const query = includeReleased ? '?includeReleased=true' : '';
    return this.request<{ items: Record<string, unknown>[] }>(
      `/admin/openstack/containers/leases${query}`,
    );
  }

  listOpenStackPortMappings(query?: {
    resourceType?: import('./types').PlatformPortMappingResourceType;
    resourceId?: string;
  }) {
    const params = new URLSearchParams();
    if (query?.resourceType) params.set('resourceType', query.resourceType);
    if (query?.resourceId) params.set('resourceId', query.resourceId);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return this.request<{
      targetAccessMode: import('./types').OpenStackTargetAccessMode;
      items: import('./types').PlatformAccessEntry[];
    }>(`/admin/openstack/port-mappings${suffix}`);
  }

  createOpenStackPortMapping(payload: import('./types').CreatePlatformPortMappingInput) {
    return this.request<import('./types').PlatformAccessEntry>('/admin/openstack/port-mappings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  deleteOpenStackPortMapping(id: string) {
    return this.request<{ ok: true; id: string; released: boolean }>(
      `/admin/openstack/port-mappings/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  getCloudAccountInstanceTypeAvailability(id: string, cpu: number, memory: number) {
    return this.request<InstanceTypeAvailabilitySnapshot>(`/admin/cloud-contexts/${encodeURIComponent(id)}/instance-type-availability?${new URLSearchParams({ cpu: String(cpu), memory: String(memory) })}`);
  }

  saveCloudConfig(payload: CloudConfigSnapshot, operation?: OperationRequest) {
    return this.request<CloudConfigSnapshot>('/admin/system-config', {
      method: 'PATCH',
      body: JSON.stringify(payload),
      operation,
    });
  }

  getBillingSummary(input: BillingWindowInput = {}) {
    return this.request<BillingSummary>(this.billingPath('summary', input));
  }
  listBillingEntries(input: BillingEntriesInput = {}) {
    return this.request<Record<string, unknown>>(this.billingPath('entries', input));
  }
  getBillingEntryDetail(entryId: string, input: Pick<BillingWindowInput, 'startAt' | 'endAt'> = {}) {
    return this.request<Record<string, unknown>>(this.billingPath(`entries/${encodeURIComponent(entryId)}`, input));
  }

  diagnoseBillingMonth(input: { billingCycle: string; ledgerIds: string[] }) {
    const query = new URLSearchParams({ billingCycle: input.billingCycle, ledgerIds: input.ledgerIds.join(',') });
    return this.request<Record<string, unknown>>(`/admin/billing/diagnostics/monthly?${query}`);
  }

  listBillingUsers(input: BillingWindowInput = {}) {
    return this.request<PaginatedResult<BillingUserSummary>>(this.billingPath('users', input));
  }

  getBillingUserSummary(userId: string, input: BillingWindowInput = {}) {
    return this.request<BillingUserSummary>(this.billingPath(`users/${encodeURIComponent(userId)}`, input));
  }

  listBillingUserGroups(input: BillingGroupInput = {}) {
    return this.request<PaginatedResult<BillingLaunchGroup>>(this.billingPath('user-groups', input));
  }

  listBillingPlatformGroups(input: BillingWindowInput = {}) {
    return this.request<PaginatedResult<BillingLaunchGroup>>(this.billingPath('platform/groups', input));
  }

  listBillingUserItems(userId: string, input: BillingWindowInput = {}) {
    return this.request<BillingLineItem[]>(this.billingPath(`users/${encodeURIComponent(userId)}/items`, input));
  }

  listBillingPlatformItems(input: BillingWindowInput = {}) {
    return this.request<BillingLineItem[]>(this.billingPath('platform/items', input));
  }

  listBillingAnomalies(input: BillingWindowInput = {}) {
    return this.request<BillingAnomaly[]>(this.billingPath('anomalies', input));
  }

  syncBilling(input: Pick<BillingWindowInput, 'startAt' | 'endAt'> = {}) {
    return this.request<BillingSyncResult>('/admin/billing/sync', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  listOssBillingBindings() { return this.request<OssBillingBinding[]>('/admin/billing/oss-binding'); }

  bindOssBilling(payload: BindOssBillingInput, operation?: OperationRequest) {
    return this.request<OssBillingBinding>('/admin/billing/oss-binding', { method: 'POST', body: JSON.stringify(payload), operation });
  }

  createDedicatedOssBucket(payload: { dedicated: true }, operation?: OperationRequest) {
    return this.request<OssBillingBinding>('/admin/billing/oss-binding/create', { method: 'POST', body: JSON.stringify(payload), operation });
  }

  endOssBillingBinding(ledgerId: string, operation?: OperationRequest) {
    return this.request<OssBillingBinding>(`/admin/billing/oss-binding/${encodeURIComponent(ledgerId)}/end`, { method: 'POST', body: '{}', operation });
  }

  exportPlatformBillingCsv(input: Pick<BillingWindowInput, 'startAt' | 'endAt'> = {}) {
    return this.requestText(this.billingPath('export/platform.csv', input));
  }

  exportBillingUsersCsv(input: Pick<BillingWindowInput, 'startAt' | 'endAt'> = {}) {
    return this.requestText(this.billingPath('export/users.csv', input));
  }

  exportBillingUserItemsCsv(userId: string, input: Pick<BillingWindowInput, 'startAt' | 'endAt'> = {}) {
    return this.requestText(this.billingPath(`export/users/${encodeURIComponent(userId)}.csv`, input));
  }

  listAdminUsers() {
    return this.request<AdminUser[]>('/admin/users');
  }

  createAdminUser(payload: CreateAdminUserInput, operation?: OperationRequest) {
    return this.request<AdminUser>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  updateAdminUserRole(id: string, payload: UpdateAdminUserRoleInput, operation?: OperationRequest) {
    return this.request<AdminUser>(`/admin/users/${encodeURIComponent(id)}/role`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
      operation,
    });
  }

  updateAdminUserStatus(id: string, payload: UpdateAdminUserStatusInput, operation?: OperationRequest) {
    return this.request<AdminUser>(`/admin/users/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
      operation,
    });
  }

  resetAdminUserPassword(id: string, payload: ResetAdminUserPasswordInput, operation?: OperationRequest) {
    return this.request<AdminUser>(`/admin/users/${encodeURIComponent(id)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  launchRange(payload: LaunchRangeInput, operation?: OperationRequest) {
    return this.request<RangeInstance>('/admin/ranges/launch', {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  listDelegatedRangeNodes(id: string) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(id)}/delegated/node-power`);
  }

  changeDelegatedRangeNode(id: string, nodeId: string, action: 'start' | 'stop' | 'reboot', operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(id)}/delegated/nodes/${encodeURIComponent(nodeId)}/power`, {
      method: 'POST', body: JSON.stringify({ action }), operation,
    });
  }

  releaseDelegatedRange(rangeInstanceId: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(rangeInstanceId)}/delegated-release`, { method: 'POST', body: '{}', operation });
  }

  destroyRange(rangeInstanceId: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/ranges/${encodeURIComponent(rangeInstanceId)}/destroy`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  launchSingleInstances(payload: LaunchSingleInstancesInput, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>('/admin/instances/launch', {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  destroySingleInstance(id: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/instances/${encodeURIComponent(id)}/destroy`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  destroySingleInstanceBatch(id: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/instances/batches/${encodeURIComponent(id)}/destroy-all`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  retrySingleInstance(id: string, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/instances/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  rebootSingleInstance(id: string, payload: SingleInstanceActionPayload = {}, operation?: OperationRequest) {
    return this.action(id, 'reboot', payload, operation);
  }

  changeSingleInstancePower(id: string, action: 'economical_stop' | 'resume', operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/instances/${encodeURIComponent(id)}/actions/power`, {
      method: 'POST', body: JSON.stringify({ action }), operation,
    });
  }

  getSingleInstanceTiming(id: string, kind: 'power' | 'expiry') {
    return this.request<Record<string, unknown>>(`/admin/instance-${kind}/single/${encodeURIComponent(id)}`);
  }

  previewSingleInstanceTiming(id: string, action: SingleTimingAction, at: string) {
    const expiry = action === 'change_expiry';
    const query = new URLSearchParams(expiry ? { expiresAt: at } : { action, scheduledAt: at });
    return this.request<Record<string, unknown>>(`/admin/instance-${expiry ? 'expiry' : 'power'}/single/${encodeURIComponent(id)}/preview?${query}`);
  }

  submitSingleInstanceTiming(id: string, action: SingleTimingAction, at: string, planDigest: string, operation?: OperationRequest) {
    const expiry = action === 'change_expiry';
    return this.request<Record<string, unknown>>(`/admin/instance-${expiry ? 'expiry' : 'power'}/single/${encodeURIComponent(id)}`, {
      method: 'POST', body: JSON.stringify(expiry ? { expiresAt: at, planDigest } : { action, scheduledAt: at, planDigest }), operation,
    });
  }

  cancelSingleInstanceSchedule(id: string, scheduleId: string, revision: number, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/instance-power/single/${encodeURIComponent(id)}/cancel`, {
      method: 'POST', body: JSON.stringify({ schedules: [{ instanceId: id, scheduleId, revision }] }), operation,
    });
  }

  openSingleInstanceVnc(id: string, payload: SingleInstanceActionPayload = {}) {
    return this.action(id, 'open-vnc', payload);
  }

  packSingleInstanceImage(id: string, payload: SingleInstanceActionPayload = {}, operation?: OperationRequest) {
    return this.action(id, 'pack-image', payload, operation);
  }

  private action(id: string, action: 'reboot' | 'open-vnc' | 'pack-image', payload: SingleInstanceActionPayload, operation?: OperationRequest) {
    return this.request<Record<string, unknown>>(`/admin/instances/${encodeURIComponent(id)}/actions/${action}`, {
      method: 'POST',
      body: JSON.stringify(payload),
      operation,
    });
  }

  private templateAction<T>(id: string, action: 'clone', operation?: OperationRequest) {
    return this.request<T>(`/admin/scenarios/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      body: '{}',
      operation,
    });
  }

  private templateRevisionAction(id: string, action: 'share' | 'unshare', expectedRevision: number, operation?: OperationRequest) {
    return this.request<RangeTemplate>(`/admin/scenarios/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ expectedRevision }),
      operation,
    });
  }

  private billingPath(path: string, input: BillingWindowInput | BillingEntriesInput) {
    const query = new URLSearchParams();

    if (input.startAt) {
      query.set('startAt', input.startAt);
    }

    if (input.endAt) {
      query.set('endAt', input.endAt);
    }

    if (input.page !== undefined) {
      query.set('page', String(input.page));
    }

    if (input.pageSize !== undefined) {
      query.set('pageSize', String(input.pageSize));
    }

    if ('userId' in input && input.userId) {
      query.set('userId', input.userId);
    }
    for (const key of ['view', 'groupBy', 'billStatus'] as const) if (key in input && (input as BillingEntriesInput)[key]) {
      query.set(key, (input as BillingEntriesInput)[key]!);
    }

    const search = query.toString();
    return `/admin/billing/${path}${search ? `?${search}` : ''}`;
  }

  private async request<T>(path: string, init?: { method?: string; body?: string; operation?: OperationRequest; signal?: AbortSignal }) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init?.method ?? 'GET',
      headers: this.buildHeaders(init?.operation),
      body: init?.body,
      ...(init?.signal ? { signal: init.signal } : {}),
    });

    if (!response.ok) {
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

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();

    if (!text.trim()) {
      return undefined as T;
    }

    return unwrapConfirmedOperationResult(JSON.parse(text)) as T;
  }

  private async requestText(path: string) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers: this.buildHeaders(),
    });

    if (!response.ok) {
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
    'operationId' in current && typeof current.operationId === 'string' &&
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

  if (replayId && current && typeof current === 'object' && 'jobId' in current && typeof current.jobId === 'string')
    return { ...current, operationId: replayId };
  return current;
}

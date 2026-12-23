import { buildAdminApiUrl, formatAdminApiUrl } from './admin-api-base-url';
import { isKeycloakAuthMode, resolveRuntimePublicOrigin } from './runtime-config';
import type {
  AdminUser,
  AdminBootstrapData,
  BillingAnomaly,
  BillingLaunchGroup,
  BillingLineItem,
  BillingSummary,
  BillingUserSummary,
  PaginatedResult,
  CollectImageCatalogItemInput,
  CloudConfigSnapshot,
  CreateAdminUserInput,
  ImageCatalogItem,
  ImageCatalogScopePayload,
  InstanceTypeAvailabilitySnapshot,
  InstanceOwnerFilter,
  InstanceSourceFilter,
  PlatformImageAsset,
  PlatformContainerImage,
  PlatformImageAssetListPayload,
  PlatformImageTag,
  PlatformImageTagListPayload,
  CloudAccountContext,
  CreateImageImportInput,
  ImageImportJob,
  PackedImageTask,
  ImageImportUploadSession,
  RangeInstanceNodeActionResult,
  RangeNodeResetPreview,
  ProvisionJob,
  ProvisionJobStep,
  RangeInstanceCreateInput,
  RangeInstanceLaunchInput,
  RangeTemplateView,
  RangeInstance,
  RangeInstanceDetail,
  ResetAdminUserPasswordInput,
  Scenario,
  ScenarioCreateInput,
  ScenarioUpdateInput,
  SingleInstanceAction,
  SingleInstanceListPayload,
  SingleInstanceLaunchInput,
  SingleInstanceLaunchResult,
  PlatformImageView,
  UpdateAdminUserRoleInput,
  UpdateAdminUserStatusInput,
} from './admin-types';
import type { SaveTencentCloudAccountInput, TencentCloudImagesInput, TencentCloudImagesPayload, TencentCloudRegionsInput, TencentCloudRegionsPayload } from './admin-types';
import type {
  CloudWorkspaceView,
  ContainerExecTokenResponse,
  ContainerProxySessionResponse,
  CreateImageExportInput,
  CreateOpenStackPricingVersionInput,
  DeleteCloudAccountResult,
  ImageExportTask,
  LaunchOpenStackSingleContainerInput,
  CreatePlatformPortMappingInput,
  OpenStackBackupEntry,
  OpenStackConnectionTestInput,
  OpenStackConnectionTestResult,
  OpenStackContainerImage,
  OpenStackContainerImageListResponse,
  OpenStackContainerLease,
  OpenStackTargetAccessMode,
  PlatformAccessEntry,
  PlatformPortMappingResourceType,
  OpenStackDiscoverInput,
  OpenStackDiscoveryPayload,
  OpenStackPricingListResponse,
  OpenStackPricingVersion,
  OpenStackRegistryTestInput,
  OpenStackRegistryTestResult,
  OpenStackSloSegmentsStatusPayload,
  OpenStackSloSegmentUrlPayload,
  PlatformImageOpenStackPropertiesPayload,
  RangeInstanceChangePreview,
  RangeInstanceTemplateCopy,
  RegisterOpenStackContainerImageInput,
  SaveCloudAccountInput,
  SnapshotOpenStackContainerInput,
  UpdatePlatformImageOpenStackPropertiesInput,
} from './admin-types';
import { readCloudWorkspaceSelection } from './cloud-workspace-selection';
import type { AcrImageCatalog, ResourceAlert, ResourceAlertStatus, ResourcePatrol, ResourceReclaimPreview, ResourceReclaimResult } from '@aliyun-cyber-range/platform-api-client';

export async function fetchResourcePatrol(apiBaseUrl: string, token: string, signal?: AbortSignal) {
  return readJson<ResourcePatrol>(await fetch(`${apiBaseUrl}/admin/resource-alerts/patrol`, { headers: createAdminHeaders(token), signal }));
}

export type MogongImageCatalog = {
  capturedAt: string;
  total: number;
  containersCollectable: boolean;
  syncAllowed: boolean;
  items: Array<{ id: number; name: string; type: string; imageId: string | null; active: boolean; status: string; creator: string | null; containerReferenceStatus: 'recorded' | 'needs_review' | null; cloudImageAvailable: boolean | null }>;
};

export async function fetchMogongImageCatalog(apiBaseUrl: string, token: string) {
  return readJson<MogongImageCatalog>(await fetch(`${apiBaseUrl}/admin/image-catalog/mogong`, { headers: createAdminHeaders(token) }));
}

export async function syncMogongImages(apiBaseUrl: string, token: string) {
  return readJson<{ total: number; capturedAt: string }>(await fetch(`${apiBaseUrl}/admin/image-catalog/mogong/sync`, {
    method: 'POST', headers: createAdminHeaders(token),
  }));
}

export async function collectMogongImage(apiBaseUrl: string, token: string, id: number) {
  return readJson<PlatformImageAsset | PlatformContainerImage>(await fetch(`${apiBaseUrl}/admin/image-catalog/mogong/${id}/collect`, {
    method: 'POST', headers: createAdminHeaders(token),
  }));
}

export async function fetchAcrImageCatalog(apiBaseUrl: string, token: string, page: number, pageSize: number, search: string) {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize), search: search.slice(0, 253) });
  return readJson<AcrImageCatalog>(await fetch(`${apiBaseUrl}/admin/image-catalog/acr?${query}`, { headers: createAdminHeaders(token) }));
}

export async function syncAcrImageCatalog(apiBaseUrl: string, token: string) {
  return readJson<{ state: 'running' }>(await fetch(`${apiBaseUrl}/admin/image-catalog/acr/sync`, {
    method: 'POST', headers: createAdminHeaders(token),
  }));
}

export async function fetchPlatformContainerImages(apiBaseUrl: string, token: string) {
  return readJson<{ items: PlatformContainerImage[] }>(await fetch(`${apiBaseUrl}/admin/platform-container-images`, { headers: createAdminHeaders(token) }));
}

export async function removePlatformContainerImage(apiBaseUrl: string, token: string, id: string) {
  return readJson<{ removed: boolean; id: string }>(await fetch(`${apiBaseUrl}/admin/platform-container-images/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: createAdminHeaders(token),
  }));
}
export async function setResourcePatrolManager(apiBaseUrl: string, token: string, managerUserId: string) {
  return readJson<ResourcePatrol>(await fetch(`${apiBaseUrl}/admin/resource-alerts/patrol`,
    { method: 'POST', headers: createAdminHeaders(token), body: JSON.stringify({ managerUserId }) }));
}
export async function fetchResourceAlerts(apiBaseUrl: string, token: string, status?: ResourceAlertStatus, signal?: AbortSignal) {
  return readJson<ResourceAlert[]>(await fetch(`${apiBaseUrl}/admin/resource-alerts${status ? `?status=${encodeURIComponent(status)}` : ''}`, { headers: createAdminHeaders(token), signal }));
}
export async function previewResourceReclaim(apiBaseUrl: string, token: string, id: string) {
  return readJson<ResourceReclaimPreview>(await fetch(`${apiBaseUrl}/admin/resource-alerts/${encodeURIComponent(id)}/preview`, { headers: createAdminHeaders(token) }));
}
export async function reclaimResourceAlert(apiBaseUrl: string, token: string, preview: ResourceReclaimPreview,
  workspaceId: string, operation: { idempotencyKey: string; confirmationId?: string }) {
  const response = await readJson<ResourceReclaimResult | { result: ResourceReclaimResult }>(await fetch(`${apiBaseUrl}/admin/resource-alerts/${encodeURIComponent(preview.alertId)}/reclaim`, {
    method: 'POST', headers: { ...createAdminHeaders(token, workspaceId), 'x-idempotency-key': operation.idempotencyKey,
      ...(operation.confirmationId ? { 'x-confirmation-id': operation.confirmationId } : {}) },
    body: JSON.stringify({ planDigest: preview.planDigest }),
  }));
  return 'result' in response ? response.result : response;
}

export type { AdminProfile, AdminSessionPayload } from './admin-types';
export async function fetchAuthenticatedAdminProfile(apiBaseUrl: string, token: string) {
  return readJson<import('./admin-types').AdminProfile>(await fetch(`${apiBaseUrl}/admin/session`, { headers: createAdminHeaders(token, null) }));
}

export class AdminApiError extends Error {
  constructor(
    readonly status: number,
    message = `Admin API request failed with status ${status}`,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AdminApiError';
  }
}

export function packedImageTaskIdFromError(error: unknown): string | null {
  const details = error instanceof AdminApiError ? error.details : null;
  if (!details || typeof details !== 'object') return null;
  const id = (details as Record<string, unknown>).packedImageArtifactId;
  return typeof id === 'string' && id.trim() ? id : null;
}

export function isPackedImageSubmissionUnconfirmed(error: unknown) {
  if (!(error instanceof AdminApiError)) return true;
  const details = error.details;
  return Boolean(packedImageTaskIdFromError(error)) && !(details && typeof details === 'object' && (details as Record<string, unknown>).submissionRejected === true);
}

export function createAdminHeaders(token: string, workspaceId: string | null = readCloudWorkspaceSelection()) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...(workspaceId ? { 'x-cloud-workspace-id': workspaceId } : {}),
  };
}

export async function fetchPackedImageTasks(apiBaseUrl: string, token: string, sourceRangeInstanceId?: string) {
  const query = sourceRangeInstanceId ? `?sourceRangeInstanceId=${encodeURIComponent(sourceRangeInstanceId)}` : '';
  return readJson<PackedImageTask[]>(await fetch(`${apiBaseUrl}/admin/packed-images${query}`, { headers: createAdminHeaders(token) }));
}

export async function verifyPackedImageTask(apiBaseUrl: string, token: string, taskId: string) {
  return readJson<PackedImageTask>(await fetch(`${apiBaseUrl}/admin/packed-images/${encodeURIComponent(taskId)}/verify`, {
    method: 'POST', headers: createAdminHeaders(token), body: '{}',
  }));
}

export async function fetchCloudWorkspaces(apiBaseUrl: string, token: string, signal?: AbortSignal) {
  return readJson<CloudWorkspaceView[]>(await fetch(`${apiBaseUrl}/admin/cloud-workspaces`, { signal, headers: createAdminHeaders(token, null) }));
}

export async function fetchCurrentCloudWorkspace(apiBaseUrl: string, token: string, cloudWorkspaceId: string | null = null) {
  return readJson<CloudWorkspaceView | null>(await fetch(`${apiBaseUrl}/admin/cloud-workspaces/current`, { headers: createAdminHeaders(token, cloudWorkspaceId) }));
}

export async function switchCloudWorkspace(apiBaseUrl: string, token: string, workspaceId: string) {
  return readJson<CloudWorkspaceView>(await fetch(`${apiBaseUrl}/admin/cloud-workspaces/${encodeURIComponent(workspaceId)}/switch`, { method: 'POST', headers: createAdminHeaders(token), body: '{}' }));
}

export async function saveCloudAccount(apiBaseUrl: string, token: string, input: SaveCloudAccountInput) {
  return readJson<CloudAccountContext>(await fetch(`${apiBaseUrl}/admin/cloud-contexts`, { method: 'POST', headers: createAdminHeaders(token), body: JSON.stringify(input) }));
}

export type PlatformBackupLocation = { bucket: string; regionId: string };
export type PlatformBackupStatus = {
  state: 'idle' | 'checking' | 'saving' | 'restoring' | 'saved' | 'restored' | 'empty' | 'existing' | 'failed';
  message: string;
  location: PlatformBackupLocation | null;
  updatedAt?: string;
  storageMode?: 'oss' | 'local' | 'swift';
  backupDir?: string;
  swiftContainer?: string | null;
  backups?: OpenStackBackupEntry[];
};

export async function platformBackup(apiBaseUrl: string, token: string, workspaceId: string, action: 'status' | 'backup' | 'discover' | 'bind', location?: PlatformBackupLocation) {
  const path = `/admin/cloud-contexts/${encodeURIComponent(workspaceId)}/backup`;
  return readJson<PlatformBackupStatus>(await fetch(`${apiBaseUrl}${path}${action === 'status' ? '' : '/' + action}`, {
    method: action === 'status' ? 'GET' : 'POST', headers: createAdminHeaders(token, workspaceId), cache: 'no-store',
    ...(action === 'bind' && { body: JSON.stringify(location) }),
  }));
}

export async function deleteCloudAccount(apiBaseUrl: string, token: string, workspaceId: string) {
  return readJson<DeleteCloudAccountResult>(await fetch(`${apiBaseUrl}/admin/cloud-workspaces/${encodeURIComponent(workspaceId)}`, {
    method: 'DELETE', headers: createAdminHeaders(token),
  }));
}

export async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let details: unknown;

    try {
      details = await response.json();
    } catch {
      details = null;
    }

    const message =
      details &&
      typeof details === 'object' &&
      'message' in details &&
      typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message
        : `Admin API request failed with status ${response.status}`;

    throw new AdminApiError(response.status, message, details);
  }

  return (await response.json()) as T;
}

async function readText(response: Response): Promise<string> {
  if (!response.ok) {
    let details: unknown;

    try {
      details = await response.json();
    } catch {
      details = null;
    }

    const message =
      details &&
      typeof details === 'object' &&
      'message' in details &&
      typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message
        : `Admin API request failed with status ${response.status}`;

    throw new AdminApiError(response.status, message, details);
  }

  return response.text();
}

export async function fetchAdminBootstrap(
  apiBaseUrl: string,
  token: string,
  options?: { templateView?: RangeTemplateView },
): Promise<AdminBootstrapData> {
  const headers = createAdminHeaders(token);
  const scenarioUrl = buildAdminApiUrl(apiBaseUrl, '/admin/scenarios');

  if (options?.templateView) {
    scenarioUrl.searchParams.set('view', options.templateView);
  }

  const [templatesResponse, instancesResponse, jobsResponse] = await Promise.all([
    fetch(formatAdminApiUrl(apiBaseUrl, scenarioUrl), { headers }),
    fetch(`${apiBaseUrl}/admin/ranges`, { headers }),
    fetch(`${apiBaseUrl}/admin/provision-jobs`, { headers }),
  ]);

  const scenarios = await readJson<Scenario[]>(templatesResponse);

  return {
    scenarios,
    rangeTemplates: scenarios,
    rangeInstances: await readJson<RangeInstance[]>(instancesResponse),
    provisionJobs: await readJson<ProvisionJob[]>(jobsResponse),
  };
}

export async function fetchRangeTemplates(
  apiBaseUrl: string,
  token: string,
  view: RangeTemplateView,
  options?: { creator?: 'me'; templateId?: string },
) {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/scenarios');
  url.searchParams.set('view', view);
  if (options?.creator) url.searchParams.set('creator', options.creator);
  if (options?.templateId) url.searchParams.set('templateId', options.templateId);

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<Scenario[]>(response);
}

export async function fetchRangeTemplateById(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}`, {
    headers: createAdminHeaders(token),
  });

  return readJson<Scenario>(response);
}

type InstanceListOptions = { view?: 'active' | 'history'; owner?: InstanceOwnerFilter; source?: InstanceSourceFilter; creator?: 'me'; instanceId?: string; historyJobs?: boolean };

async function fetchInstanceDirectory<T>(apiBaseUrl: string, token: string, collection: 'ranges' | 'instances', options?: InstanceListOptions) {
  const url = buildAdminApiUrl(apiBaseUrl, `/admin/${collection}`);
  if (options?.view) url.searchParams.set('view', options.view);
  if (options?.historyJobs) url.searchParams.set('historyJobs', 'true');
  if (options?.owner) url.searchParams.set('owner', options.owner);
  if (options?.source && options.source !== 'all') url.searchParams.set('source', options.source);
  if (options?.creator) url.searchParams.set('creator', options.creator);
  if (options?.instanceId) url.searchParams.set('instanceId', options.instanceId);
  return readJson<T>(await fetch(formatAdminApiUrl(apiBaseUrl, url), { headers: createAdminHeaders(token) }));
}

export function fetchRangeInstances(apiBaseUrl: string, token: string, options?: InstanceListOptions) {
  return fetchInstanceDirectory<RangeInstance[]>(apiBaseUrl, token, 'ranges', options);
}

export async function fetchRangeInstanceDetail(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/${id}`, {
    headers: createAdminHeaders(token),
  });

  return readJson<RangeInstanceDetail>(response);
}

export function fetchSingleInstances(apiBaseUrl: string, token: string, options?: InstanceListOptions) {
  return fetchInstanceDirectory<RangeInstance[] | SingleInstanceListPayload>(apiBaseUrl, token, 'instances', options);
}

export async function fetchProvisionJobs(
  apiBaseUrl: string,
  token: string,
  options?: { instanceMode?: 'single' | 'range' },
) {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/provision-jobs');

  if (options?.instanceMode) {
    url.searchParams.set('instanceMode', options.instanceMode);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<ProvisionJob[]>(response);
}

export async function launchSingleInstances(
  apiBaseUrl: string,
  token: string,
  payload: SingleInstanceLaunchInput,
  idempotencyKey: string,
) {
  const response = await fetch(`${apiBaseUrl}/admin/instances/launch`, {
    method: 'POST',
    headers: { ...createAdminHeaders(token), 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify(payload),
  });

  return readJson<SingleInstanceLaunchResult>(response);
}

export async function triggerSingleInstanceAction(
  apiBaseUrl: string,
  token: string,
  id: string,
  action: SingleInstanceAction,
  payload: Record<string, unknown>,
) {
  const effectiveApiBaseUrl =
    action === 'open-vnc' ? resolveSameOriginProxyApiBaseUrl(apiBaseUrl) : apiBaseUrl;
  const endpoint =
    action === 'destroy' || action === 'retry'
      ? `${effectiveApiBaseUrl}/admin/instances/${id}/${action}`
      : `${effectiveApiBaseUrl}/admin/instances/${id}/actions/${action}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: createAdminHeaders(token),
    ...(action === 'open-vnc' ? { credentials: 'include' as const } : {}),
    body: JSON.stringify(payload),
  });

  return readJson<Record<string, unknown>>(response);
}

export async function destroySingleInstanceBatch(
  apiBaseUrl: string,
  token: string,
  id: string,
) {
  const response = await fetch(`${apiBaseUrl}/admin/instances/batches/${id}/destroy-all`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<{ batchId: string; jobCount: number }>(response);
}

export async function saveRangeInstanceDraft(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: {
    draftTopologyGraph: Record<string, unknown>;
    draftTopologySpec: Record<string, unknown>;
    draftScenarioTemplateSpec: Record<string, unknown>;
    draftCompiledProvisionSpec: Record<string, unknown>;
    expectedDraftRevision: number;
  },
) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/${id}/draft`, {
    method: 'PATCH',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<RangeInstanceDetail>(response);
}

export async function discardRangeInstanceDraft(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/${id}/draft`, {
    method: 'DELETE',
    headers: createAdminHeaders(token),
  });

  return readJson<RangeInstanceDetail>(response);
}

export async function applyRangeInstanceDraft(
  apiBaseUrl: string,
  token: string,
  id: string,
  expectedDraftRevision: number,
  previewToken: string,
) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/${encodeURIComponent(id)}/apply`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify({ expectedDraftRevision, previewToken }),
  });

  return readJson<ProvisionJob>(response);
}

export async function previewRangeInstanceDraft(apiBaseUrl: string, token: string, id: string, expectedDraftRevision: number) {
  return readJson<RangeInstanceChangePreview>(await fetch(`${apiBaseUrl}/admin/ranges/${encodeURIComponent(id)}/preview`, {
    method: 'POST', headers: createAdminHeaders(token), body: JSON.stringify({ expectedDraftRevision }),
  }));
}

export async function saveRangeInstanceAsTemplate(apiBaseUrl: string, token: string, id: string,
  input: { name: string; description?: string; expectedDraftRevision: number }, idempotencyKey: string) {
  return readJson<RangeInstanceTemplateCopy>(await fetch(`${apiBaseUrl}/admin/ranges/${encodeURIComponent(id)}/templates`, {
    method: 'POST', headers: { ...createAdminHeaders(token), 'x-idempotency-key': idempotencyKey }, body: JSON.stringify(input),
  }));
}

export async function syncRangeInstanceTemplate(
  apiBaseUrl: string,
  token: string,
  id: string,
  expectedDraftRevision: number,
  expectedTemplateRevision: number,
) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/${id}/sync-template`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify({ expectedDraftRevision, expectedTemplateRevision }),
  });

  return readJson<Scenario>(response);
}

export async function runRangeInstanceNodeAction(
  apiBaseUrl: string,
  token: string,
  rangeInstanceId: string,
  nodeId: string,
  action: 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns',
  payload: Record<string, string>,
) {
  const effectiveApiBaseUrl =
    action === 'open-vnc' ? resolveSameOriginProxyApiBaseUrl(apiBaseUrl) : apiBaseUrl;
  const response = await fetch(`${effectiveApiBaseUrl}/admin/ranges/${encodeURIComponent(rangeInstanceId)}/nodes/${encodeURIComponent(nodeId)}/actions/${action}`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    ...(action === 'open-vnc' ? { credentials: 'include' as const } : {}),
    body: JSON.stringify(payload),
    ...(action === 'verify-dns' ? { signal: AbortSignal.timeout(180_000) } : {}),
  });

  return readJson<RangeInstanceNodeActionResult>(response);
}

export async function previewRangeInstanceNodeReset(apiBaseUrl:string,token:string,rangeId:string,nodeId:string,workspaceId:string) {
  return readJson<RangeNodeResetPreview>(await fetch(`${apiBaseUrl}/admin/ranges/${encodeURIComponent(rangeId)}/nodes/${encodeURIComponent(nodeId)}/reset-preview`,
    {headers:createAdminHeaders(token,workspaceId)}));
}

export type RangeNodeResetOperation = {idempotencyKey:string;confirmationId?:string};
// Called only after the user types the node name in the destructive confirmation dialog.
// Retries reuse this same operation object, including after an uncertain network result.
export async function resetRangeInstanceNode(apiBaseUrl:string,token:string,preview:RangeNodeResetPreview,
  confirmedNodeName:string,workspaceId:string,operation:RangeNodeResetOperation) {
  if(confirmedNodeName!==preview.nodeName||!workspaceId||!operation.idempotencyKey) throw new Error('请核对当前配置并输入完整节点名称。');
  const url=`${apiBaseUrl}/admin/ranges/${encodeURIComponent(preview.rangeInstanceId)}/nodes/${encodeURIComponent(preview.nodeId)}/actions/reset`;
  const body=JSON.stringify({planDigest:preview.planDigest,confirmedNodeName});
  const send=()=>fetch(url,{method:'POST',headers:{...createAdminHeaders(token,workspaceId),'x-idempotency-key':operation.idempotencyKey,
    ...(operation.confirmationId?{'x-confirmation-id':operation.confirmationId}:{})},body}).then(readJson<RangeInstanceNodeActionResult>);
  try {return await send();} catch(error) {
    if(!(error instanceof AdminApiError)||error.status!==409||operation.confirmationId) throw error;
    const challenge=error.details as {code?:string;confirmationId?:string;idempotencyKey?:string;summary?:Record<string,unknown>}|undefined;
    if(challenge?.code!=='CONFIRMATION_REQUIRED') throw error;
    if(typeof challenge.confirmationId!=='string'||!challenge.confirmationId||challenge.idempotencyKey!==operation.idempotencyKey
      ||!challenge.summary||challenge.summary.planDigest!==preview.planDigest||challenge.summary.nodeId!==preview.nodeId
      ||challenge.summary.rangeInstanceId!==preview.rangeInstanceId||challenge.summary.instanceId!==preview.instanceId
      ||challenge.summary.systemDiskId!==preview.systemDiskId||challenge.summary.nodeName!==confirmedNodeName
      ||challenge.summary.systemDiskDataWillBeLost!==true||challenge.summary.dataDisksReset!==false)
      throw new Error('服务端确认目标与当前预览不符，未提交重置。请重新打开核验。');
    operation.confirmationId=challenge.confirmationId;
    return send();
  }
}

export async function createRangeInstance(
  apiBaseUrl: string,
  token: string,
  payload: RangeInstanceCreateInput,
) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<RangeInstance>(response);
}

export async function launchRangeInstance(
  apiBaseUrl: string,
  token: string,
  payload: RangeInstanceLaunchInput,
  idempotencyKey: string,
) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/launch`, {
    method: 'POST',
    headers: { ...createAdminHeaders(token), 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify(payload),
  });

  return readJson<RangeInstance>(response);
}

export async function fetchRangeInstanceAccess(apiBaseUrl: string, token: string, id: string) {
  return readJson<Pick<RangeInstance, 'id' | 'runtimeCredentials' | 'accessEntry'>>(await fetch(
    `${apiBaseUrl}/admin/ranges/${encodeURIComponent(id)}/access`, { headers: createAdminHeaders(token) },
  ));
}

export async function fetchProvisionJobDetail(apiBaseUrl: string, token: string, id: string) {
  const headers = createAdminHeaders(token);
  const [jobResponse, stepsResponse] = await Promise.all([
    fetch(`${apiBaseUrl}/admin/provision-jobs/${id}`, { headers }),
    fetch(`${apiBaseUrl}/admin/provision-jobs/${id}/steps`, { headers }),
  ]);

  return {
    job: await readJson<ProvisionJob>(jobResponse),
    steps: await readJson<ProvisionJobStep[]>(stepsResponse),
  };
}

export async function triggerRangeAction(
  apiBaseUrl: string,
  token: string,
  id: string,
  action: 'create' | 'destroy' | 'retry',
  idempotencyKey?: string,
) {
  const response = await fetch(`${apiBaseUrl}/admin/ranges/${id}/${action}`, {
    method: 'POST',
    headers: { ...createAdminHeaders(token), ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}) },
  });

  return readJson<ProvisionJob>(response);
}

export type RangeRecoveryStatus = { state: 'unconfirmed' } | { state: 'accepted'; jobId: string } | { state: 'rejected'; errorCode: string | null };

export async function fetchRangeRecoveryStatus(apiBaseUrl: string, token: string, id: string, trigger: 'retry' | 'destroy', key: string) {
  return readJson<RangeRecoveryStatus>(await fetch(`${apiBaseUrl}/admin/ranges/${encodeURIComponent(id)}/recovery/${trigger}`, {
    headers: { ...createAdminHeaders(token), 'x-idempotency-key': key },
  }));
}

export async function fetchCloudConfig(
  apiBaseUrl: string,
  token: string,
): Promise<CloudConfigSnapshot> {
  const response = await fetch(`${apiBaseUrl}/admin/system-config`, {
    headers: createAdminHeaders(token),
  });

  return readJson<CloudConfigSnapshot>(response);
}

export async function fetchBillingSummary(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string },
): Promise<BillingSummary> {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/summary');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<BillingSummary>(response);
}

export async function fetchBillingUsers(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string; page?: number; pageSize?: 20 | 50 | 100 },
): Promise<PaginatedResult<BillingUserSummary>> {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/users');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  if (options?.page) {
    url.searchParams.set('page', String(options.page));
  }

  if (options?.pageSize) {
    url.searchParams.set('pageSize', String(options.pageSize));
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<PaginatedResult<BillingUserSummary>>(response);
}

export async function fetchBillingUserGroups(
  apiBaseUrl: string,
  token: string,
  options?: { userId?: string; startAt?: string; endAt?: string; page?: number; pageSize?: 20 | 50 | 100 },
): Promise<PaginatedResult<BillingLaunchGroup>> {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/user-groups');

  if (options?.userId) {
    url.searchParams.set('userId', options.userId);
  }

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  if (options?.page) {
    url.searchParams.set('page', String(options.page));
  }

  if (options?.pageSize) {
    url.searchParams.set('pageSize', String(options.pageSize));
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<PaginatedResult<BillingLaunchGroup>>(response);
}

export async function fetchPlatformBillingGroups(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string; page?: number; pageSize?: 20 | 50 | 100 },
): Promise<PaginatedResult<BillingLaunchGroup>> {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/platform/groups');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  if (options?.page) {
    url.searchParams.set('page', String(options.page));
  }

  if (options?.pageSize) {
    url.searchParams.set('pageSize', String(options.pageSize));
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<PaginatedResult<BillingLaunchGroup>>(response);
}

export async function fetchBillingUserItems(
  apiBaseUrl: string,
  token: string,
  userId: string,
  options?: { startAt?: string; endAt?: string },
): Promise<BillingLineItem[]> {
  const url = buildAdminApiUrl(apiBaseUrl, `/admin/billing/users/${userId}/items`);

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<BillingLineItem[]>(response);
}

export async function fetchPlatformBillingItems(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string },
): Promise<BillingLineItem[]> {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/platform/items');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<BillingLineItem[]>(response);
}

export async function fetchBillingAnomalies(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string },
): Promise<BillingAnomaly[]> {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/anomalies');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<BillingAnomaly[]>(response);
}

export async function triggerBillingSync(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string },
) {
  const response = await fetch(`${apiBaseUrl}/admin/billing/sync`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(options ?? {}),
  });

  return readJson<{
    syncInProgress?: boolean;
    deferredDates?: string[];
    syncedDays: number;
    importedLineItems: number;
    anomalyCount: number;
    deferredCount: number;
  }>(response);
}

export async function exportPlatformBillingCsv(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string },
  workspaceId: string | null = readCloudWorkspaceSelection(),
) {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/export/platform.csv');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token, workspaceId),
  });

  return readText(response);
}

export async function exportBillingUsersCsv(
  apiBaseUrl: string,
  token: string,
  options?: { startAt?: string; endAt?: string },
  workspaceId: string | null = readCloudWorkspaceSelection(),
) {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/billing/export/users.csv');

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token, workspaceId),
  });

  return readText(response);
}

export async function exportBillingUserItemsCsv(
  apiBaseUrl: string,
  token: string,
  userId: string,
  options?: { startAt?: string; endAt?: string },
  workspaceId: string | null = readCloudWorkspaceSelection(),
) {
  const url = buildAdminApiUrl(apiBaseUrl, `/admin/billing/export/users/${userId}.csv`);

  if (options?.startAt) {
    url.searchParams.set('startAt', options.startAt);
  }

  if (options?.endAt) {
    url.searchParams.set('endAt', options.endAt);
  }

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token, workspaceId),
  });

  return readText(response);
}

export async function saveCloudConfig(
  apiBaseUrl: string,
  token: string,
  payload: Partial<CloudConfigSnapshot>,
  workspaceId: string | null = readCloudWorkspaceSelection(),
): Promise<CloudConfigSnapshot> {
  const response = await fetch(`${apiBaseUrl}/admin/system-config`, {
    method: 'PATCH',
    headers: createAdminHeaders(token, workspaceId),
    body: JSON.stringify(payload),
  });

  return readJson<CloudConfigSnapshot>(response);
}

export async function fetchAdminUsers(apiBaseUrl: string, token: string, workspaceId: string | null = readCloudWorkspaceSelection()): Promise<AdminUser[]> {
  const isKeycloak = isKeycloakAuthMode();
  const path = isKeycloak ? '/admin/billing/workspace-members' : '/admin/users';
  const response = await fetch(`${apiBaseUrl}${path}`, {
    headers: createAdminHeaders(token, workspaceId),
  });
  if (!isKeycloak && (response.status === 403 || response.status === 404)) {
    const fallback = await fetch(`${apiBaseUrl}/admin/billing/workspace-members`, {
      headers: createAdminHeaders(token, workspaceId),
    });
    if (fallback.ok) {
      return readJson<AdminUser[]>(fallback);
    }
  }

  return readJson<AdminUser[]>(response);
}

export async function createAdminUser(apiBaseUrl: string, token: string, payload: CreateAdminUserInput): Promise<AdminUser> {
  const response = await fetch(`${apiBaseUrl}/admin/users`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<AdminUser>(response);
}

export async function updateAdminUserRole(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: UpdateAdminUserRoleInput,
): Promise<AdminUser> {
  const response = await fetch(`${apiBaseUrl}/admin/users/${id}/role`, {
    method: 'PATCH',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<AdminUser>(response);
}

export async function updateAdminUserStatus(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: UpdateAdminUserStatusInput,
): Promise<AdminUser> {
  const response = await fetch(`${apiBaseUrl}/admin/users/${id}/status`, {
    method: 'PATCH',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<AdminUser>(response);
}

export async function resetAdminUserPassword(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: ResetAdminUserPasswordInput,
): Promise<AdminUser> {
  const response = await fetch(`${apiBaseUrl}/admin/users/${id}/reset-password`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<AdminUser>(response);
}

export async function fetchInstanceTypeAvailability(
  apiBaseUrl: string,
  token: string,
  cpu: number,
  memory: number,
  platformImageAssetId?: string,
): Promise<InstanceTypeAvailabilitySnapshot> {
  const searchParams = new URLSearchParams({
    cpu: String(cpu),
    memory: String(memory),
    ...(platformImageAssetId ? { platformImageAssetId } : {}),
  });
  const response = await fetch(`${apiBaseUrl}/admin/system-config/instance-type-availability?${searchParams}`, {
    headers: createAdminHeaders(token),
  });

  return readJson<InstanceTypeAvailabilitySnapshot>(response);
}

export async function createRangeTemplate(
  apiBaseUrl: string,
  token: string,
  payload: ScenarioCreateInput,
) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<Scenario>(response);
}

export async function cloneRangeTemplate(apiBaseUrl: string, token: string, id: string, view?: 'platform') {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}/clone${view ? '?view=platform' : ''}`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<Scenario>(response);
}

export async function updateRangeTemplate(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: ScenarioUpdateInput,
) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}`, {
    method: 'PATCH',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<Scenario>(response);
}

export async function shareRangeTemplate(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: { expectedRevision: number },
) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}/share`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<Scenario>(response);
}

export async function validateAndSaveRangeTemplate(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: import('./admin-types').RangeTemplateTopologySaveInput,
) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}/validate-and-save`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<Scenario>(response);
}

export async function unshareRangeTemplate(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: { expectedRevision: number },
) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}/unshare`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<Scenario>(response);
}

export async function deleteRangeTemplate(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/scenarios/${id}`, {
    method: 'DELETE',
    headers: createAdminHeaders(token),
  });

  if (!response.ok) {
    let details: unknown;

    try {
      details = await response.json();
    } catch {
      details = null;
    }

    const message =
      details &&
      typeof details === 'object' &&
      'message' in details &&
      typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message
        : `Admin API request failed with status ${response.status}`;

      throw new AdminApiError(response.status, message, details);
  }
}

export async function fetchPublicImageCatalogScope(apiBaseUrl: string, token: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-catalog/public`, {
    headers: createAdminHeaders(token),
  });

  return readJson<ImageCatalogScopePayload>(response);
}

export async function fetchCustomImageCatalogScope(apiBaseUrl: string, token: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-catalog/custom`, {
    headers: createAdminHeaders(token),
  });

  return readJson<ImageCatalogScopePayload>(response);
}

export async function syncPublicImages(apiBaseUrl: string, token: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-catalog/public/sync`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<ImageCatalogScopePayload>(response);
}

export async function syncCustomImages(apiBaseUrl: string, token: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-catalog/custom/sync`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<ImageCatalogScopePayload>(response);
}

export async function collectImageCatalogItem(
  apiBaseUrl: string,
  token: string,
  payload: CollectImageCatalogItemInput,
) {
  const response = await fetch(`${apiBaseUrl}/admin/image-catalog/collect`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<ImageCatalogItem>(response);
}

export async function fetchPlatformImages(apiBaseUrl: string, token: string, view: PlatformImageView | 'selectable' = 'platform', options?: { creator?: 'me'; assetId?: string }) {
  const url = buildAdminApiUrl(apiBaseUrl, '/admin/platform-images');
  url.searchParams.set('view', view);
  if (options?.creator) url.searchParams.set('creator', options.creator);
  if (options?.assetId) url.searchParams.set('assetId', options.assetId);

  const response = await fetch(formatAdminApiUrl(apiBaseUrl, url), {
    headers: createAdminHeaders(token),
  });

  return readJson<PlatformImageAssetListPayload>(response);
}

export async function fetchPlatformImageTags(apiBaseUrl: string, token: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-image-tags`, {
    headers: createAdminHeaders(token),
  });

  return readJson<PlatformImageTagListPayload>(response);
}

export async function createPlatformImageTag(apiBaseUrl: string, token: string, name: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-image-tags`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify({ name }),
  });

  return readJson<PlatformImageTag>(response);
}

export async function deletePlatformImageTag(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-image-tags/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: createAdminHeaders(token),
  });
  return readJson<{ removed: boolean; platformImageTagId: string }>(response);
}

export async function setPlatformImageTags(apiBaseUrl: string, token: string, id: string, tagIds: string[]) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images/${encodeURIComponent(id)}/tags`, {
    method: 'PUT',
    headers: createAdminHeaders(token),
    body: JSON.stringify({ tagIds }),
  });

  return readJson<PlatformImageAsset>(response);
}

export async function fetchCloudAccountContexts(apiBaseUrl: string, token: string, includeInactive = false) {
  const response = await fetch(`${apiBaseUrl}/admin/cloud-contexts${includeInactive ? '?includeInactive=true' : ''}`, {
    headers: createAdminHeaders(token),
  });

  return readJson<CloudAccountContext[]>(response);
}

export async function saveTencentCloudAccount(apiBaseUrl: string, token: string, input: SaveTencentCloudAccountInput) {
  return readJson<CloudAccountContext>(await fetch(`${apiBaseUrl}/admin/cloud-contexts`, {
    method: 'POST', headers: createAdminHeaders(token), body: JSON.stringify(input),
  }));
}

export async function discoverTencentCloudRegions(apiBaseUrl: string, token: string, input: TencentCloudRegionsInput) {
  return readJson<TencentCloudRegionsPayload>(await fetch(`${apiBaseUrl}/admin/tencent-cloud/regions/query`, {
    method: 'POST', headers: createAdminHeaders(token), body: JSON.stringify(input),
  }));
}

export async function fetchTencentCloudImages(apiBaseUrl: string, token: string, input: TencentCloudImagesInput) {
  const params = new URLSearchParams({ scope: input.scope });
  if (input.offset !== undefined) params.set('offset', String(input.offset));
  if (input.limit !== undefined) params.set('limit', String(input.limit));
  return readJson<TencentCloudImagesPayload>(await fetch(`${apiBaseUrl}/admin/tencent-cloud/contexts/${encodeURIComponent(input.cloudAccountContextId)}/images?${params}`, { headers: createAdminHeaders(token) }));
}

export async function fetchImageImportJobs(apiBaseUrl: string, token: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-imports`, {
    headers: createAdminHeaders(token),
  });

  return readJson<{ items: ImageImportJob[] }>(response);
}

export async function createImageImport(apiBaseUrl: string, token: string, payload: CreateImageImportInput) {
  const response = await fetch(`${apiBaseUrl}/admin/image-imports`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<ImageImportUploadSession>(response);
}

export async function completeImageImport(apiBaseUrl: string, token: string, id: string, workspaceId?: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-imports/${encodeURIComponent(id)}/complete`, {
    method: 'POST',
    headers: createAdminHeaders(token, workspaceId ?? readCloudWorkspaceSelection()),
  });

  return readJson<ImageImportJob>(response);
}

export async function retryImageImport(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-imports/${encodeURIComponent(id)}/retry`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<ImageImportJob>(response);
}

export async function collectPlatformImage(
  apiBaseUrl: string,
  token: string,
  payload: CollectImageCatalogItemInput,
) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<PlatformImageAsset>(response);
}

async function updatePlatformImage(
  apiBaseUrl: string,
  token: string,
  id: string,
  payload: { displayName?: string },
) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images/${id}`, {
    method: 'PATCH',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  });

  return readJson<PlatformImageAsset>(response);
}

export async function renamePlatformImage(apiBaseUrl: string, token: string, id: string, displayName: string) {
  return updatePlatformImage(apiBaseUrl, token, id, { displayName });
}

export async function publishPlatformImage(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images/${id}/publish`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<PlatformImageAsset>(response);
}

export async function unpublishPlatformImage(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images/${id}/unpublish`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  });

  return readJson<PlatformImageAsset>(response);
}

export async function deleteOwnedPlatformImage(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images/${encodeURIComponent(id)}/cloud-image`, {
    method: 'DELETE',
    headers: createAdminHeaders(token),
  });

  return readJson<{ removed: boolean; snapshotId: string }>(response);
}

export async function removePlatformImage(apiBaseUrl: string, token: string, id: string) {
  const response = await fetch(`${apiBaseUrl}/admin/platform-images/${id}`, {
    method: 'DELETE',
    headers: createAdminHeaders(token),
  });

  if (!response.ok) {
    let details: unknown;

    try {
      details = await response.json();
    } catch {
      details = null;
    }

    const message =
      details &&
      typeof details === 'object' &&
      'message' in details &&
      typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message
        : `Admin API request failed with status ${response.status}`;

    throw new AdminApiError(response.status, message, details);
  }
}

export async function deleteCustomImageSnapshot(apiBaseUrl: string, token: string, snapshotId: string, options: { deleteOwnedSnapshots: boolean } = { deleteOwnedSnapshots: false }) {
  const query = options.deleteOwnedSnapshots ? '?deleteOwnedSnapshots=true' : '';
  const response = await fetch(`${apiBaseUrl}/admin/image-catalog/custom/${snapshotId}${query}`, {
    method: 'DELETE',
    headers: createAdminHeaders(token),
  });

  if (!response.ok) {
    let details: unknown;

    try {
      details = await response.json();
    } catch {
      details = null;
    }

    const message =
      details &&
      typeof details === 'object' &&
      'message' in details &&
      typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message
        : `Admin API request failed with status ${response.status}`;

    throw new AdminApiError(response.status, message, details);
  }
  if (options.deleteOwnedSnapshots) {
    const result = await response.json() as { removed?: boolean; status?: string };
    if (result.removed !== true || result.status !== 'deleted') throw new AdminApiError(409, '镜像及快照回收尚未全部确认，请稍后继续回收。', result);
  }
}

export async function testOpenStackConnection(apiBaseUrl: string, token: string, payload: OpenStackConnectionTestInput) {
  return readJson<OpenStackConnectionTestResult>(await fetch(`${apiBaseUrl}/admin/openstack/test-connection`, {
    method: 'POST',
    headers: createAdminHeaders(token, null),
    body: JSON.stringify(payload),
  }));
}

export async function testSavedOpenStackConnection(apiBaseUrl: string, token: string, contextId: string) {
  return readJson<OpenStackConnectionTestResult>(await fetch(`${apiBaseUrl}/admin/openstack/contexts/${encodeURIComponent(contextId)}/test-connection`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  }));
}

export async function testOpenStackRegistryConnection(apiBaseUrl: string, token: string, payload: OpenStackRegistryTestInput) {
  return readJson<OpenStackRegistryTestResult>(await fetch(`${apiBaseUrl}/admin/openstack/test-registry`, {
    method: 'POST',
    headers: createAdminHeaders(token, null),
    body: JSON.stringify(payload),
  }));
}

export async function discoverOpenStackResources(apiBaseUrl: string, token: string, payload: OpenStackDiscoverInput) {
  return readJson<OpenStackDiscoveryPayload>(await fetch(`${apiBaseUrl}/admin/openstack/discover`, {
    method: 'POST',
    headers: createAdminHeaders(token, null),
    body: JSON.stringify(payload),
  }));
}

export async function fetchOpenStackFlavors(apiBaseUrl: string, token: string, contextId: string, regionId?: string) {
  const query = regionId ? `?regionId=${encodeURIComponent(regionId)}` : '';
  const payload = await readJson<
    | OpenStackDiscoveryPayload['flavors']
    | {
        provider?: string;
        cloudAccountContextId?: string;
        regionId?: string;
        flavors?: OpenStackDiscoveryPayload['flavors'];
      }
  >(
    await fetch(`${apiBaseUrl}/admin/openstack/contexts/${encodeURIComponent(contextId)}/flavors${query}`, {
      headers: createAdminHeaders(token),
    }),
  );
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.flavors) ? payload.flavors : [];
}

export async function fetchPlatformImageOpenStackProperties(apiBaseUrl: string, token: string, assetId: string) {
  return readJson<PlatformImageOpenStackPropertiesPayload>(await fetch(`${apiBaseUrl}/admin/platform-images/${encodeURIComponent(assetId)}/openstack-properties`, {
    headers: createAdminHeaders(token),
  }));
}

export async function updatePlatformImageOpenStackProperties(
  apiBaseUrl: string,
  token: string,
  assetId: string,
  payload: UpdatePlatformImageOpenStackPropertiesInput,
) {
  return readJson<PlatformImageAsset & { glanceProperties?: import('@aliyun-cyber-range/platform-api-client').OpenStackGlanceHardwareProperties }>(
    await fetch(`${apiBaseUrl}/admin/platform-images/${encodeURIComponent(assetId)}`, {
      method: 'PATCH',
      headers: createAdminHeaders(token),
      body: JSON.stringify(payload),
    }),
  );
}

export async function signImageImportSloSegmentUrl(apiBaseUrl: string, token: string, jobId: string, partNumber: number, workspaceId?: string) {
  return readJson<OpenStackSloSegmentUrlPayload>(await fetch(`${apiBaseUrl}/admin/image-imports/${encodeURIComponent(jobId)}/slo/segment-url`, {
    method: 'POST',
    headers: createAdminHeaders(token, workspaceId ?? readCloudWorkspaceSelection()),
    body: JSON.stringify({ partNumber }),
  }));
}

export async function fetchImageImportSloSegments(apiBaseUrl: string, token: string, jobId: string, workspaceId?: string) {
  return readJson<OpenStackSloSegmentsStatusPayload>(await fetch(`${apiBaseUrl}/admin/image-imports/${encodeURIComponent(jobId)}/slo/segments`, {
    headers: createAdminHeaders(token, workspaceId ?? readCloudWorkspaceSelection()),
  }));
}

export async function fetchImageExports(apiBaseUrl: string, token: string) {
  const response = await readJson<ImageExportTask[] | { items: ImageExportTask[] }>(await fetch(`${apiBaseUrl}/admin/image-exports`, {
    headers: createAdminHeaders(token),
  }));
  return Array.isArray(response) ? response : response.items ?? [];
}

export async function createImageExport(apiBaseUrl: string, token: string, payload: CreateImageExportInput) {
  return readJson<ImageExportTask>(await fetch(`${apiBaseUrl}/admin/image-exports`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  }));
}

export async function fetchImageExport(apiBaseUrl: string, token: string, exportId: string) {
  return readJson<ImageExportTask>(await fetch(`${apiBaseUrl}/admin/image-exports/${encodeURIComponent(exportId)}`, {
    headers: createAdminHeaders(token),
  }));
}

export async function cancelImageExport(apiBaseUrl: string, token: string, exportId: string) {
  return readJson<ImageExportTask>(await fetch(`${apiBaseUrl}/admin/image-exports/${encodeURIComponent(exportId)}/cancel`, {
    method: 'POST',
    headers: createAdminHeaders(token),
  }));
}

export async function downloadImageExportStream(apiBaseUrl: string, token: string, exportId: string) {
  const response = await fetch(`${apiBaseUrl}/admin/image-exports/${encodeURIComponent(exportId)}/download-stream`, {
    headers: createAdminHeaders(token),
  });
  if (!response.ok) {
    throw new AdminApiError(response.status, `镜像流式下载失败 (${response.status})`);
  }
  return response.blob();
}

export async function fetchOpenStackContainerImages(apiBaseUrl: string, token: string, search?: string) {
  const query = search?.trim() ? `?search=${encodeURIComponent(search.trim())}` : '';
  return readJson<OpenStackContainerImageListResponse>(await fetch(`${apiBaseUrl}/admin/openstack/container-images${query}`, {
    headers: createAdminHeaders(token),
  }));
}

export async function syncOpenStackContainerImages(apiBaseUrl: string, token: string, registryUrl?: string) {
  return readJson<{ registryUrl: string; repositoriesScanned: number; syncedCount: number; items: OpenStackContainerImage[] }>(
    await fetch(`${apiBaseUrl}/admin/openstack/container-images/sync`, {
      method: 'POST',
      headers: createAdminHeaders(token),
      body: JSON.stringify(registryUrl ? { registryUrl } : {}),
    }),
  );
}

export async function registerOpenStackContainerImage(apiBaseUrl: string, token: string, payload: RegisterOpenStackContainerImageInput) {
  return readJson<OpenStackContainerImage>(await fetch(`${apiBaseUrl}/admin/openstack/container-images`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  }));
}

export async function deleteOpenStackContainerImage(apiBaseUrl: string, token: string, id: string, deleteFromRegistry = false) {
  const query = deleteFromRegistry ? '?deleteFromRegistry=true' : '';
  return readJson<{ removed: boolean; id: string; imageReference: string; deletedFromRegistry: boolean }>(
    await fetch(`${apiBaseUrl}/admin/openstack/container-images/${encodeURIComponent(id)}${query}`, {
      method: 'DELETE',
      headers: createAdminHeaders(token),
    }),
  );
}

export async function fetchOpenStackPricing(apiBaseUrl: string, token: string, workspaceId: string | null = readCloudWorkspaceSelection()) {
  return readJson<OpenStackPricingListResponse>(await fetch(`${apiBaseUrl}/admin/billing/openstack-pricing`, {
    headers: createAdminHeaders(token, workspaceId),
  }));
}

export async function createOpenStackPricingVersion(
  apiBaseUrl: string,
  token: string,
  payload: CreateOpenStackPricingVersionInput,
  workspaceId: string | null = readCloudWorkspaceSelection(),
) {
  return readJson<OpenStackPricingVersion>(await fetch(`${apiBaseUrl}/admin/billing/openstack-pricing`, {
    method: 'POST',
    headers: createAdminHeaders(token, workspaceId),
    body: JSON.stringify(payload),
  }));
}

export async function fetchOpenStackContainerHosts(apiBaseUrl: string, token: string, poolId?: string) {
  const query = poolId ? `?poolId=${encodeURIComponent(poolId)}` : '';
  return readJson<{ stats: Record<string, unknown>; hosts: Record<string, unknown>[] }>(
    await fetch(`${apiBaseUrl}/admin/openstack/containers/hosts${query}`, {
      headers: createAdminHeaders(token),
    }),
  );
}

export async function fetchOpenStackContainerLeases(apiBaseUrl: string, token: string, includeReleased = false) {
  const query = includeReleased ? '?includeReleased=true' : '';
  return readJson<{ targetAccessMode?: OpenStackTargetAccessMode; items: OpenStackContainerLease[] }>(await fetch(`${apiBaseUrl}/admin/openstack/containers/leases${query}`, {
    headers: createAdminHeaders(token),
  }));
}

export async function fetchOpenStackPortMappings(
  apiBaseUrl: string,
  token: string,
  query?: { resourceType?: PlatformPortMappingResourceType; resourceId?: string },
) {
  const params = new URLSearchParams();
  if (query?.resourceType) params.set('resourceType', query.resourceType);
  if (query?.resourceId) params.set('resourceId', query.resourceId);
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return readJson<{ targetAccessMode: OpenStackTargetAccessMode; items: PlatformAccessEntry[] }>(
    await fetch(`${apiBaseUrl}/admin/openstack/port-mappings${suffix}`, {
      headers: createAdminHeaders(token),
    }),
  );
}

export async function createOpenStackPortMapping(
  apiBaseUrl: string,
  token: string,
  payload: CreatePlatformPortMappingInput,
) {
  return readJson<PlatformAccessEntry>(
    await fetch(`${apiBaseUrl}/admin/openstack/port-mappings`, {
      method: 'POST',
      headers: createAdminHeaders(token),
      body: JSON.stringify(payload),
    }),
  );
}

export async function deleteOpenStackPortMapping(
  apiBaseUrl: string,
  token: string,
  id: string,
) {
  return readJson<{ ok: true; id: string; released: boolean }>(
    await fetch(`${apiBaseUrl}/admin/openstack/port-mappings/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: createAdminHeaders(token),
    }),
  );
}

export async function launchOpenStackSingleContainer(apiBaseUrl: string, token: string, payload: LaunchOpenStackSingleContainerInput) {
  return readJson<{
    accepted?: boolean;
    status?: string;
    singleInstanceId?: string;
    instanceId?: string;
    leaseId?: string;
    lease?: OpenStackContainerLease;
    [key: string]: unknown;
  }>(await fetch(`${apiBaseUrl}/admin/openstack/containers/single`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: JSON.stringify(payload),
  }));
}

export async function runOpenStackContainerAction(
  apiBaseUrl: string,
  token: string,
  instanceId: string,
  action: 'start' | 'stop' | 'reset' | 'destroy',
) {
  return readJson<Record<string, unknown>>(await fetch(`${apiBaseUrl}/admin/openstack/containers/${encodeURIComponent(instanceId)}/${action}`, {
    method: 'POST',
    headers: createAdminHeaders(token),
    body: '{}',
  }));
}

export async function snapshotOpenStackContainer(
  apiBaseUrl: string,
  token: string,
  instanceId: string,
  payload: SnapshotOpenStackContainerInput,
) {
  return readJson<{ instanceId: string; nodeKey: string; containerId: string; commitId: string; imageRef: string; digest?: string }>(
    await fetch(`${apiBaseUrl}/admin/openstack/containers/${encodeURIComponent(instanceId)}/snapshot`, {
      method: 'POST',
      headers: createAdminHeaders(token),
      body: JSON.stringify(payload),
    }),
  );
}

export async function issueOpenStackContainerExecToken(
  apiBaseUrl: string,
  token: string,
  instanceId: string,
  payload: { nodeKey?: string; shell?: string[]; user?: string; ttlSeconds?: number } = {},
  execTokenPath?: string,
) {
  const targetPath = execTokenPath ?? `/admin/openstack/containers/${encodeURIComponent(instanceId)}/exec-token`;
  const normalizedPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  return readJson<ContainerExecTokenResponse>(
    await fetch(`${apiBaseUrl}${normalizedPath}`, {
      method: 'POST',
      headers: createAdminHeaders(token),
      body: JSON.stringify(payload),
    }),
  );
}

/**
 * Keeps reverse-proxied `/api` session-cookie calls (`proxy-session`, `open-vnc`) on
 * `window.location.origin` when the page is opened via a host alias (e.g. `127.0.0.1:8443` vs
 * build-time `NEXT_PUBLIC_API_BASE_URL=https://localhost:8443/api`), so HttpOnly cookies are
 * planted on the exact origin the new tab will open.
 */
export function resolveSameOriginProxyApiBaseUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim().replace(/\/+$/, '');
  if (typeof window === 'undefined' || !window.location?.origin || !/^https?:\/\//i.test(window.location.origin)) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `${window.location.origin}${trimmed}`;
  }
  try {
    const parsed = new URL(trimmed);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    if (normalizedPath === '/api' && parsed.origin !== window.location.origin) {
      return `${window.location.origin}/api`;
    }
  } catch {
    // Keep original apiBaseUrl when unparseable.
  }
  return trimmed;
}

/**
 * Validates a relative `/container-proxy/<id>/...` path and resolves it strictly against
 * `window.location.origin` so the browser never navigates cross-host and drops `cr_cproxy`.
 */
export function resolveSameOriginContainerProxyUrl(proxyPath: string | null | undefined): string | null {
  if (typeof proxyPath !== 'string') return null;
  const trimmed = proxyPath.trim();
  if (!trimmed.startsWith('/container-proxy/') || trimmed.startsWith('//') || /[\r\n\\]/.test(trimmed)) {
    return null;
  }
  if (typeof window !== 'undefined' && window.location?.origin && /^https?:\/\//i.test(window.location.origin)) {
    const resolved = new URL(trimmed, window.location.origin);
    if (resolved.origin !== window.location.origin || !resolved.pathname.startsWith('/container-proxy/')) {
      return null;
    }
    return resolved.toString();
  }
  return trimmed;
}

/**
 * Matches API endpoints that plant the same-origin `cr_vproxy` HttpOnly cookie
 * so callers route through `resolveSameOriginProxyApiBaseUrl` with `credentials: 'include'`.
 */
export function isVncProxySessionEndpoint(path: string): boolean {
  return /\/(?:open-vnc|class-hosts\/vnc)(?:$|\?)/.test(path);
}

/**
 * Aligns platform-hosted `/vnc-proxy/...` console URLs with `window.location.origin` when the
 * user accesses the same Caddy gateway via an alias host, preserving external VNC hosts untouched.
 */
export function resolveSameOriginVncUrl(vncUrl: string | null | undefined, apiBaseUrl: string): string | null {
  if (typeof vncUrl !== 'string') return null;
  const trimmed = vncUrl.trim();
  if (!trimmed) return null;
  let parsedVnc: URL;
  try {
    parsedVnc = new URL(
      trimmed,
      typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '')
        ? window.location.origin
        : undefined,
    );
  } catch {
    return null;
  }
  if (parsedVnc.protocol !== 'http:' && parsedVnc.protocol !== 'https:') {
    return null;
  }
  if (
    typeof window !== 'undefined' &&
    window.location?.origin &&
    /^https?:\/\//i.test(window.location.origin) &&
    parsedVnc.pathname.startsWith('/vnc-proxy/')
  ) {
    try {
      const parsedApi = new URL(apiBaseUrl, window.location.origin);
      const isReverseProxyApi = parsedApi.pathname.replace(/\/+$/, '') === '/api';
      if (isReverseProxyApi && parsedVnc.origin !== window.location.origin) {
        const knownPlatformOrigins = new Set<string>();
        if (/^https?:\/\//i.test(apiBaseUrl.trim())) {
          knownPlatformOrigins.add(parsedApi.origin);
        }
        const runtimeOrigin = resolveRuntimePublicOrigin();
        if (runtimeOrigin) {
          knownPlatformOrigins.add(runtimeOrigin);
        }
        if (knownPlatformOrigins.has(parsedVnc.origin)) {
          return new URL(`${parsedVnc.pathname}${parsedVnc.search}${parsedVnc.hash}`, window.location.origin).toString();
        }
      }
    } catch {
      // Keep parsedVnc as-is if apiBaseUrl is not a valid URL.
    }
  }
  return parsedVnc.toString();
}

const HTTPS_ONLY_CLOUD_VNC_HOSTS = new Set(['g.alicdn.com', 'img.qcloud.com']);

/**
 * Validates and normalizes a VNC console URL for safe `<iframe>` embedding or new-window handoff.
 * Rejects control characters, overbroad relative paths, non-http(s) protocols, embedded credentials,
 * and non-HTTPS cloud console hosts (including explicit ports or trailing dots).
 */
export function resolveAllowedVncEmbedUrl(
  rawUrl: string | null | undefined,
  apiBaseUrl: string,
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return null;
  }

  const isRelativeVncProxy = trimmed.startsWith('/vnc-proxy/');
  const isAbsoluteHttp = /^https?:\/\//i.test(trimmed);
  if (!isRelativeVncProxy && !isAbsoluteHttp) {
    return null;
  }

  const browserOrigin =
    typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '')
      ? window.location.origin
      : undefined;

  let rawParsed: URL;
  try {
    rawParsed = new URL(trimmed, isRelativeVncProxy ? browserOrigin : undefined);
  } catch {
    return null;
  }
  if (rawParsed.protocol !== 'http:' && rawParsed.protocol !== 'https:') {
    return null;
  }
  if (!rawParsed.hostname || rawParsed.username || rawParsed.password) {
    return null;
  }
  if (isRelativeVncProxy) {
    if (!rawParsed.pathname.startsWith('/vnc-proxy/')) {
      return null;
    }
    if (browserOrigin && rawParsed.origin !== browserOrigin) {
      return null;
    }
  }

  const aligned = resolveSameOriginVncUrl(trimmed, apiBaseUrl);
  if (!aligned) return null;
  let parsed: URL;
  try {
    parsed = new URL(aligned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  if (isRelativeVncProxy && !parsed.pathname.startsWith('/vnc-proxy/')) {
    return null;
  }
  const normalizedHostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (HTTPS_ONLY_CLOUD_VNC_HOSTS.has(normalizedHostname) && parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.toString();
}

export async function issueOpenStackContainerProxySession(
  apiBaseUrl: string,
  token: string,
  instanceId: string,
  proxySessionPath?: string,
) {
  const effectiveApiBaseUrl = resolveSameOriginProxyApiBaseUrl(apiBaseUrl);
  const targetPath = proxySessionPath ?? `/admin/openstack/containers/${encodeURIComponent(instanceId)}/proxy-session`;
  const normalizedPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  return readJson<ContainerProxySessionResponse>(
    await fetch(`${effectiveApiBaseUrl}${normalizedPath}`, {
      method: 'POST',
      headers: createAdminHeaders(token),
      credentials: 'include',
      body: '{}',
    }),
  );
}

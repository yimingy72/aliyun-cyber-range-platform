import type {
  AcrImageCatalog,
  OpenStackGlanceHardwareProperties,
  ResourceAlert,
  ResourceAlertStatus,
  ResourcePatrol,
  ResourceReclaimPreview,
  ResourceReclaimResult,
} from '@aliyun-cyber-range/platform-api-client';
import {
  AdminApiError,
  apiRequest,
  confirmablePost,
  createAdminHeaders,
  isVncProxySessionEndpoint,
  readJson,
  resolveAllowedVncEmbedUrl,
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  resolveSameOriginVncUrl,
  type ConfirmableOperation,
} from './api-client';
import { readCloudWorkspaceSelection } from './cloud-workspace-selection';
import { isKeycloakAuthMode } from './runtime-config';
import type {
  AdminProfile,
  AdminUser,
  CloudAccountContext,
  CloudConfigSnapshot,
  CloudWorkspaceView,
  CollectImageCatalogItemInput,
  ContainerExecTokenResponse,
  ContainerProxySessionResponse,
  CreateImageExportInput,
  CreateImageImportInput,
  CreateOpenStackPricingVersionInput,
  CreatePlatformPortMappingInput,
  DeleteCloudAccountResult,
  ImageCatalogScopePayload,
  ImageExportTask,
  ImageImportJob,
  ImageImportUploadSession,
  InstanceOwnerFilter,
  InstanceSourceFilter,
  InstanceTypeAvailabilitySnapshot,
  LaunchOpenStackSingleContainerInput,
  OpenStackBackupEntry,
  OpenStackConnectionTestInput,
  OpenStackConnectionTestResult,
  OpenStackContainerImage,
  OpenStackContainerImageListResponse,
  OpenStackContainerLease,
  OpenStackDiscoverInput,
  OpenStackDiscoveryPayload,
  OpenStackPricingListResponse,
  OpenStackPricingVersion,
  OpenStackRegistryTestInput,
  OpenStackRegistryTestResult,
  OpenStackSloSegmentsStatusPayload,
  OpenStackSloSegmentUrlPayload,
  OpenStackTargetAccessMode,
  PackedImageTask,
  PlatformAccessEntry,
  PlatformContainerImage,
  PlatformImageAsset,
  PlatformImageAssetListPayload,
  PlatformImageOpenStackPropertiesPayload,
  PlatformImageTag,
  PlatformImageTagListPayload,
  PlatformImageView,
  PlatformPortMappingResourceType,
  ProvisionJob,
  ProvisionJobStep,
  RangeInstance,
  RangeInstanceChangePreview,
  RangeInstanceDetail,
  RangeInstanceLaunchInput,
  RangeInstanceNodeActionResult,
  RangeInstanceTemplateCopy,
  RangeNodeResetPreview,
  RangeTemplateTopologySaveInput,
  RangeTemplateView,
  RegisterOpenStackContainerImageInput,
  SaveCloudAccountInput,
  Scenario,
  ScenarioCreateInput,
  ScenarioUpdateInput,
  SingleInstanceAction,
  SingleInstanceLaunchInput,
  SingleInstanceLaunchResult,
  SingleInstanceListPayload,
  SnapshotOpenStackContainerInput,
  UpdatePlatformImageOpenStackPropertiesInput,
} from './admin-types';

export {
  AdminApiError,
  createAdminHeaders,
  isVncProxySessionEndpoint,
  readJson,
  resolveAllowedVncEmbedUrl,
  resolveSameOriginContainerProxyUrl,
  resolveSameOriginProxyApiBaseUrl,
  resolveSameOriginVncUrl,
};
export type { AdminProfile, AdminSessionPayload } from './admin-types';

const enc = encodeURIComponent;

// --- Session & Cloud Workspaces ---
export const fetchAuthenticatedAdminProfile = (base: string, token: string) =>
  apiRequest<AdminProfile>(base, token, '/admin/session', { workspaceId: null });

export const fetchCloudWorkspaces = (base: string, token: string, signal?: AbortSignal) =>
  apiRequest<CloudWorkspaceView[]>(base, token, '/admin/cloud-workspaces', { workspaceId: null, signal });

export const fetchCurrentCloudWorkspace = (base: string, token: string, cloudWorkspaceId: string | null = null) =>
  apiRequest<CloudWorkspaceView | null>(base, token, '/admin/cloud-workspaces/current', { workspaceId: cloudWorkspaceId });

export const switchCloudWorkspace = (base: string, token: string, workspaceId: string) =>
  apiRequest<CloudWorkspaceView>(base, token, `/admin/cloud-workspaces/${enc(workspaceId)}/switch`, { method: 'POST', body: {} });

export const deleteCloudAccount = (base: string, token: string, workspaceId: string) =>
  apiRequest<DeleteCloudAccountResult>(base, token, `/admin/cloud-workspaces/${enc(workspaceId)}`, { method: 'DELETE' });

export const saveCloudAccount = (base: string, token: string, input: SaveCloudAccountInput) =>
  apiRequest<CloudAccountContext>(base, token, '/admin/cloud-contexts', { method: 'POST', body: input });

export const fetchCloudAccountContexts = (base: string, token: string, includeInactive = false) =>
  apiRequest<CloudAccountContext[]>(base, token, '/admin/cloud-contexts', { query: includeInactive ? { includeInactive: 'true' } : undefined });

export const saveCloudConfig = (base: string, token: string, payload: Partial<CloudConfigSnapshot>, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  apiRequest<CloudConfigSnapshot>(base, token, '/admin/system-config', { method: 'PATCH', workspaceId, body: payload });

export const fetchInstanceTypeAvailability = (base: string, token: string, cpu: number, memory: number, platformImageAssetId?: string) =>
  apiRequest<InstanceTypeAvailabilitySnapshot>(base, token, '/admin/system-config/instance-type-availability', {
    query: { cpu, memory, platformImageAssetId },
  });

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

export const platformBackup = (base: string, token: string, workspaceId: string, action: 'status' | 'backup' | 'discover' | 'bind', location?: PlatformBackupLocation) =>
  apiRequest<PlatformBackupStatus>(base, token, `/admin/cloud-contexts/${enc(workspaceId)}/backup${action === 'status' ? '' : `/${action}`}`, {
    method: action === 'status' ? 'GET' : 'POST',
    workspaceId,
    cache: 'no-store',
    ...(action === 'bind' ? { body: location } : {}),
  });

// --- Resource Alerts ---
export const fetchResourcePatrol = (base: string, token: string, signal?: AbortSignal) =>
  apiRequest<ResourcePatrol>(base, token, '/admin/resource-alerts/patrol', { signal });

export const setResourcePatrolManager = (base: string, token: string, managerUserId: string) =>
  apiRequest<ResourcePatrol>(base, token, '/admin/resource-alerts/patrol', { method: 'POST', body: { managerUserId } });

export const fetchResourceAlerts = (base: string, token: string, status?: ResourceAlertStatus, signal?: AbortSignal) =>
  apiRequest<ResourceAlert[]>(base, token, '/admin/resource-alerts', { query: { status }, signal });

export const previewResourceReclaim = (base: string, token: string, id: string) =>
  apiRequest<ResourceReclaimPreview>(base, token, `/admin/resource-alerts/${enc(id)}/preview`);

export async function reclaimResourceAlert(
  base: string, token: string, preview: ResourceReclaimPreview, workspaceId: string, operation: ConfirmableOperation,
) {
  const response = await apiRequest<ResourceReclaimResult | { result: ResourceReclaimResult }>(
    base, token, `/admin/resource-alerts/${enc(preview.alertId)}/reclaim`,
    {
      method: 'POST', workspaceId, body: { planDigest: preview.planDigest },
      headers: { 'x-idempotency-key': operation.idempotencyKey, 'x-confirmation-id': operation.confirmationId },
    },
  );
  return 'result' in response ? response.result : response;
}

// --- Packed Images & ACR ---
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

export const fetchPackedImageTasks = (base: string, token: string, sourceRangeInstanceId?: string) =>
  apiRequest<PackedImageTask[]>(base, token, '/admin/packed-images', { query: { sourceRangeInstanceId } });

export const verifyPackedImageTask = (base: string, token: string, taskId: string) =>
  apiRequest<PackedImageTask>(base, token, `/admin/packed-images/${enc(taskId)}/verify`, { method: 'POST', body: {} });

export const fetchAcrImageCatalog = (base: string, token: string, page: number, pageSize: number, search: string) =>
  apiRequest<AcrImageCatalog>(base, token, '/admin/image-catalog/acr', { query: { page, pageSize, search: search.slice(0, 253) } });

export const syncAcrImageCatalog = (base: string, token: string) =>
  apiRequest<{ state: 'running' }>(base, token, '/admin/image-catalog/acr/sync', { method: 'POST' });

export const fetchPlatformContainerImages = (base: string, token: string) =>
  apiRequest<{ items: PlatformContainerImage[] }>(base, token, '/admin/platform-container-images');

export const removePlatformContainerImage = (base: string, token: string, id: string) =>
  apiRequest<{ removed: boolean; id: string }>(base, token, `/admin/platform-container-images/${enc(id)}`, { method: 'DELETE' });

// --- Scenarios / Range Templates ---
export const fetchRangeTemplates = (base: string, token: string, view: RangeTemplateView, options?: { creator?: 'me'; templateId?: string }) =>
  apiRequest<Scenario[]>(base, token, '/admin/scenarios', { query: { view, creator: options?.creator, templateId: options?.templateId } });

export const fetchRangeTemplateById = (base: string, token: string, id: string) =>
  apiRequest<Scenario>(base, token, `/admin/scenarios/${id}`);

export const createRangeTemplate = (base: string, token: string, payload: ScenarioCreateInput) =>
  apiRequest<Scenario>(base, token, '/admin/scenarios', { method: 'POST', body: payload });

export const cloneRangeTemplate = (base: string, token: string, id: string, view?: 'platform') =>
  apiRequest<Scenario>(base, token, `/admin/scenarios/${id}/clone`, { method: 'POST', query: { view } });

export const updateRangeTemplate = (base: string, token: string, id: string, payload: ScenarioUpdateInput) =>
  apiRequest<Scenario>(base, token, `/admin/scenarios/${id}`, { method: 'PATCH', body: payload });

export const shareRangeTemplate = (base: string, token: string, id: string, payload: { expectedRevision: number }) =>
  apiRequest<Scenario>(base, token, `/admin/scenarios/${id}/share`, { method: 'POST', body: payload });

export const unshareRangeTemplate = (base: string, token: string, id: string, payload: { expectedRevision: number }) =>
  apiRequest<Scenario>(base, token, `/admin/scenarios/${id}/unshare`, { method: 'POST', body: payload });

export const validateAndSaveRangeTemplate = (base: string, token: string, id: string, payload: RangeTemplateTopologySaveInput) =>
  apiRequest<Scenario>(base, token, `/admin/scenarios/${id}/validate-and-save`, { method: 'POST', body: payload });

export const deleteRangeTemplate = (base: string, token: string, id: string) =>
  apiRequest<void>(base, token, `/admin/scenarios/${id}`, { method: 'DELETE', responseType: 'void' });

// --- Range & Single Instances ---
type InstanceListOptions = { view?: 'active' | 'history'; owner?: InstanceOwnerFilter; source?: InstanceSourceFilter; creator?: 'me'; instanceId?: string; historyJobs?: boolean };

const fetchInstanceDirectory = <T,>(base: string, token: string, collection: 'ranges' | 'instances', options?: InstanceListOptions) =>
  apiRequest<T>(base, token, `/admin/${collection}`, {
    query: {
      view: options?.view,
      historyJobs: options?.historyJobs ? 'true' : undefined,
      owner: options?.owner,
      source: options?.source && options.source !== 'all' ? options.source : undefined,
      creator: options?.creator,
      instanceId: options?.instanceId,
    },
  });

export const fetchRangeInstances = (base: string, token: string, options?: InstanceListOptions) =>
  fetchInstanceDirectory<RangeInstance[]>(base, token, 'ranges', options);

export const fetchRangeInstanceDetail = (base: string, token: string, id: string) =>
  apiRequest<RangeInstanceDetail>(base, token, `/admin/ranges/${id}`);

export const fetchSingleInstances = (base: string, token: string, options?: InstanceListOptions) =>
  fetchInstanceDirectory<RangeInstance[] | SingleInstanceListPayload>(base, token, 'instances', options);

export const fetchProvisionJobs = (base: string, token: string, options?: { instanceMode?: 'single' | 'range' }) =>
  apiRequest<ProvisionJob[]>(base, token, '/admin/provision-jobs', { query: { instanceMode: options?.instanceMode } });

export async function fetchProvisionJobDetail(base: string, token: string, id: string) {
  const [job, steps] = await Promise.all([
    apiRequest<ProvisionJob>(base, token, `/admin/provision-jobs/${id}`),
    apiRequest<ProvisionJobStep[]>(base, token, `/admin/provision-jobs/${id}/steps`),
  ]);
  return { job, steps };
}

export const launchSingleInstances = (base: string, token: string, payload: SingleInstanceLaunchInput, idempotencyKey: string) =>
  apiRequest<SingleInstanceLaunchResult>(base, token, '/admin/instances/launch', {
    method: 'POST', body: payload, headers: { 'x-idempotency-key': idempotencyKey },
  });

export const triggerSingleInstanceAction = (base: string, token: string, id: string, action: SingleInstanceAction, payload: Record<string, unknown>) =>
  apiRequest<Record<string, unknown>>(
    base, token,
    action === 'destroy' || action === 'retry' ? `/admin/instances/${id}/${action}` : `/admin/instances/${id}/actions/${action}`,
    {
      method: 'POST',
      body: payload,
      sameOriginProxy: action === 'open-vnc',
      credentials: action === 'open-vnc' ? 'include' : undefined,
    },
  );

export const destroySingleInstanceBatch = (base: string, token: string, id: string) =>
  apiRequest<{ batchId: string; jobCount: number }>(base, token, `/admin/instances/batches/${id}/destroy-all`, { method: 'POST' });

export const saveRangeInstanceDraft = (
  base: string, token: string, id: string,
  payload: { draftTopologyGraph: Record<string, unknown>; draftTopologySpec: Record<string, unknown>; draftScenarioTemplateSpec: Record<string, unknown>; draftCompiledProvisionSpec: Record<string, unknown>; expectedDraftRevision: number },
) => apiRequest<RangeInstanceDetail>(base, token, `/admin/ranges/${id}/draft`, { method: 'PATCH', body: payload });

export const applyRangeInstanceDraft = (base: string, token: string, id: string, expectedDraftRevision: number, previewToken: string) =>
  apiRequest<ProvisionJob>(base, token, `/admin/ranges/${enc(id)}/apply`, { method: 'POST', body: { expectedDraftRevision, previewToken } });

export const previewRangeInstanceDraft = (base: string, token: string, id: string, expectedDraftRevision: number) =>
  apiRequest<RangeInstanceChangePreview>(base, token, `/admin/ranges/${enc(id)}/preview`, { method: 'POST', body: { expectedDraftRevision } });

export const saveRangeInstanceAsTemplate = (base: string, token: string, id: string, input: { name: string; description?: string; expectedDraftRevision: number }, idempotencyKey: string) =>
  apiRequest<RangeInstanceTemplateCopy>(base, token, `/admin/ranges/${enc(id)}/templates`, {
    method: 'POST', body: input, headers: { 'x-idempotency-key': idempotencyKey },
  });

export const runRangeInstanceNodeAction = (
  base: string, token: string, rangeInstanceId: string, nodeId: string,
  action: 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns',
  payload: Record<string, string>,
) => apiRequest<RangeInstanceNodeActionResult>(
  base, token, `/admin/ranges/${enc(rangeInstanceId)}/nodes/${enc(nodeId)}/actions/${action}`,
  {
    method: 'POST',
    body: payload,
    sameOriginProxy: action === 'open-vnc',
    credentials: action === 'open-vnc' ? 'include' : undefined,
    signal: action === 'verify-dns' ? AbortSignal.timeout(180_000) : undefined,
  },
);

export const previewRangeInstanceNodeReset = (base: string, token: string, rangeId: string, nodeId: string, workspaceId: string) =>
  apiRequest<RangeNodeResetPreview>(base, token, `/admin/ranges/${enc(rangeId)}/nodes/${enc(nodeId)}/reset-preview`, { workspaceId });

export type RangeNodeResetOperation = ConfirmableOperation;

export async function resetRangeInstanceNode(
  base: string, token: string, preview: RangeNodeResetPreview, confirmedNodeName: string, workspaceId: string, operation: RangeNodeResetOperation,
) {
  if (confirmedNodeName !== preview.nodeName || !workspaceId || !operation.idempotencyKey) {
    throw new Error('请核对当前配置并输入完整节点名称。');
  }
  const path = `/admin/ranges/${enc(preview.rangeInstanceId)}/nodes/${enc(preview.nodeId)}/actions/reset`;
  const send = () => apiRequest<RangeInstanceNodeActionResult>(base, token, path, {
    method: 'POST', workspaceId, body: { planDigest: preview.planDigest, confirmedNodeName },
    headers: { 'x-idempotency-key': operation.idempotencyKey, 'x-confirmation-id': operation.confirmationId },
  });
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof AdminApiError) || error.status !== 409 || operation.confirmationId) throw error;
    const challenge = error.details as { code?: string; confirmationId?: string; idempotencyKey?: string; summary?: Record<string, unknown> } | undefined;
    if (challenge?.code !== 'CONFIRMATION_REQUIRED') throw error;
    if (
      typeof challenge.confirmationId !== 'string' || !challenge.confirmationId || challenge.idempotencyKey !== operation.idempotencyKey
      || !challenge.summary || challenge.summary.planDigest !== preview.planDigest || challenge.summary.nodeId !== preview.nodeId
      || challenge.summary.rangeInstanceId !== preview.rangeInstanceId || challenge.summary.instanceId !== preview.instanceId
      || challenge.summary.systemDiskId !== preview.systemDiskId || challenge.summary.nodeName !== confirmedNodeName
      || challenge.summary.systemDiskDataWillBeLost !== true || challenge.summary.dataDisksReset !== false
    ) {
      throw new Error('服务端确认目标与当前预览不符，未提交重置。请重新打开核验。');
    }
    operation.confirmationId = challenge.confirmationId;
    return send();
  }
}

export const launchRangeInstance = (base: string, token: string, payload: RangeInstanceLaunchInput, idempotencyKey: string) =>
  apiRequest<RangeInstance>(base, token, '/admin/ranges/launch', {
    method: 'POST', body: payload, headers: { 'x-idempotency-key': idempotencyKey },
  });

export const fetchRangeInstanceAccess = (base: string, token: string, id: string) =>
  apiRequest<Pick<RangeInstance, 'id' | 'runtimeCredentials' | 'accessEntry'>>(base, token, `/admin/ranges/${enc(id)}/access`);

export const triggerRangeAction = (base: string, token: string, id: string, action: 'create' | 'destroy' | 'retry', idempotencyKey?: string) =>
  apiRequest<ProvisionJob>(base, token, `/admin/ranges/${id}/${action}`, {
    method: 'POST', headers: { 'x-idempotency-key': idempotencyKey },
  });

export type RangeRecoveryStatus = { state: 'unconfirmed' } | { state: 'accepted'; jobId: string } | { state: 'rejected'; errorCode: string | null };

export const fetchRangeRecoveryStatus = (base: string, token: string, id: string, trigger: 'retry' | 'destroy', key: string) =>
  apiRequest<RangeRecoveryStatus>(base, token, `/admin/ranges/${enc(id)}/recovery/${trigger}`, { headers: { 'x-idempotency-key': key } });

// --- Billing Exports & Workspace Members ---
export const exportPlatformBillingCsv = (base: string, token: string, options?: { startAt?: string; endAt?: string }, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  apiRequest<string>(base, token, '/admin/billing/export/platform.csv', { query: options, workspaceId, responseType: 'text' });

export const exportBillingUsersCsv = (base: string, token: string, options?: { startAt?: string; endAt?: string }, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  apiRequest<string>(base, token, '/admin/billing/export/users.csv', { query: options, workspaceId, responseType: 'text' });

export const exportBillingUserItemsCsv = (base: string, token: string, userId: string, options?: { startAt?: string; endAt?: string }, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  apiRequest<string>(base, token, `/admin/billing/export/users/${userId}.csv`, { query: options, workspaceId, responseType: 'text' });

export async function fetchAdminUsers(base: string, token: string, workspaceId: string | null = readCloudWorkspaceSelection()): Promise<AdminUser[]> {
  const isKeycloak = isKeycloakAuthMode();
  const path = isKeycloak ? '/admin/billing/workspace-members' : '/admin/users';
  const response = await fetch(`${base}${path}`, { headers: createAdminHeaders(token, workspaceId) });
  if (!isKeycloak && (response.status === 403 || response.status === 404)) {
    const fallback = await fetch(`${base}/admin/billing/workspace-members`, { headers: createAdminHeaders(token, workspaceId) });
    if (fallback.ok) return readJson<AdminUser[]>(fallback, token);
  }
  return readJson<AdminUser[]>(response, token);
}

// --- Image Center ---
export const fetchPublicImageCatalogScope = (base: string, token: string) =>
  apiRequest<ImageCatalogScopePayload>(base, token, '/admin/image-catalog/public');

export const fetchCustomImageCatalogScope = (base: string, token: string) =>
  apiRequest<ImageCatalogScopePayload>(base, token, '/admin/image-catalog/custom');

export const syncPublicImages = (base: string, token: string) =>
  apiRequest<ImageCatalogScopePayload>(base, token, '/admin/image-catalog/public/sync', { method: 'POST' });

export const syncCustomImages = (base: string, token: string) =>
  apiRequest<ImageCatalogScopePayload>(base, token, '/admin/image-catalog/custom/sync', { method: 'POST' });

export const fetchPlatformImages = (base: string, token: string, view: PlatformImageView | 'selectable' = 'platform', options?: { creator?: 'me'; assetId?: string }) =>
  apiRequest<PlatformImageAssetListPayload>(base, token, '/admin/platform-images', { query: { view, creator: options?.creator, assetId: options?.assetId } });

export const fetchPlatformImageTags = (base: string, token: string) =>
  apiRequest<PlatformImageTagListPayload>(base, token, '/admin/platform-image-tags');

export const createPlatformImageTag = (base: string, token: string, name: string) =>
  apiRequest<PlatformImageTag>(base, token, '/admin/platform-image-tags', { method: 'POST', body: { name } });

export const deletePlatformImageTag = (base: string, token: string, id: string) =>
  apiRequest<{ removed: boolean; platformImageTagId: string }>(base, token, `/admin/platform-image-tags/${enc(id)}`, { method: 'DELETE' });

export const setPlatformImageTags = (base: string, token: string, id: string, tagIds: string[]) =>
  apiRequest<PlatformImageAsset>(base, token, `/admin/platform-images/${enc(id)}/tags`, { method: 'PUT', body: { tagIds } });

export const fetchImageImportJobs = (base: string, token: string) =>
  apiRequest<{ items: ImageImportJob[] }>(base, token, '/admin/image-imports');

export const createImageImport = (base: string, token: string, payload: CreateImageImportInput) =>
  apiRequest<ImageImportUploadSession>(base, token, '/admin/image-imports', { method: 'POST', body: payload });

export const completeImageImport = (base: string, token: string, id: string, workspaceId?: string) =>
  apiRequest<ImageImportJob>(base, token, `/admin/image-imports/${enc(id)}/complete`, { method: 'POST', workspaceId: workspaceId ?? readCloudWorkspaceSelection() });

export const retryImageImport = (base: string, token: string, id: string) =>
  apiRequest<ImageImportJob>(base, token, `/admin/image-imports/${enc(id)}/retry`, { method: 'POST' });

export const collectPlatformImage = (base: string, token: string, payload: CollectImageCatalogItemInput) =>
  apiRequest<PlatformImageAsset>(base, token, '/admin/platform-images', { method: 'POST', body: payload });

export const renamePlatformImage = (base: string, token: string, id: string, displayName: string) =>
  apiRequest<PlatformImageAsset>(base, token, `/admin/platform-images/${id}`, { method: 'PATCH', body: { displayName } });

export const publishPlatformImage = (base: string, token: string, id: string) =>
  apiRequest<PlatformImageAsset>(base, token, `/admin/platform-images/${id}/publish`, { method: 'POST' });

export const unpublishPlatformImage = (base: string, token: string, id: string) =>
  apiRequest<PlatformImageAsset>(base, token, `/admin/platform-images/${id}/unpublish`, { method: 'POST' });

export const deleteOwnedPlatformImage = (base: string, token: string, id: string) =>
  apiRequest<{ removed: boolean; snapshotId: string }>(base, token, `/admin/platform-images/${enc(id)}/cloud-image`, { method: 'DELETE' });

export const removePlatformImage = (base: string, token: string, id: string) =>
  apiRequest<void>(base, token, `/admin/platform-images/${id}`, { method: 'DELETE', responseType: 'void' });

export async function deleteCustomImageSnapshot(base: string, token: string, snapshotId: string, options: { deleteOwnedSnapshots: boolean } = { deleteOwnedSnapshots: false }) {
  const result = await apiRequest<{ removed?: boolean; status?: string } | void>(
    base, token, `/admin/image-catalog/custom/${snapshotId}`,
    {
      method: 'DELETE',
      query: options.deleteOwnedSnapshots ? { deleteOwnedSnapshots: 'true' } : undefined,
      responseType: options.deleteOwnedSnapshots ? 'json' : 'void',
    },
  );
  if (options.deleteOwnedSnapshots && (!result || result.removed !== true || result.status !== 'deleted')) {
    throw new AdminApiError(409, '镜像及快照回收尚未全部确认，请稍后继续回收。', result);
  }
}

// --- OpenStack Integration ---
export const testOpenStackConnection = (base: string, token: string, payload: OpenStackConnectionTestInput) =>
  apiRequest<OpenStackConnectionTestResult>(base, token, '/admin/openstack/test-connection', { method: 'POST', workspaceId: null, body: payload });

export const testOpenStackRegistryConnection = (base: string, token: string, payload: OpenStackRegistryTestInput) =>
  apiRequest<OpenStackRegistryTestResult>(base, token, '/admin/openstack/test-registry', { method: 'POST', workspaceId: null, body: payload });

export const discoverOpenStackResources = (base: string, token: string, payload: OpenStackDiscoverInput) =>
  apiRequest<OpenStackDiscoveryPayload>(base, token, '/admin/openstack/discover', { method: 'POST', workspaceId: null, body: payload });

type OpenStackFlavorsPayload = OpenStackDiscoveryPayload['flavors'] | { flavors?: OpenStackDiscoveryPayload['flavors']; items?: OpenStackDiscoveryPayload['flavors'] };
const unwrapFlavors = (payload: OpenStackFlavorsPayload) =>
  Array.isArray(payload) ? payload : Array.isArray(payload?.flavors) ? payload.flavors : Array.isArray(payload?.items) ? payload.items : [];

export const fetchOpenStackFlavors = async (base: string, token: string, contextId: string, regionId?: string) =>
  unwrapFlavors(await apiRequest<OpenStackFlavorsPayload>(base, token, `/admin/openstack/contexts/${enc(contextId)}/flavors`, { query: { regionId } }));

export const fetchWorkspaceOpenStackFlavors = async (base: string, token: string, regionId?: string, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  unwrapFlavors(await apiRequest<OpenStackFlavorsPayload>(base, token, '/admin/openstack/flavors', { query: { regionId }, workspaceId }));

export const fetchPlatformImageOpenStackProperties = (base: string, token: string, assetId: string) =>
  apiRequest<PlatformImageOpenStackPropertiesPayload>(base, token, `/admin/platform-images/${enc(assetId)}/openstack-properties`);

export const updatePlatformImageOpenStackProperties = (base: string, token: string, assetId: string, payload: UpdatePlatformImageOpenStackPropertiesInput) =>
  apiRequest<PlatformImageAsset & { glanceProperties?: OpenStackGlanceHardwareProperties }>(base, token, `/admin/platform-images/${enc(assetId)}`, { method: 'PATCH', body: payload });

export const signImageImportSloSegmentUrl = (base: string, token: string, jobId: string, partNumber: number, workspaceId?: string) =>
  apiRequest<OpenStackSloSegmentUrlPayload>(base, token, `/admin/image-imports/${enc(jobId)}/slo/segment-url`, {
    method: 'POST', workspaceId: workspaceId ?? readCloudWorkspaceSelection(), body: { partNumber },
  });

export const fetchImageImportSloSegments = (base: string, token: string, jobId: string, workspaceId?: string) =>
  apiRequest<OpenStackSloSegmentsStatusPayload>(base, token, `/admin/image-imports/${enc(jobId)}/slo/segments`, {
    workspaceId: workspaceId ?? readCloudWorkspaceSelection(),
  });

export const fetchImageExports = async (base: string, token: string) => {
  const res = await apiRequest<ImageExportTask[] | { items: ImageExportTask[] }>(base, token, '/admin/image-exports');
  return Array.isArray(res) ? res : res.items ?? [];
};

export const createImageExport = (base: string, token: string, payload: CreateImageExportInput) =>
  apiRequest<ImageExportTask>(base, token, '/admin/image-exports', { method: 'POST', body: payload });

export const fetchImageExport = (base: string, token: string, exportId: string) =>
  apiRequest<ImageExportTask>(base, token, `/admin/image-exports/${enc(exportId)}`);

export const cancelImageExport = (base: string, token: string, exportId: string) =>
  apiRequest<ImageExportTask>(base, token, `/admin/image-exports/${enc(exportId)}/cancel`, { method: 'POST' });

export const downloadImageExportStream = (base: string, token: string, exportId: string) =>
  apiRequest<Blob>(base, token, `/admin/image-exports/${enc(exportId)}/download-stream`, { responseType: 'blob' });

export const fetchOpenStackContainerImages = (base: string, token: string, search?: string, signal?: AbortSignal) =>
  apiRequest<OpenStackContainerImageListResponse>(base, token, '/admin/openstack/container-images', { query: { search: search?.trim() }, signal });

export const syncOpenStackContainerImages = (base: string, token: string, registryUrl?: string) =>
  apiRequest<{ registryUrl: string; repositoriesScanned: number; syncedCount: number; items: OpenStackContainerImage[] }>(
    base, token, '/admin/openstack/container-images/sync', { method: 'POST', body: registryUrl ? { registryUrl } : {} },
  );

export const registerOpenStackContainerImage = (base: string, token: string, payload: RegisterOpenStackContainerImageInput) =>
  apiRequest<OpenStackContainerImage>(base, token, '/admin/openstack/container-images', { method: 'POST', body: payload });

export const deleteOpenStackContainerImage = (base: string, token: string, id: string, deleteFromRegistry = false) =>
  apiRequest<{ removed: boolean; id: string; imageReference: string; deletedFromRegistry: boolean }>(
    base, token, `/admin/openstack/container-images/${enc(id)}`, { method: 'DELETE', query: deleteFromRegistry ? { deleteFromRegistry: 'true' } : undefined },
  );

export const fetchOpenStackPricing = (base: string, token: string, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  apiRequest<OpenStackPricingListResponse>(base, token, '/admin/billing/openstack-pricing', { workspaceId });

export const createOpenStackPricingVersion = (base: string, token: string, payload: CreateOpenStackPricingVersionInput, workspaceId: string | null = readCloudWorkspaceSelection()) =>
  apiRequest<OpenStackPricingVersion>(base, token, '/admin/billing/openstack-pricing', { method: 'POST', workspaceId, body: payload });

export const fetchOpenStackContainerLeases = (base: string, token: string, includeReleased = false) =>
  apiRequest<{ targetAccessMode?: OpenStackTargetAccessMode; items: OpenStackContainerLease[] }>(
    base, token, '/admin/openstack/containers/leases', { query: includeReleased ? { includeReleased: 'true' } : undefined },
  );

export const fetchOpenStackPortMappings = (base: string, token: string, query?: { resourceType?: PlatformPortMappingResourceType; resourceId?: string }) =>
  apiRequest<{ targetAccessMode: OpenStackTargetAccessMode; items: PlatformAccessEntry[] }>(base, token, '/admin/openstack/port-mappings', { query });

export const createOpenStackPortMapping = (base: string, token: string, payload: CreatePlatformPortMappingInput) =>
  apiRequest<PlatformAccessEntry>(base, token, '/admin/openstack/port-mappings', { method: 'POST', body: payload });

export const deleteOpenStackPortMapping = (base: string, token: string, id: string) =>
  apiRequest<{ ok: true; id: string; released: boolean }>(base, token, `/admin/openstack/port-mappings/${enc(id)}`, { method: 'DELETE' });

export const launchOpenStackSingleContainer = (base: string, token: string, payload: LaunchOpenStackSingleContainerInput) =>
  apiRequest<{ accepted?: boolean; status?: string; singleInstanceId?: string; instanceId?: string; leaseId?: string; lease?: OpenStackContainerLease; [key: string]: unknown }>(
    base, token, '/admin/openstack/containers/single', { method: 'POST', body: payload },
  );

export const runOpenStackContainerAction = (base: string, token: string, instanceId: string, action: 'start' | 'stop' | 'reset' | 'destroy') =>
  apiRequest<Record<string, unknown>>(base, token, `/admin/openstack/containers/${enc(instanceId)}/${action}`, { method: 'POST', body: {} });

export const snapshotOpenStackContainer = (base: string, token: string, instanceId: string, payload: SnapshotOpenStackContainerInput) =>
  apiRequest<{ instanceId: string; nodeKey: string; containerId: string; commitId: string; imageRef: string; digest?: string }>(
    base, token, `/admin/openstack/containers/${enc(instanceId)}/snapshot`, { method: 'POST', body: payload },
  );

export const issueOpenStackContainerExecToken = (
  base: string, token: string, instanceId: string,
  payload: { nodeKey?: string; shell?: string[]; user?: string; ttlSeconds?: number } = {},
  execTokenPath?: string,
) => apiRequest<ContainerExecTokenResponse>(
  base, token, execTokenPath ?? `/admin/openstack/containers/${enc(instanceId)}/exec-token`,
  { method: 'POST', body: payload, sameOriginProxy: true },
);

export const issueOpenStackContainerProxySession = (
  base: string, token: string, instanceId: string, proxySessionPath?: string, payload?: { nodeId?: string; nodeKey?: string },
) => apiRequest<ContainerProxySessionResponse>(
  base, token, proxySessionPath ?? `/admin/openstack/containers/${enc(instanceId)}/proxy-session`,
  { method: 'POST', body: payload ?? {}, sameOriginProxy: true, credentials: 'include' },
);

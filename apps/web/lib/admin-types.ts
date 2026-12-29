import type { CompiledProvisionSpec } from './compiled-provision-spec';
import type { ScenarioTemplateSpec } from './scenario-template-spec';
import type { HostDnsConfig } from '@aliyun-cyber-range/scenario-runtime';
import type {
  AcrMatch,
  CloudAccountContext as PlatformCloudAccountContext,
  CloudAccountRemovalResult,
  CloudProvider,
  CloudWorkspaceCapabilities,
  CloudWorkspaceView as PlatformCloudWorkspaceView,
  HostCloudReleaseDeadline,
  ImageImportUploadStrategy,
  InstanceSource,
  OpenStackCompatibilityPreset,
  OpenStackGlanceHardwareProperties,
  OpenStackTargetAccessMode,
  PlatformAccessEntry,
  PlatformImageTag,
  RangeNodeDnsVerification,
  SaveRangeInstanceAsTemplateResult,
} from '@aliyun-cyber-range/platform-api-client';

export type {
  CloudProvider,
  CloudWorkspaceCapabilities,
  CreateImageExportInput,
  CreateOpenStackPricingVersionInput,
  CreatePlatformPortMappingInput,
  ImageExportTask,
  ImageImportUploadStrategy,
  InstanceOwnerFilter,
  InstanceTypeAvailabilityMatch,
  InstanceTypeAvailabilitySnapshot,
  OpenStackCompatibilityPreset,
  OpenStackConnectionTestInput,
  OpenStackConnectionTestResult,
  OpenStackContainerHostPoolConfig,
  OpenStackContainerImage,
  OpenStackContainerImageListResponse,
  OpenStackContainerRegistryConfig,
  OpenStackContainerRegistryType,
  OpenStackDiscoverInput,
  OpenStackDiscoveryPayload,
  OpenStackEndpointOverrideKey,
  OpenStackGlanceHardwareProperties,
  OpenStackPricingListResponse,
  OpenStackPricingVersion,
  OpenStackProviderConfig,
  OpenStackRegistryTestInput,
  OpenStackRegistryTestResult,
  OpenStackTargetAccessMode,
  PaginatedResult,
  PlatformAccessEntry,
  PlatformImageTag,
  PlatformImageView,
  PlatformPortMappingResourceType,
  RangeInstanceChangePreview,
  RangeNodeDnsVerification,
  RangeNodeResetPreview,
  RangeTemplateView,
  RegisterOpenStackContainerImageInput,
  SaveCloudAccountInput,
} from '@aliyun-cyber-range/platform-api-client';

export type CloudAccountContext = PlatformCloudAccountContext & { lastError?: string | null };
export type CloudWorkspaceView = Omit<PlatformCloudWorkspaceView, 'contexts'> & { contexts: CloudAccountContext[] };
export type InstanceSourceFilter = InstanceSource;
export type DeleteCloudAccountResult = CloudAccountRemovalResult;
export type RangeInstanceTemplateCopy = SaveRangeInstanceAsTemplateResult;

export type AdminProfile = {
  id: string;
  username: string;
  role: 'admin' | 'user';
  accountLifecycle?: 'staff' | 'class_managed' | 'legacy_review';
  learnerLogin?: { username: string; classId: string; classCode: string };
  currentClass?: { name: string; expiresAt: string | null };
  isPlatformManager?: boolean;
  cloudWorkspaceId?: string | null;
  rbacMode?: 'off' | 'shadow' | 'enforce';
  roles?: Array<{ id: string; name: string }>;
  modules?: Array<'workbench' | 'range' | 'teaching' | 'assessment'>;
  workspaceOptional?: boolean;
  permissions?: string[];
  permissionGrants?: Array<{ scopeType: 'platform' | 'workspace' | 'class'; scopeId: string; permissions: string[] }>;
};

export type AdminSessionPayload = {
  token: string;
  idToken?: string | null;
  refreshToken?: string | null;
  sessionGeneration?: number;
  profile: AdminProfile;
};

export type AdminUserRole = AdminProfile['role'];
export type AdminUserStatus = 'active' | 'disabled';
export type ResourceVisibility = 'private' | 'platform';

export type AdminUser = {
  id: string;
  username: string;
  loginUsername?: string;
  role: AdminUserRole;
  status: AdminUserStatus;
  isCurrentUser?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type RangeTemplateCompiledResource = {
  id: string;
  type: string;
  provider: CloudProvider;
  config: Record<string, unknown>;
};

export type RangeTemplateCompiledSpec = {
  schemaVersion: string;
  resources: RangeTemplateCompiledResource[];
  topology?: { vpcCidr: string; publicEntryHostKey: string; networkZoneKeys: string[]; hostKeys: string[] };
};

export type RangeTemplateNetworkZone = { key: string; name: string; purpose: string; cidr: string; isPublicEntry?: boolean };
export type RangeTemplateHost = { key: string; name: string; hostName?: string | null; zoneKey: string; role: string; privateIp: string; exposePublic?: boolean; dns?: HostDnsConfig };
export type RangeTemplateEntryProtocol = { protocol: string; port: number };
export type RangeTemplatePublicEntry = { hostKey: string; protocols: RangeTemplateEntryProtocol[] };

export type RangeTemplateTopologySpec = {
  vpcCidr: string;
  networkZones: RangeTemplateNetworkZone[];
  hosts: RangeTemplateHost[];
  publicEntry: RangeTemplatePublicEntry;
  executionPolicies?: Record<string, unknown>;
};

export type RangeTemplate = {
  id: string;
  name?: string | null;
  createdBy?: string | null;
  ownerUserId?: string | null;
  canManage?: boolean;
  visibility?: ResourceVisibility;
  status: 'private' | 'published';
  revision: number;
  description?: string | null;
  slug: string;
  cloudProvider?: CloudProvider;
  iacType?: 'opentofu' | 'terraform';
  topologySpec?: RangeTemplateTopologySpec | null;
  topologyGraph?: Record<string, unknown> | null;
  scenarioTemplateSpec?: ScenarioTemplateSpec | null;
  compiledProvisionSpec?: CompiledProvisionSpec | null;
  compiledSpec?: RangeTemplateCompiledSpec | null;
  variableSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  defaultNetworkPolicy?: Record<string, unknown> | null;
  nodeCount?: number;
  zoneCount?: number;
  hostCount?: number;
};

export type RangeTemplateCreateInput = {
  name: string;
  description?: string;
  topologySpec: RangeTemplateTopologySpec;
  topologyGraph: Record<string, unknown>;
  scenarioTemplateSpec: ScenarioTemplateSpec;
  compiledProvisionSpec: CompiledProvisionSpec;
  compiledSpec: RangeTemplateCompiledSpec;
  variableSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  defaultNetworkPolicy?: Record<string, unknown>;
};

export type RangeTemplateUpdateInput = { expectedRevision: number; name?: string; description?: string };
export type RangeTemplateTopologySaveInput = {
  expectedRevision: number;
  topologySpec: RangeTemplateTopologySpec;
  topologyGraph: Record<string, unknown>;
  scenarioTemplateSpec: ScenarioTemplateSpec;
  compiledProvisionSpec: CompiledProvisionSpec;
  compiledSpec: RangeTemplateCompiledSpec;
};

export type Scenario = RangeTemplate;
export type ScenarioCreateInput = RangeTemplateCreateInput;
export type ScenarioUpdateInput = RangeTemplateUpdateInput;

export type RangeAccessEntry = { hostRole?: string | null; publicIp?: string | null; privateIp?: string | null; ssh?: string | null; url?: string | null };
export type RangeRuntimeSelectionPolicy = { mode?: string | null; imageId?: string | null; preferredInstanceTypes?: string[] | null; fallbackInstanceTypes?: string[] | null; zoneId?: string | null };
export type RangeRuntimeSelections = {
  image_policies?: Record<string, RangeRuntimeSelectionPolicy> | null;
  imagePolicies?: Record<string, RangeRuntimeSelectionPolicy> | null;
  instance_type_policies?: Record<string, RangeRuntimeSelectionPolicy> | null;
  instanceTypePolicies?: Record<string, RangeRuntimeSelectionPolicy> | null;
};
export type RangeRuntimeCredential = { username: string; password: string };
export type RangeRuntimeCredentials = Record<string, RangeRuntimeCredential>;

export type SingleInstanceConfig = {
  cloudReleaseDeadline?: HostCloudReleaseDeadline | null;
  baseName: string;
  quantityIndex: number;
  hostKey: string;
  hostName: string | null;
  platformImageAssetId: string;
  imageId: string;
  imageDisplayName: string;
  cpu: number;
  memory: number;
  systemDiskSize: number;
  extraMappedPorts?: number[];
  remark?: string | null;
  assignedVswitchId?: string | null;
};

export type RangeResourceSummary = {
  cloudReleaseDeadlines?: Record<string, HostCloudReleaseDeadline>;
  mode?: 'dry-run' | 'opentofu' | 'ecs-native' | null;
  modulePath?: string | null;
  workspaceDir?: string | null;
  outputFilePath?: string | null;
  vpcId?: string | null;
  subnetIds?: Record<string, string> | null;
  hostIds?: Record<string, string> | null;
  secondaryNetworkInterfaceIds?: Record<string, string> | null;
  natGatewayIds?: Record<string, string> | null;
  snatEntryIds?: Record<string, string> | null;
  dnatEntryIds?: Record<string, string> | null;
  eipAllocationId?: string | null;
  eipAllocationIds?: Record<string, string> | null;
  bootstrapHostKeys?: string[] | null;
  runtimeSelections?: RangeRuntimeSelections | Record<string, unknown> | null;
  resolvedInstanceType?: string | null;
  resolvedImageId?: string | null;
  topologySpec?: { vpcCidr?: string | null; publicEntryHostKey?: string | null; networkZoneKeys?: string[] | null; hostKeys?: string[] | null } | null;
};

export type RangeRecoverySummary = {
  category: 'capacity' | 'quota' | 'credentials' | 'provider_setup' | 'template_blueprint' | 'unknown';
  severity: 'warning' | 'critical';
  canRetry: boolean;
  summary: string;
  suggestions: string[];
};

export type InstancePowerTarget = { kind: 'single' | 'single_batch' | 'range' | 'range_batch'; id: string; classTiming?: true };
export type InstancePowerAction = 'economical_stop' | 'resume';
export type InstancePowerControl = {
  version: 1;
  state: 'running' | 'economical_stopped' | 'stopped_standard' | 'partial' | 'unknown';
  phase?: 'stopping' | 'starting';
  jobId?: string;
  checkedAt?: string;
  error?: string | null;
  hosts?: Record<string, { instanceId: string; status: string; stoppedMode: string | null; publicIp: string | null; checkedAt: string }>;
  schedule?: { id: string; revision: number; at: string; action?: InstancePowerAction; status: 'scheduled' | 'queued' | 'succeeded' | 'failed' | 'cancelled'; jobId?: string; message?: string; createdAt: string; updatedAt: string } | null;
};
export type InstancePowerPreview = {
  target: InstancePowerTarget; action: InstancePowerAction; scheduledAt: string | null; planDigest: string;
  plans: Array<{ instanceId: string; instanceName: string; expiresAt: string | null; hosts: Array<{ nodeId: string; name: string; instanceId?: string; originalStatus: string; originalStoppedMode: string | null }> }>;
  skipped: Array<{ id: string; name: string; reason: string }>;
  warnings: string[];
  replacingSchedule: boolean;
};
export type InstancePowerView = {
  instances: Array<{ id: string; name: string; status: string; powerControl: InstancePowerControl | null }>;
  jobs: Array<{ id: string; rangeInstanceId: string; action: InstancePowerAction; status: string; error: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null; steps: Array<{ name: string; status: string; message: string | null; createdAt: string }> }>;
  warnings: string[];
};

export type RangeInstance = {
  historyJobs?: ProvisionJob[];
  readOnly?: boolean;
  source?: 'private' | 'class' | 'unknown';
  workspaceReboot?: { version: string; canReboot: boolean; rebootOperation: { requestId: string; status: 'accepted' | 'rejected' | 'needs_review' } | null };
  workspacePower?: { version: string; action: InstancePowerAction | null; operation: { requestId: string; action: InstancePowerAction; status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' } | null };
  workspaceLifecycleReview?: { version: string; jobId: string };
  workspacePowerReview?: { version: string; jobId: string };
  workspaceRelease?: { version: string; canRelease: boolean; operation: { requestId: string; status: 'pending_destroy' | 'destroying' | 'destroyed' | 'needs_review' } | null };
  teachingPowerAction?: 'economical_stop' | 'resume' | null;
  teachingContext?: { className?: string | null; taskName?: string | null; username?: string | null; questionName?: string | null } | null;
  powerControl?: InstancePowerControl | null;
  launchBatch?: { id: string; name: string; index: number; quantity: number } | null;
  ownerUserId?: string | null;
  dnatPublicIp?: string | null;
  cloudProvider?: CloudProvider;
  accessMode?: OpenStackTargetAccessMode;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformPortMappings?: PlatformAccessEntry[];
  id: string;
  name?: string | null;
  createdBy?: string | null;
  instanceMode?: 'range' | 'single';
  singleInstanceBatchId?: string | null;
  singleInstanceConfig?: SingleInstanceConfig | null;
  nodeStatuses?: Record<string, string> | null;
  status: string;
  templateId?: string | null;
  templateNameSnapshot?: string | null;
  templateSlugSnapshot?: string | null;
  templateVersionSnapshot?: string | null;
  templateModulePathSnapshot?: string | null;
  sourceTemplateVersionId?: string | null;
  sourceTemplateRevision?: number | null;
  runtimeTopologyGraph?: Record<string, unknown> | null;
  runtimeScenarioTemplateSpec?: Record<string, unknown> | null;
  runtimeCompiledProvisionSpec?: Record<string, unknown> | null;
  runtimeCredentials?: RangeRuntimeCredentials | null;
  draftTopologyGraph?: Record<string, unknown> | null;
  draftTopologySpec?: Record<string, unknown> | null;
  draftScenarioTemplateSpec?: Record<string, unknown> | null;
  draftCompiledProvisionSpec?: Record<string, unknown> | null;
  draftRevision?: number;
  draftUpdatedBy?: string | null;
  draftUpdatedAt?: string | null;
  lastJobId?: string | null;
  createdAt?: string | null;
  errorSummary?: string | null;
  expiresAt?: string | null;
  accessEntry?: RangeAccessEntry | null;
  resourceSummary?: RangeResourceSummary | null;
  allocatedCidr?: string | null;
  recoverySummary?: RangeRecoverySummary | null;
};

export type RangeInstanceLaunchInput = { usePublishedVersion?: boolean; templateId: string; name: string; expiresAt: string };
export type SingleInstanceLaunchInput = {
  name: string; hostName?: string; platformImageAssetId: string; flavorName?: string; cpu: number; memory: number;
  systemDiskSize?: number; expiresAt: string; password?: string; quantity: number; remark?: string; extraMappedPorts?: number[];
};
export type SingleInstanceBatchSummary = { running: number; creating: number; createFailed: number; destroying: number; destroyFailed: number; destroyed: number };
export type SingleInstanceBatch = {
  id: string; name: string; platformImageAssetId: string; imageId: string; imageDisplayName: string;
  cpu: number; memory: number; systemDiskSize: number; quantity: number; remark?: string | null;
  createdBy?: string | null; expiresAt?: string | null; createdAt?: string | null; updatedAt?: string | null; summary?: SingleInstanceBatchSummary;
};
export type SingleInstanceBatchGroup = { batch: SingleInstanceBatch; instances: RangeInstance[] };
export type SingleInstanceLaunchResult = { batch?: SingleInstanceBatch | null; instances: RangeInstance[] };
export type SingleInstanceListPayload = { batches: SingleInstanceBatchGroup[]; standaloneInstances: RangeInstance[] };
export type SingleInstanceAction = 'destroy' | 'retry' | 'reboot' | 'open-vnc' | 'pack-image';
export type RangeInstanceDetail = RangeInstance & { templateId: string; runtimeTopologySpec?: Record<string, unknown> | null; dnsVerification?: Record<string, RangeNodeDnsVerification> };

export type ProvisionJob = { id: string; rangeInstanceId: string; jobType: string; status: string; triggeredBy: string; errorSummary?: string | null; startedAt?: string | null; finishedAt?: string | null };
export type ProvisionJobStep = { id: string; jobId: string; stepName: string; status: string; message?: string | null; stdoutExcerpt?: string | null; stderrExcerpt?: string | null; startedAt?: string | null; finishedAt?: string | null };

export type CloudConfigSnapshot = { provider: CloudProvider; defaultRegion: string; defaultZoneId: string; accessKeyId: string; accessKeySecret: string; imageImportBucket: string };

export type ImageSnapshot = {
  id: string; provider: CloudProvider; accountUid?: string | null; regionId: string; scope: 'public' | 'custom' | string;
  imageId: string; sourceImageName: string; osType?: string | null; platform?: string | null; architecture?: string | null;
  status?: string | null; isAvailable: boolean; ownedSnapshotCleanup?: { snapshotCount: number; status: 'ready' | 'deleting' };
  lastSyncedAt?: string | null; createdAt?: string | null; updatedAt?: string | null; minimumSystemDiskSize?: number | null;
};

export type ImageCatalogItem = {
  id: string; displayName: string; imageId: string; provider: CloudProvider; scope: 'public' | 'custom' | string;
  accountUid?: string | null; regionId: string; enabled: boolean; sourceSnapshotId?: string | null; createdAt?: string | null; updatedAt?: string | null;
};

export type PlatformImageAsset = {
  id: string; provider: CloudProvider; accountUid?: string | null; ownerUserId?: string | null; createdBy?: string | null;
  canManage?: boolean; canChangeVisibility?: boolean; visibility?: ResourceVisibility; accountScopeKey: string; regionId: string;
  sourceScope: 'public' | 'custom' | string; sourceSnapshotId?: string | null; imageId: string; displayName: string;
  sourceSnapshotStatus?: string | null; sourceSnapshotAvailable?: boolean | null; defaultHostName?: string | null; description?: string | null;
  enabled: boolean; tags: PlatformImageTag[]; createdAt?: string | null; updatedAt?: string | null; minimumSystemDiskSize?: number | null;
  architecture?: string | null; osType?: string | null; platform?: string | null;
};

export type ImageCatalogScopePayload = { sync?: { syncedRegions: string[]; failedRegions: string[] }; snapshots: ImageSnapshot[]; catalogItems: ImageCatalogItem[] };
export type PlatformImageAssetListPayload = { items: PlatformImageAsset[] };
export type PlatformContainerImage = { acrMatch?: AcrMatch; id: string; sourceId: number; displayName: string; creator: string | null; referenceStatus: 'recorded' | 'needs_review'; createdAt: string };
export type PlatformImageTagListPayload = { items: PlatformImageTag[] };

export type ImageImportJob = {
  regionId?: string | null; id: string; cloudAccountContextId: string; ownerUserId: string; displayName: string;
  defaultHostName?: string | null; description?: string | null; osType: 'linux' | 'windows' | string; platform?: string | null;
  osVersion?: string | null; architecture: 'x86_64' | 'arm64' | string; bootMode: 'BIOS' | 'UEFI' | string;
  imageFormat: 'qcow2' | 'raw' | 'vhd' | 'vmdk' | 'iso' | string; systemDiskSize: number; uploadMode?: 'stream_proxy' | 'swift_slo';
  compatibilityPreset?: OpenStackCompatibilityPreset; glanceProperties?: OpenStackGlanceHardwareProperties;
  sourceFileName: string; sourceContentType: string; sourceSizeBytes: number; uploadExpiresAt: string; uploadCompletedAt?: string | null;
  status: 'awaiting_upload' | 'importing' | 'available' | 'failed' | 'cancelled'; imageId?: string | null; taskId?: string | null;
  sourceSnapshotId?: string | null; platformImageAssetId?: string | null; temporaryObjectDeletedAt?: string | null;
  errorMessage?: string | null; createdAt?: string | null; updatedAt?: string | null;
};

export type CreateImageImportInput = {
  cloudContextId?: string; displayName: string; defaultHostName?: string; defaultPassword?: string; description?: string;
  osType: 'linux' | 'windows'; platform?: string; osVersion?: string; architecture: 'x86_64' | 'arm64'; bootMode: 'BIOS' | 'UEFI';
  imageFormat: 'qcow2' | 'raw' | 'vhd' | 'vmdk' | 'iso'; systemDiskSize: number; sourceFileName: string; sourceContentType?: string;
  sourceSizeBytes: number; compatibilityPreset?: OpenStackCompatibilityPreset; hwDiskBus?: 'virtio' | 'sata' | 'ide' | 'scsi';
  hwVifModel?: 'virtio' | 'e1000' | 'rtl8139'; hwMachineType?: 'pc' | 'q35'; hwVideoModel?: 'cirrus' | 'vga' | 'qxl' | 'virtio';
  hwQemuGuestAgent?: 'yes' | 'no'; uploadStrategy?: ImageImportUploadStrategy; segmentSizeBytes?: number;
};

export type ImageImportUploadSession = {
  job: ImageImportJob;
  upload: {
    strategy?: 'stream' | 'swift_slo'; method: 'PUT'; url: string; headers: Record<string, string>;
    containerName?: string; segmentSizeBytes?: number; segmentCount?: number; signSegmentUrl?: string;
    segmentsStatusUrl?: string; completeUrl?: string; expiresAt: string;
  };
};

export type OpenStackSloSegmentUrlPayload = { partNumber: number; method: 'PUT'; url: string; headers: Record<string, string>; expectedSizeBytes: number; expiresAt: string };
export type OpenStackSloSegmentsStatusPayload = { jobId: string; segmentCount: number; segmentSizeBytes: number; uploadedParts: Array<{ partNumber: number; sizeBytes: number; etag: string }> };
export type PlatformImageOpenStackPropertiesPayload = { platformImageAssetId?: string; assetId?: string; imageId: string; regionId: string; glanceProperties: OpenStackGlanceHardwareProperties };
export type UpdatePlatformImageOpenStackPropertiesInput = {
  displayName?: string; compatibilityPreset?: OpenStackCompatibilityPreset;
  hwDiskBus?: 'virtio' | 'sata' | 'ide' | 'scsi' | null; hwVifModel?: 'virtio' | 'e1000' | 'rtl8139' | null;
  hwMachineType?: 'pc' | 'q35' | null; hwVideoModel?: 'cirrus' | 'vga' | 'qxl' | 'virtio' | null;
  osType?: 'linux' | 'windows' | null; hwQemuGuestAgent?: 'yes' | 'no' | null;
};

export type OpenStackBackupEntry = { timestamp: string; hasManifest: boolean; hasSha256Sums: boolean; swiftUploaded: boolean; cinderSnapshotRecorded: boolean; createdAt: string };
export type OpenStackContainerPublicAccess = { mode: 'none' | 'http_proxy' | 'tcp_port_forward' | 'reserved_port_floating_ip'; containerPort?: number; protocol?: 'tcp' | 'udp'; pathPrefix?: string; externalPort?: number; hostFloatingIp?: string; upstreamUrl?: string };
export type OpenStackContainerLease = {
  id: string; cloudWorkspaceId: string; instanceId: string; leaseKind: 'single' | 'range_hybrid' | string; hostKey: string;
  ownerUserId: string | null; ownerUsername?: string | null; status: 'creating' | 'active' | 'running' | 'stopped' | 'failed' | 'releasing' | 'released' | string;
  containerCount?: number; cpuLimit?: number | null; memoryLimitMb?: number | null; storageQuotaGb?: number | null; diskQuotaGb?: number | null;
  externalAccess?: OpenStackContainerPublicAccess | null; targetAccessMode?: OpenStackTargetAccessMode; platformPortMappings?: PlatformAccessEntry[];
  deploymentDetails?: Record<string, unknown> | null; createdAt: string; updatedAt?: string; releasedAt?: string | null;
};

export type LaunchOpenStackSingleContainerInput = {
  instanceId: string;
  node: {
    nodeKey: string; name: string; image: string; zoneKey: string; fixedIp: string; subnetCidr: string;
    ports?: Array<{ containerPort: number; protocol?: 'tcp' | 'udp' }>; env?: Record<string, string>;
    cpuLimit?: number; memoryLimitMb?: number; storageQuotaGb?: number; diskQuotaGb?: number; privileged?: boolean;
    publicAccess?: { mode: 'none' | 'http_proxy' | 'tcp_port_forward' | 'reserved_port_floating_ip'; containerPort?: number; protocol?: 'tcp' | 'udp'; pathPrefix?: string; externalPort?: number };
  };
  internalOnly?: boolean; subnetCidr?: string; pullImage?: boolean;
};

export type SnapshotOpenStackContainerInput = { targetRepo: string; targetTag: string; comment?: string; push?: boolean };
export type ContainerExecTokenResponse = {
  token: string; expiresAt: string; wsPath: string;
  payload?: { instanceId: string; containerId: string; hostKey: string; userId: string; workspaceId: string };
};
export type ContainerProxySessionResponse = { ok: true; instanceId: string; proxyPath: string; expiresAt: string };

export type RangeInstanceNodeActionResult = {
  status: string; packedImageArtifactId?: string;
  action: 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns' | 'reset';
  jobId?: string; dnsVerification?: RangeNodeDnsVerification; vncUrl?: string | null; webTerminalUrl?: string | null;
  imageId?: string | null; imageReady?: boolean; defaultHostName?: string | null; defaultPassword?: string | null;
  description?: string | null; platformImageAsset?: PlatformImageAsset | null;
};

export type PackedImageTask = {
  id: string; status: string;
  state: 'pending' | 'creating' | 'unconfirmed' | 'blocked' | 'rejected' | 'failed' | 'available' | 'needs_review' | 'deleting' | 'deleted';
  displayName: string; sourceRangeInstanceId: string; sourceHostKey: string; sourceInstanceId: string; sourceName: string;
  instanceMode: 'range' | 'single' | null; cloudProvider: string; regionId: string; imageId: string | null;
  sourceSnapshotId: string | null; platformImageAssetId: string | null; cloudImageStatus: string | null;
  backingSnapshotIds: string[]; deletedSnapshotIds: string[]; createdAt: string; updatedAt: string;
  lastPolledAt: string | null; completedAt: string | null;
  diagnostic: { phase: string; cloudErrorCode: string; cloudRequestId?: string; verificationCheck?: string; failedResourceCodes?: string[] } | null;
  message: string; nextStep: string; canVerify: boolean;
};

export type CollectImageCatalogItemInput = { snapshotId: string; displayName: string };

export type CloudProvider = 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
export type OpenStackEndpointOverrideKey =
  | 'identity'
  | 'compute'
  | 'network'
  | 'image'
  | 'volumev3'
  | 'objectStore';
export type OpenStackEndpointOverrides = Partial<Record<OpenStackEndpointOverrideKey, string>>;
export type OpenStackContainerHostPoolConfig = {
  managementNetworkId?: string;
  managementSubnetId?: string;
  managementSubnetCidr?: string;
  managementSecurityGroupId?: string;
  goldenImageId?: string;
  flavorName?: string;
  availabilityZone?: string;
  externalPlatformMode?: boolean;
  platformSourceCidrs?: string[];
  controlPlaneCidrs?: string[];
  bootstrapEndpointUrl?: string;
  registryPullHost?: string;
  registryCaCertPem?: string;
};
export type OpenStackTargetAccessMode = 'direct_fip' | 'platform_port_mapping';
export type OpenStackContainerRegistryType = 'harbor' | 'oci_registry';
export type OpenStackContainerRegistryConfig = {
  type?: OpenStackContainerRegistryType;
  url?: string;
  pullHost?: string;
  project?: string;
  username?: string;
  password?: string;
  hasPassword?: boolean;
  caCertPem?: string;
  insecureSkipVerify?: boolean;
};
export type OpenStackRegistryTestInput = {
  containerRegistry: OpenStackContainerRegistryConfig;
  cloudWorkspaceId?: string;
  cloudAccountContextId?: string;
};
export type OpenStackRegistryTestResult = {
  ok: true;
  type: OpenStackContainerRegistryType;
  url: string;
  pullHost: string;
  project?: string;
  version?: string;
  repositoryCount?: number;
  message: string;
};
export type PlatformPortMappingResourceType = 'single_vm' | 'single_container' | 'range_dnat' | 'range_vm';
export type PlatformAccessEntry = {
  id: string;
  resourceType?: PlatformPortMappingResourceType;
  resourceId?: string;
  nodeKey: string | null;
  label: string;
  protocol: string;
  publicHost: string;
  publicPort: number;
  targetPort: number;
  accessAddress: string;
};
export type CreatePlatformPortMappingInput = {
  resourceType?: 'single_vm' | 'range_vm';
  resourceId: string;
  nodeKey?: string;
  targetPort: number;
  label?: string;
};
export type OpenStackProviderConfig = {
  authUrl: string;
  authType: 'application_credential' | 'password';
  projectId?: string;
  projectName?: string;
  userDomainName?: string;
  projectDomainName?: string;
  externalNetworkId?: string;
  externalNetworkName?: string;
  insecure?: boolean;
  caCert?: string;
  novncPublicBaseUrl?: string;
  novncUpstreamUrl?: string;
  swiftPublicBaseUrl?: string;
  swiftBrowserDirect?: boolean;
  containerHostPool?: OpenStackContainerHostPoolConfig;
  containerRegistry?: OpenStackContainerRegistryConfig;
  dnsNameservers?: string[];
  bootFromVolume?: boolean;
  endpointInterface?: 'public' | 'internal';
  powerStopMode?: 'os-stop' | 'shelve';
  endpointOverrides?: OpenStackEndpointOverrides;
  targetAccessMode?: OpenStackTargetAccessMode;
  platformIngressHost?: string;
};
export type CloudWorkspaceCapabilities = {
  provisioning: boolean;
  rangeProvisioning?: boolean;
  imageImport: boolean;
  imageExport?: boolean;
  objectStorage?: boolean;
  billingSync: boolean;
  powerControl?: boolean;
  nodeReset?: boolean;
  expiryUpdate?: boolean;
  guestDnsCommand?: boolean;
  platformBackup?: boolean;
  containerSingle?: boolean;
  containerNetwork?: boolean;
  containerMixedNetwork?: boolean;
};

export type OpenStackConnectionTestInput = {
  accessKeyId: string;
  accessKeySecret: string;
  regionId?: string;
  providerConfig: OpenStackProviderConfig;
};

export type OpenStackConnectionTestResult = {
  ok: true;
  provider: 'openstack';
  valid: true;
  cloudAccountContextId?: string;
  projectId: string;
  projectName?: string;
  userId?: string;
  userName?: string;
  accountUid: string;
  regions: string[];
  services: string[];
  expiresAt: string;
  clockSkewSeconds?: number;
  clockSkewWarning?: string;
};

export type OpenStackDiscoverInput = {
  cloudAccountContextId?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  regionId?: string;
  providerConfig?: OpenStackProviderConfig;
};

export type OpenStackDiscoveryPayload = {
  provider: 'openstack';
  accountUid: string;
  projectId: string;
  projectName?: string;
  selectedRegionId: string;
  regions: Array<{ id: string; description?: string; parentRegionId?: string | null }>;
  availabilityZones: Array<{ zoneName: string; available: boolean }>;
  externalNetworks: Array<{ id: string; name: string; status?: string; isExternal?: boolean }>;
  flavors: Array<{ id: string; name: string; vcpus: number; ram: number; disk: number; isPublic?: boolean }>;
  computeLimits?: Record<string, unknown>;
  clockSkewSeconds?: number;
  clockSkewWarning?: string;
};

export type OpenStackPricingVersion = {
  id: string;
  cloudWorkspaceId: string;
  version: number;
  effectiveAt: string;
  createdByUserId: string | null;
  note: string | null;
  currency: string;
  flavorPricesJson: Record<string, string>;
  defaultVcpuHourlyPrice: string;
  defaultMemoryGbHourlyPrice: string;
  cinderGbHourlyPrice: string;
  floatingIpHourlyPrice: string;
  swiftGbMonthlyPrice: string;
  containerPricingMode: 'host_share' | 'quota';
  containerCpuHourlyPrice: string;
  containerMemoryGbHourlyPrice: string;
  containerHostHourlyPrice: string;
  chargeComputeWhenStopped: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CreateOpenStackPricingVersionInput = {
  effectiveAt?: string;
  note?: string;
  currency?: string;
  flavorPricesJson?: Record<string, string | number>;
  defaultVcpuHourlyPrice?: string | number;
  defaultMemoryGbHourlyPrice?: string | number;
  cinderGbHourlyPrice?: string | number;
  floatingIpHourlyPrice?: string | number;
  swiftGbMonthlyPrice?: string | number;
  containerPricingMode?: 'host_share' | 'quota';
  containerCpuHourlyPrice?: string | number;
  containerMemoryGbHourlyPrice?: string | number;
  containerHostHourlyPrice?: string | number;
  chargeComputeWhenStopped?: boolean;
};

export type OpenStackPricingListResponse = {
  billingSource: 'internal_estimate';
  billingSourceLabel: string;
  pricingStatus: 'configured' | 'unconfigured';
  pricingStatusLabel: string;
  currentVersion: OpenStackPricingVersion | null;
  versions: OpenStackPricingVersion[];
};

export type OpenStackContainerImage = {
  id: string;
  cloudWorkspaceId: string;
  registryUrl: string;
  repository: string;
  tag: string;
  imageReference: string;
  digest: string | null;
  sizeBytes: string | null;
  displayName: string;
  description: string | null;
  sourceType: string;
  ownerUserId: string | null;
  visibility: 'private' | 'platform';
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OpenStackContainerImageListResponse = {
  registryUrl: string;
  pullHost?: string;
  registryType?: OpenStackContainerRegistryType;
  harborUrl?: string | null;
  project?: string | null;
  configured?: boolean;
  items: OpenStackContainerImage[];
};

export type RegisterOpenStackContainerImageInput = {
  repository: string;
  tag?: string;
  displayName?: string;
  description?: string;
  registryUrl?: string;
  digest?: string;
  sizeBytes?: string | number;
  visibility?: 'private' | 'platform';
};

export type OpenStackCompatibilityPreset = 'default' | 'legacy_os';
export type OpenStackGlanceHardwareProperties = {
  hw_disk_bus?: 'virtio' | 'sata' | 'ide' | 'scsi';
  hw_vif_model?: 'virtio' | 'e1000' | 'rtl8139';
  hw_machine_type?: 'pc' | 'q35';
  hw_video_model?: 'cirrus' | 'vga' | 'qxl' | 'virtio';
  os_type?: 'linux' | 'windows';
  hw_qemu_guest_agent?: 'yes' | 'no';
};
export type ImageImportUploadStrategy = 'auto' | 'stream' | 'swift_slo';
export type ImageExportMode = 'swift_temp_url' | 'stream_proxy';
export type ImageExportStatus = 'exporting' | 'ready' | 'failed' | 'cancelled' | 'expired';
export type CreateImageExportInput = {
  platformImageAssetId?: string;
  snapshotId?: string;
  ttlSeconds?: number;
  fileName?: string;
};
export type ImageExportTask = {
  id: string;
  cloudProvider: 'openstack';
  cloudWorkspaceId: string;
  cloudAccountContextId: string;
  regionId: string;
  imageId: string;
  sourceSnapshotId: string | null;
  platformImageAssetId: string | null;
  displayName: string;
  diskFormat: string;
  fileName: string;
  mode: ImageExportMode;
  status: ImageExportStatus;
  downloadUrl: string | null;
  sizeBytes: number | null;
  expiresAt: string;
  completedAt: string | null;
  objectDeletedAt: string | null;
  errorMessage: string | null;
  ownerUserId: string;
  creatorUserId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RangeTemplateView = 'platform' | 'mine';
export type InstanceOwnerFilter = 'mine' | 'all';
export type PlatformImageView = 'platform' | 'mine';
export type InstanceView = 'active' | 'history';
export type InstanceSource = 'all' | 'private' | 'class';
export type InstanceMode = 'single' | 'range';
export type ImageCatalogScope = 'public' | 'custom';

export type OperationRequest = {
  idempotencyKey?: string;
  confirmationId?: string;
};

export type SingleTimingAction = 'economical_stop' | 'resume' | 'change_expiry';

export type PlatformApiClientOptions = {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  cloudWorkspaceId?: string;
};

export type RangeAccessPayload = {
  ip?: string | null;
  publicIp?: string | null;
  privateIp?: string | null;
  ssh?: string | null;
  accessEntry?: Record<string, unknown> | null;
  runtimeCredentials?: Record<string, unknown> | null;
};

export type RangeTemplate = Record<string, unknown> & { id: string };
export type CreateRangeTemplateInput = {
  name: string;
  description?: string;
  topologySpec: Record<string, unknown>;
  topologyGraph: Record<string, unknown>;
  scenarioTemplateSpec: Record<string, unknown>;
  compiledProvisionSpec: Record<string, unknown>;
  compiledSpec: Record<string, unknown>;
  variableSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  defaultNetworkPolicy?: Record<string, unknown>;
};
export type UpdateRangeTemplateInput = {
  expectedRevision: number;
  name?: string;
  description?: string;
};
export type SaveRangeTemplateTopologyInput = {
  expectedRevision: number;
  topologySpec: Record<string, unknown>;
  topologyGraph: Record<string, unknown>;
  scenarioTemplateSpec: Record<string, unknown>;
  compiledProvisionSpec: Record<string, unknown>;
  compiledSpec: Record<string, unknown>;
};
export type ApplyRangeInstanceDraftInput = {
  expectedDraftRevision: number;
  previewToken: string;
};
export type SaveRangeInstanceAsTemplateInput = { name: string; description?: string; expectedDraftRevision: number };
export type SaveRangeInstanceAsTemplateResult = { id: string; templateId: string; name: string; visibility: 'private'; rangeInstanceId: string; sourceDraftRevision: number };
export type RangeInstanceChangePreview = {
  id: string;
  rangeInstanceId: string;
  kind: 'expected-topology-diff';
  expectedDraftRevision: number;
  previewToken: string;
  expiresAt: string;
  sourceDigest: string;
  allowDnatRemoval: boolean;
  allowSnatRemoval: boolean;
  addedNetworks?: Array<{ nodeId: string; name: string; zoneKey: string; cidr: string }>;
  addedHosts: Array<{ id: string; nodeId: string; name: string; expiresAt: string | null }>;
  deletedHosts: Array<{ id: string; nodeId: string; name: string; instanceId: string | null; systemDiskId: string | null; dataDiskIds: string[]; networkInterfaceIds: string[]; diskIds: string[] }>;
  ruleChanges: Array<{ nodeId: string; name: string; nodeKind: string }>;
  resourceChanges: Array<{ resourceType: 'natGateways' | 'eips' | 'snatEntries' | 'dnatEntries'; key: string; action: 'create' | 'delete'; resourceId?: string }>;
};
export type SyncRangeInstanceTemplateInput = {
  expectedDraftRevision: number;
  expectedTemplateRevision: number;
};
export type PlatformImageAsset = Record<string, unknown> & { id: string };
export type PlatformImageTag = { id: string; name: string };
export type ImageCatalogScopePayload = {
  sync?: { syncedRegions: string[]; failedRegions: string[] };
  snapshots: Array<Record<string, unknown> & { id: string }>;
  catalogItems: Array<Record<string, unknown> & { id: string }>;
};
export type ImageImportJob = Record<string, unknown> & {
  id: string;
  status: 'awaiting_upload' | 'importing' | 'available' | 'failed' | 'cancelled';
};
export type ImageImportJobListPayload = {
  items: ImageImportJob[];
};

export type BillingWindowInput = {
  startAt?: string;
  endAt?: string;
  page?: number;
  pageSize?: 20 | 50 | 100;
};

export type BillingGroupInput = BillingWindowInput & {
  userId?: string;
};
export type BillingEntriesInput = BillingGroupInput & {
  view?: 'user' | 'platform';
  groupBy?: 'batch';
  billStatus?: 'issued' | 'partial' | 'unissued' | 'not_applicable' | 'pending';
};

export type PaginatedResult<T> = {
  items: T[];
  page: number;
  pageSize: 20 | 50 | 100;
  total: number;
};

export type BillingReconciliationResource = {
  resourceKey: string;
  ledgerId: string | null;
  cloudWorkspaceId: string | null;
  cloudProvider: CloudProvider;
  cloudResourceId: string | null;
  cloudResourceType:
    | 'ecs'
    | 'disk'
    | 'eip'
    | 'nat_gateway'
    | 'snat_entry'
    | 'dnat_entry'
    | 'image'
    | 'snapshot'
    | 'snapshot_region'
    | 'oss_bucket'
    | 'container_host'
    | 'container_instance'
    | 'container_reserved_port'
    | 'unknown';
  rangeInstanceId: string | null;
  sourceProvisionJobId: string | null;
  ownerUserId: string | null;
  cloudAccountUid: string | null;
  regionId: string;
  billingStartAt: string;
  releasedAt: string | null;
  proofFailureReason: 'SYSTEM_DISK_MAPPING_UNVERIFIED' | 'BILL_SYNC_DEFERRED' | 'BILL_DETAILS_PENDING' | 'ACCOUNT_UID_MISSING' | 'IMAGE_OR_STORAGE_SOURCE_PROOF_INCOMPLETE'
    | 'SOURCE_RANGE_MISSING' | 'SOURCE_JOB_MISSING' | 'SOURCE_PROOF_UNVERIFIED' | 'SOURCE_JOB_NOT_FOUND' | 'SOURCE_JOB_WORKSPACE_MISMATCH'
    | 'SOURCE_JOB_RANGE_MISMATCH' | 'SOURCE_JOB_NOT_CREATION' | 'SOURCE_JOB_CREATION_INVENTORY_MISSING' | 'SOURCE_CREATION_PROOF_CONFLICT'
    | 'SOURCE_RESOURCE_NOT_IN_CREATION_INVENTORY' | 'SOURCE_SNAPSHOT_INVENTORY_OR_BILL_PROOF_INCOMPLETE';
};

export type BillingSummary = Record<string, unknown> & {
  startAt: string;
  endAt: string;
  currency?: string | null;
  currencyTotals?: Array<{ currency: string; totalPretaxAmount: number; totalPretaxAmountExact?: string; platformPretaxAmount: number; platformPretaxAmountExact?: string }>;
  billingStatus?: 'provisional';
  billingScope?: 'platform_resources';
  platformBillingStartedAt?: string;
  reconciliationIssues?: Array<{ resourceType: 'snapshot' | 'oss' | 'unknown' | 'disk'; resourceCount: number; reason: string; resources?: BillingReconciliationResource[] }>;
  unallocatedCurrencyTotals?: Array<{ currency: string; pretaxAmount: number; pretaxAmountExact?: string }>;
  resourcesWithoutBillCount?: number;
  resourcesWithoutBill?: BillingReconciliationResource[];
  totalPretaxAmount: number | null;
  totalPretaxAmountExact?: string;
  platformPretaxAmount: number | null;
  platformPretaxAmountExact?: string;
  anomalyCount: number;
};

export type BillingUserSummary = Record<string, unknown> & {
  currency?: string | null;
  amounts?: Array<{ currency: string; pretaxAmount: number; pretaxAmountExact?: string }>;
  userId: string;
  username: string;
  pretaxAmount: number | null;
  pretaxAmountExact?: string;
  itemCount: number;
  launchCount: number;
};

export type BillingLaunchGroup = Record<string, unknown> & { id: string };
export type BillingLineItem = Record<string, unknown> & { id: string };
export type BillingAnomaly = Record<string, unknown> & { id: string };
export type OssBillingBinding = {
  ledgerId: string; bucketName: string; cloudWorkspaceId: string; cloudAccountUid: string; regionId: string;
  effectiveStartAt: string; effectiveEndAt: string | null; declaredAt: string; declaredByUserId: string;
  bucketCreatedAt: string; verifiedAt: string; officialRequestId: string; status: 'active' | 'ended';
};
export type BindOssBillingInput = { bucketName: string; effectiveStartAt: string; dedicated: true };
export type BillingSyncResult = {
  syncInProgress?: boolean;
  deferredDates?: string[];
  syncedDays: number;
  importedLineItems: number;
  anomalyCount: number;
  deferredCount: number;
};
export type GetRangeInstanceOptions = {
  /** Read only network facts for this instance's bound cloud context; no caller supplied cloud IDs. */
  includeNetworkDiagnostics?: boolean;
};
type NetworkDiagnosticRows = ReadonlyArray<Readonly<Record<string, unknown>>>;
/** Server allowlisted facts for this instance only; excludes credentials and raw provider responses. */
export type RangeInstanceNetworkDiagnostics = Readonly<{
  status: 'succeeded';
  provider?: CloudProvider;
  cloudAccountContextId?: string;
  evidence?: ReadonlyArray<Readonly<{ action: string; requestId: string }>>;
  guestConfigurationVerified?: boolean;
  checkedAt: string;
  regionId: string;
  cloudAccountUid: string;
  vpcId: string;
  instances: NetworkDiagnosticRows;
  networkInterfaces: NetworkDiagnosticRows;
  natGateways: NetworkDiagnosticRows;
  forwardEntries: NetworkDiagnosticRows;
  snatEntries: NetworkDiagnosticRows;
  routeTables: NetworkDiagnosticRows;
  networkAcls: NetworkDiagnosticRows;
  securityGroups: NetworkDiagnosticRows;
}>;
export type RangeInstance = Record<string, unknown> & {
  resourceSummary?: { cloudReleaseDeadlines?: Record<string, import('./resource-alerts').HostCloudReleaseDeadline>; [key: string]: unknown } | null;
  id: string;
  instanceMode?: 'range' | 'single';
  source?: Exclude<InstanceSource, 'all'> | 'unknown';
  teachingContext?: { className: string; taskName: string; username: string; questionName: string } | null;
  readOnly?: boolean;
  networkDiagnostics?: RangeInstanceNetworkDiagnostics;
  dnsVerification?: Record<string, RangeNodeDnsVerification>;
};
export type RangeNodeDnsVerification = {
  status: 'pending' | 'checking' | 'verified' | 'failed' | 'unverified';
  method: 'readback' | 'ad_srv';
  expected: Array<{ nicId: string; privateIp: string; servers: string[] }>;
  actual: Array<{ nicId: string; privateIp: string; servers: string[] }>;
  observedInterfaces?: Array<{ nicId: string; privateIp: string; servers: string[] }>;
  untouchedInterfaces?: Array<{ nicId: string; privateIp: string; baselineServers: string[]; actualServers: string[] }>;
  preservationStatus?: 'not_requested' | 'verified' | 'changed' | 'unverified';
  resolutionStatus: 'not_requested' | 'verified' | 'failed';
  errorCode?: string;
  checkedAt?: string;
};
export type ProvisionJobEvidence = {
  coverage: 'platform_recorded_job_evidence';
  inventories: Array<{ recordedAt: string; executionContext: { provider: CloudProvider; cloudAccountContextId: string; cloudAccountUid: string; regionId: string; zoneId: string }; resources: Record<string, unknown> }>;
  invalidInventoryCount: number;
  destroyCommands?: Array<{ stepName: string; status: string; completedBy: string; coverage: 'recorded_opentofu_output'; commandReportedComplete: boolean;
    reportedDestroyedCount: number | null; completedResourceIds: string[]; completedAddresses: string[] }>;
  eipAllocationIntents?: Array<{ cloudResourceId: string; key: string; bindTargetType: string; bindTargetKey: string; bandwidthMbps: number }>;
  steps: Array<{ stepName: string; status: string; description: string; startedAt: string | null; finishedAt: string | null }>;
  relatedJobs: Array<{ id: string; jobType: string; status: string; createdAt: string; startedAt: string | null; finishedAt: string | null }>;
  billingResources: Array<{ cloudProvider: CloudProvider; cloudAccountUid: string | null; regionId: string; cloudResourceId: string; cloudResourceType: string; sourceProvisionJobId: string | null; billingStartAt: string; releasedAt: string | null }>;
};
export type ProvisionJob = Record<string, unknown> & { id: string; evidence?: ProvisionJobEvidence };
export type CloudConfigSnapshot = Record<string, unknown>;
export type CloudAccountContext = {
  cloudWorkspaceId?: string;
  id: string;
  provider: CloudProvider;
  displayName: string;
  accountUid: string;
  regionId: string;
  zoneId: string;
  isActive: boolean;
  status: 'provisioning' | 'ready' | 'degraded' | 'disabled';
  imageImportBucket: string;
  providerConfig?: OpenStackProviderConfig | null;
  bucketStatus: string;
  lastVerifiedAt?: string | null;
};
export type SaveTencentCloudAccountInput = {
  provider: 'tencent_cloud';
  regionId?: string;
  zoneId?: string;
  accessKeyId: string;
  accessKeySecret: string;
};
export type SaveCloudAccountInput = Omit<SaveTencentCloudAccountInput, 'provider'> & {
  provider: CloudProvider;
  cloudWorkspaceId?: string;
  displayName?: string;
  imageImportBucket?: string;
  providerConfig?: OpenStackProviderConfig;
};
export type CloudWorkspaceView = {
  id: string;
  provider: CloudProvider;
  accountUid: string | null;
  displayName: string;
  isReadOnly: boolean;
  activeCloudAccountContextId: string | null;
  contexts: CloudAccountContext[];
  capabilities: CloudWorkspaceCapabilities;
};
export type CloudAccountRemovalResult = {
  id: string;
  provider: CloudProvider;
  accountUid: string;
  displayName: string;
  deletedAt: string;
  retainedData: true;
};
export type TencentCloudRegionsInput = {
  regionIds: string[];
  accessKeyId: string;
  accessKeySecret: string;
};
export type TencentCloudRegionsPayload = {
  provider: 'tencent_cloud';
  regions: Array<{ regionId: string; displayName: string; zones: Array<{ zoneId: string; displayName: string }> }>;
};
export type TencentCloudImagesInput = {
  cloudAccountContextId: string;
  scope: 'public' | 'custom';
  offset?: number;
  limit?: number;
};
export type TencentCloudImagesPayload = {
  provider: 'tencent_cloud';
  cloudAccountContextId: string;
  accountUid: string;
  regionId: string;
  zoneId: string;
  scope: 'public' | 'custom';
  offset: number;
  limit: number;
  totalCount: number;
  items: Array<{ imageId: string; displayName: string; status: string; platform: string | null; architecture: string | null; isAvailable: boolean }>;
};
export type AdminUser = Record<string, unknown> & { id: string; username: string };
export type SingleInstanceListPayload = {
  batches: Array<{
    batch: Record<string, unknown> & { id: string };
    instances: RangeInstance[];
  }>;
  standaloneInstances: RangeInstance[];
};
export type SingleInstanceCloudResourceStatus = {
  recordedResourceStatus?: {
    provider: 'tencent_cloud';
    cloudAccountContextId: string;
    cloudAccountUid: string;
    regionId: string;
    checkedAt: string;
    coverage: 'persisted_instance_compute_resource_ids';
    /** Only the persisted IDs checked in this result; null for empty or incomplete source coverage. */
    allKnownAbsent: boolean | null;
    resources: Array<{ cloudResourceType: 'ecs' | 'disk' | 'eip' | 'nat_gateway'; cloudResourceId: string;
      sources: Array<'inventory' | 'ledger'>; ledgerIds: string[]; exists: boolean }>;
    evidence: Array<{ provider: 'tencent_cloud'; cloudAccountContextId: string; accountUid: string;
      regionId: string; action: string; requestIds: string[]; observedAt: string }>;
    excludedUnverifiedDiskIds: string[];
    unsupportedLedgerResourceTypes: string[];
  };
  matchedInstances?:Array<{instanceId:string;ownerUserId:string|null;tags:Record<string,string>}>;
  singleInstanceId: string;
  regionId: string;
  exists: boolean;
  instanceIds: string[];
  checkedAt: string;
};

export type InstanceTypeAvailabilityMatch = {
  instanceTypeId: string;
  cpu: number;
  memoryGiB: number;
  family: string;
  generation: string;
  architecture: string;
};

export type InstanceTypeAvailabilitySnapshot = {
  cpu: number;
  memory: number;
  regionId: string;
  zoneId: string;
  exactAvailable: boolean;
  matches: InstanceTypeAvailabilityMatch[];
  warning: string | null;
};

export type LaunchRangeInput = {
  templateId: string;
  name: string;
  expiresAt: string;
};

export type SaveRangeInstanceDraftInput = {
  draftTopologyGraph: Record<string, unknown>;
  draftTopologySpec: Record<string, unknown>;
  draftScenarioTemplateSpec: Record<string, unknown>;
  draftCompiledProvisionSpec: Record<string, unknown>;
  expectedDraftRevision: number;
};

export type RangeInstanceNodeActionPayload = {
  planDigest?: string;
  confirmedNodeName?: string;
  displayName?: string;
  defaultHostName?: string;
  defaultPassword?: string;
  description?: string;
};

export type RangeNodeResetPreview = {
  rangeInstanceId:string;nodeId:string;nodeName:string;instanceId:string;systemDiskId:string;imageId:string;planDigest:string;
  originalPowerState:'Running'|'Stopped';dataDiskIds:string[];regionId:string;accountUid:string;hasDns:boolean;expiresAt:string|null;destructive:true;
};

export type LaunchSingleInstancesInput = {
  name: string;
  hostName?: string;
  platformImageAssetId: string;
  cpu: number;
  memory: number;
  systemDiskSize?: number;
  expiresAt?: string;
  password?: string;
  quantity: number;
  remark?: string;
  extraMappedPorts?: number[];
};

export type SingleInstanceActionPayload = {
  displayName?: string;
  defaultHostName?: string;
  defaultPassword?: string;
  description?: string;
};

export type CollectPlatformImageInput = {
  visibility?: 'private';
  snapshotId: string;
  displayName: string;
};

export type CreateAdminUserInput = {
  username: string;
  password: string;
  role: 'admin' | 'user';
};

export type UpdateAdminUserRoleInput = {
  role: 'admin' | 'user';
};

export type UpdateAdminUserStatusInput = {
  status: 'active' | 'disabled';
};

export type ResetAdminUserPasswordInput = {
  password?: string;
};

export type PlatformApiClientLike = {
  getResourcePatrol(): Promise<import('./resource-alerts').ResourcePatrol>;
  setResourcePatrolManager(managerUserId?: string): Promise<import('./resource-alerts').ResourcePatrol>;
  listResourceAlerts(status?: import('./resource-alerts').ResourceAlertStatus): Promise<import('./resource-alerts').ResourceAlert[]>;
  previewResourceReclaim(alertId: string): Promise<import('./resource-alerts').ResourceReclaimPreview>;
  reclaimResourceAlert(alertId: string, planDigest: string, operation: OperationRequest): Promise<import('./resource-alerts').ResourceReclaimResult>;
  listRangeTemplates(view?: RangeTemplateView): Promise<RangeTemplate[]>;
  getRangeTemplate(id: string): Promise<RangeTemplate | null>;
  createRangeTemplate(payload: CreateRangeTemplateInput, operation?: OperationRequest): Promise<RangeTemplate>;
  updateRangeTemplate(id: string, payload: UpdateRangeTemplateInput, operation?: OperationRequest): Promise<RangeTemplate>;
  cloneRangeTemplate(id: string, operation?: OperationRequest): Promise<RangeTemplate>;
  saveRangeTemplateTopology(id: string, payload: SaveRangeTemplateTopologyInput, operation?: OperationRequest): Promise<RangeTemplate>;
  publishRangeTemplate(id: string, expectedRevision: number, operation?: OperationRequest): Promise<RangeTemplate>;
  returnRangeTemplateToPrivate(id: string, expectedRevision: number, operation?: OperationRequest): Promise<RangeTemplate>;
  removeRangeTemplate(id: string, operation?: OperationRequest): Promise<void>;
  listPlatformImages(view?: PlatformImageView): Promise<PlatformImageAsset[]>;
  listPlatformContainerImages(): Promise<PlatformContainerImage[]>;
  listAcrImageCatalog(filters?: { page?: number; pageSize?: 20 | 50 | 100; search?: string }): Promise<AcrImageCatalog>;
  syncAcrImageCatalog(): Promise<{ state: 'running' }>;
  previewMogongContainers(): Promise<MogongContainerPreview>;
  collectMogongContainers(catalogDigest: string, operation?: OperationRequest): Promise<MogongContainerCollectResult>;
  listPlatformImageTags(): Promise<PlatformImageTag[]>;
  createPlatformImageTag(name: string, operation?: OperationRequest): Promise<PlatformImageTag>;
  deletePlatformImageTag(id: string, operation?: OperationRequest): Promise<{ removed: boolean; platformImageTagId: string }>;
  setPlatformImageTags(id: string, tagIds: string[], operation?: OperationRequest): Promise<PlatformImageAsset>;
  collectPlatformImage(payload: CollectPlatformImageInput, operation?: OperationRequest): Promise<PlatformImageAsset>;
  renamePlatformImage(id: string, displayName: string, operation?: OperationRequest): Promise<PlatformImageAsset>;
  publishPlatformImage(id: string, operation?: OperationRequest): Promise<PlatformImageAsset>;
  unpublishPlatformImage(id: string, operation?: OperationRequest): Promise<PlatformImageAsset>;
  deleteOwnedPlatformImage(id: string, operation?: OperationRequest): Promise<{ removed: boolean; snapshotId: string }>;
  removePlatformImage(id: string, operation?: OperationRequest): Promise<void>;
  listImageCatalog(scope: ImageCatalogScope): Promise<ImageCatalogScopePayload>;
  syncImageCatalog(scope: ImageCatalogScope): Promise<ImageCatalogScopePayload>;
  removeCustomImageSnapshot(snapshotId: string, options?: { deleteOwnedSnapshots?: boolean }, operation?: OperationRequest): Promise<Record<string, unknown> | void>;
  listImageImportJobs(): Promise<ImageImportJobListPayload>;
  retryImageImport(id: string): Promise<ImageImportJob>;
  listRangeInstances(view?: InstanceView, owner?: InstanceOwnerFilter, source?: InstanceSource): Promise<RangeInstance[]>;
  getRangeInstance(id: string, options?: GetRangeInstanceOptions): Promise<RangeInstance>;
  validateRangeInstanceNodePackImage?(rangeInstanceId: string, nodeId: string, payload: Pick<RangeInstanceNodeActionPayload, 'displayName' | 'description'>): Promise<Record<string, unknown>>;
  getRangeInstanceAccess(id: string): Promise<RangeAccessPayload>;
  saveRangeInstanceAsTemplate(id: string, payload: SaveRangeInstanceAsTemplateInput, operation: OperationRequest & { idempotencyKey: string }): Promise<SaveRangeInstanceAsTemplateResult>;
  saveRangeInstanceDraft(id: string, payload: SaveRangeInstanceDraftInput, operation?: OperationRequest): Promise<RangeInstance>;
  discardRangeInstanceDraft?(id: string, expectedDraftRevision: number): Promise<RangeInstance>;
  previewRangeInstanceDraft(id: string, expectedDraftRevision: number): Promise<RangeInstanceChangePreview>;
  applyRangeInstanceDraft(
    id: string,
    expectedDraftRevision: number,
    previewToken: string,
    operation?: OperationRequest,
  ): Promise<Record<string, unknown>>;
  syncRangeInstanceTemplate(
    id: string,
    expectedDraftRevision: number,
    expectedTemplateRevision: number,
    operation?: OperationRequest,
  ): Promise<RangeTemplate>;
  retryRangeInstance(id: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  runRangeInstanceNodeAction(
    rangeInstanceId: string,
    nodeId: string,
    action: 'start' | 'stop' | 'reboot' | 'open-vnc' | 'pack-image' | 'verify-dns' | 'apply-dns' | 'reset',
    payload?: RangeInstanceNodeActionPayload,
    operation?: OperationRequest,
  ): Promise<Record<string, unknown>>;
  previewRangeInstanceNodeReset?(rangeInstanceId:string,nodeId:string):Promise<RangeNodeResetPreview>;
  listSingleInstanceNetworks?():Promise<Record<string,unknown>[]>;
  createSingleInstanceNetwork?(operation?:OperationRequest):Promise<Record<string,unknown>>;
  registerSingleInstanceNetworkCleanup?(id:string,payload:{runId:string;createdAfter:string;ownerUserIds:string[]}):Promise<Record<string,unknown>>;
  destroySingleInstanceNetwork?(id:string,cleanupRunId:string,operation?:OperationRequest):Promise<Record<string,unknown>>;
  listSingleInstances(view?: InstanceView, owner?: InstanceOwnerFilter, source?: InstanceSource): Promise<SingleInstanceListPayload>;
  getSingleInstance(id: string): Promise<RangeInstance | null>;
  getSingleInstanceCloudResourceStatus(id: string): Promise<SingleInstanceCloudResourceStatus>;
  getSingleInstanceAccess(id: string): Promise<RangeAccessPayload>;
  getInstanceTypeAvailability(cpu: number, memory: number): Promise<InstanceTypeAvailabilitySnapshot>;
  listProvisionJobs(instanceMode?: InstanceMode): Promise<ProvisionJob[]>;
  getProvisionJob(id: string, options?: { includeEvidence?: boolean; includeCloudEvents?: boolean; cloudResourceIds?: string[] }): Promise<ProvisionJob>;
  fetchCloudConfig(): Promise<CloudConfigSnapshot>;
  saveCloudConfig(payload: CloudConfigSnapshot, operation?: OperationRequest): Promise<CloudConfigSnapshot>;
  listCloudAccountContexts(includeInactive?: boolean): Promise<CloudAccountContext[]>;
  saveTencentCloudAccount(payload: SaveTencentCloudAccountInput, operation?: OperationRequest): Promise<CloudAccountContext>;
  saveCloudAccountBinding(payload: SaveCloudAccountInput, operation?: OperationRequest): Promise<CloudAccountContext>;
  listCloudWorkspaces(): Promise<CloudWorkspaceView[]>;
  getCurrentCloudWorkspace(): Promise<CloudWorkspaceView | null>;
  switchCloudWorkspace(id: string): Promise<CloudWorkspaceView>;
  deleteCloudWorkspace(id: string, operation?: OperationRequest): Promise<CloudAccountRemovalResult>;
  discoverTencentCloudRegions(payload: TencentCloudRegionsInput): Promise<TencentCloudRegionsPayload>;
  listTencentCloudImages(input: TencentCloudImagesInput): Promise<TencentCloudImagesPayload>;
  getCloudAccountInstanceTypeAvailability(id: string, cpu: number, memory: number): Promise<InstanceTypeAvailabilitySnapshot>;
  getBillingSummary(input?: BillingWindowInput): Promise<BillingSummary>;
  listBillingEntries?(input?: BillingEntriesInput): Promise<Record<string, unknown>>;
  getBillingEntryDetail?(entryId: string, input?: Pick<BillingWindowInput, 'startAt' | 'endAt'>): Promise<Record<string, unknown>>;
  diagnoseBillingMonth?(input: { billingCycle: string; ledgerIds: string[] }): Promise<Record<string, unknown>>;
  listBillingUsers(input?: BillingWindowInput): Promise<PaginatedResult<BillingUserSummary>>;
  getBillingUserSummary(userId: string, input?: BillingWindowInput): Promise<BillingUserSummary>;
  listBillingUserGroups(input?: BillingGroupInput): Promise<PaginatedResult<BillingLaunchGroup>>;
  listBillingPlatformGroups(input?: BillingWindowInput): Promise<PaginatedResult<BillingLaunchGroup>>;
  listBillingUserItems(userId: string, input?: BillingWindowInput): Promise<BillingLineItem[]>;
  listBillingPlatformItems(input?: BillingWindowInput): Promise<BillingLineItem[]>;
  listBillingAnomalies(input?: BillingWindowInput): Promise<BillingAnomaly[]>;
  syncBilling(input?: Pick<BillingWindowInput, 'startAt' | 'endAt'>): Promise<BillingSyncResult>;
  listOssBillingBindings(): Promise<OssBillingBinding[]>;
  bindOssBilling(payload: BindOssBillingInput, operation?: OperationRequest): Promise<OssBillingBinding>;
  createDedicatedOssBucket(payload: { dedicated: true }, operation?: OperationRequest): Promise<OssBillingBinding>;
  endOssBillingBinding(ledgerId: string, operation?: OperationRequest): Promise<OssBillingBinding>;
  exportPlatformBillingCsv(input?: Pick<BillingWindowInput, 'startAt' | 'endAt'>): Promise<string>;
  exportBillingUsersCsv(input?: Pick<BillingWindowInput, 'startAt' | 'endAt'>): Promise<string>;
  exportBillingUserItemsCsv(userId: string, input?: Pick<BillingWindowInput, 'startAt' | 'endAt'>): Promise<string>;
  listAdminUsers(): Promise<AdminUser[]>;
  createAdminUser(payload: CreateAdminUserInput, operation?: OperationRequest): Promise<AdminUser>;
  updateAdminUserRole(id: string, payload: UpdateAdminUserRoleInput, operation?: OperationRequest): Promise<AdminUser>;
  updateAdminUserStatus(id: string, payload: UpdateAdminUserStatusInput, operation?: OperationRequest): Promise<AdminUser>;
  resetAdminUserPassword(id: string, payload: ResetAdminUserPasswordInput, operation?: OperationRequest): Promise<AdminUser>;
  launchRange(payload: LaunchRangeInput, operation?: OperationRequest): Promise<RangeInstance>;
  listDelegatedRangeNodes(id: string): Promise<Record<string, unknown>>;
  changeDelegatedRangeNode(id: string, nodeId: string, action: 'start' | 'stop' | 'reboot', operation?: OperationRequest): Promise<Record<string, unknown>>;
  releaseDelegatedRange(rangeInstanceId: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  destroyRange(rangeInstanceId: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  launchSingleInstances(payload: LaunchSingleInstancesInput, operation?: OperationRequest): Promise<Record<string, unknown>>;
  destroySingleInstance(id: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  destroySingleInstanceBatch(id: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  retrySingleInstance(id: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  rebootSingleInstance(id: string, payload?: SingleInstanceActionPayload, operation?: OperationRequest): Promise<Record<string, unknown>>;
  changeSingleInstancePower(id: string, action: 'economical_stop' | 'resume', operation?: OperationRequest): Promise<Record<string, unknown>>;
  getSingleInstanceTiming(id: string, kind: 'power' | 'expiry'): Promise<Record<string, unknown>>;
  previewSingleInstanceTiming(id: string, action: SingleTimingAction, at: string): Promise<Record<string, unknown>>;
  submitSingleInstanceTiming(id: string, action: SingleTimingAction, at: string, planDigest: string, operation?: OperationRequest): Promise<Record<string, unknown>>;
  cancelSingleInstanceSchedule(id: string, scheduleId: string, revision: number, operation?: OperationRequest): Promise<Record<string, unknown>>;
  openSingleInstanceVnc(id: string, payload?: SingleInstanceActionPayload): Promise<Record<string, unknown>>;
  packSingleInstanceImage(id: string, payload?: SingleInstanceActionPayload, operation?: OperationRequest): Promise<Record<string, unknown>>;
  testOpenStackConnection?(payload: OpenStackConnectionTestInput): Promise<OpenStackConnectionTestResult>;
  testSavedOpenStackConnection?(contextId: string): Promise<OpenStackConnectionTestResult>;
  testOpenStackRegistryConnection?(payload: OpenStackRegistryTestInput): Promise<OpenStackRegistryTestResult>;
  discoverOpenStackResources?(payload: OpenStackDiscoverInput): Promise<OpenStackDiscoveryPayload>;
  getOpenStackPricing?(): Promise<OpenStackPricingListResponse>;
  createOpenStackPricingVersion?(payload: CreateOpenStackPricingVersionInput, operation?: OperationRequest): Promise<OpenStackPricingVersion>;
  listOpenStackContainerImages?(search?: string): Promise<OpenStackContainerImageListResponse>;
  syncOpenStackContainerImages?(registryUrl?: string): Promise<{ registryUrl: string; repositoriesScanned: number; syncedCount: number; items: OpenStackContainerImage[] }>;
  registerOpenStackContainerImage?(payload: RegisterOpenStackContainerImageInput): Promise<OpenStackContainerImage>;
  deleteOpenStackContainerImage?(id: string, deleteFromRegistry?: boolean): Promise<{ removed: boolean; id: string; imageReference: string; deletedFromRegistry: boolean }>;
  listOpenStackContainerHosts?(poolId?: string): Promise<{ stats: Record<string, unknown>; hosts: Record<string, unknown>[] }>;
  listOpenStackContainerLeases?(includeReleased?: boolean): Promise<{ items: Record<string, unknown>[] }>;
  listOpenStackPortMappings?(query?: { resourceType?: PlatformPortMappingResourceType; resourceId?: string }): Promise<{ targetAccessMode: OpenStackTargetAccessMode; items: PlatformAccessEntry[] }>;
  createOpenStackPortMapping?(payload: CreatePlatformPortMappingInput): Promise<PlatformAccessEntry>;
  deleteOpenStackPortMapping?(id: string): Promise<{ ok: true; id: string; released: boolean }>;
  renameTeachingLearner?(userId: string, displayName: string): Promise<Record<string, unknown>>;
  getMcpConfig?(): Promise<import('./mcp-management').McpManagementConfigView>;
  getMcpStatus?(): Promise<{ enabled: boolean; serviceStatus: import('./mcp-management').McpServiceHealthStatus; updatedAt: string | null }>;
  getMcpTools?(): Promise<{ enabled: boolean; canManage: boolean; summary: import('./mcp-management').McpManagementConfigView['summary']; groups: import('./mcp-management').McpToolGroupSummary[]; tools: import('./mcp-management').McpToolStateItem[] }>;
  getMcpRuntimePolicy?(): Promise<import('./mcp-management').McpRuntimePolicySnapshot>;
  updateMcpConfig?(payload: import('./mcp-management').UpdateMcpConfigInput): Promise<import('./mcp-management').McpManagementConfigView>;
  listTeachingClasses?(query?: { search?: string; status?: string; page?: number; pageSize?: number }): Promise<unknown>;
  listTeachingLearners?(query?: { classId?: string; search?: string; status?: string; page?: number; pageSize?: number }): Promise<unknown>;
  listTeachingQuestions?(query?: { search?: string; type?: string; visibility?: string; page?: number; pageSize?: number }): Promise<unknown>;
  listTeachingPapers?(query?: { search?: string; visibility?: string; page?: number; pageSize?: number }): Promise<unknown>;
  listTeachingTasks?(query?: { classId?: string; search?: string; kind?: string; page?: number; pageSize?: number }): Promise<unknown>;
  listTeachingInstances?(mode: 'single' | 'range', query?: { classId?: string; search?: string; page?: number; pageSize?: number }): Promise<unknown>;
};

export type AcrMatch = 'matched' | 'candidate' | 'ambiguous' | 'unmatched' | 'not_checked';
export type AcrImage = {
  id: string; region: string; instance: string; repository: string; tag: string; digest: string | null;
  domains: string[]; status: string; updatedAt: string | null;
};
export type AcrImageCatalog = {
  state: 'idle' | 'running' | 'ready' | 'failed'; error: string | null; syncedAt: string | null;
  regionCount: number; instanceCount: number; repositoryCount: number; imageCount: number;
  total: number; page: number; pageSize: number; items: AcrImage[];
};
export type PlatformContainerImage = { acrMatch?: AcrMatch; id: string; sourceId: number; displayName: string; creator: string | null; referenceStatus: string; createdAt: string };
export type MogongContainerPreview = { digest: string; eligible: number; alreadyCollected: number; toCollect: number; needsReview: number; capturedAt: string };
export type MogongContainerCollectResult = { added: number; alreadyCollected: number; eligible: number };

import type {
  BillingAnomaly, BillingLedgerResource, BillingLedgerResourceType, BillingLineItem, BillingScope,
  CloudImageSnapshot, CloudProvider, CloudResourceDrift, CloudResourceDriftSeverity, IacType,
  IdempotentOperation, IdempotentOperationStatus, ImageCatalogItem, OperationAuditEvent,
  OperationAuditPhase, OperationConfirmation, OperationSource, PackedImageArtifact,
  PlatformImageAsset, PlatformImageTag, PlatformUser, Prisma, ProvisionJob, ProvisionJobStatus,
  ProvisionJobStepLog, ProvisionJobStepStatus, ProvisionJobType, RangeInstance, RangeInstanceMode,
  RangeInstanceStatus, RangeTemplate, RangeTemplateVersion, RangeTemplateVersionStatus,
  ResourceVisibility, SingleInstanceBatch, SingleInstanceNetworkProfile, UserRole, UserStatus,
} from '@aliyun-cyber-range/database/generated/client';
import type { HostDnsConfig } from '@aliyun-cyber-range/scenario-runtime/compiled';
import type { RangeDnsVerification } from './range-dns-types';

export type {
  BillingLedgerResourceType, BillingScope, CloudProvider, CloudResourceDriftSeverity, IacType,
  IdempotentOperationStatus, OperationAuditPhase, OperationSource, ProvisionJobStatus,
  ProvisionJobStepStatus, ProvisionJobType, RangeInstanceMode, RangeInstanceStatus,
  RangeTemplateVersionStatus, ResourceVisibility, UserRole, UserStatus,
};
export type CloudImageScope = 'public' | 'custom';
type JsonRecord = Record<string, unknown>;
type OptionalWorkspace<T> = Omit<T, 'cloudWorkspaceId'> & { cloudWorkspaceId?: string };

export type RangeTemplateNetworkZone = { key: string; name: string; purpose: string; cidr: string; isPublicEntry?: boolean };
export type RangeTemplateHost = { key: string; name: string; hostName?: string | null; zoneKey: string; role: string; privateIp: string; exposePublic?: boolean; dns?: HostDnsConfig };
export type RangeTemplateEntryProtocol = { protocol: string; port: number };
export type RangeTemplatePublicEntry = { hostKey: string; protocols: RangeTemplateEntryProtocol[] };
export type RangeTemplateTopologySpec = {
  vpcCidr: string; networkZones: RangeTemplateNetworkZone[]; hosts: RangeTemplateHost[];
  publicEntry: RangeTemplatePublicEntry; executionPolicies?: JsonRecord;
};
export type TopologyGraphNode = { id: string; kind: string; position?: { x: number; y: number }; data: JsonRecord };
export type TopologyGraphEdge = { id: string; source: string; target: string; kind?: string; data?: JsonRecord };
export type RangeTemplateTopologyGraph = {
  schemaVersion: string; nodes: TopologyGraphNode[]; edges: TopologyGraphEdge[];
  viewport?: JsonRecord; templateMeta?: JsonRecord; publishConfig?: JsonRecord;
};
export type RangeTemplateCompiledSpec = {
  schemaVersion: string;
  resources: Array<{ id: string; type: string; provider?: string; config: JsonRecord }>;
  topology?: RangeResourceTopologySummary;
  topologySpec?: RangeTemplateTopologySpec | null;
  variables?: JsonRecord;
  outputs?: JsonRecord;
};
export type RangeAccessEntry = { hostRole: string; publicIp: string | null; privateIp: string | null; ssh: string | null; url?: string | null };
export type RangeResourceTopologySummary = { vpcCidr: string; publicEntryHostKey: string; networkZoneKeys: string[]; hostKeys: string[] };
export type HostCloudReleaseDeadline = {
  provider: CloudProvider; platformExpiresAt: string; creationPhaseStartedAt: string; cloudReleaseAt: string;
  sourceProvisionJobId: string; status: 'not_configured' | 'unverified' | 'verified';
  instanceId?: string; verifiedAt?: string; lastCheckedAt?: string; reason?: string;
};
export type RangeResourceSummary = {
  expiryChangeJobId?: string;
  cloudReleaseDeadlines?: Record<string, HostCloudReleaseDeadline>;
  retiredResources?: RangeResourceSummary | null;
  creationAttempted?: boolean;
  executionContext?: { provider?: CloudProvider; cloudAccountContextId: string; cloudAccountUid: string; regionId: string; zoneId: string };
  mode: 'dry-run' | 'opentofu' | 'ecs-native';
  modulePath?: string; workspaceDir?: string; outputFilePath?: string;
  vpcId?: string | null;
  routeTableIds?: Record<string, string> | null; subnetIds?: Record<string, string> | null;
  networkAclIds?: Record<string, string> | null; securityGroupIds?: Record<string, string> | null;
  hostIds?: Record<string, string> | null; systemDiskIds?: Record<string, string> | null;
  dataDiskIds?: Record<string, string> | null; unverifiedDiskIds?: Record<string, string> | null;
  diskInventoryHostIds?: Record<string, string> | null;
  diskOwnershipProofs?: Record<string, { instanceId: string | null; method: 'persisted' | 'tags'; deleteWithInstance?: boolean | null }> | null;
  secondaryNetworkInterfaceIds?: Record<string, string> | null;
  natGatewayIds?: Record<string, string> | null; snatEntryIds?: Record<string, string> | null;
  dnatEntryIds?: Record<string, string> | null; eipAllocationId?: string | null;
  eipAllocationIds?: Record<string, string> | null;
  hostDetails?: Record<string, {
    instanceId?: string; name?: string; privateIp?: string | null; privateIps?: string[];
    publicIp?: string | null; floatingIpId?: string | null;
    dnatEndpoints?: Array<{
      key?: string; portForwardingId?: string; eipKey?: string; floatingIpId?: string;
      externalIp?: string; externalPort?: number; internalPortId?: string;
      internalIpAddress?: string; internalPort?: number; protocol?: string;
    }>;
  }> | null;
  bootstrapHostKeys?: string[] | null;
  dnsVerification?: Record<string, RangeDnsVerification>;
  runtimeSelections?: JsonRecord | null;
  resolvedInstanceType?: string | null; resolvedImageId?: string | null;
  resolvedImageIds?: Record<string, string> | null;
  topologySpec?: RangeResourceTopologySummary;
};
export type RangeRuntimeCredential = { username: string; password: string };
export type RangeRuntimeCredentials = Record<string, RangeRuntimeCredential>;
export type SingleInstanceConfig = {
  teachingLaunchRequestId?: string; executionBackend?: 'opentofu' | 'ecs-native';
  cloudAccountContextId?: string | null; cloudAccountUid?: string | null;
  regionId?: string; zoneId?: string; networkProfileId?: string; resolvedInstanceType?: string;
  nativeCreateJobId?: string; opentofuCreateJobId?: string | null;
  autoReleaseTime?: string | null; cloudReleaseDeadline?: HostCloudReleaseDeadline | null;
  baseName: string; quantityIndex: number; hostKey: string; hostName: string | null;
  platformImageAssetId: string; imageId: string; imageDisplayName: string;
  cpu: number; memory: number; systemDiskSize: number; bootFromVolume?: boolean;
  extraMappedPorts?: number[]; remark?: string | null; assignedVswitchId?: string | null;
};

export type RangeTemplateVersionRecord = OptionalWorkspace<Omit<RangeTemplateVersion,
  'topologySpec' | 'topologyGraph' | 'scenarioTemplateSpec' | 'compiledProvisionSpec' | 'compiledSpec' | 'variableSchema' | 'outputSchema' | 'defaultNetworkPolicy' | 'publishedAt'
>> & {
  publishedAt?: Date | null;
  topologySpec: RangeTemplateTopologySpec | null;
  topologyGraph?: JsonRecord | null; scenarioTemplateSpec?: JsonRecord | null;
  compiledProvisionSpec?: JsonRecord | null; compiledSpec?: JsonRecord | null;
  variableSchema: JsonRecord; outputSchema: JsonRecord; defaultNetworkPolicy: JsonRecord | null;
};
export type RangeTemplateRecord = OptionalWorkspace<Omit<RangeTemplate,
  'creatorUserId' | 'topologySpec' | 'topologyGraph' | 'scenarioTemplateSpec' | 'compiledProvisionSpec' | 'compiledSpec' | 'variableSchema' | 'outputSchema' | 'defaultNetworkPolicy'
>> & {
  creatorUserId?: string | null;
  topologySpec: RangeTemplateTopologySpec | null;
  topologyGraph?: JsonRecord | null; scenarioTemplateSpec?: JsonRecord | null;
  compiledProvisionSpec?: JsonRecord | null; compiledSpec?: JsonRecord | null;
  variableSchema: JsonRecord; outputSchema: JsonRecord; defaultNetworkPolicy: JsonRecord | null;
  currentDraftVersion?: RangeTemplateVersionRecord | null;
  currentPublishedVersion?: RangeTemplateVersionRecord | null;
  versions?: RangeTemplateVersionRecord[];
};
export type RangeTemplateDirectoryFilter = { id?: string; creatorUserId?: string; ownerUserId?: string; published?: boolean };
export type RangeTemplateDirectoryRecord = Pick<RangeTemplateRecord,
  'id' | 'name' | 'createdBy' | 'creatorUserId' | 'ownerUserId' | 'description' | 'slug' | 'cloudProvider' | 'iacType' | 'visibility' | 'revision' | 'currentPublishedVersionId' | 'createdAt' | 'updatedAt' | 'topologyGraph' | 'topologySpec'
> & {
  currentDraftVersion?: Pick<RangeTemplateVersionRecord, 'topologyGraph' | 'topologySpec'> | null;
  currentPublishedVersion?: Pick<RangeTemplateVersionRecord, 'topologyGraph' | 'topologySpec'> | null;
};

export type SingleInstanceBatchRecord = OptionalWorkspace<Omit<SingleInstanceBatch, 'creatorUserId'>> & { creatorUserId?: string | null };
export type SingleInstanceBatchWithInstancesRecord = { cloudWorkspaceId?: string; batch: SingleInstanceBatchRecord; instances: RangeInstanceRecord[] };

export type RangeInstanceRecord = OptionalWorkspace<Omit<RangeInstance,
  'creatorUserId' | 'teachingAttemptId' | 'teachingPaperItemId' | 'singleInstanceBatchId' | 'singleInstanceConfig'
  | 'runtimeTopologyGraph' | 'runtimeScenarioTemplateSpec' | 'runtimeCompiledProvisionSpec' | 'runtimeCredentials'
  | 'draftTopologyGraph' | 'draftTopologySpec' | 'draftScenarioTemplateSpec' | 'draftCompiledProvisionSpec'
  | 'draftRevision' | 'accessEntry' | 'resourceSummary' | 'powerControl'
>> & {
  creatorUserId?: string | null; teachingAttemptId?: string | null; teachingPaperItemId?: string | null;
  singleInstanceBatchId?: string | null; singleInstanceConfig: SingleInstanceConfig | null;
  runtimeTopologyGraph: JsonRecord | null; runtimeScenarioTemplateSpec: JsonRecord | null;
  runtimeCompiledProvisionSpec: JsonRecord | null; runtimeCredentials: RangeRuntimeCredentials | null;
  draftTopologyGraph: JsonRecord | null; draftTopologySpec?: JsonRecord | null;
  draftScenarioTemplateSpec: JsonRecord | null; draftCompiledProvisionSpec: JsonRecord | null;
  draftRevision?: number; accessEntry: RangeAccessEntry | null; resourceSummary: RangeResourceSummary | null;
  nodeStatuses?: Record<string, string> | null;
  powerControl?: import('./instance-power-types').InstancePowerControl | null;
};
export type RangeDirectoryRecord = Pick<RangeInstanceRecord,
  'id' | 'name' | 'createdBy' | 'creatorUserId' | 'ownerUserId' | 'cloudWorkspaceId' | 'cloudProvider' | 'instanceMode'
  | 'status' | 'templateId' | 'templateNameSnapshot' | 'teachingAttemptId' | 'teachingPaperItemId' | 'createdAt'
  | 'expiresAt' | 'lastJobId' | 'powerControl' | 'errorSummary' | 'accessEntry'
>;
export type RangeInstanceTeachingContext = { id: string; className: string; taskName: string; username: string; questionName: string };

export type ProvisionJobTopologySnapshot = {
  draftRevision: number; topologyGraph: JsonRecord; topologySpec: JsonRecord;
  scenarioTemplateSpec: JsonRecord; compiledProvisionSpec: JsonRecord; compiledSpec: JsonRecord;
  templateModulePath: string; runtimeCredentials?: RangeRuntimeCredentials | null;
  operation?: 'create' | 'update' | 'destroy' | 'reset';
  teachingMaintenance?: import('../teaching/teaching-maintenance-access').TeachingMaintenanceTarget;
  teachingRangeLaunchRequestId?: string; teachingRangeRetryOfJobId?: string;
  nodeReset?: import('./range-node-reset.service').RangeNodeResetTarget;
  powerPlan?: import('./instance-power-types').PowerPlan; powerObserveOnly?: boolean;
  expiryPlan?: import('./instance-expiry-types').ExpiryPlan; expiryObserveOnly?: boolean;
  changeApproval?: import('./range-draft-change-policy').RangeChangeApproval;
};
export type ProvisionJobRecord = OptionalWorkspace<Omit<ProvisionJob, 'topologySnapshot' | 'availableAt'>> & {
  topologySnapshot: ProvisionJobTopologySnapshot | null; availableAt?: Date;
};
export type ProvisionJobStepLogRecord = OptionalWorkspace<ProvisionJobStepLog>;
export type HistoryJobTimeline = Pick<ProvisionJobRecord, 'id' | 'rangeInstanceId' | 'jobType' | 'status' | 'startedAt' | 'finishedAt' | 'createdAt' | 'updatedAt' | 'triggeredBy'>;
export type JobTimelineOwner = { id: string; legacy: boolean };
export type InstancePowerHistoryRow = Pick<ProvisionJobRecord, 'id' | 'rangeInstanceId' | 'jobType' | 'status' | 'errorSummary' | 'createdAt' | 'startedAt' | 'finishedAt'> & {
  stepLogs: Pick<ProvisionJobStepLogRecord, 'stepName' | 'status' | 'message' | 'createdAt'>[];
};
export type ExpiryJobFilter = { status?: ProvisionJobStatus; delegatedActorId?: string; take?: number };
export type BillingSourceInstance = Pick<RangeInstanceRecord,
  'id' | 'name' | 'cloudWorkspaceId' | 'cloudProvider' | 'ownerUserId' | 'instanceMode' | 'singleInstanceBatchId'
  | 'singleInstanceConfig' | 'templateId' | 'status' | 'expiresAt' | 'lastJobId' | 'resourceSummary' | 'createdAt'
>;
export type BillingSourceJob = Pick<ProvisionJobRecord, 'id' | 'cloudWorkspaceId' | 'rangeInstanceId' | 'jobType' | 'status' | 'createdAt' | 'startedAt' | 'finishedAt' | 'retryCount'> & {
  topologySnapshot: Partial<Pick<ProvisionJobTopologySnapshot, 'operation' | 'expiryPlan' | 'compiledProvisionSpec'>> | null;
};

export type PlatformUserRecord = Omit<PlatformUser, 'cloudWorkspaceId' | 'loginUsername' | 'isPlatformManager' | 'selectedCloudWorkspaceId'> & {
  cloudWorkspaceId?: string | null; loginUsername?: string; isPlatformManager?: boolean; selectedCloudWorkspaceId?: string | null;
};
export type OperationConfirmationRecord = OptionalWorkspace<Omit<OperationConfirmation, 'targetSnapshot'>> & { targetSnapshot: JsonRecord | null };
export type IdempotentOperationRecord = OptionalWorkspace<Omit<IdempotentOperation, 'result'>> & { result: JsonRecord | null };
export type RangeLaunchReceipt = { cloudWorkspaceId: string; actorUserId: string; idempotencyKey: string; rangeInstanceId: string };
export type OperationAuditEventInput = {
  cloudWorkspaceId?: string; operationId: string; requestId: string; actorUserId: string; source: OperationSource;
  oauthClientId?: string | null; toolName: string; phase: OperationAuditPhase; targetType?: string | null;
  targetId?: string | null; sanitizedInput?: JsonRecord | null; jobId?: string | null; errorCode?: string | null; durationMs?: number | null;
};
export type OperationAuditEventRecord = OptionalWorkspace<Omit<OperationAuditEvent, 'sanitizedInput'>> & { sanitizedInput: JsonRecord | null };

export type CloudImageSnapshotRecord = OptionalWorkspace<Omit<CloudImageSnapshot, 'accountScopeKey' | 'scope' | 'minimumSystemDiskSize'>> & {
  scope: CloudImageScope; minimumSystemDiskSize?: number | null;
};
export type PackedImageArtifactRecord = OptionalWorkspace<Omit<PackedImageArtifact,
  'creatorUserId' | 'cloudProvider' | 'sourceDiskIds' | 'backingSnapshotIds' | 'deletedSnapshotIds' | 'sourceSnapshotBaseline' | 'assetConfigCiphertext' | 'leaseToken' | 'leaseExpiresAt'
>> & {
  creatorUserId?: string | null; cloudProvider?: CloudProvider;
  sourceDiskIds: string[]; backingSnapshotIds: string[]; deletedSnapshotIds: string[];
  sourceSnapshotBaseline: JsonRecord | null; assetConfigCiphertext?: string | null;
  leaseToken?: string | null; leaseExpiresAt?: Date | null;
};
export type CreatePackedImageArtifactInput = Pick<PackedImageArtifactRecord,
  'cloudAccountContextId' | 'cloudAccountUid' | 'regionId' | 'ownerUserId' | 'sourceRangeInstanceId' | 'sourceHostKey' | 'sourceInstanceId' | 'sourceDiskIds'
> & { cloudProvider?: CloudProvider; creatorUserId?: string | null; id?: string; sourceSnapshotBaseline?: JsonRecord; leaseToken?: string; leaseExpiresAt?: Date; assetConfigCiphertext?: string };
export type UpdatePackedImageArtifactInput = Partial<Pick<PackedImageArtifactRecord,
  'imageId' | 'sourceSnapshotId' | 'platformImageAssetId' | 'status' | 'backingSnapshotIds' | 'deletedSnapshotIds' | 'cloudImageDeletedAt' | 'completedAt' | 'lastPolledAt' | 'errorMessage'
>>;
export type ImageCatalogItemRecord = OptionalWorkspace<Omit<ImageCatalogItem, 'accountScopeKey' | 'scope'>> & { scope: CloudImageScope };
export type PlatformImageTagRecord = OptionalWorkspace<PlatformImageTag>;
export type PlatformImageAssetRecord = OptionalWorkspace<Omit<PlatformImageAsset, 'creatorUserId' | 'sourceScope'>> & {
  creatorUserId?: string | null; sourceScope: CloudImageScope; tags: PlatformImageTagRecord[];
};
export type SingleInstanceNetworkProfileRecord = OptionalWorkspace<Omit<SingleInstanceNetworkProfile,
  'createdByUserId' | 'cleanupRunId' | 'cleanupRegisteredByUserId' | 'cleanupOwnerUserIds' | 'status' | 'cloudAccountUid'
  | 'cloudAccountContextId' | 'workspaceKey' | 'managedByPlatform' | 'vswitchIds' | 'vswitchCidrs'
>> & {
  createdByUserId?: string | null; cleanupRunId?: string | null; cleanupRegisteredByUserId?: string | null;
  cleanupOwnerUserIds?: string[] | null; status?: string; cloudAccountUid?: string;
  cloudAccountContextId?: string | null; workspaceKey?: string | null; managedByPlatform?: boolean;
  vswitchIds: string[]; vswitchCidrs: string[];
};
export type BillingImageImportResourceRecord = {
  cloudProvider?: CloudProvider; cloudAccountContextId?: string; managedBucketId?: string | null;
  ownerUserId?: string; taskId?: string | null; sourceSizeBytes?: string; sourceObjectProof?: unknown;
  cloudWorkspaceId?: string; id: string; cloudAccountUid: string | null; regionId: string | null;
  imageImportBucket: string | null; objectKey: string; imageId: string | null; backingSnapshotIds: string[];
  cloudImageDeletedAt: Date | null; snapshotCleanupCompletedAt: Date | null; createdAt: Date;
  uploadCompletedAt: Date | null; temporaryObjectDeletedAt: Date | null;
};
export type BillingLedgerResourceRecord = OptionalWorkspace<Omit<BillingLedgerResource, 'tagsSnapshot'>> & { tagsSnapshot: JsonRecord };
export type BillingLineItemRecord = OptionalWorkspace<Omit<BillingLineItem, 'cloudProvider' | 'cloudAccountUid' | 'pretaxAmount' | 'rawPayload' | 'financialGroupKey' | 'revisionId'>> & {
  cloudProvider?: CloudProvider; cloudAccountUid?: string | null; pretaxAmount: number; pretaxAmountExact?: string; rawPayload: JsonRecord;
  financialGroupKey?: string | null; revisionId?: string | null;
};
export type BillingAnomalyRecord = OptionalWorkspace<Omit<BillingAnomaly, 'cloudProvider' | 'cloudAccountUid' | 'pretaxAmount' | 'rawPayload' | 'financialGroupKey' | 'revisionId'>> & {
  cloudProvider?: CloudProvider; cloudAccountUid?: string | null; pretaxAmount: number; pretaxAmountExact?: string; rawPayload: JsonRecord;
  financialGroupKey?: string | null; revisionId?: string | null;
};
export type CloudResourceDriftRecord = OptionalWorkspace<Omit<CloudResourceDrift,
  'tagsSnapshot' | 'accountUid' | 'patrolStatus' | 'sourceEvidence' | 'remainingResources' | 'lastCheckedAt' | 'nextCheckAt' | 'errorSummary' | 'reclaimJobId' | 'reclaimKey'
>> & {
  tagsSnapshot: JsonRecord;
  accountUid?: string | null; patrolStatus?: string; sourceEvidence?: unknown; remainingResources?: unknown;
  lastCheckedAt?: Date | null; nextCheckAt?: Date | null; errorSummary?: string | null;
  reclaimJobId?: string | null; reclaimKey?: string | null;
};

export type UpsertCloudResourceDriftInput = {
  cloudWorkspaceId?: string; cloudProvider?: CloudProvider; regionId: string; cloudResourceType: string;
  cloudResourceId: string; rangeInstanceId?: string | null; severity: CloudResourceDriftSeverity;
  reason: string; tagsSnapshot?: JsonRecord; observedAt: Date;
};
export type UpsertSingleInstanceNetworkProfileInput = {
  cloudWorkspaceId?: string; createdByUserId?: string | null; status?: string; cloudAccountUid?: string;
  cloudAccountContextId?: string | null; workspaceKey?: string | null; managedByPlatform?: boolean;
  provider: CloudProvider; regionId: string; zoneId: string; vpcId: string; vpcCidr: string;
  vswitchIds: string[]; vswitchCidrs: string[]; securityGroupId: string; securityGroupName: string;
};
export type CreateBillingLedgerResourceInput = {
  cloudWorkspaceId?: string; cloudProvider?: CloudProvider; cloudAccountUid?: string | null; regionId: string;
  cloudResourceId: string; cloudResourceType: BillingLedgerResourceType; billingScope: BillingScope;
  ownerUserId?: string | null; rangeInstanceId?: string | null; singleInstanceBatchId?: string | null;
  platformImageAssetId?: string | null; sourceProvisionJobId?: string | null;
  billingStartAt: Date; releasedAt?: Date | null; tagsSnapshot?: JsonRecord;
};
export type FindBillingLedgerResourceInput = {
  cloudWorkspaceId?: string; cloudProvider?: CloudProvider; regionId: string;
  cloudResourceId: string; cloudResourceType: BillingLedgerResourceType;
};
export type UpdateBillingLedgerResourceInput = Partial<Pick<CreateBillingLedgerResourceInput,
  'cloudAccountUid' | 'billingScope' | 'ownerUserId' | 'rangeInstanceId' | 'singleInstanceBatchId' | 'platformImageAssetId' | 'sourceProvisionJobId' | 'billingStartAt' | 'releasedAt' | 'tagsSnapshot'
>>;
export type RepairBillingLedgerOriginInput = {
  expected: BillingLedgerResourceRecord; sourceProvisionJobId: string; auditMessage: string;
  cloudAccountUid?: string; cloudAccountContextId?: string;
};
export type CreateBillingLineItemInput = {
  cloudProvider?: CloudProvider; cloudWorkspaceId?: string; cloudAccountUid?: string | null;
  syncBatchId: string; sourceFingerprint: string; billCycle: string; billingDate: string | Date;
  productCode: string; productDetail?: string | null; billItem: string; cloudResourceId: string;
  cloudResourceType: BillingLedgerResourceType; pretaxAmount: number; pretaxAmountExact?: string;
  currency: string; billingScope: BillingScope; ownerUserId?: string | null; matchedLedgerId?: string | null;
  rawPayload?: JsonRecord; financialGroupKey?: string | null;
};
export type ListBillingLineItemsFilter = Partial<{
  cloudProvider: CloudProvider; cloudAccountUid: string | null; startAt: string | Date; endAt: string | Date;
  ownerUserId: string | null; billingScope: BillingScope; matchedLedgerId: string | null; matchedLedgerIds: string[];
}>;
export type CreateBillingAnomalyInput = {
  cloudProvider?: CloudProvider; cloudWorkspaceId?: string; cloudAccountUid?: string | null;
  syncBatchId: string; sourceFingerprint: string; billCycle: string; billingDate: string | Date;
  cloudResourceId: string; cloudResourceType: BillingLedgerResourceType; pretaxAmount: number;
  pretaxAmountExact?: string; currency: string; reason: string; rawPayload?: JsonRecord;
  financialGroupKey?: string | null;
};
export type ListBillingAnomaliesFilter = Partial<{
  cloudProvider: CloudProvider; cloudAccountUid: string | null; startAt: string | Date; endAt: string | Date;
}>;
export type UpsertImageSnapshotInput = {
  minimumSystemDiskSize?: number | null; cloudWorkspaceId?: string; imageId: string; sourceImageName: string;
  osType?: string | null; platform?: string | null; architecture?: string | null;
  status?: string | null; isAvailable?: boolean; lastSyncedAt: Date;
};
export type UpsertImageSnapshotsInput = {
  cloudWorkspaceId?: string; provider: CloudProvider; accountUid: string | null;
  regionId: string; scope: CloudImageScope; snapshots: UpsertImageSnapshotInput[];
};
export type ReconcileImageSnapshotsInput = UpsertImageSnapshotsInput & { observedAt?: Date };
export type ListPlatformImageAssetsFilter = Partial<{
  id: string; creatorUserId: string; provider: CloudProvider; accountUid: string | null; accountScopeKey: string;
  regionId: string; enabled: boolean; imageId: string; sourceSnapshotId: string | null;
  onlyAvailableSourceSnapshots: boolean; ownerUserId: string | null; visibility: ResourceVisibility;
}>;
export type CollectPlatformImageAssetInput = {
  creatorUserId?: string | null; cloudWorkspaceId?: string; preserveExisting?: boolean; snapshotId: string;
  displayName: string; defaultHostName?: string | null; defaultPassword?: string | null;
  description?: string | null; ownerUserId?: string | null; visibility?: ResourceVisibility;
};
export type CreateOperationConfirmationInput = Omit<OperationConfirmationRecord, 'id' | 'consumedAt' | 'createdAt'>;
export type CreateIdempotentOperationInput = Omit<IdempotentOperationRecord, 'id' | 'status' | 'result' | 'errorCode' | 'createdAt' | 'updatedAt'>;
export type UpdateIdempotentOperationInput = Partial<Pick<IdempotentOperationRecord, 'status' | 'result' | 'errorCode'>>;

export type CreateRangeTemplateInput = {
  creatorUserId?: string | null; cloudWorkspaceId?: string; name: string; createdBy?: string;
  ownerUserId?: string | null; description?: string; slug: string; version: string;
  cloudProvider?: CloudProvider; iacType?: IacType; modulePathOrRef: string;
  topologySpec: RangeTemplateTopologySpec; topologyGraph?: JsonRecord; scenarioTemplateSpec?: JsonRecord;
  compiledProvisionSpec?: JsonRecord; compiledSpec?: JsonRecord; variableSchema?: JsonRecord;
  outputSchema?: JsonRecord; defaultNetworkPolicy?: JsonRecord; visibility?: ResourceVisibility;
};
export type SaveRangeTemplateTopologyInput = {
  cloudWorkspaceId?: string; expectedRevision: number; topologySpec: RangeTemplateTopologySpec;
  topologyGraph: JsonRecord; scenarioTemplateSpec: JsonRecord; compiledProvisionSpec: JsonRecord; compiledSpec: JsonRecord;
};
export type UpdateRangeTemplateMetadataInput = { cloudWorkspaceId?: string; expectedRevision: number; name?: string; description?: string | null };

export class TemplateRevisionConflictError extends Error {
  constructor() { super('TEMPLATE_REVISION_CONFLICT'); this.name = 'TemplateRevisionConflictError'; }
}
export class RangeInstanceDraftRevisionConflictError extends Error {
  constructor() { super('RANGE_INSTANCE_DRAFT_REVISION_CONFLICT'); this.name = 'RangeInstanceDraftRevisionConflictError'; }
}

export type CreateRangeInstanceInput = {
  id?: string; teachingAttemptId?: string; teachingPaperItemId?: string; creatorUserId?: string | null;
  cloudWorkspaceId?: string; cloudProvider?: CloudProvider; name: string; createdBy?: string;
  ownerUserId?: string | null; templateId?: string | null; sourceTemplateVersionId?: string | null;
  templateNameSnapshot?: string | null; templateSlugSnapshot?: string | null;
  templateVersionSnapshot?: string | null; templateModulePathSnapshot?: string | null;
  runtimeTopologyGraph?: JsonRecord | null; runtimeScenarioTemplateSpec?: JsonRecord | null;
  runtimeCompiledProvisionSpec?: JsonRecord | null; runtimeCredentials?: RangeRuntimeCredentials | null;
  draftTopologyGraph?: JsonRecord | null; draftTopologySpec?: JsonRecord | null;
  draftScenarioTemplateSpec?: JsonRecord | null; draftCompiledProvisionSpec?: JsonRecord | null;
  draftRevision?: number; draftUpdatedBy?: string | null; draftUpdatedAt?: Date | null;
  status?: RangeInstanceStatus; instanceMode?: RangeInstanceMode; singleInstanceBatchId?: string | null;
  singleInstanceConfig?: SingleInstanceConfig | null; allocatedCidr?: string;
  accessEntry?: RangeAccessEntry | null; resourceSummary?: RangeResourceSummary | null;
  errorSummary?: string | null; expiresAt?: string; lastJobId?: string | null;
};
export type UpdateRangeInstanceInput = Partial<Omit<CreateRangeInstanceInput, 'id' | 'teachingAttemptId' | 'teachingPaperItemId' | 'creatorUserId' | 'cloudWorkspaceId' | 'cloudProvider' | 'templateId' | 'templateNameSnapshot' | 'templateSlugSnapshot' | 'templateVersionSnapshot' | 'templateModulePathSnapshot' | 'allocatedCidr' | 'expiresAt' | 'createdBy'> & {
  createdBy: string | null; allocatedCidr: string | null; expiresAt: Date | null;
  powerControl: import('./instance-power-types').InstancePowerControl | null;
}>;
export type SaveRangeInstanceDraftInput = Pick<UpdateRangeInstanceInput, 'draftUpdatedBy' | 'draftUpdatedAt'> & {
  verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>;
  draftTopologyGraph: JsonRecord; draftTopologySpec: JsonRecord;
  draftScenarioTemplateSpec: JsonRecord; draftCompiledProvisionSpec: JsonRecord;
};
export type CreateProvisionJobInput = {
  cloudWorkspaceId?: string; rangeInstanceId: string; jobType: ProvisionJobType; triggeredBy: string;
  topologySnapshot?: ProvisionJobTopologySnapshot | null; status?: ProvisionJobStatus; retryCount?: number; availableAt?: Date;
};
export type UpdateProvisionJobInput = Partial<{
  availableAt: Date; topologySnapshot: ProvisionJobTopologySnapshot; status: ProvisionJobStatus;
  startedAt: Date | null; finishedAt: Date | null; retryCount: number; errorSummary: string | null;
}>;
export type ApplyRangeInstanceDraftInput = {
  verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>; cloudWorkspaceId?: string;
  rangeInstanceId: string; expectedDraftRevision: number; triggeredBy: string;
  previewToken: string; expectedSourceDigest: string; topologySnapshot: ProvisionJobTopologySnapshot;
};
export type QueueRangeInstanceJobInput = CreateProvisionJobInput & {
  verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>;
  expectedStatus: RangeInstanceStatus; expectedOwnerUserId: string | null;
  nextStatus: 'pending_create' | 'pending_destroy' | 'running';
  expectedUpdatedAt?: Date; allocatedCidr?: string | null; intakeOperation?: CreateIdempotentOperationInput;
};
export type SyncRangeInstanceDraftToTemplateInput = {
  verifyTeachingAuthor?: (tx: Prisma.TransactionClient) => Promise<void>; cloudWorkspaceId?: string;
  rangeInstanceId: string; expectedDraftRevision: number; expectedTemplateRevision: number;
  topology: SaveRangeTemplateTopologyInput;
};
export type CompleteRangeInstanceDraftApplyInput = Pick<UpdateRangeInstanceInput, 'accessEntry' | 'resourceSummary' | 'errorSummary' | 'runtimeCredentials'> & {
  runtimeTopologyGraph: JsonRecord; runtimeScenarioTemplateSpec: JsonRecord; runtimeCompiledProvisionSpec: JsonRecord;
  expectedDraftRevision: number; provisionJobId?: string; claimStartedAt?: Date;
};
export type CreateRangeTemplateFromInstanceInput = {
  teaching?: { learnerId: string; verifyAuthor: (tx: Prisma.TransactionClient) => Promise<void> };
  rangeInstanceId: string; expectedDraftRevision: number; actorUserId: string; isAdmin: boolean;
  idempotencyKey: string; argumentsHash: string; operationId: string; template: CreateRangeTemplateInput;
};
export type SaveRangeInstanceAsTemplateResult = {
  id: string; templateId: string; name: string; visibility: 'private'; rangeInstanceId: string; sourceDraftRevision: number;
};
export type ProvisionJobSchedulingRecord = Pick<ProvisionJobRecord, 'cloudWorkspaceId' | 'id' | 'rangeInstanceId' | 'jobType' | 'status' | 'createdAt'>;
export type RangeInstanceSchedulingRecord = Pick<RangeInstanceRecord, 'cloudWorkspaceId' | 'id' | 'instanceMode' | 'singleInstanceBatchId' | 'status' | 'lastJobId' | 'ownerUserId' | 'expiresAt'> & {
  cloudProvider?: RangeInstanceRecord['cloudProvider'];
};
export type ListPendingProvisionJobsInput = {
  cloudWorkspaceId?: string; instanceMode?: RangeInstanceMode; limit?: number; now?: Date; after?: { createdAt: Date; id: string };
};
export type SingleInstanceBatchProvisionLease = { signal: AbortSignal; assertHeld(): Promise<void> };
export type CloudImageRemovalSource = Pick<CloudImageSnapshotRecord, 'provider' | 'accountUid' | 'regionId' | 'imageId' | 'cloudWorkspaceId'>;
export type CloudImageRemovalReservation = {
  cloudWorkspaceId: string; reservedAt: Date;
  snapshots: Pick<CloudImageSnapshotRecord, 'id' | 'status' | 'isAvailable'>[];
};

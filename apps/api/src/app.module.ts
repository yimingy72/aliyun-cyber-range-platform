import { PlatformBackupService } from './admin/platform-backup.service';
import { WorkspaceAttachmentStorage } from './teaching/workspace-attachment-storage';
import { TeachingEnvironmentRebuildService } from './teaching/teaching-environment-rebuild.service';
import { LearnerEnvironmentService } from './teaching/learner-environment.service';
import { LearnerRangeNodePowerService } from './teaching/learner-range-node-power.service';
import { LearnerInstanceAccessController, LearnerInstancesController } from './teaching/learner-instances.controller';
import { TeachingBillingController } from './teaching/teaching-billing.controller';
import { TeachingInstancesController } from './teaching/teaching-instances.controller';
import { ClassHostAccessController } from './teaching/class-host-access.controller';
import { ClassHostAccessService } from './teaching/class-host-access.service';
import { TeachingMaintenanceAccess } from './teaching/teaching-maintenance-access';
import { TeachingInstancesService } from './teaching/teaching-instances.service';
import { TeachingImportCredentialRecoveryController } from './teaching/teaching-import-credential-recovery.controller';
import { TeachingImportCredentialRecoveryService } from './teaching/teaching-import-credential-recovery.service';
import { TeachingLegacyImportReconciliationController } from './identity/legacy-import-reconciliation.controller';
import { TeachingLegacyImportReconciliationService } from './identity/legacy-import-reconciliation.service';
import { TeachingDurableImportsController } from './teaching/teaching-durable-imports.controller';
import { TeachingDurableImportsService } from './teaching/teaching-durable-imports.service';
import { TeachingImportsWorkerService } from './teaching/teaching-imports-worker.service';
import { WorkbenchHomeController } from './workbench/workbench-home.controller';
import { WorkbenchHomeService } from './workbench/workbench-home.service';
import { RangeDnsVerificationService } from './admin/range-dns-verification.service';
import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { ADMIN_REPOSITORY } from './admin/admin.repository';
import { AdminAuthGuard } from './admin/admin-auth.guard';
import { AcrCatalogController } from './admin/acr-catalog.controller';
import { AcrCatalogService } from './admin/acr-catalog.service';
import { ImageCatalogController } from './admin/image-catalog.controller';
import { PlatformContainerImagesController } from './admin/platform-container-images.controller';
import { PlatformContainerImagesService } from './admin/platform-container-images.service';
import { ImageCatalogService } from './admin/image-catalog.service';
import { TencentCloudCatalogController } from './admin/tencent-cloud-catalog.controller';
import { TencentCloudCatalogService } from './admin/tencent-cloud-catalog.service';
import { OpenStackCatalogController } from './admin/openstack-catalog.controller';
import { OpenStackContainerImagesController } from './admin/openstack-container-images.controller';
import { OpenStackContainerImagesService } from './admin/openstack-container-images.service';
import { OpenStackPricingService } from './admin/openstack-pricing.service';
import { PlatformPortMappingController } from './admin/platform-port-mapping.controller';
import { PlatformPortMappingService } from './admin/platform-port-mapping.service';
import {
  CONTAINER_EXEC_CLIENT_RESOLVER,
  CONTAINER_EXEC_JTI_STORE,
  CONTAINER_EXEC_TERMINAL_CONFIG,
  CONTAINER_HOST_POOL_CONFIG,
  ContainerExecTerminalService,
  ContainerExecWsGateway,
  ContainerHostBootstrapController,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  ContainerProxyAuthService,
  ContainerRuntimeController,
  DOCKER_MTLS_CLIENT_FACTORY,
  DockerMtlsClient,
  HOST_BOOTSTRAP_ASYNC_TOKEN_STORE,
  HOST_BOOTSTRAP_TOKEN_CONFIG,
  HostBootstrapTokenService,
  OPENSTACK_CONTAINER_HOST_DRIVER,
  PrismaContainerRuntimeTokenStore,
  RealOpenStackContainerHostDriver,
  VncProxyAuthService,
  deriveContainerRuntimeSubkey,
  readPemFromEnvOrFile,
  resolveConfiguredRegistryPullHost,
  resolveDockerApiTimeoutMs,
  resolveDockerImageTimeoutMs,
  resolveRegistryPullHost,
} from './container-runtime';
import { CloudAccountContextsController } from './admin/cloud-account-contexts.controller';
import { CloudAccountContextsService } from './admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from './admin/cloud-workspaces.service';
import { CloudWorkspacesController, PlatformSessionController } from './admin/cloud-workspaces.controller';
import { AuthorizationController } from './authorization/authorization.controller';
import { PlatformAccessService } from './authorization/platform-access.service';
import { TeachingLearnerAccountsController } from './teaching/teaching-learner-accounts.controller';
import { TeachingLearnerLifecycleService } from './teaching/teaching-learner-lifecycle.service';
import { TeachingLearnerPasswordResetsController } from './teaching/teaching-learner-password-resets.controller';
import { TeachingLearnerPasswordResetsService } from './teaching/teaching-learner-password-resets.service';
import { TeachingLearnerAccountsService } from './teaching/teaching-learner-accounts.service';
import { TeachingImportPreviewController } from './teaching/teaching-import-preview.controller';
import { TeachingImportPreviewService } from './teaching/teaching-import-preview.service';
import { TeachingTheoryContentController } from './teaching/teaching-theory-content.controller';
import { TeachingTheoryContentService } from './teaching/teaching-theory-content.service';
import { TeachingTheoryAssessmentController, LearningTheoryAssessmentController } from './assessment/theory-assessment.controller';
import { TheoryAssessmentService } from './assessment/theory-assessment.service';
import { TheoryAssessmentWorkerService } from './assessment/theory-assessment-worker.service';
import { TeachingController } from './teaching/teaching.controller';
import { ClassIdentityWorkerService } from './teaching/class-identity-worker.service';
import { TeachingClassService } from './teaching/teaching-class.service';
import { LearnerAuthController } from './identity/learner-auth.controller';
import { LearnerAuthService } from './identity/learner-auth.service';
import { IdentityImportController } from './identity/identity-import.controller';
import { IdentityImportService } from './identity/identity-import.service';
import { KeycloakAccountProvisioner } from './identity/keycloak-account-provisioner';
import { CloudWorkspaceInterceptor } from './auth/cloud-workspace.interceptor';
import { McpResponseInterceptor } from './auth/mcp-response.interceptor';
import { ImageImportsController } from './admin/image-imports.controller';
import { ImageImportsService } from './admin/image-imports.service';
import { TencentCosManagedBucketService, TENCENT_COS_BUCKETS } from './admin/tencent-cos-managed-bucket.service';
import { ImageImportsWorkerService } from './admin/image-imports-worker.service';
import { ImageExportsController } from './admin/image-exports.controller';
import { ImageExportsService } from './admin/image-exports.service';
import { ImageExportsWorkerService } from './admin/image-exports-worker.service';
import { PackedImagesService } from './admin/packed-images.service';
import { PackedImagesController } from './admin/packed-images.controller';
import { InstancePowerController } from './admin/instance-power.controller';
import { InstancePowerService } from './admin/instance-power.service';
import { InstancePowerCloudClient } from './admin/instance-power-cloud';
import { InstanceExpiryController } from './admin/instance-expiry.controller';
import { InstanceExpiryService } from './admin/instance-expiry.service';
import { BillingLifecycleController } from './admin/billing-lifecycle.controller';
import { BillingLifecycleService } from './admin/billing-lifecycle.service';
import { BillingReconciliationRepository } from './admin/billing-reconciliation.repository';
import { BillingReconciliationService } from './admin/billing-reconciliation.service';
import { PackedImagesWorkerService } from './admin/packed-images-worker.service';
import { BillingBssClient } from './admin/billing-bss-client';
import { BillingDiagnosticsService } from './admin/billing-diagnostics.service';
import { BillingController } from './admin/billing.controller';
import { BillingService } from './admin/billing.service';
import { TencentBillingClient } from './admin/tencent-billing-client';
import { BillingSyncService } from './admin/billing-sync.service';
import { BillingOssBindingController } from './admin/billing-oss-binding.controller';
import { BillingOssBindingService } from './admin/billing-oss-binding.service';
import { AliyunOssManagedBucketService } from './admin/aliyun-oss-managed-bucket.service';
import { ResourceAlertsController } from './admin/resource-alerts.controller';
import { ResourceAlertsService } from './admin/resource-alerts.service';
import { ResourcePatrolRepository } from './admin/resource-patrol.repository';
import { ResourcePatrolCloudClient } from './admin/resource-patrol-cloud-client';
import { AliyunVpcReadPacingService } from './admin/aliyun-vpc-read-pacing.service';
import { OPENSTACK_CONTAINER_CLEANUP_HOOK, ResourceAlertReclaimer } from './admin/resource-alert-reclaimer';
import { PlatformImagesController } from './admin/platform-images.controller';
import { PlatformImageTagsController } from './admin/platform-image-tags.controller';
import { AdminUsersController } from './admin/admin-users.controller';
import { AdminUsersService } from './admin/admin-users.service';
import { KeycloakAdminService } from './admin/keycloak-admin.service';
import { OidcJwtVerifier } from './admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from './admin/oidc-principal-resolver';
import { KeycloakIdentityService, usesKeycloakRoles } from './auth/keycloak-identity.service';
import { PlatformAccountsController, TeachingTeachersController } from './identity/platform-accounts.controller';
import { PlatformAccountsService } from './identity/platform-accounts.service';
import { WorkspaceRangeOperationsService } from './admin/workspace-range-operations.service';
import { RangeInstancesService } from './admin/range-instances.service';
import { RangeNetworkDiagnosticsService } from './admin/range-network-diagnostics.service';
import { RangeInstanceNodeActionsService } from './admin/range-instance-node-actions.service';
import { RangeNodeResetService } from './admin/range-node-reset.service';
import { RangeNodeResetCloudClient } from './admin/range-node-reset-cloud.client';
import { RangesController } from './admin/ranges.controller';
import { RangeTemplatesService } from './admin/range-templates.service';
import { ScenariosController } from './admin/scenarios.controller';
import { SystemConfigController } from './admin/system-config.controller';
import { SystemConfigService } from './admin/system-config.service';
import { McpManagementController } from './admin/mcp-management.controller';
import { McpManagementService } from './admin/mcp-management.service';
import { ProvisionJobsController } from './admin/provision-jobs.controller';
import { ProvisionJobsService } from './admin/provision-jobs.service';
import { SingleInstanceNetworkService } from './admin/single-instance-network.service';
import { SingleInstanceOpenTofuExecutionService } from './admin/single-instance-opentofu-execution.service';
import { SingleInstanceBatchExecutionService } from './admin/single-instance-batch-execution.service';
import { SingleInstancesController } from './admin/single-instances.controller';
import { SingleInstancesService } from './admin/single-instances.service';
import { AppController } from './app.controller';
import { PrismaAdminRepository } from './database/prisma-admin.repository';
import { PrismaService } from './database/prisma.service';
import { OidcAdminBootstrapService } from './oidc-admin-bootstrap.service';
import { OperationControlService } from './operations/operation-control.service';
import { CidrPoolService } from './provisioning/cidr-pool.service';
import { DryRunRangeProvisioner } from './provisioning/dry-run-range-provisioner';
import { createRangeProvisionerFromEnv } from './provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from './provisioning/provisioning-worker.service';
import { TeachingEnvironmentClosureService } from './provisioning/teaching-environment-closure.service';
import {
  AliyunEcsResourceClient,
  PlatformResourceReconciliationService,
} from './provisioning/platform-resource-reconciliation.service';
import { RANGE_PROVISIONER } from './provisioning/provisioning.types';
import { SingleInstanceNetworkBootstrapService } from './provisioning/single-instance-network-bootstrap';

function resolveProjectRootDir() {
  let currentDir = process.cwd();

  while (true) {
    if (existsSync(path.join(currentDir, 'pnpm-workspace.yaml'))) {
      return currentDir;
    }

    const parentDir = path.dirname(currentDir);

    if (parentDir === currentDir) {
      return process.cwd();
    }

    currentDir = parentDir;
  }
}

@Module({
  controllers: [
    AppController,
    WorkbenchHomeController,
    ...(usesKeycloakRoles() ? [] : [AdminUsersController]),
    ScenariosController,
    RangesController,
    ProvisionJobsController,
    SystemConfigController,
    McpManagementController,
    CloudAccountContextsController,
    CloudWorkspacesController,
    PlatformSessionController,
    ImageCatalogController,
    AcrCatalogController,
    PlatformContainerImagesController,
    TencentCloudCatalogController,
    OpenStackCatalogController,
    OpenStackContainerImagesController,
    PlatformPortMappingController,
    ContainerHostBootstrapController,
    ContainerRuntimeController,
    ImageImportsController,
    ImageExportsController,
    PackedImagesController,
    InstancePowerController,
    InstanceExpiryController,
    BillingLifecycleController,
    BillingController,
    BillingOssBindingController,
    ResourceAlertsController,
    PlatformImagesController,
    PlatformImageTagsController,
    SingleInstancesController,
    TeachingController,
    ClassHostAccessController,
    TeachingInstancesController,
    TeachingBillingController,
    LearnerInstancesController,
    LearnerInstanceAccessController,
    TeachingTheoryContentController,
    TeachingTheoryAssessmentController,
    LearningTheoryAssessmentController,
    TeachingImportPreviewController,
    TeachingDurableImportsController,
    TeachingImportCredentialRecoveryController,
    TeachingLegacyImportReconciliationController,
    TeachingLearnerAccountsController,
    TeachingLearnerPasswordResetsController,
    IdentityImportController,
    LearnerAuthController,
    AuthorizationController,
    PlatformAccountsController,
    TeachingTeachersController,
  ],
  providers: [
    WorkspaceAttachmentStorage,
    PlatformBackupService,
    AdminAuthGuard,
    WorkbenchHomeService,
    BillingBssClient,
    BillingDiagnosticsService,
    ImageCatalogService,
    AcrCatalogService,
    PlatformContainerImagesService,
    TencentCloudCatalogService,
    CloudAccountContextsService,
    CloudWorkspacesService,
    { provide: APP_INTERCEPTOR, useClass: CloudWorkspaceInterceptor },
    { provide: APP_INTERCEPTOR, useClass: McpResponseInterceptor },
    ImageImportsService,
    TencentCosManagedBucketService,
    { provide: TENCENT_COS_BUCKETS, useExisting: TencentCosManagedBucketService },
    ImageImportsWorkerService,
    ImageExportsService,
    ImageExportsWorkerService,
    PackedImagesService,
    InstancePowerService,
    InstanceExpiryService,
    BillingLifecycleService,
    BillingReconciliationRepository,
    BillingReconciliationService,
    InstancePowerCloudClient,
    PackedImagesWorkerService,
    BillingService,
    BillingSyncService,
    OpenStackPricingService,
    OpenStackContainerImagesService,
    PlatformPortMappingService,
    {
      provide: CONTAINER_HOST_POOL_CONFIG,
      useFactory: () => {
        const mgmtNetworkId = process.env.OPENSTACK_CONTAINER_MGMT_NETWORK_ID?.trim() || '';
        const mgmtSubnetId = process.env.OPENSTACK_CONTAINER_MGMT_SUBNET_ID?.trim() || '';
        const mgmtSecurityGroupId = process.env.OPENSTACK_CONTAINER_MGMT_SG_ID?.trim() || '';
        const dockerTlsCaCertPem = readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH');
        const privateRegistryCaCertPem = readPemFromEnvOrFile('OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PEM', 'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PATH');
        const controlPlaneCidrs = (process.env.OPENSTACK_CONTAINER_CONTROL_PLANE_CIDRS ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const platformSourceCidrs = (process.env.OPENSTACK_CONTAINER_PLATFORM_SOURCE_CIDRS ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const externalPlatformMode =
          process.env.OPENSTACK_CONTAINER_EXTERNAL_PLATFORM_MODE === 'true' ||
          process.env.OPENSTACK_CONTAINER_EXTERNAL_PLATFORM_MODE === '1';
        const dockerMtu = Number.parseInt(process.env.OPENSTACK_CONTAINER_DOCKER_MTU ?? '1450', 10) || 1450;
        const infrastructure =
          mgmtNetworkId && mgmtSubnetId && mgmtSecurityGroupId
            ? {
                poolId: process.env.OPENSTACK_CONTAINER_POOL_ID?.trim() || 'default-pool',
                resourceNamePrefix: process.env.OPENSTACK_CONTAINER_RESOURCE_PREFIX?.trim() || 'cr-chost',
                managementNetworkId: mgmtNetworkId,
                managementSubnetId: mgmtSubnetId,
                managementSubnetCidr: process.env.OPENSTACK_CONTAINER_MGMT_SUBNET_CIDR?.trim() || '10.90.0.0/24',
                managementSecurityGroupId: mgmtSecurityGroupId,
                dockerTlsPort: Number.parseInt(process.env.OPENSTACK_DOCKER_TLS_PORT ?? '2376', 10) || 2376,
                dockerMtu,
                controlPlaneCidrs,
                bootstrapEndpointUrl: process.env.OPENSTACK_CONTAINER_BOOTSTRAP_URL?.trim() || '',
                dockerTlsCaCertPem,
                goldenImageId: process.env.OPENSTACK_CONTAINER_GOLDEN_IMAGE_ID?.trim() || undefined,
                flavorId: process.env.OPENSTACK_CONTAINER_FLAVOR_ID?.trim() || undefined,
                flavorName: process.env.OPENSTACK_CONTAINER_FLAVOR_NAME?.trim() || 'cr.2c4g',
                availabilityZone: process.env.OPENSTACK_CONTAINER_AVAILABILITY_ZONE?.trim() || undefined,
                externalPlatformMode,
                externalNetworkId: process.env.OPENSTACK_CONTAINER_EXTERNAL_NETWORK_ID?.trim() || undefined,
                ...(platformSourceCidrs.length ? { platformSourceCidrs } : {}),
                privateRegistryEndpoint:
                  resolveConfiguredRegistryPullHost() ||
                  process.env.OPENSTACK_CONTAINER_REGISTRY_ENDPOINT?.trim() ||
                  process.env.OPENSTACK_REGISTRY_URL?.trim() ||
                  undefined,
                ...(privateRegistryCaCertPem ? { privateRegistryCaCertPem } : {}),
              }
            : undefined;
        const resolvedPullHost = resolveConfiguredRegistryPullHost() ?? undefined;
        return {
          poolId: process.env.OPENSTACK_CONTAINER_POOL_ID?.trim() || 'default-pool',
          minWarmHosts: Math.max(0, Number.parseInt(process.env.OPENSTACK_CONTAINER_MIN_WARM_HOSTS ?? '0', 10) || 0),
          maxPoolHosts: Math.max(1, Number.parseInt(process.env.OPENSTACK_CONTAINER_MAX_POOL_HOSTS ?? '20', 10) || 20),
          idleTtlMs: Math.max(60_000, Number.parseInt(process.env.OPENSTACK_CONTAINER_HOST_IDLE_TTL_MS ?? '1800000', 10) || 1_800_000),
          maxSingleContainersPerHost: Math.max(1, Number.parseInt(process.env.OPENSTACK_CONTAINER_MAX_SINGLE_PER_HOST ?? '16', 10) || 16),
          dockerMtu,
          privateRegistryUrl:
            resolvedPullHost ||
            process.env.OPENSTACK_CONTAINER_REGISTRY_ENDPOINT?.trim() ||
            process.env.OPENSTACK_REGISTRY_URL?.trim() ||
            'http://registry:5000',
          ...(resolvedPullHost ? { privateRegistryPullHost: resolvedPullHost } : {}),
          ...(infrastructure ? { infrastructure } : {}),
        };
      },
    },
    RealOpenStackContainerHostDriver,
    { provide: OPENSTACK_CONTAINER_HOST_DRIVER, useExisting: RealOpenStackContainerHostDriver },
    {
      provide: DOCKER_MTLS_CLIENT_FACTORY,
      useFactory: () => (host: { dockerEndpoint: string; registryPullHost?: string }) =>
        new DockerMtlsClient({
          endpoint: host.dockerEndpoint,
          caCertPem: readPemFromEnvOrFile('OPENSTACK_DOCKER_CA_CERT_PEM', 'OPENSTACK_DOCKER_CA_CERT_PATH'),
          clientCertPem: readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_CERT_PEM', 'OPENSTACK_DOCKER_CLIENT_CERT_PATH'),
          clientKeyPem: readPemFromEnvOrFile('OPENSTACK_DOCKER_CLIENT_KEY_PEM', 'OPENSTACK_DOCKER_CLIENT_KEY_PATH'),
          timeoutMs: resolveDockerApiTimeoutMs(),
          imageOperationTimeoutMs: resolveDockerImageTimeoutMs(),
          privateRegistryPullHost: host.registryPullHost || resolveRegistryPullHost(),
        }),
    },
    ContainerHostPoolService,
    ContainerHostPoolPersistenceService,
    { provide: OPENSTACK_CONTAINER_CLEANUP_HOOK, useExisting: ContainerHostPoolPersistenceService },
    PrismaContainerRuntimeTokenStore,
    { provide: HOST_BOOTSTRAP_ASYNC_TOKEN_STORE, useExisting: PrismaContainerRuntimeTokenStore },
    { provide: CONTAINER_EXEC_JTI_STORE, useExisting: PrismaContainerRuntimeTokenStore },
    ContainerProxyAuthService,
    VncProxyAuthService,
    {
      provide: HOST_BOOTSTRAP_TOKEN_CONFIG,
      useFactory: () => ({
        tokenSecret: deriveContainerRuntimeSubkey('host_bootstrap', {
          explicitEnvVar: 'OPENSTACK_CONTAINER_BOOTSTRAP_SECRET',
        }),
      }),
    },
    HostBootstrapTokenService,
    {
      provide: CONTAINER_EXEC_TERMINAL_CONFIG,
      useFactory: () => ({
        tokenSecret: deriveContainerRuntimeSubkey('container_exec', {
          explicitEnvVar: 'OPENSTACK_CONTAINER_EXEC_SECRET',
        }),
      }),
    },
    {
      provide: CONTAINER_EXEC_CLIENT_RESOLVER,
      useFactory: (pool: ContainerHostPoolService, persistence: ContainerHostPoolPersistenceService) => ({
        resolveDockerClient: async (hostKey: string, cloudWorkspaceId?: string) => {
          if (!pool.getHost(hostKey, cloudWorkspaceId)) {
            await persistence.hydrateHostIntoPool(hostKey, cloudWorkspaceId);
          }
          return pool.getDockerClientForHost(hostKey, cloudWorkspaceId);
        },
      }),
      inject: [ContainerHostPoolService, ContainerHostPoolPersistenceService],
    },
    ContainerExecTerminalService,
    ContainerExecWsGateway,
    BillingOssBindingService,
    AliyunOssManagedBucketService,
    ResourceAlertsService,
    ResourcePatrolRepository,
    ResourcePatrolCloudClient,
    AliyunVpcReadPacingService,
    ResourceAlertReclaimer,
    TencentBillingClient,
    ...(usesKeycloakRoles() ? [] : [AdminUsersService, KeycloakAdminService, OidcAdminBootstrapService]),
    OidcJwtVerifier,
    OidcPrincipalResolver,
    KeycloakIdentityService,
    KeycloakAccountProvisioner,
    PlatformAccountsService,
    PlatformAccessService,
    TeachingClassService,
    TeachingInstancesService,
    ClassHostAccessService,
    TeachingMaintenanceAccess,
    TeachingEnvironmentRebuildService,
    TeachingTheoryContentService,
    TheoryAssessmentService,
    TheoryAssessmentWorkerService,
    TeachingImportPreviewService,
    TeachingDurableImportsService,
    TeachingImportCredentialRecoveryService,
    TeachingLegacyImportReconciliationService,
    TeachingImportsWorkerService,
    TeachingLearnerAccountsService,
    TeachingLearnerLifecycleService,
    TeachingLearnerPasswordResetsService,
    ClassIdentityWorkerService,
    IdentityImportService,
    LearnerAuthService,
    RangeTemplatesService,
    RangeInstancesService,
    WorkspaceRangeOperationsService,
    RangeNetworkDiagnosticsService,
    RangeInstanceNodeActionsService,
    RangeNodeResetService,
    RangeNodeResetCloudClient,
    RangeDnsVerificationService,
    SingleInstanceBatchExecutionService,
    {
      provide: SingleInstanceOpenTofuExecutionService,
      useFactory: (
        repository: PrismaAdminRepository,
        config: SystemConfigService,
        native: SingleInstanceBatchExecutionService,
        portMappings: PlatformPortMappingService,
      ) =>
        new SingleInstanceOpenTofuExecutionService(repository, config, native, {
          projectRootDir: resolveProjectRootDir(),
          portMappings,
        }),
      inject: [ADMIN_REPOSITORY, SystemConfigService, SingleInstanceBatchExecutionService, PlatformPortMappingService],
    },
    SingleInstancesService,
    LearnerEnvironmentService,
    LearnerRangeNodePowerService,
    SingleInstanceNetworkService,
    ProvisionJobsService,
    SystemConfigService,
    McpManagementService,
    CidrPoolService,
    SingleInstanceNetworkBootstrapService,
    AliyunEcsResourceClient,
    PlatformResourceReconciliationService,
    ProvisioningWorkerService,
    TeachingEnvironmentClosureService,
    OperationControlService,
    PrismaService,
    PrismaAdminRepository,
    DryRunRangeProvisioner,
    {
      provide: ADMIN_REPOSITORY,
      useExisting: PrismaAdminRepository,
    },
    {
      provide: RANGE_PROVISIONER,
      useFactory: (
        containerPool: ContainerHostPoolService,
        containerPersistence: ContainerHostPoolPersistenceService,
      ) =>
        createRangeProvisionerFromEnv({
          projectRootDir: resolveProjectRootDir(),
          containerPool,
          containerPersistence,
        }),
      inject: [ContainerHostPoolService, ContainerHostPoolPersistenceService],
    },
  ],
})
export class AppModule {}

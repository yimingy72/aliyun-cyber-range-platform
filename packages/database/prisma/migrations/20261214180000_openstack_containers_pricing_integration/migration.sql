-- OpenStack Stage 4B: Container host pool & leases, versioned internal pricing, container image catalog, and container billing resource types.
ALTER TYPE "BillingLedgerResourceType" ADD VALUE IF NOT EXISTS 'container_host';
ALTER TYPE "BillingLedgerResourceType" ADD VALUE IF NOT EXISTS 'container_instance';
ALTER TYPE "BillingLedgerResourceType" ADD VALUE IF NOT EXISTS 'container_reserved_port';

CREATE TABLE IF NOT EXISTS "ContainerHostPoolNode" (
    "id" TEXT NOT NULL,
    "cloudWorkspaceId" TEXT NOT NULL,
    "hostKey" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "novaServerId" TEXT NOT NULL,
    "managementPortId" TEXT,
    "managementIp" TEXT NOT NULL,
    "managementFloatingIp" TEXT,
    "dockerEndpoint" TEXT,
    "availabilityZone" TEXT,
    "role" TEXT NOT NULL DEFAULT 'warm',
    "usernsRemapEnabled" BOOLEAN NOT NULL DEFAULT true,
    "state" TEXT NOT NULL DEFAULT 'warm',
    "attachedPortIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attachedZonesJson" JSONB NOT NULL DEFAULT '{}',
    "allocatedPortsJson" JSONB NOT NULL DEFAULT '{}',
    "leasedRangeInstanceId" TEXT,
    "leasedSingleInstanceId" TEXT,
    "healthy" BOOLEAN NOT NULL DEFAULT true,
    "lastHeartbeatAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContainerHostPoolNode_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ContainerHostLease" (
    "id" TEXT NOT NULL,
    "cloudWorkspaceId" TEXT NOT NULL,
    "hostPoolNodeId" TEXT,
    "hostKey" TEXT NOT NULL,
    "leaseKind" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "ownerUserId" TEXT,
    "deploymentDetails" JSONB NOT NULL DEFAULT '{}',
    "reservedPortIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "externalAccess" JSONB NOT NULL DEFAULT '{}',
    "billingStartAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "billingEndAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContainerHostLease_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "OpenStackPricingVersion" (
    "id" TEXT NOT NULL,
    "cloudWorkspaceId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "effectiveAt" TIMESTAMP(3) NOT NULL,
    "createdByUserId" TEXT,
    "note" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "flavorPricesJson" JSONB NOT NULL DEFAULT '{}',
    "defaultVcpuHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "defaultMemoryGbHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "cinderGbHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "floatingIpHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "swiftGbMonthlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "containerPricingMode" TEXT NOT NULL DEFAULT 'host_share',
    "containerCpuHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "containerMemoryGbHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "containerHostHourlyPrice" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "chargeComputeWhenStopped" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpenStackPricingVersion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "OpenStackContainerImage" (
    "id" TEXT NOT NULL,
    "cloudWorkspaceId" TEXT NOT NULL,
    "registryUrl" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "imageReference" TEXT NOT NULL,
    "digest" TEXT,
    "sizeBytes" TEXT,
    "displayName" TEXT NOT NULL,
    "description" TEXT,
    "sourceType" TEXT NOT NULL DEFAULT 'registry_sync',
    "ownerUserId" TEXT,
    "visibility" "ResourceVisibility" NOT NULL DEFAULT 'platform',
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpenStackContainerImage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ContainerHostPoolNode_cloudWorkspaceId_hostKey_key" ON "ContainerHostPoolNode"("cloudWorkspaceId", "hostKey");
CREATE INDEX IF NOT EXISTS "ContainerHostPoolNode_cloudWorkspaceId_poolId_state_idx" ON "ContainerHostPoolNode"("cloudWorkspaceId", "poolId", "state");
CREATE INDEX IF NOT EXISTS "ContainerHostPoolNode_cloudWorkspaceId_leasedRangeInstanceId_idx" ON "ContainerHostPoolNode"("cloudWorkspaceId", "leasedRangeInstanceId");
CREATE INDEX IF NOT EXISTS "ContainerHostPoolNode_cloudWorkspaceId_novaServerId_idx" ON "ContainerHostPoolNode"("cloudWorkspaceId", "novaServerId");
CREATE INDEX IF NOT EXISTS "ContainerHostPoolNode_cloudWorkspaceId_idx" ON "ContainerHostPoolNode"("cloudWorkspaceId");

CREATE INDEX IF NOT EXISTS "ContainerHostLease_cloudWorkspaceId_instanceId_status_idx" ON "ContainerHostLease"("cloudWorkspaceId", "instanceId", "status");
CREATE INDEX IF NOT EXISTS "ContainerHostLease_cloudWorkspaceId_hostKey_status_idx" ON "ContainerHostLease"("cloudWorkspaceId", "hostKey", "status");
CREATE INDEX IF NOT EXISTS "ContainerHostLease_cloudWorkspaceId_ownerUserId_status_idx" ON "ContainerHostLease"("cloudWorkspaceId", "ownerUserId", "status");
CREATE INDEX IF NOT EXISTS "ContainerHostLease_hostPoolNodeId_idx" ON "ContainerHostLease"("hostPoolNodeId");
CREATE INDEX IF NOT EXISTS "ContainerHostLease_cloudWorkspaceId_idx" ON "ContainerHostLease"("cloudWorkspaceId");

CREATE UNIQUE INDEX IF NOT EXISTS "OpenStackPricingVersion_cloudWorkspaceId_version_key" ON "OpenStackPricingVersion"("cloudWorkspaceId", "version");
CREATE INDEX IF NOT EXISTS "OpenStackPricingVersion_cloudWorkspaceId_effectiveAt_idx" ON "OpenStackPricingVersion"("cloudWorkspaceId", "effectiveAt");
CREATE INDEX IF NOT EXISTS "OpenStackPricingVersion_cloudWorkspaceId_idx" ON "OpenStackPricingVersion"("cloudWorkspaceId");

CREATE UNIQUE INDEX IF NOT EXISTS "OpenStackContainerImage_cloudWorkspaceId_repository_tag_key" ON "OpenStackContainerImage"("cloudWorkspaceId", "repository", "tag");
CREATE INDEX IF NOT EXISTS "OpenStackContainerImage_cloudWorkspaceId_createdAt_idx" ON "OpenStackContainerImage"("cloudWorkspaceId", "createdAt");
CREATE INDEX IF NOT EXISTS "OpenStackContainerImage_cloudWorkspaceId_visibility_idx" ON "OpenStackContainerImage"("cloudWorkspaceId", "visibility");
CREATE INDEX IF NOT EXISTS "OpenStackContainerImage_cloudWorkspaceId_idx" ON "OpenStackContainerImage"("cloudWorkspaceId");

ALTER TABLE "ContainerHostPoolNode" ADD CONSTRAINT "ContainerHostPoolNode_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ContainerHostLease" ADD CONSTRAINT "ContainerHostLease_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ContainerHostLease" ADD CONSTRAINT "ContainerHostLease_hostPoolNodeId_fkey" FOREIGN KEY ("hostPoolNodeId") REFERENCES "ContainerHostPoolNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OpenStackPricingVersion" ADD CONSTRAINT "OpenStackPricingVersion_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OpenStackContainerImage" ADD CONSTRAINT "OpenStackContainerImage_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Idempotent migration: add PlatformPortMapping table and active publicPort partial unique index

CREATE TABLE IF NOT EXISTS "PlatformPortMapping" (
    "id" TEXT NOT NULL,
    "cloudWorkspaceId" TEXT NOT NULL,
    "resourceType" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "nodeKey" TEXT,
    "label" TEXT NOT NULL,
    "protocol" TEXT NOT NULL DEFAULT 'tcp',
    "publicHost" TEXT NOT NULL,
    "publicPort" INTEGER NOT NULL,
    "targetIp" TEXT NOT NULL,
    "targetPort" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "PlatformPortMapping_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PlatformPortMapping_active_publicPort_key"
    ON "PlatformPortMapping" ("publicPort")
    WHERE "status" = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS "PlatformPortMapping_active_target_key"
    ON "PlatformPortMapping" (
        "cloudWorkspaceId",
        "resourceType",
        "resourceId",
        COALESCE("nodeKey", ''),
        "protocol",
        "targetIp",
        "targetPort"
    )
    WHERE "status" = 'active';

CREATE INDEX IF NOT EXISTS "PlatformPortMapping_ws_res_status_idx"
    ON "PlatformPortMapping" ("cloudWorkspaceId", "resourceType", "resourceId", "status");

CREATE INDEX IF NOT EXISTS "PlatformPortMapping_status_publicPort_idx"
    ON "PlatformPortMapping" ("status", "publicPort");

CREATE INDEX IF NOT EXISTS "PlatformPortMapping_cloudWorkspaceId_idx"
    ON "PlatformPortMapping" ("cloudWorkspaceId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PlatformPortMapping_cloudWorkspaceId_fkey'
    ) THEN
        ALTER TABLE "PlatformPortMapping"
            ADD CONSTRAINT "PlatformPortMapping_cloudWorkspaceId_fkey"
            FOREIGN KEY ("cloudWorkspaceId")
            REFERENCES "CloudWorkspace"("id")
            ON DELETE RESTRICT
            ON UPDATE CASCADE;
    END IF;
END
$$;

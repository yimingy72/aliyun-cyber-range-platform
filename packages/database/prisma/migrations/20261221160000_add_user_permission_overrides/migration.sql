-- Idempotent migration: add per-user fine-grained permission overrides (grant / deny)

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PermissionOverrideEffect') THEN
        CREATE TYPE "PermissionOverrideEffect" AS ENUM ('grant', 'deny');
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "UserPermissionOverride" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "effect" "PermissionOverrideEffect" NOT NULL,
    "scopeType" "AccessScopeType" NOT NULL DEFAULT 'platform',
    "scopeId" TEXT NOT NULL DEFAULT '',
    "grantedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserPermissionOverride_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "UserPermissionOverride_userId_permission_scopeType_scopeId_key"
    ON "UserPermissionOverride" ("userId", "permission", "scopeType", "scopeId");

CREATE INDEX IF NOT EXISTS "UserPermissionOverride_userId_idx"
    ON "UserPermissionOverride" ("userId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'UserPermissionOverride_userId_fkey'
    ) THEN
        ALTER TABLE "UserPermissionOverride"
            ADD CONSTRAINT "UserPermissionOverride_userId_fkey"
            FOREIGN KEY ("userId")
            REFERENCES "PlatformUser"("id")
            ON DELETE CASCADE
            ON UPDATE CASCADE;
    END IF;
END
$$;

-- Additive security token table for multi-replica atomic one-time consumption
-- of OpenStack container host TLS bootstrap tokens and container exec WebSocket JTIs.
CREATE TABLE "ContainerRuntimeToken" (
    "jtiHash" TEXT NOT NULL,
    "tokenKind" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL DEFAULT '{}',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContainerRuntimeToken_pkey" PRIMARY KEY ("jtiHash")
);

CREATE INDEX "ContainerRuntimeToken_tokenKind_expiresAt_idx" ON "ContainerRuntimeToken"("tokenKind", "expiresAt");

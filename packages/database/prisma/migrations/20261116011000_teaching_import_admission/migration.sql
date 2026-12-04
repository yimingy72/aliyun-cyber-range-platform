ALTER TABLE "ImportBatch" ADD COLUMN "confirmationState" TEXT, ADD COLUMN "confirmationToken" TEXT, ADD COLUMN "confirmationLeaseExpiresAt" TIMESTAMP(3), ADD COLUMN "confirmationErrorCode" TEXT;

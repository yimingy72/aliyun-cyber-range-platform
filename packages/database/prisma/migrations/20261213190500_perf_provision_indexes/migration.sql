-- Additive, idempotent indexes for provisioning job queue scans, stale-job recovery,
-- active-job checks on create/claim, and step-log inventory/receipt lookups.
CREATE INDEX IF NOT EXISTS "ProvisionJob_rangeInstanceId_status_idx"
  ON "ProvisionJob" ("rangeInstanceId", "status");

CREATE INDEX IF NOT EXISTS "ProvisionJob_status_updatedAt_idx"
  ON "ProvisionJob" ("status", "updatedAt");

CREATE INDEX IF NOT EXISTS "ProvisionJobStepLog_jobId_stepName_status_idx"
  ON "ProvisionJobStepLog" ("jobId", "stepName", "status");

-- Add OpenStack as a first-class cloud provider and persist non-sensitive Keystone/endpoint configuration on CloudAccountContext.
ALTER TYPE "CloudProvider" ADD VALUE IF NOT EXISTS 'openstack';

ALTER TABLE "CloudAccountContext"
  ADD COLUMN IF NOT EXISTS "providerConfig" JSONB;

BEGIN;
ALTER TABLE "PlatformUser" ADD COLUMN "accountDeletedAt" TIMESTAMP(3);
ALTER TABLE "PlatformUser" ADD CONSTRAINT "PlatformUser_deleted_account_blocked"
  CHECK ("accountDeletedAt" IS NULL OR (status = 'disabled' AND 'account_deleted' = ANY("accessBlockReasons")));
CREATE FUNCTION preserve_deleted_platform_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."accountDeletedAt" IS NOT NULL AND
     (NEW."accountDeletedAt" IS DISTINCT FROM OLD."accountDeletedAt" OR NEW."oidcIssuer" IS DISTINCT FROM OLD."oidcIssuer"
      OR NEW."oidcSubject" IS DISTINCT FROM OLD."oidcSubject" OR NEW."loginUsername" IS DISTINCT FROM OLD."loginUsername") THEN
    RAISE EXCEPTION 'Deleted account identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PlatformUser_preserve_deleted_identity" BEFORE UPDATE ON "PlatformUser"
  FOR EACH ROW EXECUTE FUNCTION preserve_deleted_platform_identity();
-- An unresolved directory mutation keeps its original target stable after the HTTP lease ends.
CREATE FUNCTION assert_no_learner_identity_operation(target_user TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "IdentityAccountOperation" WHERE "targetUserId" = target_user
    AND type IN ('learner_status', 'learner_password', 'learner_delete') AND state NOT IN ('completed','failed','superseded')) THEN
    RAISE EXCEPTION 'Learner identity operation is unresolved; reconcile original operation first';
  END IF;
END;
$$;
CREATE FUNCTION fence_learner_identity_target() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_user TEXT;
BEGIN
  IF TG_TABLE_NAME = 'PlatformUser' THEN
    IF TG_OP = 'DELETE' THEN
      IF OLD."accountDeletedAt" IS NOT NULL THEN RAISE EXCEPTION 'Deleted account tombstone must be retained'; END IF;
      PERFORM assert_no_learner_identity_operation(OLD.id);
      RETURN OLD;
    END IF;
    IF NEW."oidcIssuer" IS DISTINCT FROM OLD."oidcIssuer" OR NEW."oidcSubject" IS DISTINCT FROM OLD."oidcSubject"
      OR NEW."cloudWorkspaceId" IS DISTINCT FROM OLD."cloudWorkspaceId" OR NEW."lifecycleType" IS DISTINCT FROM OLD."lifecycleType"
      OR NEW.role IS DISTINCT FROM OLD.role OR NEW."isPlatformManager" IS DISTINCT FROM OLD."isPlatformManager" THEN
      PERFORM assert_no_learner_identity_operation(OLD.id);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'PlatformRole' OR TG_TABLE_NAME = 'PlatformRolePermission' THEN
    IF TG_TABLE_NAME = 'PlatformRole' THEN target_user := OLD.id; ELSE target_user := COALESCE(NEW."roleId", OLD."roleId"); END IF;
    PERFORM assert_no_learner_identity_operation(a."userId") FROM "UserRoleAssignment" a WHERE a."roleId" = target_user AND a.status <> 'revoked';
  ELSE
    IF TG_OP <> 'INSERT' THEN PERFORM assert_no_learner_identity_operation(OLD."userId"); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM assert_no_learner_identity_operation(NEW."userId"); END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
CREATE TRIGGER "PlatformUser_fence_identity_operation" BEFORE UPDATE OR DELETE ON "PlatformUser" FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
CREATE TRIGGER "UserRoleAssignment_fence_identity_operation" BEFORE INSERT OR UPDATE OR DELETE ON "UserRoleAssignment" FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
CREATE TRIGGER "ClassEnrollment_fence_identity_operation" BEFORE INSERT OR UPDATE OR DELETE ON "ClassEnrollment" FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
CREATE TRIGGER "ClassTeacher_fence_identity_operation" BEFORE INSERT OR UPDATE OR DELETE ON "ClassTeacher" FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
CREATE TRIGGER "PlatformRole_fence_identity_operation" BEFORE UPDATE OR DELETE ON "PlatformRole" FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
CREATE TRIGGER "PlatformRolePermission_fence_identity_operation" BEFORE INSERT OR UPDATE OR DELETE ON "PlatformRolePermission" FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
COMMIT;

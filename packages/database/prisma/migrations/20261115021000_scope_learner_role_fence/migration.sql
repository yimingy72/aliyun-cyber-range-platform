BEGIN;
-- Assignment revision updates do not change the capability of users already holding a role.
CREATE FUNCTION fence_learner_role_definition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.key, NEW.name, NEW.description, NEW.preset) IS NOT DISTINCT FROM
      (OLD.key, OLD.name, OLD.description, OLD.preset) THEN
    RETURN NEW;
  END IF;
  PERFORM assert_no_learner_identity_operation(a."userId") FROM "UserRoleAssignment" a
    WHERE a."roleId" = OLD.id AND a.status <> 'revoked';
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
DROP TRIGGER "PlatformRole_fence_identity_operation" ON "PlatformRole";
CREATE TRIGGER "PlatformRole_fence_identity_operation" BEFORE UPDATE OR DELETE ON "PlatformRole"
  FOR EACH ROW EXECUTE FUNCTION fence_learner_role_definition();
COMMIT;

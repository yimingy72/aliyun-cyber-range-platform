BEGIN;
-- An already-revoked assignment has no effect on the unresolved identity operation.
DROP TRIGGER "UserRoleAssignment_fence_identity_operation" ON "UserRoleAssignment";
CREATE TRIGGER "UserRoleAssignment_fence_identity_operation" BEFORE INSERT OR UPDATE ON "UserRoleAssignment"
  FOR EACH ROW EXECUTE FUNCTION fence_learner_identity_target();
CREATE TRIGGER "UserRoleAssignment_fence_identity_operation_delete" BEFORE DELETE ON "UserRoleAssignment"
  FOR EACH ROW WHEN (OLD.status <> 'revoked') EXECUTE FUNCTION fence_learner_identity_target();
COMMIT;

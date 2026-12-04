DO $$
BEGIN
  IF (SELECT COUNT(*) FROM "UserRoleAssignment" WHERE "status" = 'active') <> 0 THEN
    RAISE EXCEPTION 'Migration activated an unverified legacy role';
  END IF;
  IF (SELECT COUNT(*) FROM "UserRoleAssignment" WHERE "status" = 'pending' AND "userId" IN ('migration-admin', 'migration-author')) <> 2 THEN
    RAISE EXCEPTION 'Unexpected candidates for the synthetic legacy users';
  END IF;
  IF (SELECT "oidcSubject" FROM "PlatformUser" WHERE "id" = 'migration-author') <> 'author-subject'
    OR (SELECT "cloudWorkspaceId" FROM "PlatformUser" WHERE "id" = 'migration-author') <> 'legacy-unbound'
    OR (SELECT "ownerUserId" FROM "RangeTemplate" WHERE "id" = 'migration-template') <> 'migration-author'
    OR (SELECT "cloudWorkspaceId" FROM "RangeTemplate" WHERE "id" = 'migration-template') <> 'legacy-unbound' THEN
    RAISE EXCEPTION 'Migration changed identity or asset ownership';
  END IF;
  IF (SELECT "status" FROM "PlatformUser" WHERE "id" = 'migration-disabled') <> 'disabled' THEN
    RAISE EXCEPTION 'Migration re-enabled an old account';
  END IF;
END $$;
INSERT INTO "PlatformUser" ("id", "username", "loginUsername", "passwordHash", "role", "status", "isPlatformManager", "cloudWorkspaceId", "updatedAt")
VALUES ('migration-learner', 'Learner', 'migration-learner', '', 'user', 'active', false, NULL, CURRENT_TIMESTAMP);

-- Apply after 20261113020000 and before 20261113030000, in an isolated database only.
INSERT INTO "CloudWorkspace" (id, provider, "accountUid", "displayName", "updatedAt")
VALUES ('m01-id-old-space', 'alibaba_cloud', 'm01-id-old-account', 'Identity migration fixture', CURRENT_TIMESTAMP);
INSERT INTO "PlatformUser" (id, username, "loginUsername", "passwordHash", role, status, "cloudWorkspaceId", "oidcIssuer", "oidcSubject", "updatedAt")
SELECT name, name, name, '', 'user', 'active', 'm01-id-old-space', 'https://m01-id-fixture.invalid', name || '-subject', CURRENT_TIMESTAMP
FROM unnest(ARRAY['m01-id-old-author', 'm01-id-old-teacher', 'm01-id-old-learner', 'm01-id-old-multiple', 'm01-id-old-mixed']) name;
INSERT INTO "UserRoleAssignment" (id, "userId", "roleId", "scopeType", "scopeId", status) VALUES
  ('m01-id-old-teacher-grant', 'm01-id-old-teacher', 'role-teacher', 'workspace', 'm01-id-old-space', 'active'),
  ('m01-id-old-learner-grant', 'm01-id-old-learner', 'role-learner', 'platform', '', 'active'),
  ('m01-id-old-mixed-teacher-grant', 'm01-id-old-mixed', 'role-teacher', 'workspace', 'm01-id-old-space', 'active'),
  ('m01-id-old-mixed-learner-grant', 'm01-id-old-mixed', 'role-learner', 'platform', '', 'active');
INSERT INTO "TeachingClass" (id, name, "cloudWorkspaceId", "createdByUserId", "updatedAt") VALUES
  ('m01-id-old-class-a', '原一班', 'm01-id-old-space', 'm01-id-old-teacher', CURRENT_TIMESTAMP),
  ('m01-id-old-class-b', '原二班', 'm01-id-old-space', 'm01-id-old-teacher', CURRENT_TIMESTAMP);
INSERT INTO "ClassEnrollment" ("classId", "userId") VALUES
  ('m01-id-old-class-a', 'm01-id-old-teacher'),
  ('m01-id-old-class-a', 'm01-id-old-learner'),
  ('m01-id-old-class-a', 'm01-id-old-multiple'),
  ('m01-id-old-class-b', 'm01-id-old-multiple');
INSERT INTO "RangeTemplate" (id, "cloudWorkspaceId", name, slug, version, "modulePathOrRef", "ownerUserId", "variableSchema", "outputSchema", "updatedAt")
VALUES ('m01-id-old-asset', 'm01-id-old-space', 'Retained learner asset', 'm01-id-old-asset', '1', 'fixture', 'm01-id-old-multiple', '{}', '{}', CURRENT_TIMESTAMP);

-- Synthetic pre-RBAC records, for an isolated database only.
INSERT INTO "PlatformUser" ("id", "username", "loginUsername", "passwordHash", "role", "status", "isPlatformManager", "cloudWorkspaceId", "oidcIssuer", "oidcSubject", "updatedAt") VALUES
('migration-admin', 'Migration Admin', 'migration-admin', '', 'admin', 'active', true, NULL, 'https://fixture.invalid/realms/cyber-range', 'admin-subject', CURRENT_TIMESTAMP),
('migration-author', 'Migration Author', 'migration-author', '', 'user', 'active', false, 'legacy-unbound', 'https://fixture.invalid/realms/cyber-range', 'author-subject', CURRENT_TIMESTAMP),
('migration-disabled', 'Disabled Account', 'migration-disabled', '', 'user', 'disabled', false, 'legacy-unbound', 'https://fixture.invalid/realms/cyber-range', 'disabled-subject', CURRENT_TIMESTAMP);
INSERT INTO "RangeTemplate" ("id", "cloudWorkspaceId", "name", "slug", "version", "cloudProvider", "modulePathOrRef", "ownerUserId", "visibility", "variableSchema", "outputSchema", "updatedAt") VALUES
('migration-template', 'legacy-unbound', 'Retained asset', 'migration-template', '1', 'alibaba_cloud', 'fixture', 'migration-author', 'private', '{}', '{}', CURRENT_TIMESTAMP);

UPDATE "UserRoleAssignment" SET "status" = 'pending'
WHERE "status" = 'active' AND "grantedByUserId" IS NULL
  AND ("id" LIKE 'legacy-admin-%' OR "id" LIKE 'legacy-author-%');

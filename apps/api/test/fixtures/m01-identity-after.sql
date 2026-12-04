-- Assertions for m01-identity-before.sql after the identity migration.
DO $$
BEGIN
  IF (SELECT COUNT(*) FROM "PlatformUser" WHERE id IN ('m01-id-old-author', 'm01-id-old-teacher') AND "lifecycleType" = 'staff' AND status = 'active') <> 2 THEN
    RAISE EXCEPTION 'Migration froze a legitimate legacy staff account';
  END IF;
  IF (SELECT COUNT(*) FROM "PlatformUser" WHERE id IN ('m01-id-old-learner', 'm01-id-old-multiple', 'm01-id-old-mixed') AND "lifecycleType" = 'legacy_review' AND "lifecycleReviewReason" IS NOT NULL) <> 3 THEN
    RAISE EXCEPTION 'Migration guessed a learner identity instead of isolating it';
  END IF;
  IF (SELECT COUNT(*) FROM "ClassEnrollment" WHERE "userId" = 'm01-id-old-multiple' AND "removedAt" IS NULL AND "legacyReviewRequired") <> 2 THEN
    RAISE EXCEPTION 'Migration discarded or chose one old enrollment';
  END IF;
  IF EXISTS (SELECT 1 FROM "ClassEnrollment" WHERE "classId" LIKE 'm01-id-old-%' AND ("username" IS NOT NULL OR "normalizedUsername" IS NOT NULL))
    OR EXISTS (SELECT 1 FROM "TeachingClass" WHERE id LIKE 'm01-id-old-%' AND "expiresAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Migration inferred a historical alias or expiration';
  END IF;
  IF (SELECT "oidcSubject" FROM "PlatformUser" WHERE id = 'm01-id-old-multiple') <> 'm01-id-old-multiple-subject'
    OR (SELECT "ownerUserId" FROM "RangeTemplate" WHERE id = 'm01-id-old-asset') <> 'm01-id-old-multiple'
    OR (SELECT "cloudWorkspaceId" FROM "RangeTemplate" WHERE id = 'm01-id-old-asset') <> 'm01-id-old-space' THEN
    RAISE EXCEPTION 'Migration changed stable identity or asset ownership';
  END IF;
END $$;

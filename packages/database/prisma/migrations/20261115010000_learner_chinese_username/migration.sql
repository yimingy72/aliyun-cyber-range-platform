BEGIN;

-- PostgreSQL has no Unicode Script=Han regex property. These ranges match the Node 22 Han property.
-- Replace only the alias character check. Existing IDs, aliases, uniqueness and enrollment guards stay in place.
ALTER TABLE "ClassEnrollment" DROP CONSTRAINT "ClassEnrollment_current_alias_required";
ALTER TABLE "ClassEnrollment" ADD CONSTRAINT "ClassEnrollment_current_alias_required" CHECK (
  "legacyReviewRequired" OR "removedAt" IS NOT NULL OR ("username" IS NOT NULL AND "normalizedUsername" IS NOT NULL
    AND "normalizedUsername" COLLATE "C" ~ U&'^[a-z0-9._@\2E80-\2E99\2E9B-\2EF3\2F00-\2FD5\3005\3007\3021-\3029\3038-\303B\3400-\4DBF\4E00-\9FFF\F900-\FA6D\FA70-\FAD9\+016FE2-\+016FE3\+016FF0-\+016FF6\+020000-\+02A6DF\+02A700-\+02B81D\+02B820-\+02CEAD\+02CEB0-\+02EBE0\+02EBF0-\+02EE5D\+02F800-\+02FA1D\+030000-\+03134A\+031350-\+033479-]{1,64}$'
    AND "normalizedUsername" = lower(btrim(normalize("username", NFKC)) COLLATE "C")));

COMMIT;

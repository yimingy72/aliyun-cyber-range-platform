BEGIN;
-- An earlier revision's audience cannot be inferred from the current original. Keep it private.
ALTER TABLE "TheoryQuestionVersion" ADD COLUMN "visibility" "TheoryContentVisibility" NOT NULL DEFAULT 'private';
ALTER TABLE "TheoryPaperVersion" ADD COLUMN "visibility" "TheoryContentVisibility" NOT NULL DEFAULT 'private';
ALTER TABLE "TheoryQuestionVersion" DISABLE TRIGGER "TheoryQuestionVersion_immutable";
ALTER TABLE "TheoryPaperVersion" DISABLE TRIGGER "TheoryPaperVersion_immutable";
UPDATE "TheoryQuestionVersion" v SET "visibility" = q."visibility" FROM "TheoryQuestion" q
WHERE q."currentVersionId" = v."id" AND v."questionId" = q."id";
UPDATE "TheoryPaperVersion" v SET "visibility" = p."visibility" FROM "TheoryPaper" p
WHERE p."currentVersionId" = v."id" AND v."paperId" = p."id";
ALTER TABLE "TheoryQuestionVersion" ENABLE TRIGGER "TheoryQuestionVersion_immutable";
ALTER TABLE "TheoryPaperVersion" ENABLE TRIGGER "TheoryPaperVersion_immutable";
ALTER TABLE "TheoryQuestionVersion" ALTER COLUMN "visibility" SET DEFAULT 'public';
COMMIT;

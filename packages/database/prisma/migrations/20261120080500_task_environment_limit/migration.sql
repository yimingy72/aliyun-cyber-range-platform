ALTER TABLE "TheoryAssessmentTask"
  ADD COLUMN "environmentLimit" INTEGER NOT NULL DEFAULT 3,
  ADD CONSTRAINT "TheoryAssessmentTask_environmentLimit_check"
      CHECK ("environmentLimit" BETWEEN 1 AND 500);

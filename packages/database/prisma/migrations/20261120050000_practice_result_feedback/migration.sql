CREATE TYPE "PracticeFeedbackTiming" AS ENUM ('after_close', 'after_submit');

ALTER TABLE "TheoryQuestionVersion"
  ADD COLUMN "learnerExplanation" TEXT NOT NULL DEFAULT '';

ALTER TABLE "TheoryAssessmentTask"
  ADD COLUMN "practiceFeedbackTiming" "PracticeFeedbackTiming" NOT NULL DEFAULT 'after_close',
  ADD COLUMN "showPracticeExplanations" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "TheoryAssessmentTask_practice_feedback_check" CHECK (
    "kind" = 'practice' OR ("practiceFeedbackTiming" = 'after_close' AND NOT "showPracticeExplanations")
  );

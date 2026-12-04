import { LearnerAssessment } from '@/components/admin/theory/learner-assessment';
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <LearnerAssessment id={(await params).id} />;
}

import { TeachingLearnerDetailScreen } from '@/components/admin/teaching-learner-detail-screen';

export default async function TeachingLearnerDetailPage({ params, searchParams }: {
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  const [{ learnerId }, { returnTo }] = await Promise.all([params, searchParams]);
  return <TeachingLearnerDetailScreen learnerId={learnerId} returnTo={Array.isArray(returnTo) ? returnTo[0] : returnTo} />;
}

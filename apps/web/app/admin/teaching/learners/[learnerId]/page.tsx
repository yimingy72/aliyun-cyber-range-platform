import { redirect } from 'next/navigation';
import { teachingLearnersDeepLink } from '@/lib/platform-management-navigation';

export default async function TeachingLearnerDetailPage({ params, searchParams }: {
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  const [{ learnerId }, query] = await Promise.all([params, searchParams]);
  redirect(teachingLearnersDeepLink(query, { learnerId }));
}

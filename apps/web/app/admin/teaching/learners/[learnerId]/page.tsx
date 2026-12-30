import { redirect } from 'next/navigation';
import { teachingReturnPath } from '@/lib/platform-management-navigation';

function firstParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function TeachingLearnerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  const [{ learnerId }, query] = await Promise.all([params, searchParams]);
  const back = teachingReturnPath(firstParam(query.returnTo), 'learners');
  const parsed = new URL(back, 'https://platform.invalid');
  const next =
    parsed.pathname === '/admin/teaching/learners'
      ? new URLSearchParams(parsed.searchParams)
      : new URLSearchParams();
  next.set('learnerId', learnerId);
  redirect(`/admin/teaching/learners?${next}`);
}

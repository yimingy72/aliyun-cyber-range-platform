import { TeachingClassDetailScreen } from '../../../../../components/admin/teaching-class-detail-screen';

export default async function TeachingClassDetailPage({ params, searchParams }: {
  params: Promise<{ classId: string }>; searchParams: Promise<{ returnTo?: string | string[]; tab?: string | string[] }>;
}) {
  const [{ classId }, query] = await Promise.all([params, searchParams]);
  return <TeachingClassDetailScreen classId={classId} returnTo={typeof query.returnTo === 'string' ? query.returnTo : undefined} initialTab={query.tab === 'teachers' ? 'teachers' : 'learners'} />;
}

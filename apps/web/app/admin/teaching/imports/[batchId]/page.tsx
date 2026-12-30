import { redirect } from 'next/navigation';
import { teachingLearnersDeepLink } from '@/lib/platform-management-navigation';

export default async function TeachingImportDetailPage({ params, searchParams }: {
  params: Promise<{ batchId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ batchId }, query] = await Promise.all([params, searchParams]);
  redirect(teachingLearnersDeepLink(query, { importBatchId: batchId }, true));
}

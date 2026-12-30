import { redirect } from 'next/navigation';
import { teachingReturnPath } from '@/lib/platform-management-navigation';

function firstParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function TeachingImportDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ batchId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ batchId }, query] = await Promise.all([params, searchParams]);
  const back = teachingReturnPath(firstParam(query.returnTo), 'learners');
  const parsed = new URL(back, 'https://platform.invalid');
  const next =
    parsed.pathname === '/admin/teaching/learners'
      ? new URLSearchParams(parsed.searchParams)
      : new URLSearchParams();
  const classId = firstParam(query.classId);
  if (classId) next.set('classId', classId);
  next.set('importBatchId', batchId);
  redirect(`/admin/teaching/learners?${next}`);
}

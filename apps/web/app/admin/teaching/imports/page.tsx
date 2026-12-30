import { redirect } from 'next/navigation';
import { teachingLearnersDeepLink } from '@/lib/platform-management-navigation';

export default async function TeachingImportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const view = Array.isArray(query.view) ? query.view[0] : query.view;
  redirect(teachingLearnersDeepLink(query, { import: 'history', importView: view === 'legacy' ? 'legacy' : undefined }, true));
}

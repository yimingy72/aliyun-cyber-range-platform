import { redirect } from 'next/navigation';
import { teachingLearnersDeepLink } from '@/lib/platform-management-navigation';

export default async function TeachingImportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  redirect(teachingLearnersDeepLink(await searchParams, { import: 'new' }, true));
}

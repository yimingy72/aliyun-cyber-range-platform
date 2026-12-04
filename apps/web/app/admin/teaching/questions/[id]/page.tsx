import { QuestionEditor } from '@/components/admin/theory/question-editor';
import { redirect } from 'next/navigation';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { questionsPath } from '@/lib/teaching-content-paths';

export default async function Page({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const back = parseAdminReturnTo(typeof query.returnTo === 'string' ? query.returnTo : null);
  const listParams = back?.pathname === questionsPath ? back.searchParams : new URLSearchParams();
  if (id === 'new') {
    if (query.category === 'practical') listParams.set('category', 'practical');
    listParams.set('create', '1');
    redirect(`${questionsPath}?${listParams}`);
  }
  return <QuestionEditor id={id} />;
}

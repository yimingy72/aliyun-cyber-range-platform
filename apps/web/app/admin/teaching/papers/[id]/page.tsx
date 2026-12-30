import { redirect } from 'next/navigation';
import { parseAdminReturnTo } from '@/lib/admin-modules';
import { papersPath } from '@/lib/teaching-content-paths';

export default async function Page({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const back = parseAdminReturnTo(typeof query.returnTo === 'string' ? query.returnTo : null);
  const listParams = back?.pathname === papersPath ? new URLSearchParams(back.searchParams) : new URLSearchParams();
  for (const key of ['openId', 'versionId', 'create', 'title']) listParams.delete(key);
  if (id === 'new') {
    listParams.set('create', '1');
    if (typeof query.title === 'string' && query.title.trim()) listParams.set('title', query.title.trim());
    redirect(`${papersPath}?${listParams}`);
  }
  listParams.set('openId', id);
  if (typeof query.versionId === 'string' && query.versionId.trim()) listParams.set('versionId', query.versionId.trim());
  redirect(`${papersPath}?${listParams}`);
}

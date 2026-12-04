export const papersPath = '/admin/teaching/papers';
export const questionsPath = '/admin/teaching/questions';
export const legacyContentPath = '/admin/teaching/content';

export function contentListPathFromView(view: string | null) {
  if (view === 'platform-papers' || view === 'mine-papers') return papersPath;
  if (view === 'platform-questions' || view === 'mine-questions') return questionsPath;
  return null;
}

export function canonicalContentDetail(pathname: string) {
  const detail = /^\/admin\/teaching\/content\/(papers|questions)\/([^/]+)$/.exec(pathname);
  if (!detail) return pathname;
  return `${detail[1] === 'papers' ? papersPath : questionsPath}/${detail[2]}`;
}

export function contentCatalogSurface(pathname: string) {
  return /^(\/admin\/teaching\/(?:papers|questions))\/[^/]+$/.exec(pathname)?.[1] ?? pathname;
}

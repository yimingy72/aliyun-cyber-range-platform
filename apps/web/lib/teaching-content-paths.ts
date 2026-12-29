export const papersPath = '/admin/teaching/papers';
export const questionsPath = '/admin/teaching/questions';

export function contentCatalogSurface(pathname: string) {
  return /^(\/admin\/teaching\/(?:papers|questions))\/[^/]+$/.exec(pathname)?.[1] ?? pathname;
}

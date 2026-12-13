/**
 * Runs an async worker over `items` with bounded concurrency while preserving
 * input order in the returned array. Stops scheduling new items on first error
 * or cancellation.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  isCancelled?: () => boolean,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  async function consume() {
    while (!failed && !isCancelled?.()) {
      const current = nextIndex++;
      if (current >= items.length) return;
      try {
        results[current] = await worker(items[current]!, current);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => consume()));
  return results;
}

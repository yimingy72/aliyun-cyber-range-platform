export const DEFAULT_ADAPTIVE_POLL_SCHEDULE_MS = [300, 500, 800, 1_200, 1_600, 2_000] as const;

export function adaptivePollDelayMs(
  attempt: number,
  schedule: readonly number[] = DEFAULT_ADAPTIVE_POLL_SCHEDULE_MS,
): number {
  if (!schedule.length) return 1_000;
  const index = Math.max(0, Math.min(attempt, schedule.length - 1));
  return schedule[index]!;
}

/**
 * Executes async work over `items` with a bounded worker pool while preserving
 * input order in the returned array. If any item fails, no new items are started
 * and all currently in-flight workers settle before the first error is rethrown.
 */
export async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!failed) {
        const index = nextIndex;
        if (index >= items.length) return;
        nextIndex += 1;
        try {
          results[index] = await worker(items[index]!, index);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
          return;
        }
      }
    }),
  );

  if (failed) throw firstError;
  return results;
}

export function isAliyunReadThrottlingCode(code: string | null | undefined, httpStatus?: number): boolean {
  if (httpStatus === 429 || httpStatus === 503) return true;
  if (!code) return false;
  return /^(?:Throttling(?:\.[A-Za-z0-9_.-]+)?|RequestLimitExceeded(?:\.[A-Za-z0-9_.-]+)?|ServiceUnavailable|FlowControl|QpsLimitExceeded)$/i.test(
    code.trim(),
  );
}

export function isTencentReadThrottlingCode(code: string | null | undefined, httpStatus?: number): boolean {
  if (httpStatus === 429 || httpStatus === 503) return true;
  if (!code) return false;
  return /^(?:RequestLimitExceeded(?:\.[A-Za-z0-9_.-]+)?|HTTP_429|HTTP_503)$/i.test(code.trim());
}

export async function retryReadOnlyCloudRequest<T>(
  work: () => Promise<T>,
  options: {
    isRetryable: (error: unknown) => boolean;
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? (process.env.NODE_ENV === 'test' ? 10 : 250));
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? (process.env.NODE_ENV === 'test' ? 80 : 2_000));
  const sleepFn = options.sleepFn ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= maxRetries || !options.isRetryable(error)) {
        throw error;
      }
      const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exponential * 0.25)));
      await sleepFn(exponential + jitter);
    }
  }
}

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

/**
 * Workspace/account-keyed short-TTL metadata cache with in-flight deduplication.
 * Never caches rejected promises. Clones values on store and read so callers
 * cannot mutate shared snapshots.
 */
export class ShortTtlMetadataCache<T = unknown> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, { epoch: number; promise: Promise<T> }>();
  private epoch = 0;

  constructor(private readonly maxEntries = 512) {}

  async getOrLoad(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const now = Date.now();
    if (ttlMs > 0) {
      const hit = this.entries.get(key);
      if (hit) {
        if (hit.expiresAt > now) {
          return structuredClone(hit.value);
        }
        this.entries.delete(key);
      }
    }

    const existing = this.inFlight.get(key);
    let pending: Promise<T>;
    if (existing && existing.epoch === this.epoch) {
      pending = existing.promise;
    } else {
      const requestEpoch = this.epoch;
      const created = loader()
        .then((value) => {
          if (ttlMs > 0 && this.epoch === requestEpoch) {
            this.set(key, value, ttlMs);
          }
          return value;
        })
        .finally(() => {
          const current = this.inFlight.get(key);
          if (current && current.promise === created) {
            this.inFlight.delete(key);
          }
        });
      this.inFlight.set(key, { epoch: requestEpoch, promise: created });
      pending = created;
    }
    const resolved = await pending;
    return structuredClone(resolved);
  }

  private set(key: string, value: T, ttlMs: number) {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      value: structuredClone(value),
      expiresAt: Date.now() + ttlMs,
    });
  }

  clear() {
    this.epoch += 1;
    this.entries.clear();
    this.inFlight.clear();
  }
}

export function isMetadataCacheEnabled(envKey = 'PROVISION_METADATA_CACHE_ENABLED'): boolean {
  const explicit = process.env[envKey]?.trim();
  if (explicit === '0' || explicit === 'false') return false;
  if (explicit === '1' || explicit === 'true') return true;
  return process.env.NODE_ENV !== 'test';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

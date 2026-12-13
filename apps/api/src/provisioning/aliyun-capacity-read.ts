import { createHash, randomUUID } from 'node:crypto';
import { signAliyunRpcQuery } from '../admin/image-catalog-rpc-signer';
import { isAliyunRequestTimeout, sanitizeAliyunErrorCode } from '../admin/aliyun-error-code';
import { getCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';
import {
  ShortTtlMetadataCache,
  isAliyunReadThrottlingCode,
  isMetadataCacheEnabled,
  retryReadOnlyCloudRequest,
} from './provision-perf.utils';

type CapacityRead = {
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
  action: 'DescribeAvailableResource' | 'DescribeInstanceTypes' | 'DescribeZones' | 'DescribePrice';
  parameters?: Record<string, string>;
};

const CAPACITY_CACHE_TTL_MS: Record<CapacityRead['action'], number> = {
  DescribeInstanceTypes: 5 * 60_000,
  DescribeZones: 5 * 60_000,
  DescribePrice: 60_000,
  DescribeAvailableResource: 15_000,
};

const capacityCache = new ShortTtlMetadataCache<unknown>(512);

class RetryableAliyunCapacityError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function clearAliyunCapacityCache() {
  capacityCache.clear();
}

export function readAliyunCapacity<T = unknown>(input: CapacityRead): Promise<T> {
  const key = createHash('sha256').update(JSON.stringify([getCurrentCloudWorkspaceId(), input.accessKeyId,
    input.accessKeySecret, input.regionId, input.action, Object.entries(input.parameters ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  ])).digest('hex');
  const ttlMs = isMetadataCacheEnabled() ? CAPACITY_CACHE_TTL_MS[input.action] : 0;
  return capacityCache.getOrLoad(
    key,
    ttlMs,
    () => retryReadOnlyCloudRequest(() => fetchCapacity(input), {
      isRetryable: (error) => error instanceof RetryableAliyunCapacityError,
    }),
  ) as Promise<T>;
}

async function fetchCapacity(input: CapacityRead) {
  const endpoint = `https://ecs.${input.regionId}.aliyuncs.com/`;
  const query = signAliyunRpcQuery(
    {
      Action: input.action,
      AccessKeyId: input.accessKeyId,
      Format: 'JSON',
      RegionId: input.regionId,
      SignatureMethod: 'HMAC-SHA1',
      SignatureNonce: randomUUID(),
      SignatureVersion: '1.0',
      Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      Version: '2014-05-26',
      ...(input.parameters ?? {}),
    },
    input.accessKeySecret,
  );
  let response: Response;
  try {
    response = await fetch(`${endpoint}?${query}`, {
      method: 'GET',
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
      headers: {
        Accept: 'application/json',
      },
    });
  } catch (error) {
    throw new Error(`Aliyun ${input.action} ${isAliyunRequestTimeout(error) ? 'request timed out' : 'request failed: NETWORK_OR_TIMEOUT'}`);
  }

  let payload: unknown = null;

  try {
    payload = await response.json();
  } catch (error) {
    if (isAliyunRequestTimeout(error)) throw new Error(`Aliyun ${input.action} request timed out`);
    payload = null;
  }

  if (!response.ok) {
    const code = sanitizeAliyunErrorCode((payload as { Code?: unknown } | null)?.Code, [input.accessKeyId, input.accessKeySecret]);
    const message = `${input.action} failed: ${code ?? `HTTP_${response.status}`} (status ${response.status})`;
    if (isAliyunReadThrottlingCode(code, response.status)) {
      throw new RetryableAliyunCapacityError(message);
    }
    throw new Error(message);
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(`Aliyun ${input.action} returned an invalid response`);
  if ('Code' in payload && (payload as { Code?: unknown }).Code !== 'Success') {
    const code = sanitizeAliyunErrorCode((payload as { Code?: unknown }).Code, [input.accessKeyId, input.accessKeySecret]);
    const message = `${input.action} failed: ${code ?? 'UNCLASSIFIED'}`;
    if (isAliyunReadThrottlingCode(code)) {
      throw new RetryableAliyunCapacityError(message);
    }
    throw new Error(message);
  }

  return payload;
}

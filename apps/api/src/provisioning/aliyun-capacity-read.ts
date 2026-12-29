import { createHash } from 'node:crypto';
import {
  performAliyunRpcRequest,
} from '../admin/aliyun-rpc-client';
import { getCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';
import {
  ShortTtlMetadataCache,
  isMetadataCacheEnabled,
} from './provision-perf.utils';

type CapacityRead = {
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
  action: 'DescribeAvailableResource' | 'DescribeInstanceTypes' | 'DescribeZones' | 'DescribePrice';
  parameters?: Record<string, string>;
};

const CAPACITY_CACHE_TTL_MS: Record<CapacityRead['action'], number> = {
  // Never cache individual NextToken-paginated DescribeInstanceTypes pages; cache the complete aggregated list below.
  DescribeInstanceTypes: 0,
  DescribeZones: 5 * 60_000,
  DescribePrice: 60_000,
  DescribeAvailableResource: 15_000,
};

const INSTANCE_TYPES_CATALOG_CACHE_TTL_MS = 5 * 60_000;

export type AliyunRawInstanceType = {
  InstanceTypeId?: string;
  CpuArchitecture?: string;
  CpuCoreCount?: number | string;
  MemorySize?: number | string;
  EniQuantity?: number | string;
  InstanceTypeFamily?: string;
  Generation?: string | number;
};

export class AliyunPaginationTokenError extends Error {
  constructor(
    public readonly kind: 'invalid' | 'repeated',
    message: string,
  ) {
    super(message);
  }
}

const capacityCache = new ShortTtlMetadataCache<unknown>(512);
const instanceTypesCatalogCache = new ShortTtlMetadataCache<AliyunRawInstanceType[]>(128);

export function clearAliyunCapacityCache() {
  capacityCache.clear();
  instanceTypesCatalogCache.clear();
}

export function readAliyunCapacity<T = unknown>(input: CapacityRead): Promise<T> {
  const key = createHash('sha256').update(JSON.stringify([getCurrentCloudWorkspaceId(), input.accessKeyId,
    input.accessKeySecret, input.regionId, input.action, Object.entries(input.parameters ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  ])).digest('hex');
  const hasPaginationToken = Boolean(input.parameters?.NextToken);
  const ttlMs = isMetadataCacheEnabled() && !hasPaginationToken ? CAPACITY_CACHE_TTL_MS[input.action] : 0;
  return capacityCache.getOrLoad(
    key,
    ttlMs,
    () => fetchCapacity(input),
  ) as Promise<T>;
}

/**
 * Paginates through all DescribeInstanceTypes pages and caches only the complete
 * aggregated list so stale NextToken cursors or partial pages are never cached.
 */
export function readAllAliyunInstanceTypes(input: {
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
  pageSize?: number;
}): Promise<AliyunRawInstanceType[]> {
  const pageSize = input.pageSize ?? 100;
  const key = createHash('sha256').update(JSON.stringify([
    getCurrentCloudWorkspaceId(),
    input.accessKeyId,
    input.accessKeySecret,
    input.regionId,
    'DescribeInstanceTypes:all',
    pageSize,
  ])).digest('hex');
  const ttlMs = isMetadataCacheEnabled() ? INSTANCE_TYPES_CATALOG_CACHE_TTL_MS : 0;

  return instanceTypesCatalogCache.getOrLoad(key, ttlMs, async () => {
    const items: AliyunRawInstanceType[] = [];
    let nextToken: string | undefined;
    const seenTokens = new Set<string>();

    do {
      const payload = (await fetchCapacity({
        accessKeyId: input.accessKeyId,
        accessKeySecret: input.accessKeySecret,
        regionId: input.regionId,
        action: 'DescribeInstanceTypes',
        parameters: {
          MaxResults: String(pageSize),
          ...(nextToken ? { NextToken: nextToken } : {}),
        },
      })) as {
        NextToken?: unknown;
        InstanceTypes?: {
          InstanceType?: AliyunRawInstanceType | AliyunRawInstanceType[];
        };
      };

      const rawPage = payload.InstanceTypes?.InstanceType;
      const pageItems = !rawPage ? [] : Array.isArray(rawPage) ? rawPage : [rawPage];
      items.push(...pageItems);

      const token = payload.NextToken;
      if (token !== undefined && token !== null && typeof token !== 'string') {
        throw new AliyunPaginationTokenError('invalid', 'Invalid ECS instance-type pagination token');
      }
      nextToken = typeof token === 'string' ? token.trim() || undefined : undefined;
      if (nextToken && seenTokens.has(nextToken)) {
        throw new AliyunPaginationTokenError('repeated', 'Repeated ECS instance-type pagination token');
      }
      if (nextToken) seenTokens.add(nextToken);
    } while (nextToken);

    return items;
  });
}

function fetchCapacity(input: CapacityRead) {
  return performAliyunRpcRequest({
    service: 'ecs',
    accessKeyId: input.accessKeyId,
    accessKeySecret: input.accessKeySecret,
    regionId: input.regionId,
    action: input.action,
    parameters: input.parameters,
    retryOnThrottle: true,
  });
}

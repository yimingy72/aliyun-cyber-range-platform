import type { PlatformApiClientLike } from '@aliyun-cyber-range/platform-api-client';
import { PrismaClient } from '@aliyun-cyber-range/database/generated/client';

export type McpRuntimePolicy = {
  enabled: boolean;
  disabledTools: readonly string[];
};

export const DEFAULT_RUNTIME_POLICY: McpRuntimePolicy = {
  enabled: true,
  disabledTools: [],
};

const DEFAULT_CACHE_TTL_MS = 2_000;

let sharedPrisma: PrismaClient | null = null;

function getPrismaClient(): PrismaClient | null {
  if (!process.env.DATABASE_URL?.trim()) {
    return null;
  }
  if (!sharedPrisma) {
    sharedPrisma = new PrismaClient();
  }
  return sharedPrisma;
}

async function readRuntimePolicyFromDatabase(): Promise<McpRuntimePolicy | null> {
  const prisma = getPrismaClient();
  if (!prisma || !('mcpRuntimeConfig' in prisma) || typeof prisma.mcpRuntimeConfig?.findUnique !== 'function') {
    return null;
  }
  try {
    const row = await prisma.mcpRuntimeConfig.findUnique({ where: { id: 'default' } });
    if (!row) return { ...DEFAULT_RUNTIME_POLICY };
    const disabledTools = Array.isArray(row.disabledTools)
      ? row.disabledTools.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      enabled: row.enabled !== false,
      disabledTools,
    };
  } catch {
    return null;
  }
}

export type RuntimePolicyCacheOptions = {
  ttlMs?: number;
  readDatabaseFallback?: () => Promise<McpRuntimePolicy | null>;
};

export function createRuntimePolicyCache(options: RuntimePolicyCacheOptions = {}) {
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const readFallback = options.readDatabaseFallback ?? readRuntimePolicyFromDatabase;
  let cached: McpRuntimePolicy | null = null;
  let cachedAt = 0;

  function isFresh() {
    return cached !== null && Date.now() - cachedAt < ttlMs;
  }

  function store(policy: McpRuntimePolicy): McpRuntimePolicy {
    cached = {
      enabled: policy.enabled !== false,
      disabledTools: Array.isArray(policy.disabledTools)
        ? policy.disabledTools.filter((item): item is string => typeof item === 'string')
        : [],
    };
    cachedAt = Date.now();
    return cached;
  }

  return {
    async getForClient(client?: PlatformApiClientLike): Promise<McpRuntimePolicy> {
      if (isFresh() && cached) {
        return cached;
      }
      if (client?.getMcpRuntimePolicy) {
        try {
          const snapshot = await client.getMcpRuntimePolicy();
          if (snapshot && typeof snapshot.enabled === 'boolean') {
            return store({
              enabled: snapshot.enabled,
              disabledTools: snapshot.disabledTools ?? [],
            });
          }
        } catch {
          // Fall through to database fallback or last known policy.
        }
      }
      const fromDb = await readFallback();
      if (fromDb) {
        return store(fromDb);
      }
      return store(cached ?? DEFAULT_RUNTIME_POLICY);
    },

    async getForHealthz(): Promise<McpRuntimePolicy> {
      if (isFresh() && cached) {
        return cached;
      }
      const fromDb = await readFallback();
      if (fromDb) {
        return store(fromDb);
      }
      return store(cached ?? DEFAULT_RUNTIME_POLICY);
    },

    invalidate() {
      cached = null;
      cachedAt = 0;
    },
  };
}

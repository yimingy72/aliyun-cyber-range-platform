import { PrismaClient } from '@aliyun-cyber-range/database/generated/client';

import type { OpenStackProviderConfig } from '../admin/openstack-types';
import { PlatformIngressGateway } from './platform-ingress-gateway';
import { collectOpenStackControlPlaneIps } from './port-mapping-target-guard';

function readPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

async function bootstrap() {
  const prisma = new PrismaClient();
  await prisma.$connect();

  const gateway = new PlatformIngressGateway({
    listenHost: process.env.OPENSTACK_PORT_MAPPING_GATEWAY_BIND_HOST?.trim() || '0.0.0.0',
    syncIntervalMs: readPositiveInt(process.env, 'OPENSTACK_PORT_MAPPING_SYNC_INTERVAL_MS', 1_500),
    healthHost: process.env.OPENSTACK_PORT_MAPPING_GATEWAY_HEALTH_HOST?.trim() || '127.0.0.1',
    healthPort: readPositiveInt(process.env, 'OPENSTACK_PORT_MAPPING_GATEWAY_HEALTH_PORT', 3099),
    refreshToken: process.env.OPENSTACK_PORT_MAPPING_GATEWAY_REFRESH_TOKEN?.trim() || undefined,
    idleTimeoutMs: readPositiveInt(process.env, 'OPENSTACK_PORT_MAPPING_IDLE_TIMEOUT_MS', 30 * 60 * 1_000),
    upstreamConnectTimeoutMs: readPositiveInt(process.env, 'OPENSTACK_PORT_MAPPING_CONNECT_TIMEOUT_MS', 10_000),
    maxConnectionsPerPort: readPositiveInt(process.env, 'OPENSTACK_PORT_MAPPING_MAX_CONNS_PER_PORT', 200),
    fetchActiveMappings: async () =>
      prisma.platformPortMapping.findMany({
        where: {
          status: 'active',
          cloudWorkspace: { archivedAt: null },
        },
        orderBy: [{ publicPort: 'asc' }],
        select: {
          id: true,
          publicPort: true,
          targetIp: true,
          targetPort: true,
          protocol: true,
          label: true,
        },
      }),
    fetchBlockedControlPlaneIps: async () => {
      const contexts = await prisma.cloudAccountContext.findMany({
        where: { provider: 'openstack' },
        select: { providerConfig: true },
      });
      const blocked = new Set<string>();
      for (const ctx of contexts) {
        if (ctx.providerConfig && typeof ctx.providerConfig === 'object' && !Array.isArray(ctx.providerConfig)) {
          for (const ip of collectOpenStackControlPlaneIps(ctx.providerConfig as OpenStackProviderConfig)) {
            blocked.add(ip);
          }
        }
      }
      return blocked;
    },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[PlatformIngressGateway] Received ${signal}; draining listeners...`);
    try {
      await gateway.stop();
      await prisma.$disconnect();
    } catch (err) {
      console.error(
        `[PlatformIngressGateway] Error during shutdown: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGUSR1', () => {
    console.log('[PlatformIngressGateway] Received SIGUSR1; triggering immediate sync.');
    void gateway.syncOnce();
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[PlatformIngressGateway] Unhandled rejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[PlatformIngressGateway] Uncaught exception:', err);
  });

  await gateway.start();
  console.log('[PlatformIngressGateway] Started and syncing active port mappings.');
}

if (require.main === module) {
  void bootstrap().catch((err) => {
    console.error('[PlatformIngressGateway] Fatal startup error:', err);
    process.exit(1);
  });
}

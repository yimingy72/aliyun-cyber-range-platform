import { cloudExecutionHeld, readRecoveredKeys, waitForCloudTakeover } from '@aliyun-cyber-range/database/backup-runtime';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BillingReconciliationService } from './admin/billing-reconciliation.service';
import { BillingSyncService } from './admin/billing-sync.service';
import { runInSystemCloudWorkspaceScope } from './auth/cloud-workspace-scope';

const DEFAULT_OPENSTACK_ESTIMATE_INTERVAL_MS = 3_600_000;

export function resolveOpenStackWorkerIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENSTACK_BILLING_ESTIMATE_INTERVAL_MS ?? env.BILLING_SYNC_INTERVAL_MS ?? '';
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_OPENSTACK_ESTIMATE_INTERVAL_MS;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
    return 0;
  }
  return parsed;
}

async function bootstrap() {
  const logger = new Logger('BillingWorker');
  readRecoveredKeys();
  await waitForCloudTakeover();
  const openStackIntervalMs = resolveOpenStackWorkerIntervalMs(process.env);
  // Keep public cloud reconciliation owned solely by BillingReconciliationService.runLoop().
  process.env.BILLING_SYNC_INTERVAL_MS = '0';
  const app = await NestFactory.createApplicationContext(AppModule);

  let openStackTimer: NodeJS.Timeout | null = null;
  if (openStackIntervalMs > 0) {
    const billingSync = app.get(BillingSyncService);
    const runOpenStackTick = () => {
      if (cloudExecutionHeld()) return;
      void runInSystemCloudWorkspaceScope(() => billingSync.syncScheduledOpenStackWorkspaces(7)).catch((err) =>
        logger.error(
          `OpenStack 定时内部估算账单同步失败，将稍后重试：${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    };
    runOpenStackTick();
    openStackTimer = setInterval(runOpenStackTick, openStackIntervalMs);
    openStackTimer.unref();
    logger.log(`OpenStack internal cost estimation scheduler started (intervalMs=${openStackIntervalMs}).`);
  }

  try {
    await app.get(BillingReconciliationService).runLoop();
  } finally {
    if (openStackTimer) clearInterval(openStackTimer);
  }
}
if (require.main === module) {
  void bootstrap();
}

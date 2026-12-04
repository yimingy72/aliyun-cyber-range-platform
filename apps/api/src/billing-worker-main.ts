import { readRecoveredKeys, waitForCloudTakeover } from '@aliyun-cyber-range/database/backup-runtime';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BillingReconciliationService } from './admin/billing-reconciliation.service';
async function bootstrap() {
  readRecoveredKeys();
  await waitForCloudTakeover();
  process.env.BILLING_SYNC_INTERVAL_MS = '0';
  const app = await NestFactory.createApplicationContext(AppModule);
  await app.get(BillingReconciliationService).runLoop();
}
void bootstrap();

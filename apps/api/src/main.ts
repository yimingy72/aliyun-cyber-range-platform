import { cloudExecutionHeld, readRecoveredKeys } from '@aliyun-cyber-range/database/backup-runtime';
import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module';
import { configureApp } from './bootstrap/configure-app';
import { RecoveryStandbyGuard } from './bootstrap/recovery-standby.guard';

async function bootstrap() {
  readRecoveredKeys();
  const app = await NestFactory.create(AppModule);
  if (cloudExecutionHeld()) app.useGlobalGuards(new RecoveryStandbyGuard());
  configureApp(app);
  await app.init();
  await app.listen(process.env.API_PORT ?? 3001);
}

void bootstrap();

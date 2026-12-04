import { cloudExecutionHeld, readRecoveredKeys } from '@aliyun-cyber-range/database/backup-runtime';
import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module';
import { configureApp } from './bootstrap/configure-app';
import { RecoveryStandbyGuard } from './bootstrap/recovery-standby.guard';
import { OidcAdminBootstrapService } from './oidc-admin-bootstrap.service';

async function bootstrap() {
  readRecoveredKeys();
  const app = await NestFactory.create(AppModule);
  if (cloudExecutionHeld()) app.useGlobalGuards(new RecoveryStandbyGuard());
  configureApp(app);
  await app.init();
  if (process.env.PLATFORM_AUTH_MODE !== 'keycloak') await app.get(OidcAdminBootstrapService).initialize();
  await app.listen(process.env.API_PORT ?? 3001);
}

void bootstrap();

import type { Server } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { ensureSelectiveHttpUpgradePolicy } from './http-upgrade-policy';
import { resolveNestCorsOrigin } from '../config/platform-public-url';

export function configureApp(app: INestApplication) {
  ensureSelectiveHttpUpgradePolicy(app.getHttpServer?.() as Server | undefined);
  // Compiled topologies carry the graph, scripts and provision specs together.
  (app as NestExpressApplication).useBodyParser('json', { limit: 8 * 1024 * 1024 });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.enableCors({
    origin: resolveNestCorsOrigin(),
    credentials: true,
    maxAge: 600,
    allowedHeaders: ['authorization', 'content-type', 'cache-control', 'x-cloud-workspace-id', 'x-request-id', 'x-idempotency-key', 'idempotency-key', 'x-confirmation-id', 'x-operation-confirmation-id', 'x-upload-session-token'],
  });
}

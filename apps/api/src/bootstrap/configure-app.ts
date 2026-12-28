import type { Server } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { ensureSelectiveHttpUpgradePolicy } from './http-upgrade-policy';
import { resolveNestCorsOrigin } from '../config/platform-public-url';

export function configureApp(app: INestApplication) {
  ensureSelectiveHttpUpgradePolicy(app.getHttpServer?.() as Server | undefined);
  const expressApp = app as NestExpressApplication;
  // Enforce case-sensitive routing so mixed-case paths (e.g. /Internal/...) cannot bypass reverse-proxy rules.
  expressApp.set?.('case sensitive routing', true);
  // Trust loopback, link-local, and RFC1918/ULA private reverse-proxy hops (e.g. Caddy on Docker bridge)
  // so req.ip reflects the real client IP without allowing arbitrary public clients to spoof X-Forwarded-For.
  expressApp.set?.('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
  // Compiled topologies carry the graph, scripts and provision specs together.
  expressApp.useBodyParser('json', { limit: 8 * 1024 * 1024 });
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

import { createSign, generateKeyPairSync } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { TestingModuleBuilder } from '@nestjs/testing';
import { OidcJwtVerifier } from '../../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../../src/admin/oidc-principal-resolver';
import { PrismaService } from '../../src/database/prisma.service';

export const TEST_OIDC_ISSUER = 'https://test-issuer.example/realms/cyber-range';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
type TestClaims = { issuer: string; subject: string; audience: string[] };
const b64 = (v: Record<string, unknown>) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');

export function overrideTestOidc(moduleBuilder: TestingModuleBuilder, prisma?: PrismaService) {
  moduleBuilder
    .overrideProvider(OidcJwtVerifier)
    .useValue({ verifyAccessToken: async (token: string): Promise<TestClaims> => decodeTestToken(token) });
  if (prisma)
    moduleBuilder
      .overrideProvider(OidcPrincipalResolver)
      .useValue(new OidcPrincipalResolver(prisma, undefined));
  return moduleBuilder;
}

export async function loginAsStubUser(prisma: PrismaService, username: string) {
  let user = await prisma.platformUser.findFirst({ where: { username } });
  if (!user && username === process.env.ADMIN_USERNAME?.trim()) {
    user = await prisma.platformUser.create({
      data: {
        id: username,
        username,
        loginUsername: username,
        passwordHash: 'unused',
        role: 'admin',
        status: 'active',
        isPlatformManager: true,
      },
    });
  }
  if (!user) throw new Error(`Platform user not found: ${username}`);
  const subject = `${user.id}-oidc`;
  await prisma.platformUser.update({
    where: { id: user.id },
    data: { oidcIssuer: TEST_OIDC_ISSUER, oidcSubject: subject },
  });
  return createTestAccessToken(subject);
}

export async function loginAsPrismaUser(app: INestApplication, username: string) {
  const user = await app
    .get(PrismaService)
    .platformUser.findFirst({ where: { OR: [{ loginUsername: username }, { username }] } });
  if (!user?.oidcSubject || user.oidcIssuer !== TEST_OIDC_ISSUER)
    throw new Error(`Test OIDC identity not bound: ${username}`);
  return createTestAccessToken(user.oidcSubject);
}

export function createTestAccessToken(subject: string) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })}.${b64({ iss: TEST_OIDC_ISSUER, sub: subject, aud: 'platform-api', exp: now + 3600, iat: now })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(body);
  signer.end();
  return `${body}.${signer.sign(privateKey).toString('base64url')}`;
}

function decodeTestToken(token: string): TestClaims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('OIDC token is malformed');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
    iss?: string;
    sub?: string;
    aud?: string | string[];
  };
  if (payload.iss !== TEST_OIDC_ISSUER || !payload.sub)
    throw new Error('OIDC token issuer or subject is invalid');
  return {
    issuer: payload.iss,
    subject: payload.sub,
    audience: Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [],
  };
}

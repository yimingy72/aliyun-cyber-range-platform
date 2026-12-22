import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, HttpException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude, accountAccessIssue, type AccountAccessSnapshot } from '@aliyun-cyber-range/database/account-lifecycle';

import { OidcPrincipalResolver } from '../admin/oidc-principal-resolver';
import { OidcJwtVerifier } from '../admin/oidc-jwt-verifier';
import { KeycloakIdentityService } from '../auth/keycloak-identity.service';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { platformRbacMode } from '../authorization/permission-catalog';
import { PrismaService } from '../database/prisma.service';
import { resolveOidcIssuer } from '../config/platform-public-url';
import { normalizeLearnerUsername } from './learner-identity';

const TTL_MS = 2 * 60_000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const rejected = () => new UnauthorizedException('登录上下文无效或账号、班级状态已变化，请重新选择班级登录。');

@Injectable()
export class LearnerAuthService {
  constructor(private readonly prisma: PrismaService, private readonly verifier: OidcJwtVerifier,
    private readonly identity: KeycloakIdentityService, private readonly resolver: OidcPrincipalResolver) {}

  async classes(username: unknown, remoteAddress: string) {
    this.enabled();
    const normalized = normalizeLearnerUsername(username);
    return runInSystemCloudWorkspaceScope(async () => {
      await this.rateLimit(remoteAddress, normalized);
      const now = new Date();
      const rows = await this.prisma.classEnrollment.findMany({
        where: { removedAt: null, legacyReviewRequired: false, normalizedUsername: normalized,
          user: { lifecycleType: 'class_managed', status: 'active', accessBlockReasons: { isEmpty: true } },
          class: { deletedAt: null, expiresAt: { gt: now }, cloudWorkspace: { archivedAt: null, isReadOnly: false, accountUid: { not: null } } } },
        include: { class: { select: { id: true, name: true, code: true } } }, orderBy: { classId: 'asc' }, take: 10,
      });
      return { classes: rows.map(row => row.class) };
    });
  }

  async keycloakBrowser(secret: string, input: { username?: unknown; classId?: unknown; state?: unknown; codeChallenge?: unknown; address?: unknown; staffSubject?: unknown; binding?: unknown }) {
    const key = browserClientSecret();
    if (!key || !equal(hash(secret), hash(key))) throw rejected();
    const address = typeof input.address === 'string' && input.address.length <= 128 ? input.address : 'unknown';
    if (input.classId === undefined) {
      const staffSubject = typeof input.staffSubject === 'string' && input.staffSubject.length <= 256 ? input.staffSubject : '';
      if (platformRbacMode() !== 'enforce') return { classes: [], staff: Boolean(staffSubject) };
      const classes = await this.browserClassOptions(input.username, address).catch(error => {
        if (error instanceof BadRequestException) return [];
        throw error;
      });
      const issuer = resolveOidcIssuer();
      const staff = Boolean(staffSubject && issuer && await runInSystemCloudWorkspaceScope(() => this.prisma.platformUser.findFirst({
        where: { oidcIssuer: issuer, oidcSubject: staffSubject, lifecycleType: 'staff' },
        select: { id: true },
      })));
      return { classes, staff };
    }
    const result = await this.createContextRecord(input, address, { key, binding: text(input.binding, 512) });
    return { subject: result.subject };
  }

  private async browserClassOptions(username: unknown, address: string) {
    const normalized = normalizeLearnerUsername(username);
    return runInSystemCloudWorkspaceScope(async () => {
      await this.rateLimit(address, normalized);
      const rows = await this.prisma.classEnrollment.findMany({
        where: { removedAt: null, legacyReviewRequired: false, normalizedUsername: normalized,
          user: { lifecycleType: 'class_managed' }, class: { deletedAt: null } },
        select: { id: true, aliasVersion: true, user: { select: { lifecycleVersion: true } },
          class: { select: { id: true, name: true, code: true, lifecycleVersion: true } } },
        orderBy: { classId: 'asc' }, take: 10,
      });
      return rows.map(row => ({ id: row.class.id, name: row.class.name, code: row.class.code,
        binding: choiceBinding(row.id, row.aliasVersion, row.user.lifecycleVersion, row.class.lifecycleVersion) }));
    });
  }

  async createContext(input: { username?: unknown; classId?: unknown; state?: unknown; codeChallenge?: unknown }, remoteAddress: string) {
    const { contextId, loginHint, expiresAt } = await this.createContextRecord(input, remoteAddress);
    return { contextId, loginHint, expiresAt };
  }

  private async createContextRecord(input: { username?: unknown; classId?: unknown; state?: unknown; codeChallenge?: unknown }, remoteAddress: string, browser?: { key: string; binding: string }) {
    this.enabled();
    const normalized = normalizeLearnerUsername(input.username);
    const classId = text(input.classId, 192);
    const state = text(input.state, 256);
    const codeChallenge = text(input.codeChallenge, 43);
    if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) || !/^[A-Za-z0-9._~-]{32,256}$/.test(state)) {
      throw new BadRequestException('登录 state 或 PKCE challenge 无效。');
    }
    return runInSystemCloudWorkspaceScope(async () => {
      await this.rateLimit(remoteAddress, normalized);
      return this.prisma.$transaction(async tx => {
        await lockAuthorization(tx);
        const row = await tx.classEnrollment.findFirst({ where: { classId, normalizedUsername: normalized, removedAt: null, legacyReviewRequired: false },
          include: { user: { include: accountAccessInclude } } });
        if (!row) throw rejected();
        const account = row.user;
        await this.assertEligible(tx, account);
        const currentEnrollment = account.classEnrollments.find(item => item.id === row.id && item.classId === classId);
        if (!currentEnrollment) throw rejected();
        const currentClass = currentEnrollment.class;
        if (browser && !equal(browser.binding, choiceBinding(row.id, row.aliasVersion, account.lifecycleVersion, currentClass.lifecycleVersion))) throw rejected();
        const contextId = browser ? browserContextId(browser.key, state, codeChallenge) : randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + TTL_MS);
        const data = {
          tokenHash: hash(contextId), stateHash: hash(state), codeChallenge, userId: account.id,
          classId, enrollmentId: row.id, normalizedUsername: normalized, aliasVersion: row.aliasVersion, accountVersion: account.lifecycleVersion,
          classVersion: currentClass.lifecycleVersion, issuer: account.oidcIssuer!, subject: account.oidcSubject!, expiresAt,
        };
        if (browser) {
          const existing = await tx.learnerLoginContext.findUnique({ where: { tokenHash: data.tokenHash }, select: { consumedAt: true } });
          if (existing?.consumedAt) throw rejected();
          await tx.learnerLoginContext.upsert({ where: { tokenHash: data.tokenHash }, create: data, update: data });
        } else {
          await tx.learnerLoginContext.create({ data });
        }
        return { contextId, loginHint: account.loginUsername, subject: account.oidcSubject!, expiresAt: expiresAt.toISOString() };
      });
    });
  }

  async complete(token: string, input: { contextId?: unknown; state?: unknown; codeVerifier?: unknown; browser?: unknown }) {
    const claims = await this.verifier.verifyAccessToken(token);
    if (claims.authorizedParty !== (process.env.OIDC_UNIFIED_CLIENT_ID?.trim() || 'cyber-range')
      || !claims.scopes?.includes('openid') || claims.scopes.includes('mcp-access')) throw rejected();
    if (input.browser === true) {
      const key = browserClientSecret();
      const state = text(input.state, 256);
      const verifier = text(input.codeVerifier, 128);
      if (!key || input.contextId !== undefined || !claims.scopes.includes('web-access')
        || !/^[A-Za-z0-9._~-]{32,256}$/.test(state) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw rejected();
      const account = await runInSystemCloudWorkspaceScope(() => this.prisma.platformUser.findFirst({
        where: { oidcIssuer: claims.issuer, oidcSubject: claims.subject }, select: { lifecycleType: true },
      }));
      input = account?.lifecycleType === 'class_managed' ? {
        contextId: browserContextId(key, state, createHash('sha256').update(verifier).digest('base64url')), state, codeVerifier: verifier,
      } : {};
    }
    if (input.contextId === undefined && input.state === undefined && input.codeVerifier === undefined) {
      const resolved = await this.resolver.resolve({ issuer: claims.issuer, subject: claims.subject }, token);
      return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
        await lockAuthorization(tx);
        const account = await tx.platformUser.findUnique({ where: { id: resolved.id }, include: accountAccessInclude });
        if (!account || account.lifecycleType !== 'staff' || accountAccessIssue(account)) throw rejected();
        return { ok: true as const };
      }));
    }
    this.enabled();
    const contextId = text(input.contextId, 43);
    const state = text(input.state, 256);
    const codeVerifier = text(input.codeVerifier, 128);
    if (!/^[A-Za-z0-9_-]{43}$/.test(contextId) || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) throw rejected();
    await this.identity.confirmActive(claims.subject, token);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      const tokenHash = hash(contextId);
      await tx.$queryRaw`SELECT "tokenHash" FROM "LearnerLoginContext" WHERE "tokenHash" = ${tokenHash} FOR UPDATE`;
      const context = await tx.learnerLoginContext.findUnique({ where: { tokenHash } });
      if (!context || context.consumedAt || context.expiresAt <= new Date() || context.issuer !== claims.issuer || context.subject !== claims.subject
        || !equal(context.stateHash, hash(state))
        || !equal(context.codeChallenge, createHash('sha256').update(codeVerifier).digest('base64url'))) throw rejected();
      await tx.$queryRaw`SELECT id FROM "PlatformUser" WHERE id = ${context.userId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "TeachingClass" WHERE id = ${context.classId} FOR UPDATE`;
      const account = await tx.platformUser.findUnique({ where: { id: context.userId }, include: accountAccessInclude });
      await this.assertEligible(tx, account);
      const enrollment = account!.classEnrollments.find(item => item.id === context.enrollmentId && item.classId === context.classId);
      if (!enrollment || account!.oidcIssuer !== claims.issuer || account!.oidcSubject !== claims.subject || account!.lifecycleVersion !== context.accountVersion
        || enrollment.classId !== context.classId || enrollment.normalizedUsername !== context.normalizedUsername
        || enrollment.id !== context.enrollmentId || enrollment.aliasVersion !== context.aliasVersion || enrollment.class.lifecycleVersion !== context.classVersion) throw rejected();
      const consumed = await tx.$executeRaw`UPDATE "LearnerLoginContext" SET "consumedAt" = clock_timestamp()
        WHERE "tokenHash" = ${tokenHash} AND "consumedAt" IS NULL AND "expiresAt" > clock_timestamp()
        AND EXISTS (SELECT 1 FROM "TeachingClass" WHERE id = ${context.classId} AND "expiresAt" > clock_timestamp() AND "deletedAt" IS NULL)`;
      if (consumed !== 1) throw rejected();
      return { ok: true as const };
    }));
  }

  private async assertEligible(db: Prisma.TransactionClient, account: AccountAccessSnapshot | null) {
    if (!account || account.lifecycleType !== 'class_managed' || accountAccessIssue(account) || !account.oidcIssuer || !account.oidcSubject
      || account.oidcIssuer !== resolveOidcIssuer()
      || await db.identityProvisioning.count({ where: { platformUserId: account.id, NOT: { phase: 'completed' } } })
      || !await db.userRoleAssignment.count({ where: { userId: account.id, status: 'active' } })) throw rejected();
  }

  private enabled() {
    if (platformRbacMode() !== 'enforce') throw new UnauthorizedException('班级登录尚未开放。');
  }

  private async rateLimit(address: string, username: string) {
    const minute = Math.floor(Date.now() / 60_000);
    await this.prisma.learnerAuthRateLimit.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    await this.prisma.learnerLoginContext.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    for (const [kind, value, limit] of [['ip', address, 300], ['username', username, 60]] as const) {
      const bucket = await this.prisma.learnerAuthRateLimit.upsert({ where: { key: hash(`${kind}:${minute}:${value}`) },
        create: { key: hash(`${kind}:${minute}:${value}`), count: 1, expiresAt: new Date((minute + 2) * 60_000) }, update: { count: { increment: 1 } } });
      if (bucket.count > limit) throw new HttpException('查询过于频繁，请稍后再试。', 429);
    }
  }
}

function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value || value.length > max) throw new BadRequestException('登录参数无效。');
  return value;
}
function equal(left: string, right: string) {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}
function browserClientSecret() {
  return process.env.OIDC_UNIFIED_CLIENT_SECRET?.trim();
}
function browserContextId(key: string, state: string, challenge: string) {
  return createHmac('sha256', key).update(`keycloak-browser:${state}:${challenge}`).digest('base64url');
}
function choiceBinding(enrollmentId: string, aliasVersion: number, accountVersion: number, classVersion: number) {
  return hash(JSON.stringify([enrollmentId, aliasVersion, accountVersion, classVersion]));
}

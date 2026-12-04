import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { BadRequestException, ConflictException, HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import type { KeycloakIdentityService } from '../auth/keycloak-identity.service';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { recordPlatformAudit } from '../authorization/platform-audit';
import type { PrismaService } from '../database/prisma.service';
import { latestPasswordOperation } from './saved-password-record';

export async function changeOwnPassword(prisma: PrismaService, identity: KeycloakIdentityService,
  request: AuthenticatedPlatformRequest, authorization: string, currentPassword: string, newPassword: string) {
  const userId = request.adminUser.id;
  const expectedIdentity = request.authContext.oidcIdentity;
  async function currentAccount(tx: Prisma.TransactionClient) {
    const user = await tx.platformUser.findUnique({ where: { id: userId }, include: accountAccessInclude });
    if (!user || !expectedIdentity || user.oidcIssuer !== expectedIdentity.issuer
      || user.oidcSubject !== expectedIdentity.subject || accountAccessIssue(user)) {
      throw new UnauthorizedException('当前账号已失效，请重新登录。');
    }
    if (user.identityActiveOperationId) throw new ConflictException('账号操作尚未完成，请稍后重试。');
    return user;
  }
  return runInSystemCloudWorkspaceScope(async () => {
    const rejection = await prisma.$transaction(async tx => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`self-password:${userId}`}, 0)) AS acquired
      `;
      if (!lock?.acquired) throw new ConflictException('正在处理此前的密码修改，请稍后再试。');

      // Hide prior password material before contacting Keycloak so an unknown outcome cannot expose it.
      const reservation = await prisma.$transaction(async reserve => {
        await lockAuthorization(reserve);
        const account = await currentAccount(reserve);
        const saved = await latestPasswordOperation(reserve, account);
        if (saved?.savedEncryptedCredential || saved?.encryptedCredential) {
          await reserve.identityAccountOperation.update({ where: { id: saved.id }, data: {
            savedEncryptedCredential: null, encryptedCredential: null,
          } });
        }
        const updated = await reserve.platformUser.update({ where: { id: userId }, data: { credentialVersion: { increment: 1 } } });
        return { saved, previousVersion: account.credentialVersion, reservedVersion: updated.credentialVersion };
      });

      const definiteRejection = await prisma.$transaction(async verify => {
        await verify.$queryRaw`SELECT id FROM "PlatformUser" WHERE id = ${userId} FOR UPDATE`;
        const account = await currentAccount(verify);
        if (account.credentialVersion !== reservation.reservedVersion) throw new ConflictException('账号密码操作已变化，请重新核对。');
        try {
          await identity.changeOwnPassword(authorization, currentPassword, newPassword);
        } catch (error) {
          if (error instanceof BadRequestException || error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) return error;
          throw error;
        }
        await recordPlatformAudit(verify, request, 'platform_account_self_password_changed', userId, { result: 'completed' }, 'platform_account');
        return null;
      }, { timeout: 20000 });
      if (!definiteRejection) return null;

      await lockAuthorization(tx);
      const account = await currentAccount(tx);
      if (account.credentialVersion !== reservation.reservedVersion) return definiteRejection;
      const { saved } = reservation;
      if (saved?.savedEncryptedCredential || saved?.encryptedCredential) {
        await tx.identityAccountOperation.update({ where: { id: saved.id }, data: {
          savedEncryptedCredential: saved.savedEncryptedCredential, encryptedCredential: saved.encryptedCredential,
        } });
      }
      await tx.platformUser.update({ where: { id: userId }, data: { credentialVersion: reservation.previousVersion } });
      return definiteRejection;
    }, { timeout: 35000 });
    if (rejection) throw rejection;
  });
}

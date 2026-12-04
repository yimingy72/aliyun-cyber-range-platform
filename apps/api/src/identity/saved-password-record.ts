import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { decryptIdentityCredential, encryptIdentityCredential } from './identity-credential';

const passwordTypes = ['create', 'password', 'learner_create', 'learner_password'];
const settledStates = ['completed', 'failed', 'superseded'];
type PasswordAccount = { id: string; oidcIssuer: string | null; oidcSubject: string | null; credentialVersion: number; identityActiveOperationId?: string | null };

export function savedPasswordData(operation: IdentityAccountOperation, password: string, subject = operation.externalSubject, now = new Date()) {
  if (!subject) throw new ConflictException('账号密码的稳定身份尚未确认。');
  return { savedEncryptedCredential: encryptIdentityCredential(savedPasswordContext(operation, subject), password), passwordSetAt: now };
}

export function hasReadablePassword(operation: IdentityAccountOperation, account: PasswordAccount, now = new Date()) {
  if (operation.state !== 'completed' || account.identityActiveOperationId || !passwordTypes.includes(operation.type)
    || operation.targetUserId !== account.id || operation.issuer !== account.oidcIssuer || operation.externalSubject !== account.oidcSubject) return false;
  return Boolean(operation.savedEncryptedCredential || operation.encryptedCredential && !operation.credentialClaimedAt
    && operation.credentialExpiresAt && operation.credentialExpiresAt > now && operation.credentialVersion === account.credentialVersion
    && (!operation.credentialMaterialExpiresAt || operation.credentialReadyAt));
}

export async function latestPasswordOperation(tx: Prisma.TransactionClient, account: PasswordAccount) {
  return tx.identityAccountOperation.findFirst({ where: { targetUserId: account.id, issuer: account.oidcIssuer ?? '', externalSubject: account.oidcSubject,
    type: { in: passwordTypes }, OR: [{ passwordSetAt: { not: null } }, { state: 'completed', credentialVersion: { gt: 0 } }] },
    orderBy: [{ credentialVersion: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] });
}

export async function assertCurrentPasswordOperation(tx: Prisma.TransactionClient, operation: IdentityAccountOperation, account: PasswordAccount) {
  if (account.identityActiveOperationId || await tx.identityAccountOperation.count({ where: { targetUserId: account.id, state: { notIn: settledStates } } })) {
    throw new ConflictException({ code: 'PASSWORD_OPERATION_PENDING', message: '账号操作尚未完成或结果待核验，请先查询原操作。' });
  }
  const latest = await latestPasswordOperation(tx, account);
  if (latest?.id !== operation.id || !hasReadablePassword(operation, account)) throw passwordUnavailable();
}

export async function readSavedPassword(tx: Prisma.TransactionClient, operation: IdentityAccountOperation, account: PasswordAccount, legacyContext: string) {
  await assertCurrentPasswordOperation(tx, operation, account);
  let encrypted = operation.savedEncryptedCredential;
  if (!encrypted) {
    // Only material still readable under the previous contract can be preserved.
    try {
      const password = decryptIdentityCredential(legacyContext, operation.encryptedCredential!);
      encrypted = encryptIdentityCredential(savedPasswordContext(operation), password);
    } catch {
      throw new ServiceUnavailableException({ code: 'PASSWORD_RECORD_UNREADABLE', message: '已保存的密码暂时无法读取，请联系管理员核验或稍后重试。' });
    }
    await tx.identityAccountOperation.update({ where: { id: operation.id }, data: { savedEncryptedCredential: encrypted, encryptedCredential: null } });
  }
  try {
    return decryptIdentityCredential(savedPasswordContext(operation), encrypted);
  } catch {
    throw new ServiceUnavailableException({ code: 'PASSWORD_RECORD_UNREADABLE', message: '已保存的密码暂时无法读取，请联系管理员核验或稍后重试。' });
  }
}

export async function clearOlderSavedPasswords(tx: Prisma.TransactionClient, operation: IdentityAccountOperation) {
  if (!operation.credentialVersion) return;
  await tx.identityAccountOperation.updateMany({ where: { targetUserId: operation.targetUserId, id: { not: operation.id }, credentialVersion: { lt: operation.credentialVersion }, savedEncryptedCredential: { not: null } },
    data: { savedEncryptedCredential: null } });
}

export function passwordUnavailable() {
  return new ConflictException({ code: 'PASSWORD_RECORD_UNAVAILABLE', message: '没有可显示的最近设置密码记录，历史已清除的密码无法读取。可按需明确重置密码。' });
}

function savedPasswordContext(operation: IdentityAccountOperation, subject = operation.externalSubject) {
  return JSON.stringify({ purpose: 'platform-set-password:v1', operationId: operation.id, userId: operation.targetUserId,
    issuer: operation.issuer, subject, credentialVersion: operation.credentialVersion });
}

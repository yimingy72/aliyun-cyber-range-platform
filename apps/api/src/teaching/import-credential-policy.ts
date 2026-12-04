import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { ordinaryLearnerIssue } from './learner-account-policy';
import { hasReadablePassword } from '../identity/saved-password-record';
export const importLearnerInclude = { ...accountAccessInclude, roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true } satisfies Prisma.PlatformUserInclude;
export type ImportLearner = Prisma.PlatformUserGetPayload<{ include: typeof importLearnerInclude }>;
export const importCredentialRelations = { credentialRecoveries: { include: { operation: true }, orderBy: [{ recovery: { createdAt: 'desc' as const } }, { operationId: 'desc' as const }] } } satisfies Prisma.ImportRowInclude;
export function latestImportCredentialOperation(row: { identityOperation: IdentityAccountOperation | null; credentialRecoveries: { operation: IdentityAccountOperation }[] }) {
  return row.credentialRecoveries.find(item => item.operation.state !== 'superseded')?.operation ?? row.identityOperation;
}
export function importCredentialAvailable(op: IdentityAccountOperation, user: ImportLearner | undefined, _actorId: string, classId: string, now = new Date()) {
  return Boolean(user && hasReadablePassword(op, user, now) && !accountAccessIssue(user) && !ordinaryLearnerIssue(user)
    && user.classEnrollments[0]?.classId === classId);
}
export async function currentImportDeliveryRow(tx: Prisma.TransactionClient, op: IdentityAccountOperation) {
  const row = await tx.importRow.findFirst({ where: { OR: [{ identityOperationId: op.id }, { credentialRecoveries: { some: { operationId: op.id } } }] },
    include: { identityOperation: true, ...importCredentialRelations } });
  return { rowId: row?.id ?? null, current: !row || latestImportCredentialOperation(row)?.id === op.id };
}

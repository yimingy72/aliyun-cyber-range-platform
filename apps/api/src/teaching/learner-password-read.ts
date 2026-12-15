import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import type { PlatformAccessService } from '../authorization/platform-access.service';
import { recordPlatformAudit } from '../authorization/platform-audit';
import { provisioningBlocksAccess } from '../identity/import-policy';
import type { KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { assertCurrentPasswordOperation, latestPasswordOperation, passwordUnavailable, readSavedPassword } from '../identity/saved-password-record';
import { ordinaryLearnerIssue } from './learner-account-policy';

export const learnerPasswordInclude = { ...accountAccessInclude, roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true } satisfies Prisma.PlatformUserInclude;
type Dependencies = { access: PlatformAccessService; directory: KeycloakAccountProvisioner };
type ReadContext = { workspaceId?: string; classId?: string; operationId?: string };

export async function learnerPasswordReadScope(tx: Prisma.TransactionClient, access: PlatformAccessService,
  request: AuthenticatedPlatformRequest, userId: string, context: ReadContext) {
  const actor = await tx.platformUser.findUnique({ where: { id: request.adminUser.id }, include: accountAccessInclude });
  const provisioning = await tx.identityProvisioning.findFirst({ where: { platformUserId: request.adminUser.id, NOT: { phase: 'completed' } }, select: { phase: true } });
  if (!actor || !hasCurrentOidcIdentity(actor) || accountAccessIssue(actor) || provisioningBlocksAccess(provisioning?.phase ?? null)) throw new ForbiddenException('执行者身份不可用。');
  const { user, enrollment, enrollments } = await learnerPasswordTarget(tx, userId, context);
  const candidates = context.classId ? [enrollment] : enrollments;
  let allowed = false;
  let visible = false;
  let matched = enrollment;
  for (const item of candidates) {
    const decision = await access.teaching(request.adminUser, 'teaching.learner.password.read', user.cloudWorkspaceId!, item.classId, tx);
    const inScope = decision.platformAdmin || (decision.member && actor.cloudWorkspaceId === user.cloudWorkspaceId
      && (decision.workspaceWide || Boolean(await tx.classTeacher.count({ where: { userId: actor.id, classId: item.classId } }))));
    if (inScope) {
      visible = true;
      if (decision.ok) { allowed = true; matched = item; break; }
    }
  }
  if (!visible) throw new NotFoundException('学员不在当前可读取范围。');
  if (ordinaryLearnerIssue(user)) throw passwordUnavailable();
  return { actor, user, enrollment: matched, allowed };
}

export async function learnerPasswordTarget(tx: Prisma.TransactionClient, userId: string, context: ReadContext) {
  const user = await tx.platformUser.findUnique({ where: { id: userId }, include: learnerPasswordInclude });
  const active = (user?.classEnrollments ?? []).filter(item => !item.removedAt && !item.legacyReviewRequired && Boolean(item.username)
    && !item.class.deletedAt && Boolean(item.class.cloudWorkspace) && !item.class.cloudWorkspace!.archivedAt);
  const enrollments = context.classId ? active.filter(item => item.classId === context.classId) : active;
  const now = new Date();
  const enrollment = enrollments.find(item => item.class.expiresAt && item.class.expiresAt > now) ?? enrollments[0];
  const username = enrollment?.username;
  if (!user || user.accountDeletedAt || user.lifecycleType !== 'class_managed' || !enrollment || !username || !user.cloudWorkspaceId) {
    throw new NotFoundException('学员不在当前可读取范围。');
  }
  if (context.workspaceId !== undefined && context.workspaceId !== user.cloudWorkspaceId) throw new NotFoundException('学员不在当前可读取范围。');
  return { user, enrollment, enrollments, username };
}

type PasswordTarget = Awaited<ReturnType<typeof learnerPasswordTarget>>;

export async function assertLearnerPasswordIdentity(directory: KeycloakAccountProvisioner, user: {
  oidcSubject: string | null; loginUsername: string;
}) {
  const external = await directory.learnerIdentity(user.oidcSubject!);
  if (!external.enabled || external.protectedIdentity || external.username !== user.loginUsername) throw passwordUnavailable();
}

export function readLearnerSavedPassword(tx: Prisma.TransactionClient, operation: IdentityAccountOperation, user: PasswordTarget['user']) {
  const expiresAt = operation.credentialExpiresAt?.toISOString();
  const legacyContext = !expiresAt ? '' : JSON.stringify({ operationId: operation.id, userId: user.id, purpose: operation.type,
    version: operation.type === 'learner_create' ? 1 : operation.credentialVersion, expiresAt });
  return readSavedPassword(tx, operation, user, legacyContext);
}

export async function assertLearnerPasswordCurrent(tx: Prisma.TransactionClient, user: PasswordTarget['user'], expectedOperationId?: string) {
  const operation = await latestPasswordOperation(tx, user);
  if (!operation || expectedOperationId && expectedOperationId !== operation.id) throw passwordUnavailable();
  await assertCurrentPasswordOperation(tx, operation, user);
  if (accountAccessIssue(user)) throw passwordUnavailable();
  return operation;
}

export async function readLearnerPassword(tx: Prisma.TransactionClient, dependencies: Dependencies, request: AuthenticatedPlatformRequest,
  userId: string, context: ReadContext = {}) {
  const scope = await learnerPasswordReadScope(tx, dependencies.access, request, userId, context);
  if (!scope.allowed) throw passwordReadForbidden();
  const operation = await assertLearnerPasswordCurrent(tx, scope.user, context.operationId);
  const actorIdentity = await dependencies.directory.getUser(scope.actor.oidcSubject!);
  if (!actorIdentity.enabled || actorIdentity.username !== scope.actor.loginUsername) throw new ForbiddenException('执行者目录身份已停用或变化。');
  await assertLearnerPasswordIdentity(dependencies.directory, scope.user);
  const password = await readLearnerSavedPassword(tx, operation, scope.user);
  const currentActorIdentity = await dependencies.directory.getUser(scope.actor.oidcSubject!);
  if (!currentActorIdentity.enabled || currentActorIdentity.username !== scope.actor.loginUsername) throw new ForbiddenException('执行者目录身份已停用或变化。');
  const current = await learnerPasswordReadScope(tx, dependencies.access, request, userId, context);
  if (!current.allowed) throw passwordReadForbidden();
  const currentOperation = await assertLearnerPasswordCurrent(tx, current.user, operation.id);
  await recordPlatformAudit(tx, request, 'teaching_learner_password_read', userId,
    { operationId: operation.id, classId: current.enrollment.classId, settingActorUserId: operation.actorUserId }, 'teaching_learner');
  return { operationId: operation.id, userId, username: current.enrollment.username!, classId: current.enrollment.classId,
    className: current.enrollment.class.name, classCode: current.enrollment.class.code, password,
    passwordSetAt: currentOperation.passwordSetAt, passwordMeaning: 'platform_last_set' as const };
}

export function passwordReadForbidden() {
  return new ForbiddenException({ code: 'PASSWORD_READ_FORBIDDEN', message: '当前没有查看普通学员保存密码的功能权限，请联系管理员调整授权。' });
}

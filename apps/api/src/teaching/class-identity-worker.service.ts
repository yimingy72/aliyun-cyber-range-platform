import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { accountAccessInclude, type AccountAccessSnapshot } from '@aliyun-cyber-range/database/account-lifecycle';
import type { ClassIdentityOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { hasCurrentOidcIdentity, lockAuthorization } from '../authorization/authorization-invariants';
import { platformRbacMode } from '../authorization/permission-catalog';
import { hasPermission, type AccessGrant } from '../authorization/platform-access';
import { PrismaService } from '../database/prisma.service';
import { KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { classBlockReason, currentClassIssue, isClassBlock, nonClassBlocks } from './class-lifecycle-policy';

const terminal = ['completed', 'superseded', 'blocked'];
@Injectable()
export class ClassIdentityWorkerService {
  private readonly logger = new Logger(ClassIdentityWorkerService.name);
  private stopping = false;
  constructor(private readonly prisma: PrismaService, private readonly directory: KeycloakAccountProvisioner) {}
  async runLoop() {
    while (!this.stopping) {
      try { await this.runOnce(); } catch { this.logger.warn('班级身份同步暂时失败，将按持久记录重试。'); }
      await new Promise(resolve => setTimeout(resolve, bounded(process.env.CLASS_IDENTITY_POLL_MS, 5000, 250, 60000)));
    }
  }
  onModuleDestroy() { this.stopping = true; }
  async runOnce() {
    if (platformRbacMode() !== 'enforce') return;
    await runInSystemCloudWorkspaceScope(async () => {
      // A cursor keeps expired users from starving later pages during an identity-service outage.
      let cursor: string | undefined;
      for (;;) {
        const users = await this.prisma.platformUser.findMany({ where: { lifecycleType: 'class_managed', accountDeletedAt: null, OR: [
          { accessBlockReasons: { isEmpty: false } }, { classDisabledByOperationId: { not: null } },
          { classEnrollments: { none: { removedAt: null, legacyReviewRequired: false } } },
          { classEnrollments: { some: { removedAt: null, class: { OR: [{ expiresAt: { lte: new Date() } }, { deletedAt: { not: null } }] } } } },
        ] }, orderBy: { id: 'asc' },
          take: 100, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true } });
        if (!users.length) break;
        for (const user of users) await this.reconcileUser(user.id);
        cursor = users[users.length - 1].id;
        if (users.length < 100) break;
      }
      const operations = await this.prisma.classIdentityOperation.findMany({ where: { state: { notIn: terminal },
        AND: [{ OR: [{ retryAt: null }, { retryAt: { lte: new Date() } }] }, { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: new Date() } }] }] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50 });
      for (const operation of operations) await this.execute(operation.id);
    });
  }

  async reconcileUser(userId: string, db?: Prisma.TransactionClient) {
    if (platformRbacMode() !== 'enforce') return;
    const reconcile = async (tx: Prisma.TransactionClient) => {
      const user = await tx.platformUser.findUnique({ where: { id: userId }, include: accountAccessInclude });
      if (!user || user.accountDeletedAt || user.accessBlockReasons.includes('account_delete_pending') || user.lifecycleType !== 'class_managed' || !hasCurrentOidcIdentity(user)) return;
      const issue = currentClassIssue(user);
      const enrollment = user.classEnrollments[0] ?? await tx.classEnrollment.findFirst({
        where: { userId, legacyReviewRequired: false }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: { class: true },
      });
      const canFreeze = issue === 'class_expired' || issue === 'class_unassigned';
      if (issue && !canFreeze) return;
      // A reason must not depend on the account version that adding that same reason increments.
      const currentReason = canFreeze ? classBlockReason(issue, enrollment?.classId ?? 'none', enrollment?.id ?? 'none', enrollment?.class.lifecycleVersion ?? 0) : null;
      let reasons = user.accessBlockReasons;
      if (currentReason && !reasons.includes(currentReason)) {
        reasons = [...new Set([...nonClassBlocks(reasons), currentReason])];
        await tx.platformUser.update({ where: { id: userId }, data: { accessBlockReasons: reasons } });
      }
      if (!issue && reasons.some(isClassBlock) && nonClassBlocks(reasons).length) {
        // Resolving the class cause must not trap an administrator behind an unrelated manual block.
        await tx.platformUser.update({ where: { id: userId }, data: { accessBlockReasons: nonClassBlocks(reasons) } });
        return;
      }
      const desired = canFreeze ? 'disable' : reasons.some(isClassBlock) || user.classDisabledByOperationId ? 'restore' : null;
      if (!desired) return;
      if (desired === 'disable') {
        // A stalled name update has no enabled/password side effect and must not starve expiry.
        await tx.identityAccountOperation.updateMany({ where: { targetUserId: userId, type: 'profile',
          state: { notIn: ['completed', 'failed', 'superseded'] },
          OR: [{ state: { not: 'running' } }, { leaseExpiresAt: { lte: new Date() } }] },
          data: { state: 'superseded', stage: 'superseded', executionToken: null, leaseExpiresAt: null, errorCode: 'class_lifecycle_priority' } });
      }
      if (await tx.identityAccountOperation.count({ where: { targetUserId: userId, state: { notIn: ['completed', 'failed', 'superseded'] } } })) return;
      const outstanding = await tx.classIdentityOperation.findFirst({ where: { userId, state: { notIn: terminal } }, orderBy: { createdAt: 'desc' } });
      if (outstanding) return;
      // Only class-owned disables can be restored; an unexplained disabled status is never adopted.
      if (desired === 'restore' && (nonClassBlocks(reasons).length || user.status === 'disabled' && !user.classDisabledByOperationId || !await this.hasAccountPermission(tx, userId))) return;
      if (desired === 'disable' && user.classDisabledByOperationId && reasons.includes(currentReason!)) {
        const previous = await tx.classIdentityOperation.findUnique({ where: { id: user.classDisabledByOperationId } });
        if (previous?.state === 'completed' && previous.reason === currentReason) return;
      }
      if (desired === 'disable' && await tx.classIdentityOperation.count({ where: {
        userId, action: 'disable', reason: currentReason!, state: 'completed', accountVersion: user.identitySyncVersion,
      } })) return;
      const operationId = randomUUID();
      const updated = await tx.platformUser.update({ where: { id: userId }, data: { identitySyncVersion: { increment: 1 }, identityActiveOperationId: operationId } });
      await tx.classIdentityOperation.create({ data: { id: operationId, userId, classId: enrollment?.classId, enrollmentId: enrollment?.id,
        classVersion: enrollment?.class.lifecycleVersion, accountVersion: updated.identitySyncVersion, action: desired, reason: currentReason ?? reasons.filter(isClassBlock).join('|'),
        issuer: user.oidcIssuer!, subject: user.oidcSubject! } });
    };
    if (db) return reconcile(db);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); await reconcile(tx); }));
  }

  private async execute(id: string) {
    const op = await this.transaction(async tx => {
      const row = await tx.classIdentityOperation.findUnique({ where: { id } });
      if (!row || terminal.includes(row.state) || row.leaseExpiresAt && row.leaseExpiresAt > new Date()) return null;
      const user = await tx.platformUser.findUnique({ where: { id: row.userId }, include: accountAccessInclude });
      const externalMayHaveChanged = row.stage !== 'intent';
      if (!user || user.accountDeletedAt || user.accessBlockReasons.includes('account_delete_pending') || !this.current(row, user) && !externalMayHaveChanged) {
        await tx.classIdentityOperation.update({ where: { id }, data: { state: 'superseded', executionToken: null, leaseExpiresAt: null } });
        return null;
      }
      if (row.action === 'disable' && row.stage === 'intent' && !currentClassIssue(user)) {
        await tx.classIdentityOperation.update({ where: { id }, data: { state: 'superseded', executionToken: null, leaseExpiresAt: null } });
        if (user.identityActiveOperationId === id) await tx.platformUser.update({ where: { id: user.id }, data: { identityActiveOperationId: null } });
        return null;
      }
      const other = await tx.identityAccountOperation.findFirst({ where: { targetUserId: row.userId, state: { notIn: ['completed', 'failed', 'superseded'] },
        OR: [{ state: 'running' }, { stage: { not: 'intent' } }] } });
      if (other) return null;
      return tx.classIdentityOperation.update({ where: { id }, data: { state: 'running', executionToken: randomUUID(), attempts: { increment: 1 },
        leaseExpiresAt: new Date(Date.now() + bounded(process.env.CLASS_IDENTITY_LEASE_MS, 60000, 15000, 300000)), retryAt: null } });
    });
    if (!op) return;
    try {
      if (op.action === 'disable') await this.disable(op); else await this.restore(op);
    } catch {
      await this.prisma.classIdentityOperation.updateMany({ where: { id, executionToken: op.executionToken }, data: {
        state: 'identity_unconfirmed', executionToken: null, leaseExpiresAt: null, retryAt: new Date(Date.now() + 10000), errorCode: 'directory_outcome_unknown' } });
    }
  }

  private async disable(op: ClassIdentityOperation) {
    let current = await this.prisma.classIdentityOperation.findUniqueOrThrow({ where: { id: op.id } });
    if (current.stage === 'intent') {
      const external = await this.directory.getUser(op.subject);
      const account = await this.prisma.platformUser.findUniqueOrThrow({ where: { id: op.userId } });
      const prior = account.classDisabledByOperationId ? await this.prisma.classIdentityOperation.findUnique({ where: { id: account.classDisabledByOperationId } }) : null;
      const owned = prior?.ownershipConfirmed === true && prior.subject === op.subject && prior.issuer === op.issuer;
      if (!external.enabled) {
        if (!owned && !account.identityDisabledByOperationId) {
          await this.transaction(async tx => {
            const executing = await tx.classIdentityOperation.findUnique({ where: { id: op.id } });
            if (executing?.state !== 'running' || executing.executionToken !== op.executionToken) throw new ConflictException('身份同步执行权已变化。');
            const user = await tx.platformUser.findUniqueOrThrow({ where: { id: op.userId } });
            await tx.platformUser.update({ where: { id: op.userId }, data: { accessBlockReasons: [...new Set([...user.accessBlockReasons, 'external_disabled'])] } });
          });
        }
      }
      await this.checkpoint(op, { stage: 'disable_requested', ownershipConfirmed: external.enabled || owned });
    }
    current = await this.prisma.classIdentityOperation.findUniqueOrThrow({ where: { id: op.id } });
    if (current.stage !== 'sessions_revoked') {
      await this.directory.setEnabled(op.subject, false);
      await this.checkpoint(op, { stage: 'identity_disabled' });
      await this.directory.logout(op.subject);
      await this.checkpoint(op, { stage: 'sessions_revoked' });
    }
    await this.transaction(async tx => {
      const row = await tx.classIdentityOperation.findUniqueOrThrow({ where: { id: op.id } });
      if (row.executionToken !== op.executionToken) return;
      const user = await tx.platformUser.findUniqueOrThrow({ where: { id: op.userId }, include: accountAccessInclude });
      // Record confirmed ownership even after a transfer; the next reconciliation undoes this late disable safely.
      await tx.platformUser.update({ where: { id: user.id }, data: {
        ...(row.ownershipConfirmed ? { classDisabledByOperationId: row.id } : {}),
        ...(user.identityActiveOperationId === row.id ? { identityActiveOperationId: null } : {}),
      } });
      await tx.classIdentityOperation.update({ where: { id: op.id }, data: { state: 'completed', stage: 'completed', executionToken: null, leaseExpiresAt: null, errorCode: null } });
    });
  }

  private async restore(op: ClassIdentityOperation) {
    const eligible = await this.transaction(async tx => {
      const user = await tx.platformUser.findUniqueOrThrow({ where: { id: op.userId }, include: accountAccessInclude });
      const ownership = user.classDisabledByOperationId ? await tx.classIdentityOperation.findUnique({ where: { id: user.classDisabledByOperationId } }) : null;
      return this.current(op, user) && !currentClassIssue(user) && !nonClassBlocks(user.accessBlockReasons).length
        && (user.status === 'active' || Boolean(ownership?.ownershipConfirmed)) && await this.hasAccountPermission(tx, user.id)
        && { user, ownership };
    });
    if (!eligible) {
      if (op.stage === 'enable_requested' && await this.shouldDisable(op.userId)) {
        await this.directory.setEnabled(op.subject, false); await this.directory.logout(op.subject);
      }
      await this.finishBlocked(op, 'other_access_block'); return;
    }
    const external = await this.directory.getUser(op.subject);
    if (!external.enabled && !eligible.ownership?.ownershipConfirmed) { await this.finishBlocked(op, 'external_disabled'); return; }
    await this.checkpoint(op, { stage: 'enable_requested', ownershipConfirmed: Boolean(eligible.ownership?.ownershipConfirmed) });
    if (!external.enabled) await this.directory.setEnabled(op.subject, true);
    const completed = await this.transaction(async tx => {
      const row = await tx.classIdentityOperation.findUniqueOrThrow({ where: { id: op.id } });
      const user = await tx.platformUser.findUniqueOrThrow({ where: { id: op.userId }, include: accountAccessInclude });
      if (row.executionToken !== op.executionToken || !this.current(op, user) || currentClassIssue(user)
        || nonClassBlocks(user.accessBlockReasons).length || !await this.hasAccountPermission(tx, user.id)) return false;
      await tx.platformUser.update({ where: { id: user.id }, data: { status: 'active', accessBlockReasons: nonClassBlocks(user.accessBlockReasons),
        classDisabledByOperationId: null, identityActiveOperationId: null } });
      await tx.classIdentityOperation.update({ where: { id: op.id }, data: { state: 'completed', stage: 'completed', executionToken: null, leaseExpiresAt: null, errorCode: null } });
      return true;
    });
    if (!completed) {
      const latest = await this.transaction(async tx => {
        const row = await tx.classIdentityOperation.findUniqueOrThrow({ where: { id: op.id } });
        const user = await tx.platformUser.findUniqueOrThrow({ where: { id: op.userId }, include: accountAccessInclude });
        return { owned: row.executionToken === op.executionToken,
          mustDisable: Boolean(currentClassIssue(user) || nonClassBlocks(user.accessBlockReasons).length
            || user.status !== 'active' || !await this.hasAccountPermission(tx, user.id)) };
      });
      // Another worker may already have completed this enable. A lost lease is not a reason to undo it.
      if (latest.mustDisable) { await this.directory.setEnabled(op.subject, false); await this.directory.logout(op.subject); }
      if (latest.owned) await this.finishBlocked(op, 'lifecycle_changed');
    }
  }
  private async finishBlocked(op: ClassIdentityOperation, errorCode: string) {
    await this.transaction(async tx => {
      const user = await tx.platformUser.findUniqueOrThrow({ where: { id: op.userId } });
      const changed = await tx.classIdentityOperation.updateMany({ where: { id: op.id, state: 'running', executionToken: op.executionToken }, data: { state: 'blocked', errorCode, executionToken: null, leaseExpiresAt: null } });
      if (changed.count !== 1) return;
      await tx.platformUser.update({ where: { id: user.id }, data: { ...(errorCode === 'external_disabled' ? { accessBlockReasons: [...new Set([...user.accessBlockReasons, errorCode])] } : {}),
        ...(user.identityActiveOperationId === op.id ? { identityActiveOperationId: null } : {}) } });
    });
  }
  private current(op: ClassIdentityOperation, user: AccountAccessSnapshot) {
    return !user.accountDeletedAt && !user.accessBlockReasons.includes('account_delete_pending') && user.lifecycleType === 'class_managed' && hasCurrentOidcIdentity(user) && user.oidcIssuer === op.issuer && user.oidcSubject === op.subject
      && user.identitySyncVersion === op.accountVersion && user.identityActiveOperationId === op.id;
  }
  private async hasAccountPermission(tx: Prisma.TransactionClient, userId: string) {
    const [rows, overrides] = await Promise.all([
      tx.userRoleAssignment.findMany({ where: { userId, status: 'active' }, include: { role: { include: { permissions: true } } } }),
      tx.userPermissionOverride?.findMany ? tx.userPermissionOverride.findMany({ where: { userId } }) : Promise.resolve([]),
    ]);
    const grants: AccessGrant[] = [
      ...rows.map((row): AccessGrant => ({
        id: row.id, userId: row.userId, roleKey: row.role.key,
        permissions: row.role.permissions.map(item => item.permission),
        scopeType: row.scopeType, scopeId: row.scopeId, status: row.status, userStatus: 'active',
      })),
      ...overrides.map((row): AccessGrant => ({
        id: `override:${row.id}`, userId: row.userId,
        roleKey: row.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__',
        permissions: [row.permission], scopeType: row.scopeType, scopeId: row.scopeId,
        status: 'active', userStatus: 'active', overrideEffect: row.effect,
      })),
    ];
    return hasPermission(grants, userId, 'account.self.read', { type: 'platform' });
  }
  private shouldDisable(userId: string) {
    return this.transaction(async tx => {
      const user = await tx.platformUser.findUniqueOrThrow({ where: { id: userId }, include: accountAccessInclude });
      return Boolean(currentClassIssue(user) || nonClassBlocks(user.accessBlockReasons).length
        || user.status !== 'active' || !await this.hasAccountPermission(tx, user.id));
    });
  }
  private async checkpoint(op: ClassIdentityOperation, data: Prisma.ClassIdentityOperationUpdateManyMutationInput) {
    const changed = await this.prisma.classIdentityOperation.updateMany({ where: { id: op.id, state: 'running', executionToken: op.executionToken },
      data: { leaseExpiresAt: new Date(Date.now() + bounded(process.env.CLASS_IDENTITY_LEASE_MS, 60000, 15000, 300000)), ...data } });
    if (changed.count !== 1) throw new ConflictException('身份同步执行权已变化。');
  }
  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); return work(tx); }));
  }
}
function bounded(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value); return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

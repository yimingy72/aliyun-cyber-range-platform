import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { accountAccessInclude } from '@aliyun-cyber-range/database/account-lifecycle';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { normalizeLearnerUsername } from '../identity/learner-identity';
import { TeachingClassService } from './teaching-class.service';
import { ordinaryLearnerIssue } from './learner-account-policy';
import { parseLearnerImport } from './learner-import-parser';
import { importPasswordIssue, readImportPasswordPolicy } from './learner-import-password-policy';

type Issue = { code: string; message: string };
type Outcome = 'create' | 'already_enrolled' | 'pending' | 'review' | 'invalid';
const nameIssues = {
  already_enrolled: { code: 'ALREADY_ENROLLED', message: '已在本班，保留原账号与密码。' },
  pending: { code: 'PENDING_OPERATION', message: '原开通尚未完成，请在原导入或账号操作记录核验。' },
  review: { code: 'EXISTING_USERNAME', message: '同名班级记录的身份待管理员核验。' },
  legacy: { code: 'PENDING_OPERATION', message: '旧导入记录待管理员核验。' },
};

function normalizedName(value: string | null) {
  try { return normalizeLearnerUsername(value); } catch { return null; }
}

@Injectable()
export class TeachingImportPreviewService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService,
    private readonly classes: TeachingClassService, private readonly directory: KeycloakAccountProvisioner) {}

  async preview(request: AuthenticatedPlatformRequest, classId: string, input: unknown, workspaceId?: string) {
    const initial = await runInSystemCloudWorkspaceScope(() => this.authorize(request, classId, workspaceId, this.prisma));
    const parsed = await parseLearnerImport(input);
    const rules = readImportPasswordPolicy(await this.directory.passwordPolicy());
    const normalized = parsed.map(row => normalizedName(row.username));
    const counts = new Map<string, number>();
    for (const value of normalized) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const target = await this.authorize(request, classId, workspaceId, tx);
      if (target.lifecycleVersion !== initial.lifecycleVersion) throw new ConflictException({ code: 'CLASS_CHANGED', message: '班级资料已变化，请重新预检。' });
      const occupied = await this.occupiedNames(tx, classId, [...counts.keys()]);
      const summary = { total: parsed.length, create: 0, conflict: 0, skip: 0, pending: 0, review: 0, invalid: 0 };
      const rows = parsed.map((row, index) => {
        const name = normalized[index];
        const issues: Issue[] = [];
        let outcome: Outcome = 'create';
        if (!name) issues.push({ code: 'USERNAME_INVALID', message: '用户名须为 1～64 位中文、字母、数字或 . _ @ -。' });
        if (name && counts.get(name)! > 1) issues.push({ code: 'DUPLICATE_USERNAME', message: '文件内有规范化后相同的用户名。' });
        const match = name && occupied.get(name);
        if (issues.length) outcome = 'invalid';
        else if (match) {
          outcome = match === 'legacy' ? 'review' : match;
          issues.push(nameIssues[match]);
        }
        if ((outcome === 'create' || outcome === 'invalid') && row.password !== '') {
          const message = importPasswordIssue(row.password, rules);
          if (message) {
            outcome = 'invalid';
            issues.push({ code: 'PASSWORD_POLICY', message });
          }
        }
        const action = outcome === 'create' ? 'create' : outcome === 'already_enrolled' ? 'skip' : 'conflict';
        summary[action]++;
        if (outcome === 'pending' || outcome === 'review' || outcome === 'invalid') summary[outcome]++;
        return { lineNumber: row.lineNumber, username: row.username, passwordSource: row.password === '' ? 'random' as const : 'custom' as const,
          action, outcome, issues };
      });
      const finalTarget = await this.authorize(request, classId, workspaceId, tx);
      if (finalTarget.lifecycleVersion === undefined || finalTarget.lifecycleVersion !== target.lifecycleVersion) throw new ConflictException({ code: 'CLASS_CHANGED', message: '班级资料已变化，请重新预检。' });
      return { templateVersion: 1 as const, class: { id: finalTarget.id, name: finalTarget.name, code: finalTarget.code, expiresAt: finalTarget.expiresAt, lifecycleVersion: finalTarget.lifecycleVersion },
        summary, rows };
    }));
  }

  async occupiedNames(tx: Prisma.TransactionClient, classId: string, names: string[], excludeOperationId?: string) {
    const occupied = new Map<string, keyof typeof nameIssues>();
    if (!names.length) return occupied;
    const selected = new Set(names);
    const [enrollments, operations, legacyRows] = await Promise.all([
      tx.classEnrollment.findMany({ where: { classId, removedAt: null, OR: [{ normalizedUsername: { in: names } }, { legacyReviewRequired: true }] },
        select: { username: true, normalizedUsername: true, legacyReviewRequired: true, user: { include: {
          ...accountAccessInclude, roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true,
        } } } }),
      tx.identityAccountOperation.findMany({ where: {
        type: 'learner_create', ...(excludeOperationId ? { id: { not: excludeOperationId } } : {}), state: { not: 'completed' },
        AND: [{ requestData: { path: ['classId'], equals: classId } }, { OR: names.map(name => ({ requestData: { path: ['normalizedUsername'], equals: name } })) }],
      }, select: { requestData: true, externalSubject: true, state: true, stage: true } }),
      tx.importRow.findMany({ where: { classId, status: { in: ['pending', 'failed'] }, batch: { identityVersion: { in: [0, 1] } } },
        select: { username: true, operationKey: true, status: true, externalSubject: true } }),
    ]);
    const matchingLegacy = legacyRows.flatMap(row => {
      const name = normalizedName(row.username);
      return name && selected.has(name) ? [{ ...row, name }] : [];
    });
    const provisions = matchingLegacy.length ? await tx.identityProvisioning.findMany({ where: {
      operationKey: { in: matchingLegacy.map(row => row.operationKey) },
      OR: [{ phase: { not: 'completed' } }, { externalSubject: { not: null } }],
    }, select: { operationKey: true } }) : [];
    const unresolved = new Set(provisions.map(row => row.operationKey));
    for (const row of matchingLegacy) {
      if (row.status === 'pending' || row.externalSubject || unresolved.has(row.operationKey)) occupied.set(row.name, 'legacy');
    }
    for (const op of operations) {
      const { normalizedUsername } = op.requestData as { normalizedUsername: string };
      const certainlyUncreated = !op.externalSubject && (op.state === 'failed' && ['intent', 'identity_rejected'].includes(op.stage)
        || op.state === 'superseded' && ['intent', 'stopped'].includes(op.stage));
      if (!certainlyUncreated) occupied.set(normalizedUsername, 'pending');
    }
    for (const enrollment of enrollments) {
      const name = normalizedName(enrollment.normalizedUsername ?? enrollment.username);
      if (!name || !selected.has(name)) continue;
      if (enrollment.legacyReviewRequired || ordinaryLearnerIssue(enrollment.user)) occupied.set(name, 'review');
      else if (!occupied.has(name)) occupied.set(name, 'already_enrolled');
    }
    return occupied;
  }

  private async authorize(request: AuthenticatedPlatformRequest, classId: string, workspaceId: string | undefined, tx: Prisma.TransactionClient) {
    const target = await this.classes.manageable(request.adminUser, classId, workspaceId, 'teaching.class.manage', tx, true);
    if (!(await this.access.teaching(request.adminUser, 'iam.user.create_learner', target.cloudWorkspaceId!, classId, tx)).ok) throw new ForbiddenException('无权创建学员。');
    if (!target.expiresAt || new Date(target.expiresAt) <= new Date()) throw new ConflictException({ code: 'CLASS_EXPIRED', message: '班级已到期或有效期未确认。' });
    return target;
  }
}

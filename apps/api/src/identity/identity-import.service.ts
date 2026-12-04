import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PlatformAccessService, type AccessActor } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { TeachingClassService } from '../teaching/teaching-class.service';
import { importResultCsv, previewImport, provisioningBlocksAccess } from './import-policy';
import { parseTabular } from './spreadsheet';
import { KeycloakAccountProvisioner } from './keycloak-account-provisioner';

@Injectable()
export class IdentityImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: PlatformAccessService,
    private readonly directory: KeycloakAccountProvisioner,
    private readonly classes: TeachingClassService,
  ) {}

  async preview(actor: AccessActor, filename: string, bytes: Buffer, workspaceId?: string) {
    const context = await this.context(actor, workspaceId);
    return { rows: previewImport({ batchId: `preview-${randomUUID()}`, lines: this.parse(filename, bytes), ...context }) };
  }

  async confirm(_actor: AccessActor, _filename: string, _bytes: Buffer, _workspaceId?: string): Promise<never> {
    throw new ConflictException({ code: 'LEGACY_IMPORT_READ_ONLY', message: '旧同步导入已停止执行，请从教学管理的单班导入入口创建持久批次。' });
  }

  async retry(_actor: AccessActor, _batchId: string, _operationKey: string, _workspaceId?: string): Promise<never> {
    throw new ConflictException({ code: 'LEGACY_IMPORT_READ_ONLY', message: '旧批次保留只读记录，未决身份请由管理员核验原操作。' });
  }

  async result(actor: AccessActor, batchId: string, workspaceId?: string) {
    await this.batchContext(actor, batchId, workspaceId);
    const rows = await this.rows(batchId);
    return importResultCsv(rows.map(row => ({ lineNumber: row.lineNumber, username: row.username, action: row.action, status: row.status, errorCode: row.errorCode })));
  }

  private async context(actor: AccessActor, workspaceId?: string, db: Prisma.TransactionClient = this.prisma) {
    return runInSystemCloudWorkspaceScope(async () => {
      const cloudWorkspaceId = await this.classes.workspaceId(actor, workspaceId, db);
      const managed = await this.classes.authorizedClasses(actor, cloudWorkspaceId, 'iam.user.create_learner', true, db);
      const platformAdmin = (await this.access.teaching(actor, 'iam.user.create_learner', cloudWorkspaceId, undefined, db)).platformAdmin;
      const managedClassIds = managed.map(row => row.id);
      // Inspect collisions globally, but only expose or reuse accounts in the authorized teaching scope.
      const [accounts, allowed] = await Promise.all([
        db.platformUser.findMany({ include: { classEnrollments: { where: { removedAt: null, legacyReviewRequired: false } }, roleAssignments: { where: { status: 'active' }, include: { role: true } } } }),
        db.platformUser.findMany({ where: this.classes.learnerScope(cloudWorkspaceId, managedClassIds, platformAdmin), select: { id: true } }),
      ]);
      const allowedIds = new Set(allowed.map(account => account.id));
      return { platformAdmin, managedClassIds, cloudWorkspaceId,
        accounts: accounts.map(account => ({ id: account.id, username: account.classEnrollments[0]?.normalizedUsername ?? '',
          classId: account.classEnrollments[0]?.classId ?? null, lifecycleType: account.lifecycleType, studentNo: account.studentNo,
          status: account.status, roleKeys: account.roleAssignments.map(grant => grant.role.key), inScope: allowedIds.has(account.id) })),
        classes: managed.map(row => ({ id: row.id, name: row.name, expiresAt: row.expiresAt })) };
    });
  }

  private async batchContext(actor: AccessActor, batchId: string, workspaceId?: string, db: Prisma.TransactionClient = this.prisma) {
    return runInSystemCloudWorkspaceScope(async () => {
      const context = await this.context(actor, workspaceId, db);
      const batch = await db.importBatch.findUnique({ where: { id: batchId }, include: { rows: { select: { classId: true } } } });
      if (!batch || batch.identityVersion === 2 || !batch.cloudWorkspaceId || batch.cloudWorkspaceId !== context.cloudWorkspaceId
        || batch.actorUserId !== actor.id && !context.platformAdmin
        || batch.rows.some(row => row.classId && !context.managedClassIds.includes(row.classId))) {
        throw new ForbiddenException('导入批次不存在、旧批次待重新预检，或当前账号已失去目标班级权限。');
      }
      return context;
    });
  }

  private parse(filename: string, bytes: Buffer) {
    let parsed: ReturnType<typeof parseTabular>;
    try { parsed = parseTabular(filename, bytes); }
    catch { throw new BadRequestException('无法读取表格，请使用 CSV 或简单工作表。'); }
    if (parsed.error || parsed.rows.length === 0) throw new BadRequestException('导入文件需要表头 username,displayName,studentNo,className。');
    return parsed.rows;
  }

  private rows(batchId: string) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.importRow.findMany({ where: { batchId }, orderBy: { lineNumber: 'asc' } }));
  }


}

export function blocksBusinessAccess(phase: string | null) { return provisioningBlocksAccess(phase); }


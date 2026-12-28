import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { platformAuditData, recordPlatformAudit } from '../authorization/platform-audit';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { credentialExpiry, credentialFingerprint, encryptIdentityCredential, identityPassword } from '../identity/identity-credential';
import { KeycloakAccountProvisioner } from '../identity/keycloak-account-provisioner';
import { csvCell } from '../identity/import-policy';
import { normalizeLearnerUsername } from '../identity/learner-identity';
import { TeachingClassService } from './teaching-class.service';
import { TeachingImportPreviewService } from './teaching-import-preview.service';
import { learnerCreateCredentialContext, TeachingLearnerAccountsService } from './teaching-learner-accounts.service';
import { ordinaryLearnerIssue } from './learner-account-policy';
import { parseLearnerImport } from './learner-import-parser';
import { generateImportPassword, importPasswordIssue, readImportPasswordPolicy } from './learner-import-password-policy';
import { passwordReadForbidden } from './learner-password-read';
import { assertCurrentPasswordOperation } from '../identity/saved-password-record';
import { importCredentialAvailable, importCredentialRelations } from './import-credential-policy';
import { textWorkbook } from './text-workbook';

const batchInclude = { rows: { include: { identityOperation: true, ...importCredentialRelations }, orderBy: { lineNumber: 'asc' as const } } } satisfies Prisma.ImportBatchInclude;
const learnerInclude = { ...accountAccessInclude, roleAssignments: { include: { role: { include: { permissions: true } } } }, classTeacherSeats: true } satisfies Prisma.PlatformUserInclude;
type Batch = Prisma.ImportBatchGetPayload<{ include: typeof batchInclude }>;
type Learner = Prisma.PlatformUserGetPayload<{ include: typeof learnerInclude }>;
type ConfirmInput = { operationId: string; expectedVersion: number; filename: string; contentBase64: string; createLineNumbers: number[]; skipLineNumbers: number[] };
type Page = { page?: string; pageSize?: string };
type OperationData = { classId: string; username: string; technicalUsername: string; credentialActorUserId?: string; recoveryActorUserId?: string; importBatchId?: string; credentialPasswordSource?: string };
type BatchClass = Pick<Awaited<ReturnType<TeachingClassService['manageable']>>, 'id' | 'name' | 'code' | 'expiresAt' | 'lifecycleVersion' | 'deletedAt'>;
type BatchPermissions = { admin: boolean; createAllowed: boolean; resetAllowed: boolean; readAllowed: boolean };

function batchPermissions(scope: Awaited<ReturnType<PlatformAccessService['teachingScope']>>, classId: string): BatchPermissions {
  return { admin: scope.platformAdmin, createAllowed: scope.allows('iam.user.create_learner', classId),
    resetAllowed: scope.allows('teaching.learner.reset_password', classId), readAllowed: scope.allows('teaching.learner.password.read', classId) };
}

function recipientId(operation: IdentityAccountOperation | null) {
  return operation ? (operation.requestData as OperationData).credentialActorUserId ?? operation.actorUserId : null;
}

async function batchPeople(tx: Prisma.TransactionClient, batches: Batch[], withRows: boolean) {
  const userIds = [...new Set(batches.flatMap(batch => batch.rows.flatMap(row => row.platformUserId ? [row.platformUserId] : [])))];
  const [rows, operations, pending] = userIds.length ? await Promise.all([
    tx.platformUser.findMany({ where: { id: { in: userIds } }, include: learnerInclude }),
    tx.identityAccountOperation.findMany({ where: { targetUserId: { in: userIds },
      type: { in: ['learner_create', 'learner_password', 'password'] }, OR: [{ passwordSetAt: { not: null } }, { state: 'completed', credentialVersion: { gt: 0 } }] },
      orderBy: [{ credentialVersion: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] }),
    tx.identityAccountOperation.findMany({ where: { targetUserId: { in: userIds }, state: { notIn: ['completed', 'failed', 'superseded'] } },
      select: { targetUserId: true } }),
  ]) : [[], [], []];
  const users = new Map(rows.map(user => [user.id, user]));
  const deliveries = new Map<string, IdentityAccountOperation>();
  for (const operation of operations) {
    const user = users.get(operation.targetUserId);
    if (user && !deliveries.has(user.id) && operation.issuer === user.oidcIssuer && operation.externalSubject === user.oidcSubject) {
      deliveries.set(user.id, operation);
    }
  }
  const recipients = withRows ? [...deliveries.values()].map(recipientId) : [];
  const actorIds = [...new Set([...batches.map(batch => batch.actorUserId), ...recipients].filter((value): value is string => Boolean(value)))];
  const profiles = await tx.platformUser.findMany({ where: { id: { in: actorIds } }, select: { id: true, displayName: true, loginUsername: true } });
  return { users, deliveries, pendingUsers: new Set(pending.map(row => row.targetUserId)), actors: new Map(profiles.map(profile => [profile.id, profile])) };
}

@Injectable()
export class TeachingDurableImportsService {
  constructor(private readonly prisma: PrismaService, private readonly access: PlatformAccessService, private readonly classes: TeachingClassService,
    private readonly previewService: TeachingImportPreviewService, private readonly accounts: TeachingLearnerAccountsService, private readonly directory: KeycloakAccountProvisioner) {}

  async confirm(request: AuthenticatedPlatformRequest, classId: string, input: ConfirmInput, workspaceId?: string) {
    if (!input || typeof input.operationId !== 'string' || !/^[^\s]{8,192}$/.test(input.operationId) || !Number.isInteger(input.expectedVersion)) throw new BadRequestException('确认参数无效。');
    if (Object.keys(input).some(key => !['operationId', 'expectedVersion', 'filename', 'contentBase64', 'createLineNumbers', 'skipLineNumbers'].includes(key))) throw new BadRequestException('确认参数包含未知字段。');
    if (typeof input.filename !== 'string' || !input.filename || input.filename.length > 255 || typeof input.contentBase64 !== 'string') throw new BadRequestException('文件名或文件内容格式无效。');
    const create = lineSelection(input.createLineNumbers), skip = lineSelection(input.skipLineNumbers);
    const requestHash = credentialFingerprint(input.operationId, JSON.stringify({ classId, expectedVersion: input.expectedVersion, filename: input.filename,
      contentBase64: input.contentBase64, createLineNumbers: [...create].sort((a, b) => a - b), skipLineNumbers: [...skip].sort((a, b) => a - b) }));
    const token = randomUUID();
    const admission = await this.transaction(async tx => {
      const target = await this.authorize(request, classId, workspaceId, tx, false);
      const batch = await tx.importBatch.findUnique({ where: { id: input.operationId } });
      if (batch) {
        if (batch.identityVersion !== 2 || batch.actorUserId !== request.adminUser.id || batch.requestHash !== requestHash) throw new ConflictException({ code: 'IMPORT_ID_CONFLICT', message: '操作 ID 已用于其它请求。', operationId: input.operationId, accepted: true });
        if (batch.confirmationState === 'rejected') throw new ConflictException({ code: batch.confirmationErrorCode ?? 'IMPORT_REJECTED', message: '原确认已明确拒绝，请重新预检并使用新操作 ID。', accepted: false, operationId: input.operationId });
        if (batch.confirmationState !== 'validating') return 'accepted';
        if (batch.confirmationLeaseExpiresAt && batch.confirmationLeaseExpiresAt > new Date()) throw new ConflictException({ code: 'IMPORT_CONFIRM_IN_PROGRESS', message: '原确认正在验证，请查询原批次。', accepted: true, operationId: input.operationId, batchId: input.operationId });
        await tx.importBatch.update({ where: { id: input.operationId }, data: { confirmationToken: token, confirmationLeaseExpiresAt: new Date(Date.now() + 180000) } });
      } else {
        await tx.importBatch.create({ data: { id: input.operationId, identityVersion: 2, actorUserId: request.adminUser.id, classId,
          cloudWorkspaceId: target.cloudWorkspaceId, requestHash, confirmationRequest: { expectedVersion: input.expectedVersion, filename: input.filename, createLineNumbers: [...create].sort((a, b) => a - b), skipLineNumbers: [...skip].sort((a, b) => a - b) }, confirmationState: 'validating', confirmationToken: token, confirmationLeaseExpiresAt: new Date(Date.now() + 180000) } });
        await recordPlatformAudit(tx, request, 'teaching_import_confirmation_registered', input.operationId, { classId }, 'teaching_import');
      }
      return 'validating';
    });
    if (admission === 'accepted') return { ...await this.detail(request, input.operationId, {}, workspaceId), accepted: true, operationId: input.operationId };
    try {
      const batch = await this.accept(request, classId, input, token, workspaceId);
      return { ...batch, accepted: true, operationId: input.operationId };
    } catch (error) {
      const response = error instanceof HttpException ? error.getResponse() : { code: 'IMPORT_CONFIRM_UNAVAILABLE', message: '导入确认暂时不可用，请查询原操作。' };
      const body = typeof response === 'string' ? { message: response } : response as { code?: string; message?: string };
      try {
        await this.transaction(async tx => {
          const rejected = await tx.importBatch.updateMany({ where: { id: input.operationId, confirmationState: 'validating', confirmationToken: token },
            data: { confirmationState: 'rejected', confirmationToken: null, confirmationLeaseExpiresAt: null, confirmationErrorCode: body.code ?? 'IMPORT_CONFIRM_REJECTED' } });
          if (rejected.count) await recordPlatformAudit(tx, request, 'teaching_import_confirmation_rejected', input.operationId, { classId, errorCode: body.code ?? 'IMPORT_CONFIRM_REJECTED' }, 'teaching_import');
        });
        const batch = await runInSystemCloudWorkspaceScope(() => this.prisma.importBatch.findUniqueOrThrow({ where: { id: input.operationId } }));
        throw new HttpException({ ...body, accepted: batch.confirmationState !== 'rejected', operationId: input.operationId, batchId: input.operationId }, error instanceof HttpException ? error.getStatus() : 503);
      } catch (receiptError) {
        if (receiptError instanceof HttpException) throw receiptError;
        throw error;
      }
    }
  }

  private async accept(request: AuthenticatedPlatformRequest, classId: string, input: ConfirmInput, confirmationToken: string, workspaceId?: string) {
    const parsed = await parseLearnerImport({ filename: input.filename, contentBase64: input.contentBase64 });
    const create = lineSelection(input.createLineNumbers), skip = lineSelection(input.skipLineNumbers);
    const selected = new Set([...create, ...skip]);
    if (!create.size || selected.size !== parsed.length || create.size + skip.size !== parsed.length || parsed.some(row => !selected.has(row.lineNumber))) throw new BadRequestException('须明确确认全部创建和跳过行，且至少创建一人。');
    const preview = await this.previewService.preview(request, classId, { filename: input.filename, contentBase64: input.contentBase64 }, workspaceId);
    if (preview.rows.some(row => create.has(row.lineNumber) && row.action !== 'create')) throw new ConflictException({ code: 'IMPORT_RECHECK_REQUIRED', message: '所选行的处理结果已变化，请重新预检。' });
    const rules = readImportPasswordPolicy(await this.directory.passwordPolicy());
    await this.access.ensurePresetRoles();
    await this.transaction(async tx => {
      const target = await this.authorize(request, classId, workspaceId, tx, true);
      const admission = await tx.importBatch.findUniqueOrThrow({ where: { id: input.operationId } });
      if (admission.confirmationState !== 'validating' || admission.confirmationToken !== confirmationToken) throw new ConflictException('原确认执行权已变化，请查询原批次。');
      if (target.lifecycleVersion !== input.expectedVersion || preview.class.lifecycleVersion !== input.expectedVersion) throw new ConflictException({ code: 'CLASS_CHANGED', message: '班级资料已变化，请重新预检。' });
      const names = parsed.filter(row => create.has(row.lineNumber)).map(row => normalizeLearnerUsername(row.username));
      if (new Set(names).size !== names.length) throw new ConflictException('文件内创建行包含同名学员，请重新预检。');
      await this.assertBatchNamesAvailable(tx, classId, names);
      const intents: ReturnType<TeachingLearnerAccountsService['buildCreateIntent']>[] = [];
      const rows: Prisma.ImportRowCreateManyInput[] = [];
      const audits: Prisma.PlatformAuditEventCreateManyInput[] = [];
      const decisions = new Map(preview.rows.map(row => [row.lineNumber, row]));
      for (const row of parsed) {
        const decision = decisions.get(row.lineNumber)!;
        let normalizedUsername: string | null = null;
        try { normalizedUsername = normalizeLearnerUsername(row.username); } catch { /* Invalid rows can only be retained as explicit skips. */ }
        let child: ReturnType<TeachingLearnerAccountsService['buildCreateIntent']> | undefined;
        if (create.has(row.lineNumber)) {
          child = this.accounts.buildCreateIntent(request, classId, { operationId: randomUUID(), username: row.username, password: checkedPassword(row.password, rules) }, target.cloudWorkspaceId!, input.operationId);
          intents.push(child);
          audits.push(platformAuditData(request, 'teaching_learner_create_intent', child.targetUserId,
            { operationId: child.id, classId, username: row.username.trim(), result: 'pending' }, 'teaching_learner'));
        }
        rows.push({ id: randomUUID(), batchId: input.operationId, operationKey: String(row.lineNumber), lineNumber: row.lineNumber,
          username: row.username, displayName: row.username.trim(), classId, normalizedUsername, passwordSource: decision.passwordSource,
          action: child ? 'create' : 'skip', status: child ? 'pending' : 'completed', platformUserId: child?.targetUserId,
          identityOperationId: child?.id, errorCode: child ? null : decision.issues.map(issue => issue.code).join(',') || 'USER_SKIPPED' });
      }
      await tx.identityAccountOperation.createMany({ data: intents });
      await tx.importRow.createMany({ data: rows });
      await tx.platformAuditEvent.createMany({ data: audits });
      const finalTarget = await this.authorize(request, classId, workspaceId, tx, true);
      if (finalTarget.lifecycleVersion !== input.expectedVersion || finalTarget.cloudWorkspaceId !== target.cloudWorkspaceId) throw new ConflictException({ code: 'CLASS_CHANGED', message: '班级资料已变化，请重新预检。' });
      await tx.importBatch.update({ where: { id: input.operationId }, data: { confirmationState: 'accepted', confirmedAt: new Date(), confirmationToken: null, confirmationLeaseExpiresAt: null } });
      await recordPlatformAudit(tx, request, 'teaching_import_confirm', input.operationId, { classId, create: create.size, skip: skip.size }, 'teaching_import');
    });
    return this.detail(request, input.operationId, {}, workspaceId);
  }

  async list(request: AuthenticatedPlatformRequest, query: Page & { classId?: string }, workspaceId?: string) {
    const { page, pageSize } = pagination(query);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const { scope, where: classWhere, workspaceId: resolvedWorkspace } = await this.classes.authorizedClassScope(request.adminUser,
        workspaceId, ['teaching.class.manage', 'teaching.learner.password.read'], false, tx);
      const classes = await tx.teachingClass.findMany({ where: { AND: [classWhere, { id: query.classId || undefined }] }, select: {
        id: true, name: true, code: true, expiresAt: true, deletedAt: true, lifecycleVersion: true, cloudWorkspaceId: true,
      } });
      const allowed = new Map<string, { target: BatchClass; permissions: BatchPermissions }>();
      for (const row of classes) {
        const permissions = batchPermissions(scope, row.id);
        if (permissions.createAllowed || permissions.resetAllowed || permissions.readAllowed) {
          allowed.set(row.id, { target: { ...row, expiresAt: row.expiresAt?.toISOString() ?? null, deletedAt: row.deletedAt?.toISOString() ?? null }, permissions });
        }
      }
      if (!allowed.size) return { items: [], total: 0, page, pageSize };
      const where: Prisma.ImportBatchWhereInput = { identityVersion: 2, cloudWorkspaceId: resolvedWorkspace, classId: { in: [...allowed.keys()] } };
      const [batches, total] = await Promise.all([
        tx.importBatch.findMany({ where, include: batchInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
        tx.importBatch.count({ where }),
      ]);
      const people = await batchPeople(tx, batches, false);
      const items = batches.map(batch => {
        const { target, permissions } = allowed.get(batch.classId!)!;
        return this.present(request, batch, {}, target, permissions, people, false);
      });
      return { items, total, page, pageSize };
    }, { isolationLevel: 'RepeatableRead' }));
  }

  async detail(request: AuthenticatedPlatformRequest, id: string, query: Page = {}, workspaceId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      const batch = await this.load(request, id, workspaceId);
      const target = await this.authorize(request, batch.classId!, workspaceId, this.prisma, false);
      const scope = await this.access.teachingScope(request.adminUser, target.cloudWorkspaceId!);
      return this.present(request, batch, query, target, batchPermissions(scope, target.id), await batchPeople(this.prisma, [batch], true), true);
    });
  }

  async retry(request: AuthenticatedPlatformRequest, id: string, input: { expectedRevision?: number }, workspaceId?: string) {
    await this.transaction(async tx => {
      const batch = await this.load(request, id, workspaceId, tx, true);
      revision(batch, input);
      await this.accounts.assertDirectoryActor(request, tx);
      let recovered = 0;
      for (const row of batch.rows) {
        const op = row.identityOperation;
        if (!op || !retryable(op) || !op.externalSubject && (!op.encryptedCredential || !op.credentialExpiresAt || op.credentialExpiresAt <= new Date())) continue;
        await tx.identityAccountOperation.update({ where: { id: op.id }, data: { state: 'queued', errorCode: null,
          requestData: { ...(op.requestData as Prisma.JsonObject), recoveryActorUserId: request.adminUser.id }, executionToken: null, leaseExpiresAt: null } });
        recovered++;
      }
      await tx.importBatch.update({ where: { id }, data: { revision: { increment: 1 } } });
      await recordPlatformAudit(tx, request, 'teaching_import_retry', id, { classId: batch.classId, recovered }, 'teaching_import');
    });
    return this.detail(request, id, {}, workspaceId);
  }

  async stop(request: AuthenticatedPlatformRequest, id: string, input: { expectedRevision?: number }, workspaceId?: string) {
    await this.transaction(async tx => {
      const batch = await this.load(request, id, workspaceId, tx);
      if (!(await this.access.teaching(request.adminUser, 'iam.user.create_learner', batch.cloudWorkspaceId!, batch.classId!, tx)).ok) throw new ForbiddenException('无权停止原创建批次。');
      if (batch.stoppedAt) return;
      revision(batch, input);
      if (batch.confirmationState === 'validating') {
        await tx.importBatch.update({ where: { id }, data: { confirmationState: 'rejected', confirmationErrorCode: 'IMPORT_CONFIRM_STOPPED', confirmationToken: null, confirmationLeaseExpiresAt: null, stoppedAt: new Date(), revision: { increment: 1 } } });
        await recordPlatformAudit(tx, request, 'teaching_import_confirmation_stop', id, { classId: batch.classId }, 'teaching_import');
        return;
      }
      let stopped = 0;
      for (const row of batch.rows) if (row.identityOperation && stoppable(row.identityOperation)) {
        stopped += (await tx.identityAccountOperation.updateMany({ where: { id: row.identityOperation.id, stage: 'intent', externalSubject: null,
          state: { in: ['queued', 'pending', 'running'] } }, data: { state: 'superseded', executionToken: null, leaseExpiresAt: null, stage: 'stopped', errorCode: 'import_stopped', encryptedCredential: null } })).count;
      }
      await tx.importBatch.update({ where: { id }, data: { stoppedAt: new Date(), revision: { increment: 1 } } });
      await recordPlatformAudit(tx, request, 'teaching_import_stop', id, { classId: batch.classId, stopped }, 'teaching_import');
    });
    return this.detail(request, id, {}, workspaceId);
  }

  async renewCredential(request: AuthenticatedPlatformRequest, id: string, rowId: string, input: { expectedUpdatedAt?: string; password?: string }, workspaceId?: string) {
    if (!input || input.password !== undefined && typeof input.password !== 'string') throw new BadRequestException('凭据恢复参数无效。');
    const rules = readImportPasswordPolicy(await this.directory.passwordPolicy());
    const password = checkedPassword(input.password ?? '', rules);
    await this.transaction(async tx => {
      const batch = await this.load(request, id, workspaceId, tx, true);
      const op = batch.rows.find(row => row.id === rowId)?.identityOperation;
      if (!op || !renewable(op) || op.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new ConflictException('原行状态已变化，不能重新生成待创建凭据。');
      await this.assertBatchNamesAvailable(tx, batch.classId!, [normalizeLearnerUsername((op.requestData as OperationData).username)], op.id);
      await this.accounts.assertDirectoryActor(request, tx);
      const expiresAt = credentialExpiry();
      await tx.identityAccountOperation.update({ where: { id: op.id }, data: { state: 'queued', stage: 'intent', errorCode: null,
        credentialVersion: (op.credentialVersion ?? 0) + 1, credentialExpiresAt: expiresAt, credentialMaterialExpiresAt: expiresAt, credentialReadyAt: null, credentialClaimedAt: null,
        encryptedCredential: encryptIdentityCredential(learnerCreateCredentialContext(op.id, op.targetUserId, expiresAt), password),
        requestData: { ...(op.requestData as Prisma.JsonObject), credentialActorUserId: request.adminUser.id, recoveryActorUserId: request.adminUser.id, credentialPasswordSource: input.password ? 'custom' : 'random' } } });
      await tx.importBatch.update({ where: { id }, data: { revision: { increment: 1 } } });
      await recordPlatformAudit(tx, request, 'teaching_import_credential_renew', op.targetUserId,
        { operationId: op.id, importBatchId: id, originalActorUserId: op.actorUserId, credentialRecipientUserId: request.adminUser.id, credentialVersion: (op.credentialVersion ?? 0) + 1 }, 'teaching_learner');
    });
    return this.detail(request, id, {}, workspaceId);
  }

  async result(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string) {
    const detail = await this.detail(request, id, { page: '1', pageSize: '500' }, workspaceId);
    const header = ['原行号', '班级', '用户名', '结果', '原因', '账号状态', '班级期限'];
    const rows = detail.items!.map(row => [String(row.lineNumber), detail.class.name, row.username, importRowStatusLabel(row.status), row.message,
      importAccountStateLabel(row.accountState), detail.class.expiresAt ?? '']);
    return '\ufeff' + [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n');
  }

  passwordRecords(request: AuthenticatedPlatformRequest, id: string, input: { operationIds?: string[] }, workspaceId?: string) {
    return this.withPasswordRecords(request, id, input, workspaceId, 'teaching_import_passwords_read', items => ({ items }));
  }

  credentials(request: AuthenticatedPlatformRequest, id: string, input: { operationIds?: string[] }, workspaceId?: string) {
    return this.withPasswordRecords(request, id, input, workspaceId, 'teaching_import_passwords_download', items => textWorkbook([
      ['班级', '班级代码', '用户名', '平台最近设置的密码'], ...items.map(item => [item.className, item.classCode, item.username, item.password]),
    ]));
  }

  private withPasswordRecords<T>(request: AuthenticatedPlatformRequest, id: string, input: { operationIds?: string[] }, workspaceId: string | undefined,
    auditAction: string, render: (items: Awaited<ReturnType<TeachingLearnerAccountsService['credentialInTransaction']>>[]) => T) {
    const ids = input?.operationIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(value => typeof value !== 'string') || new Set(ids).size !== ids.length) throw new BadRequestException('请选择要查看的账号密码。');
    return this.transaction(async tx => {
      const batch = await this.load(request, id, workspaceId, tx);
      const operations = await tx.identityAccountOperation.findMany({ where: { id: { in: ids } } });
      const selected = ids.map(operationId => {
        const op = operations.find(value => value.id === operationId);
        const row = op ? batch.rows.find(value => value.platformUserId === op.targetUserId && value.identityOperation?.state === 'completed') : null;
        if (!op || !row) throw credentialSelectionChanged([]);
        return { op, row };
      });
      const items: Awaited<ReturnType<TeachingLearnerAccountsService['credentialInTransaction']>>[] = [];
      for (const { op, row } of selected) {
        try { items.push(await this.accounts.credentialInTransaction(request, op.id, workspaceId, tx, batch.classId!)); }
        catch (error) {
          if (error instanceof HttpException && error.getStatus() >= 500) throw new HttpException({ code: 'PASSWORD_RECORD_VALIDATION_UNAVAILABLE', message: '所选账号密码暂时无法读取或核验，请重试。', invalidRowIds: [row.id] }, 503);
          if (error instanceof HttpException && error.getStatus() === 403) throw error;
          if (error instanceof HttpException && typeof error.getResponse() === 'object' && (error.getResponse() as { code?: string }).code === 'PASSWORD_OPERATION_PENDING') throw error;
          throw credentialSelectionChanged([row.id]);
        }
      }
      const result = render(items);
      await this.accounts.assertDirectoryActor(request, tx);
      await this.authorize(request, batch.classId!, workspaceId, tx, false);
      const currentUsers = await tx.platformUser.findMany({ where: { id: { in: selected.map(item => item.op.targetUserId) } }, include: learnerInclude });
      for (const { op, row } of selected) {
        const user = currentUsers.find(value => value.id === op.targetUserId);
        const current = await tx.identityAccountOperation.findUniqueOrThrow({ where: { id: op.id } });
        if (!importCredentialAvailable(current, user, request.adminUser.id, batch.classId!)) throw credentialSelectionChanged([row.id]);
        if (!(await this.access.teaching(request.adminUser, 'teaching.learner.password.read', user!.cloudWorkspaceId!, batch.classId!, tx)).ok) throw passwordReadForbidden();
        await assertCurrentPasswordOperation(tx, current, user!);
      }
      await recordPlatformAudit(tx, request, auditAction, id, { classId: batch.classId, operationIds: ids, count: ids.length }, 'teaching_import');
      return result;
    });
  }

  private async assertBatchNamesAvailable(tx: Prisma.TransactionClient, classId: string, names: string[], excludeOperationId?: string) {
    if ((await this.previewService.occupiedNames(tx, classId, names, excludeOperationId)).size) {
      throw new ConflictException({ code: 'IMPORT_RECHECK_REQUIRED', message: '本班同名学员或未完成开通操作已变化，请重新预检。' });
    }
  }

  private present(request: AuthenticatedPlatformRequest, batch: Batch, query: Page, target: BatchClass,
    { admin, createAllowed, resetAllowed, readAllowed }: BatchPermissions, people: Awaited<ReturnType<typeof batchPeople>>, withRows: boolean) {
    const { page, pageSize } = pagination(query, 500);
    const actor = (userId: string | null) => {
      if (!userId) return null;
      const profile = people.actors.get(userId);
      return { id: userId, name: profile?.displayName?.trim() || profile?.loginUsername?.trim() || '未知' };
    };
    const summary = { total: batch.rows.length, created: 0, skipped: 0, pending: 0, running: 0, failed: 0, unknown: 0, stopped: 0, credentialAvailable: 0 };
    const items = batch.rows.map(row => {
      const op = row.identityOperation, user = row.platformUserId ? people.users.get(row.platformUserId) : undefined;
      const delivery = user ? people.deliveries.get(user.id) ?? null : null;
      const status = row.action === 'skip' ? 'skipped' : op?.state === 'superseded' ? 'stopped' : op?.state ?? 'pending';
      const credentialAvailable = Boolean(readAllowed && delivery && !people.pendingUsers.has(delivery.targetUserId)
        && importCredentialAvailable(delivery, user, request.adminUser.id, target.id));
      if (status === 'completed') summary.created++;
      else if (status === 'skipped') summary.skipped++;
      else if (status === 'identity_unconfirmed') summary.unknown++;
      else if (status === 'failed') summary.failed++;
      else if (status === 'running') summary.running++;
      else if (status === 'stopped') summary.stopped++;
      else summary.pending++;
      if (credentialAvailable) summary.credentialAvailable++;
      const credentialState = !readAllowed ? 'forbidden' : op && !['completed', 'failed', 'superseded'].includes(op.state)
        || user && people.pendingUsers.has(user.id) ? 'pending' : credentialAvailable ? 'available' : 'unavailable';
      return { id: row.id, lineNumber: row.lineNumber, username: row.username, normalizedUsername: row.normalizedUsername, passwordSource: op ? (op.requestData as OperationData).credentialPasswordSource ?? row.passwordSource : row.passwordSource,
        action: row.action, status, errorCode: op?.errorCode ?? row.errorCode, message: message(status, op?.errorCode ?? row.errorCode), userId: row.platformUserId,
        operationId: row.identityOperationId, stage: op?.stage ?? null, updatedAt: op?.updatedAt ?? batch.createdAt,
        credentialAvailable, credentialState, credentialRecipient: actor(recipientId(delivery)), deliveryOperationId: delivery?.id ?? null, passwordSetAt: delivery?.passwordSetAt ?? null, credentialExpiresAt: null, accountState: user ? !admin && !user.classEnrollments.some(enrollment => enrollment.classId === target.id) ? 'out_of_class' : accountAccessIssue(user) ?? 'active' : null,
        allowedActions: { retry: Boolean(createAllowed && op && retryable(op)), reconcile: Boolean(op && admin && op.state === 'identity_unconfirmed' && !leased(op)),
          renewCredential: Boolean(createAllowed && op && renewable(op)), resetPassword: Boolean(resetAllowed && op?.state === 'completed' && user && !ordinaryLearnerIssue(user) && !accountAccessIssue(user) && user.classEnrollments.some(enrollment => enrollment.classId === target.id && !enrollment.removedAt && !enrollment.legacyReviewRequired && !enrollment.class.deletedAt)) },
        reconciliation: op && admin && op.state === 'identity_unconfirmed' ? { username: (op.requestData as OperationData).technicalUsername, subject: op.externalSubject, issuer: op.issuer } : null };
    });
    const valid = Boolean(target.expiresAt && new Date(target.expiresAt) > new Date() && !target.deletedAt);
    const status = batch.confirmationState === 'validating' ? 'confirming' : batch.confirmationState === 'rejected' ? 'rejected' : summary.unknown || summary.failed || items.some(row => row.status === 'pending') ? 'needs_attention'
      : summary.running || summary.pending ? 'running' : summary.stopped ? 'stopped' : 'completed';
    return { id: batch.id, identityVersion: 2 as const, class: { id: target.id, name: target.name, code: target.code, expiresAt: target.expiresAt, lifecycleVersion: target.lifecycleVersion },
      confirmationState: batch.confirmationState ?? 'accepted', confirmationErrorCode: batch.confirmationErrorCode, confirmationLeaseExpiresAt: batch.confirmationLeaseExpiresAt,
      credentialRecoveryAllowed: false, actorUserId: batch.actorUserId, initiator: actor(batch.actorUserId)!, createdAt: batch.createdAt, confirmedAt: batch.confirmedAt, stoppedAt: batch.stoppedAt, revision: batch.revision, status, summary,
      allowedActions: { retry: createAllowed && valid && items.some(row => row.allowedActions.retry), stop: createAllowed && !batch.stoppedAt && (batch.confirmationState === 'validating' || batch.rows.some(row => row.identityOperation && stoppable(row.identityOperation))), viewPasswords: valid && summary.credentialAvailable > 0, claimCredentials: valid && summary.credentialAvailable > 0 },
      ...(withRows ? { confirmationRequest: batch.confirmationRequest, items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize } : {}) };
  }

  private async load(request: AuthenticatedPlatformRequest, id: string, workspaceId?: string, tx: Prisma.TransactionClient = this.prisma, write = false) {
    const batch = await tx.importBatch.findUnique({ where: { id }, include: batchInclude });
    if (!batch || batch.identityVersion !== 2 || !batch.classId) throw new NotFoundException('导入批次不存在。');
    const target = await this.authorize(request, batch.classId, workspaceId, tx, write);
    if (target.cloudWorkspaceId !== batch.cloudWorkspaceId) throw new ConflictException('批次原业务空间已变化，请联系管理员核验。');
    return batch;
  }
  private async authorize(request: AuthenticatedPlatformRequest, classId: string, workspaceId: string | undefined, tx: Prisma.TransactionClient, write: boolean) {
    const classRow = await tx.teachingClass.findUnique({ where: { id: classId } });
    if (!classRow?.cloudWorkspaceId) throw new NotFoundException('班级不存在。');
    const read = !write && await this.access.teaching(request.adminUser, 'teaching.learner.password.read', classRow.cloudWorkspaceId, classId, tx);
    const target = await this.classes.manageable(request.adminUser, classId, workspaceId, read && read.ok ? 'teaching.learner.password.read' : 'teaching.class.manage', tx, write);
    const create = await this.access.teaching(request.adminUser, 'iam.user.create_learner', target.cloudWorkspaceId!, classId, tx);
    const reset = write ? null : await this.access.teaching(request.adminUser, 'teaching.learner.reset_password', target.cloudWorkspaceId!, classId, tx);
    if (!create.ok && !reset?.ok && !(read && read.ok)) throw new ForbiddenException('无权管理本班学员导入。');
    if (write && (!target.expiresAt || new Date(target.expiresAt) <= new Date())) throw new ConflictException('班级已到期或有效期未确认。');
    return target;
  }
  private transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => { await lockAuthorization(tx); return work(tx); }, { timeout: 120000, maxWait: 30000 }));
  }
}

function lineSelection(value: unknown) {
  if (!Array.isArray(value) || value.length > 500 || value.some(item => !Number.isInteger(item) || item < 2) || new Set(value).size !== value.length) throw new BadRequestException('创建和跳过行选择无效。');
  return new Set<number>(value);
}
function checkedPassword(value: string, rules: ReturnType<typeof readImportPasswordPolicy>) {
  const password = value ? identityPassword(value) : generateImportPassword(rules);
  const issue = importPasswordIssue(password, rules);
  if (issue) throw new BadRequestException({ code: 'PASSWORD_POLICY', message: issue });
  return password;
}

function pagination(query: Page, max = 100) {
  const page = Number(query.page ?? 1), pageSize = Number(query.pageSize ?? 25);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > max) throw new BadRequestException('分页参数无效。');
  return { page, pageSize };
}
function revision(batch: Batch, input: { expectedRevision?: number }) {
  if (input?.expectedRevision !== batch.revision) throw new ConflictException('批次已变化，请刷新后操作。');
}
function leased(op: IdentityAccountOperation) { return Boolean(op.leaseExpiresAt && op.leaseExpiresAt > new Date()); }
function retryable(op: IdentityAccountOperation) { return !leased(op) && op.state === 'pending' && (Boolean(op.externalSubject) || op.stage === 'intent') && !['credential_expired', 'identity_validation'].includes(op.errorCode ?? ''); }
function renewable(op: IdentityAccountOperation) { return !leased(op) && !op.externalSubject && (op.stage === 'intent' || op.stage === 'identity_rejected') && ['queued', 'pending', 'failed'].includes(op.state); }
function stoppable(op: IdentityAccountOperation) { return !op.externalSubject && op.stage === 'intent' && ['queued', 'pending', 'running'].includes(op.state); }

function importRowStatusLabel(status: string) {
  const labels: Record<string, string> = { skipped: '已跳过', queued: '等待创建', running: '创建中', completed: '已创建', pending: '待恢复', failed: '失败', identity_unconfirmed: '目录结果待核验', stopped: '已停止' };
  return labels[status] ?? '状态待核验';
}
function importAccountStateLabel(state: string | null) {
  if (state === null) return '未在本批创建';
  if (state.startsWith('class_expired')) return '班级已到期';
  if (state.startsWith('class_unassigned')) return '等待分班';
  if (state.startsWith('teacher_manual_disabled:')) return '本班老师手工禁用';
  const labels: Record<string, string> = { active: '正常', out_of_class: '已离开本班', account_disabled: '已停用', account_deleted: '登录账号已删除',
    manual_disabled: '账号被手工禁用', external_disabled: '外部身份已停用', identity_sync_pending: '身份同步待完成', password_reset_pending: '密码更新待完成',
    account_delete_pending: '登录账号删除待完成', current_class_required: '等待分班', no_active_class: '等待分班', class_expiry_review_required: '班级期限待核验',
    fixed_workspace_unavailable: '业务空间不可用', identity_review_required: '身份待核验', legacy_review: '历史身份待核验' };
  return labels[state] ?? '账号权限待核验';
}
function message(status: string, code: string | null) {
  const reasons: Record<string, string> = { credential_expired: '待创建凭据已过期，请明确重新生成后继续原行。', identity_validation: '密码或账号资料未满足当前目录策略，请重新生成待创建凭据。',
    directory_outcome_unknown: '目录结果未知，请先核验原操作 subject。', authorization_or_class_changed: '执行者权限、目录或班级已变化，请复核后恢复原行。', identity_conflict: '目录身份冲突，请联系管理员核验原操作。', import_stopped: '尚未开始项已停止。', USER_SKIPPED: '本行已明确跳过。', USERNAME_INVALID: '用户名格式不符合要求。', DUPLICATE_USERNAME: '文件内有同名用户名。', ALREADY_ENROLLED: '已在本班，保留原账号与密码。', EXISTING_USERNAME: '本班已有同名记录，请核验身份。', PENDING_OPERATION: '本班同名学员的原开通记录待处理。', PASSWORD_POLICY: '初始密码不满足当前身份服务策略。' };
  return code ? code.split(',').map(value => reasons[value] ?? '处理原因待核验。').join(' ') : status === 'completed' ? '学员账号已创建。' : status === 'queued' ? '已受理，等待后台创建。' : status === 'running' ? '后台正在处理。' : '请按当前状态处理原操作。';
}

function credentialSelectionChanged(invalidRowIds: string[]) {
  return new ConflictException({ code: 'PASSWORD_SELECTION_CHANGED', message: '部分账号密码记录、权限或账号状态已变化，请刷新所选行后重试。', invalidRowIds: [...new Set(invalidRowIds)] });
}

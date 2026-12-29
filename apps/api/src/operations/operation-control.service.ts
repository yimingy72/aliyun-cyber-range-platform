import { BadRequestException, ConflictException, HttpException, Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';

import type { AuthenticatedPlatformRequest, RequestAuthContext } from '../auth/request-auth-context';
import type { CreateIdempotentOperationInput, IdempotentOperationRecord, OperationAuditEventInput } from '../admin/admin-record.types';
import { requireCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';
import { redactMcpMetadata } from '../auth/mcp-response.interceptor';
import { PrismaService } from '../database/prisma.service';
import { AdminTransactionsService, toIdempotentOperationRecord, toOperationConfirmationRecord, toOperationJson } from '../database/admin-transactions.service';
import { appendOperationAuditEventQuery, consumeOperationConfirmationQuery, getIdempotentOperationQuery } from '../database/admin-queries';

const SENSITIVE_KEYS = new Set(['password', 'defaultPassword', 'token', 'accessToken', 'refreshToken', 'vncUrl', 'webTerminalUrl', 'accessKeyId', 'accessKeySecret']);
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export type OperationRequestMetadata = {
  requestId: string;
  idempotencyKey: string | null;
  confirmationId: string | null;
};

export function readOperationRequestMetadata(request: AuthenticatedPlatformRequest): OperationRequestMetadata {
  return {
    requestId: readHeader(request, 'x-request-id') ?? randomUUID(),
    idempotencyKey: readHeader(request, 'x-idempotency-key') ?? readHeader(request, 'idempotency-key'),
    confirmationId: readHeader(request, 'x-confirmation-id') ?? readHeader(request, 'x-operation-confirmation-id'),
  };
}

@Injectable()
export class OperationControlService {
  private readonly adminTx: AdminTransactionsService;
  constructor(private readonly prisma: PrismaService, @Optional() adminTx?: AdminTransactionsService) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  private updateOp(id: string, input: { status?: 'accepted' | 'succeeded' | 'failed'; result?: Record<string, unknown> | null; errorCode?: string | null }) {
    return this.prisma.idempotentOperation.update({
      where: { id },
      data: {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.result !== undefined ? { result: toOperationJson(input.result) } : {}),
        ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      },
    }).then(toIdempotentOperationRecord);
  }

  prepareRangeRecoveryIntake(context: RequestAuthContext, metadata: OperationRequestMetadata, rangeInstanceId: string, trigger: 'retry' | 'destroy'): CreateIdempotentOperationInput {
    const key = metadata.idempotencyKey;
    if (!key || key.length > 128) throw new BadRequestException('恢复请求缺少有效的操作标识，请刷新页面后重新提交。');
    const cloudWorkspaceId = requireCurrentCloudWorkspaceId();
    return { cloudWorkspaceId, actorUserId: context.user.id, toolName: `web_range_instance_${trigger}`, idempotencyKey: key,
      operationId: randomUUID(), argumentsHash: hash({ cloudWorkspaceId, arguments: { rangeInstanceId, trigger } }) };
  }

  async readRangeRecoveryIntake(operation: CreateIdempotentOperationInput) {
    const previous = await getIdempotentOperationQuery(this.prisma, operation.actorUserId, operation.toolName, operation.idempotencyKey);
    if (previous) this.existing(previous, operation.argumentsHash, operation.cloudWorkspaceId!);
    return previous;
  }

  async executeRangeRecoveryIntake(input: { context: RequestAuthContext; metadata: OperationRequestMetadata; rangeInstanceId: string;
    trigger: 'retry' | 'destroy'; execute: (operation: CreateIdempotentOperationInput) => Promise<{ id: string }> }) {
    const operation = this.prepareRangeRecoveryIntake(input.context, input.metadata, input.rangeInstanceId, input.trigger);
    const recordedId = (record: IdempotentOperationRecord) => {
      if (typeof record.result?.id === 'string') return record.result.id;
      throw new ConflictException({ code: record.status === 'failed' ? 'OPERATION_REJECTED' : 'OPERATION_IN_PROGRESS',
        message: record.status === 'failed' ? '原恢复请求未受理，请处理原因后重新发起。' : '恢复结果尚未确认，请继续查询原请求。' });
    };
    const previous = await this.readRangeRecoveryIntake(operation);
    if (previous) return recordedId(previous);
    const audit = { cloudWorkspaceId: operation.cloudWorkspaceId, operationId: operation.operationId,
      requestId: input.metadata.requestId, actorUserId: input.context.user.id, source: input.context.source, oauthClientId: input.context.oauthClientId,
      toolName: operation.toolName, targetType: 'range_instance', targetId: input.rangeInstanceId,
      sanitizedInput: { rangeInstanceId: input.rangeInstanceId, trigger: input.trigger } };
    await this.audit({ ...audit, phase: 'requested' });
    try {
      const job = await input.execute(operation);
      const receipt = await this.readRangeRecoveryIntake(operation);
      await this.audit({ ...audit, operationId: receipt?.operationId ?? operation.operationId, phase: 'dispatched', jobId: job.id });
      return job.id;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() >= 400 && error.getStatus() < 500) {
        const terminal = await this.adminTx.rejectRangeInstanceIntake(operation, `HTTP_${error.getStatus()}`);
        if (typeof terminal.result?.id === 'string') return recordedId(terminal);
      }
      await this.audit({ ...audit, phase: 'failed', errorCode: errorCodeFor(error) });
      throw error;
    }
  }

  async executeIdempotent(input: {
    context: RequestAuthContext;
    metadata: OperationRequestMetadata;
    toolName: string;
    arguments: Record<string, unknown>;
    targetType: string;
    execute: () => Promise<Record<string, unknown>>;
  }) {
    const key = input.metadata.idempotencyKey;
    if (!key || key.length > 128) throw new BadRequestException('A stable x-idempotency-key of at most 128 characters is required');
    const cloudWorkspaceId = requireCurrentCloudWorkspaceId();
    const argumentsHash = hash({ cloudWorkspaceId, arguments: input.arguments });
    const operation = await this.begin(cloudWorkspaceId, input.context.user.id, input.toolName, key, argumentsHash);
    if ('existing' in operation && operation.existing) {
      const previous = this.existing(operation.existing, argumentsHash, cloudWorkspaceId);
      if (previous.result) return previous.result;
      throw new ConflictException({ code: previous.status === 'failed' ? 'OPERATION_FAILED' : 'OPERATION_IN_PROGRESS',
        operationId: previous.operationId, message: '创建请求已受理或结果待核验，请检查实例列表；相同请求不会再次创建资源。' });
    }
    const auditBase = { cloudWorkspaceId, operationId: operation.operationId, requestId: input.metadata.requestId,
      actorUserId: input.context.user.id, source: input.context.source, oauthClientId: input.context.oauthClientId,
      toolName: input.toolName, targetType: input.targetType, sanitizedInput: input.arguments };
    let result: Record<string, unknown>;
    try {
      await this.audit({ ...auditBase, phase: 'requested' });
      // Retried launch responses must not persist generated guest passwords in the operation ledger.
      result = redactMcpMetadata(await input.execute()) as Record<string, unknown>;
    } catch (error) {
      const errorCode = errorCodeFor(error);
      await this.updateOp(operation.id, { status: 'failed', errorCode });
      await this.audit({ ...auditBase, phase: 'failed', errorCode });
      throw error;
    }
    // This records successful intake; the returned job/instance still carries its provisioning status.
    await this.updateOp(operation.id, { status: 'succeeded', result, errorCode: null });
    await this.audit({ ...auditBase, phase: 'dispatched', jobId: typeof result.lastJobId === 'string' ? result.lastJobId : null });
    return result;
  }

  async audit(input: OperationAuditEventInput) {
    const cloudWorkspaceId = requireCurrentCloudWorkspaceId();
    if (input.cloudWorkspaceId && input.cloudWorkspaceId !== cloudWorkspaceId) {
      throw new ConflictException('Operation audit does not match the current cloud workspace');
    }
    return appendOperationAuditEventQuery(this.prisma, {
      ...input,
      cloudWorkspaceId,
      sanitizedInput: sanitize(input.sanitizedInput ?? null),
    });
  }

  async executeConfirmed<TResult extends Record<string, unknown>>(input: {
    context: RequestAuthContext;
    metadata: OperationRequestMetadata;
    toolName: string;
    arguments: Record<string, unknown>;
    targetType: string;
    targetId?: string | null;
    resolveConfirmation: () => Promise<{ targetId: string | null; targetSnapshot: Record<string, unknown> | null; summary: Record<string, unknown> }>;
    execute: (confirmedTarget: Record<string, unknown> | null) => Promise<TResult>;
    receiptSettlement?: (result: TResult) => { status: 'accepted' | 'succeeded' | 'failed'; errorCode?: string };
  }) {
    const cloudWorkspaceId = requireCurrentCloudWorkspaceId();
    const argumentsHash = hash({ cloudWorkspaceId, arguments: input.arguments });
    const auditBase = {
      cloudWorkspaceId,
      requestId: input.metadata.requestId,
      actorUserId: input.context.user.id,
      source: input.context.source,
      oauthClientId: input.context.oauthClientId,
      toolName: input.toolName,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      sanitizedInput: input.arguments,
    } satisfies Omit<OperationAuditEventInput, 'operationId' | 'phase'>;

    await this.audit({ ...auditBase, operationId: `request:${input.metadata.requestId}`, phase: 'requested' });

    const rawConfirmation = input.metadata.confirmationId
      ? await this.prisma.operationConfirmation.findUnique({ where: { id: input.metadata.confirmationId } })
      : null;
    const confirmation = rawConfirmation ? toOperationConfirmationRecord(rawConfirmation) : null;
    const idempotencyKey = input.metadata.idempotencyKey ?? confirmation?.idempotencyKey ?? randomUUID();

    if (input.metadata.confirmationId && (
      !confirmation ||
      confirmation.cloudWorkspaceId !== cloudWorkspaceId ||
      confirmation.actorUserId !== input.context.user.id ||
      confirmation.oauthClientId !== (input.context.oauthClientId ?? 'web') ||
      confirmation.toolName !== input.toolName ||
      confirmation.argumentsHash !== argumentsHash ||
      confirmation.idempotencyKey !== idempotencyKey
    )) {
      throw new ConflictException('Operation confirmation does not match this request');
    }

    const existing = await getIdempotentOperationQuery(
      this.prisma,
      input.context.user.id,
      input.toolName,
      idempotencyKey,
    );
    if (existing) {
      return this.existing(existing, argumentsHash, cloudWorkspaceId);
    }

    if (!input.metadata.confirmationId) {
      const resolved = await input.resolveConfirmation();
      const confirmation = toOperationConfirmationRecord(await this.prisma.operationConfirmation.create({
        data: {
          cloudWorkspaceId,
          actorUserId: input.context.user.id,
          oauthClientId: input.context.oauthClientId ?? 'web',
          toolName: input.toolName,
          argumentsHash,
          targetSnapshot: toOperationJson(sanitize(resolved.targetSnapshot)),
          idempotencyKey,
          expiresAt: new Date(Date.now() + CONFIRMATION_TTL_MS),
        },
      }));

      await this.audit({
        ...auditBase,
        operationId: confirmation.id,
        phase: 'confirmation_required',
        targetId: resolved.targetId,
        errorCode: 'CONFIRMATION_REQUIRED',
      });

      throw new ConflictException({
        code: 'CONFIRMATION_REQUIRED',
        confirmationId: confirmation.id,
        idempotencyKey,
        summary: resolved.summary,
      });
    }

    if (
      !confirmation ||
      !(await consumeOperationConfirmationQuery(this.prisma, confirmation.id, new Date()))
    ) {
      throw new ConflictException('Operation confirmation does not match this request');
    }

    await this.audit({ ...auditBase, operationId: confirmation.id, phase: 'confirmed' });

    const operation = await this.begin(cloudWorkspaceId, input.context.user.id, input.toolName, idempotencyKey, argumentsHash);
    if ('existing' in operation && operation.existing) {
      return this.existing(operation.existing, argumentsHash, cloudWorkspaceId);
    }

    try {
      const result = await input.execute(confirmation.targetSnapshot);
      const jobId = typeof result.jobId === 'string' ? result.jobId : null;
      if (jobId) {
        await this.updateOp(operation.id, { result });
        await this.audit({ ...auditBase, operationId: operation.operationId, phase: 'dispatched', jobId });
        // Close the dispatch/completion race: the worker may have finished before
        // its audit association became visible. Later completions use its finalizer.
        const job = await this.prisma.provisionJob.findUnique({ where: { id: jobId } });
        if (job && (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled')) {
          const status = job.status === 'succeeded' ? 'succeeded' : 'failed';
          const errorCode = job.status === 'cancelled' ? 'PROVISIONING_CANCELLED' : status === 'failed' ? 'PROVISIONING_FAILED' : null;
          await this.updateOp(operation.id, { status, result, errorCode });
          await this.audit({ ...auditBase, operationId: operation.operationId, phase: status, jobId, errorCode });
        }
      } else {
        const { status, errorCode = null } = input.receiptSettlement?.(result) ?? { status: 'succeeded' as const };
        await this.updateOp(operation.id, { status, result, errorCode });
        await this.audit({ ...auditBase, operationId: operation.operationId, phase: status === 'accepted' ? 'dispatched' : status, errorCode });
      }
      return { operationId: operation.operationId, ...result };
    } catch (error) {
      const errorCode = errorCodeFor(error);
      await this.updateOp(operation.id, { status: 'failed', errorCode });
      await this.audit({ ...auditBase, operationId: operation.operationId, phase: 'failed', errorCode });
      throw error;
    }
  }

  private async begin(cloudWorkspaceId: string, actorUserId: string, toolName: string, idempotencyKey: string, argumentsHash: string) {
    const operationId = randomUUID();
    try {
      const operation = toIdempotentOperationRecord(await this.prisma.idempotentOperation.create({ data: { cloudWorkspaceId, actorUserId, toolName, idempotencyKey, argumentsHash, operationId } }));
      return { id: operation.id, operationId };
    } catch (error) {
      const existing = await getIdempotentOperationQuery(this.prisma, actorUserId, toolName, idempotencyKey);
      if (existing) {
        return { existing };
      }
      throw error;
    }
  }

  private existing(operation: IdempotentOperationRecord, argumentsHash: string, cloudWorkspaceId: string) {
    if (operation.cloudWorkspaceId !== cloudWorkspaceId || operation.argumentsHash !== argumentsHash) {
      throw new ConflictException('Operation idempotency key is already bound to different arguments');
    }
    return {
      operationId: operation.operationId,
      status: operation.status,
      result: operation.result,
      errorCode: operation.errorCode,
    };
  }
}

function readHeader(request: AuthenticatedPlatformRequest, name: string) {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('base64url');
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, normalize(child)]));
}

function sanitize(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !SENSITIVE_KEYS.has(key))
      .map(([key, child]) => [key, Array.isArray(child) ? child.map((item) => sanitize(item) ?? item) : sanitize(child) ?? child]),
  );
}

function errorCodeFor(error: unknown) {
  if (error instanceof HttpException) {
    return `HTTP_${error.getStatus()}`;
  }
  return 'INTERNAL_ERROR';
}

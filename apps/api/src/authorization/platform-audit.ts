import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { readOperationRequestMetadata } from '../operations/operation-control.service';

// Global identity/authorization changes have no cloud workspace. Commit the receipt with the mutation.
export function recordPlatformAudit(tx: Prisma.TransactionClient, request: AuthenticatedPlatformRequest,
  action: string, targetId: string, changes?: Prisma.InputJsonValue, targetType = 'platform_authorization') {
  return tx.platformAuditEvent.create({ data: platformAuditData(request, action, targetId, changes, targetType) });
}

export function platformAuditData(request: AuthenticatedPlatformRequest,
  action: string, targetId: string, changes?: Prisma.InputJsonValue, targetType = 'platform_authorization'): Prisma.PlatformAuditEventCreateManyInput {
  return {
    requestId: readOperationRequestMetadata(request).requestId, actorUserId: request.adminUser.id,
    source: request.authContext.source, oauthClientId: request.authContext.oauthClientId,
    action, targetType, targetId, ...(changes === undefined ? {} : { changes }),
  };
}

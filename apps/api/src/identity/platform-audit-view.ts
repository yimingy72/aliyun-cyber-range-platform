import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { isPermission } from '../authorization/permission-catalog';

const assignmentActions = ['platform_role_assign', 'platform_role_revoke', 'platform_role_assignment_archive'];
const roleActions = ['platform_role_create', 'platform_role_update', 'platform_role_delete'];
const accountTargets = ['platform_account', 'teaching_learner'];
const workspaceBindAction = 'platform_account_workspace_bind';

export function accountAuditFilter(userId: string): Prisma.PlatformAuditEventWhereInput {
  return { OR: [
    { targetType: { in: accountTargets }, targetId: userId },
    { targetType: 'platform_authorization', action: workspaceBindAction, targetId: userId },
    { targetType: 'platform_authorization', action: { in: assignmentActions }, changes: { path: ['userId'], equals: userId } },
  ] };
}

export function auditTargetKind(type: string, action: string) {
  if (type !== 'platform_authorization') return type;
  if (action === workspaceBindAction) return 'platform_account';
  if (assignmentActions.includes(action)) return 'role_assignment';
  if (roleActions.includes(action)) return 'role';
  return type;
}

function object(value: Prisma.JsonValue | null | undefined): Prisma.JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function auditText(value: Prisma.JsonValue | null, key: string) {
  const text = object(value)?.[key];
  return typeof text === 'string' && text.trim() ? text.trim() : null;
}

const snapshotNameFields: Record<string, readonly string[]> = {
  platform_account: ['displayName', 'loginUsername', 'username'],
  teaching_learner: ['displayName', 'loginUsername', 'username'],
  role: ['name'],
  role_assignment: ['roleName'],
  teaching_class: ['name', 'className'],
  theory_question: ['title', 'questionTitle'],
  theory_paper: ['title', 'paperTitle'],
  theory_assessment: ['title', 'taskTitle'],
};

export function auditSnapshotName(value: Prisma.JsonValue | null, kind: string) {
  const root = object(value);
  const keys = Object.hasOwn(snapshotNameFields, kind) ? snapshotNameFields[kind]! : [];
  for (const snapshot of [object(root?.after), root, object(root?.before)]) {
    for (const key of keys) {
      const name = auditText(snapshot, key);
      if (name) return name;
    }
  }
  return null;
}

const safeDetailFields = ['status', 'cloudWorkspaceId', 'roleKey', 'scopeType', 'scopeId', 'affectedUsers', 'operationId',
  'expiresAt', 'classId', 'jobId', 'versionId', 'paperVersionId', 'errorCode'];

export function auditDetails(value: Prisma.JsonValue | null, kind: string) {
  const fields = [...safeDetailFields, ...(Object.hasOwn(snapshotNameFields, kind) ? snapshotNameFields[kind]! : [])];
  if (kind === 'role_assignment') fields.push('userId', 'roleId', 'grantedByUserId', 'createdAt', 'revokedAt');
  const details = (value: Prisma.JsonValue | null): Prisma.JsonObject => {
    const selected: Prisma.JsonObject = {};
    for (const [key, field] of Object.entries(object(value) ?? {})) {
      if (fields.includes(key) && (field === null || ['string', 'number', 'boolean'].includes(typeof field))) selected[key] = field;
      if (kind === 'role' && key === 'permissions' && Array.isArray(field)) {
        selected.permissions = field.filter((permission): permission is string => typeof permission === 'string' && isPermission(permission));
      }
      if (kind === 'platform_account' && key === 'roles' && Array.isArray(field)) {
        selected.roles = field
          .filter((entry): entry is Prisma.JsonObject => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Prisma.JsonObject).roleKey === 'string'))
          .map((entry) => ({
            roleKey: String(entry.roleKey),
            ...(typeof entry.scopeType === 'string' ? { scopeType: entry.scopeType } : {}),
          }));
      }
      if (kind === 'platform_account' && key === 'permissionOverrides' && Array.isArray(field)) {
        selected.permissionOverrides = field
          .filter((entry): entry is Prisma.JsonObject => Boolean(
            entry && typeof entry === 'object' && !Array.isArray(entry)
            && typeof (entry as Prisma.JsonObject).permission === 'string'
            && isPermission(String((entry as Prisma.JsonObject).permission))
            && ((entry as Prisma.JsonObject).effect === 'grant' || (entry as Prisma.JsonObject).effect === 'deny'),
          ))
          .map((entry) => ({
            permission: String(entry.permission),
            effect: String(entry.effect),
          }));
      }
    }
    return selected;
  };
  const root = object(value);
  if (!root) return null;
  const safe = details(root);
  for (const key of ['before', 'after']) {
    const snapshot = object(root[key]);
    if (snapshot) safe[key] = details(snapshot);
  }
  return safe;
}

export function isAuditAccount(kind: string) {
  return accountTargets.includes(kind);
}

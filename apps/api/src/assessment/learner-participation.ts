import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import { effectivePermissions } from '../authorization/permission-catalog';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { isClassBlock } from '../teaching/class-lifecycle-policy';

type RawEnrollment = {
  classId: string;
  username: string | null;
  normalizedUsername: string | null;
  removedAt: string | null;
  legacyReviewRequired: boolean;
  class: {
    id: string;
    name: string;
    code: string;
    expiresAt: string | null;
    deletedAt: string | null;
    cloudWorkspaceId: string | null;
    cloudWorkspace: {
      id: string;
      archivedAt: string | null;
      isReadOnly: boolean;
      accountUid: string | null;
    } | null;
  };
};

type RawRole = { key: string; permissions: string[] };
type RawOverride = { permission: string; effect: 'grant' | 'deny' };

type RawLearnerRow = {
  id: string;
  status: string;
  lifecycleType: string;
  cloudWorkspaceId: string | null;
  accountDeletedAt: Date | null;
  accessBlockReasons: string[];
  classDisabledByOperationId: string | null;
  identityDisabledByOperationId: string | null;
  oidcIssuer: string | null;
  oidcSubject: string | null;
  enrollments: RawEnrollment[];
  roles: RawRole[];
  overrides?: RawOverride[];
  pendingPhases: string[];
};

const parseUtcDate = (value: string | null | undefined): Date | null => (value ? new Date(value) : null);

export type LearnerParticipationEnrollment = {
  classId: string;
  username: string | null;
  normalizedUsername: string | null;
  removedAt: Date | null;
  legacyReviewRequired: boolean;
  class: {
    id: string;
    name: string;
    code: string;
    expiresAt: Date | null;
    deletedAt: Date | null;
    cloudWorkspaceId: string | null;
    cloudWorkspace: {
      id: string;
      archivedAt: Date | null;
      isReadOnly: boolean;
      accountUid: string | null;
    } | null;
  };
};

export type LearnerParticipationSnapshot = {
  issue: string | null;
  enrollments: LearnerParticipationEnrollment[];
  current: LearnerParticipationEnrollment | undefined;
  enrollmentForClass: (classId: string) => LearnerParticipationEnrollment | undefined;
  classOwnedExpiry: boolean;
  evaluateAt: (at: Date) => { issue: string | null; classOwnedExpiry: boolean };
};

export async function readLearnerParticipation(
  tx: Prisma.TransactionClient,
  userIds: string[],
  now: Date,
): Promise<Map<string, LearnerParticipationSnapshot>> {
  const uniqueIds = [...new Set(userIds)];
  if (!uniqueIds.length) return new Map();

  const rows = await tx.$queryRaw<RawLearnerRow[]>`
    SELECT
      u.id,
      u.status::text AS status,
      u."lifecycleType"::text AS "lifecycleType",
      u."cloudWorkspaceId",
      u."accountDeletedAt",
      u."accessBlockReasons",
      u."classDisabledByOperationId",
      u."identityDisabledByOperationId",
      u."oidcIssuer",
      u."oidcSubject",
      COALESCE(e.enrollments, '[]'::jsonb) AS enrollments,
      COALESCE(r.roles, '[]'::jsonb) AS roles,
      COALESCE(o.overrides, '[]'::jsonb) AS overrides,
      COALESCE(p.phases, ARRAY[]::text[]) AS "pendingPhases"
    FROM "PlatformUser" u
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'classId', ce."classId",
        'username', ce.username,
        'normalizedUsername', ce."normalizedUsername",
        'removedAt', to_char(ce."removedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'legacyReviewRequired', ce."legacyReviewRequired",
        'class', jsonb_build_object(
          'id', tc.id,
          'name', tc.name,
          'code', tc.code,
          'expiresAt', to_char(tc."expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'deletedAt', to_char(tc."deletedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'cloudWorkspaceId', tc."cloudWorkspaceId",
          'cloudWorkspace', CASE WHEN cw.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', cw.id,
            'archivedAt', to_char(cw."archivedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'isReadOnly', cw."isReadOnly",
            'accountUid', cw."accountUid"
          ) END
        )
      ) ORDER BY ce."createdAt" ASC, ce.id ASC) AS enrollments
      FROM "ClassEnrollment" ce
      JOIN "TeachingClass" tc ON tc.id = ce."classId"
      LEFT JOIN "CloudWorkspace" cw ON cw.id = tc."cloudWorkspaceId"
      WHERE ce."userId" = u.id AND ce."removedAt" IS NULL AND ce."legacyReviewRequired" = false
    ) e ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'key', pr.key,
        'permissions', COALESCE(rp.perms, '[]'::jsonb)
      )) AS roles
      FROM "UserRoleAssignment" ura
      JOIN "PlatformRole" pr ON pr.id = ura."roleId"
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(prp.permission) AS perms
        FROM "PlatformRolePermission" prp
        WHERE prp."roleId" = pr.id
      ) rp ON true
      WHERE ura."userId" = u.id AND ura.status = 'active' AND ura."scopeType" = 'platform' AND ura."scopeId" = ''
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'permission', upo.permission,
        'effect', upo.effect::text
      )) AS overrides
      FROM "UserPermissionOverride" upo
      WHERE upo."userId" = u.id AND upo."scopeType" = 'platform' AND upo."scopeId" = ''
    ) o ON true
    LEFT JOIN LATERAL (
      SELECT array_agg(ip.phase) AS phases
      FROM "IdentityProvisioning" ip
      WHERE ip."platformUserId" = u.id AND ip.phase <> 'completed'
    ) p ON true
    WHERE u.id IN (${Prisma.join(uniqueIds)})`;

  return new Map(rows.map(row => {
    const classEnrollments = (Array.isArray(row.enrollments) ? row.enrollments : []).map(enr => ({
      classId: enr.classId,
      username: enr.username,
      normalizedUsername: enr.normalizedUsername,
      removedAt: parseUtcDate(enr.removedAt),
      legacyReviewRequired: enr.legacyReviewRequired,
      class: {
        id: enr.class.id,
        name: enr.class.name,
        code: enr.class.code,
        expiresAt: parseUtcDate(enr.class.expiresAt),
        deletedAt: parseUtcDate(enr.class.deletedAt),
        cloudWorkspaceId: enr.class.cloudWorkspaceId,
        cloudWorkspace: enr.class.cloudWorkspace ? {
          id: enr.class.cloudWorkspace.id,
          archivedAt: parseUtcDate(enr.class.cloudWorkspace.archivedAt),
          isReadOnly: enr.class.cloudWorkspace.isReadOnly,
          accountUid: enr.class.cloudWorkspace.accountUid,
        } : null,
      },
    }));
    const enrollments = classEnrollments.filter(
      enr => !enr.removedAt && !enr.legacyReviewRequired && !enr.class.deletedAt,
    );
    const current = enrollments[0] ?? classEnrollments[0];
    const enrollmentForClass = (classId: string) => enrollments.find(enr => enr.classId === classId);
    const roles = Array.isArray(row.roles) ? row.roles : [];
    const permissions = new Set<string>(roles.flatMap(role => effectivePermissions(role.key, Array.isArray(role.permissions) ? role.permissions : [])));
    const overrides = Array.isArray(row.overrides) ? row.overrides : [];
    for (const override of overrides) {
      if (override?.effect === 'grant' && typeof override.permission === 'string') permissions.add(override.permission);
    }
    for (const override of overrides) {
      if (override?.effect === 'deny' && typeof override.permission === 'string') permissions.delete(override.permission);
    }
    const blocked = (row.pendingPhases ?? []).some(phase => provisioningBlocksAccess(phase));
    const identityValid = row.lifecycleType === 'class_managed' && hasCurrentOidcIdentity(row);
    const participationAllowed = permissions.has('module.assessment.access') && permissions.has('learning.task.participate') && !blocked;
    const accessAccount = {
      status: row.status,
      lifecycleType: row.lifecycleType,
      cloudWorkspaceId: row.cloudWorkspaceId,
      accountDeletedAt: row.accountDeletedAt,
      accessBlockReasons: row.accessBlockReasons ?? [],
      classEnrollments,
    } as unknown as NonNullable<Parameters<typeof accountAccessIssue>[0]>;
    const canBeClassOwnedExpiry = identityValid && participationAllowed
      && (row.accessBlockReasons ?? []).every(isClassBlock)
      && (row.status === 'active' || Boolean(row.classDisabledByOperationId && !row.identityDisabledByOperationId));
    const evaluateAt = (at: Date) => {
      const issue = !identityValid ? 'identity_unavailable' : !participationAllowed ? 'participation_unavailable' : accountAccessIssue(accessAccount, at);
      const classOwnedExpiry = canBeClassOwnedExpiry
        && accountAccessIssue({ ...accessAccount, status: 'active', accessBlockReasons: [] }, at) === 'class_expired';
      return { issue, classOwnedExpiry };
    };
    const { issue, classOwnedExpiry } = evaluateAt(now);
    return [row.id, { issue, enrollments, current, enrollmentForClass, classOwnedExpiry, evaluateAt }] as const;
  }));
}

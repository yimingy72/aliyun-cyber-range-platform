import { hasTeachingCreator, rebuildOrigin } from './teaching-instance-origin';
import { isIP } from 'node:net';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';

function fields(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// Only this download reads runtimeCredentials. Directory queries also serve read-only staff.
export async function readTaskCredentialRows(tx: Prisma.TransactionClient, scope: Prisma.RangeInstanceWhereInput,
  classId: string, taskPaperVersionId: string) {
  const rows: string[][] = [];
  let afterId: string | undefined;
  for (;;) {
    const now = new Date();
    const instances = await tx.rangeInstance.findMany({
      where: { AND: [scope, { id: { gt: afterId }, status: 'running', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        ownerUser: { lifecycleType: 'class_managed', status: 'active', accountDeletedAt: null, accessBlockReasons: { isEmpty: true },
          classEnrollments: { some: { classId, removedAt: null, legacyReviewRequired: false } } },
        teachingAttempt: { state: 'in_progress', environmentCloseRequestedAt: null, startedAt: { lte: now }, deadline: { gt: now }, participant: { revokedAt: null } },
        teachingPaperItem: { questionVersion: { type: 'practical' } },
      }] },
      orderBy: { id: 'asc' }, take: 250,
      select: { id: true, name: true, instanceMode: true, creatorUserId: true, rebuildOrigin, teachingAttemptId: true, teachingPaperItemId: true, ownerUserId: true, cloudWorkspaceId: true,
        ownerUser: { select: { cloudWorkspaceId: true } }, resourceSummary: true, accessEntry: true, powerControl: true,
        singleInstanceConfig: true, runtimeCredentials: true, teachingPaperItem: { select: { paperVersionId: true } },
        teachingAttempt: { select: { number: true, userId: true, paperSnapshot: { select: { paperVersionId: true } },
          participant: { select: { username: true } } } } },
    });
    for (const instance of instances) {
      const attempt = instance.teachingAttempt;
      if (!attempt || instance.ownerUserId !== attempt.userId || !hasTeachingCreator(instance)
        || instance.ownerUser?.cloudWorkspaceId !== instance.cloudWorkspaceId
        || instance.teachingPaperItem?.paperVersionId !== (attempt.paperSnapshot?.paperVersionId ?? taskPaperVersionId)) continue;
      const resources = fields(instance.resourceSummary);
      if (resources.mode !== 'opentofu' && resources.mode !== 'ecs-native') continue;
      const credentials = fields(instance.runtimeCredentials);
      const entry = fields(instance.accessEntry);
      const observed = fields(fields(instance.powerControl).hosts);
      const singleHost = fields(instance.singleInstanceConfig).hostKey;
      for (const [key, hostId] of Object.entries(fields(resources.hostIds))) {
        if (typeof hostId !== 'string' || !hostId || instance.instanceMode === 'single' && key !== singleHost) continue;
        const { username, password } = fields(credentials[key]);
        if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) continue;
        const fact = fields(observed[key]);
        const addresses = [...(entry.hostRole === key ? [entry.publicIp, entry.privateIp] : []),
          ...(fact.instanceId === hostId ? [fact.publicIp, fact.privateIp] : [])];
        const address = addresses.find((value): value is string => typeof value === 'string' && Boolean(isIP(value)));
        rows.push([attempt.participant.username, instance.name, String(attempt.number), key, address ?? '', username, password]);
      }
    }
    if (instances.length < 250) return rows;
    afterId = instances[instances.length - 1].id;
  }
}

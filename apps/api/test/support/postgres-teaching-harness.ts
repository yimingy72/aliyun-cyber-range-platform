import { randomUUID } from 'node:crypto';
import { fromBuffer } from 'yauzl';

import type { PrismaService } from '../../src/database/prisma.service';

const ALLOWED_LOCAL_PG_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  'm02-postgres',
  'r12-postgres',
  'teaching-ci-postgres',
  'postgres',
]);

export function assertLocalTestDatabaseUrl(url: string, label = 'PostgreSQL test', expectedPath?: string): void {
  const parsed = new URL(url);
  if (!ALLOWED_LOCAL_PG_HOSTS.has(parsed.hostname)) {
    throw new Error(`${label} requires an isolated local PostgreSQL host (got ${parsed.hostname})`);
  }
  if (expectedPath && parsed.pathname !== expectedPath) {
    throw new Error(`${label} requires database path ${expectedPath} (got ${parsed.pathname})`);
  }
}

export function unzipBuffer(file: Buffer): Promise<Record<string, string>> {
  return new Promise<Record<string, string>>((resolve, reject) => {
    fromBuffer(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) {
        reject(error ?? new Error('Missing ZIP'));
        return;
      }
      const contents: Record<string, string> = {};
      zip.on('error', reject);
      zip.on('end', () => resolve(contents));
      zip.on('entry', (entry) =>
        zip.openReadStream(entry, (readError, stream) => {
          if (readError || !stream) {
            reject(readError ?? new Error('Missing ZIP entry'));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on('error', reject);
          stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          stream.on('end', () => {
            contents[entry.fileName] = Buffer.concat(chunks).toString('utf8');
            zip.readEntry();
          });
        }),
      );
      zip.readEntry();
    });
  });
}

export async function seedR12WorkspacesAndClass(
  db: PrismaService,
  opts: {
    id: (name: string) => string;
    issuer: string;
    identities: Map<string, { id: string; username: string; firstName: string; enabled: boolean }>;
  },
): Promise<void> {
  const { id, issuer, identities } = opts;
  await db.cloudWorkspace.createMany({
    data: ['a', 'b'].map((name) => ({
      id: id(`space-${name}`),
      provider: 'alibaba_cloud',
      accountUid: id(`account-${name}`),
      displayName: name,
    })),
  });
  for (const name of ['admin', 'teacher', 'copartner', 'outsider']) {
    const workspaceId = name === 'admin' ? null : id('space-a');
    const subject = id(`subject-${name}`);
    identities.set(subject, { id: subject, username: id(name), firstName: name, enabled: true });
    await db.platformUser.create({
      data: {
        id: id(name),
        username: id(name),
        loginUsername: id(name),
        passwordHash: '',
        oidcIssuer: issuer,
        oidcSubject: subject,
        lifecycleType: 'staff',
        cloudWorkspaceId: workspaceId,
      },
    });
    await db.userRoleAssignment.create({
      data: {
        id: id(`grant-${name}`),
        userId: id(name),
        roleId: name === 'admin' ? 'role-platform-admin' : 'role-teacher',
        scopeType: name === 'admin' ? 'platform' : 'workspace',
        scopeId: workspaceId ?? '',
      },
    });
    if (workspaceId) {
      await db.workspaceMembership.create({
        data: { id: randomUUID(), userId: id(name), cloudWorkspaceId: workspaceId, source: 'fixture' },
      });
    }
  }
  await db.teachingClass.create({
    data: {
      id: id('class'),
      name: '本班',
      code: id('code'),
      cloudWorkspaceId: id('space-a'),
      createdByUserId: id('teacher'),
      expiresAt: new Date('2099-01-01'),
      teachers: { create: [{ userId: id('teacher') }, { userId: id('copartner') }] },
    },
  });
}

export async function cleanupR12ImportData(
  db: PrismaService,
  prefix: string,
  options: { preserveDeletedUsers?: boolean } = {},
): Promise<void> {
  const batches = await db.importBatch.findMany({ where: { actorUserId: { startsWith: prefix } }, select: { id: true } });
  const batchIds = batches.map((batch) => batch.id);
  const operations = await db.identityAccountOperation.findMany({
    where: { actorUserId: { startsWith: prefix } },
    select: { targetUserId: true },
  });
  const targetIds = operations.map((op) => op.targetUserId);
  const userWhere = { OR: [{ id: { startsWith: prefix } }, { id: { in: targetIds } }] };
  const userIds = (await db.platformUser.findMany({ where: userWhere, select: { id: true } })).map((user) => user.id);
  await db.platformAuditEvent.deleteMany({
    where: { OR: [{ actorUserId: { startsWith: prefix } }, { targetId: { in: [...batchIds, ...targetIds] } }] },
  });
  await db.importCredentialRecoveryRow.deleteMany({ where: { recovery: { batchId: { in: batchIds } } } });
  await db.importCredentialRecovery.deleteMany({ where: { batchId: { in: batchIds } } });
  await db.importRow.deleteMany({ where: { batchId: { in: batchIds } } });
  await db.importBatch.deleteMany({ where: { id: { in: batchIds } } });
  await db.identityProvisioning.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.classIdentityOperation.deleteMany({ where: { userId: { in: userIds } } });
  await db.identityAccountOperation.deleteMany({ where: { actorUserId: { startsWith: prefix } } });
  await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
  await db.classTeacher.deleteMany({ where: { classId: { startsWith: prefix } } });
  await db.teachingClass.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
  await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
  await db.platformUser.deleteMany({
    where: options.preserveDeletedUsers ? { id: { in: userIds }, accountDeletedAt: null } : { id: { in: userIds } },
  });
  await db.platformRolePermission.deleteMany({ where: { roleId: { startsWith: prefix } } });
  await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.cloudWorkspace.deleteMany({
    where: options.preserveDeletedUsers
      ? { id: { startsWith: prefix }, platformUserRows: { none: {} } }
      : { id: { startsWith: prefix } },
  });
}

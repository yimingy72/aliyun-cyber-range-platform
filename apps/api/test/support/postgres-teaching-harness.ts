import { randomUUID } from 'node:crypto';
import { UnauthorizedException, type INestApplication, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import http from 'supertest';
import { fromBuffer } from 'yauzl';

import { AdminAuthGuard } from '../../src/admin/admin-auth.guard';
import { OidcJwtVerifier } from '../../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../../src/admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../../src/auth/cloud-workspace-scope';
import { KeycloakIdentityService } from '../../src/auth/keycloak-identity.service';
import type { AuthenticatedPlatformRequest } from '../../src/auth/request-auth-context';
import { PlatformAccessService } from '../../src/authorization/platform-access.service';
import { configureApp } from '../../src/bootstrap/configure-app';
import { PrismaService } from '../../src/database/prisma.service';
import { KeycloakAccountProvisioner } from '../../src/identity/keycloak-account-provisioner';
import { startFakeKeycloakServer } from './fake-keycloak-http-server';

const ALLOWED_LOCAL_PG_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  'm02-postgres',
  'r12-postgres',
  'teaching-ci-postgres',
  'postgres',
  'billing-v2-postgres',
  'packed-image-test-postgres',
  'worker-transaction-test-postgres',
  'vpc-read-pacing-postgres',
]);

export function assertLocalTestDatabaseUrl(
  url: string,
  label = 'PostgreSQL test',
  expectedPath?: string,
): void {
  const parsed = new URL(url);
  if (!ALLOWED_LOCAL_PG_HOSTS.has(parsed.hostname))
    throw new Error(`${label} requires an isolated local PostgreSQL host (got ${parsed.hostname})`);
  if (expectedPath && parsed.pathname !== expectedPath)
    throw new Error(`${label} requires database path ${expectedPath} (got ${parsed.pathname})`);
}

export function makeTeachingActor(
  idFn: (name: string) => string,
  name = 'teacher',
  extra: Record<string, unknown> = {},
) {
  const isAdmin = name === 'admin' || name.startsWith('admin-');
  return {
    id: idFn(name),
    username: idFn(name),
    role: (isAdmin ? 'admin' : 'user') as 'admin' | 'user',
    isPlatformManager: isAdmin,
    ...extra,
  };
}

export function makeTeachingRequest(
  idFn: (name: string) => string,
  name = 'teacher',
  opts: { headers?: Record<string, string>; extraUser?: Record<string, unknown> } = {},
): AuthenticatedPlatformRequest {
  const adminUser = makeTeachingActor(idFn, name, opts.extraUser);
  return {
    headers: { ...(opts.headers ?? {}) },
    adminUser,
    authContext: { user: adminUser, source: 'web', oauthClientId: 'fixture' },
  } as AuthenticatedPlatformRequest;
}

export async function createTeachingKeycloakApp(opts: {
  db: PrismaService;
  access: PlatformAccessService;
  issuer: () => string;
  id: (name: string) => string;
  controllers: Type<any>[];
  providers: any[];
  confirmActive: (subject: string) => Promise<{ username: string }>;
  subjectFromToken?: (token: string) => string;
  configure?: boolean;
}) {
  const module = await Test.createTestingModule({
    controllers: opts.controllers,
    providers: [
      AdminAuthGuard,
      OidcPrincipalResolver,
      { provide: PrismaService, useValue: opts.db },
      { provide: PlatformAccessService, useValue: opts.access },
      {
        provide: OidcJwtVerifier,
        useValue: {
          verifyAccessToken: async (token: string) => ({
            issuer: opts.issuer(),
            subject: opts.subjectFromToken
              ? opts.subjectFromToken(token)
              : opts.id(`subject-${token.split('.')[0]}`),
            authorizedParty: 'cyber-range',
          }),
        },
      },
      { provide: KeycloakIdentityService, useValue: { confirmActive: opts.confirmActive } },
      ...opts.providers,
    ],
  }).compile();
  const app = module.createNestApplication();
  if (opts.configure !== false) configureApp(app);
  await app.init();
  return { module, app };
}

export async function createActiveDbKeycloakCheck(db: PrismaService) {
  return async (subject: string) => {
    const user = await runInSystemCloudWorkspaceScope(() =>
      db.platformUser.findFirst({ where: { oidcSubject: subject } }),
    );
    if (user?.status !== 'active') throw new UnauthorizedException('Inactive test identity');
    return { username: user.username };
  };
}

export function unzipBuffer(file: Buffer): Promise<Record<string, string>> {
  return new Promise<Record<string, string>>((resolve, reject) => {
    fromBuffer(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error ?? new Error('Missing ZIP'));
      const contents: Record<string, string> = {};
      zip
        .on('error', reject)
        .on('end', () => resolve(contents))
        .on('entry', (entry) =>
          zip.openReadStream(entry, (readError, stream) => {
            if (readError || !stream) return reject(readError ?? new Error('Missing ZIP entry'));
            const chunks: Buffer[] = [];
            stream
              .on('error', reject)
              .on('data', (chunk) => chunks.push(Buffer.from(chunk)))
              .on('end', () => {
                contents[entry.fileName] = Buffer.concat(chunks).toString('utf8');
                zip.readEntry();
              });
          }),
        );
      zip.readEntry();
    });
  });
}

export async function seedTeachingWorkspaces(
  db: PrismaService,
  id: (name: string) => string,
  names: string[] = ['a', 'b'],
) {
  await db.cloudWorkspace.createMany({
    data: names.map((name) => ({
      id: id(`space-${name}`),
      provider: 'alibaba_cloud',
      accountUid: id(`account-${name}`),
      displayName: name,
    })),
  });
}

export async function seedTeachingUser(
  db: PrismaService,
  opts: {
    id: (name: string) => string;
    name: string;
    issuer: string;
    workspaceId: string | null;
    roleId?: string;
    scopeType: 'platform' | 'workspace';
    scopeId?: string;
    lifecycleType?: 'staff' | 'class_managed' | 'legacy_review';
    membership?: boolean;
    username?: string;
    displayName?: string;
    grantId?: string;
    identities?: Map<string, any>;
  },
) {
  const subject = opts.id(`subject-${opts.name}`);
  opts.identities?.set(subject, {
    id: subject,
    username: opts.id(opts.name),
    firstName: opts.name,
    displayName: opts.displayName ?? opts.name,
    enabled: true,
    protectedIdentity: false,
  });
  await db.platformUser.create({
    data: {
      id: opts.id(opts.name),
      username: opts.username ?? opts.id(opts.name),
      loginUsername: opts.id(opts.name),
      ...(opts.displayName ? { displayName: opts.displayName } : {}),
      passwordHash: '',
      oidcIssuer: opts.issuer,
      oidcSubject: subject,
      lifecycleType: opts.lifecycleType ?? 'staff',
      cloudWorkspaceId: opts.workspaceId,
    },
  });
  if (opts.roleId)
    await db.userRoleAssignment.create({
      data: {
        id: opts.grantId ?? opts.id(`grant-${opts.name}`),
        userId: opts.id(opts.name),
        roleId: opts.roleId,
        scopeType: opts.scopeType,
        scopeId: opts.scopeId ?? (opts.scopeType === 'workspace' ? (opts.workspaceId ?? '') : ''),
      },
    });
  if (opts.membership && opts.workspaceId)
    await db.workspaceMembership.create({
      data: {
        id: randomUUID(),
        userId: opts.id(opts.name),
        cloudWorkspaceId: opts.workspaceId,
        source: 'fixture',
      },
    });
}

export async function seedR12WorkspacesAndClass(
  db: PrismaService,
  opts: { id: (name: string) => string; issuer: string; identities: Map<string, any> },
): Promise<void> {
  const { id, issuer, identities } = opts;
  await seedTeachingWorkspaces(db, id, ['a', 'b']);
  for (const name of ['admin', 'teacher', 'copartner', 'outsider']) {
    const workspaceId = name === 'admin' ? null : id('space-a');
    await seedTeachingUser(db, {
      id,
      name,
      issuer,
      workspaceId,
      roleId: name === 'admin' ? 'role-platform-admin' : 'role-teacher',
      scopeType: name === 'admin' ? 'platform' : 'workspace',
      membership: Boolean(workspaceId),
      identities,
    });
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
  options: { preserveDeletedUsers?: boolean; includeRanges?: boolean } = {},
): Promise<void> {
  const batchIds = (
    await db.importBatch.findMany({ where: { actorUserId: { startsWith: prefix } }, select: { id: true } })
  ).map((b) => b.id);
  const targetIds = (
    await db.identityAccountOperation.findMany({
      where: { OR: [{ actorUserId: { startsWith: prefix } }, { id: { startsWith: prefix } }] },
      select: { targetUserId: true },
    })
  ).map((o) => o.targetUserId);
  const userIds = (
    await db.platformUser.findMany({
      where: {
        OR: [
          { id: { startsWith: prefix } },
          { id: { in: targetIds } },
          { classEnrollments: { some: { classId: { startsWith: prefix } } } },
        ],
      },
      select: { id: true },
    })
  ).map((u) => u.id);
  if (options.includeRanges) {
    await db.billingLedgerResource.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.provisionJob.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.rangeInstance.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.rangeTemplate.deleteMany({ where: { id: { startsWith: prefix } } });
  }
  await db.platformAuditEvent.deleteMany({
    where: {
      OR: [
        { actorUserId: { startsWith: prefix } },
        { targetId: { in: [...batchIds, ...targetIds, ...userIds] } },
      ],
    },
  });
  await db.importCredentialRecoveryRow.deleteMany({ where: { recovery: { batchId: { in: batchIds } } } });
  await db.importCredentialRecovery.deleteMany({ where: { batchId: { in: batchIds } } });
  await db.importRow.deleteMany({ where: { batchId: { in: batchIds } } });
  await db.importBatch.deleteMany({ where: { id: { in: batchIds } } });
  await db.identityProvisioning.deleteMany({
    where: { OR: [{ id: { startsWith: prefix } }, { platformUserId: { in: userIds } }] },
  });
  await db.classIdentityOperation.deleteMany({ where: { userId: { in: userIds } } });
  await db.identityAccountOperation.deleteMany({
    where: {
      OR: [
        { actorUserId: { startsWith: prefix } },
        { targetUserId: { in: userIds } },
        { id: { startsWith: prefix } },
      ],
    },
  });
  await db.classEnrollment.deleteMany({ where: { userId: { in: userIds } } });
  await db.classTeacher.deleteMany({
    where: { OR: [{ classId: { startsWith: prefix } }, { userId: { in: userIds } }] },
  });
  await db.teachingClass.deleteMany({
    where: { OR: [{ id: { startsWith: prefix } }, { createdByUserId: { in: userIds } }] },
  });
  await db.userRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
  await db.workspaceMembership.deleteMany({ where: { userId: { in: userIds } } });
  await db.platformUser.deleteMany({
    where: options.preserveDeletedUsers
      ? { id: { in: userIds }, accountDeletedAt: null }
      : { id: { in: userIds } },
  });
  await db.platformRolePermission.deleteMany({ where: { roleId: { startsWith: prefix } } });
  await db.platformRole.deleteMany({
    where: { OR: [{ id: { startsWith: prefix } }, { preset: false, name: { startsWith: prefix } }] },
  });
  await db.cloudWorkspace.deleteMany({
    where: options.preserveDeletedUsers
      ? { id: { startsWith: prefix }, platformUserRows: { none: {} } }
      : { id: { startsWith: prefix } },
  });
}

export const FAKE_TIMER_REAL_IO = {
  doNotFake: [
    'hrtime',
    'nextTick',
    'performance',
    'queueMicrotask',
    'setImmediate',
    'clearImmediate',
    'setInterval',
    'clearInterval',
    'setTimeout',
    'clearTimeout',
  ] as Array<
    | 'hrtime'
    | 'nextTick'
    | 'performance'
    | 'queueMicrotask'
    | 'setImmediate'
    | 'clearImmediate'
    | 'setInterval'
    | 'clearInterval'
    | 'setTimeout'
    | 'clearTimeout'
  >,
};

export function bufferParser(res: any, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res
    .on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)))
    .on('end', () => cb(null, Buffer.concat(chunks)))
    .on('error', cb);
}

export async function withDeferredRejectTrigger<T>(
  db: PrismaService,
  opts: {
    name: string;
    table: string;
    event?: 'INSERT' | 'UPDATE';
    conditionSql: string;
    errorMessage: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const trigger = opts.name.replace(/-/g, '_');
  await runInSystemCloudWorkspaceScope(() =>
    db.$executeRawUnsafe(
      `CREATE FUNCTION "${trigger}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${opts.errorMessage}'; END; $$`,
    ),
  );
  try {
    await runInSystemCloudWorkspaceScope(() =>
      db.$executeRawUnsafe(
        `CREATE CONSTRAINT TRIGGER "${trigger}" AFTER ${opts.event ?? 'INSERT'} ON "${opts.table}" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (${opts.conditionSql}) EXECUTE FUNCTION "${trigger}"()`,
      ),
    );
    return await fn();
  } finally {
    await runInSystemCloudWorkspaceScope(() =>
      db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigger}" ON "${opts.table}"`),
    );
    await runInSystemCloudWorkspaceScope(() =>
      db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${trigger}"()`),
    );
  }
}

export async function seedSingleWithReceipt(
  db: PrismaService,
  opts: {
    id: string;
    name: string;
    cloudWorkspaceId: string;
    ownerUserId: string;
    provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
    cloudAccountContextId: string;
    cloudAccountUid: string;
    regionId?: string;
    zoneId?: string;
    hostKey?: string;
    hostId: string;
    jobId: string;
    expiresAt?: Date;
    runtimeCredentials?: Record<string, unknown>;
    teachingAttemptId?: string;
    teachingPaperItemId?: string;
  },
) {
  const provider = opts.provider ?? 'alibaba_cloud',
    regionId = opts.regionId ?? 'cn-hangzhou',
    zoneId = opts.zoneId ?? 'cn-hangzhou-h',
    hostKey = opts.hostKey ?? 'main',
    now = Date.now();
  const row = await db.rangeInstance.create({
    data: {
      id: opts.id,
      name: opts.name,
      status: 'running',
      instanceMode: 'single',
      cloudWorkspaceId: opts.cloudWorkspaceId,
      ownerUserId: opts.ownerUserId,
      creatorUserId: opts.ownerUserId,
      expiresAt: opts.expiresAt,
      teachingAttemptId: opts.teachingAttemptId,
      teachingPaperItemId: opts.teachingPaperItemId,
      singleInstanceConfig: {
        cloudAccountContextId: opts.cloudAccountContextId,
        cloudAccountUid: opts.cloudAccountUid,
        regionId,
        zoneId,
        hostKey,
        nativeCreateJobId: opts.jobId,
      },
      resourceSummary: { mode: 'ecs-native', hostIds: { [hostKey]: opts.hostId } },
      ...(opts.runtimeCredentials ? { runtimeCredentials: opts.runtimeCredentials as any } : {}),
    },
  });
  await db.provisionJob.create({
    data: {
      id: opts.jobId,
      rangeInstanceId: opts.id,
      cloudWorkspaceId: opts.cloudWorkspaceId,
      jobType: 'create',
      triggeredBy: opts.ownerUserId,
      startedAt: new Date(now - 180_000),
      finishedAt: new Date(now - 120_000),
      status: 'succeeded',
    },
  });
  await db.provisionJobStepLog.create({
    data: {
      jobId: opts.jobId,
      cloudWorkspaceId: opts.cloudWorkspaceId,
      stepName: 'single_instance_creation_receipt',
      status: 'succeeded',
      message: JSON.stringify({
        version: 1,
        cloudProvider: provider,
        cloudWorkspaceId: opts.cloudWorkspaceId,
        rangeInstanceId: opts.id,
        sourceJobId: opts.jobId,
        ownerUserId: opts.ownerUserId,
        executionContext: {
          provider,
          cloudAccountContextId: opts.cloudAccountContextId,
          cloudAccountUid: opts.cloudAccountUid,
          regionId,
          zoneId,
        },
        resources: { hostIds: { [hostKey]: opts.hostId } },
      }),
    },
  });
  return row;
}

export async function createWorkspaceRoleGrant(
  db: PrismaService,
  opts: {
    roleId: string;
    grantId: string;
    userId: string;
    workspaceId: string;
    name?: string;
    permissions: readonly string[];
  },
) {
  await db.platformRole.create({
    data: {
      id: opts.roleId,
      key: opts.roleId,
      name: opts.name ?? opts.roleId,
      description: '',
      permissions: { create: opts.permissions.map((permission) => ({ permission })) },
    },
  });
  await db.userRoleAssignment.create({
    data: {
      id: opts.grantId,
      userId: opts.userId,
      roleId: opts.roleId,
      scopeType: 'workspace',
      scopeId: opts.workspaceId,
    },
  });
}

export function makeMockAlibabaPowerCloud(opts: {
  resolveHost: (hostId: string) => {
    InstanceId: string;
    RegionId: string;
    Status: string;
    Tags: { Tag: Array<{ TagKey: string; TagValue: string }> };
  };
  initiallyStopped?: string[];
  onDiskRead?: (hostId: string) => Promise<void> | void;
  networkDigest?: string;
  publicIp?: (stopped: boolean) => string | null;
}) {
  const stopped = new Set(opts.initiallyStopped ?? []),
    times = new Map<string, string>();
  return {
    stopped,
    times,
    verifyAccount: jest.fn(),
    assertEconomicalSupported: jest.fn(),
    host: jest.fn(async (_account: unknown, hostId: string) => ({
      ...opts.resolveHost(hostId),
      Status: stopped.has(hostId) ? 'Stopped' : 'Running',
      StoppedMode: stopped.has(hostId) ? 'StopCharging' : null,
      AutoReleaseTime: times.get(hostId),
    })),
    tags: (host: { Tags: { Tag: Array<{ TagKey: string; TagValue: string }> } }) =>
      Object.fromEntries(host.Tags.Tag.map((tag) => [tag.TagKey, tag.TagValue])),
    disks: jest.fn(async (_account: unknown, hostId: string) => {
      await opts.onDiskRead?.(hostId);
      return [{ DiskId: `disk-${hostId}`, InstanceId: hostId, Type: 'system' }];
    }),
    networkDigest: () => opts.networkDigest ?? 'original-network',
    runningReady: (host: { Status: string }) => host.Status === 'Running',
    fact: (host: { InstanceId: string; Status: string; StoppedMode: string | null }) => ({
      instanceId: host.InstanceId,
      status: host.Status,
      stoppedMode: host.StoppedMode,
      publicIp: opts.publicIp ? opts.publicIp(stopped.has(host.InstanceId)) : null,
      checkedAt: new Date().toISOString(),
    }),
    modifyReleaseTime: jest.fn(async (_account: unknown, hostId: string, when: string) => {
      times.set(hostId, when);
      return { requestId: 'expiry' };
    }),
    stopEconomical: jest.fn(async (_account: unknown, hostId: string) => {
      stopped.add(hostId);
      return { requestId: 'stop-receipt' };
    }),
    start: jest.fn(async (_account: unknown, hostId: string) => {
      stopped.delete(hostId);
      return { requestId: 'start-receipt' };
    }),
  };
}

export function applyTeachingAuthEnv(opts: {
  issuer: string;
  tokenUrl?: string;
  baseUrl?: string;
  realm?: string;
  clientId?: string;
  provisionerClientId?: string;
  provisionerClientSecret?: string;
  encryptionKey?: string;
  extra?: Record<string, string>;
}): () => void {
  const prev = { ...process.env };
  Object.assign(process.env, {
    PLATFORM_RBAC_MODE: 'enforce',
    PLATFORM_AUTH_MODE: 'keycloak',
    OIDC_ISSUER: opts.issuer,
    OIDC_UNIFIED_CLIENT_ID: opts.clientId ?? 'cyber-range',
    ...(opts.encryptionKey !== undefined ? { IDENTITY_CREDENTIAL_ENCRYPTION_KEY: opts.encryptionKey } : {}),
    ...(opts.provisionerClientId ? { KEYCLOAK_PROVISIONER_CLIENT_ID: opts.provisionerClientId } : {}),
    ...(opts.provisionerClientSecret
      ? { KEYCLOAK_PROVISIONER_CLIENT_SECRET: opts.provisionerClientSecret }
      : {}),
    ...(opts.tokenUrl ? { OIDC_TOKEN_ENDPOINT: opts.tokenUrl } : {}),
    ...(opts.baseUrl ? { KEYCLOAK_ADMIN_BASE_URL: opts.baseUrl } : {}),
    ...(opts.realm ? { KEYCLOAK_REALM: opts.realm } : {}),
    ...(opts.extra ?? {}),
  });
  return () => {
    process.env = prev;
  };
}

export function createR12ImportHelpers(opts: {
  getDb: () => PrismaService;
  id: (name: string) => string;
  request: (name?: string) => AuthenticatedPlatformRequest;
  getImports: () => {
    detail: (...a: any[]) => Promise<any>;
    confirm: (...a: any[]) => Promise<any>;
    retry: (...a: any[]) => Promise<any>;
  };
  getWorker: () => { runOnce: () => Promise<any> };
}) {
  const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const operation = (opId: string) =>
    scoped(() => opts.getDb().identityAccountOperation.findUniqueOrThrow({ where: { id: opId } }));
  const storedBatch = (batchId = opts.id('batch')) =>
    scoped(() =>
      opts
        .getDb()
        .importBatch.findUniqueOrThrow({
          where: { id: batchId },
          include: { rows: { orderBy: { lineNumber: 'asc' } } },
        }),
    );
  const detail = (name = 'teacher', batchId = opts.id('batch')) =>
    opts.getImports().detail(opts.request(name), batchId, {}, opts.id('space-a'));
  const input = async (names = ['学员甲', '学员乙'], password = '', opName = 'batch') => ({
    operationId: opts.id(opName),
    expectedVersion: (
      await scoped(() => opts.getDb().teachingClass.findUniqueOrThrow({ where: { id: opts.id('class') } }))
    ).lifecycleVersion,
    filename: 'students.csv',
    contentBase64: Buffer.from(
      `用户名,初始密码\n${names.map((n) => `${n},${password}`).join('\n')}`,
    ).toString('base64'),
    createLineNumbers: names.map((_, i) => i + 2),
    skipLineNumbers: [] as number[],
  });
  const confirm = async (names?: string[], password?: string, opName = 'batch') =>
    opts
      .getImports()
      .confirm(opts.request(), opts.id('class'), await input(names, password, opName), opts.id('space-a'));
  const run = () => scoped(() => opts.getWorker().runOnce());
  const retry = async (actor = 'teacher', batchId = opts.id('batch')) =>
    opts
      .getImports()
      .retry(
        opts.request(actor),
        batchId,
        { expectedRevision: (await detail(actor, batchId)).revision },
        opts.id('space-a'),
      );
  const drain = async (count = 5) => {
    for (let i = 0; i < count; i++) await run();
  };
  return { scoped, operation, storedBatch, detail, input, confirm, run, retry, drain };
}

export function createTeachingHttpClient(
  getApp: () => INestApplication,
  id: (name: string) => string,
  defaultActor = 'teacher',
  defaultSpace = 'space-a',
) {
  const auth = (actor = defaultActor, space = defaultSpace) => ({
    authorization: `Bearer ${actor}.fixture.signature`,
    'x-cloud-workspace-id': id(space),
  });
  const getHttp = (p: string, actor = defaultActor, space = defaultSpace) =>
    http(getApp().getHttpServer()).get(p).set(auth(actor, space));
  const postHttp = (p: string, body: object = {}, actor = defaultActor, space = defaultSpace) =>
    http(getApp().getHttpServer()).post(p).set(auth(actor, space)).send(body);
  const postBin = (p: string, body: object, actor = defaultActor, space = defaultSpace) =>
    http(getApp().getHttpServer())
      .post(p)
      .set(auth(actor, space))
      .buffer(true)
      .parse(bufferParser)
      .send(body);
  return { auth, getHttp, postHttp, postBin };
}

export async function bootR12KeycloakSuite(opts: {
  databaseUrl: string;
  label: string;
  expectedPath?: string;
  id: (name: string) => string;
  controllers: Type<any>[];
  providers: any[];
  rejectInactiveSubject?: boolean;
}) {
  assertLocalTestDatabaseUrl(opts.databaseUrl, opts.label, opts.expectedPath);
  const kc = await startFakeKeycloakServer({ realm: 'r12' });
  const restoreEnv = applyTeachingAuthEnv({
    issuer: kc.issuer,
    tokenUrl: kc.tokenUrl,
    baseUrl: kc.baseUrl,
    realm: 'r12',
    encryptionKey: 'b7'.repeat(32),
    provisionerClientId: 'r12-provisioner',
    provisionerClientSecret: 'r12-directory-secret',
  });
  const db = new PrismaService({ datasources: { db: { url: opts.databaseUrl } } });
  const directory = new KeycloakAccountProvisioner();
  const access = new PlatformAccessService(db);
  await access.ensurePresetRoles();
  const { module, app } = await createTeachingKeycloakApp({
    db,
    access,
    issuer: () => kc.issuer,
    id: opts.id,
    controllers: opts.controllers,
    providers: [...opts.providers, { provide: KeycloakAccountProvisioner, useValue: directory }],
    confirmActive: async (subject) => {
      if (opts.rejectInactiveSubject && subject.endsWith('subject-inactive'))
        throw new UnauthorizedException('会话失效');
      const identity = await directory.getUser(subject);
      if (!identity.enabled) throw new Error('Fixture identity disabled');
      return { username: identity.username };
    },
  });
  return {
    kc,
    db,
    directory,
    module,
    app,
    close: async () => {
      await app?.close();
      await db?.$disconnect();
      await kc?.close();
      restoreEnv?.();
    },
  };
}

export async function seedTeachingImageAsset(
  db: PrismaService,
  opts: {
    assetId: string;
    cloudWorkspaceId: string;
    accountUid: string;
    regionId: string;
    imageId: string;
    displayName?: string;
    provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
    scope?: string;
    sourceScope?: string;
    visibility?: 'platform' | 'private';
    enabled?: boolean;
    isAvailable?: boolean;
    osType?: string;
    snapshotId?: string;
    defaultPassword?: string;
    ownerUserId?: string;
  },
) {
  const provider = opts.provider ?? 'alibaba_cloud',
    scope = opts.scope ?? 'public';
  const snap = await db.cloudImageSnapshot.create({
    data: {
      ...(opts.snapshotId ? { id: opts.snapshotId } : {}),
      cloudWorkspaceId: opts.cloudWorkspaceId,
      provider,
      accountUid: opts.accountUid,
      accountScopeKey: opts.accountUid,
      regionId: opts.regionId,
      scope,
      imageId: opts.imageId,
      sourceImageName: opts.displayName ?? opts.imageId,
      status: 'Available',
      isAvailable: opts.isAvailable ?? true,
      ...(opts.osType ? { osType: opts.osType } : {}),
      lastSyncedAt: new Date(),
    },
  });
  return db.platformImageAsset.create({
    data: {
      id: opts.assetId,
      cloudWorkspaceId: opts.cloudWorkspaceId,
      provider,
      accountUid: opts.accountUid,
      accountScopeKey: opts.accountUid,
      regionId: opts.regionId,
      sourceScope: opts.sourceScope ?? scope,
      sourceSnapshotId: snap.id,
      imageId: opts.imageId,
      displayName: opts.displayName ?? opts.imageId,
      visibility: opts.visibility ?? 'platform',
      enabled: opts.enabled ?? true,
      ...(opts.defaultPassword ? { defaultPassword: opts.defaultPassword } : {}),
      ...(opts.ownerUserId ? { ownerUserId: opts.ownerUserId } : {}),
    },
  });
}

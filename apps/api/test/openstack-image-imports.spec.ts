import * as http from 'node:http';
import { Readable } from 'node:stream';

import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import type { SessionUserProfile } from '../src/admin/admin-user-auth';
import { CloudAccountContextsService, type CloudAccountContextCredentials } from '../src/admin/cloud-account-contexts.service';
import { ImageImportsController } from '../src/admin/image-imports.controller';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import type { OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { configureApp } from '../src/bootstrap/configure-app';
import { PrismaService } from '../src/database/prisma.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const GLANCE_IMAGE_ID = '88888888-8888-4888-8888-888888888888';

const PROVIDER_CONFIG: OpenStackProviderConfig = {
  authUrl: 'https://keystone.example.internal:5000/v3',
  authType: 'application_credential',
  projectId: PROJECT_ID,
  projectName: 'cyber-range',
};
const SPACE = {
  cloudWorkspaceId: 'os-import-space',
  provider: 'openstack' as const,
  accountUid: `a1b2c3d4:${PROJECT_ID}`,
  isReadOnly: false,
};
const CONTEXT: CloudAccountContextCredentials = {
  id: 'os-ctx-import-1',
  provider: 'openstack',
  accountUid: SPACE.accountUid,
  regionId: 'RegionOne',
  zoneId: 'nova',
  accessKeyId: 'os-import-cred-id',
  accessKeySecret: 'super-secret-import-password-999',
  imageImportBucket: '',
  providerConfig: PROVIDER_CONFIG,
  status: 'ready',
  cloudWorkspaceId: SPACE.cloudWorkspaceId,
};

const OWNER: SessionUserProfile = { id: 'user-owner', username: 'alice', role: 'user' };
const OTHER_USER: SessionUserProfile = { id: 'user-other', username: 'bob', role: 'user' };

function matches(row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, wanted]) => {
    if (key === 'OR' && Array.isArray(wanted)) {
      return wanted.some((condition) => matches(row, condition as Record<string, unknown>));
    }
    if (key === 'AND' && Array.isArray(wanted)) {
      return wanted.every((condition) => matches(row, condition as Record<string, unknown>));
    }
    const value = row[key];
    if (wanted && typeof wanted === 'object' && !(wanted instanceof Date)) {
      const obj = wanted as Record<string, unknown>;
      if ('in' in obj && Array.isArray(obj.in) && !obj.in.includes(value)) return false;
      if ('not' in obj && value === obj.not) return false;
      if ('gt' in obj && !((value as Date) > (obj.gt as Date))) return false;
      if ('lt' in obj && !((value as Date) < (obj.lt as Date))) return false;
      if ('lte' in obj && !((value as Date) <= (obj.lte as Date))) return false;
      return true;
    }
    return value === wanted;
  });
}

function makeGlanceImage(overrides: Partial<OpenStackImage> = {}): OpenStackImage {
  return {
    id: GLANCE_IMAGE_ID,
    name: 'Ubuntu Local Upload',
    status: 'active',
    visibility: 'private',
    diskFormat: 'qcow2',
    containerFormat: 'bare',
    minDisk: 20,
    minRam: 0,
    size: 4096,
    virtualSize: null,
    checksum: 'abc',
    osType: 'linux',
    osDistro: 'Ubuntu',
    architecture: 'x86_64',
    hwFirmwareType: null,
    owner: PROJECT_ID,
    protected: false,
    tags: [],
    properties: {},
    ...overrides,
  };
}

function sendRawHttpPut(input: {
  port: number;
  path: string;
  headers: Record<string, string>;
  chunks: Buffer[];
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: input.port,
        path: input.path,
        method: 'PUT',
        headers: input.headers,
      },
      (res) => {
        const received: Buffer[] = [];
        res.on('data', (chunk: Buffer) => received.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 500, body: Buffer.concat(received).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    for (const chunk of input.chunks) {
      req.write(chunk);
    }
    req.end();
  });
}

describe('OpenStack Glance v2 streaming image import & worker convergence', () => {
  let repository: ReturnType<typeof createMemoryAdminRepository>;
  let jobs: Map<string, any>;
  let prisma: PrismaService;
  let credentialsMock: jest.Mock;
  let service: ImageImportsService;

  const originalSecret = process.env.PLATFORM_IMAGE_SECRET_KEY;
  const originalMaxBytes = process.env.IMAGE_IMPORT_MAX_BYTES;

  beforeEach(() => {
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'unit-test-image-encryption-key';
    delete process.env.IMAGE_IMPORT_MAX_BYTES;
    repository = createMemoryAdminRepository();
    jobs = new Map();
    let seq = 1;

    const imageImportJob = {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const id = `os-import-job-${seq++}`;
        const row = {
          id,
          cloudWorkspaceId: SPACE.cloudWorkspaceId,
          cloudProvider: 'openstack',
          managedBucketId: null,
          sourceObjectProof: null,
          sourceDiskIds: [],
          osVersion: null,
          cloudAccountContextId: CONTEXT.id,
          cloudAccountUid: CONTEXT.accountUid,
          regionId: CONTEXT.regionId,
          imageImportBucket: '',
          backingSnapshotIds: [],
          deletedSnapshotIds: [],
          snapshotCleanupCompletedAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          ownerUserId: OWNER.id,
          creatorUserId: OWNER.id,
          uploadCompletedAt: null,
          submissionRejected: false,
          lastPolledAt: null,
          status: 'awaiting_upload',
          imageId: null,
          taskId: null,
          sourceSnapshotId: null,
          platformImageAssetId: null,
          cloudImageDeletedAt: null,
          temporaryObjectDeletedAt: null,
          errorMessage: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        jobs.set(id, row);
        return { ...row };
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        const found = jobs.get(where.id);
        return found ? { ...found } : null;
      }),
      findMany: jest.fn(async ({ where, take }: { where?: Record<string, unknown>; take?: number }) => {
        const list = [...jobs.values()].filter((row) => matches(row, where)).map((row) => ({ ...row }));
        return take ? list.slice(0, take) : list;
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of jobs.values()) {
          if (matches(row, where)) {
            Object.assign(row, data, { updatedAt: new Date() });
            count += 1;
          }
        }
        return { count };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = jobs.get(String(where.id));
        if (!row || !matches(row, where)) {
          throw new Error('Lost image import lease');
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      }),
    };

    prisma = { imageImportJob } as unknown as PrismaService;
    credentialsMock = jest.fn().mockResolvedValue(CONTEXT);
    service = new ImageImportsService(
      repository,
      prisma,
      { getCredentials: credentialsMock } as unknown as CloudAccountContextsService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalSecret === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY;
    else process.env.PLATFORM_IMAGE_SECRET_KEY = originalSecret;
    if (originalMaxBytes === undefined) delete process.env.IMAGE_IMPORT_MAX_BYTES;
    else process.env.IMAGE_IMPORT_MAX_BYTES = originalMaxBytes;
  });

  it('registers RBAC permissions and delegated scopes for PUT /admin/image-imports/:id/upload-stream', () => {
    expect(apiPermissionRule('PUT', '/admin/image-imports/job-123/upload-stream')).toMatchObject({
      all: ['range.image.write'],
    });
    expect(() =>
      assertDelegatedApiScopes('PUT', '/admin/image-imports/job-123/upload-stream', new Set(['images:write'])),
    ).not.toThrow();
    expect(() =>
      assertDelegatedApiScopes('PUT', '/admin/image-imports/job-123/upload-stream', new Set(['images:read'])),
    ).toThrow();
  });

  it.each(['qcow2', 'raw', 'vmdk', 'vhd', 'iso'] as const)(
    'creates OpenStack upload session for %s without requiring OSS/COS bucket and hides sensitive proof fields',
    async (imageFormat) => {
      const created = await runInCloudWorkspace(SPACE, () =>
        service.createUpload(
          {
            cloudContextId: CONTEXT.id,
            displayName: `Local ${imageFormat}`,
            defaultHostName: 'lab-vm',
            defaultPassword: 'LocalPass123!',
            description: 'direct glance stream',
            osType: 'linux',
            platform: 'Ubuntu',
            architecture: 'x86_64',
            bootMode: 'UEFI',
            imageFormat,
            systemDiskSize: 20,
            sourceFileName: `disk.${imageFormat}`,
            sourceSizeBytes: 1024,
          },
          OWNER,
        ),
      );

      expect(credentialsMock).toHaveBeenCalledWith(CONTEXT.id, { requireReady: true, requireActive: true });
      expect(created.upload).toMatchObject({
        method: 'PUT',
        url: `/admin/image-imports/${created.job.id}/upload-stream`,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Upload-Session-Token': expect.any(String),
        },
      });
      expect(created.job).not.toHaveProperty('sourceObjectProof');
      expect(created.job).not.toHaveProperty('defaultPassword');
      expect(created.job.cloudProvider).toBe('openstack');
    },
  );

  it('rejects vmdk/iso formats for Alibaba Cloud to preserve zero regression', async () => {
    credentialsMock.mockResolvedValue({
      ...CONTEXT,
      provider: 'alibaba_cloud',
      imageImportBucket: 'oss-bucket',
    });

    await expect(
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'ISO Image',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'iso',
          systemDiskSize: 20,
          sourceFileName: 'boot.iso',
          sourceSizeBytes: 1024,
        },
        OWNER,
      ),
    ).rejects.toThrow('qcow2、raw、vhd');
  });

  it('streams HTTP PUT body directly to Glance via NestJS controller, enforces auth/token/idempotency, and persists Available snapshot + asset', async () => {
    let activeUser: SessionUserProfile = OWNER;
    let activeSpace = SPACE;

    const moduleRef = await Test.createTestingModule({
      controllers: [ImageImportsController],
      providers: [
        { provide: ImageImportsService, useValue: service },
        { provide: ADMIN_REPOSITORY, useValue: repository },
      ],
    })
      .overrideGuard(AdminAuthGuard)
      .useValue({
        canActivate(ctx: any) {
          const req = ctx.switchToHttp().getRequest();
          req.adminUser = activeUser;
          req.authContext = { user: activeUser, source: 'web' };
          return true;
        },
      })
      .compile();

    const app: INestApplication = moduleRef.createNestApplication();
    configureApp(app);
    // Attach workspace ALS scope per request to simulate middleware
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      void runInCloudWorkspace(activeSpace, async () => {
        next();
      });
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };

    try {
      const payloadChunks = [Buffer.from('chunk-1-qcow2-header-'), Buffer.from('chunk-2-qcow2-payload')];
      const expectedPayload = Buffer.concat(payloadChunks);

      const created = await runInCloudWorkspace(SPACE, () =>
        service.createUpload(
          {
            cloudContextId: CONTEXT.id,
            displayName: 'Streamed Ubuntu 22.04',
            defaultHostName: 'ubuntu-stream',
            defaultPassword: 'StreamPass123!',
            description: 'stream upload test',
            osType: 'linux',
            platform: 'Ubuntu',
            architecture: 'x86_64',
            bootMode: 'UEFI',
            imageFormat: 'qcow2',
            systemDiskSize: 25,
            sourceFileName: 'ubuntu.qcow2',
            sourceSizeBytes: expectedPayload.length,
          },
          OWNER,
        ),
      );

      const uploadToken = created.upload.headers['X-Upload-Session-Token'];
      const streamedBuffers: Buffer[] = [];

      const createRecordSpy = jest
        .spyOn(OpenStackClient.prototype, 'createImageRecord')
        .mockResolvedValue(makeGlanceImage({ status: 'queued', minDisk: 25 }));
      const uploadStreamSpy = jest
        .spyOn(OpenStackClient.prototype, 'uploadImageDataStream')
        .mockImplementation(async (imageId, data, opts) => {
          expect(imageId).toBe(GLANCE_IMAGE_ID);
          expect(opts).toMatchObject({
            regionId: 'RegionOne',
            contentLength: expectedPayload.length,
          });
          expect(data).toBeInstanceOf(Readable);
          for await (const chunk of data as AsyncIterable<Uint8Array>) {
            streamedBuffers.push(Buffer.from(chunk));
          }
        });
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
        makeGlanceImage({
          name: 'Streamed Ubuntu 22.04',
          status: 'active',
          minDisk: 25,
          size: expectedPayload.length,
        }),
      );

      // 1) Missing session token -> 401
      const noTokenRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedPayload.length),
        },
        chunks: payloadChunks,
      });
      expect(noTokenRes.status).toBe(401);

      // 2) Wrong session token -> 403
      const wrongTokenRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedPayload.length),
          'X-Upload-Session-Token': 'wrong-token-value',
        },
        chunks: payloadChunks,
      });
      expect(wrongTokenRes.status).toBe(403);

      // 3) Unauthorized other user -> 403
      activeUser = OTHER_USER;
      const otherUserRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedPayload.length),
          'X-Upload-Session-Token': uploadToken,
        },
        chunks: payloadChunks,
      });
      expect(otherUserRes.status).toBe(403);

      // 4) Read-only workspace -> 403
      activeUser = OWNER;
      activeSpace = { ...SPACE, isReadOnly: true };
      const readOnlyRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedPayload.length),
          'X-Upload-Session-Token': uploadToken,
        },
        chunks: payloadChunks,
      });
      expect(readOnlyRes.status).toBe(403);

      // 5) Valid owner + valid workspace + valid session token -> 200 streaming success
      activeSpace = SPACE;
      const okRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedPayload.length),
          'X-Upload-Session-Token': uploadToken,
        },
        chunks: payloadChunks,
      });
      expect(okRes.status).toBe(200);
      expect(Buffer.concat(streamedBuffers).equals(expectedPayload)).toBe(true);
      expect(createRecordSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Streamed Ubuntu 22.04',
          diskFormat: 'qcow2',
          visibility: 'private',
          minDisk: 25,
          hwFirmwareType: 'uefi',
        }),
        'RegionOne',
      );
      expect(uploadStreamSpy).toHaveBeenCalledTimes(1);

      const body = JSON.parse(okRes.body);
      expect(body).toMatchObject({
        id: created.job.id,
        status: 'available',
        imageId: GLANCE_IMAGE_ID,
      });

      await runInCloudWorkspace(SPACE, async () => {
        const [snapshot] = await repository.listImageSnapshots({ imageId: GLANCE_IMAGE_ID });
        expect(snapshot).toMatchObject({
          provider: 'openstack',
          status: 'Available',
          isAvailable: true,
          minimumSystemDiskSize: 25,
          osType: 'linux',
          platform: 'Ubuntu',
          architecture: 'x86_64',
        });

        const [asset] = await repository.listPlatformImageAssets({ imageId: GLANCE_IMAGE_ID });
        expect(asset).toMatchObject({
          enabled: true,
          ownerUserId: OWNER.id,
          creatorUserId: OWNER.id,
          visibility: 'private',
          displayName: 'Streamed Ubuntu 22.04',
          sourceSnapshotId: snapshot.id,
        });
      });

      // 6) Duplicate upload attempt -> 409 Conflict
      const dupRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedPayload.length),
          'X-Upload-Session-Token': uploadToken,
        },
        chunks: payloadChunks,
      });
      expect(dupRes.status).toBe(409);
    } finally {
      await app.close();
    }
  });

  it('cleans up residual Glance image and sanitizes secrets when upload fails or stream overflows byte limit', async () => {
    // Case A: Glance upload fails with secret/token embedded in error
    const createdA = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Glance Failure Test',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'fail.qcow2',
          sourceSizeBytes: 16,
        },
        OWNER,
      ),
    );

    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ id: '99999999-9999-4999-8999-999999999991', status: 'queued' }),
    );
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockRejectedValue(
      new OpenStackRequestError({
        status: 500,
        code: 'GLANCE_STORAGE_ERROR',
        service: 'image',
        operation: 'uploadImageDataStream',
        message: `X-Auth-Token=secret-token-abc ${CONTEXT.accessKeySecret}`,
      }),
    );
    const deleteImageSpy = jest
      .spyOn(OpenStackClient.prototype, 'deleteImage')
      .mockResolvedValue(undefined);

    await runInCloudWorkspace(SPACE, async () => {
      let thrown: Error | null = null;
      try {
        await service.uploadOpenStackStream(
          createdA.job.id,
          Readable.from([Buffer.alloc(16, 0x41)]),
          {
            contentLengthHeader: '16',
            uploadSessionToken: createdA.upload.headers['X-Upload-Session-Token'],
          },
          OWNER,
        );
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).not.toBeNull();
      expect(thrown!.message).not.toContain('secret-token-abc');
      expect(thrown!.message).not.toContain(CONTEXT.accessKeySecret);
      expect(deleteImageSpy).toHaveBeenCalledWith('99999999-9999-4999-8999-999999999991', {
        regionId: 'RegionOne',
        ignoreNotFound: true,
      });
      const failedJob = jobs.get(createdA.job.id);
      expect(failedJob.status).toBe('failed');
      expect(failedJob.cloudImageDeletedAt).toBeInstanceOf(Date);
      expect(failedJob.errorMessage).not.toContain(CONTEXT.accessKeySecret);
      expect(failedJob.errorMessage).not.toContain('secret-token-abc');
    });

    // Case B: Streaming overflow without Content-Length header exceeds declared byte limit
    deleteImageSpy.mockClear();
    const createdB = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Overflow Test',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'raw',
          systemDiskSize: 20,
          sourceFileName: 'big.raw',
          sourceSizeBytes: 10,
        },
        OWNER,
      ),
    );
    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ id: '99999999-9999-4999-8999-999999999992', status: 'queued' }),
    );
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
      for await (const _chunk of data as AsyncIterable<Uint8Array>) {
        // consume stream until limit error triggers
      }
    });

    await runInCloudWorkspace(SPACE, async () => {
      await expect(
        service.uploadOpenStackStream(
          createdB.job.id,
          Readable.from([Buffer.alloc(8, 1), Buffer.alloc(8, 2)]), // 16 bytes > declared 10 bytes
          {
            uploadSessionToken: createdB.upload.headers['X-Upload-Session-Token'],
          },
          OWNER,
        ),
      ).rejects.toThrow('超出允许上限');
      expect(deleteImageSpy).toHaveBeenCalledWith('99999999-9999-4999-8999-999999999992', {
        regionId: 'RegionOne',
        ignoreNotFound: true,
      });
      expect(jobs.get(createdB.job.id).status).toBe('failed');
    });
  });

  it('converges Glance polling states in worker: queued/saving -> importing, active -> available, killed/deleted -> failed, expired -> cancelled', async () => {
    // 1) Upload enters saving -> worker polls queued -> saving -> active -> available
    const created = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Async Glance Image',
          osType: 'linux',
          platform: 'Debian',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'debian.qcow2',
          sourceSizeBytes: 12,
        },
        OWNER,
      ),
    );

    let glanceState: OpenStackImage | null = makeGlanceImage({ status: 'saving', name: 'Async Glance Image' });
    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ status: 'queued', name: 'Async Glance Image' }),
    );
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
      for await (const _chunk of data as AsyncIterable<Uint8Array>) {
        // consume
      }
    });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => glanceState);

    await runInCloudWorkspace(SPACE, async () => {
      const uploadView = await service.uploadOpenStackStream(
        created.job.id,
        Readable.from([Buffer.alloc(12, 0x55)]),
        {
          contentLengthHeader: '12',
          uploadSessionToken: created.upload.headers['X-Upload-Session-Token'],
        },
        OWNER,
      );
      expect(uploadView.status).toBe('importing');
      expect((await repository.getPlatformImageAssetById(uploadView.platformImageAssetId!))?.enabled).toBe(false);

      // Poll while still queued
      glanceState = makeGlanceImage({ status: 'queued', name: 'Async Glance Image' });
      await service.refreshPendingImports();
      expect(jobs.get(created.job.id).status).toBe('importing');

      // Poll when active
      glanceState = makeGlanceImage({ status: 'active', name: 'Async Glance Image', minDisk: 20 });
      await service.refreshPendingImports();
      expect(jobs.get(created.job.id).status).toBe('available');
      const [snap] = await repository.listImageSnapshots({ imageId: GLANCE_IMAGE_ID });
      expect(snap).toMatchObject({ status: 'Available', isAvailable: true });
      expect((await repository.getPlatformImageAssetById(jobs.get(created.job.id).platformImageAssetId))?.enabled).toBe(true);
    });

    // 2) Killed Glance image during worker polling -> failed + cleaned up
    const killedJob = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Killed Glance Image',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'killed.qcow2',
          sourceSizeBytes: 12,
        },
        OWNER,
      ),
    );
    const killedRow = jobs.get(killedJob.job.id);
    killedRow.status = 'importing';
    killedRow.imageId = '99999999-9999-4999-8999-999999999993';
    killedRow.uploadCompletedAt = new Date();
    glanceState = makeGlanceImage({ id: killedRow.imageId, status: 'killed', name: 'Killed Glance Image' });
    const deleteSpy = jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockResolvedValue(undefined);

    await runInCloudWorkspace(SPACE, async () => {
      await service.refreshImport(killedJob.job.id);
      expect(jobs.get(killedJob.job.id).status).toBe('failed');
      expect(deleteSpy).toHaveBeenCalledWith(killedRow.imageId, {
        regionId: 'RegionOne',
        ignoreNotFound: true,
      });
    });

    // 3) Expired awaiting_upload session -> cancelled without OSS calls
    const expiredJob = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Expired Session',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'expired.qcow2',
          sourceSizeBytes: 12,
        },
        OWNER,
      ),
    );
    jobs.get(expiredJob.job.id).uploadExpiresAt = new Date(Date.now() - 60_000);

    await runInCloudWorkspace(SPACE, async () => {
      await service.refreshPendingImports();
      expect(jobs.get(expiredJob.job.id).status).toBe('cancelled');
      expect(jobs.get(expiredJob.job.id).temporaryObjectDeletedAt).toBeInstanceOf(Date);
    });
  });
});

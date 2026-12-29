import * as http from 'node:http';
import { Readable } from 'node:stream';

import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import type { SessionUserProfile } from '../src/auth/admin-auth.types';
import { CloudAccountContextsService, type CloudAccountContextCredentials } from '../src/admin/cloud-account-contexts.service';
import { ImageImportsController } from '../src/admin/image-imports.controller';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import { OpenStackSwiftClient } from '../src/admin/openstack-swift-client';
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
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

      const uploadToken = (created.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'];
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

      // 1) JSON Content-Type rejected to prevent body parser from consuming stream (P1-4)
      const jsonContentRes = await sendRawHttpPut({
        port: address.port,
        path: created.upload.url,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(expectedPayload.length),
          'X-Upload-Session-Token': uploadToken,
        },
        chunks: payloadChunks,
      });
      expect(jsonContentRes.status).toBe(400);

      // 1b) Missing session token -> 401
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
            uploadSessionToken: (createdA.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'],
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
            uploadSessionToken: (createdB.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'],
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
          uploadSessionToken: (created.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'],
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

  it('prevents ERR_UNHANDLED_ERROR on early client abort, returns exact 413 when wrapped, keeps completed image on tail reconcile error, and cleans crash orphans (P0-1 & P1-4)', async () => {
    // 1) P0-1: Early abort BEFORE createImageRecord completes must not crash process and returns 400
    const createdAbort = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Early Abort',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'abort.qcow2',
          sourceSizeBytes: 16,
        },
        OWNER,
      ),
    );
    const abortCtrl = new AbortController();
    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockImplementation(async () => {
      abortCtrl.abort();
      return makeGlanceImage({ id: '99999999-9999-4999-8999-999999999995', status: 'queued' });
    });
    const deleteSpy = jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockResolvedValue(undefined);

    await runInCloudWorkspace(SPACE, async () => {
      let caught: unknown;
      try {
        await service.uploadOpenStackStream(
          createdAbort.job.id,
          Readable.from([Buffer.alloc(16, 1)]),
          {
            contentLengthHeader: '16',
            uploadSessionToken: (createdAbort.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'],
            abortSignal: abortCtrl.signal,
          },
          OWNER,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BadRequestException);
      expect(deleteSpy).toHaveBeenCalledWith('99999999-9999-4999-8999-999999999995', {
        regionId: 'RegionOne',
        ignoreNotFound: true,
      });
    });

    // 2) P1-4: StreamLimitExceeded wrapped in OpenStackRequestError still returns 413 PayloadTooLargeException
    const created413 = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Wrapped 413',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'raw',
          systemDiskSize: 20,
          sourceFileName: 'wrap.raw',
          sourceSizeBytes: 8,
        },
        OWNER,
      ),
    );
    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ id: '99999999-9999-4999-8999-999999999996', status: 'queued' }),
    );
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
      try {
        for await (const _chunk of data as AsyncIterable<Uint8Array>) {
          // consume until transform rejects
        }
      } catch (err) {
        throw new OpenStackRequestError({
          status: 0,
          code: 'NETWORK_OR_TIMEOUT',
          service: 'image',
          operation: 'uploadImageDataStream',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });

    await runInCloudWorkspace(SPACE, async () => {
      let caught: unknown;
      try {
        await service.uploadOpenStackStream(
          created413.job.id,
          Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), // 12 > 8
          {
            uploadSessionToken: (created413.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'],
          },
          OWNER,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PayloadTooLargeException);
    });

    // 3) P1-4: Tail-step reconcile failure after uploadCompletedAt does NOT delete the completed Glance image
    deleteSpy.mockClear();
    const createdTail = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Tail Reconcile',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'tail.qcow2',
          sourceSizeBytes: 10,
        },
        OWNER,
      ),
    );
    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ id: '99999999-9999-4999-8999-999999999997', status: 'queued' }),
    );
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
      for await (const _chunk of data as AsyncIterable<Uint8Array>) {
        // consume cleanly
      }
    });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockRejectedValueOnce(new Error('Glance transient 503'));

    await runInCloudWorkspace(SPACE, async () => {
      const view = await service.uploadOpenStackStream(
        createdTail.job.id,
        Readable.from([Buffer.alloc(10, 0xaa)]),
        {
          contentLengthHeader: '10',
          uploadSessionToken: (createdTail.upload as { headers: Record<string, string> }).headers['X-Upload-Session-Token'],
        },
        OWNER,
      );
      expect(view.status).toBe('importing');
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    // 4) P1-4: Crash orphan recovery when uploadCompletedAt === null && uploadExpiresAt <= now
    const orphanRow = jobs.get(createdTail.job.id);
    orphanRow.uploadCompletedAt = null;
    orphanRow.uploadExpiresAt = new Date(Date.now() - 60_000);
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeGlanceImage({ id: orphanRow.imageId, status: 'saving' }),
    );
    await runInCloudWorkspace(SPACE, async () => {
      await service.refreshImport(orphanRow.id);
      expect(jobs.get(orphanRow.id).status).toBe('failed');
      expect(deleteSpy).toHaveBeenCalledWith(orphanRow.imageId, {
        regionId: 'RegionOne',
        ignoreNotFound: true,
      });
    });
  });

  it('applies legacy_os compatibility preset and supports Swift SLO resumable multipart upload + merge + cleanup (#13 & #17)', async () => {
    const swiftSegments = new Map<string, { bytes: number; hash: string; body: Buffer }>();
    let manifestWritten = false;
    let sloDeleted = false;

    jest.spyOn(OpenStackSwiftClient.prototype, 'hasObjectStorage').mockResolvedValue(true);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('slo-temp-key');
    jest
      .spyOn(OpenStackSwiftClient.prototype, 'getEndpointUrl')
      .mockResolvedValue('https://swift.example.internal:8080/v1/AUTH_test');
    jest.spyOn(OpenStackSwiftClient.prototype, 'listObjects').mockImplementation(async (_container, opts) => {
      return [...swiftSegments.entries()]
        .filter(([name]) => !opts?.prefix || name.startsWith(opts.prefix))
        .map(([name, meta]) => ({ name, bytes: meta.bytes, hash: meta.hash }));
    });
    jest.spyOn(OpenStackSwiftClient.prototype, 'putSloManifest').mockImplementation(async (_c, _k, segments) => {
      expect(segments).toHaveLength(2);
      manifestWritten = true;
      return { etag: 'manifest-etag' };
    });
    jest.spyOn(OpenStackSwiftClient.prototype, 'openObjectDownloadStream').mockImplementation(async () => {
      const combined = Buffer.concat([...swiftSegments.values()].map((s) => s.body));
      return {
        stream: Readable.from([combined]),
        contentLength: combined.length,
        contentType: 'application/octet-stream',
        abort: () => undefined,
      };
    });
    jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockImplementation(async () => {
      sloDeleted = true;
      swiftSegments.clear();
    });

    const createRecordSpy = jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ id: GLANCE_IMAGE_ID, name: 'Win2003 Legacy SLO', status: 'queued' }),
    );
    const uploadedBytes: Buffer[] = [];
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
      for await (const chunk of data as AsyncIterable<Uint8Array>) {
        uploadedBytes.push(Buffer.from(chunk));
      }
    });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeGlanceImage({ id: GLANCE_IMAGE_ID, name: 'Win2003 Legacy SLO', status: 'active', minDisk: 40 }),
    );

    await runInCloudWorkspace(SPACE, async () => {
      const created = await service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Win2003 Legacy SLO',
          osType: 'windows',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 40,
          sourceFileName: 'win2003.qcow2',
          sourceSizeBytes: 1500,
          compatibilityPreset: 'legacy_os',
          hwVideoModel: 'cirrus',
          hwQemuGuestAgent: 'no',
          uploadStrategy: 'swift_slo',
          segmentSizeBytes: 1024,
        },
        OWNER,
      );

      expect(created.upload).toMatchObject({
        strategy: 'swift_slo',
        segmentSizeBytes: 1024,
        segmentCount: 2,
        signSegmentUrl: `/admin/image-imports/${created.job.id}/slo/segment-url`,
        segmentsStatusUrl: `/admin/image-imports/${created.job.id}/slo/segments`,
        completeUrl: `/admin/image-imports/${created.job.id}/complete`,
      });
      expect(created.job.compatibilityPreset).toBe('legacy_os');
      expect(created.job.glanceProperties).toEqual({
        hw_disk_bus: 'ide',
        hw_vif_model: 'e1000',
        hw_machine_type: 'pc',
        hw_video_model: 'cirrus',
        os_type: 'windows',
        hw_qemu_guest_agent: 'no',
      });

      // Sign part 1 & part 2 PUT TempURLs
      const part1 = await service.signOpenStackSloSegmentUrl(created.job.id, 1, OWNER);
      const part2 = await service.signOpenStackSloSegmentUrl(created.job.id, 2, OWNER);
      expect(part1).toMatchObject({ partNumber: 1, method: 'PUT', expectedSizeBytes: 1024 });
      expect(part2).toMatchObject({ partNumber: 2, method: 'PUT', expectedSizeBytes: 476 });
      expect(part1.url).toContain('temp_url_sig=');

      const proof = jobs.get(created.job.id).sourceObjectProof;
      // Upload only part 1 first -> resume check shows [1] and complete rejects missing part 2
      swiftSegments.set(`${proof.segmentPrefix}/000001`, {
        bytes: 1024,
        hash: 'etag-part-1',
        body: Buffer.alloc(1024, 0x31),
      });
      const resumeList = await service.listOpenStackSloSegments(created.job.id, OWNER);
      expect(resumeList.uploadedParts).toEqual([{ partNumber: 1, sizeBytes: 1024, etag: 'etag-part-1' }]);
      await expect(service.completeUpload(created.job.id, OWNER)).rejects.toThrow('缺少第 2 个分片');

      // Upload part 2 and complete -> merges SLO, transfers to Glance with legacy_os properties, cleans up Swift
      swiftSegments.set(`${proof.segmentPrefix}/000002`, {
        bytes: 476,
        hash: 'etag-part-2',
        body: Buffer.alloc(476, 0x32),
      });
      const completed = await service.completeUpload(created.job.id, OWNER);
      expect(completed.status).toBe('available');
      expect(manifestWritten).toBe(true);
      expect(sloDeleted).toBe(true);
      expect(Buffer.concat(uploadedBytes).length).toBe(1500);
      expect(createRecordSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          osType: 'windows',
          properties: expect.objectContaining({
            hw_disk_bus: 'ide',
            hw_vif_model: 'e1000',
            hw_machine_type: 'pc',
            hw_video_model: 'cirrus',
            hw_qemu_guest_agent: 'no',
          }),
        }),
        'RegionOne',
      );
    });
  });

  it('renews lease during Swift SLO copy, protects completed Glance image on tail DB error, and retries failed Swift segment cleanup via worker (P1-B & P1-C)', async () => {
    const swiftSegments = new Map<string, { bytes: number; hash: string; body: Buffer }>();
    let failSwiftDelete = true;

    jest.spyOn(OpenStackSwiftClient.prototype, 'hasObjectStorage').mockResolvedValue(true);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('slo-key');
    jest
      .spyOn(OpenStackSwiftClient.prototype, 'getEndpointUrl')
      .mockResolvedValue('https://swift.example.internal:8080/v1/AUTH_test');
    jest.spyOn(OpenStackSwiftClient.prototype, 'listObjects').mockImplementation(async (_c, opts) =>
      [...swiftSegments.entries()]
        .filter(([name]) => !opts?.prefix || name.startsWith(opts.prefix))
        .map(([name, meta]) => ({ name, bytes: meta.bytes, hash: meta.hash })),
    );
    jest.spyOn(OpenStackSwiftClient.prototype, 'putSloManifest').mockResolvedValue({ etag: 'manifest-etag' });
    jest.spyOn(OpenStackSwiftClient.prototype, 'openObjectDownloadStream').mockImplementation(async () => ({
      stream: Readable.from([Buffer.alloc(1024, 0x41)]),
      contentLength: 1024,
      contentType: 'application/octet-stream',
      abort: () => undefined,
    }));
    const deleteSloSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockImplementation(async () => {
      if (failSwiftDelete) {
        throw new Error('Swift 503 temporary outage');
      }
      swiftSegments.clear();
    });
    jest.spyOn(OpenStackSwiftClient.prototype, 'deleteObject').mockImplementation(async (_c, key) => {
      if (failSwiftDelete) {
        throw new Error('Swift 503 temporary outage');
      }
      swiftSegments.delete(key);
    });
    jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(
      makeGlanceImage({ id: GLANCE_IMAGE_ID, name: 'SLO Cleanup Retry', status: 'queued' }),
    );
    const deleteImageSpy = jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockResolvedValue(undefined);
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeGlanceImage({ id: GLANCE_IMAGE_ID, name: 'SLO Cleanup Retry', status: 'active', minDisk: 20 }),
    );

    // 1) P1-B: Lease timer renews during copy + uploadExpiresAt extended + P1-C cleanup failure leaves temporaryObjectDeletedAt=null
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
      for await (const _chunk of data as AsyncIterable<Uint8Array>) {
        // consume stream
      }
      // Manually invoke the scheduled lease renewal callback to verify lease extension
      const leaseCall = setIntervalSpy.mock.calls.find((call) => call[1] === 60_000);
      expect(leaseCall).toBeDefined();
      await (leaseCall![0] as () => void)();
    });

    await runInCloudWorkspace(SPACE, async () => {
      const created = await service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'SLO Cleanup Retry',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'retry.qcow2',
          sourceSizeBytes: 1024,
          uploadStrategy: 'swift_slo',
          segmentSizeBytes: 1024,
        },
        OWNER,
      );
      const originalExpiry = new Date(Date.now() + 60_000);
      jobs.get(created.job.id).uploadExpiresAt = originalExpiry;
      const proof = jobs.get(created.job.id).sourceObjectProof;
      swiftSegments.set(`${proof.segmentPrefix}/000001`, {
        bytes: 1024,
        hash: 'etag-1',
        body: Buffer.alloc(1024, 0x41),
      });

      const completed = await service.completeUpload(created.job.id, OWNER);
      expect(completed.status).toBe('available');
      // uploadExpiresAt was extended for long Swift->Glance copy
      expect(jobs.get(created.job.id).uploadExpiresAt.getTime()).toBeGreaterThan(originalExpiry.getTime());
      // Lease timer was both registered and cleaned up in finally
      expect(clearIntervalSpy).toHaveBeenCalled();
      expect((prisma.imageImportJob.updateMany as jest.Mock).mock.calls.some(
        (call) => call[0]?.where?.id === created.job.id && call[0]?.data?.leaseExpiresAt instanceof Date,
      )).toBe(true);
      // P1-C: Swift cleanup failed (503) -> temporaryObjectDeletedAt MUST stay null (not silently marked deleted!)
      expect(jobs.get(created.job.id).temporaryObjectDeletedAt).toBeNull();
      expect(swiftSegments.size).toBe(1);

      // Now Swift recovers -> worker refreshPendingImports picks up terminal swift_slo job and completes cleanup
      failSwiftDelete = false;
      deleteSloSpy.mockClear();
      await service.refreshPendingImports();
      expect(deleteSloSpy).toHaveBeenCalledTimes(1);
      expect(swiftSegments.size).toBe(0);
      expect(jobs.get(created.job.id).temporaryObjectDeletedAt).toBeInstanceOf(Date);
    });

    // 2) P1-B: Tail-step DB failure AFTER uploadImageDataStream succeeds MUST NOT delete the Glance image
    deleteImageSpy.mockClear();
    const createdTail = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'SLO Tail DB Fail',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'tail-slo.qcow2',
          sourceSizeBytes: 1024,
          uploadStrategy: 'swift_slo',
          segmentSizeBytes: 1024,
        },
        OWNER,
      ),
    );
    const tailProof = jobs.get(createdTail.job.id).sourceObjectProof;
    swiftSegments.set(`${tailProof.segmentPrefix}/000001`, {
      bytes: 1024,
      hash: 'etag-tail',
      body: Buffer.alloc(1024, 0x42),
    });
    const origUpdate = prisma.imageImportJob.update as jest.Mock;
    const origImpl = origUpdate.getMockImplementation()!;
    let failUploadCompletedWrite = true;
    origUpdate.mockImplementation(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (failUploadCompletedWrite && args.data?.uploadCompletedAt instanceof Date) {
        failUploadCompletedWrite = false;
        throw new Error('transient DB disconnect after upload');
      }
      return origImpl(args);
    });

    await runInCloudWorkspace(SPACE, async () => {
      const result = await service.completeUpload(createdTail.job.id, OWNER);
      expect(result.status).toBe('importing');
      expect(deleteImageSpy).not.toHaveBeenCalled();
    });
    origUpdate.mockImplementation(origImpl);

    // 3) P1-C: Expired awaiting_upload swift_slo job whose Swift cleanup fails stays temporaryObjectDeletedAt=null until worker retries
    failSwiftDelete = true;
    const expiredSlo = await runInCloudWorkspace(SPACE, () =>
      service.createUpload(
        {
          cloudContextId: CONTEXT.id,
          displayName: 'Expired SLO Retry',
          osType: 'linux',
          architecture: 'x86_64',
          bootMode: 'BIOS',
          imageFormat: 'qcow2',
          systemDiskSize: 20,
          sourceFileName: 'expired-slo.qcow2',
          sourceSizeBytes: 1024,
          uploadStrategy: 'swift_slo',
          segmentSizeBytes: 1024,
        },
        OWNER,
      ),
    );
    const expProof = jobs.get(expiredSlo.job.id).sourceObjectProof;
    swiftSegments.set(`${expProof.segmentPrefix}/000001`, {
      bytes: 1024,
      hash: 'etag-exp',
      body: Buffer.alloc(1024, 0x43),
    });
    jobs.get(expiredSlo.job.id).uploadExpiresAt = new Date(Date.now() - 60_000);

    await runInCloudWorkspace(SPACE, async () => {
      await service.refreshPendingImports();
      expect(jobs.get(expiredSlo.job.id).status).toBe('cancelled');
      expect(jobs.get(expiredSlo.job.id).temporaryObjectDeletedAt).toBeNull();
      expect(swiftSegments.size).toBe(1);

      failSwiftDelete = false;
      await service.refreshPendingImports();
      expect(jobs.get(expiredSlo.job.id).temporaryObjectDeletedAt).toBeInstanceOf(Date);
      expect(swiftSegments.size).toBe(0);
    });
  });
});

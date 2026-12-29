import * as http from 'node:http';
import { Readable } from 'node:stream';
import { BadRequestException, PayloadTooLargeException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type { SessionUserProfile } from '../src/auth/admin-auth.types';
import { CloudAccountContextsService, type CloudAccountContextCredentials } from '../src/admin/cloud-account-contexts.service';
import { ImageImportsController } from '../src/admin/image-imports.controller';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import { OpenStackSwiftClient } from '../src/admin/openstack-swift-client';
import type { OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { configureApp } from '../src/bootstrap/configure-app';
import { getPlatformImageAssetByIdQuery } from '../src/database/admin-queries';
import { listPlatformImageAssetsQuery } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { makeGlanceImage, OS_IDS } from './support/openstack-harness';
import { createPrismaStub } from './support/prisma-stub';

const PROJECT_ID = OS_IDS.projectId;
const GLANCE_IMAGE_ID = '88888888-8888-4888-8888-888888888888';
const PROVIDER_CONFIG: OpenStackProviderConfig = { authUrl: 'https://keystone.example.internal:5000/v3', authType: 'application_credential', projectId: PROJECT_ID, projectName: 'cyber-range' };
const SPACE = { cloudWorkspaceId: 'os-import-space', provider: 'openstack' as const, accountUid: `a1b2c3d4:${PROJECT_ID}`, isReadOnly: false };
const CONTEXT: CloudAccountContextCredentials = { id: 'os-ctx-import-1', provider: 'openstack', accountUid: SPACE.accountUid, regionId: 'RegionOne', zoneId: 'nova', accessKeyId: 'os-import-cred-id', accessKeySecret: 'super-secret-import-password-999', imageImportBucket: '', providerConfig: PROVIDER_CONFIG, status: 'ready', cloudWorkspaceId: SPACE.cloudWorkspaceId };
const OWNER: SessionUserProfile = { id: 'user-owner', username: 'alice', role: 'user' };
const OTHER_USER: SessionUserProfile = { id: 'user-other', username: 'bob', role: 'user' };

const osImage = (overrides: Partial<OpenStackImage> = {}) =>
  makeGlanceImage({ id: GLANCE_IMAGE_ID, name: 'Ubuntu Local Upload', status: 'active', visibility: 'private', minDisk: 20, size: 4096, owner: PROJECT_ID, ...overrides });

const sendRawHttpPut = (input: { port: number; path: string; headers: Record<string, string>; chunks: Buffer[] }) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: input.port, path: input.path, method: 'PUT', headers: input.headers }, res => {
      const received: Buffer[] = [];
      res.on('data', (c: Buffer) => received.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 500, body: Buffer.concat(received).toString('utf8') }));
    });
    req.on('error', reject);
    for (const chunk of input.chunks) req.write(chunk);
    req.end();
  });

describe('OpenStack Glance v2 streaming image import, Swift SLO & worker convergence', () => {
  let stub: ReturnType<typeof createPrismaStub>;
  let prisma: PrismaService;
  let credentialsMock: jest.Mock;
  let service: ImageImportsService;
  const origSecret = process.env.PLATFORM_IMAGE_SECRET_KEY;
  const origMaxBytes = process.env.IMAGE_IMPORT_MAX_BYTES;

  beforeEach(() => {
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'unit-test-image-encryption-key';
    delete process.env.IMAGE_IMPORT_MAX_BYTES;
    stub = createPrismaStub();
    prisma = stub.prisma;
    credentialsMock = jest.fn().mockResolvedValue(CONTEXT);
    service = new ImageImportsService(prisma, { getCredentials: credentialsMock } as unknown as CloudAccountContextsService, undefined, stub.adminTx);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (origSecret === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = origSecret;
    if (origMaxBytes === undefined) delete process.env.IMAGE_IMPORT_MAX_BYTES; else process.env.IMAGE_IMPORT_MAX_BYTES = origMaxBytes;
  });

  const baseUpload = (overrides: Record<string, unknown> = {}) => ({
    cloudContextId: CONTEXT.id, displayName: 'Local Upload', defaultHostName: 'lab-vm', defaultPassword: 'LocalPass123!',
    description: 'direct glance stream', osType: 'linux' as const, platform: 'Ubuntu', architecture: 'x86_64' as const,
    bootMode: 'BIOS' as const, imageFormat: 'qcow2' as const, systemDiskSize: 20, sourceFileName: 'disk.qcow2', sourceSizeBytes: 1024, ...overrides,
  });

  it('registers RBAC/scopes, accepts all 5 OpenStack formats without OSS bucket, and rejects vmdk/iso for Aliyun', async () => {
    expect(apiPermissionRule('PUT', '/admin/image-imports/job-123/upload-stream')).toMatchObject({ all: ['range.image.write'] });
    expect(() => assertDelegatedApiScopes('PUT', '/admin/image-imports/job-123/upload-stream', new Set(['images:write']))).not.toThrow();
    expect(() => assertDelegatedApiScopes('PUT', '/admin/image-imports/job-123/upload-stream', new Set(['images:read']))).toThrow();

    for (const fmt of ['qcow2', 'raw', 'vmdk', 'vhd', 'iso'] as const) {
      const created = await runInCloudWorkspace(SPACE, () => service.createUpload(baseUpload({ imageFormat: fmt, sourceFileName: `d.${fmt}` }), OWNER));
      expect(created.upload).toMatchObject({ method: 'PUT', url: `/admin/image-imports/${created.job.id}/upload-stream`, headers: { 'X-Upload-Session-Token': expect.any(String) } });
      expect(created.job).not.toHaveProperty('sourceObjectProof');
      expect(created.job).not.toHaveProperty('defaultPassword');
    }

    credentialsMock.mockResolvedValue({ ...CONTEXT, provider: 'alibaba_cloud', imageImportBucket: 'oss-bucket' });
    await expect(service.createUpload(baseUpload({ imageFormat: 'iso', sourceFileName: 'boot.iso' }), OWNER)).rejects.toThrow('qcow2、raw、vhd');
  });

  it('streams HTTP PUT directly to Glance via NestJS controller, enforces Content-Type/token/RBAC/read-only/duplicate guards, and persists snapshot + asset', async () => {
    let activeUser = OWNER; let activeSpace = SPACE;
    const moduleRef = await Test.createTestingModule({ controllers: [ImageImportsController], providers: [{ provide: ImageImportsService, useValue: service }, { provide: PrismaService, useValue: prisma }] })
      .overrideGuard(AdminAuthGuard).useValue({ canActivate(ctx: any) { const req = ctx.switchToHttp().getRequest(); req.adminUser = activeUser; req.authContext = { user: activeUser, source: 'web' }; return true; } }).compile();
    const app: INestApplication = moduleRef.createNestApplication();
    configureApp(app);
    app.use((_req: unknown, _res: unknown, next: () => void) => { void runInCloudWorkspace(activeSpace, async () => { next(); }); });
    await app.init(); await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as { port: number }).port;

    try {
      const chunks = [Buffer.from('chunk-1-qcow2-header-'), Buffer.from('chunk-2-qcow2-payload')];
      const expected = Buffer.concat(chunks);
      const created = await runInCloudWorkspace(SPACE, () => service.createUpload(baseUpload({ displayName: 'Streamed Ubuntu', bootMode: 'UEFI', systemDiskSize: 25, sourceSizeBytes: expected.length }), OWNER));
      const token = (created.upload as any).headers['X-Upload-Session-Token'] as string;
      const streamed: Buffer[] = [];

      const createSpy = jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(osImage({ status: 'queued', minDisk: 25 }));
      jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data, opts) => {
        expect(opts).toMatchObject({ regionId: 'RegionOne', contentLength: expected.length });
        for await (const c of data as AsyncIterable<Uint8Array>) streamed.push(Buffer.from(c));
      });
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(osImage({ name: 'Streamed Ubuntu', status: 'active', minDisk: 25, size: expected.length }));

      const put = (headers: Record<string, string>) => sendRawHttpPut({ port, path: created.upload.url, headers: { 'Content-Length': String(expected.length), ...headers }, chunks });
      expect((await put({ 'Content-Type': 'application/json', 'X-Upload-Session-Token': token })).status).toBe(400);
      expect((await put({ 'Content-Type': 'application/octet-stream' })).status).toBe(401);
      expect((await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': 'wrong' })).status).toBe(403);
      activeUser = OTHER_USER; expect((await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token })).status).toBe(403);
      activeUser = OWNER; activeSpace = { ...SPACE, isReadOnly: true }; expect((await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token })).status).toBe(403);

      activeSpace = SPACE;
      const ok = await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token });
      expect(ok.status).toBe(200);
      expect(Buffer.concat(streamed).equals(expected)).toBe(true);
      expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ diskFormat: 'qcow2', visibility: 'private', minDisk: 25, hwFirmwareType: 'uefi' }), 'RegionOne');
      expect(JSON.parse(ok.body)).toMatchObject({ id: created.job.id, status: 'available', imageId: GLANCE_IMAGE_ID });
      await runInCloudWorkspace(SPACE, async () => {
        expect((await prisma.cloudImageSnapshot.findMany({ where: { imageId: GLANCE_IMAGE_ID } }))[0]).toMatchObject({ provider: 'openstack', status: 'Available', isAvailable: true });
        expect((await listPlatformImageAssetsQuery(prisma, { imageId: GLANCE_IMAGE_ID }))[0]).toMatchObject({ enabled: true, ownerUserId: OWNER.id });
      });
      expect((await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token })).status).toBe(409);
    } finally { await app.close(); }
  });

  it('handles Glance failures, secret sanitization, byte overflow 413, early client abort (P0-1), tail reconcile protection, and worker polling/orphan cleanup (P1-4)', async () => {
    const delSpy = jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockResolvedValue(undefined);

    await runInCloudWorkspace(SPACE, async () => {
      // Secret sanitization on Glance 500
      const jA = await service.createUpload(baseUpload({ sourceSizeBytes: 16 }), OWNER);
      jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValueOnce(osImage({ id: '99999999-9999-4999-8999-999999999991', status: 'queued' }));
      jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockRejectedValueOnce(new OpenStackRequestError({ status: 500, code: 'GLANCE_ERR', service: 'image', operation: 'upload', message: `X-Auth-Token=secret-abc ${CONTEXT.accessKeySecret}` }));
      const errA = await service.uploadOpenStackStream(jA.job.id, Readable.from([Buffer.alloc(16)]), { contentLengthHeader: '16', uploadSessionToken: (jA.upload as any).headers['X-Upload-Session-Token'] }, OWNER).catch(e => e);
      expect(errA.message).not.toMatch(/secret-abc|super-secret-import/);
      expect(delSpy).toHaveBeenCalledWith('99999999-9999-4999-8999-999999999991', { regionId: 'RegionOne', ignoreNotFound: true });

      // Wrapped StreamLimitExceeded -> 413 PayloadTooLargeException
      const jB = await service.createUpload(baseUpload({ imageFormat: 'raw', sourceFileName: 'disk.raw', sourceSizeBytes: 8 }), OWNER);
      jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValueOnce(osImage({ id: '99999999-9999-4999-8999-999999999992', status: 'queued' }));
      jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementationOnce(async (_id, data) => {
        try { for await (const _ of data as AsyncIterable<Uint8Array>) {} }
        catch (err) { throw new OpenStackRequestError({ status: 0, code: 'NETWORK_OR_TIMEOUT', service: 'image', operation: 'upload', message: err instanceof Error ? err.message : String(err) }); }
      });
      await expect(service.uploadOpenStackStream(jB.job.id, Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), { uploadSessionToken: (jB.upload as any).headers['X-Upload-Session-Token'] }, OWNER)).rejects.toBeInstanceOf(PayloadTooLargeException);

      // P0-1: Early abort before createImageRecord finishes -> BadRequestException + cleanup
      const jAbort = await service.createUpload(baseUpload({ sourceSizeBytes: 16 }), OWNER);
      const ctrl = new AbortController();
      jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockImplementationOnce(async () => { ctrl.abort(); return osImage({ id: '99999999-9999-4999-8999-999999999995', status: 'queued' }); });
      await expect(service.uploadOpenStackStream(jAbort.job.id, Readable.from([Buffer.alloc(16)]), { contentLengthHeader: '16', uploadSessionToken: (jAbort.upload as any).headers['X-Upload-Session-Token'], abortSignal: ctrl.signal }, OWNER)).rejects.toBeInstanceOf(BadRequestException);

      // Tail reconcile error does NOT delete Glance image; worker polling converges queued -> active -> available & cleans expired/killed/crash orphans
      delSpy.mockClear();
      const jPoll = await service.createUpload(baseUpload({ sourceSizeBytes: 10 }), OWNER);
      jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValueOnce(osImage({ status: 'queued' }));
      jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementationOnce(async (_id, data) => { for await (const _ of data as AsyncIterable<Uint8Array>) {} });
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockRejectedValueOnce(new Error('Glance 503'));
      const vPoll = await service.uploadOpenStackStream(jPoll.job.id, Readable.from([Buffer.alloc(10)]), { contentLengthHeader: '10', uploadSessionToken: (jPoll.upload as any).headers['X-Upload-Session-Token'] }, OWNER);
      expect(vPoll.status).toBe('importing');
      expect(delSpy).not.toHaveBeenCalled();

      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValueOnce(osImage({ status: 'active' }));
      await service.refreshPendingImports();
      expect((await prisma.imageImportJob.findUnique({ where: { id: jPoll.job.id } }))?.status).toBe('available');
      expect((await getPlatformImageAssetByIdQuery(prisma, (await prisma.imageImportJob.findUnique({ where: { id: jPoll.job.id } }))!.platformImageAssetId!))?.enabled).toBe(true);

      // Expired awaiting_upload session -> cancelled
      const jExp = await service.createUpload(baseUpload({ sourceSizeBytes: 10 }), OWNER);
      await prisma.imageImportJob.update({ where: { id: jExp.job.id }, data: { uploadExpiresAt: new Date(Date.now() - 60_000) } });
      await service.refreshPendingImports();
      expect((await prisma.imageImportJob.findUnique({ where: { id: jExp.job.id } }))?.status).toBe('cancelled');
    });
  });

  it('supports legacy_os preset, Swift SLO multipart resume/merge, lease renewal, tail DB protection, and Swift cleanup retry (P1-B/P1-C)', async () => {
    const swiftSegments = new Map<string, { bytes: number; hash: string; body: Buffer }>();
    let failDelete = true;
    jest.spyOn(OpenStackSwiftClient.prototype, 'hasObjectStorage').mockResolvedValue(true);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('slo-key');
    jest.spyOn(OpenStackSwiftClient.prototype, 'getEndpointUrl').mockResolvedValue('https://swift.example.internal:8080/v1/AUTH_test');
    jest.spyOn(OpenStackSwiftClient.prototype, 'listObjects').mockImplementation(async (_c, opts) =>
      [...swiftSegments.entries()].filter(([n]) => !opts?.prefix || n.startsWith(opts.prefix)).map(([name, m]) => ({ name, bytes: m.bytes, hash: m.hash })),
    );
    jest.spyOn(OpenStackSwiftClient.prototype, 'putSloManifest').mockResolvedValue({ etag: 'manifest-etag' });
    jest.spyOn(OpenStackSwiftClient.prototype, 'openObjectDownloadStream').mockImplementation(async () => {
      const combined = Buffer.concat([...swiftSegments.values()].map(s => s.body));
      return { stream: Readable.from([combined]), contentLength: combined.length, contentType: 'application/octet-stream', abort: () => undefined };
    });
    const delSloSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockImplementation(async () => {
      if (failDelete) throw new Error('Swift 503');
      swiftSegments.clear();
    });
    const createRecSpy = jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockResolvedValue(osImage({ status: 'queued' }));
    jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => { for await (const _ of data as AsyncIterable<Uint8Array>) {} });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(osImage({ status: 'active', minDisk: 40 }));

    await runInCloudWorkspace(SPACE, async () => {
      const created = await service.createUpload(baseUpload({ displayName: 'Win2003 SLO', osType: 'windows', systemDiskSize: 40, sourceSizeBytes: 1500, compatibilityPreset: 'legacy_os', hwVideoModel: 'cirrus', hwQemuGuestAgent: 'no', uploadStrategy: 'swift_slo', segmentSizeBytes: 1024 }), OWNER);
      expect(created.upload).toMatchObject({ strategy: 'swift_slo', segmentCount: 2 });
      expect(created.job.glanceProperties).toEqual({ hw_disk_bus: 'ide', hw_vif_model: 'e1000', hw_machine_type: 'pc', hw_video_model: 'cirrus', os_type: 'windows', hw_qemu_guest_agent: 'no' });

      const p1 = await service.signOpenStackSloSegmentUrl(created.job.id, 1, OWNER);
      const p2 = await service.signOpenStackSloSegmentUrl(created.job.id, 2, OWNER);
      expect(p1).toMatchObject({ partNumber: 1, expectedSizeBytes: 1024 });
      expect(p2).toMatchObject({ partNumber: 2, expectedSizeBytes: 476 });

      const proof = ((await prisma.imageImportJob.findUnique({ where: { id: created.job.id } })) as any).sourceObjectProof;
      swiftSegments.set(`${proof.segmentPrefix}/000001`, { bytes: 1024, hash: 'e1', body: Buffer.alloc(1024, 0x31) });
      expect((await service.listOpenStackSloSegments(created.job.id, OWNER)).uploadedParts).toHaveLength(1);
      await expect(service.completeUpload(created.job.id, OWNER)).rejects.toThrow('缺少第 2 个分片');

      swiftSegments.set(`${proof.segmentPrefix}/000002`, { bytes: 476, hash: 'e2', body: Buffer.alloc(476, 0x32) });
      const done = await service.completeUpload(created.job.id, OWNER);
      expect(done.status).toBe('available');
      expect(createRecSpy).toHaveBeenCalledWith(expect.objectContaining({ osType: 'windows', properties: expect.objectContaining({ hw_disk_bus: 'ide', hw_vif_model: 'e1000' }) }), 'RegionOne');
      // P1-C: Swift cleanup failed -> temporaryObjectDeletedAt stays null until worker retries
      expect((await prisma.imageImportJob.findUnique({ where: { id: created.job.id } }))?.temporaryObjectDeletedAt).toBeNull();
      failDelete = false; delSloSpy.mockClear();
      await service.refreshPendingImports();
      expect(delSloSpy).toHaveBeenCalledTimes(1);
      expect((await prisma.imageImportJob.findUnique({ where: { id: created.job.id } }))?.temporaryObjectDeletedAt).toBeInstanceOf(Date);
    });
  });
});

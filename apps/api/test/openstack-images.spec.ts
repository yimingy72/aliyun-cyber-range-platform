import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type {
  CloudAccountContextCredentials,
  CloudAccountContextsService,
} from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { UpdatePlatformImageDto } from '../src/admin/dto/platform-image.dto';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageExportsController } from '../src/admin/image-exports.controller';
import { ImageExportsService, parseSwiftExportExpiryFromKey } from '../src/admin/image-exports.service';
import { ImageImportsController } from '../src/admin/image-imports.controller';
import { ImageImportsService } from '../src/admin/image-imports.service';
import {
  OpenStackClient,
  OpenStackRequestError,
  clearOpenStackTokenCache,
  nodeTlsRequest,
} from '../src/admin/openstack-client';
import { resolveOpenStackHardwareProperties } from '../src/admin/openstack-image-helpers';
import {
  OpenStackSwiftClient,
  assertSwiftObjectKey,
  clearOpenStackObjectStorageCache,
  clearOpenStackTempUrlKeyCache,
  generateSwiftTempUrl,
  openGlanceImageDownloadStream,
  probeOpenStackObjectStorage,
} from '../src/admin/openstack-swift-client';
import type { OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { readPackedImageDiagnostic } from '../src/admin/packed-image-diagnostic';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { encryptPlatformImageDefaultPassword } from '../src/admin/platform-image-password';
import type { SessionUserProfile } from '../src/auth/admin-auth.types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import {
  collectPlatformImageAssetQuery,
  createBillingLedgerResourceQuery,
  getPlatformImageAssetByIdQuery,
} from '../src/database/admin-queries';
import { listPlatformImageAssetsQuery } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { saveEnv } from './support/aliyun-harness';
import {
  makeGlanceImage,
  makeOpenStackAccount,
  makeOpenStackAuthSession,
  OS_IDS,
  rawHttpRequest as rawHttp,
  withOpenStackHttpApp as withHttpApp,
} from './support/openstack-harness';
import { createPrismaStub } from './support/prisma-stub';

const PROJECT_ID = OS_IDS.projectId;
const OTHER_PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const IMAGE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GLANCE_IMPORT_ID = '88888888-8888-4888-8888-888888888888';
const SERVER_ID = '44444444-4444-4444-8444-444444444444';
const VOLUME_ID = '55555555-5555-4555-8555-555555555555';
const PACKED_IMAGE_ID = '66666666-6666-4666-8666-666666666666';
const CINDER_SNAP_ID = '77777777-7777-4777-8777-777777777777';
const SWIFT_ENDPOINT = 'https://swift.example.internal:8080/v1/AUTH_11111111111141118111111111111111';
const GLANCE_ENDPOINT = 'https://glance.example.internal:9292';

const PROVIDER_CONFIG: OpenStackProviderConfig = {
  authUrl: 'https://keystone.example.internal:5000/v3',
  authType: 'application_credential',
  projectId: PROJECT_ID,
  projectName: 'cyber-range',
};
const SPACE_A = {
  cloudWorkspaceId: 'os-space-a',
  provider: 'openstack' as const,
  accountUid: `a1b2c3d4:${PROJECT_ID}`,
  isReadOnly: false,
};
const SPACE_B = {
  cloudWorkspaceId: 'os-space-b',
  provider: 'openstack' as const,
  accountUid: `deadbeef:${OTHER_PROJECT_ID}`,
  isReadOnly: false,
};
const CONTEXT_A: CloudAccountContextCredentials = {
  id: 'os-ctx-a',
  provider: 'openstack',
  accountUid: SPACE_A.accountUid,
  regionId: 'RegionOne',
  zoneId: 'nova',
  accessKeyId: 'os-img-ak',
  accessKeySecret: 'super-secret-openstack-key-xyz',
  imageImportBucket: '',
  providerConfig: PROVIDER_CONFIG,
  status: 'ready',
  cloudWorkspaceId: SPACE_A.cloudWorkspaceId,
};
const ACCOUNT_CTX = makeOpenStackAccount({
  cloudAccountContextId: CONTEXT_A.id,
  accountUid: SPACE_A.accountUid,
  accessKeySecret: CONTEXT_A.accessKeySecret,
});
const ALICE: SessionUserProfile = { id: 'user-alice', username: 'alice', role: 'user' };
const BOB: SessionUserProfile = { id: 'user-bob', username: 'bob', role: 'user' };
const ADMIN: SessionUserProfile = {
  id: 'admin-1',
  username: 'admin',
  role: 'admin',
  isPlatformManager: true,
  cloudWorkspaceId: null,
};

const makeAuthSession = (withSwift: boolean) =>
  makeOpenStackAuthSession({
    withSwift,
    projectId: PROJECT_ID,
    glanceEndpoint: GLANCE_ENDPOINT,
    swiftEndpoint: SWIFT_ENDPOINT,
  });

const seedCustomSnapshot = async (
  stub: ReturnType<typeof createPrismaStub>,
  imageId: string,
  sourceImageName: string,
  osType = 'linux',
) => {
  await stub.adminTx.upsertImageSnapshots({
    provider: 'openstack',
    accountUid: CONTEXT_A.accountUid,
    regionId: 'RegionOne',
    scope: 'custom',
    snapshots: [
      {
        imageId,
        sourceImageName,
        osType,
        platform: 'ubuntu',
        architecture: 'x86_64',
        minimumSystemDiskSize: 20,
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    ],
  });
  return (await stub.prisma.cloudImageSnapshot.findMany({ where: { imageId } }))[0]!;
};

describe('OpenStack Glance/Swift image exports, streaming imports, catalog & packed images', () => {
  const origFetch = globalThis.fetch;
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = saveEnv(
      'OPENSTACK_IMAGE_EXPORT_TTL_SECONDS',
      'OPENSTACK_SWIFT_PUBLIC_BASE_URL',
      'PLATFORM_IMAGE_SECRET_KEY',
      'IMAGE_IMPORT_MAX_BYTES',
      'CLOUD_CREDENTIALS_ENCRYPTION_KEY',
    );
    clearOpenStackTokenCache();
    clearOpenStackObjectStorageCache();
    clearOpenStackTempUrlKeyCache();
    delete process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS;
    delete process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL;
    delete process.env.IMAGE_IMPORT_MAX_BYTES;
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'unit-test-image-encryption-key-0123456789';
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.fetch = origFetch;
    restoreEnv();
  });

  // ── 1. Swift TempURL, capabilities probe, SLO streaming & VM exports ──
  it('signs Swift TempURL HMAC over UTF-8 PATH_INFO, enforces RBAC/scopes, probes capabilities & handles SLO streaming/abort', async () => {
    const expires = 1800000123;
    const key = 'unicode-test-key';
    const objectKey = 'exports/space a/我的 镜像.qcow2';
    const signed = generateSwiftTempUrl({
      endpointUrl: SWIFT_ENDPOINT,
      container: 'cyber-range-image-exports',
      objectKey,
      tempUrlKey: key,
      method: 'GET',
      expiresAtEpochSec: expires,
      filename: '我的 镜像.qcow2',
    });
    const parsed = new URL(signed);
    expect(parsed.searchParams.get('temp_url_sig')).toBe(
      createHmac('sha256', key)
        .update(
          `GET\n${expires}\n/v1/AUTH_11111111111141118111111111111111/cyber-range-image-exports/${objectKey}`,
          'utf8',
        )
        .digest('hex'),
    );
    expect(parsed.pathname).toContain('%E6%88%91%E7%9A%84%20%E9%95%9C%E5%83%8F.qcow2');
    expect(signed).not.toContain(key);
    for (const bad of ['exports/../secret.qcow2', 'exports//double.qcow2', 'exports/./dot.qcow2'])
      expect(() => assertSwiftObjectKey(bad)).toThrow();

    expect(apiPermissionRule('GET', '/admin/image-exports/exp-1/download-stream')).toMatchObject({
      all: ['range.image.private.read'],
    });
    expect(apiPermissionRule('POST', '/admin/image-exports')).toMatchObject({ all: ['range.image.write'] });
    expect(() =>
      assertDelegatedApiScopes('POST', '/admin/image-exports', new Set(['images:write'])),
    ).not.toThrow();
    expect(() =>
      assertDelegatedApiScopes('POST', '/admin/image-exports', new Set(['images:read'])),
    ).toThrow();
    expect(
      (new AdminAuthGuard({} as never, {} as never) as any).isAuthenticatedUserRoute(
        '/admin/image-exports/exp-1/download-stream',
        'GET',
      ),
    ).toBe(true);

    // Negative cache + single-flight ensureAccountTempUrlKey + pre-aborted abortSignal
    const authSpy = jest
      .spyOn(OpenStackClient.prototype, 'authenticate')
      .mockRejectedValue(new Error('offline'));
    const probeCfg = {
      ...PROVIDER_CONFIG,
      accessKeyId: CONTEXT_A.accessKeyId,
      accessKeySecret: CONTEXT_A.accessKeySecret,
      regionId: 'RegionOne',
    };
    expect([
      await probeOpenStackObjectStorage(probeCfg, 'RegionOne'),
      await probeOpenStackObjectStorage(probeCfg, 'RegionOne'),
    ]).toEqual([false, false]);
    expect(authSpy).toHaveBeenCalledTimes(1);

    authSpy.mockResolvedValue(makeAuthSession(true));
    let headCount = 0;
    let postCount = 0;
    let storedKey: string | null = null;
    const swiftClient = new OpenStackSwiftClient({
      ...probeCfg,
      fetchImpl: jest.fn(async (_u, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
          headCount++;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(null, {
            status: 204,
            headers: storedKey ? { 'X-Account-Meta-Temp-Url-Key': storedKey } : {},
          });
        }
        postCount++;
        storedKey = new Headers(init?.headers).get('X-Account-Meta-Temp-Url-Key');
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    const [k1, k2] = await Promise.all([
      swiftClient.ensureAccountTempUrlKey('RegionOne'),
      swiftClient.ensureAccountTempUrlKey('RegionOne'),
    ]);
    expect(k1 && k1 === k2).toBe(true);
    expect([headCount, postCount]).toEqual([1, 1]);

    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      nodeTlsRequest({
        url: 'https://127.0.0.1:1/test',
        method: 'PUT',
        headers: {},
        timeoutMs: 30_000,
        abortSignal: ctrl.signal,
        insecure: true,
      }),
    ).rejects.toThrow('aborted');
    await expect(
      openGlanceImageDownloadStream(new OpenStackClient(probeCfg), probeCfg, IMAGE_ID, {
        regionId: 'RegionOne',
        abortSignal: ctrl.signal,
      }),
    ).rejects.toThrow('aborted');

    // CloudWorkspaces capabilities probe (with/without Swift & fail-closed)
    const spaces = [
      {
        id: SPACE_A.cloudWorkspaceId,
        provider: 'openstack',
        accountUid: SPACE_A.accountUid,
        displayName: 'OS',
        isReadOnly: false,
        activeCloudAccountContextId: CONTEXT_A.id,
      },
    ];
    const ctxRows = [
      {
        id: CONTEXT_A.id,
        cloudWorkspaceId: SPACE_A.cloudWorkspaceId,
        provider: 'openstack',
        accountUid: SPACE_A.accountUid,
        displayName: 'R1',
        regionId: 'RegionOne',
        zoneId: 'nova',
        isActive: true,
        status: 'ready',
        imageImportBucket: '',
        providerConfig: PROVIDER_CONFIG,
        bucketStatus: 'unconfigured',
        lastVerifiedAt: new Date(),
      },
    ];
    const wsSvc = new CloudWorkspacesService(
      {
        cloudWorkspace: {
          findMany: jest.fn(async () => spaces.map((s) => ({ ...s, cloudAccountContextRows: ctxRows }))),
          findUnique: jest.fn(async ({ where }: any) => spaces.find((s) => s.id === where.id) ?? null),
        },
        cloudAccountContext: {
          findMany: jest.fn(async () => ctxRows),
          findUnique: jest.fn(async () => ctxRows[0]),
        },
        platformUser: {
          findUnique: jest.fn(async () => ({ selectedCloudWorkspaceId: SPACE_A.cloudWorkspaceId })),
        },
      } as never,
      { getCredentials: jest.fn().mockResolvedValue(CONTEXT_A) } as never,
    );
    clearOpenStackObjectStorageCache();
    expect((await wsSvc.current(ADMIN))?.capabilities).toMatchObject({
      imageExport: true,
      objectStorage: true,
    });
    clearOpenStackObjectStorageCache();
    authSpy.mockResolvedValue(makeAuthSession(false));
    expect((await wsSvc.current(ADMIN))?.capabilities).toMatchObject({
      imageExport: true,
      objectStorage: false,
    });
    clearOpenStackObjectStorageCache();
    authSpy.mockRejectedValue(new Error('down'));
    expect((await wsSvc.list(ADMIN))[0].capabilities.objectStorage).toBe(false);

    // SLO streaming, bulk-delete 200 status body parsing, and mid-flight tail cleanup (P1-A/P2)
    authSpy.mockResolvedValue(makeAuthSession(true));
    const putCalls: string[] = [];
    const delCalls: string[] = [];
    let bulkBody: Record<string, unknown> = {
      'Number Deleted': 0,
      'Number Not Found': 0,
      'Response Status': '400 Bad Request',
      Errors: [['/c/regular.qcow2', '400 Bad Request: Not an SLO manifest']],
    };
    const slo = new OpenStackSwiftClient({
      ...probeCfg,
      fetchImpl: jest.fn(async (input, init) => {
        const url = String(input);
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          putCalls.push(url);
          return new Response(null, { status: 201, headers: { ETag: `etag-${putCalls.length}` } });
        }
        delCalls.push(url);
        return url.includes('?multipart-manifest=delete')
          ? new Response(JSON.stringify(bulkBody), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          : new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    const payload = Buffer.from('0123456789abcdefghijKLMNO');
    expect(
      await slo.putObjectStream(
        'cyber-range-image-exports',
        'exports/ws/exp-slo/1900000000/big.qcow2',
        Readable.from([payload.subarray(0, 7), payload.subarray(7, 19), payload.subarray(19)]),
        { regionId: 'RegionOne', contentLength: payload.length, sloThresholdBytes: 20, sloSegmentBytes: 10 },
      ),
    ).toMatchObject({ isSlo: true, segmentCount: 3 });
    expect(putCalls[3]).toContain('?multipart-manifest=put');
    await slo.deleteSloObject('cyber-range-image-exports', 'regular.qcow2', { ignoreNotFound: true });
    expect(delCalls).toHaveLength(2);
    bulkBody = { 'Number Deleted': 0, 'Number Not Found': 1, 'Response Status': '404 Not Found', Errors: [] };
    await expect(
      slo.deleteSloObject('cyber-range-image-exports', 'missing.qcow2', { ignoreNotFound: true }),
    ).resolves.toBeUndefined();
    bulkBody = {
      'Number Deleted': 0,
      'Number Not Found': 0,
      'Response Status': '502 Bad Gateway',
      Errors: [['/c/b', '503']],
    };
    await expect(
      slo.deleteSloObject('cyber-range-image-exports', 'broken.qcow2', { ignoreNotFound: true }),
    ).rejects.toThrow(/Swift SLO bulk delete failed/i);

    const abortedDels: string[] = [];
    let putCount = 0;
    const sloAbort = new OpenStackSwiftClient({
      ...probeCfg,
      fetchImpl: jest.fn(async (input, init) => {
        const url = String(input);
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          if (++putCount === 2) throw new Error('mid-flight abort');
          return new Response(null, { status: 201, headers: { ETag: '"e1"' } });
        }
        abortedDels.push(url);
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    await expect(
      sloAbort.putObjectStream(
        'cyber-range-image-exports',
        'aborted.qcow2',
        Readable.from([Buffer.alloc(14, 0x43)]),
        { contentLength: 14, sloThresholdBytes: 10, sloSegmentBytes: 6 },
      ),
    ).rejects.toThrow(/mid-flight abort/i);
    expect(
      abortedDels.some((u) => u.includes('aborted.qcow2.segments/000001')) &&
        abortedDels.some((u) => u.includes('aborted.qcow2.segments/000002')),
    ).toBe(true);
  });

  it('exports Glance -> Swift & Glance stream fallback, enforces isolation/HTTPS downgrade/swiftBrowserDirect=false, and cleans up safely', async () => {
    const seedExport = async () => {
      const stub = createPrismaStub();
      let assetId = '';
      await runInCloudWorkspace(SPACE_A, async () => {
        const snap = await seedCustomSnapshot(stub, IMAGE_ID, 'ubuntu-lab');
        assetId = (
          await collectPlatformImageAssetQuery(stub.prisma, {
            snapshotId: snap.id,
            displayName: 'Ubuntu Lab Export',
            ownerUserId: ALICE.id,
            creatorUserId: ALICE.id,
            visibility: 'private',
          })
        ).id;
      });
      const sysCfg = {
        getSelectedAccountContext: jest
          .fn()
          .mockResolvedValue({
            provider: 'openstack',
            cloudAccountContextId: CONTEXT_A.id,
            accountUid: CONTEXT_A.accountUid,
            accountUidResolved: true,
            defaultRegion: 'RegionOne',
            defaultZoneId: 'nova',
            accessKeyId: CONTEXT_A.accessKeyId,
            accessKeySecret: CONTEXT_A.accessKeySecret,
            imageImportBucket: '',
            providerConfig: PROVIDER_CONFIG,
          }),
        listExecutionCloudWorkspaces: jest
          .fn()
          .mockResolvedValue([
            {
              id: SPACE_A.cloudWorkspaceId,
              provider: 'openstack',
              accountUid: SPACE_A.accountUid,
              isReadOnly: false,
            },
          ]),
        listWorkspaceAccountContextIds: jest.fn().mockResolvedValue([CONTEXT_A.id]),
        runInWorkspace: jest.fn(async (_id: string, work: () => Promise<unknown>) =>
          runInCloudWorkspace(SPACE_A, work),
        ),
      };
      return {
        service: new ImageExportsService(
          stub.prisma,
          {
            list: jest.fn().mockResolvedValue([CONTEXT_A]),
            getCredentials: jest.fn().mockResolvedValue(CONTEXT_A),
          } as never,
          sysCfg as never,
        ),
        assetId,
      };
    };

    const { service, assetId } = await seedExport();
    const imageBytes = Buffer.from('QCOW2-BINARY-STREAM-DATA-12345');
    const swiftObjects = new Map<string, Buffer>();
    let tempKey: string | null = null;
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    jest
      .spyOn(OpenStackClient.prototype, 'getImage')
      .mockResolvedValue(makeGlanceImage({ id: IMAGE_ID, owner: PROJECT_ID, size: imageBytes.length }));
    globalThis.fetch = jest.fn(async (input, init) => {
      const url = new URL(String(input));
      const m = (init?.method ?? 'GET').toUpperCase();
      if (url.origin === GLANCE_ENDPOINT)
        return new Response(Readable.toWeb(Readable.from([imageBytes])) as unknown as ReadableStream, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(imageBytes.length),
          },
        });
      if (url.toString() === SWIFT_ENDPOINT) {
        if (m === 'HEAD')
          return new Response(null, {
            status: 204,
            headers: tempKey ? { 'X-Account-Meta-Temp-Url-Key': tempKey } : {},
          });
        tempKey = new Headers(init?.headers).get('X-Account-Meta-Temp-Url-Key');
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/cyber-range-image-exports'))
        return m === 'PUT'
          ? new Response(null, { status: 201 })
          : new Response(
              JSON.stringify([...swiftObjects.entries()].map(([name, buf]) => ({ name, bytes: buf.length }))),
              { status: 200 },
            );
      const k = decodeURIComponent(url.pathname.split('/cyber-range-image-exports/')[1]!);
      if (m === 'PUT') {
        const cs: Buffer[] = [];
        for await (const c of init?.body as any) cs.push(Buffer.from(c));
        swiftObjects.set(k, Buffer.concat(cs));
        return new Response(null, { status: 201, headers: { ETag: 'e1' } });
      }
      if (!swiftObjects.has(k)) return new Response(null, { status: 404 });
      swiftObjects.delete(k);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS = '1800';
    let createdId = '';
    await runInCloudWorkspace(SPACE_A, async () => {
      const created = await service.createExport({ platformImageAssetId: assetId }, ALICE);
      createdId = created.id;
      await service.waitForExportTransfer(created.id);
      const ready = service.getExport(created.id, ALICE);
      expect(ready).toMatchObject({ status: 'ready', sizeBytes: imageBytes.length });
      expect(ready.downloadUrl).toContain('temp_url_sig=');
      const [storedKey, storedBytes] = [...swiftObjects.entries()][0]!;
      expect(storedBytes.equals(imageBytes) && parseSwiftExportExpiryFromKey(storedKey)! > 0).toBe(true);
      expect(() => service.getExport(created.id, BOB)).toThrow('无权访问');
    });
    await runInCloudWorkspace(SPACE_B, async () => {
      expect(() => service.getExport(createdId, ADMIN)).toThrow('not found');
      await expect(service.createExport({ platformImageAssetId: assetId }, ADMIN)).rejects.toThrow(
        'not found',
      );
    });
    await runInCloudWorkspace({ ...SPACE_A, isReadOnly: true }, async () => {
      await expect(service.createExport({ platformImageAssetId: assetId }, ALICE)).rejects.toThrow('只读');
    });

    const expiredKey = `exports/${SPACE_A.cloudWorkspaceId}/imgexp-orphan/1700000000/old.qcow2`;
    const freshKey = `exports/${SPACE_A.cloudWorkspaceId}/imgexp-fresh/4102444800/new.qcow2`;
    swiftObjects.set(expiredKey, Buffer.from('stale'));
    swiftObjects.set(freshKey, Buffer.from('fresh'));
    expect((await service.cleanupExpiredExports(new Date(Date.now() + 7200_000))).cleanedTasks).toBe(1);
    expect([swiftObjects.has(expiredKey), swiftObjects.has(freshKey)]).toEqual([false, true]);

    // Rollback + secret sanitization on Swift failure
    const delSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest
      .spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey')
      .mockResolvedValue('secret-temp-key-42');
    jest
      .spyOn(OpenStackSwiftClient.prototype, 'putObjectStream')
      .mockRejectedValueOnce(
        new Error(
          `fail X-Auth-Token=keystone-secret-token-abc123 ${CONTEXT_A.accessKeySecret} secret-temp-key-42`,
        ),
      );
    await runInCloudWorkspace(SPACE_A, async () => {
      const f = await service.createExport({ platformImageAssetId: assetId }, ALICE);
      await service.waitForExportTransfer(f.id);
      const view = service.getExport(f.id, ALICE);
      expect(view.status).toBe('failed');
      expect(view.errorMessage).not.toMatch(/keystone-secret|super-secret-openstack|secret-temp-key-42/);
      expect(delSpy).toHaveBeenCalled();
    });

    // Stream proxy fallback without Swift + HTTPS downgrade + swiftBrowserDirect=false (P1-7)
    clearOpenStackTokenCache();
    clearOpenStackObjectStorageCache();
    const { service: fbSvc, assetId: fbAsset } = await seedExport();
    const fbBytes = Buffer.from('GLANCE-FALLBACK-QCOW2-STREAM-BODY');
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(false));
    jest
      .spyOn(OpenStackClient.prototype, 'getImage')
      .mockResolvedValue(makeGlanceImage({ id: IMAGE_ID, owner: PROJECT_ID, size: fbBytes.length }));
    globalThis.fetch = jest.fn(
      async () =>
        new Response(Readable.toWeb(Readable.from([fbBytes])) as unknown as ReadableStream, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fbBytes.length) },
        }),
    ) as unknown as typeof fetch;

    let activeUser = ALICE;
    let activeSpace = SPACE_A;
    await withHttpApp(
      [ImageExportsController],
      [{ provide: ImageExportsService, useValue: fbSvc }],
      () => ({ user: activeUser, space: activeSpace }),
      async (port) => {
        const created = await runInCloudWorkspace(SPACE_A, () =>
          fbSvc.createExport({ platformImageAssetId: fbAsset }, ALICE),
        );
        expect(created.mode).toBe('stream_proxy');
        activeUser = BOB;
        expect((await rawHttp({ port, path: created.downloadUrl! })).status).toBe(403);
        activeUser = ADMIN;
        activeSpace = SPACE_B;
        expect((await rawHttp({ port, path: created.downloadUrl! })).status).toBe(404);
        activeUser = ALICE;
        activeSpace = SPACE_A;
        const ok = await rawHttp({ port, path: created.downloadUrl! });
        expect([ok.status, ok.headers['cache-control'], ok.body.equals(fbBytes)]).toEqual([
          200,
          'private, no-store',
          true,
        ]);
      },
    );

    await expect(
      new OpenStackClient({
        authUrl: 'https://keystone.secure.local:5000/v3',
        authType: 'application_credential',
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        endpointOverrides: { objectStore: 'http://swift.insecure.local:8080/v1/AUTH_proj' },
      }).checkObjectStoreEndpoint('RegionOne'),
    ).rejects.toMatchObject({ code: 'ENDPOINT_HTTPS_DOWNGRADE' });
    const creds = {
      ...CONTEXT_A,
      providerConfig: {
        ...PROVIDER_CONFIG,
        swiftBrowserDirect: false,
        endpointOverrides: { image: GLANCE_ENDPOINT, objectStore: SWIFT_ENDPOINT },
      },
    };
    const impSvc = new ImageImportsService(
      {
        imageImportJob: {
          create: jest.fn(async ({ data }: any) => ({
            id: 'imp-1',
            ...data,
            status: 'awaiting_upload',
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
        },
      } as never,
      { list: jest.fn(async () => [creds]), getCredentials: jest.fn(async () => creds) } as never,
      {
        getSelectedAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          cloudAccountContextId: creds.id,
          defaultRegion: 'RegionOne',
        })),
      } as never,
    );
    const baseIn = {
      cloudContextId: creds.id,
      displayName: 'Remote Linux',
      osType: 'linux' as const,
      architecture: 'x86_64' as const,
      bootMode: 'BIOS' as const,
      imageFormat: 'qcow2' as const,
      systemDiskSize: 40,
      sourceFileName: 'r.qcow2',
      sourceSizeBytes: 512 * 1024 * 1024,
      defaultPassword: 'Password123!',
    };
    expect(
      ((await impSvc.createUpload({ ...baseIn, uploadStrategy: 'auto' }, ALICE)).upload as any).strategy,
    ).toBe('stream');
    await expect(impSvc.createUpload({ ...baseIn, uploadStrategy: 'swift_slo' }, ALICE)).rejects.toThrow(
      /swiftBrowserDirect=false/,
    );
  });

  // ── 2. Glance v2 streaming image import, Swift SLO multipart & worker convergence ──
  it('streams Glance v2 image uploads via HTTP, enforces formats/guards/413/P0-1 abort, polls orphans & supports Swift SLO legacy_os (P1-B/P1-C)', async () => {
    expect(apiPermissionRule('PUT', '/admin/image-imports/job-123/upload-stream')).toMatchObject({
      all: ['range.image.write'],
    });
    expect(() =>
      assertDelegatedApiScopes(
        'PUT',
        '/admin/image-imports/job-123/upload-stream',
        new Set(['images:write']),
      ),
    ).not.toThrow();
    expect(() =>
      assertDelegatedApiScopes('PUT', '/admin/image-imports/job-123/upload-stream', new Set(['images:read'])),
    ).toThrow();

    const stub = createPrismaStub();
    const credsMock = jest.fn().mockResolvedValue(CONTEXT_A);
    const impSvc = new ImageImportsService(
      stub.prisma,
      { getCredentials: credsMock } as unknown as CloudAccountContextsService,
      undefined,
      stub.adminTx,
    );
    const baseUpload = (o: Record<string, unknown> = {}) => ({
      cloudContextId: CONTEXT_A.id,
      displayName: 'Local Upload',
      defaultHostName: 'lab-vm',
      defaultPassword: 'LocalPass123!',
      description: 'direct glance stream',
      osType: 'linux' as const,
      platform: 'Ubuntu',
      architecture: 'x86_64' as const,
      bootMode: 'BIOS' as const,
      imageFormat: 'qcow2' as const,
      systemDiskSize: 20,
      sourceFileName: 'disk.qcow2',
      sourceSizeBytes: 1024,
      ...o,
    });
    const impImg = (o: Partial<OpenStackImage> = {}) =>
      makeGlanceImage({
        id: GLANCE_IMPORT_ID,
        name: 'Ubuntu Local Upload',
        status: 'active',
        visibility: 'private',
        minDisk: 20,
        size: 4096,
        owner: PROJECT_ID,
        ...o,
      });

    for (const fmt of ['qcow2', 'raw', 'vmdk', 'vhd', 'iso'] as const) {
      const c = await runInCloudWorkspace(SPACE_A, () =>
        impSvc.createUpload(baseUpload({ imageFormat: fmt, sourceFileName: `d.${fmt}` }), ALICE),
      );
      expect(c.upload).toMatchObject({
        method: 'PUT',
        url: `/admin/image-imports/${c.job.id}/upload-stream`,
        headers: { 'X-Upload-Session-Token': expect.any(String) },
      });
      expect(c.job).not.toHaveProperty('sourceObjectProof');
      expect(c.job).not.toHaveProperty('defaultPassword');
    }
    credsMock.mockResolvedValueOnce({
      ...CONTEXT_A,
      provider: 'alibaba_cloud',
      imageImportBucket: 'oss-bucket',
    });
    await expect(
      impSvc.createUpload(baseUpload({ imageFormat: 'iso', sourceFileName: 'boot.iso' }), ALICE),
    ).rejects.toThrow('qcow2、raw、vhd');

    // NestJS HTTP streaming + 400/401/403/200/409 guards
    let activeUser = ALICE;
    let activeSpace = SPACE_A;
    await withHttpApp(
      [ImageImportsController],
      [
        { provide: ImageImportsService, useValue: impSvc },
        { provide: PrismaService, useValue: stub.prisma },
      ],
      () => ({ user: activeUser, space: activeSpace }),
      async (port) => {
        const chunks = [Buffer.from('chunk-1-qcow2-header-'), Buffer.from('chunk-2-qcow2-payload')];
        const expected = Buffer.concat(chunks);
        const created = await runInCloudWorkspace(SPACE_A, () =>
          impSvc.createUpload(
            baseUpload({
              displayName: 'Streamed Ubuntu',
              bootMode: 'UEFI',
              systemDiskSize: 25,
              sourceSizeBytes: expected.length,
            }),
            ALICE,
          ),
        );
        const token = (created.upload as any).headers['X-Upload-Session-Token'] as string;
        const streamed: Buffer[] = [];
        const createSpy = jest
          .spyOn(OpenStackClient.prototype, 'createImageRecord')
          .mockResolvedValue(impImg({ status: 'queued', minDisk: 25 }));
        jest
          .spyOn(OpenStackClient.prototype, 'uploadImageDataStream')
          .mockImplementation(async (_id, data, opts) => {
            expect(opts).toMatchObject({ regionId: 'RegionOne', contentLength: expected.length });
            for await (const c of data as AsyncIterable<Uint8Array>) streamed.push(Buffer.from(c));
          });
        jest
          .spyOn(OpenStackClient.prototype, 'getImage')
          .mockResolvedValue(
            impImg({ name: 'Streamed Ubuntu', status: 'active', minDisk: 25, size: expected.length }),
          );

        const put = (headers: Record<string, string>) =>
          rawHttp({
            port,
            path: created.upload.url,
            method: 'PUT',
            headers: { 'Content-Length': String(expected.length), ...headers },
            chunks,
          });
        expect(
          (await put({ 'Content-Type': 'application/json', 'X-Upload-Session-Token': token })).status,
        ).toBe(400);
        expect((await put({ 'Content-Type': 'application/octet-stream' })).status).toBe(401);
        expect(
          (await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': 'wrong' }))
            .status,
        ).toBe(403);
        activeUser = BOB;
        expect(
          (await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token })).status,
        ).toBe(403);
        activeUser = ALICE;
        activeSpace = { ...SPACE_A, isReadOnly: true };
        expect(
          (await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token })).status,
        ).toBe(403);
        activeSpace = SPACE_A;
        const ok = await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token });
        expect(ok.status).toBe(200);
        expect(Buffer.concat(streamed).equals(expected)).toBe(true);
        expect(createSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            diskFormat: 'qcow2',
            visibility: 'private',
            minDisk: 25,
            hwFirmwareType: 'uefi',
          }),
          'RegionOne',
        );
        expect(JSON.parse(ok.body.toString('utf8'))).toMatchObject({
          id: created.job.id,
          status: 'available',
          imageId: GLANCE_IMPORT_ID,
        });
        await runInCloudWorkspace(SPACE_A, async () => {
          expect(
            (await listPlatformImageAssetsQuery(stub.prisma, { imageId: GLANCE_IMPORT_ID }))[0],
          ).toMatchObject({ enabled: true, ownerUserId: ALICE.id });
        });
        expect(
          (await put({ 'Content-Type': 'application/octet-stream', 'X-Upload-Session-Token': token })).status,
        ).toBe(409);
      },
    );

    // Failures: 500 secret sanitization, 413 byte overflow, P0-1 early abort, tail reconcile protection, worker polling & Swift SLO
    const delSpy = jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockResolvedValue(undefined);
    await runInCloudWorkspace(SPACE_A, async () => {
      const jA = await impSvc.createUpload(baseUpload({ sourceSizeBytes: 16 }), ALICE);
      jest
        .spyOn(OpenStackClient.prototype, 'createImageRecord')
        .mockResolvedValueOnce(impImg({ id: '99999999-9999-4999-8999-999999999991', status: 'queued' }));
      jest
        .spyOn(OpenStackClient.prototype, 'uploadImageDataStream')
        .mockRejectedValueOnce(
          new OpenStackRequestError({
            status: 500,
            code: 'GLANCE_ERR',
            service: 'image',
            operation: 'upload',
            message: `X-Auth-Token=secret-abc ${CONTEXT_A.accessKeySecret}`,
          }),
        );
      const errA = await impSvc
        .uploadOpenStackStream(
          jA.job.id,
          Readable.from([Buffer.alloc(16)]),
          {
            contentLengthHeader: '16',
            uploadSessionToken: (jA.upload as any).headers['X-Upload-Session-Token'],
          },
          ALICE,
        )
        .catch((e) => e);
      expect(errA.message).not.toMatch(/secret-abc|super-secret-openstack/);
      expect(delSpy).toHaveBeenCalledWith('99999999-9999-4999-8999-999999999991', {
        regionId: 'RegionOne',
        ignoreNotFound: true,
      });

      const jB = await impSvc.createUpload(
        baseUpload({ imageFormat: 'raw', sourceFileName: 'disk.raw', sourceSizeBytes: 8 }),
        ALICE,
      );
      jest
        .spyOn(OpenStackClient.prototype, 'createImageRecord')
        .mockResolvedValueOnce(impImg({ id: '99999999-9999-4999-8999-999999999992', status: 'queued' }));
      jest
        .spyOn(OpenStackClient.prototype, 'uploadImageDataStream')
        .mockImplementationOnce(async (_id, data) => {
          try {
            for await (const _ of data as AsyncIterable<Uint8Array>) {
            }
          } catch (err) {
            throw new OpenStackRequestError({
              status: 0,
              code: 'NETWORK_OR_TIMEOUT',
              service: 'image',
              operation: 'upload',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        });
      await expect(
        impSvc.uploadOpenStackStream(
          jB.job.id,
          Readable.from([Buffer.alloc(6), Buffer.alloc(6)]),
          { uploadSessionToken: (jB.upload as any).headers['X-Upload-Session-Token'] },
          ALICE,
        ),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);

      const jAbort = await impSvc.createUpload(baseUpload({ sourceSizeBytes: 16 }), ALICE);
      const ctrl = new AbortController();
      jest.spyOn(OpenStackClient.prototype, 'createImageRecord').mockImplementationOnce(async () => {
        ctrl.abort();
        return impImg({ id: '99999999-9999-4999-8999-999999999995', status: 'queued' });
      });
      await expect(
        impSvc.uploadOpenStackStream(
          jAbort.job.id,
          Readable.from([Buffer.alloc(16)]),
          {
            contentLengthHeader: '16',
            uploadSessionToken: (jAbort.upload as any).headers['X-Upload-Session-Token'],
            abortSignal: ctrl.signal,
          },
          ALICE,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      delSpy.mockClear();
      const pollImgId = '99999999-9999-4999-8999-999999999996';
      const jPoll = await impSvc.createUpload(baseUpload({ sourceSizeBytes: 10 }), ALICE);
      jest
        .spyOn(OpenStackClient.prototype, 'createImageRecord')
        .mockResolvedValueOnce(impImg({ id: pollImgId, status: 'queued' }));
      jest
        .spyOn(OpenStackClient.prototype, 'uploadImageDataStream')
        .mockImplementationOnce(async (_id, data) => {
          for await (const _ of data as AsyncIterable<Uint8Array>) {
          }
        });
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockRejectedValueOnce(new Error('Glance 503'));
      expect(
        (
          await impSvc.uploadOpenStackStream(
            jPoll.job.id,
            Readable.from([Buffer.alloc(10)]),
            {
              contentLengthHeader: '10',
              uploadSessionToken: (jPoll.upload as any).headers['X-Upload-Session-Token'],
            },
            ALICE,
          )
        ).status,
      ).toBe('importing');
      expect(delSpy).not.toHaveBeenCalled();

      jest
        .spyOn(OpenStackClient.prototype, 'getImage')
        .mockResolvedValueOnce(impImg({ id: pollImgId, status: 'active' }));
      await impSvc.refreshPendingImports();
      const jPollRow = (await stub.prisma.imageImportJob.findUnique({ where: { id: jPoll.job.id } }))!;
      expect(jPollRow.status).toBe('available');
      expect(
        (await getPlatformImageAssetByIdQuery(stub.prisma, jPollRow.platformImageAssetId!))?.enabled,
      ).toBe(true);

      const jExp = await impSvc.createUpload(baseUpload({ sourceSizeBytes: 10 }), ALICE);
      await stub.prisma.imageImportJob.update({
        where: { id: jExp.job.id },
        data: { uploadExpiresAt: new Date(Date.now() - 60_000) },
      });
      await impSvc.refreshPendingImports();
      expect((await stub.prisma.imageImportJob.findUnique({ where: { id: jExp.job.id } }))?.status).toBe(
        'cancelled',
      );

      // Swift SLO multipart + legacy_os preset + P1-C cleanup retry
      const segs = new Map<string, { bytes: number; hash: string; body: Buffer }>();
      let failDel = true;
      jest.spyOn(OpenStackSwiftClient.prototype, 'hasObjectStorage').mockResolvedValue(true);
      jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
      jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('slo-key');
      jest
        .spyOn(OpenStackSwiftClient.prototype, 'getEndpointUrl')
        .mockResolvedValue('https://swift.example.internal:8080/v1/AUTH_test');
      jest
        .spyOn(OpenStackSwiftClient.prototype, 'listObjects')
        .mockImplementation(async (_c, o) =>
          [...segs.entries()]
            .filter(([n]) => !o?.prefix || n.startsWith(o.prefix))
            .map(([name, m]) => ({ name, bytes: m.bytes, hash: m.hash })),
        );
      jest
        .spyOn(OpenStackSwiftClient.prototype, 'putSloManifest')
        .mockResolvedValue({ etag: 'manifest-etag' });
      jest.spyOn(OpenStackSwiftClient.prototype, 'openObjectDownloadStream').mockImplementation(async () => {
        const buf = Buffer.concat([...segs.values()].map((s) => s.body));
        return {
          stream: Readable.from([buf]),
          contentLength: buf.length,
          contentType: 'application/octet-stream',
          abort: () => undefined,
        };
      });
      const delSloSpy = jest
        .spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject')
        .mockImplementation(async () => {
          if (failDel) throw new Error('Swift 503');
          segs.clear();
        });
      const sloImgId = '99999999-9999-4999-8999-999999999997';
      const recSpy = jest
        .spyOn(OpenStackClient.prototype, 'createImageRecord')
        .mockResolvedValue(impImg({ id: sloImgId, status: 'queued' }));
      jest.spyOn(OpenStackClient.prototype, 'uploadImageDataStream').mockImplementation(async (_id, data) => {
        for await (const _ of data as AsyncIterable<Uint8Array>) {
        }
      });
      jest
        .spyOn(OpenStackClient.prototype, 'getImage')
        .mockResolvedValue(impImg({ id: sloImgId, status: 'active', minDisk: 40 }));

      const sloJob = await impSvc.createUpload(
        baseUpload({
          displayName: 'Win2003 SLO',
          osType: 'windows',
          systemDiskSize: 40,
          sourceSizeBytes: 1500,
          compatibilityPreset: 'legacy_os',
          hwVideoModel: 'cirrus',
          hwQemuGuestAgent: 'no',
          uploadStrategy: 'swift_slo',
          segmentSizeBytes: 1024,
        }),
        ALICE,
      );
      expect(sloJob.upload).toMatchObject({ strategy: 'swift_slo', segmentCount: 2 });
      expect(sloJob.job.glanceProperties).toEqual({
        hw_disk_bus: 'ide',
        hw_vif_model: 'e1000',
        hw_machine_type: 'pc',
        hw_video_model: 'cirrus',
        os_type: 'windows',
        hw_qemu_guest_agent: 'no',
      });
      expect(await impSvc.signOpenStackSloSegmentUrl(sloJob.job.id, 1, ALICE)).toMatchObject({
        partNumber: 1,
        expectedSizeBytes: 1024,
      });
      expect(await impSvc.signOpenStackSloSegmentUrl(sloJob.job.id, 2, ALICE)).toMatchObject({
        partNumber: 2,
        expectedSizeBytes: 476,
      });

      const proof = ((await stub.prisma.imageImportJob.findUnique({ where: { id: sloJob.job.id } })) as any)
        .sourceObjectProof;
      segs.set(`${proof.segmentPrefix}/000001`, { bytes: 1024, hash: 'e1', body: Buffer.alloc(1024, 0x31) });
      expect((await impSvc.listOpenStackSloSegments(sloJob.job.id, ALICE)).uploadedParts).toHaveLength(1);
      await expect(impSvc.completeUpload(sloJob.job.id, ALICE)).rejects.toThrow('缺少第 2 个分片');
      segs.set(`${proof.segmentPrefix}/000002`, { bytes: 476, hash: 'e2', body: Buffer.alloc(476, 0x32) });
      expect((await impSvc.completeUpload(sloJob.job.id, ALICE)).status).toBe('available');
      expect(recSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          osType: 'windows',
          properties: expect.objectContaining({ hw_disk_bus: 'ide', hw_vif_model: 'e1000' }),
        }),
        'RegionOne',
      );
      expect(
        (await stub.prisma.imageImportJob.findUnique({ where: { id: sloJob.job.id } }))
          ?.temporaryObjectDeletedAt,
      ).toBeNull();
      failDel = false;
      delSloSpy.mockClear();
      await impSvc.refreshPendingImports();
      expect(delSloSpy).toHaveBeenCalledTimes(1);
      expect(
        (await stub.prisma.imageImportJob.findUnique({ where: { id: sloJob.job.id } }))
          ?.temporaryObjectDeletedAt,
      ).toBeInstanceOf(Date);
    });
  });

  // ── 3. Glance image catalog sync, Cinder snapshot deletion & hardware properties ──
  it('syncs public/shared/community/private Glance images, deletes Glance before Cinder with restart retry, and patches hardware properties', async () => {
    const stub = createPrismaStub();
    const mkCatalog = () =>
      new ImageCatalogService(
        stub.prisma,
        {
          getSelectedAccountContext: async () => ACCOUNT_CTX,
          prepareImageRegion: async () => undefined,
        } as never,
        undefined,
        stub.adminTx,
      );
    const catSvc = mkCatalog();

    jest
      .spyOn(OpenStackClient.prototype, 'listRegions')
      .mockResolvedValue([{ id: 'RegionOne' }, { id: 'RegionTwo' }]);
    const r1: OpenStackImage[] = [
      makeGlanceImage({
        id: '10000000-0000-4000-8000-000000000001',
        name: 'Ubuntu Public',
        visibility: 'public',
        minDisk: 30,
        osType: 'Linux',
        osDistro: 'ubuntu',
        properties: { hw_architecture: 'x86_64' },
      }),
      makeGlanceImage({
        id: '10000000-0000-4000-8000-000000000002',
        name: 'CentOS Shared',
        visibility: 'shared',
        minDisk: 0,
        virtualSize: 3 * 1024 ** 3 + 500,
        size: 1024 ** 3,
        osType: null,
        osDistro: 'centos',
        architecture: 'x86_64',
      }),
      makeGlanceImage({
        id: '10000000-0000-4000-8000-000000000003',
        name: 'Windows Community',
        visibility: 'community',
        minDisk: 0,
        virtualSize: null,
        size: 0,
        osType: null,
        osDistro: 'windows',
        properties: { hw_architecture: 'x86_64' },
      }),
      makeGlanceImage({
        id: '20000000-0000-4000-8000-000000000001',
        name: 'Own Private',
        visibility: 'private',
        owner: PROJECT_ID,
        minDisk: 0,
        virtualSize: null,
        size: 2 * 1024 ** 3 + 1024,
        osType: 'linux',
        osDistro: 'debian',
        architecture: 'arm64',
      }),
      makeGlanceImage({
        id: '20000000-0000-4000-8000-000000000002',
        name: 'Own BFV',
        visibility: 'private',
        owner: null,
        minDisk: 0,
        virtualSize: null,
        size: 0,
        properties: {
          block_device_mapping: JSON.stringify([
            { snapshot_id: '30000000-0000-4000-8000-000000000001', volume_size: 60 },
          ]),
        },
      }),
      makeGlanceImage({
        id: '20000000-0000-4000-8000-000000000099',
        name: 'Other Project',
        visibility: 'private',
        owner: OTHER_PROJECT_ID,
        minDisk: 40,
      }),
    ];
    const r2: OpenStackImage[] = [
      makeGlanceImage({
        id: '10000000-0000-4000-8000-000000000004',
        name: 'R2 Public',
        visibility: 'public',
        minDisk: 0,
        virtualSize: null,
        size: null,
      }),
    ];
    jest
      .spyOn(OpenStackClient.prototype, 'listImages')
      .mockImplementation(async (f, reg) =>
        f?.visibility === 'community' ? (reg === 'RegionOne' ? [r1[2]!] : []) : reg === 'RegionTwo' ? r2 : r1,
      );

    await runInCloudWorkspace(SPACE_A, async () => {
      const pub = await catSvc.syncPublicImages();
      expect(pub.sync).toEqual({ syncedRegions: ['RegionOne', 'RegionTwo'], failedRegions: [] });
      const byId = new Map(pub.snapshots.map((s) => [s.imageId, s]));
      expect(byId.get('10000000-0000-4000-8000-000000000001')).toMatchObject({
        scope: 'public',
        status: 'Available',
        platform: 'ubuntu',
        minimumSystemDiskSize: 30,
      });
      expect(byId.get('10000000-0000-4000-8000-000000000002')?.minimumSystemDiskSize).toBe(4);
      expect(byId.get('10000000-0000-4000-8000-000000000003')).toMatchObject({
        platform: 'windows',
        minimumSystemDiskSize: 20,
      });
      expect(byId.get('10000000-0000-4000-8000-000000000004')).toMatchObject({
        regionId: 'RegionTwo',
        minimumSystemDiskSize: 20,
      });

      const cust = await catSvc.syncCustomImages();
      const cById = new Map(cust.snapshots.map((s) => [s.imageId, s]));
      expect(cust.snapshots).toHaveLength(2);
      expect(cById.get('20000000-0000-4000-8000-000000000001')).toMatchObject({
        platform: 'debian',
        architecture: 'arm64',
        minimumSystemDiskSize: 3,
      });
      expect(cById.get('20000000-0000-4000-8000-000000000002')?.minimumSystemDiskSize).toBe(60);
      expect(cById.has('20000000-0000-4000-8000-000000000099')).toBe(false);
    });
    await runInCloudWorkspace(SPACE_B, async () => {
      expect(await stub.prisma.cloudImageSnapshot.findMany({})).toHaveLength(0);
    });

    // Glance-before-Cinder delete, 403 protected restore & P1-6 restart retry
    const imgId = '20000000-0000-4000-8000-000000000010';
    const bdmSnap = '30000000-0000-4000-8000-000000000011';
    const packSnap = '30000000-0000-4000-8000-000000000012';
    const order: string[] = [];
    let present = true;
    const bfvImg = makeGlanceImage({
      id: imgId,
      name: 'BFV',
      visibility: 'private',
      owner: PROJECT_ID,
      minDisk: 0,
      size: 0,
      properties: { block_device_mapping: JSON.stringify([{ snapshot_id: bdmSnap, volume_size: 40 }]) },
    });
    jest
      .spyOn(OpenStackClient.prototype, 'getImage')
      .mockImplementation(async () => (present ? bfvImg : null));
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id) => {
      order.push(`img:${id}`);
      present = false;
    });
    jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid) => {
      order.push(`snap:${sid}`);
    });

    await runInCloudWorkspace(SPACE_A, async () => {
      const snap = await seedCustomSnapshot(stub, imgId, 'BFV');
      const asset = await collectPlatformImageAssetQuery(stub.prisma, {
        snapshotId: snap.id,
        displayName: 'BFV',
        ownerUserId: ADMIN.id,
        visibility: 'private',
      });
      await stub.prisma.packedImageArtifact.create({
        data: {
          cloudWorkspaceId: SPACE_A.cloudWorkspaceId,
          cloudProvider: 'openstack',
          cloudAccountContextId: CONTEXT_A.id,
          cloudAccountUid: CONTEXT_A.accountUid,
          regionId: 'RegionOne',
          ownerUserId: ADMIN.id,
          sourceRangeInstanceId: 'r1',
          sourceHostKey: 'n1',
          sourceInstanceId: SERVER_ID,
          sourceDiskIds: [VOLUME_ID],
          imageId: imgId,
          sourceSnapshotId: snap.id,
          platformImageAssetId: asset.id,
          status: 'available',
          backingSnapshotIds: [bdmSnap, packSnap],
        },
      });
      await createBillingLedgerResourceQuery(stub.prisma, {
        cloudProvider: 'openstack',
        cloudAccountUid: CONTEXT_A.accountUid,
        regionId: 'RegionOne',
        cloudResourceId: imgId,
        cloudResourceType: 'image',
        billingScope: 'user',
        ownerUserId: ADMIN.id,
        billingStartAt: new Date(),
        tagsSnapshot: {},
      });
      await createBillingLedgerResourceQuery(stub.prisma, {
        cloudProvider: 'openstack',
        cloudAccountUid: CONTEXT_A.accountUid,
        regionId: 'RegionOne',
        cloudResourceId: bdmSnap,
        cloudResourceType: 'snapshot',
        billingScope: 'user',
        ownerUserId: ADMIN.id,
        billingStartAt: new Date(),
        tagsSnapshot: {},
      });

      expect(await catSvc.deleteCustomSnapshot(snap.id, {}, ADMIN)).toEqual({
        removed: true,
        snapshotId: snap.id,
      });
      expect(order).toEqual([`img:${imgId}`, `snap:${bdmSnap}`, `snap:${packSnap}`]);
      expect(await stub.prisma.platformImageAsset.findUnique({ where: { id: asset.id } })).toBeNull();
      expect(
        (await stub.prisma.billingLedgerResource.findMany()).every((r: any) => r.releasedAt !== null),
      ).toBe(true);

      const protId = '20000000-0000-4000-8000-000000000020';
      const protSnap = await seedCustomSnapshot(stub, protId, 'Protected');
      jest
        .spyOn(OpenStackClient.prototype, 'getImage')
        .mockResolvedValue(
          makeGlanceImage({
            id: protId,
            visibility: 'private',
            protected: true,
            properties: { block_device_mapping: [{ snapshot_id: '30000000-0000-4000-8000-000000000021' }] },
          }),
        );
      jest
        .spyOn(OpenStackClient.prototype, 'deleteImage')
        .mockRejectedValueOnce(
          new OpenStackRequestError({
            status: 403,
            code: 'Forbidden',
            service: 'image',
            operation: 'deleteImage',
            message: 'Image is protected',
          }),
        );
      const dsSpy = jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockClear();
      await expect(catSvc.deleteCustomSnapshot(protSnap.id, {}, ADMIN)).rejects.toThrow('Image is protected');
      expect(dsSpy).not.toHaveBeenCalled();
      expect(
        (await stub.prisma.cloudImageSnapshot.findUnique({ where: { id: protSnap.id } }))?.isAvailable,
      ).toBe(true);

      const rId = '20000000-0000-4000-8000-000000000030';
      const s1 = '30000000-0000-4000-8000-000000000031';
      const s2 = '30000000-0000-4000-8000-000000000032';
      let rPres = true;
      let failS2 = true;
      const delSnaps: string[] = [];
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () =>
        rPres
          ? makeGlanceImage({
              id: rId,
              visibility: 'private',
              properties: {
                block_device_mapping: JSON.stringify([
                  { snapshot_id: s1, volume_size: 20 },
                  { snapshot_id: s2, volume_size: 100 },
                ]),
              },
            })
          : null,
      );
      jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async () => {
        rPres = false;
      });
      jest.spyOn(OpenStackClient.prototype, 'deleteSnapshot').mockImplementation(async (sid) => {
        if (sid === s2 && failS2) {
          failS2 = false;
          throw new Error('Cinder 503');
        }
        delSnaps.push(sid);
      });
      const rSnap = await seedCustomSnapshot(stub, rId, 'Retry BFV');
      await expect(catSvc.deleteCustomSnapshot(rSnap.id, {}, ADMIN)).rejects.toThrow('Cinder 503');
      expect(await mkCatalog().deleteCustomSnapshot(rSnap.id, {}, ADMIN)).toEqual({
        removed: true,
        snapshotId: rSnap.id,
      });
      expect(delSnaps).toEqual([s1, s2]);

      // Hardware properties DTO + JSON Patch remove + 403/404/502 error mapping
      const dto = plainToInstance(UpdatePlatformImageDto, {
        hwDiskBus: null,
        hwVifModel: '',
        hwMachineType: '  ',
        hwVideoModel: 'vga',
        hwQemuGuestAgent: null,
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto).toMatchObject({
        hwDiskBus: null,
        hwVifModel: null,
        hwMachineType: null,
        hwVideoModel: 'vga',
        hwQemuGuestAgent: null,
      });
      expect(
        (await validate(plainToInstance(UpdatePlatformImageDto, { hwDiskBus: 'nvme-invalid' }))).length,
      ).toBeGreaterThan(0);
      expect(
        resolveOpenStackHardwareProperties({
          hwDiskBus: null,
          hwVifModel: '',
          hwMachineType: 'q35',
          hwVideoModel: undefined,
          hwQemuGuestAgent: null,
        }),
      ).toEqual({ hw_disk_bus: null, hw_vif_model: null, hw_machine_type: 'q35', hw_qemu_guest_agent: null });

      const pId = '20000000-0000-4000-8000-000000000040';
      const updGlance = makeGlanceImage({
        id: pId,
        name: 'WinXP',
        visibility: 'private',
        osType: 'windows',
        properties: {
          hw_disk_bus: 'ide',
          hw_vif_model: 'e1000',
          hw_machine_type: 'pc',
          hw_video_model: 'cirrus',
          hw_qemu_guest_agent: 'no',
        },
      });
      const patchSpy = jest
        .spyOn(OpenStackClient.prototype, 'updateImageProperties')
        .mockResolvedValue(updGlance);
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(updGlance);
      const pSnap = await seedCustomSnapshot(stub, pId, 'WinXP', 'linux');
      const pAsset = await collectPlatformImageAssetQuery(stub.prisma, {
        snapshotId: pSnap.id,
        displayName: 'WinXP',
        ownerUserId: ADMIN.id,
        visibility: 'private',
      });
      const upd = await catSvc.updatePlatformAsset(
        pAsset.id,
        {
          compatibilityPreset: 'legacy_os',
          hwVideoModel: 'cirrus',
          osType: 'windows',
          hwQemuGuestAgent: 'no',
        },
        ADMIN,
      );
      expect((upd as any).glanceProperties).toMatchObject({ hw_disk_bus: 'ide', hw_video_model: 'cirrus' });
      expect(
        (await catSvc.getPlatformAssetOpenStackProperties(pAsset.id, ADMIN)).glanceProperties,
      ).toMatchObject({ hw_disk_bus: 'ide', hw_vif_model: 'e1000' });
      await catSvc.updatePlatformAsset(
        pAsset.id,
        { hwDiskBus: null, hwVifModel: null, hwMachineType: 'q35' },
        ADMIN,
      );
      expect(patchSpy).toHaveBeenLastCalledWith(
        pId,
        { hw_disk_bus: null, hw_vif_model: null, hw_machine_type: 'q35' },
        'RegionOne',
      );

      jest
        .spyOn(OpenStackClient.prototype, 'getImage')
        .mockRejectedValueOnce(
          new OpenStackRequestError({
            status: 403,
            code: 'FORBIDDEN',
            service: 'image',
            operation: 'getImage',
            message: `Forbidden ${CONTEXT_A.accessKeySecret}`,
          }),
        );
      await expect(catSvc.getPlatformAssetOpenStackProperties(pAsset.id, ADMIN)).rejects.toThrow(
        ForbiddenException,
      );
      patchSpy.mockRejectedValueOnce(
        new OpenStackRequestError({
          status: 404,
          code: 'NOT_FOUND',
          service: 'image',
          operation: 'updateImageProperties',
          message: 'Not found',
        }),
      );
      await expect(
        catSvc.updatePlatformAsset(pAsset.id, { compatibilityPreset: 'legacy_os' }, ADMIN),
      ).rejects.toThrow(NotFoundException);
      patchSpy.mockRejectedValueOnce(
        new OpenStackRequestError({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          service: 'image',
          operation: 'updateImageProperties',
          message: `down ${CONTEXT_A.accessKeySecret}`,
        }),
      );
      const err502 = await catSvc.updatePlatformAsset(pAsset.id, { hwDiskBus: 'ide' }, ADMIN).catch((e) => e);
      expect(err502).toBeInstanceOf(BadGatewayException);
      expect(String(err502.message)).not.toContain(CONTEXT_A.accessKeySecret);
    });
  });

  // ── 4. Packed images (ephemeral, Cinder BFV, failure diagnostics, metadata recovery & orphan timeout) ──
  it('packs ephemeral & BFV VMs, maps failure diagnostics, recovers missing imageId via Glance metadata & times out orphans (P1-7)', async () => {
    const mkPackFixture = async () => {
      const stub = createPrismaStub();
      const range = await runInCloudWorkspace(SPACE_A, () =>
        stub.prisma.rangeInstance.create({
          data: {
            cloudProvider: 'openstack',
            name: 'os-range-1',
            instanceMode: 'range',
            ownerUserId: ALICE.id,
            createdBy: ALICE.id,
            status: 'running',
            resourceSummary: {
              mode: 'opentofu',
              executionContext: {
                cloudAccountContextId: CONTEXT_A.id,
                cloudAccountUid: CONTEXT_A.accountUid,
                regionId: CONTEXT_A.regionId,
                zoneId: CONTEXT_A.zoneId,
              },
              hostIds: { web: SERVER_ID },
            },
          },
        }),
      );
      return {
        ...stub,
        service: new PackedImagesService(
          stub.prisma,
          {
            getCredentials: jest.fn().mockResolvedValue(CONTEXT_A),
          } as unknown as CloudAccountContextsService,
          undefined,
          stub.adminTx,
        ),
        range,
      };
    };
    const beginPack = (
      fx: Awaited<ReturnType<typeof mkPackFixture>>,
      meta: {
        displayName: string;
        defaultHostName?: string | null;
        defaultPassword?: string | null;
        description?: string | null;
      },
    ) =>
      fx.service.begin(
        {
          cloudAccountContextId: CONTEXT_A.id,
          cloudAccountUid: CONTEXT_A.accountUid,
          regionId: 'RegionOne',
          ownerUserId: ALICE.id,
          sourceRangeInstanceId: fx.range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
        },
        CONTEXT_A,
        { defaultHostName: null, defaultPassword: null, description: null, ...meta },
        ALICE,
      );
    const packImg = (o: Partial<OpenStackImage> = {}) =>
      makeGlanceImage({
        id: PACKED_IMAGE_ID,
        name: 'packed-web-node',
        status: 'queued',
        visibility: 'private',
        minDisk: 0,
        size: 0,
        virtualSize: null,
        owner: PROJECT_ID,
        ...o,
      });

    // Ephemeral VM pack -> converge -> cleanup without Cinder
    const ep = await mkPackFixture();
    let curImg: OpenStackImage | null = packImg({ status: 'queued' });
    const callOrder: string[] = [];
    jest
      .spyOn(OpenStackClient.prototype, 'getServer')
      .mockResolvedValue({
        id: SERVER_ID,
        name: 'web-node',
        status: 'ACTIVE',
        flavor: { id: 'f1', originalName: 'm1.medium', vcpus: 2, ram: 4096, disk: 30 },
        addresses: {},
        metadata: {},
      });
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    jest
      .spyOn(OpenStackClient.prototype, 'createServerImage')
      .mockResolvedValue({ imageId: PACKED_IMAGE_ID });
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => curImg);
    jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id) => {
      callOrder.push(`img:${id}`);
      curImg = null;
    });
    const delSnapSpy = jest
      .spyOn(OpenStackClient.prototype, 'deleteSnapshot')
      .mockImplementation(async (sid) => {
        callOrder.push(`snap:${sid}`);
      });

    await runInCloudWorkspace(SPACE_A, async () => {
      const art = await beginPack(ep, {
        displayName: 'Ephemeral Packed',
        defaultHostName: 'web-saved',
        defaultPassword: encryptPlatformImageDefaultPassword('SavedPass123!'),
        description: 'ephemeral',
      });
      await ep.service.refresh(art.id);
      expect((await ep.prisma.packedImageArtifact.findUnique({ where: { id: art.id } }))?.status).toBe(
        'creating',
      );
      curImg = packImg({
        name: 'Ephemeral Packed',
        status: 'active',
        virtualSize: 5 * 1024 ** 3,
        size: 2 * 1024 ** 3,
      });
      await ep.service.refresh(art.id);
      const ready = (await ep.prisma.packedImageArtifact.findUnique({ where: { id: art.id } }))!;
      expect(ready).toMatchObject({ status: 'available', backingSnapshotIds: [] });
      expect(
        (await ep.prisma.cloudImageSnapshot.findUnique({ where: { id: ready.sourceSnapshotId! } }))
          ?.minimumSystemDiskSize,
      ).toBe(5);
      expect(await ep.service.cleanup(ready.sourceSnapshotId!, ALICE)).toMatchObject({
        removed: true,
        status: 'deleted',
        snapshotIds: [],
      });
      expect(callOrder).toEqual([`img:${PACKED_IMAGE_ID}`]);
      expect(delSnapSpy).not.toHaveBeenCalled();
    });

    // BFV cases (JSON string, array, volume fallback)
    for (const [bdmValue, expectedMinDisk] of [
      [JSON.stringify([{ snapshot_id: CINDER_SNAP_ID, volume_size: 40, boot_index: 0 }]), 40],
      [[{ snapshot_id: CINDER_SNAP_ID, volume_size: 40, boot_index: 0 }], 40],
      [JSON.stringify([{ snapshot_id: CINDER_SNAP_ID }]), 64],
    ] as const) {
      const bfv = await mkPackFixture();
      let bImg: OpenStackImage | null = packImg({
        status: 'active',
        properties: { block_device_mapping: bdmValue },
      });
      callOrder.length = 0;
      jest
        .spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments')
        .mockResolvedValue([{ id: 'att-1', volumeId: VOLUME_ID, serverId: SERVER_ID, device: '/dev/vda' }]);
      jest
        .spyOn(OpenStackClient.prototype, 'getVolume')
        .mockResolvedValue({ id: VOLUME_ID, status: 'in-use', size: 64, attachments: [], metadata: {} });
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockImplementation(async () => bImg);
      jest.spyOn(OpenStackClient.prototype, 'deleteImage').mockImplementation(async (id) => {
        callOrder.push(`img:${id}`);
        bImg = null;
      });
      await runInCloudWorkspace(SPACE_A, async () => {
        const art = await beginPack(bfv, { displayName: 'BFV Packed' });
        await bfv.service.refresh(art.id);
        const ready = (await bfv.prisma.packedImageArtifact.findUnique({ where: { id: art.id } }))!;
        expect(ready.backingSnapshotIds).toEqual([CINDER_SNAP_ID]);
        expect(
          (await bfv.prisma.cloudImageSnapshot.findUnique({ where: { id: ready.sourceSnapshotId! } }))
            ?.minimumSystemDiskSize,
        ).toBe(expectedMinDisk);
        await bfv.service.cleanup(ready.sourceSnapshotId!, ALICE);
        expect(callOrder).toEqual([`img:${PACKED_IMAGE_ID}`, `snap:${CINDER_SNAP_ID}`]);
        expect((await bfv.prisma.billingLedgerResource.findMany()).every((r) => r.releasedAt !== null)).toBe(
          true,
        );
      });
    }

    // Failure diagnostics (killed/deleted/deactivated/404) + Nova 409 sanitization + Glance recovery + orphan timeout
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    for (const [observed, expectedCode] of [
      [packImg({ status: 'killed' }), 'ImageStatus_killed'],
      [packImg({ status: 'deleted' }), 'ImageStatus_deleted'],
      [packImg({ status: 'deactivated' }), 'ImageStatus_deactivated'],
      [null, 'ImageNotFound'],
    ] as const) {
      const fx = await mkPackFixture();
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(observed);
      await runInCloudWorkspace(SPACE_A, async () => {
        const art = await beginPack(fx, { displayName: 'Fail' });
        await fx.service.refresh(art.id);
        const failed = (await fx.prisma.packedImageArtifact.findUnique({ where: { id: art.id } }))!;
        expect(failed.status).toBe('failed');
        expect(readPackedImageDiagnostic(failed.errorMessage)).toMatchObject({
          cloudErrorCode: expectedCode,
        });
      });
    }

    const rec = await mkPackFixture();
    jest
      .spyOn(OpenStackClient.prototype, 'createServerImage')
      .mockRejectedValueOnce(
        new OpenStackRequestError({
          status: 409,
          code: 'conflictingRequest',
          service: 'compute',
          operation: 'createServerImage',
          requestId: 'req-1',
          message: `Conflict ${CONTEXT_A.accessKeySecret}`,
        }),
      );
    await runInCloudWorkspace(SPACE_A, async () => {
      await expect(beginPack(rec, { displayName: 'Rej' })).rejects.toMatchObject({
        phase: 'create_image',
        cloudErrorCode: 'conflictingRequest',
      });
      expect((await rec.prisma.packedImageArtifact.findMany())[0]!.errorMessage).not.toContain(
        CONTEXT_A.accessKeySecret,
      );

      const a1 = await rec.prisma.packedImageArtifact.create({
        data: {
          cloudProvider: 'openstack',
          cloudAccountContextId: CONTEXT_A.id,
          cloudAccountUid: CONTEXT_A.accountUid,
          regionId: 'RegionOne',
          ownerUserId: ALICE.id,
          sourceRangeInstanceId: rec.range.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
          sourceDiskIds: [],
          status: 'creating',
        },
      });
      const recImg = packImg({ status: 'active', minDisk: 20, properties: { PackedImageArtifactId: a1.id } });
      const listSpy = jest.spyOn(OpenStackClient.prototype, 'listImages').mockResolvedValueOnce([recImg]);
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValueOnce(recImg);
      await rec.service.refresh(a1.id);
      expect(await rec.prisma.packedImageArtifact.findUnique({ where: { id: a1.id } })).toMatchObject({
        imageId: PACKED_IMAGE_ID,
        status: 'available',
      });

      const restoreT = saveEnv('OPENSTACK_PACK_ORPHAN_TIMEOUT_MS');
      process.env.OPENSTACK_PACK_ORPHAN_TIMEOUT_MS = '1';
      try {
        const orphan = await rec.prisma.packedImageArtifact.create({
          data: {
            cloudProvider: 'openstack',
            cloudAccountContextId: CONTEXT_A.id,
            cloudAccountUid: CONTEXT_A.accountUid,
            regionId: 'RegionOne',
            ownerUserId: ALICE.id,
            sourceRangeInstanceId: rec.range.id,
            sourceHostKey: 'web',
            sourceInstanceId: SERVER_ID,
            sourceDiskIds: [],
            status: 'creating',
          },
        });
        await new Promise((r) => setTimeout(r, 10));
        listSpy.mockResolvedValueOnce([]);
        await rec.service.refresh(orphan.id);
        expect((await rec.prisma.packedImageArtifact.findUnique({ where: { id: orphan.id } }))?.status).toBe(
          'failed',
        );
      } finally {
        restoreT();
      }
    });
  });
});

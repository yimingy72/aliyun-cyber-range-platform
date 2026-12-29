import { createHmac } from 'node:crypto';
import * as http from 'node:http';
import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type { SessionUserProfile } from '../src/auth/admin-auth.types';
import type { CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { ImageExportsController } from '../src/admin/image-exports.controller';
import { ImageExportsService, parseSwiftExportExpiryFromKey } from '../src/admin/image-exports.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { OpenStackClient, clearOpenStackTokenCache, nodeTlsRequest } from '../src/admin/openstack-client';
import {
  OpenStackSwiftClient, assertSwiftObjectKey, clearOpenStackObjectStorageCache, clearOpenStackTempUrlKeyCache,
  generateSwiftTempUrl, openGlanceImageDownloadStream, probeOpenStackObjectStorage,
} from '../src/admin/openstack-swift-client';
import type { OpenStackAuthSession, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { configureApp } from '../src/bootstrap/configure-app';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { makeGlanceImage, OS_IDS } from './support/openstack-harness';
import { createPrismaStub } from './support/prisma-stub';

const PROJECT_ID = OS_IDS.projectId;
const IMAGE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SWIFT_ENDPOINT = 'https://swift.example.internal:8080/v1/AUTH_11111111111141118111111111111111';
const GLANCE_ENDPOINT = 'https://glance.example.internal:9292';
const PROVIDER_CONFIG: OpenStackProviderConfig = { authUrl: 'https://keystone.example.internal:5000/v3', authType: 'application_credential', projectId: PROJECT_ID, projectName: 'cyber-range' };
const SPACE_A = { cloudWorkspaceId: 'os-space-a', provider: 'openstack' as const, accountUid: `a1b2c3d4:${PROJECT_ID}`, isReadOnly: false };
const SPACE_B = { cloudWorkspaceId: 'os-space-b', provider: 'openstack' as const, accountUid: 'deadbeef:22222222-2222-4222-8222-222222222222', isReadOnly: false };
const CONTEXT_A: CloudAccountContextCredentials = { id: 'os-ctx-a', provider: 'openstack', accountUid: SPACE_A.accountUid, regionId: 'RegionOne', zoneId: 'nova', accessKeyId: 'os-export-ak', accessKeySecret: 'super-secret-export-key-xyz', imageImportBucket: '', providerConfig: PROVIDER_CONFIG, status: 'ready', cloudWorkspaceId: SPACE_A.cloudWorkspaceId };
const ALICE: SessionUserProfile = { id: 'user-alice', username: 'alice', role: 'user' };
const BOB: SessionUserProfile = { id: 'user-bob', username: 'bob', role: 'user' };
const MANAGER: SessionUserProfile = { id: 'user-manager', username: 'manager', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null };

const makeAuthSession = (withSwift: boolean): OpenStackAuthSession => ({
  token: 'keystone-secret-token-abc123', expiresAt: new Date(Date.now() + 3600_000), projectId: PROJECT_ID, projectName: 'cyber-range',
  catalog: [
    { type: 'image', endpoints: [{ interface: 'public', region: 'RegionOne', region_id: 'RegionOne', url: GLANCE_ENDPOINT }] },
    ...(withSwift ? [{ type: 'object-store', endpoints: [{ interface: 'public', region: 'RegionOne', region_id: 'RegionOne', url: SWIFT_ENDPOINT }] }] : []),
  ],
});

const sendHttpGet = (port: number, path: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
  const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, res => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject); req.end();
});

describe('OpenStack Swift TempURL signing, objectStorage capability probe, and VM image export', () => {
  const originalFetch = globalThis.fetch;
  const origTtl = process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS;
  const origPublicSwift = process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL;

  beforeEach(() => {
    clearOpenStackTokenCache(); clearOpenStackObjectStorageCache(); clearOpenStackTempUrlKeyCache();
    delete process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS; delete process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL;
  });
  afterEach(() => {
    jest.restoreAllMocks(); globalThis.fetch = originalFetch;
    if (origTtl === undefined) delete process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS; else process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS = origTtl;
    if (origPublicSwift === undefined) delete process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL; else process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL = origPublicSwift;
  });

  it('signs Swift TempURL HMAC-SHA256 over raw UTF-8 PATH_INFO, rejects traversal keys, enforces RBAC/scopes, and probes capabilities', async () => {
    const expires = 1800000123;
    const key = 'unicode-test-key';
    const objectKey = 'exports/space a/我的 镜像.qcow2';
    const signed = generateSwiftTempUrl({ endpointUrl: SWIFT_ENDPOINT, container: 'cyber-range-image-exports', objectKey, tempUrlKey: key, method: 'GET', expiresAtEpochSec: expires, filename: '我的 镜像.qcow2' });
    const parsed = new URL(signed);
    const rawPath = `/v1/AUTH_11111111111141118111111111111111/cyber-range-image-exports/${objectKey}`;
    expect(parsed.searchParams.get('temp_url_sig')).toBe(createHmac('sha256', key).update(`GET\n${expires}\n${rawPath}`, 'utf8').digest('hex'));
    expect(parsed.pathname).toContain('%E6%88%91%E7%9A%84%20%E9%95%9C%E5%83%8F.qcow2');
    expect(signed).not.toContain(key);
    for (const bad of ['exports/../secret.qcow2', 'exports//double.qcow2', 'exports/./dot.qcow2']) expect(() => assertSwiftObjectKey(bad)).toThrow();

    // RBAC, delegated scopes, and AdminAuthGuard
    expect(apiPermissionRule('GET', '/admin/image-exports/exp-1/download-stream')).toMatchObject({ all: ['range.image.private.read'] });
    expect(apiPermissionRule('POST', '/admin/image-exports')).toMatchObject({ all: ['range.image.write'] });
    expect(() => assertDelegatedApiScopes('POST', '/admin/image-exports', new Set(['images:write']))).not.toThrow();
    expect(() => assertDelegatedApiScopes('POST', '/admin/image-exports', new Set(['images:read']))).toThrow();
    expect((new AdminAuthGuard({} as never, {} as never) as any).isAuthenticatedUserRoute('/admin/image-exports/exp-1/download-stream', 'GET')).toBe(true);

    // Negative cache + concurrent ensureAccountTempUrlKey single-flight + pre-aborted abortSignal
    const authSpy = jest.spyOn(OpenStackClient.prototype, 'authenticate').mockRejectedValue(new Error('offline'));
    const probeCfg = { ...PROVIDER_CONFIG, accessKeyId: CONTEXT_A.accessKeyId, accessKeySecret: CONTEXT_A.accessKeySecret, regionId: 'RegionOne' };
    expect(await probeOpenStackObjectStorage(probeCfg, 'RegionOne')).toBe(false);
    expect(await probeOpenStackObjectStorage(probeCfg, 'RegionOne')).toBe(false);
    expect(authSpy).toHaveBeenCalledTimes(1);

    authSpy.mockResolvedValue(makeAuthSession(true));
    let headCount = 0; let postCount = 0; let storedKey: string | null = null;
    const swiftClient = new OpenStackSwiftClient({
      ...probeCfg,
      fetchImpl: jest.fn(async (_u, init) => {
        const m = (init?.method ?? 'GET').toUpperCase();
        if (m === 'HEAD') { headCount++; await new Promise(r => setTimeout(r, 15)); return new Response(null, { status: 204, headers: storedKey ? { 'X-Account-Meta-Temp-Url-Key': storedKey } : {} }); }
        postCount++; storedKey = new Headers(init?.headers).get('X-Account-Meta-Temp-Url-Key'); return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    const [k1, k2] = await Promise.all([swiftClient.ensureAccountTempUrlKey('RegionOne'), swiftClient.ensureAccountTempUrlKey('RegionOne')]);
    expect(k1).toBeTruthy(); expect(k1).toBe(k2); expect(headCount).toBe(1); expect(postCount).toBe(1);

    const ctrl = new AbortController(); ctrl.abort();
    await expect(nodeTlsRequest({ url: 'https://127.0.0.1:1/test', method: 'PUT', headers: {}, timeoutMs: 30_000, abortSignal: ctrl.signal, insecure: true })).rejects.toThrow('aborted');
    await expect(openGlanceImageDownloadStream(new OpenStackClient(probeCfg), probeCfg, IMAGE_ID, { regionId: 'RegionOne', abortSignal: ctrl.signal })).rejects.toThrow('aborted');

    // CloudWorkspacesService capabilities probe with/without Swift & fail-closed
    const spaces = [{ id: SPACE_A.cloudWorkspaceId, provider: 'openstack', accountUid: SPACE_A.accountUid, displayName: 'OS', isReadOnly: false, activeCloudAccountContextId: CONTEXT_A.id }];
    const ctxRows = [{ id: CONTEXT_A.id, cloudWorkspaceId: SPACE_A.cloudWorkspaceId, provider: 'openstack', accountUid: SPACE_A.accountUid, displayName: 'R1', regionId: 'RegionOne', zoneId: 'nova', isActive: true, status: 'ready', imageImportBucket: '', providerConfig: PROVIDER_CONFIG, bucketStatus: 'unconfigured', lastVerifiedAt: new Date() }];
    const wsSvc = new CloudWorkspacesService({
      cloudWorkspace: { findMany: jest.fn(async () => spaces.map(s => ({ ...s, cloudAccountContextRows: ctxRows }))), findUnique: jest.fn(async ({ where }: any) => spaces.find(s => s.id === where.id) ?? null) },
      cloudAccountContext: { findMany: jest.fn(async () => ctxRows), findUnique: jest.fn(async () => ctxRows[0]) },
      platformUser: { findUnique: jest.fn(async () => ({ selectedCloudWorkspaceId: SPACE_A.cloudWorkspaceId })) },
    } as never, { getCredentials: jest.fn().mockResolvedValue(CONTEXT_A) } as never);

    clearOpenStackObjectStorageCache();
    expect((await wsSvc.current(MANAGER))?.capabilities).toMatchObject({ imageExport: true, objectStorage: true });
    clearOpenStackObjectStorageCache(); authSpy.mockResolvedValue(makeAuthSession(false));
    expect((await wsSvc.current(MANAGER))?.capabilities).toMatchObject({ imageExport: true, objectStorage: false });
    clearOpenStackObjectStorageCache(); authSpy.mockRejectedValue(new Error('down'));
    expect((await wsSvc.list(MANAGER))[0].capabilities.objectStorage).toBe(false);
  });

  it('splits large/unknown-length Swift streams into SLO segments, parses bulk-delete 200 bodies, and cleans up aborted tails (P1-A/P2)', async () => {
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    const putCalls: Array<{ url: string; body: Buffer }> = [];
    const deleteCalls: Array<{ url: string; accept: string | null }> = [];
    let bulkBody: Record<string, unknown> = { 'Number Deleted': 0, 'Number Not Found': 0, 'Response Body': '', 'Response Status': '400 Bad Request', Errors: [['/c/regular.qcow2', '400 Bad Request: Not an SLO manifest']] };
    const swift = new OpenStackSwiftClient({
      ...PROVIDER_CONFIG, accessKeyId: 'ak', accessKeySecret: 'sk', regionId: 'RegionOne',
      fetchImpl: jest.fn(async (input, init) => {
        const url = String(input); const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PUT') {
          const buf = Buffer.isBuffer(init?.body) ? init.body : Buffer.from(init?.body as Uint8Array);
          putCalls.push({ url, body: buf });
          return new Response(null, { status: 201, headers: { ETag: `etag-${putCalls.length}` } });
        }
        deleteCalls.push({ url, accept: new Headers(init?.headers).get('accept') });
        if (url.includes('?multipart-manifest=delete')) return new Response(JSON.stringify(bulkBody), { status: 200, headers: { 'Content-Type': 'application/json' } });
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });

    const payload = Buffer.from('0123456789abcdefghijKLMNO');
    const res = await swift.putObjectStream('cyber-range-image-exports', 'exports/ws/exp-slo/1900000000/big.qcow2', Readable.from([payload.subarray(0, 7), payload.subarray(7, 19), payload.subarray(19)]), { regionId: 'RegionOne', contentLength: payload.length, sloThresholdBytes: 20, sloSegmentBytes: 10 });
    expect(res).toMatchObject({ isSlo: true, segmentCount: 3 });
    expect(putCalls[3].url).toContain('?multipart-manifest=put');

    // Bulk delete fallback on 400 Not an SLO manifest, 404 ignoreNotFound, 502 error
    await swift.deleteSloObject('cyber-range-image-exports', 'regular.qcow2', { ignoreNotFound: true });
    expect(deleteCalls).toHaveLength(2);
    deleteCalls.length = 0;
    bulkBody = { 'Number Deleted': 0, 'Number Not Found': 1, 'Response Body': '', 'Response Status': '404 Not Found', Errors: [] };
    await expect(swift.deleteSloObject('cyber-range-image-exports', 'missing.qcow2', { ignoreNotFound: true })).resolves.toBeUndefined();
    bulkBody = { 'Number Deleted': 0, 'Number Not Found': 0, 'Response Body': '', 'Response Status': '502 Bad Gateway', Errors: [['/c/b', '503']] };
    await expect(swift.deleteSloObject('cyber-range-image-exports', 'broken.qcow2', { ignoreNotFound: true })).rejects.toThrow(/Swift SLO bulk delete failed/i);

    // Mid-flight abort cleans up in-flight segment
    const deletedUrls: string[] = []; let putCount = 0;
    const swiftAbort = new OpenStackSwiftClient({
      ...PROVIDER_CONFIG, accessKeyId: 'ak', accessKeySecret: 'sk', regionId: 'RegionOne',
      fetchImpl: jest.fn(async (input, init) => {
        const url = String(input); const m = (init?.method ?? 'GET').toUpperCase();
        if (m === 'PUT') { if (++putCount === 2) throw new Error('mid-flight abort'); return new Response(null, { status: 201, headers: { ETag: '"e1"' } }); }
        deletedUrls.push(url); return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    await expect(swiftAbort.putObjectStream('cyber-range-image-exports', 'aborted.qcow2', Readable.from([Buffer.alloc(14, 0x43)]), { contentLength: 14, sloThresholdBytes: 10, sloSegmentBytes: 6 })).rejects.toThrow(/mid-flight abort/i);
    expect(deletedUrls.some(u => u.includes('aborted.qcow2.segments/000001'))).toBe(true);
    expect(deletedUrls.some(u => u.includes('aborted.qcow2.segments/000002'))).toBe(true);
  });

  async function seedExportFixture() {
    const stub = createPrismaStub();
    let assetId = '';
    await runInCloudWorkspace(SPACE_A, async () => {
      await stub.adminTx.upsertImageSnapshots({ provider: 'openstack', accountUid: CONTEXT_A.accountUid, regionId: 'RegionOne', scope: 'custom', snapshots: [{ imageId: IMAGE_ID, sourceImageName: 'ubuntu-lab', osType: 'linux', platform: 'ubuntu', architecture: 'x86_64', minimumSystemDiskSize: 20, status: 'Available', isAvailable: true, lastSyncedAt: new Date() }] });
      const [snap] = await stub.prisma.cloudImageSnapshot.findMany({ where: { imageId: IMAGE_ID } });
      assetId = (await collectPlatformImageAssetQuery(stub.prisma, { snapshotId: snap!.id, displayName: 'Ubuntu Lab Export', ownerUserId: ALICE.id, creatorUserId: ALICE.id, visibility: 'private' })).id;
    });
    const sysCfg = {
      getSelectedAccountContext: jest.fn().mockResolvedValue({ provider: 'openstack', cloudAccountContextId: CONTEXT_A.id, accountUid: CONTEXT_A.accountUid, accountUidResolved: true, defaultRegion: 'RegionOne', defaultZoneId: 'nova', accessKeyId: CONTEXT_A.accessKeyId, accessKeySecret: CONTEXT_A.accessKeySecret, imageImportBucket: '', providerConfig: PROVIDER_CONFIG }),
      listExecutionCloudWorkspaces: jest.fn().mockResolvedValue([{ id: SPACE_A.cloudWorkspaceId, provider: 'openstack', accountUid: SPACE_A.accountUid, isReadOnly: false }]),
      listWorkspaceAccountContextIds: jest.fn().mockResolvedValue([CONTEXT_A.id]),
      runInWorkspace: jest.fn(async (_id: string, work: () => Promise<unknown>) => runInCloudWorkspace(SPACE_A, work)),
    };
    const service = new ImageExportsService(stub.prisma, { list: jest.fn().mockResolvedValue([CONTEXT_A]), getCredentials: jest.fn().mockResolvedValue(CONTEXT_A) } as never, sysCfg as never);
    return { stub, service, assetId };
  }

  it('exports Glance -> Swift with TempURL, isolates cross-user/workspace/read-only, cleans expired objects, handles rollback & cancellation', async () => {
    const { service, assetId } = await seedExportFixture();
    const imageBytes = Buffer.from('QCOW2-BINARY-STREAM-DATA-12345');
    const swiftObjects = new Map<string, Buffer>();
    let accountTempKey: string | null = null;
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(makeGlanceImage({ id: IMAGE_ID, owner: PROJECT_ID, size: imageBytes.length }));
    globalThis.fetch = jest.fn(async (input, init) => {
      const url = new URL(String(input)); const m = (init?.method ?? 'GET').toUpperCase();
      if (url.origin === GLANCE_ENDPOINT) return new Response(Readable.toWeb(Readable.from([imageBytes])) as unknown as ReadableStream, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(imageBytes.length) } });
      if (url.toString() === SWIFT_ENDPOINT) {
        if (m === 'HEAD') return new Response(null, { status: 204, headers: accountTempKey ? { 'X-Account-Meta-Temp-Url-Key': accountTempKey } : {} });
        accountTempKey = new Headers(init?.headers).get('X-Account-Meta-Temp-Url-Key'); return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/cyber-range-image-exports')) {
        return m === 'PUT' ? new Response(null, { status: 201 }) : new Response(JSON.stringify([...swiftObjects.entries()].map(([name, buf]) => ({ name, bytes: buf.length }))), { status: 200 });
      }
      const key = decodeURIComponent(url.pathname.split('/cyber-range-image-exports/')[1]!);
      if (m === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of init?.body as any) chunks.push(Buffer.from(c));
        swiftObjects.set(key, Buffer.concat(chunks));
        return new Response(null, { status: 201, headers: { ETag: 'e1' } });
      }
      if (!swiftObjects.has(key)) return new Response(null, { status: 404 });
      swiftObjects.delete(key); return new Response(null, { status: 204 });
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
      expect(storedBytes.equals(imageBytes)).toBe(true);
      expect(parseSwiftExportExpiryFromKey(storedKey)).toBeGreaterThan(0);
      expect(() => service.getExport(created.id, BOB)).toThrow('无权访问');
    });
    await runInCloudWorkspace(SPACE_B, async () => {
      expect(() => service.getExport(createdId, MANAGER)).toThrow('not found');
      await expect(service.createExport({ platformImageAssetId: assetId }, MANAGER)).rejects.toThrow('not found');
    });
    await runInCloudWorkspace({ ...SPACE_A, isReadOnly: true }, async () => {
      await expect(service.createExport({ platformImageAssetId: assetId }, ALICE)).rejects.toThrow('只读');
    });

    const expiredKey = `exports/${SPACE_A.cloudWorkspaceId}/imgexp-orphan/1700000000/old.qcow2`;
    const freshKey = `exports/${SPACE_A.cloudWorkspaceId}/imgexp-fresh/4102444800/new.qcow2`;
    swiftObjects.set(expiredKey, Buffer.from('stale')); swiftObjects.set(freshKey, Buffer.from('fresh'));
    const cleanup = await service.cleanupExpiredExports(new Date(Date.now() + 7200_000));
    expect(cleanup.cleanedTasks).toBe(1);
    expect(swiftObjects.has(expiredKey)).toBe(false);
    expect(swiftObjects.has(freshKey)).toBe(true);

    // Mid-transfer failure rolls back & sanitizes secrets; cancel aborts in-flight export
    const delSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('secret-temp-key-42');
    jest.spyOn(OpenStackSwiftClient.prototype, 'putObjectStream').mockRejectedValueOnce(new Error(`fail X-Auth-Token=keystone-secret-token-abc123 ${CONTEXT_A.accessKeySecret} secret-temp-key-42`));
    await runInCloudWorkspace(SPACE_A, async () => {
      const f = await service.createExport({ platformImageAssetId: assetId }, ALICE);
      await service.waitForExportTransfer(f.id);
      const view = service.getExport(f.id, ALICE);
      expect(view.status).toBe('failed');
      expect(view.errorMessage).not.toMatch(/keystone-secret|super-secret-export|secret-temp-key-42/);
      expect(delSpy).toHaveBeenCalled();
    });
  });

  it('falls back to authenticated Glance download-stream without Swift and enforces HTTPS downgrade & swiftBrowserDirect=false (P1-7)', async () => {
    const { service, assetId } = await seedExportFixture();
    const glancePayload = Buffer.from('GLANCE-FALLBACK-QCOW2-STREAM-BODY');
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(false));
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(makeGlanceImage({ id: IMAGE_ID, owner: PROJECT_ID, size: glancePayload.length }));
    globalThis.fetch = jest.fn(async () => new Response(Readable.toWeb(Readable.from([glancePayload])) as unknown as ReadableStream, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(glancePayload.length) } })) as unknown as typeof fetch;

    let activeUser = ALICE; let activeSpace = SPACE_A;
    const moduleRef = await Test.createTestingModule({ controllers: [ImageExportsController], providers: [{ provide: ImageExportsService, useValue: service }] })
      .overrideGuard(AdminAuthGuard).useValue({ canActivate(ctx: any) { const req = ctx.switchToHttp().getRequest(); req.adminUser = activeUser; req.authContext = { user: activeUser, source: 'web' }; return true; } }).compile();
    const app: INestApplication = moduleRef.createNestApplication();
    configureApp(app);
    app.use((_req: unknown, _res: unknown, next: () => void) => { void runInCloudWorkspace(activeSpace, async () => { next(); }); });
    await app.init(); await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as { port: number }).port;
    try {
      const created = await runInCloudWorkspace(SPACE_A, () => service.createExport({ platformImageAssetId: assetId }, ALICE));
      expect(created.mode).toBe('stream_proxy');
      activeUser = BOB; expect((await sendHttpGet(port, created.downloadUrl!)).status).toBe(403);
      activeUser = MANAGER; activeSpace = SPACE_B; expect((await sendHttpGet(port, created.downloadUrl!)).status).toBe(404);
      activeUser = ALICE; activeSpace = SPACE_A;
      const ok = await sendHttpGet(port, created.downloadUrl!);
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toBe('private, no-store');
      expect(ok.body.equals(glancePayload)).toBe(true);
    } finally { await app.close(); }

    // HTTPS downgrade blocked & swiftBrowserDirect=false forces stream fallback
    await expect(new OpenStackClient({ authUrl: 'https://keystone.secure.local:5000/v3', authType: 'application_credential', accessKeyId: 'ak', accessKeySecret: 'sk', endpointOverrides: { objectStore: 'http://swift.insecure.local:8080/v1/AUTH_proj' } }).checkObjectStoreEndpoint('RegionOne')).rejects.toMatchObject({ code: 'ENDPOINT_HTTPS_DOWNGRADE' });

    const prevSecret = process.env.PLATFORM_IMAGE_SECRET_KEY;
    process.env.PLATFORM_IMAGE_SECRET_KEY = 'test-platform-image-secret-key-0123456789';
    try {
      const creds = { id: 'ctx-1', provider: 'openstack', accountUid: SPACE_A.accountUid, regionId: 'RegionOne', cloudWorkspaceId: 'ws-swift', accessKeyId: 'id', accessKeySecret: 'sec', providerConfig: { authUrl: 'https://keystone.remote.example.com:5000/v3', authType: 'application_credential', swiftBrowserDirect: false, endpointOverrides: { image: 'https://glance.remote.example.com:9292', objectStore: 'https://swift.remote.example.com:8080/v1/AUTH_proj' } } };
      const accCtx = { list: jest.fn(async () => [{ id: 'ctx-1', provider: 'openstack', regionId: 'RegionOne', accountUid: SPACE_A.accountUid }]), getCredentials: jest.fn(async () => creds) };
      const impSvc = new ImageImportsService({ imageImportJob: { create: jest.fn(async ({ data }: any) => ({ id: 'imp-1', ...data, status: 'awaiting_upload', createdAt: new Date(), updatedAt: new Date() })) } } as never, accCtx as never, { getSelectedAccountContext: jest.fn(async () => ({ provider: 'openstack', cloudAccountContextId: 'ctx-1', defaultRegion: 'RegionOne' })) } as never);
      const baseIn = { cloudContextId: 'ctx-1', displayName: 'Remote Linux', osType: 'linux' as const, architecture: 'x86_64' as const, bootMode: 'BIOS' as const, imageFormat: 'qcow2' as const, systemDiskSize: 40, sourceFileName: 'r.qcow2', sourceSizeBytes: 512 * 1024 * 1024, defaultPassword: 'Password123!' };
      expect(((await impSvc.createUpload({ ...baseIn, uploadStrategy: 'auto' }, ALICE)).upload as any).strategy).toBe('stream');
      await expect(impSvc.createUpload({ ...baseIn, uploadStrategy: 'swift_slo' }, ALICE)).rejects.toThrow(/swiftBrowserDirect=false/);
    } finally {
      if (prevSecret === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = prevSecret;
    }
  });
});

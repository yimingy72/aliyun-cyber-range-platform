import { createHmac } from 'node:crypto';
import * as http from 'node:http';
import { Readable } from 'node:stream';

import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type { SessionUserProfile } from '../src/admin/admin-user-auth';
import type { CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { ImageExportsController } from '../src/admin/image-exports.controller';
import { ImageExportsService, parseSwiftExportExpiryFromKey } from '../src/admin/image-exports.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { OpenStackClient, clearOpenStackTokenCache } from '../src/admin/openstack-client';
import {
  OpenStackSwiftClient,
  assertSwiftObjectKey,
  clearOpenStackObjectStorageCache,
  clearOpenStackTempUrlKeyCache,
  generateSwiftTempUrl,
  openGlanceImageDownloadStream,
  probeOpenStackObjectStorage,
} from '../src/admin/openstack-swift-client';
import { nodeTlsRequest } from '../src/admin/openstack-client';
import type { OpenStackAuthSession, OpenStackImage, OpenStackProviderConfig } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { configureApp } from '../src/bootstrap/configure-app';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const IMAGE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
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
  accountUid: `deadbeef:22222222-2222-4222-8222-222222222222`,
  isReadOnly: false,
};
const CONTEXT_A: CloudAccountContextCredentials = {
  id: 'os-ctx-a',
  provider: 'openstack',
  accountUid: SPACE_A.accountUid,
  regionId: 'RegionOne',
  zoneId: 'nova',
  accessKeyId: 'os-export-ak',
  accessKeySecret: 'super-secret-export-key-xyz',
  imageImportBucket: '',
  providerConfig: PROVIDER_CONFIG,
  status: 'ready',
  cloudWorkspaceId: SPACE_A.cloudWorkspaceId,
};

const ALICE: SessionUserProfile = { id: 'user-alice', username: 'alice', role: 'user' };
const BOB: SessionUserProfile = { id: 'user-bob', username: 'bob', role: 'user' };
const MANAGER: SessionUserProfile = {
  id: 'user-manager',
  username: 'manager',
  role: 'admin',
  isPlatformManager: true,
  cloudWorkspaceId: null,
};

function makeAuthSession(withSwift: boolean): OpenStackAuthSession {
  return {
    token: 'keystone-secret-token-abc123',
    expiresAt: new Date(Date.now() + 3600_000),
    projectId: PROJECT_ID,
    projectName: 'cyber-range',
    catalog: [
      {
        type: 'image',
        endpoints: [{ interface: 'public', region: 'RegionOne', region_id: 'RegionOne', url: GLANCE_ENDPOINT }],
      },
      ...(withSwift
        ? [
            {
              type: 'object-store',
              endpoints: [{ interface: 'public', region: 'RegionOne', region_id: 'RegionOne', url: SWIFT_ENDPOINT }],
            },
          ]
        : []),
    ],
  };
}

function makeGlanceImage(overrides: Partial<OpenStackImage> = {}): OpenStackImage {
  return {
    id: IMAGE_ID,
    name: 'ubuntu-lab',
    status: 'active',
    visibility: 'private',
    diskFormat: 'qcow2',
    containerFormat: 'bare',
    minDisk: 20,
    minRam: 512,
    size: 18,
    virtualSize: null,
    checksum: null,
    osType: 'linux',
    osDistro: 'ubuntu',
    architecture: 'x86_64',
    hwFirmwareType: null,
    owner: PROJECT_ID,
    protected: false,
    tags: [],
    properties: {},
    ...overrides,
  };
}

function sendHttpGet(port: number, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('OpenStack Swift TempURL signing, objectStorage capability probe, and VM image export', () => {
  const originalFetch = globalThis.fetch;
  const originalTtl = process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS;
  const originalPublicSwift = process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL;

  beforeEach(() => {
    clearOpenStackTokenCache();
    clearOpenStackObjectStorageCache();
    clearOpenStackTempUrlKeyCache();
    delete process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS;
    delete process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.fetch = originalFetch;
    if (originalTtl === undefined) delete process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS;
    else process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS = originalTtl;
    if (originalPublicSwift === undefined) delete process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL;
    else process.env.OPENSTACK_SWIFT_PUBLIC_BASE_URL = originalPublicSwift;
  });

  it('generates valid HMAC-SHA256 Swift TempURL signatures matching OpenStack Swift v1 spec', () => {
    const expires = 1800000000;
    const tempUrlKey = 'my-super-secret-swift-temp-url-key';
    const container = 'cyber-range-image-exports';
    const objectKey = 'exports/os-space-a/imgexp-1/1800000000/ubuntu-lab.qcow2';

    const signed = generateSwiftTempUrl({
      endpointUrl: SWIFT_ENDPOINT,
      container,
      objectKey,
      tempUrlKey,
      method: 'GET',
      expiresAtEpochSec: expires,
      filename: 'ubuntu-lab.qcow2',
    });

    const parsed = new URL(signed);
    const expectedPath = `/v1/AUTH_11111111111141118111111111111111/${container}/${objectKey}`;
    const expectedSig = createHmac('sha256', tempUrlKey)
      .update(`GET\n${expires}\n${expectedPath}`)
      .digest('hex');

    expect(parsed.origin).toBe('https://swift.example.internal:8080');
    expect(parsed.pathname).toBe(expectedPath);
    expect(parsed.searchParams.get('temp_url_sig')).toBe(expectedSig);
    expect(parsed.searchParams.get('temp_url_expires')).toBe(String(expires));
    expect(parsed.searchParams.get('filename')).toBe('ubuntu-lab.qcow2');
    expect(parsed.searchParams.get('temp_url_filename')).toBeNull();
    expect(signed).not.toContain(tempUrlKey);
  });

  it('signs Swift TempURL HMAC over un-encoded UTF-8 PATH_INFO while percent-encoding URL and rejecting traversal keys (P1-3)', () => {
    const expires = 1800000123;
    const tempUrlKey = 'unicode-test-key';
    const container = 'cyber-range-image-exports';
    const objectKey = 'exports/space a/我的 镜像.qcow2';

    const signed = generateSwiftTempUrl({
      endpointUrl: SWIFT_ENDPOINT,
      container,
      objectKey,
      tempUrlKey,
      method: 'GET',
      expiresAtEpochSec: expires,
      filename: '我的 镜像.qcow2',
    });

    const parsed = new URL(signed);
    const rawPathInfo = `/v1/AUTH_11111111111141118111111111111111/${container}/${objectKey}`;
    const expectedSig = createHmac('sha256', tempUrlKey)
      .update(`GET\n${expires}\n${rawPathInfo}`, 'utf8')
      .digest('hex');

    expect(parsed.searchParams.get('temp_url_sig')).toBe(expectedSig);
    expect(parsed.pathname).toContain('%E6%88%91%E7%9A%84%20%E9%95%9C%E5%83%8F.qcow2');
    expect(parsed.searchParams.get('filename')).toBeTruthy();

    expect(() => assertSwiftObjectKey('exports/../secret.qcow2')).toThrow();
    expect(() => assertSwiftObjectKey('exports//double-slash.qcow2')).toThrow();
    expect(() => assertSwiftObjectKey('exports/./dot.qcow2')).toThrow();
  });

  it('negative-caches failed objectStorage probes with short timeout and deduplicates concurrent ensureAccountTempUrlKey calls (P1-1 & P1-2)', async () => {
    const authSpy = jest.spyOn(OpenStackClient.prototype, 'authenticate').mockRejectedValue(new Error('Keystone offline'));
    const probeConfig = {
      ...PROVIDER_CONFIG,
      accessKeyId: CONTEXT_A.accessKeyId,
      accessKeySecret: CONTEXT_A.accessKeySecret,
      regionId: 'RegionOne',
    };
    expect(await probeOpenStackObjectStorage(probeConfig, 'RegionOne')).toBe(false);
    expect(await probeOpenStackObjectStorage(probeConfig, 'RegionOne')).toBe(false);
    expect(authSpy).toHaveBeenCalledTimes(1);

    authSpy.mockResolvedValue(makeAuthSession(true));
    let headCount = 0;
    let postCount = 0;
    let storedKey: string | null = null;
    const swiftFetch = jest.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        headCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(null, { status: 204, headers: storedKey ? { 'X-Account-Meta-Temp-Url-Key': storedKey } : {} });
      }
      if (method === 'POST') {
        postCount += 1;
        storedKey = new Headers(init?.headers).get('X-Account-Meta-Temp-Url-Key');
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${method}`);
    });
    const swiftClient = new OpenStackSwiftClient({ ...probeConfig, fetchImpl: swiftFetch as unknown as typeof fetch });
    const [key1, key2] = await Promise.all([
      swiftClient.ensureAccountTempUrlKey('RegionOne'),
      swiftClient.ensureAccountTempUrlKey('RegionOne'),
    ]);
    expect(key1).toBeTruthy();
    expect(key1).toBe(key2);
    expect(headCount).toBe(1);
    expect(postCount).toBe(1);
  });

  it('automatically splits large putObjectStream payloads into Swift SLO segments + manifest and deletes via multipart-manifest=delete (#17)', async () => {
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    const putCalls: Array<{ url: string; body: Buffer }> = [];
    const deleteCalls: string[] = [];

    const swiftFetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        const buf = Buffer.isBuffer(init?.body) ? init.body : Buffer.from(init?.body as Uint8Array);
        putCalls.push({ url, body: buf });
        return new Response(null, { status: 201, headers: { ETag: `etag-${putCalls.length}` } });
      }
      if (method === 'DELETE') {
        deleteCalls.push(url);
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    });

    const swift = new OpenStackSwiftClient({
      ...PROVIDER_CONFIG,
      accessKeyId: CONTEXT_A.accessKeyId,
      accessKeySecret: CONTEXT_A.accessKeySecret,
      regionId: 'RegionOne',
      fetchImpl: swiftFetch as unknown as typeof fetch,
    });

    const payload = Buffer.from('0123456789abcdefghijKLMNO'); // 25 bytes
    const result = await swift.putObjectStream(
      'cyber-range-image-exports',
      'exports/ws/exp-slo/1900000000/big.qcow2',
      Readable.from([payload.subarray(0, 7), payload.subarray(7, 19), payload.subarray(19)]),
      {
        regionId: 'RegionOne',
        contentLength: payload.length,
        sloThresholdBytes: 20,
        sloSegmentBytes: 10,
      },
    );

    expect(result).toMatchObject({ isSlo: true, segmentCount: 3 });
    expect(putCalls).toHaveLength(4);
    expect(putCalls[0].url).toContain('.segments/000001');
    expect(putCalls[0].body.toString()).toBe('0123456789');
    expect(putCalls[1].url).toContain('.segments/000002');
    expect(putCalls[1].body.toString()).toBe('abcdefghij');
    expect(putCalls[2].url).toContain('.segments/000003');
    expect(putCalls[2].body.toString()).toBe('KLMNO');
    expect(putCalls[3].url).toContain('?multipart-manifest=put');
    expect(JSON.parse(putCalls[3].body.toString('utf8'))).toEqual([
      { path: '/cyber-range-image-exports/exports/ws/exp-slo/1900000000/big.qcow2.segments/000001', etag: 'etag-1', size_bytes: 10 },
      { path: '/cyber-range-image-exports/exports/ws/exp-slo/1900000000/big.qcow2.segments/000002', etag: 'etag-2', size_bytes: 10 },
      { path: '/cyber-range-image-exports/exports/ws/exp-slo/1900000000/big.qcow2.segments/000003', etag: 'etag-3', size_bytes: 5 },
    ]);

    await swift.deleteSloObject('cyber-range-image-exports', 'exports/ws/exp-slo/1900000000/big.qcow2', {
      regionId: 'RegionOne',
      ignoreNotFound: true,
    });
    expect(deleteCalls[0]).toContain('?multipart-manifest=delete');
  });

  it('rejects immediately on pre-aborted abortSignal in nodeTlsRequest and openGlanceImageDownloadStream (P1-5)', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      nodeTlsRequest({
        url: 'https://127.0.0.1:1/test',
        method: 'PUT',
        headers: {},
        timeoutMs: 30_000,
        abortSignal: controller.signal,
        insecure: true,
      }),
    ).rejects.toThrow('aborted');

    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(false));
    const client = new OpenStackClient({
      ...PROVIDER_CONFIG,
      accessKeyId: CONTEXT_A.accessKeyId,
      accessKeySecret: CONTEXT_A.accessKeySecret,
      regionId: 'RegionOne',
    });
    await expect(
      openGlanceImageDownloadStream(
        client,
        { ...PROVIDER_CONFIG, accessKeyId: CONTEXT_A.accessKeyId, accessKeySecret: CONTEXT_A.accessKeySecret, regionId: 'RegionOne' },
        IMAGE_ID,
        { regionId: 'RegionOne', abortSignal: controller.signal },
      ),
    ).rejects.toThrow('aborted');
  });

  it('probes objectStorage capability from Keystone catalog and reflects it in CloudWorkspacesService capabilities', async () => {
    const spaces = [
      {
        id: SPACE_A.cloudWorkspaceId,
        provider: 'openstack',
        accountUid: SPACE_A.accountUid,
        displayName: 'OpenStack Lab',
        isReadOnly: false,
        activeCloudAccountContextId: CONTEXT_A.id,
      },
    ];
    const contexts = [
      {
        id: CONTEXT_A.id,
        cloudWorkspaceId: SPACE_A.cloudWorkspaceId,
        provider: 'openstack',
        accountUid: SPACE_A.accountUid,
        displayName: 'OpenStack RegionOne',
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
    const db = {
      cloudWorkspace: {
        findMany: jest.fn(async () => spaces.map((s) => ({ ...s, cloudAccountContextRows: contexts }))),
        findUnique: jest.fn(async ({ where }) => spaces.find((s) => s.id === where.id) ?? null),
      },
      cloudAccountContext: {
        findMany: jest.fn(async () => contexts),
        findUnique: jest.fn(async () => contexts[0]),
      },
      platformUser: {
        findUnique: jest.fn(async () => ({ selectedCloudWorkspaceId: SPACE_A.cloudWorkspaceId })),
      },
    };
    const accountContextsService = {
      getCredentials: jest.fn().mockResolvedValue(CONTEXT_A),
    } as unknown as CloudAccountContextsService;
    const workspacesService = new CloudWorkspacesService(db as never, accountContextsService);

    // 1) With Swift object-store endpoint -> objectStorage: true
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    const withSwift = await workspacesService.current(MANAGER);
    expect(withSwift?.capabilities).toMatchObject({
      provisioning: true,
      imageImport: true,
      imageExport: true,
      objectStorage: true,
    });
    expect(JSON.stringify(withSwift)).not.toContain(CONTEXT_A.accessKeySecret);

    // 2) Without Swift object-store endpoint -> objectStorage: false, imageExport: true (stream fallback)
    clearOpenStackObjectStorageCache();
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(false));
    const withoutSwift = await workspacesService.current(MANAGER);
    expect(withoutSwift?.capabilities).toMatchObject({
      provisioning: true,
      imageImport: true,
      imageExport: true,
      objectStorage: false,
    });

    // 3) Keystone unreachable -> fail-closed objectStorage: false without breaking workspace metadata
    clearOpenStackObjectStorageCache();
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockRejectedValue(new Error('network down'));
    const failedProbe = await workspacesService.list(MANAGER);
    expect(failedProbe[0].capabilities.objectStorage).toBe(false);
  });

  it('registers RBAC permissions, delegated scopes, and AdminAuthGuard coverage for image-exports routes', () => {
    expect(apiPermissionRule('GET', '/admin/image-exports')).toMatchObject({ all: ['range.image.private.read'] });
    expect(apiPermissionRule('GET', '/admin/image-exports/exp-1')).toMatchObject({ all: ['range.image.private.read'] });
    expect(apiPermissionRule('GET', '/admin/image-exports/exp-1/download-stream')).toMatchObject({
      all: ['range.image.private.read'],
    });
    expect(apiPermissionRule('POST', '/admin/image-exports')).toMatchObject({ all: ['range.image.write'] });
    expect(apiPermissionRule('POST', '/admin/image-exports/exp-1/cancel')).toMatchObject({ all: ['range.image.write'] });

    expect(() => assertDelegatedApiScopes('POST', '/admin/image-exports', new Set(['images:write']))).not.toThrow();
    expect(() => assertDelegatedApiScopes('POST', '/admin/image-exports', new Set(['images:read']))).toThrow();
    expect(() =>
      assertDelegatedApiScopes('GET', '/admin/image-exports/exp-1/download-stream', new Set(['images:read'])),
    ).not.toThrow();

    const guard = new AdminAuthGuard({} as never, {} as never);
    const isAuthUserRoute = (path: string, method: string) =>
      (guard as unknown as { isAuthenticatedUserRoute: (p: string, m: string) => boolean }).isAuthenticatedUserRoute(
        path,
        method,
      );
    expect(isAuthUserRoute('/admin/image-exports', 'POST')).toBe(true);
    expect(isAuthUserRoute('/admin/image-exports/exp-1/download-stream', 'GET')).toBe(true);
  });

  async function seedExportFixture() {
    const repository = createMemoryAdminRepository();
    let assetId = '';
    let snapshotId = '';
    await runInCloudWorkspace(SPACE_A, async () => {
      await repository.upsertImageSnapshots({
        provider: 'openstack',
        accountUid: CONTEXT_A.accountUid,
        regionId: 'RegionOne',
        scope: 'custom',
        snapshots: [
          {
            imageId: IMAGE_ID,
            sourceImageName: 'ubuntu-lab',
            osType: 'linux',
            platform: 'ubuntu',
            architecture: 'x86_64',
            minimumSystemDiskSize: 20,
            status: 'Available',
            isAvailable: true,
            lastSyncedAt: new Date(),
          },
        ],
      });
      const [snap] = await repository.listImageSnapshots({ imageId: IMAGE_ID });
      snapshotId = snap.id;
      const asset = await repository.collectPlatformImageAsset({
        snapshotId: snap.id,
        displayName: 'Ubuntu Lab Export',
        ownerUserId: ALICE.id,
        creatorUserId: ALICE.id,
        visibility: 'private',
      });
      assetId = asset.id;
    });

    const contextsService = {
      list: jest.fn().mockResolvedValue([CONTEXT_A]),
      getCredentials: jest.fn().mockResolvedValue(CONTEXT_A),
    } as unknown as CloudAccountContextsService;

    const systemConfigService = {
      getSelectedAccountContext: jest.fn().mockResolvedValue({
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
      listExecutionCloudWorkspaces: jest.fn().mockResolvedValue([
        { id: SPACE_A.cloudWorkspaceId, provider: 'openstack', accountUid: SPACE_A.accountUid, isReadOnly: false },
      ]),
      listWorkspaceAccountContextIds: jest.fn().mockResolvedValue([CONTEXT_A.id]),
      runInWorkspace: jest.fn(async (_id: string, work: () => Promise<unknown>) =>
        runInCloudWorkspace(SPACE_A, work),
      ),
    };

    const service = new ImageExportsService(repository, contextsService, undefined, systemConfigService as never);
    return { repository, service, assetId, snapshotId, contextsService };
  }

  it('exports Glance image to Swift container with signed TempURL, isolates cross-workspace/cross-user access, and cleans up expired objects', async () => {
    const { service, assetId } = await seedExportFixture();
    const imageBytes = Buffer.from('QCOW2-BINARY-STREAM-DATA-12345');
    const swiftObjects = new Map<string, Buffer>();
    let accountTempKey: string | null = null;

    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeGlanceImage({ size: imageBytes.length }),
    );

    const fetchMock = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();

      // Glance download stream
      if (url.origin === GLANCE_ENDPOINT && url.pathname === `/v2/images/${IMAGE_ID}/file`) {
        expect(new Headers(init?.headers).get('X-Auth-Token')).toBe('keystone-secret-token-abc123');
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(imageBytes.subarray(0, 12));
            controller.enqueue(imageBytes.subarray(12));
            controller.close();
          },
        });
        return new Response(bodyStream, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(imageBytes.length) },
        });
      }

      // Swift account HEAD / POST temp-url key
      if (url.toString() === SWIFT_ENDPOINT) {
        if (method === 'HEAD') {
          return new Response(null, {
            status: 204,
            headers: accountTempKey ? { 'X-Account-Meta-Temp-Url-Key': accountTempKey } : {},
          });
        }
        if (method === 'POST') {
          accountTempKey = new Headers(init?.headers).get('X-Account-Meta-Temp-Url-Key');
          return new Response(null, { status: 204 });
        }
      }

      // Swift container ensure / listObjects
      if (url.pathname === `/v1/AUTH_11111111111141118111111111111111/cyber-range-image-exports`) {
        if (method === 'PUT') return new Response(null, { status: 201 });
        if (method === 'GET') {
          const rows = [...swiftObjects.entries()].map(([name, buf]) => ({ name, bytes: buf.length }));
          return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }

      // Swift object PUT / DELETE
      const objPrefix = `/v1/AUTH_11111111111141118111111111111111/cyber-range-image-exports/`;
      if (url.pathname.startsWith(objPrefix)) {
        const key = decodeURIComponent(url.pathname.slice(objPrefix.length));
        if (method === 'PUT') {
          expect(new Headers(init?.headers).get('X-Delete-At')).toMatch(/^\d+$/);
          const chunks: Buffer[] = [];
          if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
            const reader = (init.body as ReadableStream<Uint8Array>).getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(Buffer.from(value));
            }
          }
          swiftObjects.set(key, Buffer.concat(chunks));
          return new Response(null, { status: 201, headers: { ETag: 'etag-1' } });
        }
        if (method === 'DELETE') {
          if (!swiftObjects.has(key)) return new Response(null, { status: 404 });
          swiftObjects.delete(key);
          return new Response(null, { status: 204 });
        }
      }

      throw new Error(`Unexpected fetch ${method} ${url.toString()}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    process.env.OPENSTACK_IMAGE_EXPORT_TTL_SECONDS = '1800';

    let createdId = '';
    await runInCloudWorkspace(SPACE_A, async () => {
      const created = await service.createExport({ platformImageAssetId: assetId }, ALICE);
      createdId = created.id;
      expect(created.mode).toBe('swift_temp_url');
      expect(created.status).toBe('exporting');

      await service.waitForExportTransfer(created.id);
      const ready = service.getExport(created.id, ALICE);
      expect(ready.status).toBe('ready');
      expect(ready.sizeBytes).toBe(imageBytes.length);
      expect(ready.downloadUrl).toContain('temp_url_sig=');
      expect(ready.downloadUrl).toContain('temp_url_expires=');
      expect(accountTempKey).toBeTruthy();

      // Verify TempURL HMAC-SHA256 matches Swift key
      const parsed = new URL(ready.downloadUrl!);
      const sig = parsed.searchParams.get('temp_url_sig');
      const exp = parsed.searchParams.get('temp_url_expires');
      const expectedSig = createHmac('sha256', accountTempKey!)
        .update(`GET\n${exp}\n${parsed.pathname}`)
        .digest('hex');
      expect(sig).toBe(expectedSig);

      // Verify Swift received exact Glance bytes
      expect(swiftObjects.size).toBe(1);
      const [storedKey, storedBytes] = [...swiftObjects.entries()][0];
      expect(storedBytes.equals(imageBytes)).toBe(true);
      expect(parseSwiftExportExpiryFromKey(storedKey)).toBeGreaterThanOrEqual(Number(exp));

      // Cross-user isolation: Bob cannot read Alice's TempURL
      expect(() => service.getExport(created.id, BOB)).toThrow('无权访问');
      expect(service.listExports(BOB).items).toHaveLength(0);
    });

    // Cross-workspace isolation: Workspace B cannot read or export Workspace A's task/image
    await runInCloudWorkspace(SPACE_B, async () => {
      expect(() => service.getExport(createdId, MANAGER)).toThrow('not found');
      await expect(service.createExport({ platformImageAssetId: assetId }, MANAGER)).rejects.toThrow('not found');
    });

    // Read-only workspace cannot create exports
    await runInCloudWorkspace({ ...SPACE_A, isReadOnly: true }, async () => {
      await expect(service.createExport({ platformImageAssetId: assetId }, ALICE)).rejects.toThrow('只读');
    });

    // Seed an orphan expired Swift object (simulating process restart) + a future non-expired object
    const expiredKey = `exports/${SPACE_A.cloudWorkspaceId}/imgexp-orphan/1700000000/old.qcow2`;
    const freshKey = `exports/${SPACE_A.cloudWorkspaceId}/imgexp-fresh/4102444800/new.qcow2`;
    swiftObjects.set(expiredKey, Buffer.from('stale'));
    swiftObjects.set(freshKey, Buffer.from('fresh'));

    // Run worker cleanup far in the future for task + orphan object
    const future = new Date(Date.now() + 7200_000);
    const cleanup = await service.cleanupExpiredExports(future);
    expect(cleanup.cleanedTasks).toBe(1);
    expect(cleanup.cleanedSwiftObjects).toBeGreaterThanOrEqual(1);
    expect(swiftObjects.has(expiredKey)).toBe(false);
    expect(swiftObjects.has(freshKey)).toBe(true);

    // Expired task now hides downloadUrl and is idempotent on repeated cleanup (404 safe)
    await runInCloudWorkspace(SPACE_A, async () => {
      const expiredView = service.getExport(createdId, ALICE);
      expect(expiredView.status).toBe('expired');
      expect(expiredView.downloadUrl).toBeNull();
      expect(expiredView.objectDeletedAt).not.toBeNull();
    });
  });

  it('rolls back partial Swift object and sanitizes secrets when Swift export fails mid-transfer', async () => {
    const { service, assetId } = await seedExportFixture();
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(makeGlanceImage({ size: 20 }));
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('secret-temp-url-key-42');
    jest.spyOn(OpenStackSwiftClient.prototype, 'putObjectStream').mockRejectedValue(
      new Error(`Swift write failed with X-Auth-Token=keystone-secret-token-abc123 ${CONTEXT_A.accessKeySecret} secret-temp-url-key-42`),
    );
    const deleteObjectSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockResolvedValue(undefined);

    globalThis.fetch = jest.fn(async () =>
      new Response(Readable.toWeb(Readable.from([Buffer.from('partial-image-bytes')]) ) as unknown as ReadableStream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    ) as unknown as typeof fetch;

    await runInCloudWorkspace(SPACE_A, async () => {
      const created = await service.createExport({ platformImageAssetId: assetId }, ALICE);
      await service.waitForExportTransfer(created.id);
      const failed = service.getExport(created.id, ALICE);
      expect(failed.status).toBe('failed');
      expect(failed.downloadUrl).toBeNull();
      expect(failed.errorMessage).not.toContain('keystone-secret-token-abc123');
      expect(failed.errorMessage).not.toContain(CONTEXT_A.accessKeySecret);
      expect(failed.errorMessage).not.toContain('secret-temp-url-key-42');
      expect(deleteObjectSpy).toHaveBeenCalledWith(
        'cyber-range-image-exports',
        expect.stringContaining(`exports/${SPACE_A.cloudWorkspaceId}/${created.id}/`),
        { regionId: 'RegionOne', ignoreNotFound: true },
      );
    });
  });

  it('aborts in-flight Swift export and removes Swift object when cancelled', async () => {
    const { service, assetId } = await seedExportFixture();
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(makeGlanceImage({ size: 100 }));
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
    jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('cancel-temp-key');
    let markPutStarted!: () => void;
    const putStarted = new Promise<void>((resolve) => {
      markPutStarted = resolve;
    });
    jest.spyOn(OpenStackSwiftClient.prototype, 'putObjectStream').mockImplementation(
      (_container, _key, _data, opts) =>
        new Promise((_resolve, reject) => {
          markPutStarted();
          if (opts?.abortSignal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          opts?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const deleteObjectSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'deleteSloObject').mockResolvedValue(undefined);

    globalThis.fetch = jest.fn(async () =>
      new Response(Readable.toWeb(Readable.from([Buffer.from('streaming-bytes')])) as unknown as ReadableStream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    ) as unknown as typeof fetch;

    await runInCloudWorkspace(SPACE_A, async () => {
      const created = await service.createExport({ platformImageAssetId: assetId }, ALICE);
      expect(created.status).toBe('exporting');
      await putStarted;

      const cancelled = await service.cancelExport(created.id, ALICE);
      await service.waitForExportTransfer(created.id);

      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.downloadUrl).toBeNull();
      expect(deleteObjectSpy).toHaveBeenCalledWith(
        'cyber-range-image-exports',
        expect.stringContaining(`exports/${SPACE_A.cloudWorkspaceId}/${created.id}/`),
        { regionId: 'RegionOne', ignoreNotFound: true },
      );
    });
  });

  it('gracefully falls back to authenticated streaming Glance download when Swift object-store is absent', async () => {
    const { service, assetId } = await seedExportFixture();
    const glancePayload = Buffer.from('GLANCE-FALLBACK-QCOW2-STREAM-BODY');

    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(false));
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(
      makeGlanceImage({ size: glancePayload.length }),
    );
    globalThis.fetch = jest.fn(async (input) => {
      expect(String(input)).toBe(`${GLANCE_ENDPOINT}/v2/images/${IMAGE_ID}/file`);
      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(glancePayload.subarray(0, 10));
          controller.enqueue(glancePayload.subarray(10));
          controller.close();
        },
      });
      return new Response(bodyStream, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(glancePayload.length),
        },
      });
    }) as unknown as typeof fetch;

    let activeUser: SessionUserProfile = ALICE;
    let activeSpace = SPACE_A;

    const moduleRef = await Test.createTestingModule({
      controllers: [ImageExportsController],
      providers: [{ provide: ImageExportsService, useValue: service }],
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
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      void runInCloudWorkspace(activeSpace, async () => {
        next();
      });
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };

    try {
      const created = await runInCloudWorkspace(SPACE_A, () =>
        service.createExport({ platformImageAssetId: assetId }, ALICE),
      );
      expect(created.mode).toBe('stream_proxy');
      expect(created.status).toBe('ready');
      expect(created.downloadUrl).toBe(`/admin/image-exports/${created.id}/download-stream`);

      // 1) Cross-user blocked (403)
      activeUser = BOB;
      const forbiddenRes = await sendHttpGet(address.port, created.downloadUrl!);
      expect(forbiddenRes.status).toBe(403);

      // 2) Cross-workspace blocked (404)
      activeUser = MANAGER;
      activeSpace = SPACE_B;
      const crossSpaceRes = await sendHttpGet(address.port, created.downloadUrl!);
      expect(crossSpaceRes.status).toBe(404);

      // 3) Authorized owner receives streamed binary with Content-Disposition & Cache-Control: private, no-store
      activeUser = ALICE;
      activeSpace = SPACE_A;
      const okRes = await sendHttpGet(address.port, created.downloadUrl!);
      expect(okRes.status).toBe(200);
      expect(okRes.headers['cache-control']).toBe('private, no-store');
      expect(okRes.headers['content-disposition']).toMatch(/^attachment; filename="Ubuntu_Lab_Export\.qcow2"$/);
      expect(okRes.headers['x-content-type-options']).toBe('nosniff');
      expect(okRes.headers['content-length']).toBe(String(glancePayload.length));
      expect(okRes.body.equals(glancePayload)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('parses HTTP 200 Swift bulk-delete body in deleteSloObject and falls back to plain DELETE for regular objects (P1-A)', async () => {
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    const calls: Array<{ method: string; url: string; accept: string | null }> = [];
    let bulkDeleteResponseBody: Record<string, unknown> = {
      'Number Deleted': 0,
      'Number Not Found': 0,
      'Response Body': '',
      'Response Status': '400 Bad Request',
      Errors: [['/cyber-range-image-exports/regular.qcow2', '400 Bad Request: Not an SLO manifest']],
    };
    const fetchMock = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      calls.push({ method, url, accept: headers.get('accept') });
      if (url.includes('?multipart-manifest=delete')) {
        return new Response(JSON.stringify(bulkDeleteResponseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    });

    const client = new OpenStackSwiftClient({
      ...PROVIDER_CONFIG,
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      regionId: 'RegionOne',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // 1) HTTP 200 with "400 Bad Request: Not an SLO manifest" -> falls back to plain DELETE
    await client.deleteSloObject('cyber-range-image-exports', 'regular.qcow2', { ignoreNotFound: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ method: 'DELETE', accept: 'application/json' });
    expect(calls[0].url).toContain('?multipart-manifest=delete');
    expect(calls[1].method).toBe('DELETE');
    expect(calls[1].url).not.toContain('multipart-manifest');

    // 2) HTTP 200 with "404 Not Found" + ignoreNotFound: true -> succeeds without fallback or error
    calls.length = 0;
    bulkDeleteResponseBody = {
      'Number Deleted': 0,
      'Number Not Found': 1,
      'Response Body': '',
      'Response Status': '404 Not Found',
      Errors: [],
    };
    await expect(
      client.deleteSloObject('cyber-range-image-exports', 'missing.qcow2', { ignoreNotFound: true }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);

    // 3) HTTP 200 with "502 Bad Gateway" / non-404 error -> throws (never silently succeeds)
    bulkDeleteResponseBody = {
      'Number Deleted': 0,
      'Number Not Found': 0,
      'Response Body': '',
      'Response Status': '502 Bad Gateway',
      Errors: [['/cyber-range-image-exports/broken.qcow2', '503 Service Unavailable']],
    };
    await expect(
      client.deleteSloObject('cyber-range-image-exports', 'broken.qcow2', { ignoreNotFound: true }),
    ).rejects.toThrow(/Swift SLO bulk delete failed/i);
  });

  it('switches unknown-length export streams to SLO, falls back to task.sizeBytes, and cleans up in-flight tail segment on abort (P2)', async () => {
    jest.spyOn(OpenStackClient.prototype, 'authenticate').mockResolvedValue(makeAuthSession(true));
    const prevThreshold = process.env.OPENSTACK_SWIFT_SLO_THRESHOLD_BYTES;
    const prevSeg = process.env.OPENSTACK_SWIFT_SLO_SEGMENT_BYTES;
    process.env.OPENSTACK_SWIFT_SLO_THRESHOLD_BYTES = '10';
    process.env.OPENSTACK_SWIFT_SLO_SEGMENT_BYTES = '6';

    try {
      // 1) Unknown-length stream exceeding env threshold switches to SLO without explicit sloThresholdBytes option
      const putUrls: string[] = [];
      const fetchUnknown = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PUT') {
          putUrls.push(url);
          return new Response(null, { status: 201, headers: { ETag: `"etag-${putUrls.length}"` } });
        }
        return new Response(null, { status: 204 });
      });
      const swiftUnknown = new OpenStackSwiftClient({
        ...PROVIDER_CONFIG,
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        regionId: 'RegionOne',
        fetchImpl: fetchUnknown as unknown as typeof fetch,
      });
      const res = await swiftUnknown.putObjectStream(
        'cyber-range-image-exports',
        'unknown-large.qcow2',
        Readable.from([Buffer.alloc(7, 0x41), Buffer.alloc(7, 0x42)]),
      );
      expect(res.isSlo).toBe(true);
      expect(res.segmentCount).toBe(3);
      expect(putUrls.some((u) => u.includes('?multipart-manifest=put'))).toBe(true);

      // 2) putSloFromStream cleans up in-flight segment when PUT fails mid-flight (recorded before PUT)
      const deletedUrls: string[] = [];
      let putCount = 0;
      const fetchAbort = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PUT') {
          putCount += 1;
          if (putCount === 2) {
            throw new Error('simulated mid-flight abort on part 2');
          }
          return new Response(null, { status: 201, headers: { ETag: '"etag-1"' } });
        }
        if (method === 'DELETE') {
          deletedUrls.push(url);
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected ${method} ${url}`);
      });
      const swiftAbort = new OpenStackSwiftClient({
        ...PROVIDER_CONFIG,
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        regionId: 'RegionOne',
        fetchImpl: fetchAbort as unknown as typeof fetch,
      });
      await expect(
        swiftAbort.putObjectStream(
          'cyber-range-image-exports',
          'aborted.qcow2',
          Readable.from([Buffer.alloc(14, 0x43)]),
          { contentLength: 14 },
        ),
      ).rejects.toThrow(/simulated mid-flight abort|aborted/i);
      expect(deletedUrls.some((u) => u.includes('aborted.qcow2.segments/000001'))).toBe(true);
      expect(deletedUrls.some((u) => u.includes('aborted.qcow2.segments/000002'))).toBe(true);

      // 3) ImageExportsService falls back to task.sizeBytes when Glance omits Content-Length header
      const { service, assetId } = await seedExportFixture();
      jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue(makeGlanceImage({ size: 24 }));
      jest.spyOn(OpenStackSwiftClient.prototype, 'ensureContainer').mockResolvedValue(undefined);
      jest.spyOn(OpenStackSwiftClient.prototype, 'ensureAccountTempUrlKey').mockResolvedValue('fallback-len-key');
      const putSpy = jest.spyOn(OpenStackSwiftClient.prototype, 'putObjectStream').mockResolvedValue({ etag: 'e', isSlo: false });
      globalThis.fetch = jest.fn(async () =>
        new Response(Readable.toWeb(Readable.from([Buffer.alloc(24, 0x55)])) as unknown as ReadableStream, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' }, // intentionally omit Content-Length
        }),
      ) as unknown as typeof fetch;
      await runInCloudWorkspace(SPACE_A, async () => {
        const created = await service.createExport({ platformImageAssetId: assetId }, ALICE);
        await service.waitForExportTransfer(created.id);
      });
      expect(putSpy).toHaveBeenCalledWith(
        'cyber-range-image-exports',
        expect.any(String),
        expect.anything(),
        expect.objectContaining({ contentLength: 24 }),
      );
    } finally {
      if (prevThreshold === undefined) delete process.env.OPENSTACK_SWIFT_SLO_THRESHOLD_BYTES;
      else process.env.OPENSTACK_SWIFT_SLO_THRESHOLD_BYTES = prevThreshold;
      if (prevSeg === undefined) delete process.env.OPENSTACK_SWIFT_SLO_SEGMENT_BYTES;
      else process.env.OPENSTACK_SWIFT_SLO_SEGMENT_BYTES = prevSeg;
    }
  });

  describe('P1-7 & Remote Swift hardening (HTTPS downgrade block, cache key isolation & swiftBrowserDirect=false)', () => {
    it('blocks HTTP downgrade in checkObjectStoreEndpoint when authUrl is HTTPS (override & catalog)', async () => {
      const overrideClient = new OpenStackClient({
        authUrl: 'https://keystone.secure.local:5000/v3',
        authType: 'application_credential',
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
        endpointOverrides: { objectStore: 'http://swift.insecure.local:8080/v1/AUTH_proj' },
      });
      await expect(overrideClient.checkObjectStoreEndpoint('RegionOne')).rejects.toMatchObject({ code: 'ENDPOINT_HTTPS_DOWNGRADE' });

      const origFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({
        token: {
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          project: { id: 'proj-1', name: 'demo' },
          catalog: [{ type: 'object-store', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'http://swift.downgrade.local:8080/v1/AUTH_proj' }] }],
        },
      }), { status: 201, headers: { 'x-subject-token': 'tok-1', 'content-type': 'application/json' } })) as typeof fetch;
      try {
        const catalogClient = new OpenStackClient({ authUrl: 'https://keystone.secure.local:5000/v3', authType: 'application_credential', accessKeyId: 'ak', accessKeySecret: 'sk', regionId: 'RegionOne' });
        await expect(catalogClient.checkObjectStoreEndpoint('RegionOne')).rejects.toMatchObject({ code: 'ENDPOINT_HTTPS_DOWNGRADE' });
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('separates Swift probe cache by endpointOverrides.objectStore and enforces stream fallback when swiftBrowserDirect=false', async () => {
      clearOpenStackObjectStorageCache();
      const tokenFetch = jest.fn(async () => new Response(JSON.stringify({
        token: { expires_at: new Date(Date.now() + 3600_000).toISOString(), project: { id: 'a1b2c3d4e5f64789a0123456789abcde' }, catalog: [] },
      }), { status: 201, headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-1' } }));
      const baseCfg = { authUrl: 'https://keystone.remote.example.com:5000/v3', authType: 'application_credential' as const, accessKeyId: 'app-id', accessKeySecret: 'app-secret', regionId: 'RegionOne', fetchImpl: tokenFetch as unknown as typeof fetch };
      expect(await new OpenStackSwiftClient(baseCfg).hasObjectStorage('RegionOne')).toBe(false);
      expect(await new OpenStackSwiftClient({ ...baseCfg, endpointOverrides: { objectStore: 'https://swift.remote.example.com:8080/v1/AUTH_proj' } }).hasObjectStorage('RegionOne')).toBe(true);

      const snapshot = { id: 'snap-1', provider: 'openstack', cloudWorkspaceId: 'ws-swift', accountUid: '11223344:a1b2c3d4e5f64789a0123456789abcde', regionId: 'RegionOne', imageId: '660e8400-e29b-41d4-a716-446655440001', sourceImageName: 'kali-lab', status: 'available', isAvailable: true, scope: 'custom' };
      const creds = {
        id: 'ctx-1', provider: 'openstack', accountUid: snapshot.accountUid, regionId: 'RegionOne', cloudWorkspaceId: 'ws-swift', accessKeyId: 'cred-id', accessKeySecret: 'cred-secret',
        providerConfig: { authUrl: 'https://keystone.remote.example.com:5000/v3', authType: 'application_credential', swiftBrowserDirect: false, swiftPublicBaseUrl: 'https://swift-public.remote.example.com:8080', endpointOverrides: { image: 'https://glance.remote.example.com:9292', objectStore: 'https://swift.remote.example.com:8080/v1/AUTH_proj' } },
      };
      const accountContexts = { list: jest.fn(async () => [{ id: 'ctx-1', provider: 'openstack', regionId: 'RegionOne', accountUid: snapshot.accountUid }]), getCredentials: jest.fn(async () => creds) };
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => String(input).includes('/auth/tokens')
        ? new Response(JSON.stringify({ token: { expires_at: new Date(Date.now() + 3600_000).toISOString(), project: { id: 'a1b2c3d4e5f64789a0123456789abcde' }, catalog: [] } }), { status: 201, headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-swift' } })
        : new Response(JSON.stringify({ id: snapshot.imageId, name: 'kali-lab', status: 'active', disk_format: 'qcow2', size: 1024 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const prevSecret = process.env.PLATFORM_IMAGE_SECRET_KEY;
      process.env.PLATFORM_IMAGE_SECRET_KEY = 'test-platform-image-secret-key-0123456789';
      try {
        const exportSvc = new ImageExportsService({ getImageSnapshotById: jest.fn(async () => snapshot), listPlatformImageAssets: jest.fn(async () => []) } as never, accountContexts as never);
        const created = await exportSvc.createExport({ snapshotId: 'snap-1' }, { id: 'u1', username: 'admin', role: 'admin' } as never);
        expect(created.mode).toBe('stream_proxy');
        expect(created.downloadUrl).toContain('/download-stream');

        const importSvc = new ImageImportsService({} as never, { imageImportJob: { create: jest.fn(async ({ data }: any) => ({ id: 'imp-1', ...data, status: 'awaiting_upload', createdAt: new Date(), updatedAt: new Date() })) } } as never, accountContexts as never, { getSelectedAccountContext: jest.fn(async () => ({ provider: 'openstack', cloudAccountContextId: 'ctx-1', defaultRegion: 'RegionOne' })) } as never);
        const baseInput = { cloudContextId: 'ctx-1', displayName: 'Remote Linux', osType: 'linux' as const, architecture: 'x86_64' as const, bootMode: 'BIOS' as const, imageFormat: 'qcow2' as const, systemDiskSize: 40, sourceFileName: 'remote.qcow2', sourceSizeBytes: 512 * 1024 * 1024, defaultPassword: 'Password123!' };
        const autoRes = await importSvc.createUpload({ ...baseInput, uploadStrategy: 'auto' }, { id: 'u1', username: 'admin', role: 'admin' } as never);
        expect((autoRes.upload as { strategy?: string }).strategy).toBe('stream');
        await expect(importSvc.createUpload({ ...baseInput, uploadStrategy: 'swift_slo' }, { id: 'u1', username: 'admin', role: 'admin' } as never)).rejects.toThrow(/swiftBrowserDirect=false/);
      } finally {
        fetchSpy.mockRestore();
        if (prevSecret === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY; else process.env.PLATFORM_IMAGE_SECRET_KEY = prevSecret;
      }
    });
  });
});

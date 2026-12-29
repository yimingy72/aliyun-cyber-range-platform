import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, ConflictException } from '@nestjs/common';

import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { resolveOpenStackNoVncPublicBaseUrl } from '../src/admin/openstack-account-client';
import { resolvePlatformPortMappingPublicHost } from '../src/admin/platform-port-mapping.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { configureApp } from '../src/bootstrap/configure-app';
import {
  normalizePlatformPublicUrl,
  resolveAllowedCorsOrigins,
  resolveMcpPublicUrl,
  resolveNestCorsOrigin,
  resolveOidcIssuer,
  resolveOpenStackNoVncPublicBaseUrlFromEnv,
  resolvePlatformPublicHost,
  resolvePlatformPublicOrigin,
} from '../src/config/platform-public-url';
import { resolveAllowedContainerWsOrigins } from '../src/container-runtime/container-exec-ws.gateway';
import * as adminQueries from '../src/database/admin-queries';
import { PrismaService } from '../src/database/prisma.service';
import { PlatformIngressGateway, type GatewayMappingSpec } from '../src/gateway/platform-ingress-gateway';
import { OperationControlService } from '../src/operations/operation-control.service';
import {
  copyProviderArchiveAtomically,
  migrateAliCloudWorkspaceProvider,
  OPENSTACK_PROVIDER_LINUX_AMD64_SHA256,
  OPENSTACK_PROVIDER_SOURCE,
  OPENSTACK_PROVIDER_VERSION,
  prepareOpenTofuProviderEnv,
  writeProviderConfigAtomically,
} from '../src/provisioning/provider-mirror-publication';
import {
  jsonRes,
  makeAliyunAvailableZonesResponse,
  makeAliyunInstanceTypesResponse,
} from './support/aliyun-harness';
import { createPrismaStub } from './support/prisma-stub';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const encB64 = (v: Record<string, unknown>) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
const signJwt = (
  pk: ReturnType<typeof generateKeyPairSync>['privateKey'],
  payload: Record<string, unknown>,
  kid: string,
) => {
  const body = `${encB64({ alg: 'RS256', typ: 'JWT', kid })}.${encB64(payload)}`,
    s = createSign('RSA-SHA256').update(body);
  s.end();
  return `${body}.${s.sign(pk).toString('base64url')}`;
};

describe('Platform cloud contexts, system config, operation control, OIDC JWT, provider mirror, ingress gateway & public URLs', () => {
  const origEnv = { ...process.env };
  const origFetch = global.fetch;
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...origEnv };
    global.fetch = origFetch;
  });

  // ── 1. CloudAccountContextsService & SystemConfigService ──
  it('validates Aliyun contexts, STS diagnostics, OSS bucket HEAD checks, region/zone rules & NextToken pagination', async () => {
    const baseCtx = {
      id: 'ctx-1',
      displayName: 'Test',
      provider: 'alibaba_cloud' as const,
      accountUid: 'test-acc',
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      accessKeyId: 'test-ak',
      accessKeySecret: 'test-sk',
      imageImportBucket: '',
      isActive: true,
      status: 'ready' as const,
      bucketStatus: 'unconfigured',
      lastError: null,
      lastVerifiedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const baseIn = {
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
      accessKeyId: 'test-ak',
      accessKeySecret: 'test-sk',
      imageImportBucket: '',
    };
    const mkFx = (initial: typeof baseCtx | null = null) => {
      let row = initial;
      const db: any = {
        cloudAccountContext: {
          findUnique: jest.fn(async () => row),
          findMany: jest.fn(async ({ where }: any) =>
            row && (!where?.isActive || row.isActive) ? [row] : [],
          ),
          upsert: jest.fn(
            async ({ create, update }: any) =>
              (row = row ? { ...row, ...update } : { ...baseCtx, ...create }),
          ),
          updateMany: jest.fn(async () => {
            if (row) row = { ...row, isActive: false };
          }),
          update: jest.fn(async ({ data }: any) => (row = { ...row!, ...data })),
        },
        rangeInstance: { findMany: jest.fn().mockResolvedValue([]) },
        provisionJob: { count: jest.fn().mockResolvedValue(0) },
        billingLedgerResource: { count: jest.fn().mockResolvedValue(0) },
        imageImportJob: { count: jest.fn().mockResolvedValue(0) },
        systemCloudConfig: { upsert: jest.fn().mockResolvedValue({}) },
        provisionJobStepLog: { create: jest.fn() },
        $executeRaw: jest.fn(),
      };
      db.$transaction = jest.fn(async (cb: any) => cb(db));
      return { db, svc: new CloudAccountContextsService(db as PrismaService) };
    };

    const fx1 = mkFx(baseCtx);
    const rows = await fx1.svc.list();
    expect(rows[0]).not.toHaveProperty('accessKeySecret');
    await expect(fx1.svc.getCredentials(baseCtx.id, { requireImageImportBucket: true })).rejects.toThrow(
      '未配置镜像导入',
    );

    // Bucket HEAD 404 NoSuchKey -> ready; 403/network/ambiguous XML -> unavailable; invalid name/mismatched zone -> rejected
    const fx2 = mkFx();
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonRes({ AccountId: 'test-acc' }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 404,
          headers: { 'x-oss-err': Buffer.from('<Error><Code>NoSuchKey</Code></Error>').toString('base64') },
        }),
      );
    expect(
      await fx2.svc.saveFromCloudConfig({ ...baseIn, imageImportBucket: 'training-image-imports' }),
    ).toMatchObject({ isActive: true, bucketStatus: 'ready' });
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonRes({ AccountId: 'test-acc' }))
      .mockResolvedValueOnce(jsonRes({}, 403));
    expect(
      await fx2.svc.saveFromCloudConfig({ ...baseIn, imageImportBucket: 'training-image-imports' }),
    ).toMatchObject({ status: 'ready', bucketStatus: 'unavailable' });
    await expect(
      fx2.svc.saveFromCloudConfig({ ...baseIn, imageImportBucket: 'Invalid_Bucket' }),
    ).rejects.toThrow('存储桶名格式无效');
    for (const [r, z] of [
      ['cn-hangzhou', 'cn-beijing-h'],
      ['ap-southeast-1', 'ap-southeast-11a'],
      ['../invalid', '../invalid-a'],
    ]) {
      await expect(
        fx2.svc.saveFromCloudConfig({ ...baseIn, defaultRegion: r, defaultZoneId: z }),
      ).rejects.toThrow('默认可用区必须属于默认地域');
    }
    for (const xml of [
      '<Error><Code>NoSuchBucket</Code><Message>priv-msg</Message></Error>',
      '<Error><Code>UnknownError</Code></Error>',
      '<Error><Code>NoSuchBucket</Code><Code>NoSuchKey</Code></Error>',
      'not XML',
    ]) {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(jsonRes({ AccountId: 'test-acc' }))
        .mockResolvedValueOnce(
          new Response(null, { status: 404, headers: { 'x-oss-err': Buffer.from(xml).toString('base64') } }),
        );
      const s = await fx2.svc.saveFromCloudConfig({ ...baseIn, imageImportBucket: 'training-image-imports' });
      expect(s.bucketStatus).toBe('unavailable');
      expect(s.lastError ?? '').not.toContain('priv-msg');
    }

    // STS diagnostics without echoing secrets + activation guards
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        jsonRes({ RequestId: 'REQ-1', Code: 'SignatureDoesNotMatch', Message: 'bad test-ak test-sk' }, 400),
      );
    const e1 = await (fx2.svc as any).resolveAccountUid('test-ak', 'test-sk').catch((e: any) => e);
    expect(e1).toBeInstanceOf(BadRequestException);
    expect(e1.message).toContain('SignatureDoesNotMatch');
    expect(e1.message).not.toMatch(/test-ak|test-sk/);

    global.fetch = jest
      .fn()
      .mockResolvedValue(jsonRes({ RequestId: 'req-test-sk', Code: 'InvalidAccessKeyId.NotFound' }, 404));
    expect(
      (await (fx2.svc as any).resolveAccountUid('test-ak', 'test-sk').catch((e: any) => e)).message,
    ).not.toContain('test-sk');

    const fxBusy = mkFx({ ...baseCtx, imageImportBucket: 'old-b', isActive: false });
    fxBusy.db.imageImportJob.count.mockResolvedValueOnce(1);
    global.fetch = jest.fn().mockResolvedValue(jsonRes({ AccountId: 'test-acc' }));
    await expect(fxBusy.svc.saveFromCloudConfig({ ...baseIn, imageImportBucket: 'new-b' })).rejects.toThrow(
      '暂不能更换或清空',
    );
    fxBusy.db.provisionJob.count.mockResolvedValueOnce(1);
    await expect(fxBusy.svc.activate(baseCtx.id)).rejects.toThrow('执行中的资源任务');
    fxBusy.db.billingLedgerResource.count.mockResolvedValueOnce(1);
    fxBusy.db.cloudAccountContext.findMany.mockResolvedValueOnce([baseCtx]);
    await expect(fxBusy.svc.activate(baseCtx.id)).rejects.toThrow('未释放的计费资源');
    await expect(
      mkFx({ ...baseCtx, isActive: false, status: 'degraded' as never }).svc.activate(baseCtx.id),
    ).rejects.toThrow('当前阿里云账号不可用');

    // Workspace default context active flag & secret redaction
    const wsRows = [
      { ...baseCtx, cloudWorkspaceId: 'sp-a', id: 'old', isActive: true },
      { ...baseCtx, cloudWorkspaceId: 'sp-a', id: 'def', isActive: false },
    ];
    const wsList = await runInCloudWorkspace(
      { cloudWorkspaceId: 'sp-a', provider: 'alibaba_cloud', accountUid: 'test-acc', actorUserId: 'mgr' },
      () =>
        new CloudAccountContextsService({
          cloudAccountContext: { findMany: jest.fn(async () => wsRows) },
          cloudWorkspace: {
            findUnique: jest.fn(async () => ({ id: 'sp-a', activeCloudAccountContextId: 'def' })),
          },
        } as never).list(),
    );
    expect(wsList.map((c) => [c.id, c.isActive])).toEqual([
      ['old', false],
      ['def', true],
    ]);
    expect(JSON.stringify(wsList)).not.toContain('test-sk');

    // SystemConfigService NextToken pagination, unsupported 3C6G & partial region rejection
    Object.assign(process.env, {
      ALICLOUD_REGION: 'cn-hangzhou',
      ALICLOUD_ZONE_ID: 'cn-hangzhou-h',
      ALICLOUD_ACCESS_KEY: 'test-ak',
      ALICLOUD_SECRET_KEY: 'test-sk',
    });
    const fetchPag = jest
      .fn()
      .mockResolvedValueOnce(
        jsonRes(makeAliyunAvailableZonesResponse([{ value: 'ecs.e-c1m2.large' }, { value: 'ecs.c7.large' }])),
      )
      .mockResolvedValueOnce(jsonRes({ InstanceTypes: { InstanceType: [] }, NextToken: 'p2' }))
      .mockResolvedValueOnce(
        jsonRes(
          makeAliyunInstanceTypesResponse([
            { id: 'ecs.e-c1m2.large', cpu: 2, mem: 4, family: 'ecs.e', gen: 'ecs-1' },
          ]),
        ),
      );
    global.fetch = fetchPag as typeof global.fetch;
    const sys = new SystemConfigService(
      {
        cloudAccountContext: { findFirst: jest.fn().mockResolvedValue(null) },
        systemCloudConfig: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
      } as never,
      { saveFromCloudConfig: jest.fn().mockResolvedValue({ status: 'ready' }) } as never,
    );
    expect(await sys.getInstanceTypeAvailability({ cpu: 2, memory: 4 })).toMatchObject({
      exactAvailable: true,
      matches: [expect.objectContaining({ instanceTypeId: 'ecs.e-c1m2.large' })],
    });
    expect(new URL(String(fetchPag.mock.calls[2][0])).searchParams.get('NextToken')).toBe('p2');
    expect(await sys.getInstanceTypeAvailability({ cpu: 3, memory: 6 })).toMatchObject({
      exactAvailable: false,
      warning: '平台单实例执行器不支持 3C6G 规格。',
    });
    const partialSys = new SystemConfigService({} as never, new CloudAccountContextsService({} as never));
    jest
      .spyOn(partialSys, 'getSnapshot')
      .mockResolvedValue({
        provider: 'alibaba_cloud',
        defaultRegion: 'cn-beijing',
        defaultZoneId: 'cn-beijing-h',
        accessKeyId: 'k',
        accessKeySecret: 's',
        imageImportBucket: '',
      });
    await expect(partialSys.updateSnapshot({ defaultRegion: 'cn-hangzhou' })).rejects.toThrow(
      '修改地域时请同时指定匹配的可用区',
    );
  });

  // ── 2. OperationControlService ──
  it('enforces confirmation binding, idempotency, cross-workspace isolation & audit workspace integrity', async () => {
    const ws = { cloudWorkspaceId: 'ws-a', provider: 'alibaba_cloud' as const, accountUid: 'acc-a' };
    const ctx = {
      user: { id: 'u1', username: 'alice', role: 'user' as const },
      source: 'mcp' as const,
      oauthClientId: 'mcp-gw',
    };
    const needConfirm = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictException);
        const r = (e as ConflictException).getResponse() as any;
        expect(r.code).toBe('CONFIRMATION_REQUIRED');
        return r;
      }
      throw new Error('Expected CONFIRMATION_REQUIRED');
    };

    const { prisma, adminTx } = createPrismaStub();
    const auditSpy = jest.spyOn(adminQueries, 'appendOperationAuditEventQuery');
    const svc = new OperationControlService(prisma, adminTx);
    const exec = jest.fn().mockResolvedValue({ status: 'submitted' });
    const baseOp = {
      context: ctx,
      metadata: {
        requestId: 'r1',
        idempotencyKey: null as string | null,
        confirmationId: null as string | null,
      },
      toolName: 'range_instance_node_reboot',
      arguments: { nodeId: 'ecs-1' },
      targetType: 'range_instance',
      resolveConfirmation: async () => ({ targetId: 'range-1', targetSnapshot: null, summary: {} }),
      execute: exec,
    };

    await runInCloudWorkspace(ws, async () => {
      const keys = new Set<string>();
      for (let i = 0; i < 2; i++) {
        const c = await needConfirm(() => svc.executeConfirmed(baseOp));
        keys.add(c.idempotencyKey);
        const rep = { ...baseOp, metadata: { ...baseOp.metadata, confirmationId: c.confirmationId } };
        await expect(svc.executeConfirmed(rep)).resolves.toMatchObject({ status: 'submitted' });
        await expect(svc.executeConfirmed(rep)).resolves.toMatchObject({ status: 'succeeded' });
      }
      expect([keys.size, exec.mock.calls.length]).toEqual([2, 2]);

      const keyed = {
        ...baseOp,
        metadata: { requestId: 'r2', idempotencyKey: 'idem-1', confirmationId: null as string | null },
      };
      const c2 = await needConfirm(() => svc.executeConfirmed(keyed));
      for (const mut of [
        { context: { ...ctx, user: { ...ctx.user, id: 'u2' } } },
        { context: { ...ctx, oauthClientId: 'other' } },
        { toolName: 'range_instance_node_stop' },
        { arguments: { nodeId: 'ecs-2' } },
        { metadata: { ...keyed.metadata, idempotencyKey: 'idem-2', confirmationId: c2.confirmationId } },
      ]) {
        await expect(
          svc.executeConfirmed({
            ...keyed,
            metadata: { ...keyed.metadata, confirmationId: c2.confirmationId },
            ...mut,
          }),
        ).rejects.toThrow('Operation confirmation does not match');
      }
      await expect(
        svc.executeConfirmed({
          ...keyed,
          metadata: { ...keyed.metadata, confirmationId: c2.confirmationId },
        }),
      ).resolves.toMatchObject({ status: 'submitted' });
      await expect(svc.executeConfirmed(keyed)).resolves.toMatchObject({ status: 'succeeded' });
      await expect(
        svc.audit({
          cloudWorkspaceId: 'ws-b',
          operationId: 'op',
          requestId: 'r',
          actorUserId: 'u1',
          source: 'mcp',
          toolName: 't',
          phase: 'requested',
        }),
      ).rejects.toThrow('does not match the current cloud workspace');
    });

    const cCross = await runInCloudWorkspace(ws, () =>
      needConfirm(() =>
        svc.executeConfirmed({
          ...baseOp,
          metadata: { requestId: 'rc', idempotencyKey: 'shared-k', confirmationId: null },
        }),
      ),
    );
    await expect(
      runInCloudWorkspace({ ...ws, cloudWorkspaceId: 'ws-b' }, () =>
        svc.executeConfirmed({
          ...baseOp,
          metadata: { requestId: 'rc', idempotencyKey: 'shared-k', confirmationId: cCross.confirmationId },
        }),
      ),
    ).rejects.toThrow('Operation confirmation does not match');
    expect(auditSpy.mock.calls.some(([, r]) => r.cloudWorkspaceId === 'ws-b')).toBe(true);
  });

  // ── 3. OidcJwtVerifier & JWKS Rotation ──
  it('verifies RS256 OIDC JWTs, rotates JWKS single-flight, rejects malformed claims & preserves cache on outage', async () => {
    const keyA = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyB = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = (p: typeof keyA, kid: string, use = 'sig') => ({
      ...p.publicKey.export({ format: 'jwk' }),
      kid,
      alg: 'RS256',
      kty: 'RSA',
      use,
    });
    const baseP = (ex: Record<string, unknown> = {}) => ({
      iss: 'https://issuer.invalid',
      sub: 'alice',
      aud: 'platform-api',
      exp: Math.floor(Date.now() / 1000) + 600,
      iat: Math.floor(Date.now() / 1000),
      ...ex,
    });
    Object.assign(process.env, {
      OIDC_ISSUER: 'https://issuer.invalid',
      OIDC_JWKS_URL: 'https://issuer.invalid/jwks',
      MCP_OIDC_AUDIENCE: 'mcp',
    });
    delete process.env.PLATFORM_API_AUDIENCE;

    const tokA = signJwt(keyA.privateKey, baseP(), 'key-a');
    const tokB = signJwt(keyB.privateKey, baseP(), 'key-b');
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    for (const bad of [
      { sub: 42 },
      { exp: '999' },
      { nbf: '0' },
      { iat: '0' },
      { scope: [] },
      { azp: 10 },
      { typ: 'ID' },
      { aud: ['platform-api', 42] },
    ]) {
      await expect(
        new OidcJwtVerifier().verifyAccessToken(signJwt(keyA.privateKey, baseP(bad), 'key-a')),
      ).rejects.toThrow();
    }
    const [h, , s] = tokA.split('.');
    for (const raw of [`${tokA}.extra`, `${h}.bnVsbA.${s}`])
      await expect(new OidcJwtVerifier().verifyAccessToken(raw)).rejects.toThrow('malformed');
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy
      .mockResolvedValueOnce(jsonRes({ keys: [jwk(keyA, 'key-a')] }))
      .mockResolvedValueOnce(jsonRes({ keys: [jwk(keyA, 'key-a'), jwk(keyB, 'key-b')] }));
    const v1 = new OidcJwtVerifier();
    expect(await v1.verifyAccessToken(tokA)).toMatchObject({ subject: 'alice', audience: ['platform-api'] });
    await expect(
      v1.verifyAccessToken(signJwt(keyA.privateKey, baseP({ aud: 'mcp' }), 'key-a')),
    ).rejects.toThrow('audience');
    await Promise.all(Array.from({ length: 4 }, () => v1.verifyAccessToken(tokB)));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await expect(v1.verifyAccessToken(signJwt(keyA.privateKey, baseP(), 'key-b'))).rejects.toThrow(
      'signature',
    );

    // Outage keeps old cached key; kid reuse invalidates old signature; non-sig key rejected
    fetchSpy
      .mockReset()
      .mockResolvedValueOnce(jsonRes({ keys: [jwk(keyA, 'key-a')] }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(jsonRes({ keys: [jwk(keyB, 'key-a')] }));
    const v2 = new OidcJwtVerifier();
    await v2.verifyAccessToken(tokA);
    await expect(v2.verifyAccessToken(tokB)).rejects.toThrow('JWKS fetch failed');
    await v2.verifyAccessToken(tokA);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
    await v2.verifyAccessToken(signJwt(keyB.privateKey, baseP(), 'key-a'));
    await expect(v2.verifyAccessToken(tokA)).rejects.toThrow('signature');
  });

  // ── 4. Provider Mirror Publication ──
  it('migrates provider constraints and publishes Alibaba/OpenStack archives & unpacked mirrors atomically', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-pub-'));
    try {
      const versions =
        'terraform {\n required_providers {\n  alicloud = { source = "aliyun/alicloud"\n version = "~> 1.253"\n }\n  other = { source = "example/other"\n version = "~> 1.253"\n }\n }\n}\n';
      await fs.writeFile(path.join(root, 'versions.tf'), versions);
      await migrateAliCloudWorkspaceProvider(root);
      expect(await fs.readFile(path.join(root, 'versions.tf'), 'utf8')).toBe(
        versions.replace('version = "~> 1.253"', 'version = "= 1.282.0-range.1"'),
      );
      const ino = (await fs.stat(path.join(root, 'versions.tf'))).ino;
      await migrateAliCloudWorkspaceProvider(root);
      expect((await fs.stat(path.join(root, 'versions.tf'))).ino).toBe(ino);
      await fs.writeFile(path.join(root, 'versions.tf'), versions.replace('~> 1.253', '= 9.0.0'));
      await expect(migrateAliCloudWorkspaceProvider(root)).rejects.toThrow('not supported');

      // Atomic concurrent copy & CLI config
      const b1 = Buffer.alloc(1024 * 1024, 0x61);
      const b2 = Buffer.alloc(b1.length, 0x62);
      const sA = path.join(root, 'a.zip');
      const sB = path.join(root, 'b.zip');
      const dst = path.join(root, 'mirror/p.zip');
      await fs.writeFile(sA, b1);
      await fs.writeFile(sB, b2);
      await copyProviderArchiveAtomically(sA, dst);
      await Promise.all(
        [sA, sB].map(async (s) => {
          for (let i = 0; i < 6; i++) await copyProviderArchiveAtomically(s, dst);
        }),
      );
      expect([sha(b1), sha(b2)]).toContain(sha(await fs.readFile(dst)));
      await expect(copyProviderArchiveAtomically(path.join(root, 'missing.zip'), dst)).rejects.toThrow();
      const cfg = path.join(root, 'tofu.tfrc');
      await Promise.all(
        Array.from({ length: 6 }, () => writeProviderConfigAtomically(cfg, 'provider_installation {}\n')),
      );

      // Alibaba & OpenStack packed/unpacked mirrors
      const aliZip = path.join(root, 'terraform-provider-alicloud_1.282.0_linux_amd64.zip');
      await fs.writeFile(aliZip, 'ali-zip');
      expect(
        Object.keys(await prepareOpenTofuProviderEnv({ providerZipPath: aliZip, workspacesRootDir: root })),
      ).toEqual(['TF_CLI_CONFIG_FILE']);
      const osBytes = Buffer.from('os-zip');
      const osName = `terraform-provider-openstack_${OPENSTACK_PROVIDER_VERSION}_linux_amd64.zip`;
      const osZip = path.join(root, osName);
      await fs.writeFile(osZip, osBytes);
      await expect(
        prepareOpenTofuProviderEnv({
          provider: 'openstack',
          providerZipPath: osZip,
          workspacesRootDir: root,
        }),
      ).rejects.toThrow('checksum mismatch');
      const osEnv = await prepareOpenTofuProviderEnv({
        provider: 'openstack',
        providerZipPath: osZip,
        workspacesRootDir: root,
        expectedSha256: sha(osBytes),
      });
      expect(await fs.readFile(osEnv.TF_CLI_CONFIG_FILE!, 'utf8')).toContain(
        `registry.opentofu.org/${OPENSTACK_PROVIDER_SOURCE}`,
      );

      const unpacked = path.join(root, 'unpacked', OPENSTACK_PROVIDER_LINUX_AMD64_SHA256);
      const exe = `terraform-provider-openstack_v${OPENSTACK_PROVIDER_VERSION}`;
      const bin = path.join(
        unpacked,
        `registry.opentofu.org/${OPENSTACK_PROVIDER_SOURCE}`,
        OPENSTACK_PROVIDER_VERSION,
        'linux_amd64',
        exe,
      );
      await fs.mkdir(path.dirname(bin), { recursive: true });
      await fs.writeFile(bin, 'bin', { mode: 0o555 });
      await fs.writeFile(
        path.join(unpacked, '.provider-ready.json'),
        JSON.stringify({
          sha256: OPENSTACK_PROVIDER_LINUX_AMD64_SHA256,
          version: OPENSTACK_PROVIDER_VERSION,
          platform: 'linux_amd64',
          executable: exe,
        }),
      );
      expect(
        (
          await prepareOpenTofuProviderEnv({
            provider: 'openstack',
            workspacesRootDir: root,
            unpackedMirrorRootDir: unpacked,
            providerZipPath: osZip,
          })
        ).TF_CLI_CONFIG_FILE,
      ).toContain(`tofu-openstack-unpacked-${OPENSTACK_PROVIDER_LINUX_AMD64_SHA256}.tfrc`);
      await fs.chmod(bin, 0o755);
      await expect(
        prepareOpenTofuProviderEnv({
          provider: 'openstack',
          workspacesRootDir: root,
          unpackedMirrorRootDir: unpacked,
          providerZipPath: osZip,
        }),
      ).rejects.toThrow('read-only');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // ── 5. PlatformIngressGateway & PLATFORM_PUBLIC_URL / Express Hardening ──
  it('forwards/retargets TCP via PlatformIngressGateway with refreshToken & SSRF block, and enforces PLATFORM_PUBLIC_URL & Express hardening', async () => {
    const getPort = () =>
      new Promise<number>((res, rej) => {
        const s = net.createServer().once('error', rej);
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close((e) => (e ? rej(e) : res(p)));
        });
      });
    const startEcho = async (pfx: string) => {
      const s = net.createServer((c) => c.on('data', (d) => c.write(`${pfx}:${d.toString('utf8')}`)));
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      return {
        port: (s.address() as net.AddressInfo).port,
        close: () => new Promise<void>((r) => s.close(() => r())),
      };
    };
    const sendTcp = (port: number, payload: string, keepOpen = false) =>
      new Promise<{ reply: string; socket: net.Socket }>((res, rej) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        const t = setTimeout(() => {
          sock.destroy();
          rej(new Error('timeout'));
        }, 3000);
        sock
          .once('connect', () => sock.write(payload))
          .once('data', (c) => {
            clearTimeout(t);
            if (!keepOpen) sock.end();
            res({ reply: c.toString('utf8'), socket: sock });
          })
          .once('error', (e) => {
            clearTimeout(t);
            rej(e);
          });
      });

    const [echoA, echoB, pubPort, p1, p2, p3] = await Promise.all([
      startEcho('A'),
      startEcho('B'),
      getPort(),
      getPort(),
      getPort(),
      getPort(),
    ]);
    const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };
    let maps: GatewayMappingSpec[] = [
      { id: 'm1', publicPort: pubPort, targetIp: '127.0.0.1', targetPort: echoA.port, protocol: 'tcp' },
    ];
    const gw = new PlatformIngressGateway({
      listenHost: '127.0.0.1',
      healthHost: '127.0.0.1',
      healthPort: 0,
      refreshToken: 'tok-123',
      syncIntervalMs: 60_000,
      allowLoopbackTargetsForTest: true,
      fetchActiveMappings: async () => maps,
      logger: silent,
    });
    const guarded = new PlatformIngressGateway({
      listenHost: '127.0.0.1',
      healthPort: null,
      syncIntervalMs: 60_000,
      logger: silent,
      fetchActiveMappings: async () => [
        { id: 'b1', publicPort: p1, targetIp: '127.0.0.1', targetPort: 22 },
        { id: 'b2', publicPort: p2, targetIp: '169.254.169.254', targetPort: 80 },
        { id: 'b3', publicPort: p3, targetIp: '10.37.129.10', targetPort: 2376 },
      ],
    });
    try {
      await gw.start();
      await guarded.start();
      expect(guarded.getActivePorts()).toEqual([]);
      const hp = gw.getHealthPort()!;
      expect(await (await fetch(`http://127.0.0.1:${hp}/healthz`)).json()).toMatchObject({
        status: 'ok',
        activeListeners: 1,
      });
      expect((await fetch(`http://127.0.0.1:${hp}/internal/refresh`, { method: 'POST' })).status).toBe(401);
      const c1 = await sendTcp(pubPort, 'hi', true);
      expect([c1.reply, gw.getStats().activeConnections]).toEqual(['A:hi', 1]);
      maps = [{ id: 'm2', publicPort: pubPort, targetIp: '127.0.0.1', targetPort: echoB.port }];
      expect(
        (
          await fetch(`http://127.0.0.1:${hp}/internal/refresh`, {
            method: 'POST',
            headers: { 'x-gateway-refresh-token': 'tok-123' },
          })
        ).status,
      ).toBe(200);
      const c2 = await sendTcp(pubPort, 'sw', true);
      expect(c2.reply).toBe('B:sw');
      await new Promise((r) => setTimeout(r, 50));
      expect(gw.getStats().activeConnections).toBe(1);
      c2.socket.destroy();
      c1.socket.destroy();
      maps = [];
      await gw.syncOnce();
      await expect(sendTcp(pubPort, 'x')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally {
      await gw.stop();
      await guarded.stop();
      await echoA.close();
      await echoB.close();
    }

    // PLATFORM_PUBLIC_URL derivation, CORS & PR #97 Express case-sensitive routing / trust-proxy hardening
    const PUB = 'https://10.211.55.2:8443';
    expect([
      normalizePlatformPublicUrl(`${PUB}/`),
      normalizePlatformPublicUrl('ftp://bad'),
      resolvePlatformPublicOrigin({ PLATFORM_PUBLIC_URL: `${PUB}/` }),
      resolvePlatformPublicHost({ PLATFORM_PUBLIC_URL: PUB }),
    ]).toEqual([PUB, null, PUB, '10.211.55.2']);
    expect([
      resolveOidcIssuer({ PLATFORM_PUBLIC_URL: `${PUB}/` }),
      resolveMcpPublicUrl({ PLATFORM_PUBLIC_URL: `${PUB}/` }),
      resolveOpenStackNoVncPublicBaseUrlFromEnv({ PLATFORM_PUBLIC_URL: PUB }),
      resolvePlatformPortMappingPublicHost(null, { PLATFORM_PUBLIC_URL: PUB }),
    ]).toEqual([`${PUB}/realms/cyber-range`, `${PUB}/mcp`, `${PUB}/vnc-proxy`, '10.211.55.2']);
    const osCfg = {
      authType: 'application_credential' as const,
      authUrl: 'http://10.0.0.10:5000/v3',
      projectId: 'p1',
      novncPublicBaseUrl: 'https://acc-vnc.example/vnc-proxy',
      platformIngressHost: '39.107.114.93',
    };
    expect(resolveOpenStackNoVncPublicBaseUrl({ providerConfig: osCfg }, { PLATFORM_PUBLIC_URL: PUB })).toBe(
      'https://acc-vnc.example/vnc-proxy',
    );
    expect(resolvePlatformPortMappingPublicHost(osCfg, { PLATFORM_PUBLIC_URL: PUB })).toBe('39.107.114.93');
    expect(resolveAllowedContainerWsOrigins({ headers: {} }, { PLATFORM_PUBLIC_URL: PUB }).has(PUB)).toBe(
      true,
    );
    expect([
      resolveNestCorsOrigin({ NODE_ENV: 'production' }),
      resolveNestCorsOrigin({ NODE_ENV: 'production', CORS_ORIGINS: '*', PLATFORM_PUBLIC_URL: PUB }),
      resolveAllowedCorsOrigins({
        PLATFORM_PUBLIC_URL: `${PUB}/`,
        CORS_ORIGINS: `https://extra.school.edu.cn, ${PUB}`,
      }),
    ]).toEqual([false, [PUB], ['https://extra.school.edu.cn', PUB]]);

    const settings = new Map<string, unknown>();
    const cors: any[] = [];
    const mockApp: any = {
      getHttpServer: () => undefined,
      set: (k: string, v: unknown) => {
        settings.set(k, v);
        return mockApp;
      },
      useBodyParser: jest.fn(),
      useGlobalPipes: jest.fn(),
      enableCors: (c: unknown) => cors.push(c),
    };
    configureApp(mockApp);
    expect([
      settings.get('case sensitive routing'),
      settings.get('trust proxy'),
      cors[0]?.credentials,
    ]).toEqual([true, ['loopback', 'linklocal', 'uniquelocal'], true]);
  });
});

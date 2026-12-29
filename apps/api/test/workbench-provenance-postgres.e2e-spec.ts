import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Prisma } from '@aliyun-cyber-range/database';
import { type INestApplication } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import http from 'supertest';

import type {
  CloudAccountContextCredentials,
  CloudAccountContextsService,
} from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { encryptPackedImageAssetConfig } from '../src/admin/packed-image-asset-config';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { PlatformImagesController } from '../src/admin/platform-images.controller';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { ScenariosController } from '../src/admin/scenarios.controller';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { CloudWorkspaceInterceptor } from '../src/auth/cloud-workspace.interceptor';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { listPlatformImageAssetsQuery } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { WorkbenchHomeController } from '../src/workbench/workbench-home.controller';
import { WorkbenchHomeService } from '../src/workbench/workbench-home.service';
import {
  applyTeachingAuthEnv,
  assertLocalTestDatabaseUrl,
  cleanupR12ImportData,
  createActiveDbKeycloakCheck,
  createTeachingKeycloakApp,
  createWorkspaceRoleGrant,
  seedTeachingWorkspaces,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const databaseUrl = process.env.R05_TEST_DATABASE_URL;
const scoped = <T>(fn: () => Promise<T>) => runInSystemCloudWorkspaceScope(fn);

(databaseUrl ? describe : describe.skip)(
  'R0.5 workbench provenance, async write chains & creator migration on PostgreSQL',
  () => {
    let db: PrismaService, app: INestApplication, prefix: string, restoreEnv: () => void;
    let singles: SingleInstancesService,
      ranges: RangeInstancesService,
      templates: RangeTemplatesService,
      images: ImageCatalogService;
    const issuer = 'http://r05-isolated.invalid/realms/test';
    const id = (n: string) => `${prefix}-${n}`;
    const resScope = <T>(fn: () => Promise<T>) =>
      runInCloudWorkspace(
        { cloudWorkspaceId: id('space-b'), provider: 'alibaba_cloud', accountUid: id('account-b') },
        fn,
      );
    const actor = () => ({
      id: id('author'),
      username: id('author'),
      role: 'user' as const,
      rbacMode: 'enforce' as const,
      permissions: ['range.template.private.read', 'range.image.private.read'],
    });
    const flatSingles = (r: Awaited<ReturnType<SingleInstancesService['list']>>) => [
      ...r.standaloneInstances,
      ...r.batches.flatMap((b) => b.instances),
    ];
    const rGet = (p: string, who = 'author') =>
      http(app.getHttpServer()).get(p).set('authorization', `Bearer ${who}.fixture.signature`);
    const getHome = (who = 'author', view?: string, ws?: string) => {
      const r = rGet(`/admin/workbench/home${view ? `?instanceView=${view}` : ''}`, who);
      return ws ? r.set('x-cloud-workspace-id', id(ws)) : r;
    };
    const getInstPage = (who = 'admin', page = '1', ws?: string, view?: string) => {
      const r = rGet('/admin/workbench/instances', who).query({
        page,
        ...(view ? { instanceView: view } : {}),
      });
      return ws ? r.set('x-cloud-workspace-id', id(ws)) : r;
    };
    const mkInst = (n: string, d: Record<string, unknown> = {}) =>
      db.rangeInstance.create({
        data: {
          id: id(n),
          cloudWorkspaceId: id('space-b'),
          name: n,
          ownerUserId: id('author'),
          creatorUserId: id('author'),
          createdBy: 'admin',
          status: 'running',
          instanceMode: 'single',
          runtimeCredentials: { password: 'secret-runtime' },
          accessEntry: { secret: 'secret-entry' },
          resourceSummary: { cloudKey: 'secret-cloudkey' },
          ...d,
        } as any,
      });
    const mkTpl = (n: string, d: Record<string, unknown> = {}) =>
      db.rangeTemplate.create({
        data: {
          id: id(n),
          name: n,
          cloudWorkspaceId: id('space-b'),
          ownerUserId: id('author'),
          creatorUserId: id('author'),
          createdBy: 'admin',
          slug: id(n),
          version: '1',
          modulePathOrRef: 'modules/test',
          variableSchema: {},
          outputSchema: {},
          topologyGraph: { secret: 'secret-topology' },
          ...d,
        } as any,
      });
    const mkImg = (n: string, d: Record<string, unknown> = {}) =>
      db.platformImageAsset.create({
        data: {
          id: id(n),
          cloudWorkspaceId: id('space-b'),
          creatorUserId: id('author'),
          ownerUserId: id('author'),
          regionId: 'cn-test',
          accountScopeKey: id('account-b'),
          sourceScope: 'custom',
          imageId: id(n),
          displayName: n,
          defaultPassword: 'secret-image-password',
          ...d,
        } as any,
      });
    const grantCustom = (n: string, permissions: string[], ws: string, user = 'author') =>
      createWorkspaceRoleGrant(db, {
        roleId: id(`role-${n}`),
        grantId: id(`grant-${n}`),
        userId: id(user),
        workspaceId: id(ws),
        permissions,
      });

    beforeAll(async () => {
      assertLocalTestDatabaseUrl(databaseUrl!, 'R0.5 workbench test');
      restoreEnv = applyTeachingAuthEnv({
        issuer,
        extra: { CLOUD_CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32) },
      });
      db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
      const access = new PlatformAccessService(db);
      await access.ensurePresetRoles();
      const cfg = {
        getAccountContext: async () => ({
          provider: 'alibaba_cloud',
          accountUid: id('account-b'),
          defaultRegion: 'cn-test',
          accountUidResolved: false,
        }),
      };
      singles = new SingleInstancesService(
        db,
        cfg as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      templates = new RangeTemplatesService(db);
      ranges = new RangeInstancesService(db, templates, cfg as never, {} as never, {} as never);
      images = new ImageCatalogService(db, cfg as never);
      ({ app } = await createTeachingKeycloakApp({
        db,
        access,
        issuer: () => issuer,
        id,
        configure: false,
        controllers: [
          WorkbenchHomeController,
          TeachingController,
          SingleInstancesController,
          PlatformImagesController,
          ScenariosController,
        ],
        providers: [
          CloudWorkspacesService,
          WorkbenchHomeService,
          TeachingClassService,
          { provide: APP_INTERCEPTOR, useClass: CloudWorkspaceInterceptor },
          { provide: SingleInstancesService, useValue: singles },
          { provide: ImageCatalogService, useValue: images },
          { provide: RangeTemplatesService, useValue: templates },
          { provide: OperationControlService, useValue: {} },
          { provide: SingleInstanceNetworkService, useValue: {} },
        ],
        confirmActive: await createActiveDbKeycloakCheck(db),
      }));
    });

    beforeEach(async () =>
      scoped(async () => {
        prefix = `r05-${randomUUID().slice(0, 12)}`;
        await seedTeachingWorkspaces(db, id, ['a', 'b']);
        const ctx = await db.cloudAccountContext.create({
          data: {
            id: id('context-b'),
            cloudWorkspaceId: id('space-b'),
            displayName: 'B',
            provider: 'alibaba_cloud',
            accountUid: id('account-b'),
            regionId: 'cn-test',
            zoneId: 'cn-test-a',
            accessKeyId: '',
            accessKeySecret: '',
            imageImportBucket: '',
            status: 'ready',
          },
        });
        await db.cloudWorkspace.update({
          where: { id: id('space-b') },
          data: { activeCloudAccountContextId: ctx.id },
        });
        for (const n of ['author', 'admin', 'teacher', 'other']) {
          await db.platformUser.create({
            data: {
              id: id(n),
              username: id(n),
              loginUsername: id(n),
              passwordHash: '',
              oidcIssuer: issuer,
              oidcSubject: id(`subject-${n}`),
              cloudWorkspaceId: id('space-b'),
              selectedCloudWorkspaceId: id('space-b'),
              role: n === 'author' ? 'admin' : 'user',
            },
          });
          await db.workspaceMembership.create({
            data: {
              id: id(`member-${n}`),
              userId: id(n),
              cloudWorkspaceId: id('space-b'),
              source: 'fixture',
            },
          });
          if (n !== 'other')
            await db.userRoleAssignment.create({
              data: {
                id: id(`grant-${n}`),
                userId: id(n),
                roleId:
                  n === 'admin'
                    ? 'role-platform-admin'
                    : n === 'teacher'
                      ? 'role-teacher'
                      : 'role-range-author',
                scopeType: n === 'admin' ? 'platform' : 'workspace',
                scopeId: n === 'admin' ? '' : id('space-b'),
              },
            });
        }
      }),
    );

    afterEach(async () => {
      jest.restoreAllMocks();
      await scoped(async () => {
        const ws = { cloudWorkspaceId: { in: [id('space-a'), id('space-b')] } };
        await db.billingLedgerResource.deleteMany({ where: ws });
        await db.packedImageArtifact.deleteMany({ where: ws });
        await db.imageImportJob.deleteMany({ where: ws });
        await db.rangeInstance.deleteMany({ where: ws });
        await db.rangeTemplate.updateMany({
          where: ws,
          data: { currentDraftVersionId: null, currentPublishedVersionId: null },
        });
        await db.rangeTemplateVersion.deleteMany({ where: ws });
        await db.rangeTemplate.deleteMany({ where: ws });
        await db.platformImageAsset.deleteMany({ where: ws });
        await db.cloudImageSnapshot.deleteMany({ where: ws });
        await db.cloudAccountContext.deleteMany({ where: { id: { startsWith: prefix } } });
        await cleanupR12ImportData(db, prefix);
      });
    });

    afterAll(async () => {
      await app?.close();
      await db?.$disconnect();
      restoreEnv?.();
    });

    it('enforces proven creator/ownership, safe DTOs, running/current/published splits, exact target filtering & bounded totals', async () => {
      await scoped(async () => {
        await mkInst('running');
        await mkInst('stopped', { powerControl: { version: 1, state: 'economical_stopped' } });
        await mkInst('starting', { powerControl: { version: 1, state: 'running', phase: 'starting' } });
        await mkInst('old-admin', { creatorUserId: null, ownerUserId: null });
        await mkInst('other-creator', { creatorUserId: id('other') });
        await mkInst('other-owner', { ownerUserId: id('other') });
        await mkInst('history', { status: 'destroyed' });
        await mkInst('outside', { cloudWorkspaceId: id('space-a'), ownerUserId: null });
        await mkImg('mine-image');
        await mkImg('unproven-image', { creatorUserId: null, ownerUserId: null });
        await mkImg('other-region', { regionId: 'cn-other' });
        await mkTpl('mine-template');
        await mkTpl('unknown-template', { creatorUserId: null, ownerUserId: null });
        await db.cloudImageSnapshot.create({
          data: {
            id: id('pub-src'),
            cloudWorkspaceId: id('space-b'),
            accountScopeKey: id('account-b'),
            regionId: 'cn-test',
            scope: 'custom',
            imageId: id('pub-src'),
            sourceImageName: '来源',
            lastSyncedAt: new Date(),
            isAvailable: true,
          },
        });
        await mkImg('published-by-me', {
          ownerUserId: id('other'),
          visibility: 'platform',
          sourceSnapshotId: id('pub-src'),
        });
        const pubT = await mkTpl('published-topology', { ownerUserId: id('other'), visibility: 'platform' });
        const pubV = await db.rangeTemplateVersion.create({
          data: {
            id: id('pub-v'),
            cloudWorkspaceId: id('space-b'),
            templateId: pubT.id,
            version: 'p1',
            status: 'published',
            modulePathOrRef: 'modules/test',
            variableSchema: {},
            outputSchema: {},
          },
        });
        await db.rangeTemplate.update({
          where: { id: pubT.id },
          data: { currentPublishedVersionId: pubV.id },
        });
      });
      const runRes = await getHome().expect(200);
      expect(runRes.headers['cache-control']).toBe('private, no-store');
      expect(runRes.body.instances).toMatchObject({
        total: 1,
        items: [expect.objectContaining({ name: 'running' })],
      });
      expect(runRes.body.images.items.map((r: any) => r.name).sort()).toEqual([
        'mine-image',
        'published-by-me',
      ]);
      expect(runRes.body.templates.items.map((r: any) => r.name).sort()).toEqual([
        'mine-template',
        'published-topology',
      ]);
      expect(JSON.stringify(runRes.body)).not.toMatch(
        /secret-|password|accessEntry|runtimeCredentials|topologyGraph|cloudKey|ownerUserId/,
      );
      const curRes = await getHome('author', 'current').expect(200);
      expect(curRes.body.instances.total).toBe(3);
      expect((await getInstPage('author', '1', undefined, 'current').expect(200)).body).toEqual(
        curRes.body.instances,
      );
      await getInstPage('author', '2', undefined, 'current').expect(403);
      await getInstPage('author', '1', 'space-a', 'current').expect(403);
      await getHome('author', 'invalid').expect(400);

      // Exact target filtering before client pagination & bounding to 6 items
      await scoped(async () => {
        await mkInst('old-target', { createdAt: new Date('2020-01-01T00:00:00Z') });
        await mkImg('old-asset', { createdAt: new Date('2020-01-01T00:00:00Z') });
        for (let i = 0; i < 21; i++) {
          await mkInst(`newer-${i}`, { createdAt: new Date('2030-01-01T00:00:00Z') });
          await mkImg(`newer-a-${i}`, { createdAt: new Date('2030-01-01T00:00:00Z') });
        }
        await mkInst('priv-target', { ownerUserId: id('other') });
        await mkImg('priv-asset', { ownerUserId: id('other') });
      });
      expect((await getHome().expect(200)).body.instances.items).toHaveLength(6);
      expect(
        flatSingles(
          (await rGet(`/admin/instances?creator=me&instanceId=${id('old-target')}`).expect(200)).body,
        ).map((r) => r.id),
      ).toEqual([id('old-target')]);
      expect(
        (
          await rGet(`/admin/platform-images?view=mine&creator=me&assetId=${id('old-asset')}`).expect(200)
        ).body.items.map((r: { id: string }) => r.id),
      ).toEqual([id('old-asset')]);
      expect(
        flatSingles(
          (await rGet(`/admin/instances?creator=me&instanceId=${id('priv-target')}`).expect(200)).body,
        ),
      ).toEqual([]);
      expect(
        (await rGet(`/admin/platform-images?view=mine&creator=me&assetId=${id('priv-asset')}`).expect(200))
          .body.items,
      ).toEqual([]);
      await rGet(`/admin/instances?creator=me&instanceId=${id('old-target')}`)
        .set('x-cloud-workspace-id', id('space-a'))
        .expect(403);

      // Active/history split with single + range + failedCreates
      await scoped(() => db.rangeInstance.deleteMany({ where: { id: { startsWith: prefix } } }));
      await scoped(async () => {
        for (const m of ['single', 'range']) {
          for (const st of ['running', 'pending_create', 'create_failed', 'destroy_failed', 'destroyed'])
            await mkInst(`${m}-${st}`, { instanceMode: m, status: st });
          await mkInst(`${m}-stopped`, {
            instanceMode: m,
            powerControl: { version: 1, state: 'economical_stopped' },
          });
          await mkInst(`${m}-starting`, {
            instanceMode: m,
            powerControl: { version: 1, state: 'running', phase: 'starting' },
          });
        }
        await mkInst('legacy-fb', { ownerUserId: null, createdBy: id('author') });
      });
      const lists = await resScope(async () => ({
        active: [
          ...flatSingles(await singles.list(actor(), 'active', undefined, { creator: 'me' })),
          ...(await ranges.list(actor(), 'active', undefined, { creator: 'me' })),
        ],
        history: [
          ...flatSingles(await singles.list(actor(), 'history', undefined, { creator: 'me' })),
          ...(await ranges.list(actor(), 'history', undefined, { creator: 'me' })),
        ],
      }));
      expect(lists.active.some((r) => r.name === 'legacy-fb')).toBe(true);
      expect((await getHome('author', 'current').expect(200)).body.instances.total).toBe(12);
      expect((await getHome().expect(200)).body.instances.total).toBe(2);
    });

    it('paginates admin running instances & published catalogs, enforces RBAC sections, teaching scopes & error isolation', async () => {
      const base = new Date('2026-11-30T10:00:00Z').valueOf();
      await scoped(async () => {
        for (let i = 0; i < 11; i++)
          await mkInst(`run-${String(i).padStart(2, '0')}`, {
            creatorUserId: i === 0 ? null : id('other'),
            ownerUserId: id('author'),
            instanceMode: i % 2 === 0 ? 'single' : 'range',
            createdAt: new Date(base + Math.min(i, 9) * 1000),
          });
        await mkInst('fail-other', { status: 'destroy_failed', ownerUserId: id('other') });
        await mkInst('out-run', { cloudWorkspaceId: id('space-a'), ownerUserId: null, creatorUserId: null });
        await mkImg('priv-other');
        await mkImg('priv-mine', { ownerUserId: id('admin'), creatorUserId: null });
        await mkImg('plat-other', { visibility: 'platform', description: '公开简介' });
        const pt = await mkTpl('pub-tpl', { visibility: 'platform', description: '拓扑简介' });
        const pv = await db.rangeTemplateVersion.create({
          data: {
            id: id('adm-v'),
            cloudWorkspaceId: id('space-b'),
            templateId: pt.id,
            version: '1',
            status: 'published',
            modulePathOrRef: 'modules/test',
            variableSchema: {},
            outputSchema: {},
          },
        });
        await db.rangeTemplate.update({ where: { id: pt.id }, data: { currentPublishedVersionId: pv.id } });
      });
      const adm = (await getHome('admin').expect(200)).body;
      expect(adm.instances).toBeNull();
      expect(adm.exceptions).toMatchObject({
        total: 1,
        items: [expect.objectContaining({ name: 'fail-other' })],
      });
      expect(adm.images.total).toBe(2);
      expect(adm.templates.total).toBe(1);
      const p1 = (await getInstPage().expect(200)).body;
      expect(p1).toMatchObject({ total: 11, page: 1 });
      expect(p1.items).toHaveLength(10);
      expect((await getInstPage('admin', '20').expect(200)).body).toMatchObject({
        page: 2,
        total: 11,
        items: [expect.objectContaining({ name: 'run-00' })],
      });
      await getInstPage('admin', '1', 'space-a').expect(409);
      await getInstPage('author').expect(403);
      await getInstPage('admin', '0').expect(400);

      // Failed section explicit + unconfigured image catalog message + DB error redaction
      const spy = jest.spyOn(db.rangeTemplate, 'findMany').mockRejectedValueOnce(new Error('secret-db-pass'));
      try {
        const f = (await getHome().expect(200)).body;
        expect(f.templates).toEqual({
          items: [],
          total: null,
          error: { code: 'section_unavailable', message: '暂时无法读取，请重试。' },
        });
        expect(JSON.stringify(f)).not.toContain('secret-db-pass');
      } finally {
        spy.mockRestore();
      }
      await scoped(() =>
        db.cloudWorkspace.update({
          where: { id: id('space-b') },
          data: { activeCloudAccountContextId: null },
        }),
      );
      expect((await getHome('admin').expect(200)).body.images.error.code).toBe('image_catalog_unconfigured');
      expect((await getHome('author').expect(200)).body.images.error.code).toBe('image_catalog_unconfigured');

      // Cross-workspace permission non-union, instance-only, operator exceptions, teacher & teaching_admin & class-scoped
      await scoped(async () => {
        await db.rangeTemplate.updateMany({
          where: { cloudWorkspaceId: id('space-b') },
          data: { currentPublishedVersionId: null },
        });
        await db.rangeTemplateVersion.deleteMany({ where: { cloudWorkspaceId: id('space-b') } });
        await db.rangeTemplate.deleteMany({ where: { cloudWorkspaceId: id('space-b') } });
        await mkTpl('priv-b');
        await db.userRoleAssignment.delete({ where: { id: id('grant-author') } });
        await grantCustom(
          'aw',
          [
            'module.workbench.access',
            'module.range.access',
            'range.template.read',
            'range.template.private.read',
            'range.template.write',
          ],
          'space-a',
        );
        await grantCustom(
          'br',
          [
            'module.workbench.access',
            'module.range.access',
            'range.template.read',
            'range.image.read',
            'range.image.private.read',
          ],
          'space-b',
        );
      });
      expect((await getHome().expect(200)).body.templates.total).toBe(0);
      await getHome('author', undefined, 'space-a').expect(403);
      await scoped(async () => {
        await db.userRoleAssignment.deleteMany({ where: { userId: id('author') } });
        await grantCustom(
          'op',
          [
            'module.workbench.access',
            'module.range.access',
            'range.instance.read',
            'range.instance.read_all',
            'range.instance.control',
          ],
          'space-b',
        );
        await mkInst('own-fail', { status: 'create_failed', creatorUserId: id('other') });
      });
      expect(
        (await getHome().expect(200)).body.exceptions.items.map((r: { name: string }) => r.name),
      ).toEqual(['own-fail']);

      await scoped(async () => {
        await db.teachingClass.create({
          data: {
            id: id('mine-c'),
            name: 'mine-c',
            cloudWorkspaceId: id('space-b'),
            createdByUserId: id('teacher'),
            expiresAt: new Date('2030-01-01'),
            teachers: { create: { userId: id('teacher') } },
          },
        });
        await db.teachingClass.create({
          data: {
            id: id('other-c'),
            name: 'other-c',
            cloudWorkspaceId: id('space-b'),
            createdByUserId: id('other'),
            expiresAt: new Date('2030-01-01'),
          },
        });
      });
      expect(
        (await getHome('teacher').expect(200)).body.classes.items.map((c: { id: string }) => c.id),
      ).toEqual([id('mine-c')]);
      await scoped(() =>
        db.userRoleAssignment.update({
          where: { id: id('grant-teacher') },
          data: { roleId: 'role-teaching-admin' },
        }),
      );
      expect((await getHome('teacher').expect(200)).body.classes.total).toBe(2);
      await scoped(() =>
        db.userRoleAssignment.update({
          where: { id: id('grant-teacher') },
          data: { roleId: 'role-teacher', scopeType: 'class', scopeId: id('mine-c') },
        }),
      );
      expect((await getHome('teacher').expect(200)).body.classes.total).toBe(1);
      await db.classTeacher.delete({
        where: { classId_userId: { classId: id('mine-c'), userId: id('teacher') } },
      });
      await getHome('teacher').expect(403);
    });

    it.each([
      ['import', 'known'],
      ['import', 'legacy-null'],
      ['pack', 'known'],
      ['pack', 'legacy-null'],
    ] as const)('async %s refresh preserves frozen %s creator without claiming owner', async (kind, mode) => {
      const ctx: CloudAccountContextCredentials = {
        id: id('context-b'),
        provider: 'alibaba_cloud',
        accountUid: id('account-b'),
        regionId: 'cn-test',
        zoneId: 'cn-test-a',
        accessKeyId: 'syn-k',
        accessKeySecret: 'syn-s',
        imageImportBucket: 'syn-b',
        status: 'ready',
      };
      let available = false;
      let imgTags: Record<string, string> = {};
      const actions: string[] = [];
      const mkTags = (v: Record<string, string>) => ({
        Tag: Object.entries(v).map(([TagKey, TagValue]) => ({ TagKey, TagValue })),
      });
      await scoped(() =>
        db.rangeInstance.create({
          data: {
            id: id('src'),
            name: 'src',
            cloudWorkspaceId: id('space-b'),
            ownerUserId: id('other'),
            creatorUserId: id('other'),
            createdBy: id('other'),
            instanceMode: 'single',
            status: 'running',
          },
        }),
      );
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (inp) => {
        const a = new URL(String(inp)).searchParams.get('Action') ?? 'bad';
        actions.push(a);
        if (a === 'DescribeImages')
          return new Response(
            JSON.stringify({
              TotalCount: 1,
              Images: {
                Image: [
                  {
                    ImageId: `m-${prefix}`,
                    ImageName: 'P',
                    Status: available ? 'Available' : 'Creating',
                    Tags: mkTags(imgTags),
                    DiskDeviceMappings: {
                      DiskDeviceMapping: available ? [{ SnapshotId: `s-${prefix}` }] : [],
                    },
                  },
                ],
              },
            }),
          );
        if (a === 'DescribeSnapshots')
          return new Response(
            JSON.stringify({
              TotalCount: 1,
              Snapshots: {
                Snapshot: [
                  {
                    SnapshotId: `s-${prefix}`,
                    RegionId: ctx.regionId,
                    SourceDiskId: 'd-src',
                    CreationTime: new Date().toISOString(),
                    Usage: 'image',
                    Tags: mkTags({}),
                  },
                ],
              },
            }),
          );
        if (a === 'TagResources') return new Response(JSON.stringify({ RequestId: 'ok' }));
        throw new Error(`Unexpected ${a}`);
      });
      await runInCloudWorkspace(
        {
          cloudWorkspaceId: id('space-b'),
          provider: 'alibaba_cloud',
          accountUid: id('account-b'),
          actorUserId: id('teacher'),
        },
        async () => {
          const creatorUserId = mode === 'known' ? id('admin') : null;
          const creds = {
            getCredentials: jest.fn(async () => ctx),
          } as unknown as CloudAccountContextsService;
          const imps = new ImageImportsService(db, creds),
            pcks = new PackedImagesService(db, creds);
          let refresh: () => Promise<unknown>;
          if (kind === 'import') {
            await db.imageImportJob.create({
              data: {
                id: id('job'),
                creatorUserId,
                ownerUserId: id('other'),
                cloudAccountContextId: ctx.id,
                cloudAccountUid: ctx.accountUid,
                regionId: ctx.regionId,
                imageImportBucket: ctx.imageImportBucket,
                displayName: 'Imp',
                osType: 'linux',
                architecture: 'x86_64',
                bootMode: 'BIOS',
                imageFormat: 'qcow2',
                systemDiskSize: 40,
                sourceFileName: 'f.qcow2',
                sourceContentType: 'application/octet-stream',
                sourceSizeBytes: '4096',
                objectKey: id('obj'),
                uploadExpiresAt: new Date(Date.now() + 1800_000),
                uploadCompletedAt: new Date(),
                status: 'importing',
                imageId: `m-${prefix}`,
              },
            });
            imgTags = {
              CreatedBy: 'cyber-range-platform',
              PlatformImageImportJobId: id('job'),
              CyberRangeOwnerUserId: id('other'),
              CyberRangeCloudContextId: ctx.id,
            };
            refresh = () => imps.refreshImport(id('job'));
          } else {
            const ident = {
              id: id('job'),
              cloudProvider: 'alibaba_cloud' as const,
              cloudWorkspaceId: id('space-b'),
              cloudAccountContextId: ctx.id,
              cloudAccountUid: ctx.accountUid,
              regionId: ctx.regionId,
              ownerUserId: id('other'),
              sourceRangeInstanceId: id('src'),
              sourceHostKey: 'host',
              sourceInstanceId: 'i-src',
              sourceDiskIds: ['d-src'],
            };
            await db.packedImageArtifact.create({
              data: {
                ...ident,
                creatorUserId,
                assetConfigCiphertext: encryptPackedImageAssetConfig(ident, {
                  displayName: 'Pack',
                  defaultHostName: 'pack-h',
                  defaultPassword: null,
                  description: null,
                }),
              },
            });
            await db.packedImageArtifact.update({
              where: { id: id('job') },
              data: { imageId: `m-${prefix}`, status: 'creating' },
            });
            imgTags = {
              CreatedBy: 'cyber-range-platform',
              PlatformPackedImageArtifactId: id('job'),
              PlatformImageOrigin: 'instance_pack',
              PlatformUserId: id('other'),
            };
            refresh = () => pcks.refresh(id('job'));
          }
          expect(await refresh()).toMatchObject({
            errorMessage: null,
            platformImageAssetId: expect.any(String),
          });
          const [first] = await listPlatformImageAssetsQuery(db, { imageId: `m-${prefix}` });
          expect(first).toMatchObject({ creatorUserId, ownerUserId: id('other'), enabled: false });
          available = true;
          await refresh();
          const [done] = await listPlatformImageAssetsQuery(db, { imageId: `m-${prefix}` });
          expect(done).toMatchObject({
            id: first.id,
            creatorUserId,
            ownerUserId: id('other'),
            enabled: true,
          });
          for (const preserveExisting of [true, false]) {
            expect(
              await collectPlatformImageAssetQuery(db, {
                snapshotId: done.sourceSnapshotId!,
                displayName: done.displayName,
                creatorUserId: id('teacher'),
                ownerUserId: id('other'),
                preserveExisting,
              }),
            ).toMatchObject({ id: first.id, creatorUserId, ownerUserId: id('other') });
          }
          expect(
            actions.some((a) => ['CreateImage', 'ImportImage', 'DeleteImage', 'DeleteSnapshot'].includes(a)),
          ).toBe(false);
        },
      );
    });

    it('migrates creatorUserId immutability trigger across all 6 provenance tables without rewriting legacy rows', async () => {
      const models = [
        'PlatformImageAsset',
        'RangeTemplate',
        'RangeInstance',
        'ImageImportJob',
        'PackedImageArtifact',
        'SingleInstanceBatch',
      ] as const;
      const schema = `r05_prov_${randomUUID().replace(/-/g, '')}`;
      const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
      const jsonFields = new Set(['variableSchema', 'outputSchema', 'sourceDiskIds']);
      const createdAt = new Date('2026-07-01T00:00:00.000Z');
      const run = <T>(w: (tx: Prisma.TransactionClient) => Promise<T>) =>
        scoped(() =>
          db.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${q(schema)}`);
            return w(tx);
          }),
        );
      const insert = async (
        tx: Prisma.TransactionClient,
        model: (typeof models)[number],
        rowId: string,
        creator?: string,
      ) => {
        const base: Record<(typeof models)[number], Record<string, unknown>> = {
          SingleInstanceBatch: {
            name: '批次',
            createdBy: 'admin',
            platformImageAssetId: 'a',
            imageId: 'i',
            imageDisplayName: 'i',
            cpu: 1,
            memory: 2,
            systemDiskSize: 40,
            quantity: 2,
          },
          PlatformImageAsset: {
            accountScopeKey: 'acc',
            regionId: 'cn-hz',
            sourceScope: 'custom',
            imageId: `m-${rowId}`,
            displayName: 'Orig',
          },
          RangeTemplate: {
            name: 'Orig',
            createdBy: 'admin',
            slug: rowId,
            version: 'v1',
            modulePathOrRef: 'fix',
            variableSchema: '{}',
            outputSchema: '{}',
          },
          RangeInstance: { name: 'Orig', createdBy: 'admin' },
          ImageImportJob: {
            cloudAccountContextId: 'c',
            displayName: 'Orig',
            osType: 'linux',
            architecture: 'x86_64',
            bootMode: 'BIOS',
            imageFormat: 'qcow2',
            systemDiskSize: 40,
            sourceFileName: 'f.qcow2',
            sourceContentType: 'application/octet-stream',
            sourceSizeBytes: '4096',
            objectKey: rowId,
            uploadExpiresAt: new Date('2099-01-01'),
          },
          PackedImageArtifact: {
            cloudAccountContextId: 'c',
            cloudAccountUid: 'acc',
            regionId: 'cn-hz',
            sourceRangeInstanceId: 's',
            sourceHostKey: 'h',
            sourceInstanceId: 'i',
            sourceDiskIds: '["d"]',
          },
        };
        const data = {
          id: rowId,
          cloudWorkspaceId: 'ws',
          ownerUserId: 'own',
          createdAt,
          updatedAt: createdAt,
          ...base[model],
          ...(creator === undefined ? {} : { creatorUserId: creator }),
        };
        const fs = Object.keys(data);
        await tx.$executeRawUnsafe(
          `INSERT INTO ${q(model)} (${fs.map(q).join(', ')}) VALUES (${fs.map((f, i) => `$${i + 1}${jsonFields.has(f) ? '::jsonb' : ''}`).join(', ')})`,
          ...Object.values(data),
        );
      };
      const [{ src }] = await scoped(() =>
        db.$queryRawUnsafe<Array<{ src: string }>>('SELECT current_schema() AS "src"'),
      );
      await scoped(() => db.$executeRawUnsafe(`CREATE SCHEMA ${q(schema)}`));
      try {
        await run(async (tx) => {
          for (const m of models) {
            await tx.$executeRawUnsafe(
              `CREATE TABLE ${q(m)} (LIKE ${q(src)}.${q(m)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
            );
            await tx.$executeRawUnsafe(`ALTER TABLE ${q(m)} DROP COLUMN "creatorUserId"`);
            await insert(tx, m, 'legacy');
          }
          const mig = readFileSync(
            resolve(
              __dirname,
              '../../../packages/database/prisma/migrations/20261115030000_resource_creator_provenance/migration.sql',
            ),
            'utf8',
          );
          const fs = mig.indexOf('CREATE FUNCTION '),
            fe = mig.indexOf('$$;', fs) + 3;
          for (const s of mig
            .slice(0, fs)
            .replace(/^--.*$/gm, '')
            .split(';')
            .filter((v) => v.trim()))
            await tx.$executeRawUnsafe(s);
          await tx.$executeRawUnsafe(mig.slice(fs, fe));
          for (const s of mig
            .slice(fe)
            .replace(/^--.*$/gm, '')
            .split(';')
            .filter((v) => v.trim()))
            await tx.$executeRawUnsafe(s);
          const bMig = readFileSync(
            resolve(
              __dirname,
              '../../../packages/database/prisma/migrations/20261120010000_single_batch_creator/migration.sql',
            ),
            'utf8',
          );
          for (const s of bMig.split(';').filter((v) => v.trim())) await tx.$executeRawUnsafe(s);
          for (const m of models) await insert(tx, m, 'new', 'init');
        });
        for (const m of models) {
          const [leg] = await run((tx) =>
            tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${q(m)} WHERE id = 'legacy'`),
          );
          expect(leg).toMatchObject({ creatorUserId: null, ownerUserId: 'own' });
          await expect(
            run((tx) =>
              tx.$executeRawUnsafe(`UPDATE ${q(m)} SET "creatorUserId" = 'later' WHERE id = 'legacy'`),
            ),
          ).rejects.toThrow('Resource creator identity is immutable');
          await run((tx) =>
            tx.$executeRawUnsafe(
              `UPDATE ${q(m)} SET "updatedAt" = NOW(), "creatorUserId" = 'init' WHERE id = 'new'`,
            ),
          );
          await expect(
            run((tx) =>
              tx.$executeRawUnsafe(`UPDATE ${q(m)} SET "creatorUserId" = 'later' WHERE id = 'new'`),
            ),
          ).rejects.toThrow('Resource creator identity is immutable');
          await expect(
            run((tx) => tx.$executeRawUnsafe(`UPDATE ${q(m)} SET "creatorUserId" = NULL WHERE id = 'new'`)),
          ).rejects.toThrow('Resource creator identity is immutable');
        }
      } finally {
        await scoped(() => db.$executeRawUnsafe(`DROP SCHEMA ${q(schema)} CASCADE`));
      }
    });
  },
);

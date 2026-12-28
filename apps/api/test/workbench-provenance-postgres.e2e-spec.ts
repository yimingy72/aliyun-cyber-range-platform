import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { ADMIN_REPOSITORY } from '../src/admin/admin.repository';
import type { CloudAccountContextCredentials, CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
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
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingController } from '../src/teaching/teaching.controller';
import { WorkbenchHomeController } from '../src/workbench/workbench-home.controller';
import { WorkbenchHomeService } from '../src/workbench/workbench-home.service';
import type { Prisma } from '@aliyun-cyber-range/database';
import { type INestApplication, UnauthorizedException } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import http from 'supertest';

describe('r05-workbench-home-postgres', () => {
const databaseUrl = process.env.R05_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)('R0.5 actual PostgreSQL workbench provenance and HTTP scope', () => {
  let db: PrismaService, app: INestApplication, prefix: string;
  let singles: SingleInstancesService, ranges: RangeInstancesService, templates: RangeTemplatesService, images: ImageCatalogService;
  const env = { ...process.env };
  const issuer = 'http://r05-isolated.invalid/realms/test';
  const id = (name: string) => `${prefix}-${name}`;
  const scoped = <T>(fn: () => Promise<T>) => runInSystemCloudWorkspaceScope(fn);
  const resourceScope = <T>(fn: () => Promise<T>) => runInCloudWorkspace({ cloudWorkspaceId: id('space-b'), provider: 'alibaba_cloud', accountUid: id('account-b') }, fn);
  const actor = () => ({ id: id('author'), username: id('author'), role: 'user' as const, rbacMode: 'enforce' as const,
    permissions: ['range.template.private.read', 'range.image.private.read'] });
  const flattenSingles = (result: Awaited<ReturnType<SingleInstancesService['list']>>) => [...result.standaloneInstances, ...result.batches.flatMap(batch => batch.instances)];
  const resourceGet = (path: string) => http(app.getHttpServer()).get(path).set('authorization', 'Bearer author.fixture.signature');
  const get = (name = 'author', view?: string, workspace?: string) => {
    const request = http(app.getHttpServer()).get(`/admin/workbench/home${view ? `?instanceView=${view}` : ''}`)
      .set('authorization', `Bearer ${name}.fixture.signature`);
    return workspace ? request.set('x-cloud-workspace-id', id(workspace)) : request;
  };
  const getInstancePage = (name = 'admin', page = '1', workspace?: string, instanceView?: string) => {
    const request = http(app.getHttpServer()).get('/admin/workbench/instances').query({ page, ...(instanceView ? { instanceView } : {}) })
      .set('authorization', `Bearer ${name}.fixture.signature`);
    return workspace ? request.set('x-cloud-workspace-id', id(workspace)) : request;
  };
  const instance = async (name: string, data: Record<string, unknown> = {}) => db.rangeInstance.create({ data: {
    id: id(name), cloudWorkspaceId: id('space-b'), name, ownerUserId: id('author'), creatorUserId: id('author'), createdBy: 'admin',
    status: 'running', instanceMode: 'single', runtimeCredentials: { password: 'secret-runtime' }, accessEntry: { secret: 'secret-entry' },
    resourceSummary: { cloudKey: 'secret-cloudkey' }, ...data,
  } as any });
  const template = async (name: string, data: Record<string, unknown> = {}) => db.rangeTemplate.create({ data: {
    id: id(name), name, cloudWorkspaceId: id('space-b'), ownerUserId: id('author'), creatorUserId: id('author'), createdBy: 'admin',
    slug: id(name), version: '1', modulePathOrRef: 'modules/test', variableSchema: {}, outputSchema: {},
    topologyGraph: { secret: 'secret-topology' }, ...data,
  } as any });
  const image = async (name: string, data: Record<string, unknown> = {}) => db.platformImageAsset.create({ data: {
    id: id(name), cloudWorkspaceId: id('space-b'), creatorUserId: id('author'), ownerUserId: id('author'), regionId: 'cn-test',
    accountScopeKey: id('account-b'), sourceScope: 'custom', imageId: id(name), displayName: name,
    defaultPassword: 'secret-image-password', ...data,
  } as any });
  const custom = async (name: string, permissions: string[], workspace: string, user = 'author') => {
    const role = await db.platformRole.create({ data: { id: id(`role-${name}`), key: id(`key-${name}`), name: id(name), description: 'R0.5 scoped fixture',
      permissions: { create: permissions.map(permission => ({ permission })) } } });
    await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(user), roleId: role.id,
      scopeType: 'workspace', scopeId: id(workspace) } });
  };
  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '::1', 'm02-postgres', 'teaching-ci-postgres'].includes(new URL(databaseUrl!).hostname)) throw new Error('R0.5 requires isolated local PostgreSQL');
    process.env.PLATFORM_RBAC_MODE = 'enforce'; process.env.OIDC_ISSUER = issuer;
    process.env.PLATFORM_AUTH_MODE = 'keycloak'; process.env.OIDC_UNIFIED_CLIENT_ID = 'cyber-range';
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const repository = new PrismaAdminRepository(db);
    const config = { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: id('account-b'), defaultRegion: 'cn-test', accountUidResolved: false }) };
    singles = new SingleInstancesService(repository, config as never, {} as never, {} as never, {} as never, {} as never);
    templates = new RangeTemplatesService(repository);
    ranges = new RangeInstancesService(repository, templates, config as never, {} as never, {} as never);
    images = new ImageCatalogService(repository, config as never);
    const module = await Test.createTestingModule({ controllers: [WorkbenchHomeController, TeachingController, SingleInstancesController, PlatformImagesController, ScenariosController], providers: [AdminAuthGuard, OidcPrincipalResolver,
      CloudWorkspacesService, WorkbenchHomeService, TeachingClassService,
      { provide: APP_INTERCEPTOR, useClass: CloudWorkspaceInterceptor },
      { provide: SingleInstancesService, useValue: singles }, { provide: ImageCatalogService, useValue: images },
      { provide: RangeTemplatesService, useValue: templates },
      { provide: OperationControlService, useValue: {} }, { provide: SingleInstanceNetworkService, useValue: {} }, { provide: PlatformAccessService, useValue: access }, { provide: PrismaService, useValue: db },
      { provide: OidcJwtVerifier, useValue: { verifyAccessToken: async (token: string) => ({ issuer, subject: id(`subject-${token.split('.')[0]}`), authorizedParty: 'cyber-range' }) } },
      { provide: KeycloakIdentityService, useValue: { confirmActive: async (subject: string) => {
        const user = await scoped(() => db.platformUser.findFirst({ where: { oidcSubject: subject } }));
        if (user?.status !== 'active') throw new UnauthorizedException('Inactive test identity');
        return { username: user.username };
      } } },
      { provide: ADMIN_REPOSITORY, useValue: repository },
    ] }).compile();
    app = module.createNestApplication(); await app.init();
  });
  beforeEach(async () => {
    prefix = `r05-${randomUUID().slice(0, 12)}`;
    await scoped(async () => {
      for (const space of ['a', 'b']) await db.cloudWorkspace.create({ data: { id: id(`space-${space}`), displayName: space, provider: 'alibaba_cloud', accountUid: id(`account-${space}`) } });
      const context = await db.cloudAccountContext.create({ data: { id: id('context-b'), cloudWorkspaceId: id('space-b'), displayName: 'B', provider: 'alibaba_cloud',
        accountUid: id('account-b'), regionId: 'cn-test', zoneId: 'cn-test-a', accessKeyId: '', accessKeySecret: '', imageImportBucket: '', status: 'ready' } });
      await db.cloudWorkspace.update({ where: { id: id('space-b') }, data: { activeCloudAccountContextId: context.id } });
      for (const name of ['author', 'admin', 'teacher', 'other']) {
        await db.platformUser.create({ data: { id: id(name), username: id(name), loginUsername: id(name), passwordHash: '', oidcIssuer: issuer,
          oidcSubject: id(`subject-${name}`), cloudWorkspaceId: id('space-b'), selectedCloudWorkspaceId: id('space-b'),
          // A stale legacy admin bit must never widen a current non-admin's resource scope.
          role: name === 'author' ? 'admin' : 'user' } });
        await db.workspaceMembership.create({ data: { id: id(`member-${name}`), userId: id(name), cloudWorkspaceId: id('space-b'), source: 'fixture' } });
        if (name === 'other') continue;
        await db.userRoleAssignment.create({ data: { id: id(`grant-${name}`), userId: id(name), roleId: name === 'admin' ? 'role-platform-admin' : name === 'teacher' ? 'role-teacher' : 'role-range-author',
          scopeType: name === 'admin' ? 'platform' : 'workspace', scopeId: name === 'admin' ? '' : id('space-b') } });
      }
    });
  });
  afterEach(async () => scoped(async () => {
    await db.rangeInstance.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.rangeTemplate.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.platformImageAsset.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudImageSnapshot.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.classEnrollment.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.classTeacher.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.teachingClass.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.userRoleAssignment.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.workspaceMembership.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.platformUser.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.platformRole.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudAccountContext.deleteMany({ where: { id: { startsWith: prefix } } });
    await db.cloudWorkspace.deleteMany({ where: { id: { startsWith: prefix } } });
  }));
  afterAll(async () => { await app?.close(); await db?.$disconnect(); process.env = env; });

  it('uses proven creator and original ownership, with real running/current state and safe DTOs', async () => {
    await scoped(async () => {
      await instance('running'); await instance('stopped', { powerControl: { version: 1, state: 'economical_stopped' } });
      await instance('starting', { powerControl: { version: 1, state: 'running', phase: 'starting' } });
      await instance('old-admin', { creatorUserId: null, ownerUserId: null }); await instance('other-creator', { creatorUserId: id('other') });
      await instance('other-owner', { ownerUserId: id('other') }); await instance('history', { status: 'destroyed' });
      await instance('outside', { cloudWorkspaceId: id('space-a'), ownerUserId: null });
      await image('mine-image'); await image('unproven-image', { creatorUserId: null, ownerUserId: null });
      await image('other-region', { regionId: 'cn-other' });
      await template('mine-template'); await template('unknown-template', { creatorUserId: null, ownerUserId: null });
    });
    const running = await get().expect(200);
    expect(running.headers['cache-control']).toBe('private, no-store');
    expect(running.body.instances.items.map((row: any) => row.name)).toEqual(['running']);
    expect(running.body.instances.total).toBe(1);
    expect(running.body.images.items.map((row: any) => row.name)).toEqual(['mine-image']);
    expect(running.body.templates.items.map((row: any) => row.name)).toEqual(['mine-template']);
    expect(JSON.stringify(running.body)).not.toMatch(/secret-|password|accessEntry|runtimeCredentials|topologyGraph|cloudKey|ownerUserId/);
    const current = await get('author', 'current').expect(200);
    expect(current.body.instances.total).toBe(3);
    expect(new Set(current.body.instances.items.map((row: any) => row.name))).toEqual(new Set(['running', 'stopped', 'starting']));
    expect((await getInstancePage('author', '1', undefined, 'running').expect(200)).body).toEqual(running.body.instances);
    expect((await getInstancePage('author', '1', undefined, 'current').expect(200)).body).toEqual(current.body.instances);
    await getInstancePage('author', '2', undefined, 'current').expect(403);
    await getInstancePage('author', '1', 'space-a', 'current').expect(403);
    await get('author', 'invalid').expect(400);
  });

  it('includes a proven creator’s published material under the original public read scope', async () => {
    await scoped(async () => {
      await db.cloudImageSnapshot.create({ data: { id: id('public-source'), cloudWorkspaceId: id('space-b'), accountScopeKey: id('account-b'),
        regionId: 'cn-test', scope: 'custom', imageId: id('public-source'), sourceImageName: '来源', lastSyncedAt: new Date(), isAvailable: true } });
      await image('published-by-me', { ownerUserId: id('other'), visibility: 'platform', sourceSnapshotId: id('public-source') });
      await image('unavailable-public', { ownerUserId: id('other'), visibility: 'platform' });
      const row = await template('published-topology', { ownerUserId: id('other'), visibility: 'platform' });
      const version = await db.rangeTemplateVersion.create({ data: { id: id('published-version'), cloudWorkspaceId: id('space-b'), templateId: row.id,
        version: 'published-1', status: 'published', modulePathOrRef: 'modules/test', variableSchema: {}, outputSchema: {} } });
      await db.rangeTemplate.update({ where: { id: row.id }, data: { currentPublishedVersionId: version.id } });
    });
    const result = await get().expect(200);
    expect(result.body.images.items.map((row: any) => row.name)).toEqual(['published-by-me']);
    expect(result.body.templates.items.map((row: any) => row.name)).toEqual(['published-topology']);
    await resourceScope(async () => {
      for (const view of ['mine', 'platform'] as const) {
        expect((await images.listPlatformAssets(actor(), view, { creator: 'me' })).items).toHaveLength(result.body.images.total);
        expect(await templates.list(actor(), view, { creator: 'me' })).toHaveLength(result.body.templates.total);
      }
    });
  });

  it('maps home totals to individual members and preserves the original active/history split', async () => {
    await scoped(async () => {
      for (const instanceMode of ['single', 'range']) {
        for (const status of ['running', 'pending_create', 'create_failed', 'destroy_failed', 'destroyed']) {
          await instance(`${instanceMode}-${status}`, { instanceMode, status });
        }
        await instance(`${instanceMode}-stopped`, { instanceMode, powerControl: { version: 1, state: 'economical_stopped' } });
        await instance(`${instanceMode}-starting`, { instanceMode, powerControl: { version: 1, state: 'running', phase: 'starting' } });
      }
      await instance('legacy-owner-fallback', { ownerUserId: null, createdBy: id('author') });
    });
    const lists = await resourceScope(async () => {
      const singleActive = flattenSingles(await singles.list(actor(), 'active', undefined, { creator: 'me' }));
      const singleHistory = flattenSingles(await singles.list(actor(), 'history', undefined, { creator: 'me' }));
      const rangeActive = await ranges.list(actor(), 'active', undefined, { creator: 'me' });
      const rangeHistory = await ranges.list(actor(), 'history', undefined, { creator: 'me' });
      return { active: [...singleActive, ...rangeActive], history: [...singleHistory, ...rangeHistory] };
    });
    expect(lists.active.some(row => row.name === 'legacy-owner-fallback')).toBe(true);
    const sameOwner = lists.active.filter(row => row.ownerUserId === id('author'));
    const failedCreates = lists.history.filter(row => row.status === 'create_failed');
    expect(failedCreates).toHaveLength(2);
    expect(lists.history.filter(row => row.status === 'destroyed')).toHaveLength(2);
    const current = (await get('author', 'current').expect(200)).body.instances;
    expect(current.total).toBe(sameOwner.length + failedCreates.length);
    expect(current.total).toBe(12);
    const running = (await get().expect(200)).body.instances;
    const runningRows = sameOwner.filter(row => row.status === 'running' && !row.powerControl?.phase
      && (!row.powerControl || row.powerControl.state === 'running'));
    expect(running.total).toBe(runningRows.length);
    expect(running.total).toBe(2);
    expect(current.total).not.toBe(lists.active.length);
  });

  it('filters exact old targets before client pagination without bypassing ownership, workspace or permissions', async () => {
    await scoped(async () => {
      await instance('old-target', { createdAt: new Date('2020-01-01T00:00:00Z') });
      await image('old-asset', { createdAt: new Date('2020-01-01T00:00:00Z') });
      for (let index = 0; index < 26; index += 1) {
        await instance(`newer-${index}`, { createdAt: new Date('2030-01-01T00:00:00Z') });
        await image(`newer-asset-${index}`, { createdAt: new Date('2030-01-01T00:00:00Z') });
      }
      await instance('private-target', { ownerUserId: id('other') });
      await image('private-asset', { ownerUserId: id('other') });
      await instance('outside-target', { cloudWorkspaceId: id('space-a'), ownerUserId: null });
      await image('outside-asset', { cloudWorkspaceId: id('space-a'), ownerUserId: null });
    });
    const full = await resourceScope(async () => ({ instances: flattenSingles(await singles.list(actor(), 'active', undefined, { creator: 'me' })),
      assets: (await images.listPlatformAssets(actor(), 'mine', { creator: 'me' })).items }));
    expect(full.instances.slice(0, 20).some(row => row.id === id('old-target'))).toBe(false);
    expect(full.assets.slice(0, 20).some(row => row.id === id('old-asset'))).toBe(false);
    const instancePath = (name: string) => `/admin/instances?creator=me&instanceId=${id(name)}`;
    const assetPath = (name: string) => `/admin/platform-images?view=mine&creator=me&assetId=${id(name)}`;
    const target = await resourceGet(instancePath('old-target')).expect(200);
    expect(flattenSingles(target.body).map(row => row.id)).toEqual([id('old-target')]);
    expect((await resourceGet(assetPath('old-asset')).expect(200)).body.items.map((row: { id: string }) => row.id)).toEqual([id('old-asset')]);
    for (const name of ['private-target', 'outside-target']) expect(flattenSingles((await resourceGet(instancePath(name)).expect(200)).body)).toEqual([]);
    for (const name of ['private-asset', 'outside-asset']) expect((await resourceGet(assetPath(name)).expect(200)).body.items).toEqual([]);
    await resourceGet(instancePath('old-target')).set('x-cloud-workspace-id', id('space-a')).expect(403);
    await scoped(async () => {
      await db.userRoleAssignment.delete({ where: { id: id('grant-author') } });
      await custom('home-only', ['module.workbench.access'], 'space-b');
    });
    await resourceGet(instancePath('old-target')).expect(403);
    await resourceGet(assetPath('old-asset')).expect(403);
  });

  it('bounds each list while preserving the real total and excludes unproven records', async () => {
    await scoped(async () => {
      for (let index = 0; index < 9; index += 1) await instance(`bounded-${index}`);
      await instance('unproven-newest', { creatorUserId: null, ownerUserId: null, createdAt: new Date('2030-01-01T00:00:00Z') });
    });
    const result = await get().expect(200);
    expect(result.body.instances.total).toBe(9);
    expect(result.body.instances.items).toHaveLength(6);
    expect(result.body.instances.items.every((row: any) => row.name.startsWith('bounded-'))).toBe(true);
  });

  it('paginates all running instance kinds in the selected space and keeps failures in their own section', async () => {
    const base = new Date('2026-11-30T10:00:00Z').valueOf();
    await scoped(async () => {
      for (let index = 0; index < 11; index += 1) {
        await instance(`running-${String(index).padStart(2, '0')}`, {
          creatorUserId: index === 0 ? null : id('other'), ownerUserId: id('author'),
          instanceMode: index % 2 === 0 ? 'single' : 'range', createdAt: new Date(base + Math.min(index, 9) * 1000),
          expiresAt: new Date(base + 3600000),
        });
      }
      await instance('stopped', { powerControl: { version: 1, state: 'economical_stopped' } });
      await instance('starting', { powerControl: { version: 1, state: 'running', phase: 'starting' } });
      await instance('failed-other', { status: 'destroy_failed', ownerUserId: id('other') });
      await instance('outside-failure', { status: 'destroy_failed', cloudWorkspaceId: id('space-a'), ownerUserId: null, creatorUserId: null });
      await instance('outside-running', { cloudWorkspaceId: id('space-a'), ownerUserId: null, creatorUserId: null });
    });
    const result = await get('admin').expect(200);
    expect(result.body.instances).toBeNull();
    expect(result.body.exceptions.items.map((row: any) => row.name)).toEqual(['failed-other']);
    expect(result.body.exceptions.total).toBe(1);
    expect(result.body.capabilities.materialsFirst).toBe(false);
    const first = (await getInstancePage().expect(200)).body;
    expect(first).toMatchObject({ total: 11, page: 1 });
    expect(first.items.map((row: { name: string }) => row.name)).toEqual(
      Array.from({ length: 10 }, (_, index) => `running-${String(10 - index).padStart(2, '0')}`),
    );
    expect(first.items[0]).toMatchObject({ createdBy: id('other'), instanceMode: 'single', expiresAt: new Date(base + 3600000).toISOString() });
    expect(first.items[1].instanceMode).toBe('range');
    expect(JSON.stringify(first)).not.toMatch(/secret-|ownerUserId|runtimeCredentials/);
    const last = (await getInstancePage('admin', '20').expect(200)).body;
    expect(last).toMatchObject({ page: 2, total: 11, items: [{ name: 'running-00', createdBy: id('author') }] });
    await getInstancePage('admin', '1', 'space-a').expect(409);
    await scoped(() => db.platformUser.update({ where: { id: id('admin') }, data: { selectedCloudWorkspaceId: id('space-a') } }));
    await get('admin', undefined, 'space-b').expect(409);
    await getInstancePage('admin', '1', 'space-b').expect(409);
    expect((await getInstancePage('admin', '1', 'space-a').expect(200)).body.items.map((row: { name: string }) => row.name)).toEqual(['outside-running']);
    await getInstancePage('author').expect(403);
    await getInstancePage('teacher').expect(403);
    await getInstancePage('admin', '0').expect(400);
    await scoped(() => db.userRoleAssignment.delete({ where: { id: id('grant-admin') } }));
    await getInstancePage().expect(403);
  });

  it('uses the published and owned catalog scopes for administrator material with real creators', async () => {
    await scoped(async () => {
      await image('private-other');
      await image('private-mine', { ownerUserId: id('admin'), creatorUserId: null });
      await image('platform-other', { visibility: 'platform', description: '公开镜像简介' });
      await image('outside-image', { cloudWorkspaceId: id('space-a'), ownerUserId: null, creatorUserId: null,
        accountScopeKey: id('account-a'), visibility: 'platform' });
      await template('private-other-template');
      await template('private-mine-template', { ownerUserId: id('admin'), creatorUserId: null });
      const row = await template('published-template', { visibility: 'platform', description: '公开拓扑简介' });
      const version = await db.rangeTemplateVersion.create({ data: {
        id: id('admin-test-version'), cloudWorkspaceId: id('space-b'), templateId: row.id,
        version: '1', status: 'published', modulePathOrRef: 'modules/test', variableSchema: {}, outputSchema: {},
      } });
      await db.rangeTemplate.update({ where: { id: row.id }, data: { currentPublishedVersionId: version.id } });
    });
    const { images, templates } = (await get('admin').expect(200)).body;
    expect(images.total).toBe(2);
    expect(images.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'private-mine', createdBy: id('admin'), owned: true }),
      expect.objectContaining({ name: 'platform-other', createdBy: id('author'), description: '公开镜像简介', owned: false }),
    ]));
    expect(templates.total).toBe(2);
    expect(templates.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'private-mine-template', createdBy: id('admin'), owned: true }),
      expect.objectContaining({ name: 'published-template', createdBy: id('author'), description: '公开拓扑简介', owned: false }),
    ]));
    expect(JSON.stringify({ images, templates })).not.toMatch(/secret-/);
    const scenarios = (view: string, name: string) => http(app.getHttpServer()).get('/admin/scenarios')
      .set('authorization', 'Bearer admin.fixture.signature').query({ view, templateId: id(name) });
    expect((await scenarios('platform', 'published-template').expect(200)).body.map((row: { id: string }) => row.id))
      .toEqual([id('published-template')]);
    expect((await scenarios('mine', 'private-mine-template').expect(200)).body.map((row: { id: string }) => row.id))
      .toEqual([id('private-mine-template')]);
    expect((await scenarios('mine', 'private-other-template').expect(200)).body).toEqual([]);
  });

  it('does not union A-write with B-read and immediately rejects stale sessions after revocation', async () => {
    await scoped(async () => {
      await db.userRoleAssignment.delete({ where: { id: id('grant-author') } });
      await custom('a-write', ['module.workbench.access', 'module.range.access', 'range.template.read', 'range.template.private.read', 'range.template.write'], 'space-a');
      await custom('b-read', ['module.workbench.access', 'module.range.access', 'range.template.read', 'range.image.read', 'range.image.private.read'], 'space-b');
      await template('private-b'); await template('private-a', { cloudWorkspaceId: id('space-a'), ownerUserId: null });
    });
    const result = await get().expect(200);
    expect(result.body.templates.total).toBe(0);
    expect(result.body.instances).toBeNull(); expect(result.body.images).toEqual({ items: [], total: 0 }); expect(result.body.exceptions).toBeNull();
    expect(result.body.capabilities.materialsFirst).toBe(false);
    await get('author', undefined, 'space-a').expect(403);
    await db.platformRolePermission.deleteMany({ where: { roleId: id('role-b-read'), permission: 'module.workbench.access' } });
    await get().expect(403);
    await db.userRoleAssignment.updateMany({ where: { userId: id('author') }, data: { status: 'revoked' } });
    await get().expect(403);
  });

  it('matches the original destinations without adding image or job permissions to instance reads', async () => {
    await scoped(async () => {
      await db.userRoleAssignment.delete({ where: { id: id('grant-author') } });
      await custom('instance-only', ['module.workbench.access', 'module.range.access', 'range.instance.read', 'range.job.read'], 'space-b');
      await instance('readable-instance');
    });
    const result = await get().expect(200);
    expect(result.body.instances.items.map((row: any) => row.name)).toEqual(['readable-instance']);
    expect(result.body.templates).toBeNull(); expect(result.body.images).toBeNull();
    await db.platformRolePermission.deleteMany({ where: { roleId: id('role-instance-only'), permission: 'range.job.read' } });
    expect((await get().expect(200)).body.instances).toEqual(result.body.instances);
    expect((await getInstancePage('author', '1', undefined, 'running').expect(200)).body).toEqual(result.body.instances);
  });

  it('shows a previously created topology with independent topology read rights', async () => {
    await scoped(async () => {
      await db.userRoleAssignment.delete({ where: { id: id('grant-author') } });
      await custom('template-only', ['module.workbench.access', 'module.range.access', 'range.template.read', 'range.template.private.read'], 'space-b');
      await template('mine-template');
      await template('other-template', { ownerUserId: id('other') });
    });
    const result = await get().expect(200);
    expect(result.body.templates.items.map((row: { name: string }) => row.name)).toEqual(['mine-template']);
    expect(result.body.images).toBeNull();
    await resourceGet(`/admin/scenarios/${id('mine-template')}`).expect(200);
    await resourceGet(`/admin/scenarios/${id('other-template')}`).expect(403);
  });

  it('offers a fixed-space operator only the exceptions it can act on', async () => {
    await scoped(async () => {
      await db.userRoleAssignment.delete({ where: { id: id('grant-author') } });
      await custom('operator', ['module.workbench.access', 'module.range.access', 'range.instance.read', 'range.instance.read_all', 'range.instance.control'], 'space-b');
      await instance('owned-failure', { status: 'create_failed', creatorUserId: id('other') });
      await instance('foreign-failure', { status: 'create_failed', ownerUserId: id('other') });
      await instance('outside-failure', { status: 'create_failed', cloudWorkspaceId: id('space-a'), ownerUserId: null, creatorUserId: null });
    });
    const result = await get().expect(200);
    expect(result.body.exceptions.items.map((row: { name: string }) => row.name)).toEqual(['owned-failure']);
    expect(result.body.instances.total).toBe(0);
    await db.platformRolePermission.deleteMany({ where: { roleId: id('role-operator'), permission: 'range.instance.control' } });
    expect((await get().expect(200)).body.exceptions).toBeNull();
  });

  it('returns only actual bound teacher classes and does not require range capability', async () => {
    await scoped(async () => {
      for (const name of ['mine-class', 'other-class']) await db.teachingClass.create({ data: { id: id(name), name, cloudWorkspaceId: id('space-b'),
        createdByUserId: id('teacher'), expiresAt: new Date('2030-01-01T00:00:00Z'), teachers: { create: { userId: id(name === 'mine-class' ? 'teacher' : 'other') } } } });
      await db.platformUser.update({ where: { id: id('other') }, data: { lifecycleType: 'class_managed' } });
      await db.classEnrollment.create({ data: { id: id('enrollment'), userId: id('other'), classId: id('mine-class'), username: '学员', normalizedUsername: '学员' } });
    });
    const result = await get('teacher').expect(200);
    expect(result.body.classes.items).toEqual([expect.objectContaining({ name: 'mine-class', learnerCount: 1, status: 'active' })]);
    expect(result.body.instances).toBeNull(); expect(result.body.templates).toBeNull(); expect(result.body.images).toBeNull();
    expect(result.body).not.toHaveProperty('schedules');
    await db.classTeacher.delete({ where: { classId_userId: { classId: id('mine-class'), userId: id('teacher') } } });
    expect((await get('teacher').expect(200)).body.classes.total).toBe(0);
  });

  it('counts the fixed-space teaching administrator’s managed classes independently of their staff assignments', async () => {
    await scoped(async () => {
      for (const [name, space] of [['within', 'space-b'], ['elsewhere', 'space-a']] as const) {
        await db.teachingClass.create({ data: { id: id(name), name, cloudWorkspaceId: id(space), createdByUserId: id('other'), expiresAt: new Date('2035-01-01') } });
      }
      await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { roleId: 'role-teaching-admin' } });
    });
    const result = (await get('teacher').expect(200)).body;
    expect(result.classes.total).toBe(1);
    expect(result.classes.items.map((item: { id: string }) => item.id)).toEqual([id('within')]);
    const classes = (await http(app.getHttpServer()).get('/admin/teaching/classes?page=1&pageSize=20')
      .set('authorization', 'Bearer teacher.fixture.signature').expect(200)).body;
    expect(classes.total).toBe(result.classes.total);
    expect(classes.items.map((item: { id: string }) => item.id)).toEqual([id('within')]);
  });

  it('distinguishes an unconfigured image catalogue from an empty catalogue for each actor', async () => {
    await scoped(() => db.cloudWorkspace.update({ where: { id: id('space-b') }, data: { activeCloudAccountContextId: null } }));
    for (const [actor, message] of [['admin', '请检查当前云账号的镜像配置。'], ['author', '镜像目录尚未就绪，请联系平台管理员。']]) {
      const home = (await get(actor).expect(200)).body;
      expect(home.images).toEqual({ items: [], total: null, error: { code: 'image_catalog_unconfigured', message } });
      if (actor === 'admin') expect((await getInstancePage().expect(200)).body.total).toBe(0);
      else expect(home.instances.total).toBe(0);
    }
  });

  it('keeps failed sections explicit and does not expose database error details', async () => {
    const failure = jest.spyOn(db.rangeTemplate, 'findMany').mockRejectedValueOnce(new Error('secret-database-password'));
    try {
      const result = await get().expect(200);
      expect(result.body.templates).toEqual({ items: [], total: null, error: { code: 'section_unavailable', message: '暂时无法读取，请重试。' } });
      expect(result.body.instances).toEqual({ items: [], total: 0 });
      expect(JSON.stringify(result.body)).not.toContain('secret-database-password');
    } finally { failure.mockRestore(); }
  });

  it('honors class-scoped capabilities only while the teacher relationship remains', async () => {
    await scoped(async () => {
      await db.teachingClass.create({ data: { id: id('scoped-class'), name: '授课班级', cloudWorkspaceId: id('space-b'), createdByUserId: id('teacher'),
        expiresAt: new Date('2030-01-01T00:00:00Z'), teachers: { create: { userId: id('teacher') } } } });
      await db.userRoleAssignment.update({ where: { id: id('grant-teacher') }, data: { scopeType: 'class', scopeId: id('scoped-class') } });
    });
    expect((await get('teacher').expect(200)).body.classes.total).toBe(1);
    await db.classTeacher.delete({ where: { classId_userId: { classId: id('scoped-class'), userId: id('teacher') } } });
    await get('teacher').expect(403);
  });
});
});

describe('r05-async-provenance-postgres', () => {
const databaseUrl = process.env.R05_TEST_DATABASE_URL;

const tags = (values: Record<string, string>) => ({ Tag: Object.entries(values).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) });

(databaseUrl ? describe : describe.skip)('R0.5 persisted async creator write chains against PostgreSQL and cloud substitutes', () => {
  let db: PrismaService;
  let repository: PrismaAdminRepository;
  let prefix: string;
  let context: CloudAccountContextCredentials;
  let imageTags: Record<string, string>;
  let available: boolean;
  let actions: string[];
  const originalCloudKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const id = (name: string) => `${prefix}-${name}`;
  const system = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const run = <T>(work: () => Promise<T>) => runInCloudWorkspace({ cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud',
    accountUid: id('account'), actorUserId: id('later-operator') }, work);

  beforeAll(() => {
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    repository = new PrismaAdminRepository(db);
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
  });
  beforeEach(async () => {
    prefix = `r05-async-${randomUUID().slice(0, 12)}`;
    available = false; actions = []; imageTags = {};
    context = { id: id('context'), provider: 'alibaba_cloud', accountUid: id('account'), regionId: 'cn-r05', zoneId: 'cn-r05-a',
      accessKeyId: 'synthetic-key', accessKeySecret: 'synthetic-secret', imageImportBucket: 'synthetic-bucket', status: 'ready' };
    await system(async () => {
      await db.cloudWorkspace.create({ data: { id: id('workspace'), provider: 'alibaba_cloud', accountUid: context.accountUid, displayName: 'Async isolated fixture' } });
      for (const name of ['owner', 'admin']) await db.platformUser.create({ data: { id: id(name), cloudWorkspaceId: id('workspace'),
        username: id(name), loginUsername: id(name), passwordHash: '', role: name === 'admin' ? 'admin' : 'user' } });
      const { providerConfig: _providerConfig, ...contextData } = context;
      await db.cloudAccountContext.create({ data: { ...contextData, cloudWorkspaceId: id('workspace'), displayName: 'Synthetic cloud context' } });
      await db.rangeInstance.create({ data: { id: id('source'), name: 'Source owned by another user', cloudWorkspaceId: id('workspace'),
        ownerUserId: id('owner'), creatorUserId: id('owner'), createdBy: id('owner'), instanceMode: 'single', status: 'running' } });
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const parameters = new URL(String(input)).searchParams;
      const action = parameters.get('Action') ?? 'unexpected-object-operation';
      actions.push(action);
      if (action === 'DescribeImages') return new Response(JSON.stringify({ TotalCount: 1, Images: { Image: [{
        ImageId: `m-${prefix}`, ImageName: 'Persisted image', Status: available ? 'Available' : 'Creating', Tags: tags(imageTags),
        DiskDeviceMappings: { DiskDeviceMapping: available ? [{ SnapshotId: `s-${prefix}` }] : [] },
      }] } }));
      if (action === 'DescribeSnapshots') return new Response(JSON.stringify({ TotalCount: 1, Snapshots: { Snapshot: [{
        SnapshotId: `s-${prefix}`, RegionId: context.regionId, SourceDiskId: 'd-source', CreationTime: new Date().toISOString(), Usage: 'image', Tags: tags({}),
      }] } }));
      if (action === 'TagResources') return new Response(JSON.stringify({ RequestId: 'synthetic-tag-receipt' }));
      throw new Error(`Unexpected cloud operation ${action}`);
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await system(async () => {
      const where = { cloudWorkspaceId: id('workspace') };
      await db.billingLedgerResource.deleteMany({ where });
      await db.packedImageArtifact.deleteMany({ where });
      await db.imageImportJob.deleteMany({ where });
      await db.platformImageAsset.deleteMany({ where });
      await db.cloudImageSnapshot.deleteMany({ where });
      await db.rangeInstance.deleteMany({ where });
      await db.cloudAccountContext.deleteMany({ where });
      await db.platformUser.deleteMany({ where });
      await db.cloudWorkspace.deleteMany({ where: { id: id('workspace') } });
    });
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (originalCloudKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = originalCloudKey;
  });

  for (const kind of ['import', 'pack'] as const) {
    it.each(['known', 'legacy-null'] as const)(`${kind} refresh propagates frozen %s creator through completion and retry upserts without claiming the owner`, async mode => run(async () => {
      const creatorUserId = mode === 'known' ? id('admin') : null;
      const credentials = { getCredentials: jest.fn(async () => context) } as unknown as CloudAccountContextsService;
      const imports = new ImageImportsService(repository, db, credentials);
      const packed = new PackedImagesService(repository, credentials);
      let refresh: () => Promise<unknown>;
      if (kind === 'import') {
        await db.imageImportJob.create({ data: { id: id('job'), creatorUserId, ownerUserId: id('owner'), cloudAccountContextId: context.id,
          cloudAccountUid: context.accountUid, regionId: context.regionId, imageImportBucket: context.imageImportBucket,
          displayName: 'Imported asset', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40,
          sourceFileName: 'fixture.qcow2', sourceContentType: 'application/octet-stream', sourceSizeBytes: '4096', objectKey: id('object'),
          uploadExpiresAt: new Date(Date.now() + 1800_000), uploadCompletedAt: new Date(), status: 'importing', imageId: `m-${prefix}` } });
        imageTags = { CreatedBy: 'cyber-range-platform', PlatformImageImportJobId: id('job'), CyberRangeOwnerUserId: id('owner'), CyberRangeCloudContextId: context.id };
        refresh = () => imports.refreshImport(id('job'));
      } else {
        const identity = { id: id('job'), cloudProvider: 'alibaba_cloud' as const, cloudWorkspaceId: id('workspace'),
          cloudAccountContextId: context.id, cloudAccountUid: context.accountUid, regionId: context.regionId, ownerUserId: id('owner'),
          sourceRangeInstanceId: id('source'), sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: ['d-source'] };
        await repository.createPackedImageArtifact({ ...identity, creatorUserId, assetConfigCiphertext: encryptPackedImageAssetConfig(identity,
          { displayName: 'Packed asset', defaultHostName: 'packed-host', defaultPassword: null, description: null }) });
        await repository.updatePackedImageArtifact(id('job'), { imageId: `m-${prefix}`, status: 'creating' });
        imageTags = { CreatedBy: 'cyber-range-platform', PlatformPackedImageArtifactId: id('job'), PlatformImageOrigin: 'instance_pack', PlatformUserId: id('owner') };
        refresh = () => packed.refresh(id('job'));
      }
      const firstResult = await refresh();
      expect(firstResult).toMatchObject({ errorMessage: null, platformImageAssetId: expect.any(String) });
      const [first] = await repository.listPlatformImageAssets({ imageId: `m-${prefix}` });
      expect(first).toMatchObject({ creatorUserId, ownerUserId: id('owner'), enabled: false });
      expect(first.id).toBeTruthy();
      // Recreate the persisted-link gap after asset insertion, as on a partially committed earlier attempt.
      if (kind === 'import') await db.imageImportJob.update({ where: { id: id('job') }, data: { sourceSnapshotId: null, platformImageAssetId: null } });
      else await repository.updatePackedImageArtifact(id('job'), { sourceSnapshotId: null, platformImageAssetId: null });
      available = true;
      await refresh();
      const [completed] = await repository.listPlatformImageAssets({ imageId: `m-${prefix}` });
      expect(completed).toMatchObject({ id: first.id, creatorUserId, ownerUserId: id('owner'), enabled: true });
      const job = kind === 'import' ? await db.imageImportJob.findUniqueOrThrow({ where: { id: id('job') } }) : await repository.getPackedImageArtifact(id('job'));
      expect(job).toMatchObject({ creatorUserId, ownerUserId: id('owner'), status: 'available', platformImageAssetId: first.id });
      for (const preserveExisting of [true, false]) {
        const retried = await repository.collectPlatformImageAsset({ snapshotId: completed.sourceSnapshotId!, displayName: completed.displayName,
          creatorUserId: id('later-operator'), ownerUserId: id('owner'), preserveExisting });
        expect(retried).toMatchObject({ id: first.id, creatorUserId, ownerUserId: id('owner') });
      }
      expect((await repository.getRangeInstanceById(id('source')))?.ownerUserId).toBe(id('owner'));
      const ledgers = await repository.listBillingLedgerResources();
      expect(ledgers).toHaveLength(2);
      if (kind === 'pack') expect(ledgers.every(row => row.ownerUserId === id('owner') && row.rangeInstanceId === id('source'))).toBe(true);
      else expect(ledgers.every(row => row.billingScope === 'platform' && row.ownerUserId === null)).toBe(true);
      expect(actions).toEqual(expect.arrayContaining(['DescribeImages', 'DescribeSnapshots', 'TagResources']));
      expect(actions.some(action => ['CreateImage', 'ImportImage', 'DeleteImage', 'DeleteSnapshot'].includes(action))).toBe(false);
    }));
  }
});
});

describe('r05-creator-provenance-postgres', () => {
const databaseUrl = process.env.R05_TEST_DATABASE_URL;

const models = ['PlatformImageAsset', 'RangeTemplate', 'RangeInstance', 'ImageImportJob', 'PackedImageArtifact', 'SingleInstanceBatch'] as const;

type Model = typeof models[number];

const createdAt = new Date('2026-07-01T00:00:00.000Z');

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

const jsonFields = new Set(['variableSchema', 'outputSchema', 'sourceDiskIds']);

(databaseUrl ? describe : describe.skip)('R0.5 creator migration on isolated PostgreSQL', () => {
  let db: PrismaService;
  const schema = `r05_provenance_${randomUUID().replace(/-/g, '')}`;
  let schemaCreated = false;
  const run = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runInSystemCloudWorkspaceScope(() =>
    db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${quote(schema)}`);
      return work(tx);
    }));

  async function insert(tx: Prisma.TransactionClient, model: Model, id: string, creatorUserId?: string) {
    const fixtures: Record<Model, Record<string, unknown>> = {
      SingleInstanceBatch: { name: '批次', createdBy: 'admin', platformImageAssetId: 'asset', imageId: 'img', imageDisplayName: 'image', cpu: 1, memory: 2, systemDiskSize: 40, quantity: 2 },
      PlatformImageAsset: { accountScopeKey: 'account', regionId: 'cn-hangzhou', sourceScope: 'custom', imageId: `m-${id}`, displayName: 'Original image' },
      RangeTemplate: { name: 'Original template', createdBy: 'admin', slug: id, version: 'v1', modulePathOrRef: 'fixture', variableSchema: '{}', outputSchema: '{}' },
      RangeInstance: { name: 'Original instance', createdBy: 'admin' },
      ImageImportJob: { cloudAccountContextId: 'original-context', displayName: 'Original import', osType: 'linux', architecture: 'x86_64',
        bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'fixture.qcow2', sourceContentType: 'application/octet-stream',
        sourceSizeBytes: '4096', objectKey: id, uploadExpiresAt: new Date('2099-01-01') },
      PackedImageArtifact: { cloudAccountContextId: 'original-context', cloudAccountUid: 'account', regionId: 'cn-hangzhou',
        sourceRangeInstanceId: 'source-instance', sourceHostKey: 'host', sourceInstanceId: 'i-original', sourceDiskIds: '["d-original"]' },
    };
    const data = { id, cloudWorkspaceId: 'original-workspace', ownerUserId: 'original-owner', createdAt, updatedAt: createdAt,
      ...fixtures[model], ...(creatorUserId === undefined ? {} : { creatorUserId }) };
    const fields = Object.keys(data);
    await tx.$executeRawUnsafe(`INSERT INTO ${quote(model)} (${fields.map(quote).join(', ')}) VALUES (${fields
      .map((field, index) => `$${index + 1}${jsonFields.has(field) ? '::jsonb' : ''}`).join(', ')})`, ...Object.values(data));
  }

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url: databaseUrl! } } });
    const [{ sourceSchema }] = await runInSystemCloudWorkspaceScope(() => db.$queryRawUnsafe<Array<{ sourceSchema: string }>>('SELECT current_schema() AS "sourceSchema"'));
    await runInSystemCloudWorkspaceScope(() => db.$executeRawUnsafe(`CREATE SCHEMA ${quote(schema)}`));
    schemaCreated = true;
    await run(async tx => {
      for (const model of models) {
        // LIKE copies actual column/default/check contracts, while foreign keys remain in the source schema.
        await tx.$executeRawUnsafe(`CREATE TABLE ${quote(model)} (LIKE ${quote(sourceSchema)}.${quote(model)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
        await tx.$executeRawUnsafe(`ALTER TABLE ${quote(model)} DROP COLUMN "creatorUserId"`);
        await insert(tx, model, 'legacy');
      }
      const migration = readFileSync(resolve(__dirname, '../../../packages/database/prisma/migrations/20261115030000_resource_creator_provenance/migration.sql'), 'utf8');
      const functionStart = migration.indexOf('CREATE FUNCTION ');
      const functionEnd = migration.indexOf('$$;', functionStart) + 3;
      expect(functionStart).toBeGreaterThan(0);
      expect(functionEnd).toBeGreaterThan(functionStart);
      for (const statement of migration.slice(0, functionStart).replace(/^--.*$/gm, '').split(';').filter(value => value.trim())) await tx.$executeRawUnsafe(statement);
      await tx.$executeRawUnsafe(migration.slice(functionStart, functionEnd));
      for (const statement of migration.slice(functionEnd).replace(/^--.*$/gm, '').split(';').filter(value => value.trim())) await tx.$executeRawUnsafe(statement);
      const batchMigration = readFileSync(resolve(__dirname, '../../../packages/database/prisma/migrations/20261120010000_single_batch_creator/migration.sql'), 'utf8');
      for (const statement of batchMigration.split(';').filter(value => value.trim())) await tx.$executeRawUnsafe(statement);
      for (const model of models) await insert(tx, model, 'new', 'authenticated-initiator');
    });
  });

  afterAll(async () => {
    if (schemaCreated) await runInSystemCloudWorkspaceScope(() => db.$executeRawUnsafe(`DROP SCHEMA ${quote(schema)} CASCADE`));
    await db?.$disconnect();
  });

  it.each(models)('preserves historical identity/owner and unknown creator on %s', async model => {
    const [row] = await run(tx => tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${quote(model)} WHERE id = 'legacy'`));
    expect(row).toMatchObject({ id: 'legacy', cloudWorkspaceId: 'original-workspace', ownerUserId: 'original-owner', creatorUserId: null, createdAt });
    if (model === 'RangeTemplate' || model === 'RangeInstance') expect(row.createdBy).toBe('admin');
    await expect(run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "creatorUserId" = 'later-admin' WHERE id = 'legacy'`)))
      .rejects.toThrow('Resource creator identity is immutable');
    const [after] = await run(tx => tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${quote(model)} WHERE id = 'legacy'`));
    expect(after).toEqual(row);
  });

  it.each(models)('keeps the initiating creator through ordinary updates and rejects reassignment on %s', async model => {
    await run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "updatedAt" = NOW(), "creatorUserId" = 'authenticated-initiator' WHERE id = 'new'`));
    await expect(run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "creatorUserId" = 'later-admin' WHERE id = 'new'`)))
      .rejects.toThrow('Resource creator identity is immutable');
    await expect(run(tx => tx.$executeRawUnsafe(`UPDATE ${quote(model)} SET "creatorUserId" = NULL WHERE id = 'new'`)))
      .rejects.toThrow('Resource creator identity is immutable');
    const [row] = await run(tx => tx.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM ${quote(model)} WHERE id = 'new'`));
    expect(row).toMatchObject({ id: 'new', cloudWorkspaceId: 'original-workspace', ownerUserId: 'original-owner', creatorUserId: 'authenticated-initiator', createdAt });
  });
});
});

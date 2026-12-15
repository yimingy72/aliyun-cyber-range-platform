import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import type { SessionUserProfile } from '../admin/admin-user-auth';
import { CloudWorkspacesService } from '../admin/cloud-workspaces.service';
import { resolveCreatorDisplay } from '../admin/creator-display';
import { instanceListSource } from '../admin/instance-list-source';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { hasCurrentOidcIdentity } from '../authorization/authorization-invariants';
import { hasPermission, hasTeachingPermission, isPlatformAdmin } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { platformRbacMode, type PermissionKey } from '../authorization/permission-catalog';
import { PrismaService } from '../database/prisma.service';
import { provisioningBlocksAccess } from '../identity/import-policy';

const LIMIT = 6;
const INSTANCE_PAGE_SIZE = 10;
const MATERIAL_PAGE_SIZE = 10;
const MAX_MATERIAL_PAGE_SIZE = 50;
const MAX_SEARCH_LENGTH = 200;
const newest = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
const runningInstances = Prisma.sql`AND "status" = 'running' AND COALESCE("powerControl"->>'state', 'running') = 'running'
  AND "powerControl"->>'phase' IS NULL`;
export type WorkbenchSection<T> = { items: T[]; total: number | null; error?: { code: string; message: string } };
export type WorkbenchMaterialPage<T> = WorkbenchSection<T> & { page: number; pageSize: number };
type DbClient = Prisma.TransactionClient | PrismaService;
type ResolvedWorkbenchAccess = Awaited<ReturnType<WorkbenchHomeService['resolveAccess']>>;
type InstanceItem = { id: string; name: string; instanceMode: 'single' | 'range'; status: string; powerState: string | null;
  powerPhase: string | null; createdAt: Date; expiresAt: Date | null };
type ManagedInstance = Omit<InstanceItem, 'powerPhase'> & {
  createdBy: string;
  cloudProvider: string;
  teachingAttemptId: string | null;
  teachingPaperItemId: string | null;
};

@Injectable()
export class WorkbenchHomeService {
  constructor(private readonly db: PrismaService, private readonly access: PlatformAccessService,
    private readonly workspaces: CloudWorkspacesService) {}

  async get(session: SessionUserProfile, requestedWorkspace?: string, view = 'running', includeInstances = true, includeMaterials = true) {
    if (!['running', 'current'].includes(view)) throw new BadRequestException('实例视图无效。');
    return runInSystemCloudWorkspaceScope(async () => {
      const access = await this.resolveAccess(session, requestedWorkspace);
      const { actor, can, enforce, grants, scope, workspaceId, manager } = access;
      const { single, orchestration, instanceModes } = this.instanceAccess(can, Boolean(scope) && can('module.range.access'));
      const rangeAccess = Boolean(scope) && can('module.range.access');
      const personalTemplates = rangeAccess && can('range.template.read');
      const personalImages = rangeAccess && can('range.image.read');
      const classPermission = (permission: PermissionKey) => Boolean(workspaceId) && hasTeachingPermission(grants, actor.id, permission, workspaceId!);
      const classIds = grants.filter(grant => grant.scopeType === 'class'
        && hasTeachingPermission(grants, actor.id, 'module.teaching.access', workspaceId ?? '', grant.scopeId)
        && hasTeachingPermission(grants, actor.id, 'teaching.class.read', workspaceId ?? '', grant.scopeId)).map(grant => grant.scopeId);
      const member = workspaceId && (manager || Boolean(await this.db.workspaceMembership.findUnique({
        where: { userId_cloudWorkspaceId: { userId: actor.id, cloudWorkspaceId: workspaceId } }, select: { id: true },
      })));
      const teachingClasses = enforce && Boolean(member) && (classPermission('module.teaching.access') && classPermission('teaching.class.read') || classIds.length > 0);
      const exceptionModes = scope && !scope.isReadOnly ? instanceModes.filter(mode => {
        const resource = mode === 'single' ? 'range.instance' : 'range.orchestration';
        return (manager || can(`${resource}.read_all`)) && (can(`${resource}.control`) || can(`${resource}.destroy`));
      }) : [];
      const managementExceptions = exceptionModes.length > 0;
      const capabilities = { personalInstances: single || orchestration, personalTemplates, personalImages, teachingClasses,
        managementExceptions, materialsFirst: !manager && (personalTemplates && can('range.template.write') || personalImages && can('range.image.write')) };
      const materialLimit = manager ? MATERIAL_PAGE_SIZE : LIMIT;
      const [instances, templates, images, classes, exceptions] = await Promise.all([
        capabilities.personalInstances && !manager && includeInstances ? this.section(() => this.instances(workspaceId!, actor, instanceModes, view, false)) : null,
        personalTemplates && includeMaterials ? this.section(async () => {
          const { items, total } = await this.queryTemplates(this.db, access, { page: 1, pageSize: materialLimit });
          return { items, total };
        }) : null,
        personalImages && includeMaterials ? this.section(async () => {
          const { items, total, error } = await this.queryImages(this.db, access, { page: 1, pageSize: materialLimit });
          return error ? { items, total, error } : { items, total };
        }) : null,
        teachingClasses ? this.section(async () => {
          const showAllTeachingClasses = !manager && classPermission('teaching.class.scope_all');
          const where: Prisma.TeachingClassWhereInput = { cloudWorkspaceId: workspaceId!, deletedAt: null,
            ...(showAllTeachingClasses ? {} : { teachers: { some: { userId: actor.id } } }),
            ...(classPermission('module.teaching.access') && classPermission('teaching.class.read') ? {} : { id: { in: classIds } }) };
          const [rows, total] = await Promise.all([this.db.teachingClass.findMany({ where, orderBy: newest, take: LIMIT,
            select: { id: true, name: true, code: true, expiresAt: true, _count: { select: { enrollments: { where: { removedAt: null } } } } } }), this.db.teachingClass.count({ where })]);
          return { items: rows.map(({ _count, ...row }) => ({ ...row, learnerCount: _count.enrollments,
            status: row.expiresAt ? row.expiresAt > new Date() ? 'active' : 'expired' : 'pending' })), total };
        }) : null,
        managementExceptions ? this.section(() => this.instances(workspaceId!, actor, exceptionModes, 'current', true)) : null,
      ]);
      return { instanceView: view, capabilities, instances, templates, images, classes, exceptions };
    });
  }

  async getTemplatePage(session: SessionUserProfile, requestedWorkspace: string | undefined, pageText = '1', pageSizeText = String(MATERIAL_PAGE_SIZE), q?: string) {
    const { requestedPage, pageSize, keyword } = this.parseMaterialQuery(pageText, pageSizeText, q);
    return runInSystemCloudWorkspaceScope(async () => {
      const access = await this.resolveAccess(session, requestedWorkspace);
      const canRead = Boolean(access.scope) && access.can('module.range.access') && access.can('range.template.read');
      if (!access.workspaceId || !canRead) {
        throw new ForbiddenException('当前账号无权查看该拓扑范围。');
      }
      return this.db.$transaction(
        tx => this.queryTemplates(tx, access, { page: requestedPage, pageSize, keyword, clampPage: true }),
        { isolationLevel: 'RepeatableRead' },
      );
    });
  }

  async getImagePage(session: SessionUserProfile, requestedWorkspace: string | undefined, pageText = '1', pageSizeText = String(MATERIAL_PAGE_SIZE), q?: string) {
    const { requestedPage, pageSize, keyword } = this.parseMaterialQuery(pageText, pageSizeText, q);
    return runInSystemCloudWorkspaceScope(async () => {
      const access = await this.resolveAccess(session, requestedWorkspace);
      const canRead = Boolean(access.scope) && access.can('module.range.access') && access.can('range.image.read');
      if (!access.workspaceId || !canRead) {
        throw new ForbiddenException('当前账号无权查看该镜像范围。');
      }
      return this.db.$transaction(
        tx => this.queryImages(tx, access, { page: requestedPage, pageSize, keyword, clampPage: true }),
        { isolationLevel: 'RepeatableRead' },
      );
    });
  }

  async getInstancePage(session: SessionUserProfile, requestedWorkspace: string | undefined, pageText = '1', view?: string) {
    const requestedPage = Number(pageText);
    if (typeof pageText !== 'string' || !/^\d+$/.test(pageText) || !Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      throw new BadRequestException('实例页码无效。');
    }
    if (view !== undefined && view !== 'running' && view !== 'current') throw new BadRequestException('实例视图无效。');
    return runInSystemCloudWorkspaceScope(async () => {
      const { actor, manager, can, scope, workspaceId } = await this.resolveAccess(session, requestedWorkspace);
      const { instanceModes } = this.instanceAccess(can, Boolean(scope) && can('module.range.access'));
      if (!workspaceId || !instanceModes.length || !manager && (view === undefined || requestedPage !== 1)) {
        throw new ForbiddenException('当前账号无权查看该实例范围。');
      }
      if (!manager && view) return this.section(() => this.instances(workspaceId, actor, instanceModes, view, false));
      return this.db.$transaction(async tx => {
        const where = Prisma.sql`"cloudWorkspaceId" = ${workspaceId} AND "instanceMode"::text IN (${Prisma.join(instanceModes)}) ${runningInstances}`;
        const [{ total: count }] = await tx.$queryRaw<Array<{ total: bigint }>>`SELECT COUNT(*) AS total FROM "RangeInstance" WHERE ${where}`;
        const total = Number(count);
        const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / INSTANCE_PAGE_SIZE)));
        const offset = (page - 1) * INSTANCE_PAGE_SIZE;
        const rows = await tx.$queryRaw<ManagedInstance[]>`
          SELECT instance."id", instance."name", instance."instanceMode", instance."status",
            instance."powerControl"->>'state' AS "powerState", instance."createdAt", instance."expiresAt",
            instance."cloudProvider", instance."teachingAttemptId", instance."teachingPaperItemId",
            COALESCE(
              NULLIF(BTRIM(creator."username"), ''),
              NULLIF(BTRIM(owner."username"), ''),
              NULLIF(NULLIF(BTRIM(instance."createdBy"), ''), '未记录'),
              '未记录'
            ) AS "createdBy"
          FROM (SELECT * FROM "RangeInstance" WHERE ${where}
            ORDER BY "createdAt" DESC, "id" DESC LIMIT ${INSTANCE_PAGE_SIZE} OFFSET ${offset}) instance
          LEFT JOIN "PlatformUser" creator ON creator."id" = instance."creatorUserId"
            AND (creator."cloudWorkspaceId" = ${workspaceId} OR (creator."isPlatformManager" = true AND creator."cloudWorkspaceId" IS NULL))
          LEFT JOIN "PlatformUser" owner ON owner."id" = instance."ownerUserId"
            AND (owner."cloudWorkspaceId" = ${workspaceId} OR (owner."isPlatformManager" = true AND owner."cloudWorkspaceId" IS NULL))
          ORDER BY instance."createdAt" DESC, instance."id" DESC`;
        const items = rows.map(({ teachingAttemptId, teachingPaperItemId, ...row }) => ({
          ...row, powerPhase: null, source: instanceListSource({ teachingAttemptId, teachingPaperItemId }),
        }));
        return { items, total, page };
      }, { isolationLevel: 'RepeatableRead' });
    });
  }

  private async resolveAccess(actor: SessionUserProfile, requestedWorkspace?: string) {
    const user = await this.db.platformUser.findUnique({ where: { id: actor.id }, include: accountAccessInclude });
    const provisioning = await this.db.identityProvisioning.findFirst({ where: { platformUserId: actor.id, NOT: { phase: 'completed' } }, select: { phase: true } });
    if (!user || !hasCurrentOidcIdentity(user) || accountAccessIssue(user) || provisioningBlocksAccess(provisioning?.phase ?? null)) {
      throw new ForbiddenException('当前账号不可用。');
    }
    const enforce = platformRbacMode() === 'enforce';
    const grants = enforce ? await this.access.grants(actor.id) : [];
    const manager = enforce ? isPlatformAdmin(grants, actor.id, false, 'enforce') : actor.isPlatformManager === true && actor.role === 'admin';
    actor = { ...actor, role: enforce ? manager ? 'admin' : 'user' : actor.role, cloudWorkspaceId: user.cloudWorkspaceId, isPlatformManager: manager };
    if (!manager && requestedWorkspace !== undefined && requestedWorkspace !== user.cloudWorkspaceId) {
      throw new ForbiddenException('当前账号不能访问其它云空间。');
    }
    if (manager && user.selectedCloudWorkspaceId && requestedWorkspace !== undefined && requestedWorkspace !== user.selectedCloudWorkspaceId) {
      throw new ConflictException('当前管理空间已变更，请到基础配置重新确认。');
    }
    const initialWorkspace = requestedWorkspace ?? (manager ? user.selectedCloudWorkspaceId : null) ?? user.cloudWorkspaceId;
    const initialTarget = initialWorkspace ? { type: 'workspace' as const, id: initialWorkspace } : { type: 'platform' as const };
    const classGrantIds = grants.filter(grant => grant.scopeType === 'class'
      && hasPermission(grants, actor.id, 'module.workbench.access', { type: 'class', id: grant.scopeId })).map(grant => grant.scopeId);
    const classWorkbench = classGrantIds.length && user.cloudWorkspaceId && await this.db.workspaceMembership.findUnique({
      where: { userId_cloudWorkspaceId: { userId: actor.id, cloudWorkspaceId: user.cloudWorkspaceId } }, select: { id: true },
    }) && await this.db.teachingClass.findFirst({ where: { id: { in: classGrantIds }, cloudWorkspaceId: user.cloudWorkspaceId,
      deletedAt: null, teachers: { some: { userId: actor.id } } }, select: { id: true } });
    if (enforce && !hasPermission(grants, actor.id, 'module.workbench.access', initialTarget) && !classWorkbench) {
      throw new ForbiddenException('当前账号没有工作台权限。');
    }
    if (initialWorkspace) {
      const workspace = await this.db.cloudWorkspace.findUnique({ where: { id: initialWorkspace }, select: { archivedAt: true } });
      if (!workspace || workspace.archivedAt) throw new ForbiddenException('当前业务空间不可用。');
    }
    const rangeGranted = !enforce || hasPermission(grants, actor.id, 'module.range.access', initialTarget);
    const scope = rangeGranted ? await this.workspaces.resolve(actor, initialWorkspace ?? undefined) : null;
    const workspaceId = scope?.cloudWorkspaceId ?? initialWorkspace;
    const target = workspaceId ? { type: 'workspace' as const, id: workspaceId } : { type: 'platform' as const };
    const can = (permission: PermissionKey) => !enforce || hasPermission(grants, actor.id, permission, target);
    return { actor, can, enforce, grants, scope, workspaceId, manager };
  }

  private instanceAccess(can: (permission: PermissionKey) => boolean, range: boolean) {
    const single = range && can('range.instance.read');
    const orchestration = range && can('range.orchestration.read');
    return { single, orchestration, instanceModes: [...(single ? ['single'] : []), ...(orchestration ? ['range'] : [])] };
  }

  private parseMaterialQuery(pageText = '1', pageSizeText = String(MATERIAL_PAGE_SIZE), rawQuery?: string) {
    const requestedPage = Number(pageText);
    if (typeof pageText !== 'string' || !/^\d+$/.test(pageText) || !Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      throw new BadRequestException('页码无效。');
    }
    const pageSize = Number(pageSizeText);
    if (typeof pageSizeText !== 'string' || !/^\d+$/.test(pageSizeText) || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_MATERIAL_PAGE_SIZE) {
      throw new BadRequestException('每页条数无效。');
    }
    const keyword = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, MAX_SEARCH_LENGTH) : '';
    return { requestedPage, pageSize, keyword };
  }

  private async queryTemplates(
    db: DbClient,
    access: ResolvedWorkbenchAccess,
    options: { page: number; pageSize: number; keyword?: string; clampPage?: boolean },
  ) {
    const { actor, can, workspaceId, manager } = access;
    const published = { visibility: 'platform' as const, currentPublishedVersionId: { not: null } };
    const visible: Prisma.RangeTemplateWhereInput[] = [published, ...(can('range.template.private.read') ? [{ ownerUserId: actor.id }] : [])];
    const keyword = options.keyword?.trim() ?? '';
    const where: Prisma.RangeTemplateWhereInput = {
      cloudWorkspaceId: workspaceId!,
      AND: [
        ...(!manager ? [{ OR: [{ creatorUserId: actor.id }, { creatorUserId: null, ownerUserId: actor.id }] }] : []),
        { OR: visible },
        ...(keyword ? [{
          OR: [
            { name: { contains: keyword, mode: 'insensitive' as const } },
            { name: '', slug: { contains: keyword, mode: 'insensitive' as const } },
            { description: { contains: keyword, mode: 'insensitive' as const } },
          ],
        }] : []),
      ],
    };
    const select = {
      id: true, name: true, slug: true, description: true, createdBy: true, creatorUserId: true, ownerUserId: true,
      visibility: true, createdAt: true, revision: true, currentPublishedVersionId: true,
    };
    let rows;
    let total: number;
    let page = options.page;
    if (options.clampPage) {
      total = await db.rangeTemplate.count({ where });
      page = Math.min(options.page, Math.max(1, Math.ceil(total / options.pageSize)));
      const skip = (page - 1) * options.pageSize;
      rows = await db.rangeTemplate.findMany({ where, orderBy: newest, take: options.pageSize, ...(skip > 0 ? { skip } : {}), select });
    } else {
      [rows, total] = await Promise.all([
        db.rangeTemplate.findMany({ where, orderBy: newest, take: options.pageSize, select }),
        db.rangeTemplate.count({ where }),
      ]);
    }
    const creators = manager ? await this.creatorNames(workspaceId!, rows, db) : null;
    const items = rows.map(row => ({
      id: row.id, name: row.name || row.slug, visibility: row.visibility, createdAt: row.createdAt,
      status: row.visibility === 'platform' && row.currentPublishedVersionId ? 'published' : 'private',
      ...(creators ? {
        description: row.description, createdBy: resolveCreatorDisplay(row, creators),
        owned: row.ownerUserId === actor.id, revision: row.revision,
      } : {}),
    }));
    return { items, total, page, pageSize: options.pageSize };
  }

  private async queryImages(
    db: DbClient,
    access: ResolvedWorkbenchAccess,
    options: { page: number; pageSize: number; keyword?: string; clampPage?: boolean },
  ) {
    const { actor, can, scope, workspaceId, manager } = access;
    const space = scope!.isReadOnly ? null : await db.cloudWorkspace.findUnique({ where: { id: workspaceId! }, select: { activeCloudAccountContextId: true } });
    const active = space?.activeCloudAccountContextId ? await db.cloudAccountContext.findFirst({
      where: {
        id: space.activeCloudAccountContextId,
        cloudWorkspaceId: workspaceId!, provider: scope!.provider, accountUid: scope!.accountUid ?? '', status: 'ready',
      },
      select: { regionId: true },
    }) : null;
    if (!scope!.isReadOnly && !active) {
      return {
        items: [], total: null, page: 1, pageSize: options.pageSize,
        error: {
          code: 'image_catalog_unconfigured',
          message: manager && can('platform.settings.manage')
            ? '请检查当前云账号的镜像配置。' : '镜像目录尚未就绪，请联系平台管理员。',
        },
      };
    }
    const visibleImages: Prisma.PlatformImageAssetWhereInput[] = [
      ...(can('range.image.private.read') ? [{ ownerUserId: actor.id }] : []),
      { visibility: 'platform', ...(actor.role === 'admin' ? {} : { sourceSnapshot: { is: { isAvailable: true, cloudWorkspaceId: workspaceId! } } }) },
    ];
    const keyword = options.keyword?.trim() ?? '';
    const where: Prisma.PlatformImageAssetWhereInput = {
      cloudWorkspaceId: workspaceId!,
      ...(scope!.isReadOnly ? {} : { provider: scope!.provider, regionId: active?.regionId ?? '__no_active_region__' }),
      AND: [
        ...(!manager ? [{ OR: [{ creatorUserId: actor.id }, { creatorUserId: null, ownerUserId: actor.id }] }] : []),
        { OR: visibleImages },
        ...(keyword ? [{
          OR: [
            { displayName: { contains: keyword, mode: 'insensitive' as const } },
            { description: { contains: keyword, mode: 'insensitive' as const } },
          ],
        }] : []),
      ],
    };
    const select = {
      id: true, imageId: true, displayName: true, visibility: true, enabled: true, createdAt: true, creatorUserId: true,
      ownerUserId: true, description: true, sourceSnapshot: { select: { isAvailable: true, status: true } },
    };
    let rows;
    let total: number;
    let page = options.page;
    if (options.clampPage) {
      total = await db.platformImageAsset.count({ where });
      page = Math.min(options.page, Math.max(1, Math.ceil(total / options.pageSize)));
      const skip = (page - 1) * options.pageSize;
      rows = await db.platformImageAsset.findMany({ where, orderBy: newest, take: options.pageSize, ...(skip > 0 ? { skip } : {}), select });
    } else {
      [rows, total] = await Promise.all([
        db.platformImageAsset.findMany({ where, orderBy: newest, take: options.pageSize, select }),
        db.platformImageAsset.count({ where }),
      ]);
    }
    const [creators, imports] = await Promise.all([
      manager ? this.creatorNames(workspaceId!, rows, db) : null,
      manager && rows.length ? db.imageImportJob.findMany({
        where: {
          cloudWorkspaceId: workspaceId!, status: 'importing', cloudProvider: scope!.provider,
          ...(active ? { regionId: active.regionId } : {}),
          OR: [{ platformImageAssetId: { in: rows.map(row => row.id) } }, { imageId: { in: rows.map(row => row.imageId) } }],
        },
        select: { platformImageAssetId: true, imageId: true },
      }) : [],
    ]);
    const importingIds = new Set(imports.flatMap(job => [job.platformImageAssetId, job.imageId]));
    const items = rows.map(row => ({
      id: row.id, name: row.displayName, visibility: row.visibility, enabled: row.enabled, createdAt: row.createdAt,
      ...(creators ? {
        description: row.description, createdBy: resolveCreatorDisplay(row, creators),
        owned: row.ownerUserId === actor.id,
        sourceSnapshotAvailable: row.sourceSnapshot?.isAvailable === true,
        importing: importingIds.has(row.id) || importingIds.has(row.imageId) || /^Creating\b/i.test(row.sourceSnapshot?.status ?? ''),
      } : {}),
    }));
    return { items, total, page, pageSize: options.pageSize };
  }

  private async creatorNames(workspaceId: string, rows: { creatorUserId: string | null; ownerUserId?: string | null }[], db: DbClient = this.db) {
    const ids = [...new Set(rows.flatMap(row => [
      ...(row.creatorUserId ? [row.creatorUserId] : []),
      ...(row.ownerUserId ? [row.ownerUserId] : []),
    ]))];
    const users = ids.length ? await db.platformUser.findMany({
      where: { id: { in: ids }, OR: [{ cloudWorkspaceId: workspaceId }, { isPlatformManager: true, cloudWorkspaceId: null }] },
      select: { id: true, username: true },
    }) : [];
    return new Map(users.map(user => [user.id, user.username]));
  }

  private async instances(workspaceId: string, actor: SessionUserProfile, modes: string[], view: string, exceptions: boolean) {
    const where = Prisma.sql`"cloudWorkspaceId" = ${workspaceId} AND "instanceMode"::text IN (${Prisma.join(modes)})
      AND "status" <> 'destroyed'
      ${actor.role === 'admin' ? Prisma.empty : Prisma.sql`AND "ownerUserId" = ${actor.id}`}
      ${exceptions ? Prisma.sql`AND ("status" IN ('create_failed', 'destroy_failed') OR "powerControl"->>'state' IN ('unknown', 'partial'))
        ${actor.role === 'admin' ? Prisma.empty : Prisma.sql`AND "teachingAttemptId" IS NULL AND "teachingPaperItemId" IS NULL`}`
        : Prisma.sql`AND ("creatorUserId" = ${actor.id} OR ("creatorUserId" IS NULL AND "ownerUserId" = ${actor.id}))`}
      ${view === 'running' ? runningInstances : Prisma.empty}`;
    const [items, counts] = await Promise.all([
      this.db.$queryRaw<InstanceItem[]>(Prisma.sql`SELECT "id", "name", "instanceMode", "status", "powerControl"->>'state' AS "powerState",
        "powerControl"->>'phase' AS "powerPhase", "createdAt", "expiresAt" FROM "RangeInstance" WHERE ${where}
        ORDER BY "createdAt" DESC, "id" DESC LIMIT ${LIMIT}`),
      this.db.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`SELECT COUNT(*) AS total FROM "RangeInstance" WHERE ${where}`),
    ]);
    return { items, total: Number(counts[0].total) };
  }

  private async section<T>(read: () => Promise<WorkbenchSection<T>>): Promise<WorkbenchSection<T>> {
    try { return await read(); } catch {
      return { items: [], total: null, error: { code: 'section_unavailable', message: '暂时无法读取，请重试。' } };
    }
  }
}

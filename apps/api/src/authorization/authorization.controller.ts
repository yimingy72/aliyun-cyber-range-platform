import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { createHash, randomUUID } from 'node:crypto';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { compatibleRoleScope } from './platform-access';
import { customizablePermissions, effectivePermissions, PERMISSIONS } from './permission-catalog';
import { CreatePlatformRoleDto, AssignPlatformRoleDto, BindAccountWorkspaceDto, PlatformRoleQueryDto } from './authorization.dto';
import { lockAuthorization, assertAuthorizationManagers, hasCurrentOidcIdentity, assertNoPendingLearnerIdentityOperations } from './authorization-invariants';
import { recordPlatformAudit } from './platform-audit';
import { PlatformAccessService } from './platform-access.service';
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { isPlatformAdmin } from './platform-access';
import { provisioningBlocksAccess } from '../identity/import-policy';
import { assertCurrentDirectoryTarget } from '../identity/platform-accounts.service';
import { platformRbacMode } from './permission-catalog';
import { deleteRoleWithHistory, readRoleDeletion, roleDeletionChanged } from './role-deletion';

const roleInclude = { permissions: true, _count: { select: { assignments: { where: { status: 'active' as const } } } } } as const;
type RoleWithCounts = Prisma.PlatformRoleGetPayload<{ include: typeof roleInclude }>;

@Controller('admin/authorization')
@UseGuards(AdminAuthGuard)
export class AuthorizationController {
  constructor(private readonly access: PlatformAccessService, private readonly prisma: PrismaService) {}

  @Get('roles')
  async roles(@Req() request: AuthenticatedPlatformRequest, @Query() query: PlatformRoleQueryDto = {}) {
    await this.assertAssign(request);
    const { page, pageSize, paginated } = this.rolePagination(query);
    if (query.type !== undefined && !['all', 'preset', 'custom'].includes(query.type)
      || query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 192)) throw new BadRequestException('角色筛选条件无效。');
    await this.access.ensurePresetRoles();
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const search = query.search?.trim();
      const where: Prisma.PlatformRoleWhereInput = {
        ...(query.type && query.type !== 'all' ? { preset: query.type === 'preset' } : {}),
        ...(search ? { OR: ['name', 'key', 'description'].map(field => ({ [field]: { contains: search, mode: 'insensitive' } })) } : {}),
      };
      const roles = await tx.platformRole.findMany({ where, include: roleInclude, orderBy: { key: 'asc' },
        ...(paginated ? { skip: (page - 1) * pageSize, take: pageSize } : {}) });
      const items = await this.roleDtos(tx, roles);
      return paginated ? { items, total: await tx.platformRole.count({ where }), page, pageSize } : items;
    }, { isolationLevel: 'RepeatableRead' }));
  }

  @Get('roles/:id')
  async role(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    await this.assertAssign(request);
    await this.access.ensurePresetRoles();
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const role = await tx.platformRole.findUnique({ where: { id }, include: roleInclude });
      if (!role) throw new NotFoundException('角色不存在。');
      return (await this.roleDtos(tx, [role]))[0];
    }, { isolationLevel: 'RepeatableRead' }));
  }

  private async roleDtos(tx: Prisma.TransactionClient, roles: RoleWithCounts[]) {
    const members = await tx.userRoleAssignment.groupBy({ by: ['roleId', 'userId'],
      where: { roleId: { in: roles.map(role => role.id) }, status: 'active' } });
    const memberCounts = new Map<string, number>();
    for (const member of members) memberCounts.set(member.roleId, (memberCounts.get(member.roleId) ?? 0) + 1);
    return roles.map((role) => ({
      id: role.id,
      key: role.key,
      name: role.name,
      description: role.description,
      preset: role.preset,
      revision: role.revision,
      assignmentCount: role._count.assignments,
      availableScopes: ['platform', 'workspace', 'class'].filter(scope => compatibleRoleScope(role.key, role.preset,
        effectivePermissions(role.key, role.permissions.map(item => item.permission)), scope, scope === 'platform' ? '' : 'scope')),
      scopeTypes: ['platform', 'workspace', 'class'].filter(scope => compatibleRoleScope(role.key, role.preset,
        effectivePermissions(role.key, role.permissions.map(item => item.permission)), scope, scope === 'platform' ? '' : 'scope')),
      memberCount: memberCounts.get(role.id) ?? 0,
      permissions: effectivePermissions(role.key, role.permissions.map(item => item.permission)),
    }));
  }

  private rolePagination(query: { page?: string; pageSize?: string }) {
    const page = query.page === undefined ? 1 : Number(query.page);
    const pageSize = query.pageSize === undefined ? 20 : Number(query.pageSize);
    if (query.page !== undefined && (typeof query.page !== 'string' || !/^[1-9]\d*$/.test(query.page))
      || query.pageSize !== undefined && (typeof query.pageSize !== 'string' || !/^[1-9]\d*$/.test(query.pageSize))
      || !Number.isSafeInteger(page) || !Number.isSafeInteger(pageSize) || pageSize > 100
      || (page - 1) * pageSize > 2_147_483_647) throw new BadRequestException('页码须为有效正整数，每页最多100条。');
    return { page, pageSize, paginated: query.page !== undefined || query.pageSize !== undefined };
  }

  @Get('permissions')
  permissions(@Req() request: AuthenticatedPlatformRequest) {
    return this.assertAssign(request).then(() => Object.entries(PERMISSIONS)
      .filter(([key]) => key !== 'teaching.grade.publish') // Stored grants remain readable by older clients.
      .map(([key, label]) => ({ key, label, customizable: customizablePermissions([key]).length === 1,
      availableScopes: ['platform', 'workspace', 'class'].filter(scope => compatibleRoleScope('custom', false, [key], scope, scope === 'platform' ? '' : 'scope')) })));
  }

  @Post('roles')
  async createRole(@Req() request: AuthenticatedPlatformRequest, @Body() body: CreatePlatformRoleDto) {
    await this.assertAssign(request);
    const name = body.name?.trim() ?? '';
    const permissions = customizablePermissions(body.permissions ?? []);
    if (!name || name.length > 40 || permissions.length === 0 || permissions.length !== new Set(body.permissions).size) throw new ConflictException('请选择目录中的权限并填写角色名称。');
    if (!['platform', 'workspace', 'class'].some(scope => compatibleRoleScope('custom', false, permissions, scope, scope === 'platform' ? '' : 'scope'))) throw new ConflictException('这些功能没有共同适用范围，请将靶场、教学和全局账号功能分别建立角色后组合授予。');
    const description = body.description?.trim()?.slice(0, 120) || name;
    const operationId = body.operationId?.toLowerCase();
    const canonicalRequest = { name, description, permissions: [...permissions].sort() };
    const requestHash = createHash('sha256').update(JSON.stringify(canonicalRequest)).digest('hex');
    const id = operationId ? `role-operation-${createHash('sha256').update(JSON.stringify([request.adminUser.id, operationId])).digest('hex')}` : randomUUID();
    await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      if (operationId) {
        const role = await tx.platformRole.findUnique({ where: { id } });
        const audit = await tx.platformAuditEvent.findFirst({ where: { actorUserId: request.adminUser.id, action: 'platform_role_create',
          targetType: 'platform_authorization', targetId: id } });
        if (role || audit) {
          const changes = audit?.changes as { requestHash?: string; operationId?: string } | null;
          if (!role || role.preset || role.key !== `custom-${id}` || !audit || changes?.requestHash !== requestHash || changes.operationId !== operationId) {
            throw new ConflictException('角色创建操作已存在不同请求或缺少可核验记录，请核对原操作。');
          }
          return;
        }
      }
      await tx.platformRole.create({
        data: { id, key: `custom-${id}`, name, description, preset: false,
          permissions: { create: permissions.map((permission) => ({ permission })) } },
      });
      await recordPlatformAudit(tx, request, 'platform_role_create', id, { ...canonicalRequest, ...(operationId ? { operationId, requestHash } : {}) });
    }));
    return { id, key: `custom-${id}`, revision: 1 };
  }

  @Patch('roles/:id')
  async updateRole(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: CreatePlatformRoleDto) {
    await this.assertAssign(request);
    const permissions = customizablePermissions(body.permissions);
    if (!body.name.trim() || !permissions.length || permissions.length !== new Set(body.permissions).size) throw new ConflictException('请选择目录中的权限并填写角色名称。');
    if (!['platform', 'workspace', 'class'].some(scope => compatibleRoleScope('custom', false, permissions, scope, scope === 'platform' ? '' : 'scope'))) throw new ConflictException('这些功能没有共同适用范围，请分别建立角色后组合授予。');
    const affected = await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      const role = await tx.platformRole.findUnique({ where: { id }, include: { assignments: { where: { status: 'active' } }, permissions: true } });
      if (!role || role.preset) throw new ConflictException('预置角色不能修改，请复制为自定义角色。');
      const incompatible = role.assignments.filter(grant => !compatibleRoleScope(role.key, false, permissions, grant.scopeType, grant.scopeId));
      if (incompatible.length) throw new ConflictException({ code: 'role_scope_conflict', message: '新权限不适用于现有授权范围，请先调整授权。',
        assignments: incompatible.map(({ id, userId, scopeType, scopeId }) => ({ id, userId, scopeType, scopeId })) });
      if ((body.expectedVersion ?? body.expectedRevision) !== role.revision) throw new ConflictException('角色或关联授权已变化，请重新查看影响并确认。');
      const related = await tx.userRoleAssignment.findMany({ where: { roleId: id, status: { not: 'revoked' } }, select: { userId: true } });
      await assertNoPendingLearnerIdentityOperations(tx, related.map(item => item.userId));
      await tx.platformRole.update({ where: { id }, data: { name: body.name.trim(), description: body.description?.trim() || body.name.trim(),
        revision: { increment: 1 },
        permissions: { deleteMany: {}, create: permissions.map(permission => ({ permission })) } } });
      const users = [...new Set(role.assignments.map(item => item.userId))];
      await assertAuthorizationManagers(tx, false, users);
      await recordPlatformAudit(tx, request, 'platform_role_update', id, {
        before: { name: role.name, permissions: role.permissions.map(item => item.permission) },
        after: { name: body.name.trim(), permissions }, affectedUsers: users.length,
      });
      return users.length;
    }));
    return { id, affectedUsers: affected, revision: (body.expectedVersion ?? body.expectedRevision)! + 1 };
  }

  @Get('roles/:id/impact')
  async impact(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query() query: { page?: string; pageSize?: string } = {}) {
    await this.assertAssign(request);
    const { page, pageSize, paginated } = this.rolePagination(query);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const role = await tx.platformRole.findUnique({ where: { id } });
      if (!role) throw new NotFoundException('角色不存在。');
      const where = { roleId: id, status: 'active' as const };
      const items = await tx.userRoleAssignment.findMany({ where, orderBy: { id: 'asc' },
        ...(paginated ? { skip: (page - 1) * pageSize, take: pageSize } : {}),
        select: { id: true, scopeType: true, scopeId: true, user: { select: { id: true, loginUsername: true, displayName: true, status: true } } } });
      if (!paginated) return items;
      return { items, total: await tx.userRoleAssignment.count({ where }), page, pageSize, revision: role.revision };
    }, { isolationLevel: 'RepeatableRead' }));
  }

  @Get('roles/:id/deletion-impact')
  async deletionImpact(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query() query: { page?: string; pageSize?: string } = {}) {
    await this.assertAssign(request);
    const { page, pageSize } = this.rolePagination(query);
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await this.assertAssign(request, tx);
      const { role, accounts, blockedReason, impactToken } = await readRoleDeletion(tx, request, id);
      const offset = (page - 1) * pageSize;
      const items = accounts.slice(offset, offset + pageSize).map(({ id, loginUsername, displayName, scopeLabels }) => ({ id, loginUsername, displayName, scopeLabels }));
      return { items, total: accounts.length, page, pageSize, revision: role.revision, impactToken, blockedReason };
    }, { isolationLevel: 'RepeatableRead' }));
  }

  @Delete('roles/:id')
  async deleteRole(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('expectedRevision') expectedRevision: string,
    @Query('force') force?: string, @Query('impactToken') impactToken?: string) {
    await this.assertAssign(request);
    if (typeof expectedRevision !== 'string' || !/^[1-9]\d*$/.test(expectedRevision) || !Number.isSafeInteger(Number(expectedRevision))) {
      throw new BadRequestException('请选择有效角色版本。');
    }
    if (force !== undefined && force !== 'true' && force !== 'false') throw new BadRequestException('强制删除确认值无效。');
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      const impact = await readRoleDeletion(tx, request, id, Number(expectedRevision));
      if (impactToken !== undefined && impactToken !== impact.impactToken) throw new ConflictException(roleDeletionChanged);
      if (impact.blockedReason) throw new ConflictException(impact.blockedReason);
      if (impact.accounts.length && (force !== 'true' || impactToken !== impact.impactToken)) {
        throw new ConflictException('此角色关联账号，请先查看删除影响并确认强制删除。');
      }
      return deleteRoleWithHistory(tx, request, impact);
    }));
  }

  @Get('assignments')
  async assignments(@Req() request: AuthenticatedPlatformRequest) {
    await this.assertAssign(request);
    return runInSystemCloudWorkspaceScope(() => this.prisma.userRoleAssignment.findMany({ where: { status: 'active' },
      include: { role: true, user: { select: { id: true, loginUsername: true, displayName: true } } }, orderBy: { createdAt: 'desc' } }));
  }

  @Post('assignments')
  async assign(@Req() request: AuthenticatedPlatformRequest, @Body() body: AssignPlatformRoleDto) {
    await this.assertAssign(request);
    await this.access.ensurePresetRoles();
    const { userId, roleKey, scopeType, scopeId } = body;
    const result = await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      const role = await tx.platformRole.findUnique({ where: { key: roleKey }, include: { permissions: true } });
      if (!role) throw new ConflictException('角色不存在。');
      if (body.expectedRevision !== undefined && body.expectedRevision !== role.revision) throw new ConflictException('角色或关联授权已变化，请重新查看后授予。');
      const permissions = effectivePermissions(role.key, role.permissions.map(item => item.permission));
      if (!compatibleRoleScope(role.key, role.preset, permissions, scopeType, scopeId)) {
        throw new ConflictException('角色和范围不匹配。靶场、教学和全局账号权限请按适用范围分别授予。');
      }
      const user = await tx.platformUser.findUnique({ where: { id: userId } });
      if (!user) throw new NotFoundException('账号不存在。');
      const workspaceId = await assertCurrentDirectoryTarget(tx, request, userId);
      await assertNoPendingLearnerIdentityOperations(tx, [userId]);
      if (user.status !== 'active') throw new NotFoundException('账号不存在。');
      if (role.key === 'platform_admin' && user.lifecycleType !== 'staff') throw new ConflictException('平台管理员须使用职工账号。');
      if (role.key === 'learner' && user.lifecycleType !== 'class_managed') throw new ConflictException('职工或待核验账号不能通过授予学员角色转换生命周期，请从班级身份核验流程处理。');
      if (scopeType === 'workspace') {
        if (workspaceId && scopeId !== workspaceId) throw new NotFoundException('当前范围内工作空间不存在。');
        const workspace = await tx.cloudWorkspace.findUnique({ where: { id: scopeId } });
        if (!workspace || workspace.archivedAt) throw new NotFoundException('工作空间不存在。');
        if (user.cloudWorkspaceId !== scopeId) throw new ConflictException('请先由平台管理员将账号明确纳管到目标云空间，不能跨空间授权。');
      }
      if (scopeType === 'class') {
        const targetClass = await tx.teachingClass.findFirst({ where: { id: scopeId, deletedAt: null,
          cloudWorkspaceId: workspaceId ?? { not: null }, cloudWorkspace: { archivedAt: null } } });
        if (!targetClass) throw new NotFoundException('班级不存在或尚未确认云空间归属。');
        if (user.cloudWorkspaceId !== targetClass.cloudWorkspaceId) throw new ConflictException('账号固定云空间与班级归属不一致。');
      }
      const assignment = await tx.userRoleAssignment.upsert({
        where: { userId_roleId_scopeType_scopeId: { userId, roleId: role.id, scopeType, scopeId } },
        create: { id: randomUUID(), userId, roleId: role.id, scopeType, scopeId, grantedByUserId: request.adminUser.id },
        update: { status: 'active', revokedAt: null, grantedByUserId: request.adminUser.id },
      });
      if (scopeType === 'workspace') await tx.workspaceMembership.upsert({
        where: { userId_cloudWorkspaceId: { userId, cloudWorkspaceId: scopeId } },
        create: { id: randomUUID(), userId, cloudWorkspaceId: scopeId, source: 'platform' }, update: {},
      });
      await tx.platformRole.update({ where: { id: role.id }, data: { revision: { increment: 1 } } });
      await recordPlatformAudit(tx, request, 'platform_role_assign', assignment.id, { userId, roleKey, scopeType, scopeId });
      return assignment;
    }));
    return result;
  }

  @Delete('assignments/:id')
  async revoke(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    await this.assertAssign(request);
    await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      const assignment = await tx.userRoleAssignment.findUnique({ where: { id }, include: { role: true } });
      if (!assignment || assignment.status !== 'active') throw new NotFoundException('授权不存在。');
      const workspaceId = await assertCurrentDirectoryTarget(tx, request, assignment.userId);
      if (workspaceId && assignment.scopeType !== 'platform') {
        const targetWorkspaceId = assignment.scopeType === 'workspace' ? assignment.scopeId
          : (await tx.teachingClass.findUnique({ where: { id: assignment.scopeId }, select: { cloudWorkspaceId: true } }))?.cloudWorkspaceId;
        if (targetWorkspaceId !== workspaceId) throw new NotFoundException('授权不存在。');
      }
      await assertNoPendingLearnerIdentityOperations(tx, [assignment.userId]);
      await tx.userRoleAssignment.update({ where: { id }, data: { status: 'revoked', revokedAt: new Date() } });
      await tx.platformRole.update({ where: { id: assignment.roleId }, data: { revision: { increment: 1 } } });
      await assertAuthorizationManagers(tx, assignment.role.key === 'platform_admin', [assignment.userId]);
      await recordPlatformAudit(tx, request, 'platform_role_revoke', id, { userId: assignment.userId, roleKey: assignment.role.key, scopeType: assignment.scopeType, scopeId: assignment.scopeId });
    }));
    return { id, revoked: true };
  }

  @Post('accounts/:id/workspace')
  async bindAccountWorkspace(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: BindAccountWorkspaceDto) {
    try { return await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      if (!await this.access.platformAdmin(request.adminUser, await this.access.grants(request.adminUser.id, tx))) throw new ForbiddenException('仅平台管理员可纳管账号云空间。');
      const target = await tx.cloudWorkspace.findUnique({ where: { id: body.cloudWorkspaceId } });
      if (!target || target.archivedAt || target.isReadOnly || !target.accountUid) throw new ConflictException('请选择已确认且可写的云空间。');
      const user = await tx.platformUser.findUnique({ where: { id } });
      if (!user) throw new NotFoundException('账号不存在。');
      await assertNoPendingLearnerIdentityOperations(tx, [id]);
      if (user.status !== 'active') throw new NotFoundException('账号不存在。');
      if (user.cloudWorkspaceId || user.isPlatformManager || await this.access.platformAdmin({ id, role: 'user' }, await this.access.grants(id, tx))) throw new ConflictException('已绑定账号或平台管理员不能通过纳管接口更换空间。');
      // Null class workspaces remain pending; the separate class confirmation checks every account home.
      if (await tx.classEnrollment.count({ where: { userId: id, removedAt: null, class: { deletedAt: null,
        cloudWorkspaceId: { not: target.id } } } })) throw new ConflictException('账号仍关联其它空间班级，请先核验归属。');
      if (await tx.classTeacher.count({ where: { userId: id, class: { deletedAt: null, cloudWorkspaceId: { not: target.id } } } })) throw new ConflictException('任课班级仍关联其它空间，请先核验归属。');
      const otherSpace = { cloudWorkspaceId: { not: target.id } };
      const owners = await Promise.all([
        tx.platformImageAsset.count({ where: { ownerUserId: id, ...otherSpace } }),
        tx.rangeTemplate.count({ where: { ownerUserId: id, ...otherSpace } }),
        tx.rangeInstance.count({ where: { ownerUserId: id, ...otherSpace } }),
        tx.singleInstanceBatch.count({ where: { ownerUserId: id, ...otherSpace } }),
        tx.imageImportJob.count({ where: { ownerUserId: id, ...otherSpace } }),
        tx.packedImageArtifact.count({ where: { ownerUserId: id, ...otherSpace } }),
        tx.platformImageTag.count({ where: { createdByUserId: id, ...otherSpace } }),
        tx.singleInstanceNetworkProfile.count({ where: { createdByUserId: id, ...otherSpace } }),
        tx.billingLedgerResource.count({ where: { ownerUserId: id, ...otherSpace } }),
      ]);
      if (owners.some(count => count > 0)) throw new ConflictException('账号仍拥有其它空间的素材或资源，请先核验历史归属。');
      const updated = await tx.platformUser.update({ where: { id }, data: { cloudWorkspaceId: target.id, selectedCloudWorkspaceId: null } });
      await tx.workspaceMembership.upsert({ where: { userId_cloudWorkspaceId: { userId: id, cloudWorkspaceId: target.id } },
        create: { id: randomUUID(), userId: id, cloudWorkspaceId: target.id, source: 'administrator_binding' }, update: {} });
      await recordPlatformAudit(tx, request, 'platform_account_workspace_bind', id,
        { before: { cloudWorkspaceId: null }, after: { cloudWorkspaceId: target.id } }, 'platform_account');
      return { id: updated.id, cloudWorkspaceId: updated.cloudWorkspaceId };
    })); } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new ConflictException('目标空间已有相同内部用户名，账号身份保持不变，请先由管理员核验冲突。');
      throw error;
    }
  }

  private async assertAssign(request: AuthenticatedPlatformRequest, db?: Prisma.TransactionClient) {
    if (platformRbacMode() === 'enforce') {
      const client = db ?? this.prisma;
      const account = await runInSystemCloudWorkspaceScope(() => client.platformUser.findUnique({ where: { id: request.adminUser.id }, include: accountAccessInclude }));
      const grants = await this.access.grants(request.adminUser.id, client);
      const provisioning = await runInSystemCloudWorkspaceScope(() => client.identityProvisioning.findFirst({ where: { platformUserId: request.adminUser.id, NOT: { phase: 'completed' } }, select: { phase: true } }));
      if (!account || !hasCurrentOidcIdentity(account) || accountAccessIssue(account) || provisioningBlocksAccess(provisioning?.phase ?? null) || !isPlatformAdmin(grants, request.adminUser.id, false, 'enforce')) throw new ForbiddenException('无权授予角色。');
    }
    const decision = await this.access.allows(request.adminUser, 'iam.role.assign', { type: 'platform' }, undefined, db);
    if (!decision.ok) throw new ForbiddenException('无权授予角色。');
  }
}

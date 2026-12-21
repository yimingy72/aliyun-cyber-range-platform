import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { createHash, randomUUID } from 'node:crypto';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { compatibleRoleScope, CORE_PLATFORM_ADMIN_PERMISSIONS, defaultOverrideScope, permissionsForTarget, requiresWorkspaceForOverride, type AccessGrant } from './platform-access';
import { customizablePermissions, effectivePermissions, isPermission, LEARNER_SELF_PERMISSIONS, PERMISSIONS, type PermissionKey } from './permission-catalog';
import { CreatePlatformRoleDto, AssignPlatformRoleDto, BindAccountWorkspaceDto, PlatformRoleQueryDto, UpdateAccountAccessDto } from './authorization.dto';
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
      const actorGrants = await this.access.grants(request.adminUser.id, tx);
      const actorPermissions = permissionsForTarget(actorGrants, request.adminUser.id, { type: 'platform' });
      const targetBeforeGrants = await this.access.grants(userId, tx);
      const targetScope = scopeType === 'platform' ? { type: 'platform' as const } : { type: scopeType, id: scopeId };
      const targetBeforeScopePerms = permissionsForTarget(targetBeforeGrants, userId, targetScope);
      for (const perm of permissions) {
        if (!targetBeforeScopePerms.has(perm) && !actorPermissions.has(perm)) {
          throw new ForbiddenException('当前账号无法授予超出自身权限范围的角色。');
        }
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

  @Put('accounts/:id/access')
  async updateAccountAccess(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: UpdateAccountAccessDto) {
    await this.assertAssign(request);
    await this.access.ensurePresetRoles();
    if (body.roles === undefined && body.permissionOverrides === undefined) {
      throw new BadRequestException('请提供需要更新的角色或权限配置。');
    }
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      await lockAuthorization(tx);
      await this.assertAssign(request, tx);
      const user = await tx.platformUser.findUnique({
        where: { id },
        include: {
          roleAssignments: { where: { status: 'active' }, include: { role: { include: { permissions: true } } } },
          permissionOverrides: true,
        },
      });
      if (!user || user.accountDeletedAt) throw new NotFoundException('账号不存在。');
      const workspaceId = await assertCurrentDirectoryTarget(tx, request, id);
      await assertNoPendingLearnerIdentityOperations(tx, [id]);
      if (user.lifecycleType === 'legacy_review') throw new ConflictException('待核验账号暂不能直接编辑角色与权限，请先完成核验。');

      const actorGrants = await this.access.grants(request.adminUser.id, tx);
      const actorPermissions = permissionsForTarget(actorGrants, request.adminUser.id, { type: 'platform' });
      const targetBeforeGrants = await this.access.grants(id, tx);
      const allClassIds = new Set<string>(
        user.roleAssignments.filter(a => a.scopeType === 'class' && a.scopeId).map(a => a.scopeId),
      );
      for (const item of body.roles ?? []) {
        if (item.scopeType === 'class' && item.scopeId) allClassIds.add(item.scopeId);
      }
      const collectEffective = (grants: readonly AccessGrant[]) => {
        const set = new Set<PermissionKey>(permissionsForTarget(grants, id, { type: 'platform' }));
        if (user.cloudWorkspaceId) {
          for (const p of permissionsForTarget(grants, id, { type: 'workspace', id: user.cloudWorkspaceId })) set.add(p);
        }
        for (const classId of allClassIds) {
          for (const p of permissionsForTarget(grants, id, { type: 'class', id: classId })) set.add(p);
        }
        return set;
      };
      const targetBeforePermissions = collectEffective(targetBeforeGrants);

      const beforeRoles = user.roleAssignments.map(a => ({ roleKey: a.role.key, scopeType: a.scopeType, scopeId: a.scopeId }));
      const beforeOverrides = user.permissionOverrides.map(o => ({ permission: o.permission, effect: o.effect }));

      const touchedRoleIds = new Set<string>();
      let needsAdminCheck = user.roleAssignments.some(a => a.role.key === 'platform_admin' && a.scopeType === 'platform');
      let targetIsPlatformAdmin = needsAdminCheck;

      if (body.roles !== undefined) {
        const dedupedKeys = new Set<string>();
        const desired: Array<{ roleId: string; roleKey: string; scopeType: 'platform' | 'workspace' | 'class'; scopeId: string }> = [];
        const roleRows = body.roles.length
          ? await tx.platformRole.findMany({ where: { key: { in: body.roles.map(r => r.roleKey) } }, include: { permissions: true } })
          : [];

        for (const item of body.roles) {
          const composite = `${item.roleKey}:${item.scopeType}:${item.scopeId}`;
          if (dedupedKeys.has(composite)) throw new BadRequestException('请勿重复提交相同的角色及授权范围。');
          dedupedKeys.add(composite);
          const role = roleRows.find(r => r.key === item.roleKey);
          if (!role) throw new ConflictException('所选角色不存在。');
          if (item.expectedRevision !== undefined && item.expectedRevision !== role.revision) {
            throw new ConflictException('角色或关联授权已变化，请刷新后重试。');
          }
          if (role.key === 'platform_admin' && user.lifecycleType !== 'staff') {
            throw new ConflictException('平台管理员须使用职工账号。');
          }
          if (role.key === 'learner' && user.lifecycleType !== 'class_managed') {
            throw new ConflictException('职工账号不能直接授予学员角色。');
          }
          const rolePerms = effectivePermissions(role.key, role.permissions.map(p => p.permission));
          if (!compatibleRoleScope(role.key, role.preset, rolePerms, item.scopeType, item.scopeId)) {
            throw new ConflictException(`角色「${role.name}」与所选授权范围不匹配。`);
          }
          if (item.scopeType === 'workspace') {
            if (workspaceId && item.scopeId !== workspaceId) throw new NotFoundException('当前范围内工作空间不存在。');
            const workspace = await tx.cloudWorkspace.findUnique({ where: { id: item.scopeId } });
            if (!workspace || workspace.archivedAt) throw new NotFoundException('工作空间不存在。');
            if (user.cloudWorkspaceId !== item.scopeId) throw new ConflictException('账号所属云空间与所选范围不一致，请先纳管工作空间。');
          }
          if (item.scopeType === 'class') {
            const targetClass = await tx.teachingClass.findFirst({ where: { id: item.scopeId, deletedAt: null,
              cloudWorkspaceId: workspaceId ?? { not: null }, cloudWorkspace: { archivedAt: null } } });
            if (!targetClass) throw new NotFoundException('班级不存在或尚未确认云空间归属。');
            if (user.cloudWorkspaceId !== targetClass.cloudWorkspaceId) throw new ConflictException('账号固定云空间与班级归属不一致。');
          }
          const alreadyAssigned = user.roleAssignments.some(a => a.roleId === role.id && a.scopeType === item.scopeType && a.scopeId === item.scopeId);
          if (!alreadyAssigned) {
            for (const perm of rolePerms) {
              if (!actorPermissions.has(perm)) {
                throw new ForbiddenException('当前账号无法授予超出自身权限范围的角色。');
              }
            }
          }
          desired.push({ roleId: role.id, roleKey: role.key, scopeType: item.scopeType, scopeId: item.scopeId });
        }

        if (id === request.adminUser.id && !desired.some(d => d.roleKey === 'platform_admin' && d.scopeType === 'platform')) {
          throw new ConflictException('不能移除当前登录管理员本人的平台管理员角色。');
        }
        targetIsPlatformAdmin = desired.some(d => d.roleKey === 'platform_admin' && d.scopeType === 'platform');
        if (targetIsPlatformAdmin) needsAdminCheck = true;

        for (const existing of user.roleAssignments) {
          const keep = desired.some(d => d.roleId === existing.roleId && d.scopeType === existing.scopeType && d.scopeId === existing.scopeId);
          if (!keep) {
            await tx.userRoleAssignment.update({ where: { id: existing.id }, data: { status: 'revoked', revokedAt: new Date() } });
            touchedRoleIds.add(existing.roleId);
          }
        }
        for (const item of desired) {
          const exists = user.roleAssignments.some(a => a.roleId === item.roleId && a.scopeType === item.scopeType && a.scopeId === item.scopeId);
          if (!exists) {
            await tx.userRoleAssignment.upsert({
              where: { userId_roleId_scopeType_scopeId: { userId: id, roleId: item.roleId, scopeType: item.scopeType, scopeId: item.scopeId } },
              create: { id: randomUUID(), userId: id, roleId: item.roleId, scopeType: item.scopeType, scopeId: item.scopeId, grantedByUserId: request.adminUser.id },
              update: { status: 'active', revokedAt: null, grantedByUserId: request.adminUser.id },
            });
            if (item.scopeType === 'workspace') {
              await tx.workspaceMembership.upsert({
                where: { userId_cloudWorkspaceId: { userId: id, cloudWorkspaceId: item.scopeId } },
                create: { id: randomUUID(), userId: id, cloudWorkspaceId: item.scopeId, source: 'platform' },
                update: {},
              });
            }
            touchedRoleIds.add(item.roleId);
          }
        }
        if (touchedRoleIds.size) {
          await tx.platformRole.updateMany({ where: { id: { in: [...touchedRoleIds] } }, data: { revision: { increment: 1 } } });
        }
      }

      if (body.permissionOverrides !== undefined) {
        const learnerSelfSet = new Set<string>(LEARNER_SELF_PERMISSIONS);
        const learnerOnlySet = new Set<string>(['module.assessment.access', 'learning.task.participate']);
        const seen = new Set<string>();
        const normalized: Array<{ permission: PermissionKey; effect: 'grant' | 'deny'; scopeType: 'platform' | 'workspace' | 'class'; scopeId: string }> = [];
        for (const item of body.permissionOverrides) {
          if (!isPermission(item.permission)) throw new BadRequestException(`无效的权限标识：${item.permission}`);
          if (seen.has(item.permission)) throw new BadRequestException('请勿重复提交相同的权限覆盖项。');
          seen.add(item.permission);
          if (item.effect === 'grant') {
            if (user.lifecycleType === 'staff' && learnerOnlySet.has(item.permission)) {
              throw new ConflictException('职工账号不能授予仅限学员的学习中心权限。');
            }
            if (user.lifecycleType === 'class_managed' && !learnerSelfSet.has(item.permission)) {
              throw new ConflictException('学员账号不能授予平台管理、靶场或教学权限。');
            }
            if (requiresWorkspaceForOverride(item.permission) && !user.cloudWorkspaceId && !targetIsPlatformAdmin) {
              throw new ConflictException('该账号尚未绑定所属云空间，无法授予工作空间范围的靶场或教学权限。');
            }
            if (!targetBeforePermissions.has(item.permission) && !actorPermissions.has(item.permission)) {
              throw new ForbiddenException('当前账号无法授予超出自身权限范围的细粒度权限。');
            }
          }
          if (id === request.adminUser.id && item.effect === 'deny' && (CORE_PLATFORM_ADMIN_PERMISSIONS as readonly string[]).includes(item.permission)) {
            throw new ConflictException('不能移除当前登录管理员本人的核心管理权限。');
          }
          const scope = item.effect === 'deny'
            ? { scopeType: 'platform' as const, scopeId: '' }
            : defaultOverrideScope(item.permission, user.cloudWorkspaceId);
          normalized.push({ permission: item.permission, effect: item.effect, ...scope });
        }
        if (normalized.some(item => item.effect === 'deny' && (CORE_PLATFORM_ADMIN_PERMISSIONS as readonly string[]).includes(item.permission))) {
          needsAdminCheck = true;
        }
        await tx.userPermissionOverride.deleteMany({ where: { userId: id } });
        if (normalized.length) {
          await tx.userPermissionOverride.createMany({
            data: normalized.map(item => ({
              userId: id,
              permission: item.permission,
              effect: item.effect,
              scopeType: item.scopeType,
              scopeId: item.scopeId,
              grantedByUserId: request.adminUser.id,
            })),
          });
          if (user.cloudWorkspaceId && normalized.some(item => item.effect === 'grant' && item.scopeType === 'workspace')) {
            await tx.workspaceMembership.upsert({
              where: { userId_cloudWorkspaceId: { userId: id, cloudWorkspaceId: user.cloudWorkspaceId } },
              create: { id: randomUUID(), userId: id, cloudWorkspaceId: user.cloudWorkspaceId, source: 'platform' },
              update: {},
            });
          }
        }
      }

      const afterGrants = await this.access.grants(id, tx);
      const targetAfterPermissions = collectEffective(afterGrants);
      for (const perm of targetAfterPermissions) {
        if (!targetBeforePermissions.has(perm) && !actorPermissions.has(perm)) {
          throw new ForbiddenException('当前账号无法授予超出自身权限范围的权限。');
        }
      }

      await assertAuthorizationManagers(tx, needsAdminCheck, [id]);

      const [updatedAssignments, updatedOverrides] = await Promise.all([
        tx.userRoleAssignment.findMany({ where: { userId: id, status: 'active' }, include: { role: true } }),
        tx.userPermissionOverride.findMany({ where: { userId: id }, orderBy: { permission: 'asc' } }),
      ]);
      const afterRoles = updatedAssignments.map(a => ({ roleKey: a.role.key, scopeType: a.scopeType, scopeId: a.scopeId }));
      const afterOverrides = updatedOverrides.map(o => ({ permission: o.permission, effect: o.effect }));
      const effective = [...targetAfterPermissions];

      await recordPlatformAudit(tx, request, 'platform_account_access_update', id, {
        userId: id,
        before: { roles: beforeRoles, permissionOverrides: beforeOverrides },
        after: { roles: afterRoles, permissionOverrides: afterOverrides },
      }, 'platform_account');

      return {
        userId: id,
        roles: afterRoles,
        permissionOverrides: updatedOverrides.map(o => ({ id: o.id, permission: o.permission, effect: o.effect, scopeType: o.scopeType, scopeId: o.scopeId })),
        effectivePermissions: effective,
      };
    }));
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

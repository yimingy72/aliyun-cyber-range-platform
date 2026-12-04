import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { BadRequestException, Controller, ForbiddenException, Get, Header, NotFoundException, Query, Req, UseGuards } from '@nestjs/common';

import { AdminAuthGuard } from '../admin/admin-auth.guard';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { platformRbacMode } from '../authorization/permission-catalog';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { PrismaService } from '../database/prisma.service';
import { readTeachingBilling, type TeachingBillingQuery, type TeachingBillingScope } from './teaching-billing-query';
import { readTeachingBillingOptions } from './teaching-billing-options';
import { TeachingClassService } from './teaching-class.service';

const OPTIONS = new Set(['kind', 'classId', 'search', 'page', 'pageSize']);
const FILTERS = new Set(['view', 'classId', 'learnerId', 'taskId', 'billCycle', 'mode', 'status', 'page', 'pageSize']);

function pagination(value: string | undefined, fallback: number, maximum: number) {
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > maximum) throw new BadRequestException('教学账单分页参数无效。');
  return Number(value);
}

function validateQuery(query: Record<string, string | undefined>, keys: ReadonlySet<string>) {
  for (const [key, value] of Object.entries(query)) {
    if (!keys.has(key) || typeof value !== 'string' || !value || value.trim() !== value || value.includes('\0') || value.length > 192) {
      throw new BadRequestException('教学账单筛选参数无效。');
    }
  }
}

function pageParams(query: Record<string, string | undefined>) {
  return { page: pagination(query.page, 1, Math.floor(Number.MAX_SAFE_INTEGER / 100)), pageSize: pagination(query.pageSize, 20, 100) };
}

function billingQuery(query: Record<string, string | undefined>): TeachingBillingQuery {
  validateQuery(query, FILTERS);
  const { view = 'classes', classId, learnerId, taskId, billCycle, mode, status } = query;
  if (view !== 'classes' && view !== 'learners' && view !== 'items') throw new BadRequestException('教学账单视图无效。');
  if (billCycle && !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(billCycle)) throw new BadRequestException('账期格式应为 YYYY-MM。');
  if (mode !== undefined && mode !== 'single' && mode !== 'range') throw new BadRequestException('环境类型无效。');
  if (status !== undefined && status !== 'billed' && status !== 'pending' && status !== 'shared' && status !== 'needs_review') {
    throw new BadRequestException('出账状态无效。');
  }
  return { view, classId, learnerId, taskId, billCycle, mode, status, ...pageParams(query) };
}

@Controller('admin/teaching/billing')
@UseGuards(AdminAuthGuard)
export class TeachingBillingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly classes: TeachingClassService,
    private readonly access: PlatformAccessService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() request: AuthenticatedPlatformRequest, @Query() query: Record<string, string | undefined>) {
    const filters = billingQuery(query);
    return this.inFeeScope(request, (tx, scope) => readTeachingBilling(tx, scope, filters));
  }

  @Get('options')
  @Header('Cache-Control', 'private, no-store')
  options(@Req() request: AuthenticatedPlatformRequest, @Query() query: Record<string, string | undefined>) {
    validateQuery(query, OPTIONS);
    const { kind, classId, search } = query;
    if (kind !== 'classes' && kind !== 'learners' && kind !== 'tasks') throw new BadRequestException('教学账单候选分类无效。');
    return this.inFeeScope(request, (tx, scope) => readTeachingBillingOptions(tx, scope, { kind, classId, search, ...pageParams(query) }));
  }

  private inFeeScope<T>(request: AuthenticatedPlatformRequest, read: (tx: Prisma.TransactionClient, scope: TeachingBillingScope) => Promise<T>) {
    if (platformRbacMode() !== 'enforce') throw new ForbiddenException('平台授权尚未启用，暂不开放教学账单。');
    return runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
      const workspaceId = await this.classes.workspaceId(request.adminUser, request.headers['x-cloud-workspace-id'], tx);
      const authorization = await this.access.teaching(request.adminUser, 'teaching.billing.read', workspaceId, undefined, tx);
      if (!authorization.ok) throw new ForbiddenException('无权查看该空间的教学费用。');
      const workspace = await tx.cloudWorkspace.findFirst({ where: { id: workspaceId, archivedAt: null }, select: { id: true } });
      if (!workspace) throw new NotFoundException('云空间不存在或已归档。');
      return read(tx, { workspaceId, classIds: null });
    }, { isolationLevel: 'RepeatableRead' }));
  }
}

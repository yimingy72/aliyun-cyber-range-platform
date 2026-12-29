import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { billingDayText } from './billing-window';
import {
  billingDayBoundsUtc,
  OPENSTACK_BILLING_ESTIMATE_LABEL,
  OPENSTACK_BILLING_SOURCE,
  OPENSTACK_PRICING_UNCONFIGURED_LABEL,
  resolvePricingVersionAt,
  type OpenStackContainerPricingMode,
  type OpenStackPricingStatus,
  type OpenStackPricingVersionRecord,
} from './openstack-billing-estimator';

export type CreateOpenStackPricingVersionInput = {
  effectiveAt?: string;
  note?: string;
  currency?: string;
  flavorPricesJson?: Record<string, string | number>;
  defaultVcpuHourlyPrice?: string | number;
  defaultMemoryGbHourlyPrice?: string | number;
  cinderGbHourlyPrice?: string | number;
  floatingIpHourlyPrice?: string | number;
  swiftGbMonthlyPrice?: string | number;
  containerPricingMode?: OpenStackContainerPricingMode;
  containerCpuHourlyPrice?: string | number;
  containerMemoryGbHourlyPrice?: string | number;
  containerHostHourlyPrice?: string | number;
  chargeComputeWhenStopped?: boolean;
};

export type OpenStackPricingListResponse = {
  billingSource: typeof OPENSTACK_BILLING_SOURCE;
  billingSourceLabel: string;
  pricingStatus: OpenStackPricingStatus;
  pricingStatusLabel: string;
  currentVersion: OpenStackPricingVersionRecord | null;
  versions: OpenStackPricingVersionRecord[];
};

const PRICE_PATTERN = /^\d+(?:\.\d{1,6})?$/;

function parsePriceValue(value: string | number | undefined, fieldName: string): string {
  if (value === undefined || value === null || value === '') return '0';
  const text = typeof value === 'number' ? String(value) : String(value).trim();
  if (!PRICE_PATTERN.test(text)) {
    throw new BadRequestException(`价格字段 ${fieldName} 必须为非负数字（最多 6 位小数）。`);
  }
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1_000_000) {
    throw new BadRequestException(`价格字段 ${fieldName} 超出合法范围。`);
  }
  return text;
}

function normalizeFlavorPrices(
  raw: Record<string, string | number> | undefined,
): Record<string, string> {
  if (!raw) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('flavorPricesJson 必须为 Flavor 名称到每小时单价的映射对象。');
  }
  const entries = Object.entries(raw);
  if (entries.length > 500) {
    throw new BadRequestException('单个价格版本最多配置 500 个 Flavor 单价。');
  }
  const normalized: Record<string, string> = {};
  for (const [key, val] of entries) {
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.length > 128) {
      throw new BadRequestException('Flavor 名称或 ID 不能为空且长度不能超过 128。');
    }
    normalized[trimmedKey] = parsePriceValue(val, `flavorPricesJson.${trimmedKey}`);
  }
  return normalized;
}

function toRecord(row: {
  id: string;
  cloudWorkspaceId: string;
  version: number;
  effectiveAt: Date;
  createdByUserId: string | null;
  note: string | null;
  currency: string;
  flavorPricesJson: Prisma.JsonValue;
  defaultVcpuHourlyPrice: Prisma.Decimal;
  defaultMemoryGbHourlyPrice: Prisma.Decimal;
  cinderGbHourlyPrice: Prisma.Decimal;
  floatingIpHourlyPrice: Prisma.Decimal;
  swiftGbMonthlyPrice: Prisma.Decimal;
  containerPricingMode: string;
  containerCpuHourlyPrice: Prisma.Decimal;
  containerMemoryGbHourlyPrice: Prisma.Decimal;
  containerHostHourlyPrice: Prisma.Decimal;
  chargeComputeWhenStopped: boolean;
  createdAt: Date;
  updatedAt: Date;
}): OpenStackPricingVersionRecord {
  const flavorPricesJson =
    row.flavorPricesJson && typeof row.flavorPricesJson === 'object' && !Array.isArray(row.flavorPricesJson)
      ? Object.fromEntries(
          Object.entries(row.flavorPricesJson as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '0')]),
        )
      : {};
  return {
    id: row.id,
    cloudWorkspaceId: row.cloudWorkspaceId,
    version: row.version,
    effectiveAt: row.effectiveAt,
    createdByUserId: row.createdByUserId,
    note: row.note,
    currency: row.currency,
    flavorPricesJson,
    defaultVcpuHourlyPrice: row.defaultVcpuHourlyPrice.toFixed(),
    defaultMemoryGbHourlyPrice: row.defaultMemoryGbHourlyPrice.toFixed(),
    cinderGbHourlyPrice: row.cinderGbHourlyPrice.toFixed(),
    floatingIpHourlyPrice: row.floatingIpHourlyPrice.toFixed(),
    swiftGbMonthlyPrice: row.swiftGbMonthlyPrice.toFixed(),
    containerPricingMode: row.containerPricingMode === 'quota' ? 'quota' : 'host_share',
    containerCpuHourlyPrice: row.containerCpuHourlyPrice.toFixed(),
    containerMemoryGbHourlyPrice: row.containerMemoryGbHourlyPrice.toFixed(),
    containerHostHourlyPrice: row.containerHostHourlyPrice.toFixed(),
    chargeComputeWhenStopped: row.chargeComputeWhenStopped,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class OpenStackPricingService {
  constructor(private readonly prisma: PrismaService) {}

  async listVersionsForWorkspace(cloudWorkspaceId: string): Promise<OpenStackPricingVersionRecord[]> {
    const rows = await this.prisma.openStackPricingVersion.findMany({
      where: { cloudWorkspaceId },
      orderBy: [{ version: 'desc' }],
    });
    return rows.map(toRecord);
  }

  async listPricing(now = new Date()): Promise<OpenStackPricingListResponse> {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) {
      throw new ForbiddenException('Cloud workspace scope is required');
    }
    if (scope.provider !== 'openstack') {
      throw new ConflictException('仅 OpenStack 私有云工作空间支持版本化内部估算价格表。');
    }
    const versions = await this.listVersionsForWorkspace(scope.cloudWorkspaceId);
    const currentVersion = resolvePricingVersionAt(now, versions);
    const pricingStatus: OpenStackPricingStatus = currentVersion ? 'configured' : 'unconfigured';
    return {
      billingSource: OPENSTACK_BILLING_SOURCE,
      billingSourceLabel: OPENSTACK_BILLING_ESTIMATE_LABEL,
      pricingStatus,
      pricingStatusLabel:
        pricingStatus === 'configured'
          ? OPENSTACK_BILLING_ESTIMATE_LABEL
          : OPENSTACK_PRICING_UNCONFIGURED_LABEL,
      currentVersion,
      versions,
    };
  }

  async getPricingStatusForWorkspace(
    cloudWorkspaceId: string,
    at = new Date(),
  ): Promise<{ pricingStatus: OpenStackPricingStatus; currentVersion: OpenStackPricingVersionRecord | null; versions: OpenStackPricingVersionRecord[] }> {
    const versions = await this.listVersionsForWorkspace(cloudWorkspaceId);
    const currentVersion = resolvePricingVersionAt(at, versions);
    return {
      pricingStatus: currentVersion ? 'configured' : 'unconfigured',
      currentVersion,
      versions,
    };
  }

  async createPricingVersion(
    input: CreateOpenStackPricingVersionInput,
    actor: SessionUserProfile,
  ): Promise<OpenStackPricingVersionRecord> {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) {
      throw new ForbiddenException('Cloud workspace scope is required');
    }
    if (scope.isReadOnly) {
      throw new ForbiddenException('只读工作空间不可修改价格配置。');
    }
    if (scope.provider !== 'openstack') {
      throw new ConflictException('仅 OpenStack 私有云工作空间支持配置版本化内部估算价格表。');
    }
    if (actor.role !== 'admin' && actor.isPlatformManager !== true) {
      throw new ForbiddenException('仅平台管理员可以创建或变更 OpenStack 内部估算价格版本。');
    }

    const effectiveAt = input.effectiveAt ? new Date(input.effectiveAt) : new Date();
    if (Number.isNaN(effectiveAt.getTime())) {
      throw new BadRequestException('effectiveAt 必须为合法的 ISO-8601 时间字符串。');
    }

    const currency = (input.currency ?? 'CNY').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new BadRequestException('currency 必须为 3 位大写币种代码（例如 CNY）。');
    }

    const containerPricingMode: OpenStackContainerPricingMode =
      input.containerPricingMode === 'quota' ? 'quota' : 'host_share';
    if (
      input.containerPricingMode !== undefined &&
      input.containerPricingMode !== 'host_share' &&
      input.containerPricingMode !== 'quota'
    ) {
      throw new BadRequestException('containerPricingMode 必须为 host_share 或 quota。');
    }

    const flavorPricesJson = normalizeFlavorPrices(input.flavorPricesJson);
    const defaultVcpuHourlyPrice = parsePriceValue(input.defaultVcpuHourlyPrice, 'defaultVcpuHourlyPrice');
    const defaultMemoryGbHourlyPrice = parsePriceValue(input.defaultMemoryGbHourlyPrice, 'defaultMemoryGbHourlyPrice');
    const cinderGbHourlyPrice = parsePriceValue(input.cinderGbHourlyPrice, 'cinderGbHourlyPrice');
    const floatingIpHourlyPrice = parsePriceValue(input.floatingIpHourlyPrice, 'floatingIpHourlyPrice');
    const swiftGbMonthlyPrice = parsePriceValue(input.swiftGbMonthlyPrice, 'swiftGbMonthlyPrice');
    const containerCpuHourlyPrice = parsePriceValue(input.containerCpuHourlyPrice, 'containerCpuHourlyPrice');
    const containerMemoryGbHourlyPrice = parsePriceValue(input.containerMemoryGbHourlyPrice, 'containerMemoryGbHourlyPrice');
    const containerHostHourlyPrice = parsePriceValue(input.containerHostHourlyPrice, 'containerHostHourlyPrice');
    const chargeComputeWhenStopped = Boolean(input.chargeComputeWhenStopped ?? false);
    const note = input.note ? String(input.note).trim().slice(0, 1000) : null;

    const latest = await this.prisma.openStackPricingVersion.findFirst({
      where: { cloudWorkspaceId: scope.cloudWorkspaceId },
      orderBy: { version: 'desc' },
    });

    const nowMs = Date.now();
    const BACKDATE_CLOCK_BUFFER_MS = 60_000;

    // P0-6: Enforce strictly monotonic effectiveAt (> latest.effectiveAt) and prevent backdating
    // into past or already-billed historical periods.
    if (latest && effectiveAt.getTime() <= latest.effectiveAt.getTime()) {
      throw new ConflictException(
        `新价格版本的生效时间（${effectiveAt.toISOString()}）必须严格晚于最新历史版本 v${latest.version} 的生效时间（${latest.effectiveAt.toISOString()}），以保障已出账历史记录不被回溯修改。`,
      );
    }

    if (typeof this.prisma.billingLineItem?.findFirst === 'function') {
      const todayBillingDate = billingDayText(new Date(nowMs));
      const latestLockedBilled = await this.prisma.billingLineItem
        .findFirst({
          where: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            cloudProvider: 'openstack',
            billingDate: { lt: new Date(`${todayBillingDate}T00:00:00.000Z`) },
          },
          orderBy: { billingDate: 'desc' },
          select: { billingDate: true },
        })
        .catch(() => null);
      if (latestLockedBilled?.billingDate) {
        const billedDayText = latestLockedBilled.billingDate.toISOString().slice(0, 10);
        // P1-R2: Only block backdating into locked historical days (< todayBillingDate) using exact CST +08:00 bounds.
        // Same-day live pricing updates remain allowed and are split cleanly by resolvePricingSegments.
        if (billedDayText < todayBillingDate) {
          const lockedDayEndMs = billingDayBoundsUtc(billedDayText).endAt.getTime();
          if (effectiveAt.getTime() <= lockedDayEndMs) {
            throw new ConflictException(
              `新价格版本的生效时间（${effectiveAt.toISOString()}）不能回溯到已锁定历史账日（${billedDayText}）及之前，历史账单不可被改价覆写。`,
            );
          }
        }
      }
    }

    if (latest && effectiveAt.getTime() < nowMs - BACKDATE_CLOCK_BUFFER_MS) {
      throw new ConflictException(
        `变更 OpenStack 价格时生效时间（${effectiveAt.toISOString()}）不能早于当前时间，禁止回溯改价。`,
      );
    }

    const nextVersion = (latest?.version ?? 0) + 1;
    let created;
    try {
      created = await this.prisma.openStackPricingVersion.create({
        data: {
          cloudWorkspaceId: scope.cloudWorkspaceId,
          version: nextVersion,
          effectiveAt,
          createdByUserId: actor.id,
          note,
          currency,
          flavorPricesJson,
          defaultVcpuHourlyPrice: new Prisma.Decimal(defaultVcpuHourlyPrice),
          defaultMemoryGbHourlyPrice: new Prisma.Decimal(defaultMemoryGbHourlyPrice),
          cinderGbHourlyPrice: new Prisma.Decimal(cinderGbHourlyPrice),
          floatingIpHourlyPrice: new Prisma.Decimal(floatingIpHourlyPrice),
          swiftGbMonthlyPrice: new Prisma.Decimal(swiftGbMonthlyPrice),
          containerPricingMode,
          containerCpuHourlyPrice: new Prisma.Decimal(containerCpuHourlyPrice),
          containerMemoryGbHourlyPrice: new Prisma.Decimal(containerMemoryGbHourlyPrice),
          containerHostHourlyPrice: new Prisma.Decimal(containerHostHourlyPrice),
          chargeComputeWhenStopped,
        },
      });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'P2002'
      ) {
        throw new ConflictException('并发创建 OpenStack 价格版本冲突，请刷新最新版本号后重试。');
      }
      throw error;
    }

    // Write best-effort platform audit event when prisma audit delegate is available.
    if (typeof this.prisma.platformAuditEvent?.create === 'function') {
      await this.prisma.platformAuditEvent
        .create({
          data: {
            requestId: `openstack-pricing-${created.id}`,
            actorUserId: actor.id,
            source: 'web',
            action: 'openstack.pricing.version_create',
            targetType: 'OpenStackPricingVersion',
            targetId: created.id,
            changes: {
              cloudWorkspaceId: scope.cloudWorkspaceId,
              version: created.version,
              effectiveAt: created.effectiveAt.toISOString(),
              currency: created.currency,
              containerPricingMode: created.containerPricingMode,
              chargeComputeWhenStopped: created.chargeComputeWhenStopped,
              flavorCount: Object.keys(flavorPricesJson).length,
            },
          },
        })
        .catch(() => undefined);
    }

    return toRecord(created);
  }
}

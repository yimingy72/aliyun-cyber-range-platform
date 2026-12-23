import { verifyOpenStackAccountIdentity } from './openstack-account-client';
import { OpenStackRequestError } from './openstack-client';
import type { SystemCloudAccountContext } from './system-config.service';
import {
  ContainerRegistryClient,
  resolveWorkspaceContainerRegistryConfig,
} from '../container-runtime/container-registry-client';

export const DEFAULT_OPENSTACK_QUOTA_ALERT_THRESHOLD = 0.85;
export const DEFAULT_OPENSTACK_HEALTH_TIMEOUT_MS = 4_000;

export type OpenStackHealthCheckItem = {
  resourceId: string;
  category: 'endpoint' | 'quota';
  component: string;
  status: 'ok' | 'alert';
  reason: string;
  metrics?: Record<string, number | string | boolean | null>;
};

export type OpenStackHealthProbeResult = {
  regionId: string;
  keystoneAvailable: boolean;
  swiftConfigured: boolean;
  registryConfigured: boolean;
  checks: OpenStackHealthCheckItem[];
};

export function resolveOpenStackQuotaThreshold(explicit?: number): number {
  const candidate =
    explicit ??
    (process.env.OPENSTACK_QUOTA_ALERT_THRESHOLD !== undefined
      ? Number(process.env.OPENSTACK_QUOTA_ALERT_THRESHOLD)
      : undefined);
  if (candidate === undefined || !Number.isFinite(candidate) || candidate <= 0) {
    return DEFAULT_OPENSTACK_QUOTA_ALERT_THRESHOLD;
  }
  const normalized = candidate > 1 && candidate <= 100 ? candidate / 100 : candidate;
  if (normalized <= 0 || normalized > 1) {
    return DEFAULT_OPENSTACK_QUOTA_ALERT_THRESHOLD;
  }
  return normalized;
}

function safeOpenStackCode(error: unknown): string {
  if (error instanceof OpenStackRequestError) {
    return error.status ? `HTTP ${error.status} ${error.code}` : error.code;
  }
  if (error instanceof Error && /^[A-Z0-9_:-]{1,64}$/.test(error.message)) {
    return error.message;
  }
  return 'SERVICE_UNAVAILABLE';
}

function evaluateQuotaCheck(input: {
  resourceId: string;
  component: string;
  label: string;
  unit: string;
  used: number;
  limit: number;
  threshold: number;
}): OpenStackHealthCheckItem {
  // OpenStack uses -1 or 0 to represent unlimited or unreported quotas.
  if (!Number.isFinite(input.limit) || input.limit <= 0) {
    return {
      resourceId: input.resourceId,
      category: 'quota',
      component: input.component,
      status: 'ok',
      reason: `OpenStack ${input.label} 配额未设置上限或正常。`,
      metrics: { used: input.used, limit: input.limit, ratio: null },
    };
  }
  const ratio = input.used / input.limit;
  const pct = Math.round(ratio * 1000) / 10;
  const thresholdPct = Math.round(input.threshold * 100);
  const remaining = Math.max(0, input.limit - input.used);
  if (ratio >= input.threshold) {
    return {
      resourceId: input.resourceId,
      category: 'quota',
      component: input.component,
      status: 'alert',
      reason: `OpenStack 项目${input.label}使用率已达 ${pct}%（已用 ${input.used}/${input.limit} ${input.unit}，剩余 ${remaining} ${input.unit}，告警阈值 ${thresholdPct}%），请及时清理闲置实例或扩容配额。`,
      metrics: { used: input.used, limit: input.limit, remaining, usagePercent: pct, thresholdPercent: thresholdPct },
    };
  }
  return {
    resourceId: input.resourceId,
    category: 'quota',
    component: input.component,
    status: 'ok',
    reason: `OpenStack 项目${input.label}余量充足（已用 ${input.used}/${input.limit} ${input.unit}，${pct}%）。`,
    metrics: { used: input.used, limit: input.limit, remaining, usagePercent: pct, thresholdPercent: thresholdPct },
  };
}

/**
 * Probes OpenStack workspace service endpoints (Keystone/Nova/Neutron/Glance/Cinder + optional Swift)
 * and project compute/storage quota headroom using short fail-fast timeouts and parallel service checks.
 */
export async function probeOpenStackWorkspaceHealth(
  account: SystemCloudAccountContext,
  options: { regionId?: string; quotaThreshold?: number; timeoutMs?: number } = {},
): Promise<OpenStackHealthProbeResult> {
  const regionId = options.regionId ?? account.defaultRegion;
  const threshold = resolveOpenStackQuotaThreshold(options.quotaThreshold);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_OPENSTACK_HEALTH_TIMEOUT_MS;
  const checks: OpenStackHealthCheckItem[] = [];

  // 1. Keystone v3 Identity (short timeout, no retries)
  let client: Awaited<ReturnType<typeof verifyOpenStackAccountIdentity>>['client'];
  let session: Awaited<ReturnType<typeof verifyOpenStackAccountIdentity>>['session'];
  try {
    ({ client, session } = await verifyOpenStackAccountIdentity(
      account,
      regionId,
      'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
      { timeoutMs, maxRetries: 0 },
    ));
    checks.push({
      resourceId: 'openstack-health:endpoint:keystone',
      category: 'endpoint',
      component: 'keystone',
      status: 'ok',
      reason: 'Keystone 身份认证端点正常。',
    });
  } catch (error) {
    checks.push({
      resourceId: 'openstack-health:endpoint:keystone',
      category: 'endpoint',
      component: 'keystone',
      status: 'alert',
      reason: `OpenStack Keystone 认证服务不可用或项目身份不匹配（${safeOpenStackCode(error)}），请检查认证地址与凭据状态。`,
      metrics: { errorCode: safeOpenStackCode(error) },
    });
    return {
      regionId,
      keystoneAvailable: false,
      swiftConfigured: false,
      registryConfigured: Boolean(account.providerConfig?.containerRegistry?.url?.trim()),
      checks,
    };
  }

  // 2-7. Parallel probes for Nova, Neutron, Glance, Cinder, optional Swift, and optional Harbor/OCI Registry.
  const [novaChecks, neutronChecks, glanceChecks, cinderChecks, swiftProbe, registryChecks] = await Promise.all([
    // 2. Nova Compute + Compute Quota (vCPU / RAM / Instances)
    (async (): Promise<OpenStackHealthCheckItem[]> => {
      try {
        const limits = await client.getComputeLimits(regionId);
        return [
          {
            resourceId: 'openstack-health:endpoint:nova',
            category: 'endpoint',
            component: 'nova',
            status: 'ok',
            reason: 'Nova 计算服务端点正常。',
          },
          evaluateQuotaCheck({
            resourceId: 'openstack-health:quota:vcpu',
            component: 'vcpu',
            label: 'vCPU 配额',
            unit: '核',
            used: limits.totalCoresUsed,
            limit: limits.maxTotalCores,
            threshold,
          }),
          evaluateQuotaCheck({
            resourceId: 'openstack-health:quota:ram',
            component: 'ram',
            label: '内存配额',
            unit: 'MiB',
            used: limits.totalRAMUsed,
            limit: limits.maxTotalRAMSize,
            threshold,
          }),
          evaluateQuotaCheck({
            resourceId: 'openstack-health:quota:instances',
            component: 'instances',
            label: '实例数配额',
            unit: '台',
            used: limits.totalInstancesUsed,
            limit: limits.maxTotalInstances,
            threshold,
          }),
        ];
      } catch (error) {
        return [
          {
            resourceId: 'openstack-health:endpoint:nova',
            category: 'endpoint',
            component: 'nova',
            status: 'alert',
            reason: `OpenStack Nova 计算服务端点不可用（${safeOpenStackCode(error)}），可能影响开靶与节点控制。`,
            metrics: { errorCode: safeOpenStackCode(error) },
          },
        ];
      }
    })(),

    // 3. Neutron Networking
    (async (): Promise<OpenStackHealthCheckItem[]> => {
      try {
        await client.listNetworks({ limit: '1', project_id: session.projectId }, regionId);
        return [
          {
            resourceId: 'openstack-health:endpoint:neutron',
            category: 'endpoint',
            component: 'neutron',
            status: 'ok',
            reason: 'Neutron 网络服务端点正常。',
          },
        ];
      } catch (error) {
        return [
          {
            resourceId: 'openstack-health:endpoint:neutron',
            category: 'endpoint',
            component: 'neutron',
            status: 'alert',
            reason: `OpenStack Neutron 网络服务端点不可用（${safeOpenStackCode(error)}），可能影响靶场网络创建与诊断。`,
            metrics: { errorCode: safeOpenStackCode(error) },
          },
        ];
      }
    })(),

    // 4. Glance Image
    (async (): Promise<OpenStackHealthCheckItem[]> => {
      try {
        await client.listImages({ limit: 1, maxPages: 1 }, regionId);
        return [
          {
            resourceId: 'openstack-health:endpoint:glance',
            category: 'endpoint',
            component: 'glance',
            status: 'ok',
            reason: 'Glance 镜像服务端点正常。',
          },
        ];
      } catch (error) {
        return [
          {
            resourceId: 'openstack-health:endpoint:glance',
            category: 'endpoint',
            component: 'glance',
            status: 'alert',
            reason: `OpenStack Glance 镜像服务端点不可用（${safeOpenStackCode(error)}），可能影响镜像查询与打包导入。`,
            metrics: { errorCode: safeOpenStackCode(error) },
          },
        ];
      }
    })(),

    // 5. Cinder Block Storage + Storage Capacity / Volume Count Quota
    (async (): Promise<OpenStackHealthCheckItem[]> => {
      try {
        const volLimits = await client.getVolumeLimits(regionId);
        return [
          {
            resourceId: 'openstack-health:endpoint:cinder',
            category: 'endpoint',
            component: 'cinder',
            status: 'ok',
            reason: 'Cinder 块存储服务端点正常。',
          },
          evaluateQuotaCheck({
            resourceId: 'openstack-health:quota:storage_gb',
            component: 'storage_gb',
            label: '块存储容量',
            unit: 'GiB',
            used: volLimits.totalGigabytesUsed,
            limit: volLimits.maxTotalVolumeGigabytes,
            threshold,
          }),
          evaluateQuotaCheck({
            resourceId: 'openstack-health:quota:volumes',
            component: 'volumes',
            label: '云盘数量配额',
            unit: '个',
            used: volLimits.totalVolumesUsed,
            limit: volLimits.maxTotalVolumes,
            threshold,
          }),
        ];
      } catch (error) {
        return [
          {
            resourceId: 'openstack-health:endpoint:cinder',
            category: 'endpoint',
            component: 'cinder',
            status: 'alert',
            reason: `OpenStack Cinder 块存储服务端点不可用（${safeOpenStackCode(error)}），可能影响云盘创建与存储容量检查。`,
            metrics: { errorCode: safeOpenStackCode(error) },
          },
        ];
      }
    })(),

    // 6. Optional Swift Object Store (only checked when advertised in Keystone catalog)
    (async (): Promise<{ configured: boolean; checks: OpenStackHealthCheckItem[] }> => {
      try {
        const swift = await client.checkObjectStoreEndpoint(regionId);
        if (!swift.configured) {
          return { configured: false, checks: [] };
        }
        return {
          configured: true,
          checks: [
            {
              resourceId: 'openstack-health:endpoint:swift',
              category: 'endpoint',
              component: 'swift',
              status: 'ok',
              reason: 'Swift 对象存储端点正常。',
            },
          ],
        };
      } catch (error) {
        return {
          configured: true,
          checks: [
            {
              resourceId: 'openstack-health:endpoint:swift',
              category: 'endpoint',
              component: 'swift',
              status: 'alert',
              reason: `OpenStack Swift 对象存储端点不可用（${safeOpenStackCode(error)}），请检查对象存储网关。`,
              metrics: { errorCode: safeOpenStackCode(error) },
            },
          ],
        };
      }
    })(),

    // 7. Optional per-workspace Harbor / OCI Container Registry
    (async (): Promise<OpenStackHealthCheckItem[]> => {
      if (!account.providerConfig?.containerRegistry?.url?.trim()) {
        return [];
      }
      try {
        const regConfig = resolveWorkspaceContainerRegistryConfig(account);
        if (regConfig.source !== 'workspace' || !regConfig.url) {
          return [];
        }
        const client = new ContainerRegistryClient(regConfig, { timeoutMs });
        const result = await client.testConnection();
        return [
          {
            resourceId: 'openstack-health:endpoint:container_registry',
            category: 'endpoint',
            component: 'container_registry',
            status: 'ok',
            reason: result.message,
          },
        ];
      } catch (error) {
        const reason =
          error instanceof Error && error.message
            ? error.message
            : `容器镜像仓库不可用（${safeOpenStackCode(error)}）。`;
        return [
          {
            resourceId: 'openstack-health:endpoint:container_registry',
            category: 'endpoint',
            component: 'container_registry',
            status: 'alert',
            reason,
          },
        ];
      }
    })(),
  ]);

  checks.push(...novaChecks, ...neutronChecks, ...glanceChecks, ...cinderChecks, ...swiftProbe.checks, ...registryChecks);
  return {
    regionId,
    keystoneAvailable: true,
    swiftConfigured: swiftProbe.configured,
    registryConfigured: Boolean(account.providerConfig?.containerRegistry?.url?.trim()),
    checks,
  };
}

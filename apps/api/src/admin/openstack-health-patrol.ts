import { ContainerRegistryClient, resolveWorkspaceContainerRegistryConfig } from '../container-runtime/container-registry-client';
import { verifyOpenStackAccountIdentity } from './openstack-account-client';
import { OpenStackRequestError } from './openstack-client';
import type { SystemCloudAccountContext } from './system-config.service';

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
  const candidate = explicit ?? (process.env.OPENSTACK_QUOTA_ALERT_THRESHOLD !== undefined ? Number(process.env.OPENSTACK_QUOTA_ALERT_THRESHOLD) : undefined);
  if (candidate === undefined || !Number.isFinite(candidate) || candidate <= 0) return DEFAULT_OPENSTACK_QUOTA_ALERT_THRESHOLD;
  const normalized = candidate > 1 && candidate <= 100 ? candidate / 100 : candidate;
  return normalized > 0 && normalized <= 1 ? normalized : DEFAULT_OPENSTACK_QUOTA_ALERT_THRESHOLD;
}

function safeOpenStackCode(error: unknown): string {
  if (error instanceof OpenStackRequestError) return error.status ? `HTTP ${error.status} ${error.code}` : error.code;
  if (error instanceof Error && /^[A-Z0-9_:-]{1,64}$/.test(error.message)) return error.message;
  return 'SERVICE_UNAVAILABLE';
}

function endpointOk(component: string, reason: string): OpenStackHealthCheckItem {
  return { resourceId: `openstack-health:endpoint:${component}`, category: 'endpoint', component, status: 'ok', reason };
}

function endpointAlert(component: string, error: unknown, buildReason: (code: string) => string): OpenStackHealthCheckItem {
  const errorCode = safeOpenStackCode(error);
  return { resourceId: `openstack-health:endpoint:${component}`, category: 'endpoint', component, status: 'alert', reason: buildReason(errorCode), metrics: { errorCode } };
}

function evaluateQuotaCheck(
  component: string,
  label: string,
  unit: string,
  used: number,
  limit: number,
  threshold: number,
): OpenStackHealthCheckItem {
  const resourceId = `openstack-health:quota:${component}`;
  // OpenStack uses -1 or 0 to represent unlimited or unreported quotas.
  if (!Number.isFinite(limit) || limit <= 0) {
    return { resourceId, category: 'quota', component, status: 'ok', reason: `OpenStack ${label} 配额未设置上限或正常。`, metrics: { used, limit, ratio: null } };
  }
  const ratio = used / limit;
  const pct = Math.round(ratio * 1000) / 10;
  const thresholdPct = Math.round(threshold * 100);
  const remaining = Math.max(0, limit - used);
  const metrics = { used, limit, remaining, usagePercent: pct, thresholdPercent: thresholdPct };
  if (ratio >= threshold) {
    return {
      resourceId, category: 'quota', component, status: 'alert', metrics,
      reason: `OpenStack 项目${label}使用率已达 ${pct}%（已用 ${used}/${limit} ${unit}，剩余 ${remaining} ${unit}，告警阈值 ${thresholdPct}%），请及时清理闲置实例或扩容配额。`,
    };
  }
  return { resourceId, category: 'quota', component, status: 'ok', metrics, reason: `OpenStack 项目${label}余量充足（已用 ${used}/${limit} ${unit}，${pct}%）。` };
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
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_OPENSTACK_HEALTH_TIMEOUT_MS;
  const registryConfigured = Boolean(account.providerConfig?.containerRegistry?.url?.trim());
  const checks: OpenStackHealthCheckItem[] = [];

  let client: Awaited<ReturnType<typeof verifyOpenStackAccountIdentity>>['client'];
  let session: Awaited<ReturnType<typeof verifyOpenStackAccountIdentity>>['session'];
  try {
    ({ client, session } = await verifyOpenStackAccountIdentity(account, regionId, 'CLOUD_ACCOUNT_IDENTITY_MISMATCH', { timeoutMs, maxRetries: 0 }));
    checks.push(endpointOk('keystone', 'Keystone 身份认证端点正常。'));
  } catch (error) {
    checks.push(endpointAlert('keystone', error, (code) => `OpenStack Keystone 认证服务不可用或项目身份不匹配（${code}），请检查认证地址与凭据状态。`));
    return { regionId, keystoneAvailable: false, swiftConfigured: false, registryConfigured, checks };
  }

  const [novaChecks, neutronChecks, glanceChecks, cinderChecks, swiftProbe, registryChecks] = await Promise.all([
    client.getComputeLimits(regionId).then(
      (limits) => [
        endpointOk('nova', 'Nova 计算服务端点正常。'),
        evaluateQuotaCheck('vcpu', 'vCPU 配额', '核', limits.totalCoresUsed, limits.maxTotalCores, threshold),
        evaluateQuotaCheck('ram', '内存配额', 'MiB', limits.totalRAMUsed, limits.maxTotalRAMSize, threshold),
        evaluateQuotaCheck('instances', '实例数配额', '台', limits.totalInstancesUsed, limits.maxTotalInstances, threshold),
      ],
      (error) => [endpointAlert('nova', error, (code) => `OpenStack Nova 计算服务端点不可用（${code}），可能影响开靶与节点控制。`)],
    ),
    client.listNetworks({ limit: '1', project_id: session.projectId }, regionId).then(
      () => [endpointOk('neutron', 'Neutron 网络服务端点正常。')],
      (error) => [endpointAlert('neutron', error, (code) => `OpenStack Neutron 网络服务端点不可用（${code}），可能影响靶场网络创建与诊断。`)],
    ),
    client.listImages({ limit: 1, maxPages: 1 }, regionId).then(
      () => [endpointOk('glance', 'Glance 镜像服务端点正常。')],
      (error) => [endpointAlert('glance', error, (code) => `OpenStack Glance 镜像服务端点不可用（${code}），可能影响镜像查询与打包导入。`)],
    ),
    client.getVolumeLimits(regionId).then(
      (volLimits) => [
        endpointOk('cinder', 'Cinder 块存储服务端点正常。'),
        evaluateQuotaCheck('storage_gb', '块存储容量', 'GiB', volLimits.totalGigabytesUsed, volLimits.maxTotalVolumeGigabytes, threshold),
        evaluateQuotaCheck('volumes', '云盘数量配额', '个', volLimits.totalVolumesUsed, volLimits.maxTotalVolumes, threshold),
      ],
      (error) => [endpointAlert('cinder', error, (code) => `OpenStack Cinder 块存储服务端点不可用（${code}），可能影响云盘创建与存储容量检查。`)],
    ),
    client.checkObjectStoreEndpoint(regionId).then(
      (swift) => swift.configured ? { configured: true, checks: [endpointOk('swift', 'Swift 对象存储端点正常。')] } : { configured: false, checks: [] as OpenStackHealthCheckItem[] },
      (error) => ({ configured: true, checks: [endpointAlert('swift', error, (code) => `OpenStack Swift 对象存储端点不可用（${code}），请检查对象存储网关。`)] }),
    ),
    (async (): Promise<OpenStackHealthCheckItem[]> => {
      if (!registryConfigured) return [];
      try {
        const regConfig = resolveWorkspaceContainerRegistryConfig(account);
        if (regConfig.source !== 'workspace' || !regConfig.url) return [];
        const result = await new ContainerRegistryClient(regConfig, { timeoutMs }).testConnection();
        return [endpointOk('container_registry', result.message)];
      } catch (error) {
        return [{
          resourceId: 'openstack-health:endpoint:container_registry', category: 'endpoint', component: 'container_registry', status: 'alert',
          reason: error instanceof Error && error.message ? error.message : `容器镜像仓库不可用（${safeOpenStackCode(error)}）。`,
        }];
      }
    })(),
  ]);

  checks.push(...novaChecks, ...neutronChecks, ...glanceChecks, ...cinderChecks, ...swiftProbe.checks, ...registryChecks);
  return { regionId, keystoneAvailable: true, swiftConfigured: swiftProbe.configured, registryConfigured, checks };
}

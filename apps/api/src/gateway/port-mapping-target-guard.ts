import os from 'node:os';

import type { OpenStackProviderConfig } from '../admin/openstack-types';

const CANONICAL_IPV4_PATTERN =
  /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

export const ALWAYS_FORBIDDEN_TARGET_PORTS = new Set<number>([
  2375, // Docker unencrypted daemon
  2376, // Docker mTLS daemon on container hosts
]);

export const OPENSTACK_CONTROL_PLANE_PORTS = new Set<number>([
  2379, // etcd client
  2380, // etcd peer
  3306, // MariaDB / MySQL
  5000, // Keystone
  5432, // PostgreSQL
  5672, // RabbitMQ
  6080, // nova-novncproxy
  6081, // nova-spicehtml5proxy
  6082, // nova-serialproxy
  6379, // Redis
  8080, // Swift
  8443, // Internal HTTPS / Keycloak
  8774, // Nova API
  8775, // Nova metadata
  8776, // Cinder API
  8778, // Placement API
  9292, // Glance API
  9696, // Neutron API
  11211, // Memcached
  35357, // Keystone admin
]);

export type ForwardTargetGuardOptions = {
  blockedControlPlaneIps?: ReadonlySet<string>;
  blockedInternalIps?: ReadonlySet<string>;
  blockedLocalIps?: ReadonlySet<string>;
  gatewayHealthPort?: number;
  /**
   * Test-only hook for unit/integration tests that bind a local TCP echo server on 127.0.0.1.
   * Never exposed via environment variables or user input.
   */
  allowLoopbackForTest?: boolean;
};

export type ForwardTargetValidationResult =
  | { ok: true; targetIp: string; targetPort: number }
  | { ok: false; reason: string };

export function parseStrictIpv4Octets(raw: string): [number, number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!CANONICAL_IPV4_PATTERN.test(trimmed)) return null;
  const parts = trimmed.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

export function isForbiddenForwardIpv4(raw: string, options?: { allowLoopbackForTest?: boolean }): boolean {
  const octets = parseStrictIpv4Octets(raw);
  if (!octets) return true;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return !options?.allowLoopbackForTest; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  return false;
}

export function extractIpv4FromUrlLike(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (parseStrictIpv4Octets(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    return parseStrictIpv4Octets(host) ? host : null;
  } catch {
    return null;
  }
}

export function collectPlatformInternalIps(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const ips = new Set<string>();
  const envKeys = [
    'DATABASE_URL',
    'REDIS_URL',
    'KEYCLOAK_URL',
    'KEYCLOAK_INTERNAL_URL',
    'OIDC_ISSUER_URL',
    'OIDC_INTERNAL_ISSUER_URL',
    'API_INTERNAL_URL',
    'OPENSTACK_REGISTRY_URL',
  ];
  for (const key of envKeys) {
    const ip = extractIpv4FromUrlLike(env[key]);
    if (ip) ips.add(ip);
  }
  return ips;
}

export function collectOpenStackControlPlaneIps(
  providerConfig?: OpenStackProviderConfig | null,
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const ips = new Set<string>();
  const candidates: Array<string | undefined> = [
    providerConfig?.authUrl,
    providerConfig?.novncUpstreamUrl,
    providerConfig?.novncPublicBaseUrl,
    providerConfig?.swiftPublicBaseUrl,
    providerConfig?.endpointOverrides?.identity,
    providerConfig?.endpointOverrides?.compute,
    providerConfig?.endpointOverrides?.network,
    providerConfig?.endpointOverrides?.image,
    providerConfig?.endpointOverrides?.volumev3,
    providerConfig?.endpointOverrides?.objectStore,
    env.OPENSTACK_NOVNC_UPSTREAM,
  ];
  for (const candidate of candidates) {
    const ip = extractIpv4FromUrlLike(candidate);
    if (ip) ips.add(ip);
  }
  return ips;
}

export function collectLocalHostIpv4s(): Set<string> {
  const ips = new Set<string>();
  try {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && parseStrictIpv4Octets(entry.address)) {
          ips.add(entry.address);
        }
      }
    }
  } catch {
    // Ignore interface inspection errors in constrained sandboxes.
  }
  return ips;
}

export function validateForwardTarget(
  targetIp: string,
  targetPort: number,
  options: ForwardTargetGuardOptions = {},
): ForwardTargetValidationResult {
  if (typeof targetPort !== 'number' || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return { ok: false, reason: '目标端口必须是 1 到 65535 之间的整数。' };
  }
  if (ALWAYS_FORBIDDEN_TARGET_PORTS.has(targetPort)) {
    return {
      ok: false,
      reason: `禁止映射宿主机管理端口（${targetPort}）。`,
    };
  }
  if (typeof targetIp !== 'string' || !targetIp.trim()) {
    return { ok: false, reason: '目标 IP 不能为空。' };
  }
  const trimmedIp = targetIp.trim();
  if (trimmedIp.includes(':') || !parseStrictIpv4Octets(trimmedIp)) {
    return {
      ok: false,
      reason: '目标地址仅允许合法单播 IPv4（禁止 IPv6、回环地址、主机名或非法格式）。',
    };
  }
  if (isForbiddenForwardIpv4(trimmedIp, { allowLoopbackForTest: options.allowLoopbackForTest })) {
    return {
      ok: false,
      reason: `目标 IP ${trimmedIp} 属于禁止转发的保留/回环/元数据/组播/广播网段。`,
    };
  }
  if (options.blockedInternalIps?.has(trimmedIp)) {
    return {
      ok: false,
      reason: `禁止映射到平台内部服务地址（${trimmedIp}）。`,
    };
  }
  if (options.blockedControlPlaneIps?.has(trimmedIp) && OPENSTACK_CONTROL_PLANE_PORTS.has(targetPort)) {
    return {
      ok: false,
      reason: `禁止映射到 OpenStack 控制面管理端口（${trimmedIp}:${targetPort}）。`,
    };
  }
  if (
    options.gatewayHealthPort &&
    targetPort === options.gatewayHealthPort &&
    options.blockedLocalIps?.has(trimmedIp)
  ) {
    return {
      ok: false,
      reason: `禁止映射到网关自身健康检查端口（${trimmedIp}:${targetPort}）。`,
    };
  }
  return { ok: true, targetIp: trimmedIp, targetPort };
}

export function isAllowedForwardTarget(
  targetIp: string,
  targetPort: number,
  options: ForwardTargetGuardOptions = {},
): boolean {
  return validateForwardTarget(targetIp, targetPort, options).ok;
}

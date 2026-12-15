import dns from 'node:dns/promises';
import os from 'node:os';

import type { OpenStackProviderConfig } from '../admin/openstack-types';

const CANONICAL_IPV4_PATTERN =
  /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

export const ALWAYS_FORBIDDEN_TARGET_PORTS = new Set<number>([
  2375, // Docker unencrypted daemon
  2376, // Docker mTLS daemon on container hosts
]);

export const INTERNAL_DOCKER_SERVICE_HOSTS = [
  'postgres',
  'keycloak-postgres',
  'keycloak',
  'api',
  'registry',
  'web',
  'mcp',
  'caddy',
  'caddy-direct',
  'provisioner-worker',
  'billing-worker',
] as const;

const INTERNAL_SERVICE_ENV_KEYS = [
  'DATABASE_URL',
  'REDIS_URL',
  'KEYCLOAK_URL',
  'KEYCLOAK_INTERNAL_URL',
  'KEYCLOAK_ADMIN_BASE_URL',
  'OIDC_ISSUER',
  'OIDC_ISSUER_URL',
  'OIDC_INTERNAL_ISSUER_URL',
  'OIDC_JWKS_URL',
  'OIDC_TOKEN_ENDPOINT',
  'PLATFORM_API_BASE_URL',
  'API_INTERNAL_URL',
  'OPENSTACK_REGISTRY_URL',
  'OPENSTACK_PRIVATE_REGISTRY_URL',
] as const;

export type Ipv4CidrEntry = {
  cidr: string;
  network: number;
  mask: number;
};

export type ForwardTargetGuardOptions = {
  blockedControlPlaneIps?: ReadonlySet<string>;
  blockedInternalIps?: ReadonlySet<string>;
  blockedInternalCidrs?: ReadonlyArray<Ipv4CidrEntry>;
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

export function ipv4ToUint32(raw: string): number | null {
  const octets = parseStrictIpv4Octets(raw);
  if (!octets) return null;
  return (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
}

export function parseIpv4Cidr(cidr: string): Ipv4CidrEntry | null {
  if (typeof cidr !== 'string') return null;
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return null;
  const ipPart = trimmed.slice(0, slash);
  const prefixRaw = trimmed.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixRaw)) return null;
  const prefix = Number.parseInt(prefixRaw, 10);
  if (prefix < 1 || prefix > 32) return null;
  const ipNum = ipv4ToUint32(ipPart);
  if (ipNum === null) return null;
  const mask = prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - prefix)) >>> 0);
  return {
    cidr: trimmed,
    network: (ipNum & mask) >>> 0,
    mask,
  };
}

export function isIpv4InCidr(ip: string, entry: Ipv4CidrEntry): boolean {
  const num = ipv4ToUint32(ip);
  if (num === null) return false;
  return ((num & entry.mask) >>> 0) === entry.network;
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

export function extractHostFromUrlLike(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (parseStrictIpv4Octets(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    const host = parsed.hostname.replace(/^\[|\]$/g, '').trim().toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

export function extractIpv4FromUrlLike(raw?: string | null): string | null {
  const host = extractHostFromUrlLike(raw);
  return host && parseStrictIpv4Octets(host) ? host : null;
}

export function collectPlatformInternalIps(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const ips = new Set<string>();
  for (const key of INTERNAL_SERVICE_ENV_KEYS) {
    const ip = extractIpv4FromUrlLike(env[key]);
    if (ip) ips.add(ip);
  }
  return ips;
}

export async function resolvePlatformInternalNetworkGuards(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ internalIps: Set<string>; internalCidrs: Ipv4CidrEntry[] }> {
  const internalIps = collectPlatformInternalIps(env);
  const hostnames = new Set<string>(INTERNAL_DOCKER_SERVICE_HOSTS);

  for (const key of INTERNAL_SERVICE_ENV_KEYS) {
    const host = extractHostFromUrlLike(env[key]);
    if (host && host !== 'localhost' && !parseStrictIpv4Octets(host)) {
      hostnames.add(host);
    }
  }

  await Promise.all(
    [...hostnames].map(async (host) => {
      try {
        const records = await Promise.race([
          dns.lookup(host, { all: true, family: 4 }),
          new Promise<never>((_, reject) => {
            const t = setTimeout(() => reject(new Error('dns timeout')), 1_000);
            t.unref();
          }),
        ]);
        for (const rec of records) {
          if (parseStrictIpv4Octets(rec.address)) {
            internalIps.add(rec.address);
          }
        }
      } catch {
        // Hostname does not resolve in this environment (e.g. non-Docker local test).
      }
    }),
  );

  const internalCidrs: Ipv4CidrEntry[] = [];
  const seenCidrs = new Set<string>();
  try {
    const interfaces = os.networkInterfaces();
    for (const [ifaceName, entries] of Object.entries(interfaces)) {
      for (const entry of entries ?? []) {
        if (entry.family !== 'IPv4' || entry.internal || !entry.cidr) continue;
        const parsed = parseIpv4Cidr(entry.cidr);
        if (!parsed || seenCidrs.has(parsed.cidr)) continue;
        const isDockerBridgeIface =
          ifaceName === 'docker0' || /^br-[0-9a-f]+$/i.test(ifaceName);
        const containsInternalService = [...internalIps].some(
          (ip) => !ip.startsWith('127.') && isIpv4InCidr(ip, parsed),
        );
        // Only block a local interface subnet if it is explicitly a Docker bridge interface
        // or proven to host resolved internal platform containers (postgres/keycloak/api/registry).
        // This avoids ever blocking external OpenStack FIP subnets under Linux `network_mode: host`.
        if (isDockerBridgeIface || containsInternalService) {
          seenCidrs.add(parsed.cidr);
          internalCidrs.push(parsed);
        }
      }
    }
  } catch {
    // Ignore interface inspection errors.
  }

  return { internalIps, internalCidrs };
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
  // Block ALL ports on platform host / gateway local interface IPs (prevents self-forwarding loops and host SSH/API/DB access).
  if (
    options.blockedLocalIps?.has(trimmedIp) &&
    !(options.allowLoopbackForTest && trimmedIp.startsWith('127.'))
  ) {
    return {
      ok: false,
      reason: `禁止映射到平台宿主机或网关本机地址（${trimmedIp}）。`,
    };
  }
  if (options.blockedInternalIps?.has(trimmedIp)) {
    return {
      ok: false,
      reason: `禁止映射到平台内部服务地址（${trimmedIp}）。`,
    };
  }
  if (options.blockedInternalCidrs?.some((entry) => isIpv4InCidr(trimmedIp, entry))) {
    return {
      ok: false,
      reason: `禁止映射到平台内部容器网络地址（${trimmedIp}）。`,
    };
  }
  // Block ALL ports on OpenStack control plane nodes (Keystone/Nova/Neutron/Glance/Cinder/Swift/noVNC, SSH, Skyline, RabbitMQ, etc.).
  if (options.blockedControlPlaneIps?.has(trimmedIp)) {
    return {
      ok: false,
      reason: `禁止映射到 OpenStack 控制面节点地址（${trimmedIp}）。`,
    };
  }
  if (
    options.gatewayHealthPort &&
    targetPort === options.gatewayHealthPort &&
    trimmedIp.startsWith('127.')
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

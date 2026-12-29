export const IPV4_STRICT_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const IPV6_CIDR_PATTERN = /^[0-9a-fA-F:]+\/(?:[0-9]|[1-9]\d|1[01]\d|12[0-8])$/;
const VALID_MULTI_LABEL_DNS_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  'fd00:ec2::254',
]);

export const DEFAULT_INTERNAL_SHORT_HOSTS = new Set([
  'registry',
  'api',
  'web',
  'mcp',
  'keycloak',
  'postgres',
  'keycloak-postgres',
  'caddy',
  'caddy-direct',
  'provisioner-worker',
  'billing-worker',
]);

export type ParsedIpv4CidrRange = {
  cidr: string;
  prefixLength: number;
  network: number;
  broadcast: number;
  mask: number;
  firstUsable: number;
  lastUsable: number;
};

export type ParseIpv4CidrOptions = {
  minPrefix?: number;
  maxPrefix?: number;
  requireNetworkAddress?: boolean;
};

export function parseStrictIpv4Octets(raw: string): [number, number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!IPV4_STRICT_PATTERN.test(trimmed)) return null;
  const parts = trimmed.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

export function isStrictIpv4(raw: string): boolean {
  return parseStrictIpv4Octets(raw) !== null;
}

export function ipv4ToUint32(raw: string): number | null {
  const octets = parseStrictIpv4Octets(raw);
  if (!octets) return null;
  return (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
}

export function uint32ToIpv4(value: number): string {
  const unsigned = value >>> 0;
  return [
    (unsigned >>> 24) & 0xff,
    (unsigned >>> 16) & 0xff,
    (unsigned >>> 8) & 0xff,
    unsigned & 0xff,
  ].join('.');
}

export function prefixLengthToIpv4Mask(prefixLength: number): number {
  if (prefixLength === 0) return 0;
  return (0xffffffff << (32 - prefixLength)) >>> 0;
}

export function parseIpv4CidrRange(
  raw: string,
  options: ParseIpv4CidrOptions = {},
): ParsedIpv4CidrRange | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parts = trimmed.split('/');
  if (parts.length !== 2) return null;
  const [ipPart, prefixPart] = parts;
  if (!ipPart || !prefixPart) return null;
  if (!/^(?:0|[1-9]\d?)$/.test(prefixPart)) return null;
  const prefixLength = Number.parseInt(prefixPart, 10);
  const minPrefix = options.minPrefix ?? 0;
  const maxPrefix = options.maxPrefix ?? 32;
  if (!Number.isInteger(prefixLength) || prefixLength < minPrefix || prefixLength > maxPrefix) {
    return null;
  }
  const ipNum = ipv4ToUint32(ipPart);
  if (ipNum === null) return null;
  const mask = prefixLengthToIpv4Mask(prefixLength);
  const network = (ipNum & mask) >>> 0;
  if (options.requireNetworkAddress && ipNum !== network) {
    return null;
  }
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  const singleOrPointToPoint = broadcast - network <= 1;
  return {
    cidr: `${uint32ToIpv4(network)}/${prefixLength}`,
    prefixLength,
    network,
    broadcast,
    mask,
    firstUsable: singleOrPointToPoint ? network : (network + 1) >>> 0,
    lastUsable: singleOrPointToPoint ? broadcast : (broadcast - 1) >>> 0,
  };
}

export function isIpv4InCidrRange(
  ip: string,
  cidr: ParsedIpv4CidrRange | string,
  options?: ParseIpv4CidrOptions,
): boolean {
  const ipNum = ipv4ToUint32(ip);
  const parsed = typeof cidr === 'string' ? parseIpv4CidrRange(cidr, options) : cidr;
  if (ipNum === null || !parsed) return false;
  return ((ipNum & parsed.mask) >>> 0) === parsed.network;
}

export function isUsableHostIpv4InCidr(ip: string, cidr: ParsedIpv4CidrRange | string): boolean {
  const ipNum = ipv4ToUint32(ip);
  const parsed = typeof cidr === 'string' ? parseIpv4CidrRange(cidr) : cidr;
  if (ipNum === null || !parsed) return false;
  return ipNum >= parsed.firstUsable && ipNum <= parsed.lastUsable;
}

export function cidrRangeContains(parent: ParsedIpv4CidrRange, child: ParsedIpv4CidrRange): boolean {
  return parent.network <= child.network && parent.broadcast >= child.broadcast;
}

export function cidrRangesOverlap(left: ParsedIpv4CidrRange, right: ParsedIpv4CidrRange): boolean {
  return left.network <= right.broadcast && right.network <= left.broadcast;
}

export const RFC1918_CIDR_RANGES: ReadonlyArray<ParsedIpv4CidrRange> = [
  parseIpv4CidrRange('10.0.0.0/8')!,
  parseIpv4CidrRange('172.16.0.0/12')!,
  parseIpv4CidrRange('192.168.0.0/16')!,
];

export function isRfc1918Ipv4Cidr(cidr: string | ParsedIpv4CidrRange): boolean {
  const parsed = typeof cidr === 'string' ? parseIpv4CidrRange(cidr) : cidr;
  if (!parsed) return false;
  return RFC1918_CIDR_RANGES.some((range) => cidrRangeContains(range, parsed));
}

export function isValidIpv4OrIpv6Cidr(value: string): boolean {
  const trimmed = value.trim();
  if (parseIpv4CidrRange(trimmed) !== null) return true;
  if (trimmed.includes(':') && IPV6_CIDR_PATTERN.test(trimmed)) {
    const [ipPart] = trimmed.split('/');
    return Boolean(ipPart && expandIpv6Groups(ipPart) !== null);
  }
  return false;
}

/**
 * Detects any wildcard `/0` CIDR prefix (including non-canonical forms like `10.0.0.0/0` or `0:0:0:0:0:0:0:0/0`).
 */
export function isWildcardCidr(value: string): boolean {
  const trimmed = value.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  if (slashIdx < 0) return false;
  const prefix = trimmed.slice(slashIdx + 1).trim();
  return /^0+$/.test(prefix);
}

export function expandIpv6Groups(rawIp: string): number[] | null {
  if (!rawIp.includes(':')) return null;
  let work = rawIp;
  const lastColon = work.lastIndexOf(':');
  const tail = work.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseStrictIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const parts = work.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (parts.length === 2 && missing < 0) return null;
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

export function extractMappedIpv4FromIpv6Groups(groups: ReadonlyArray<number>): string | null {
  const isMapped =
    groups.length === 8 &&
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (!isMapped) return null;
  const hi = groups[6]!;
  const lo = groups[7]!;
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function canonicalizeIpv6Address(rawIp: string): string | null {
  const groups = expandIpv6Groups(rawIp);
  if (!groups) return null;
  return groups.map((g) => g.toString(16).padStart(4, '0')).join(':');
}

export function unwrapMappedIpv4(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('::ffff:')) {
    const candidateV4 = trimmed.slice(7);
    if (ipv4ToUint32(candidateV4) !== null) {
      return candidateV4;
    }
  }
  if (trimmed.includes(':')) {
    const groups = expandIpv6Groups(trimmed);
    if (groups) {
      const mappedV4 = extractMappedIpv4FromIpv6Groups(groups);
      if (mappedV4) return mappedV4;
    }
  }
  return trimmed;
}

export function isBlockedMetadataHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return METADATA_HOSTS.has(normalized);
}

export function isForbiddenForwardIpv4(
  raw: string,
  options?: { allowLoopbackForTest?: boolean },
): boolean {
  const octets = parseStrictIpv4Octets(raw);
  if (!octets) return true;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return !options?.allowLoopbackForTest; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  return false;
}

function isForbiddenRemoteIpv4Address(ipv4: string): boolean {
  return (
    ipv4.startsWith('127.') ||
    ipv4.startsWith('0.') ||
    ipv4.startsWith('169.254.') ||
    isBlockedMetadataHost(ipv4)
  );
}

export function isForbiddenRemoteEndpointHost(
  hostname: string,
  internalShortHosts: ReadonlySet<string> = DEFAULT_INTERNAL_SHORT_HOSTS,
): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return true;
  if (
    normalized.includes('/') ||
    normalized.includes('\\') ||
    normalized.includes('..') ||
    normalized.startsWith('.') ||
    normalized.endsWith('.')
  ) {
    return true;
  }
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    isForbiddenRemoteIpv4Address(normalized) ||
    isBlockedMetadataHost(normalized)
  ) {
    return true;
  }
  if (normalized.includes(':')) {
    const groups = expandIpv6Groups(normalized);
    if (!groups) return true;
    const isUnspecified = groups.every((g) => g === 0);
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    const isLinkLocal = (groups[0]! & 0xffc0) === 0xfe80;
    const isAwsMetadataV6 =
      groups[0] === 0xfd00 &&
      groups[1] === 0x0ec2 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0x0254;
    if (isUnspecified || isLoopback || isLinkLocal || isAwsMetadataV6) {
      return true;
    }
    const mappedIpv4 = extractMappedIpv4FromIpv6Groups(groups);
    if (mappedIpv4 && isForbiddenRemoteIpv4Address(mappedIpv4)) {
      return true;
    }
    return false;
  }
  if (internalShortHosts.has(normalized)) {
    return true;
  }
  if (IPV4_STRICT_PATTERN.test(normalized)) {
    return false;
  }
  if (!VALID_MULTI_LABEL_DNS_PATTERN.test(normalized)) {
    return true;
  }
  return false;
}

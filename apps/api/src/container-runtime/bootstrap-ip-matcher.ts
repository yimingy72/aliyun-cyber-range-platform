import { isIPv6 } from 'node:net';

const IPV4_STRICT_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const STRICT_NON_ZERO_IPV4_PREFIX_PATTERN = /^(?:[1-9]|[12]\d|3[0-2])$/;

interface ParsedIpv4Cidr {
  network: number;
  mask: number;
}

export interface BootstrapIpMatcher {
  matches(rawIp: string | undefined): boolean;
}

function parseIpv4ToUint32(ip: string): number | null {
  if (!IPV4_STRICT_PATTERN.test(ip)) return null;
  const parts = ip.split('.').map(Number);
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0);
}

function expandIpv6Groups(rawIp: string): number[] | null {
  if (!rawIp.includes(':')) return null;
  let work = rawIp;
  const lastColon = work.lastIndexOf(':');
  const tail = work.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!IPV4_STRICT_PATTERN.test(tail)) return null;
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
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

function extractMappedIpv4(groups: number[]): string | null {
  const isMapped =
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

function canonicalizeIpv6Key(ip: string): string | null {
  if (!isIPv6(ip)) return null;
  const groups = expandIpv6Groups(ip);
  if (!groups) return null;
  return groups.map((g) => g.toString(16).padStart(4, '0')).join(':');
}

/**
 * Normalizes an IP string: trims whitespace, lowercases, and unwraps IPv4-mapped IPv6
 * addresses (e.g. `::ffff:172.18.0.9` or `0:0:0:0:0:ffff:172.18.0.9` -> `172.18.0.9`).
 */
export function normalizeBootstrapIp(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('::ffff:')) {
    const candidateV4 = trimmed.slice(7);
    if (parseIpv4ToUint32(candidateV4) !== null) {
      return candidateV4;
    }
  }
  if (trimmed.includes(':')) {
    const groups = expandIpv6Groups(trimmed);
    if (groups) {
      const mappedV4 = extractMappedIpv4(groups);
      if (mappedV4) return mappedV4;
    }
  }
  return trimmed;
}

function parseStrictIpv4Cidr(rawEntry: string): ParsedIpv4Cidr | null {
  const parts = rawEntry.split('/');
  if (parts.length !== 2) return null;
  const [ipPart, prefixPart] = parts;
  if (!ipPart || !prefixPart) return null;
  if (!STRICT_NON_ZERO_IPV4_PREFIX_PATTERN.test(prefixPart)) {
    return null;
  }
  const ipUint32 = parseIpv4ToUint32(ipPart);
  if (ipUint32 === null) return null;
  const prefix = Number(prefixPart);
  const mask = (~0 << (32 - prefix)) >>> 0;
  return {
    network: (ipUint32 & mask) >>> 0,
    mask,
  };
}

/**
 * Builds a strict, fail-closed matcher from a comma-separated list of exact IPs
 * (IPv4 / IPv6 / IPv4-mapped IPv6) and strict non-/0 IPv4 CIDRs (prefix 1..32).
 *
 * Security invariant: `/0` wildcards (e.g. `0.0.0.0/0`, `10.0.0.0/0`, `::/0`),
 * out-of-range masks (e.g. `/33`, `/-1`), and malformed entries are strictly rejected
 * and never match any IP.
 */
export function createBootstrapIpMatcher(rawListEnv: string | undefined): BootstrapIpMatcher {
  const exactIpv4Set = new Set<number>();
  const exactIpv6Set = new Set<string>();
  const ipv4Cidrs: ParsedIpv4Cidr[] = [];

  for (const rawToken of (rawListEnv ?? '').split(',')) {
    const token = rawToken.trim().toLowerCase();
    if (!token) continue;

    if (token.includes('/')) {
      const parsedCidr = parseStrictIpv4Cidr(token);
      if (parsedCidr) {
        ipv4Cidrs.push(parsedCidr);
      }
      continue;
    }

    const normalized = normalizeBootstrapIp(token);
    const v4 = parseIpv4ToUint32(normalized);
    if (v4 !== null) {
      exactIpv4Set.add(v4);
      continue;
    }

    const v6Key = canonicalizeIpv6Key(normalized);
    if (v6Key) {
      exactIpv6Set.add(v6Key);
    }
  }

  return {
    matches(rawIp: string | undefined): boolean {
      const normalized = normalizeBootstrapIp(rawIp);
      if (!normalized) return false;

      const v4 = parseIpv4ToUint32(normalized);
      if (v4 !== null) {
        if (exactIpv4Set.has(v4)) return true;
        return ipv4Cidrs.some((cidr) => ((v4 & cidr.mask) >>> 0) === cidr.network);
      }

      const v6Key = canonicalizeIpv6Key(normalized);
      return v6Key !== null && exactIpv6Set.has(v6Key);
    },
  };
}

export function isIpAllowedByList(rawIp: string | undefined, rawListEnv: string | undefined): boolean {
  if (!rawListEnv?.trim()) return false;
  return createBootstrapIpMatcher(rawListEnv).matches(rawIp);
}

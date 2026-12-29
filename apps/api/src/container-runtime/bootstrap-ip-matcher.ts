import { isIPv6 } from 'node:net';
import {
  canonicalizeIpv6Address,
  ipv4ToUint32,
  parseIpv4CidrRange,
  unwrapMappedIpv4,
  type ParsedIpv4CidrRange,
} from '@aliyun-cyber-range/scenario-runtime/compiled';

export interface BootstrapIpMatcher {
  matches(rawIp: string | undefined): boolean;
}

function canonicalizeIpv6Key(ip: string): string | null {
  if (!isIPv6(ip)) return null;
  return canonicalizeIpv6Address(ip);
}

/**
 * Normalizes an IP string: trims whitespace, lowercases, and unwraps IPv4-mapped IPv6
 * addresses (e.g. `::ffff:172.18.0.9` or `0:0:0:0:0:ffff:172.18.0.9` -> `172.18.0.9`).
 */
export function normalizeBootstrapIp(raw: string | undefined): string {
  return unwrapMappedIpv4(raw);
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
  const ipv4Cidrs: ParsedIpv4CidrRange[] = [];

  for (const rawToken of (rawListEnv ?? '').split(',')) {
    const token = rawToken.trim().toLowerCase();
    if (!token) continue;

    if (token.includes('/')) {
      const parsedCidr = parseIpv4CidrRange(token, { minPrefix: 1, maxPrefix: 32 });
      if (parsedCidr) {
        ipv4Cidrs.push(parsedCidr);
      }
      continue;
    }

    const normalized = normalizeBootstrapIp(token);
    const v4 = ipv4ToUint32(normalized);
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

      const v4 = ipv4ToUint32(normalized);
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

const HOSTNAME_PORT_PATTERN =
  /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::(\d{1,5}))?$/;
const IPV6_HOST_PORT_PATTERN = /^(\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/;

function isValidPortString(portStr?: string): boolean {
  if (portStr === undefined) return true;
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535;
}

function validateBareHostPort(candidate: string): string | null {
  if (!candidate || /[\s@#?]/.test(candidate)) return null;
  const ipv6Match = IPV6_HOST_PORT_PATTERN.exec(candidate);
  if (ipv6Match) {
    return isValidPortString(ipv6Match[2]) ? candidate : null;
  }
  const hostMatch = HOSTNAME_PORT_PATTERN.exec(candidate);
  if (!hostMatch) return null;
  if (hostMatch[1]!.includes('..')) return null;
  return isValidPortString(hostMatch[2]) ? candidate : null;
}

export function extractRegistryHostPort(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s@#?]/.test(trimmed)) return null;

  if (trimmed.includes('://')) {
    if (!/^https?:\/\//i.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
      return validateBareHostPort(parsed.host);
    } catch {
      return null;
    }
  }

  // Reject non-http schemes like "ftp:host" or "javascript:alert(1)" where ':' is not followed by a valid port
  const slashIdx = trimmed.indexOf('/');
  const hostPortPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  return validateBareHostPort(hostPortPart);
}

/**
 * Extracts the explicit registry `host[:port]` prefix from a Docker/OCI image or repository reference
 * (e.g. `10.37.129.10:5000/lab/app:v1` -> `10.37.129.10:5000`, `nginx:alpine` -> `null`).
 */
export function extractImageRegistryHost(imageOrRepo?: string | null): string | null {
  const trimmed = imageOrRepo?.trim();
  if (!trimmed || /[\s@#?]/.test(trimmed)) return null;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0) return null;
  const firstSegment = trimmed.slice(0, slashIdx);
  if (!firstSegment.includes('.') && !firstSegment.includes(':') && firstSegment.toLowerCase() !== 'localhost') {
    return null;
  }
  const validated = validateBareHostPort(firstSegment);
  return validated ? validated.toLowerCase() : null;
}

/**
 * Normalizes a registry `host[:port]` or URL for equality matching:
 * lowercases the host and strips an explicit default HTTPS port `:443` ONLY
 * (never strips `:80` to prevent HTTPS-to-HTTP downgrade confusion).
 */
export function normalizeRegistryHostForMatch(raw?: string | null): string | null {
  const hostPort = extractRegistryHostPort(raw);
  if (!hostPort) return null;
  const lowered = hostPort.toLowerCase();
  if (lowered.endsWith(':443')) {
    return lowered.slice(0, -4);
  }
  return lowered;
}

export function resolveRegistryApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured =
    env.OPENSTACK_PRIVATE_REGISTRY_URL?.trim() ||
    env.OPENSTACK_REGISTRY_URL?.trim() ||
    env.PRIVATE_REGISTRY_URL?.trim() ||
    'http://registry:5000';
  return configured.replace(/\/+$/, '');
}

export function resolveConfiguredRegistryPullHost(env: NodeJS.ProcessEnv = process.env): string | null {
  return (
    extractRegistryHostPort(env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST) ||
    extractRegistryHostPort(env.OPENSTACK_REGISTRY_PUBLIC_ENDPOINT) ||
    extractRegistryHostPort(env.OPENSTACK_CONTAINER_REGISTRY_ENDPOINT) ||
    null
  );
}

export function resolveRegistryPullHost(
  fallbackRegistryUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    resolveConfiguredRegistryPullHost(env) ||
    extractRegistryHostPort(fallbackRegistryUrl) ||
    extractRegistryHostPort(resolveRegistryApiUrl(env)) ||
    'registry:5000'
  );
}

export function formatPullableImageReference(
  repository: string,
  tag: string,
  fallbackRegistryUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const host = resolveRegistryPullHost(fallbackRegistryUrl, env);
  return `${host}/${repository}:${tag}`;
}

export function rewritePrivateRegistryImageRef(
  imageRef: string,
  options?: {
    pullHost?: string | null;
    internalRegistryUrls?: Array<string | null | undefined>;
    env?: NodeJS.ProcessEnv;
  },
): string {
  const trimmed = imageRef.trim();
  if (!trimmed) return trimmed;

  const env = options?.env ?? process.env;
  const targetPullHost =
    extractRegistryHostPort(options?.pullHost) || resolveConfiguredRegistryPullHost(env);
  if (!targetPullHost) {
    return trimmed;
  }

  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0) {
    return trimmed;
  }
  const prefix = trimmed.slice(0, slashIdx);
  const rest = trimmed.slice(slashIdx + 1);
  if (!rest) {
    return trimmed;
  }

  const internalHosts = new Set<string>();
  const addInternal = (raw?: string | null) => {
    const host = extractRegistryHostPort(raw);
    if (host) internalHosts.add(host.toLowerCase());
  };

  addInternal(env.OPENSTACK_PRIVATE_REGISTRY_URL);
  addInternal(env.OPENSTACK_REGISTRY_URL);
  addInternal(env.PRIVATE_REGISTRY_URL);
  addInternal('registry:5000');
  for (const candidate of options?.internalRegistryUrls ?? []) {
    addInternal(candidate);
  }

  const normalizedPrefix = prefix.toLowerCase();
  const normalizedTarget = targetPullHost.toLowerCase();
  if (normalizedPrefix !== normalizedTarget && internalHosts.has(normalizedPrefix)) {
    return `${targetPullHost}/${rest}`;
  }

  return trimmed;
}

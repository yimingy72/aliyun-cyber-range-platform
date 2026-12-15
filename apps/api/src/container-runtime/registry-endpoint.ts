export function extractRegistryHostPort(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.host || null;
    } catch {
      return null;
    }
  }
  const stripped = trimmed.replace(/^\/+|\/.*$/g, '').trim();
  return stripped || null;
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

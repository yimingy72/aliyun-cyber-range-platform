import { hkdfSync } from 'node:crypto';

export type ContainerSecretPurpose =
  | 'host_bootstrap'
  | 'host_bootstrap_at_rest'
  | 'container_exec'
  | 'container_proxy_cookie'
  | 'vnc_proxy_cookie';

const KDF_SALT = 'cyber-range-openstack-container-runtime-v1';
const PLACEHOLDER_SECRETS = new Set([
  'change-this-before-production',
  'dev-admin-token',
  'change-me',
]);

/**
 * Derives an isolated 32-byte (64-hex-char) purpose-scoped secret using HKDF-SHA256.
 * In production (NODE_ENV=production), missing or placeholder secrets fail fast at startup
 * instead of silently falling back to an ephemeral random key.
 */
export function deriveContainerRuntimeSubkey(
  purpose: ContainerSecretPurpose,
  options?: {
    explicitEnvVar?: string;
    env?: NodeJS.ProcessEnv;
  },
): string {
  const env = options?.env ?? process.env;
  const explicit = options?.explicitEnvVar ? env[options.explicitEnvVar]?.trim() : '';
  const rootCandidate =
    explicit ||
    env.CLOUD_CREDENTIALS_ENCRYPTION_KEY?.trim() ||
    env.PLATFORM_IMAGE_SECRET_KEY?.trim() ||
    '';

  const isProduction = env.NODE_ENV === 'production';
  const isWeakOrMissing = !rootCandidate || rootCandidate.length < 16 || PLACEHOLDER_SECRETS.has(rootCandidate);

  if (isWeakOrMissing) {
    if (isProduction) {
      throw new Error(
        `Missing strong secret material for OpenStack container runtime purpose "${purpose}". ` +
          `Configure ${options?.explicitEnvVar ?? 'CLOUD_CREDENTIALS_ENCRYPTION_KEY'} (or PLATFORM_IMAGE_SECRET_KEY) with >= 32 random bytes in production.`,
      );
    }
    const devSeed = rootCandidate || 'cyber-range-local-dev-container-runtime-seed-not-for-prod';
    return Buffer.from(hkdfSync('sha256', devSeed, KDF_SALT, `${purpose}:dev`, 32)).toString('hex');
  }

  return Buffer.from(hkdfSync('sha256', rootCandidate, KDF_SALT, purpose, 32)).toString('hex');
}

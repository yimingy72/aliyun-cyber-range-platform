import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeOpenStackKeystoneV3Url } from '../admin/openstack-types';
import { prepareOpenTofuProviderEnv } from './provider-mirror-publication';
import type { ResolvedProvisioningRuntimeConfig } from './provisioning.types';

const RUNNER_ENV_KEYS = ['PATH', 'TF_CLI_CONFIG_FILE'] as const;
const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

export type OpenStackRunnerEnvResult = {
  env: NodeJS.ProcessEnv;
  caCertPath: string | null;
  cleanup: () => Promise<void>;
};

function pickKeys(
  source: Partial<NodeJS.ProcessEnv> | undefined,
  keys: readonly string[],
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  if (!source) return result;
  for (const key of keys) {
    const value = source[key];
    if (value) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Builds an isolated OpenTofu child-process environment for OpenStack execution:
 * - Injects `OS_*` variables for Application Credential or Password auth
 * - Writes optional `caCert` PEM into a restricted `0600` temp file inside `workspaceDir`
 *   and returns a `cleanup()` callback to delete it on exit
 * - Strips any `ALICLOUD_*` / `TENCENTCLOUD_*` variables
 * - Wires the pinned offline provider mirror via `prepareOpenTofuProviderEnv('openstack')`
 */
export async function buildOpenStackRunnerEnv(input: {
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  workspaceDir: string;
  workspacesRootDir: string;
  baseEnv?: Partial<NodeJS.ProcessEnv>;
  skipProviderMirror?: boolean;
}): Promise<OpenStackRunnerEnvResult> {
  const { runtimeConfig, workspaceDir, workspacesRootDir } = input;
  const sourceEnv = input.baseEnv ?? process.env;
  const config = runtimeConfig.providerConfig;

  if (runtimeConfig.provider !== 'openstack') {
    throw new Error('OpenStack runner environment requires provider=openstack');
  }
  if (!config) {
    throw new Error('OpenStack 云账号缺少 providerConfig 端点配置，无法构建 OpenTofu 运行环境。');
  }
  if (!runtimeConfig.accessKeyId?.trim() || !runtimeConfig.accessKeySecret) {
    throw new Error('OpenStack 云账号凭据缺失，无法构建 OpenTofu 运行环境。');
  }
  if (!runtimeConfig.defaultRegion?.trim()) {
    throw new Error('OpenStack 区域（OS_REGION_NAME）缺失，无法构建 OpenTofu 运行环境。');
  }

  const endpointInterface = config.endpointInterface ?? 'public';
  const osEnv: NodeJS.ProcessEnv = {
    OS_AUTH_URL: normalizeOpenStackKeystoneV3Url(config.authUrl),
    OS_REGION_NAME: runtimeConfig.defaultRegion.trim(),
    OS_INTERFACE: endpointInterface,
    OS_ENDPOINT_TYPE: endpointInterface,
    OS_INSECURE: config.insecure === true ? 'true' : 'false',
  };

  if (config.authType === 'application_credential') {
    // Keystone v3 rejects application_credential requests that also include project/tenant scope variables.
    osEnv.OS_AUTH_TYPE = 'v3applicationcredential';
    osEnv.OS_APPLICATION_CREDENTIAL_ID = runtimeConfig.accessKeyId.trim();
    osEnv.OS_APPLICATION_CREDENTIAL_SECRET = runtimeConfig.accessKeySecret;
  } else {
    osEnv.OS_AUTH_TYPE = 'password';
    osEnv.OS_USERNAME = runtimeConfig.accessKeyId.trim();
    osEnv.OS_PASSWORD = runtimeConfig.accessKeySecret;
    osEnv.OS_USER_DOMAIN_NAME = config.userDomainName?.trim() || 'Default';
    osEnv.OS_PROJECT_DOMAIN_NAME =
      config.projectDomainName?.trim() || config.userDomainName?.trim() || 'Default';
    if (config.projectId?.trim()) {
      osEnv.OS_PROJECT_ID = config.projectId.trim();
    } else if (config.projectName?.trim()) {
      osEnv.OS_PROJECT_NAME = config.projectName.trim();
    }
  }

  let caCertPath: string | null = null;
  if (config.caCert?.trim()) {
    await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    caCertPath = path.join(workspaceDir, `.openstack-ca-${randomUUID()}.pem`);
    await fs.writeFile(caCertPath, `${config.caCert.trim()}\n`, { mode: 0o600 });
    osEnv.OS_CACERT = caCertPath;
  }

  const cleanup = async () => {
    if (caCertPath) {
      await fs.rm(caCertPath, { force: true }).catch(() => {});
    }
  };

  try {
    const providerEnv = input.skipProviderMirror
      ? {}
      : await prepareOpenTofuProviderEnv({
          provider: 'openstack',
          providerZipPath: sourceEnv.OPENSTACK_PROVIDER_ZIP_PATH?.trim(),
          workspacesRootDir,
          unpackedMirrorRootDir: sourceEnv.OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT?.trim(),
        });

    const runnerEnv: NodeJS.ProcessEnv = {
      ...pickKeys(process.env, RUNNER_ENV_KEYS),
      ...pickKeys(sourceEnv, RUNNER_ENV_KEYS),
      ...osEnv,
      ...providerEnv,
    };

    if ((sourceEnv.OPENTOFU_PASSTHROUGH_PROXY ?? '').trim() === '1') {
      Object.assign(
        runnerEnv,
        pickKeys(process.env, PROXY_ENV_KEYS),
        pickKeys(sourceEnv, PROXY_ENV_KEYS),
      );
    }

    for (const key of Object.keys(runnerEnv)) {
      if (key.startsWith('ALICLOUD_') || key.startsWith('TENCENTCLOUD_')) {
        delete runnerEnv[key];
      }
    }
    if (config.authType === 'application_credential') {
      delete runnerEnv.OS_PROJECT_ID;
      delete runnerEnv.OS_PROJECT_NAME;
      delete runnerEnv.OS_TENANT_ID;
      delete runnerEnv.OS_TENANT_NAME;
      delete runnerEnv.OS_PROJECT_DOMAIN_ID;
      delete runnerEnv.OS_PROJECT_DOMAIN_NAME;
    }

    return { env: runnerEnv, caCertPath, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

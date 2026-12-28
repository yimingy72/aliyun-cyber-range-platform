import fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { BadRequestException } from '@nestjs/common';

import {
  decryptCloudCredential,
  encryptCloudCredential,
  type CloudCredentialBinding,
} from '../admin/cloud-credential-encryption';
import {
  isBlockedMetadataHost,
  isForbiddenRemoteEndpointHost,
  type OpenStackContainerRegistryConfig,
  type OpenStackContainerRegistryType,
  type OpenStackProviderConfig,
} from '../admin/openstack-types';
import type { DockerRegistryAuth } from './container-runtime.types';
import {
  extractRegistryHostPort,
  resolveConfiguredRegistryPullHost,
} from './registry-endpoint';

export type ResolvedContainerRegistryConfig = {
  source: 'workspace' | 'env_fallback' | 'none';
  type: OpenStackContainerRegistryType;
  url: string;
  pullHost: string;
  project?: string;
  username?: string;
  password?: string;
  caCertPem?: string;
  insecureSkipVerify: boolean;
  harborUiUrl?: string;
};

export type ContainerRegistryCatalogImage = {
  repository: string;
  tag: string;
  digest: string | null;
  sizeBytes: string | null;
};

export type ContainerRegistryCatalogResult = {
  repositoriesScanned: number;
  images: ContainerRegistryCatalogImage[];
};

export type ContainerRegistryTestResult = {
  ok: true;
  type: OpenStackContainerRegistryType;
  url: string;
  pullHost: string;
  project?: string;
  version?: string;
  repositoryCount?: number;
  message: string;
};

type RegistryHttpResponse = {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  text: string;
};

const REPO_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_REGISTRY_TIMEOUT_MS = 15_000;
const MAX_REGISTRY_RESPONSE_BYTES = 10 * 1024 * 1024;

export function isSameRegistryOrigin(leftUrl?: string | null, rightUrl?: string | null): boolean {
  const left = leftUrl?.trim();
  const right = rightUrl?.trim();
  if (!left || !right) return false;
  try {
    return new URL(left).origin.toLowerCase() === new URL(right).origin.toLowerCase();
  } catch {
    return false;
  }
}

export function buildContainerRegistryCredentialBinding(accountUid: string): CloudCredentialBinding {
  return {
    provider: 'openstack',
    accountUid: accountUid.trim().toLowerCase(),
    regionId: '__container_registry__',
    accessKeyId: 'container_registry',
  };
}

export function encryptContainerRegistryConfigSecrets(
  nextConfig: OpenStackContainerRegistryConfig | undefined,
  existingConfig: OpenStackContainerRegistryConfig | undefined,
  accountUid: string,
  encryptionKey: Buffer,
): OpenStackContainerRegistryConfig | undefined {
  if (!nextConfig || !nextConfig.url) {
    return undefined;
  }
  const {
    password: rawPassword,
    encryptedPassword: _callerEncrypted,
    hasPassword: _callerHasPassword,
    ...publicFields
  } = nextConfig;
  let encryptedPassword: string | undefined;
  if (typeof rawPassword === 'string' && rawPassword.length > 0 && rawPassword !== '********') {
    encryptedPassword = encryptCloudCredential(
      rawPassword,
      buildContainerRegistryCredentialBinding(accountUid),
      encryptionKey,
    );
  } else if (
    existingConfig?.encryptedPassword &&
    isSameRegistryOrigin(nextConfig.url, existingConfig.url)
  ) {
    encryptedPassword = existingConfig.encryptedPassword;
  }
  return {
    ...publicFields,
    ...(encryptedPassword ? { encryptedPassword } : {}),
  };
}

export function decryptContainerRegistryPassword(
  config: OpenStackContainerRegistryConfig | undefined,
  accountUid?: string | null,
): string | undefined {
  if (!config) return undefined;
  if (config.encryptedPassword) {
    if (!accountUid?.trim()) {
      throw new BadRequestException('无法解密容器镜像仓库密码：缺少 OpenStack 账号标识。');
    }
    return decryptCloudCredential(
      config.encryptedPassword,
      buildContainerRegistryCredentialBinding(accountUid),
    );
  }
  if (typeof config.password === 'string' && config.password.length > 0 && config.password !== '********') {
    return config.password;
  }
  return undefined;
}

function readPemFromEnvOrFileSafe(pemEnvVar: string, pathEnvVar: string, env: NodeJS.ProcessEnv): string | undefined {
  const inline = env[pemEnvVar]?.trim();
  if (inline) return inline.replace(/\\n/g, '\n');
  const filePath = env[pathEnvVar]?.trim();
  if (filePath && fs.existsSync(filePath)) {
    return fs.readFileSync(filePath, 'utf8').trim() || undefined;
  }
  return undefined;
}

export function resolveWorkspaceContainerRegistryConfig(
  account?: {
    provider?: string;
    accountUid?: string | null;
    providerConfig?: OpenStackProviderConfig | null;
  } | null,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedContainerRegistryConfig {
  const reg = account?.provider === 'openstack' ? account.providerConfig?.containerRegistry : undefined;
  if (reg?.url?.trim()) {
    const url = reg.url.trim().replace(/\/+$/, '');
    const type: OpenStackContainerRegistryType = reg.type === 'oci_registry' ? 'oci_registry' : 'harbor';
    const pullHost =
      extractRegistryHostPort(reg.pullHost) ||
      extractRegistryHostPort(account?.providerConfig?.containerHostPool?.registryPullHost) ||
      extractRegistryHostPort(url) ||
      '';
    const password = decryptContainerRegistryPassword(reg, account?.accountUid);
    const project = reg.project?.trim() || (type === 'harbor' ? 'cyber-range' : undefined);
    const caCertPem =
      reg.caCertPem?.trim() ||
      account?.providerConfig?.containerHostPool?.registryCaCertPem?.trim() ||
      undefined;
    return {
      source: 'workspace',
      type,
      url,
      pullHost,
      ...(project ? { project } : {}),
      ...(reg.username?.trim() ? { username: reg.username.trim() } : {}),
      ...(password ? { password } : {}),
      ...(caCertPem ? { caCertPem } : {}),
      insecureSkipVerify: Boolean(reg.insecureSkipVerify),
      ...(type === 'harbor' ? { harborUiUrl: url } : {}),
    };
  }

  const envUrl =
    env.OPENSTACK_PRIVATE_REGISTRY_URL?.trim() ||
    env.OPENSTACK_REGISTRY_URL?.trim() ||
    env.PRIVATE_REGISTRY_URL?.trim() ||
    '';
  if (envUrl) {
    const url = envUrl.replace(/\/+$/, '');
    const pullHost =
      extractRegistryHostPort(account?.providerConfig?.containerHostPool?.registryPullHost) ||
      resolveConfiguredRegistryPullHost(env) ||
      extractRegistryHostPort(url) ||
      '';
    const username = env.OPENSTACK_REGISTRY_USERNAME?.trim() || undefined;
    const password = env.OPENSTACK_REGISTRY_PASSWORD?.trim() || undefined;
    const caCertPem =
      account?.providerConfig?.containerHostPool?.registryCaCertPem?.trim() ||
      readPemFromEnvOrFileSafe('OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PEM', 'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PATH', env);
    return {
      source: 'env_fallback',
      type: 'oci_registry',
      url,
      pullHost,
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(caCertPem ? { caCertPem } : {}),
      insecureSkipVerify: false,
    };
  }

  return {
    source: 'none',
    type: 'harbor',
    url: '',
    pullHost:
      extractRegistryHostPort(account?.providerConfig?.containerHostPool?.registryPullHost) ||
      resolveConfiguredRegistryPullHost(env) ||
      '',
    insecureSkipVerify: false,
  };
}

export function buildDockerRegistryAuth(
  config: ResolvedContainerRegistryConfig,
): DockerRegistryAuth | undefined {
  if (!config.username || !config.password || !config.pullHost) {
    return undefined;
  }
  return {
    username: config.username,
    password: config.password,
    serveraddress: config.pullHost,
  };
}

export function sanitizeRegistryErrorMessage(raw: string, secrets: Array<string | undefined> = []): string {
  let out = raw
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(password|passwd|secret|token)\s*[:=]\s*[^\s,;}"']+/gi, '$1=[REDACTED]');
  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export function parseWwwAuthenticateHeader(
  header: string | undefined,
): { scheme: string; params: Record<string, string> } | null {
  if (!header?.trim()) return null;
  const trimmed = header.trim();
  const spaceIdx = trimmed.indexOf(' ');
  const scheme = (spaceIdx > 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
  const rest = spaceIdx > 0 ? trimmed.slice(spaceIdx + 1).trim() : '';
  const params: Record<string, string> = {};
  const paramRegex = /([A-Za-z0-9_-]+)=(?:"((?:\\.|[^"\\])*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = paramRegex.exec(rest)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : (match[3] ?? '');
    params[key] = val;
  }
  return { scheme, params };
}

function encodeHarborRepoSubpath(repoSubpath: string): string {
  // Harbor v2 API requires double URL-encoding when repository path contains '/'
  const trimmed = repoSubpath.replace(/^\/+|\/+$/g, '');
  return trimmed.includes('/')
    ? encodeURIComponent(encodeURIComponent(trimmed))
    : encodeURIComponent(trimmed);
}

function isTlsVerificationError(err: unknown): boolean {
  const code = String((err as { code?: unknown; cause?: { code?: unknown } })?.code ?? (err as { cause?: { code?: unknown } })?.cause?.code ?? '');
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|CERT_UNTRUSTED|unable to verify the first certificate|self[- ]signed certificate/i.test(
    `${code} ${msg}`,
  );
}

export class ContainerRegistryClient {
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(
    private readonly config: ResolvedContainerRegistryConfig,
    options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
  ) {
    this.fetchImpl = options?.fetchImpl;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_REGISTRY_TIMEOUT_MS;
  }

  private buildBasicAuthHeader(): string | undefined {
    if (!this.config.username || !this.config.password) return undefined;
    return `Basic ${Buffer.from(`${this.config.username}:${this.config.password}`, 'utf8').toString('base64')}`;
  }

  private async httpRequest(
    url: string,
    options: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<RegistryHttpResponse> {
    const method = (options.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };

    if (this.fetchImpl) {
      const resp = await this.fetchImpl(url, {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const respHeaders: Record<string, string> = {};
      resp.headers.forEach((value, key) => {
        respHeaders[key.toLowerCase()] = value;
      });
      const declaredLen = Number.parseInt(respHeaders['content-length'] ?? '', 10);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_REGISTRY_RESPONSE_BYTES) {
        throw new BadRequestException('镜像仓库响应体超过 10 MiB 安全上限，已中止读取。');
      }
      const text = method === 'HEAD' ? '' : await resp.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_REGISTRY_RESPONSE_BYTES) {
        throw new BadRequestException('镜像仓库响应体超过 10 MiB 安全上限，已中止读取。');
      }
      return {
        ok: resp.ok,
        status: resp.status,
        headers: respHeaders,
        text,
      };
    }

    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:') {
      throw new BadRequestException('仅支持 http:// 或 https:// 协议访问镜像仓库。');
    }

    return new Promise<RegistryHttpResponse>((resolve, reject) => {
      const reqOptions: https.RequestOptions = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        timeout: this.timeoutMs,
        ...(isHttps
          ? {
              ca: this.config.caCertPem || undefined,
              rejectUnauthorized: !this.config.insecureSkipVerify,
            }
          : {}),
      };
      const transport = isHttps ? https : http;
      const req = transport.request(reqOptions, (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_REGISTRY_RESPONSE_BYTES) {
            settled = true;
            req.destroy();
            reject(new BadRequestException('镜像仓库响应体超过 10 MiB 安全上限，已中止读取。'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const respHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') respHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) respHeaders[k.toLowerCase()] = v.join(', ');
          }
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: respHeaders,
            text: method === 'HEAD' ? '' : Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      });
      req.on('timeout', () => {
        req.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  private validateBearerRealmUrl(realm: string): URL {
    let realmUrl: URL;
    try {
      realmUrl = new URL(realm);
    } catch {
      throw new BadRequestException('镜像仓库认证挑战中的 Bearer realm 地址无效。');
    }
    if (realmUrl.protocol !== 'http:' && realmUrl.protocol !== 'https:') {
      throw new BadRequestException('镜像仓库 Bearer realm 仅支持 HTTP/HTTPS 协议。');
    }
    if (realmUrl.username || realmUrl.password) {
      throw new BadRequestException('镜像仓库 Bearer realm 不允许包含内嵌凭据。');
    }
    if (isBlockedMetadataHost(realmUrl.hostname) || isForbiddenRemoteEndpointHost(realmUrl.hostname)) {
      throw new BadRequestException('镜像仓库 Bearer realm 指向被禁止的本地、元数据或内部地址。');
    }
    const baseOrigin = new URL(this.config.url).origin.toLowerCase();
    if (realmUrl.origin.toLowerCase() !== baseOrigin) {
      throw new BadRequestException(
        '镜像仓库 Bearer Token 认证地址必须与仓库地址同源（协议、主机与端口一致），已拒绝跨源或降级凭据转发。',
      );
    }
    return realmUrl;
  }

  private async fetchBearerToken(challenge: { params: Record<string, string> }): Promise<string> {
    const realm = challenge.params.realm;
    if (!realm) {
      throw new BadRequestException('镜像仓库 Bearer 认证挑战缺少 realm 参数。');
    }
    const tokenUrl = this.validateBearerRealmUrl(realm);
    if (challenge.params.service) {
      tokenUrl.searchParams.set('service', challenge.params.service);
    }
    if (challenge.params.scope) {
      tokenUrl.searchParams.set('scope', challenge.params.scope);
    }
    const basicAuth = this.buildBasicAuthHeader();
    const tokenResp = await this.httpRequest(tokenUrl.toString(), {
      method: 'GET',
      headers: basicAuth ? { Authorization: basicAuth } : {},
    });
    if (!tokenResp.ok) {
      throw new BadRequestException(
        tokenResp.status === 401 || tokenResp.status === 403
          ? `仓库认证失败（HTTP ${tokenResp.status}），请检查用户名和密码。`
          : `获取镜像仓库 Bearer Token 失败（HTTP ${tokenResp.status}）。`,
      );
    }
    let parsed: { token?: unknown; access_token?: unknown } = {};
    try {
      parsed = tokenResp.text ? (JSON.parse(tokenResp.text) as { token?: unknown; access_token?: unknown }) : {};
    } catch {
      throw new BadRequestException('镜像仓库 Token 服务返回了无效的 JSON 响应。');
    }
    const token =
      (typeof parsed.token === 'string' && parsed.token.trim()) ||
      (typeof parsed.access_token === 'string' && parsed.access_token.trim()) ||
      '';
    if (!token) {
      throw new BadRequestException('镜像仓库 Token 服务未返回有效的访问令牌。');
    }
    return token;
  }

  /**
   * Executes an OCI Distribution v2 request with automatic Bearer token exchange
   * (WWW-Authenticate: Bearer realm=...,service=...,scope=...) and Basic Auth fallback.
   */
  async requestOciV2(
    path: string,
    options: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<RegistryHttpResponse> {
    const targetUrl = `${this.config.url}${path.startsWith('/') ? path : `/${path}`}`;
    const basicAuth = this.buildBasicAuthHeader();
    const initialHeaders: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(basicAuth ? { Authorization: basicAuth } : {}),
    };

    const first = await this.httpRequest(targetUrl, {
      method: options.method,
      headers: initialHeaders,
    });
    if (first.status !== 401) {
      return first;
    }

    const challenge = parseWwwAuthenticateHeader(first.headers['www-authenticate']);
    if (challenge?.scheme === 'bearer') {
      const bearerToken = await this.fetchBearerToken(challenge);
      return this.httpRequest(targetUrl, {
        method: options.method,
        headers: {
          ...(options.headers ?? {}),
          Authorization: `Bearer ${bearerToken}`,
        },
      });
    }

    return first;
  }

  private async requestHarborApi(
    path: string,
    options: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<RegistryHttpResponse> {
    const targetUrl = `${this.config.url}${path.startsWith('/') ? path : `/${path}`}`;
    const basicAuth = this.buildBasicAuthHeader();
    return this.httpRequest(targetUrl, {
      method: options.method,
      headers: {
        ...(options.headers ?? {}),
        ...(basicAuth ? { Authorization: basicAuth } : {}),
      },
    });
  }

  private formatTransportError(err: unknown): BadRequestException {
    if (err instanceof BadRequestException) return err;
    if (isTlsVerificationError(err)) {
      return new BadRequestException(
        'TLS 证书校验失败，请配置仓库 CA 证书（caCertPem）或仅在测试环境开启跳过证书校验。',
      );
    }
    const raw = err instanceof Error ? err.message : String(err ?? '未知网络错误');
    const safe = sanitizeRegistryErrorMessage(raw, [this.config.password]);
    return new BadRequestException(`无法连接到容器镜像仓库（${safe}），请检查网络连通性与仓库地址。`);
  }

  async testConnection(): Promise<ContainerRegistryTestResult> {
    if (!this.config.url) {
      throw new BadRequestException('请先填写容器镜像仓库地址。');
    }
    try {
      if (this.config.type === 'harbor') {
        const healthResp = await this.requestHarborApi('/api/v2.0/health');
        if (healthResp.status === 401) {
          throw new BadRequestException('仓库认证失败（HTTP 401），请检查用户名和密码。');
        }
        if (!healthResp.ok) {
          throw new BadRequestException(
            `Harbor 健康检查失败（HTTP ${healthResp.status}），请确认地址为 Harbor v2 实例或切换为通用 OCI Registry。`,
          );
        }

        let version: string | undefined;
        try {
          const sysResp = await this.requestHarborApi('/api/v2.0/systeminfo');
          if (sysResp.ok && sysResp.text) {
            const info = JSON.parse(sysResp.text) as { harbor_version?: unknown };
            if (typeof info.harbor_version === 'string' && info.harbor_version.trim()) {
              version = info.harbor_version.trim();
            }
          }
        } catch {
          // Optional version metadata.
        }

        let repositoryCount: number | undefined;
        if (this.config.project) {
          const projectResp = await this.requestHarborApi(
            `/api/v2.0/projects/${encodeURIComponent(this.config.project)}`,
          );
          if (projectResp.status === 401) {
            throw new BadRequestException('仓库认证失败（HTTP 401），请检查用户名和密码。');
          }
          if (projectResp.status === 403) {
            throw new BadRequestException(
              `仓库权限不足（HTTP 403），当前账号无权访问项目「${this.config.project}」。`,
            );
          }
          if (projectResp.status === 404) {
            throw new BadRequestException(
              `项目「${this.config.project}」不存在（HTTP 404），请先在 Harbor 创建该项目或核对项目名。`,
            );
          }
          if (!projectResp.ok) {
            throw new BadRequestException(`查询 Harbor 项目失败（HTTP ${projectResp.status}）。`);
          }

          const repoResp = await this.requestHarborApi(
            `/api/v2.0/projects/${encodeURIComponent(this.config.project)}/repositories?page=1&page_size=1`,
          );
          if (repoResp.ok) {
            const totalHeader = repoResp.headers['x-total-count'];
            if (totalHeader && /^\d+$/.test(totalHeader.trim())) {
              repositoryCount = Number.parseInt(totalHeader.trim(), 10);
            } else if (repoResp.text) {
              const parsed = JSON.parse(repoResp.text);
              if (Array.isArray(parsed)) repositoryCount = parsed.length;
            }
          }
        } else {
          const projectsResp = await this.requestHarborApi('/api/v2.0/projects?page=1&page_size=1');
          if (projectsResp.status === 401) {
            throw new BadRequestException('仓库认证失败（HTTP 401），请检查用户名和密码。');
          }
          if (projectsResp.status === 403) {
            throw new BadRequestException('仓库权限不足（HTTP 403），请检查账号权限。');
          }
          if (!projectsResp.ok) {
            throw new BadRequestException(`查询 Harbor 项目列表失败（HTTP ${projectsResp.status}）。`);
          }
        }

        const versionText = version ? `Harbor ${version}` : 'Harbor v2';
        const projectText = this.config.project ? ` · 项目 ${this.config.project}` : '';
        const repoText = repositoryCount !== undefined ? `（${repositoryCount} 个仓库）` : '';
        return {
          ok: true,
          type: 'harbor',
          url: this.config.url,
          pullHost: this.config.pullHost,
          ...(this.config.project ? { project: this.config.project } : {}),
          ...(version ? { version } : {}),
          ...(repositoryCount !== undefined ? { repositoryCount } : {}),
          message: `连通成功 · ${versionText}${projectText}${repoText}`,
        };
      }

      // Standard OCI Distribution v2 test (with full Bearer token exchange)
      const pingResp = await this.requestOciV2('/v2/');
      if (pingResp.status === 401) {
        throw new BadRequestException('仓库认证失败（HTTP 401），请检查用户名和密码。');
      }
      if (pingResp.status === 403) {
        throw new BadRequestException('仓库权限不足（HTTP 403），请确认账号具有拉取/目录访问权限。');
      }
      if (!pingResp.ok) {
        throw new BadRequestException(`OCI Registry 连通性测试失败（HTTP ${pingResp.status}）。`);
      }

      let repositoryCount: number | undefined;
      try {
        const catalogResp = await this.requestOciV2('/v2/_catalog?n=500');
        if (catalogResp.ok && catalogResp.text) {
          const parsed = JSON.parse(catalogResp.text) as { repositories?: unknown };
          if (Array.isArray(parsed.repositories)) {
            repositoryCount = parsed.repositories.length;
          }
        }
      } catch {
        // Optional catalog count (some registries disable _catalog).
      }

      const repoText = repositoryCount !== undefined ? `（${repositoryCount} 个仓库）` : '';
      return {
        ok: true,
        type: 'oci_registry',
        url: this.config.url,
        pullHost: this.config.pullHost,
        ...(this.config.project ? { project: this.config.project } : {}),
        ...(repositoryCount !== undefined ? { repositoryCount } : {}),
        message: `连通成功 · OCI Registry v2${repoText}`,
      };
    } catch (err) {
      throw this.formatTransportError(err);
    }
  }

  async listCatalogImages(): Promise<ContainerRegistryCatalogResult> {
    if (!this.config.url) {
      throw new BadRequestException('当前 OpenStack 账号未配置容器镜像仓库，请先在云账号设置中配置 Harbor 或 OCI Registry。');
    }
    try {
      if (this.config.type === 'harbor' && this.config.project) {
        return await this.listHarborProjectImages(this.config.project);
      }
      return await this.listOciV2Images();
    } catch (err) {
      throw this.formatTransportError(err);
    }
  }

  private async listHarborProjectImages(project: string): Promise<ContainerRegistryCatalogResult> {
    const repositories: string[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const resp = await this.requestHarborApi(
        `/api/v2.0/projects/${encodeURIComponent(project)}/repositories?page=${page}&page_size=100`,
      );
      if (resp.status === 404 && page === 1) {
        throw new BadRequestException(
          `Harbor 项目「${project}」不存在或 Harbor v2 API 不可达（HTTP 404），请确认项目名或仓库类型配置。`,
        );
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new BadRequestException(`Harbor 仓库同步鉴权失败（HTTP ${resp.status}），请检查用户名、密码及项目权限。`);
      }
      if (!resp.ok) {
        throw new BadRequestException(`无法从 Harbor 获取项目「${project}」仓库列表（HTTP ${resp.status}）。`);
      }
      const rows = resp.text ? (JSON.parse(resp.text) as Array<{ name?: unknown }>) : [];
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        if (typeof row?.name === 'string' && REPO_PATTERN.test(row.name.trim())) {
          repositories.push(row.name.trim());
        }
      }
      if (rows.length < 100) break;
    }

    const images: ContainerRegistryCatalogImage[] = [];
    const prefix = `${project}/`;
    for (const fullRepo of repositories) {
      const repoSubpath = fullRepo.startsWith(prefix) ? fullRepo.slice(prefix.length) : fullRepo;
      const encodedSubpath = encodeHarborRepoSubpath(repoSubpath);
      for (let artPage = 1; artPage <= 50; artPage += 1) {
        const artResp = await this.requestHarborApi(
          `/api/v2.0/projects/${encodeURIComponent(project)}/repositories/${encodedSubpath}/artifacts?with_tag=true&page=${artPage}&page_size=100`,
        );
        if (!artResp.ok || !artResp.text) break;
        const artifacts = JSON.parse(artResp.text) as Array<{
          digest?: unknown;
          size?: unknown;
          tags?: Array<{ name?: unknown }> | null;
        }>;
        if (!Array.isArray(artifacts) || artifacts.length === 0) break;
        for (const art of artifacts) {
          const digest = typeof art.digest === 'string' && art.digest.trim() ? art.digest.trim() : null;
          const sizeBytes =
            typeof art.size === 'number' && Number.isFinite(art.size) && art.size >= 0
              ? String(Math.trunc(art.size))
              : null;
          if (!Array.isArray(art.tags)) continue;
          for (const tagObj of art.tags) {
            const tag = typeof tagObj?.name === 'string' ? tagObj.name.trim() : '';
            if (!tag || !TAG_PATTERN.test(tag)) continue;
            images.push({
              repository: fullRepo,
              tag,
              digest,
              sizeBytes,
            });
          }
        }
        if (artifacts.length < 100) break;
      }
    }

    return {
      repositoriesScanned: repositories.length,
      images,
    };
  }

  private resolveNextOciLinkPath(linkHeader: string | undefined): string | null {
    if (!linkHeader || !linkHeader.trim()) return null;
    const baseUrl = new URL(this.config.url);
    const entries = linkHeader.split(',');
    for (const rawEntry of entries) {
      const match = /^\s*<([^>\r\n]+)>([\s\S]*)$/.exec(rawEntry.trim());
      if (!match) continue;
      const rawHref = match[1].trim();
      const params = match[2] ?? '';
      if (!/;\s*rel\s*=\s*(?:"next"|'next'|next)(?:\s*;|\s*$)/i.test(params)) continue;
      if (!rawHref || /[\r\n\t\s]/.test(rawHref)) {
        throw new BadRequestException('镜像仓库返回了无效的分页 Link 地址。');
      }
      let resolved: URL;
      try {
        resolved = new URL(rawHref, baseUrl);
      } catch {
        throw new BadRequestException('镜像仓库返回了无效的分页 Link 地址。');
      }
      if (
        resolved.origin.toLowerCase() !== baseUrl.origin.toLowerCase() ||
        resolved.protocol !== baseUrl.protocol ||
        resolved.username !== '' ||
        resolved.password !== ''
      ) {
        throw new BadRequestException('镜像仓库分页 Link 地址不允许跨源或降级协议，已拒绝继续分页。');
      }
      if (!resolved.pathname.startsWith('/v2/')) {
        throw new BadRequestException('镜像仓库分页 Link 地址必须位于 /v2/ 路径下。');
      }
      return `${resolved.pathname}${resolved.search}`;
    }
    return null;
  }

  private async listOciV2Images(): Promise<ContainerRegistryCatalogResult> {
    const maxPages = 100;
    const repositories: string[] = [];
    const seenRepos = new Set<string>();
    const visitedCatalogPaths = new Set<string>();
    let nextCatalogPath: string | null = '/v2/_catalog?n=500';

    for (let page = 0; page < maxPages && nextCatalogPath; page += 1) {
      if (visitedCatalogPaths.has(nextCatalogPath)) break;
      visitedCatalogPaths.add(nextCatalogPath);

      const catalogResp = await this.requestOciV2(nextCatalogPath);
      if (catalogResp.status === 401 || catalogResp.status === 403) {
        throw new BadRequestException(`镜像仓库同步鉴权失败（HTTP ${catalogResp.status}），请检查用户名和密码。`);
      }
      if (!catalogResp.ok) {
        throw new BadRequestException(
          `无法从容器镜像仓库 (${this.config.url}) 获取镜像目录（HTTP ${catalogResp.status}）。`,
        );
      }
      const catalogJson = (catalogResp.text ? JSON.parse(catalogResp.text) : {}) as { repositories?: unknown };
      const pageRepos = Array.isArray(catalogJson?.repositories)
        ? catalogJson.repositories.filter(
            (repo): repo is string => typeof repo === 'string' && REPO_PATTERN.test(repo.trim()),
          )
        : [];
      for (const repo of pageRepos) {
        const trimmed = repo.trim();
        if (seenRepos.has(trimmed)) continue;
        seenRepos.add(trimmed);
        repositories.push(trimmed);
      }
      nextCatalogPath = this.resolveNextOciLinkPath(catalogResp.headers.link);
    }

    const images: ContainerRegistryCatalogImage[] = [];
    for (const repo of repositories) {
      const tags: string[] = [];
      const seenTags = new Set<string>();
      const visitedTagPaths = new Set<string>();
      let nextTagPath: string | null = `/v2/${repo}/tags/list`;

      for (let page = 0; page < maxPages && nextTagPath; page += 1) {
        if (visitedTagPaths.has(nextTagPath)) break;
        visitedTagPaths.add(nextTagPath);

        const tagsResp = await this.requestOciV2(nextTagPath);
        if (!tagsResp.ok || !tagsResp.text) break;
        const tagsJson = JSON.parse(tagsResp.text) as { tags?: unknown };
        const pageTags = Array.isArray(tagsJson?.tags)
          ? tagsJson.tags.filter((t): t is string => typeof t === 'string' && TAG_PATTERN.test(t.trim()))
          : [];
        for (const tag of pageTags) {
          const trimmed = tag.trim();
          if (seenTags.has(trimmed)) continue;
          seenTags.add(trimmed);
          tags.push(trimmed);
        }
        nextTagPath = this.resolveNextOciLinkPath(tagsResp.headers.link);
      }

      for (const tag of tags) {
        let digest: string | null = null;
        let sizeBytes: string | null = null;
        try {
          const manifestResp = await this.requestOciV2(`/v2/${repo}/manifests/${encodeURIComponent(tag)}`, {
            method: 'HEAD',
            headers: {
              Accept:
                'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json',
            },
          });
          if (manifestResp.ok) {
            digest = manifestResp.headers['docker-content-digest']?.trim() || null;
            const len = manifestResp.headers['content-length']?.trim();
            if (len && /^\d+$/.test(len)) sizeBytes = len;
          }
        } catch {
          // Best-effort manifest HEAD metadata.
        }
        images.push({
          repository: repo,
          tag,
          digest,
          sizeBytes,
        });
      }
    }

    return {
      repositoriesScanned: repositories.length,
      images,
    };
  }

  async deleteManifest(repository: string, digest: string): Promise<boolean> {
    if (!this.config.url) return false;
    try {
      if (this.config.type === 'harbor' && repository.includes('/')) {
        const slashIdx = repository.indexOf('/');
        const projectPart = repository.slice(0, slashIdx);
        const repoSubpath = repository.slice(slashIdx + 1);
        const encodedSubpath = encodeHarborRepoSubpath(repoSubpath);
        const harborResp = await this.requestHarborApi(
          `/api/v2.0/projects/${encodeURIComponent(projectPart)}/repositories/${encodedSubpath}/artifacts/${encodeURIComponent(digest)}`,
          { method: 'DELETE' },
        );
        if (harborResp.ok || harborResp.status === 404) {
          return true;
        }
      }
      const resp = await this.requestOciV2(
        `/v2/${repository}/manifests/${encodeURIComponent(digest)}`,
        { method: 'DELETE' },
      );
      return resp.ok || resp.status === 404;
    } catch (err) {
      throw this.formatTransportError(err);
    }
  }
}

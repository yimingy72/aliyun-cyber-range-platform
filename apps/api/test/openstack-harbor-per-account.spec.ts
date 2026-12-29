import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import {
  maskOpenStackProviderConfigForView,
  redactCloudAccountAuditPayload,
  sanitizeOpenStackProviderConfig,
} from '../src/admin/openstack-types';
import { OpenStackContainerImagesService } from '../src/admin/openstack-container-images.service';
import * as openStackHealthPatrol from '../src/admin/openstack-health-patrol';
import { PlatformContainerImagesService } from '../src/admin/platform-container-images.service';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { extractRegistryHostPort, rewritePrivateRegistryImageRef } from '../src/container-runtime';
import {
  ContainerRegistryClient,
  decryptContainerRegistryPassword,
  encryptContainerRegistryConfigSecrets,
  parseWwwAuthenticateHeader,
} from '../src/container-runtime/container-registry-client';
import { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import type { ContainerHostRecord } from '../src/container-runtime/container-runtime.types';
import type { DockerMtlsClientLike } from '../src/container-runtime/docker-mtls-client';
import {
  buildContainerHostCloudInitUserData,
  mergeWorkspaceContainerHostInfrastructure,
} from '../src/container-runtime/openstack-container-host-driver';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const VALID_TEST_CA_CERT =
  '-----BEGIN CERTIFICATE-----\n' +
  'MIIBmDCCAT+gAwIBAgIUYgWvAZVLvee3LGsVvSb1ZHDZmqswCgYIKoZIzj0EAwIw\n' +
  'IjEgMB4GA1UEAwwXQ3liZXItUmFuZ2UtVW5pdFRlc3QtQ0EwHhcNMjYxMjIzMDQz\n' +
  'OTUzWhcNMzYxMjIwMDQzOTUzWjAiMSAwHgYDVQQDDBdDeWJlci1SYW5nZS1Vbml0\n' +
  'VGVzdC1DQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABKO2gezasyYDJ7MLj54m\n' +
  'vZWVEVnFit6BZfAIbH7vyLcs/Tx3VE4zAX8hV8Zf1l9y7R8URNsxO5VfhllNlM5+\n' +
  'idijUzBRMB0GA1UdDgQWBBSJdnSftRWL3UnthLifLceICgDX/zAfBgNVHSMEGDAW\n' +
  'gBSJdnSftRWL3UnthLifLceICgDX/zAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49\n' +
  'BAMCA0cAMEQCIGEZRRK4DjmfFaTYuw9ko+8k56AxjJ8mq4AD+C6HZfxTAiBxEJEf\n' +
  'bn/EfsfpyaJHDYOIAP6vgcFPd3bgkc959/8CkQ==\n' +
  '-----END CERTIFICATE-----';

describe('Per-OpenStack Cloud Account Harbor / OCI Registry Architecture', () => {
  const prevEncKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  const testEncKeyHex = randomBytes(32).toString('hex');

  beforeEach(() => {
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = testEncKeyHex;
  });

  afterAll(() => {
    if (prevEncKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = prevEncKey;
  });

  describe('1. Platform compose decoupling', () => {
    it('removes built-in registry service and dependencies from OpenStack compose and Caddyfiles', async () => {
      const compose = await fs.readFile(
        path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'),
        'utf8',
      );
      expect(compose).not.toMatch(/^\s{2}registry:/m);
      expect(compose).not.toContain('http://registry:5000');
      expect(compose).not.toContain('depends_on:\n      registry:');

      for (const rel of [
        'deploy/current-system/Caddyfile.openstack',
        'deploy/current-system/Caddyfile.openstack.http',
      ]) {
        const caddy = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
        expect(caddy).not.toContain('reverse_proxy registry:5000');
      }
    });
  });

  describe('2. containerRegistry validation, SSRF rejection, encryption & masking', () => {
    const baseCfg = {
      authUrl: 'https://keystone.school.edu.cn:5000/v3',
      authType: 'application_credential' as const,
    };

    it('sanitizes valid Harbor config with defaults and rejects SSRF, userinfo, shell chars, and bad project names', () => {
      const valid = sanitizeOpenStackProviderConfig({
        ...baseCfg,
        containerRegistry: {
          type: 'harbor',
          url: 'https://harbor.school.edu.cn/',
          pullHost: '10.37.129.10:443',
          username: 'robot$cyber-range+platform',
          password: 'super-secret-password',
          caCertPem: VALID_TEST_CA_CERT,
        },
      });
      expect(valid.containerRegistry).toEqual({
        type: 'harbor',
        url: 'https://harbor.school.edu.cn',
        pullHost: '10.37.129.10',
        project: 'cyber-range',
        username: 'robot$cyber-range+platform',
        password: 'super-secret-password',
        caCertPem: VALID_TEST_CA_CERT,
        insecureSkipVerify: false,
      });

      const badUrls = [
        'http://127.0.0.1:5000',
        'https://localhost:8443',
        'http://169.254.169.254/latest',
        'http://[::1]:5000',
        'http://registry:5000',
        'https://admin:pass@harbor.school.edu.cn',
        'https://harbor.school.edu.cn\r\nX-Injected: 1',
        'ftp://harbor.school.edu.cn',
      ];
      for (const url of badUrls) {
        expect(() =>
          sanitizeOpenStackProviderConfig({ ...baseCfg, containerRegistry: { url } }),
        ).toThrow();
      }

      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', project: 'INVALID_UPPER' },
        }),
      ).toThrow();

      for (const badPullHost of ['127.0.0.1:5000', '..', '.evil.com', 'evil.com.', 'a..b.com', 'harbor/sub']) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            ...baseCfg,
            containerRegistry: { url: 'https://harbor.school.edu.cn', pullHost: badPullHost },
          }),
        ).toThrow();
      }

      // P1-1: Reject malformed/fake X.509 PEM certificates and trailing non-PEM text
      for (const badPem of [
        '-----BEGIN CERTIFICATE-----\nMIIB_FAKE_NOT_REAL_X509\n-----END CERTIFICATE-----',
        `${VALID_TEST_CA_CERT}\nINJECTED_TRAILER`,
      ]) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            ...baseCfg,
            containerRegistry: { url: 'https://harbor.school.edu.cn', caCertPem: badPem },
          }),
        ).toThrow();
      }

      // P1-1: Cloud-init certs.d path must reject traversal hosts
      expect(() =>
        buildContainerHostCloudInitUserData({
          poolId: 'pool-1',
          hostKey: 'chost-1',
          bootstrapToken: 'tok-1234567890123456',
          bootstrapEndpointUrl: 'https://platform.school.edu.cn/api/internal/openstack/container-hosts/bootstrap-tls',
          dockerTlsCaCertPem: VALID_TEST_CA_CERT,
          dockerTlsPort: 2376,
          dockerMtu: 1400,
          usernsRemapRequired: true,
          privateRegistryEndpoint: '..',
          privateRegistryCaCertPem: VALID_TEST_CA_CERT,
        }),
      ).toThrow();
    });

    it('encrypts passwords at rest, preserves existing password when omitted, masks responses, and isolates across accounts', () => {
      const encKey = Buffer.from(testEncKeyHex, 'hex');
      const encrypted = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
          password: 'HarborSecretA!99',
        },
        undefined,
        'aaa11111:proj-a',
        encKey,
      );

      expect(encrypted?.password).toBeUndefined();
      expect(encrypted?.encryptedPassword).toMatch(/^cloud-credential:v1:/);
      expect(JSON.stringify(encrypted)).not.toContain('HarborSecretA!99');

      // Blank/omitted password on edit preserves existing encrypted password ONLY on the same Origin
      const preserved = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
        },
        encrypted,
        'aaa11111:proj-a',
        encKey,
      );
      expect(preserved?.encryptedPassword).toBe(encrypted?.encryptedPassword);
      expect(decryptContainerRegistryPassword(preserved, 'aaa11111:proj-a')).toBe('HarborSecretA!99');

      // P0-1: Changing registry Origin (host/port/scheme) with blank password MUST NOT carry over old encryptedPassword
      const changedOrigin = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://evil-harbor.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
        },
        encrypted,
        'aaa11111:proj-a',
        encKey,
      );
      expect(changedOrigin?.encryptedPassword).toBeUndefined();

      const changedPort = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn:8443',
          project: 'cyber-range',
          username: 'robot-a',
        },
        encrypted,
        'aaa11111:proj-a',
        encKey,
      );
      expect(changedPort?.encryptedPassword).toBeUndefined();

      // Cross-account AAD isolation: Workspace B cannot decrypt Workspace A's secret
      expect(() => decryptContainerRegistryPassword(preserved, 'bbb22222:proj-b')).toThrow(/无法解密/);

      // View masking and audit redaction never leak plaintext or ciphertext
      const masked = maskOpenStackProviderConfigForView({
        ...baseCfg,
        containerRegistry: preserved,
      });
      expect(masked?.containerRegistry?.hasPassword).toBe(true);
      expect(masked?.containerRegistry?.password).toBeUndefined();
      expect(masked?.containerRegistry?.encryptedPassword).toBeUndefined();

      const audit = redactCloudAccountAuditPayload({
        accessKeySecret: 'os-secret',
        providerConfig: {
          ...baseCfg,
          containerRegistry: { url: 'https://harbor.school.edu.cn', password: 'HarborSecretA!99' },
        },
      });
      expect(JSON.stringify(audit)).not.toContain('HarborSecretA!99');
      expect(JSON.stringify(audit)).not.toContain('os-secret');
    });

    it('P0-1: blocks stored-password reuse across Origin changes and on archived/disabled accounts in testOpenStackRegistryConnection', async () => {
      const encKey = Buffer.from(testEncKeyHex, 'hex');
      const storedEncrypted = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
          password: 'HarborSecretA!99',
        },
        undefined,
        'aaa11111:proj-a',
        encKey,
      );
      const prismaMock = {
        cloudAccountContext: {
          findUnique: jest.fn(async () => ({
            id: 'ctx-1',
            provider: 'openstack',
            status: 'ready',
            accountUid: 'aaa11111:proj-a',
            cloudWorkspaceId: 'ws-a',
            providerConfig: { ...baseCfg, containerRegistry: storedEncrypted },
          })),
        },
        cloudWorkspace: {
          findUnique: jest.fn(async () => ({ archivedAt: null })),
        },
      };
      const svc = new CloudAccountContextsService(prismaMock as never);

      // Origin change with blank password is rejected cleanly before any outbound request
      await expect(
        svc.testOpenStackRegistryConnection({
          cloudAccountContextId: 'ctx-1',
          containerRegistry: {
            type: 'harbor',
            url: 'https://attacker-collector.school.edu.cn',
            project: 'cyber-range',
            username: 'robot-a',
          },
        }),
      ).rejects.toThrow(/修改容器镜像仓库地址后请重新输入密码/);

      // Archived workspace must NOT reuse stored password even for same Origin
      prismaMock.cloudWorkspace.findUnique.mockResolvedValueOnce({ archivedAt: new Date() } as never);
      const testConnSpy = jest
        .spyOn(ContainerRegistryClient.prototype, 'testConnection')
        .mockResolvedValueOnce({
          ok: true,
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          pullHost: 'harbor-a.school.edu.cn',
          project: 'cyber-range',
          message: 'ok',
        });
      await svc.testOpenStackRegistryConnection({
        cloudAccountContextId: 'ctx-1',
        containerRegistry: {
          type: 'harbor',
          url: 'https://harbor-a.school.edu.cn',
          project: 'cyber-range',
          username: 'robot-a',
        },
      });
      const constructedConfig = (testConnSpy.mock.instances[0] as unknown as { config: { password?: string } }).config;
      expect(constructedConfig.password).toBeUndefined();
      testConnSpy.mockRestore();
    });

    it('P1-4: strips containerRegistry.encryptedPassword when archiving/deleting an OpenStack workspace', async () => {
      const updatedConfigs: unknown[] = [];
      const tx = {
        $executeRaw: jest.fn(async () => 0),
        platformUser: {
          findUnique: jest.fn(async () => ({ id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true, selectedCloudWorkspaceId: 'ws-other' })),
          findFirst: jest.fn(async () => null),
          updateMany: jest.fn(async () => ({ count: 0 })),
        },
        cloudWorkspace: {
          findUnique: jest.fn(async () => ({
            id: 'ws-del',
            displayName: 'Old OS',
            provider: 'openstack',
            accountUid: 'aaa11111:proj-a',
            isReadOnly: false,
            archivedAt: new Date(),
          })),
          findUniqueOrThrow: jest.fn(async () => ({
            id: 'ws-del',
            displayName: 'Old OS',
            provider: 'openstack',
            accountUid: 'aaa11111:proj-a',
            isReadOnly: false,
            archivedAt: new Date(),
          })),
          update: jest.fn(async () => ({})),
        },
        cloudAccountContext: {
          findMany: jest.fn(async () => [
            {
              id: 'ctx-del',
              accessKeyId: 'ak-1',
              providerConfig: {
                ...baseCfg,
                containerRegistry: {
                  type: 'harbor',
                  url: 'https://harbor.school.edu.cn',
                  encryptedPassword: 'cloud-credential:v1:secret-cipher',
                },
              },
            },
          ]),
          updateMany: jest.fn(async () => ({ count: 1 })),
          update: jest.fn(async (args: { data: { providerConfig: unknown } }) => {
            updatedConfigs.push(args.data.providerConfig);
            return {};
          }),
        },
        systemCloudConfig: {
          findUnique: jest.fn(async () => null),
        },
      };
      const prismaMock = {
        ...tx,
        $transaction: jest.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
      };
      const svc = new CloudWorkspacesService(prismaMock as never);
      await svc.remove(
        { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
        'ws-del',
      );
      expect(updatedConfigs).toHaveLength(1);
      expect(JSON.stringify(updatedConfigs[0])).not.toContain('encryptedPassword');
      expect(JSON.stringify(updatedConfigs[0])).not.toContain('secret-cipher');
    });
  });

  describe('3. Harbor v2 API & OCI v2 Bearer Token Exchange client', () => {
    it('supports Harbor v2 testConnection, nested repository artifact sync, and diagnostic errors without leaking password', async () => {
      const secret = 'HarborSuperSecret#42';
      const seenAuthHeaders: string[] = [];
      const mockFetch: typeof fetch = jest.fn(async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (auth) seenAuthHeaders.push(auth);

        if (url === 'https://harbor.school.edu.cn/api/v2.0/health') {
          return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
        }
        if (url === 'https://harbor.school.edu.cn/api/v2.0/systeminfo') {
          return new Response(JSON.stringify({ harbor_version: 'v2.11.1' }), { status: 200 });
        }
        if (url === 'https://harbor.school.edu.cn/api/v2.0/projects/cyber-range') {
          return new Response(JSON.stringify({ project_id: 1, name: 'cyber-range' }), { status: 200 });
        }
        if (url.startsWith('https://harbor.school.edu.cn/api/v2.0/projects/cyber-range/repositories?')) {
          return new Response(
            JSON.stringify([{ name: 'cyber-range/web/dvwa' }]),
            { status: 200, headers: { 'x-total-count': '1' } },
          );
        }
        // Harbor v2 requires double-encoded slash for nested repo paths (`web%252Fdvwa`)
        if (
          url.startsWith(
            'https://harbor.school.edu.cn/api/v2.0/projects/cyber-range/repositories/web%252Fdvwa/artifacts',
          )
        ) {
          return new Response(
            JSON.stringify([
              {
                digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                size: 52428800,
                tags: [{ name: 'v1.0' }],
              },
            ]),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      });

      const client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'cyber-range',
          username: 'robot$cyber-range+platform',
          password: secret,
          insecureSkipVerify: false,
          harborUiUrl: 'https://harbor.school.edu.cn',
        },
        { fetchImpl: mockFetch },
      );

      const testRes = await client.testConnection();
      expect(testRes.ok).toBe(true);
      expect(testRes.version).toBe('v2.11.1');
      expect(testRes.repositoryCount).toBe(1);
      expect(testRes.message).toContain('连通成功');
      expect(testRes.message).toContain('v2.11.1');
      expect(seenAuthHeaders.length).toBeGreaterThan(0);

      const catalog = await client.listCatalogImages();
      expect(catalog.repositoriesScanned).toBe(1);
      expect(catalog.images).toEqual([
        {
          repository: 'cyber-range/web/dvwa',
          tag: 'v1.0',
          digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          sizeBytes: '52428800',
        },
      ]);

      // Verify 401 & 404 diagnostic messages never leak password
      const failClient = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'missing-proj',
          username: 'admin',
          password: secret,
          insecureSkipVerify: false,
        },
        {
          fetchImpl: jest.fn(async (input) => {
            const url = String(input);
            if (url.endsWith('/health')) return new Response('{"status":"healthy"}', { status: 200 });
            if (url.endsWith('/projects/missing-proj')) return new Response('not found', { status: 404 });
            return new Response('{}', { status: 200 });
          }) as unknown as typeof fetch,
        },
      );
      await expect(failClient.testConnection()).rejects.toThrow(/项目「missing-proj」不存在/);
    });

    it('performs full OCI Distribution v2 WWW-Authenticate Bearer token exchange', async () => {
      expect(
        parseWwwAuthenticateHeader(
          'Bearer realm="https://harbor.school.edu.cn/service/token",service="harbor-registry",scope="registry:catalog:*"',
        ),
      ).toEqual({
        scheme: 'bearer',
        params: {
          realm: 'https://harbor.school.edu.cn/service/token',
          service: 'harbor-registry',
          scope: 'registry:catalog:*',
        },
      });

      const tokenCalls: string[] = [];
      const mockFetch: typeof fetch = jest.fn(async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';

        if (url.startsWith('https://oci.school.edu.cn/service/token')) {
          tokenCalls.push(url);
          expect(auth).toMatch(/^Basic /);
          return new Response(JSON.stringify({ token: 'jwt-bearer-tok-123' }), { status: 200 });
        }
        if (url === 'https://oci.school.edu.cn/v2/') {
          if (auth !== 'Bearer jwt-bearer-tok-123') {
            return new Response('unauthorized', {
              status: 401,
              headers: {
                'www-authenticate':
                  'Bearer realm="https://oci.school.edu.cn/service/token",service="harbor-registry"',
              },
            });
          }
          return new Response('{}', { status: 200 });
        }
        if (url === 'https://oci.school.edu.cn/v2/_catalog?n=500') {
          if (auth !== 'Bearer jwt-bearer-tok-123') {
            return new Response('unauthorized', {
              status: 401,
              headers: {
                'www-authenticate':
                  'Bearer realm="https://oci.school.edu.cn/service/token",service="harbor-registry",scope="registry:catalog:*"',
              },
            });
          }
          return new Response(JSON.stringify({ repositories: ['cyber-range/nginx'] }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      });

      const client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'oci_registry',
          url: 'https://oci.school.edu.cn',
          pullHost: 'oci.school.edu.cn',
          username: 'user1',
          password: 'password1',
          insecureSkipVerify: false,
        },
        { fetchImpl: mockFetch },
      );

      const res = await client.testConnection();
      expect(res.ok).toBe(true);
      expect(res.repositoryCount).toBe(1);
      expect(tokenCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('P0-2 & P2-2 & P2-3: locks Bearer realm to same Origin, fails closed on Harbor 404, and caps response body size', async () => {
      // P0-2: Cross-origin realm and HTTPS->HTTP downgrade MUST be rejected before sending Basic Auth
      for (const badRealm of [
        'https://evil-token.school.edu.cn/service/token',
        'http://oci.school.edu.cn/service/token',
      ]) {
        const sentUrls: string[] = [];
        const client = new ContainerRegistryClient(
          {
            source: 'workspace',
            type: 'oci_registry',
            url: 'https://oci.school.edu.cn',
            pullHost: 'oci.school.edu.cn',
            username: 'user1',
            password: 'SecretPassword!',
            insecureSkipVerify: false,
          },
          {
            fetchImpl: jest.fn(async (input) => {
              const u = String(input);
              sentUrls.push(u);
              return new Response('unauthorized', {
                status: 401,
                headers: {
                  'www-authenticate': `Bearer realm="${badRealm}",service="harbor-registry"`,
                },
              });
            }) as unknown as typeof fetch,
          },
        );
        await expect(client.testConnection()).rejects.toThrow(/同源|跨源/);
        expect(sentUrls).toEqual(['https://oci.school.edu.cn/v2/']);
      }

      // P2-2: Harbor 404 on project repositories fails closed instead of falling back to global /v2/_catalog
      const seenCatalogUrls: string[] = [];
      const harbor404Client = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: 'harbor.school.edu.cn',
          project: 'missing-proj',
          insecureSkipVerify: false,
        },
        {
          fetchImpl: jest.fn(async (input) => {
            const u = String(input);
            seenCatalogUrls.push(u);
            return new Response('not found', { status: 404 });
          }) as unknown as typeof fetch,
        },
      );
      await expect(harbor404Client.listCatalogImages()).rejects.toThrow(/项目「missing-proj」不存在/);
      expect(seenCatalogUrls.some((u) => u.includes('/v2/_catalog'))).toBe(false);

      // P2-3: Oversized (>10 MiB) response body rejected cleanly
      const hugeClient = new ContainerRegistryClient(
        {
          source: 'workspace',
          type: 'harbor',
          url: 'https://harbor.school.edu.cn',
          pullHost: 'harbor.school.edu.cn',
          project: 'cyber-range',
          insecureSkipVerify: false,
        },
        {
          fetchImpl: jest.fn(async () => new Response('x'.repeat(10 * 1024 * 1024 + 1024), { status: 200 })) as unknown as typeof fetch,
        },
      );
      await expect(hugeClient.testConnection()).rejects.toThrow(/10 MiB|安全上限/);
    });
  });

  describe('4. Per-workspace runtime isolation, Harbor project snapshot prefixing, and shared-host image GC', () => {
    it('resolves workspace Harbor pullHost, project, CA cert, and isolated credentials for host & snapshot push', async () => {
      const encKey = Buffer.from(testEncKeyHex, 'hex');
      const encryptedReg = encryptContainerRegistryConfigSecrets(
        {
          type: 'harbor',
          url: 'https://harbor-ws-a.school.edu.cn',
          pullHost: '10.37.129.10',
          project: 'lab-a',
          username: 'robot-a',
          password: 'SecretA-Password',
          caCertPem: VALID_TEST_CA_CERT,
        },
        undefined,
        'a1b2c3d4:proj-a',
        encKey,
      );

      const merged = mergeWorkspaceContainerHostInfrastructure(undefined, {
        provider: 'openstack',
        accountUid: 'a1b2c3d4:proj-a',
        defaultZoneId: 'nova',
        providerConfig: {
          authUrl: 'https://keystone-a.school.edu.cn:5000/v3',
          authType: 'application_credential',
          containerRegistry: encryptedReg,
        },
      });
      expect(merged.privateRegistryPullHost).toBe('10.37.129.10');
      expect(merged.registryProject).toBe('lab-a');
      expect(merged.infrastructure.privateRegistryCaCertPem).toBe(VALID_TEST_CA_CERT);
      expect(merged.registryAuth).toEqual({
        username: 'robot-a',
        password: 'SecretA-Password',
        serveraddress: '10.37.129.10',
      });

      // Verify snapshotContainerNode prefixes `<pullHost>/<project>/<repo>` without double-prefixing
      const commitContainer = jest.fn(async ({ repo, tag }) => ({ id: 'sha256:commit1', imageRef: `${repo}:${tag}` }));
      const pushImage = jest.fn(async ({ repo, tag }) => ({
        imageRef: `${repo}:${tag}`,
        digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        statusLines: ['Pushed'],
      }));
      const pruneImages = jest.fn(async () => ({ imagesDeleted: 3, spaceReclaimedBytes: 1_073_741_824 }));
      const getHostDiskUsagePercent = jest.fn(async () => 86);

      const mockDocker: DockerMtlsClientLike = {
        ping: jest.fn(async () => true),
        pullImage: jest.fn(async (image) => ({ image, statusLines: ['Pulled'] })),
        createIsolatedBridgeNetwork: jest.fn(async () => ({ id: 'net-1' })),
        createContainer: jest.fn(async () => ({ id: 'ctr-1', warnings: [] })),
        startContainer: jest.fn(async () => undefined),
        stopContainer: jest.fn(async () => undefined),
        restartContainer: jest.fn(async () => undefined),
        removeContainer: jest.fn(async () => undefined),
        inspectContainer: jest.fn(async () => ({ Id: 'ctr-1', Name: '/ctr-1' })),
        listContainers: jest.fn(async () => []),
        commitContainer,
        pushImage,
        createIpvlanNetwork: jest.fn(),
        inspectNetwork: jest.fn(),
        removeNetwork: jest.fn(async () => undefined),
        createExec: jest.fn(),
        startExecStream: jest.fn(),
        resizeExec: jest.fn(),
        inspectExec: jest.fn(),
        pruneImages,
        getHostDiskUsagePercent,
        close: jest.fn(),
      };

      const driver = {
        resolveWorkspaceRuntimeConfig: jest.fn(async () => merged),
        provisionWarmHost: jest.fn(async (req): Promise<ContainerHostRecord> => ({
          hostKey: req.hostKey,
          instanceId: 'srv-a-1',
          poolId: req.poolId,
          cloudWorkspaceId: req.cloudWorkspaceId,
          registryPullHost: merged.privateRegistryPullHost,
          registryProject: merged.registryProject,
          managementPortId: 'port-1',
          managementIp: '10.90.0.10',
          dockerEndpoint: 'https://10.90.0.10:2376',
          availabilityZone: 'nova',
          state: 'shared_single',
          usernsRemapEnabled: true,
          leasedRangeInstanceId: null,
          leasedSingleInstanceId: null,
          activeSingleContainerIds: [],
          allocatedProxyPorts: {},
          allocatedTcpForwardPorts: {},
          attachedZonePorts: {},
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          healthy: true,
        })),
        destroyHost: jest.fn(async () => undefined),
        attachPortToHost: jest.fn(),
        detachPortFromHost: jest.fn(),
      };

      const pool = new ContainerHostPoolService(
        {
          poolId: 'pool-harbor',
          minWarmHosts: 0,
          maxPoolHosts: 4,
          idleTtlMs: 600_000,
          maxSingleContainersPerHost: 16,
        },
        driver,
        () => mockDocker,
      );

      await pool.scheduleSingleContainer({
        singleInstanceId: 'inst-1',
        cloudWorkspaceId: 'ws-a',
        ownerId: 'u1',
        node: {
          nodeKey: 'web',
          name: 'web',
          image: '10.37.129.10/lab-a/dvwa:v1',
          zoneKey: 'single',
          fixedIp: '172.30.0.2',
          subnetCidr: '172.30.0.0/24',
        },
      });
      expect(mockDocker.pullImage).toHaveBeenCalledWith(
        '10.37.129.10/lab-a/dvwa:v1',
        expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
      );

      const snap = await pool.snapshotContainerNode(
        { instanceId: 'inst-1' },
        { targetRepo: 'custom-vuln', targetTag: 'v2' },
      );
      expect(snap.imageRef).toBe('10.37.129.10/lab-a/custom-vuln:v2');
      expect(pushImage).toHaveBeenCalledWith(
        expect.objectContaining({
          repo: '10.37.129.10/lab-a/custom-vuln',
          tag: 'v2',
          registryAuth: expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
        }),
      );

      // Shared single-container host idle unused image GC triggers when disk usage >= 80%,
      // passes workspace registryAuth + until min-age filter + preserveImages for helper image
      const summary = await pool.reconcileIdlePool();
      expect(getHostDiskUsagePercent).toHaveBeenCalledWith(
        expect.objectContaining({
          registryAuth: expect.objectContaining({ username: 'robot-a', serveraddress: '10.37.129.10' }),
        }),
      );
      expect(pruneImages).toHaveBeenCalledWith(
        expect.objectContaining({
          all: true,
          until: '1h',
          preserveImages: [expect.stringContaining('alpine:3.20')],
        }),
      );
      expect(summary.prunedImages).toEqual([
        expect.objectContaining({
          diskUsagePercent: 86,
          imagesDeleted: 3,
          spaceReclaimedBytes: 1_073_741_824,
        }),
      ]);

      // When disk usage is below threshold (65% < 80%), prune is NOT called
      pruneImages.mockClear();
      getHostDiskUsagePercent.mockResolvedValueOnce(65);
      const lowSummary = await pool.pruneSharedHostUnusedImages({ diskUsageThresholdPercent: 80 });
      expect(lowSummary).toEqual([]);
      expect(pruneImages).not.toHaveBeenCalled();

      // P1-2: In-flight pullImage -> createContainer prevents concurrent GC on that host
      let releasePull!: () => void;
      (mockDocker.pullImage as jest.Mock).mockImplementationOnce(
        () => new Promise((resolve) => { releasePull = () => resolve({ image: '10.37.129.10/lab-a/dvwa:v2', statusLines: [] }); }),
      );
      const pendingLaunch = pool.scheduleSingleContainer({
        singleInstanceId: 'inst-2',
        cloudWorkspaceId: 'ws-a',
        ownerId: 'u2',
        node: {
          nodeKey: 'web2',
          name: 'web2',
          image: '10.37.129.10/lab-a/dvwa:v2',
          zoneKey: 'single',
          fixedIp: '172.30.0.3',
          subnetCidr: '172.30.0.0/24',
        },
      });
      await new Promise((r) => setImmediate(r));
      const skippedDuringPull = await pool.pruneSharedHostUnusedImages({ force: true, cloudWorkspaceId: 'ws-a' });
      expect(skippedDuringPull).toEqual([]);
      expect(pruneImages).not.toHaveBeenCalled();
      releasePull();
      await pendingLaunch;

      // P1-2: Updating workspace pullHost evicts stale DockerMtlsClient cache before checkHostHealth
      const factoryPullHosts: Array<string | undefined> = [];
      const dynamicPool = new ContainerHostPoolService(
        { poolId: 'pool-sync', minWarmHosts: 0, maxPoolHosts: 4, idleTtlMs: 600_000, maxSingleContainersPerHost: 16 },
        {
          ...driver,
          resolveWorkspaceRuntimeConfig: jest.fn(async () => ({
            ...merged,
            privateRegistryPullHost: '10.37.129.20',
            registryProject: 'lab-b',
          })),
        },
        (host) => {
          factoryPullHosts.push(host.registryPullHost);
          return mockDocker;
        },
      );
      dynamicPool.registerHost({
        hostKey: 'single-1',
        instanceId: 'srv-sync-1',
        poolId: 'pool-sync',
        cloudWorkspaceId: 'ws-a',
        registryPullHost: '10.37.129.10',
        registryProject: 'lab-a',
        managementPortId: 'p1',
        managementIp: '10.90.0.10',
        dockerEndpoint: 'https://10.90.0.10:2376',
        availabilityZone: 'nova',
        state: 'shared_single',
        usernsRemapEnabled: true,
        leasedRangeInstanceId: null,
        leasedSingleInstanceId: null,
        activeSingleContainerIds: [],
        allocatedProxyPorts: {},
        allocatedTcpForwardPorts: {},
        attachedZonePorts: {},
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        healthy: true,
      });
      await dynamicPool.scheduleSingleContainer({
        singleInstanceId: 'inst-sync',
        cloudWorkspaceId: 'ws-a',
        ownerId: 'u3',
        node: {
          nodeKey: 'web3',
          name: 'web3',
          image: '10.37.129.20/lab-b/dvwa:v1',
          zoneKey: 'single',
          fixedIp: '172.30.0.4',
          subnetCidr: '172.30.0.0/24',
        },
      });
      expect(factoryPullHosts).toEqual(['10.37.129.20']);
    });

    it('P2-4 & P1-2: auto-resolves stale container_registry alert when removed and triggers patrol image GC', async () => {
      const probeSpy = jest.spyOn(openStackHealthPatrol, 'probeOpenStackWorkspaceHealth').mockResolvedValueOnce({
        regionId: 'RegionOne',
        keystoneAvailable: true,
        swiftConfigured: false,
        registryConfigured: false,
        checks: [],
      });
      const resolvedIds: string[] = [];
      const storeMock = {
        list: jest.fn(async () => [
          {
            id: 'alert-reg-1',
            type: 'openstack_health',
            provider: 'openstack',
            accountUid: 'a1b2c3d4:proj-a',
            regionId: 'RegionOne',
            resourceId: 'openstack-health:endpoint:container_registry',
            status: 'pending',
          },
        ]),
        observe: jest.fn(),
        resolve: jest.fn(async (id: string) => {
          resolvedIds.push(id);
        }),
      };
      const pruneMock = jest.fn(async () => []);
      const alertsSvc = new ResourceAlertsService(
        {} as never,
        {} as never,
        storeMock as never,
        {} as never,
        { pruneSharedHostUnusedImages: pruneMock } as never,
      );
      const res = await alertsSvc.patrolOpenStackHealth({
        provider: 'openstack',
        accountUid: 'a1b2c3d4:proj-a',
        defaultRegion: 'RegionOne',
        defaultZoneId: 'nova',
        accessKeyId: 'ak',
        accessKeySecret: 'sk',
      } as never);
      expect(resolvedIds).toEqual(['alert-reg-1']);
      expect(res.alertsResolved).toBe(1);
      expect(pruneMock).toHaveBeenCalledTimes(1);
      probeSpy.mockRestore();
    });

    it('returns harborUrl and configured metadata in OpenStackContainerImagesService.list()', async () => {
      const prismaMock = {
        openStackContainerImage: {
          findMany: jest.fn(async () => []),
        },
      };
      const sysConfigMock = {
        getExecutionAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          accountUid: 'a1b2c3d4:proj-a',
          providerConfig: {
            authUrl: 'https://keystone.school.edu.cn:5000/v3',
            authType: 'application_credential',
            containerRegistry: {
              type: 'harbor',
              url: 'https://harbor.school.edu.cn',
              project: 'cyber-range',
            },
          },
        })),
      };
      const svc = new OpenStackContainerImagesService(prismaMock as never, sysConfigMock as never);
      const res = await runInCloudWorkspace(
        {
          cloudWorkspaceId: 'ws-a',
          provider: 'openstack',
          accountUid: 'a1b2c3d4:proj-a',
          isReadOnly: false,
          actorUserId: 'admin',
          isPlatformManager: true,
        },
        () => svc.list({ id: 'admin', username: 'admin', role: 'admin', isPlatformManager: true }),
      );
      expect(res.configured).toBe(true);
      expect(res.registryType).toBe('harbor');
      expect(res.harborUrl).toBe('https://harbor.school.edu.cn');
      expect(res.pullHost).toBe('harbor.school.edu.cn');
      expect(res.project).toBe('cyber-range');
    });

    it('P0-9: fails closed when list() has no actor, blocks cross-user overwrite, SSRF registryUrl, invalid digest, and validates pull-host rewriting', async () => {
      const prevUrl = process.env.OPENSTACK_REGISTRY_URL;
      const prevPull = process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST;
      process.env.OPENSTACK_REGISTRY_URL = 'https://registry:5000';
      process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST = '10.37.129.2:5050';
      try {
        expect(rewritePrivateRegistryImageRef('registry:5000/lab/alpine-web:v1')).toBe('10.37.129.2:5050/lab/alpine-web:v1');
        expect(rewritePrivateRegistryImageRef('docker.io/library/nginx:alpine')).toBe('docker.io/library/nginx:alpine');
        expect(extractRegistryHostPort('10.37.129.2:5050')).toBe('10.37.129.2:5050');
        expect(extractRegistryHostPort('https://registry.internal:5000/v2')).toBe('registry.internal:5000');
        expect(extractRegistryHostPort('[::1]:5050')).toBe('[::1]:5050');
        for (const bad of ['ftp://10.0.0.1:5000', 'user:pass@10.37.129.2:5050', '10.37.129.2:5050?foo=bar', '10.37.129.2:99999', '10.37.129.2:0', 'javascript:alert(1)', '10.37.129.2 5050']) {
          expect(extractRegistryHostPort(bad)).toBeNull();
        }

        const admin = { id: 'admin-1', username: 'admin', role: 'admin' as const, isPlatformManager: true };
        const alice = { id: 'user-a', username: 'alice', role: 'user' as const, isPlatformManager: false };
        const bob = { id: 'user-b', username: 'bob', role: 'user' as const, isPlatformManager: false };
        const rows = [
          { id: 'img-plat', cloudWorkspaceId: 'ws-sec', registryUrl: 'http://registry:5000', repository: 'lab/web', tag: 'v1', imageReference: 'registry:5000/lab/web:v1', digest: 'sha256:' + 'a'.repeat(64), sizeBytes: '100', displayName: 'Platform Web', description: null, sourceType: 'manual', ownerUserId: admin.id, visibility: 'platform', lastSyncedAt: null, createdAt: new Date(), updatedAt: new Date() },
          { id: 'img-priv-b', cloudWorkspaceId: 'ws-sec', registryUrl: 'http://registry:5000', repository: 'bob/secret', tag: 'latest', imageReference: 'registry:5000/bob/secret:latest', digest: null, sizeBytes: null, displayName: 'Bob Private', description: null, sourceType: 'manual', ownerUserId: bob.id, visibility: 'private', lastSyncedAt: null, createdAt: new Date(), updatedAt: new Date() },
        ];
        const prisma = {
          openStackContainerImage: {
            findMany: jest.fn(async ({ where }: any) => rows.filter((r) => where.visibility ? r.visibility === where.visibility : where.OR ? where.OR.some((c: any) => (c.visibility && r.visibility === c.visibility) || (c.ownerUserId && r.ownerUserId === c.ownerUserId)) : true)),
            findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.repository === where.cloudWorkspaceId_repository_tag.repository && r.tag === where.cloudWorkspaceId_repository_tag.tag) ?? null),
            upsert: jest.fn(async ({ create }: any) => create),
          },
        };
        const systemConfigMock = {
          getExecutionAccountContext: jest.fn(async () => ({
            provider: 'openstack',
            accountUid: 'sec:proj',
            providerConfig: {
              containerRegistry: { type: 'oci_registry', url: 'https://registry.school.edu.cn:5000', pullHost: '10.37.129.2:5050' },
            },
          })),
        };
        await runInCloudWorkspace({ cloudWorkspaceId: 'ws-sec', provider: 'openstack', accountUid: 'sec:proj' }, async () => {
          const svc = new OpenStackContainerImagesService(prisma as any, systemConfigMock as any);
          expect((await svc.list(undefined)).items.map((i) => i.id)).toEqual(['img-plat']);
          const platSvc = new PlatformContainerImagesService(prisma as any, undefined, svc);
          expect((await platSvc.list(alice)).items.map((i) => i.id)).toEqual(['img-plat']);
          expect((await platSvc.list(bob)).items.map((i) => i.id)).toEqual(['img-plat', 'img-priv-b']);
          expect((await svc.list(admin)).items[0].imageReference).toBe('10.37.129.2:5050/lab/web:v1');
          await expect(svc.register({ repository: 'bob/secret', tag: 'latest', visibility: 'private' }, alice)).rejects.toThrow(ForbiddenException);
          await expect(svc.register({ repository: 'lab/web', tag: 'v1', visibility: 'private' }, alice)).rejects.toThrow(ForbiddenException);
          await expect(svc.register({ repository: 'alice/app', tag: 'v1', registryUrl: 'https://evil.attacker.tld:5000', visibility: 'private' }, alice)).rejects.toThrow(BadRequestException);
          await expect(svc.register({ repository: 'alice/app', tag: 'v1', digest: '../etc/passwd', visibility: 'private' }, alice)).rejects.toThrow(BadRequestException);
        });
      } finally {
        if (prevUrl === undefined) delete process.env.OPENSTACK_REGISTRY_URL; else process.env.OPENSTACK_REGISTRY_URL = prevUrl;
        if (prevPull === undefined) delete process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST; else process.env.OPENSTACK_PRIVATE_REGISTRY_PULL_HOST = prevPull;
      }
    });
  });
});

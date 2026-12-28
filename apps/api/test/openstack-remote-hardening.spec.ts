import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import * as https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Response as ExpressResponse } from 'express';

import { ImageExportsService } from '../src/admin/image-exports.service';
import { ImageImportsService } from '../src/admin/image-imports.service';
import type { OpenStackClient } from '../src/admin/openstack-client';
import {
  OpenStackSwiftClient,
  clearOpenStackObjectStorageCache,
} from '../src/admin/openstack-swift-client';
import { sanitizeOpenStackProviderConfig } from '../src/admin/openstack-types';
import { ContainerHostBootstrapController } from '../src/container-runtime/container-host-bootstrap.controller';
import { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import type {
  ContainerHostRecord,
  PoolInfrastructureContract,
} from '../src/container-runtime/container-runtime.types';
import {
  DockerMtlsClient,
  type DockerMtlsClientLike,
  resolveDockerApiTimeoutMs,
  resolveDockerImageTimeoutMs,
} from '../src/container-runtime/docker-mtls-client';
import { HostBootstrapTokenService } from '../src/container-runtime/host-bootstrap-token.service';
import {
  RealOpenStackContainerHostDriver,
  mergeWorkspaceContainerHostInfrastructure,
  resolveContainerHostBootTimeoutMs,
} from '../src/container-runtime/openstack-container-host-driver';
import {
  VNC_PROXY_COOKIE_NAME,
  VncProxyAuthService,
  parseAndValidateVncUpstream,
} from '../src/container-runtime/vnc-proxy-auth.service';
import {
  buildOpenStackRootWrapperFiles,
  buildRootWrapperFiles,
  renderOpenStackProviderBlock,
} from '../src/provisioning/root-wrapper-template';
import {
  buildOpenStackSingleInstanceBatchRootWrapperFiles,
  buildOpenStackSingleInstanceNetworkRootWrapperFiles,
  buildSingleInstanceRootWrapperFiles,
} from '../src/provisioning/single-instance-root-wrapper-template';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DUMMY_CA_CERT =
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
const DUMMY_SERVER_CERT = '-----BEGIN CERTIFICATE-----\nMIIB_TEST_SRV\n-----END CERTIFICATE-----';
const DUMMY_SERVER_KEY = '-----BEGIN PRIVATE KEY-----\nMIIB_TEST_KEY\n-----END PRIVATE KEY-----';

function createMockExpressResponse() {
  const headers = new Map<string, string | string[]>();
  return {
    headers,
    res: {
      setHeader: (name: string, value: string | string[]) => {
        headers.set(name.toLowerCase(), value);
      },
      getHeader: (name: string) => headers.get(name.toLowerCase()),
    } as unknown as ExpressResponse,
  };
}

describe('Item #68: Remote & Multi-OpenStack separated deployment hardening', () => {
  describe('1. OpenTofu endpoint_overrides root template rendering', () => {
    it('renders empty provider block when endpointOverrides is omitted or empty', () => {
      expect(renderOpenStackProviderBlock()).toBe('provider "openstack" {}');
      expect(renderOpenStackProviderBlock({})).toBe('provider "openstack" {}');
      expect(renderOpenStackProviderBlock({ compute: '   ', objectStore: '' })).toBe('provider "openstack" {}');

      const rangeFiles = buildRootWrapperFiles('/tmp/mod', 'openstack');
      expect(rangeFiles['main.tf']).toContain('provider "openstack" {}\n');

      const netFiles = buildOpenStackSingleInstanceNetworkRootWrapperFiles('/tmp/net-mod');
      expect(netFiles['main.tf']).toContain('provider "openstack" {}\n');

      const batchFiles = buildSingleInstanceRootWrapperFiles('/tmp/batch-mod', 'openstack');
      expect(batchFiles['main.tf']).toContain('provider "openstack" {}\n');
    });

    it('renders endpoint_overrides across all 3 templates and maps objectStore to object-store', () => {
      const overrides = {
        identity: 'https://keystone.dc2.example.com:5000/v3/',
        compute: 'https://nova.dc2.example.com:8774/v2.1/',
        network: 'https://neutron.dc2.example.com:9696',
        image: 'https://glance.dc2.example.com:9292',
        volumev3: 'https://cinder.dc2.example.com:8776/v3',
        objectStore: 'https://swift.dc2.example.com:8080/v1/AUTH_proj/',
      };

      for (const mainTf of [
        buildOpenStackRootWrapperFiles('/tmp/mod', { endpointOverrides: overrides })['main.tf'],
        buildOpenStackSingleInstanceNetworkRootWrapperFiles('/tmp/mod', { endpointOverrides: overrides })['main.tf'],
        buildOpenStackSingleInstanceBatchRootWrapperFiles('/tmp/mod', { endpointOverrides: overrides })['main.tf'],
      ]) {
        expect(mainTf).toContain('provider "openstack" {');
        expect(mainTf).toContain('  endpoint_overrides = {');
        expect(mainTf).toContain('    "identity" = "https://keystone.dc2.example.com:5000/v3"');
        expect(mainTf).toContain('    "compute" = "https://nova.dc2.example.com:8774/v2.1"');
        expect(mainTf).toContain('    "network" = "https://neutron.dc2.example.com:9696"');
        expect(mainTf).toContain('    "image" = "https://glance.dc2.example.com:9292"');
        expect(mainTf).toContain('    "volumev3" = "https://cinder.dc2.example.com:8776/v3"');
        expect(mainTf).toContain('    "object-store" = "https://swift.dc2.example.com:8080/v1/AUTH_proj"');
        expect(mainTf).not.toContain('"objectStore"');
      }
    });

    it('rejects invalid URLs, metadata hosts, and safely escapes HCL interpolation sequences', () => {
      expect(() =>
        renderOpenStackProviderBlock({ compute: 'http://169.254.169.254/latest' }),
      ).toThrow(/metadata/i);
      expect(() =>
        renderOpenStackProviderBlock({ network: 'ftp://neutron.local:9696' }),
      ).toThrow(/http or https/i);
      expect(() =>
        renderOpenStackProviderBlock({ image: 'https://user:pass@glance.local:9292' }),
      ).toThrow(/credentials/i);

      const escaped = renderOpenStackProviderBlock({
        compute: 'https://nova.example.com:8774/${env}/%{if}',
      });
      // URL constructor percent-encodes { } or escapes raw ${/%{ safely so HCL interpolation cannot trigger
      expect(escaped).not.toMatch(/(?<!\$)\$\{/);
      expect(escaped).not.toMatch(/(?<!%)%\{/);
    });

    it('passes tofu fmt/validate syntax check on rendered HCL when tofu is installed locally', async () => {
      let hasTofu = false;
      try {
        await execFileAsync('tofu', ['version']);
        hasTofu = true;
      } catch {
        hasTofu = false;
      }
      if (!hasTofu) return;

      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cr-tofu-overrides-'));
      try {
        const files = buildOpenStackRootWrapperFiles(
          path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-enterprise-range'),
          {
            endpointOverrides: {
              compute: 'https://nova.dc2.example.com:8774/v2.1',
              network: 'https://neutron.dc2.example.com:9696',
              objectStore: 'https://swift.dc2.example.com:8080/v1',
            },
          },
        );
        await Promise.all(
          Object.entries(files).map(([name, content]) => fs.writeFile(path.join(tmpDir, name), content, 'utf8')),
        );
        // Parse rendered HCL directly with tofu fmt (-write=false -list=false exits 0 on valid HCL without reading stdin)
        await execFileAsync(
          'tofu',
          ['fmt', '-write=false', '-list=false', '-no-color', path.join(tmpDir, 'main.tf')],
          { encoding: 'utf8', timeout: 10_000 },
        );
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. Caddyfiles, docker-compose.openstack.yml, and docs invariants', () => {
    it('allows exact bootstrap-tls path before /api/internal/* 403 and parameterizes remote_ip in both Caddyfiles', async () => {
      for (const relPath of [
        'deploy/current-system/Caddyfile.openstack',
        'deploy/current-system/Caddyfile.openstack.http',
      ]) {
        const content = await fs.readFile(path.join(REPO_ROOT, relPath), 'utf8');
        const bootstrapIdx = content.indexOf('path /api/internal/openstack/container-hosts/bootstrap-tls');
        const blockInternalIdx = content.indexOf('handle /api/internal/*');
        expect(bootstrapIdx).toBeGreaterThan(-1);
        expect(blockInternalIdx).toBeGreaterThan(bootstrapIdx);
        expect(content).toContain('remote_ip {$CADDY_BOOTSTRAP_ALLOWED_IPS:private_ranges}');
        expect(content).toContain('rewrite * /internal/openstack/container-hosts/bootstrap-tls');
        expect(content).not.toContain('reverse_proxy registry:5000');
        expect(content).toContain('request_header -X-Vnc-Upstream');
        expect(content).toContain('uri /internal/openstack/vnc-proxy-auth');
        expect(content).toContain('copy_headers X-Vnc-Upstream X-Vnc-Upstream-Scheme');
        expect(content).toContain('reverse_proxy {http.request.header.X-Vnc-Upstream}');
        expect(content).toContain('reverse_proxy {$OPENSTACK_NOVNC_UPSTREAM:host.docker.internal:6080}');
      }
    });

    it('exposes registry credentials, CA cert, container host, and Docker timeout env vars on provisioner-worker', async () => {
      const compose = await fs.readFile(
        path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'),
        'utf8',
      );
      const workerBlock = compose.split('provisioner-worker:')[1]?.split('billing-worker:')[0] ?? '';
      for (const envKey of [
        'OPENSTACK_REGISTRY_USERNAME',
        'OPENSTACK_REGISTRY_PASSWORD',
        'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PEM',
        'OPENSTACK_PRIVATE_REGISTRY_CA_CERT_PATH',
        'OPENSTACK_CONTAINER_MGMT_NETWORK_ID',
        'OPENSTACK_CONTAINER_MGMT_SUBNET_ID',
        'OPENSTACK_CONTAINER_MGMT_SG_ID',
        'OPENSTACK_CONTAINER_BOOTSTRAP_URL',
        'OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS',
        'OPENSTACK_DOCKER_CA_CERT_PEM',
        'OPENSTACK_DOCKER_CLIENT_CERT_PEM',
        'OPENSTACK_DOCKER_API_TIMEOUT_MS',
        'OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS',
      ]) {
        expect(workerBlock).toContain(`${envKey}:`);
      }

      const docs = await fs.readFile(path.join(REPO_ROOT, 'docs/openstack-production-deployment.md'), 'utf8');
      expect(docs).not.toContain('/api/internal/container-hosts/bootstrap-tls');
      expect(docs).toContain('/api/internal/openstack/container-hosts/bootstrap-tls');
      expect(docs).toContain('CADDY_BOOTSTRAP_ALLOWED_IPS');
      expect(docs).toContain('providerConfig.containerRegistry');
      expect(docs).toContain('swiftBrowserDirect');
      expect(docs).toContain('novncUpstreamUrl');
    });
  });

  describe('3. providerConfig validation, workspace pool isolation, and zero-UUID auto-discovery', () => {
    const baseCfg = {
      authUrl: 'https://keystone.remote.example.com:5000/v3',
      authType: 'application_credential' as const,
    };

    it('sanitizes valid containerHostPool, swiftPublicBaseUrl, swiftBrowserDirect, and novncUpstreamUrl', () => {
      const sanitized = sanitizeOpenStackProviderConfig({
        ...baseCfg,
        swiftPublicBaseUrl: 'https://swift.remote.example.com:8080/',
        swiftBrowserDirect: false,
        novncUpstreamUrl: 'https://novnc.remote.example.com:6080/',
        containerHostPool: {
          managementNetworkId: '110e8400-e29b-41d4-a716-446655440011',
          managementSubnetId: '220e8400-e29b-41d4-a716-446655440022',
          managementSubnetCidr: '10.91.0.0/24',
          managementSecurityGroupId: '330e8400-e29b-41d4-a716-446655440033',
          goldenImageId: '440e8400-e29b-41d4-a716-446655440044',
          flavorName: 'cr.4c8g',
          availabilityZone: 'az-dc2',
          externalPlatformMode: true,
          platformSourceCidrs: ['203.0.113.10/32'],
          controlPlaneCidrs: ['10.200.0.0/24'],
          bootstrapEndpointUrl: 'https://platform.example.com:8443/api/internal/openstack/container-hosts/bootstrap-tls/',
          registryPullHost: 'https://platform.example.com:8443',
          registryCaCertPem: DUMMY_CA_CERT,
        },
      });

      expect(sanitized.swiftPublicBaseUrl).toBe('https://swift.remote.example.com:8080');
      expect(sanitized.swiftBrowserDirect).toBe(false);
      expect(sanitized.novncUpstreamUrl).toBe('https://novnc.remote.example.com:6080');
      expect(sanitized.containerHostPool?.registryPullHost).toBe('platform.example.com:8443');
      expect(sanitized.containerHostPool?.bootstrapEndpointUrl).toBe(
        'https://platform.example.com:8443/api/internal/openstack/container-hosts/bootstrap-tls',
      );
      expect(sanitized.containerHostPool?.platformSourceCidrs).toEqual(['203.0.113.10/32']);
    });

    it('rejects localhost, loopback, internal container short names, and wildcard 0.0.0.0/0 / ::/0 with clear Chinese errors', () => {
      for (const badHost of ['localhost:5000', '127.0.0.1:5000', '[::1]:5000', 'registry:5000', 'api:3001']) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            ...baseCfg,
            containerHostPool: { registryPullHost: badHost },
          }),
        ).toThrow(/不能填写 localhost/);
      }

      for (const badUrl of [
        'https://localhost:8443/api/internal/openstack/container-hosts/bootstrap-tls',
        'http://127.0.0.1:3001/internal/openstack/container-hosts/bootstrap-tls',
        'http://[::1]:3001/internal/openstack/container-hosts/bootstrap-tls',
        'http://api:3001/internal/openstack/container-hosts/bootstrap-tls',
        'http://registry:5000/callback',
      ]) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            ...baseCfg,
            containerHostPool: { bootstrapEndpointUrl: badUrl },
          }),
        ).toThrow(/不能填写 localhost/);
      }

      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerHostPool: { platformSourceCidrs: ['0.0.0.0/0'] },
        }),
      ).toThrow(/严禁填写 0\.0\.0\.0\/0/);

      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          containerHostPool: { platformSourceCidrs: ['::/0'] },
        }),
      ).toThrow(/严禁填写 0\.0\.0\.0\/0/);

      expect(() =>
        sanitizeOpenStackProviderConfig({
          ...baseCfg,
          novncUpstreamUrl: 'http://169.254.169.254:80',
        }),
      ).toThrow(/metadata/i);
    });

    it('isolates container host pool scheduling and registry pull hosts strictly by cloudWorkspaceId', async () => {
      const provisioned: Array<{ cloudWorkspaceId?: string; infra?: PoolInfrastructureContract }> = [];
      const pulledByHost = new Map<string, string[]>();
      let seq = 0;

      const driver = {
        resolveWorkspaceRuntimeConfig: jest.fn(async (wsId?: string) => {
          if (wsId === 'ws-dc1') {
            return {
              privateRegistryPullHost: 'reg-dc1.example.com:8443',
              infrastructure: {
                poolId: 'pool-1',
                resourceNamePrefix: 'cr-dc1',
                managementNetworkId: 'net-dc1',
                managementSubnetId: 'sub-dc1',
                managementSubnetCidr: '10.91.0.0/24',
                managementSecurityGroupId: 'sg-dc1',
                dockerTlsPort: 2376,
                controlPlaneCidrs: ['10.91.0.0/24'],
                bootstrapEndpointUrl: 'https://dc1.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
                dockerTlsCaCertPem: DUMMY_CA_CERT,
                privateRegistryEndpoint: 'reg-dc1.example.com:8443',
              },
            };
          }
          if (wsId === 'ws-dc2') {
            return {
              privateRegistryPullHost: 'reg-dc2.example.com:8443',
              infrastructure: {
                poolId: 'pool-1',
                resourceNamePrefix: 'cr-dc2',
                managementNetworkId: 'net-dc2',
                managementSubnetId: 'sub-dc2',
                managementSubnetCidr: '10.92.0.0/24',
                managementSecurityGroupId: 'sg-dc2',
                dockerTlsPort: 2376,
                controlPlaneCidrs: ['10.92.0.0/24'],
                bootstrapEndpointUrl: 'https://dc2.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
                dockerTlsCaCertPem: DUMMY_CA_CERT,
                privateRegistryEndpoint: 'reg-dc2.example.com:8443',
              },
            };
          }
          return undefined;
        }),
        provisionWarmHost: jest.fn(async (req) => {
          seq += 1;
          provisioned.push({ cloudWorkspaceId: req.cloudWorkspaceId, infra: req.infrastructure });
          return {
            hostKey: req.hostKey,
            instanceId: `srv-${seq}`,
            poolId: req.poolId,
            cloudWorkspaceId: req.cloudWorkspaceId,
            registryPullHost: req.infrastructure?.privateRegistryEndpoint,
            managementPortId: `port-${seq}`,
            managementIp: `10.9${seq}.0.10`,
            dockerEndpoint: `https://10.9${seq}.0.10:2376`,
            availabilityZone: 'nova',
            state: 'shared_single' as const,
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
          };
        }),
        destroyHost: jest.fn(async () => undefined),
        attachPortToHost: jest.fn(),
        detachPortFromHost: jest.fn(),
      };

      const dockerFactory = (host: ContainerHostRecord): DockerMtlsClientLike => {
        const pulled: string[] = [];
        pulledByHost.set(host.hostKey, pulled);
        return {
          ping: jest.fn(async () => true),
          pullImage: jest.fn(async (image: string) => {
            pulled.push(image);
            return { image, statusLines: ['Pulled'] };
          }),
          createIsolatedBridgeNetwork: jest.fn(async () => ({ id: `net-${host.hostKey}` })),
          createContainer: jest.fn(async () => ({ id: `ctr-${host.hostKey}`, warnings: [] })),
          startContainer: jest.fn(async () => undefined),
          stopContainer: jest.fn(async () => undefined),
          restartContainer: jest.fn(async () => undefined),
          removeContainer: jest.fn(async () => undefined),
          inspectContainer: jest.fn(async () => ({ Id: 'x', Name: '/x' })),
          listContainers: jest.fn(async () => []),
          commitContainer: jest.fn(),
          pushImage: jest.fn(),
          createIpvlanNetwork: jest.fn(),
          inspectNetwork: jest.fn(),
          removeNetwork: jest.fn(async () => undefined),
          createExec: jest.fn(),
          startExecStream: jest.fn(),
          resizeExec: jest.fn(),
          inspectExec: jest.fn(),
          close: jest.fn(),
        };
      };

      const pool = new ContainerHostPoolService(
        {
          poolId: 'pool-1',
          minWarmHosts: 0,
          maxPoolHosts: 4,
          idleTtlMs: 600_000,
          maxSingleContainersPerHost: 16,
          privateRegistryUrl: 'http://registry:5000',
        },
        driver,
        dockerFactory,
      );

      const res1 = await pool.scheduleSingleContainer({
        singleInstanceId: 'inst-dc1-1',
        cloudWorkspaceId: 'ws-dc1',
        ownerId: 'u1',
        node: {
          nodeKey: 'web',
          name: 'web',
          image: 'registry:5000/lab/dvwa:1.0',
          zoneKey: 'single',
          fixedIp: '172.30.0.2',
          subnetCidr: '172.30.0.0/24',
        },
      });

      const res2 = await pool.scheduleSingleContainer({
        singleInstanceId: 'inst-dc2-1',
        cloudWorkspaceId: 'ws-dc2',
        ownerId: 'u2',
        node: {
          nodeKey: 'web',
          name: 'web',
          image: 'registry:5000/lab/dvwa:1.0',
          zoneKey: 'single',
          fixedIp: '172.30.0.2',
          subnetCidr: '172.30.0.0/24',
        },
      });

      // Second workspace MUST NOT reuse ws-dc1's shared_single host!
      expect(res1.hostKey).not.toBe(res2.hostKey);
      expect(provisioned).toHaveLength(2);
      expect(provisioned[0].infra?.managementNetworkId).toBe('net-dc1');
      expect(provisioned[1].infra?.managementNetworkId).toBe('net-dc2');
      expect(pulledByHost.get(res1.hostKey)).toEqual(['reg-dc1.example.com:8443/lab/dvwa:1.0']);
      expect(pulledByHost.get(res2.hostKey)).toEqual(['reg-dc2.example.com:8443/lab/dvwa:1.0']);
      expect(pool.listHosts('ws-dc1')).toHaveLength(1);
      expect(pool.listHosts('ws-dc2')).toHaveLength(1);
      expect(pool.getPoolStats('ws-dc1').sharedSingle).toBe(1);
      expect(pool.getPoolStats('ws-dc2').sharedSingle).toBe(1);
    });

    it('auto-discovers golden image and idempotently auto-creates mgmt network/subnet/SG with strict platformSourceCidrs when UUIDs are omitted', async () => {
      const createNetwork = jest.fn(async () => ({ id: 'auto-net-1', name: 'cr-chost-mgmt-net', subnets: [], tags: [] }));
      const createSubnet = jest.fn(async () => ({
        id: 'auto-sub-1',
        name: 'cr-chost-mgmt-subnet',
        networkId: 'auto-net-1',
        cidr: '10.90.0.0/24',
        ipVersion: 4,
        dnsNameservers: ['223.5.5.5'],
      }));
      const createRouter = jest.fn(async () => ({ id: 'auto-rtr-1', name: 'cr-chost-mgmt-router', tags: [] }));
      const addRouterInterface = jest.fn(async () => undefined);
      const createSecurityGroup = jest.fn(async () => ({
        id: 'auto-sg-1',
        name: 'cr-chost-mgmt-sg',
        securityGroupRules: [],
        tags: [],
      }));
      const createSecurityGroupRule = jest.fn(async () => ({ id: 'rule-1' }));
      const createPort = jest.fn(async () => ({
        id: 'port-auto-1',
        fixedIps: [{ ipAddress: '10.90.0.15', subnetId: 'auto-sub-1' }],
      }));
      const createFloatingIp = jest.fn(async () => ({
        id: 'fip-auto-1',
        floatingIpAddress: '198.51.100.42',
        fixedIpAddress: '10.90.0.15',
        portId: 'port-auto-1',
      }));
      const createServer = jest.fn(async (_payload: { userDataBase64?: string }) => ({ id: 'srv-auto-1' }));
      const getServer = jest.fn(async () => ({ id: 'srv-auto-1', status: 'ACTIVE', availabilityZone: 'nova' }));

      const mockClient = {
        listFlavors: jest.fn(async () => [
          { id: 'flavor-uuid-cr2c4g', name: 'cr.2c4g', vcpus: 2, ram: 4096, disk: 40 },
        ]),
        listImages: jest.fn(async () => [
          { id: 'img-ubuntu', name: 'ubuntu-22.04', status: 'active', tags: [], properties: {} },
          {
            id: 'img-chost-golden',
            name: 'cr-container-host-ubuntu22',
            status: 'active',
            tags: [],
            properties: { cyber_range_role: 'container_host' },
          },
        ]),
        listExternalNetworks: jest.fn(async () => [{ id: 'ext-net-auto', name: 'public-ext', external: true, subnets: [], tags: [] }]),
        listNetworks: jest.fn(async () => []),
        createNetwork,
        listSubnets: jest.fn(async () => []),
        createSubnet,
        listRouters: jest.fn(async () => []),
        createRouter,
        addRouterInterface,
        listSecurityGroups: jest.fn(async () => []),
        createSecurityGroup,
        createSecurityGroupRule,
        createPort,
        createFloatingIp,
        createServer,
        getServer,
      } as unknown as OpenStackClient;

      const bootstrapTokens = new HostBootstrapTokenService({
        tokenSecret: 'auto-discovery-bootstrap-secret-0123456789012',
      });

      const driver = new RealOpenStackContainerHostDriver(
        undefined,
        async () => mockClient,
        bootstrapTokens,
        { pollIntervalMs: 1, maxWaitMs: 1000 },
      );

      const merged = mergeWorkspaceContainerHostInfrastructure(undefined, {
        defaultZoneId: 'nova',
        providerConfig: {
          authUrl: 'https://keystone.dc2.example.com:5000/v3',
          authType: 'application_credential',
          containerHostPool: {
            externalPlatformMode: true,
            platformSourceCidrs: ['203.0.113.10/32'],
            bootstrapEndpointUrl: 'https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
            registryPullHost: 'platform.example.com:8443',
          },
        },
      });

      const host = await driver.provisionWarmHost({
        poolId: 'pool-auto',
        cloudWorkspaceId: 'ws-auto',
        hostKey: 'chost-auto-1',
        role: 'shared_single',
        usernsRemapRequired: true,
        dockerMtu: 1450,
        bootstrapServerCertPem: DUMMY_SERVER_CERT,
        bootstrapServerKeyPem: DUMMY_SERVER_KEY,
        infrastructure: {
          ...merged.infrastructure,
          dockerTlsCaCertPem: DUMMY_CA_CERT,
        },
        metadata: {},
      });

      expect(createNetwork).toHaveBeenCalledTimes(1);
      expect(createSubnet).toHaveBeenCalledTimes(1);
      expect(createRouter).toHaveBeenCalledTimes(1);
      expect(addRouterInterface).toHaveBeenCalledWith('auto-rtr-1', { subnetId: 'auto-sub-1' }, undefined);
      expect(createSecurityGroup).toHaveBeenCalledTimes(1);
      expect(createSecurityGroupRule).toHaveBeenCalledWith(
        expect.objectContaining({
          securityGroupId: 'auto-sg-1',
          direction: 'ingress',
          protocol: 'tcp',
          portRangeMin: 2376,
          portRangeMax: 2376,
          remoteIpPrefix: '203.0.113.10/32',
        }),
        undefined,
      );
      expect(createServer).toHaveBeenCalledWith(
        expect.objectContaining({ imageRef: 'img-chost-golden', flavorRef: 'flavor-uuid-cr2c4g' }),
        undefined,
      );
      // Verify 12-attempt cloud-init bootstrap retry loop
      const userDataB64 = createServer.mock.calls[0]?.[0]?.userDataBase64 ?? '';
      const decodedUserData = Buffer.from(userDataB64, 'base64').toString('utf8');
      expect(decodedUserData).toContain('for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do');
      expect(host.cloudWorkspaceId).toBe('ws-auto');
      expect(host.dockerEndpoint).toBe('https://198.51.100.42:2376');
    });
  });

  describe('4. Dynamic /vnc-proxy/* forward_auth (multi-cloud, HTTPS/HTTP, anti-SSRF & static fallback)', () => {
    const prevUpstream = process.env.OPENSTACK_NOVNC_UPSTREAM;
    const prevRequireAuth = process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;

    afterEach(() => {
      if (prevUpstream === undefined) delete process.env.OPENSTACK_NOVNC_UPSTREAM;
      else process.env.OPENSTACK_NOVNC_UPSTREAM = prevUpstream;
      if (prevRequireAuth === undefined) delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
      else process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH = prevRequireAuth;
    });

    it('rejects SSRF, metadata, loopback, and container internal hostnames', () => {
      for (const bad of [
        'http://169.254.169.254:80',
        'http://127.0.0.1:6080',
        'http://localhost:6080',
        'http://[::1]:6080',
        'http://api:3001',
        'http://registry:5000',
        'http://user:pass@10.211.55.50:6080',
        'http://10.211.55.50:6080/evil',
        'ftp://10.211.55.50:6080',
      ]) {
        expect(() => parseAndValidateVncUpstream(bad)).toThrow();
      }
      expect(parseAndValidateVncUpstream('https://novnc.dc2.example.com:6080')).toEqual({
        scheme: 'https',
        hostPort: 'novnc.dc2.example.com:6080',
        normalizedUrl: 'https://novnc.dc2.example.com:6080',
      });
      expect(parseAndValidateVncUpstream('http://10.211.55.50:6080')).toEqual({
        scheme: 'http',
        hostPort: '10.211.55.50:6080',
        normalizedUrl: 'http://10.211.55.50:6080',
      });
    });

    it('authenticates signed cr_vproxy cookies for both HTTP and HTTPS upstreams and rejects forged/mismatched tokens', async () => {
      const workspaceConfigs: Record<string, string> = {
        'ws-1': 'http://10.211.55.50:6080',
        'ws-2': 'https://novnc.dc2.example.com:6080',
      };
      const mockPrisma = {
        cloudWorkspace: {
          findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
            workspaceConfigs[where.id]
              ? { provider: 'openstack', activeCloudAccountContextId: `ctx-${where.id}` }
              : null,
          ),
        },
        cloudAccountContext: {
          findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
            const wsId = where.id.replace(/^ctx-/, '');
            return workspaceConfigs[wsId]
              ? { provider: 'openstack', cloudWorkspaceId: wsId, providerConfig: { novncUpstreamUrl: workspaceConfigs[wsId] } }
              : null;
          }),
        },
      };

      const vncAuth = new VncProxyAuthService(mockPrisma as never, 'test-vnc-proxy-secret-0123456789');
      const bootstrapTokens = new HostBootstrapTokenService({ tokenSecret: 'test-bootstrap-secret-0123456789' });
      const controller = new ContainerHostBootstrapController(
        bootstrapTokens,
        undefined,
        undefined,
        mockPrisma as never,
        undefined,
        undefined,
        vncAuth,
      );

      // Workspace 1 (HTTP)
      const tok1 = vncAuth.issueVncProxyToken({
        userId: 'u1',
        workspaceId: 'ws-1',
        upstreamUrl: 'http://10.211.55.50:6080',
      });
      const r1 = createMockExpressResponse();
      const out1 = await controller.verifyVncProxyAuth(
        '/vnc-proxy/vnc_auto.html?token=nova1',
        `${VNC_PROXY_COOKIE_NAME}=${tok1.token}`,
        undefined,
        r1.res,
      );
      expect(out1).toEqual({
        authorized: true,
        workspaceId: 'ws-1',
        upstream: '10.211.55.50:6080',
        scheme: 'http',
      });
      expect(r1.headers.get('x-vnc-upstream')).toBe('10.211.55.50:6080');
      expect(r1.headers.get('x-vnc-upstream-scheme')).toBe('http');

      // Workspace 2 (HTTPS)
      const tok2 = vncAuth.issueVncProxyToken({
        userId: 'u2',
        workspaceId: 'ws-2',
        upstreamUrl: 'https://novnc.dc2.example.com:6080',
      });
      const r2 = createMockExpressResponse();
      const out2 = await controller.verifyVncProxyAuth(
        '/vnc-proxy/websockify?token=nova2',
        `${VNC_PROXY_COOKIE_NAME}=${tok2.token}`,
        undefined,
        r2.res,
      );
      expect(out2.scheme).toBe('https');
      expect(r2.headers.get('x-vnc-upstream')).toBe('novnc.dc2.example.com:6080');
      expect(r2.headers.get('x-vnc-upstream-scheme')).toBe('https');

      // Forged cookie -> 401
      const rForged = createMockExpressResponse();
      await expect(
        controller.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', `${VNC_PROXY_COOKIE_NAME}=vproxy-v1.forged.sig`, undefined, rForged.res),
      ).rejects.toThrow(/无效|已过期/);
      expect(rForged.headers.get('x-vnc-upstream')).toBeUndefined();

      // Upstream changed/revoked on workspace -> 403 mismatch
      workspaceConfigs['ws-1'] = 'https://other-cluster.example.com:6080';
      const rMismatch = createMockExpressResponse();
      await expect(
        controller.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', `${VNC_PROXY_COOKIE_NAME}=${tok1.token}`, undefined, rMismatch.res),
      ).rejects.toThrow(/白名单不一致/);

      // Fail-closed by default even when OPENSTACK_NOVNC_UPSTREAM is set without explicit opt-out
      process.env.OPENSTACK_NOVNC_UPSTREAM = 'host.docker.internal:6080';
      delete process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH;
      delete process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK;
      await expect(
        controller.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', undefined, undefined, createMockExpressResponse().res),
      ).rejects.toThrow(/缺失/);

      // Static fallback ONLY when explicitly opted out (OPENSTACK_VNC_PROXY_REQUIRE_AUTH=false)
      process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH = 'false';
      const rFallback = createMockExpressResponse();
      const fallbackOut = await controller.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', undefined, undefined, rFallback.res);
      expect(fallbackOut).toEqual({ authorized: true, mode: 'static_fallback' });
      expect(rFallback.headers.get('x-vnc-upstream')).toBeUndefined();

      // When requireAuth=true and no cookie -> 401
      process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH = 'true';
      await expect(
        controller.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', undefined, undefined, createMockExpressResponse().res),
      ).rejects.toThrow(/缺失/);
    });
  });

  describe('5. Swift cache key fix, swiftPublicBaseUrl override, and swiftBrowserDirect=false stream proxy', () => {
    beforeEach(() => {
      clearOpenStackObjectStorageCache();
    });

    it('separates Swift object-storage probe cache by endpointOverrides.objectStore', async () => {
      const fetchMock = jest.fn(async () =>
        new Response(
          JSON.stringify({
            token: {
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              project: { id: 'a1b2c3d4e5f64789a0123456789abcde' },
              catalog: [],
            },
          }),
          {
            status: 201,
            headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-1' },
          },
        ),
      );

      const baseClientConfig = {
        authUrl: 'https://keystone.remote.example.com:5000/v3',
        authType: 'application_credential' as const,
        accessKeyId: 'app-id',
        accessKeySecret: 'app-secret',
        regionId: 'RegionOne',
        fetchImpl: fetchMock as unknown as typeof fetch,
      };

      const withoutOverride = new OpenStackSwiftClient(baseClientConfig);
      expect(await withoutOverride.hasObjectStorage('RegionOne')).toBe(false);

      // Adding endpointOverrides.objectStore MUST NOT hit the negative cache from withoutOverride!
      const withOverride = new OpenStackSwiftClient({
        ...baseClientConfig,
        endpointOverrides: { objectStore: 'https://swift.remote.example.com:8080/v1/AUTH_proj' },
      });
      expect(await withOverride.hasObjectStorage('RegionOne')).toBe(true);
    });

    it('forces stream_proxy on export when swiftBrowserDirect=false and uses providerConfig.swiftPublicBaseUrl otherwise', async () => {
      const snapshot = {
        id: 'snap-1',
        provider: 'openstack',
        cloudWorkspaceId: 'ws-swift',
        accountUid: '11223344:a1b2c3d4e5f64789a0123456789abcde',
        regionId: 'RegionOne',
        imageId: '660e8400-e29b-41d4-a716-446655440001',
        sourceImageName: 'kali-lab',
        status: 'available',
        isAvailable: true,
        scope: 'custom',
      };
      const adminRepo = {
        getImageSnapshotById: jest.fn(async () => snapshot),
        listPlatformImageAssets: jest.fn(async () => []),
      };
      const accountContexts = {
        list: jest.fn(async () => [{ id: 'ctx-1', provider: 'openstack', regionId: 'RegionOne', accountUid: snapshot.accountUid }]),
        getCredentials: jest.fn(async () => ({
          id: 'ctx-1',
          provider: 'openstack',
          accountUid: snapshot.accountUid,
          regionId: 'RegionOne',
          cloudWorkspaceId: 'ws-swift',
          accessKeyId: 'cred-id',
          accessKeySecret: 'cred-secret',
          providerConfig: {
            authUrl: 'https://keystone.remote.example.com:5000/v3',
            authType: 'application_credential',
            swiftBrowserDirect: false,
            swiftPublicBaseUrl: 'https://swift-public.remote.example.com:8080',
            endpointOverrides: {
              image: 'https://glance.remote.example.com:9292',
              objectStore: 'https://swift.remote.example.com:8080/v1/AUTH_proj',
            },
          },
        })),
      };

      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/auth/tokens')) {
          return new Response(
            JSON.stringify({
              token: {
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
                project: { id: 'a1b2c3d4e5f64789a0123456789abcde' },
                catalog: [],
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-swift' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: snapshot.imageId,
            name: 'kali-lab',
            status: 'active',
            disk_format: 'qcow2',
            size: 1024,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      try {
        const service = new ImageExportsService(adminRepo as never, accountContexts as never);
        const created = await service.createExport(
          { snapshotId: 'snap-1' },
          { id: 'u1', username: 'admin', role: 'admin' } as never,
        );
        expect(created.mode).toBe('stream_proxy');
        expect(created.status).toBe('ready');
        expect(created.downloadUrl).toContain('/download-stream');
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('forces stream mode on auto image import and rejects explicit swift_slo when swiftBrowserDirect=false', async () => {
      const prevSecret = process.env.PLATFORM_IMAGE_SECRET_KEY;
      process.env.PLATFORM_IMAGE_SECRET_KEY = 'test-platform-image-secret-key-0123456789';
      try {
        const accountContexts = {
          getCredentials: jest.fn(async () => ({
            id: 'ctx-1',
            provider: 'openstack',
            accountUid: '11223344:a1b2c3d4e5f64789a0123456789abcde',
            regionId: 'RegionOne',
            cloudWorkspaceId: 'ws-swift',
            accessKeyId: 'cred-id',
            accessKeySecret: 'cred-secret',
            providerConfig: {
              authUrl: 'https://keystone.remote.example.com:5000/v3',
              authType: 'application_credential',
              swiftBrowserDirect: false,
              endpointOverrides: {
                objectStore: 'https://swift.remote.example.com:8080/v1/AUTH_proj',
              },
            },
          })),
          list: jest.fn(async () => []),
        };
        const prisma = {
          imageImportJob: {
            create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
              id: 'imp-1',
              ...data,
              status: 'awaiting_upload',
              createdAt: new Date(),
              updatedAt: new Date(),
            })),
          },
        };
        const systemConfig = {
          getSelectedAccountContext: jest.fn(async () => ({
            provider: 'openstack',
            cloudAccountContextId: 'ctx-1',
            defaultRegion: 'RegionOne',
          })),
        };

        const service = new ImageImportsService(
          {} as never,
          prisma as never,
          accountContexts as never,
          systemConfig as never,
        );

        const baseImportInput = {
          cloudContextId: 'ctx-1',
          displayName: 'Remote Linux',
          osType: 'linux' as const,
          architecture: 'x86_64' as const,
          bootMode: 'BIOS' as const,
          imageFormat: 'qcow2' as const,
          systemDiskSize: 40,
          sourceFileName: 'remote.qcow2',
          sourceSizeBytes: 512 * 1024 * 1024,
          defaultPassword: 'Password123!',
        };

        // auto -> falls back to stream_proxy when swiftBrowserDirect=false
        const autoRes = await service.createUpload(
          { ...baseImportInput, uploadStrategy: 'auto' },
          { id: 'u1', username: 'admin', role: 'admin' } as never,
        );
        expect((autoRes.upload as { strategy?: string }).strategy).toBe('stream');

        // explicit swift_slo -> rejected clearly
        await expect(
          service.createUpload(
            { ...baseImportInput, uploadStrategy: 'swift_slo' },
            { id: 'u1', username: 'admin', role: 'admin' } as never,
          ),
        ).rejects.toThrow(/swiftBrowserDirect=false/);
      } finally {
        if (prevSecret === undefined) delete process.env.PLATFORM_IMAGE_SECRET_KEY;
        else process.env.PLATFORM_IMAGE_SECRET_KEY = prevSecret;
      }
    });
  });

  describe('6. WAN resilience: configurable timeouts and idempotent Docker mTLS retry', () => {
    const prevApiTimeout = process.env.OPENSTACK_DOCKER_API_TIMEOUT_MS;
    const prevImgTimeout = process.env.OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS;
    const prevBootTimeout = process.env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS;

    afterEach(() => {
      if (prevApiTimeout === undefined) delete process.env.OPENSTACK_DOCKER_API_TIMEOUT_MS;
      else process.env.OPENSTACK_DOCKER_API_TIMEOUT_MS = prevApiTimeout;
      if (prevImgTimeout === undefined) delete process.env.OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS;
      else process.env.OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS = prevImgTimeout;
      if (prevBootTimeout === undefined) delete process.env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS;
      else process.env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS = prevBootTimeout;
      jest.restoreAllMocks();
    });

    it('reads configurable env defaults for Docker API, image pull, and host boot timeouts', () => {
      delete process.env.OPENSTACK_DOCKER_API_TIMEOUT_MS;
      delete process.env.OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS;
      delete process.env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS;

      expect(resolveDockerApiTimeoutMs()).toBe(30_000);
      expect(resolveDockerImageTimeoutMs()).toBe(900_000);
      expect(resolveContainerHostBootTimeoutMs()).toBe(300_000);

      process.env.OPENSTACK_DOCKER_API_TIMEOUT_MS = '45000';
      process.env.OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS = '1200000';
      process.env.OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS = '420000';

      expect(resolveDockerApiTimeoutMs()).toBe(45_000);
      expect(resolveDockerImageTimeoutMs()).toBe(1_200_000);
      expect(resolveContainerHostBootTimeoutMs()).toBe(420_000);
    });

    it('retries idempotent GET /_ping and pre-response /images/create on ECONNRESET/ETIMEDOUT, but NEVER retries POST /containers/create', async () => {
      let currentHandler: ((opts: unknown, cb?: (res: unknown) => void) => unknown) = () => {
        throw new Error('unexpected call');
      };

      const client = new DockerMtlsClient({
        endpoint: 'https://198.51.100.10:2376',
        caCertPem: DUMMY_CA_CERT,
        clientCertPem: DUMMY_SERVER_CERT,
        clientKeyPem: DUMMY_SERVER_KEY,
        maxIdempotentRetries: 2,
        retryBaseDelayMs: 1,
        requestImpl: ((opts: unknown, cb?: unknown) => currentHandler(opts, cb as ((res: unknown) => void) | undefined)) as unknown as typeof https.request,
      });

      const makeTransientReq = (code: string) => {
        const handlers = new Map<string, (...args: unknown[]) => void>();
        return {
          setTimeout: jest.fn(),
          destroy: jest.fn(),
          write: jest.fn(),
          on: (evt: string, fn: (...args: unknown[]) => void) => {
            handlers.set(evt, fn);
          },
          end: () => {
            setImmediate(() => {
              const err = Object.assign(new Error(`Simulated ${code}`), { code });
              handlers.get('error')?.(err);
            });
          },
        };
      };

      const makeSuccessReq = (body: string, statusCode = 200, cb?: (res: unknown) => void) => {
        return {
          setTimeout: jest.fn(),
          destroy: jest.fn(),
          write: jest.fn(),
          on: jest.fn(),
          end: () => {
            setImmediate(() => {
              const resHandlers = new Map<string, (...args: unknown[]) => void>();
              const fakeRes = {
                statusCode,
                headers: {},
                complete: true,
                on: (evt: string, fn: (...args: unknown[]) => void) => {
                  resHandlers.set(evt, fn);
                },
              };
              cb?.(fakeRes);
              resHandlers.get('data')?.(Buffer.from(body, 'utf8'));
              resHandlers.get('end')?.();
            });
          },
        };
      };

      // 1. GET /_ping fails twice with ECONNRESET & ETIMEDOUT, succeeds on 3rd attempt
      let pingCalls = 0;
      currentHandler = (_opts, cb) => {
        pingCalls += 1;
        if (pingCalls === 1) return makeTransientReq('ECONNRESET');
        if (pingCalls === 2) return makeTransientReq('ETIMEDOUT');
        return makeSuccessReq('OK', 200, cb);
      };

      expect(await client.ping()).toBe(true);
      expect(pingCalls).toBe(3);

      // 2. POST /images/create fails once before response headers with EPIPE, succeeds on retry
      let pullCalls = 0;
      currentHandler = (_opts, cb) => {
        pullCalls += 1;
        if (pullCalls === 1) return makeTransientReq('EPIPE');
        return makeSuccessReq('{"status":"Pull complete"}\n', 200, cb);
      };

      const pulled = await client.pullImage('nginx:alpine');
      expect(pulled.statusLines).toEqual(['Pull complete']);
      expect(pullCalls).toBe(2);

      // 3. Non-idempotent POST /containers/create MUST NOT retry on ECONNRESET
      let createCalls = 0;
      currentHandler = () => {
        createCalls += 1;
        return makeTransientReq('ECONNRESET');
      };

      await expect(
        client.createContainer({
          name: 'no-retry-ctr',
          image: 'nginx:alpine',
          instanceId: 'inst-1',
          nodeKey: 'web',
          ownerId: 'u1',
          networkName: 'br-1',
        }),
      ).rejects.toThrow(/ECONNRESET/);
      expect(createCalls).toBe(1);

      client.close();
    });
  });

  describe('7. Security review regression fixes (P0/P1/P2)', () => {
    it('[P0-1] blocks IPv4-mapped IPv6 hex-normalized SSRF hosts across providerConfig and VNC upstream', () => {
      const blockedHosts = [
        'http://[::ffff:127.0.0.1]:3001',
        'http://[::ffff:0.0.0.0]:3001',
        'http://[::ffff:169.254.1.1]:80',
        'https://[::ffff:169.254.169.254]:443',
      ];

      for (const badUrl of blockedHosts) {
        expect(() => parseAndValidateVncUpstream(badUrl)).toThrow(/SSRF|拦截|禁止/);
        expect(() =>
          sanitizeOpenStackProviderConfig({
            authUrl: 'https://keystone.remote.example.com:5000/v3',
            authType: 'application_credential',
            novncUpstreamUrl: badUrl,
          }),
        ).toThrow(/不能填写|回环|元数据|内网|内部短名|禁止|metadata/i);
        expect(() =>
          sanitizeOpenStackProviderConfig({
            authUrl: 'https://keystone.remote.example.com:5000/v3',
            authType: 'application_credential',
            containerHostPool: {
              bootstrapEndpointUrl: `${badUrl}/api/internal/openstack/container-hosts/bootstrap-tls`,
            },
          }),
        ).toThrow(/不能填写|回环|元数据|内网|内部短名|禁止|合法的 HTTP 或 HTTPS|metadata/i);
      }

      for (const badRegistry of ['[::ffff:127.0.0.1]:5000', '[::ffff:0.0.0.0]:5000', '[::ffff:169.254.1.1]:5000']) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            authUrl: 'https://keystone.remote.example.com:5000/v3',
            authType: 'application_credential',
            containerHostPool: { registryPullHost: badRegistry },
          }),
        ).toThrow(/不能填写|回环|元数据|内网|内部短名|禁止/);
      }
    });

    it('[P0-2 & P2-a] partitions memory pool by (cloudWorkspaceId, hostKey), blocks cross-workspace destroy/unbound reuse, propagates workspaceId on destroy, and aligns registryAuth.serveraddress', async () => {
      const destroyedEvents: Array<{ hostKey: string; cloudWorkspaceId?: string }> = [];
      const pullCalls: Array<{ image: string; serveraddress?: string }> = [];

      const makeDockerClient = (): DockerMtlsClientLike =>
        ({
          ping: jest.fn(async () => true),
          pullImage: jest.fn(async (image: string, auth?: { serveraddress?: string }) => {
            pullCalls.push({ image, serveraddress: auth?.serveraddress });
            return { image, statusLines: ['Status: Downloaded'] };
          }),
          createIsolatedBridgeNetwork: jest.fn(async () => ({ id: 'net-bridge-1' })),
          createContainer: jest.fn(async () => ({ id: 'ctr-1', warnings: [] })),
          startContainer: jest.fn(async () => undefined),
          stopContainer: jest.fn(async () => undefined),
          restartContainer: jest.fn(async () => undefined),
          removeContainer: jest.fn(async () => undefined),
          inspectContainer: jest.fn(async () => ({ Id: 'ctr-1', Name: '/ctr-1' })),
          listContainers: jest.fn(async () => []),
          commitContainer: jest.fn(),
          pushImage: jest.fn(),
          createIpvlanNetwork: jest.fn(),
          inspectNetwork: jest.fn(),
          removeNetwork: jest.fn(async () => undefined),
          createExec: jest.fn(),
          startExecStream: jest.fn(),
          resizeExec: jest.fn(),
          inspectExec: jest.fn(),
          close: jest.fn(),
        }) as unknown as DockerMtlsClientLike;

      const driver = {
        provisionWarmHost: jest.fn(),
        attachPortToHost: jest.fn(),
        detachPortFromHost: jest.fn(),
        destroyHost: jest.fn(async () => undefined),
        resolveWorkspaceRuntimeConfig: jest.fn(async (wsId?: string) =>
          wsId === 'ws-a'
            ? { privateRegistryPullHost: 'registry-a.example.com:8443' }
            : { privateRegistryPullHost: 'registry-b.example.com:8443' },
        ),
      };

      const pool = new ContainerHostPoolService(
        {
          poolId: 'pool-1',
          minWarmHosts: 0,
          maxPoolHosts: 8,
          idleTtlMs: 1000,
          maxSingleContainersPerHost: 16,
          privateRegistryUrl: 'http://registry:5000',
        },
        driver as never,
        () => makeDockerClient(),
      );
      pool.setHostLifecycleObserver({
        onHostDestroyed: async (hostKey, cloudWorkspaceId) => {
          destroyedEvents.push({ hostKey, cloudWorkspaceId });
        },
      });

      const oldIso = new Date(Date.now() - 3600_000).toISOString();
      const makeHost = (
        hostKey: string,
        cloudWorkspaceId: string | undefined,
        mgmtIp: string,
        state: ContainerHostRecord['state'] = 'shared_single',
      ): ContainerHostRecord => ({
        hostKey,
        instanceId: `srv-${cloudWorkspaceId ?? 'unbound'}-${hostKey}`,
        poolId: 'pool-1',
        cloudWorkspaceId,
        managementPortId: `port-${cloudWorkspaceId ?? 'unbound'}-${hostKey}`,
        managementIp: mgmtIp,
        dockerEndpoint: `https://${mgmtIp}:2376`,
        availabilityZone: 'nova',
        state,
        usernsRemapEnabled: true,
        leasedRangeInstanceId: null,
        activeSingleContainerIds: [],
        attachedZonePorts: {},
        createdAt: oldIso,
        lastUsedAt: oldIso,
        healthy: true,
      });

      // Same hostKey registered across ws-a and ws-b MUST NOT overwrite each other
      pool.registerHost(makeHost('shared-01', 'ws-a', '10.10.1.10'));
      pool.registerHost(makeHost('shared-01', 'ws-b', '10.20.2.20'));
      // Unbound warm host (no cloudWorkspaceId) MUST NOT be leased by workspace-scoped calls
      pool.registerHost(makeHost('unbound-01', undefined, '10.99.9.99', 'warm'));

      expect(pool.getHost('shared-01', 'ws-a')?.managementIp).toBe('10.10.1.10');
      expect(pool.getHost('shared-01', 'ws-b')?.managementIp).toBe('10.20.2.20');
      expect(pool.getHost('shared-01', 'ws-c')).toBeUndefined();
      expect(pool.getHost('unbound-01', 'ws-a')).toBeUndefined();

      // Workspace B cannot destroy Workspace A's unique host
      pool.registerHost(makeHost('only-a', 'ws-a', '10.10.1.11', 'warm'));
      await pool.destroyHostByKey('only-a', 'ws-b');
      expect(driver.destroyHost).not.toHaveBeenCalled();
      expect(pool.getHost('only-a', 'ws-a')).toBeDefined();

      // Scheduling in ws-a aligns registryAuth.serveraddress to ws-a's effectivePullHost
      const leased = await pool.scheduleSingleContainer({
        singleInstanceId: 'inst-a1',
        ownerId: 'u1',
        cloudWorkspaceId: 'ws-a',
        registryAuth: {
          username: 'puller',
          password: 'secret',
          serveraddress: 'default-registry.local:5000',
        },
        node: {
          nodeKey: 'web',
          name: 'app-a1',
          image: 'registry:5000/lab/dvwa:latest',
          zoneKey: 'single',
          fixedIp: '172.30.0.2',
          subnetCidr: '172.30.0.0/24',
        },
      });
      expect(leased.hostKey).toBe('shared-01');
      expect(pullCalls[0]?.image).toBe('registry-a.example.com:8443/lab/dvwa:latest');
      expect(pullCalls[0]?.serveraddress).toBe('registry-a.example.com:8443');

      // Destroy in ws-b leaves ws-a's identically-named host intact and propagates cloudWorkspaceId
      await pool.destroyHostByKey('shared-01', 'ws-b');
      expect(pool.getHost('shared-01', 'ws-b')).toBeUndefined();
      expect(pool.getHost('shared-01', 'ws-a')?.managementIp).toBe('10.10.1.10');
      expect(destroyedEvents).toContainEqual({ hostKey: 'shared-01', cloudWorkspaceId: 'ws-b' });

      // reconcileIdlePool propagates cloudWorkspaceId on idle host reclamation
      await pool.reconcileIdlePool(new Date());
      expect(destroyedEvents).toContainEqual({ hostKey: 'only-a', cloudWorkspaceId: 'ws-a' });
    });

    it('[P1-1 & P2-b] fails closed in verifyVncProxyAuth when whitelist resolves null and honors cloudAccountContextId for multi-region workspaces', async () => {
      const prevEnv = process.env.OPENSTACK_NOVNC_UPSTREAM;
      delete process.env.OPENSTACK_NOVNC_UPSTREAM;

      try {
        const workspaces: Record<string, { activeCloudAccountContextId: string; provider: string; archivedAt: Date | null }> = {
          'ws-multi': { activeCloudAccountContextId: 'ctx-reg-a', provider: 'openstack', archivedAt: null },
        };
        const contexts: Record<string, { provider: string; cloudWorkspaceId: string; providerConfig: Record<string, unknown> }> = {
          'ctx-reg-a': {
            provider: 'openstack',
            cloudWorkspaceId: 'ws-multi',
            providerConfig: { novncUpstreamUrl: 'https://novnc-a.example.com:6080' },
          },
          'ctx-reg-b': {
            provider: 'openstack',
            cloudWorkspaceId: 'ws-multi',
            providerConfig: { novncUpstreamUrl: 'https://novnc-b.example.com:6080' },
          },
        };
        const mockPrisma = {
          cloudWorkspace: {
            findUnique: jest.fn(async ({ where }: { where: { id: string } }) => workspaces[where.id] ?? null),
          },
          cloudAccountContext: {
            findUnique: jest.fn(async ({ where }: { where: { id: string } }) => contexts[where.id] ?? null),
            findFirst: jest.fn(async () => null),
          },
        };

        const vncAuth = new VncProxyAuthService(mockPrisma as never, 'test-vnc-fail-closed-secret-0123456789');
        const bootstrapTokens = new HostBootstrapTokenService({ tokenSecret: 'test-bootstrap-secret-0123456789' });
        const controller = new ContainerHostBootstrapController(
          bootstrapTokens,
          undefined,
          undefined,
          mockPrisma as never,
          undefined,
          undefined,
          vncAuth,
        );

        // Multi-region token bound to ctx-reg-b resolves ctx-reg-b even while ctx-reg-a is active
        const tokB = vncAuth.issueVncProxyToken({
          userId: 'u1',
          workspaceId: 'ws-multi',
          cloudAccountContextId: 'ctx-reg-b',
          upstreamUrl: 'https://novnc-b.example.com:6080',
        });
        const resB = createMockExpressResponse();
        const outB = await controller.verifyVncProxyAuth(
          '/vnc-proxy/vnc_auto.html',
          `${VNC_PROXY_COOKIE_NAME}=${tokB.token}`,
          undefined,
          resB.res,
        );
        expect(outB.upstream).toBe('novnc-b.example.com:6080');
        expect(resB.headers.get('x-vnc-upstream')).toBe('novnc-b.example.com:6080');

        // Removing novncUpstreamUrl on ctx-reg-b MUST fail-closed with 403 (NOT fall open to token URL!)
        contexts['ctx-reg-b'].providerConfig = {};
        await expect(
          controller.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            `${VNC_PROXY_COOKIE_NAME}=${tokB.token}`,
            undefined,
            createMockExpressResponse().res,
          ),
        ).rejects.toThrow(/未配置有效的 noVNC 上游白名单|不可用/);

        // Archiving the workspace MUST fail-closed even when OPENSTACK_NOVNC_UPSTREAM is set
        process.env.OPENSTACK_NOVNC_UPSTREAM = 'host.docker.internal:6080';
        const tokA = vncAuth.issueVncProxyToken({
          userId: 'u1',
          workspaceId: 'ws-multi',
          cloudAccountContextId: 'ctx-reg-a',
          upstreamUrl: 'https://novnc-a.example.com:6080',
        });
        workspaces['ws-multi'].archivedAt = new Date();
        await expect(
          controller.verifyVncProxyAuth(
            '/vnc-proxy/vnc_auto.html',
            `${VNC_PROXY_COOKIE_NAME}=${tokA.token}`,
            undefined,
            createMockExpressResponse().res,
          ),
        ).rejects.toThrow(/未配置有效的 noVNC 上游白名单|不可用/);
      } finally {
        if (prevEnv === undefined) delete process.env.OPENSTACK_NOVNC_UPSTREAM;
        else process.env.OPENSTACK_NOVNC_UPSTREAM = prevEnv;
      }
    });

    it('[P1-2] serializes concurrent auto-init, rolls back failed SG creation, reconciles existing SG rules, and attaches external router to pre-existing unattached subnets', async () => {
      const baseInfra: PoolInfrastructureContract = {
        poolId: 'pool-auto',
        resourceNamePrefix: 'cr-chost',
        goldenImageId: 'img-chost-1',
        flavorName: 'cr.c4m8',
        managementNetworkId: '',
        managementSubnetId: '',
        managementSubnetCidr: '10.240.0.0/24',
        managementSecurityGroupId: '',
        dockerTlsPort: 2376,
        dockerTlsCaCertPem: DUMMY_CA_CERT,
        singleContainerProxyPortMin: 30000,
        singleContainerProxyPortMax: 44999,
        controlPlaneCidrs: ['203.0.113.10/32'],
        platformSourceCidrs: ['203.0.113.10/32'],
        externalPlatformMode: true,
        externalNetworkId: 'ext-net-1',
        bootstrapEndpointUrl: 'https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
      };

      // (a) Single-flight concurrency lock prevents duplicate network/subnet/SG creation
      const createNetwork = jest.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { id: 'net-auto-1', name: 'cr-chost-mgmt-net' };
      });
      const createSubnet = jest.fn(async () => ({ id: 'sub-auto-1', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24' }));
      const createSecurityGroup = jest.fn(async () => ({ id: 'sg-auto-1', name: 'cr-chost-mgmt-sg', securityGroupRules: [] }));
      const createSecurityGroupRule = jest.fn(async () => ({}));
      const addRouterInterface = jest.fn(async () => undefined);

      const concurrentClient = {
        listNetworks: jest.fn(async () => []),
        createNetwork,
        listSubnets: jest.fn(async () => []),
        createSubnet,
        listRouters: jest.fn(async () => [{ id: 'rtr-1', name: 'cr-chost-mgmt-router', externalGatewayInfo: { networkId: 'ext-net-1' } }]),
        createRouter: jest.fn(),
        listPorts: jest.fn(async () => []),
        addRouterInterface,
        listSecurityGroups: jest.fn(async () => []),
        createSecurityGroup,
        createSecurityGroupRule,
        deleteSecurityGroup: jest.fn(async () => undefined),
      } as unknown as OpenStackClient;

      const driver = new RealOpenStackContainerHostDriver(undefined, async () => concurrentClient);
      const ensureFn = (driver as unknown as {
        ensureContainerHostInfrastructure: (
          c: OpenStackClient,
          infra: PoolInfrastructureContract,
          account: undefined,
          regionId: string,
          wsId: string,
        ) => Promise<PoolInfrastructureContract>;
      }).ensureContainerHostInfrastructure.bind(driver);

      const [res1, res2] = await Promise.all([
        ensureFn(concurrentClient, baseInfra, undefined, 'RegionOne', 'ws-lock'),
        ensureFn(concurrentClient, baseInfra, undefined, 'RegionOne', 'ws-lock'),
      ]);
      expect(res1.managementNetworkId).toBe('net-auto-1');
      expect(res2.managementNetworkId).toBe('net-auto-1');
      expect(createNetwork).toHaveBeenCalledTimes(1);
      expect(createSubnet).toHaveBeenCalledTimes(1);
      expect(createSecurityGroup).toHaveBeenCalledTimes(1);

      // (b) SG rule failure rolls back newly created empty SG
      const deleteSecurityGroup = jest.fn(async () => undefined);
      const rollbackClient = {
        ...concurrentClient,
        listNetworks: jest.fn(async () => [{ id: 'net-existing', name: 'cr-chost-mgmt-net' }]),
        listSubnets: jest.fn(async () => [{ id: 'sub-existing', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24', ipVersion: 4 }]),
        listSecurityGroups: jest.fn(async () => []),
        createSecurityGroup: jest.fn(async () => ({ id: 'sg-orphan', name: 'cr-chost-mgmt-sg', securityGroupRules: [] })),
        createSecurityGroupRule: jest.fn(async () => {
          throw new Error('Neutron quota exceeded');
        }),
        deleteSecurityGroup,
      } as unknown as OpenStackClient;

      await expect(ensureFn(rollbackClient, baseInfra, undefined, 'RegionOne', 'ws-rb')).rejects.toThrow(/quota/i);
      expect(deleteSecurityGroup).toHaveBeenCalledWith('sg-orphan', { ignoreNotFound: true, regionId: 'RegionOne' });

      // (c) Pre-existing SG missing proxy port rule gets reconciled AND pre-existing unattached subnet gets router attached
      const reconcileRuleCalls: Array<Record<string, unknown>> = [];
      const attachPreExistingRouter = jest.fn(async () => undefined);
      const reuseClient = {
        listNetworks: jest.fn(async () => [{ id: 'net-pre', name: 'cr-chost-mgmt-net' }]),
        listSubnets: jest.fn(async () => [{ id: 'sub-pre', name: 'cr-chost-mgmt-subnet', cidr: '10.240.0.0/24', ipVersion: 4 }]),
        listRouters: jest.fn(async () => [{ id: 'rtr-pre', name: 'cr-chost-mgmt-router', externalGatewayInfo: { networkId: 'ext-net-1' } }]),
        createRouter: jest.fn(),
        listPorts: jest.fn(async () => []),
        addRouterInterface: attachPreExistingRouter,
        listSecurityGroups: jest.fn(async () => [
          {
            id: 'sg-pre',
            name: 'cr-chost-mgmt-sg',
            securityGroupRules: [
              {
                direction: 'ingress',
                protocol: 'tcp',
                port_range_min: 2376,
                port_range_max: 2376,
                remote_ip_prefix: '203.0.113.10/32',
              },
            ],
          },
        ]),
        createSecurityGroupRule: jest.fn(async (input: Record<string, unknown>) => {
          reconcileRuleCalls.push(input);
          return {};
        }),
      } as unknown as OpenStackClient;

      const resReuse = await ensureFn(reuseClient, baseInfra, undefined, 'RegionOne', 'ws-reuse');
      expect(resReuse.managementSecurityGroupId).toBe('sg-pre');
      expect(attachPreExistingRouter).toHaveBeenCalledWith('rtr-pre', { subnetId: 'sub-pre' }, 'RegionOne');
      // Only missing 30000-44999 rule should be created (2376 already existed)
      expect(reconcileRuleCalls).toHaveLength(1);
      expect(reconcileRuleCalls[0]).toMatchObject({
        securityGroupId: 'sg-pre',
        portRangeMin: 30000,
        portRangeMax: 44999,
        remoteIpPrefix: '203.0.113.10/32',
      });
    });

    it('[P1-3] rejects non-canonical /0 wildcard CIDRs in platformSourceCidrs, controlPlaneCidrs, and driver', async () => {
      for (const wildcard of ['10.0.0.0/0', '192.168.1.0/0', '0:0:0:0:0:0:0:0/0', 'fe80::/0']) {
        expect(() =>
          sanitizeOpenStackProviderConfig({
            authUrl: 'https://keystone.remote.example.com:5000/v3',
            authType: 'application_credential',
            containerHostPool: { platformSourceCidrs: [wildcard] },
          }),
        ).toThrow(/通配网段|0\.0\.0\.0\/0/);
        expect(() =>
          sanitizeOpenStackProviderConfig({
            authUrl: 'https://keystone.remote.example.com:5000/v3',
            authType: 'application_credential',
            containerHostPool: { controlPlaneCidrs: [wildcard] },
          }),
        ).toThrow(/通配网段|0\.0\.0\.0\/0/);
      }

      const driver = new RealOpenStackContainerHostDriver(undefined, async () => ({} as OpenStackClient));
      await expect(
        driver.provisionWarmHost({
          poolId: 'pool-1',
          hostKey: 'host-bad-cidr',
          role: 'shared_single',
          usernsRemapRequired: true,
          dockerMtu: 1450,
          metadata: {},
          infrastructure: {
            poolId: 'pool-1',
            resourceNamePrefix: 'cr-chost',
            goldenImageId: 'img-1',
            flavorName: 'cr.c4m8',
            managementNetworkId: 'net-1',
            managementSubnetId: 'sub-1',
            managementSubnetCidr: '10.240.0.0/24',
            managementSecurityGroupId: 'sg-1',
            dockerTlsPort: 2376,
            dockerTlsCaCertPem: DUMMY_CA_CERT,
            controlPlaneCidrs: ['10.0.0.0/0'],
            platformSourceCidrs: ['10.0.0.0/0'],
            externalPlatformMode: true,
            externalNetworkId: 'ext-1',
            bootstrapEndpointUrl: 'https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls',
          },
        }),
      ).rejects.toThrow(/\/0|wildcard/i);
    });
  });
});

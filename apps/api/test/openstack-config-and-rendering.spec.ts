import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  isValidOpenStackLedgerResourceId,
  mapOpenStackResourceTypeToLedgerType,
  releaseRangeInstanceBillingLedger,
  syncRangeInstanceBillingLedger,
} from '../src/admin/billing-ledger-sync';
import { BillingSyncService } from '../src/admin/billing-sync.service';
import { BillingController } from '../src/admin/billing.controller';
import { BillingService } from '../src/admin/billing.service';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import {
  clearOpenStackTokenCache,
  OpenStackClient,
  OpenStackRequestError,
  type OpenStackComputeLimits,
  type OpenStackNetworkQuotaDetails,
  type OpenStackVolumeLimits,
} from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { EnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { preserveDeployedRangeUserData } from '../src/provisioning/open-tofu-range-provisioner';
import {
  assertOpenStackImagesAvailable,
  assertOpenStackNetworkAndVolumeQuotas,
  estimateOpenStackRangeQuotaDemand,
  selectOpenStackHostFlavors,
  shouldBootOpenStackHostFromVolume,
} from '../src/provisioning/openstack-flavor-scheduler';
import {
  buildOpenStackUserData,
  preserveOpenStackHostUserData,
} from '../src/provisioning/openstack-user-data';
import type { WorkspaceState } from '../src/provisioning/opentofu-state-evidence';
import { buildWindowsDnsUserData } from '../src/provisioning/renderers/guest-dns-scripts';
import { OpenStackOpenTofuRenderer } from '../src/provisioning/renderers/openstack-opentofu-renderer';
import {
  normalizeAndSplitOpenStackSecurityGroupRules,
  renderOpenStackRangeVariables,
} from '../src/provisioning/renderers/openstack-range-renderer';
import { buildRootWrapperFiles } from '../src/provisioning/root-wrapper-template';
import {
  buildOpenStackSingleInstanceBatchRootWrapperFiles,
  buildOpenStackSingleInstanceNetworkRootWrapperFiles,
} from '../src/provisioning/single-instance-root-wrapper-template';
import { ClassHostAccessService } from '../src/teaching/class-host-access.service';
import { canManageClass, type ClassSnapshot } from '../src/teaching/class-policy';
import {
  OPENSTACK_TEACHING_BILLING_UNCONFIGURED_NOTICE,
  readTeachingBilling,
} from '../src/teaching/teaching-billing-query';
import { frozenTeachingImage } from '../src/teaching/teaching-image-source';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import {
  jsonResponse,
  makeFlavor,
  makeGlanceImage,
  makeKeystoneTokenResponse,
  makeOpenStackRuntimeConfig,
  OS_IDS,
} from './support/openstack-harness';
import { createPrismaStub } from './support/prisma-stub';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROJECT_ID = OS_IDS.projectId;
const EXT_NET_ID = OS_IDS.extNetId;
const AUTH_URL = 'https://keystone.lab.local:5000/v3';
const EXPECTED_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);

const osAccount = makeOpenStackRuntimeConfig({
  providerConfig: {
    authUrl: 'https://keystone.local:5000/v3',
    authType: 'application_credential',
    projectId: PROJECT_ID,
    externalNetworkId: EXT_NET_ID,
    externalNetworkName: 'public',
    dnsNameservers: ['114.114.114.114', '223.5.5.5'],
    bootFromVolume: false,
  },
});

const buildSamplePlan = (): EnterpriseProvisionPlan => ({
  resourceNamePrefix: 'cr-os-lab01',
  modulePath: 'infra/opentofu/modules/openstack-enterprise-range',
  entryHostKey: 'dmz-web',
  topologySummary: {
    vpcCidr: '10.20.0.0/16',
    publicEntryHostKey: 'dmz-web',
    networkZoneKeys: ['dmz', 'internal'],
    hostKeys: ['dmz-web', 'app-srv'],
  },
  network: {
    vpcCidr: '10.20.0.0/16',
    secondaryVpcCidrs: [],
    dmzCidr: '10.20.1.0/24',
    officeCidr: '10.20.2.0/24',
    serverCidr: '10.20.3.0/24',
  },
  networkZones: [
    { key: 'dmz', name: 'DMZ', cidr: '10.20.1.0/24', purpose: 'dmz', isPublicEntry: true },
    { key: 'internal', name: 'Internal', cidr: '10.20.2.0/24', purpose: 'server', isPublicEntry: false },
  ],
  hostDefinitions: [
    {
      key: 'dmz-web',
      name: 'DMZ Web',
      hostName: 'dmz-web',
      zoneKey: 'dmz',
      privateIp: '10.20.1.10',
      role: 'entry',
      exposePublic: true,
    },
    {
      key: 'app-srv',
      name: 'Internal App',
      hostName: 'app-srv',
      zoneKey: 'internal',
      privateIp: '10.20.2.20',
      role: 'server',
      exposePublic: false,
    },
  ],
  hostNetworkInterfaces: [
    {
      hostKey: 'dmz-web',
      interfaces: [
        {
          deviceIndex: 0,
          zoneKey: 'dmz',
          privateIp: '10.20.1.10',
          secondaryIps: ['10.20.1.11'],
          description: 'DMZ primary',
        },
        { deviceIndex: 1, zoneKey: 'internal', privateIp: '10.20.2.10', description: 'Pivot' },
      ],
    },
    {
      hostKey: 'app-srv',
      interfaces: [{ nicId: 'app-srv-0', deviceIndex: 0, zoneKey: 'internal', privateIp: '10.20.2.20' }],
    },
  ],
  natGateways: [{ key: 'nat-shared', name: 'Shared NAT', zoneKey: 'dmz', snatEnabled: true }],
  eipDefinitions: [
    {
      key: 'eip-direct',
      name: 'Direct FIP',
      bindTargetType: 'host',
      bindTargetKey: 'dmz-web',
      bandwidthMbps: 10,
    },
    {
      key: 'eip-dnat',
      name: 'Shared DNAT FIP',
      bindTargetType: 'nat_gateway',
      bindTargetKey: 'nat-shared',
      bandwidthMbps: 10,
    },
    {
      key: 'eip-snat-only',
      name: 'SNAT Only',
      bindTargetType: 'nat_gateway',
      bindTargetKey: 'nat-shared',
      bandwidthMbps: 10,
    },
  ],
  snatEntries: [
    {
      key: 'snat-dmz',
      name: 'DMZ SNAT',
      natGatewayKey: 'nat-shared',
      sourceZoneKey: 'dmz',
      eipKey: 'eip-snat-only',
    },
  ],
  dnatEntries: [
    {
      key: 'dnat-http',
      name: 'HTTP Forward',
      natGatewayKey: 'nat-shared',
      eipKey: 'eip-dnat',
      backendHostKey: 'dmz-web',
      backendPrivateIp: '10.20.1.11',
      backendZoneKey: 'dmz',
      externalPort: 8080,
      internalPort: 80,
      protocol: 'TCP',
    },
  ],
  securityGroupRules: [
    {
      key: 'allow-web',
      name: 'Allow Web',
      targetHostKey: 'dmz-web',
      targetDeviceIndex: 0,
      direction: 'inbound',
      policy: 'accept',
      protocol: 'TCP',
      portRange: '80,443,8000-8080',
      sourceCidr: '0.0.0.0/0',
      priority: 10,
    },
    {
      key: 'allow-icmp',
      name: 'Allow Ping',
      targetHostKey: 'app-srv',
      direction: 'ingress',
      policy: 'allow',
      protocol: 'ICMP',
      portRange: '-1/-1',
      sourceCidr: '10.20.0.0/16',
      priority: 20,
    },
  ],
  aclDefinitions: [],
  bootstrapScripts: [
    {
      key: 'init-web',
      name: 'Init Web',
      type: 'shell',
      content: '#!/bin/sh\necho ready > /tmp/web-ready',
      targetHostKeys: ['dmz-web'],
    },
  ],
  runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
  hosts: {} as EnterpriseProvisionPlan['hosts'],
});

const baseRenderOpts = (plan = buildSamplePlan()) => ({
  plan,
  rangeInstanceId: 'range-os-01',
  account: osAccount,
  hostFlavors: {
    'dmz-web': { flavorId: 'flv-1', flavorName: 'm1.medium', vcpus: 2 },
    'app-srv': { flavorName: 'm1.small', vcpus: 1 },
  },
  hostImageIds: { 'dmz-web': OS_IDS.imageId, 'app-srv': OS_IDS.imageId },
  hostPasswords: { 'dmz-web': 'WebSecret#2026!', 'app-srv': 'AppSecret#2026!' },
  tags: { PlatformCreateJobId: 'job-os-1', PlatformScope: 'user', PlatformUserId: 'user-1' },
});

const extractHclNames = (hcl: string, kind: 'variable' | 'output') =>
  new Set([...hcl.matchAll(new RegExp(`^${kind}\\s+"([^"]+)"\\s*\\{`, 'gm'))].map((m) => m[1]));

describe('OpenStack OpenTofu rendering, account binding, flavor/quota preflight, teaching billing & user_data', () => {
  const prevEncKey = process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
  beforeEach(() => {
    clearOpenStackTokenCache();
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
  });
  afterEach(() => {
    clearOpenStackTokenCache();
    jest.restoreAllMocks();
  });
  afterAll(() => {
    if (prevEncKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = prevEncKey;
  });

  // ── 1. OpenTofu renderers & root wrapper contracts ──
  it('renders OpenStack ranges/batches with SNAT, multi-NIC, split SG, L2 port_security=false, hybrid CIDRs, and aligns all 3 root wrappers', async () => {
    const rendered = renderOpenStackRangeVariables({
      ...baseRenderOpts(),
      hostAllowedAddressPairs: { 'dmz-web': { 0: ['10.20.1.200/32'] } },
      portForwardingSupported: true,
    });
    expect(rendered.network_zones).toEqual([
      {
        key: 'dmz',
        name: 'DMZ',
        cidr: '10.20.1.0/24',
        enable_snat: true,
        dns_nameservers: ['114.114.114.114', '223.5.5.5'],
      },
      {
        key: 'internal',
        name: 'Internal',
        cidr: '10.20.2.0/24',
        enable_snat: false,
        dns_nameservers: ['114.114.114.114', '223.5.5.5'],
      },
    ]);
    expect(rendered.network_interfaces[0]).toMatchObject({
      key: 'dmz-web-0',
      private_ip: '10.20.1.10',
      secondary_ips: ['10.20.1.11'],
      allowed_address_pairs: ['10.20.1.200/32'],
    });
    expect(rendered.security_group_rules.map((r) => [r.key, r.protocol, r.port])).toEqual([
      ['allow-web-p0', 'tcp', '80'],
      ['allow-web-p1', 'tcp', '443'],
      ['allow-web-p2', 'tcp', '8000-8080'],
      ['allow-icmp', 'icmp', ''],
    ]);
    expect(rendered.eips.map((e) => [e.key, e.mode, e.bind_host_key])).toEqual([
      ['eip-direct', 'direct', 'dmz-web'],
      ['eip-dnat', 'dnat', ''],
    ]);
    expect(rendered.dnat_entries[0]).toMatchObject({
      key: 'dnat-http',
      eip_key: 'eip-dnat',
      private_ip: '10.20.1.11',
      external_port: 8080,
      internal_port: 80,
      protocol: 'tcp',
    });
    expect(JSON.stringify(rendered.hosts)).not.toContain('WebSecret#2026!');
    expect(rendered.host_user_data['dmz-web']).toContain('multipart/mixed');
    expect(rendered.enable_neutron_tags).toBe(true);
    expect(() =>
      normalizeAndSplitOpenStackSecurityGroupRules([
        {
          key: 'deny',
          name: 'Deny',
          targetHostKey: 'dmz-web',
          direction: 'ingress',
          policy: 'drop',
          protocol: 'tcp',
          portRange: '22/22',
          sourceCidr: '0.0.0.0/0',
          priority: 1,
        },
      ]),
    ).toThrow('DROP/DENY');
    expect(() =>
      renderOpenStackRangeVariables({ ...baseRenderOpts(), portForwardingSupported: false }),
    ).toThrow('floating-ip-port-forwarding');

    // L2 port_security=false, Neutron tag degradation, Windows DNS merge & single-batch renderer
    const l2Plan = buildSamplePlan();
    l2Plan.hostDefinitions[1] = {
      ...l2Plan.hostDefinitions[1],
      dns: { servers: ['10.20.2.5'], nicIds: ['app-srv-0'], domain: 'range.local' },
    };
    const l2 = renderOpenStackRangeVariables({
      ...baseRenderOpts(l2Plan),
      rangeInstanceId: 'range-os-l2',
      hostPasswords: { 'dmz-web': 'RouterPass#2026', 'app-srv': 'WinDnsPass#2026' },
      hostWindows: { 'dmz-web': false, 'app-srv': true },
      hostCustomUserData: { 'app-srv': '<powershell>\nWrite-Host "extra-win-script"\n</powershell>' },
      hostPortSecurityEnabled: { 'dmz-web': { 1: false } },
      hostAllowedAddressPairs: { 'dmz-web': { 0: ['0.0.0.0/0'], 1: ['0.0.0.0/0'] } },
      portForwardingSupported: true,
      neutronTagsSupported: false,
    });
    expect(l2.enable_neutron_tags).toBe(false);
    expect(l2.network_interfaces.find((n) => n.key === 'dmz-web-1')).toMatchObject({
      port_security_enabled: false,
      allowed_address_pairs: [],
    });
    const winData = l2.host_user_data['app-srv'];
    expect(
      winData.startsWith('#ps1_sysnative\n') &&
        winData.match(/#ps1_sysnative/g)?.length === 1 &&
        !/<\/?powershell>/.test(winData),
    ).toBe(true);
    for (const s of ['WinDnsPass#2026', '10.20.2.5', 'extra-win-script', '169.254.169.254/32'])
      expect(winData).toContain(s);

    const batchVars = new OpenStackOpenTofuRenderer().render({
      batchId: 'batch-os-1',
      cloudAccountUid: osAccount.accountUid!,
      cloudAccountContextId: 'ctx-os-1',
      region: 'RegionOne',
      zoneId: 'nova',
      networkId: OS_IDS.netId,
      subnetId: OS_IDS.subnetId,
      securityGroupId: OS_IDS.sgId,
      externalNetworkId: EXT_NET_ID,
      externalNetworkName: 'public',
      neutronTagsSupported: false,
      members: [
        {
          rangeInstanceId: 'inst-1',
          ownerUserId: 'user-1',
          creationIntentId: 'intent-1',
          instanceName: 'lab-01',
          hostName: 'lab-01',
          imageId: OS_IDS.imageId,
          flavorName: 'm1.medium',
          bootFromVolume: true,
          systemDiskSize: 50,
          allocatePublicIp: true,
          password: 'SingleSecret#123',
        },
      ],
    });
    expect(batchVars.enable_neutron_tags).toBe(false);
    expect(JSON.stringify(batchVars.members)).not.toContain('SingleSecret#123');
    expect(batchVars.member_user_data['inst-1']).toContain('SingleSecret#123');

    // Multi-subnet hybrid container ingress CIDRs & module HCL invariants
    const basePlan = buildSamplePlan();
    const multiVars = renderOpenStackRangeVariables({
      ...baseRenderOpts({
        ...basePlan,
        network: { ...basePlan.network, vpcCidr: '10.88.0.0/16', secondaryVpcCidrs: ['172.22.5.0/24'] },
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'dmz', cidr: '10.88.1.0/24', isPublicEntry: true },
          {
            key: 'internal',
            name: 'Internal',
            purpose: 'business',
            cidr: '172.22.5.0/24',
            isPublicEntry: false,
          },
        ],
        hostDefinitions: basePlan.hostDefinitions.map((h) =>
          h.key === 'dmz-web'
            ? { ...h, zoneKey: 'dmz', privateIp: '10.88.1.10' }
            : { ...h, zoneKey: 'internal', privateIp: '172.22.5.10' },
        ),
        hostNetworkInterfaces: basePlan.hostNetworkInterfaces.map((item) => ({
          ...item,
          interfaces: item.interfaces.map((iface) =>
            iface.zoneKey === 'dmz'
              ? { ...iface, privateIp: '10.88.1.10', secondaryIps: [] }
              : { ...iface, privateIp: '172.22.5.10', secondaryIps: [] },
          ),
        })),
        dnatEntries: [],
      }),
      compiledContainers: [
        {
          key: 'ctr-app',
          name: 'App',
          image: 'registry.local/labs/dvwa:latest',
          zoneKey: 'internal',
          fixedIp: '172.22.5.20',
          ports: [{ containerPort: 80, protocol: 'tcp' }],
          env: {},
          cpuLimit: 1,
          memoryLimitMb: 512,
          diskQuotaGb: 10,
          privileged: false,
          capabilitiesAdd: [],
          publicAccess: { mode: 'none' },
        },
      ],
    });
    expect(
      (multiVars.container_host_ports ?? [])
        .flatMap((p) => p.security_group_rules ?? [])
        .map((r) => r.cidr_block),
    ).toEqual(expect.arrayContaining(['10.88.0.0/16', '10.88.1.0/24', '172.22.5.0/24']));

    const modDir = (n: string) => path.join(REPO_ROOT, 'infra/opentofu/modules', n);
    const rangeMainHcl = await fs.readFile(
      path.join(modDir('openstack-enterprise-range'), 'main.tf'),
      'utf8',
    );
    expect(rangeMainHcl).toContain(
      'port_security_enabled = each.value.port_security_enabled == false ? false : null',
    );
    expect(rangeMainHcl).toContain('var.enable_neutron_tags');
    const batchMainHcl = await fs.readFile(
      path.join(modDir('openstack-single-instance-batch'), 'main.tf'),
      'utf8',
    );
    expect(batchMainHcl).toContain('openstack_compute_instance_v2.members[each.key].network[0].port');
    expect(batchMainHcl).not.toContain('depends_on = [openstack_compute_instance_v2.members]');

    const checks = [
      {
        name: 'openstack-enterprise-range',
        dir: modDir('openstack-enterprise-range'),
        wrapper: buildRootWrapperFiles(modDir('openstack-enterprise-range'), 'openstack'),
        keys: Object.keys(rendered),
      },
      {
        name: 'openstack-single-instance-network',
        dir: modDir('openstack-single-instance-network'),
        wrapper: buildOpenStackSingleInstanceNetworkRootWrapperFiles(
          modDir('openstack-single-instance-network'),
        ),
        keys: [
          'network_profile_id',
          'creation_intent_id',
          'cloud_account_uid',
          'cloud_account_context_id',
          'region',
          'zone_id',
          'resource_name_prefix',
          'external_network_id',
          'external_network_name',
          'enable_snat',
          'vpc_cidr',
          'subnet_cidr',
          'dns_nameservers',
          'ingress_rules',
          'allow_all_ingress',
          'allow_all_egress',
          'enable_neutron_tags',
          'extra_tags',
        ],
      },
      {
        name: 'openstack-single-instance-batch',
        dir: modDir('openstack-single-instance-batch'),
        wrapper: buildOpenStackSingleInstanceBatchRootWrapperFiles(modDir('openstack-single-instance-batch')),
        keys: Object.keys(batchVars),
      },
    ];
    for (const c of checks) {
      const [mVars, mOuts] = await Promise.all([
        fs.readFile(path.join(c.dir, 'variables.tf'), 'utf8').then((s) => extractHclNames(s, 'variable')),
        fs.readFile(path.join(c.dir, 'outputs.tf'), 'utf8').then((s) => extractHclNames(s, 'output')),
      ]);
      const wVars = extractHclNames(c.wrapper['variables.tf'], 'variable');
      const wOuts = extractHclNames(c.wrapper['outputs.tf'], 'output');
      expect(c.wrapper['main.tf']).toContain('provider "openstack" {}');
      expect(c.wrapper['versions.tf']).toContain('terraform-provider-openstack/openstack');
      expect(c.wrapper['main.tf']).not.toMatch(/password|application_credential_secret|token/i);
      for (const v of wVars) expect(mVars.has(v)).toBe(true);
      for (const k of c.keys) {
        expect(wVars.has(k) && mVars.has(k)).toBe(true);
      }
      for (const o of wOuts) expect(mOuts.has(o)).toBe(true);
    }
    const tofuBin = process.env.OPENTOFU_BINARY || 'tofu';
    if (
      await execFileAsync(tofuBin, ['version'], { timeout: 10_000 }).then(
        () => true,
        () => false,
      )
    ) {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'os-wrapper-validate-'));
      try {
        for (const c of checks) {
          const dir = path.join(tmp, c.name);
          await fs.mkdir(dir, { recursive: true });
          for (const [f, content] of Object.entries(c.wrapper))
            await fs.writeFile(path.join(dir, f), content, 'utf8');
          await execFileAsync(tofuBin, ['fmt', '-write=false', '-list=false', '-no-color', dir], {
            timeout: 10_000,
          });
        }
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    }
  });

  // ── 2. Account binding, resource discovery, flavor availability & capabilities ──
  it('binds OpenStack accounts securely, discovers resources, checks flavor availability, and exposes workspace capabilities', async () => {
    const baseInput = {
      provider: 'openstack' as const,
      regionId: 'RegionOne',
      zoneId: 'nova',
      accessKeyId: 'app-cred-001',
      accessKeySecret: 'app-cred-secret-001',
      providerConfig: {
        authUrl: AUTH_URL,
        authType: 'application_credential' as const,
        externalNetworkName: 'public-ext',
        novncPublicBaseUrl: 'https://novnc.lab.local',
        dnsNameservers: ['223.5.5.5'],
        bootFromVolume: true,
      },
    };
    const tokResp = (regions = ['RegionOne']) =>
      new Response(
        JSON.stringify({
          token: {
            issued_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            project: { id: PROJECT_ID, name: 'cyber-range-project' },
            user: { id: 'os-u1', name: 'op' },
            catalog: ['identity', 'compute', 'network', 'image'].map((type) => ({
              type,
              endpoints: regions.map((r) => ({
                interface: 'public',
                region_id: r,
                region: r,
                url: type === 'identity' ? AUTH_URL : `https://${type}.${r.toLowerCase()}.local`,
              })),
            })),
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json', 'X-Subject-Token': 'tok-os' } },
      );

    let ctx: any = null;
    let ws: any = null;
    const db: any = {
      cloudWorkspace: {
        findUnique: jest.fn(async () => ws),
        findUniqueOrThrow: jest.fn(async () => ws),
        upsert: jest.fn(
          async ({ create, update }: any) =>
            (ws = ws
              ? { ...ws, ...update }
              : {
                  id: 'os-ws',
                  isReadOnly: false,
                  activeCloudAccountContextId: null,
                  archivedAt: null,
                  ...create,
                }),
        ),
        update: jest.fn(async ({ data }: any) => (ws = { ...ws, ...data })),
        updateMany: jest.fn(async ({ data }: any) => {
          ws = { ...ws, ...data };
          return { count: 1 };
        }),
      },
      cloudAccountContext: {
        findUnique: jest.fn(async () => ctx),
        findUniqueOrThrow: jest.fn(async () => ctx),
        findFirst: jest.fn(async () => (ctx ? { regionId: ctx.regionId, zoneId: ctx.zoneId } : null)),
        findMany: jest.fn(async () => (ctx ? [ctx] : [])),
        upsert: jest.fn(
          async ({ create, update }: any) =>
            (ctx = ctx
              ? { ...ctx, ...update }
              : { id: 'os-ctx', createdAt: new Date(), updatedAt: new Date(), ...create }),
        ),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      systemCloudConfig: { upsert: jest.fn() },
      $executeRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => cb(db)),
    };
    const svc = new CloudAccountContextsService(db);

    delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
    await expect(svc.saveAccountBinding(baseInput)).rejects.toThrow('加密密钥未配置');
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = 'ab'.repeat(32);
    await expect(svc.saveAccountBinding({ ...baseInput, imageImportBucket: 'oss-bad' })).rejects.toThrow(
      'Glance',
    );

    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = String(input);
      if (u.endsWith('/auth/tokens')) return tokResp(['RegionOne', 'RegionTwo']);
      if (u.endsWith('/regions'))
        return jsonResponse({ regions: [{ id: 'RegionOne' }, { id: 'RegionTwo' }] });
      if (u.includes('/os-availability-zone'))
        return jsonResponse({ availabilityZoneInfo: [{ zoneName: 'nova', zoneState: { available: true } }] });
      if (u.includes('/networks'))
        return jsonResponse({
          networks: [{ id: EXT_NET_ID, name: 'public-ext', 'router:external': true, subnets: [], tags: [] }],
        });
      if (u.includes('/flavors/detail'))
        return jsonResponse({
          flavors: [
            { id: 'flv-2c4g', name: 'range.2c4g', vcpus: 2, ram: 4096, disk: 40 },
            {
              id: 'flv-dis',
              name: 'disabled',
              vcpus: 2,
              ram: 4096,
              disk: 40,
              'OS-FLV-DISABLED:disabled': true,
            },
          ],
        });
      if (u.includes('/limits'))
        return jsonResponse({
          limits: {
            absolute: {
              maxTotalCores: 128,
              totalCoresUsed: 12,
              maxTotalRAMSize: 262144,
              totalRAMUsed: 24576,
              maxTotalInstances: 100,
              totalInstancesUsed: 6,
            },
          },
        });
      return jsonResponse({}, 404);
    });

    const probe = {
      accessKeyId: baseInput.accessKeyId,
      accessKeySecret: baseInput.accessKeySecret,
      providerConfig: baseInput.providerConfig,
    };
    expect(await svc.testOpenStackConnection(probe)).toMatchObject({
      ok: true,
      accountUid: EXPECTED_UID,
      projectId: PROJECT_ID,
      regions: ['RegionOne', 'RegionTwo'],
    });
    expect(await svc.discoverOpenStackResources(probe)).toMatchObject({
      accountUid: EXPECTED_UID,
      externalNetworks: [expect.objectContaining({ id: EXT_NET_ID })],
      computeLimits: expect.objectContaining({ maxTotalCores: 128 }),
    });
    expect(db.cloudAccountContext.upsert).not.toHaveBeenCalled();

    const saved = await svc.saveAccountBinding(baseInput);
    expect(saved).toMatchObject({
      provider: 'openstack',
      accountUid: EXPECTED_UID,
      regionId: 'RegionOne',
      zoneId: 'nova',
      status: 'ready',
      imageImportBucket: '',
    });
    expect(saved).not.toHaveProperty('accessKeySecret');
    expect(JSON.stringify(db.cloudAccountContext.upsert.mock.calls)).not.toContain(baseInput.accessKeySecret);
    expect(await svc.getCredentials(saved.id, { requireReady: true })).toMatchObject({
      accessKeySecret: baseInput.accessKeySecret,
    });
    await expect(svc.getCredentials(saved.id, { requireImageImportBucket: true })).rejects.toThrow('Glance');

    db.cloudAccountContext.findMany.mockResolvedValueOnce([{ id: 'os-ctx-r2' }]);
    await svc.saveAccountBinding({
      ...baseInput,
      providerConfig: { ...baseInput.providerConfig, novncPublicBaseUrl: 'https://novnc-v2.lab.local' },
    });
    expect(db.cloudAccountContext.update).toHaveBeenCalledWith({
      where: { id: 'os-ctx-r2' },
      data: { providerConfig: expect.objectContaining({ novncPublicBaseUrl: 'https://novnc-v2.lab.local' }) },
    });

    const avail = await new SystemConfigService(db, svc).getInstanceTypeAvailabilityInContext(
      { cpu: 2, memory: 4 },
      {
        provider: 'openstack',
        cloudAccountContextId: 'os-ctx',
        accountUid: EXPECTED_UID,
        accountUidResolved: true,
        defaultRegion: 'RegionOne',
        defaultZoneId: 'nova',
        accessKeyId: baseInput.accessKeyId,
        accessKeySecret: baseInput.accessKeySecret,
        imageImportBucket: '',
        providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
      },
    );
    expect(avail).toMatchObject({
      exactAvailable: true,
      matches: [{ instanceTypeId: 'range.2c4g', cpu: 2, memoryGiB: 4 }],
    });

    clearOpenStackTokenCache();
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { code: 403, message: 'INTERNAL_SECRET_LEAK' } }, 403));
    const connErr = await svc.testOpenStackConnection(probe).catch((e) => e);
    expect(connErr.message).toContain('OpenStack 连通性测试失败');
    expect(connErr.message).not.toContain('INTERNAL_SECRET_LEAK');

    clearOpenStackTokenCache();
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { code: 403, message: 'REMOTE_BODY_LEAK' } }, 403));
    const discErr = await svc.discoverOpenStackResources(probe).catch((e) => e);
    expect(discErr.message).toContain('OpenStack 资源发现失败');
    expect(discErr.message).not.toContain('REMOTE_BODY_LEAK');

    const spaces = [
      {
        id: 's-ali',
        provider: 'alibaba_cloud',
        accountUid: '111',
        displayName: 'Ali',
        isReadOnly: false,
        activeCloudAccountContextId: 'c1',
        cloudAccountContextRows: [
          {
            id: 'c1',
            cloudWorkspaceId: 's-ali',
            provider: 'alibaba_cloud',
            accountUid: '111',
            displayName: 'a',
            regionId: 'cn-hz',
            zoneId: 'z',
            imageImportBucket: 'oss-b',
            bucketStatus: 'ready',
            providerConfig: null,
            status: 'ready',
            lastVerifiedAt: null,
          },
        ],
      },
      {
        id: 's-tc',
        provider: 'tencent_cloud',
        accountUid: '222',
        displayName: 'TC',
        isReadOnly: false,
        activeCloudAccountContextId: 'c2',
        cloudAccountContextRows: [
          {
            id: 'c2',
            cloudWorkspaceId: 's-tc',
            provider: 'tencent_cloud',
            accountUid: '222',
            displayName: 't',
            regionId: 'ap-sh',
            zoneId: 'z',
            imageImportBucket: '',
            bucketStatus: 'unconfigured',
            providerConfig: null,
            status: 'ready',
            lastVerifiedAt: null,
          },
        ],
      },
      {
        id: 's-os',
        provider: 'openstack',
        accountUid: EXPECTED_UID,
        displayName: 'OS',
        isReadOnly: false,
        activeCloudAccountContextId: 'c3',
        cloudAccountContextRows: [
          {
            id: 'c3',
            cloudWorkspaceId: 's-os',
            provider: 'openstack',
            accountUid: EXPECTED_UID,
            displayName: 'o',
            regionId: 'RegionOne',
            zoneId: 'nova',
            imageImportBucket: '',
            bucketStatus: 'unconfigured',
            providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
            status: 'ready',
            lastVerifiedAt: null,
          },
        ],
      },
    ];
    const listed = await new CloudWorkspacesService({
      cloudWorkspace: { findMany: jest.fn(async () => spaces) },
    } as never).list({
      id: 'mgr',
      username: 'admin',
      role: 'admin',
      isPlatformManager: true,
      cloudWorkspaceId: null,
    });
    expect(
      listed.map((s) => [
        s.capabilities.rangeProvisioning,
        s.capabilities.imageExport,
        s.capabilities.containerMixedNetwork,
        s.capabilities.guestDnsCommand,
      ]),
    ).toEqual([
      [true, false, false, true],
      [false, false, false, true],
      [true, true, true, false],
    ]);
  });

  // ── 3. Flavor scheduler & Nova/Neutron/Cinder quota preflight ──
  it('selects flavors (exact/BFV/auto-BFV), checks Nova/Neutron/Cinder quotas, validates images & falls back on Neutron 403 details.json', async () => {
    const sampleFlavors = [
      makeFlavor({ id: 'flv-dis', name: 'm1.dis', disabled: true }),
      makeFlavor({ id: 'flv-sm', name: 'm1.sm', disk: 20 }),
      makeFlavor({ id: 'flv-ex', name: 'm1.med', disk: 50 }),
      makeFlavor({ id: 'flv-zero', name: 'm1.zero', vcpus: 4, ram: 8192, disk: 0 }),
    ];
    const okLimits: OpenStackComputeLimits = {
      maxTotalInstances: 20,
      totalInstancesUsed: 2,
      maxTotalCores: 64,
      totalCoresUsed: 8,
      maxTotalRAMSize: 131072,
      totalRAMUsed: 16384,
    };
    const client = {
      listFlavors: jest.fn().mockResolvedValue(sampleFlavors),
      getComputeLimits: jest.fn().mockResolvedValue(okLimits),
    };
    expect(
      (
        await selectOpenStackHostFlavors(
          osAccount,
          [{ key: 'dmz', vcpus: 2, memoryGiB: 4, systemDiskGiB: 40, bootFromVolume: false }],
          { client },
        )
      ).dmz.flavorId,
    ).toBe('flv-ex');
    expect(
      (
        await selectOpenStackHostFlavors(
          osAccount,
          [{ key: 'h1', flavorName: 'm1.zero', systemDiskGiB: 100, bootFromVolume: false }],
          { client },
        )
      ).h1.flavorId,
    ).toBe('flv-zero');
    await expect(
      selectOpenStackHostFlavors(osAccount, [{ key: 'h2', flavorId: 'flv-dis' }], { client }),
    ).rejects.toThrow('不存在或已禁用');
    await expect(
      selectOpenStackHostFlavors(
        osAccount,
        [{ key: 'h3', flavorId: 'flv-sm', systemDiskGiB: 40, bootFromVolume: false }],
        { client },
      ),
    ).rejects.toThrow('本地根盘');

    for (const [lim, msg] of [
      [
        {
          maxTotalInstances: 3,
          totalInstancesUsed: 2,
          maxTotalCores: 64,
          totalCoresUsed: 0,
          maxTotalRAMSize: 65536,
          totalRAMUsed: 0,
        },
        '实例配额不足',
      ],
      [
        {
          maxTotalInstances: -1,
          totalInstancesUsed: 0,
          maxTotalCores: 4,
          totalCoresUsed: 3,
          maxTotalRAMSize: -1,
          totalRAMUsed: 0,
        },
        'vCPU 配额不足',
      ],
      [
        {
          maxTotalInstances: -1,
          totalInstancesUsed: 0,
          maxTotalCores: -1,
          totalCoresUsed: 0,
          maxTotalRAMSize: 4096,
          totalRAMUsed: 2048,
        },
        '内存配额不足',
      ],
    ] as const) {
      client.getComputeLimits.mockResolvedValueOnce(lim);
      await expect(
        selectOpenStackHostFlavors(
          osAccount,
          [
            { key: 'a', vcpus: 2, memoryGiB: 4 },
            { key: 'b', vcpus: 2, memoryGiB: 4 },
          ],
          { client },
        ),
      ).rejects.toThrow(msg);
    }
    client.listFlavors.mockRejectedValueOnce(
      new OpenStackRequestError({
        status: 403,
        code: 'FORBIDDEN',
        message: 'secret leak',
        service: 'compute',
        operation: 'listFlavors',
      }),
    );
    expect(
      (
        await selectOpenStackHostFlavors(osAccount, [{ key: 'a', vcpus: 2, memoryGiB: 4 }], { client }).catch(
          (e: Error) => e,
        )
      ).message,
    ).not.toContain('secret leak');

    const autoBfv = await selectOpenStackHostFlavors(
      osAccount,
      [
        { key: 'lg', flavorName: 'c2', systemDiskGiB: 50 },
        { key: 'eq', flavorName: 'c2', systemDiskGiB: 20 },
        { key: 'z', flavorName: 'cz', systemDiskGiB: 25 },
      ],
      {
        client: {
          listFlavors: jest
            .fn()
            .mockResolvedValue([
              makeFlavor({ id: 'f1', name: 'c2', ram: 2048, disk: 20 }),
              makeFlavor({ id: 'f3', name: 'cz', disk: 0 }),
            ]),
          getComputeLimits: jest.fn().mockResolvedValue(okLimits),
          hasService: jest.fn().mockResolvedValue(true),
        },
      },
    );
    expect([
      autoBfv.lg.bootFromVolume,
      autoBfv.eq.bootFromVolume,
      autoBfv.z.bootFromVolume,
      shouldBootOpenStackHostFromVolume({
        configuredBootFromVolume: false,
        cinderAvailable: false,
        flavorDiskGiB: 20,
        systemDiskGiB: 50,
      }),
    ]).toEqual([true, false, true, false]);

    const winId = '660e8400-e29b-41d4-a716-446655440002';
    const imgClient = {
      getImage: jest.fn(async (id: string) =>
        id === OS_IDS.imageId
          ? makeGlanceImage({ minDisk: 20, osType: 'linux' })
          : id === winId
            ? makeGlanceImage({ id: winId, minDisk: 50, osType: 'windows' })
            : null,
      ),
    };
    expect(
      await assertOpenStackImagesAvailable(osAccount, [OS_IDS.imageId, winId], { client: imgClient }),
    ).toMatchObject({
      [OS_IDS.imageId]: { isWindows: false },
      [winId]: { minimumSystemDiskSize: 50, isWindows: true },
    });
    await expect(
      assertOpenStackImagesAvailable(osAccount, ['not-a-uuid'], { client: imgClient }),
    ).rejects.toThrow('镜像 ID 格式无效');

    // Neutron 7-dim & Cinder quota demand + 403 fallback
    const demand = estimateOpenStackRangeQuotaDemand({
      network_zones: [
        { key: 'dmz', enable_snat: true },
        { key: 'int', enable_snat: false },
      ],
      non_snat_zone_mode: 'isolated_router',
      hosts: [
        { key: 'w', boot_from_volume: true, system_disk_size: 40 },
        { key: 'db', boot_from_volume: true, system_disk_size: 80, data_disks: [{ size: 100 }] },
      ],
      network_interfaces: [
        { key: 'w-0', host_key: 'w', device_index: 0 },
        { key: 'w-1', host_key: 'w', device_index: 1 },
        { key: 'db-0', host_key: 'db', device_index: 0 },
      ],
      security_group_rules: [
        { host_key: 'w', device_index: 0, direction: 'ingress', action: 'ACCEPT' },
        { host_key: 'db', device_index: 0, direction: 'ingress', action: 'ACCEPT' },
      ],
      default_egress_allow_all: true,
      eips: [{ key: 'e1' }],
      dnat_entries: [{ key: 'd1' }],
    });
    expect(demand).toEqual({
      network: {
        router: 2,
        network: 2,
        subnet: 2,
        port: 6,
        floatingip: 1,
        securityGroup: 3,
        securityGroupRule: 5,
      },
      volume: { volumes: 3, gigabytes: 220 },
    });

    const mkNetQ = (o: Partial<OpenStackNetworkQuotaDetails> = {}): OpenStackNetworkQuotaDetails => ({
      router: { limit: 10, used: 1, reserved: 0 },
      network: { limit: 20, used: 2, reserved: 0 },
      subnet: { limit: 20, used: 2, reserved: 0 },
      port: { limit: 100, used: 10, reserved: 0 },
      floatingip: { limit: 20, used: 2, reserved: 0 },
      securityGroup: { limit: 50, used: 5, reserved: 0 },
      securityGroupRule: { limit: 500, used: 20, reserved: 0 },
      ...o,
    });
    const mkVolL = (o: Partial<OpenStackVolumeLimits> = {}): OpenStackVolumeLimits => ({
      maxTotalVolumes: 20,
      totalVolumesUsed: 2,
      maxTotalVolumeGigabytes: 1000,
      totalGigabytesUsed: 100,
      ...o,
    });
    const qClient = {
      getNetworkQuotaDetails: jest.fn().mockResolvedValue(mkNetQ()),
      getVolumeLimits: jest.fn().mockResolvedValue(mkVolL()),
    };
    await expect(
      assertOpenStackNetworkAndVolumeQuotas(osAccount, demand, { client: qClient }),
    ).resolves.toBeUndefined();
    qClient.getNetworkQuotaDetails.mockResolvedValueOnce(
      mkNetQ({ floatingip: { limit: 2, used: 2, reserved: 0 } }),
    );
    await expect(
      assertOpenStackNetworkAndVolumeQuotas(osAccount, demand, { client: qClient }),
    ).rejects.toThrow('floatingip');
    qClient.getVolumeLimits.mockResolvedValueOnce(
      mkVolL({ maxTotalVolumeGigabytes: 250, totalGigabytesUsed: 100 }),
    );
    await expect(
      assertOpenStackNetworkAndVolumeQuotas(osAccount, demand, { client: qClient }),
    ).rejects.toThrow('gigabytes');

    const c2 = new OpenStackClient({
      authUrl: 'https://keystone.local:5000/v3',
      authType: 'application_credential',
      accessKeyId: 'c1',
      accessKeySecret: 's1',
      projectId: PROJECT_ID,
      regionId: 'RegionOne',
      fetchImpl: jest.fn(async (u: any) => {
        const s = String(u);
        if (s.endsWith('/auth/tokens'))
          return makeKeystoneTokenResponse({ baseUrl: 'https://os.local', projectId: PROJECT_ID });
        if (s.includes('/details.json'))
          return jsonResponse({ NeutronError: { type: 'PolicyNotAuthorized' } }, 403);
        if (s.endsWith(`/v2.0/quotas/${PROJECT_ID}`))
          return jsonResponse({
            quota: {
              router: 5,
              network: 10,
              subnet: 10,
              port: 50,
              floatingip: 8,
              security_group: 12,
              security_group_rule: 100,
            },
          });
        if (s.includes('/routers')) return jsonResponse({ routers: [{ id: 'r1', project_id: PROJECT_ID }] });
        if (s.includes('/networks'))
          return jsonResponse({ networks: [{ id: 'n1', project_id: PROJECT_ID }] });
        if (s.includes('/subnets'))
          return jsonResponse({
            subnets: [{ id: 's1', network_id: 'n1', cidr: '10.0.0.0/24', project_id: PROJECT_ID }],
          });
        if (s.includes('/ports'))
          return jsonResponse({
            ports: [
              { id: 'p1', network_id: 'n1', project_id: PROJECT_ID },
              { id: 'p2', network_id: 'n1', project_id: PROJECT_ID },
            ],
          });
        if (s.includes('/floatingips'))
          return jsonResponse({
            floatingips: [
              {
                id: 'f1',
                floating_ip_address: '1.2.3.4',
                floating_network_id: 'ext',
                project_id: PROJECT_ID,
              },
            ],
          });
        return jsonResponse({
          security_groups: [
            { id: 'sg1', project_id: PROJECT_ID, security_group_rules: [{ id: 'r1' }, { id: 'r2' }] },
          ],
        });
      }) as never,
    });
    expect(await c2.getNetworkQuotaDetails('RegionOne')).toMatchObject({
      router: { limit: 5, used: 1 },
      port: { limit: 50, used: 2 },
      securityGroupRule: { limit: 100, used: 2 },
    });
  });

  // ── 4. Teaching whitelist, private cloud billing & UUIDv4 ledger sync ──
  it('supports OpenStack teaching whitelist, private cloud billing sync/CSV without BSS, and UUIDv4 ledger sync/release', async () => {
    const scope = {
      cloudWorkspaceId: 'ws-os-t',
      provider: 'openstack' as const,
      accountUid: `1a2b3c4d:${PROJECT_ID}`,
    };
    const updatedAt = new Date('2026-12-14T00:00:00.000Z');
    const srvUuid = '22222222-2222-4222-8222-222222222222';
    expect(
      frozenTeachingImage({
        assetId: 'a1',
        name: 'Ubuntu',
        sourceSnapshotId: 's1',
        cloudWorkspaceId: scope.cloudWorkspaceId,
        provider: 'openstack',
        cloudAccountUid: scope.accountUid,
        cloudAccountContextId: 'ctx-1',
        regionId: 'RegionOne',
        zoneId: 'nova',
        imageId: '33333333-3333-4333-8333-333333333333',
        sourceScope: 'custom',
      })?.provider,
    ).toBe('openstack');
    expect(
      canManageClass(
        {
          id: 'c1',
          name: 'Lab',
          cloudWorkspaceId: scope.cloudWorkspaceId,
          cloudWorkspace: { id: scope.cloudWorkspaceId, displayName: 'OS', provider: 'openstack' },
          createdByUserId: 't1',
          deletedAt: null,
          teacherIds: ['t1'],
          activeLearnerIds: ['l1'],
          openTaskCount: 1,
          scheduledTaskCount: 0,
        } as ClassSnapshot,
        't1',
        false,
      ),
    ).toBe(true);

    const accessSvc = new ClassHostAccessService(
      {
        $transaction: jest.fn(async (fn: any) =>
          fn({
            cloudAccountContext: { findFirst: jest.fn(async () => ({ updatedAt })) },
            platformAuditEvent: { create: jest.fn(async () => ({})) },
            operationAuditEvent: { create: jest.fn(async () => ({})) },
          }),
        ),
      } as any,
      {
        resolve: jest.fn(async () => ({
          row: {
            id: 'i1',
            name: 'lab',
            status: 'running',
            updatedAt,
            resourceSummary: { mode: 'opentofu', hostIds: { host: srvUuid } },
            singleInstanceConfig: { hostKey: 'host' },
          },
          scope: {
            workspaceId: scope.cloudWorkspaceId,
            classId: 'c1',
            learnerId: 'l1',
            attemptId: 'a1',
            paperItemId: 'p1',
            deadline: new Date(Date.now() + 3600_000).toISOString(),
          },
          source: {
            cloudWorkspaceId: scope.cloudWorkspaceId,
            provider: 'openstack',
            cloudAccountUid: scope.accountUid,
            cloudAccountContextId: 'ctx-1',
            regionId: 'RegionOne',
          },
          eligible: { taskId: 't1' },
        })),
      } as any,
      {
        openVerifiedClassVnc: jest.fn(
          async () => 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?token=xyz',
        ),
      } as any,
    );
    expect(
      await accessSvc.access(
        {
          authContext: { source: 'web', oauthClientId: null },
          adminUser: { id: 't1', role: 'user' },
          headers: { 'x-cloud-workspace-id': scope.cloudWorkspaceId },
        } as any,
        'teaching',
        'single',
        'i1',
        'vnc',
      ),
    ).toEqual({ webTerminalUrl: 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?token=xyz' });

    const teachRow = {
      id: 'inst-os-c1',
      name: 'c-os',
      status: 'running',
      cloudWorkspaceId: scope.cloudWorkspaceId,
      cloudProvider: 'openstack',
      ownerUserId: 'l1',
      creatorUserId: 'l1',
      teachingAttemptId: null,
      teachingPaperItemId: null,
      instanceMode: 'single',
      singleInstanceConfig: {
        executionBackend: 'opentofu',
        hostKey: 'host',
        cloudAccountContextId: 'ctx-1',
        cloudAccountUid: scope.accountUid,
        regionId: 'RegionOne',
      },
      singleInstanceBatchId: 'b1',
      accessEntry: null,
      resourceSummary: { mode: 'opentofu', hostIds: { host: srvUuid } },
      powerControl: null,
      updatedAt,
      expiresAt: new Date(Date.now() + 7200_000),
      teachingAttempt: null,
      teachingPaperItem: null,
      lastJob: null,
    };
    const teachTx = {
      cloudAccountContext: {
        findMany: jest.fn(async () => [
          {
            id: 'ctx-1',
            accountUid: scope.accountUid,
            cloudWorkspaceId: scope.cloudWorkspaceId,
            provider: 'openstack',
            regionId: 'RegionOne',
            updatedAt,
          },
        ]),
      },
      provisionJob: { findMany: jest.fn(async () => []) },
    };
    for (const mode of ['expiry', 'economical_stop', 'schedule'])
      expect(
        (
          await (new TeachingInstancesService({} as any, {} as any, {} as any) as any).workspaceSingleFacts(
            teachTx,
            [teachRow],
            scope,
            mode,
          )
        ).has(teachRow.id),
      ).toBe(true);

    const bTx = {
      cloudWorkspace: { findUnique: jest.fn(async () => ({ provider: 'openstack' })) },
      openStackPricingVersion: { count: jest.fn(async () => 0) },
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ count: 1, groups: [{ classId: 'c1', learnerId: null }] }])
        .mockResolvedValueOnce([
          {
            instanceId: 'i1',
            instanceName: 'os-env',
            createdAt: new Date('2026-12-10T00:00:00Z'),
            round: 1,
            taskId: 't1',
            taskTitle: 'Lab',
            classId: 'c1',
            className: 'OS',
            learnerId: 'l1',
            username: 'stu1',
            questionTitle: 'Q1',
            owned: true,
          },
        ])
        .mockResolvedValueOnce([]),
      billingLineItem: { findMany: jest.fn(async () => []) },
      billingCoverageUnit: { findMany: jest.fn(async () => []) },
      billingReconcileTask: { findMany: jest.fn(async () => []) },
    };
    expect(
      await readTeachingBilling(
        bTx as any,
        { workspaceId: scope.cloudWorkspaceId, classIds: null },
        { view: 'classes', page: 1, pageSize: 20 },
      ),
    ).toMatchObject({
      billingMode: 'internal_estimate',
      pricingStatus: 'unconfigured',
      notice: OPENSTACK_TEACHING_BILLING_UNCONFIGURED_NOTICE,
      total: 1,
    });

    const { prisma, adminTx } = createPrismaStub();
    const bss = { listDailyBillingItems: jest.fn(async () => []) };
    const spaces = [
      {
        id: 'ws-os',
        provider: 'openstack' as const,
        accountUid: scope.accountUid,
        isReadOnly: false,
        capabilities: { billingSync: true },
      },
      { id: 'ws-ali', provider: 'alibaba_cloud' as const, accountUid: '123', isReadOnly: false },
    ];
    const synced: string[] = [];
    const syncSvc = new BillingSyncService(
      prisma,
      bss as any,
      {
        listExecutionCloudWorkspaces: jest.fn(async () => spaces),
        runInWorkspace: jest.fn(async (id: string, w: () => Promise<unknown>) => {
          const s = spaces.find((x) => x.id === id)!;
          synced.push(id);
          return runInCloudWorkspace(
            { cloudWorkspaceId: s.id, provider: s.provider, accountUid: s.accountUid },
            w,
          );
        }),
        getBillingReconciliationMode: jest.fn(async () => 'resource'),
        getExecutionAccountContext: jest.fn(async () => ({
          provider: 'openstack',
          accountUid: scope.accountUid,
          accountUidResolved: true,
        })),
      } as any,
      undefined,
      undefined,
      adminTx,
    );
    await (syncSvc as any).syncScheduledWorkspaces(7);
    expect(synced).toEqual(['ws-os', 'ws-ali']);
    expect(bss.listDailyBillingItems).not.toHaveBeenCalled();

    await runInCloudWorkspace(scope, async () => {
      const bSvc = new BillingService(prisma);
      expect(
        await new BillingController(bSvc, syncSvc).sync({
          startAt: '2026-12-01',
          endAt: '2026-12-02',
        } as any),
      ).toMatchObject({ billingSource: 'internal_estimate', pricingStatus: 'unconfigured' });
      expect(await bSvc.exportPlatformCsv({})).toContain('billingSource,internal_estimate');
      expect(await bSvc.exportUsersCsv({})).toContain('userId,username,currency,pretaxAmount,itemCount');
      expect(await bSvc.exportUserItemsCsv('u1', {})).toContain('billingDate,billCycle,productCode');

      expect([
        mapOpenStackResourceTypeToLedgerType('openstack_compute_instance_v2'),
        mapOpenStackResourceTypeToLedgerType('openstack_blockstorage_volume_v3'),
        mapOpenStackResourceTypeToLedgerType('openstack_networking_floatingip_v2'),
        mapOpenStackResourceTypeToLedgerType('openstack_networking_router_v2'),
        mapOpenStackResourceTypeToLedgerType('openstack_networking_network_v2'),
      ]).toEqual(['ecs', 'disk', 'eip', 'nat_gateway', 'unknown']);
      expect(
        isValidOpenStackLedgerResourceId(srvUuid) &&
          isValidOpenStackLedgerResourceId(
            '99999999-9999-4999-8999-999999999999:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            'dnat_entry',
          ),
      ).toBe(true);

      const inst = await prisma.rangeInstance.create({
        data: { name: 'os-l', status: 'running', ownerUserId: 'u1', cloudProvider: 'openstack' },
      });
      const job = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: inst.id,
          jobType: 'create',
          triggeredBy: 'u1',
          status: 'running',
          startedAt: new Date(),
        },
      });
      const summary = {
        mode: 'opentofu' as const,
        vpcId: '44444444-4444-4444-8444-444444444444',
        hostIds: { web: srvUuid },
        systemDiskIds: { web: '33333333-3333-4333-8333-333333333333' },
        subnetIds: { dmz: '55555555-5555-4555-8555-555555555555' },
        secondaryNetworkInterfaceIds: { ex: '66666666-6666-4666-8666-666666666666' },
        securityGroupIds: { sg: '77777777-7777-4777-8777-777777777777' },
        natGatewayIds: { rt: '88888888-8888-4888-8888-888888888888' },
        eipAllocationIds: { fip: '99999999-9999-4999-8999-999999999999' },
        dnatEntryIds: { pf: '99999999-9999-4999-8999-999999999999:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        executionContext: {
          provider: 'openstack' as const,
          cloudAccountContextId: 'ctx-1',
          cloudAccountUid: scope.accountUid,
          regionId: 'RegionOne',
          zoneId: 'nova',
        },
      };
      const upd = await prisma.rangeInstance.update({
        where: { id: inst.id },
        data: { resourceSummary: summary },
      });
      await syncRangeInstanceBillingLedger({
        prisma,
        adminTx,
        instance: upd as any,
        regionId: 'RegionOne',
        cloudAccountUid: scope.accountUid,
        resourceSummary: summary,
        sourceProvisionJobId: job.id,
        billingStartAt: new Date(),
      });
      expect(
        await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: inst.id } }),
      ).toHaveLength(9);
      const rel = new Date();
      await releaseRangeInstanceBillingLedger(prisma, upd as any, rel);
      expect(
        (await prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: inst.id } })).every(
          (l: any) => l.releasedAt?.getTime() === rel.getTime(),
        ),
      ).toBe(true);
    });
  });

  // ── 5. Cloud-init / cloudbase-init user_data injection & update preservation ──
  it('generates hardened Linux/Windows user_data, sanitizes MIME headers, enforces 64 KiB cap & preserves deployed host user_data', () => {
    const pw = `P@ss:word#1'2"3\\!`;
    const rootCfg = buildOpenStackUserData({ username: 'root', password: pw, hostName: 'web-dmz-01' });
    for (const s of [
      '#cloud-config\n',
      'ssh_pwauth: true',
      'disable_root: false',
      'hostname: "web-dmz-01"',
      `- ${JSON.stringify(`root:${pw}`)}`,
      '/etc/ssh/sshd_config.d/00-cyber-range-auth.conf',
      'iptables -I OUTPUT 1 -m owner ! --uid-owner 0 -d 169.254.169.254 -j DROP',
      'ip daddr 169.254.169.254 meta skuid != 0 drop',
      '/var/lib/cloud/instance/user-data.txt',
    ])
      expect(rootCfg).toContain(s);
    expect(buildOpenStackUserData({ username: 'ubuntu', password: 'RangePassword123!' })).toContain(
      'name: "ubuntu"',
    );

    const multiIn = {
      username: 'root',
      password: 'RangePassword123!',
      bootstrapScripts: [
        {
          key: 'evil"\r\nX-Injected: pwned\nfilename="hacked',
          name: 'Nginx',
          type: 'shell' as const,
          content: '#!/bin/bash\napt-get install -y nginx',
        },
        {
          key: 'extra',
          name: 'Extra',
          type: 'cloud-init' as const,
          content: '#cloud-config\npackages:\n  - curl\n',
        },
      ],
    };
    const first = buildOpenStackUserData(multiIn);
    expect(first).toBe(buildOpenStackUserData(multiIn));
    expect(first).not.toContain('X-Injected: pwned');
    for (const line of first.split('\n').filter((l) => l.startsWith('Content-Disposition:')))
      expect(line).toMatch(/^Content-Disposition: attachment; filename="[A-Za-z0-9._-]+"$/);
    expect(() =>
      buildOpenStackUserData({
        username: 'root',
        password: 'RangePassword123!',
        customUserData: 'A'.repeat(55_000),
      }),
    ).toThrow('65535');

    const winData = buildOpenStackUserData({
      username: 'Administrator',
      password: `Win'Pass\u2018Curly\u2019123!$`,
      isWindows: true,
      hostName: 'WIN-DC01',
      bootstrapScripts: [
        { key: 'iis', type: 'powershell', content: '#ps1_sysnative\nInstall-WindowsFeature Web-Server' },
      ],
      customUserData: [
        '#ps1_sysnative\nWrite-Host "dns"',
        '<powershell>\nNew-Item -Path C:\\r.txt\n</powershell>',
      ],
    });
    expect(
      winData.startsWith('#ps1_sysnative\n') &&
        winData.match(/#ps1_sysnative/g)?.length === 1 &&
        !winData.includes('<powershell>'),
    ).toBe(true);
    for (const s of [
      "$crPass = 'Win''Pass\u2018\u2018Curly\u2019\u2019123!$'",
      "Rename-Computer -NewName 'WIN-DC01'",
      '169.254.169.254/32',
      'Cloudbase-Init\\log\\*',
    ])
      expect(winData).toContain(s);
    const dnsScript = buildWindowsDnsUserData({
      provider: 'openstack',
      dns: { servers: ['10.20.1.5'], nicIds: ['app-0'], domain: 'corp.local' },
      interfaces: [{ nicId: 'app-0', privateIp: '10.20.1.10' }],
      scripts: [{ type: 'powershell', content: 'Write-Host "step"' }],
    });
    expect(dnsScript.startsWith('#ps1_sysnative\n') && dnsScript.includes('10.20.1.5')).toBe(true);
    expect(() =>
      buildWindowsDnsUserData({
        provider: 'openstack',
        dns: { servers: ['10.20.1.5'], nicIds: ['app-0'] },
        interfaces: [{ nicId: 'app-0', privateIp: '10.20.1.10' }],
        scripts: [{ type: 'powershell', content: 'A'.repeat(66_000) }],
      }),
    ).toThrow('64 KiB');

    const tags = {
      CloudProvider: 'openstack',
      CloudAccountUid: 'abcd1234:proj1',
      CloudAccountContextId: 'ctx-1',
      RangeInstanceId: 'range-1',
      CreatedBy: 'cyber-range-platform',
    };
    const prior = {
      region: 'RegionOne',
      zone_id: 'nova',
      hosts: [{ key: 'dmz', name: 'DMZ', user_data: '' }],
      host_user_data: { dmz: '#cloud-config\n# frozen\n' },
      tags,
    };
    const next = {
      region: 'RegionOne',
      zone_id: 'nova',
      hosts: [
        { key: 'dmz', name: 'DMZ', user_data: 'changed' },
        { key: 'app', name: 'APP', user_data: '' },
      ],
      host_user_data: { dmz: '#cloud-config\n# regen\n', app: '#cloud-config\n# new\n' },
      tags: { ...tags },
    };
    const state: WorkspaceState = {
      lineage: 'l1',
      serial: 2,
      instances: [
        {
          module: 'module.range',
          type: 'openstack_compute_instance_v2',
          address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
          tainted: false,
          attributes: { id: OS_IDS.serverId, metadata: { ...tags } },
        },
      ],
    };
    expect(preserveOpenStackHostUserData(new Set(['dmz']), prior, next).host_user_data).toEqual({
      dmz: '#cloud-config\n# frozen\n',
      app: '#cloud-config\n# new\n',
    });
    expect(
      preserveDeployedRangeUserData(
        {
          rangeInstanceId: 'range-1',
          templateModulePath: 'infra/opentofu/modules/openstack-enterprise-range',
          allocatedCidr: '10.10.0.0/16',
          runtimeConfig: makeOpenStackRuntimeConfig({
            accountUid: 'abcd1234:proj1',
            cloudAccountContextId: 'ctx-1',
          }),
        },
        state,
        prior,
        next,
      ),
    ).toMatchObject({
      host_user_data: { dmz: '#cloud-config\n# frozen\n', app: '#cloud-config\n# new\n' },
      hosts: [
        { key: 'dmz', user_data: '' },
        { key: 'app', user_data: '' },
      ],
    });
  });
});

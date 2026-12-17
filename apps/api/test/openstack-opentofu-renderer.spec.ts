import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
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
import type { ResolvedProvisioningRuntimeConfig } from '../src/provisioning/provisioning.types';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');

const EXT_NET_UUID = '990e8400-e29b-41d4-a716-446655440004';
const IMAGE_UUID = '660e8400-e29b-41d4-a716-446655440001';
const NET_UUID = '110e8400-e29b-41d4-a716-446655440011';
const SUBNET_UUID = '220e8400-e29b-41d4-a716-446655440022';
const SG_UUID = '330e8400-e29b-41d4-a716-446655440033';
const PROJECT_ID = 'a1b2c3d4e5f64789a0123456789abcde';

const openStackAccount: ResolvedProvisioningRuntimeConfig = {
  provider: 'openstack',
  accountUid: `abcd1234:${PROJECT_ID}`,
  cloudAccountContextId: 'ctx-os-1',
  accessKeyId: 'cred-id',
  accessKeySecret: 'cred-secret',
  defaultRegion: 'RegionOne',
  defaultZoneId: 'nova',
  providerConfig: {
    authUrl: 'https://keystone.local:5000/v3',
    authType: 'application_credential',
    projectId: PROJECT_ID,
    externalNetworkId: EXT_NET_UUID,
    externalNetworkName: 'public',
    dnsNameservers: ['114.114.114.114', '223.5.5.5'],
    bootFromVolume: false,
  },
};

function buildSamplePlan(): EnterpriseProvisionPlan {
  return {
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
          {
            deviceIndex: 1,
            zoneKey: 'internal',
            privateIp: '10.20.2.10',
            description: 'Pivot to internal',
          },
        ],
      },
      {
        hostKey: 'app-srv',
        interfaces: [
          {
            nicId: 'app-srv-0',
            deviceIndex: 0,
            zoneKey: 'internal',
            privateIp: '10.20.2.20',
          },
        ],
      },
    ],
    natGateways: [{ key: 'nat-shared', name: 'Shared NAT', zoneKey: 'dmz', snatEnabled: true }],
    eipDefinitions: [
      { key: 'eip-direct', name: 'Direct FIP', bindTargetType: 'host', bindTargetKey: 'dmz-web', bandwidthMbps: 10 },
      { key: 'eip-dnat', name: 'Shared DNAT FIP', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-shared', bandwidthMbps: 10 },
      { key: 'eip-snat-only', name: 'SNAT Only', bindTargetType: 'nat_gateway', bindTargetKey: 'nat-shared', bandwidthMbps: 10 },
    ],
    snatEntries: [
      { key: 'snat-dmz', name: 'DMZ SNAT', natGatewayKey: 'nat-shared', sourceZoneKey: 'dmz', eipKey: 'eip-snat-only' },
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
        name: 'Allow HTTP/HTTPS & App Range',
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
  };
}

function extractHclBlockNames(hcl: string, kind: 'variable' | 'output'): Set<string> {
  const names = new Set<string>();
  const regex = new RegExp(`^${kind}\\s+"([^"]+)"\\s*\\{`, 'gm');
  for (const match of hcl.matchAll(regex)) {
    names.add(match[1]);
  }
  return names;
}

describe('OpenStack OpenTofu renderers & root wrapper schema contracts', () => {
  it('renders multi-segment enterprise range with SNAT/non-SNAT, multi-NIC + secondary IPs, split multi-port SG rules, Direct FIP + Shared DNAT', () => {
    const plan = buildSamplePlan();
    const rendered = renderOpenStackRangeVariables({
      plan,
      rangeInstanceId: 'range-os-01',
      account: openStackAccount,
      hostFlavors: {
        'dmz-web': { flavorId: 'flv-1', flavorName: 'm1.medium', vcpus: 2 },
        'app-srv': { flavorName: 'm1.small', vcpus: 1 },
      },
      hostImageIds: {
        'dmz-web': IMAGE_UUID,
        'app-srv': IMAGE_UUID,
      },
      hostPasswords: {
        'dmz-web': 'WebSecret#2026!',
        'app-srv': 'AppSecret#2026!',
      },
      hostAllowedAddressPairs: {
        'dmz-web': { 0: ['10.20.1.200/32'] },
      },
      tags: { PlatformCreateJobId: 'job-os-1', PlatformScope: 'user', PlatformUserId: 'user-1' },
      portForwardingSupported: true,
    });

    // Zones: dmz has SNAT, internal is isolated (enable_snat=false)
    expect(rendered.network_zones).toEqual([
      { key: 'dmz', name: 'DMZ', cidr: '10.20.1.0/24', enable_snat: true, dns_nameservers: ['114.114.114.114', '223.5.5.5'] },
      { key: 'internal', name: 'Internal', cidr: '10.20.2.0/24', enable_snat: false, dns_nameservers: ['114.114.114.114', '223.5.5.5'] },
    ]);

    // Multi-NIC & secondary IP & allowed_address_pairs
    expect(rendered.network_interfaces).toHaveLength(3);
    expect(rendered.network_interfaces[0]).toMatchObject({
      key: 'dmz-web-0',
      device_index: 0,
      private_ip: '10.20.1.10',
      secondary_ips: ['10.20.1.11'],
      allowed_address_pairs: ['10.20.1.200/32'],
    });
    expect(rendered.network_interfaces[1]).toMatchObject({
      key: 'dmz-web-1',
      device_index: 1,
      zone_key: 'internal',
      private_ip: '10.20.2.10',
    });

    // Comma multi-port rule split into 3 OpenStack single-range rules + 1 ICMP rule
    expect(rendered.security_group_rules).toHaveLength(4);
    expect(rendered.security_group_rules.slice(0, 3)).toEqual([
      expect.objectContaining({ key: 'allow-web-p0', direction: 'ingress', protocol: 'tcp', port: '80', port_range_min: 80, port_range_max: 80 }),
      expect.objectContaining({ key: 'allow-web-p1', direction: 'ingress', protocol: 'tcp', port: '443', port_range_min: 443, port_range_max: 443 }),
      expect.objectContaining({ key: 'allow-web-p2', direction: 'ingress', protocol: 'tcp', port: '8000-8080', port_range_min: 8000, port_range_max: 8080 }),
    ]);
    expect(rendered.security_group_rules[3]).toMatchObject({
      key: 'allow-icmp',
      direction: 'ingress',
      protocol: 'icmp',
      port: '',
      port_range_min: null,
      port_range_max: null,
    });

    // EIPs: direct + dnat materialized; SNAT-only NAT-gateway EIP omitted (handled by Neutron external router)
    expect(rendered.eips.map((e) => ({ key: e.key, mode: e.mode, bind_host_key: e.bind_host_key }))).toEqual([
      { key: 'eip-direct', mode: 'direct', bind_host_key: 'dmz-web' },
      { key: 'eip-dnat', mode: 'dnat', bind_host_key: '' },
    ]);

    // DNAT entry targeting secondary fixed IP
    expect(rendered.dnat_entries).toEqual([
      expect.objectContaining({
        key: 'dnat-http',
        eip_key: 'eip-dnat',
        host_key: 'dmz-web',
        nic_key: 'dmz-web-0',
        private_ip: '10.20.1.11',
        external_port: 8080,
        internal_port: 80,
        protocol: 'tcp',
      }),
    ]);

    // Credentials live only in sensitive host_user_data, never in hosts[]
    expect(JSON.stringify(rendered.hosts)).not.toContain('WebSecret#2026!');
    expect(rendered.host_user_data['dmz-web']).toContain('multipart/mixed');
    expect(rendered.host_user_data['dmz-web']).toContain('WebSecret#2026!');
    expect(rendered.host_user_data['app-srv']).toContain('#cloud-config');
    expect(rendered.tags).toMatchObject({
      CloudProvider: 'openstack',
      RangeInstanceId: 'range-os-01',
    });
    expect(rendered.enable_neutron_tags).toBe(true);
  });

  it('supports port_security_enabled=false (L2/router VM without SG conflict), 0.0.0.0/0 allowed_address_pairs, Neutron tag degradation, and Windows DNS #ps1_sysnative merge', async () => {
    const plan = buildSamplePlan();
    plan.hostDefinitions[1] = {
      ...plan.hostDefinitions[1],
      dns: {
        servers: ['10.20.2.5'],
        nicIds: ['app-srv-0'],
        domain: 'range.local',
      },
    };
    const rendered = renderOpenStackRangeVariables({
      plan,
      rangeInstanceId: 'range-os-l2',
      account: openStackAccount,
      hostFlavors: {
        'dmz-web': { flavorId: 'flv-1' },
        'app-srv': { flavorId: 'flv-2' },
      },
      hostImageIds: {
        'dmz-web': IMAGE_UUID,
        'app-srv': IMAGE_UUID,
      },
      hostPasswords: {
        'dmz-web': 'RouterPass#2026',
        'app-srv': 'WinDnsPass#2026',
      },
      hostWindows: {
        'dmz-web': false,
        'app-srv': true,
      },
      hostCustomUserData: {
        'app-srv': '<powershell>\nWrite-Host "extra-win-script"\n</powershell>',
      },
      hostPortSecurityEnabled: {
        'dmz-web': { 1: false },
      },
      hostAllowedAddressPairs: {
        'dmz-web': { 0: ['0.0.0.0/0'], 1: ['0.0.0.0/0'] },
      },
      tags: { PlatformCreateJobId: 'job-l2' },
      portForwardingSupported: true,
      neutronTagsSupported: false,
    });

    // Item #9: Neutron tag extension missing -> enable_neutron_tags=false
    expect(rendered.enable_neutron_tags).toBe(false);

    // Item #14: NIC 0 keeps port_security_enabled=true and accepts 0.0.0.0/0 allowed_address_pairs;
    // NIC 1 has port_security_enabled=false and clears allowed_address_pairs to avoid Neutron 400 Conflict.
    const nic0 = rendered.network_interfaces.find((n) => n.key === 'dmz-web-0');
    const nic1 = rendered.network_interfaces.find((n) => n.key === 'dmz-web-1');
    expect(nic0?.port_security_enabled).toBe(true);
    expect(nic0?.allowed_address_pairs).toEqual(['0.0.0.0/0']);
    expect(nic1?.port_security_enabled).toBe(false);
    expect(nic1?.allowed_address_pairs).toEqual([]);

    // Item #5 + P1-3: Windows DNS host merges #ps1_sysnative DNS config + customUserData with zero residual directives
    const winUserData = rendered.host_user_data['app-srv'];
    expect(winUserData.startsWith('#ps1_sysnative\n')).toBe(true);
    expect(winUserData).toContain('WinDnsPass#2026');
    expect(winUserData).toContain('10.20.2.5');
    expect(winUserData).toContain('extra-win-script');
    expect(winUserData).toContain('169.254.169.254/32');
    expect(winUserData.match(/#ps1_sysnative/g)?.length).toBe(1);
    expect(winUserData).not.toContain('<powershell>');
    expect(winUserData).not.toContain('</powershell>');

    // Single-instance batch renderer also propagates enable_neutron_tags=false
    const batchVars = new OpenStackOpenTofuRenderer().render({
      batchId: 'batch-notags',
      cloudAccountUid: `abcd1234:${PROJECT_ID}`,
      cloudAccountContextId: 'ctx-os-1',
      region: 'RegionOne',
      zoneId: 'nova',
      networkId: NET_UUID,
      subnetId: SUBNET_UUID,
      securityGroupId: SG_UUID,
      neutronTagsSupported: false,
      members: [
        {
          rangeInstanceId: 'inst-nt',
          ownerUserId: 'user-1',
          creationIntentId: 'intent-nt',
          instanceName: 'vm-nt',
          imageId: IMAGE_UUID,
          flavorName: 'm1.medium',
          password: 'Pass#123',
        },
      ],
    });
    expect(batchVars.enable_neutron_tags).toBe(false);

    // Real OpenTofu module HCL implements port_security_enabled (omitted when true), no_security_groups, remote_group precondition, and enable_neutron_tags
    const rangeMainHcl = await fs.readFile(
      path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-enterprise-range/main.tf'),
      'utf8',
    );
    expect(rangeMainHcl).toContain('port_security_enabled = each.value.port_security_enabled == false ? false : null');
    expect(rangeMainHcl).toContain('no_security_groups    = each.value.port_security_enabled == false ? true : null');
    expect(rangeMainHcl).toContain('contains(keys(local.nics_with_port_security), each.value.remote_group_nic_key)');
    expect(rangeMainHcl).toContain('var.enable_neutron_tags');

    // P0-3: single-instance batch FIP association uses member-scoped port reference, never collection-level depends_on
    const batchMainHcl = await fs.readFile(
      path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-batch/main.tf'),
      'utf8',
    );
    expect(batchMainHcl).toContain('openstack_compute_instance_v2.members[each.key].network[0].port');
    expect(batchMainHcl).not.toContain('depends_on = [openstack_compute_instance_v2.members]');
  });

  it('rejects DROP security group rules and DNAT when floating-ip-port-forwarding is unsupported', () => {
    expect(() =>
      normalizeAndSplitOpenStackSecurityGroupRules([
        {
          key: 'deny-ssh',
          name: 'Deny SSH',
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

    const plan = buildSamplePlan();
    expect(() =>
      renderOpenStackRangeVariables({
        plan,
        rangeInstanceId: 'range-os-02',
        account: openStackAccount,
        hostFlavors: { 'dmz-web': { flavorId: 'flv-1' }, 'app-srv': { flavorId: 'flv-2' } },
        hostImageIds: { 'dmz-web': IMAGE_UUID, 'app-srv': IMAGE_UUID },
        hostPasswords: { 'dmz-web': 'WebSecret#2026!', 'app-srv': 'AppSecret#2026!' },
        tags: { PlatformCreateJobId: 'job-1' },
        portForwardingSupported: false,
      }),
    ).toThrow('floating-ip-port-forwarding');
  });

  it('renders OpenStack single-instance batch variables with sensitive member_user_data and UUIDv4 validation', () => {
    const renderer = new OpenStackOpenTofuRenderer();
    const vars = renderer.render({
      batchId: 'batch-os-1',
      cloudAccountUid: `abcd1234:${PROJECT_ID}`,
      cloudAccountContextId: 'ctx-os-1',
      region: 'RegionOne',
      zoneId: 'nova',
      networkId: NET_UUID,
      subnetId: SUBNET_UUID,
      securityGroupId: SG_UUID,
      externalNetworkId: EXT_NET_UUID,
      externalNetworkName: 'public',
      members: [
        {
          rangeInstanceId: 'inst-1',
          ownerUserId: 'user-1',
          creationIntentId: 'intent-abc123',
          instanceName: 'lab-ubuntu-01',
          hostName: 'lab-ubuntu-01',
          imageId: IMAGE_UUID,
          flavorName: 'm1.medium',
          bootFromVolume: true,
          systemDiskSize: 50,
          allocatePublicIp: true,
          password: 'SingleSecret#123',
        },
      ],
    });

    expect(vars.members['inst-1']).toMatchObject({
      image_id: IMAGE_UUID,
      flavor_name: 'm1.medium',
      boot_from_volume: true,
      system_disk_size: 50,
      allocate_public_ip: true,
      user_data: '',
    });
    expect(JSON.stringify(vars.members)).not.toContain('SingleSecret#123');
    expect(vars.member_user_data['inst-1']).toContain('#cloud-config');
    expect(vars.member_user_data['inst-1']).toContain('SingleSecret#123');
  });

  it('aligns all 3 OpenStack root wrapper templates with real infra/opentofu module schemas and zero embedded secrets', async () => {
    const checks = [
      {
        name: 'openstack-enterprise-range',
        moduleDir: path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-enterprise-range'),
        wrapper: buildRootWrapperFiles(
          path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-enterprise-range'),
          'openstack',
        ),
        renderedVarKeys: Object.keys(
          renderOpenStackRangeVariables({
            plan: buildSamplePlan(),
            rangeInstanceId: 'range-schema-check',
            account: openStackAccount,
            hostFlavors: { 'dmz-web': { flavorId: 'flv-1' }, 'app-srv': { flavorId: 'flv-2' } },
            hostImageIds: { 'dmz-web': IMAGE_UUID, 'app-srv': IMAGE_UUID },
            hostPasswords: { 'dmz-web': 'WebSecret#2026!', 'app-srv': 'AppSecret#2026!' },
            tags: { PlatformCreateJobId: 'job-schema' },
          }),
        ),
      },
      {
        name: 'openstack-single-instance-network',
        moduleDir: path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-network'),
        wrapper: buildOpenStackSingleInstanceNetworkRootWrapperFiles(
          path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-network'),
        ),
        renderedVarKeys: [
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
        moduleDir: path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-batch'),
        wrapper: buildOpenStackSingleInstanceBatchRootWrapperFiles(
          path.join(REPO_ROOT, 'infra/opentofu/modules/openstack-single-instance-batch'),
        ),
        renderedVarKeys: Object.keys(
          new OpenStackOpenTofuRenderer().render({
            batchId: 'batch-schema',
            cloudAccountUid: `abcd1234:${PROJECT_ID}`,
            cloudAccountContextId: 'ctx-1',
            region: 'RegionOne',
            zoneId: 'nova',
            networkId: NET_UUID,
            subnetId: SUBNET_UUID,
            securityGroupId: SG_UUID,
            externalNetworkId: EXT_NET_UUID,
            externalNetworkName: 'public',
            members: [
              {
                rangeInstanceId: 'm1',
                ownerUserId: 'user-1',
                creationIntentId: 'intent-1',
                instanceName: 'vm-1',
                imageId: IMAGE_UUID,
                flavorName: 'm1.medium',
                password: 'BatchPassword#123',
              },
            ],
          }),
        ),
      },
    ];

    for (const check of checks) {
      const [modVarsHcl, modOutputsHcl] = await Promise.all([
        fs.readFile(path.join(check.moduleDir, 'variables.tf'), 'utf8'),
        fs.readFile(path.join(check.moduleDir, 'outputs.tf'), 'utf8'),
      ]);
      const modVars = extractHclBlockNames(modVarsHcl, 'variable');
      const modOutputs = extractHclBlockNames(modOutputsHcl, 'output');
      const wrapperVars = extractHclBlockNames(check.wrapper['variables.tf'], 'variable');
      const wrapperOutputs = extractHclBlockNames(check.wrapper['outputs.tf'], 'output');

      // Provider config must use env-injected empty provider block and pinned ~> 3.0 source
      expect(check.wrapper['main.tf']).toContain('provider "openstack" {}');
      expect(check.wrapper['versions.tf']).toContain('source  = "terraform-provider-openstack/openstack"');
      expect(check.wrapper['versions.tf']).toContain('version = "~> 3.0"');
      expect(check.wrapper['main.tf']).not.toMatch(/password|application_credential_secret|token/i);

      // Every wrapper variable must exist in the target module
      for (const v of wrapperVars) {
        expect(modVars.has(v)).toBe(true);
      }
      // Every rendered tfvars key must exist in both wrapper and module
      for (const k of check.renderedVarKeys) {
        expect(wrapperVars.has(k)).toBe(true);
        expect(modVars.has(k)).toBe(true);
      }
      // Every wrapper output must exist in the target module
      for (const o of wrapperOutputs) {
        expect(modOutputs.has(o)).toBe(true);
      }
    }

    // Optional real `tofu fmt` (and offline `tofu validate` when an OpenStack provider mirror is cached)
    const tofuBin = process.env.OPENTOFU_BINARY || 'tofu';
    const hasTofu = await execFileAsync(tofuBin, ['version'], { timeout: 10_000 }).then(() => true, () => false);
    if (hasTofu) {
      const mirrorCandidates = [
        process.env.OPENSTACK_PROVIDER_MIRROR_PATH,
        process.env.OPENTOFU_PROVIDER_MIRROR_ROOT,
        process.env.SINGLE_TOFU_PROVIDER_MIRROR_PATH,
        path.join(REPO_ROOT, '.local/provider-mirror'),
      ].filter((item): item is string => Boolean(item));
      let openStackMirrorRoot: string | null = null;
      for (const root of mirrorCandidates) {
        for (const host of ['registry.opentofu.org', 'registry.terraform.io']) {
          const providerDir = path.join(root, host, 'terraform-provider-openstack', 'openstack');
          const stat = await fs.stat(providerDir).catch(() => null);
          if (stat?.isDirectory()) {
            openStackMirrorRoot = root;
            break;
          }
        }
        if (openStackMirrorRoot) break;
      }

      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'os-wrapper-validate-'));
      try {
        for (const check of checks) {
          const dir = path.join(tmpDir, check.name);
          await fs.mkdir(dir, { recursive: true });
          for (const [fileName, content] of Object.entries(check.wrapper)) {
            await fs.writeFile(path.join(dir, fileName), content, 'utf8');
          }
          await execFileAsync(tofuBin, ['fmt', '-write=false', '-list=false', '-no-color', dir], {
            timeout: 10_000,
          });
          if (openStackMirrorRoot) {
            const cliConfig = path.join(dir, 'offline-validation.tfrc');
            await fs.writeFile(
              cliConfig,
              `provider_installation {\n  filesystem_mirror { path = ${JSON.stringify(openStackMirrorRoot)} }\n}\n`,
            );
            const env = { ...process.env, TF_CLI_CONFIG_FILE: cliConfig };
            await execFileAsync(tofuBin, ['init', '-backend=false', '-input=false', '-no-color'], {
              cwd: dir,
              env,
              timeout: 30_000,
            });
            const { stdout } = await execFileAsync(tofuBin, ['validate', '-json'], {
              cwd: dir,
              env,
              timeout: 30_000,
            });
            expect(JSON.parse(stdout).valid).toBe(true);
          }
        }
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('includes every multi-subnet CIDR in container host ingress security rules for OpenStack hybrid ranges', () => {
    const basePlan = buildSamplePlan();
    const multiSubnetPlan = {
      ...basePlan,
      network: {
        ...basePlan.network,
        vpcCidr: '10.88.0.0/16',
        secondaryVpcCidrs: ['172.22.5.0/24'],
      },
      networkZones: [
        { key: 'dmz', name: 'DMZ', purpose: 'dmz', cidr: '10.88.1.0/24', isPublicEntry: true },
        { key: 'internal', name: 'Internal', purpose: 'business', cidr: '172.22.5.0/24', isPublicEntry: false },
      ],
      hostDefinitions: basePlan.hostDefinitions.map((host) =>
        host.key === 'dmz-web'
          ? { ...host, zoneKey: 'dmz', privateIp: '10.88.1.10' }
          : { ...host, zoneKey: 'internal', privateIp: '172.22.5.10' },
      ),
      hostNetworkInterfaces: basePlan.hostNetworkInterfaces.map((item) => ({
        ...item,
        interfaces: item.interfaces.map((iface) =>
          iface.zoneKey === 'dmz'
            ? { ...iface, privateIp: '10.88.1.10', secondaryIps: [] }
            : { ...iface, zoneKey: 'internal', privateIp: '172.22.5.10', secondaryIps: [] },
        ),
      })),
      dnatEntries: [],
    };
    const vars = renderOpenStackRangeVariables({
      plan: multiSubnetPlan,
      rangeInstanceId: 'range-multi-subnet-hybrid',
      account: openStackAccount,
      hostFlavors: { 'dmz-web': { flavorId: 'flv-1' }, 'app-srv': { flavorId: 'flv-2' } },
      hostImageIds: { 'dmz-web': IMAGE_UUID, 'app-srv': IMAGE_UUID },
      hostPasswords: { 'dmz-web': 'WebSecret#2026!', 'app-srv': 'AppSecret#2026!' },
      tags: { PlatformCreateJobId: 'job-multi-subnet' },
      compiledContainers: [
        {
          key: 'ctr-app',
          name: 'App Container',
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
    const containerIngressCidrs = (vars.container_host_ports ?? [])
      .flatMap((port) => port.security_group_rules ?? [])
      .map((rule) => rule.cidr_block);
    expect(containerIngressCidrs).toEqual(expect.arrayContaining(['10.88.0.0/16', '10.88.1.0/24', '172.22.5.0/24']));
  });
});
